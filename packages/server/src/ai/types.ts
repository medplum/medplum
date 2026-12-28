// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

/** The API formats the AI gateway serves. */
export type AiFormat = 'anthropic' | 'openai';

/**
 * Serves the Anthropic Messages API.
 *
 * Request bodies are Anthropic Messages bodies without `model` and `stream`.
 *
 * - `createMessage`: resolves to the Anthropic message as JSON text.
 * - `streamMessage`: resolves to the Anthropic stream events, each as JSON text.
 */
export interface AnthropicMessagesApi {
  createMessage(model: string, body: Record<string, unknown>, betas: string[], signal: AbortSignal): Promise<string>;
  streamMessage(
    model: string,
    body: Record<string, unknown>,
    betas: string[],
    signal: AbortSignal
  ): Promise<AsyncIterable<string>>;
}

/** Sends requests to an OpenAI-compatible API. */
export interface OpenAiTransport {
  /**
   * Sends one request.
   * @param path - The API path, such as `/chat/completions`.
   * @param body - The JSON request body.
   * @param signal - Aborts the request.
   * @returns The provider's HTTP response, whatever its status.
   */
  post(path: string, body: string, signal?: AbortSignal): Promise<Response>;
}

/**
 * A provider failure converted for the client.
 *
 * - `status`: the HTTP status to return.
 * - `message`: the message to return.
 * - `misconfigured`: true when the failure is caused by the server's or project's own setup, not the request.
 */
export interface AiProviderError {
  status: number;
  message: string;
  misconfigured: boolean;
}

/**
 * A project's AI provider. Each API it serves is present; the others are absent.
 *
 * Requests are passed to the provider unchanged: no provider translates between formats.
 */
export interface AiProvider {
  readonly anthropic?: AnthropicMessagesApi;
  readonly openai?: OpenAiTransport;
  /**
   * Converts an error thrown by the provider.
   * @param err - The error.
   * @returns The status and message to return to the client.
   */
  toError(err: unknown): AiProviderError;
}

/** An error response from a provider's HTTP API. */
export class AiUpstreamError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'AiUpstreamError';
    this.status = status;
  }
}

/**
 * Returns the Anthropic error type for an HTTP status.
 * @param status - The HTTP status.
 * @returns The Anthropic error type.
 */
export function anthropicErrorType(status: number): string {
  switch (status) {
    case 400:
      return 'invalid_request_error';
    case 401:
      return 'authentication_error';
    case 403:
      return 'permission_error';
    case 404:
      return 'not_found_error';
    case 413:
      return 'request_too_large';
    case 429:
      return 'rate_limit_error';
    case 503:
    case 529:
      return 'overloaded_error';
    default:
      return 'api_error';
  }
}
