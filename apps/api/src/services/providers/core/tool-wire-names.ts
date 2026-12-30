/**
 * The one place a tool's name changes between the hub and a vendor.
 *
 * MCP allows tool names no vendor accepts (`admin.tools.list`, or one longer
 * than 64 characters), and a vendor refuses the whole request over one of them.
 * The hub keeps the real name everywhere it stores or shows a tool: agent tool
 * lists, tool settings, messages. Only the request to the vendor carries another
 * form, and what the vendor answers is mapped back before anyone reads it.
 */

import type { MessagePart } from '@mangostudio/shared/types';

import { computeHash } from '../../../utils/hash';
import type {
  AgentEvent,
  AgentTurnRequest,
  AIProvider,
  ChatTurnContext,
  ToolDefinition,
} from '../types';

const WIRE_NAME_MAX_LENGTH = 64;
/** What Anthropic, OpenAI (and the endpoints that copy it) and Gemini all accept. */
const WIRE_NAME_PATTERN = new RegExp(`^[A-Za-z0-9_-]{1,${WIRE_NAME_MAX_LENGTH}}$`);
const WIRE_HASH_LENGTH = 10;

interface ToolWireNames {
  toWire(name: string): string;
  /** A name none of the definitions carried comes back unchanged. */
  fromWire(wireName: string): string;
}

/**
 * The hash of the real name keeps `a.b` and `a_b` apart, and does not depend on
 * which other tools are listed, so history replays under the name first sent.
 */
function buildWireName(name: string, attempt: number): string {
  const hash = computeHash(attempt === 0 ? name : `${name}\n${attempt}`).slice(0, WIRE_HASH_LENGTH);
  const readable = name
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, WIRE_NAME_MAX_LENGTH - WIRE_HASH_LENGTH - 1);
  return `${readable}_${hash}`;
}

function createToolWireNames(definitions: readonly ToolDefinition[]): ToolWireNames {
  const wireByName = new Map<string, string>();
  const nameByWire = new Map<string, string>();
  const refused: string[] = [];
  for (const { name } of definitions) {
    if (WIRE_NAME_PATTERN.test(name)) nameByWire.set(name, name);
    else refused.push(name);
  }
  // Accepted names went first, so a server that lists a tool under another
  // tool's wire form cannot take calls meant for that tool. Sorted, so the
  // outcome does not depend on listing order.
  for (const name of [...new Set(refused)].sort()) {
    let attempt = 0;
    while (nameByWire.has(buildWireName(name, attempt))) attempt += 1;
    const wireName = buildWireName(name, attempt);
    wireByName.set(name, wireName);
    nameByWire.set(wireName, name);
  }

  return {
    // History can name a tool that is gone, or one a model made up. It takes
    // the same form, because the vendor checks those names as well.
    toWire: (name) =>
      wireByName.get(name) ?? (WIRE_NAME_PATTERN.test(name) ? name : buildWireName(name, 0)),
    fromWire: (wireName) => nameByWire.get(wireName) ?? wireName,
  };
}

function renameDefinitions(
  definitions: readonly ToolDefinition[],
  names: ToolWireNames
): ToolDefinition[] {
  return definitions.map((definition) => ({ ...definition, name: names.toWire(definition.name) }));
}

function renameHistory(
  history: readonly ChatTurnContext[],
  names: ToolWireNames
): ChatTurnContext[] {
  const renamePart = (part: MessagePart): MessagePart =>
    part.type === 'tool_call' ? { ...part, name: names.toWire(part.name) } : part;
  return history.map((turn) =>
    turn.parts ? { ...turn, parts: turn.parts.map(renamePart) } : turn
  );
}

/**
 * The definitions as {@link streamAgentTurn} sends them. A continuation cursor
 * stores the hash of these, so whoever checks one must hash the same form.
 *
 * // Usage: computeToolsetHash(toWireToolDefinitions(toolDefinitions))
 */
export function toWireToolDefinitions(definitions: readonly ToolDefinition[]): ToolDefinition[] {
  return renameDefinitions(definitions, createToolWireNames(definitions));
}

/**
 * Streams one agent turn with every tool under a name the vendor accepts. Turns
 * go through here, never straight to `provider.generateAgentTurnStream`.
 *
 * // Usage: for await (const event of streamAgentTurn(provider, request)) { ... }
 */
export async function* streamAgentTurn(
  provider: Pick<AIProvider, 'generateAgentTurnStream'>,
  request: AgentTurnRequest
): AsyncGenerator<AgentEvent> {
  const names = createToolWireNames(request.toolDefinitions ?? []);
  const events = provider.generateAgentTurnStream({
    ...request,
    history: renameHistory(request.history, names),
    ...(request.toolDefinitions
      ? { toolDefinitions: renameDefinitions(request.toolDefinitions, names) }
      : {}),
    ...(request.toolResults
      ? {
          toolResults: request.toolResults.map((result) => ({
            ...result,
            name: names.toWire(result.name),
          })),
        }
      : {}),
  });

  for await (const event of events) {
    if (
      (event.type === 'tool_call_started' || event.type === 'tool_call_completed') &&
      event.name
    ) {
      yield { ...event, name: names.fromWire(event.name) };
    } else {
      yield event;
    }
  }
}
