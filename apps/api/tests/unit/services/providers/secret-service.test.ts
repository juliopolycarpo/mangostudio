import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { SecretMetadataRow } from '@mangostudio/shared/types';

import { getConfig, loadConfigForTest } from '../../../../src/lib/config';
import {
  createProviderSecretService,
  isPlaceholderConfigSecretValue,
  onConfigFileConnectorsChanged,
  ProviderApiKeyMissingError,
  runExclusiveConfigFileWork,
  setProviderSecretSyncTtlForTest,
} from '../../../../src/services/providers/core/secret-service';
import { maskSecret } from '../../../../src/utils/secrets';
import { RefusableSecretStore } from '../../../support/mocks/app-secret-store';
import { InMemorySecretStore } from '../../../support/mocks/mock-secret-store';
import { createMetadataHarness } from '../../../support/mocks/secret-metadata-harness';
import { useFixtureDirs } from '../../../support/remove-fixture-dir';

function makeRow(overrides: Partial<SecretMetadataRow> = {}): SecretMetadataRow {
  return {
    id: 'row-1',
    name: 'default',
    provider: 'openai',
    configured: 1,
    source: 'config-file',
    maskedSuffix: '****...1234',
    updatedAt: Date.now(),
    lastValidatedAt: null,
    lastValidationError: null,
    enabledModels: JSON.stringify([]),
    userId: 'test-user',
    baseUrl: null,
    organizationId: null,
    projectId: null,
    ...overrides,
  };
}

const makeFixtureDir = useFixtureDirs('secret-service');

function writeTempToml(contents: string): string {
  const tomlPath = join(makeFixtureDir(), 'config.toml');
  writeFileSync(tomlPath, contents);
  return tomlPath;
}

describe('isPlaceholderConfigSecretValue', () => {
  it('flags obvious fixture keys', () => {
    expect(isPlaceholderConfigSecretValue('sk-test-openai-key-1234')).toBe(true);
    expect(isPlaceholderConfigSecretValue('sk-or-test-key-9999')).toBe(true);
    expect(isPlaceholderConfigSecretValue('your-secret-key-here')).toBe(true);
    expect(isPlaceholderConfigSecretValue('sk-live-realistic-value')).toBe(false);
  });
});

describe('createProviderSecretService config path resolution', () => {
  // The active config is a shared process singleton. Snapshot the values the
  // test preload installed and restore them so mutating the config here cannot
  // leak into sibling test files that run in the same Bun process.
  const savedAuth = { ...getConfig().auth };
  const savedConfigFilePath = getConfig().configFilePath;

  function setActiveConfigFilePath(configFilePath: string): void {
    loadConfigForTest({ database: { path: ':memory:' }, auth: savedAuth, configFilePath });
  }

  afterEach(() => {
    setActiveConfigFilePath(savedConfigFilePath);
  });

  it('reads getConfig().configFilePath at use time, not at construction time', async () => {
    const pathA = writeTempToml('[openai_api_keys]\ndefault = "sk-live-aaaa"\n');
    const pathB = writeTempToml('[openai_api_keys]\ndefault = "sk-live-bbbb"\n');
    const connector = { name: 'default', source: 'config-file' } as SecretMetadataRow;

    setActiveConfigFilePath(pathA);

    const service = createProviderSecretService({
      provider: 'openai',
      tomlSection: 'openai_api_keys',
      envVarPrefix: 'OPENAI_API_KEY',
    });

    expect(await service.resolveSecretValue(connector)).toBe('sk-live-aaaa');

    // Regression: a config switch after construction must be reflected. A path
    // captured at construction (the previous bug) would freeze on pathA and let
    // the developer's real ~/.mango/config.toml leak into the in-memory test DB.
    setActiveConfigFilePath(pathB);
    expect(await service.resolveSecretValue(connector)).toBe('sk-live-bbbb');
  });
});

