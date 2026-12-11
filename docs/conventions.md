# Conventions

Short rules used across this sample.

## Source files

- Every `.py`, `.ts`, `.js` and `.html` file starts with:
  ```
  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
  SPDX-License-Identifier: MIT-0
  ```
  Use `#` comments in Python and `//` comments in TypeScript and JavaScript.
- Placeholders only: account `123456789012`, bucket `amzn-s3-demo-bucket`, region `us-east-1`.
- Every `package.json` sets `"private": true`. Nothing is published to a package registry.

## Python (FastAPI)

- App code in `python-fastapi/app/`, tests in `python-fastapi/tests/`. Python 3.11 or later.
- Settings live in a frozen `AppConfig` dataclass with `from_env()`, a `ConfigurationError`, and a cached `get_config()`.
- Routers use `APIRouter(prefix="/api", tags=[...])` for new routes. Existing routes keep their original paths.
- Request and response models use Pydantic `Field(...)` and `field_validator`.
- One boto3 client per module. Loggers use `logging.getLogger(__name__)`.
- Every module has a docstring. Functions use Google-style docstrings with Args, Returns and Raises. Class docstrings list Attributes.
- Tests use pytest, pytest-asyncio, `unittest.mock` and FastAPI `TestClient`. They run offline and do not use moto.
- Format with `black`. No other linters.

## TypeScript (CDK)

- CDK v2, CommonJS, `strict: true`. Scripts: `build`, `watch`, `test`, `cdk`.
- Tests use jest with ts-jest and CDK `Template` assertions.
- `cdk-nag` (`AwsSolutionsChecks`) is applied in `bin/app.ts`. Fix findings, or add a narrow suppression with a reason.
- JSDoc on exported classes and functions. No ESLint or Prettier config.

## TypeScript (Express)

- App code in `typescript-express/src/` (`app.ts` builds the app, `server.ts` listens, `lib/` holds config, audit, auth, db and storage, `routes/` holds the handlers). Tests in `typescript-express/test/`.
- AWS SDK v3 modular packages, one S3 client per module. Settings come from `process.env` and fail early with a `ConfigurationError`.
- Tests use jest, ts-jest, `jest.mock` for the AWS SDK, and supertest. No `aws-sdk-client-mock`.
- JSDoc on exported functions. `console.error` and `console.debug` for diagnostics. The audit line is one JSON line on stdout.
- No ESLint or Prettier config.

## Dependencies

Only permissive licenses (MIT, Apache-2.0, BSD).

## Dependency notes

Check with `npm audit` and `npm audit --omit=dev` in `cdk/` and `typescript-express/`. Checked with Node 22.

- **Direct upgrades:** `jest` 29.7.0 → 30.5.2 and `@types/jest` 29.5.14 → 30.0.0 (both folders), and the `@aws-sdk/*` packages 3.1186.0 → 3.1187.0 (`typescript-express`). `ts-jest` 29.4.15 supports Jest 30.
- **Overrides (both folders):** `"glob": "^15.0.3"` and `"minimatch": "^11.0.12"`. Jest's coverage and test-discovery packages (`@jest/reporters`, `jest-config`, `test-exclude`) pull in `glob` 7 to 13 and `minimatch` 3 to 10. All of those versions have published advisories, and no Jest release yet depends on a fixed version. The overrides apply to dev tooling only. Jest, `ts-jest` and the test suites pass with them. Remove the overrides when Jest depends on `glob` 14.0.6 or later and `minimatch` 11.0.10 or later.
- **License note:** `glob`, `minimatch` and `path-scurry` at these versions use the BlueOak-1.0.0 license (permissive). They were ISC before. They are dev-only in `typescript-express`. `aws-cdk-lib` already bundled a BlueOak-1.0.0 `minimatch`.
- **Not upgraded:** `cdk-nag` 3.x changes its API (`NagSuppressions` and `AwsSolutionsChecks` are different), so `cdk` stays on 2.38.2 until the stack and app are ported. `typescript` stays on 5.6 (`ts-jest` supports versions below 7). `@types/node` stays on 22 to match the Node version used in CI.
- **Remaining finding (`cdk`):** `aws-cdk-lib` 2.278.0, the latest release, bundles `minimatch` 11.0.9, which has a low-severity advisory (GHSA-3924-r96c-gp9w). A bundled dependency cannot be replaced with `overrides`, and the previous releases bundle `minimatch` 10.x, which has moderate advisories. `npm audit` says a fix is available, but `npm audit fix` changes nothing. Upgrade `aws-cdk-lib` when a release bundles `minimatch` 11.0.10 or later. The package only runs on your machine during `cdk synth` and `cdk deploy`.
