import { describe, expect, it } from 'bun:test';

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import {
  type AdapterStrategy,
  CUSTOM_INSTRUCTION_LOCATION_ID,
  directoryHashDomainVersion,
  type LibraryInstance,
  type LibraryLocationId,
  type LibraryLocationStatus,
  type LibraryResource,
  type PropagationBlockedReason,
  type PropagationDestination,
  type PropagationPreviewEntry,
  type ResourceFormat,
  type ResourceKind,
} from '@mangostudio/shared/library';
import { getLibraryLocation } from '@mangostudio/shared/library/host';
import type { RuntimeLibrarySharing } from '@mangostudio/shared/runtime-contract';

import type { AdapterCatalog } from '../../../../src/modules/library/application/adapters/registry';
import type { AcknowledgedKeysOptions } from '../../../../src/modules/library/application/conflict-resolution';
import {
  type EnvironmentSnapshot,
  previewLibraryPropagation,
} from '../../../../src/modules/library/application/propagation-preview';
import { LibraryRequestError } from '../../../../src/modules/library/domain/library-request-error';

function instance(
  locationId: LibraryLocationId,
  contentHash: string,
  overrides: Partial<LibraryInstance> = {}
): LibraryInstance {
  return {
    locationId,
    path: `/home/test/${locationId}/gh`,
    modifiedAtMs: 1,
    format: getLibraryLocation(locationId)?.format ?? 'markdown-frontmatter',
    valid: true,
    contentHash,
    sizeBytes: 12,
    ...overrides,
  } as LibraryInstance;
}

function resource(
  key: string,
  kind: ResourceKind,
  slug: string,
  instances: LibraryInstance[]
): LibraryResource {
  return {
    ref: { kind, slug },
    key,
    instances,
    coverage: [],
    divergence: 'uniform',
    whitespaceOnlyDivergence: false,
    contentGroups: [],
  };
}

function status(
  id: LibraryLocationId,
  overrides: Partial<LibraryLocationStatus> = {}
): LibraryLocationStatus {
  const location = getLibraryLocation(id);
  if (!location) throw new Error(`Unknown test location: ${id}`);
  return {
    id,
    kind: location.kind,
    scope: location.scope,
    path: `/home/test/${id}`,
    access: location.access,
    exists: true,
    readable: true,
    writable: location.access === 'read-write',
    targetIds: [...location.readBy],
    ...overrides,
  };
}

interface PreviewHarness {
  readonly resources?: LibraryResource[];
  readonly failedLocationIds?: readonly LibraryLocationId[];
  readonly statuses?: Partial<Record<LibraryLocationId, LibraryLocationStatus>>;
  readonly adapters?: AdapterCatalog;
  readonly acknowledged?: string[];
  /** Observes what the preview hands the acknowledgement lookup. */
  readonly onAcknowledgedKeys?: (
    resources: readonly LibraryResource[],
    options: AcknowledgedKeysOptions | undefined
  ) => void;
  readonly onDiscover?: (kinds: readonly ResourceKind[]) => void;
  /** Defaults to "every requested location is enabled" so cases opt in explicitly. */
  readonly enabledLocationIds?: readonly LibraryLocationId[];
  /** Machines beyond Local, each with its own resources and location states. */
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
  /** Directory-hash domain of the Local snapshot. Defaults to this build's domain. */
  readonly directoryHashDomain?: number;
}

function snapshotFor(
  environmentId: string,
  harness: PreviewHarness,
  targetLocationIds: LibraryLocationId[]
): EnvironmentSnapshot {
  const machine =
    environmentId === LOCAL_ENVIRONMENT_ID
      ? {
          resources: harness.resources,
          statuses: harness.statuses,
          blockedReason: undefined,
          directoryHashDomain: harness.directoryHashDomain,
        }
      : (harness.environments?.[environmentId] ?? {});
  return {
    environmentId,
    ...(machine.blockedReason && { blockedReason: machine.blockedReason }),
    resources: machine.resources ?? [],
    ...(environmentId === LOCAL_ENVIRONMENT_ID &&
      harness.failedLocationIds && {
        failedLocationIds: new Set(harness.failedLocationIds),
      }),
    statuses: new Map(
      targetLocationIds.map((id) => [id, machine.statuses?.[id] ?? status(id)] as const)
    ),
    directoryHashDomain: machine.directoryHashDomain ?? directoryHashDomainVersion(),
    ...(harness.sharing !== null && {
      sharing: { copies: [], folders: [], unreadable: [], ...harness.sharing },
    }),
  };
}

