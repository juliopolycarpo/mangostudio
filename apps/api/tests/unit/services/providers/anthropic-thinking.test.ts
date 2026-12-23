import { describe, expect, it } from 'bun:test';

import type { ReasoningEffort } from '@mangostudio/shared/types';

import { generateAnthropicText } from '../../../../src/services/providers/anthropic/index';
import { buildAnthropicOutputParams } from '../../../../src/services/providers/anthropic/thinking-config';

/**
 * Unit tests for Anthropic provider extended thinking support.
 *
 * Tests the real output-params builder plus the chunk-yielding logic. The
 * chunk simulation repeats the provider's event mapping without its key lookup.
 */

const outputParams = (
  model: string,
  overrides: Partial<Parameters<typeof buildAnthropicOutputParams>[0]> = {}
) => buildAnthropicOutputParams({ model, thinkingEnabled: true, effort: 'medium', ...overrides });

describe('buildAnthropicOutputParams', () => {
  it.each([
    'claude-haiku-4-5-20251001',
    'claude-opus-4-5',
    'claude-sonnet-4-5-20250929',
    'claude-opus-4-1-20250805',
    'claude-sonnet-4-20250514',
    'claude-opus-4-0',
    'claude-3-7-sonnet-20250219',
  ])('gives %s a token budget, because it rejects adaptive thinking', (model) => {
    expect(outputParams(model)).toEqual({
      max_tokens: 16_000,
      thinking: { type: 'enabled', budget_tokens: 2048 },
    });
  });

  it.each([
    'claude-opus-4-6',
    'claude-sonnet-4-6',
    'claude-opus-4-7',
    'claude-opus-4-8',
    'claude-opus-4-10',
    'claude-sonnet-5',
    'claude-haiku-5-5',
    'claude-opus-5-6',
    'claude-fable-5-2',
    'claude-mythos-5-2',
    'claude-unreleased-7-20280101',
  ])('gives %s adaptive thinking with readable summaries', (model) => {
    expect(outputParams(model)).toEqual({
      max_tokens: 64_000,
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: 'medium' },
    });
  });

  it('maps each effort level to a token budget', () => {
    const budget = (effort: ReasoningEffort) =>
      outputParams('claude-haiku-4-5', { effort }).thinking;

    expect(budget('low')).toEqual({ type: 'enabled', budget_tokens: 1024 });
    expect(budget('medium')).toEqual({ type: 'enabled', budget_tokens: 2048 });
    expect(budget('high')).toEqual({ type: 'enabled', budget_tokens: 8192 });
    expect(budget('xhigh')).toEqual({ type: 'enabled', budget_tokens: 8192 });
    expect(budget('max')).toEqual({ type: 'enabled', budget_tokens: 8192 });
  });

  it.each(['low', 'medium', 'high', 'xhigh', 'max'] as const)(
    'passes effort %s through to a model that has every level',
    (effort) => {
      expect(outputParams('claude-opus-4-7', { effort }).output_config).toEqual({ effort });
    }
  );

  it.each(['claude-opus-4-6', 'claude-sonnet-4-6'])(
    'lowers xhigh to high for %s, which has max but not xhigh',
    (model) => {
      expect(outputParams(model, { effort: 'xhigh' }).output_config).toEqual({ effort: 'high' });
      expect(outputParams(model, { effort: 'max' }).output_config).toEqual({ effort: 'max' });
    }
  );

  it('keeps the user limit as max_tokens', () => {
    expect(outputParams('claude-opus-5-6', { maxOutputTokens: 900 }).max_tokens).toBe(900);
    expect(outputParams('claude-haiku-4-5', { maxOutputTokens: 900 })).toEqual({ max_tokens: 900 });
  });

  it.each(['claude-haiku-4-5', 'claude-opus-4-6', 'claude-opus-4-8'])(
    'sends only max_tokens to %s when thinking is off, because it thinks only on request',
    (model) => {
      expect(outputParams(model, { thinkingEnabled: false })).toEqual({ max_tokens: 8192 });
    }
  );

  it.each([
    { model: 'claude-opus-5', type: 'disabled' },
    { model: 'claude-sonnet-5', type: 'disabled' },
    { model: 'claude-haiku-5-5', type: 'disabled' },
    { model: 'claude-sonnet-5-5', type: 'between_tools' },
  ] as const)('turns thinking off on $model with $type', ({ model, type }) => {
    // No effort: above `high` these models answer the value with a 400.
    expect(outputParams(model, { thinkingEnabled: false, effort: 'max' })).toEqual({
      max_tokens: 8192,
      thinking: { type },
    });
  });

  it.each([
    'claude-opus-5-5',
    'claude-opus-5-6',
    'claude-sonnet-5-6',
    'claude-fable-5-2',
    'claude-mythos-5-2',
    'claude-unreleased-7',
  ])('asks %s for the lowest effort when thinking is off, because it always thinks', (model) => {
    expect(outputParams(model, { thinkingEnabled: false, effort: 'high' })).toEqual({
      max_tokens: 64_000,
      output_config: { effort: 'low' },
    });
  });
});

