// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

/** One server-sent event. */
export interface SseEvent {
  event?: string;
  data: string;
}

/**
 * Reads server-sent events from a response body.
 * Fields other than `event` and `data` are dropped.
 * @param body - The response body.
 * @yields Each event, in order.
 */
export async function* readSseEvents(body: NonNullable<Response['body']>): AsyncGenerator<SseEvent> {
  let buffer = '';
  let event: string | undefined;
  let data: string[] = [];
  for await (const text of body.pipeThrough(new TextDecoderStream())) {
    buffer += text;
    let end = buffer.indexOf('\n');
    while (end >= 0) {
      let line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      if (line === '') {
        if (data.length) {
          yield { event, data: data.join('\n') };
        }
        event = undefined;
        data = [];
      } else if (line.startsWith('data:')) {
        data.push(stripSpace(line.slice(5)));
      } else if (line.startsWith('event:')) {
        event = stripSpace(line.slice(6));
      }
      end = buffer.indexOf('\n');
    }
  }
  if (data.length) {
    yield { event, data: data.join('\n') };
  }
}

/**
 * Formats one server-sent event.
 * @param e - The event.
 * @returns The event as SSE text.
 */
export function formatSseEvent(e: SseEvent): string {
  const lines = e.data.split('\n').map((line) => `data: ${line}\n`);
  return (e.event ? `event: ${e.event}\n` : '') + lines.join('') + '\n';
}

function stripSpace(value: string): string {
  return value.startsWith(' ') ? value.slice(1) : value;
}
