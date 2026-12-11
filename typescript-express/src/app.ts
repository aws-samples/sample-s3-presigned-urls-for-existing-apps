// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Builds the Express app. Kept separate from server.ts so tests can import it
 * without opening a listening socket.
 */

import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { authenticate, HttpError } from './lib/auth';
import type { AppConfig } from './lib/config';
import { FileRepository } from './lib/db';
import { createFilesRouter } from './routes/files';
import { createTransfersRouter } from './routes/transfers';

/** Assigns a request ID, used in audit logs, and returns it in X-Request-ID. */
function assignRequestId(req: Request, res: Response, next: NextFunction): void {
  req.requestId = randomUUID();
  res.setHeader('X-Request-ID', req.requestId);
  next();
}

/** Turns errors into JSON responses with a `detail` field. */
function handleError(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ detail: err.detail });
    return;
  }
  if (err instanceof multer.MulterError) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 422;
    res.status(status).json({ detail: err.message });
    return;
  }
  const status = (err as { status?: number } | null)?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    // Client errors raised by Express itself, such as malformed JSON.
    res.status(status).json({ detail: 'Invalid request' });
    return;
  }
  console.error('Unhandled error', err);
  res.status(500).json({ detail: 'Internal server error' });
}

/**
 * Creates the Express application.
 *
 * @param config Validated application settings.
 * @param repo Metadata repository. Tests pass their own to inspect state.
 */
export function createApp(config: AppConfig, repo: FileRepository = new FileRepository()): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(assignRequestId);
  app.use(authenticate(config));
  app.use(express.json({ limit: '1mb' }));
  app.use(createFilesRouter(config, repo));
  app.use('/api', createTransfersRouter(config, repo));
  app.use(handleError);
  return app;
}
