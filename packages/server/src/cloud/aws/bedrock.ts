// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  BedrockRuntimeClient,
  InvokeModelCommand,
  InvokeModelWithResponseStreamCommand,
} from '@aws-sdk/client-bedrock-runtime';
import { SignatureV4 } from '@smithy/signature-v4';
import type { AiProvider, AiProviderError, AnthropicMessagesApi, OpenAiTransport } from '../../ai/types';
import { AiUpstreamError } from '../../ai/types';

/** The `anthropic_version` that Bedrock requires in place of the `anthropic-version` header. */
export const BEDROCK_ANTHROPIC_VERSION = 'bedrock-2023-05-31';

const DEFAULT_ERROR_MESSAGE = 'Upstream model error';

/** Text that identifies server-side resources rather than the request. */
const SERVER_DETAIL = /arn:|\d{12}/i;

const providers = new Map<string, BedrockProvider>();

/**
 * Returns the Bedrock provider for a region.
 * @param region - The AWS region to call Bedrock in.
 * @returns The provider.
 */
export function getBedrockProvider(region: string): BedrockProvider {
  let provider = providers.get(region);
  if (!provider) {
    provider = new BedrockProvider(region);
    providers.set(region, provider);
  }
  return provider;
}

/**
 * Serves AI requests with the models on AWS Bedrock, using the server's AWS credentials.
 *
 * Bedrock serves each model in one or more formats: Anthropic models in the Anthropic Messages format
 * (through InvokeModel), and other models in the OpenAI Chat Completions format. Requests are sent to the
 * Bedrock API for their format, and a model that does not support that format is rejected by Bedrock.
 * Which models the server may call is set by its IAM policy.
 */
export class BedrockProvider implements AiProvider {
  readonly anthropic: AnthropicMessagesApi;
  readonly openai: OpenAiTransport;

  /**
   * @param region - The AWS region to call Bedrock in.
   */
  constructor(region: string) {
    const client = new BedrockRuntimeClient({ region });
    this.anthropic = {
      createMessage: async (model, body, betas, signal) => {
        const command = new InvokeModelCommand(toBedrockCommand(model, body, betas));
        const output = await client.send(command, { abortSignal: signal });
        return output.body.transformToString();
      },
      streamMessage: async (model, body, betas, signal) => {
        const command = new InvokeModelWithResponseStreamCommand(toBedrockCommand(model, body, betas));
        const output = await client.send(command, { abortSignal: signal });
        return decodeChunks(output.body);
      },
    };
    const hostname = `bedrock-runtime.${region}.amazonaws.com`;
    const signer = new SignatureV4({
      service: 'bedrock',
      region,
      credentials: client.config.credentials,
      sha256: client.config.sha256,
    });
    this.openai = {
      post: async (path, body, signal) => {
        const signed = await signer.sign({
          method: 'POST',
          protocol: 'https:',
          hostname,
          path: `/openai/v1${path}`,
          headers: { host: hostname, 'content-type': 'application/json' },
          body,
        });
        return fetch(`https://${hostname}/openai/v1${path}`, {
          method: 'POST',
          headers: signed.headers,
          body,
          signal,
        });
      },
    };
  }

  /**
   * Converts a Bedrock error to an HTTP status and message.
   *
   * Request validation messages describe the request body, so they are returned as is unless they
   * name server-side resources. Every other error gets a generic message; the status identifies the failure.
   * An `AccessDeniedException` means the server's IAM policy does not allow the model, so it is returned
   * as 404. Any other upstream 401 or 403 means the server's own credentials were rejected (InvokeModel
   * reports those as 403, such as `UnrecognizedClientException`), so it is returned as 500 and flagged as
   * `misconfigured`. The OpenAI-format API reports rejected credentials as 401.
   * @param err - The error thrown by the Bedrock SDK, or an error response from the OpenAI-format API.
   * @returns The HTTP status, the message, and whether the server is misconfigured.
   */
  toError(err: unknown): AiProviderError {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number }; message?: string };
    const upstream = err instanceof AiUpstreamError ? err.status : (e.$metadata?.httpStatusCode ?? 500);
    if (upstream === 403 && (e.name === 'AccessDeniedException' || err instanceof AiUpstreamError)) {
      return { status: 404, message: 'Model not available', misconfigured: false };
    }
    if (upstream === 401 || upstream === 403) {
      return { status: 500, message: DEFAULT_ERROR_MESSAGE, misconfigured: true };
    }
    const describesRequest = e.name === 'ValidationException' || err instanceof AiUpstreamError;
    const message =
      upstream < 500 && describesRequest && e.message && !SERVER_DETAIL.test(e.message)
        ? e.message
        : DEFAULT_ERROR_MESSAGE;
    return { status: upstream, message, misconfigured: false };
  }
}

/**
 * Converts an Anthropic Messages request body to a Bedrock InvokeModel body.
 *
 * Bedrock takes the model from the URL and streaming from the command, reads `anthropic_version`
 * from the body, and reads beta flags from `anthropic_beta` instead of the `anthropic-beta` header.
 * Everything else is passed through unchanged.
 * @param body - The Anthropic Messages request body, without `model` and `stream`.
 * @param betas - The beta flags from the `anthropic-beta` request header.
 * @returns The Bedrock InvokeModel body.
 */
export function toBedrockBody(body: Record<string, unknown>, betas: string[]): Record<string, unknown> {
  const result: Record<string, unknown> = { anthropic_version: BEDROCK_ANTHROPIC_VERSION, ...body };
  if (betas.length && result.anthropic_beta === undefined) {
    result.anthropic_beta = betas;
  }
  return result;
}

function toBedrockCommand(
  model: string,
  body: Record<string, unknown>,
  betas: string[]
): { modelId: string; contentType: string; accept: string; body: string } {
  return {
    modelId: model,
    contentType: 'application/json',
    accept: 'application/json',
    body: JSON.stringify(toBedrockBody(body, betas)),
  };
}

/**
 * Decodes a Bedrock response stream. Each chunk is one Anthropic stream event.
 * @param body - The Bedrock response stream.
 * @yields The Anthropic stream events as JSON text.
 */
async function* decodeChunks(
  body: AsyncIterable<{ chunk?: { bytes?: Uint8Array } }> | undefined
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  for await (const event of body ?? []) {
    if (event.chunk?.bytes) {
      yield decoder.decode(event.chunk.bytes);
    }
  }
}
