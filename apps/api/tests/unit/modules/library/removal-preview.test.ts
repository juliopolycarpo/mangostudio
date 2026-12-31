import { describe, expect, it } from 'bun:test';

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import {
  CUSTOM_INSTRUCTION_LOCATION_ID,
  DIRECTORY_HASH_DOMAIN_VERSION,
  type LibraryInstance,
  type LibraryLocationId,
  type LibraryLocationStatus,
  type LibraryResource,
  type PropagationBlockedReason,
  type RemovalLocation,
  type RemovalPreviewEntry,
  type ResourceKind,
} from '@mangostudio/shared/library';
import type { RuntimeLibrarySharing } from '@mangostudio/shared/runtime-contract';

import { previewLibraryRemoval } from '../../../../src/modules/library/application/removal-preview';
import { makeGhLibraryInstance } from '../../../support/library-instance';
import { libraryLocationStatus } from '../../../support/library-location-status';

function resource(instances: LibraryInstance[], kind: ResourceKind = 'skill'): LibraryResource {
  return {
    ref: { kind, slug: 'gh' },
    key: `${kind}:gh`,
    instances,
    coverage: [],
    divergence: 'uniform',
    whitespaceOnlyDivergence: false,
    contentGroups: [],
  };
}

interface PreviewHarness {
  readonly resources?: LibraryResource[];
  readonly failedLocationIds?: readonly LibraryLocationId[];
  readonly statuses?: Partial<Record<LibraryLocationId, LibraryLocationStatus>>;
  readonly enabledLocationIds?: readonly LibraryLocationId[];
  readonly staleStagedRemovals?: { locationId: string; path: string; modifiedAtMs: number }[];
  /** Receives the locations searched for leftovers. */
  readonly searchedLocationIds?: LibraryLocationId[];
  /** Machines beyond Local, each with its own copies and location states. */
  readonly environments?: Record<
    string,
    {
      readonly resources?: LibraryResource[];
      readonly statuses?: Partial<Record<LibraryLocationId, LibraryLocationStatus>>;
      readonly blockedReason?: PropagationBlockedReason;
      readonly directoryHashDomain?: number;
    }
  >;
  readonly environmentIds?: string[];
  /** What every runtime reports about shared files; `null` for one that predates it. */
  readonly sharing?: Partial<RuntimeLibrarySharing> | null;
  readonly directoryHashDomain?: number;
}

function preview(
  resourceKeys: string[],
  locationIds: LibraryLocationId[],
  harness: PreviewHarness = {}
) {
  return previewLibraryRemoval(
    'user-1',
    {
      resourceKeys,
      locationIds,
      ...(harness.environmentIds && { environmentIds: harness.environmentIds }),
    },
    {
      snapshot: (_userId, environmentId) => {
        const machine =
          environmentId === LOCAL_ENVIRONMENT_ID
            ? {
                resources: harness.resources,
                statuses: harness.statuses,
                blockedReason: undefined,
                directoryHashDomain: harness.directoryHashDomain,
              }
            : (harness.environments?.[environmentId] ?? {});
        return Promise.resolve({
          environmentId,
          ...(machine.blockedReason && { blockedReason: machine.blockedReason }),
          resources: machine.resources ?? [],
          ...(environmentId === LOCAL_ENVIRONMENT_ID &&
            harness.failedLocationIds && {
              failedLocationIds: new Set(harness.failedLocationIds),
            }),
          statuses: new Map(
            locationIds.map(
              (id) => [id, machine.statuses?.[id] ?? libraryLocationStatus(id)] as const
            )
          ),
          directoryHashDomain: machine.directoryHashDomain ?? DIRECTORY_HASH_DOMAIN_VERSION,
          ...(harness.sharing !== null && {
            sharing: { copies: [], folders: [], unreadable: [], ...harness.sharing },
          }),
        });
      },
      enabledLocationIds: () => Promise.resolve(new Set(harness.enabledLocationIds ?? locationIds)),
      pathEnv: () => ({ homeDir: '/home/test', platform: 'linux', env: {} }),
      staleStagedRemovals: (_environmentId, locations) => {
        harness.searchedLocationIds?.push(...locations.map(({ id }) => id));
        return Promise.resolve(harness.staleStagedRemovals ?? []);
      },
    }
  );
}

function firstEntry(result: { entries: RemovalPreviewEntry[] }): RemovalPreviewEntry {
  const entry = result.entries[0];
  if (!entry) throw new Error('Preview returned no entries.');
  return entry;
}

