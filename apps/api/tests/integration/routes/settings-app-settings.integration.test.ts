import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import {
  type AppSettings,
  type AppSettingsResponse,
  AppSettingsResponseSchema,
  DEFAULT_APP_SETTINGS,
  onboardingFor,
} from '@mangostudio/shared/app-settings';
import { ApiErrorResponseSchema } from '@mangostudio/shared/errors';
import { DEFAULT_ONBOARDING_STATE } from '@mangostudio/shared/onboarding';
import { fixtures } from '@mangostudio/shared/test-utils';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { createAppSettingsRoutes } from '../../../src/modules/app-settings/http/app-settings-routes';
import {
  getSavedAppSettings,
  patchAppSettingsSnapshot,
} from '../../../src/modules/app-settings/infrastructure/app-settings-repository';
import { grantWorkspaceTrust } from '../../../src/modules/external-agents/application/external-workspace-trust';
import { settingsRoutes } from '../../../src/routes/settings';
import {
  createRealtimeBus,
  setRealtimeBusForTests,
} from '../../../src/services/realtime/realtime-bus';
import { holdFirstAppSettingsRead } from '../../support/app-settings-read-barrier';
import { makeTestIdentity, type UserFixture } from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';

/**
 * Fresh identities per test, because `user_app_settings` is keyed by user and
 * nothing truncates it in between: `setupTestEnvironment()` migrates the
 * shared in-memory database once per process, and `--isolate` only gives each
 * *file* a fresh module graph, not each test. With a fixed `TEST_USER.id` the
 * file was order-dependent — "persists app settings per user" saves a
 * non-default settings blob for that id, and if it runs before "returns
 * defaults for a new user" the latter reads back the former's rows instead of
 * `DEFAULT_APP_SETTINGS`. Reproduced with `bun test --randomize --seed=1`
 * (also seed=2).
 *
 * `makeTestIdentity` (tests/support/factories) mints them, so the namespacing
 * rule is one helper rather than a per-file counter.
 */
let testUser: UserFixture;
let otherUser: UserFixture;

let restoreAuth: (() => void) | null = null;
let releaseInvalidations: (() => void) | undefined;

/**
 * What a new user reads. Never pending here: the test preload pins the
 * library-location defaults, so no agent-CLI detection is ever outstanding.
 */
const LONGER_TITLES = {
  ...DEFAULT_APP_SETTINGS.chatTitleSettings,
  promptPrefixLength: 44,
};

const DEFAULT_ANSWER: AppSettingsResponse = {
  ...DEFAULT_APP_SETTINGS,
  libraryLocationDefaultsPending: false,
  revision: '"absent"',
};

beforeEach(() => {
  testUser = makeTestIdentity('app-settings-user', 'App Settings User');
  otherUser = makeTestIdentity('app-settings-other-user', 'Other App Settings User');
});

afterEach(() => {
  releaseInvalidations?.();
  releaseInvalidations = undefined;
  setRealtimeBusForTests(undefined);
  restoreAuth?.();
  restoreAuth = null;
});

