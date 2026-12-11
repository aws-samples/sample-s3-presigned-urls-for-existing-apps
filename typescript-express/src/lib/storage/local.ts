// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Local disk storage backend (the original behavior of the app).
 */

import { createReadStream } from 'node:fs';
import { copyFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import { HttpError } from '../auth';
import { buildContentDisposition } from './disposition';
import type { StorageBackend } from './index';

/** Stores files under a root directory on local disk. */
export class LocalStorage implements StorageBackend {
  private readonly root: string;

  /** @param root Directory that holds all files. */
  constructor(root: string) {
    this.root = path.resolve(root);
  }

  private pathFor(key: string): string {
    const resolved = path.resolve(this.root, key);
    if (!resolved.startsWith(this.root + path.sep)) {
      throw new Error('Storage key resolves outside the storage root');
    }
    return resolved;
  }

  /** Copies the temporary upload into the storage root. */
  async save(tempPath: string, key: string): Promise<void> {
    const target = this.pathFor(key);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(tempPath, target);
  }

  /** Streams the file from disk. */
  async sendDownload(res: Response, key: string, filename: string, contentType: string): Promise<void> {
    const target = this.pathFor(key);
    const info = await stat(target).catch(() => undefined);
    if (!info?.isFile()) {
      throw new HttpError(404, 'File not found');
    }
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(info.size));
    res.setHeader('Content-Disposition', buildContentDisposition(filename));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    await pipeline(createReadStream(target), res);
  }
}