function preview(
  resourceKeys: string[],
  targetLocationIds: LibraryLocationId[],
  harness: PreviewHarness = {}
) {
  return previewLibraryPropagation(
    'user-1',
    {
      resourceKeys,
      targetLocationIds,
      ...(harness.environmentIds && { environmentIds: harness.environmentIds }),
    },
    {
      snapshot: (_userId, environmentId, kinds) => {
        if (environmentId === LOCAL_ENVIRONMENT_ID) harness.onDiscover?.(kinds);
        return Promise.resolve(snapshotFor(environmentId, harness, targetLocationIds));
      },
      acknowledgedKeys: (_userId, resources, options) => {
        harness.onAcknowledgedKeys?.(resources, options);
        return Promise.resolve(new Set(harness.acknowledged ?? []));
      },
      enabledLocationIds: () =>
        Promise.resolve(new Set(harness.enabledLocationIds ?? targetLocationIds)),
      agentAvailable: () => Promise.resolve(false),
      ...(harness.adapters && { adapters: harness.adapters }),
    }
  );
}

function destinationAt(
  entry: PropagationPreviewEntry,
  locationId: LibraryLocationId
): PropagationDestination {
  const destination = entry.destinations.find((candidate) => candidate.locationId === locationId);
  if (!destination) throw new Error(`No destination for ${locationId}`);
  return destination;
}

function firstEntry(result: { entries: PropagationPreviewEntry[] }): PropagationPreviewEntry {
  const entry = result.entries[0];
  if (!entry) throw new Error('Preview returned no entries.');
  return entry;
}

const ghSkill = resource('skill:gh', 'skill', 'gh', [
  instance('mango-skills', 'hash-a'),
  instance('claude-skills', 'hash-b'),
]);

describe('previewLibraryPropagation — operation classification', () => {
  it('classifies create, overwrite, and noop against real destination hashes', async () => {
    const result = await preview(['skill:gh'], ['mango-skills', 'claude-skills', 'agents-skills'], {
      resources: [
        resource('skill:gh', 'skill', 'gh', [
          instance('mango-skills', 'hash-a'),
          instance('claude-skills', 'hash-b'),
        ]),
      ],
    });

    const entry = firstEntry(result);
    const operationsFor = (id: LibraryLocationId) =>
      Object.fromEntries(
        destinationAt(entry, id).outcomes.map((outcome) => [
          outcome.winnerContentHash,
          outcome.operation,
        ])
      );

    expect(operationsFor('mango-skills')).toEqual({ 'hash-a': 'noop', 'hash-b': 'overwrite' });
    expect(operationsFor('claude-skills')).toEqual({ 'hash-a': 'overwrite', 'hash-b': 'noop' });
    expect(operationsFor('agents-skills')).toEqual({ 'hash-a': 'create', 'hash-b': 'create' });
  });

  it('reports every candidate winner instead of picking one', async () => {
    const entry = firstEntry(
      await preview(['skill:gh'], ['agents-skills'], { resources: [ghSkill] })
    );

    expect(entry.requiresWinnerSelection).toBe(true);
    expect(entry.sourceGroups.map((group) => group.contentHash).sort()).toEqual([
      'hash-a',
      'hash-b',
    ]);
    expect(destinationAt(entry, 'agents-skills').outcomes).toHaveLength(2);
  });

  it('does not require a winner when every readable copy agrees', async () => {
    const entry = firstEntry(
      await preview(['skill:gh'], ['agents-skills'], {
        resources: [
          resource('skill:gh', 'skill', 'gh', [
            instance('mango-skills', 'same'),
            instance('claude-skills', 'same'),
          ]),
        ],
      })
    );

    expect(entry.requiresWinnerSelection).toBe(false);
    expect(entry.sourceGroups).toHaveLength(1);
    expect(entry.sourceGroups[0]).toMatchObject({
      instanceCount: 2,
      placements: [
        { environmentId: 'local', locationId: 'claude-skills' },
        { environmentId: 'local', locationId: 'mango-skills' },
      ],
      contentLocationId: 'claude-skills',
      sizeBytes: 12,
    });
  });

  it('reports the newest modification time and format per candidate winner', async () => {
    const entry = firstEntry(
      await preview(['skill:gh'], ['agents-skills'], {
        resources: [
          resource('skill:gh', 'skill', 'gh', [
            instance('mango-skills', 'same', { modifiedAtMs: 10 }),
            instance('claude-skills', 'same', { modifiedAtMs: 4_000 }),
          ]),
        ],
      })
    );

    expect(entry.sourceGroups[0]?.newestModifiedAtMs).toBe(4_000);
    expect(entry.sourceGroups[0]?.formats).toEqual(['markdown-frontmatter']);
  });

  it('scans only the kinds the request needs', async () => {
    const kinds: ResourceKind[][] = [];
    await preview(['skill:gh'], ['agents-skills'], {
      resources: [ghSkill],
      onDiscover: (requested) => kinds.push([...requested]),
    });

    expect(kinds).toEqual([['skill']]);
  });
});

