// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Amazon S3 storage backend and presigned URL helpers.
 */

import { createReadStream } from 'node:fs';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
  UploadPartCommand,
  type HeadObjectCommandOutput,
} from '@aws-sdk/client-s3';
import { createPresignedPost, type PresignedPostOptions } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Response } from 'express';
import { buildContentDisposition } from './disposition';
import type { StorageBackend } from './index';

export const TAG_KEY = 'upload-status';
export const TAG_PENDING = 'pending';
export const TAG_READY = 'ready';
export const TAG_REJECTED = 'rejected';

// One client for this module. Credentials come from the default AWS credential
// provider chain (for example a task or instance role). Signing happens
// locally, so no network call is made until a request is sent to S3.
const s3Client = new S3Client({ region: process.env.AWS_REGION ?? 'us-east-1' });

/**
 * Builds the tag set string used in the x-amz-tagging header.
 *
 * @param status Value for the upload-status tag.
 */
export function taggingQuery(status: string): string {
  return `${TAG_KEY}=${status}`;
}

/**
 * Builds the XML tag set used in the presigned POST "tagging" field.
 *
 * @param status Value for the upload-status tag.
 */
export function taggingXml(status: string): string {
  return `<Tagging><TagSet><Tag><Key>${TAG_KEY}</Key><Value>${status}</Value></Tag></TagSet></Tagging>`;
}

/** One uploaded part, in the shape CompleteMultipartUpload expects. */
export interface S3Part {
  ETag: string;
  PartNumber: number;
  ChecksumSHA256?: string;
}

/** Stores files in S3 and issues presigned URLs for them. */
export class S3Storage implements StorageBackend {
  /** @param bucket Name of the bucket. */
  constructor(private readonly bucket: string) {}

  /** Uploads a file through the server (the legacy POST /files path). */
  async save(tempPath: string, key: string, contentType: string, size: number): Promise<void> {
    await s3Client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: createReadStream(tempPath),
        ContentType: contentType,
        ContentLength: size,
      }),
    );
  }

  /** Redirects to a short-lived presigned GET URL. The redirect must not be cached. */
  async sendDownload(res: Response, key: string, filename: string, contentType: string, expiresIn: number): Promise<void> {
    const url = await this.presignGet(key, filename, contentType, expiresIn);
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, url);
  }

  /**
   * Creates a presigned GET URL with a download name and content type.
   *
   * @param key Object key.
   * @param filename Original file name for response-content-disposition.
   * @param contentType Value for response-content-type.
   * @param expiresIn URL lifetime in seconds.
   */
  presignGet(key: string, filename: string, contentType: string, expiresIn: number): Promise<string> {
    return getSignedUrl(
      s3Client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentDisposition: buildContentDisposition(filename),
        ResponseContentType: contentType,
      }),
      { expiresIn },
    );
  }

  /**
   * Creates a presigned PUT URL that signs Content-Type, the checksum and the
   * pending tag. The client must send these headers with the same values, or
   * S3 returns SignatureDoesNotMatch.
   *
   * @param key Object key.
   * @param contentType Media type to sign.
   * @param sha256 Base64 SHA-256 digest to sign.
   * @param expiresIn URL lifetime in seconds.
   */
  presignPut(key: string, contentType: string, sha256: string, expiresIn: number): Promise<string> {
    return getSignedUrl(
      s3Client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
        ChecksumSHA256: sha256,
        Tagging: taggingQuery(TAG_PENDING),
      }),
      {
        expiresIn,
        // Keep these as signed headers instead of moving them into the query
        // string, so the client has to send them.
        signableHeaders: new Set(['content-type']),
        unhoistableHeaders: new Set(['x-amz-checksum-sha256', 'x-amz-tagging']),
      },
    );
  }

  /**
   * Creates a presigned POST whose policy pins size, type, checksum and tag.
   *
   * @param key Object key.
   * @param contentType Media type the form must send.
   * @param sha256 Base64 SHA-256 digest the form must send.
   * @param size Exact object size in bytes.
   * @param expiresIn Policy lifetime in seconds.
   * @returns The form action URL and the fields to send.
   */
  presignPost(
    key: string,
    contentType: string,
    sha256: string,
    size: number,
    expiresIn: number,
  ): Promise<{ url: string; fields: Record<string, string> }> {
    const tagging = taggingXml(TAG_PENDING);
    // S3 requires every form field, except x-amz-signature, file, policy and fields
    // that start with x-ignore-, to appear in the policy conditions. That is why
    // tagging and the two checksum fields each have a condition.
    // See https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-HTTPPOSTConstructPolicy.html
    // Verified against Amazon S3: S3 accepts the exact-match tagging condition and
    // the checksum fields (it answered 204).
    const conditions: NonNullable<PresignedPostOptions['Conditions']> = [
      ['content-length-range', size, size],
      { 'Content-Type': contentType },
      { 'x-amz-checksum-algorithm': 'SHA256' },
      { 'x-amz-checksum-sha256': sha256 },
      { tagging },
    ];
    return createPresignedPost(s3Client, {
      Bucket: this.bucket,
      Key: key,
      Fields: {
        'Content-Type': contentType,
        'x-amz-checksum-algorithm': 'SHA256',
        'x-amz-checksum-sha256': sha256,
        tagging,
      },
      Conditions: conditions,
      Expires: expiresIn,
    });
  }

  /**
   * Starts a multipart upload tagged upload-status=pending.
   *
   * @returns The multipart upload ID.
   */
  async createMultipart(key: string, contentType: string): Promise<string> {
    const response = await s3Client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
        Tagging: taggingQuery(TAG_PENDING),
      }),
    );
    if (!response.UploadId) {
      throw new Error('CreateMultipartUpload returned no UploadId');
    }
    return response.UploadId;
  }

  /** Creates a presigned UploadPart URL. */
  presignPart(key: string, uploadId: string, partNumber: number, expiresIn: number): Promise<string> {
    return getSignedUrl(
      s3Client,
      new UploadPartCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }),
      { expiresIn },
    );
  }

  /** Finishes a multipart upload. Parts must be sorted by PartNumber. */
  async completeMultipart(key: string, uploadId: string, parts: S3Part[]): Promise<void> {
    await s3Client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: parts },
      }),
    );
  }

  /** Aborts a multipart upload and frees its stored parts. */
  async abortMultipart(key: string, uploadId: string): Promise<void> {
    await s3Client.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }));
  }

  /**
   * Replaces the object's tag set with upload-status=<status>. Lifecycle rules
   * expire "rejected" and "pending" objects, so the signing role needs no
   * delete permission.
   */
  async setStatusTag(key: string, status: string): Promise<void> {
    await s3Client.send(
      new PutObjectTaggingCommand({
        Bucket: this.bucket,
        Key: key,
        Tagging: { TagSet: [{ Key: TAG_KEY, Value: status }] },
      }),
    );
  }

  /**
   * Reads object metadata, including the checksum when S3 has one.
   *
   * @throws The SDK error (name "NotFound") if the object does not exist.
   */
  head(key: string): Promise<HeadObjectCommandOutput> {
    return s3Client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key, ChecksumMode: 'ENABLED' }));
  }
}
