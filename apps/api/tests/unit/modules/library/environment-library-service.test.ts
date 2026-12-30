/**
 * Per-environment library discovery caches must not cross-pollinate.
 */

import { describe, expect, it } from 'bun:test';

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';

import { getDb } from '../../../../src/db/database';
import {
  createEnvironmentLibraryService,
  resetLibraryCachesForEnvironments,
} from '../../../../src/modules/library/application/environment-library-service';
import type { RuntimeClient } from '../../../../src/services/runtime-client/runtime-client';
import { waitUntil } from '../../../support/wait-until';

type FixturePathStyle = 'posix' | 'win32';

// The fixture environments are remote machines with their own path style; the
// hub's `process.platform` says nothing about them, so it must not leak in here.
function makeManifest(
  environmentId: string,
  library = true,
  pathStyle: FixturePathStyle = 'posix'
) {
  return {
    platform: pathStyle === 'win32' ? 'win32' : 'linux',
    arch: 'x64',
    pathStyle,
    homeDir: pathStyle === 'win32' ? `C:\\Users\\${environmentId}` : `/tmp/${environmentId}`,
    shells: [],
    git: { available: false },
    features: {
      tools: true,
      git: true,
      probing: true,
      mcp: true,
      library,
      checkpoints: true,
    },
  };
}

interface HeldScan {
  /** Answers the scan with one skill named `slug`. */
  finish(slug: string): void;
  readonly params: { readonly sharing?: boolean };
}

/**
 * A service whose scans stay open until the test answers them, in any order.
 * `scanAt(n)` waits for the nth scan to reach the runtime.
 */
function serviceWithHeldScans() {
  const started: HeldScan[] = [];
  const client = {
    manifest: makeManifest('held'),
    library: {
      scan: (params: HeldScan['params']) => {
        const answer = Promise.withResolvers<unknown>();
        started.push({
          params,
          finish: (slug) =>
            answer.resolve({
              entries: [
                {
                  ref: { kind: 'skill', slug },
                  instance: {
                    locationId: 'mango-skills',
                    path: `/tmp/held/skills/${slug}`,
                    modifiedAtMs: 1,
                    format: 'markdown-frontmatter',
                    title: slug,
                    description: slug,
                    valid: true,
                    contentHash: slug,
                    sizeBytes: 1,
                  },
                },
              ],
              unreadableEntries: [],
            }),
        });
        return answer.promise;
      },
    },
  } as unknown as RuntimeClient;
  const service = createEnvironmentLibraryService({
    resolveClient: () => Promise.resolve(client),
    resetLocationCache: () => undefined,
    now: () => 1_000,
    cacheTtlMs: 60_000,
  });
  return {
    service,
    scanCount: () => started.length,
    async scanAt(index: number): Promise<HeldScan> {
      await waitUntil(() => started.length > index, `scan ${index} to start`);
      return started[index] as HeldScan;
    },
    async discoverSlugs(
      environmentId: string,
      options?: { readonly force?: boolean; readonly sharing?: boolean }
    ) {
      const scan = await service.discover(
        getDb(),
        { userId: 'library-held-scan-user', environmentId },
        options
      );
      return scan.resources.map((resource) => resource.ref.slug);
    },
  };
}

