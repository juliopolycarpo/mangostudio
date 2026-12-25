/**
 * What the removal panel says happened.
 *
 * An apply stops at its first failure, so a run can end with copies that were
 * never reached and copies that were put back. Both were shown to the user as
 * scheduled for removal, and a panel that lists neither reads as though they
 * are gone.
 */

import { describe, expect, it, spyOn } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type { PropagationUndo, RemovalApply } from '@mangostudio/shared/library';

import { RemovalResultPanel } from '../../../../src/features/library/components/RemovalResultPanel';
import { render, screen } from '../../../support/harness/render';
import { backupUndoIn, byPosition } from './fixtures';

function panelOf(result: RemovalApply, backupUndo = backupUndoIn()) {
  return render(
    <RemovalResultPanel
      environmentName={(id: string) => `machine ${id}`}
      result={result}
      backupUndo={backupUndo}
    />
  );
}

const stoppedShort: RemovalApply = {
  partial: false,
  backups: [],
  removed: [],
  kept: [
    {
      resourceKey: 'skill:gh',
      environmentId: 'local',
      locationId: 'agents-skills',
      reason: 'rolled-back',
    },
    {
      resourceKey: 'skill:gh',
      environmentId: 'local',
      locationId: 'mango-skills',
      reason: 'not-attempted',
    },
    {
      resourceKey: 'skill:gh',
      environmentId: 'local',
      locationId: 'codex-skills',
      reason: 'user-kept',
    },
  ],
  failed: [
    {
      resourceKey: 'skill:gh',
      environmentId: 'local',
      locationId: 'claude-skills',
      reason: 'remove-failed',
      message: 'disk went away',
    },
  ],
};

describe('RemovalResultPanel', () => {
  it('accounts for the copies the run never reached or put back', () => {
    panelOf(stoppedShort);

    const rows = screen.getAllByTestId('kept-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(en.library.removalKeptReason['rolled-back']);
    expect(rows[1]).toHaveTextContent(en.library.removalKeptReason['not-attempted']);
  });

  it('stays quiet about the copies the user chose to keep', () => {
    panelOf(stoppedShort);

    // The user unchecked this one. Repeating it back as an outcome would bury
    // the two rows that are actually news.
    expect(screen.queryByText(en.library.removalKeptReason['user-kept'])).not.toBeInTheDocument();
  });

  it('puts what happened and the way back before the lists', () => {
    panelOf({
      partial: false,
      backups: [{ environmentId: 'local', backupId: 'backup-a' }],
      removed: [
        {
          resourceKey: 'skill:gh',
          environmentId: 'local',
          locationId: 'claude-skills',
          path: '/home/user/.claude/skills/gh',
          contentHash: 'a3f9c1',
          lastCopy: false,
        },
      ],
      kept: [],
      failed: [],
    });

    const order = [
      screen.getByText(en.library.removal.removedCount.replace('{count}', '1')),
      screen.getByTestId('removal-undo-button'),
      screen.getByTestId('removed-row'),
    ];
    expect([...order].sort(byPosition)).toEqual(order);
  });

  it('says nothing was removed rather than nothing was written', () => {
    panelOf({ partial: false, backups: [], removed: [], kept: [], failed: [] });

    expect(screen.getByText(en.library.removal.resultNone)).toBeInTheDocument();
    expect(screen.queryByText(en.library.result.none)).not.toBeInTheDocument();
  });

  it('keeps one handle restored while another still fails', () => {
    const twoMachines: RemovalApply = {
      partial: false,
      backups: [
        { environmentId: 'local', backupId: 'backup-a' },
        { environmentId: 'wsl-ubuntu', backupId: 'backup-b' },
      ],
      removed: [],
      kept: [],
      failed: [],
    };
    const restored: PropagationUndo = {
      environmentId: 'local',
      backupId: 'backup-a',
      restored: [{ locationId: 'claude-skills', destinationPath: '/home/user/.claude/skills/gh' }],
      removed: [],
      skipped: [],
    };

    panelOf(
      twoMachines,
      backupUndoIn({
        local: { status: 'done', result: restored },
        'wsl-ubuntu': { status: 'failed' },
      })
    );

    // Machine A's confirmation stays up rather than resetting because machine
    // B's mutation state changed.
    expect(screen.getByTestId('removal-undo-result')).toBeInTheDocument();
    // Machine B's error renders once, on its own handle, not on both.
    expect(screen.getAllByText(en.library.result.undoError)).toHaveLength(1);
    expect(screen.getAllByTestId('removal-undo-button')).toHaveLength(1);
  });

  // The same location exists on every machine, so the machine is the only thing
  // that tells the rows apart, on screen and in their React keys.
  it('names the machine on every row of a removal that spanned two', () => {
    const consoleError = spyOn(console, 'error').mockImplementation(() => undefined);
    const onBoth = <Row,>(row: Row) =>
      ['local', 'wsl-ubuntu'].map((environmentId) => ({ ...row, environmentId }));
    const copy = { resourceKey: 'skill:gh', locationId: 'claude-skills' } as const;

    try {
      panelOf({
        partial: true,
        backups: [],
        removed: onBoth({
          ...copy,
          path: '/home/dev/.claude/skills/gh',
          contentHash: 'a3f9c1',
          lastCopy: false,
        }),
        failed: onBoth({ ...copy, reason: 'remove-failed' as const, message: 'disk went away' }),
        kept: onBoth({ ...copy, reason: 'not-attempted' as const }),
      });

      for (const rowId of ['removed-row', 'failed-row', 'kept-row']) {
        const [local, remote] = screen.getAllByTestId(rowId);
        expect(local).toHaveTextContent('machine local');
        expect(remote).toHaveTextContent('machine wsl-ubuntu');
      }
      // React reports a duplicate key here.
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});
