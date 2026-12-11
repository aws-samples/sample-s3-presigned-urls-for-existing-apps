// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Bearer token authentication and shared HTTP error type.
 *
 * DEVELOPMENT ONLY. The token map in configuration stands in for your real
 * authentication. The presigned URL code does not depend on how the user and
 * tenant are identified.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AppConfig, AuthUser } from './config';

declare global {
  namespace Express {
    interface Request {
      auth?: AuthUser;
      requestId?: string;
    }
  }
}

/** An error that maps to an HTTP status and a JSON `detail` message. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly detail: string,
  ) {
    super(detail);
    this.name = 'HttpError';
  }
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * Finds the user for a bearer token using constant-time comparison.
 *
 * @param tokens Map of token to user.
 * @param presented Token from the request.
 * @returns The user, or undefined if no token matches.
 */
export function findUser(tokens: Record<string, AuthUser>, presented: string): AuthUser | undefined {
  const presentedDigest = digest(presented);
  let match: AuthUser | undefined;
  for (const [token, user] of Object.entries(tokens)) {
    if (timingSafeEqual(digest(token), presentedDigest)) {
      match = user;
    }
  }
  return match;
}

/**
 * Creates middleware that requires a valid bearer token and sets req.auth.
 *
 * @param config Application settings holding the token map.
 */
export function authenticate(config: AppConfig): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const header = req.header('authorization') ?? '';
    const [scheme, token] = header.split(' ');
    const user = scheme?.toLowerCase() === 'bearer' && token ? findUser(config.authTokens, token) : undefined;
    if (!user) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      next(new HttpError(401, 'Missing or invalid bearer token'));
      return;
    }
    req.auth = user;
    next();
  };
}

/**
 * Returns the authenticated user of a request.
 *
 * @throws HttpError 401 if the request was not authenticated.
 */
export function currentUser(req: Request): AuthUser {
  if (!req.auth) {
    throw new HttpError(401, 'Missing or invalid bearer token');
  }
  return req.auth;
}