describe('settings app settings routes', () => {
  it('round-trips first-chat operation identities through real PUT, storage and GET normalization', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;
    const onboarding = {
      ...DEFAULT_ONBOARDING_STATE,
      chatId: 'first-chat',
      createChatOperation: { operationId: 'create-once', title: ' Original title ' },
      turnOperation: { operationId: 'turn-once', prompt: '  Original input\n' },
    };
    const response = await app.handle(
      new Request('http://localhost/settings/app', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileSettings: { default: { onboarding } } }),
      })
    );
    expect(response.status).toBe(200);
    const written = (await response.json()) as AppSettings;
    expect(onboardingFor(written)).toMatchObject(onboarding);
    const stored = await getSavedAppSettings(getDb(), testUser.id);
    expect(onboardingFor(stored)).toMatchObject(onboarding);
    const read = await app.handle(new Request('http://localhost/settings/app'));
    expect(read.status).toBe(200);
    expect(onboardingFor((await read.json()) as AppSettings)).toMatchObject(onboarding);
  });

  it('returns defaults for a new user', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(new Request('http://localhost/settings/app'));
    const payload = (await response.json()) as AppSettings;

    expect(response.status).toBe(200);
    expect(Value.Check(AppSettingsResponseSchema, payload)).toBe(true);
    expect(payload).toEqual(DEFAULT_ANSWER);
  });

  it('persists app settings per user', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      new Request('http://localhost/settings/app', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...DEFAULT_APP_SETTINGS,
          chatTitleSettings: LONGER_TITLES,
          contextSettings: {
            ...DEFAULT_APP_SETTINGS.contextSettings,
            compactionBehavior: 'off',
          },
          workspaceSettings: {
            ...DEFAULT_APP_SETTINGS.workspaceSettings,
            sidePanel: {
              // A complete panel list: the normalizer backfills any id this blob
              // has never seen, so an incomplete order would echo back widened
              // and this round-trip assertion would fail for a reason it is not
              // testing.
              visiblePanelIds: ['todos'],
              panelOrder: ['todos', 'git', 'github', 'terminal'],
              width: 420,
            },
          },
          promptSettings: {
            ...DEFAULT_APP_SETTINGS.promptSettings,
            textSystemPrompt: 'Persisted text prompt',
            customRules: [
              {
                id: 'custom-rule-1',
                label: 'Team rules',
                path: '~/rules/team.md',
                enabled: true,
                injectionRole: 'system',
                sendFrequency: 'every-turn',
              },
            ],
          },
        } satisfies AppSettings),
      })
    );
    const payload = (await response.json()) as AppSettings;

    expect(response.status).toBe(200);
    expect(Value.Check(AppSettingsResponseSchema, payload)).toBe(true);
    expect(payload).toMatchObject({
      chatTitleSettings: LONGER_TITLES,
      contextSettings: {
        compactionBehavior: 'off',
      },
      workspaceSettings: {
        sidePanel: {
          visiblePanelIds: ['todos'],
          panelOrder: ['todos', 'git', 'github', 'terminal'],
          width: 420,
        },
      },
      promptSettings: {
        textSystemPrompt: 'Persisted text prompt',
        customRules: [
          {
            id: 'custom-rule-1',
            enabled: true,
            sendFrequency: 'every-turn',
          },
        ],
      },
    });

    releaseInvalidations?.();
    releaseInvalidations = undefined;
    setRealtimeBusForTests(undefined);
    restoreAuth?.();
    const other = createAuthenticatedApiTestApp(otherUser, settingsRoutes);
    restoreAuth = other.restore;

    const otherResponse = await other.app.handle(new Request('http://localhost/settings/app'));
    const otherPayload = (await otherResponse.json()) as AppSettings;

    expect(otherResponse.status).toBe(200);
    expect(otherPayload).toEqual(DEFAULT_ANSWER);
  });

  it('normalizes malformed persisted JSON to defaults', async () => {
    const malformedUser = makeTestIdentity(
      'malformed-app-settings-user',
      'Malformed App Settings User'
    );
    await getDb()
      .insertInto('user_app_settings')
      .values({
        id: `malformed-app-settings-row-${malformedUser.id}`,
        userId: malformedUser.id,
        settingsJson: '{bad-json',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .execute();

    const { app, restore } = createAuthenticatedApiTestApp(malformedUser, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(new Request('http://localhost/settings/app'));
    const payload = (await response.json()) as AppSettingsResponse;

    expect(response.status).toBe(200);
    expect(payload).toEqual({ ...DEFAULT_ANSWER, revision: expect.stringMatching(/^"legacy-/) });
  });

  it('accepts a PUT body missing the workspace library scope and normalizes on save', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;

    const homeOnlyLibraryLocations = {
      home: DEFAULT_APP_SETTINGS.profileSettings.default.libraryLocations.home,
    };

    const response = await app.handle(
      new Request('http://localhost/settings/app', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...DEFAULT_APP_SETTINGS,
          profileSettings: {
            default: {
              libraryLocations: homeOnlyLibraryLocations,
            },
          },
        }),
      })
    );
    const payload = (await response.json()) as AppSettings;

    expect(response.status).toBe(200);
    expect(Value.Check(AppSettingsResponseSchema, payload)).toBe(true);
    expect(payload.profileSettings.default.libraryLocations).toEqual(
      DEFAULT_APP_SETTINGS.profileSettings.default.libraryLocations
    );
  });
});

