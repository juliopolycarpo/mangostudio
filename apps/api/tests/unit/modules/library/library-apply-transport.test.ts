import { describe, expect, it } from 'bun:test';

import { RemoteError, RESERVED_ERROR_CODES } from '@mangostudio/protocol';
import type {
  PropagationApply,
  PropagationApplyRequest,
  PropagationPreview,
} from '@mangostudio/shared/library';
import {
  LIBRARY_BACKUP_MISSING_KIND,
  RuntimeServiceError,
} from '@mangostudio/shared/runtime-contract';

import {
  applyLibraryPropagation,
  type LibraryApplyBatch,
  undoLibraryPropagation,
} from '../../../../src/modules/library/application/propagation-apply';
import { connectTestRuntime, TEST_RUNTIME_MANIFEST } from '../../../support/runtime-fixture';

/** A runtime that offers the library engine; these cases only need it to be asked. */
const manifest = {
  ...TEST_RUNTIME_MANIFEST,
  features: { ...TEST_RUNTIME_MANIFEST.features, library: true },
};

/** Minimal preview over `claude-agents`, one file destination per resource and machine. */
function agentsPreview(
  slugs: readonly string[],
  environmentIdsFor: (slug: string) => readonly string[] = () => ['local']
): PropagationPreview {
  return {
    previewToken: 'token',
    stateHash: 'hash',
    entries: slugs.map((slug) => ({
      resourceKey: `subagent:${slug}`,
      ref: { kind: 'subagent', slug },
      divergence: 'single',
      acknowledgedDivergence: false,
      requiresWinnerSelection: false,
      sourceGroups: [
        {
          contentHash: `winner-${slug}`,
          contentPath: `/tmp/source/${slug}`,
          contentLocationId: 'codex-agents',
          contentEnvironmentId: 'local',
          locationIds: ['codex-agents'],
          environmentIds: ['local'],
          instanceCount: 1,
          formats: ['markdown-frontmatter'],
          newestModifiedAtMs: 0,
          sizeBytes: 1,
        },
      ],
      destinations: environmentIdsFor(slug).map((environmentId) => ({
        environmentId,
        locationId: 'claude-agents',
        targetIds: ['claude'],
        toFormat: 'subagent-md',
        path: '/tmp/home/.claude/agents',
        outcomes: [{ winnerContentHash: `winner-${slug}`, operation: 'create' }],
      })),
    })),
  } as unknown as PropagationPreview;
}

function adoptAll(
  slugs: readonly string[],
  environmentIdsFor: (slug: string) => readonly string[] = () => ['local']
): PropagationApplyRequest['decisions'] {
  return slugs.map((slug) => ({
    resourceKey: `subagent:${slug}`,
    resolution: 'adopt-group',
    winnerContentHash: `winner-${slug}`,
    destinations: environmentIdsFor(slug).map((environmentId) => ({
      environmentId,
      locationId: 'claude-agents',
      action: 'apply',
    })),
  }));
}

/** What a runtime answers when every operation of its batch landed. */
function appliedBatch({
  environmentId = '<unnamed>',
  operations,
}: LibraryApplyBatch): PropagationApply {
  return {
    partial: false,
    applied: operations.map((operation) => ({
      resourceKey: operation.resourceKey,
      environmentId,
      locationId: operation.locationId,
      operation: operation.operation,
      destinationPath: `${operation.destinationRoot}/${operation.slug}.md`,
      contentHash: operation.expectedContentHash,
    })),
    skipped: [],
    failed: [],
    backups: [{ environmentId, backupId: `set-${environmentId}` }],
  };
}

