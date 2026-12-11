# FAQ

## When should I use presigned URLs instead of a signing library like itsdangerous or my own HMAC tokens?

A signing library or HMAC token proves that your app issued a link, but your app still has to receive the request, check the token and send the bytes. That is fine for links that point at your own routes, such as email confirmation or password reset links.

A presigned URL is checked by Amazon S3 itself. The browser sends the bytes straight to S3 and gets them straight back, so your app does not carry the traffic, does not hold large uploads in memory or on disk, and does not need its own multipart code for big files. Use presigned URLs when the file lives in S3 and you want the transfer to bypass your servers. Keep your own tokens for anything that must run your own logic on every request, such as one-time links, per-request quotas, or content you transform on the way out.

In this sample the two work together: your app does the access check, then hands out a presigned URL.

## Presigned URLs or CloudFront signed URLs and cookies: which one, and when?

Use S3 presigned URLs for uploads, and for private downloads that are occasional or low volume. They need no extra service, work with a single bucket, and the app signs them on demand. A presigned URL can be valid for at most 7 days, and it stops working earlier if the credentials that signed it expire.

Use [CloudFront signed URLs or signed cookies](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PrivateContent.html) when downloads are frequent or global and you want caching at edge locations, a custom domain, AWS WAF, or one signed cookie that covers many files (for example a video player loading many segments). CloudFront signed URLs can also restrict by IP address and start time. They take more setup: a distribution, origin access control for the bucket, and a CloudFront key group.

A common split is CloudFront for downloads and S3 presigned URLs for uploads. This sample uses S3 presigned URLs for both to keep the moving parts small.

## Can a presigned URL be used once, or be revoked?

No. A presigned URL can be used many times until it expires, and there is no way to revoke one URL on its own. See [Sharing objects with presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html).

What you can do:

- **Keep expiry short.** The default here is 300 seconds. This is the main control.
- **Rely on the signing credential.** A URL stops working early if the credential that signed it expires, or is revoked, deleted or deactivated. With role credentials, a URL cannot outlive the role session. An `AssumeRole` session lasts 1 hour by default, EC2 instance-profile credentials last about 6 hours, and ECS task credentials are rotated.
- **Revoke every URL a role signed.** For URLs signed with role credentials, attach a policy to the role that denies access to sessions issued before a time you choose, using a `DateLessThan` condition on `aws:TokenIssueTime`. The IAM console's "Revoke active sessions" button does the same thing. This invalidates all sessions of that role issued before that time, so it invalidates every URL they signed, not one link. See [Revoking IAM role temporary security credentials](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_revoke-sessions.html).

  ```json
  {
    "Effect": "Deny",
    "Action": "*",
    "Resource": "*",
    "Condition": { "DateLessThan": { "aws:TokenIssueTime": "2030-01-01T00:00:00Z" } }
  }
  ```
- **Cap how old a signature can be.** A bucket policy that denies requests when the `s3:signatureAge` condition key is greater than a number of milliseconds rejects URLs signed longer ago than that, even if the URL's own expiry is later.
- **For one-time or individually revocable downloads, keep an authenticated hop in your app.** Give the user a link to your own route. When it is opened, your app checks and marks the link used, then redirects to a presigned URL that lasts a few seconds. This is how `GET /files/{id}` works in this sample, so you can add a one-time check there.

S3 checks the expiry when a request starts. A download that is already in progress finishes after the URL expires, but a resumed download after the expiry fails.

## Why do I get SignatureDoesNotMatch?

S3 recomputes the signature from the request it received. If the request differs from what was signed, the signatures differ. The usual causes:

- The `Content-Type` sent is not the one that was signed. Send the exact value from the `headers` the API returned. Some HTTP clients add a character set.
- A signed header is missing or changed: `x-amz-checksum-sha256`, or `x-amz-tagging` (it must be `upload-status=pending`). Leaving out either header gives `SignatureDoesNotMatch`.
- The HTTP method differs from the one that was signed (for example GET with a URL signed for PUT), or the query string was changed, reordered or re-encoded.
- A proxy, gateway or client library rewrites headers or the query string on the way to S3.
- The URL was changed (key or encoding).
- For POST uploads, form fields were edited, or fields come after the file.

