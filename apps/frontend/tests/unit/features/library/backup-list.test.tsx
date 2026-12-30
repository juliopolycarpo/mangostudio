/**
 * The backup manager as the only surviving handle on an apply or a removal.
 *
 * The wizard's undo button dies with the wizard, so this list is where a user
 * who closed it — or reopened the app the next day — comes back for what they
 * lost. The assertions that matter most are the labels: undo restores content
 * for a removal set and deletes it for a propagation set that created paths, so
 * a row wearing the wrong verb is a delete button reading "put the copies back".
 */

import { describe, expect, it } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type {
  PropagationBackupSet,
  PropagationBackupUsage,
  PropagationUndo,
} from '@mangostudio/shared/library';
import { userEvent } from '@testing-library/user-event';

import { BackupList } from '../../../../src/features/library/components/BackupList';
import { screen, waitFor, within } from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { createFakePurgeEndpoint } from './fake-purge-endpoint';
import { createFakeUndoEndpoint } from './fake-undo-endpoint';

const REMOVAL_ID = '2026-07-28T10-00-00.000Z-abc123';
const PROPAGATION_ID = '2026-07-27T18-22-00.000Z-def456';
const LEGACY_ID = '2026-07-26T09-03-00.000Z-999999';

function set(overrides: Partial<PropagationBackupSet> = {}): PropagationBackupSet {
  return {
    backupId: REMOVAL_ID,
    createdAtMs: 1_785_000_000_000,
    sizeBytes: 4096,
    entryCount: 1,
    pinned: false,
    lastCopyResourceKeys: [],
    operation: 'removal',
    resourceKeys: ['skill:gh'],
    evictsNext: false,
    manifestReadable: true,
    environmentId: 'local',
    availability: 'available',
    ...overrides,
  };
}

function usageOf(
  sets: PropagationBackupSet[],
  unreachableEnvironmentIds: string[] = []
): PropagationBackupUsage {
  return {
    setCount: sets.length,
    sizeBytes: sets.reduce((total, item) => total + item.sizeBytes, 0),
    retentionCount: 5,
    retentionBytes: 100_000_000,
    pinnedSizeBytes: sets
      .filter((item) => item.pinned)
      .reduce((total, item) => total + item.sizeBytes, 0),
    sets,
    unreachableEnvironmentIds,
  };
}

const undone: PropagationUndo = {
  backupId: REMOVAL_ID,
  environmentId: 'local',
  restored: [{ locationId: 'claude-skills', destinationPath: '~/.claude/skills/gh' }],
  removed: [],
  skipped: [],
};

const scenario = installFetchScenario();

async function renderList(
  sets: PropagationBackupSet[] = [set()],
  responses: {
    undo?: { body?: unknown; status?: number };
    purge?: { body?: unknown; status?: number };
    unreachable?: string[];
  } = {}
) {
  scenario
    .respondWithJson('GET', '/api/library/propagate/backups', {
      body: usageOf(sets, responses.unreachable ?? []),
    })
    .respondWithJson('POST', '/api/library/propagate/undo', responses.undo ?? { body: undone })
    .respondWithJson(
      'DELETE',
      `/api/library/propagate/backups/${REMOVAL_ID}`,
      responses.purge ?? { body: undefined, status: 204 }
    );

  await renderWithRouter(<BackupList />);
  if (sets.length > 0) await screen.findAllByTestId('backup-row');
  else await screen.findByTestId('backup-list-empty');
}

function rowFor(backupId: string): HTMLElement {
  const row = screen
    .getAllByTestId('backup-row')
    .find((candidate) => candidate.dataset.backupId === backupId);
  if (!row) throw new Error(`No row rendered for backup "${backupId}".`);
  return row;
}

