// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Presigned upload and download routes under /api.
 *
 * Clients send file bytes directly to S3 with the URLs returned here.
 *
 * URL retry rule: if S3 reports that a URL expired or rejected the request
 * (HTTP 403, for example ExpiredToken, AccessDenied or SignatureDoesNotMatch),
 * the client must ask this API for a new URL. It must never retry the same URL.
 */

import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { Router } from 'express';
import { logUrlIssued } from '../lib/audit';
import { currentUser, HttpError } from '../lib/auth';
import { MAX_MULTIPART_PARTS, type AppConfig } from '../lib/config';
import { type FileRecord, type FileRepository } from '../lib/db';
import { S3Storage, TAG_PENDING, TAG_READY, TAG_REJECTED, taggingQuery, type S3Part } from '../lib/storage/s3';

const CONTENT_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const SHA256_BASE64_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

/** A validated POST /api/uploads body. */
interface UploadRequest {
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
  method: 'PUT' | 'POST';
}

/** One presigned part URL in a response. */
interface PartUrl {
  part_number: number;
  url: string;
}

/**
 * Creates the router for the /api upload and download URL routes.
 *
 * @param config Application settings.
 * @param repo Metadata repository.
 */
export function createTransfersRouter(config: AppConfig, repo: FileRepository): Router {
  const storage = new S3Storage(config.s3Bucket);
  const router = Router();
  router.use(requireS3Backend(config));
  router.post('/uploads', createUpload(config, repo, storage));
  router.post('/uploads/:id/parts', refreshPartUrls(config, repo, storage));
  router.post('/uploads/:id/complete', completeUpload(repo, storage));
  router.delete('/uploads/:id', cancelUpload(repo, storage));
  router.get('/files/:id/download-url', getDownloadUrl(config, repo, storage));
  return router;
}

/** Rejects requests with 409 unless STORAGE_BACKEND=s3. */
function requireS3Backend(config: AppConfig): RequestHandler {
  return (_req: Request, _res: Response, next: NextFunction): void => {
    if (config.storageBackend !== 's3') {
      next(new HttpError(409, 'Presigned transfers require STORAGE_BACKEND=s3'));
      return;
    }
    next();
  };
}

/**
 * Validates a POST /api/uploads body.
 *
 * @throws HttpError 422 if a field is missing or invalid.
 */
export function parseUploadRequest(body: unknown): UploadRequest {
  const data = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const { filename, content_type: rawType, size, sha256 } = data;
  if (typeof filename !== 'string' || filename.length < 1 || filename.length > 255) {
    throw new HttpError(422, 'filename must be 1 to 255 characters');
  }
  if (/[/\\]/.test(filename) || [...filename].some((ch) => ch.charCodeAt(0) < 32)) {
    throw new HttpError(422, 'filename must not contain path separators or control characters');
  }
  const contentType = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
  if (!CONTENT_TYPE_PATTERN.test(contentType)) {
    throw new HttpError(422, 'content_type must look like type/subtype with no parameters');
  }
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 1) {
    throw new HttpError(422, 'size must be a positive integer');
  }
  if (typeof sha256 !== 'string' || !SHA256_BASE64_PATTERN.test(sha256)) {
    throw new HttpError(422, 'sha256 must be the base64 encoding of a 32-byte digest');
  }
  const method = data.method ?? 'PUT';
  if (method !== 'PUT' && method !== 'POST') {
    throw new HttpError(422, 'method must be PUT or POST');
  }
  return { filename, contentType, size, sha256, method };
}

/**
 * Validates a part_numbers array and returns sorted, unique numbers.
 *
 * @throws HttpError 422 if the list is empty or a number is outside 1..10000.
 */
export function parsePartNumbers(body: unknown): number[] {
  const value = (body as { part_numbers?: unknown } | null | undefined)?.part_numbers;
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_MULTIPART_PARTS) {
    throw new HttpError(422, 'part_numbers must be a non-empty list');
  }
  if (!value.every((n) => Number.isInteger(n) && n >= 1 && n <= MAX_MULTIPART_PARTS)) {
    throw new HttpError(422, `part numbers must be between 1 and ${MAX_MULTIPART_PARTS}`);
  }
  return [...new Set(value as number[])].sort((a, b) => a - b);
}

