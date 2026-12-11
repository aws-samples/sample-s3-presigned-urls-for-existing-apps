#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as cdk from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { StorageStack } from '../lib/storage-stack';

const app = new cdk.App();

/**
 * Reads a boolean CDK context value. Values passed with `-c key=true` arrive as strings.
 */
function readFlag(name: string, defaultValue: boolean): boolean {
  const value = app.node.tryGetContext(name);
  if (value === undefined) {
    return defaultValue;
  }
  return value === true || value === 'true';
}

// Optional suffix so several copies of the stack can exist side by side, for example
// one per test run. Pass it with `-c stackSuffix=<value>`.
const stackSuffix = app.node.tryGetContext('stackSuffix');
if (stackSuffix !== undefined && !/^[A-Za-z0-9-]{1,32}$/.test(String(stackSuffix))) {
  throw new Error('stackSuffix must be 1 to 32 letters, digits or hyphens');
}

new StorageStack(app, stackSuffix ? `S3PresignedUrlsStorageStack-${stackSuffix}` : 'S3PresignedUrlsStorageStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  allowedOrigin: app.node.tryGetContext('allowedOrigin') ?? 'http://localhost:8000',
  enableVersioning: readFlag('enableVersioning', false),
  enableCloudTrail: readFlag('enableCloudTrail', false),
});

cdk.Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));
