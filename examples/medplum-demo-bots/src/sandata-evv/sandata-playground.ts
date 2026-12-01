// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
// Imported, not global: the vmcontext Bot runtime (the default on a self-hosted server) has no Buffer global
import { Buffer } from 'buffer';
import type { SandataRecordType, SandataResponse, SandataTransport } from './sandata-api';

/*
 * A stand-in for Sandata, for demos and tests without Sandata credentials. Set the Bot secret SANDATA_BASE_URL to
 * "playground" to use it.
 *
 * It answers instantly, with response bodies shaped like the samples in Sandata's alternate EVV specifications, and
 * rejects records the way Sandata does for a few common mistakes:
 *   - A client whose identifier starts with 999 is "not in the state's member file": -1021 Client_ID Not Found.
 *   - A visit whose employee identifier starts with 999 references an unknown caregiver: -1031 Worker_ID Not Found.
 *     (With a masked SSN as the identifier, as in the example configuration, it never does: use a custom ID.)
 *   - A visit whose procedure code or modifiers aren't upper case letters and digits: -553 (Missouri's service error).
 *   - A visit that ends before it starts.
 * Everything else is accepted. The error codes and messages are the ones Missouri's vendor support guide documents.
 *
 * Bots don't keep memory between runs, so the playground encodes each transaction's result in the UUID it returns.
 * With delaySeconds, status checks say "not ready yet" until that many seconds after the POST.
 */

interface PlaygroundResult {
  /** When the result becomes available, in epoch milliseconds. */
  readonly r: number;
  /** Errors, one per rejected record. */
  readonly e: { readonly i: number; readonly c: string | null; readonly m: string }[];
}

const NOT_READY = 'The result for the input UUID is not ready yet. Please try again.';

/**
 * Creates the playground transport.
 * @param options - Options.
 * @param options.delaySeconds - How long status checks report "not ready yet" after a POST.
 * @param options.now - The clock, for tests.
 * @returns The transport.
 */
export function createPlaygroundTransport(
  options: { delaySeconds?: number; now?: () => number } = {}
): SandataTransport {
  const now = options.now ?? Date.now;
  return {
    async post(type: SandataRecordType, records: object[]): Promise<SandataResponse> {
      const result: PlaygroundResult = {
        r: now() + (options.delaySeconds ?? 0) * 1000,
        e: records.flatMap((record, i) => validate(type, record as Record<string, unknown>).map((e) => ({ i, ...e }))),
      };
      const uuid = `playground-${type}-${Buffer.from(JSON.stringify(result)).toString('base64url')}`;
      return {
        id: uuid,
        status: 'SUCCESS',
        messageSummary: NOT_READY,
        data: { uuid, account: 'playground', message: NOT_READY, reason: 'Transaction Received.' },
      };
    },

    async getStatus(_type: SandataRecordType, uuid: string): Promise<SandataResponse> {
      const encoded = /^playground-[a-z]+-(.+)$/.exec(uuid)?.[1];
      if (!encoded) {
        return { id: uuid, status: 'FAILED', messageSummary: `Unknown transaction ${uuid}` };
      }
      const result = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as PlaygroundResult;
      if (now() < result.r) {
        return { id: uuid, status: 'SUCCESS', messageSummary: NOT_READY, data: { uuid, message: NOT_READY } };
      }
      if (result.e.length > 0) {
        return {
          id: uuid,
          status: 'SUCCESS',
          messageSummary: `[${result.e.length}] Records uploaded, please check errors/warnings and try again.`,
          data: result.e.map((e) => ({ RecordIndex: e.i, ErrorCode: e.c, ErrorMessage: e.m })),
        };
      }
      const message = 'All records updated successfully.';
      return { id: uuid, status: 'SUCCESS', messageSummary: message, data: { uuid, message } };
    },
  };
}

function validate(type: SandataRecordType, record: Record<string, unknown>): { c: string | null; m: string }[] {
  const errors: { c: string | null; m: string }[] = [];
  if (type === 'clients' && text(record.ClientIdentifier).startsWith('999')) {
    errors.push({ c: '-1021', m: 'Client_ID Not Found' });
  }
  if (type === 'visits') {
    if (text(record.EmployeeIdentifier).startsWith('999')) {
      errors.push({ c: '-1031', m: 'Worker_ID Not Found' });
    }
    const codes = [record.ProcedureCode, record.Modifier1, record.Modifier2, record.Modifier3, record.Modifier4];
    if (codes.some((code) => code !== null && code !== undefined && !/^[A-Z0-9]+$/.test(text(code)))) {
      errors.push({ c: '-553', m: 'Error during retrieving service service_id entered' });
    }
    const calls = (record.Calls ?? []) as { CallAssignment?: string; CallDateTime?: string }[];
    const start =
      (record.AdjInDateTime as string | null) ?? calls.find((c) => c.CallAssignment === 'Time In')?.CallDateTime;
    const end =
      (record.AdjOutDateTime as string | null) ?? calls.find((c) => c.CallAssignment === 'Time Out')?.CallDateTime;
    if (start && end && end <= start) {
      errors.push({
        c: null,
        m: 'ERROR: The visit end time must be after the start time. The record is being rejected.',
      });
    }
  }
  return errors;
}

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}
