# S3 presigned URLs for existing apps

Move an existing web app that stores and serves files from local disk to Amazon S3 presigned uploads and downloads, without breaking its existing routes.

This sample works with Amazon S3.

> **Note:** This is a sample, not production code. It is provided as is, without warranty. Review it and adapt it to your own security, availability and compliance requirements before you use any of it. See [THREAT_MODEL.md](THREAT_MODEL.md).

The repository has two versions of the same sample app, one in Python (FastAPI) and one in TypeScript (Express), and one AWS CDK stack that creates the bucket and the signing policy. Both apps expose the same API ([docs/api-contract.md](docs/api-contract.md)).

## Architecture

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as Your app
    participant S as Amazon S3
    B->>A: POST /api/uploads (file name, type, size, SHA-256)
    A->>A: Check user, type and size. Make the key.
    A-->>B: Presigned URL (PUT, POST form, or one URL per part)
    B->>S: Send the file bytes to the URL
    B->>A: POST /api/uploads/{id}/complete
    A->>S: HeadObject (size, checksum), tag the object "ready"
    B->>A: GET /files/{id}
    A-->>B: 302 redirect to a short presigned GET URL
    B->>S: GET the file
```

Your app keeps deciding who may upload and download. It checks the user, creates the object key, and signs a short-lived URL. The file bytes then go straight between the browser and Amazon S3, so the app no longer carries them. The existing `GET /files/{id}` route still works: it checks the user first, then redirects to S3. Files that have not been copied to S3 yet are still streamed from disk.

## Requirements

- An AWS account and an AWS CLI profile with permission to deploy CloudFormation stacks. Use a sandbox account for testing.
- Node.js 22 or later.
- Python 3.11 or later.
- The [AWS CDK](https://docs.aws.amazon.com/cdk/v2/guide/getting-started.html) (installed by `npm install` in `cdk/`) and a [bootstrapped](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) account and Region.
- `curl` and `jq` for the validation steps.

## Setup

### 1. Deploy the CDK stack

```bash
cd cdk
npm install
npx cdk bootstrap          # once per account and Region
npx cdk deploy
```

The stack prints two outputs: `BucketName` and `SigningPolicyArn`. Optional context values:

```bash
npx cdk deploy -c allowedOrigin=https://app.example.com   # browser origin for CORS (default http://localhost:8000)
npx cdk deploy -c enableVersioning=true
npx cdk deploy -c enableCloudTrail=true                   # CloudTrail data events for the bucket
```

With `enableCloudTrail=true`, CloudTrail data events record requests that use presigned URLs. For a SigV4 presigned URL, check that `additionalEventData.AuthenticationMethod` is `QueryString` and that `requestParameters.X-Amz-Expires` is present, because `QueryString` can match other query-authenticated requests. The events identify the signer (your app's role), not the person who used the URL. Data events are off by default and cost extra. See [docs/faq.md](docs/faq.md).

Attach `SigningPolicyArn` to the IAM role your app runs as. For local testing, create a role that has only this policy, assume it with `aws sts assume-role`, and export the temporary credentials (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`) in the shell where you start the app. A presigned URL stops working when the credentials that signed it expire.

### 2. Run the Python app

```bash
cd python-fastapi
python3.11 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
```

Edit `.env`: set `STORAGE_BACKEND=s3`, `S3_BUCKET_NAME` to the `BucketName` output, `AWS_REGION`, and replace the placeholder token in `DEV_AUTH_TOKENS`. Generate a token with `python -c "import secrets; print(secrets.token_urlsafe(32))"`. Then:

```bash
set -a; source .env; set +a
uvicorn app.main:app --host 127.0.0.1 --port 8000
```

### 3. Run the TypeScript app

In a second terminal, with the same AWS credentials exported:

```bash
cd typescript-express
npm install
npm run build
cp .env.example .env
```

Edit `.env` the same way (the token map is `{"<token>": {"userId": "...", "tenantId": "..."}}`) and use a different `PORT` if the Python app is running. Then:

```bash
node --env-file=.env dist/server.js
```

Both apps listen on `127.0.0.1` only. The bearer-token sign-in is a development stand-in, not for production.

## Validation

With one app running (the examples use port 8000), upload a file with a presigned PUT and download it again.

```bash
export TOKEN=<the token you put in DEV_AUTH_TOKENS>
export API=http://127.0.0.1:8000
echo "hello presigned urls" > hello.txt
SHA=$(openssl dgst -sha256 -binary hello.txt | base64)
SIZE=$(wc -c < hello.txt | tr -d ' ')

# 1. Ask the app for an upload URL
RESP=$(curl -s -X POST "$API/api/uploads" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"filename\":\"hello.txt\",\"content_type\":\"text/plain\",\"size\":$SIZE,\"sha256\":\"$SHA\"}")
ID=$(echo "$RESP" | jq -r .file_id); URL=$(echo "$RESP" | jq -r .url)

# 2. Send the bytes straight to S3 with exactly the headers the app returned
curl -s -o /dev/null -w "S3 PUT: %{http_code}\n" -X PUT "$URL" \
  -H "Content-Type: text/plain" -H "x-amz-checksum-sha256: $SHA" \
  -H "x-amz-tagging: upload-status=pending" --data-binary @hello.txt

# 3. Tell the app the upload is done. It checks size and checksum with HeadObject.
curl -s -X POST "$API/api/uploads/$ID/complete" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{}'

# 4. Download through the existing route. Expect a 302 to S3, then the file.
curl -s -o /dev/null -w "GET /files/{id}: %{http_code}\n" -H "Authorization: Bearer $TOKEN" "$API/files/$ID"
curl -sL -H "Authorization: Bearer $TOKEN" "$API/files/$ID"
```

