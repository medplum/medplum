// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Response } from 'express';
import type { IRequestContext } from './request-context-store';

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
