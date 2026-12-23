import { describe, expect, it } from 'bun:test';

import type { PromptCachePreference } from '@mangostudio/shared/provider-settings';

import { streamAnthropicAgentTurn } from '../../../../src/services/providers/anthropic/stream';
import {
  buildProviderSettingsDescriptor,
  normalizeProviderRuntimeSettings,
} from '../../../../src/services/providers/core/provider-settings-policy';
import { streamChatCompletionText } from '../../../../src/services/providers/openai/chat-completions';
import { openAIPromptCacheParams } from '../../../../src/services/providers/openai/prompt-cache';
import {
  streamAgentTurnWithResponsesAPI,
  streamWithResponsesAPI,
} from '../../../../src/services/providers/openai/responses-stream';
import type { AgentTurnRequest } from '../../../../src/services/providers/types';
import {
  chainChunks,
  createFakeChatCompletionsClient,
  stopChunk,
} from '../../../support/providers/fake-chat-completions';

type SentRequest = Record<string, unknown>;

/** Ends every reply at once and records what was sent, in either vendor's client shape. */
class RecordingVendorClient {
  readonly sent: SentRequest[] = [];

  readonly messages = {
    stream: (params: SentRequest) => {
      this.sent.push(params);
      return {
        [Symbol.asyncIterator]: async function* () {
          await Promise.resolve();
          yield { type: 'message_stop' };
        },
        finalMessage: () =>
          Promise.resolve({ content: [], usage: { input_tokens: 1, output_tokens: 0 } }),
      };
    },
  };

  readonly responses = {
    create: async (params: SentRequest) => {
      await Promise.resolve();
      this.sent.push(params);
      return (async function* () {
        await Promise.resolve();
        yield { type: 'response.completed', response: { id: 'resp_1', output: [] } };
      })();
    },
  };
}

function agentRequest(modelName: string, preference?: PromptCachePreference): AgentTurnRequest {
  return {
    userId: 'u1',
    modelName,
    history: [],
    prompt: 'Hello',
    systemPrompt: 'Be brief.',
    toolDefinitions: [
      { name: 'first', description: 'First.', parameters: { type: 'object', properties: {} } },
      { name: 'last', description: 'Last.', parameters: { type: 'object', properties: {} } },
    ],
    generationConfig: {
      thinkingEnabled: false,
      reasoningEffort: 'medium',
      promptCachePreference: preference,
    },
  };
}

async function sentBy(run: (client: never) => AsyncIterable<unknown>): Promise<SentRequest> {
  const client = new RecordingVendorClient();
  for await (const _event of run(client as never)) {
    // Drained only so the request goes out.
  }
  expect(client.sent, 'vendor requests').toHaveLength(1);
  return client.sent[0];
}

/** Where the request asks Anthropic to cache. */
function anthropicBreakpoints(sent: SentRequest) {
  const marked = (blocks: unknown) =>
    (blocks as Array<{ cache_control?: unknown }>).map((block) => 'cache_control' in block);
  return {
    system: marked(sent.system),
    tools: marked(sent.tools),
    conversation: 'cache_control' in sent,
  };
}

describe('Anthropic prompt cache preference', () => {
  const send = (preference?: PromptCachePreference) =>
    sentBy((client) =>
      streamAnthropicAgentTurn(client, agentRequest('claude-sonnet-4-6', preference))
    );

  it('sends no cache_control at all when caching is off', async () => {
    const sent = await send('off');

    expect(JSON.stringify(sent)).not.toContain('cache_control');
  });

  it('caches only the system prompt and tools with a stable prefix', async () => {
    expect(anthropicBreakpoints(await send('stable-prefix'))).toEqual({
      system: [true],
      tools: [false, true],
      conversation: false,
    });
  });

  it.each([undefined, 'auto'] as const)('also caches the conversation with %s', async (value) => {
    expect(anthropicBreakpoints(await send(value))).toEqual({
      system: [true],
      tools: [false, true],
      conversation: true,
    });
  });
});

describe('OpenAI prompt cache preference', () => {
  const send = (model: string, preference?: PromptCachePreference) =>
    sentBy((client) => streamAgentTurnWithResponsesAPI(client, agentRequest(model, preference)));

  // Explicit mode with no breakpoint is how the vendor documents a request that
  // neither reads nor writes the cache.
  it.each(['gpt-5.6', 'gpt-5.6-mini', 'gpt-5.10', 'gpt-6', 'gpt-6.2-2026-11-01'])(
    'turns caching off for %s',
    async (model) => {
      expect(await send(model, 'off')).toMatchObject({
        prompt_cache_options: { mode: 'explicit' },
      });
    }
  );

  it.each(['gpt-5.5', 'gpt-5', 'gpt-4.1', 'o3'])(
    'leaves out a field %s does not support',
    async (model) => {
      expect(await send(model, 'off')).not.toHaveProperty('prompt_cache_options');
    }
  );

  it.each([undefined, 'auto'] as const)('keeps the vendor default with %s', async (value) => {
    expect(await send('gpt-5.6', value)).not.toHaveProperty('prompt_cache_options');
  });

  it('turns caching off for a non-agent reply too', async () => {
    const sent = await sentBy((client) =>
      streamWithResponsesAPI(client, { ...agentRequest('gpt-5.6', 'off'), prompt: 'Hello' })
    );

    expect(sent).toMatchObject({ prompt_cache_options: { mode: 'explicit' } });
  });
});

describe('OpenAI prompt cache preference on Chat Completions', () => {
  it('carries the vendor fields the caller passes', async () => {
    let sent: SentRequest | undefined;
    const client = createFakeChatCompletionsClient((params) => {
      sent = params;
      return Promise.resolve(chainChunks(stopChunk()));
    });
    const stream = streamChatCompletionText(
      client as never,
      { ...agentRequest('gpt-5.6'), prompt: 'Hello' },
      'max_completion_tokens',
      openAIPromptCacheParams('gpt-5.6', 'off')
    );
    for await (const _chunk of stream) {
      // Drained only so the request goes out.
    }

    expect(sent).toMatchObject({ prompt_cache_options: { mode: 'explicit' } });
  });
});

describe('prompt cache preferences a provider offers', () => {
  it('offers only what the provider can honour', () => {
    const offered = (provider: Parameters<typeof buildProviderSettingsDescriptor>[0]) =>
      buildProviderSettingsDescriptor(provider).promptCachePreferences;

    expect(offered('anthropic')).toEqual(['auto', 'stable-prefix', 'off']);
    expect(offered('openai')).toEqual(['auto', 'off']);
    for (const provider of ['gemini', 'chatgpt', 'deepseek', 'openai-compatible'] as const) {
      expect(offered(provider), provider).toEqual([]);
    }
  });

  it('drops a saved preference the provider cannot honour', () => {
    expect(
      normalizeProviderRuntimeSettings('openai', { promptCachePreference: 'stable-prefix' })
    ).not.toHaveProperty('promptCachePreference');
    expect(
      normalizeProviderRuntimeSettings('gemini', { promptCachePreference: 'off' })
    ).not.toHaveProperty('promptCachePreference');
    expect(
      normalizeProviderRuntimeSettings('anthropic', { promptCachePreference: 'stable-prefix' })
    ).toHaveProperty('promptCachePreference', 'stable-prefix');
  });
});