describe('settings app settings partial updates', () => {
  const put = (app: { handle: (request: Request) => Promise<Response> }, body: unknown) =>
    app.handle(
      new Request('http://localhost/settings/app', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    );

  it('leaves omitted fields at their stored value', async () => {
    const user = makeTestIdentity('partial-app-settings-user', 'Partial App Settings User');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;
    const chatDisplaySettings = {
      diffPreviewsEnabled: false,
      diffPreviewMode: 'expanded',
    } as const;

    await put(app, { chatTitleSettings: LONGER_TITLES, chatDisplaySettings });
    const response = await put(app, { externalApiSettings: { enabled: true } });
    const payload = (await response.json()) as AppSettings;

    expect(response.status).toBe(200);
    expect(payload.chatTitleSettings).toEqual(LONGER_TITLES);
    expect(payload.chatDisplaySettings).toEqual(chatDisplaySettings);
    expect(payload.externalApiSettings.enabled).toBe(true);
  });

  // A tab opened before these fields were retired sends all of them on every save.
  it('accepts the retired turn settings and stores none of them', async () => {
    const user = makeTestIdentity('retired-app-settings-user', 'Retired App Settings User');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    const response = await put(app, {
      chatTitleSettings: LONGER_TITLES,
      globalImageQuality: '4K',
      thinkingEnabled: true,
      reasoningEffort: 'high',
      maxToolIterations: 4,
      contextSettings: {
        ...DEFAULT_APP_SETTINGS.contextSettings,
        providerCompactionEnabled: false,
      },
    });
    const payload = (await response.json()) as AppSettings;

    expect(response.status).toBe(200);
    expect(payload.chatTitleSettings).toEqual(LONGER_TITLES);
    expect(payload.contextSettings).toEqual(DEFAULT_APP_SETTINGS.contextSettings);
    const saved = await getSavedAppSettings(getDb(), user.id);
    for (const settings of [payload, saved]) {
      expect(settings).not.toHaveProperty('globalImageQuality');
      expect(settings).not.toHaveProperty('thinkingEnabled');
      expect(settings).not.toHaveProperty('reasoningEffort');
      expect(settings).not.toHaveProperty('maxToolIterations');
    }
  });

  it('requires a supplied subtree to be complete', async () => {
    const user = makeTestIdentity('nested-app-settings-user', 'Nested App Settings User');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    // The unit of a patch is a whole top-level field. Half a subtree is
    // refused rather than quietly defaulted, so "I only sent one threshold"
    // can never silently reset the other three.
    const response = await put(app, { contextSettings: { compactionBehavior: 'off' } });

    expect(response.status).toBe(422);
  });

  it('replaces an array rather than merging it element by element', async () => {
    const user = makeTestIdentity('array-app-settings-user', 'Array App Settings User');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    await put(app, {
      workspaceSettings: {
        ...DEFAULT_APP_SETTINGS.workspaceSettings,
        recentWorkdirs: ['/a', '/b'],
      },
    });
    const response = await put(app, {
      workspaceSettings: { ...DEFAULT_APP_SETTINGS.workspaceSettings, recentWorkdirs: ['/c'] },
    });
    const payload = (await response.json()) as AppSettings;

    expect(payload.workspaceSettings.recentWorkdirs).toEqual(['/c']);
  });

  it('persists onboarding progress on its own', async () => {
    const user = makeTestIdentity('onboarding-app-settings-user', 'Onboarding App Settings User');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    const response = await put(app, {
      profileSettings: {
        default: {
          onboarding: {
            welcomeAcknowledged: true,
            skippedSteps: ['service'],
            workdir: '/home/dev/project',
          },
        },
      },
    });
    const payload = (await response.json()) as AppSettings;

    expect(response.status).toBe(200);
    expect(onboardingFor(payload)).toEqual({
      welcomeAcknowledged: true,
      skippedSteps: ['service'],
      workdir: '/home/dev/project',
    });
    expect(payload.profileSettings.default.libraryLocations).toEqual(
      DEFAULT_APP_SETTINGS.profileSettings.default.libraryLocations
    );
  });

  it('does not let a stale full snapshot roll back completed onboarding', async () => {
    const user = makeTestIdentity('stale-app-settings-user', 'Stale App Settings User');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    // A settings tab that loaded before the wizard finished still holds the
    // pre-completion object. Its next save must carry only what it edits.
    const { profileSettings: _staleProfiles, ...staleSnapshot } = {
      ...DEFAULT_APP_SETTINGS,
      externalApiSettings: { enabled: true },
    };

    await put(app, {
      profileSettings: {
        default: { onboarding: { welcomeAcknowledged: true, skippedSteps: [], completedAt: 42 } },
      },
    });
    const response = await put(app, staleSnapshot);
    const payload = (await response.json()) as AppSettings;

    expect(payload.externalApiSettings.enabled).toBe(true);
    expect(onboardingFor(payload).completedAt).toBe(42);
  });

  it('resets onboarding to "never started" when it is explicitly cleared', async () => {
    const user = makeTestIdentity('reset-app-settings-user', 'Reset App Settings User');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    await put(app, {
      profileSettings: {
        default: { onboarding: { welcomeAcknowledged: true, skippedSteps: [], completedAt: 42 } },
      },
    });
    const response = await put(app, {
      profileSettings: { default: { onboarding: null } },
    });
    const payload = (await response.json()) as AppSettings;

    expect(onboardingFor(payload)).toEqual(DEFAULT_ONBOARDING_STATE);
  });

  it('drops a folder the next onboarding write leaves out', async () => {
    // Switching machines in the wizard rewrites the record without `workdir`.
    // If that read as "not supplied", the previous computer's path would stay
    // stored, resume would skip the folder step, and the first chat would run
    // against a directory that does not exist on the chosen machine.
    const user = makeTestIdentity('workdir-clear-user', 'Workdir Clear User');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    await put(app, {
      profileSettings: {
        default: {
          onboarding: {
            welcomeAcknowledged: true,
            skippedSteps: [],
            environmentId: 'local',
            workdir: '/home/dev/on-the-old-machine',
          },
        },
      },
    });
    const response = await put(app, {
      profileSettings: {
        default: {
          onboarding: { welcomeAcknowledged: true, skippedSteps: [], environmentId: 'remote' },
        },
      },
    });
    const payload = (await response.json()) as AppSettings;

    expect(onboardingFor(payload)).toEqual({
      welcomeAcknowledged: true,
      skippedSteps: [],
      environmentId: 'remote',
    });
  });

  it('rejects a step id that is not part of the flow', async () => {
    const user = makeTestIdentity('bad-step-app-settings-user', 'Bad Step App Settings User');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    const response = await put(app, {
      profileSettings: {
        default: { onboarding: { welcomeAcknowledged: true, skippedSteps: ['not-a-step'] } },
      },
    });

    expect(response.status).toBe(422);
  });

  it('keeps the progress of one user out of another account', async () => {
    const first = makeTestIdentity('isolated-first-user', 'Isolated First User');
    const second = makeTestIdentity('isolated-second-user', 'Isolated Second User');

    const firstApp = createAuthenticatedApiTestApp(first, settingsRoutes);
    restoreAuth = firstApp.restore;
    await put(firstApp.app, {
      profileSettings: {
        default: { onboarding: { welcomeAcknowledged: true, skippedSteps: [], completedAt: 7 } },
      },
    });
    firstApp.restore();

    const secondApp = createAuthenticatedApiTestApp(second, settingsRoutes);
    restoreAuth = secondApp.restore;
    const response = await secondApp.app.handle(new Request('http://localhost/settings/app'));
    const payload = (await response.json()) as AppSettings;

    expect(onboardingFor(payload)).toEqual(DEFAULT_ONBOARDING_STATE);
  });
});

describe('settings app settings conflict response', () => {
  it('returns stable read revisions and rotates them after each conditional write', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;
    const read = async () =>
      (await (
        await app.handle(new Request('http://localhost/settings/app'))
      ).json()) as AppSettingsResponse;
    const first = await read();
    expect((await read()).revision).toBe(first.revision);
    expect(
      await getDb()
        .selectFrom('user_app_settings')
        .select('id')
        .where('userId', '=', testUser.id)
        .executeTakeFirst()
    ).toBeUndefined();
    const response = await app.handle(
      new Request('http://localhost/settings/app', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'If-Match': first.revision },
        body: JSON.stringify({ externalApiSettings: { enabled: true } }),
      })
    );
    const saved = (await response.json()) as AppSettingsResponse;
    expect(response.status).toBe(200);
    expect(Value.Check(AppSettingsResponseSchema, saved)).toBe(true);
    expect(saved.revision).not.toBe(first.revision);
    expect((await read()).revision).toBe(saved.revision);
    const repeated = await app.handle(
      new Request('http://localhost/settings/app', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'If-Match': saved.revision },
        body: JSON.stringify({ externalApiSettings: { enabled: true } }),
      })
    );
    const repeatedSaved = (await repeated.json()) as AppSettingsResponse;
    expect(repeated.status).toBe(200);
    expect(repeatedSaved.revision).not.toBe(saved.revision);
    const raw = await getDb()
      .selectFrom('user_app_settings')
      .select('settingsJson')
      .where('userId', '=', testUser.id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(raw.settingsJson)).not.toHaveProperty('revision');
  });

  it('rejects a stale client revision even when its repository read starts after the winner', async () => {
    const bus = createRealtimeBus();
    setRealtimeBusForTests(bus);
    const invalidations: unknown[] = [];
    releaseInvalidations = bus.subscribe(testUser.id, (event) => invalidations.push(event));

    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;
    const first = await app.handle(new Request('http://localhost/settings/app'));
    const snapshot = (await first.json()) as AppSettingsResponse;
    await app.handle(
      new Request('http://localhost/settings/app', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ externalApiSettings: { enabled: true } }),
      })
    );
    const stale = await app.handle(
      new Request('http://localhost/settings/app', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'If-Match': snapshot.revision },
        body: JSON.stringify({ externalApiSettings: { enabled: false } }),
      })
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'CONFLICT' });
    expect(invalidations).toHaveLength(1);
    expect((await getSavedAppSettings(getDb(), testUser.id)).externalApiSettings.enabled).toBe(
      true
    );
  });

  it('returns a typed 409 instead of overwriting a winning patch', async () => {
    const barrier = holdFirstAppSettingsRead();
    const db = getDb();
    const { app, restore } = createAuthenticatedApiTestApp(
      testUser,
      createAppSettingsRoutes(() => db.withPlugin(barrier.plugin))
    );
    restoreAuth = restore;
    const stale = app.handle(
      new Request('http://localhost/app', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ externalApiSettings: { enabled: true } }),
      })
    );
    try {
      await barrier.read;
      await patchAppSettingsSnapshot(db, testUser.id, { chatTitleSettings: LONGER_TITLES });
    } finally {
      barrier.release();
    }
    const response = await stale;
    const payload: unknown = await response.json();
    expect(response.status).toBe(409);
    expect(Value.Check(ApiErrorResponseSchema, payload)).toBe(true);
    expect(payload).toMatchObject({ code: 'CONFLICT' });
    const stored = await getSavedAppSettings(db, testUser.id);
    expect(stored.chatTitleSettings).toEqual(LONGER_TITLES);
    expect(stored.externalApiSettings.enabled).toBe(false);
  });
});

