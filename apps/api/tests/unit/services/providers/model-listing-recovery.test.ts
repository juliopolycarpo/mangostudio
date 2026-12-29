import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';

import type { ProviderType } from '@mangostudio/shared/types';

import { anthropicProvider } from '../../../../src/services/providers/anthropic';
import { serializeAnthropicTurnState } from '../../../../src/services/providers/anthropic/loop-state';
import { chatGptProvider } from '../../../../src/services/providers/chatgpt';
import { parseContinuationEnvelope } from '../../../../src/services/providers/core/continuation-envelope';
import { deepSeekProvider } from '../../../../src/services/providers/deepseek';
import { geminiProvider } from '../../../../src/services/providers/gemini';
import { openAIProvider } from '../../../../src/services/providers/openai';
import { openAICompatibleProvider } from '../../../../src/services/providers/openai-compatible';
import { upsertSecretMetadata } from '../../../../src/services/secret-store/metadata';
import { insertTestUser } from '../../../support/factories';
import { testKeychain } from '../../../support/mocks/app-secret-store';

/** Past the short retry interval, far inside the one-hour TTL of a good list. */
const RETRY_DUE_MS = 60_000;
/** Past the one-hour TTL of a good list. */
const LIST_EXPIRED_MS = 3_660_000;

const KEY_ENV_BY_PROVIDER: Partial<Record<ProviderType, string>> = {
  openai: 'OPENAI_API_KEY_LISTING_RECOVERY',
  'openai-compatible': 'OPENAI_API_KEY_LISTING_RECOVERY',
  anthropic: 'ANTHROPIC_API_KEY_LISTING_RECOVERY',
  gemini: 'GEMINI_API_KEY_LISTING_RECOVERY',
  deepseek: 'DEEPSEEK_API_KEY_LISTING_RECOVERY',
};

/** Named fake for vendor HTTP: answers `/models` per host, or with a 503 while the host is down. */
function createFakeModelHosts(modelsByHost: Record<string, string[]>) {
  const down = new Set<string>();
  return {
    down,
    fetch: ((input: string | URL | Request) => {
      const { host } = new URL(input instanceof Request ? input.url : input);
      const models = modelsByHost[host];
      if (!models) {
        throw new Error(
          `expected host: ${Object.keys(modelsByHost).join(' or ')} | received: ${host}`
        );
      }
      return Promise.resolve(
        down.has(host)
          ? new Response('unavailable', { status: 503 })
          : Response.json({
              data: models.map((id) => ({ id, display_name: id })),
              models: models.map((id) => ({ name: `models/${id}` })),
              has_more: false,
            })
      );
    }) as typeof fetch,
  };
}

async function insertConnector(
  provider: ProviderType,
  userId: string,
  suffix: string,
  baseUrl: string | null = null
): Promise<void> {
  await upsertSecretMetadata({
    id: `${provider}-${suffix}-${userId}`,
    name: 'listing-recovery',
    provider,
    configured: true,
    source: 'environment',
    updatedAt: 1,
    enabledModels: [],
    userId,
    baseUrl,
  });
}

