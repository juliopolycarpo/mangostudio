/**
 * Which stored value a streamed turn runs with. The order is: a value set on an
 * agent the user saved, then the request, then the provider's setting.
 * App-level copies of the same fields decide nothing.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import type { ProviderRuntimeSettings } from '@mangostudio/shared/provider-settings';

import { getDb } from '../../../src/db/database';
import { carryAppTurnSettingsToProviders } from '../../../src/db/migrations/072_carry_app_turn_settings_to_providers';
import {
  getAgentProfile,
  updateAgentProfile,
} from '../../../src/modules/agents/application/agent-settings-service';
import { respondStreamRoutes } from '../../../src/modules/generation/http/respond-stream-routes';
import { upsertProviderSettings } from '../../../src/modules/provider-settings/infrastructure/provider-settings-repository';
import {
  getProvider,
  invalidateProviderRoutingCache,
  registerProvider,
} from '../../../src/services/providers/core/provider-registry';
import type { AIProvider, GenerationConfig } from '../../../src/services/providers/types';
import {
  insertTestChat,
  insertTestConnector,
  insertTestUser,
  type UserFixture,
} from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';

const MODEL_ID = 'turn-settings-model';

const PROVIDER_SETTINGS: ProviderRuntimeSettings = {
  provider: 'gemini',
  thinkingEnabled: true,
  reasoningEffort: 'high',
  maxToolIterations: 3,
  providerCompactionEnabled: false,
};

let user: UserFixture;
let chatId: string;
let previousProvider: AIProvider;
let configs: Array<GenerationConfig | undefined>;
let app: ReturnType<typeof createAuthenticatedApiTestApp>['app'];
let restore: () => void;

/** Runs one turn that asks for a tool on every call; one config per provider call. */
async function runTurn(body: Record<string, unknown> = {}): Promise<void> {
  const response = await app.handle(
    new Request('http://localhost/respond/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId, prompt: 'Hello', model: MODEL_ID, ...body }),
    })
  );
  const text = await response.text();
  expect(response.status, text).toBe(200);
}

