/** A provider's model list covers every connector of the user, not only the first. */

import { afterEach, describe, expect, it } from 'bun:test';

import { anthropicProvider } from '../../../../src/services/providers/anthropic';
import { environmentKeyVariable } from '../../../../src/services/providers/core/secret-service';
import { deepSeekProvider } from '../../../../src/services/providers/deepseek';
import { geminiProvider } from '../../../../src/services/providers/gemini';
import { openAIProvider } from '../../../../src/services/providers/openai';
import { openAICompatibleProvider } from '../../../../src/services/providers/openai-compatible';
import type { AIProvider } from '../../../../src/services/providers/types';
import { upsertSecretMetadata } from '../../../../src/services/secret-store/metadata';
import { insertTestUser } from '../../../support/factories';

const COMPATIBLE_URL = 'https://compatible.example.test/v1';

const PROVIDERS = [
  { provider: openAIProvider, envPrefix: 'OPENAI_API_KEY', baseUrl: null },
  { provider: anthropicProvider, envPrefix: 'ANTHROPIC_API_KEY', baseUrl: null },
  { provider: geminiProvider, envPrefix: 'GEMINI_API_KEY', baseUrl: null },
  { provider: deepSeekProvider, envPrefix: 'DEEPSEEK_API_KEY', baseUrl: null },
  {
    provider: openAICompatibleProvider,
    envPrefix: 'OPENAI_API_KEY',
    baseUrl: COMPATIBLE_URL as string | null,
  },
].map((entry) => ({ ...entry, type: entry.provider.providerType }));

/** Named fake for vendor HTTP: lists the models of the key a request carries, or answers 401. */
function createFakeKeyedVendor(modelsByKey: Record<string, string[]>) {
  const requestedKeys: string[] = [];
  return {
    requestedKeys,
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? (input as Request).headers);
      const key =
        headers.get('x-goog-api-key') ??
        headers.get('x-api-key') ??
        headers.get('authorization')?.replace('Bearer ', '') ??
        'no key';
      requestedKeys.push(key);
      const models = modelsByKey[key];
      return Promise.resolve(
        models
          ? Response.json({
              data: models.map((id) => ({ id, display_name: id })),
              models: models.map((id) => ({ name: `models/${id}` })),
              has_more: false,
            })
          : new Response('invalid key', { status: 401 })
      );
    }) as typeof fetch,
  };
}

const realFetch = globalThis.fetch;
const setVariables: string[] = [];

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of setVariables.splice(0)) delete process.env[name];
});

async function insertConnectors(
  {
    provider,
    envPrefix,
    baseUrl,
  }: { provider: AIProvider; envPrefix: string; baseUrl: string | null },
  keys: Record<string, string>
): Promise<string> {
  const { id: userId } = await insertTestUser();
  for (const [name, apiKey] of Object.entries(keys)) {
    const variable = environmentKeyVariable(envPrefix, name);
    process.env[variable] = apiKey;
    setVariables.push(variable);
    await upsertSecretMetadata({
      id: `${name}-${userId}`,
      name,
      provider: provider.providerType,
      configured: true,
      source: 'environment',
      updatedAt: 1,
      enabledModels: [],
      userId,
      baseUrl,
    });
  }
  return userId;
}

const listedIds = async (provider: AIProvider, userId: string) =>
  (await provider.listModels(userId)).map(({ modelId }) => modelId);