function locationAt(entry: RemovalPreviewEntry, locationId: LibraryLocationId): RemovalLocation {
  const location = entry.locations.find((candidate) => candidate.locationId === locationId);
  if (!location) throw new Error(`No row for ${locationId}`);
  return location;
}

describe('previewLibraryRemoval classification', () => {
  it('classifies a readable copy in a writable location as removable', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
    });

    const row = locationAt(firstEntry(result), 'claude-skills');
    expect(row.operation).toBe('remove');
    expect(row.path).toBe('/home/test/claude-skills/gh');
    expect(row.contentHash).toBe('hash-a');
  });

  it('blocks a failed location while keeping a verified copy removable', async () => {
    const result = await preview(['skill:gh'], ['claude-skills', 'mango-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
      failedLocationIds: ['mango-skills'],
    });

    const entry = firstEntry(result);
    expect(locationAt(entry, 'mango-skills')).toMatchObject({
      operation: 'blocked',
      blockedReason: 'location-scan-failed',
    });
    expect(locationAt(entry, 'claude-skills').operation).toBe('remove');
  });

  it('shows a location with no copy rather than hiding it', async () => {
    const result = await preview(['skill:gh'], ['claude-skills', 'mango-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
    });

    const row = locationAt(firstEntry(result), 'mango-skills');
    expect(row.operation).toBe('absent');
    expect(row.path).toBeNull();
  });

  it('blocks removal from a read-only location', async () => {
    const result = await preview(['skill:gh'], ['cursor-skills-builtin'], {
      resources: [resource([makeGhLibraryInstance('cursor-skills-builtin', 'hash-a')])],
    });

    const row = locationAt(firstEntry(result), 'cursor-skills-builtin');
    expect(row.operation).toBe('blocked');
    expect(row.blockedReason).toBe('read-only-location');
  });

  it('blocks removal from an unwritable location', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
      statuses: { 'claude-skills': libraryLocationStatus('claude-skills', { writable: false }) },
    });

    expect(locationAt(firstEntry(result), 'claude-skills').blockedReason).toBe(
      'location-unwritable'
    );
  });

  it('blocks an instance the scanner could not read, never classifying it removable', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [
        resource([
          makeGhLibraryInstance('claude-skills', 'hash-a', {
            valid: false,
            invalidReason: 'unreadable',
          } as Partial<LibraryInstance>),
        ]),
      ],
    });

    const row = locationAt(firstEntry(result), 'claude-skills');
    expect(row.operation).toBe('blocked');
    expect(row.blockedReason).toBe('invalid-instance');
  });

  it('refuses the custom-instruction kind as a removal location', async () => {
    const failure = preview(['instruction:custom'], [CUSTOM_INSTRUCTION_LOCATION_ID], {
      resources: [],
    });

    await expect(failure).rejects.toMatchObject({
      status: 422,
      message: `Unknown library location: "${CUSTOM_INSTRUCTION_LOCATION_ID}".`,
    });
  });

  it('offers only locations that store the resource kind', async () => {
    const result = await preview(['skill:gh'], ['claude-skills', 'claude-agents'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
    });

    expect(firstEntry(result).locations.map((row) => row.locationId)).toEqual(['claude-skills']);
  });

  // Regression: a disabled location used to fail the whole preview with a 422,
  // hiding the plan for every other location in the request.
  it('blocks a disabled location while the enabled one still previews', async () => {
    const result = await preview(['skill:gh'], ['claude-skills', 'mango-skills'], {
      resources: [resource([makeGhLibraryInstance('mango-skills', 'hash-a')])],
      enabledLocationIds: ['mango-skills'],
    });

    const entry = firstEntry(result);
    expect(locationAt(entry, 'claude-skills')).toMatchObject({
      operation: 'blocked',
      blockedReason: 'location-disabled',
      eliminatesContentGroup: false,
    });
    expect(locationAt(entry, 'mango-skills').operation).toBe('remove');
  });

  it('blocks a disabled location that lists a copy, never offering it for removal', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
      enabledLocationIds: [],
    });

    expect(locationAt(firstEntry(result), 'claude-skills')).toMatchObject({
      operation: 'blocked',
      blockedReason: 'location-disabled',
    });
  });

  it('keeps a permanent reason ahead of a disabled location', async () => {
    // Switching a read-only vendor location on would not make it removable.
    const result = await preview(['skill:gh'], ['cursor-skills-builtin'], {
      resources: [resource([makeGhLibraryInstance('cursor-skills-builtin', 'hash-a')])],
      enabledLocationIds: [],
    });

    expect(locationAt(firstEntry(result), 'cursor-skills-builtin').blockedReason).toBe(
      'read-only-location'
    );
  });

  it('keeps a machine-level reason ahead of a disabled location', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      enabledLocationIds: [],
      // The offline machine still lists a copy, so the resource is observed.
      environments: {
        'remote-1': {
          resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
          blockedReason: 'environment-offline',
        },
      },
      environmentIds: ['remote-1'],
    });

    expect(locationAt(firstEntry(result), 'claude-skills').blockedReason).toBe(
      'environment-offline'
    );
  });

  it('does not report a last copy while a disabled location is the only one holding it', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
      enabledLocationIds: [],
    });

    expect(firstEntry(result).wouldRemoveLastCopy).toBe(false);
  });
});

