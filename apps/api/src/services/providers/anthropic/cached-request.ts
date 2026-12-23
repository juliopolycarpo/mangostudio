/**
 * Builds Anthropic message requests with prompt caching (cache_control: ephemeral).
 *
 * Layout optimised for maximum prefix cache hits:
 *   1. System prompt (static, cached)
 *   2. Tool definitions (static, last item gets cache_control)
 *   3. Previous messages (growing, partial cache possible)
 *   4. New user input (never cached)
 *
 * IMPORTANT: the system prompt must NEVER contain timestamps, dynamic status,
 * or any volatile data — these invalidate the prefix cache on every request.
 * Use tools (e.g. get_current_datetime) for dynamic information instead.
 */

import type Anthropic from '@anthropic-ai/sdk';

import { toPlainJsonSchema } from '../core/tool-mapper';
import type { ToolDefinition } from '../types';
import { type AnthropicThinkingConfig, resolveAnthropicMaxTokens } from './thinking-config';

export interface BuildCachedRequestOpts {
  systemPrompt: string;
  toolDefinitions: ToolDefinition[];
  messages: Anthropic.MessageParam[];
  thinkingConfig?: AnthropicThinkingConfig;
  /** The user's output limit; a default applies when omitted. */
  maxOutputTokens?: number;
}

type CacheControl = { type: 'ephemeral' };
const EPHEMERAL: CacheControl = { type: 'ephemeral' };

export function buildCachedAnthropicRequest(opts: BuildCachedRequestOpts): {
  system: Anthropic.MessageCreateParams['system'];
  tools: Anthropic.MessageCreateParams['tools'];
  messages: Anthropic.MessageParam[];
  max_tokens: number;
  thinking?: AnthropicThinkingConfig;
  cache_control: CacheControl;
} {
  // System prompt with cache_control on the block
  const system: Anthropic.MessageCreateParams['system'] = opts.systemPrompt.trim()
    ? [
        {
          type: 'text' as const,
          text: opts.systemPrompt,
          cache_control: EPHEMERAL,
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
          ...(i === arr.length - 1 ? { cache_control: EPHEMERAL } : {}),
        }))
      : undefined;

  return {
    system,
    tools,
    messages: opts.messages,
    max_tokens: resolveAnthropicMaxTokens(opts.thinkingConfig, opts.maxOutputTokens),
    cache_control: EPHEMERAL,
    ...(opts.thinkingConfig ? { thinking: opts.thinkingConfig } : {}),
  };
}
