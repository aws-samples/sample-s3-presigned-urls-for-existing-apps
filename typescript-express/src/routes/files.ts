// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Existing file routes (POST /files, GET /files, GET /files/:id).
 *
 * These routes keep their original paths and behavior. Only the storage
 * backend behind them changes.
 */

import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import os from 'node:os';
import type { Request, RequestHandler, Response } from 'express';
import { Router } from 'express';
import multer from 'multer';
import { logUrlIssued } from '../lib/audit';
import { currentUser, HttpError } from '../lib/auth';
import type { AppConfig } from '../lib/config';
import { toFileInfo, type FileRecord, type FileRepository } from '../lib/db';
import { getStorage } from '../lib/storage';

/**
 * Creates the router for the existing /files routes.
 *
 * @param config Application settings.
 * @param repo Metadata repository.
 */
export function createFilesRouter(config: AppConfig, repo: FileRepository): Router {
  const upload = multer({
    dest: os.tmpdir(),
    limits: { fileSize: config.maxUploadSizeBytes, files: 1 },
    fileFilter: (_req, file, cb) => {
      if (!config.allowedContentTypes.includes(file.mimetype.toLowerCase())) {
        cb(new HttpError(415, 'Content type not allowed'));
        return;
      }
      cb(null, true);
    },
  });

  const router = Router();
  router.post('/files', upload.single('file'), uploadFile(config, repo));
  router.get('/files', listFiles(repo));
  router.get('/files/:id', downloadFile(config, repo));
  return router;
}

/** Handles POST /files: multipart upload through the server. */
function uploadFile(config: AppConfig, repo: FileRepository): RequestHandler {
  return async (req: Request, res: Response): Promise<void> => {
    const user = currentUser(req);
    const file = req.file;
    if (!file) {
      throw new HttpError(422, 'A file field named "file" is required');
    }
    try {
      const id = randomUUID();
      const key = `uploads/${user.tenantId}/${id}`;
      const contentType = file.mimetype.toLowerCase();
      await getStorage(config.storageBackend, config).save(file.path, key, contentType, file.size);
      const record: FileRecord = {
        id,
        tenantId: user.tenantId,
        ownerUserId: user.userId,
        filename: file.originalname || 'upload',
        contentType,
        size: file.size,
        storageKey: key,
        location: config.storageBackend,
        status: 'ready',
        createdAt: new Date().toISOString(),
      };
      repo.create(record);
      res.status(201).json(toFileInfo(record));
    } finally {
      await unlink(file.path).catch((err) => console.error('Could not remove temporary upload', err));
    }
  };
}

/** Handles GET /files: lists the caller's own ready files. */
function listFiles(repo: FileRepository): RequestHandler {
  return (req: Request, res: Response): void => {
    const user = currentUser(req);
    res.json(repo.listReadyForOwner(user.tenantId, user.userId).map(toFileInfo));
  };
}

/**
 * Handles GET /files/:id. Authentication and the owner check (user and tenant) run first.
 * S3-backed files get a 302 to a short-lived presigned URL. Files still on
 * local disk are streamed by the server.
 */
function downloadFile(config: AppConfig, repo: FileRepository): RequestHandler {
  return async (req: Request, res: Response): Promise<void> => {
    const user = currentUser(req);
    const id = String(req.params.id);
    const record = repo.getForOwner(id, user.tenantId, user.userId);
    if (!record || record.status !== 'ready') {
      throw new HttpError(404, 'File not found');
    }
    const expiresIn = config.downloadUrlExpirySeconds;
    await getStorage(record.location, config).sendDownload(res, record.storageKey, record.filename, record.contentType, expiresIn);
    if (record.location === 's3') {
      // If the browser reports that this URL expired or was rejected, it must
      // call GET /files/:id again for a new redirect. Never retry the same URL.
      logUrlIssued({
        userId: user.userId,
        key: record.storageKey,
        operation: 'download',
        expiresAt: new Date(Date.now() + expiresIn * 1000),
        requestId: req.requestId ?? 'unknown',
      });
    }
  };
}