describe('previewLibraryRemoval last-copy detection', () => {
  it('reports the last copy when every location holding one is on offer', async () => {
    const result = await preview(['skill:gh'], ['claude-skills', 'mango-skills'], {
      resources: [
        resource([
          makeGhLibraryInstance('claude-skills', 'hash-a'),
          makeGhLibraryInstance('mango-skills', 'hash-a'),
        ]),
      ],
    });

    expect(firstEntry(result).wouldRemoveLastCopy).toBe(true);
  });

  it('does not report a last copy while one location is left out', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [
        resource([
          makeGhLibraryInstance('claude-skills', 'hash-a'),
          makeGhLibraryInstance('mango-skills', 'hash-a'),
        ]),
      ],
    });

    const entry = firstEntry(result);
    expect(entry.wouldRemoveLastCopy).toBe(false);
    // The guard is decided against every copy, including ones not on offer.
    expect(entry.instancePlacements).toEqual([
      { environmentId: 'local', locationId: 'claude-skills' },
      { environmentId: 'local', locationId: 'mango-skills' },
    ]);
  });

  it('does not report a last copy when a blocked instance survives', async () => {
    const result = await preview(['skill:gh'], ['claude-skills', 'cursor-skills-builtin'], {
      resources: [
        resource([
          makeGhLibraryInstance('claude-skills', 'hash-a'),
          makeGhLibraryInstance('cursor-skills-builtin', 'hash-a'),
        ]),
      ],
    });

    expect(firstEntry(result).wouldRemoveLastCopy).toBe(false);
  });

  it('reports no last copy when nothing on offer can be removed', async () => {
    const result = await preview(['skill:gh'], ['cursor-skills-builtin'], {
      resources: [resource([makeGhLibraryInstance('cursor-skills-builtin', 'hash-a')])],
    });

    expect(firstEntry(result).wouldRemoveLastCopy).toBe(false);
  });
});

describe('previewLibraryRemoval content groups', () => {
  it('marks a removal that would take the only copy of its version', async () => {
    const result = await preview(['skill:gh'], ['claude-skills', 'mango-skills'], {
      resources: [
        resource([
          makeGhLibraryInstance('claude-skills', 'hash-a'),
          makeGhLibraryInstance('mango-skills', 'hash-b'),
        ]),
      ],
    });

    const entry = firstEntry(result);
    expect(locationAt(entry, 'claude-skills').eliminatesContentGroup).toBe(true);
    expect(locationAt(entry, 'mango-skills').eliminatesContentGroup).toBe(true);
  });

  it('does not mark a removal whose version survives elsewhere', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [
        resource([
          makeGhLibraryInstance('claude-skills', 'hash-a'),
          makeGhLibraryInstance('mango-skills', 'hash-a'),
        ]),
      ],
    });

    expect(locationAt(firstEntry(result), 'claude-skills').eliminatesContentGroup).toBe(false);
  });
});

describe('previewLibraryRemoval tokens', () => {
  it('binds the token to the observation, so an edited copy mints a different one', async () => {
    const before = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
    });
    const after = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-b')])],
    });

    expect(after.previewToken).not.toBe(before.previewToken);
    expect(after.stateHash).not.toBe(before.stateHash);
  });

  it('surfaces temp trees an interrupted removal left behind', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
      staleStagedRemovals: [
        {
          locationId: 'claude-skills',
          path: '/home/test/claude-skills/.gh.abc.removing',
          modifiedAtMs: 5,
        },
      ],
    });

    expect(result.staleStagedRemovals).toHaveLength(1);
  });

  it('does not search a folder that did not answer the scan', async () => {
    const searchedLocationIds: LibraryLocationId[] = [];
    await preview(['skill:gh'], ['agents-skills', 'claude-skills'], {
      resources: [resource([makeGhLibraryInstance('agents-skills', 'hash-a')])],
      statuses: {
        'claude-skills': libraryLocationStatus('claude-skills', {
          readable: false,
          writable: false,
        }),
      },
      searchedLocationIds,
    });

    expect(searchedLocationIds).toEqual(['agents-skills']);
  });
});

