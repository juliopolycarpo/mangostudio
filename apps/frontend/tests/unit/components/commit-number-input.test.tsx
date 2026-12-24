/**
 * What `CommitNumberInput` adds for the settings pages: clamping and unsetting.
 * Drafts, Enter and Escape are covered through `ToolParameterField`.
 */

import { describe, expect, it, jest } from 'bun:test';

import { CommitNumberInput } from '../../../src/components/settings/CommitNumberInput';
import { fireEvent, render, screen } from '../../support/harness/render';

function commitDraft(draft: string): void {
  const input = screen.getByRole('spinbutton');
  fireEvent.change(input, { target: { value: draft } });
  fireEvent.blur(input);
}

describe('CommitNumberInput', () => {
  for (const [draft, committed] of [
    ['0', 2],
    ['7', 7],
    ['99', 10],
  ] as const) {
    it(`commits ${committed} for ${draft} when clamping to 2..10`, () => {
      const onCommit = jest.fn();
      render(<CommitNumberInput id="n" value={5} min={2} max={10} clamp onCommit={onCommit} />);
      commitDraft(draft);
      expect(onCommit.mock.calls).toEqual([[committed]]);
    });
  }

  it('keeps the draft open while an IME is composing', () => {
    const onCommit = jest.fn();
    render(<CommitNumberInput id="n" value={5} onCommit={onCommit} />);
    const input = screen.getByRole('spinbutton');
    fireEvent.change(input, { target: { value: '7' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(onCommit).not.toHaveBeenCalled();
    expect(input).toHaveValue(7);
  });

  it('commits nothing when the field is left untouched', () => {
    const onCommit = jest.fn();
    render(<CommitNumberInput id="n" value={5} min={2} max={10} clamp onCommit={onCommit} />);
    fireEvent.focus(screen.getByRole('spinbutton'));
    fireEvent.blur(screen.getByRole('spinbutton'));
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('reports an emptied field through onClear, once there was a value to clear', () => {
    const onClear = jest.fn();
    const onCommit = jest.fn();
    const { rerender } = render(
      <CommitNumberInput id="n" value={5} onCommit={onCommit} onClear={onClear} />
    );
    commitDraft('');
    expect(onClear).toHaveBeenCalledTimes(1);

    rerender(<CommitNumberInput id="n" value="" onCommit={onCommit} onClear={onClear} />);
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '3' } });
    commitDraft('');
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
  });
});