describe('previewLibraryPropagation — blocked destinations', () => {
  it('blocks a writable destination whose scan failed while keeping other destinations usable', async () => {
    const result = await preview(['skill:gh'], ['claude-skills', 'agents-skills'], {
      resources: [resource('skill:gh', 'skill', 'gh', [instance('mango-skills', 'hash-a')])],
      failedLocationIds: ['claude-skills'],
    });

    const entry = firstEntry(result);
    expect(destinationAt(entry, 'claude-skills')).toMatchObject({
      blockedReason: 'location-scan-failed',
      outcomes: [],
    });
    expect(destinationAt(entry, 'agents-skills').outcomes[0]?.operation).toBe('create');
  });

  const blockedReasonFor = async (
    locationId: LibraryLocationId,
    harness: PreviewHarness
  ): Promise<string | undefined> => {
    const entry = firstEntry(await preview(['skill:gh'], [locationId], harness));
    return destinationAt(entry, locationId).blockedReason;
  };

  it('blocks a read-only vendor location', async () => {
    expect(await blockedReasonFor('cursor-skills-builtin', { resources: [ghSkill] })).toBe(
      'read-only-location'
    );
  });

  it('blocks a location unsupported on this platform', async () => {
    expect(
      await blockedReasonFor('cursor-skills', {
        resources: [ghSkill],
        statuses: { 'cursor-skills': status('cursor-skills', { path: null, exists: false }) },
      })
    ).toBe('unsupported-location');
  });

  it('blocks a destination whose nearest existing ancestor is not writable', async () => {
    expect(
      await blockedReasonFor('cursor-skills', {
        resources: [ghSkill],
        statuses: { 'cursor-skills': status('cursor-skills', { writable: false }) },
      })
    ).toBe('location-unwritable');
  });

  it('blocks rather than overwriting a destination the scanner could not read', async () => {
    expect(
      await blockedReasonFor('claude-skills', {
        resources: [
          resource('skill:gh', 'skill', 'gh', [
            instance('mango-skills', 'hash-a'),
            {
              locationId: 'claude-skills',
              path: '/home/test/claude-skills/gh',
              modifiedAtMs: 1,
              format: 'markdown-frontmatter',
              valid: false,
              invalidReason: 'unreadable',
            },
          ]),
        ],
      })
    ).toBe('invalid-destination');
  });

  it('blocks when no copy of the resource could be hashed', async () => {
    expect(
      await blockedReasonFor('claude-skills', {
        resources: [
          resource('skill:gh', 'skill', 'gh', [
            {
              locationId: 'mango-skills',
              path: '/home/test/mango-skills/gh',
              modifiedAtMs: 1,
              format: 'markdown-frontmatter',
              valid: false,
              invalidReason: 'missing-entrypoint',
            },
          ]),
        ],
      })
    ).toBe('no-source-content');
  });

  it('blocks a single-file destination that stores a different named resource', async () => {
    const entry = firstEntry(
      await preview(['instruction:project'], ['claude-instructions'], {
        resources: [
          resource('instruction:project', 'instruction', 'project', [
            instance('cursor-rules', 'hash-a'),
          ]),
        ],
      })
    );

    expect(destinationAt(entry, 'claude-instructions').blockedReason).toBe('slug-mismatch');
  });

  it('reports a disabled target as a blocked destination while the enabled one still plans', async () => {
    // Regression: a disabled target used to fail the whole preview with a 422.
    const entry = firstEntry(
      await preview(['skill:gh'], ['agents-skills', 'cursor-skills'], {
        resources: [resource('skill:gh', 'skill', 'gh', [instance('mango-skills', 'hash-a')])],
        enabledLocationIds: ['agents-skills'],
      })
    );

    expect(destinationAt(entry, 'cursor-skills')).toMatchObject({
      blockedReason: 'location-disabled',
      outcomes: [],
    });
    expect(destinationAt(entry, 'agents-skills').blockedReason).toBeUndefined();
    expect(destinationAt(entry, 'agents-skills').outcomes[0]?.operation).toBe('create');
  });

  it('reports a disabled location the user cannot fix by enabling it under its own reason', async () => {
    // Switching a read-only vendor location on would not make it writable, so
    // the permanent reason wins over `location-disabled`.
    const entry = firstEntry(
      await preview(['skill:gh'], ['cursor-skills-builtin'], {
        resources: [ghSkill],
        enabledLocationIds: [],
      })
    );

    expect(destinationAt(entry, 'cursor-skills-builtin').blockedReason).toBe('read-only-location');
  });

  it('keeps a machine-level reason ahead of a disabled location', async () => {
    const entry = firstEntry(
      await preview(['skill:gh'], ['cursor-skills'], {
        enabledLocationIds: [],
        // The offline machine still lists a copy, so the resource is observed.
        environments: {
          'remote-1': { resources: [ghSkill], blockedReason: 'environment-offline' },
        },
        environmentIds: ['remote-1'],
      })
    );

    expect(destinationAt(entry, 'cursor-skills').blockedReason).toBe('environment-offline');
  });

  it('leaves a blocked destination with no outcomes to act on', async () => {
    const entry = firstEntry(
      await preview(['skill:gh'], ['cursor-skills-builtin'], { resources: [ghSkill] })
    );

    expect(destinationAt(entry, 'cursor-skills-builtin').outcomes).toEqual([]);
  });

  it('offers only destinations that store the same resource kind', async () => {
    const entry = firstEntry(
      await preview(['skill:gh'], ['claude-skills', 'claude-agents'], { resources: [ghSkill] })
    );

    expect(entry.destinations.map((destination) => destination.locationId)).toEqual([
      'claude-skills',
    ]);
  });
});