describe('a provider lists its models again soon after a failed listing', () => {
  const realFetch = globalThis.fetch;
  let clock: number;

  beforeEach(() => {
    clock = Date.now();
    for (const name of Object.values(KEY_ENV_BY_PROVIDER))
      process.env[name] = 'sk-listing-recovery';
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    setSystemTime();
    for (const name of Object.values(KEY_ENV_BY_PROVIDER)) delete process.env[name];
  });

  function advancePastRetry(): void {
    clock += RETRY_DUE_MS;
    setSystemTime(new Date(clock));
  }

  it.each([
    { provider: openAIProvider, host: 'api.openai.com' },
    { provider: anthropicProvider, host: 'api.anthropic.com' },
    { provider: deepSeekProvider, host: 'api.deepseek.com' },
  ])('recovers the $host list', async ({ provider, host }) => {
    const user = await insertTestUser();
    await insertConnector(provider.providerType, user.id, 'only');
    const hosts = createFakeModelHosts({ [host]: ['listed-by-vendor'] });
    globalThis.fetch = hosts.fetch;
    hosts.down.add(host);

    const duringOutage = await provider.listModels(user.id);
    expect(duringOutage.length).toBeGreaterThan(0);
    expect(duringOutage.map((model) => model.modelId)).not.toContain('listed-by-vendor');

    hosts.down.clear();
    advancePastRetry();

    const recovered = await provider.listModels(user.id);
    expect(recovered.map((model) => model.modelId)).toContain('listed-by-vendor');
  });

  it('stands in for the Anthropic list with served models that offer reasoning', async () => {
    const user = await insertTestUser();
    await insertConnector('anthropic', user.id, 'only');
    // SDK clients are cached by key and keep the fetch they were built with.
    process.env.ANTHROPIC_API_KEY_LISTING_RECOVERY = 'sk-listing-stand-ins';
    const hosts = createFakeModelHosts({ 'api.anthropic.com': [] });
    globalThis.fetch = hosts.fetch;
    hosts.down.add('api.anthropic.com');

    const standIns = await anthropicProvider.listModels(user.id);

    // `claude-sonnet-4-5` was retired on 2026-11-30: a request to it gets a 404.
    expect(standIns.map((model) => model.modelId)).toEqual([
      'claude-sonnet-5-6',
      'claude-haiku-5-5',
    ]);
    for (const { modelId, capabilities } of standIns) {
      expect(capabilities, modelId).toMatchObject({ reasoning: true, reasoningWithTools: true });
    }
  });

  it('prefers the context window the Anthropic listing reports, in the catalog and in a turn', async () => {
    const user = await insertTestUser();
    await insertConnector('anthropic', user.id, 'only');
    process.env.ANTHROPIC_API_KEY_LISTING_RECOVERY = 'sk-listing-windows';
    globalThis.fetch = (() =>
      Promise.resolve(
        Response.json({
          data: [
            { id: 'claude-reported-9', display_name: 'Reported', max_input_tokens: 750_000 },
            { id: 'claude-unreported-9', display_name: 'Unreported', max_input_tokens: null },
          ],
          has_more: false,
        })
      )) as unknown as typeof fetch;

    const listed = await anthropicProvider.listModels(user.id);

    expect(listed.map(({ modelId, inputTokenLimit }) => ({ modelId, inputTokenLimit }))).toEqual([
      { modelId: 'claude-reported-9', inputTokenLimit: 750_000 },
      { modelId: 'claude-unreported-9', inputTokenLimit: 200_000 },
    ]);
    const turnState = serializeAnthropicTurnState(
      { userId: user.id, modelName: 'claude-reported-9', history: [] },
      [],
      1000
    );
    expect(parseContinuationEnvelope(turnState)?.context?.contextLimit).toBe(750_000);
  });

  it('recovers the Gemini list', async () => {
    const user = await insertTestUser();
    await insertConnector('gemini', user.id, 'only');
    const host = 'generativelanguage.googleapis.com';
    const hosts = createFakeModelHosts({ [host]: ['gemini-listed'] });
    globalThis.fetch = hosts.fetch;
    hosts.down.add(host);

    expect(await geminiProvider.listModels(user.id)).toEqual([]);
    expect(geminiProvider.isModelListIncomplete?.(user.id)).toBe(true);

    hosts.down.clear();
    advancePastRetry();

    const recovered = await geminiProvider.listModels(user.id);
    expect(recovered.map((model) => model.modelId)).toEqual(['gemini-listed']);
  });

  it('serves the healthy compatible endpoint and recovers the other one', async () => {
    const user = await insertTestUser();
    await insertConnector('openai-compatible', user.id, 'a', 'https://healthy.example.test/v1');
    await insertConnector('openai-compatible', user.id, 'b', 'https://broken.example.test/v1');
    const hosts = createFakeModelHosts({
      'healthy.example.test': ['healthy-model'],
      'broken.example.test': ['broken-model'],
    });
    globalThis.fetch = hosts.fetch;
    hosts.down.add('broken.example.test');

    const list = async () =>
      (await openAICompatibleProvider.listModels(user.id)).map((model) => model.modelId);

    expect(await list()).toEqual(['healthy-model']);

    hosts.down.clear();
    advancePastRetry();

    expect(await list()).toEqual(['broken-model', 'healthy-model']);
  });

  it('keeps the DeepSeek list while the keychain is locked after it expires', async () => {
    const user = await insertTestUser();
    const id = `deepseek-keychain-${user.id}`;
    await upsertSecretMetadata({
      id,
      name: 'in-keychain',
      provider: 'deepseek',
      configured: true,
      source: 'bun-secrets',
      updatedAt: 1,
      enabledModels: [],
      userId: user.id,
    });
    await testKeychain().setSecret(
      { service: 'mangostudio', name: `deepseek-api-key:${id}` },
      'sk-listing-keychain'
    );
    const catalog = { 'api.deepseek.com': ['listed-by-vendor'] };
    globalThis.fetch = createFakeModelHosts(catalog).fetch;
    const list = async () =>
      (await deepSeekProvider.listModels(user.id)).map((model) => model.modelId);

    expect(await list()).toEqual(['listed-by-vendor']);

    testKeychain().locked = true;
    clock += LIST_EXPIRED_MS;
    setSystemTime(new Date(clock));

    expect(await list()).toEqual(['listed-by-vendor']);

    testKeychain().locked = false;
    catalog['api.deepseek.com'] = ['listed-after-unlock'];
    advancePastRetry();

    expect(await list()).toEqual(['listed-after-unlock']);
  });

  it('keeps the ChatGPT list while the keychain is locked after it expires', async () => {
    const user = await insertTestUser();
    const id = `chatgpt-keychain-${user.id}`;
    await upsertSecretMetadata({
      id,
      name: 'in-keychain',
      provider: 'chatgpt',
      configured: true,
      source: 'bun-secrets',
      updatedAt: 1,
      enabledModels: [],
      userId: user.id,
    });
    await testKeychain().setSecret(
      { service: 'mangostudio', name: `chatgpt-api-key:${id}` },
      JSON.stringify({
        version: 1,
        accessToken: 'access-listing',
        refreshToken: 'refresh-listing',
        expiresAt: clock + 24 * LIST_EXPIRED_MS,
        accountId: 'account-listing',
      })
    );
    globalThis.fetch = createFakeModelHosts({ 'chatgpt.com': ['listed-by-backend'] }).fetch;
    const list = async () =>
      (await chatGptProvider.listModels(user.id)).map((model) => model.modelId);

    expect(await list()).toEqual(['listed-by-backend']);

    testKeychain().locked = true;
    clock += LIST_EXPIRED_MS;
    setSystemTime(new Date(clock));

    expect(await list()).toEqual(['listed-by-backend']);
    expect(chatGptProvider.isModelListIncomplete?.(user.id)).toBe(true);
  });
});
