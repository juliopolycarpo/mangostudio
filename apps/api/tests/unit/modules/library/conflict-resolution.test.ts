import { describe, expect, it } from 'bun:test';

import type {
  LibraryInstance,
  LibraryLocationId,
  LibraryResource,
} from '@mangostudio/shared/library';

import {
  acknowledgeDivergence,
  acknowledgedResourceKeys,
  type DivergenceAckDeps,
  divergenceKeyFor,
  forgetDivergenceAck,
  listDivergenceAcks,
  markKeptDifferent,
  recordDivergenceAck,
} from '../../../../src/modules/library/application/conflict-resolution';
import type {
  DivergenceAckRecord,
  DivergenceAckRepository,
} from '../../../../src/modules/library/infrastructure/divergence-ack-repository';

function instance(locationId: LibraryLocationId, contentHash: string): LibraryInstance {
  return {
    locationId,
    path: `/home/test/${locationId}/gh`,
    modifiedAtMs: 1,
    format: 'markdown-frontmatter',
    valid: true,
    contentHash,
    sizeBytes: 4,
  };
}

function ghSkill(instances: LibraryInstance[]): LibraryResource {
  return {
    ref: { kind: 'skill', slug: 'gh' },
    key: 'skill:gh',
    instances,
    coverage: [],
    divergence: 'divergent',
    whitespaceOnlyDivergence: false,
    contentGroups: [],
  };
}

interface MemoryRepository extends DivergenceAckRepository {
  readonly rows: Map<string, DivergenceAckRecord>;
}

function memoryRepository(seed: DivergenceAckRecord[] = []): MemoryRepository {
  const rows = new Map(seed.map((record) => [record.resourceKey, record] as const));
  return {
    rows,
    list: () => Promise.resolve([...rows.values()]),
    listFor: (_userId, _profileId, resourceKeys) =>
      Promise.resolve(
        resourceKeys.flatMap((key) => {
          const record = rows.get(key);
          return record ? [record] : [];
        })
      ),
    upsert: (_userId, _profileId, record) => {
      rows.set(record.resourceKey, record);
      return Promise.resolve();
    },
    remove: (_userId, _profileId, resourceKeys) => {
      for (const key of resourceKeys) rows.delete(key);
      return Promise.resolve();
    },
  };
}

function deps(
  repository: DivergenceAckRepository,
  resources: LibraryResource[] = []
): Partial<DivergenceAckDeps> {
  return {
    repository,
    discover: () => Promise.resolve({ resources, unreadableEntries: [] }),
    now: () => 1_700_000,
  };
}

describe('divergenceKeyFor', () => {
  it('is independent of order and duplication', () => {
    expect(divergenceKeyFor(['b', 'a'])).toBe(divergenceKeyFor(['a', 'b', 'a']));
  });

  it('changes when any accepted hash changes', () => {
    expect(divergenceKeyFor(['a', 'b'])).not.toBe(divergenceKeyFor(['a', 'c']));
  });

  it('keeps the digest stored with existing acknowledgements', () => {
    expect(divergenceKeyFor(['b', 'a', 'b'])).toBe(
      '32f7ea7dbdbc21d169edd2ba1aa5043a96144784aeee5ffda4a52886b4f679bb'
    );
  });
});