/** Finds a pending upload owned by the caller. */
function getPending(repo: FileRepository, id: string, tenantId: string, userId: string): FileRecord {
  const record = repo.getForOwner(id, tenantId, userId);
  if (!record) {
    throw new HttpError(404, 'Upload not found');
  }
  if (record.status !== 'pending') {
    throw new HttpError(409, `Upload is already ${record.status}`);
  }
  return record;
}

/** Presigns UploadPart URLs and writes one audit line per URL. */
async function issuePartUrls(
  storage: S3Storage,
  record: FileRecord,
  userId: string,
  partNumbers: number[],
  expiresIn: number,
  requestId: string,
): Promise<{ parts: PartUrl[]; expiresAt: Date }> {
  const expiresAt = new Date(Date.now() + expiresIn * 1000);
  const parts: PartUrl[] = [];
  for (const partNumber of partNumbers) {
    const url = await storage.presignPart(record.storageKey, record.uploadId as string, partNumber, expiresIn);
    logUrlIssued({ userId, key: record.storageKey, operation: 'upload_part', expiresAt, requestId });
    parts.push({ part_number: partNumber, url });
  }
  return { parts, expiresAt };
}

/** Handles POST /api/uploads. */
function createUpload(config: AppConfig, repo: FileRepository, storage: S3Storage): RequestHandler {
  return async (req: Request, res: Response): Promise<void> => {
    const user = currentUser(req);
    const body = parseUploadRequest(req.body);
    if (!config.allowedContentTypes.includes(body.contentType)) {
      throw new HttpError(415, 'Content type not allowed');
    }
    if (body.size > config.maxUploadSizeBytes) {
      throw new HttpError(413, 'File too large');
    }

    const id = randomUUID();
    // The key is built by the server. The client's file name is stored as
    // metadata only and never becomes part of the key.
    const key = `uploads/${user.tenantId}/${id}`;
    const expiresIn = config.uploadUrlExpirySeconds;
    const requestId = req.requestId ?? 'unknown';
    const record: FileRecord = {
      id,
      tenantId: user.tenantId,
      ownerUserId: user.userId,
      filename: body.filename,
      contentType: body.contentType,
      size: body.size,
      sha256: body.sha256,
      storageKey: key,
      location: 's3',
      status: 'pending',
      createdAt: new Date().toISOString(),
    };

    if (body.size > config.multipartThresholdBytes) {
      await startMultipart(res, config, repo, storage, record, user.userId, requestId);
      return;
    }

    const expiresAt = new Date(Date.now() + expiresIn * 1000);
    if (body.method === 'POST') {
      record.uploadMethod = 'POST';
      const presigned = await storage.presignPost(key, body.contentType, body.sha256, body.size, expiresIn);
      repo.create(record);
      logUrlIssued({ userId: user.userId, key, operation: 'upload_post', expiresAt, requestId });
      // If S3 rejects or the policy expires, the client requests a new form
      // with POST /api/uploads. It must not resubmit the old one.
      res.status(201).json({
        file_id: id,
        method: 'POST',
        url: presigned.url,
        fields: presigned.fields,
        expires_at: expiresAt.toISOString(),
      });
      return;
    }

    record.uploadMethod = 'PUT';
    const url = await storage.presignPut(key, body.contentType, body.sha256, expiresIn);
    repo.create(record);
    logUrlIssued({ userId: user.userId, key, operation: 'upload_put', expiresAt, requestId });
    // If S3 returns 403 for this URL (expired, or SignatureDoesNotMatch), the
    // client requests a new URL with POST /api/uploads. Never retry this URL.
    res.status(201).json({
      file_id: id,
      method: 'PUT',
      url,
      headers: {
        'Content-Type': body.contentType,
        'x-amz-checksum-sha256': body.sha256,
        'x-amz-tagging': taggingQuery(TAG_PENDING),
      },
      expires_at: expiresAt.toISOString(),
    });
  };
}