describe('library.apply payload bounds', () => {
  it('refuses an apply whose content cannot fit in one frame', async () => {
    const slugs = ['a', 'b', 'c', 'd', 'e'];
    let sent = false;

    // Five distinct 2 MiB payloads — the per-file cap — is 10 MiB of raw bytes
    // and over 13 MiB once base64 inflates it, past DEFAULT_MAX_FRAME_BYTES.
    // Refusing here beats throwing inside the codec, which only validates
    // outside production and so would diverge between dev and a real install.
    await expect(
      applyLibraryPropagation(
        'user-1',
        {
          previewToken: 'token',
          stateHash: 'hash',
          request: { resourceKeys: slugs.map((s) => `subagent:${s}`), targetLocationIds: [] },
          decisions: adoptAll(slugs),
        },
        {
          preview: () => Promise.resolve(agentsPreview(slugs)),
          pathEnv: () => ({ platform: 'linux', homeDir: '/tmp/home', env: {} }),
          readSourceFile: (path) =>
            Promise.resolve(new Uint8Array(2 * 1024 * 1024).fill(path.charCodeAt(path.length - 1))),
          runtimeApply: () => {
            sent = true;
            return Promise.resolve({
              partial: false,
              applied: [],
              skipped: [],
              failed: [],
              backups: [],
            });
          },
        }
      )
    ).rejects.toMatchObject({ status: 422 });

    expect(sent).toBe(false);
  });

  it('writes no machine when the batch of a later one is oversized', async () => {
    const slugs = ['a', 'b', 'c', 'd', 'e', 'f'];
    // Local gets one small batch; ssh-box gets 10 MiB.
    const environmentIdsFor = (slug: string) => (slug === 'a' ? ['local'] : ['ssh-box']);
    const written: string[] = [];

    await expect(
      applyLibraryPropagation(
        'user-1',
        {
          previewToken: 'token',
          stateHash: 'hash',
          request: { resourceKeys: slugs.map((s) => `subagent:${s}`), targetLocationIds: [] },
          decisions: adoptAll(slugs, environmentIdsFor),
        },
        {
          preview: () => Promise.resolve(agentsPreview(slugs, environmentIdsFor)),
          pathEnv: () => ({ platform: 'linux', homeDir: '/tmp/home', env: {} }),
          readSourceFile: () => Promise.resolve(new Uint8Array(2 * 1024 * 1024)),
          recordBackup: () => Promise.resolve(),
          runtimeApply: (params) => {
            written.push(params.environmentId ?? '<unnamed>');
            return Promise.resolve(appliedBatch(params));
          },
        }
      )
    ).rejects.toMatchObject({ status: 422 });

    expect(written).toEqual([]);
  });
});