describe('acknowledgeDivergence', () => {
  const divergent = ghSkill([
    instance('mango-skills', 'hash-a'),
    instance('claude-skills', 'hash-b'),
  ]);

  it.each(['unreadable', 'too-large', 'path-escape', 'unsafe-name'] as const)(
    'preserves a stored acknowledgement when one copy is %s',
    async (invalidReason) => {
      const repository = memoryRepository();
      const contentHashes = ['hash-a', 'hash-b', 'hash-c'];
      await recordDivergenceAck(
        'user-1',
        { resourceKey: 'skill:gh', contentHashes },
        deps(repository)
      );
      const partial = ghSkill([
        ...divergent.instances,
        {
          locationId: 'agents-skills',
          path: '/home/test/agents-skills/gh',
          modifiedAtMs: 1,
          format: 'markdown-frontmatter',
          valid: false,
          invalidReason,
        },
      ]);

      await expect(
        acknowledgeDivergence(
          'user-1',
          { resourceKey: 'skill:gh', contentHashes: ['hash-a', 'hash-b'] },
          deps(repository, [partial])
        )
      ).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining(
          `"agents-skills" could not be verified (${invalidReason})`
        ),
      });
      expect(repository.rows.get('skill:gh')?.contentHashes).toEqual(contentHashes);
    }
  );

  it('records the accepted hash set', async () => {
    const repository = memoryRepository();
    const ack = await acknowledgeDivergence(
      'user-1',
      { resourceKey: 'skill:gh', contentHashes: ['hash-b', 'hash-a'] },
      deps(repository, [divergent])
    );

    expect(ack).toEqual({
      resourceKey: 'skill:gh',
      contentHashes: ['hash-a', 'hash-b'],
      acknowledgedAtMs: 1_700_000,
    });
    expect(repository.rows.get('skill:gh')?.divergenceKey).toBe(
      divergenceKeyFor(['hash-a', 'hash-b'])
    );
  });

  it('accepts the active profile id and rejects a mismatched one', async () => {
    const repository = memoryRepository();
    const matching = await acknowledgeDivergence(
      'user-1',
      {
        resourceKey: 'skill:gh',
        contentHashes: ['hash-a', 'hash-b'],
        profileId: 'default',
      },
      deps(repository, [divergent])
    );
    expect(matching.resourceKey).toBe('skill:gh');

    const mismatched = acknowledgeDivergence(
      'user-1',
      {
        resourceKey: 'skill:gh',
        contentHashes: ['hash-a', 'hash-b'],
        profileId: 'work-laptop',
      },
      deps(repository, [divergent])
    );
    await expect(mismatched).rejects.toMatchObject({ status: 400 });
  });

  it('refuses to accept a divergence the client did not see', async () => {
    const repository = memoryRepository();
    const failure = acknowledgeDivergence(
      'user-1',
      { resourceKey: 'skill:gh', contentHashes: ['hash-a', 'hash-stale'] },
      deps(repository, [divergent])
    );

    await expect(failure).rejects.toMatchObject({ status: 409 });
    expect(repository.rows.size).toBe(0);
  });

  it('refuses a resource that is not divergent', async () => {
    const uniform = ghSkill([instance('mango-skills', 'hash-a')]);
    const failure = acknowledgeDivergence(
      'user-1',
      { resourceKey: 'skill:gh', contentHashes: ['hash-a', 'hash-b'] },
      deps(memoryRepository(), [uniform])
    );

    await expect(failure).rejects.toMatchObject({ status: 422 });
  });

  it('reports a resource the rescan no longer finds', async () => {
    const failure = acknowledgeDivergence(
      'user-1',
      { resourceKey: 'skill:gh', contentHashes: ['hash-a', 'hash-b'] },
      deps(memoryRepository(), [])
    );

    await expect(failure).rejects.toMatchObject({ status: 404 });
  });

  it('rejects a malformed resource key before scanning', async () => {
    let scanned = false;
    const failure = acknowledgeDivergence(
      'user-1',
      { resourceKey: 'not-a-key', contentHashes: ['hash-a', 'hash-b'] },
      {
        repository: memoryRepository(),
        discover: () => {
          scanned = true;
          return Promise.resolve({ resources: [], unreadableEntries: [] });
        },
      }
    );

    await expect(failure).rejects.toMatchObject({ status: 422 });
    expect(scanned).toBe(false);
  });

  it('replaces the previous acknowledgement instead of stacking rows', async () => {
    const repository = memoryRepository();
    await acknowledgeDivergence(
      'user-1',
      { resourceKey: 'skill:gh', contentHashes: ['hash-a', 'hash-b'] },
      deps(repository, [divergent])
    );
    await acknowledgeDivergence(
      'user-1',
      { resourceKey: 'skill:gh', contentHashes: ['hash-a', 'hash-b'] },
      deps(repository, [divergent])
    );

    expect(repository.rows.size).toBe(1);
  });
});