/** Creates the multipart upload and responds with one URL per part. */
async function startMultipart(
  res: Response,
  config: AppConfig,
  repo: FileRepository,
  storage: S3Storage,
  record: FileRecord,
  userId: string,
  requestId: string,
): Promise<void> {
  const partSize = config.multipartPartSizeBytes;
  const partCount = Math.ceil(record.size / partSize);
  if (partCount > MAX_MULTIPART_PARTS) {
    throw new HttpError(413, 'File too large');
  }
  record.uploadMethod = 'MULTIPART';
  record.uploadId = await storage.createMultipart(record.storageKey, record.contentType);
  try {
    const numbers = Array.from({ length: partCount }, (_, i) => i + 1);
    const { parts, expiresAt } = await issuePartUrls(storage, record, userId, numbers, config.uploadUrlExpirySeconds, requestId);
    repo.create(record);
    // If a part URL expires or is rejected, the client must not retry it. It
    // asks POST /api/uploads/:id/parts for fresh URLs for the parts it has not
    // uploaded yet and keeps the parts already uploaded.
    res.status(201).json({
      file_id: record.id,
      method: 'MULTIPART',
      parts,
      part_size: partSize,
      expires_at: expiresAt.toISOString(),
    });
  } catch (err) {
    await storage
      .abortMultipart(record.storageKey, record.uploadId)
      .catch((abortErr) => console.error('AbortMultipartUpload failed', abortErr));
    throw err;
  }
}

/** Handles POST /api/uploads/:id/parts. */
function refreshPartUrls(config: AppConfig, repo: FileRepository, storage: S3Storage): RequestHandler {
  return async (req: Request, res: Response): Promise<void> => {
    const user = currentUser(req);
    const numbers = parsePartNumbers(req.body);
    const record = getPending(repo, String(req.params.id), user.tenantId, user.userId);
    if (record.uploadMethod !== 'MULTIPART' || !record.uploadId) {
      throw new HttpError(409, 'Upload is not multipart');
    }
    const partCount = Math.ceil(record.size / config.multipartPartSizeBytes);
    if (numbers[numbers.length - 1] > partCount) {
      throw new HttpError(422, `part numbers must not exceed ${partCount}`);
    }
    const { parts, expiresAt } = await issuePartUrls(
      storage,
      record,
      user.userId,
      numbers,
      config.uploadUrlExpirySeconds,
      req.requestId ?? 'unknown',
    );
    res.json({ file_id: record.id, parts, expires_at: expiresAt.toISOString() });
  };
}

/** Parses the parts list of a complete request into S3's format, sorted by part number. */
function parseCompletedParts(body: unknown): S3Part[] {
  const parts = (body as { parts?: unknown } | null | undefined)?.parts;
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new HttpError(422, 'parts are required');
  }
  const result = parts.map((raw): S3Part => {
    const part = raw as { part_number?: unknown; etag?: unknown; checksum_sha256?: unknown };
    if (
      typeof part.part_number !== 'number' ||
      !Number.isInteger(part.part_number) ||
      part.part_number < 1 ||
      part.part_number > MAX_MULTIPART_PARTS ||
      typeof part.etag !== 'string' ||
      part.etag.length === 0
    ) {
      throw new HttpError(422, 'each part needs a part_number (1..10000) and an etag');
    }
    const item: S3Part = { ETag: part.etag, PartNumber: part.part_number };
    if (typeof part.checksum_sha256 === 'string' && part.checksum_sha256) {
      item.ChecksumSHA256 = part.checksum_sha256;
    }
    return item;
  });
  return result.sort((a, b) => a.PartNumber - b.PartNumber);
}

/** Marks a record rejected and tags its object for lifecycle expiry. */
async function reject(repo: FileRepository, storage: S3Storage, record: FileRecord): Promise<void> {
  repo.updateStatus(record.id, 'rejected');
  try {
    await storage.setStatusTag(record.storageKey, TAG_REJECTED);
  } catch (err) {
    // The record is already rejected. The pending tag still expires the object.
    console.error(`Could not tag ${record.storageKey} as rejected`, err);
  }
}

