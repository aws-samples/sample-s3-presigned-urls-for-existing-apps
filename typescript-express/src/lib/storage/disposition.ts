// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Helper for the Content-Disposition header.
 */

/**
 * Builds an attachment Content-Disposition header value.
 *
 * @param filename Original file name.
 * @returns A value with an ASCII fallback and an RFC 5987 UTF-8 name.
 */
export function buildContentDisposition(filename: string): string {
  const ascii = filename.replace(/[^A-Za-z0-9._ -]/g, '_') || 'download';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
