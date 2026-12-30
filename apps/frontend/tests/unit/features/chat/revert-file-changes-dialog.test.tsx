/**
 * The confirmation has to tell the truth before the user commits to it: a turn
 * whose shell or MCP writes were never checkpointed must say so where the
 * decision is made, not only in the result afterwards.
 */

import { describe, expect, it, jest } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { RevertFileChangesDialog } from '@/features/chat/components/RevertFileChangesDialog';

import { render } from '../../../support/harness/render';

const labels = en.chat.fileCheckpoints;

function renderDialog(
  uncheckpointedSources?: ReadonlyArray<'shell' | 'mcp'>,
  includesShellCapture?: boolean
) {
  return render(
    <RevertFileChangesDialog
      isReverting={false}
      uncheckpointedSources={uncheckpointedSources}
      includesShellCapture={includesShellCapture}
      onConfirm={jest.fn()}
      onCancel={jest.fn()}
    />
  );
}

describe('RevertFileChangesDialog', () => {
  it('renders no warning when the manifest covered the turn', () => {
    renderDialog([]);

    expect(screen.getByText(labels.confirmTitle)).toBeTruthy();
    expect(screen.queryByText(labels.uncheckpointedShell)).toBeNull();
    expect(screen.queryByText(labels.uncheckpointedMcp)).toBeNull();
    expect(screen.queryByText(labels.uncheckpointedBoth)).toBeNull();
  });

  it('names the shell writes it will leave in place', () => {
    renderDialog(['shell']);

    expect(screen.getByText(labels.uncheckpointedShell)).toBeTruthy();
    expect(screen.queryByText(labels.uncheckpointedMcp)).toBeNull();
  });

  it('names MCP tools without claiming they wrote', () => {
    renderDialog(['mcp']);

    expect(screen.getByText(labels.uncheckpointedMcp)).toBeTruthy();
    expect(screen.queryByText(labels.uncheckpointedShell)).toBeNull();
  });

  it('combines both sources into one sentence', () => {
    renderDialog(['shell', 'mcp']);

    expect(screen.getByText(labels.uncheckpointedBoth)).toBeTruthy();
  });

  it('warns that a revert may undo another program’s edits only when shell captures are in it', () => {
    renderDialog([], true);

    expect(screen.getByText(labels.shellCaptureNote)).toBeTruthy();
  });

  it.each([
    ['a turn with no shell capture', [], false],
    ['a turn whose preview did not say', undefined, undefined],
    ['an MCP-only turn', ['mcp'] as const, false],
  ])('says nothing about concurrent writers for %s', (_name, sources, includesShellCapture) => {
    renderDialog(sources, includesShellCapture);

    // The sentence would be false here: no row came from a before/after comparison.
    expect(document.body.textContent ?? '').not.toContain(labels.shellCaptureNote);
    expect(document.body.textContent ?? '').not.toMatch(/another program/i);
  });

  it('names the files somebody else changed during the turn', () => {
    const paths = ['/home/me/project/todo.md', '/home/me/project/src/index.ts'];
    render(
      <RevertFileChangesDialog
        isReverting={false}
        pathsChangedByOthers={paths}
        onConfirm={jest.fn()}
        onCancel={jest.fn()}
      />
    );

    expect(screen.getByText(labels.changedByOthersNote)).toBeTruthy();
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(paths);
  });

  it('says nothing about other changes when there were none', () => {
    renderDialog([]);

    expect(screen.queryByText(labels.changedByOthersNote)).toBeNull();
  });

  it('cannot be dismissed while the revert is running', async () => {
    const onCancel = jest.fn();
    render(<RevertFileChangesDialog isReverting onConfirm={jest.fn()} onCancel={onCancel} />);

    expect(screen.getByRole('button', { name: labels.cancel })).toBeDisabled();
    await userEvent.setup().keyboard('{Escape}');
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('renders no warning when the caller has no preview to pass', () => {
    renderDialog(undefined);

    expect(screen.getByText(labels.confirmTitle)).toBeTruthy();
    expect(screen.queryByText(labels.uncheckpointedBoth)).toBeNull();
  });

  it('offers only Close, and still lists the files, when nothing was recorded', async () => {
    const onCancel = jest.fn();
    render(
      <RevertFileChangesDialog
        isReverting={false}
        nothingRecorded
        uncheckpointedSources={['file']}
        unrecordedPaths={['/home/me/project/todo.md']}
        onConfirm={jest.fn()}
        onCancel={onCancel}
      />
    );

    expect(screen.queryByRole('button', { name: labels.confirmAction })).toBeNull();
    expect(screen.queryByRole('button', { name: labels.cancel })).toBeNull();
    expect(screen.getByRole('listitem').textContent).toBe('/home/me/project/todo.md');
    const closers = screen.getAllByRole('button', { name: labels.close });
    await userEvent.setup().click(closers.at(-1) as HTMLElement);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
