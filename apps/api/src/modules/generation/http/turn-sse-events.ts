/**
 * Wire framing shared by the routes that stream a turn: one `data:` frame per
 * event, and the mapping from the turn's internal events to the SSE payloads
 * the frontend's stream reader parses.
 */

import type { SSEErrorEvent } from '@mangostudio/shared/streaming';

import type { StreamEvent } from '../application/stream-text-turn';

export function sseEvent(data: object): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
}

/**
 * Every field of an event goes to the browser, so a field that must stay on the
 * hub does not belong on `StreamEvent`. The cases below are the events whose
 * wire shape differs.
 */
export function toSsePayload(event: StreamEvent): object {
  switch (event.type) {
    case 'question':
      return {
        type: 'question',
        toolCallId: event.part.toolCallId,
        questions: event.part.questions,
        done: false,
      };
    case 'mcp_elicitation':
      return {
        type: 'mcp_elicitation_request',
        elicitationId: event.part.elicitationId,
        toolCallId: event.part.toolCallId,
        serverSlug: event.part.serverSlug,
        message: event.part.message,
        fields: event.part.fields,
        status: event.part.status,
        done: false,
      };
    case 'todo_update':
      return {
        type: 'todo_update',
        toolCallId: event.part.toolCallId,
        todos: event.part.todos,
        done: false,
      };
    case 'mcp_media':
      return {
        type: 'mcp_media',
        toolCallId: event.part.toolCallId,
        serverSlug: event.part.serverSlug,
        toolName: event.part.toolName,
        kind: event.part.kind,
        mimeType: event.part.mimeType,
        url: event.part.url,
        uri: event.part.uri,
        done: false,
      };
    case 'done':
      return {
        type: 'done',
        done: true,
        messageId: event.messageId,
        generationTime: event.generationTime,
      };
    case 'error': {
      const errorEvent: SSEErrorEvent = {
        type: 'error',
        error: event.error,
        ...(event.code ? { code: event.code } : {}),
        done: true,
      };
      return errorEvent;
    }
    default:
      return { ...event, done: false };
  }
}