describe('createProviderSecretService environment connectors', () => {
  const OPENAI_KEY = 'sk-live-openai-account-1111';
  let bareKeyBefore: string | undefined;

  beforeEach(() => {
    bareKeyBefore = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = OPENAI_KEY;
  });

  afterEach(() => {
    if (bareKeyBefore === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = bareKeyBefore;
  });

  it.each([
    { provider: 'openai', expected: OPENAI_KEY },
    // Its base URL is a third party's, which must never receive the OpenAI key.
    { provider: 'openai-compatible', expected: null },
  ] as const)(
    'resolves $provider without a key of its own to $expected',
    async ({ provider, expected }) => {
      const service = createProviderSecretService(
        {
          provider,
          tomlSection: 'unused',
          envVarPrefix: 'OPENAI_API_KEY',
        },
        { secretStore: new InMemorySecretStore(), ...createMetadataHarness() }
      );

      const received = await service.resolveSecretValue(
        makeRow({ provider, source: 'environment', name: 'missing on purpose' })
      );

      expect(received, `key resolved for ${provider}`).toBe(expected);
    }
  );
});

describe('createProviderSecretService listUsableConnectors', () => {
  const keychainRows = [
    makeRow({ id: 'in-keychain', name: 'work', source: 'bun-secrets' }),
    makeRow({ id: 'deleted-key', name: 'gone', source: 'bun-secrets' }),
  ];

  function serviceOver(secretStore: InMemorySecretStore) {
    return createProviderSecretService(
      { provider: 'openai', tomlSection: 'openai_api_keys', envVarPrefix: 'OPENAI_API_KEY' },
      {
        secretStore,
        tomlFilePath: writeTempToml(''),
        ...createMetadataHarness(keychainRows),
      }
    );
  }

  it('names apart the connectors the keychain fails to answer for', async () => {
    const secretStore = new RefusableSecretStore();
    secretStore.locked = true;

    expect(await serviceOver(secretStore).listUsableConnectors('test-user')).toEqual({
      sources: [],
      unreadConnectorIds: ['in-keychain', 'deleted-key'],
    });
  });

  it('skips a connector whose key is absent', async () => {
    const secretStore = new InMemorySecretStore();
    await secretStore.setSecret(
      { service: 'mangostudio', name: 'openai-api-key:in-keychain' },
      'sk-live-work-value'
    );

    const listed = await serviceOver(secretStore).listUsableConnectors('test-user');

    expect(listed.sources.map(({ id }) => id)).toEqual(['in-keychain']);
    expect(listed.unreadConnectorIds).toEqual([]);
  });

  it('rejects as unconfigured when every key is absent', async () => {
    await expect(
      serviceOver(new InMemorySecretStore()).listUsableConnectors('test-user')
    ).rejects.toThrow(ProviderApiKeyMissingError);
  });
});

describe('createProviderSecretService syncConfigFileConnectors', () => {
  it('syncs a changed secret immediately with an injected TTL', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    delete process.env.NODE_ENV;
    setProviderSecretSyncTtlForTest(0);

    try {
      const tomlPath = writeTempToml('[openai_api_keys]\ndefault = "sk-live-first-value-1111"\n');
      const metadata = createMetadataHarness();
      const service = createProviderSecretService(
        {
          provider: 'openai',
          tomlSection: 'openai_api_keys',
          envVarPrefix: 'OPENAI_API_KEY',
        },
        {
          secretStore: new InMemorySecretStore(),
          tomlFilePath: tomlPath,
          ...metadata,
        }
      );

      await service.syncConfigFileConnectors('test-user');
      const firstRow = metadata.getRows()[0];
      if (!firstRow) throw new Error('Expected the first config connector to be synced.');
      expect(await service.resolveSecretValue(firstRow)).toBe('sk-live-first-value-1111');

      writeFileSync(tomlPath, '[openai_api_keys]\ndefault = "sk-live-second-value-2222"\n');
      await service.syncConfigFileConnectors('test-user');

      const secondRow = metadata.getRows()[0];
      if (!secondRow) throw new Error('Expected the refreshed config connector to remain.');
      expect(secondRow.maskedSuffix).toBe(maskSecret('sk-live-second-value-2222') ?? null);
      expect(await service.resolveSecretValue(secondRow)).toBe('sk-live-second-value-2222');
    } finally {
      setProviderSecretSyncTtlForTest(0);
      if (originalNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = originalNodeEnv;
      }
    }
  });

  it.each([
    { label: 'one user', users: ['user-1', 'user-1'] },
    // Synced rows are shared, so a second user's first sync writes to the same set.
    { label: 'two users', users: ['user-1', 'user-2'] },
  ])('creates one connector per key when syncs overlap for $label', async ({ users }) => {
    const metadata = createMetadataHarness();
    const service = createProviderSecretService(
      {
        provider: 'openai',
        tomlSection: 'openai_api_keys',
        envVarPrefix: 'OPENAI_API_KEY',
      },
      {
        secretStore: new InMemorySecretStore(),
        tomlFilePath: writeTempToml('[openai_api_keys]\nshared = "sk-live-shared-value-1111"\n'),
        ...metadata,
      }
    );

    await Promise.all(users.map((userId) => service.syncConfigFileConnectors(userId)));

    expect(metadata.getRows().map(({ name }) => name)).toEqual(['shared']);
  });

  it('tells listeners about an added, replaced and removed key, and nothing else', async () => {
    setProviderSecretSyncTtlForTest(0);
    const tomlFilePath = join(makeFixtureDir(), 'config.toml');
    const metadata = createMetadataHarness();
    const service = createProviderSecretService(
      { provider: 'openai', tomlSection: 'openai_api_keys', envVarPrefix: 'OPENAI_API_KEY' },
      { secretStore: new InMemorySecretStore(), tomlFilePath, ...metadata }
    );
    const heard: string[] = [];
    const stop = onConfigFileConnectorsChanged((provider) => heard.push(provider));
    const syncWith = async (contents: string): Promise<number> => {
      writeFileSync(tomlFilePath, contents);
      heard.length = 0;
      await service.syncConfigFileConnectors('user-1');
      return heard.length;
    };

    try {
      expect(await syncWith('[openai_api_keys]\nmain = "sk-live-first-value-1111"\n')).toBe(1);
      expect(await syncWith('[openai_api_keys]\nmain = "sk-live-first-value-1111"\n')).toBe(0);
      expect(await syncWith('[openai_api_keys]\nmain = "sk-live-second-value-2222"\n')).toBe(1);
      expect(await syncWith('')).toBe(1);
    } finally {
      stop();
    }
  });

  it('removes placeholder config entries instead of syncing them into metadata', async () => {
    const metadata = createMetadataHarness([
      makeRow({
        id: 'placeholder-row',
        name: 'openai-for-list',
        userId: null,
      }),
    ]);

    const service = createProviderSecretService(
      {
        provider: 'openai',
        tomlSection: 'openai_api_keys',
        envVarPrefix: 'OPENAI_API_KEY',
      },
      {
        secretStore: new InMemorySecretStore(),
        tomlFilePath: writeTempToml(
          '[openai_api_keys]\nopenai-for-list = "sk-list-test-key-aaaa"\n'
        ),
        ...metadata,
      }
    );

    await service.syncConfigFileConnectors('test-user');

    expect(metadata.getRows()).toEqual([]);
  });

  it('uses a key that looks like an example only where the hub stored it', async () => {
    const service = createProviderSecretService(
      {
        provider: 'openai',
        tomlSection: 'openai_api_keys',
        envVarPrefix: 'OPENAI_API_KEY',
      },
      {
        secretStore: new InMemorySecretStore(),
        tomlFilePath: writeTempToml(
          [
            '[openai_api_keys]',
            'typed = "sk-test-typed"',
            'by-hand = "sk-test-by-hand"',
            '[openai_api_keys_private]',
            'typed = "row-typed"',
          ].join('\n')
        ),
        ...createMetadataHarness([]),
      }
    );
    const resolve = (id: string, name: string) => service.resolveSecretValue(makeRow({ id, name }));

    expect(await resolve('row-typed', 'typed')).toBe('sk-test-typed');
    expect(await resolve('row-older', 'typed')).toBeNull();
    expect(await resolve('row-by-hand', 'by-hand')).toBeNull();
  });

  it('preserves owner and provider metadata when a config-file connector is refreshed', async () => {
    const metadata = createMetadataHarness([
      makeRow({
        id: 'owned-openai',
        name: 'real-openai',
        userId: 'user-123',
        organizationId: 'org_123',
        projectId: 'proj_123',
      }),
    ]);

    const service = createProviderSecretService(
      {
        provider: 'openai',
        tomlSection: 'openai_api_keys',
        envVarPrefix: 'OPENAI_API_KEY',
      },
      {
        secretStore: new InMemorySecretStore(),
        tomlFilePath: writeTempToml(
          '[openai_api_keys]\nreal-openai = "sk-live-updated-value-9876"\n'
        ),
        ...metadata,
      }
    );

    await service.syncConfigFileConnectors('user-123');

    const rows = metadata.getRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'owned-openai',
      userId: 'user-123',
      organizationId: 'org_123',
      projectId: 'proj_123',
    });
  });

  it('skips openai-compatible config-file entries that do not have persisted baseUrl metadata', async () => {
    const metadata = createMetadataHarness([
      makeRow({
        id: 'compat-row',
        name: 'openrouter-key',
        provider: 'openai-compatible',
        baseUrl: null,
        userId: null,
      }),
    ]);

    const service = createProviderSecretService(
      {
        provider: 'openai-compatible',
        tomlSection: 'openai_compatible_api_keys',
        envVarPrefix: 'OPENAI_API_KEY',
        shouldSyncConfigEntry: ({ existing }) => Boolean(existing?.baseUrl?.trim()),
      },
      {
        secretStore: new InMemorySecretStore(),
        tomlFilePath: writeTempToml(
          '[openai_compatible_api_keys]\nopenrouter-key = "sk-live-compat-value-1234"\n'
        ),
        ...metadata,
      }
    );

    await service.syncConfigFileConnectors('test-user');

    expect(metadata.getRows()).toEqual([]);
  });
});

