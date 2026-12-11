// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { StorageStack } from '../lib/storage-stack';

function buildTemplate(props: Partial<ConstructorParameters<typeof StorageStack>[2]> = {}): Template {
  // Same context flag as cdk.json: log delivery uses a bucket policy, not ACLs.
  const app = new cdk.App({
    context: { '@aws-cdk/aws-s3:serverAccessLogsUseBucketPolicy': true },
  });
  const stack = new StorageStack(app, 'TestStack', {
    env: { account: '123456789012', region: 'us-east-1' },
    allowedOrigin: 'http://localhost:8000',
    ...props,
  });
  return Template.fromStack(stack);
}

describe('StorageStack', () => {
  const template = buildTemplate();

  it('blocks all public access on the files bucket', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
        ],
      },
    });
  });

  it('denies requests that do not use SSL', () => {
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Action: 's3:*',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ]),
      },
    });
  });

  it('aborts incomplete multipart uploads after one day', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({
            Status: 'Enabled',
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
          }),
        ]),
      },
    });
  });

  it('configures CORS for browser uploads and exposes ETag', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      CorsConfiguration: {
        CorsRules: [
          Match.objectLike({
            AllowedMethods: ['PUT', 'POST', 'GET'],
            AllowedOrigins: ['http://localhost:8000'],
            ExposedHeaders: ['ETag'],
          }),
        ],
      },
    });
  });

  it('uses the allowedOrigin value in CORS', () => {
    buildTemplate({ allowedOrigin: 'https://app.example.com' }).hasResourceProperties(
      'AWS::S3::Bucket',
      {
        CorsConfiguration: {
          CorsRules: [Match.objectLike({ AllowedOrigins: ['https://app.example.com'] })],
        },
      },
    );
  });

  it('grants only the four object actions on uploads/*, and no delete', () => {
    template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      PolicyDocument: {
        Statement: [
          {
            Effect: 'Allow',
            Action: ['s3:PutObject', 's3:GetObject', 's3:AbortMultipartUpload', 's3:PutObjectTagging'],
            Resource: Match.anyValue(),
          },
        ],
      },
    });
    const policies = template.findResources('AWS::IAM::ManagedPolicy');
    expect(JSON.stringify(policies)).toContain('/uploads/*');
    expect(JSON.stringify(policies)).not.toContain('"s3:*"');
    expect(JSON.stringify(policies)).not.toContain('"s3:DeleteObject"');
  });

  it('expires rejected objects after 1 day and pending objects after 2 days', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({
            Status: 'Enabled',
            ExpirationInDays: 1,
            TagFilters: [{ Key: 'upload-status', Value: 'rejected' }],
          }),
          Match.objectLike({
            Status: 'Enabled',
            ExpirationInDays: 2,
            TagFilters: [{ Key: 'upload-status', Value: 'pending' }],
          }),
        ]),
      },
    });
  });

  it('leaves versioning off by default and on when requested', () => {
    expect(JSON.stringify(template.toJSON())).not.toContain('VersioningConfiguration');
    buildTemplate({ enableVersioning: true }).hasResourceProperties('AWS::S3::Bucket', {
      VersioningConfiguration: { Status: 'Enabled' },
    });
  });

  it('does not create a trail by default, and creates one when enabled', () => {
    template.resourceCountIs('AWS::CloudTrail::Trail', 0);
    const withTrail = buildTemplate({ enableCloudTrail: true });
    withTrail.resourceCountIs('AWS::CloudTrail::Trail', 1);
    withTrail.hasResourceProperties('AWS::CloudTrail::Trail', {
      EventSelectors: Match.arrayWith([Match.objectLike({ DataResources: Match.anyValue() })]),
    });
  });

  it('turns on server access logging for the files bucket, delivered to the log bucket only', () => {
    const buckets = template.findResources('AWS::S3::Bucket');
    const withLogging = Object.entries(buckets).filter(
      ([, bucket]) => (bucket as { Properties: Record<string, unknown> }).Properties.LoggingConfiguration !== undefined,
    );
    const logBucketIds = Object.keys(buckets).filter((id) => id.startsWith('AccessLogsBucket'));
    expect(logBucketIds).toHaveLength(1);
    // The files bucket logs to the log bucket with its own prefix.
    template.hasResourceProperties('AWS::S3::Bucket', {
      LoggingConfiguration: {
        DestinationBucketName: { Ref: logBucketIds[0] },
        LogFilePrefix: 'files-bucket/',
      },
    });
    // The log bucket itself does not log (a log bucket cannot log to itself).
    expect(withLogging.map(([id]) => id)).not.toContain(logBucketIds[0]);
    expect(withLogging).toHaveLength(1);
  });

  it('also logs the optional CloudTrail bucket to the log bucket', () => {
    buildTemplate({ enableCloudTrail: true }).hasResourceProperties('AWS::S3::Bucket', {
      LoggingConfiguration: { LogFilePrefix: 'trail-bucket/' },
    });
  });

  it('outputs the bucket name and policy ARN', () => {
    template.hasOutput('BucketName', {});
    template.hasOutput('SigningPolicyArn', {});
  });
});