describe('BackupList', () => {
  // The library strip has no tab for backups, so the page carries its own way
  // back rather than leaving a dead end under the tabs.
  it('links back to the matrix', async () => {
    await renderList();

    const back = screen.getByTestId('backups-back');
    expect(back).toHaveTextContent(en.library.backups.back);
    expect(back).toHaveAttribute('href', '/environments/library/skills');
  });

  // No plural machinery in the dictionaries, so the singular is its own key.
  it('words one set in the singular and states the figures once', async () => {
    await renderList();

    expect(
      screen.getByText(en.library.backups.usageOne.replace('{size}', '4 KiB'), { exact: false })
    ).toBeInTheDocument();
    expect(screen.queryByText(/1 backups/)).not.toBeInTheDocument();
    // A single machine's figures are the page's figures: no second copy beside its name.
    const heading = within(screen.getByTestId('backup-machine')).getByRole('heading', {
      level: 3,
    });
    expect(heading).not.toHaveTextContent('4 KiB');
  });

  it("states each machine's figures beside its name once there are several", async () => {
    await renderList([
      set(),
      set({ backupId: PROPAGATION_ID, environmentId: 'wsl-ubuntu', operation: 'propagation' }),
    ]);

    for (const machine of screen.getAllByTestId('backup-machine')) {
      expect(within(machine).getByRole('heading', { level: 3 })).toHaveTextContent(
        en.library.backups.usageOne.replace('{size}', '4 KiB')
      );
    }
  });

  it('lists every retained set, not only the pinned ones', async () => {
    await renderList([
      set(),
      set({ backupId: PROPAGATION_ID, operation: 'propagation' }),
      set({ backupId: LEGACY_ID, operation: 'unknown', resourceKeys: [] }),
    ]);

    expect(screen.getAllByTestId('backup-row')).toHaveLength(3);
  });

  /*
    The mislabeling risk, asserted against the i18n keys. Undo branches on
    whether an entry recorded a backup, so it puts content back for a removal
    and takes content away for an apply that created the path. A single verb
    across both rows is the regression this whole feature would be.
  */
  it('labels undo by what wrote the set, never with one verb for both', async () => {
    await renderList([set(), set({ backupId: PROPAGATION_ID, operation: 'propagation' })]);

    expect(within(rowFor(REMOVAL_ID)).getByTestId('restore-backup')).toHaveTextContent(
      en.library.backups.undoRemoval
    );
    expect(within(rowFor(PROPAGATION_ID)).getByTestId('restore-backup')).toHaveTextContent(
      en.library.backups.undoPropagation
    );
  });

  // A manifest written before the origin was recorded gets the neutral verb and
  // says why. Guessing here is the unsound case: a propagation apply that only
  // overwrote files produces entries shaped exactly like a removal's.
  it('stays neutral on a set whose origin was never recorded', async () => {
    await renderList([set({ backupId: LEGACY_ID, operation: 'unknown', resourceKeys: [] })]);

    const row = rowFor(LEGACY_ID);
    expect(within(row).getByTestId('restore-backup')).toHaveTextContent(
      en.library.backups.undoUnknown
    );
    expect(within(row).getByTestId('backup-unknown-hint')).toHaveTextContent(
      en.library.backups.undoUnknownHint
    );
    expect(within(row).getByTestId('backup-origin')).toHaveTextContent(
      en.library.backups.origin.unknown
    );
  });

  it('names what a set holds, and falls back to a count when it cannot', async () => {
    await renderList([
      set({ resourceKeys: ['skill:gh', 'skill:release'] }),
      set({ backupId: LEGACY_ID, operation: 'unknown', resourceKeys: [], entryCount: 3 }),
    ]);

    // The kind in front of each name, never the internal `kind:name` id: a skill
    // and a command can both be called `release`.
    expect(within(rowFor(REMOVAL_ID)).getByTestId('backup-contents')).toHaveTextContent(
      `${en.library.kinds.skill} gh, ${en.library.kinds.skill} release`
    );
    expect(within(rowFor(LEGACY_ID)).getByTestId('backup-contents')).toHaveTextContent(
      en.library.backups.contentsUnknownOther.replace('{count}', '3')
    );
  });

  // "Created 21 minutes ago Contents skill:release Size 911 B Origin Propagation" ran
  // together as one sentence: only a gap divided the pairs, and "Origin Propagation"
  // read as a phrase. A key and a value are two elements.
  it('states each fact as a key and a value, not as one run of words', async () => {
    await renderList([set()]);

    const facts = rowFor(REMOVAL_ID).querySelector('dl') as HTMLElement;
    expect([...facts.querySelectorAll('dt')].map((key) => key.textContent)).toEqual([
      en.library.backups.columnCreated,
      en.library.backups.columnContents,
      en.library.backups.columnSize,
      en.library.backups.columnOrigin,
    ]);
    // The value is its own element, free of the key's words.
    const origin = within(rowFor(REMOVAL_ID)).getByTestId('backup-origin');
    expect(origin.tagName).toBe('DD');
    expect(origin.textContent).toBe(en.library.backups.origin.removal);
  });

  // A destructive row action is `subtle-danger`, which hovers and presses on a
  // danger wash. A `subtle` button with a hand-added red hovered neutral beside
  // its siblings and lost its pressed state.
  it('draws Purge as the quiet destructive variant', async () => {
    await renderList([set()]);

    expect(within(rowFor(REMOVAL_ID)).getByTestId('purge-backup').className).toContain(
      'hover:bg-danger-subtle'
    );
  });

  // Retention evicts on the next apply. Saying so afterwards is saying it too
  // late, which is the whole reason the flag is computed server-side.
  it('marks the set retention is about to take, before it goes', async () => {
    await renderList([
      set(),
      set({ backupId: PROPAGATION_ID, operation: 'propagation', evictsNext: true }),
    ]);

    expect(within(rowFor(PROPAGATION_ID)).getByTestId('backup-evicts-next')).toHaveTextContent(
      en.library.backups.evictsNext
    );
    expect(within(rowFor(REMOVAL_ID)).queryByTestId('backup-evicts-next')).not.toBeInTheDocument();
  });

  it('puts a retained backup back and reports what it touched', async () => {
    await renderList();

    await userEvent.click(within(rowFor(REMOVAL_ID)).getByTestId('restore-backup'));

    await waitFor(() => {
      expect(within(rowFor(REMOVAL_ID)).getByTestId('restore-backup-result')).toHaveTextContent(
        en.library.result.undone.replace('{restored}', '1').replace('{removed}', '0')
      );
    });
  });

  // "0 restored" alone reads like a success; the count and the reason together
  // are what tell the user the destination moved under them.
  it('names the copies a restore refused to touch', async () => {
    await renderList([set()], {
      undo: {
        body: {
          ...undone,
          restored: [],
          skipped: [
            {
              locationId: 'claude-skills',
              destinationPath: '~/.claude/skills/gh',
              reason: 'location-unreadable',
              reasonPaths: ['~/.codex/skills'],
            },
          ],
        } satisfies PropagationUndo,
      },
    });

    await userEvent.click(within(rowFor(REMOVAL_ID)).getByTestId('restore-backup'));

    await waitFor(() => {
      expect(within(rowFor(REMOVAL_ID)).getByTestId('restore-backup-result')).toHaveTextContent(
        en.library.result.undoSkippedOne.replace('{count}', '1')
      );
      expect(within(rowFor(REMOVAL_ID)).getByTestId('restore-backup-result')).toHaveTextContent(
        en.library.result.undoSkipReason['location-unreadable'].replace(
          '{paths}',
          '~/.codex/skills'
        )
      );
    });
  });

  it('says why a copy could not be restored, with the error of the machine', async () => {
    await renderList([set()], {
      undo: {
        body: {
          ...undone,
          skipped: [
            {
              locationId: 'claude-skills',
              destinationPath: '~/.claude/skills/gh',
              reason: 'destination-moved',
              reasonPaths: ['~/dotfiles/gh'],
            },
            {
              locationId: 'codex-skills',
              destinationPath: '~/.codex/skills/gh',
              reason: 'undo-failed',
              detail: 'Permission denied (os error 13)',
            },
          ],
        } satisfies PropagationUndo,
      },
    });

    await userEvent.click(within(rowFor(REMOVAL_ID)).getByTestId('restore-backup'));

    const reasons = en.library.result.undoSkipReason;
    const result = await within(rowFor(REMOVAL_ID)).findByTestId('restore-backup-result');
    expect(result).toHaveTextContent(
      reasons['destination-moved'].replace('{paths}', '~/dotfiles/gh')
    );
    expect(result).toHaveTextContent(
      reasons['undo-failed'].replace('{detail}', 'Permission denied (os error 13)')
    );
  });

  /*
    Reported against the row the manifest names, not the last row clicked. The
    undo response carries the id it acted on, and a result rendered on the wrong
    row tells a user their apply was undone when a different one was.
  */
  it('reports the restore against the set the response names', async () => {
    await renderList([set(), set({ backupId: PROPAGATION_ID, operation: 'propagation' })]);

    await userEvent.click(within(rowFor(PROPAGATION_ID)).getByTestId('restore-backup'));

    await waitFor(() => {
      expect(within(rowFor(REMOVAL_ID)).getByTestId('restore-backup-result')).toBeInTheDocument();
    });
    expect(
      within(rowFor(PROPAGATION_ID)).queryByTestId('restore-backup-result')
    ).not.toBeInTheDocument();
  });

  // An undo that failed can have changed files first, on the machine it stopped on.
  it('reads the backups again after a failed restore', async () => {
    await renderList([set()], { undo: { body: { error: 'nope', code: 'INTERNAL' }, status: 500 } });
    const reads = () =>
      scenario.fetchMock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === 'GET').length;
    const before = reads();

    await userEvent.click(within(rowFor(REMOVAL_ID)).getByTestId('restore-backup'));

    await within(rowFor(REMOVAL_ID)).findByTestId('restore-backup-error');
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it('reports a failed restore instead of leaving the row unchanged', async () => {
    await renderList([set()], { undo: { body: { error: 'nope', code: 'INTERNAL' }, status: 500 } });

    await userEvent.click(within(rowFor(REMOVAL_ID)).getByTestId('restore-backup'));

    await waitFor(() => {
      expect(within(rowFor(REMOVAL_ID)).getByTestId('restore-backup-error')).toHaveTextContent(
        en.library.backups.restoreError
      );
    });
    expect(
      within(rowFor(REMOVAL_ID)).queryByTestId('restore-backup-result')
    ).not.toBeInTheDocument();
  });

  /*
    Every row, pinned or not. Ordinary sets became purgeable here for the first
    time, and one click destroying a recoverable copy — because nothing happened
    to pin it — is the asymmetry this screen must not inherit.
  */
  it('asks twice before deleting an unpinned set', async () => {
    await renderList([set({ pinned: false })]);

    const row = rowFor(REMOVAL_ID);
    await userEvent.click(within(row).getByTestId('purge-backup'));

    expect(within(row).getByTestId('purge-backup-confirm')).toBeInTheDocument();
    expect(
      scenario.fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')
    ).toHaveLength(0);

    await userEvent.click(within(row).getByTestId('purge-backup-confirm'));

    await waitFor(() => {
      expect(
        scenario.fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')
      ).toHaveLength(1);
    });
  });

  it('lets the confirm be backed out of without deleting anything', async () => {
    await renderList([set()]);

    const row = rowFor(REMOVAL_ID);
    await userEvent.click(within(row).getByTestId('purge-backup'));
    await userEvent.click(within(row).getByTestId('purge-backup-cancel'));

    expect(within(row).getByTestId('purge-backup')).toBeInTheDocument();
    expect(
      scenario.fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')
    ).toHaveLength(0);
  });

  // A failed purge that says nothing is indistinguishable from one that worked,
  // and the set is still on disk counting against the retention budget.
  it('reports a failed purge on the row it was asked for', async () => {
    await renderList([set()], {
      purge: { body: { error: 'nope', code: 'INTERNAL' }, status: 500 },
    });

    const row = rowFor(REMOVAL_ID);
    await userEvent.click(within(row).getByTestId('purge-backup'));
    await userEvent.click(within(row).getByTestId('purge-backup-confirm'));

    await waitFor(() => {
      expect(within(rowFor(REMOVAL_ID)).getByTestId('purge-backup-error')).toHaveTextContent(
        en.library.backups.purgeError
      );
    });
  });

  describe('when two purges overlap', () => {
    async function confirmPurge(backupId: string) {
      await userEvent.click(within(rowFor(backupId)).getByTestId('purge-backup'));
      await userEvent.click(within(rowFor(backupId)).getByTestId('purge-backup-confirm'));
    }

    it('keeps each one pending, then failed, on its own row', async () => {
      await renderList([set(), set({ backupId: PROPAGATION_ID, operation: 'propagation' })]);
      const purgeEndpoint = createFakePurgeEndpoint().install();

      await confirmPurge(REMOVAL_ID);
      await confirmPurge(PROPAGATION_ID);
      await waitFor(() =>
        expect(purgeEndpoint.openPurges()).toEqual([PROPAGATION_ID, REMOVAL_ID].sort())
      );
      expect(within(rowFor(REMOVAL_ID)).getByTestId('purge-backup')).toBeDisabled();

      purgeEndpoint.fail(REMOVAL_ID);
      expect(
        await within(rowFor(REMOVAL_ID)).findByTestId('purge-backup-error')
      ).toBeInTheDocument();
      expect(within(rowFor(PROPAGATION_ID)).queryByTestId('purge-backup-error')).toBeNull();

      purgeEndpoint.fail(PROPAGATION_ID);
      expect(
        await within(rowFor(PROPAGATION_ID)).findByTestId('purge-backup-error')
      ).toBeInTheDocument();
      expect(within(rowFor(REMOVAL_ID)).getByTestId('purge-backup-error')).toBeInTheDocument();
    });

    it('leaves the confirmation open on another row when one finishes', async () => {
      await renderList([set(), set({ backupId: PROPAGATION_ID, operation: 'propagation' })]);
      const purgeEndpoint = createFakePurgeEndpoint().install();

      await confirmPurge(REMOVAL_ID);
      await userEvent.click(within(rowFor(PROPAGATION_ID)).getByTestId('purge-backup'));
      await waitFor(() => expect(purgeEndpoint.openPurges()).toEqual([REMOVAL_ID]));
      purgeEndpoint.fail(REMOVAL_ID);
      await within(rowFor(REMOVAL_ID)).findByTestId('purge-backup-error');

      expect(
        within(rowFor(PROPAGATION_ID)).getByTestId('purge-backup-confirm')
      ).toBeInTheDocument();
    });
  });

  it('says so when nothing is being held', async () => {
    await renderList([]);

    expect(screen.getByTestId('backup-list-empty')).toHaveTextContent(en.library.backups.empty);
  });

  // Bulk actions are one misclick across every location the app writes into, so
  // their absence is a stated decision rather than an oversight.
  it('offers no bulk restore or bulk purge', async () => {
    await renderList([set(), set({ backupId: PROPAGATION_ID, operation: 'propagation' })]);

    expect(screen.getByTestId('backup-list')).toHaveTextContent(en.library.backups.bulkHint);
    expect(screen.getAllByTestId('purge-backup')).toHaveLength(2);
    expect(screen.getAllByTestId('restore-backup')).toHaveLength(2);
  });
});

/*
  Backups live on the machine that owned the file, so the page is grouped by
  machine rather than merged. A flat list would invite reading one machine's
  history as the whole picture, and — since the retention budget applies to each
  store on its own — as one budget when it is several.
*/
describe('BackupList across machines', () => {
  it('groups rows by the machine that holds them', async () => {
    await renderList([
      set(),
      set({ backupId: PROPAGATION_ID, environmentId: 'wsl-ubuntu', operation: 'propagation' }),
    ]);

    const machines = screen.getAllByTestId('backup-machine');
    expect(machines.map((machine) => machine.dataset.environmentId)).toEqual([
      'local',
      'wsl-ubuntu',
    ]);
  });

  it('keeps an offline machine listed with restore disabled and the reason stated', async () => {
    await renderList(
      [
        set({
          backupId: PROPAGATION_ID,
          environmentId: 'wsl-ubuntu',
          availability: 'environment-offline',
          manifestReadable: false,
        }),
      ],
      { unreachable: ['wsl-ubuntu'] }
    );

    const row = rowFor(PROPAGATION_ID);
    expect(within(row).getByTestId('restore-backup')).toBeDisabled();
    expect(within(row).getByTestId('backup-unavailable')).toHaveTextContent(
      en.library.backups.unavailableOffline
    );
    // The index knows a set exists, never what is in it: printing "0 entries"
    // would state as fact the one thing an index row cannot know.
    expect(within(row).queryByTestId('backup-contents')).not.toBeInTheDocument();
    expect(screen.getByTestId('backup-unreachable')).toBeInTheDocument();
  });

  it('refuses to offer a restore for a set that lost its manifest', async () => {
    await renderList([set({ availability: 'manifest-missing', manifestReadable: false })]);

    const row = rowFor(REMOVAL_ID);
    expect(within(row).getByTestId('restore-backup')).toBeDisabled();
    expect(within(row).getByTestId('backup-unavailable')).toHaveTextContent(
      en.library.backups.unavailableManifest
    );
    // Purge still works — the bytes are real and still cost disk.
    expect(within(row).getByTestId('purge-backup')).toBeEnabled();
  });

  it('reports a restore against the machine the response names', async () => {
    // Same backup id on two machines: ids are minted per store, so keying the
    // result on the id alone would render it on the wrong machine's row.
    await renderList([set(), set({ environmentId: 'wsl-ubuntu' })]);

    const remote = screen
      .getAllByTestId('backup-row')
      .find((candidate) => candidate.closest('[data-environment-id="wsl-ubuntu"]'));
    if (!remote) throw new Error('No row rendered for the remote machine.');
    await userEvent.click(within(remote).getByTestId('restore-backup'));

    await waitFor(() => {
      expect(screen.getAllByTestId('restore-backup-result')).toHaveLength(1);
    });
    const local = screen
      .getAllByTestId('backup-row')
      .find((candidate) => candidate.closest('[data-environment-id="local"]'));
    expect(within(local as HTMLElement).getByTestId('restore-backup-result')).toBeInTheDocument();
  });

  it('reports both restores when two rows overlap', async () => {
    await renderList([set(), set({ environmentId: 'wsl-ubuntu' })]);
    const undoEndpoint = createFakeUndoEndpoint().install();
    const machine = (environmentId: string): HTMLElement => {
      const section = screen
        .getAllByTestId('backup-machine')
        .find((candidate) => candidate.dataset.environmentId === environmentId);
      if (!section) throw new Error(`No section rendered for machine "${environmentId}".`);
      return section;
    };

    await userEvent.click(within(machine('local')).getByTestId('restore-backup'));
    await userEvent.click(within(machine('wsl-ubuntu')).getByTestId('restore-backup'));
    await waitFor(() => expect(undoEndpoint.openMachines()).toEqual(['local', 'wsl-ubuntu']));
    undoEndpoint.fail('local');
    undoEndpoint.succeed('wsl-ubuntu', REMOVAL_ID);

    expect(
      await within(machine('wsl-ubuntu')).findByTestId('restore-backup-result')
    ).toBeInTheDocument();
    expect(await within(machine('local')).findByTestId('restore-backup-error')).toBeInTheDocument();
  });
});
