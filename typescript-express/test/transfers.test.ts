// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Tests for the /api upload and download URL routes.
 */

import { commands, mockCreatePresignedPost, mockGetSignedUrl, resetAwsMocks, sendHandlers } from './helpers/aws-mocks';
import { ALICE, BOB, CAROL, MIB, makeApp, sha256b64, uploadBody } from './helpers/fixtures';

jest.mock('@aws-sdk/client-s3', () => require('./helpers/aws-mocks').clientS3Module());
jest.mock('@aws-sdk/s3-request-presigner', () => require('./helpers/aws-mocks').presignerModule());
jest.mock('@aws-sdk/s3-presigned-post', () => require('./helpers/aws-mocks').presignedPostModule());

const DIGEST = sha256b64('example');

beforeEach(resetAwsMocks);

/** Creates an upload for alice and returns the response body. */
async function startUpload(api: ReturnType<typeof makeApp>['api'], overrides: Record<string, unknown> = {}) {
  const response = await api.post('/api/uploads').set(ALICE).send(uploadBody(overrides));
  expect(response.status).toBe(201);
  return response.body;
}

function headFails(): Error {
  return Object.assign(new Error('Not Found'), { name: 'NotFound' });
}

describe('POST /api/uploads', () => {
  it('rejects a disallowed content type with 415', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const response = await api.post('/api/uploads').set(ALICE).send(uploadBody({ content_type: 'text/html' }));
    expect(response.status).toBe(415);
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
  });

  it('rejects an oversize file with 413', async () => {
    const { api } = makeApp({ storageBackend: 's3', maxUploadSizeBytes: 2048 });
    const response = await api.post('/api/uploads').set(ALICE).send(uploadBody({ size: 4096 }));
    expect(response.status).toBe(413);
  });

  it('rejects a file name with a path separator', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const response = await api.post('/api/uploads').set(ALICE).send(uploadBody({ filename: '../x.png' }));
    expect(response.status).toBe(422);
  });

  it('signs Content-Type, the checksum and the pending tag into the PUT URL', async () => {
    const { api } = makeApp({ storageBackend: 's3' });

    const body = await startUpload(api);

    expect(body.method).toBe('PUT');
    expect(commands.PutObjectCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        Bucket: 'amzn-s3-demo-bucket',
        ContentType: 'image/png',
        ChecksumSHA256: DIGEST,
        Tagging: 'upload-status=pending',
      }),
    );
    const options = mockGetSignedUrl.mock.calls[0][2];
    expect(options.expiresIn).toBe(300);
    expect(options.signableHeaders.has('content-type')).toBe(true);
    expect(options.unhoistableHeaders.has('x-amz-checksum-sha256')).toBe(true);
    expect(options.unhoistableHeaders.has('x-amz-tagging')).toBe(true);
    expect(body.headers).toEqual({
      'Content-Type': 'image/png',
      'x-amz-checksum-sha256': DIGEST,
      'x-amz-tagging': 'upload-status=pending',
    });
  });

  it('builds the key from the tenant ID and a UUID, never from the file name', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    await startUpload(api, { filename: 'evil.png' });
    const key = commands.PutObjectCommand.mock.calls[0][0].Key;
    expect(key).toMatch(/^uploads\/tenant-a\/[0-9a-f-]{36}$/);
    expect(key).not.toContain('evil');
  });

  it('pins size, type, checksum and the pending tag in the POST policy', async () => {
    const { api } = makeApp({ storageBackend: 's3' });

    const body = await startUpload(api, { method: 'POST' });

    expect(body.method).toBe('POST');
    const options = mockCreatePresignedPost.mock.calls[0][1];
    expect(options.Conditions).toContainEqual(['content-length-range', 1024, 1024]);
    expect(options.Conditions).toContainEqual({ 'Content-Type': 'image/png' });
    expect(options.Conditions).toContainEqual({ 'x-amz-checksum-sha256': DIGEST });
    expect(options.Fields.tagging).toContain('<Key>upload-status</Key><Value>pending</Value>');
    expect(options.Conditions).toContainEqual({ tagging: options.Fields.tagging });
  });

  it('uses multipart above the threshold and returns one URL per part', async () => {
    const { api } = makeApp({ storageBackend: 's3' }); // threshold 10 MiB, part 5 MiB

    const body = await startUpload(api, { size: 12 * MIB });

    expect(body.method).toBe('MULTIPART');
    expect(body.parts.map((p: { part_number: number }) => p.part_number)).toEqual([1, 2, 3]);
    expect(body.part_size).toBe(5 * MIB);
    expect(commands.CreateMultipartUploadCommand).toHaveBeenCalledWith(
      expect.objectContaining({ Tagging: 'upload-status=pending' }),
    );
    expect(commands.UploadPartCommand).toHaveBeenCalledTimes(3);
    expect(commands.UploadPartCommand.mock.calls[0][0]).toMatchObject({ UploadId: 'upload-123', PartNumber: 1 });
  });

  it('is refused with the local backend', async () => {
    const { api } = makeApp({ storageBackend: 'local' });
    const response = await api.post('/api/uploads').set(ALICE).send(uploadBody());
    expect(response.status).toBe(409);
  });

  it('requires authentication', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    expect((await api.post('/api/uploads').send(uploadBody())).status).toBe(401);
  });
});

