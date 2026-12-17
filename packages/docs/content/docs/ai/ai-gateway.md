---
id: ai-gateway
title: AI Gateway
weight: 70
---

The Medplum AI gateway exposes your project's AI provider through the standard Anthropic Messages and OpenAI Chat Completions APIs. Clients authenticate with a Medplum access token, and Medplum forwards each request to the project's provider unchanged. Because the gateway speaks the standard APIs, the Anthropic and OpenAI SDKs and agents that accept a custom base URL work without changes, and no model provider credentials leave the Medplum server.

## Endpoints

| API                     | Endpoint                              | Base URL for SDKs and agents           |
| ----------------------- | ------------------------------------- | -------------------------------------- |
| Anthropic Messages      | `POST /ai/anthropic/v1/messages`      | `https://api.medplum.com/ai/anthropic` |
| OpenAI Chat Completions | `POST /ai/openai/v1/chat/completions` | `https://api.medplum.com/ai/openai/v1` |

Authenticate with a Medplum access token sent as `Authorization: Bearer`. With the Anthropic SDK, pass the token as `authToken`, not `apiKey`.

The request and response bodies are those of the [Anthropic Messages API](https://docs.claude.com/en/api/messages) and the [OpenAI Chat Completions API](https://platform.openai.com/docs/api-reference/chat), including streaming with server-sent events and tool use. Errors use each API's error shape. Other paths under `/ai/anthropic` and `/ai/openai` return 404.

## Requirements

- The gateway is for server-side and agent clients. It does not allow cross-origin requests, so it cannot be called from a browser.
- The project must have the `ai` feature enabled.
- Patient and RelatedPerson logins, and logins limited by SMART resource scopes, are not allowed.
- The project's AI provider must serve the API you call. See [Choosing a provider](#choosing-a-provider).

## Choosing a provider

Each project has one AI provider, used by both the gateway and the [`$ai` operation](/docs/ai/ai-operation).

| Provider                       | Configuration                                                                                                                  | APIs served                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Your own OpenAI-compatible API | Project secret `OPENAI_API_KEY`, and optionally `LLM_BASE_URL` (for example, a LiteLLM proxy)                                  | OpenAI Chat Completions                                                                                           |
| AWS Bedrock                    | A Super Admin sets the `aiProvider` [system setting](/docs/self-hosting/project-settings#project-system-settings) to `bedrock` | Anthropic Messages for Anthropic models, and OpenAI Chat Completions for the models Bedrock serves in that format |

The gateway does not translate between APIs. A request to an API that the project's provider does not serve returns 400.

With Bedrock, the `model` is a Bedrock model or inference profile ID, such as `us.anthropic.claude-sonnet-5-5` or `openai.gpt-oss-120b-1:0`. Bedrock decides which models serve which API: Anthropic models serve the Anthropic Messages API but not OpenAI Chat Completions. See the [Bedrock API compatibility table](https://docs.aws.amazon.com/bedrock/latest/userguide/models-api-compatibility.html). The server calls Bedrock in its own AWS region, so use an inference profile prefix that matches it: `us.` for US regions, `eu.` for EU regions, or `global.` for any region.

## Examples

### Anthropic SDK

```ts
import Anthropic from '@anthropic-ai/sdk';

const anthropic = new Anthropic({
  baseURL: 'https://api.medplum.com/ai/anthropic',
  authToken: process.env.MEDPLUM_ACCESS_TOKEN,
});

const message = await anthropic.messages.create({
  model: 'us.anthropic.claude-sonnet-5-5',
  max_tokens: 1024,
  messages: [{ role: 'user', content: 'Summarize this patient note: ...' }],
});
```

### OpenAI SDK

```ts
import OpenAI from 'openai';

const openai = new OpenAI({
  baseURL: 'https://api.medplum.com/ai/openai/v1',
  apiKey: process.env.MEDPLUM_ACCESS_TOKEN,
});

const completion = await openai.chat.completions.create({
  model: 'gpt-5.4',
  messages: [{ role: 'user', content: 'Summarize this patient note: ...' }],
});
```

### Coding agents

Agents that read the Anthropic base URL from the environment can use the gateway directly when the project's provider serves the Anthropic Messages API:

```bash
export ANTHROPIC_BASE_URL=https://api.medplum.com/ai/anthropic
export ANTHROPIC_AUTH_TOKEN=<medplum access token>
export ANTHROPIC_MODEL=us.anthropic.claude-sonnet-5-5
export ANTHROPIC_DEFAULT_HAIKU_MODEL=us.anthropic.claude-haiku-5-5
```

Set the small model too: agents use it for background tasks, and without it they request a model name the provider does not accept.

## Usage logging

Every request is logged with its token usage and recorded as an `AuditEvent`. Streamed OpenAI Chat Completions responses report usage only when the request sets `stream_options.include_usage`.

## Self-hosting

The gateway is off by default. Enable it on the server with the `aiGatewayEnabled` server setting.

The server calls Bedrock in `awsRegion` with its own AWS credentials. Grant its role `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the models you want projects to use: the IAM policy decides which models are available. A model it does not allow returns 404 on the Anthropic Messages API. On the OpenAI-format APIs, Bedrock reports the denial like rejected credentials, so it returns 500 and the server logs the cause. For `$ai` requests that use Bedrock's OpenAI-format Responses API, also grant `bedrock:InvokeModel` on the account's Bedrock projects (`arn:aws:bedrock:<region>:<account>:project/*`). With the Medplum CDK, set `bedrockEnabled: true` in the infra config to grant these on all Bedrock models. To limit which models projects can use, and what they can spend, grant the role only those models instead. Request bodies may be up to 20 MB.
