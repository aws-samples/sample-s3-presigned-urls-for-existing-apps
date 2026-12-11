// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as cdk from 'aws-cdk-lib';
import * as cloudtrail from 'aws-cdk-lib/aws-cloudtrail';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { NagSuppressions } from 'cdk-nag';
import { Construct } from 'constructs';

/**
 * Properties for {@link StorageStack}.
 */
export interface StorageStackProps extends cdk.StackProps {
  /** Browser origin allowed to upload with presigned URLs. */
  readonly allowedOrigin: string;
  /** Turn on S3 versioning. Off by default to keep the sample simple. */
  readonly enableVersioning?: boolean;
  /** Create a CloudTrail trail with S3 data events for the bucket. Off by default. */
  readonly enableCloudTrail?: boolean;
}

/**
 * Private S3 bucket for presigned uploads and downloads, plus a managed policy
 * for the role that signs the URLs.
 *
 * SAMPLE ONLY: the buckets use RemovalPolicy.DESTROY with autoDeleteObjects so
 * `cdk destroy` removes everything. Change both before using this with real data.
 */
export class StorageStack extends cdk.Stack {
  /** The bucket that holds uploaded files. */
  public readonly bucket: s3.Bucket;
  /** Managed policy to attach to the role your app uses to sign URLs. */
  public readonly signingPolicy: iam.ManagedPolicy;

  constructor(scope: Construct, id: string, props: StorageStackProps) {
    super(scope, id, props);

    // Destination for server access logs. This is the one bucket without its own
    // server access logging. A log bucket cannot log to itself, because every
    // delivered log object would create another log record in the same bucket.
    // Logging it to a second bucket would only move the same gap one bucket
    // further along, so it is left out on purpose. The files bucket and the
    // optional CloudTrail bucket both log here (see serverAccessLogsBucket below),
    // and objects here expire after 90 days.
    const logBucket = new s3.Bucket(this, 'AccessLogsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ expiration: cdk.Duration.days(90) }],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    this.bucket = new s3.Bucket(this, 'FilesBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: props.enableVersioning ?? false,
      serverAccessLogsBucket: logBucket,
      serverAccessLogsPrefix: 'files-bucket/',
      cors: [
        {
          allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.POST, s3.HttpMethods.GET],
          allowedOrigins: [props.allowedOrigin],
          allowedHeaders: ['*'],
          exposedHeaders: ['ETag'],
          maxAge: 3000,
        },
      ],
      lifecycleRules: [
        {
          id: 'AbortIncompleteMultipartUploads',
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
        // The signing role cannot delete objects. The app tags objects with
        // upload-status, and these rules remove the ones that failed
        // verification or were never completed.
        {
          id: 'ExpireRejectedUploads',
          tagFilters: { 'upload-status': 'rejected' },
          expiration: cdk.Duration.days(1),
          noncurrentVersionExpiration: cdk.Duration.days(1),
        },
        {
          id: 'ExpireAbandonedUploads',
          tagFilters: { 'upload-status': 'pending' },
          expiration: cdk.Duration.days(2),
          noncurrentVersionExpiration: cdk.Duration.days(2),
        },
      ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    this.signingPolicy = new iam.ManagedPolicy(this, 'SigningPolicy', {
      description: 'Lets the app sign presigned URLs, verify uploads and tag objects under uploads/ in the sample bucket',
      statements: [
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['s3:PutObject', 's3:GetObject', 's3:AbortMultipartUpload', 's3:PutObjectTagging'],
          resources: [this.bucket.arnForObjects('uploads/*')],
        }),
      ],
    });
    NagSuppressions.addResourceSuppressions(this.signingPolicy, [
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'Object keys are server-generated as uploads/{user_id}/{uuid}, so the policy must cover every object under the uploads/ prefix. Actions are listed explicitly (no wildcard actions, no delete permission) and the prefix limits the scope. In the TypeScript sample the second path segment is the tenant ID.',
        appliesTo: [{ regex: '/^Resource::.*/uploads/\\*$/' }],
      },
    ]);

    if (props.enableCloudTrail) {
      const trailBucket = new s3.Bucket(this, 'TrailBucket', {
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        encryption: s3.BucketEncryption.S3_MANAGED,
        objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
        serverAccessLogsBucket: logBucket,
        serverAccessLogsPrefix: 'trail-bucket/',
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        autoDeleteObjects: true,
      });
      const trail = new cloudtrail.Trail(this, 'DataEventsTrail', {
        bucket: trailBucket,
        isMultiRegionTrail: false,
        includeGlobalServiceEvents: false,
        enableFileValidation: true,
      });
      trail.addS3EventSelector([{ bucket: this.bucket }], {
        readWriteType: cloudtrail.ReadWriteType.ALL,
      });
    }

    new cdk.CfnOutput(this, 'BucketName', {
      value: this.bucket.bucketName,
      description: 'Name of the files bucket. Set it as S3_BUCKET_NAME.',
    });
    new cdk.CfnOutput(this, 'SigningPolicyArn', {
      value: this.signingPolicy.managedPolicyArn,
      description: 'Attach this managed policy to the role that signs presigned URLs.',
    });
  }
}
