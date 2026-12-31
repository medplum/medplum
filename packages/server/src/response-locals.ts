// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Response } from 'express';
import type { IRequestContext } from './request-context-store';

// The only module allowed to touch Response.locals (enforced by ESLint), so each key has one type.

export function setResponseRequestContext(res: Response, ctx: IRequestContext): void {
  res.locals.requestContext = ctx;
}

/**
 * @param res - The response.
 * @returns The request context attached to the response by `attachRequestContext`, if any.
 */
export function getResponseRequestContext(res: Response): IRequestContext | undefined {
  return res.locals.requestContext;
}

export function setRawBody(res: Response, rawBody: Buffer): void {
  res.locals.rawBody = rawBody;
}

/**
 * @param res - The response.
 * @returns The unparsed JSON request body, kept for Bot execution routes.
 */
export function getRawBody(res: Response): Buffer | undefined {
  return res.locals.rawBody;
}