describe('POST /api/uploads/:id/parts', () => {
  async function startMultipart(api: ReturnType<typeof makeApp>['api']): Promise<string> {
    return (await startUpload(api, { size: 12 * MIB })).file_id;
  }

  it('returns fresh URLs only for the requested parts', async () => {
    const { api } = makeApp({ storageBackend: 's3', uploadUrlExpirySeconds: 120 });
    const id = await startMultipart(api);
    commands.UploadPartCommand.mockClear();
    mockGetSignedUrl.mockClear();

    const response = await api.post(`/api/uploads/${id}/parts`).set(ALICE).send({ part_numbers: [3, 2, 2] });

    expect(response.status).toBe(200);
    expect(response.body.parts.map((p: { part_number: number }) => p.part_number)).toEqual([2, 3]);
    expect(commands.UploadPartCommand.mock.calls.map((c) => c[0].PartNumber)).toEqual([2, 3]);
    expect(mockGetSignedUrl.mock.calls[0][2].expiresIn).toBe(120);
    expect(commands.CreateMultipartUploadCommand).toHaveBeenCalledTimes(1);
  });

  it('writes one audit line per part', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const id = await startMultipart(api);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    await api.post(`/api/uploads/${id}/parts`).set(ALICE).send({ part_numbers: [1, 2] });
    const lines = log.mock.calls.map((c) => JSON.parse(String(c[0])));
    log.mockRestore();
    expect(lines.map((l) => l.operation)).toEqual(['upload_part', 'upload_part']);
    expect(new Set(lines.map((l) => l.link_id)).size).toBe(2);
  });

  it('rejects a part above the planned count and invalid numbers', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const id = await startMultipart(api);
    for (const numbers of [[4], [0], [10001], [], [1.5]]) {
      const response = await api.post(`/api/uploads/${id}/parts`).set(ALICE).send({ part_numbers: numbers });
      expect(response.status).toBe(422);
    }
  });

  it('returns 404 for other users, in this tenant or another', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const id = await startMultipart(api);
    mockGetSignedUrl.mockClear();
    for (const other of [BOB, CAROL]) {
      const response = await api.post(`/api/uploads/${id}/parts`).set(other).send({ part_numbers: [1] });
      expect(response.status).toBe(404);
    }
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
  });

  it('returns 409 for a single-request upload and for a cancelled upload', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const single = (await startUpload(api)).file_id;
    expect((await api.post(`/api/uploads/${single}/parts`).set(ALICE).send({ part_numbers: [1] })).status).toBe(409);

    const multi = await startMultipart(api);
    await api.delete(`/api/uploads/${multi}`).set(ALICE);
    expect((await api.post(`/api/uploads/${multi}/parts`).set(ALICE).send({ part_numbers: [1] })).status).toBe(409);
  });
});

