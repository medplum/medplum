// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient } from '@medplum/core';
import { getDisplayString, getReferenceString, isNotFound, OperationOutcomeError } from '@medplum/core';
import type { Bundle, Communication, Identifier, Reference, Resource } from '@medplum/fhirtypes';
import type { Message } from '../types/spaces';
import type { ReasoningEffort } from './spaceModels';
import { createConversationTopic, saveMessage } from './spacePersistence';

const fhirRequestToolsId: Identifier = {
  value: 'ai-fhir-request-tools',
  system: 'https://www.medplum.com/bots',
};

const resourceSummaryBotSseId: Identifier = {
  value: 'ai-resource-summary-sse',
  system: 'https://www.medplum.com/bots',
};

const componentGeneratorBotSseId: Identifier = {
  value: 'ai-component-generator-sse',
  system: 'https://www.medplum.com/bots',
};

export interface ToolCall {
  id: string;
  function: {
    name: string;
    arguments: string | Record<string, unknown>;
  };
}

interface FhirRequestArgs {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
}

export interface ExecuteToolCallsResult {
  messages: Message[];
  resourceRefs: Reference[];
}

async function executeFhirRequest(medplum: MedplumClient, args: FhirRequestArgs): Promise<Resource> {
  const { method, path, body } = args;
  switch (method) {
    case 'GET':
      return medplum.get(medplum.fhirUrl(path));
    case 'POST':
      return medplum.post(medplum.fhirUrl(path), body);
    case 'PUT':
      return medplum.put(medplum.fhirUrl(path), body);
    case 'DELETE':
      return medplum.delete(medplum.fhirUrl(path));
    default:
      throw new Error(`Unsupported HTTP method: ${method}`);
  }
}

function extractResourceRefs(result: Resource | Bundle): Reference[] {
  const refs: Reference[] = [];
  if (result.resourceType === 'Bundle' && result.entry) {
    for (const entry of result.entry) {
      if (entry.resource) {
        const ref = getReferenceString(entry.resource);
        if (ref) {
          refs.push({ reference: ref });
        }
      }
    }
  } else {
    const ref = getReferenceString(result);
    if (ref) {
      refs.push({ reference: ref });
    }
  }
  return refs;
}

export class StreamingCodeExtractor {
  private buffer = '';
  private code = '';
  private inCodeBlock = false;

  process(chunk: string): void {
    this.buffer += chunk;

    while (true) {
      if (!this.inCodeBlock) {
        const startMatch = this.buffer.match(/```[\w+-]*[ \t]*\r?\n/);
        if (startMatch?.index !== undefined) {
          this.inCodeBlock = true;
          this.buffer = this.buffer.slice(startMatch.index + startMatch[0].length);
        } else {
          break;
        }
      }

      if (this.inCodeBlock) {
        const endIndex = this.buffer.indexOf('```');
        if (endIndex !== -1) {
          this.code += this.buffer.slice(0, endIndex);
          this.buffer = this.buffer.slice(endIndex + 3);
          this.inCodeBlock = false;
        } else {
          // Keep last 3 chars in buffer in case ``` spans chunks
          const safeLength = Math.max(0, this.buffer.length - 3);
          this.code += this.buffer.slice(0, safeLength);
          this.buffer = this.buffer.slice(safeLength);
          break;
        }
      }
    }
  }

  getCode(): string | undefined {
    const trimmed = this.code.trim();
    return trimmed || undefined;
  }
}

export async function collectFhirData(medplum: MedplumClient, refs: Reference[]): Promise<Resource[]> {
  const results = await Promise.all(
    refs.map(async (ref) => {
      try {
        return await medplum.readReference(ref);
      } catch (error) {
        if (!(error instanceof OperationOutcomeError && isNotFound(error.outcome))) {
          console.error(`Failed to fetch ${ref.reference}:`, error);
        }
        return undefined;
      }
    })
  );
  return results.filter((resource) => resource !== undefined);
}

function toolErrorMessage(toolCall: ToolCall, message: string, details?: string): Message {
  return {
    role: 'tool',
    tool_call_id: toolCall.id,
    content: JSON.stringify({ error: true, message, ...(details !== undefined && { details }) }),
  };
}

/**
 * Runs every tool call and returns one tool message per call. OpenAI requires a reply for
 * every tool_call_id, so a call that cannot be parsed or executed still produces a message,
 * carrying the error back to the model instead of throwing.
 * @param medplum - The Medplum client instance
 * @param toolCalls - The tool calls requested by the model
 * @param onFhirRequest - Called with a short description before each FHIR request runs
 * @returns The tool messages and the references of every resource they returned
 */
export async function executeToolCalls(
  medplum: MedplumClient,
  toolCalls: ToolCall[],
  onFhirRequest?: (request: string) => void
): Promise<ExecuteToolCallsResult> {
  const messages: Message[] = [];
  const resourceRefs: Reference[] = [];

  for (const toolCall of toolCalls) {
    if (toolCall.function.name === 'fhir_request') {
      let args: FhirRequestArgs | undefined;
      try {
        args =
          typeof toolCall.function.arguments === 'string'
            ? (JSON.parse(toolCall.function.arguments) as FhirRequestArgs)
            : (toolCall.function.arguments as unknown as FhirRequestArgs);
      } catch (err) {
        const details = err instanceof Error ? err.message : 'Unknown error';
        messages.push(toolErrorMessage(toolCall, 'Invalid tool arguments', details));
        continue;
      }

      onFhirRequest?.(`${args.method} ${args.path}`);

      try {
        const result = await executeFhirRequest(medplum, args);
        resourceRefs.push(...extractResourceRefs(result));
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify(result),
        });
      } catch (err) {
        const details = err instanceof Error ? err.message : 'Unknown error';
        messages.push(toolErrorMessage(toolCall, `Unable to execute ${args.method}: ${args.path}`, details));
      }
    } else if (toolCall.function.name === 'set_visualization') {
      // Acknowledge visualization tool call (handled separately via visualize flag)
      messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify({ acknowledged: true }),
      });
    } else {
      messages.push(toolErrorMessage(toolCall, `Unrecognized tool: ${toolCall.function.name}`));
    }
  }

  return { messages, resourceRefs };
}

