// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * In-memory file metadata store.
 *
 * A Map keeps the sample free of native modules and independent of the Node
 * version. Data is lost when the process exits. Replace this class with your
 * own database access code.
 */

export type FileStatus = 'pending' | 'ready' | 'cancelled' | 'rejected';
export type UploadMethod = 'PUT' | 'POST' | 'MULTIPART';

/** Metadata for one stored file. */
export interface FileRecord {
  id: string;
  tenantId: string;
  ownerUserId: string;
  filename: string;
  contentType: string;
  size: number;
  sha256?: string;
  storageKey: string;
  location: 'local' | 's3';
  status: FileStatus;
  uploadMethod?: UploadMethod;
  uploadId?: string;
  createdAt: string;
}

/** Public view of a file record. */
export interface FileInfo {
  id: string;
  filename: string;
  content_type: string;
  size: number;
  status: FileStatus;
  created_at: string;
}

/**
 * Converts a record to its public JSON shape.
 *
 * @param record The stored record.
 */
export function toFileInfo(record: FileRecord): FileInfo {
  return {
    id: record.id,
    filename: record.filename,
    content_type: record.contentType,
    size: record.size,
    status: record.status,
    created_at: record.createdAt,
  };
}

/** Stores FileRecord objects. Every read is scoped to the owner within the tenant. */
export class FileRepository {
  private readonly records = new Map<string, FileRecord>();

  /** Adds a record. */
  create(record: FileRecord): void {
    this.records.set(record.id, { ...record });
  }

  /**
   * Fetches a record only if the given user owns it and it is in the given
   * tenant. Other users in the same tenant do not see it.
   *
   * @returns The record, or undefined if it is missing or belongs to someone else.
   */
  getForOwner(id: string, tenantId: string, userId: string): FileRecord | undefined {
    const record = this.records.get(id);
    return record && record.tenantId === tenantId && record.ownerUserId === userId ? { ...record } : undefined;
  }

  /** Lists the caller's own ready files, newest first. */
  listReadyForOwner(tenantId: string, userId: string): FileRecord[] {
    return [...this.records.values()]
      .filter((r) => r.tenantId === tenantId && r.ownerUserId === userId && r.status === 'ready')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => ({ ...r }));
  }

  /** Changes a record's status. */
  updateStatus(id: string, status: FileStatus): void {
    const record = this.records.get(id);
    if (record) {
      record.status = status;
    }
  }
}