On clocks: the clock that matters is the signer's, which here is your server. Keep the server on NTP, for example with the Amazon Time Sync Service on Amazon EC2. If it is off by more than a few minutes, S3 may treat a URL as expired or not yet valid. The client's clock does not affect the signature.

A body that does not match the signed checksum fails differently, with 400 `BadDigest`. If a URL has expired, S3 returns 403 `AccessDenied` with the message "Request has expired". In every case, ask the API for a new URL. Do not retry the same URL.

These S3 responses were verified against S3 with both apps:

| What the client did | S3 response |
| --- | --- |
| POST: file larger than the declared size (outside `content-length-range`) | 400 `EntityTooLarge` |
| POST: `Content-Type` field differs from the signed policy | 403 `AccessDenied`, "Invalid according to Policy: Policy Condition failed" |
| POST or PUT: body does not match the signed `x-amz-checksum-sha256` | 400 `BadDigest` |
| PUT: `Content-Type` differs from the signed value | 403 `SignatureDoesNotMatch` |
| PUT: a signed header is missing (`x-amz-tagging` or `x-amz-checksum-sha256`) | 403 `SignatureDoesNotMatch` |
| Upload or download URL used after it expired | 403 `AccessDenied`, "Request has expired" |
| Part uploaded after the multipart upload was cancelled | 404 `NoSuchUpload` |


## How do I handle large files?

Files over the multipart threshold (100 MB by default) use S3 multipart upload. The API returns one presigned URL per part and the part size. The browser uploads the parts, in any order and in parallel, and keeps each part's `ETag` response header. Then it calls `complete` with the part numbers and ETags.

If a part URL expires or is rejected, call `POST /api/uploads/{id}/parts` with the part numbers that are still missing and use the new URLs. Parts that were already uploaded stay in S3 and do not need to be sent again. S3 requires parts of at least 5 MiB (except the last) and allows at most 10,000 parts per upload. See [Amazon S3 multipart upload limits](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html).

Finish the upload within a day. The bucket aborts incomplete multipart uploads after 1 day, which also frees the stored parts.

## How do I keep abandoned or rejected uploads from piling up?

The app never needs permission to delete objects. Instead it tags each object with `upload-status`:

- `pending` when the upload starts (signed into the URL).
- `ready` after `complete` verifies size and checksum.
- `rejected` if the size or checksum does not match.

[Lifecycle rules](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lifecycle-mgmt.html) on the bucket delete `rejected` objects after 1 day and `pending` objects after 2 days. A separate rule aborts incomplete multipart uploads after 1 day. Lifecycle runs asynchronously, so removal can lag. Complete your uploads within 2 days.

## How can I see who was issued a link, and who used it?

**Issuing.** Both apps write one JSON line per issued URL (fields `user_id`, `key`, `operation`, `expires_at`, `link_id`, `request_id`). Send these logs to your log service.

**Using, with CloudTrail.** Turn on [CloudTrail data events](https://docs.aws.amazon.com/AmazonS3/latest/userguide/cloudtrail-logging.html) for the bucket (`npx cdk deploy -c enableCloudTrail=true`). For a request made with a SigV4 presigned URL, the event has `additionalEventData.AuthenticationMethod` set to `QueryString` and `requestParameters.X-Amz-Expires` present. Check both, because `QueryString` can also match other query-authenticated requests. CloudTrail identifies the signer (the app's role), not the person who used the URL. Data events are off by default and cost extra per event.

**Using, with server access logs.** S3 server access logs also record presigned requests (authentication type `QueryString`). They are delivered on a best-effort basis, and the Request-URI field can contain credential data from the URL, so restrict access to the log bucket. The stack's log bucket is private and expires logs after 90 days.

### Matching issuance to use

The apps sign with their own credentials, so every URL they issue is signed by the same identity. The audit log's `link_id` is not part of the S3 request, so you cannot match a CloudTrail event to one issuance exactly. You can approximate it by joining on bucket, key, operation and the time window between issue and `expires_at`.

For an exact match, the S3 documentation describes signing each issuance with its own STS role session and recording the signing session ARN. A CloudTrail event then names that session. If you reuse one session, the join is ambiguous. See [Sharing objects with presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html). This sample does not do this.