describe('previewLibraryPropagation — format adaptation', () => {
  const mdcAdapters: AdapterCatalog = {
    strategiesFor: ({ from, to }): AdapterStrategy[] => {
      if (from === to) return ['verbatim'];
      return from === 'markdown-plain' && to === 'mdc' ? ['agent', 'mechanical'] : [];
    },
  };

  const globalInstruction = (extra: LibraryInstance[] = []) =>
    resource('instruction:global', 'instruction', 'global', [
      instance('claude-instructions', 'hash-a', { format: 'markdown-plain' as ResourceFormat }),
      ...extra,
    ]);

  it('classifies a format change as adapt-create and recommends the most faithful strategy', async () => {
    const entry = firstEntry(
      await preview(['instruction:global'], ['cursor-rules'], {
        resources: [globalInstruction()],
        adapters: mdcAdapters,
      })
    );

    const [outcome] = destinationAt(entry, 'cursor-rules').outcomes;
    expect(outcome?.operation).toBe('adapt-create');
    expect(outcome?.adaptation).toEqual({
      fromFormat: 'markdown-plain',
      toFormat: 'mdc',
      availableStrategies: ['mechanical', 'agent'],
      recommendedStrategy: 'mechanical',
    });
  });

  it('classifies a format change over existing content as adapt-overwrite', async () => {
    const entry = firstEntry(
      await preview(['instruction:global'], ['cursor-rules'], {
        resources: [
          globalInstruction([
            instance('cursor-rules', 'hash-b', { format: 'mdc' as ResourceFormat }),
          ]),
        ],
        adapters: mdcAdapters,
      })
    );

    const outcomes = destinationAt(entry, 'cursor-rules').outcomes;
    expect(outcomes.find((outcome) => outcome.winnerContentHash === 'hash-a')?.operation).toBe(
      'adapt-overwrite'
    );
    // The winner already stored as `mdc` needs no conversion at all.
    expect(outcomes.find((outcome) => outcome.winnerContentHash === 'hash-b')?.operation).toBe(
      'noop'
    );
  });

  it('blocks a format change no adapter can perform', async () => {
    const entry = firstEntry(
      await preview(['instruction:global'], ['cursor-rules'], {
        resources: [globalInstruction()],
        adapters: { strategiesFor: () => [] },
      })
    );

    const [outcome] = destinationAt(entry, 'cursor-rules').outcomes;
    expect(outcome?.operation).toBe('blocked');
    expect(outcome?.blockedReason).toBe('no-adapter-strategy');
    expect(outcome?.adaptation?.availableStrategies).toEqual([]);
  });
});