type ApiMessage = Pick<Message, 'role' | 'content' | 'tool_calls' | 'tool_call_id'> & { assistant_content?: string };

/**
 * Claude's full reply behind an assistant message, thinking included, as the opaque string the
 * bot returned. Claude rejects thinking replayed under another system prompt or an edited
 * history, so this goes only to the bot that returned it, within the same turn, and is never saved.
 */
type AssistantContents = ReadonlyMap<Message, string>;

/**
 * Strip display-only fields that should not be sent to the AI API
 * @param messages - The messages to strip
 * @param assistantContents - Claude's full replies to send back with their messages
 * @returns Messages with only API-relevant fields
 */
function toApiMessages(messages: Message[], assistantContents?: AssistantContents): ApiMessage[] {
  return messages.map((message) => {
    const { role, content, tool_calls, tool_call_id } = message;
    const assistantContent = assistantContents?.get(message);
    return {
      role,
      content,
      ...(tool_calls !== undefined && { tool_calls }),
      ...(tool_call_id !== undefined && { tool_call_id }),
      ...(assistantContent !== undefined && { assistant_content: assistantContent }),
    };
  });
}

/**
 * Finds the bot to run for an identifier. Several bots can share one, so the newest wins.
 * @param medplum - The Medplum client
 * @param identifier - The bot identifier
 * @returns The bot id
 */
export async function resolveBotId(medplum: MedplumClient, identifier: Identifier): Promise<string> {
  const bot = await medplum.searchOne('Bot', {
    identifier: `${identifier.system}|${identifier.value}`,
    _sort: '-_lastUpdated',
  });
  if (!bot?.id) {
    throw new Error(`Bot not found: ${identifier.value}`);
  }
  return bot.id;
}

export async function sendToBot(
  medplum: MedplumClient,
  botId: Identifier,
  messages: Message[],
  model: string,
  reasoningEffort: ReasoningEffort,
  assistantContents?: AssistantContents
): Promise<{ content?: string; toolCalls?: ToolCall[]; visualize?: boolean; assistantContent?: string }> {
  const response = await medplum.executeBot(await resolveBotId(medplum, botId), {
    resourceType: 'Parameters',
    parameter: [
      { name: 'messages', valueString: JSON.stringify(toApiMessages(messages, assistantContents)) },
      { name: 'model', valueString: model },
      { name: 'reasoning_effort', valueString: reasoningEffort },
    ],
  });

  const content = response.parameter?.find((p: { name: string }) => p.name === 'content')?.valueString;
  const toolCallsStr = response.parameter?.find((p: { name: string }) => p.name === 'tool_calls')?.valueString;
  const toolCalls = toolCallsStr ? JSON.parse(toolCallsStr) : undefined;
  const visualize = response.parameter?.find((p: { name: string }) => p.name === 'visualize')?.valueBoolean;
  const assistantContent = response.parameter?.find(
    (p: { name: string }) => p.name === 'assistant_content'
  )?.valueString;

  return { content, toolCalls, visualize, assistantContent };
}

