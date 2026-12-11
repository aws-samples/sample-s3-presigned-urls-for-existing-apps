// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Tests for configuration loading and validation.
 */

import { ConfigurationError, loadConfig } from '../src/lib/config';

describe('loadConfig', () => {
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => errorSpy.mockRestore());

  it('uses defaults: local backend, 300 second expiry, no tokens, loopback host', () => {
    const config = loadConfig({});
    expect(config.storageBackend).toBe('local');
    expect(config.uploadUrlExpirySeconds).toBe(300);
    expect(config.downloadUrlExpirySeconds).toBe(300);
    expect(config.authTokens).toEqual({});
    expect(config.host).toBe('127.0.0.1');
  });

  it('rejects an upload expiry above 7 days', () => {
    expect(() => loadConfig({ UPLOAD_URL_EXPIRY_SECONDS: '604801' })).toThrow(ConfigurationError);
  });

  it('rejects a download expiry above 7 days', () => {
    expect(() => loadConfig({ DOWNLOAD_URL_EXPIRY_SECONDS: '700000' })).toThrow(ConfigurationError);
  });

  it('accepts exactly 7 days', () => {
    expect(loadConfig({ UPLOAD_URL_EXPIRY_SECONDS: '604800' }).uploadUrlExpirySeconds).toBe(604800);
  });

  it('rejects a non-integer value', () => {
    expect(() => loadConfig({ UPLOAD_URL_EXPIRY_SECONDS: 'soon' })).toThrow(/must be an integer/);
  });

  it('requires a bucket for the s3 backend', () => {
    expect(() => loadConfig({ STORAGE_BACKEND: 's3' })).toThrow(/S3_BUCKET_NAME/);
  });

  it('rejects an unknown backend', () => {
    expect(() => loadConfig({ STORAGE_BACKEND: 'gcs' })).toThrow(ConfigurationError);
  });

  it('parses DEV_AUTH_TOKENS into user and tenant', () => {
    const tokens = JSON.stringify({ t1: { userId: 'alice', tenantId: 'tenant-a' } });
    expect(loadConfig({ DEV_AUTH_TOKENS: tokens }).authTokens).toEqual({
      t1: { userId: 'alice', tenantId: 'tenant-a' },
    });
  });

  it('rejects malformed DEV_AUTH_TOKENS and unsafe tenant IDs', () => {
    expect(() => loadConfig({ DEV_AUTH_TOKENS: 'not json' })).toThrow(ConfigurationError);
    expect(() => loadConfig({ DEV_AUTH_TOKENS: '{"t1": "alice"}' })).toThrow(ConfigurationError);
    const unsafe = JSON.stringify({ t1: { userId: 'alice', tenantId: '../x' } });
    expect(() => loadConfig({ DEV_AUTH_TOKENS: unsafe })).toThrow(ConfigurationError);
  });
});
