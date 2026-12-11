// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Tests for the existing /files routes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { commands, mockGetSignedUrl, resetAwsMocks } from './helpers/aws-mocks';
import { ALICE, BOB, CAROL, makeApp } from './helpers/fixtures';

jest.mock('@aws-sdk/client-s3', () => require('./helpers/aws-mocks').clientS3Module());
jest.mock('@aws-sdk/s3-request-presigner', () => require('./helpers/aws-mocks').presignerModule());
jest.mock('@aws-sdk/s3-presigned-post', () => require('./helpers/aws-mocks').presignedPostModule());

beforeEach(resetAwsMocks);

describe('local backend', () => {
  it('streams GET /files/:id from disk', async () => {
    const { api } = makeApp({ storageBackend: 'local' });
    const created = await api
      .post('/files')
      .set(ALICE)
      .attach('file', Buffer.from('hello world'), { filename: 'hello.txt', contentType: 'text/plain' });
    expect(created.status).toBe(201);

    const response = await api.get(`/files/${created.body.id}`).set(ALICE);

    expect(response.status).toBe(200);
    expect(response.text).toBe('hello world');
    expect(response.headers['content-disposition']).toContain('hello.txt');
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
  });

  it('rejects a request without a token', async () => {
    const { api } = makeApp();
    expect((await api.get('/files')).status).toBe(401);
  });

  it('rejects a disallowed content type with 415', async () => {
    const { api } = makeApp();
    const response = await api
      .post('/files')
      .set(ALICE)
      .attach('file', Buffer.from('<html>'), { filename: 'x.html', contentType: 'text/html' });
    expect(response.status).toBe(415);
  });

  it('rejects an oversize file with 413', async () => {
    const { api } = makeApp({ maxUploadSizeBytes: 10 });
    const response = await api
      .post('/files')
      .set(ALICE)
      .attach('file', Buffer.from('this is more than ten bytes'), { filename: 'x.txt', contentType: 'text/plain' });
    expect(response.status).toBe(413);
  });
});

describe('owner-only access', () => {
  it('hides a file from other users, including other users in the same tenant', async () => {
    const { api } = makeApp();
    const created = await api
      .post('/files')
      .set(ALICE)
      .attach('file', Buffer.from('secret'), { filename: 'a.txt', contentType: 'text/plain' });

    expect((await api.get(`/files/${created.body.id}`).set(ALICE)).status).toBe(200);
    // bob is in another tenant, carol is in alice's tenant. Both are blocked.
    expect((await api.get(`/files/${created.body.id}`).set(BOB)).status).toBe(404);
    expect((await api.get(`/files/${created.body.id}`).set(CAROL)).status).toBe(404);
    expect((await api.get('/files').set(BOB)).body).toEqual([]);
    expect((await api.get('/files').set(CAROL)).body).toEqual([]);
    expect((await api.get('/files').set(ALICE)).body).toHaveLength(1);
  });

  it('does not issue a presigned URL to a same-tenant user who is not the owner', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const created = await api
      .post('/files')
      .set(ALICE)
      .attach('file', Buffer.from('data'), { filename: 'a.txt', contentType: 'text/plain' });
    const response = await api.get(`/files/${created.body.id}`).set(CAROL);
    expect(response.status).toBe(404);
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
  });

  it('blocks the same user ID in another tenant', async () => {
    const { api, repo } = makeApp();
    repo.create({
      id: 'f1',
      tenantId: 'tenant-b',
      ownerUserId: 'alice',
      filename: 'x.txt',
      contentType: 'text/plain',
      size: 1,
      storageKey: 'uploads/tenant-b/f1',
      location: 'local',
      status: 'ready',
      createdAt: new Date().toISOString(),
    });
    expect((await api.get('/files/f1').set(ALICE)).status).toBe(404);
  });
});

describe('s3 backend', () => {
  it('redirects GET /files/:id with a 302 to a presigned URL', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const created = await api
      .post('/files')
      .set(ALICE)
      .attach('file', Buffer.from('data'), { filename: 'a.txt', contentType: 'text/plain' });
    expect(created.status).toBe(201);
    expect(commands.PutObjectCommand).toHaveBeenCalledTimes(1);

    const response = await api.get(`/files/${created.body.id}`).set(ALICE);

    expect(response.status).toBe(302);
    expect(response.headers.location).toMatch(/^https:\/\//);
    expect(response.headers['cache-control']).toBe('no-store');
    const [command, options] = mockGetSignedUrl.mock.calls[0].slice(1);
    expect(command.input.Key).toMatch(/^uploads\/tenant-a\//);
    expect(options.expiresIn).toBe(300);
  });

  it('does not issue a URL to an unauthenticated caller', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const response = await api.get('/files/abc');
    expect(response.status).toBe(401);
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
  });

  it('still streams a file whose record says location=local', async () => {
    const { api, repo, config } = makeApp({ storageBackend: 's3' });
    const key = 'uploads/tenant-a/legacy-1';
    fs.mkdirSync(path.join(config.localStorageDir, 'uploads', 'tenant-a'), { recursive: true });
    fs.writeFileSync(path.join(config.localStorageDir, key), 'old bytes');
    repo.create({
      id: 'legacy-1',
      tenantId: 'tenant-a',
      ownerUserId: 'alice',
      filename: 'old.txt',
      contentType: 'text/plain',
      size: 9,
      storageKey: key,
      location: 'local',
      status: 'ready',
      createdAt: new Date().toISOString(),
    });

    const response = await api.get('/files/legacy-1').set(ALICE);

    expect(response.status).toBe(200);
    expect(response.text).toBe('old bytes');
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
  });
});