describe('generateAnthropicText', () => {
  it.each([
    { model: 'claude-haiku-4-5', max_tokens: 8192 },
    // Room for the thinking, under the 21,333 the SDK allows without streaming.
    { model: 'claude-sonnet-5-6', max_tokens: 16_000 },
  ])('asks $model for at most $max_tokens tokens', async ({ model, max_tokens }) => {
    let sent: unknown;
    const recordingAnthropicClient = {
      messages: {
        create: (params: unknown) => {
          sent = params;
          return Promise.resolve({ content: [{ type: 'text', text: 'A title' }] });
        },
      },
    };

    await generateAnthropicText(recordingAnthropicClient as never, {
      userId: 'u1',
      history: [],
      prompt: 'Name this chat',
      modelName: model,
    });

    expect(sent).toMatchObject({ model, max_tokens });
  });
});

describe('anthropic-provider thinking chunk yielding', () => {
  /**
   * Simulates the provider's stream event processing logic without
   * needing the actual Anthropic SDK or secretService.
   */
  async function* processAnthropicStreamEvents(
    events: Array<Record<string, unknown>>
  ): AsyncIterable<{ type: string; text: string; done: boolean }> {
    await Promise.resolve();
    for (const event of events) {
      if (event.type === 'content_block_delta') {
        const delta = event.delta as Record<string, unknown>;
        if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          yield { type: 'thinking', text: delta.thinking, done: false };
        } else if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          yield { type: 'text', text: delta.text, done: false };
        }
      }
    }
    yield { type: 'text', text: '', done: true };
  }

  it('yields thinking chunks from thinking_delta events', async () => {
    const chunks = [];
    for await (const chunk of processAnthropicStreamEvents([
      {
        type: 'content_block_delta',
        delta: { type: 'thinking_delta', thinking: 'Let me think...' },
      },
      {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'Here is my answer.' },
      },
    ])) {
      chunks.push(chunk);
    }

    expect(chunks[0]).toEqual({ type: 'thinking', text: 'Let me think...', done: false });
    expect(chunks[1]).toEqual({ type: 'text', text: 'Here is my answer.', done: false });
    expect(chunks[2]).toEqual({ type: 'text', text: '', done: true });
  });

  it('ignores non-thinking non-text deltas', async () => {
    const chunks = [];
    for await (const chunk of processAnthropicStreamEvents([
      {
        type: 'content_block_delta',
        delta: { type: 'signature_delta', signature: 'abc' },
      },
      {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'Only text.' },
      },
    ])) {
      chunks.push(chunk);
    }

    // Should skip the signature delta
    expect(chunks.length).toBe(2);
    expect(chunks[0]).toEqual({ type: 'text', text: 'Only text.', done: false });
    expect(chunks[1]).toEqual({ type: 'text', text: '', done: true });
  });

  it('handles mixed thinking and text deltas', async () => {
    const chunks = [];
    for await (const chunk of processAnthropicStreamEvents([
      {
        type: 'content_block_delta',
        delta: { type: 'thinking_delta', thinking: 'Step 1...' },
      },
      {
        type: 'content_block_delta',
        delta: { type: 'thinking_delta', thinking: ' Step 2...' },
      },
      {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'Final answer.' },
      },
    ])) {
      chunks.push(chunk);
    }

    expect(chunks.length).toBe(4); // 2 thinking + 1 text + 1 done
    expect(chunks[0].type).toBe('thinking');
    expect(chunks[1].type).toBe('thinking');
    expect(chunks[2].type).toBe('text');
    expect(chunks[3].done).toBe(true);
  });
});
