/**
 * A model answers only while a connector has it switched on. The catalog keeps
 * listing what was switched off, and a turn that names such a model is refused
 * on every path, since all of them resolve it through `resolveModel`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { ProviderType } from '@mangostudio/shared/types';

import { getDb } from '../../../../src/db/database';
import { resolveModel } from '../../../../src/modules/generation/application/resolve-model';
import {
  getUnifiedModelCatalog,
  invalidateUnifiedCatalog,
} from '../../../../src/services/providers/catalog';
import type { ModelInfo } from '../../../../src/services/providers/types';
import { insertTestConnector, insertTestUser } from '../../../support/factories';
import {
  FakeAgentProvider,
  useProviderOverride,
} from '../../../support/providers/fake-agent-provider';

const installProvider = useProviderOverride();

/** Lists the given models whether or not a connector switched them on, as vendors do. */
class ListingProvider extends FakeAgentProvider {
  constructor(
    providerType: ProviderType,
    private readonly listed: readonly string[],
    private readonly listingFails = false
  ) {
    super(() => [], providerType);
  }

  override listModels(): Promise<ModelInfo[]> {
    if (this.listingFails) return Promise.reject(new Error('model list cannot be read'));
    return Promise.resolve(
      this.listed.map((modelId): ModelInfo => ({
        modelId,
        displayName: modelId,
        provider: this.providerType,
        capabilities: { text: true, image: false } as ModelInfo['capabilities'],
      }))
    );
  }
}

let userId: string;
let kept: string;
let off: string;

beforeEach(async () => {
  userId = (await insertTestUser()).id;
  kept = `kept-${userId}`;
  off = `off-${userId}`;
});

afterEach(async () => {
  await getDb().deleteFrom('secret_metadata').where('userId', '=', userId).execute();
  invalidateUnifiedCatalog(userId);
});

/** The refusal's reason, or the provider the model resolved to. */
async function outcome(requestedModel?: string): Promise<string> {
  try {
    const { modelId, providerType } = await resolveModel({
      userId,
      requestedModel,
      type: 'text',
    });
    return `${modelId} on ${providerType}`;
  } catch (error) {
    return (error as { details?: { reason: string } }).details?.reason ?? String(error);
  }
}

describe('a model that is switched off', () => {
  it('is refused while another model of the connector is on', async () => {
    installProvider(new ListingProvider('openai-compatible', [kept, off]));
    await insertTestConnector(userId, { enabledModels: [kept] });
    await getUnifiedModelCatalog(userId);

    expect(await outcome(off)).toBe('model-removed');
  });

  it('is refused when every model of the connector is off', async () => {
    installProvider(new ListingProvider('openai-compatible', [kept, off]));
    await insertTestConnector(userId, { enabledModels: [] });
    await getUnifiedModelCatalog(userId);

    expect(await outcome(off)).toBe('model-removed');
  });

  it('runs where another provider has it on, though the first to list it has not', async () => {
    installProvider(new ListingProvider('openai', [off]));
    installProvider(new ListingProvider('openai-compatible', [off]));
    await insertTestConnector(userId, { provider: 'openai', enabledModels: [] });
    await insertTestConnector(userId, { enabledModels: [off] });
    await getUnifiedModelCatalog(userId);

    expect(await outcome(off)).toBe(`${off} on openai-compatible`);
    expect(await outcome()).toBe(`${off} on openai-compatible`);
  });
});

describe('a model that is switched on', () => {
  it('runs before the catalog was ever loaded', async () => {
    await insertTestConnector(userId, { enabledModels: [kept] });

    expect(await outcome(kept)).toBe(`${kept} on openai-compatible`);
  });

  it('runs while its provider cannot list models', async () => {
    installProvider(new ListingProvider('openai-compatible', [], true));
    await insertTestConnector(userId, { enabledModels: [kept] });
    await getUnifiedModelCatalog(userId);

    expect(await outcome(kept)).toBe(`${kept} on openai-compatible`);
  });
});
