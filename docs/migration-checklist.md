# Migration checklist

Use this list to move an existing app that stores and serves files from local disk to Amazon S3 presigned URLs without breaking the routes your clients already use. Follow the steps in order. Python file names are shown first, TypeScript second.

## 1. Prepare the code

1. **Add a storage interface.** Two operations are enough: save a file under a key, and send a stored file in a response. See `python-fastapi/app/storage/__init__.py` and `typescript-express/src/lib/storage/index.ts`.
2. **Move your current disk code behind the interface** as the `local` backend (`storage/local.py`, `storage/local.ts`). Resolve every key against a root directory and refuse keys that leave it.
3. **Add the `s3` backend** (`storage/s3.py`, `storage/s3.ts`). It needs one S3 client per module, a presigned GET, PUT and POST, multipart helpers, HeadObject and tag updates.
4. **Store a `location` on every file record** (`local` or `s3`) and a status (`pending`, `ready`, `cancelled`, `rejected`). Add an owner (and a tenant if you have tenants). New columns should default to `local` and `ready` for existing rows.
5. **Choose the backend with one setting**, `STORAGE_BACKEND=local|s3`, read once into a validated config. Fail at startup on bad values, and cap URL expiry at 7 days.
6. **Keep the old routes working.** Under the `s3` backend, `GET /files/{id}` checks authentication and ownership first, then returns a 302 to a short presigned GET URL. A record with `location=local` is still streamed from disk.
7. **Build keys on the server** as `uploads/{user or tenant}/{uuid}`. Never put a client-supplied file name in a key. Keep the original name as metadata only.
8. **Add the transfer routes** (`routes/transfers.py`, `routes/transfers.ts`): create upload, refresh part URLs, complete, cancel and download URL. Check the user, content type allowlist and size limit on create. Check ownership on every route and return 404 for files that belong to someone else.
9. **Verify on complete.** Call HeadObject, compare size (and checksum for single uploads), then tag the object `ready`. On a mismatch, tag it `rejected`.
10. **Write one audit line for every URL you issue.**

## 2. Deploy the AWS side

11. **Deploy the bucket and policy** with `cdk/` (or copy the settings into your own infrastructure code): Block Public Access on, SSL required, encryption on, CORS for your browser origin with `ETag` exposed, the lifecycle rules (abort incomplete multipart uploads, expire `rejected` and `pending`), and a managed policy limited to `s3:PutObject`, `s3:GetObject`, `s3:AbortMultipartUpload` and `s3:PutObjectTagging` on `uploads/*`.
12. **Attach the policy to the role your app runs as.** Do not use long-term access keys.

## 3. Switch over

13. **Set the environment variables:** `STORAGE_BACKEND`, `S3_BUCKET_NAME`, `AWS_REGION`, the expiry settings, and the size, content type and multipart limits.
14. **Test in a non-production environment** with `STORAGE_BACKEND=s3`: upload, complete, download, cancel, and an expired URL.
15. **Flip `STORAGE_BACKEND=s3` in production.** New files go to S3. Old files stay on disk and are still served, because their records say `location=local`.
16. **Backfill existing files.** For each record with `location=local`: upload the file to a new key, check size, update the record to `location=s3` and the new key in one step, then keep the disk copy until you are sure. Run it in batches and make it safe to re-run.
17. **Update your client code** to use `POST /api/uploads` and send bytes to the returned URL. On any 403 from S3, ask the API for a new URL. Never retry the same URL.

## 4. Verify and finish

18. **Check the results:** a download returns 302 for S3 files and streams for local files; another user gets 404; an oversize or wrong-type upload is refused; a size mismatch ends as `rejected`.
19. **Watch the audit log and S3 metrics** for a few days. Turn on CloudTrail data events if you need to see object access.
20. **Retire the disk code** after the backfill is complete and no record has `location=local`.