describe('recordDivergenceAck', () => {
  it('records the reviewed hashes without scanning any machine', async () => {
    const repository = memoryRepository();
    let scanned = false;
    const ack = await recordDivergenceAck(
      'user-1',
      { resourceKey: 'skill:gh', contentHashes: ['hash-remote', 'hash-a', 'hash-remote'] },
      {
        repository,
        discover: () => {
          scanned = true;
          return Promise.resolve({ resources: [], unreadableEntries: [] });
        },
        now: () => 1_700_000,
      }
    );

    expect({ scanned, ack, key: repository.rows.get('skill:gh')?.divergenceKey }).toEqual({
      scanned: false,
      ack: {
        resourceKey: 'skill:gh',
        contentHashes: ['hash-a', 'hash-remote'],
        acknowledgedAtMs: 1_700_000,
      },
      key: divergenceKeyFor(['hash-a', 'hash-remote']),
    });
  });

  it('refuses fewer than two distinct versions and names what it received', async () => {
    const repository = memoryRepository();
    const failure = recordDivergenceAck(
      'user-1',
      { resourceKey: 'skill:gh', contentHashes: ['hash-a', 'hash-a'] },
      deps(repository)
    );

    await expect(failure).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('expected at least 2 distinct content hashes, received 1'),
    });
    expect(repository.rows.size).toBe(0);
  });

  it('refuses a content hash larger than a digest could be', async () => {
    const repository = memoryRepository();
    const failure = recordDivergenceAck(
      'user-1',
      { resourceKey: 'skill:gh', contentHashes: ['hash-a', 'x'.repeat(4096)] },
      deps(repository)
    );

    await expect(failure).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('content hash of 4096 characters: expected at most 128'),
    });
    expect(repository.rows.size).toBe(0);
  });

  it('refuses more versions than the acknowledgement wire accepts', async () => {
    const repository = memoryRepository();
    const hashes = Array.from({ length: 65 }, (_, index) => `hash-${index}`);
    const failure = recordDivergenceAck(
      'user-1',
      { resourceKey: 'skill:gh', contentHashes: hashes },
      deps(repository)
    );

    await expect(failure).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('expected at most 64 distinct content hashes, received 65'),
    });
    expect(repository.rows.size).toBe(0);
  });

  it('refuses a malformed resource key', async () => {
    const failure = recordDivergenceAck(
      'user-1',
      { resourceKey: 'not-a-key', contentHashes: ['hash-a', 'hash-b'] },
      deps(memoryRepository())
    );

    await expect(failure).rejects.toMatchObject({ status: 422 });
  });

  it('rejects a mismatched profile id', async () => {
    const failure = recordDivergenceAck(
      'user-1',
      { resourceKey: 'skill:gh', contentHashes: ['hash-a', 'hash-b'], profileId: 'work-laptop' },
      deps(memoryRepository())
    );

    await expect(failure).rejects.toMatchObject({ status: 400 });
  });
});