describe('settings app settings retired disclosures', () => {
  it('saves from a tab that still sends them and removes them from the stored row', async () => {
    const user = makeTestIdentity('retired-disclosures', 'Retired Disclosures');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;
    const disclosures = {
      cursor: { version: 1, acceptedAt: 1, capabilitiesFingerprint: 'fingerprint' },
    };
    await getDb()
      .insertInto('user_app_settings')
      .values({
        id: fixtures.uuid(),
        userId: user.id,
        settingsJson: JSON.stringify({
          externalAgentSettings: {
            disclosures,
            workspaceTrust: [],
            defaults: { codex: { model: 'gpt-5-codex' } },
          },
        }),
        createdAt: 1,
        updatedAt: 1,
      })
      .execute();

    const read = await app.handle(new Request('http://localhost/settings/app'));
    expect(read.status).toBe(200);
    expect(((await read.json()) as AppSettings).externalAgentSettings).toEqual({
      workspaceTrust: [],
      defaults: { codex: { model: 'gpt-5-codex' } },
    });

    const saved = await app.handle(
      new Request('http://localhost/settings/app', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          externalAgentSettings: {
            disclosures,
            workspaceTrust: [],
            defaults: { cursor: { model: 'auto' } },
          },
        }),
      })
    );
    expect(saved.status).toBe(200);
    const row = await getDb()
      .selectFrom('user_app_settings')
      .select('settingsJson')
      .where('userId', '=', user.id)
      .executeTakeFirstOrThrow();
    expect((JSON.parse(row.settingsJson) as AppSettings).externalAgentSettings).toEqual({
      workspaceTrust: [],
      defaults: { cursor: { model: 'auto' } },
    });
  });
});