describe('library scan cache under interleaving', () => {
  it('keeps the forced scan when an older one finishes after it', async () => {
    const held = serviceWithHeldScans();
    const older = held.discoverSlugs('box');
    const olderScan = await held.scanAt(0);
    const forced = held.discoverSlugs('box', { force: true });
    (await held.scanAt(1)).finish('fresh');
    expect(await forced).toEqual(['fresh']);

    olderScan.finish('stale');
    expect(await older).toEqual(['stale']);

    expect(await held.discoverSlugs('box')).toEqual(['fresh']);
    expect(held.scanCount()).toBe(2);
  });

  // The report that a preview asks for also reads the switched-off locations.
  it('does not make a plain scan wait for the one a preview started', async () => {
    const held = serviceWithHeldScans();
    const preview = held.discoverSlugs('box', { force: true, sharing: true });
    const previewScan = await held.scanAt(0);
    const page = held.discoverSlugs('box');
    const pageScan = await held.scanAt(1);
    pageScan.finish('page');
    expect(await page).toEqual(['page']);
    previewScan.finish('preview');
    expect(await preview).toEqual(['preview']);

    expect([previewScan.params.sharing, pageScan.params.sharing]).toEqual([true, undefined]);
  });

  it('does not cache an older scan that finishes while the forced one runs', async () => {
    const held = serviceWithHeldScans();
    const older = held.discoverSlugs('box');
    const olderScan = await held.scanAt(0);
    const forced = held.discoverSlugs('box', { force: true });
    const forcedScan = await held.scanAt(1);

    olderScan.finish('stale');
    expect(await older).toEqual(['stale']);
    // Joins the forced scan: neither the stale answer nor a third scan.
    const joined = held.discoverSlugs('box');
    forcedScan.finish('fresh');

    expect(await joined).toEqual(['fresh']);
    expect(await forced).toEqual(['fresh']);
    expect(held.scanCount()).toBe(2);
  });

  it.each([
    { reset: 'its environment', environmentId: 'box' },
    { reset: 'every environment', environmentId: undefined },
  ])('does not cache a scan that a reset of $reset overtook', async ({ environmentId }) => {
    const held = serviceWithHeldScans();
    const older = held.discoverSlugs('box');
    const olderScan = await held.scanAt(0);
    held.service.resetCache(environmentId);
    olderScan.finish('stale');
    expect(await older).toEqual(['stale']);

    const next = held.discoverSlugs('box');
    (await held.scanAt(1)).finish('fresh');
    expect(await next).toEqual(['fresh']);
  });

  it('keeps the scan started after a reset when the one before it finishes last', async () => {
    const held = serviceWithHeldScans();
    const older = held.discoverSlugs('box');
    const olderScan = await held.scanAt(0);
    held.service.resetCache('box');
    const next = held.discoverSlugs('box');
    (await held.scanAt(1)).finish('fresh');
    expect(await next).toEqual(['fresh']);

    olderScan.finish('stale');
    await older;

    expect(await held.discoverSlugs('box')).toEqual(['fresh']);
    expect(held.scanCount()).toBe(2);
  });

  it('caches a running scan when a different environment is reset', async () => {
    const held = serviceWithHeldScans();
    const running = held.discoverSlugs('box');
    const runningScan = await held.scanAt(0);
    held.service.resetCache('other-box');
    runningScan.finish('only');
    expect(await running).toEqual(['only']);

    // A second scan would never be answered, so count instead of waiting on it.
    void held.discoverSlugs('box');
    await Bun.sleep(20);
    expect(held.scanCount()).toBe(1);
  });
});

