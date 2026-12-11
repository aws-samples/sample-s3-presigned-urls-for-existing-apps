# API contract

Both versions of the sample (Python and TypeScript) expose these endpoints. Requests carry `Authorization: Bearer <token>`. The sample maps tokens to user IDs with a development-only table. Replace it with your own authentication.

Every response includes an `X-Request-ID` header. The same ID appears in the audit log. Error responses are JSON with a `detail` field.

## Access and key layout

Access is owner-only in both versions. A user can list, download, complete, cancel or refresh parts only for files that user uploaded. Another user gets 404, including a user in the same tenant. Where the text below says "the caller's file", it means a file the caller owns.

The only difference between the versions is the object key layout:

- **Python (FastAPI):** `uploads/{user_id}/{uuid}`.
- **TypeScript (Express):** `uploads/{tenant_id}/{uuid}`. Each user belongs to a tenant. The tenant is part of the key and part of the access check (the file must be in the caller's tenant and owned by the caller). The same user ID in another tenant cannot reach the file.

## Existing endpoints (unchanged paths)

| Method and path | Purpose |
| --- | --- |
| `POST /files` | Upload through the server (`multipart/form-data`, field `file`). Returns 201 with file metadata. |
| `GET /files` | List the caller's ready files. |
| `GET /files/{id}` | Download. With the `s3` backend the server checks authentication and ownership, then returns **302** to a presigned GET URL. A file whose record says `location=local` is streamed from disk. |

Errors: 401 (no or unknown token), 404 (not found, not ready, or owned by someone else), 413 (too large), 415 (content type not allowed).

## New endpoints

All new endpoints require `STORAGE_BACKEND=s3`. With the `local` backend they return 409.

### `POST /api/uploads`

Creates a pending file record and returns what the client needs to send bytes to S3.

Request:

```json
{
  "filename": "photo.png",
  "content_type": "image/png",
  "size": 1048576,
  "sha256": "<base64 of the 32-byte SHA-256 digest>",
  "method": "PUT"
}
```

- `method` is `PUT` (default) or `POST`. Files larger than the multipart threshold (default 100 MB) always use multipart and ignore `method`.
- `filename` is stored for display and for the download name. It is never used in the object key. The server builds the key as `uploads/{user_id}/{uuid}` (Python) or `uploads/{tenant_id}/{uuid}` (TypeScript).
- `content_type` must be in the configured allowlist. `size` must not exceed the configured maximum.

Response 201, method `PUT`:

```json
{
  "file_id": "…",
  "method": "PUT",
  "url": "https://amzn-s3-demo-bucket.s3.amazonaws.com/uploads/…?X-Amz-…",
  "headers": {
    "Content-Type": "image/png",
    "x-amz-checksum-sha256": "…",
    "x-amz-tagging": "upload-status=pending"
  },
  "expires_at": "2025-01-01T12:05:00+00:00"
}
```

The client sends `PUT url` with the file as body and **exactly** the headers returned.

Response 201, method `POST`:

```json
{
  "file_id": "…",
  "method": "POST",
  "url": "https://amzn-s3-demo-bucket.s3.amazonaws.com/",
  "fields": {
    "key": "…",
    "Content-Type": "image/png",
    "x-amz-checksum-algorithm": "SHA256",
    "x-amz-checksum-sha256": "…",
    "tagging": "<Tagging>…upload-status=pending…</Tagging>",
    "policy": "…"
  },
  "expires_at": "…"
}
```

The client submits a `multipart/form-data` form to `url` with every field in `fields` first and the file last. The policy fixes the content length to the declared size and requires the declared Content-Type, checksum and tag.

Response 201, method `MULTIPART`:

```json
{
  "file_id": "…",
  "method": "MULTIPART",
  "parts": [ { "part_number": 1, "url": "…" }, { "part_number": 2, "url": "…" } ],
  "part_size": 16777216,
  "expires_at": "…"
}
```

The client sends each part with `PUT` to its URL (`part_size` bytes each, the last part may be smaller) and keeps the `ETag` response header of each part. The bucket's CORS rule exposes `ETag` to browsers. Parts can be uploaded in any order and in parallel.

Errors: 401, 409 (backend is not `s3`), 413 (over the size limit), 415 (content type not allowed), 422 (invalid body, for example a bad `sha256` or a file name containing `/`).

### `POST /api/uploads/{id}/parts`

Returns fresh presigned `UploadPart` URLs for a pending multipart upload. Use it when part URLs expired or were rejected. Parts that were already uploaded stay in S3, so ask only for the parts that are missing.

Request:

```json
{ "part_numbers": [3, 4] }
```

Part numbers must be between 1 and 10000 and must not exceed the planned part count (`ceil(size / part_size)`). Duplicates are ignored.

Response 200:

```json
{ "file_id": "…", "parts": [ { "part_number": 3, "url": "…" }, { "part_number": 4, "url": "…" } ], "expires_at": "…" }
```

URLs expire after the same upload expiry as `POST /api/uploads`. Each URL issued is written to the audit log.

Errors: 401; 404 (not the caller's upload); 409 (upload is not pending, or is not multipart); 422 (invalid or too-high part number).

### `POST /api/uploads/{id}/complete`

Verifies the object and marks the file `ready`.

Request body: `{}` for PUT and POST. For multipart:

```json
{ "parts": [ { "part_number": 1, "etag": "\"…\"", "checksum_sha256": "optional" } ] }
```

The server calls `CompleteMultipartUpload` (multipart only), then `HeadObject`. It compares the size, and the SHA-256 checksum when S3 returns one for a single-request upload. If they match, the server sets the object tag `upload-status=ready`. If they do not match, it sets `upload-status=rejected` (see "Cleanup of rejected and abandoned objects"). Calling complete again after a multipart upload was already completed skips the completion step and runs the checks.

Response 200: `{ "file_id": "…", "status": "ready" }`

Errors: 401; 404 (not the caller's upload); 409 (upload is no longer pending, or the object is not in S3 yet; upload it and call again); 422 (size or checksum mismatch, in which case the record becomes `rejected`, or parts are missing).

### `DELETE /api/uploads/{id}`

Cancels a pending upload. Multipart uploads are aborted with `AbortMultipartUpload`. The record becomes `cancelled`.

Response 200: `{ "file_id": "…", "status": "cancelled" }`

Errors: 401, 404, 409 (upload is not pending).

### `GET /api/files/{id}/download-url`

Returns a presigned GET URL for a ready file the caller owns. The URL sets `response-content-disposition` (the original file name) and `response-content-type`.

Response 200: `{ "url": "…", "expires_at": "…" }`

Errors: 401; 404 (not found, not ready, or not the caller's); 409 (file is still on local disk; use `GET /files/{id}`).

## Cleanup of rejected and abandoned objects

The signing role cannot delete objects. Instead, the server tags objects and bucket lifecycle rules remove them:

| Tag `upload-status` | Set when | Lifecycle rule |
| --- | --- | --- |
| `pending` | At upload: signed into the presigned PUT (`x-amz-tagging` header), the `tagging` field of the presigned POST, and `CreateMultipartUpload` | Expire after 2 days |
| `ready` | `complete` succeeds | None |
| `rejected` | `complete` finds a size or checksum mismatch | Expire after 1 day |

Notes:

- The signing role needs `s3:PutObjectTagging` on `uploads/*` for the tag in the upload and for the tag changes in `complete`. It does not need `s3:DeleteObject`.
- Call `complete` within 2 days of the upload. An object still tagged `pending` after 2 days is eligible for expiry, and `complete` then returns 409 because the object is gone. Lifecycle rules run asynchronously, so removal can lag by a day or more.
- Cancelling a PUT or POST upload only marks the record cancelled. If the client already sent bytes, the `pending` tag expires the object. Cancelling a multipart upload aborts it.
- The bucket also aborts incomplete multipart uploads after 1 day.
- With versioning on, the lifecycle rules also expire noncurrent versions after the same period.

## Expiry

- Upload and download URLs last 300 seconds by default.
- Set `UPLOAD_URL_EXPIRY_SECONDS` and `DOWNLOAD_URL_EXPIRY_SECONDS` to change this. The maximum is 604800 seconds (7 days). The server refuses to start with a larger value.
- A URL signed with temporary credentials (for example from an IAM role) stops working when those credentials expire, even if the URL's own expiry is later.

## Expired or rejected URLs: request a fresh one

If S3 answers 403 because a URL expired, or rejects the request for any other reason, **request a new URL from the API. Never retry the same URL.**

- Download: call `GET /api/files/{id}/download-url` (or `GET /files/{id}`) again.
- Single upload (PUT or POST): call `POST /api/uploads` again. This creates a new file record. Cancel the old one with `DELETE /api/uploads/{id}`.
- Multipart upload: call `POST /api/uploads/{id}/parts` with the part numbers that are not uploaded yet, and keep the parts already uploaded. Cancel and restart only if the upload itself failed.

## S3 error codes you may see

These responses come from S3, not from the API. They were verified against S3 with both apps.

| What the client did | S3 response |
| --- | --- |
| POST: file larger than the declared size (outside `content-length-range`) | 400 `EntityTooLarge` |
| POST: `Content-Type` field differs from the signed policy | 403 `AccessDenied`, "Invalid according to Policy: Policy Condition failed" |
| POST or PUT: body does not match the signed `x-amz-checksum-sha256` | 400 `BadDigest` |
| PUT: `Content-Type` differs from the signed value | 403 `SignatureDoesNotMatch` |
| PUT: a signed header is missing (`x-amz-tagging` or `x-amz-checksum-sha256`) | 403 `SignatureDoesNotMatch` |
| Upload or download URL used after it expired | 403 `AccessDenied`, "Request has expired" |
| Part uploaded after the multipart upload was cancelled | 404 `NoSuchUpload` |

A 403 or 400 from S3 never means "retry the same URL". Ask the API for a new URL.

## Audit log

Each time the server issues a URL it writes one JSON line to the `app.audit` logger with `user_id`, `key`, `operation` (`upload_put`, `upload_post`, `upload_part`, `download`), `expires_at`, `link_id` (a UUID) and `request_id`. Multipart uploads write one line per part URL.

## Common causes of `SignatureDoesNotMatch`

- The request sends a `Content-Type` that differs from the one that was signed (403 `SignatureDoesNotMatch`). Send the exact `Content-Type` returned in `headers`. Browsers and HTTP libraries can add a charset, so set it explicitly.
- The `x-amz-checksum-sha256` header is missing (403 `SignatureDoesNotMatch`), or its value is not the digest declared in `POST /api/uploads`.
- The `x-amz-tagging` header is missing or differs from `upload-status=pending`. For POST, the `tagging` field must be unchanged.
- The client adds, removes or changes a signed header, or changes the URL (query string, key, or encoding).
- The file's actual SHA-256 differs from the declared one. This is not a signature error. S3 rejects the upload with 400 `BadDigest`.
- For POST uploads, form fields are changed or sent after the file field.

## Clock

Only the server signs URLs, so the client's clock does not affect the signature. The server's clock must be accurate. Run time synchronization on the host, such as the Amazon Time Sync Service on Amazon EC2. A server clock that is off by more than a few minutes produces URLs that S3 treats as expired or not yet valid.
