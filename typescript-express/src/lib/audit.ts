// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Audit logging for presigned URL issuance.
 */

import { randomUUID } from 'node:crypto';

// TODO: linkId cannot be matched exactly to an S3 or CloudTrail event, because the
// app signs every URL with its own credentials. For an exact join, sign each
// issuance with its own STS role session and record the signing session ARN here.
// See "Matching issuance to use" in docs/faq.md and
// https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html

/** What the audit log records about one issued URL. */
export interface AuditEvent {
  userId: string;
  key: string;
  /** One of upload_put, upload_post, upload_part, download. */
  operation: string;
  expiresAt: Date;
  requestId: string;
}

/**
 * Writes one JSON audit line for a presigned URL that was issued.
 *
 * The line goes to stdout with console.log so it can be collected separately
 * from the diagnostic output on stderr.
 *
 * @param event Details of the issued URL.
 * @returns The link ID written to the log.
 */
export function logUrlIssued(event: AuditEvent): string {
  const linkId = randomUUID();
  console.log(
    JSON.stringify({
      user_id: event.userId,
      key: event.key,
      operation: event.operation,
      expires_at: event.expiresAt.toISOString(),
      link_id: linkId,
      request_id: event.requestId,
    }),
  );
  return linkId;
}