/*
  Removal across machines. The last-copy guard is why this matters more here
  than anywhere else: a copy surviving on another box is a surviving copy, and
  getting that wrong either nags about a resource that is not disappearing or —
  far worse — stays silent about one that is.
*/
describe('previewLibraryRemoval across machines', () => {
  it('offers each machine its own copies', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: {
        'wsl-ubuntu': { resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])] },
      },
    });

    const entry = firstEntry(result);
    expect(entry.locations.map((row) => `${row.environmentId}/${row.locationId}`)).toEqual([
      'local/claude-skills',
      'wsl-ubuntu/claude-skills',
    ]);
    expect(entry.instancePlacements).toEqual([
      { environmentId: 'local', locationId: 'claude-skills' },
      { environmentId: 'wsl-ubuntu', locationId: 'claude-skills' },
    ]);
  });

  it('does not call it a last copy while another machine still holds one', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: {
        // Present on the second machine, but that machine's location was never
        // offered for removal — so removing everything on screen leaves a copy.
        'wsl-ubuntu': {
          resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
          blockedReason: 'environment-readonly',
        },
      },
    });

    expect(firstEntry(result).wouldRemoveLastCopy).toBe(false);
  });

  it('calls it a last copy only when every machine in scope would lose it', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: {
        'wsl-ubuntu': { resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])] },
      },
    });

    expect(firstEntry(result).wouldRemoveLastCopy).toBe(true);
  });

  it('blocks copies on a machine it could not reach, and treats them as unknown', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
      environmentIds: ['local', 'ssh-box'],
      environments: {
        'ssh-box': {
          // An unreachable machine reports nothing, so its copies cannot be
          // counted as survivors — see readEnvironmentSnapshot's offline branches.
          resources: [],
          blockedReason: 'environment-offline',
        },
      },
    });

    const entry = firstEntry(result);
    const offline = entry.locations.find((row) => row.environmentId === 'ssh-box');
    expect(offline?.operation).toBe('blocked');
    expect(offline?.blockedReason).toBe('environment-offline');
    // Nothing is known about that machine's copies, so the guard errs toward
    // asking: removing the reachable copy may well be removing the last one.
    expect(entry.wouldRemoveLastCopy).toBe(true);
  });

  it('reports two machines holding different bytes as divergent', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: {
        'wsl-ubuntu': { resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-b')])] },
      },
    });

    expect(firstEntry(result).divergence).toBe('divergent');
    // Neither copy is the last of its own version's group once both are marked,
    // and each row says which of the two the user is doing.
    expect(firstEntry(result).locations.every((row) => row.eliminatesContentGroup)).toBe(true);
  });

  it('does not report mixed directory-hash domains as divergent', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
      directoryHashDomain: 2,
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: {
        'wsl-ubuntu': {
          resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-b')])],
          directoryHashDomain: 1,
        },
      },
    });

    expect(firstEntry(result).divergence).toBe('incomparable');
    expect(firstEntry(result).locations.every((row) => row.eliminatesContentGroup)).toBe(false);
  });

  it('still compares file-backed kinds across mixed directory-hash domains', async () => {
    const result = await preview(['instruction:gh'], ['claude-instructions'], {
      resources: [
        resource([makeGhLibraryInstance('claude-instructions', 'hash-a')], 'instruction'),
      ],
      directoryHashDomain: 2,
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: {
        'wsl-ubuntu': {
          resources: [
            resource([makeGhLibraryInstance('claude-instructions', 'hash-b')], 'instruction'),
          ],
          directoryHashDomain: 1,
        },
      },
    });

    expect(firstEntry(result).divergence).toBe('divergent');
    expect(firstEntry(result).locations.every((row) => row.eliminatesContentGroup)).toBe(true);
  });

  it('names the machine a stale staged directory was left on', async () => {
    const result = await preview(['skill:gh'], ['claude-skills'], {
      resources: [resource([makeGhLibraryInstance('claude-skills', 'hash-a')])],
      environmentIds: ['local'],
      staleStagedRemovals: [
        {
          locationId: 'claude-skills',
          path: '/home/test/.claude/skills/.gh.abc.removing',
          modifiedAtMs: 1,
        },
      ],
    });

    expect(result.staleStagedRemovals[0]?.environmentId).toBe('local');
  });
});