export interface StreamingResult {
  content: string;
  code?: string;
}

export async function sendToBotStreaming(
  medplum: MedplumClient,
  botId: Identifier,
  messages: Message[],
  model: string,
  reasoningEffort: ReasoningEffort,
  onChunk?: (chunk: string) => void,
  additionalParams?: { name: string; valueString: string }[]
): Promise<StreamingResult> {
  const url = medplum.fhirUrl('Bot', await resolveBotId(medplum, botId), '$execute').toString();
  const codeExtractor = new StreamingCodeExtractor();

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${medplum.getAccessToken()}`,
      'Content-Type': 'application/fhir+json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      resourceType: 'Parameters',
      parameter: [
        { name: 'messages', valueString: JSON.stringify(toApiMessages(messages)) },
        { name: 'model', valueString: model },
        { name: 'reasoning_effort', valueString: reasoningEffort },
        ...(additionalParams || []),
      ],
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Bot execution failed: ${response.status} - ${errorText}`);
  }

  const contentType = response.headers.get('Content-Type') || '';
  const isStreaming = contentType.includes('text/event-stream');

  // Handle non-streaming (buffered) JSON response
  if (!isStreaming) {
    const data = await response.json();
    const content = data.parameter?.find((p: { name: string }) => p.name === 'content')?.valueString || '';
    if (content) {
      onChunk?.(content);
      codeExtractor.process(content);
    }
    return { content, code: codeExtractor.getCode() };
  }

  // Handle streaming SSE response
  if (!response.body) {
    throw new Error('No response body');
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let fullContent = '';
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim()) {
          continue;
        }

        if (line.startsWith('data: ')) {
          const data = line.slice(6);
          if (!data || data === '[DONE]') {
            continue;
          }

          let frame: { error?: unknown; content?: string; choices?: { delta?: { content?: string } }[] };
          try {
            frame = JSON.parse(data);
          } catch {
            continue;
          }

          // A failure mid-stream arrives as an error frame, not a non-2xx status
          if (typeof frame.error === 'string') {
            throw new Error(frame.error);
          }

          const chunk = frame.content || frame.choices?.[0]?.delta?.content;
          if (chunk) {
            fullContent += chunk;
            codeExtractor.process(chunk);
            onChunk?.(chunk);
          }
        }
      }
    }
  } finally {
    // An error frame throws out of the loop; stop reading rather than wait for the server to close
    await reader.cancel().catch(() => undefined);
  }

  return { content: fullContent, code: codeExtractor.getCode() };
}

/**
 * Progress callbacks fired while a message is processed. All are optional.
 */
export interface ProcessMessageEvents {
  /** The first message of a conversation created this topic. */
  onTopicCreated?: (topic: Communication) => void;
  /** The conversation grew (tool calls, tool replies); receives a copy of it so far. */
  onProgress?: (messages: Message[]) => void;
  /** A FHIR request is about to run (description), or has finished (undefined). */
  onFhirRequest?: (request: string | undefined) => void;
  /** A chunk of the summary response was received. */
  onStreamChunk?: (chunk: string) => void;
  /** Component generation has begun; the first code chunk may take a while. */
  onComponentStart?: () => void;
  /** A chunk of the generated component code was received. */
  onComponentStreamChunk?: (chunk: string) => void;
}

export interface ProcessMessageOptions {
  medplum: MedplumClient;
  /** The conversation so far, before the user message. Never mutated. */
  messages: Message[];
  /** The message being sent. Its selectedPatients, if any, are added as context. */
  userMessage: Message;
  /** The current topic. When undefined, a topic is created from the user message. */
  topicId: string | undefined;
  model: string;
  reasoningEffort: ReasoningEffort;
  events?: ProcessMessageEvents;
}

export interface ProcessMessageResult {
  topicId: string | undefined;
  assistantMessage: Message;
  /** The full conversation after this exchange: input messages, user message, tool turns, reply. */
  messages: Message[];
}

const MAX_AGENT_ITERATIONS = 10;

/**
 * Sends a user message through the agent loop and returns the resulting conversation.
 *
 * The function is pure with respect to its inputs: `messages` is copied, not mutated, and
 * every intermediate message (patient context, tool calls, tool replies) is appended to the
 * copy returned in the result. Persistence happens as the exchange progresses so a failure
 * mid-loop leaves the stored conversation consistent.
 * @param options - The message, conversation and model settings
 * @returns The new topic id (if created), the assistant reply and the full message list
 */
