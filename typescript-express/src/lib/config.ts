// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Application settings read from environment variables.
 */

export const MAX_PRESIGNED_EXPIRY_SECONDS = 604800; // 7 days, the SigV4 presigned URL limit
export const MIN_PART_SIZE_BYTES = 5 * 1024 * 1024; // S3 minimum for all but the last part
export const MAX_MULTIPART_PARTS = 10000; // S3 limit on parts per multipart upload

const DEFAULT_CONTENT_TYPES = 'image/png,image/jpeg,image/gif,application/pdf,text/plain';
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

/** Raised when an environment variable holds an invalid value. */
export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

/** The user and tenant a bearer token maps to. */
export interface AuthUser {
  userId: string;
  tenantId: string;
}

/** Validated application settings. */
export interface AppConfig {
  storageBackend: 'local' | 's3';
  localStorageDir: string;
  s3Bucket: string;
  uploadUrlExpirySeconds: number;
  downloadUrlExpirySeconds: number;
  maxUploadSizeBytes: number;
  allowedContentTypes: string[];
  multipartThresholdBytes: number;
  multipartPartSizeBytes: number;
  /** DEVELOPMENT ONLY: bearer token to user and tenant. Not suitable for production. */
  authTokens: Record<string, AuthUser>;
  host: string;
  port: number;
}

/**
 * Returns the default settings. Used as the base for loadConfig and in tests.
 */
export function defaultConfig(): AppConfig {
  return {
    storageBackend: 'local',
    localStorageDir: './data/files',
    s3Bucket: '',
    uploadUrlExpirySeconds: 300,
    downloadUrlExpirySeconds: 300,
    maxUploadSizeBytes: 1024 * 1024 * 1024,
    allowedContentTypes: DEFAULT_CONTENT_TYPES.split(','),
    multipartThresholdBytes: 100 * 1024 * 1024,
    multipartPartSizeBytes: 16 * 1024 * 1024,
    authTokens: {},
    host: '127.0.0.1',
    port: 8000,
  };
}

/**
 * Checks a configuration and throws on the first problem.
 *
 * @throws ConfigurationError if any value is invalid.
 */
export function validateConfig(config: AppConfig): AppConfig {
  if (config.storageBackend !== 'local' && config.storageBackend !== 's3') {
    throw new ConfigurationError(`STORAGE_BACKEND must be "local" or "s3", got "${config.storageBackend}"`);
  }
  if (config.storageBackend === 's3' && !config.s3Bucket) {
    throw new ConfigurationError('S3_BUCKET_NAME is required when STORAGE_BACKEND=s3');
  }
  const expiries: Array<[string, number]> = [
    ['UPLOAD_URL_EXPIRY_SECONDS', config.uploadUrlExpirySeconds],
    ['DOWNLOAD_URL_EXPIRY_SECONDS', config.downloadUrlExpirySeconds],
  ];
  for (const [name, value] of expiries) {
    if (!Number.isInteger(value) || value < 1 || value > MAX_PRESIGNED_EXPIRY_SECONDS) {
      throw new ConfigurationError(
        `${name} must be between 1 and ${MAX_PRESIGNED_EXPIRY_SECONDS} seconds (7 days), got ${value}`,
      );
    }
  }
  if (config.maxUploadSizeBytes < 1) {
    throw new ConfigurationError('MAX_UPLOAD_SIZE_BYTES must be positive');
  }
  if (config.multipartThresholdBytes < 1) {
    throw new ConfigurationError('MULTIPART_THRESHOLD_BYTES must be positive');
  }
  if (config.multipartPartSizeBytes < MIN_PART_SIZE_BYTES) {
    throw new ConfigurationError(`MULTIPART_PART_SIZE_BYTES must be at least ${MIN_PART_SIZE_BYTES}`);
  }
  if (Math.ceil(config.maxUploadSizeBytes / config.multipartPartSizeBytes) > MAX_MULTIPART_PARTS) {
    throw new ConfigurationError(
      `MAX_UPLOAD_SIZE_BYTES / MULTIPART_PART_SIZE_BYTES exceeds ${MAX_MULTIPART_PARTS} parts`,
    );
  }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    throw new ConfigurationError(`PORT must be between 1 and 65535, got ${config.port}`);
  }
  for (const user of Object.values(config.authTokens)) {
    if (!SAFE_SEGMENT.test(user.tenantId) || !SAFE_SEGMENT.test(user.userId)) {
      throw new ConfigurationError('userId and tenantId may only contain letters, digits, ".", "_" and "-"');
    }
  }
  return config;
}

function readInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  if (!/^\d+$/.test(raw)) {
    throw new ConfigurationError(`${name} must be an integer, got "${raw}"`);
  }
  return Number(raw);
}

/**
 * Parses DEV_AUTH_TOKENS. DEVELOPMENT ONLY: replace this with a real identity
 * provider before using the pattern in production. With no tokens configured,
 * every request is rejected.
 *
 * @throws ConfigurationError if the value is not a JSON object of token to user and tenant.
 */
function readTokens(env: NodeJS.ProcessEnv): Record<string, AuthUser> {
  const raw = env.DEV_AUTH_TOKENS;
  if (!raw) {
    console.error('DEV_AUTH_TOKENS is empty; all requests will be rejected');
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigurationError('DEV_AUTH_TOKENS must be valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ConfigurationError('DEV_AUTH_TOKENS must be a JSON object');
  }
  const tokens: Record<string, AuthUser> = {};
  for (const [token, value] of Object.entries(parsed)) {
    const user = value as Partial<AuthUser> | null;
    if (!user || typeof user.userId !== 'string' || typeof user.tenantId !== 'string' || !user.userId || !user.tenantId) {
      throw new ConfigurationError('DEV_AUTH_TOKENS entries must look like {"userId": "...", "tenantId": "..."}');
    }
    tokens[token] = { userId: user.userId, tenantId: user.tenantId };
  }
  return tokens;
}

/**
 * Builds a validated configuration from environment variables.
 *
 * @param env Environment to read. Defaults to process.env.
 * @throws ConfigurationError if a value is missing or invalid.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const defaults = defaultConfig();
  const contentTypes = env.ALLOWED_CONTENT_TYPES ?? DEFAULT_CONTENT_TYPES;
  return validateConfig({
    storageBackend: (env.STORAGE_BACKEND ?? 'local').toLowerCase() as AppConfig['storageBackend'],
    localStorageDir: env.LOCAL_STORAGE_DIR ?? defaults.localStorageDir,
    s3Bucket: env.S3_BUCKET_NAME ?? '',
    uploadUrlExpirySeconds: readInt(env, 'UPLOAD_URL_EXPIRY_SECONDS', defaults.uploadUrlExpirySeconds),
    downloadUrlExpirySeconds: readInt(env, 'DOWNLOAD_URL_EXPIRY_SECONDS', defaults.downloadUrlExpirySeconds),
    maxUploadSizeBytes: readInt(env, 'MAX_UPLOAD_SIZE_BYTES', defaults.maxUploadSizeBytes),
    allowedContentTypes: contentTypes
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length > 0),
    multipartThresholdBytes: readInt(env, 'MULTIPART_THRESHOLD_BYTES', defaults.multipartThresholdBytes),
    multipartPartSizeBytes: readInt(env, 'MULTIPART_PART_SIZE_BYTES', defaults.multipartPartSizeBytes),
    authTokens: readTokens(env),
    host: env.HOST ?? defaults.host,
    port: readInt(env, 'PORT', defaults.port),
  });
}