describe('previewLibraryPropagation — staleness binding', () => {
  const previewGh = (instances: LibraryInstance[], statuses?: PreviewHarness['statuses']) =>
    preview(['skill:gh'], ['claude-skills'], {
      resources: [resource('skill:gh', 'skill', 'gh', instances)],
      ...(statuses && { statuses }),
    });

  it('produces a stable token and hash for unchanged state', async () => {
    const first = await previewGh([instance('mango-skills', 'hash-a')]);
    const second = await previewGh([instance('mango-skills', 'hash-a')]);

    expect(second.stateHash).toBe(first.stateHash);
    expect(second.previewToken).toBe(first.previewToken);
  });

  it('changes the state hash when a source file changes', async () => {
    const before = await previewGh([instance('mango-skills', 'hash-a')]);
    const after = await previewGh([instance('mango-skills', 'hash-z')]);

    expect(after.stateHash).not.toBe(before.stateHash);
  });

  it('changes the state hash when the destination changes', async () => {
    const before = await previewGh([instance('mango-skills', 'hash-a')]);
    const after = await previewGh([
      instance('mango-skills', 'hash-a'),
      instance('claude-skills', 'hash-c'),
    ]);

    expect(after.stateHash).not.toBe(before.stateHash);
  });

  it('changes the state hash when a destination stops being writable', async () => {
    const before = await previewGh([instance('mango-skills', 'hash-a')]);
    const after = await previewGh([instance('mango-skills', 'hash-a')], {
      'claude-skills': status('claude-skills', { writable: false }),
    });

    expect(after.stateHash).not.toBe(before.stateHash);
  });

  it('binds the token to the requested destinations, not just to disk state', async () => {
    const narrow = await preview(['skill:gh'], ['claude-skills'], { resources: [ghSkill] });
    const wide = await preview(['skill:gh'], ['claude-skills', 'agents-skills'], {
      resources: [ghSkill],
    });

    expect(wide.previewToken).not.toBe(narrow.previewToken);
  });
});

describe('previewLibraryPropagation — request validation', () => {
  it('rejects a malformed resource key', async () => {
    const failure = preview(['not-a-key'], ['claude-skills'], { resources: [ghSkill] });
    await expect(failure).rejects.toBeInstanceOf(LibraryRequestError);
    await expect(failure).rejects.toMatchObject({ status: 422 });
  });

  it('rejects an unknown location id', async () => {
    const failure = preview(['skill:gh'], ['not-a-location' as LibraryLocationId], {
      resources: [ghSkill],
    });
    await expect(failure).rejects.toMatchObject({ status: 422 });
  });

  it('refuses the custom-instruction kind as a write destination', async () => {
    const failure = preview(['instruction:custom'], [CUSTOM_INSTRUCTION_LOCATION_ID], {
      resources: [],
    });
    await expect(failure).rejects.toMatchObject({
      status: 422,
      message: `Unknown library location: "${CUSTOM_INSTRUCTION_LOCATION_ID}".`,
    });
  });

  it('reports a resource that the rescan did not find', async () => {
    const failure = preview(['skill:missing'], ['claude-skills'], { resources: [ghSkill] });
    await expect(failure).rejects.toMatchObject({ status: 404 });
  });

  it('deduplicates repeated keys and locations', async () => {
    const result = await preview(['skill:gh', 'skill:gh'], ['claude-skills', 'claude-skills'], {
      resources: [ghSkill],
    });

    expect(result.entries).toHaveLength(1);
    expect(firstEntry(result).destinations).toHaveLength(1);
  });
});