export async function processMessage(options: ProcessMessageOptions): Promise<ProcessMessageResult> {
  const { medplum, messages, userMessage, model, reasoningEffort, events = {} } = options;
  const next: Message[] = [...messages, userMessage];

  let topicId = options.topicId;
  if (!topicId) {
    const newTopic = await createConversationTopic(medplum, (userMessage.content ?? '').substring(0, 100), model);
    topicId = newTopic.id;
    events.onTopicCreated?.(newTopic);
  }

  const persist = async (message: Message): Promise<void> => {
    if (topicId) {
      await saveMessage(medplum, topicId, message);
    }
  };

  await persist(userMessage);

  const selectedPatients = userMessage.selectedPatients ?? [];
  if (selectedPatients.length > 0) {
    const patientLines = selectedPatients.map((p) => {
      const displayName = 'resourceType' in p ? getDisplayString(p) : (p.display ?? 'Unknown');
      return `- ${displayName} (${getReferenceString(p)})`;
    });
    next.push({
      role: 'system',
      content: `The user has pre-selected the following patient(s) for this request. Use these patient references when the request involves a patient and do not ask which patient:\n${patientLines.join('\n')}`,
    });
  }

  const allResourceRefs: Reference[] = [];
  const assistantContents = new Map<Message, string>();
  let visualize = false;
  let content: string | undefined;
  let loopCompleted = false;

  for (let iteration = 0; iteration < MAX_AGENT_ITERATIONS; iteration++) {
    const translatorResponse = await sendToBot(
      medplum,
      fhirRequestToolsId,
      next,
      model,
      reasoningEffort,
      assistantContents
    );

    // No tool calls = bot is done, has final answer
    if (!translatorResponse.toolCalls || translatorResponse.toolCalls.length === 0) {
      content = translatorResponse.content;
      loopCompleted = true;
      break;
    }

    if (translatorResponse.visualize) {
      visualize = true;
    }

    const assistantMessageWithToolCalls: Message = {
      role: 'assistant',
      content: null,
      tool_calls: translatorResponse.toolCalls,
    };
    if (translatorResponse.assistantContent) {
      assistantContents.set(assistantMessageWithToolCalls, translatorResponse.assistantContent);
    }
    next.push(assistantMessageWithToolCalls);
    events.onProgress?.([...next]);

    const { messages: toolMessages, resourceRefs } = await executeToolCalls(
      medplum,
      translatorResponse.toolCalls,
      (request) => events.onFhirRequest?.(`Step ${iteration + 1}: ${request}`)
    );
    next.push(...toolMessages);
    allResourceRefs.push(...resourceRefs);
    events.onProgress?.([...next]);

    // Saved in order, one at a time: a reload orders by creation time, and the tool_calls
    // message must precede its replies even if the loop fails midway.
    await persist(assistantMessageWithToolCalls);
    for (const toolMessage of toolMessages) {
      await persist(toolMessage);
    }

    // Reset FHIR indicator while bot thinks about next step
    events.onFhirRequest?.(undefined);
  }

  // The translator bot only decides tool calls and writes little or no prose. Once a
  // conversation holds tool results, every reply (even on turns without new tool calls)
  // comes from the summary bot, which writes the answer and streams it.
  if (next.some((m) => m.role === 'tool')) {
    const result = await sendToBotStreaming(
      medplum,
      resourceSummaryBotSseId,
      next,
      model,
      reasoningEffort,
      events.onStreamChunk
    );
    content = result.content;
  }

  if (!loopCompleted && content) {
    content +=
      '\n\n_Note: The request reached the processing limit before fully completing. Try a more specific question or break it into smaller parts._';
  } else if (!loopCompleted) {
    content =
      'The request reached the processing limit before any results could be gathered. Try a more specific question or break it into smaller parts.';
  }

  let componentCode: string | undefined;
  if (visualize && allResourceRefs.length > 0) {
    events.onComponentStart?.();
    const fhirData = await collectFhirData(medplum, allResourceRefs);
    const result = await sendToBotStreaming(
      medplum,
      componentGeneratorBotSseId,
      next,
      model,
      reasoningEffort,
      events.onComponentStreamChunk ?? events.onStreamChunk,
      [{ name: 'fhirData', valueString: JSON.stringify(fhirData) }]
    );
    componentCode = result.code;
  }

  const uniqueRefs = [...new Map(allResourceRefs.map((ref) => [ref.reference, ref])).values()];
  const assistantMessage: Message = {
    role: 'assistant',
    content: content || 'I received your message but was unable to generate a response. Please try again.',
    resources: uniqueRefs.length > 0 ? uniqueRefs : undefined,
    componentCode,
  };

  await persist(assistantMessage);

  return {
    topicId,
    assistantMessage,
    messages: [...next, assistantMessage],
  };
}
