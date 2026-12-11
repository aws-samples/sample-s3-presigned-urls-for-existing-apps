# Threat model

This sample creates AWS resources (an S3 bucket, an access-log bucket, an IAM managed policy, and optionally a CloudTrail trail), so this document lists what it protects, where trust changes, and what each part does about the main threats. It is a starting point for a sample, not a security review of your application.

## Scope and assumptions

- The sample shows how to add S3 presigned uploads and downloads to an existing app. Your app decides who may upload or download. S3 enforces the signed URL.
- The bearer-token sign-in in both apps is a **development stand-in**. It is not production-grade and must be replaced with your real authentication before use.
- The apps listen on `127.0.0.1` by default.
- Out of scope: malware scanning, content moderation, customer-managed encryption keys, rate limiting, and a web application firewall.

## Assets

| Asset | Why it matters |
| --- | --- |
| The bucket and its objects | Uploaded user files. Must stay private and unmodified. |
| The signing credentials (the role the app runs as) | Anyone who holds them can sign URLs. |
| Presigned URLs | A URL is a bearer capability. Whoever holds it can use it until it expires. |
| App authentication tokens | They decide who can ask for URLs. |
| File metadata (owner, size, status) | Drives the access checks. |

## Trust boundaries

1. **Browser to app.** The browser is untrusted. The app authenticates the user and validates every field.
2. **App to Amazon S3.** The app signs URLs and calls HeadObject, tagging and multipart APIs with its role.
3. **Browser to Amazon S3.** The browser uses only the presigned URL. S3 checks the signature, the signed headers and, for POST, the policy.
4. **Operator to AWS.** Whoever runs `cdk deploy` creates the bucket and policy.

## Threats and mitigations (STRIDE)

| # | Category | Threat | Mitigation in this sample | What you still need to do |
| --- | --- | --- | --- | --- |
| 1 | Spoofing | An attacker guesses or steals an app token and requests URLs as another user. | Tokens are compared in constant time. Empty token map rejects every request. Apps bind to loopback. | Replace the dev-only auth with your real authentication and session handling. |
| 2 | Spoofing | Someone reuses a presigned URL they obtained. | Short expiry (300 seconds by default, hard cap 7 days). Audit line per issued URL. | Treat URLs as secrets. Avoid logging full URLs. Choose expiry to match risk. |
| 3 | Tampering | A client picks another user's path as the key. | The server builds keys as `uploads/{user or tenant}/{uuid}`. The client file name is stored as metadata and never used in a key. The POST policy pins the exact key. | Keep this rule if you change the key layout. |
| 4 | Tampering | A client sends different content than it declared (size, type, checksum). | Content-Type and SHA-256 are signed (PUT) or in the policy (POST). The POST policy fixes the length. `complete` calls HeadObject and compares size and checksum, then tags the object `ready` or `rejected`. | Multipart uploads are checked for size only, because S3 stores a composite checksum. Add your own whole-file check if you need one. |
| 5 | Tampering | Another user completes, cancels or refreshes someone else's upload. | Every route looks up the file by owner (and tenant) and returns 404 otherwise. | Keep the owner check in any route you add. |
| 6 | Tampering | Path traversal on the local backend. | Keys are resolved against a root directory and rejected if they leave it. | Keep the check when you adapt the local backend. |
| 7 | Repudiation | A user denies requesting or using a link. | One audit line per issued URL (`user_id`, `key`, `operation`, `expires_at`, `link_id`, `request_id`). Optional CloudTrail data events record S3 access. | CloudTrail names the signing role and source IP, not the end user. Because every URL is signed with the app's own credentials, `link_id` cannot be matched exactly; correlate by key, operation and time, or sign each issuance with its own STS role session. Ship logs to a store the app cannot edit. |
| 8 | Information disclosure | The bucket or objects become public. | Block Public Access on, no ACLs, SSL required, SSE-S3 encryption. All access goes through signed URLs. | Do not add bucket policies that grant public access. |
| 9 | Information disclosure | A user learns that another user's file exists. | Other users get 404, not 403. | Keep this behavior. |
| 10 | Information disclosure | A script in an uploaded file runs on your app's origin. | Content types are limited to an allowlist. Downloads are redirected to the S3 domain. Local downloads send `nosniff` and an attachment disposition. Presigned GET sets the content type and disposition. | Keep the allowlist small. Do not add `text/html` or `image/svg+xml` unless you serve them from a separate domain. |
| 11 | Information disclosure | URLs leak through logs, history or referrers. | The audit log stores the key, not the URL. The redirect sets `Cache-Control: no-store`. URLs are short-lived. | Do not log full URLs in your own code or proxy. |
| 12 | Denial of service | A user uploads very large or very many files, or leaves uploads unfinished. | Size limit and part-count limit. Incomplete multipart uploads abort after 1 day. `pending` and `rejected` objects expire. | Add rate limits and per-user quotas. The sample has none. |
| 13 | Denial of service | Large transfers overload the app. | File bytes go straight to and from S3. | Keep the legacy `POST /files` route only during migration, because it passes bytes through the app. |
| 14 | Elevation of privilege | The signing role can do more than it needs. | The managed policy allows only `s3:PutObject`, `s3:GetObject`, `s3:AbortMultipartUpload` and `s3:PutObjectTagging` on `uploads/*`. No delete, no list, no wildcard actions. | The role can touch every object under `uploads/*`, because per-user scoping is app logic. Use a separate role for other work. |
| 15 | Elevation of privilege | Long-term access keys are leaked. | The sample uses role credentials. A presigned URL ends when its signing session expires. | Do not put access keys in the app. |
| 16 | Elevation of privilege | A web page on another origin uploads to or reads from the bucket. | CORS allows one configured origin and the PUT, POST and GET methods. | Set `allowedOrigin` to your real origin. Do not use `*`. |
| 17 | Tampering | Rejected or abandoned objects stay in the bucket. | Tags plus lifecycle rules remove them without a delete permission. | Lifecycle is asynchronous. Treat `pending` and `rejected` objects as untrusted until removed. |

## Residual risks

- A presigned URL cannot be revoked one at a time. Short expiry and revoking the signing credential are the controls.
- The dev-only authentication, the in-memory store (TypeScript) and the SQLite file (Python) are not meant for production.
- The sample was tested offline and in a sandbox account. It has not been through a security review.