/*
  Propagation across machines. Divergence between two boxes reads exactly like
  divergence between two directories — no canonical copy, the user picks the
  winner — and a machine that cannot answer is still part of the answer, because
  a picker that omits a machine looks like one that does not have it.
*/
describe('previewLibraryPropagation across machines', () => {
  const ghOnLocal = resource('skill:gh', 'skill', 'gh', [instance('mango-skills', 'hash-local')]);
  const ghOnRemote = resource('skill:gh', 'skill', 'gh', [instance('mango-skills', 'hash-remote')]);

  it('offers every machine as a destination for the same location', async () => {
    const result = await preview(['skill:gh'], ['mango-skills', 'claude-skills'], {
      resources: [ghOnLocal],
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: { 'wsl-ubuntu': { resources: [] } },
    });

    const destinations = result.entries[0].destinations.map(
      (destination) => `${destination.environmentId}/${destination.locationId}`
    );
    expect(destinations).toEqual([
      'local/mango-skills',
      'local/claude-skills',
      'wsl-ubuntu/mango-skills',
      'wsl-ubuntu/claude-skills',
    ]);
  });

  it('treats two machines holding different bytes as a divergence to settle', async () => {
    const result = await preview(['skill:gh'], ['mango-skills'], {
      resources: [ghOnLocal],
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: { 'wsl-ubuntu': { resources: [ghOnRemote] } },
    });

    const entry = result.entries[0];
    expect(entry.requiresWinnerSelection).toBe(true);
    expect(entry.divergence).toBe('divergent');
    // Either machine's copy can win: there is no canonical one.
    expect(entry.sourceGroups.map((group) => group.contentEnvironmentId).sort()).toEqual([
      'local',
      'wsl-ubuntu',
    ]);
  });

  it('groups identical bytes from two machines into one candidate', async () => {
    const result = await preview(['skill:gh'], ['mango-skills'], {
      resources: [ghOnLocal],
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: {
        'wsl-ubuntu': {
          resources: [
            resource('skill:gh', 'skill', 'gh', [instance('claude-skills', 'hash-local')]),
          ],
        },
      },
    });

    const entry = result.entries[0];
    expect(entry.sourceGroups).toHaveLength(1);
    // Paired: each location stays with the machine that holds it.
    expect(entry.sourceGroups[0].placements).toEqual([
      { environmentId: 'local', locationId: 'mango-skills' },
      { environmentId: 'wsl-ubuntu', locationId: 'claude-skills' },
    ]);
    expect(entry.requiresWinnerSelection).toBe(false);
    // The bytes are read from one machine, deterministically, so two previews of
    // the same disks name the same copy.
    expect(entry.sourceGroups[0].contentEnvironmentId).toBe('local');
  });

  it('lists a machine it could not reach, with every destination blocked', async () => {
    const result = await preview(['skill:gh'], ['mango-skills'], {
      resources: [ghOnLocal],
      environmentIds: ['local', 'ssh-box'],
      environments: { 'ssh-box': { blockedReason: 'environment-offline' } },
    });

    const offline = result.entries[0].destinations.find(
      (destination) => destination.environmentId === 'ssh-box'
    );
    expect(offline?.blockedReason).toBe('environment-offline');
    // Nothing can be said about a disk nobody looked at, so no outcome is
    // offered rather than one being guessed.
    expect(offline?.outcomes).toEqual([]);
  });

  it('looks up acknowledgements over every machine in scope', async () => {
    const seen: { machines: number; options: AcknowledgedKeysOptions | undefined }[] = [];
    await preview(['skill:gh'], ['mango-skills'], {
      resources: [ghOnLocal],
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: { 'wsl-ubuntu': { resources: [ghOnRemote] } },
      onAcknowledgedKeys: (resources, options) =>
        seen.push({ machines: resources.length, options }),
    });

    expect(seen).toEqual([{ machines: 2, options: { complete: true } }]);
  });

  it('marks the acknowledgement lookup incomplete when a machine could not be scanned', async () => {
    const seen: (AcknowledgedKeysOptions | undefined)[] = [];
    await preview(['skill:gh'], ['mango-skills'], {
      resources: [ghOnLocal],
      environmentIds: ['local', 'ssh-box'],
      environments: { 'ssh-box': { blockedReason: 'environment-offline' } },
      onAcknowledgedKeys: (_resources, options) => seen.push(options),
    });

    expect(seen).toEqual([{ complete: false }]);
  });

  it('reports the sources as incomplete while a machine in scope is offline', async () => {
    const answer = await preview(['skill:gh'], ['mango-skills'], {
      resources: [ghOnLocal],
      environmentIds: ['local', 'ssh-box'],
      environments: { 'ssh-box': { blockedReason: 'environment-offline' } },
    });

    // An apply refuses to keep a divergence it cannot see in full, so the wizard must know first.
    expect(answer.entries[0]?.sourceScanIncomplete).toBe(true);
  });

  it('marks the acknowledgement lookup incomplete when a location failed to scan', async () => {
    const seen: (AcknowledgedKeysOptions | undefined)[] = [];
    await preview(['skill:gh'], ['mango-skills'], {
      resources: [ghOnLocal],
      failedLocationIds: ['claude-skills'],
      onAcknowledgedKeys: (_resources, options) => seen.push(options),
    });

    expect(seen).toEqual([{ complete: false }]);
  });

  it('treats an unsupported machine as scanned, since it can never hold copies', async () => {
    const seen: (AcknowledgedKeysOptions | undefined)[] = [];
    await preview(['skill:gh'], ['mango-skills'], {
      resources: [ghOnLocal],
      environmentIds: ['local', 'old-box'],
      environments: { 'old-box': { blockedReason: 'environment-unsupported' } },
      onAcknowledgedKeys: (_resources, options) => seen.push(options),
    });

    expect(seen).toEqual([{ complete: true }]);
  });

  it('blocks writing to a readonly machine while still using its copies', async () => {
    const result = await preview(['skill:gh'], ['mango-skills'], {
      resources: [],
      environmentIds: ['local', 'locked-box'],
      environments: {
        'locked-box': { resources: [ghOnRemote], blockedReason: 'environment-readonly' },
      },
    });

    const entry = result.entries[0];
    // The copy on the readonly machine is a perfectly good source.
    expect(entry.sourceGroups[0].contentEnvironmentId).toBe('locked-box');
    expect(
      entry.destinations.find((destination) => destination.environmentId === 'locked-box')
        ?.blockedReason
    ).toBe('environment-readonly');
  });

  it('finds a resource that exists on only one of the machines in scope', async () => {
    // The whole point of the feature is copying to a machine that lacks it, so
    // requiring the resource everywhere would make the flow a 404.
    const result = await preview(['skill:gh'], ['mango-skills'], {
      resources: [],
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: { 'wsl-ubuntu': { resources: [ghOnRemote] } },
    });

    expect(result.entries[0].sourceGroups).toHaveLength(1);
  });

  it('rejects a resource that exists on no machine in scope', async () => {
    await expect(
      preview(['skill:missing'], ['mango-skills'], {
        resources: [],
        environmentIds: ['local', 'wsl-ubuntu'],
      })
    ).rejects.toBeInstanceOf(LibraryRequestError);
  });

  it('binds the token to the machines that were looked at', async () => {
    const oneMachine = await preview(['skill:gh'], ['mango-skills'], {
      resources: [ghOnLocal],
      environmentIds: ['local'],
    });
    const twoMachines = await preview(['skill:gh'], ['mango-skills'], {
      resources: [ghOnLocal],
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: { 'wsl-ubuntu': { resources: [] } },
    });

    // Adding a machine changes what an apply is allowed to touch, so the token
    // from the narrower preview must not authorise the wider one.
    expect(twoMachines.previewToken).not.toBe(oneMachine.previewToken);
    expect(twoMachines.stateHash).not.toBe(oneMachine.stateHash);
  });

  it('reports a shared directory resource as incomparable across v1 and v2 runtimes, not divergent', async () => {
    const result = await preview(['skill:gh'], ['mango-skills'], {
      resources: [ghOnLocal],
      directoryHashDomain: 2,
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: {
        'wsl-ubuntu': { resources: [ghOnRemote], directoryHashDomain: 1 },
      },
    });

    const entry = result.entries[0];
    expect(entry.divergence).toBe('incomparable');
    expect(entry.requiresWinnerSelection).toBe(false);
    const remote = entry.destinations.find(
      (destination) => destination.environmentId === 'wsl-ubuntu'
    );
    const local = entry.destinations.find((destination) => destination.environmentId === 'local');
    expect(remote?.blockedReason).toBe('hash-domain-mismatch');
    expect(local?.blockedReason).toBe('hash-domain-mismatch');
    expect(remote?.outcomes).toEqual([]);
  });

  it('compares directory hashes normally once both runtimes report the same domain', async () => {
    const matchingRemote = resource('skill:gh', 'skill', 'gh', [
      instance('mango-skills', 'hash-local'),
    ]);
    const result = await preview(['skill:gh'], ['mango-skills'], {
      resources: [ghOnLocal],
      directoryHashDomain: 2,
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: {
        'wsl-ubuntu': { resources: [matchingRemote], directoryHashDomain: 2 },
      },
    });

    const entry = result.entries[0];
    expect(entry.divergence).toBe('uniform');
    expect(entry.requiresWinnerSelection).toBe(false);
    expect(entry.destinations.every((destination) => destination.blockedReason === undefined)).toBe(
      true
    );
  });

  it('blocks a destination that still hashes under a different directory-hash domain', async () => {
    const result = await preview(['skill:gh'], ['mango-skills'], {
      resources: [ghOnLocal],
      directoryHashDomain: 2,
      environmentIds: ['local', 'legacy-box'],
      environments: {
        'legacy-box': { resources: [ghOnRemote], directoryHashDomain: 1 },
      },
    });

    expect(result.entries[0].divergence).toBe('incomparable');
    expect(
      result.entries[0].destinations.find(
        (destination) => destination.environmentId === 'legacy-box'
      )?.blockedReason
    ).toBe('hash-domain-mismatch');
  });

  it('still compares file-backed resources across mixed directory-hash domains', async () => {
    const localInstruction = resource('instruction:global', 'instruction', 'global', [
      instance('mango-instructions', 'file-hash-a'),
    ]);
    const remoteInstruction = resource('instruction:global', 'instruction', 'global', [
      instance('mango-instructions', 'file-hash-b'),
    ]);
    const result = await preview(['instruction:global'], ['mango-instructions'], {
      resources: [localInstruction],
      directoryHashDomain: 2,
      environmentIds: ['local', 'wsl-ubuntu'],
      environments: {
        'wsl-ubuntu': { resources: [remoteInstruction], directoryHashDomain: 1 },
      },
    });

    const entry = result.entries[0];
    expect(entry.divergence).toBe('divergent');
    expect(entry.requiresWinnerSelection).toBe(true);
    expect(entry.destinations.every((destination) => destination.blockedReason === undefined)).toBe(
      true
    );
  });
});

