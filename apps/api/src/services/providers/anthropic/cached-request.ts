/**
 * Builds Anthropic message requests with prompt caching (cache_control: ephemeral).
 *
 * Layout optimised for maximum prefix cache hits:
 *   1. System prompt (static, cached)
 *   2. Tool definitions (static, last item gets cache_control)
 *   3. Previous messages (growing, partial cache possible)
 *   4. New user input (never cached)
 *
 * Caching is opt-in at Anthropic and a write costs more than plain input, so
 * the user's preference decides which breakpoints are sent:
 *   - `auto` (default): system prompt, tools and the growing conversation.
 *   - `stable-prefix`: system prompt and tools only.
 *   - `off`: none, so nothing is read from or written to the cache.
 *
 * IMPORTANT: the system prompt must NEVER contain timestamps, dynamic status,
 * or any volatile data — these invalidate the prefix cache on every request.
 * Use tools (e.g. get_current_datetime) for dynamic information instead.
 */

import type Anthropic from '@anthropic-ai/sdk';
import type { PromptCachePreference } from '@mangostudio/shared/provider-settings';

import { toPlainJsonSchema } from '../core/tool-mapper';
import type { ToolDefinition } from '../types';
import type { AnthropicOutputParams } from './thinking-config';

export interface BuildCachedRequestOpts {
  systemPrompt: string;
  toolDefinitions: ToolDefinition[];
  messages: Anthropic.MessageParam[];
  cachePreference?: PromptCachePreference;
  /** `max_tokens`, thinking and effort, from `buildAnthropicOutputParams`. */
  outputParams: AnthropicOutputParams;
}

type CacheControl = { type: 'ephemeral' };
const BREAKPOINT: { cache_control: CacheControl } = { cache_control: { type: 'ephemeral' } };

export function buildCachedAnthropicRequest(opts: BuildCachedRequestOpts): AnthropicOutputParams & {
  system: Anthropic.MessageCreateParams['system'];
  tools: Anthropic.MessageCreateParams['tools'];
  messages: Anthropic.MessageParam[];
  cache_control?: CacheControl;
} {
  const { cachePreference = 'auto' } = opts;
  const prefixBreakpoint = cachePreference === 'off' ? {} : BREAKPOINT;
  const conversationBreakpoint = cachePreference === 'auto' ? BREAKPOINT : {};

  // System prompt with cache_control on the block
  const system: Anthropic.MessageCreateParams['system'] = opts.systemPrompt.trim()
    ? [
        {
          type: 'text' as const,
          text: opts.systemPrompt,
          ...prefixBreakpoint,
        },
      ]
    : undefined;

  // Tools with cache_control on the LAST item only (maximises prefix match).
  // Schemas are passed through `toPlainJsonSchema` so Anthropic sees genuine
  // optionals (an omitted key, not a nullable required one) and keeps length
  // bounds the source advertised.
  const tools: Anthropic.MessageCreateParams['tools'] =
    opts.toolDefinitions.length > 0
      ? opts.toolDefinitions.map((t, i, arr) => ({
          name: t.name,
          description: t.description,
          input_schema: toPlainJsonSchema(t.parameters) as Anthropic.Tool['input_schema'],
          ...(i === arr.length - 1 ? prefixBreakpoint : {}),
        }))
      : undefined;

  return {
    system,
    tools,
    messages: opts.messages,
    ...opts.outputParams,
    ...conversationBreakpoint,
  };
}