describe('POST /api/uploads/:id/complete', () => {
  it('marks the file ready and tags the object ready when HeadObject size matches', async () => {
    const { api, repo } = makeApp({ storageBackend: 's3' });
    const { file_id: id } = await startUpload(api);
    sendHandlers.set(commands.HeadObjectCommand, () => ({ ContentLength: 1024, ChecksumSHA256: DIGEST }));

    const response = await api.post(`/api/uploads/${id}/complete`).set(ALICE).send({});

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ready');
    expect(repo.getForOwner(id, 'tenant-a', 'alice')?.status).toBe('ready');
    expect(commands.PutObjectTaggingCommand).toHaveBeenCalledWith(
      expect.objectContaining({ Tagging: { TagSet: [{ Key: 'upload-status', Value: 'ready' }] } }),
    );
  });

  it('rejects and tags the object rejected when the size differs', async () => {
    const { api, repo } = makeApp({ storageBackend: 's3' });
    const { file_id: id } = await startUpload(api);
    sendHandlers.set(commands.HeadObjectCommand, () => ({ ContentLength: 999 }));

    const response = await api.post(`/api/uploads/${id}/complete`).set(ALICE).send({});

    expect(response.status).toBe(422);
    expect(repo.getForOwner(id, 'tenant-a', 'alice')?.status).toBe('rejected');
    expect(commands.PutObjectTaggingCommand).toHaveBeenCalledWith(
      expect.objectContaining({ Tagging: { TagSet: [{ Key: 'upload-status', Value: 'rejected' }] } }),
    );
    expect((await api.get('/files').set(ALICE)).body).toEqual([]);
  });

  it('rejects when the stored checksum differs', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const { file_id: id } = await startUpload(api);
    sendHandlers.set(commands.HeadObjectCommand, () => ({ ContentLength: 1024, ChecksumSHA256: sha256b64('other') }));
    const response = await api.post(`/api/uploads/${id}/complete`).set(ALICE).send({});
    expect(response.status).toBe(422);
  });

  it('keeps the upload pending and tags nothing when the object is missing', async () => {
    const { api, repo } = makeApp({ storageBackend: 's3' });
    const { file_id: id } = await startUpload(api);
    sendHandlers.set(commands.HeadObjectCommand, headFails);

    const response = await api.post(`/api/uploads/${id}/complete`).set(ALICE).send({});

    expect(response.status).toBe(409);
    expect(repo.getForOwner(id, 'tenant-a', 'alice')?.status).toBe('pending');
    expect(commands.PutObjectTaggingCommand).not.toHaveBeenCalled();
  });

  it('completes multipart uploads with sorted ETags, then verifies the size', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const { file_id: id } = await startUpload(api, { size: 12 * MIB });
    sendHandlers.set(commands.HeadObjectCommand, () => ({ ContentLength: 12 * MIB }));

    const response = await api
      .post(`/api/uploads/${id}/complete`)
      .set(ALICE)
      .send({
        parts: [
          { part_number: 2, etag: '"b"' },
          { part_number: 1, etag: '"a"' },
          { part_number: 3, etag: '"c"' },
        ],
      });

    expect(response.status).toBe(200);
    const input = commands.CompleteMultipartUploadCommand.mock.calls[0][0];
    expect(input.UploadId).toBe('upload-123');
    expect(input.MultipartUpload.Parts.map((p: { PartNumber: number }) => p.PartNumber)).toEqual([1, 2, 3]);
  });

  it('blocks other users, including another user in the same tenant', async () => {
    const { api, repo } = makeApp({ storageBackend: 's3' });
    const { file_id: id } = await startUpload(api);
    sendHandlers.set(commands.HeadObjectCommand, () => ({ ContentLength: 1024 }));

    // bob is in another tenant. carol is in alice's tenant but is not the owner.
    for (const other of [BOB, CAROL]) {
      const blocked = await api.post(`/api/uploads/${id}/complete`).set(other).send({});
      expect(blocked.status).toBe(404);
    }
    expect(commands.HeadObjectCommand).not.toHaveBeenCalled();
    expect(repo.getForOwner(id, 'tenant-a', 'alice')?.status).toBe('pending');

    const allowed = await api.post(`/api/uploads/${id}/complete`).set(ALICE).send({});
    expect(allowed.status).toBe(200);
  });
});

