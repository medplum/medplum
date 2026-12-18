// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
// Imported, not global: the vmcontext Bot runtime (the default on a self-hosted server) has no Buffer global
import { Buffer } from 'buffer';

/*
 * A minimal client for Sandata's alternate EVV REST API.
 *
 * Each record type (employees, clients, visits) has its own intake endpoint. Sending is two steps:
 *   1. POST a JSON array of 1 to 5,000 records. Sandata acknowledges receipt and returns a transaction UUID.
 *   2. GET {endpoint}/status?uuid=... later, to read which records were accepted or rejected.
 * Both steps return HTTP 200 even when records fail; the outcome is in the response body.
 *
 * The two steps are separate functions so the Bots never wait inside a run: one run POSTs and saves the UUID, a
 * later run checks it. Sandata's state specifications ask vendors to wait about five minutes before the first status
 * check.
 */

export type SandataRecordType = 'employees' | 'clients' | 'visits';

export interface SandataCredentials {
  /** For example https://uat-api.sandata.com/interfaces/intake for testing. */
  readonly baseUrl: string;
  readonly username: string;
  readonly password: string;
  /** The agency's Sandata account number, sent in the Account header. */
  readonly account: string;
}

/** A Sandata response body. */
export interface SandataResponse {
  id?: string;
  status?: 'SUCCESS' | 'FAILED' | null;
  messageSummary?: string | null;
  messageDetail?: string | null;
  /** An acknowledgement, a message, or the submitted records annotated with ErrorCode and ErrorMessage. */
  data?: unknown;
}

/** How the Bots talk to Sandata: over HTTP, or to the built-in playground. */
export interface SandataTransport {
  post(type: SandataRecordType, records: object[]): Promise<SandataResponse>;
  getStatus(type: SandataRecordType, uuid: string): Promise<SandataResponse>;
}

/** The outcome of a POST or a status check. */
export type SandataOutcome =
  | { readonly state: 'pending'; readonly uuid: string }
  | { readonly state: 'done'; readonly uuid: string; readonly errors: SandataError[] };

export interface SandataError {
  readonly code?: string;
  readonly message: string;
}

const NOT_READY = 'not ready yet';

/**
 * Sends records to Sandata. Doesn't wait for processing.
 * @param transport - The Sandata transport.
 * @param type - The record type.
 * @param records - The records.
 * @returns The response and its outcome. The outcome is usually pending; it is done when Sandata rejected the
 * records while validating the POST itself.
 */
export async function postRecords(
  transport: SandataTransport,
  type: SandataRecordType,
  records: object[]
): Promise<{ response: SandataResponse; outcome: SandataOutcome }> {
  const response = await transport.post(type, records);
  const uuid = response.id;
  if (!uuid) {
    throw new Error(`Sandata ${type} request failed: ${response.messageDetail ?? response.messageSummary}`);
  }
  return { response, outcome: toOutcome(uuid, response) };
}

/**
 * Asks Sandata for the result of an earlier POST. Makes one request; doesn't wait.
 * @param transport - The Sandata transport.
 * @param type - The record type.
 * @param uuid - The transaction UUID returned by the POST.
 * @returns The response and its outcome.
 */
export async function checkStatus(
  transport: SandataTransport,
  type: SandataRecordType,
  uuid: string
): Promise<{ response: SandataResponse; outcome: SandataOutcome }> {
  const response = await transport.getStatus(type, uuid);
  return { response, outcome: toOutcome(uuid, response) };
}

function toOutcome(uuid: string, response: SandataResponse): SandataOutcome {
  // The not-ready message is in messageSummary in most specifications, and in data in Ohio's
  const message = `${response.messageSummary ?? ''} ${typeof response.data === 'string' ? response.data : ''}`;
  const dataMessage = (response.data as { message?: unknown } | undefined)?.message;
  if (message.includes(NOT_READY) || (typeof dataMessage === 'string' && dataMessage.includes(NOT_READY))) {
    return { state: 'pending', uuid };
  }
  return { state: 'done', uuid, errors: getErrors(response) };
}

/**
 * Collects the errors from a finished transaction. Sandata returns rejected records with ErrorCode and ErrorMessage
 * fields, on the record or on one of its segments.
 * @param response - The final POST or status response.
 * @returns The errors.
 */
function getErrors(response: SandataResponse): SandataError[] {
  const errors: SandataError[] = [];
  const collect = (value: unknown): void => {
    if (value && typeof value === 'object') {
      const { ErrorCode, ErrorMessage } = value as Record<string, unknown>;
      if (typeof ErrorMessage === 'string' && ErrorMessage) {
        errors.push({ code: typeof ErrorCode === 'string' ? ErrorCode : undefined, message: ErrorMessage });
      }
      Object.values(value).forEach(collect);
    }
  };
  collect(response.data);
  if (errors.length === 0 && response.status === 'FAILED') {
    errors.push({ message: response.messageDetail ?? response.messageSummary ?? 'Sandata reported a failure' });
  }
  return errors;
}

/**
 * Formats an error as "code: message".
 * @param error - The error.
 * @returns The formatted error.
 */
export function formatError(error: SandataError): string {
  return error.code ? `${error.code}: ${error.message}` : error.message;
}

/**
 * Creates a transport that calls Sandata's REST API.
 * @param credentials - The agency's Sandata credentials.
 * @returns The transport.
 */
export function createHttpTransport(credentials: SandataCredentials): SandataTransport {
  const url = (type: SandataRecordType): string => `${credentials.baseUrl}/${type}/rest/api/v1.1`;
  return {
    post: (type, records) => request(credentials, url(type), { method: 'POST', body: JSON.stringify(records) }),
    getStatus: (type, uuid) =>
      request(credentials, `${url(type)}/status?uuid=${encodeURIComponent(uuid)}`, { method: 'GET' }),
  };
}

async function request(credentials: SandataCredentials, url: string, init: RequestInit): Promise<SandataResponse> {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`,
      Account: credentials.account,
      'Content-Type': 'application/json',
    },
  });
  if (!response.ok) {
    throw new Error(`Sandata returned HTTP ${response.status} for ${init.method} ${url}`);
  }
  return (await response.json()) as SandataResponse;
}