Expected: `S3 PUT: 200`, a `ready` status, `302`, and the text `hello presigned urls`. Repeat against the other app. The same steps with `-F` form fields work for method `POST`, and large files use the multipart flow (see [docs/api-contract.md](docs/api-contract.md)). [examples/browser-upload.html](examples/browser-upload.html) shows all three flows in a browser.

Both apps were also verified against Amazon S3 with the deployed stack: presigned POST and PUT size and Content-Type limits, SHA-256 checksums, the upload tags, multipart uploads with refreshed part URLs, size-mismatch rejection, cancel, URL expiry, downloads, the signing role's least-privilege policy, and the bucket's lifecycle rules. The S3 error codes seen are listed in [docs/api-contract.md](docs/api-contract.md).

Run the offline tests with `python -m pytest -q` in `python-fastapi/` and `npm test` in `typescript-express/` and `cdk/`. They do not call AWS.

## Usage

### Add this to your own app

Follow [docs/migration-checklist.md](docs/migration-checklist.md). In short: add a storage interface with a local and an S3 backend, keep your old routes, add the transfer routes, deploy the bucket and policy, flip one environment variable, and copy existing files across.

### What changes in your code

Before, the app wrote uploads to disk and streamed them back. After, the same routes keep their paths and checks, and only the storage behind them changes:

| Before (local disk) | After (S3 backend) |
| --- | --- |
| `POST /files` writes the upload to disk | Still works. The app forwards the bytes to S3. New code should use `POST /api/uploads` so bytes skip the app. |
| `GET /files/{id}` streams from disk | Checks the user, then returns a 302 to a short presigned URL. Files still on disk are streamed. |
| No direct-to-storage path | `POST /api/uploads`, `.../parts`, `.../complete`, `DELETE /api/uploads/{id}` and `GET /api/files/{id}/download-url` |

Where to look:

- Python: `python-fastapi/app/storage/` (interface, `local.py`, `s3.py`) and `python-fastapi/app/routes/` (`files.py` is the existing routes, `transfers.py` is the new ones).
- TypeScript: `typescript-express/src/lib/storage/` and `typescript-express/src/routes/`.

### FAQ

See [docs/faq.md](docs/faq.md).

## Cost

Costs are mostly S3 storage and requests. At the time of writing in US East (N. Virginia), S3 Standard storage is about $0.023 per GB-month, and requests are about $0.005 per 1,000 PUT, POST and multipart requests and about $0.0004 per 1,000 GET requests. Testing this sample with a few small files costs well under a dollar. The stack also creates a small access-log bucket, and CloudTrail data events (optional, off by default) are billed per event. See [Amazon S3 pricing](https://aws.amazon.com/s3/pricing/) for current rates. Run the clean-up steps when you finish.

## Known limitations

- The TypeScript app keeps file metadata in memory, so it loses all records when it restarts. The Python app uses a local SQLite file. Replace either with your own database.
- The allowed part numbers for a multipart upload are computed from the current part-size setting. Changing `MULTIPART_PART_SIZE_BYTES` while an upload is in progress changes the allowed range.
- Objects still tagged `pending` are removed by a lifecycle rule after 2 days. Calling `complete` later than that can return 409 because the object is gone.
- Cancelling a single PUT or POST upload only marks the record cancelled. If bytes were already sent, the lifecycle rule removes the object later. Lifecycle rules run asynchronously and can lag by a day or more.
- The signing role cannot delete objects, so rejected and abandoned objects depend on the lifecycle rules.
- The multipart checksum that S3 stores is a composite value, so `complete` checks size but not the whole-file SHA-256 for multipart uploads.
- The apps have no CORS settings. A browser page must be served from the same origin as the app, or you must add CORS to the app. The bucket's CORS rule only allows the origin you pass as `allowedOrigin`.
- The audit log cannot be matched exactly to S3 or CloudTrail events. Both apps sign with their own credentials, so `link_id` is not visible to S3. Matching on bucket, key, operation and time is approximate. An exact match needs a separate STS role session per issued URL (see [docs/faq.md](docs/faq.md)).
- Authentication is a development stand-in (a token map in configuration). There is no rate limiting, malware scanning or user quota.
- This is a sample, not hardened for production.

## Clean up

Stop both apps, then destroy the stack:

```bash
cd cdk
npx cdk destroy
```

The stack sets `autoDeleteObjects`, so `cdk destroy` empties and deletes the buckets. If the destroy fails, or you changed the removal settings, empty the bucket yourself first. With versioning on, you must remove all versions and delete markers, not just the current objects:

```bash
aws s3 rm s3://<BucketName> --recursive
aws s3api list-object-versions --bucket <BucketName> --query '{Objects: Versions[].{Key:Key,VersionId:VersionId}}' --output json
```

Also delete the IAM role you created for local signing, and the `python-fastapi/data/` folder if you ran the local backend.

## Security

See CONTRIBUTING for more information.

## License

This library is licensed under the MIT-0 License. See the LICENSE file.