describe('DELETE /api/uploads/:id', () => {
  it('aborts a multipart upload', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const { file_id: id } = await startUpload(api, { size: 12 * MIB });

    const response = await api.delete(`/api/uploads/${id}`).set(ALICE);

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('cancelled');
    expect(commands.AbortMultipartUploadCommand).toHaveBeenCalledWith(
      expect.objectContaining({ UploadId: 'upload-123', Bucket: 'amzn-s3-demo-bucket' }),
    );
  });

  it('does not let another user in the same tenant cancel an upload', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const { file_id: id } = await startUpload(api, { size: 12 * MIB });
    expect((await api.delete(`/api/uploads/${id}`).set(CAROL)).status).toBe(404);
    expect((await api.delete(`/api/uploads/${id}`).set(BOB)).status).toBe(404);
    expect(commands.AbortMultipartUploadCommand).not.toHaveBeenCalled();
  });

  it('does not call abort for a single-request upload', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const { file_id: id } = await startUpload(api);
    expect((await api.delete(`/api/uploads/${id}`).set(ALICE)).status).toBe(200);
    expect(commands.AbortMultipartUploadCommand).not.toHaveBeenCalled();
  });
});

describe('GET /api/files/:id/download-url', () => {
  async function readyFile(api: ReturnType<typeof makeApp>['api']): Promise<string> {
    const { file_id: id } = await startUpload(api);
    sendHandlers.set(commands.HeadObjectCommand, () => ({ ContentLength: 1024 }));
    await api.post(`/api/uploads/${id}/complete`).set(ALICE).send({});
    return id;
  }

  it('returns a URL that sets the download name and content type', async () => {
    const { api } = makeApp({ storageBackend: 's3', downloadUrlExpirySeconds: 120 });
    const id = await readyFile(api);
    mockGetSignedUrl.mockClear();
    commands.GetObjectCommand.mockClear();

    const response = await api.get(`/api/files/${id}/download-url`).set(ALICE);

    expect(response.status).toBe(200);
    expect(Object.keys(response.body).sort()).toEqual(['expires_at', 'url']);
    const input = commands.GetObjectCommand.mock.calls[0][0];
    expect(input.ResponseContentDisposition).toContain('photo.png');
    expect(input.ResponseContentType).toBe('image/png');
    expect(mockGetSignedUrl.mock.calls[0][2].expiresIn).toBe(120);
  });

  it('returns 404 and signs nothing for other users, in this tenant or another', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const id = await readyFile(api);
    mockGetSignedUrl.mockClear();
    for (const other of [BOB, CAROL]) {
      const response = await api.get(`/api/files/${id}/download-url`).set(other);
      expect(response.status).toBe(404);
    }
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
  });

  it('returns 404 for a file that is still pending', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const { file_id: id } = await startUpload(api);
    expect((await api.get(`/api/files/${id}/download-url`).set(ALICE)).status).toBe(404);
  });
});

describe('audit log', () => {
  it('writes one JSON line with the expected fields when a URL is issued', async () => {
    const { api } = makeApp({ storageBackend: 's3' });
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    const response = await api.post('/api/uploads').set(ALICE).send(uploadBody());
    const lines = log.mock.calls.map((c) => JSON.parse(String(c[0])));
    log.mockRestore();

    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0]).sort()).toEqual(['expires_at', 'key', 'link_id', 'operation', 'request_id', 'user_id']);
    expect(lines[0].user_id).toBe('alice');
    expect(lines[0].operation).toBe('upload_put');
    expect(lines[0].key).toMatch(/^uploads\/tenant-a\//);
    expect(lines[0].request_id).toBe(response.headers['x-request-id']);
  });
});