describe('previewLibraryPropagation with copies that are one file', () => {
  const targets: LibraryLocationId[] = ['mango-skills', 'agents-skills', 'claude-skills'];
  const own = instance('mango-skills', 'new');

  it('names a location that a new copy would also appear in', async () => {
    const entry = firstEntry(
      await preview(['skill:gh'], targets, {
        resources: [resource('skill:gh', 'skill', 'gh', [own])],
        sharing: { folders: [['agents-skills', 'claude-skills']] },
      })
    );
    const agents = entry.destinations.find(({ locationId }) => locationId === 'agents-skills');

    expect(agents?.alsoChanges).toEqual([
      { resourceKey: 'skill:gh', locationId: 'claude-skills', path: '/home/test/claude-skills' },
    ]);
  });

  it('refuses to overwrite, but not to create, where the runtime cannot say what is shared', async () => {
    const entry = firstEntry(
      await preview(['skill:gh'], targets, {
        resources: [resource('skill:gh', 'skill', 'gh', [own, instance('agents-skills', 'old')])],
        sharing: null,
      })
    );

    expect(
      entry.destinations.map(({ locationId, blockedReason }) => [locationId, blockedReason])
    ).toEqual([
      ['mango-skills', 'runtime-outdated'],
      ['agents-skills', 'runtime-outdated'],
      ['claude-skills', undefined],
    ]);
  });
});
