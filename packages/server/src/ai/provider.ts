// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { badRequest, getStatus, isObject, normalizeErrorString, OperationOutcomeError } from '@medplum/core';
import type { Project } from '@medplum/fhirtypes';
import { getBedrockProvider } from '../cloud/aws/bedrock';
import { getConfig } from '../config/loader';
import { getLogger } from '../logger';
import { safeFetch } from '../util/url';
import type { AiProvider, AiProviderError, OpenAiTransport } from './types';
import { AiUpstreamError } from './types';

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

/**
 * Returns the project's AI provider.
 *
 * A Super Admin can put the project on a provider the server pays for with the `aiProvider` system setting.
 * Otherwise the project uses its own OpenAI-compatible API, from the `OPENAI_API_KEY` and `LLM_BASE_URL` secrets.
 * @param project - The project.
 * @returns The provider, or undefined if the project has none.
 */
export function getAiProvider(project: Project): AiProvider | undefined {
  const providerName = project.systemSetting?.find((s) => s.name === 'aiProvider')?.valueString;
  if (providerName === 'bedrock') {
    return getBedrockProvider(getConfig().awsRegion);
  }

  const apiKey = project.secret?.find((s) => s.name === 'OPENAI_API_KEY')?.valueString;
  if (apiKey) {
    const baseUrl = project.secret?.find((s) => s.name === 'LLM_BASE_URL')?.valueString ?? DEFAULT_OPENAI_BASE_URL;
    return new OpenAiCompatibleProvider(apiKey, baseUrl);
  }

  return undefined;
}

/** A project's own OpenAI-compatible API, such as OpenAI or a LiteLLM proxy. */
class OpenAiCompatibleProvider implements AiProvider {
  readonly openai: OpenAiTransport;

  constructor(apiKey: string, baseUrl: string) {
    // Strip any trailing slashes without a regex to avoid backtracking concerns
    while (baseUrl.endsWith('/')) {
      baseUrl = baseUrl.slice(0, -1);
    }
    this.openai = {
      post: async (path, body, signal) => {
        try {
          return await safeFetch(`${baseUrl}${path}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
            body,
            signal,
          });
        } catch (err) {
          if (signal?.aborted) {
            throw err;
          }
          const cause = (err as Error).cause;
          getLogger().warn('AI request could not be sent', {
            name: (err as Error).name,
            code: isObject(cause) ? cause.code : undefined,
          });
          throw new OperationOutcomeError(
            badRequest('Request could not be sent - check the OPENAI_API_KEY and LLM_BASE_URL project secrets')
          );
        }
      },
    };
  }

  /**
   * Converts an error from the project's own provider. Its messages describe the project's own account,
   * so they are returned as is. An upstream 401 or 403 means the project's API key was rejected,
   * which is the project's configuration rather than the caller's credentials, so it is returned as 500.
   * @param err - The error.
   * @returns The status and message to return to the client.
   */
  toError(err: unknown): AiProviderError {
    if (err instanceof OperationOutcomeError) {
      return { status: getStatus(err.outcome), message: normalizeErrorString(err), misconfigured: true };
    }
    if (err instanceof AiUpstreamError) {
      const misconfigured = err.status === 401 || err.status === 403;
      return { status: misconfigured ? 500 : err.status, message: err.message, misconfigured };
    }
    return { status: 500, message: normalizeErrorString(err), misconfigured: false };
  }
}
