// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Jest mocks for the AWS SDK modules. Tests never call AWS.
 *
 * Use it from a test file like this:
 *   jest.mock('@aws-sdk/client-s3', () => require('./helpers/aws-mocks').clientS3Module());
 *   jest.mock('@aws-sdk/s3-request-presigner', () => require('./helpers/aws-mocks').presignerModule());
 *   jest.mock('@aws-sdk/s3-presigned-post', () => require('./helpers/aws-mocks').presignedPostModule());
 */

export const mockSend = jest.fn();
export const mockGetSignedUrl = jest.fn();
export const mockCreatePresignedPost = jest.fn();

function commandMock(): jest.Mock {
  return jest.fn(function (this: { input: unknown }, input: unknown) {
    this.input = input;
  });
}

/** Mock command classes. Each stores its input so `send` can inspect it. */
export const commands = {
  AbortMultipartUploadCommand: commandMock(),
  CompleteMultipartUploadCommand: commandMock(),
  CreateMultipartUploadCommand: commandMock(),
  GetObjectCommand: commandMock(),
  HeadObjectCommand: commandMock(),
  PutObjectCommand: commandMock(),
  PutObjectTaggingCommand: commandMock(),
  UploadPartCommand: commandMock(),
};

/** Responses for `send`, keyed by command class. Return an Error to make `send` reject. */
export const sendHandlers = new Map<unknown, (input: any) => unknown>();

/** Module replacement for @aws-sdk/client-s3. */
export function clientS3Module(): Record<string, unknown> {
  return { S3Client: jest.fn(() => ({ send: mockSend })), ...commands };
}

/** Module replacement for @aws-sdk/s3-request-presigner. */
export function presignerModule(): Record<string, unknown> {
  return { getSignedUrl: mockGetSignedUrl };
}

/** Module replacement for @aws-sdk/s3-presigned-post. */
export function presignedPostModule(): Record<string, unknown> {
  return { createPresignedPost: mockCreatePresignedPost };
}

/** Clears recorded calls and restores the default responses. Call in beforeEach. */
export function resetAwsMocks(): void {
  Object.values(commands).forEach((command) => command.mockClear());
  sendHandlers.clear();
  sendHandlers.set(commands.CreateMultipartUploadCommand, () => ({ UploadId: 'upload-123' }));

  mockSend.mockReset();
  mockSend.mockImplementation(async (command: { constructor: unknown; input: unknown }) => {
    const handler = sendHandlers.get(command.constructor);
    const result = handler ? handler(command.input) : {};
    if (result instanceof Error) {
      throw result;
    }
    return result;
  });
  mockGetSignedUrl.mockReset();
  mockGetSignedUrl.mockResolvedValue('https://amzn-s3-demo-bucket.s3.amazonaws.com/signed');
  mockCreatePresignedPost.mockReset();
  mockCreatePresignedPost.mockResolvedValue({
    url: 'https://amzn-s3-demo-bucket.s3.amazonaws.com/',
    fields: { key: 'k', Policy: 'p' },
  });
}