describe('acknowledgedResourceKeys', () => {
  it.each(['unreadable', 'too-large', 'path-escape', 'unsafe-name'] as const)(
    'does not expire a resource when a copy on another machine is %s',
    async (invalidReason) => {
      const repository = memoryRepository();
      const contentHashes = ['hash-a', 'hash-b', 'hash-c'];
      await recordDivergenceAck(
        'user-1',
        { resourceKey: 'skill:gh', contentHashes },
        deps(repository)
      );
      const readable = ghSkill([
        instance('mango-skills', 'hash-a'),
        instance('claude-skills', 'hash-b'),
      ]);
      const unreadable = ghSkill([
        {
          locationId: 'agents-skills',
          path: '/home/test/agents-skills/gh',
          modifiedAtMs: 1,
          format: 'markdown-frontmatter',
          valid: false,
          invalidReason,
        },
      ]);

      expect(
        await acknowledgedResourceKeys('user-1', [readable, unreadable], deps(repository))
      ).toEqual(new Set());
      expect(repository.rows.get('skill:gh')?.contentHashes).toEqual(contentHashes);
    }
  );

  const record: DivergenceAckRecord = {
    resourceKey: 'skill:gh',
    divergenceKey: divergenceKeyFor(['hash-a', 'hash-b']),
    contentHashes: ['hash-a', 'hash-b'],
    acknowledgedAtMs: 1,
  };

  it('honours an acknowledgement while the accepted hashes still hold', async () => {
    const repository = memoryRepository([record]);
    const resource = ghSkill([
      instance('mango-skills', 'hash-a'),
      instance('claude-skills', 'hash-b'),
    ]);

    expect([...(await acknowledgedResourceKeys('user-1', [resource], deps(repository)))]).toEqual([
      'skill:gh',
    ]);
  });

  it('retires an acknowledgement once a copy changes, and forgets the row', async () => {
    const repository = memoryRepository([record]);
    const edited = ghSkill([
      instance('mango-skills', 'hash-a'),
      instance('claude-skills', 'hash-edited'),
    ]);

    expect([...(await acknowledgedResourceKeys('user-1', [edited], deps(repository)))]).toEqual([]);
    expect(repository.rows.size).toBe(0);
  });

  it('judges a resource by every machine that holds a copy, not by the last one listed', async () => {
    // One snapshot per machine contributes its own `skill:gh`; the divergence the
    // user accepted spans both, so neither machine's hashes alone can match it.
    const onLocal = ghSkill([instance('mango-skills', 'hash-a')]);
    const onRemote = ghSkill([instance('mango-skills', 'hash-b')]);
    const repository = memoryRepository([record]);

    const kept = await acknowledgedResourceKeys('user-1', [onLocal, onRemote], deps(repository));

    expect({ acknowledged: [...kept], storedRows: repository.rows.size }).toEqual({
      acknowledged: ['skill:gh'],
      storedRows: 1,
    });
  });

  it('still retires a cross-machine acknowledgement once one machine changes', async () => {
    const onLocal = ghSkill([instance('mango-skills', 'hash-a')]);
    const onRemote = ghSkill([instance('mango-skills', 'hash-edited')]);
    const repository = memoryRepository([record]);

    const kept = await acknowledgedResourceKeys('user-1', [onLocal, onRemote], deps(repository));

    expect({ acknowledged: [...kept], storedRows: repository.rows.size }).toEqual({
      acknowledged: [],
      storedRows: 0,
    });
  });

  it('keeps the row, without honouring it, when a machine could not be scanned', async () => {
    const onLocal = ghSkill([instance('mango-skills', 'hash-a')]);
    const repository = memoryRepository([record]);

    const kept = await acknowledgedResourceKeys('user-1', [onLocal], deps(repository), {
      complete: false,
    });

    expect({ acknowledged: [...kept], storedRows: repository.rows.size }).toEqual({
      acknowledged: [],
      storedRows: 1,
    });
  });

  it('does not honour a matching acknowledgement while a machine could not be scanned', async () => {
    // The visible copies still hold exactly the accepted versions, but the machine
    // that could not answer may now hold a third one the user never saw.
    const visible = ghSkill([
      instance('mango-skills', 'hash-a'),
      instance('claude-skills', 'hash-b'),
    ]);
    const repository = memoryRepository([record]);

    const kept = await acknowledgedResourceKeys('user-1', [visible], deps(repository), {
      complete: false,
    });

    expect({ acknowledged: [...kept], storedRows: repository.rows.size }).toEqual({
      acknowledged: [],
      storedRows: 1,
    });
  });

  it.each([
    { scope: 'the machine that holds only one of them', hashes: ['hash-a'], honoured: false },
    {
      scope: 'a machine that holds two of three',
      hashes: ['hash-a', 'hash-b'],
      honoured: true,
    },
  ])('keeps the row when asked about $scope', async ({ hashes, honoured }) => {
    const accepted = ['hash-a', 'hash-b', 'hash-c'];
    const repository = memoryRepository([
      { ...record, contentHashes: accepted, divergenceKey: divergenceKeyFor(accepted) },
    ]);
    const locations = ['mango-skills', 'claude-skills'] as const;
    const onOneMachine = ghSkill(hashes.map((hash, index) => instance(locations[index], hash)));

    const kept = await acknowledgedResourceKeys('user-1', [onOneMachine], deps(repository));

    expect({ acknowledged: [...kept], storedRows: repository.rows.size }).toEqual({
      acknowledged: honoured ? ['skill:gh'] : [],
      storedRows: 1,
    });
  });
});