beforeEach(async () => {
  user = await insertTestUser();
  chatId = (await insertTestChat(user.id)).id;
  await insertTestConnector(user.id, { provider: 'gemini', enabledModels: [MODEL_ID] });
  invalidateProviderRoutingCache(user.id);
  await upsertProviderSettings(getDb(), user.id, 'gemini', PROVIDER_SETTINGS);
  // Written as an older release stored it, so the row holds the retired fields.
  await getDb()
    .insertInto('user_app_settings')
    .values({
      id: `turn-settings-app-${user.id}`,
      userId: user.id,
      settingsJson: JSON.stringify({
        ...DEFAULT_APP_SETTINGS,
        thinkingEnabled: false,
        reasoningEffort: 'low',
        maxToolIterations: 1,
      }),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .execute();

  previousProvider = getProvider('gemini');
  configs = [];
  registerProvider({
    providerType: 'gemini',
    generateText: () => Promise.resolve({ text: 'Title' }),
    listModels: () => Promise.resolve([]),
    healthcheck: () => Promise.resolve(),
    async *generateAgentTurnStream(req) {
      await Promise.resolve();
      configs.push(req.generationConfig);
      const callId = `call-${configs.length}`;
      yield { type: 'tool_call_started', callId, name: 'unknown_tool' };
      yield { type: 'tool_call_completed', callId, name: 'unknown_tool', arguments: '{}' };
      yield { type: 'turn_completed' };
    },
  });
  ({ app, restore } = createAuthenticatedApiTestApp(user, respondStreamRoutes));
});

afterEach(() => {
  restore();
  registerProvider(previousProvider);
});

describe('POST /respond/stream turn settings', () => {
  it('runs an agent nobody saved on the provider settings, not the app-level copies', async () => {
    await runTurn();

    expect(configs[0]).toMatchObject({ thinkingEnabled: true, reasoningEffort: 'high' });
    expect(configs, 'provider calls until the tool iteration limit').toHaveLength(3);
  });

  it('lets the request override the provider settings', async () => {
    await runTurn({ thinkingEnabled: false, reasoningEffort: 'low', maxToolIterations: 2 });

    expect(configs[0]).toMatchObject({ thinkingEnabled: false, reasoningEffort: 'low' });
    expect(configs, 'provider calls until the tool iteration limit').toHaveLength(2);
  });

  it('follows the provider when the request says nothing about thinking', async () => {
    await upsertProviderSettings(getDb(), user.id, 'gemini', {
      ...PROVIDER_SETTINGS,
      thinkingEnabled: false,
    });

    await runTurn();

    expect(configs[0]?.thinkingEnabled).toBe(false);
  });

  it("still reads thinkingVisibility 'off' as a request not to think", async () => {
    await runTurn({ thinkingVisibility: 'off' });

    expect(configs[0]?.thinkingEnabled).toBe(false);
  });

  it('lets a value set on a saved agent win, and only that value', async () => {
    const { thinkingEnabled: _thinking, ...profile } = await getAgentProfile(
      getDb(),
      user.id,
      'default'
    );
    await updateAgentProfile(getDb(), user.id, 'default', {
      ...profile,
      reasoningEffort: 'medium',
      maxToolIterations: 4,
    });

    await runTurn({ thinkingEnabled: false, reasoningEffort: 'low', maxToolIterations: 2 });

    expect(configs[0]).toMatchObject({ thinkingEnabled: false, reasoningEffort: 'medium' });
    expect(configs, 'provider calls until the tool iteration limit').toHaveLength(4);
  });

  it("keeps the provider's compaction setting whatever an open tab still sends", async () => {
    await runTurn({
      contextSettings: { ...DEFAULT_APP_SETTINGS.contextSettings, providerCompactionEnabled: true },
    });

    expect(configs[0]?.enableProviderCompaction).toBe(false);
  });

  it('accepts context settings without the retired compaction field', async () => {
    const { providerCompactionEnabled: _retired, ...contextSettings } = {
      providerCompactionEnabled: true,
      ...DEFAULT_APP_SETTINGS.contextSettings,
    };

    await runTurn({ contextSettings });

    expect(configs[0]?.providerCompactionThreshold).toBe(contextSettings.warningThreshold);
  });
});

/** Replaces the stored rows with what a release before migration 072 left behind. */
async function upgradeFrom(
  appSettings: Record<string, unknown>,
  providerSettings?: ProviderRuntimeSettings
): Promise<void> {
  await getDb().deleteFrom('user_provider_settings').where('userId', '=', user.id).execute();
  if (providerSettings) {
    await upsertProviderSettings(getDb(), user.id, 'gemini', providerSettings);
  }
  await getDb()
    .updateTable('user_app_settings')
    .set({ settingsJson: JSON.stringify(appSettings) })
    .where('userId', '=', user.id)
    .execute();
  await carryAppTurnSettingsToProviders.up(getDb());
}

describe('POST /respond/stream for an unsaved Default agent after an upgrade', () => {
  const OLD_APP_SETTINGS = {
    ...DEFAULT_APP_SETTINGS,
    thinkingEnabled: true,
    reasoningEffort: 'high',
    maxToolIterations: 2,
    contextSettings: { ...DEFAULT_APP_SETTINGS.contextSettings, providerCompactionEnabled: false },
  };
  const OLD_TURN = {
    thinkingEnabled: true,
    reasoningEffort: 'high',
    enableProviderCompaction: false,
  };

  it('runs on the app-level choices when the provider was never configured', async () => {
    await upgradeFrom(OLD_APP_SETTINGS);

    await runTurn();

    expect(configs[0]).toMatchObject(OLD_TURN);
    expect(configs, 'provider calls until the tool iteration limit').toHaveLength(2);
  });

  it('runs on the app-level choices over a provider row left at its old defaults', async () => {
    await upgradeFrom(OLD_APP_SETTINGS, {
      provider: 'gemini',
      thinkingEnabled: true,
      reasoningEffort: 'medium',
      maxToolIterations: 1000,
      providerCompactionEnabled: true,
    });

    await runTurn();

    expect(configs[0]).toMatchObject(OLD_TURN);
    expect(configs, 'provider calls until the tool iteration limit').toHaveLength(2);
  });

  it('does not start to think or reason harder because a provider row says so', async () => {
    await upgradeFrom(
      { ...DEFAULT_APP_SETTINGS, thinkingEnabled: false, reasoningEffort: 'medium' },
      PROVIDER_SETTINGS
    );

    await runTurn();

    expect(configs[0]).toMatchObject({ thinkingEnabled: false, reasoningEffort: 'medium' });
  });

  it('does not think when nothing was ever stored', async () => {
    await upgradeFrom({});

    await runTurn({ maxToolIterations: 1 });

    expect(configs[0]).toMatchObject({
      thinkingEnabled: false,
      reasoningEffort: 'medium',
      enableProviderCompaction: true,
    });
  });
});