/** Returns the SDK error name, if the value looks like an error. */
function errorName(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null ? (err as { name?: string }).name : undefined;
}

/**
 * Handles POST /api/uploads/:id/complete. Verifies the object with HeadObject
 * (size, and checksum for single-request uploads) before marking it ready.
 */
function completeUpload(repo: FileRepository, storage: S3Storage): RequestHandler {
  return async (req: Request, res: Response): Promise<void> => {
    const user = currentUser(req);
    const record = getPending(repo, String(req.params.id), user.tenantId, user.userId);

    if (record.uploadMethod === 'MULTIPART') {
      const parts = parseCompletedParts(req.body);
      try {
        await storage.completeMultipart(record.storageKey, record.uploadId as string, parts);
      } catch (err) {
        // NoSuchUpload means an earlier call already completed the upload, so
        // fall through to the HeadObject check. Anything else is fatal.
        if (errorName(err) !== 'NoSuchUpload') {
          console.error('CompleteMultipartUpload failed', err);
          throw new HttpError(422, 'Could not complete upload');
        }
      }
    }

    let head;
    try {
      head = await storage.head(record.storageKey);
    } catch (err) {
      console.debug(`HeadObject failed for ${record.storageKey}`, err);
      throw new HttpError(409, 'Object not found in S3 yet');
    }

    if (head.ContentLength !== record.size) {
      await reject(repo, storage, record);
      throw new HttpError(422, 'Uploaded size does not match');
    }
    // Multipart objects carry a composite checksum, so only compare it for
    // single-request uploads.
    if (record.uploadMethod !== 'MULTIPART' && head.ChecksumSHA256 && head.ChecksumSHA256 !== record.sha256) {
      await reject(repo, storage, record);
      throw new HttpError(422, 'Uploaded checksum does not match');
    }

    try {
      await storage.setStatusTag(record.storageKey, TAG_READY);
    } catch (err) {
      console.error(`Could not tag ${record.storageKey} as ready`, err);
      throw new HttpError(502, 'Could not update object tag');
    }
    repo.updateStatus(record.id, 'ready');
    res.json({ file_id: record.id, status: 'ready' });
  };
}

/** Handles DELETE /api/uploads/:id. */
function cancelUpload(repo: FileRepository, storage: S3Storage): RequestHandler {
  return async (req: Request, res: Response): Promise<void> => {
    const user = currentUser(req);
    const record = getPending(repo, String(req.params.id), user.tenantId, user.userId);
    if (record.uploadMethod === 'MULTIPART' && record.uploadId) {
      await storage.abortMultipart(record.storageKey, record.uploadId);
    }
    repo.updateStatus(record.id, 'cancelled');
    res.json({ file_id: record.id, status: 'cancelled' });
  };
}

/** Handles GET /api/files/:id/download-url. */
function getDownloadUrl(config: AppConfig, repo: FileRepository, storage: S3Storage): RequestHandler {
  return async (req: Request, res: Response): Promise<void> => {
    const user = currentUser(req);
    const record = repo.getForOwner(String(req.params.id), user.tenantId, user.userId);
    if (!record || record.status !== 'ready') {
      throw new HttpError(404, 'File not found');
    }
    if (record.location !== 's3') {
      throw new HttpError(409, 'File is not in S3 yet; download it with GET /files/{id}');
    }
    const expiresIn = config.downloadUrlExpirySeconds;
    const expiresAt = new Date(Date.now() + expiresIn * 1000);
    const url = await storage.presignGet(record.storageKey, record.filename, record.contentType, expiresIn);
    logUrlIssued({
      userId: user.userId,
      key: record.storageKey,
      operation: 'download',
      expiresAt,
      requestId: req.requestId ?? 'unknown',
    });
    // If this URL expires or is rejected, call this endpoint again for a new
    // one. Never retry the same URL.
    res.json({ url, expires_at: expiresAt.toISOString() });
  };
}