describe('listModels with several connectors', () => {
  // SDK clients are cached by key and keep the fetch they were built with, so every test has its own keys.
  it.each(PROVIDERS)(
    'lists the models of a new $type key while a revoked one exists',
    async (entry) => {
      const vendor = createFakeKeyedVendor({ [`new-${entry.type}`]: ['listed-for-new-key'] });
      globalThis.fetch = vendor.fetch;
      const userId = await insertConnectors(entry, {
        'rotation-old': `revoked-${entry.type}`,
        'rotation-new': `new-${entry.type}`,
      });

      expect(await listedIds(entry.provider, userId)).toContain('listed-for-new-key');
      // The revoked key may come back, so the list is read again soon.
      expect(entry.provider.isModelListIncomplete?.(userId)).toBe(true);
    }
  );

  it.each(PROVIDERS)('joins the models of two $type keys', async (entry) => {
    const vendor = createFakeKeyedVendor({
      [`first-${entry.type}`]: ['of-both', 'of-first'],
      [`second-${entry.type}`]: ['of-both', 'of-second'],
    });
    globalThis.fetch = vendor.fetch;
    const userId = await insertConnectors(entry, {
      'joined-first': `first-${entry.type}`,
      'joined-second': `second-${entry.type}`,
    });

    const own = (await listedIds(entry.provider, userId)).filter((id) => id.startsWith('of-'));
    expect(own).toEqual(['of-both', 'of-first', 'of-second']);
    expect(entry.provider.isModelListIncomplete?.(userId)).toBe(false);
  });

  it.each(PROVIDERS)('names which $type connector lists each model', async (entry) => {
    const vendor = createFakeKeyedVendor({
      [`named-first-${entry.type}`]: ['of-both', 'of-first'],
      [`named-second-${entry.type}`]: ['of-both', 'of-second'],
    });
    globalThis.fetch = vendor.fetch;
    const userId = await insertConnectors(entry, {
      'named-first': `named-first-${entry.type}`,
      'named-second': `named-second-${entry.type}`,
    });

    const listed = (await entry.provider.listModels(userId))
      .filter(({ modelId }) => modelId.startsWith('of-'))
      .map(({ modelId, connectorIds }) => [modelId, [...(connectorIds ?? [])].sort()]);

    expect(listed).toEqual([
      ['of-both', [`named-first-${userId}`, `named-second-${userId}`]],
      ['of-first', [`named-first-${userId}`]],
      ['of-second', [`named-second-${userId}`]],
    ]);
  });

  it('asks an endpoint once when two connectors have the same key', async () => {
    const vendor = createFakeKeyedVendor({ 'shared-key': ['listed'] });
    globalThis.fetch = vendor.fetch;
    const userId = await insertConnectors(PROVIDERS[4], {
      'same-first': 'shared-key',
      'same-second': 'shared-key',
    });

    const [model, ...others] = await openAICompatibleProvider.listModels(userId);

    expect(others).toEqual([]);
    expect(model?.modelId).toBe('listed');
    expect([...(model?.connectorIds ?? [])].sort()).toEqual([
      `same-first-${userId}`,
      `same-second-${userId}`,
    ]);
    expect(vendor.requestedKeys).toEqual(['shared-key']);
  });

  it.each([
    {
      name: 'an Anthropic model without PDF input',
      entry: PROVIDERS[1],
      listed: {
        display_name: 'listed',
        capabilities: { image_input: { supported: true }, pdf_input: { supported: false } },
      },
      expected: { imageInput: true, pdfInput: false, textFileInput: true },
    },
    {
      name: 'an Anthropic model listed without capabilities',
      entry: PROVIDERS[1],
      listed: { display_name: 'listed', capabilities: null },
      expected: { imageInput: true, pdfInput: true, textFileInput: true },
    },
    {
      name: 'an openai-compatible model with image input',
      entry: PROVIDERS[4],
      listed: { architecture: { input_modalities: ['text', 'image'] } },
      expected: { imageInput: true, pdfInput: undefined, textFileInput: undefined },
    },
    {
      name: 'an openai-compatible model whose endpoint does not say',
      entry: PROVIDERS[4],
      listed: {},
      expected: { imageInput: undefined, pdfInput: undefined, textFileInput: undefined },
    },
  ])('records the files of $name', async ({ name, entry, listed, expected }) => {
    globalThis.fetch = (() =>
      Promise.resolve(
        Response.json({ data: [{ id: 'listed', ...listed }], has_more: false })
      )) as unknown as typeof fetch;
    const userId = await insertConnectors(entry, { attachments: `files-${name}` });

    const [model] = await entry.provider.listModels(userId);

    expect(model?.modelId).toBe('listed');
    const { imageInput, pdfInput, textFileInput } = model?.capabilities ?? {};
    expect({ imageInput, pdfInput, textFileInput }).toEqual(expected);
  });

  it('skips an openai-compatible connector without a base URL', async () => {
    const vendor = createFakeKeyedVendor({ 'no-endpoint-key': ['listed'] });
    globalThis.fetch = vendor.fetch;
    const userId = await insertConnectors(
      { ...PROVIDERS[4], baseUrl: null },
      { 'no-endpoint': 'no-endpoint-key' }
    );

    expect(await listedIds(openAICompatibleProvider, userId)).toEqual([]);
    expect(vendor.requestedKeys).toEqual([]);
  });
});
