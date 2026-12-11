// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Shared test fixtures.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../../src/app';
import { defaultConfig, validateConfig, type AppConfig } from '../../src/lib/config';
import { FileRepository } from '../../src/lib/db';

export const MIB = 1024 * 1024;
export const ALICE = { Authorization: 'Bearer test-token-alice' }; // tenant-a
export const CAROL = { Authorization: 'Bearer test-token-carol' }; // tenant-a, same tenant as alice
export const BOB = { Authorization: 'Bearer test-token-bob' }; // tenant-b

/** Returns the base64 SHA-256 digest of a string. */
export function sha256b64(data: string): string {
  return createHash('sha256').update(data).digest('base64');
}

/** Builds a validated config with temporary storage and small multipart sizes. */
export function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return validateConfig({
    ...defaultConfig(),
    localStorageDir: fs.mkdtempSync(path.join(os.tmpdir(), 'presigned-sample-')),
    s3Bucket: 'amzn-s3-demo-bucket',
    authTokens: {
      'test-token-alice': { userId: 'alice', tenantId: 'tenant-a' },
      'test-token-carol': { userId: 'carol', tenantId: 'tenant-a' },
      'test-token-bob': { userId: 'bob', tenantId: 'tenant-b' },
    },
    multipartThresholdBytes: 10 * MIB,
    multipartPartSizeBytes: 5 * MIB,
    ...overrides,
  });
}

/** Builds the app and returns a supertest agent, the repository and the config. */
export function makeApp(overrides: Partial<AppConfig> = {}) {
  const config = makeConfig(overrides);
  const repo = new FileRepository();
  return { api: request(createApp(config, repo)), repo, config };
}

/** A valid POST /api/uploads body, with optional overrides. */
export function uploadBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    filename: 'photo.png',
    content_type: 'image/png',
    size: 1024,
    sha256: sha256b64('example'),
    ...overrides,
  };
}