describe('library.apply that stops early', () => {
  /** Applies one agent per slug to every machine, with `runtimeApply` as the only fault. */
  function applyTo(
    slugs: readonly string[],
    environmentIds: readonly string[],
    overrides: Parameters<typeof applyLibraryPropagation>[2]
  ) {
    return applyLibraryPropagation(
      'user-1',
      {
        previewToken: 'token',
        stateHash: 'hash',
        request: {
          resourceKeys: slugs.map((slug) => `subagent:${slug}`),
          targetLocationIds: ['claude-agents'],
        },
        decisions: adoptAll(slugs, () => environmentIds),
      },
      {
        preview: () => Promise.resolve(agentsPreview(slugs, () => environmentIds)),
        pathEnv: () => ({ platform: 'linux', homeDir: '/tmp/home', env: {} }),
        readSourceFile: () => Promise.resolve(new Uint8Array([1])),
        recordBackup: () => Promise.resolve(),
        resetCaches: () => undefined,
        ...overrides,
      }
    );
  }

  it('names the copies on machines it never reached', async () => {
    const asked: string[] = [];
    const result = await applyTo(['a', 'b'], ['local', 'ssh-box', 'third-box'], {
      runtimeApply: (params) => {
        asked.push(params.environmentId ?? '<unnamed>');
        return params.environmentId === 'local'
          ? Promise.resolve(appliedBatch(params))
          : Promise.reject(new Error('transport died'));
      },
    });

    expect(asked).toEqual(['local', 'ssh-box']);
    expect(result.failed.map((row) => row.environmentId)).toEqual(['ssh-box', 'ssh-box']);
    expect(result.skipped).toEqual([
      {
        resourceKey: 'subagent:a',
        environmentId: 'third-box',
        locationId: 'claude-agents',
        reason: 'not-attempted',
      },
      {
        resourceKey: 'subagent:b',
        environmentId: 'third-box',
        locationId: 'claude-agents',
        reason: 'not-attempted',
      },
    ]);
  });

  it('names the copies the machine rolled back or did not get to', async () => {
    const result = await applyTo(['a', 'b', 'c'], ['local'], {
      // A clean rollback: the failed copy is the only row the runtime answers with.
      runtimeApply: () =>
        Promise.resolve({
          partial: false,
          applied: [],
          skipped: [],
          failed: [
            {
              resourceKey: 'subagent:b',
              environmentId: 'local',
              locationId: 'claude-agents',
              reason: 'write-failed',
              message: 'disk full',
            },
          ],
          backups: [],
        }),
    });

    expect(result.skipped.map((row) => [row.resourceKey, row.reason])).toEqual([
      ['subagent:a', 'not-attempted'],
      ['subagent:c', 'not-attempted'],
    ]);
  });

  it('names every other copy when one cannot be prepared', async () => {
    const result = await applyTo(['a', 'b'], ['local'], {
      readSourceFile: (path) =>
        path.endsWith('/a')
          ? Promise.reject(new Error('source is gone'))
          : Promise.resolve(new Uint8Array([1])),
      runtimeApply: () => Promise.reject(new Error('expected no write after a failed preparation')),
    });

    expect(result.failed).toMatchObject([{ resourceKey: 'subagent:a' }]);
    expect(result.skipped).toMatchObject([{ resourceKey: 'subagent:b', reason: 'not-attempted' }]);
  });
});

