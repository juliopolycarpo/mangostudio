import { describe, expect, it } from 'bun:test';

import { buildCachedAnthropicRequest } from '../../../../src/services/providers/anthropic/cached-request';
import type { ToolDefinition } from '../../../../src/services/providers/types';

type CacheableBlock = {
  text?: string;
  cache_control?: { type: string };
  name?: string;
  input_schema?: unknown;
};

const OUTPUT_PARAMS = { max_tokens: 1000 };

const TOOL_DEFS: ToolDefinition[] = [
  {
    name: 'get_current_datetime',
    description: 'Returns the current date and time.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'search',
    description: 'Searches the web.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
];

describe('buildCachedAnthropicRequest', () => {
  it('sets cache_control on system prompt block', () => {
    const result = buildCachedAnthropicRequest({
      systemPrompt: 'You are a helpful assistant.',
      toolDefinitions: [],
      messages: [{ role: 'user', content: 'Hello' }],
      outputParams: OUTPUT_PARAMS,
    });

    expect(result.system).toHaveLength(1);
    expect((result.system as CacheableBlock[])[0].cache_control).toEqual({ type: 'ephemeral' });
    expect((result.system as CacheableBlock[])[0].text).toBe('You are a helpful assistant.');
  });

  it('sets cache_control only on the last tool definition', () => {
    const result = buildCachedAnthropicRequest({
      systemPrompt: 'Assistant',
      toolDefinitions: TOOL_DEFS,
      messages: [{ role: 'user', content: 'Hi' }],
      outputParams: OUTPUT_PARAMS,
    });

    expect(result.tools).toHaveLength(2);
    expect((result.tools as CacheableBlock[])[0].cache_control).toBeUndefined();
    expect((result.tools as CacheableBlock[])[1].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('omits system when prompt is empty', () => {
    const result = buildCachedAnthropicRequest({
      systemPrompt: '',
      toolDefinitions: TOOL_DEFS,
      messages: [{ role: 'user', content: 'Hi' }],
      outputParams: OUTPUT_PARAMS,
    });

    expect(result.system).toBeUndefined();
  });

  it('omits tools when definitions are empty', () => {
    const result = buildCachedAnthropicRequest({
      systemPrompt: 'Hello',
      toolDefinitions: [],
      messages: [{ role: 'user', content: 'Hi' }],
      outputParams: OUTPUT_PARAMS,
    });

    expect(result.tools).toBeUndefined();
  });

  it('passes messages through unchanged', () => {
    const messages = [
      { role: 'user' as const, content: 'Hello' },
      { role: 'assistant' as const, content: 'Hi there' },
      { role: 'user' as const, content: 'How are you?' },
    ];

    const result = buildCachedAnthropicRequest({
      systemPrompt: 'You are helpful.',
      toolDefinitions: [],
      messages,
      outputParams: OUTPUT_PARAMS,
    });

    expect(result.messages).toEqual(messages);
  });

  it('includes the output params as given', () => {
    const outputParams = {
      max_tokens: 5000,
      thinking: { type: 'adaptive' as const },
      output_config: { effort: 'low' as const },
    };
    const result = buildCachedAnthropicRequest({
      systemPrompt: 'Hello',
      toolDefinitions: [],
      messages: [{ role: 'user', content: 'Hi' }],
      outputParams,
    });

    expect(result).toMatchObject(outputParams);
  });

  it('preserves tool input_schema from parameters', () => {
    const result = buildCachedAnthropicRequest({
      systemPrompt: 'Hello',
      toolDefinitions: TOOL_DEFS,
      messages: [{ role: 'user', content: 'Hi' }],
      outputParams: OUTPUT_PARAMS,
    });

    const searchTool = (result.tools as CacheableBlock[]).find((t) => t.name === 'search');
    expect(searchTool?.input_schema).toEqual(TOOL_DEFS[1].parameters);
  });

  it('includes top-level cache_control for automatic message history caching', () => {
    const result = buildCachedAnthropicRequest({
      systemPrompt: 'You are helpful.',
      toolDefinitions: TOOL_DEFS,
      messages: [{ role: 'user', content: 'Hi' }],
      outputParams: OUTPUT_PARAMS,
    });

    expect(result.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('coexists: top-level + system block + last tool all have cache_control', () => {
    const result = buildCachedAnthropicRequest({
      systemPrompt: 'You are helpful.',
      toolDefinitions: TOOL_DEFS,
      messages: [{ role: 'user', content: 'Hi' }],
      outputParams: OUTPUT_PARAMS,
    });

    // Top-level automatic caching (1 slot)
    expect(result.cache_control).toEqual({ type: 'ephemeral' });
    // System block explicit caching (1 slot)
    expect((result.system as CacheableBlock[])[0].cache_control).toEqual({ type: 'ephemeral' });
    // Last tool explicit caching (1 slot) — total 3 of 4 slots used
    expect((result.tools as CacheableBlock[])[1].cache_control).toEqual({ type: 'ephemeral' });
    expect((result.tools as CacheableBlock[])[0].cache_control).toBeUndefined();
  });

  it('top-level cache_control present when system prompt is empty', () => {
    const result = buildCachedAnthropicRequest({
      systemPrompt: '',
      toolDefinitions: TOOL_DEFS,
      messages: [{ role: 'user', content: 'Hi' }],
      outputParams: OUTPUT_PARAMS,
    });

    expect(result.cache_control).toEqual({ type: 'ephemeral' });
    expect(result.system).toBeUndefined();
  });

  it('top-level cache_control present when tool definitions are empty', () => {
    const result = buildCachedAnthropicRequest({
      systemPrompt: 'You are helpful.',
      toolDefinitions: [],
      messages: [{ role: 'user', content: 'Hi' }],
      outputParams: OUTPUT_PARAMS,
    });

    expect(result.cache_control).toEqual({ type: 'ephemeral' });
    expect(result.tools).toBeUndefined();
  });

  it('top-level cache_control present with neither system nor tools', () => {
    const result = buildCachedAnthropicRequest({
      systemPrompt: '',
      toolDefinitions: [],
      messages: [{ role: 'user', content: 'Hi' }],
      outputParams: OUTPUT_PARAMS,
    });

    expect(result.cache_control).toEqual({ type: 'ephemeral' });
    expect(result.system).toBeUndefined();
    expect(result.tools).toBeUndefined();
  });
});