describe('previewLibraryRemoval with copies that are one file', () => {
  const agents = { locationId: 'agents-skills', slug: 'gh' } as const;
  const claude = { locationId: 'claude-skills', slug: 'gh' } as const;
  const both: LibraryLocationId[] = ['agents-skills', 'claude-skills'];
  /** `~/.claude/skills/gh -> ../../.agents/skills/gh`: the scan calls the link invalid. */
  const linkedSkill: PreviewHarness = {
    resources: [
      resource([
        makeGhLibraryInstance('agents-skills', 'a'),
        makeGhLibraryInstance('claude-skills', 'a', {
          valid: false,
          invalidReason: 'path-escape',
          contentHash: undefined,
        } as Partial<LibraryInstance>),
      ]),
    ],
    sharing: {
      copies: [
        { ...agents, link: false, removes: [claude], changes: [claude] },
        { ...claude, link: true, removes: [], changes: [agents] },
      ],
    },
  };
  const summary = (entry: RemovalPreviewEntry) =>
    entry.locations.map(({ locationId, blockedReason, operation, removesWith }) => [
      locationId,
      blockedReason ?? operation,
      removesWith?.map((copy) => copy.locationId),
    ]);

  it('offers a link on its own, and its target with the link', async () => {
    const entry = firstEntry(await preview(['skill:gh'], both, linkedSkill));

    expect(summary(entry)).toEqual([
      ['agents-skills', 'remove', ['claude-skills']],
      ['claude-skills', 'remove', undefined],
    ]);
    expect(entry.wouldRemoveLastCopy).toBe(true);
  });

  it('names the location that blocks a file it links to while switched off', async () => {
    const entry = firstEntry(
      await preview(['skill:gh'], both, { ...linkedSkill, enabledLocationIds: ['agents-skills'] })
    );

    expect(locationAt(entry, 'agents-skills')).toMatchObject({
      blockedReason: 'shared-copy',
      removesWith: [
        {
          resourceKey: 'skill:gh',
          locationId: 'claude-skills',
          path: '/home/test/claude-skills',
        },
      ],
    });
  });

  it('says that a resource outside the request uses the file', async () => {
    const neighbour = { locationId: 'agents-skills', slug: 'gh-old' } as const;
    const both = ['skill:gh', 'skill:gh-old'];
    const harness: PreviewHarness = {
      resources: [
        resource([makeGhLibraryInstance('agents-skills', 'a')]),
        {
          ...resource([makeGhLibraryInstance('agents-skills', 'a')]),
          key: 'skill:gh-old',
          ref: { kind: 'skill', slug: 'gh-old' },
        },
      ],
      sharing: {
        copies: [
          { ...agents, link: false, removes: [neighbour], changes: [neighbour] },
          { ...neighbour, link: true, removes: [], changes: [agents] },
        ],
      },
    };
    const alone = firstEntry(await preview(['skill:gh'], ['agents-skills'], harness));
    const together = await preview(both, ['agents-skills'], harness);

    expect(locationAt(alone, 'agents-skills')).toMatchObject({
      blockedReason: 'shared-resource',
      removesWith: [{ resourceKey: 'skill:gh-old' }],
    });
    expect(
      together.entries.map((entry) => locationAt(entry, 'agents-skills').operation),
      'selecting both resources is the way forward'
    ).toEqual(['remove', 'remove']);
  });

  it('blocks a copy while a location of its own kind cannot be read, and names the path', async () => {
    const withUnreadable = async (locationId: LibraryLocationId) =>
      locationAt(
        firstEntry(
          await preview(['skill:gh'], ['agents-skills', 'codex-skills'], {
            resources: [resource([makeGhLibraryInstance('agents-skills', 'a')])],
            sharing: { unreadable: [locationId] },
          })
        ),
        'agents-skills'
      );

    const blocked = await withUnreadable('codex-skills');
    expect(blocked).toMatchObject({
      blockedReason: 'location-unreadable',
      reasonPaths: ['/home/test/codex-skills'],
    });
    expect(blocked.removesWith, 'nobody knows that it uses this file').toBeUndefined();
    expect((await withUnreadable('cursor-rules')).operation).toBe('remove');
  });

  it('offers nothing on a machine whose runtime does not say which files are shared', async () => {
    const entry = firstEntry(await preview(['skill:gh'], both, { ...linkedSkill, sharing: null }));

    expect(summary(entry).map(([, reason]) => reason)).toEqual([
      'runtime-outdated',
      'runtime-outdated',
    ]);
  });
});