describe('createEnvironmentLibraryService', () => {
  it('preserves the absence of diagnostics from a legacy runtime', async () => {
    const service = createEnvironmentLibraryService({
      resolveClient: () =>
        Promise.resolve({
          manifest: makeManifest('legacy'),
          library: { scan: () => Promise.resolve({ entries: [], unreadableEntries: [] }) },
        } as unknown as RuntimeClient),
    });
    const result = await service.discover(getDb(), {
      userId: 'legacy-user',
      environmentId: 'legacy',
    });
    expect(result.locationDiagnostics).toBeUndefined();
    expect(result.resources).toEqual([]);
  });

  it('reports a rule whose text could not be read, so the scan is not taken as complete', async () => {
    const client = {
      manifest: makeManifest('rule-link-lost'),
      library: {
        scan: () =>
          Promise.resolve({
            entries: [
              {
                ref: { kind: 'instruction', slug: 'global' },
                instance: {
                  locationId: 'cursor-rules',
                  path: '/tmp/rule-link-lost/.cursor/rules/global.mdc',
                  modifiedAtMs: 1,
                  format: 'mdc',
                  valid: true,
                  contentHash: 'rule-link-lost',
                  sizeBytes: 1,
                },
              },
            ],
            unreadableEntries: [],
          }),
        read: () => Promise.reject(new Error('link down')),
      },
    } as unknown as RuntimeClient;
    const service = createEnvironmentLibraryService({
      resolveClient: () => Promise.resolve(client),
      resetLocationCache: () => undefined,
    });

    const scan = await service.discover(getDb(), {
      userId: 'library-rule-link-user',
      environmentId: 'rule-link-lost',
    });

    expect(scan.resources.map(({ key }) => key)).toEqual(['instruction:global']);
    expect(scan.locationDiagnostics).toEqual([
      { locationId: 'cursor-rules', reason: 'unreadable' },
    ]);
  });

  it('keeps scan results partitioned by environment id', async () => {
    const userId = 'library-env-cache-user';
    const scans: string[] = [];
    const makeClient = (environmentId: string): RuntimeClient =>
      ({
        manifest: makeManifest(environmentId),
        library: {
          scan: () => {
            scans.push(environmentId);
            return Promise.resolve({
              entries: [
                {
                  ref: { kind: 'skill', slug: environmentId },
                  instance: {
                    locationId: 'mango-skills',
                    path: `/tmp/${environmentId}/skills/${environmentId}`,
                    modifiedAtMs: 1,
                    format: 'markdown-frontmatter',
                    title: environmentId,
                    description: environmentId,
                    valid: true,
                    contentHash: environmentId,
                    sizeBytes: 1,
                  },
                },
              ],
              locationDiagnostics: [
                { locationId: 'claude-skills', reason: 'permission-denied' },
                { locationId: 'claude-commands', reason: 'not-directory' },
              ],
              unreadableEntries: [],
            });
          },
          read: () => Promise.resolve({ content: '', truncated: false, sizeBytes: 0 }),
          locations: () => Promise.resolve({ locations: [] }),
        },
      }) as unknown as RuntimeClient;

    const clients = new Map<string, RuntimeClient>([
      [LOCAL_ENVIRONMENT_ID, makeClient(LOCAL_ENVIRONMENT_ID)],
      ['remote-a', makeClient('remote-a')],
    ]);

    const service = createEnvironmentLibraryService({
      resolveClient: (scope) => {
        const client = clients.get(scope.environmentId);
        if (!client) return Promise.reject(new Error(`missing client for ${scope.environmentId}`));
        return Promise.resolve(client);
      },
      now: () => 1_000,
      cacheTtlMs: 60_000,
    });

    const local = await service.discover(getDb(), {
      userId,
      environmentId: LOCAL_ENVIRONMENT_ID,
    });
    const remote = await service.discover(getDb(), {
      userId,
      environmentId: 'remote-a',
    });
    const localAgain = await service.discover(getDb(), {
      userId,
      environmentId: LOCAL_ENVIRONMENT_ID,
    });

    expect(local.locationDiagnostics).toEqual([
      { locationId: 'claude-skills', reason: 'permission-denied' },
      { locationId: 'claude-commands', reason: 'not-directory' },
    ]);
    expect(
      local.resources[0]?.coverage.find(({ targetId }) => targetId === 'claude')
    ).toMatchObject({ state: 'absent', unscannedLocationIds: ['claude-skills'] });
    expect(local.resources.map((resource) => resource.ref.slug)).toEqual([LOCAL_ENVIRONMENT_ID]);
    expect(remote.resources.map((resource) => resource.ref.slug)).toEqual(['remote-a']);
    expect(localAgain.resources.map((resource) => resource.ref.slug)).toEqual([
      LOCAL_ENVIRONMENT_ID,
    ]);
    // Second local discover hit the cache; only one scan per environment.
    expect(scans).toEqual([LOCAL_ENVIRONMENT_ID, 'remote-a']);
  });

  it('names the location for a content read and lets the runtime resolve its root', async () => {
    const userId = 'library-env-read-roots-user';
    const instancePath = '/tmp/remote-b/skills/gh';
    let readParams: { path: string; locationId: string } | undefined;

    const resource = {
      ref: { kind: 'skill' as const, slug: 'gh' },
      key: 'skill:gh',
      instances: [
        {
          locationId: 'mango-skills' as const,
          path: instancePath,
          modifiedAtMs: 1,
          format: 'markdown-frontmatter' as const,
          title: 'gh',
          description: 'gh',
          valid: true as const,
          contentHash: 'hash',
          sizeBytes: 1,
        },
      ],
      coverage: [],
      divergence: 'single' as const,
      whitespaceOnlyDivergence: false,
      contentGroups: [],
    };

    const client = {
      manifest: makeManifest('remote-b'),
      library: {
        scan: () => Promise.resolve({ entries: [], unreadableEntries: [] }),
        read: (params: { path: string; locationId: string }) => {
          readParams = params;
          return Promise.resolve({
            content: '# Skill',
            truncated: false,
            sizeBytes: 7,
            denied: false,
          });
        },
        locations: () => Promise.resolve({ locations: [] }),
      },
    } as unknown as RuntimeClient;

    const service = createEnvironmentLibraryService({
      resolveClient: () => Promise.resolve(client),
    });

    const content = await service.readContent(
      { userId, environmentId: 'remote-b' },
      resource,
      'mango-skills'
    );

    expect(content?.content).toBe('# Skill');
    expect(readParams?.locationId).toBe('mango-skills');
    expect(readParams?.path).toBe(`${instancePath}/SKILL.md`);
  });

  // The path is evaluated by the runtime that owns the library, so it is
  // joined in that machine's style, never the hub's `node:path` flavour.
  it.each([
    {
      style: 'posix' as const,
      instancePath: '/tmp/remote-posix/skills/gh',
      expected: '/tmp/remote-posix/skills/gh/SKILL.md',
    },
    {
      style: 'win32' as const,
      instancePath: 'C:\\Users\\remote-win\\.mango\\skills\\gh',
      expected: 'C:\\Users\\remote-win\\.mango\\skills\\gh\\SKILL.md',
    },
  ])('joins a skill content path in the $style style the runtime reported', async (fixture) => {
    const { style, instancePath, expected } = fixture;
    let readPath: string | undefined;
    const environmentId = `remote-${style}`;
    const resource = {
      ref: { kind: 'skill' as const, slug: 'gh' },
      key: 'skill:gh',
      instances: [
        {
          locationId: 'mango-skills' as const,
          path: instancePath,
          modifiedAtMs: 1,
          format: 'markdown-frontmatter' as const,
          title: 'gh',
          description: 'gh',
          valid: true as const,
          contentHash: 'hash',
          sizeBytes: 1,
        },
      ],
      coverage: [],
      divergence: 'single' as const,
      whitespaceOnlyDivergence: false,
      contentGroups: [],
    };
    const client = {
      manifest: makeManifest(environmentId, true, style),
      library: {
        read: (params: { path: string }) => {
          readPath = params.path;
          return Promise.resolve({
            content: '# Skill',
            truncated: false,
            sizeBytes: 7,
            denied: false,
          });
        },
      },
    } as unknown as RuntimeClient;
    const service = createEnvironmentLibraryService({
      resolveClient: () => Promise.resolve(client),
    });

    await service.readContent(
      { userId: `library-env-path-style-${style}-user`, environmentId },
      resource,
      'mango-skills'
    );

    expect(readPath, `expected remote library path: ${expected} | received: ${readPath}`).toBe(
      expected
    );
  });

  // Parity with the pre-relocation route: a scan can report an instance whose
  // metadata is invalid and whose file is still perfectly readable, and the
  // detail view is where a user goes to find out why it is flagged.
  it('serves content for an instance the scan flagged invalid', async () => {
    const userId = 'library-env-invalid-read-user';
    const instancePath = '/tmp/remote-c/instructions/AGENTS.md';

    const resource = {
      ref: { kind: 'instruction' as const, slug: 'agents' },
      key: 'instruction:agents',
      instances: [
        {
          locationId: 'mango-instructions' as const,
          path: instancePath,
          modifiedAtMs: 1,
          format: 'markdown-plain' as const,
          valid: false as const,
          invalidReason: 'invalid-metadata' as const,
          contentHash: 'hash',
          sizeBytes: 1,
        },
      ],
      coverage: [],
      divergence: 'single' as const,
      whitespaceOnlyDivergence: false,
      contentGroups: [],
    };

    const client = {
      manifest: makeManifest('remote-c'),
      library: {
        scan: () => Promise.resolve({ entries: [], unreadableEntries: [] }),
        read: () =>
          Promise.resolve({ content: '# Agents', truncated: false, sizeBytes: 8, denied: false }),
        locations: () => Promise.resolve({ locations: [] }),
      },
    } as unknown as RuntimeClient;

    const content = await createEnvironmentLibraryService({
      resolveClient: () => Promise.resolve(client),
    }).readContent({ userId, environmentId: 'remote-c' }, resource, 'mango-instructions');

    expect(content?.content).toBe('# Agents');
  });

  it('reads locations through the shared probing-service cache', async () => {
    const client = {
      manifest: makeManifest('remote-d'),
      library: {
        scan: () => Promise.resolve({ entries: [], unreadableEntries: [] }),
        read: () => Promise.resolve({ content: '', truncated: false, sizeBytes: 0 }),
        locations: () => Promise.reject(new Error('should not call the runtime directly')),
      },
    } as unknown as RuntimeClient;
    const calls: unknown[] = [];
    const location = {
      id: 'mango-skills' as const,
      kind: 'skill' as const,
      scope: 'home' as const,
      path: '/tmp/remote-d/skills',
      access: 'read-write' as const,
      exists: true,
      readable: true,
      writable: true,
      targetIds: ['mangostudio' as const],
    };

    const service = createEnvironmentLibraryService({
      resolveClient: () => Promise.resolve(client),
      listLocationStatuses: (scope) => {
        calls.push(scope);
        return Promise.resolve([location]);
      },
    });

    const locations = await service.listLocations({
      userId: 'library-env-locations-user',
      environmentId: 'remote-d',
    });

    expect(locations).toEqual([location]);
    expect(calls).toEqual([{ userId: 'library-env-locations-user', environmentId: 'remote-d' }]);
  });

  it('forwards resetCache to the probing location cache', () => {
    const resetCalls: Array<string | undefined> = [];
    const service = createEnvironmentLibraryService({
      resetLocationCache: (environmentId) => {
        resetCalls.push(environmentId);
      },
    });

    service.resetCache('remote-d');
    service.resetCache();

    expect(resetCalls).toEqual(['remote-d', undefined]);
  });

  it('drops the shared location cache when a rescan is forced', async () => {
    const client = {
      manifest: makeManifest('remote-f'),
      library: {
        scan: () => Promise.resolve({ entries: [], unreadableEntries: [] }),
        read: () => Promise.resolve({ content: '', truncated: false, sizeBytes: 0 }),
      },
    } as unknown as RuntimeClient;
    const resetCalls: Array<string | undefined> = [];
    const service = createEnvironmentLibraryService({
      resolveClient: () => Promise.resolve(client),
      resetLocationCache: (environmentId) => {
        resetCalls.push(environmentId);
      },
    });
    const scope = { userId: 'library-force-rescan-user', environmentId: 'remote-f' };

    await service.discover(getDb(), scope);
    expect(resetCalls).toEqual([]);

    await service.discover(getDb(), scope, { force: true });
    expect(resetCalls).toEqual(['remote-f']);
  });

  it('scans through a caller-supplied client instead of resolving a new one', async () => {
    const scans: string[] = [];
    const makeClient = (label: string): RuntimeClient =>
      ({
        manifest: makeManifest('remote-g'),
        library: {
          scan: () => {
            scans.push(label);
            return Promise.resolve({ entries: [], unreadableEntries: [] });
          },
        },
      }) as unknown as RuntimeClient;
    const resolved = makeClient('resolved');
    const supplied = makeClient('supplied');
    const resolveCalls: string[] = [];
    const service = createEnvironmentLibraryService({
      resolveClient: () => {
        resolveCalls.push('resolved');
        return Promise.resolve(resolved);
      },
    });

    await service.discover(
      getDb(),
      { userId: 'library-supplied-client-user', environmentId: 'remote-g' },
      { force: true, client: supplied }
    );

    expect(scans).toEqual(['supplied']);
    expect(resolveCalls).toEqual([]);
  });

  it('resetLibraryCachesForEnvironments drops each environment once', () => {
    const resetCalls: string[] = [];
    resetLibraryCachesForEnvironments(
      [{ environmentId: 'a' }, { environmentId: 'a' }, { environmentId: 'b' }],
      {
        resetCache: (environmentId) => {
          if (environmentId) resetCalls.push(environmentId);
        },
      }
    );
    expect(resetCalls).toEqual(['a', 'b']);
  });
});
