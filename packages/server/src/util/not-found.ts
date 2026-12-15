// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { isGone, isNotFound, isOperationOutcome, OperationOutcomeError } from '@medplum/core';

/**
 * Returns true if the error reports a resource that does not exist: never created, deleted, or not visible.
 * @param err - The error.
 * @returns True if the error is "not found" or "gone".
 */
export function isNotFoundOrGone(err: unknown): boolean {
  const outcome = err instanceof OperationOutcomeError ? err.outcome : err;
  return isOperationOutcome(outcome) && (isNotFound(outcome) || isGone(outcome));
}

/**
 * Reads a resource, treating one that is not found or gone as `undefined`. Any other failure propagates.
 * @param read - Reads the resource.
 * @returns The resource, or undefined if it does not exist.
 */
export async function readIfPresent<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (err) {
    if (isNotFoundOrGone(err)) {
      return undefined;
    }
    throw err;
  }
}