describe('markKeptDifferent', () => {
  const accepted = ['hash-a', 'hash-b', 'hash-c'];
  const row: DivergenceAckRecord = {
    resourceKey: 'skill:gh',
    divergenceKey: divergenceKeyFor(accepted),
    contentHashes: accepted,
    acknowledgedAtMs: 1,
  };

  it.each([
    { copies: 'accepted versions', second: 'hash-b', kept: true },
    { copies: 'a version nobody accepted', second: 'hash-new', kept: undefined },
  ])('marks $copies: $kept, and never deletes the choice', async ({ second, kept }) => {
    const repository = memoryRepository([row]);
    const resource = ghSkill([
      instance('mango-skills', 'hash-a'),
      instance('claude-skills', second),
    ]);

    const [marked] = await markKeptDifferent('user-1', [resource], deps(repository));

    expect({ kept: marked?.keptDifferent, storedRows: repository.rows.size }).toEqual({
      kept,
      storedRows: 1,
    });
  });

  it('does not mark a resource with a copy that cannot be read', async () => {
    const unreadable: LibraryInstance = {
      locationId: 'agents-skills',
      path: '/home/test/agents-skills/gh',
      modifiedAtMs: 1,
      format: 'markdown-frontmatter',
      valid: false,
      invalidReason: 'unreadable',
    };
    const resource = ghSkill([
      instance('mango-skills', 'hash-a'),
      instance('claude-skills', 'hash-b'),
      unreadable,
    ]);

    const [marked] = await markKeptDifferent('user-1', [resource], deps(memoryRepository([row])));

    expect(marked?.keptDifferent).toBeUndefined();
  });
});

describe('listDivergenceAcks and forgetDivergenceAck', () => {
  it('lists stored acknowledgements without the internal digest', async () => {
    const repository = memoryRepository([
      {
        resourceKey: 'skill:gh',
        divergenceKey: 'digest',
        contentHashes: ['hash-a', 'hash-b'],
        acknowledgedAtMs: 42,
      },
    ]);

    expect(await listDivergenceAcks('user-1', deps(repository))).toEqual([
      { resourceKey: 'skill:gh', contentHashes: ['hash-a', 'hash-b'], acknowledgedAtMs: 42 },
    ]);
  });

  it('forgets one resource and leaves the rest alone', async () => {
    const repository = memoryRepository([
      {
        resourceKey: 'skill:gh',
        divergenceKey: 'digest',
        contentHashes: ['hash-a', 'hash-b'],
        acknowledgedAtMs: 1,
      },
      {
        resourceKey: 'skill:review',
        divergenceKey: 'digest',
        contentHashes: ['hash-c', 'hash-d'],
        acknowledgedAtMs: 1,
      },
    ]);

    await forgetDivergenceAck('user-1', 'skill:gh', deps(repository));

    expect([...repository.rows.keys()]).toEqual(['skill:review']);
  });
});

describe('acknowledgements and converted copies', () => {
  /** A rule under its generated header (`hash-rule`) holding the text `hash-b`. */
  function converted(comparable: boolean): LibraryResource {
    return {
      ...ghSkill([instance('mango-skills', 'hash-a'), instance('claude-skills', 'hash-rule')]),
      contentGroups: [
        { contentHash: 'hash-a', locationIds: ['mango-skills'], instanceCount: 1 },
        {
          contentHash: 'hash-rule',
          ...(comparable && { comparableHash: 'hash-b' }),
          locationIds: ['claude-skills'],
          instanceCount: 1,
        },
      ],
    };
  }

  it('keeps a record made while copies were told apart by file', async () => {
    const repository = memoryRepository();
    const contentHashes = ['hash-a', 'hash-rule'];
    await recordDivergenceAck(
      'user-1',
      { resourceKey: 'skill:gh', contentHashes },
      deps(repository)
    );

    const kept = await acknowledgedResourceKeys('user-1', [converted(true)], deps(repository));

    expect([...kept]).toEqual(['skill:gh']);
    expect(repository.rows.get('skill:gh')?.contentHashes).toEqual(contentHashes);
  });

  it('records the text of a converted copy, so its plain source is accepted too', async () => {
    const repository = memoryRepository();

    await acknowledgeDivergence(
      'user-1',
      { resourceKey: 'skill:gh', contentHashes: ['hash-a', 'hash-rule'] },
      deps(repository, [converted(true)])
    );
    const plain = ghSkill([
      instance('mango-skills', 'hash-a'),
      instance('claude-skills', 'hash-b'),
    ]);
    const kept = await acknowledgedResourceKeys('user-1', [plain], deps(repository));

    expect([...kept]).toEqual(['skill:gh']);
  });
});
