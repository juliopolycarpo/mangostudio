/**
 * The result panel and undo.
 *
 * Undo stays reachable because the realization usually arrives a minute after
 * the apply, and `partial: true` is the one case that has to shout: compensation
 * failed, so writes are still on disk.
 */

import { describe, expect, it, jest } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type {
  LibraryLocationId,
  PropagationApply,
  PropagationUndo,
} from '@mangostudio/shared/library';
import userEvent from '@testing-library/user-event';

import { ResultPanel } from '../../../../src/features/library/components/ResultPanel';
import { render, screen } from '../../../support/harness/render';
import { backupUndoIn, byPosition } from './fixtures';

const applied: PropagationApply = {
  backupId: 'backup-2026-07-27',
  backups: [{ environmentId: 'local', backupId: 'backup-2026-07-27' }],
  partial: false,
  applied: [
    {
      resourceKey: 'skill:gh',
      environmentId: 'local',
      locationId: 'claude-skills',
      operation: 'overwrite',
      destinationPath: '/home/dev/.claude/skills/gh',
      contentHash: 'a3f9c1',
    },
  ],
  skipped: [
    {
      resourceKey: 'skill:tdd',
      environmentId: 'local',
      locationId: 'codex-skills',
      reason: 'already-in-sync',
    },
  ],
  failed: [],
};

describe('ResultPanel', () => {
  it('offers undo with the backup the apply returned', async () => {
    const onUndo = jest.fn();
    render(
      <ResultPanel
        environmentName={(id: string) => id}
        result={applied}
        backupUndo={{ ...backupUndoIn(), undo: onUndo }}
      />
    );

    expect(screen.getByText(/backup-2026-07-27/)).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('undo-button'));

    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(onUndo).toHaveBeenCalledWith({ environmentId: 'local', backupId: 'backup-2026-07-27' });
  });

  it('reports what the undo restored and what it left alone', () => {
    const undone: PropagationUndo = {
      backupId: 'backup-2026-07-27',
      environmentId: 'local',
      restored: [{ locationId: 'claude-skills', destinationPath: '/home/dev/.claude/skills/gh' }],
      removed: [],
      skipped: [
        {
          locationId: 'codex-skills',
          destinationPath: '/home/dev/.codex/skills/gh',
          reason: 'changed-since-apply',
        },
      ],
    };

    render(
      <ResultPanel
        environmentName={(id: string) => id}
        result={applied}
        backupUndo={backupUndoIn({ local: { status: 'done', result: undone } })}
      />
    );

    expect(screen.getByTestId('undo-result')).toHaveTextContent('1');
    // A destination edited after the apply is deliberately not reverted, and
    // saying so is the difference between a safe undo and a surprising one.
    expect(screen.getByTestId('undo-result')).toHaveTextContent(
      en.library.result.undoSkipReason['changed-since-apply']
    );
    expect(screen.queryByTestId('undo-button')).not.toBeInTheDocument();
  });

  it('shouts when a failure could not be fully rolled back', () => {
    render(
      <ResultPanel
        environmentName={(id: string) => id}
        result={{
          ...applied,
          partial: true,
          failed: [
            {
              resourceKey: 'skill:gh',
              environmentId: 'local',
              locationId: 'codex-skills',
              reason: 'write-failed',
              message: 'EACCES',
            },
          ],
        }}
        backupUndo={backupUndoIn()}
      />
    );

    expect(screen.getByTestId('partial-warning')).toHaveTextContent(en.library.result.partial);
    expect(screen.getByTestId('failed-row')).toHaveTextContent(
      en.library.failureReason['write-failed']
    );
    // The machine names what it could not put back, such as the folder that
    // still holds the previous copy.
    expect(screen.getByTestId('failed-row')).toHaveTextContent('EACCES');
  });

  it('says nothing was written when a failure rolled back cleanly', () => {
    render(
      <ResultPanel
        environmentName={(id: string) => id}
        result={{
          partial: false,
          backups: [],
          applied: [],
          skipped: [],
          failed: [
            {
              resourceKey: 'skill:gh',
              environmentId: 'local',
              locationId: 'codex-skills',
              reason: 'verification-failed',
              message: 'hash mismatch',
            },
          ],
        }}
        backupUndo={backupUndoIn()}
      />
    );

    expect(screen.getByTestId('rolled-back')).toHaveTextContent(en.library.result.rolledBack);
    expect(screen.queryByTestId('partial-warning')).not.toBeInTheDocument();
  });

  it('names why each skipped destination was skipped', () => {
    render(
      <ResultPanel
        environmentName={(id: string) => id}
        result={applied}
        backupUndo={backupUndoIn()}
      />
    );

    expect(screen.getByTestId('skipped-row')).toHaveTextContent(
      en.library.skipReason['already-in-sync']
    );
  });

  it('puts what happened and Undo before the lists', () => {
    render(
      <ResultPanel
        environmentName={(id: string) => id}
        result={applied}
        backupUndo={backupUndoIn()}
      />
    );

    const summary = screen.getByText(en.library.result.writtenCount.replace('{count}', '1'));
    const order = [
      summary,
      screen.getByTestId('undo-button'),
      screen.getByTestId('applied-row'),
      screen.getByTestId('skipped-row'),
    ];
    expect([...order].sort(byPosition)).toEqual(order);
  });

  it('leaves out the places nobody selected', () => {
    const notSelected = (locationId: LibraryLocationId) => ({
      resourceKey: 'skill:alpha',
      environmentId: 'local',
      locationId,
      reason: 'user-skipped' as const,
    });
    const { rerender } = render(
      <ResultPanel
        environmentName={(id: string) => id}
        result={{ ...applied, skipped: [notSelected('codex-skills'), ...applied.skipped] }}
        backupUndo={backupUndoIn()}
      />
    );
    expect(screen.getAllByTestId('skipped-row').map((row) => row.textContent)).toEqual([
      expect.stringContaining('tdd'),
    ]);

    rerender(
      <ResultPanel
        environmentName={(id: string) => id}
        result={{
          ...applied,
          skipped: [notSelected('codex-skills'), notSelected('agents-skills')],
        }}
        backupUndo={backupUndoIn()}
      />
    );
    expect(screen.queryByText(en.library.result.skippedHeading)).not.toBeInTheDocument();
  });

  it('names the machine of each skipped copy', () => {
    render(
      <ResultPanel
        environmentName={(id: string) => `Machine ${id}`}
        result={{
          ...applied,
          skipped: ['local', 'wsl-ubuntu'].map((environmentId) => ({
            resourceKey: 'skill:tdd',
            environmentId,
            locationId: 'codex-skills',
            reason: 'already-in-sync' as const,
          })),
        }}
        backupUndo={backupUndoIn()}
      />
    );

    const [local, remote] = screen.getAllByTestId('skipped-row');
    expect(local).toHaveTextContent('Machine local');
    expect(remote).toHaveTextContent('Machine wsl-ubuntu');
  });

  it('names no machine for a divergence kept everywhere', () => {
    render(
      <ResultPanel
        environmentName={(id: string) => `Machine ${id}`}
        result={{
          ...applied,
          skipped: [
            {
              resourceKey: 'skill:tdd',
              environmentId: 'local',
              reason: 'divergence-acknowledged',
            },
          ],
        }}
        backupUndo={backupUndoIn()}
      />
    );

    expect(screen.getByTestId('skipped-row')).not.toHaveTextContent('Machine');
  });
});