describe('library.apply transport failures', () => {
  it('keeps the first backup handle when a later machine throws mid-apply', async () => {
    const environmentIdsFor = () => ['local', 'ssh-box'];
    const recorded: string[] = [];
    const reset = new Set<string>();

    const result = await applyLibraryPropagation(
      'user-1',
      {
        previewToken: 'token',
        stateHash: 'hash',
        request: { resourceKeys: ['subagent:a'], targetLocationIds: ['claude-agents'] },
        decisions: adoptAll(['a'], environmentIdsFor),
      },
      {
        preview: () => Promise.resolve(agentsPreview(['a'], environmentIdsFor)),
        pathEnv: () => ({ platform: 'linux', homeDir: '/tmp/home', env: {} }),
        readSourceFile: () => Promise.resolve(new Uint8Array([1])),
        recordBackup: (_userId, { environmentId, backupId }) => {
          recorded.push(`${environmentId}/${backupId}`);
          return Promise.resolve();
        },
        resetCaches: (rows) => {
          for (const row of rows) reset.add(row.environmentId);
        },
        runtimeApply: (params) =>
          params.environmentId === 'local'
            ? Promise.resolve(appliedBatch(params))
            : Promise.reject(new Error('transport died')),
      }
    );

    expect(result.backups).toEqual([{ environmentId: 'local', backupId: 'set-local' }]);
    expect(recorded).toEqual(['local/set-local']);
    expect(result.partial).toBe(true);
    expect(result.applied).toMatchObject([{ environmentId: 'local' }]);
    expect(result.failed).toMatchObject([
      { resourceKey: 'subagent:a', environmentId: 'ssh-box', reason: 'write-failed' },
    ]);
    // The machine that threw may hold the new file, so its cache goes too.
    expect([...reset].sort()).toEqual(['local', 'ssh-box']);
  });

  it('refuses before any write when runtimeApply rejects as disconnected', async () => {
    let wrote = false;
    const request: PropagationApplyRequest = {
      previewToken: 'token',
      stateHash: 'hash',
      request: { resourceKeys: ['skill:gh'], targetLocationIds: ['claude-skills'] },
      decisions: [
        {
          resourceKey: 'skill:gh',
          resolution: 'adopt-group',
          winnerContentHash: 'winner',
          destinations: [{ locationId: 'claude-skills', action: 'apply' }],
        },
      ],
    };

    await expect(
      applyLibraryPropagation('user-1', request, {
        preview: () =>
          Promise.resolve({
            previewToken: 'token',
            stateHash: 'hash',
            entries: [
              {
                resourceKey: 'skill:gh',
                ref: { kind: 'skill', slug: 'gh' },
                divergence: 'single',
                acknowledgedDivergence: false,
                requiresWinnerSelection: false,
                sourceGroups: [
                  {
                    contentHash: 'winner',
                    contentPath: '/tmp/source',
                    contentLocationId: 'mango-skills',
                    contentEnvironmentId: 'local',
                    locationIds: ['mango-skills'],
                    environmentIds: ['local'],
                    instanceCount: 1,
                    formats: ['markdown-frontmatter'],
                    newestModifiedAtMs: 0,
                    sizeBytes: 1,
                  },
                ],
                destinations: [
                  {
                    environmentId: 'local',
                    locationId: 'claude-skills',
                    targetIds: ['claude'],
                    toFormat: 'skill-md',
                    path: '/tmp/dest',
                    outcomes: [
                      {
                        winnerContentHash: 'winner',
                        operation: 'create',
                      },
                    ],
                  },
                ],
              },
            ],
          } as unknown as PropagationPreview),
        pathEnv: () => ({ platform: 'linux', homeDir: '/tmp', env: {} }),
        readSourceFile: () => {
          wrote = true;
          return Promise.resolve(new Uint8Array());
        },
        runtimeApply: () =>
          Promise.reject(
            new RemoteError(
              RESERVED_ERROR_CODES.UNAVAILABLE,
              'Environment "local" is unavailable; the next connection attempt is allowed in 5s.'
            )
          ),
      })
    ).rejects.toBeInstanceOf(RemoteError);

    expect(wrote).toBe(false);
  });

  it('keys the missing-backup 404 on the payload kind, not the message', async () => {
    const runtime = await connectTestRuntime({
      manifest,
      handlers: {
        'library.undo': () => {
          // Deliberately worded nothing like the engine's own message: this
          // is what a reworded or localised refusal looks like on the wire,
          // and it must still be the 404 the frontend keys its undo on.
          throw new RuntimeServiceError(LIBRARY_BACKUP_MISSING_KIND, 'that set is gone');
        },
      },
    });
    const client = runtime.client;

    try {
      await expect(
        undoLibraryPropagation('2020-01-01T00-00-00.000Z-deadbeef', {
          pathEnv: () => ({ platform: 'linux', homeDir: '/tmp', env: {} }),
          runtimeUndo: (params) => client.library.undo(params, { timeoutMs: 5_000 }),
        })
      ).rejects.toMatchObject({ status: 404, message: 'that set is gone' });
    } finally {
      await runtime.close();
    }
  });

  it('propagates an in-process host close mid-request as a transport error', async () => {
    const runtime = await connectTestRuntime({
      manifest,
      handlers: {
        'library.apply': (_params, context) =>
          new Promise((_resolve, reject) => {
            context.signal.addEventListener(
              'abort',
              () => reject(new DOMException('Runtime closed', 'AbortError')),
              { once: true }
            );
          }),
      },
    });

    try {
      const pending = runtime.client.library.apply(
        { backupRoot: '/tmp/backups', operations: [] },
        { timeoutMs: 5_000 }
      );
      await runtime.close();
      await expect(pending).rejects.toMatchObject({
        name: 'RemoteError',
        message: expect.stringMatching(/closed|unavailable|abort/i),
      });
    } finally {
      await runtime.close();
    }
  });
});
