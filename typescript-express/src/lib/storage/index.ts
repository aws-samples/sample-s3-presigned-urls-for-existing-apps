// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Storage interface and backend selection.
 */

import type { Response } from 'express';
import type { AppConfig } from '../config';
import { LocalStorage } from './local';
import { S3Storage } from './s3';

/** Implemented by the local and S3 backends. */
export interface StorageBackend {
  /**
   * Stores a file that multer already wrote to a temporary path.
   *
   * @param tempPath Path of the temporary file.
   * @param key Server-generated storage key.
   * @param contentType Media type of the file.
   * @param size Size of the file in bytes.
   */
  save(tempPath: string, key: string, contentType: string, size: number): Promise<void>;

  /**
   * Sends a stored file: a stream (local) or a 302 redirect (S3).
   *
   * @param res Express response.
   * @param key Storage key.
   * @param filename Original file name for Content-Disposition.
   * @param contentType Media type to serve.
   * @param expiresIn Lifetime in seconds for backends that issue URLs.
   * @throws HttpError 404 if the file is missing.
   */
  sendDownload(res: Response, key: string, filename: string, contentType: string, expiresIn: number): Promise<void>;
}

/**
 * Returns the backend for a storage location.
 *
 * @param location "local" or "s3".
 * @param config Application settings.
 */
export function getStorage(location: 'local' | 's3', config: AppConfig): StorageBackend {
  return location === 's3' ? new S3Storage(config.s3Bucket) : new LocalStorage(config.localStorageDir);
}