describe('settings app settings server-owned workspace trust', () => {
  const putBody = (app: { handle: (request: Request) => Promise<Response> }, body: unknown) =>
    app.handle(
      new Request('http://localhost/settings/app', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    );

  const grantedPaths = async (userId: string) =>
    (await getSavedAppSettings(getDb(), userId)).externalAgentSettings.workspaceTrust.map(
      (grant) => grant.workspacePath
    );

  async function userWithGrant(workspacePath: string) {
    const user = makeTestIdentity('trust-owned-user', 'Trust Owned User');
    await grantWorkspaceTrust(
      { userId: user.id, targetId: 'cursor', environmentId: 'local', workspacePath },
      getDb()
    );
    return user;
  }

  it('ignores a forged grant in the PUT body and keeps the stored grants', async () => {
    const user = await userWithGrant('/work/real');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;
    const stored = await getSavedAppSettings(getDb(), user.id);

    const response = await putBody(app, {
      externalAgentSettings: {
        ...stored.externalAgentSettings,
        workspaceTrust: [
          {
            targetId: 'cursor',
            environmentId: 'local',
            workspacePath: '/etc/forged',
            version: 999,
            acceptedAt: 1,
          },
        ],
      },
    });
    const payload = (await response.json()) as AppSettings;

    expect(response.status).toBe(200);
    expect(payload.externalAgentSettings.workspaceTrust.map((g) => g.workspacePath)).toEqual([
      '/work/real',
    ]);
    expect(await grantedPaths(user.id)).toEqual(['/work/real']);
  });

  it('does not let a body that empties the list revoke a grant', async () => {
    const user = await userWithGrant('/work/kept');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    await putBody(app, {
      externalAgentSettings: { workspaceTrust: [] },
    });

    expect(await grantedPaths(user.id)).toEqual(['/work/kept']);
  });

  it('keeps the grants when the body omits workspaceTrust or the whole subtree', async () => {
    const user = await userWithGrant('/work/omitted');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    const withoutField = await putBody(app, {
      externalAgentSettings: {
        defaults: { cursor: { model: 'auto' } },
      },
    });
    expect(withoutField.status).toBe(200);
    expect(await grantedPaths(user.id)).toEqual(['/work/omitted']);

    const withoutSubtree = await putBody(app, { externalApiSettings: { enabled: true } });
    expect(withoutSubtree.status).toBe(200);
    expect(await grantedPaths(user.id)).toEqual(['/work/omitted']);
    // The rest of the subtree is still the client's to change.
    expect(
      (await getSavedAppSettings(getDb(), user.id)).externalAgentSettings.defaults?.cursor?.model
    ).toBe('auto');
  });

  it('stores no grants for a user who never granted one, whatever the body carries', async () => {
    const user = makeTestIdentity('trust-owned-empty', 'Trust Owned Empty');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    await putBody(app, {
      externalAgentSettings: {
        workspaceTrust: [
          {
            targetId: 'cursor',
            environmentId: 'local',
            workspacePath: '/etc/forged',
            version: 1,
            acceptedAt: 1,
          },
        ],
      },
    });

    expect(await grantedPaths(user.id)).toEqual([]);
  });
});