describe('runExclusiveConfigFileWork', () => {
  it('holds back a sync until the row of a newly written key exists', async () => {
    const metadata = createMetadataHarness();
    const tomlPath = writeTempToml('');
    const service = createProviderSecretService(
      {
        provider: 'openai',
        tomlSection: 'openai_api_keys',
        envVarPrefix: 'OPENAI_API_KEY',
      },
      {
        secretStore: new InMemorySecretStore(),
        tomlFilePath: tomlPath,
        ...metadata,
      }
    );
    const rowInsertable = Promise.withResolvers<void>();

    const adding = runExclusiveConfigFileWork('openai', async () => {
      writeFileSync(tomlPath, '[openai_api_keys]\nadded = "sk-live-added-value-1111"\n');
      await rowInsertable.promise;
      await metadata.upsertMetadata({
        id: 'added-row',
        name: 'added',
        provider: 'openai',
        configured: true,
        source: 'config-file',
        maskedSuffix: maskSecret('sk-live-added-value-1111'),
        updatedAt: 1,
        enabledModels: [],
        userId: 'owner',
      });
    });
    const syncing = service.syncConfigFileConnectors('other-user');
    // Long enough for an unqueued sync to have read the file and inserted its row.
    await new Promise((resolve) => setTimeout(resolve, 20));
    rowInsertable.resolve();
    await Promise.all([adding, syncing]);

    expect(metadata.getRows().map(({ id, userId }) => ({ id, userId }))).toEqual([
      { id: 'added-row', userId: 'owner' },
    ]);
  });

  it('reports a failure to its caller and still runs the work behind it', async () => {
    const failing = runExclusiveConfigFileWork('openai', () =>
      Promise.reject(new Error('disk full'))
    );
    const next = runExclusiveConfigFileWork('openai', () => Promise.resolve('ran'));

    await (expect(failing).rejects.toThrow('disk full') as unknown as Promise<void>);
    expect(await next).toBe('ran');
  });
});
