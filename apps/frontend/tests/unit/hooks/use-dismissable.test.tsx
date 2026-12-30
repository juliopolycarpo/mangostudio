/**
 * Where focus is after a popover closes. The browser's own part, moving focus
 * on a real press, is in `tests/browser-smoke/menu-focus.spec.ts`.
 */

import { describe, expect, it } from 'bun:test';

import userEvent from '@testing-library/user-event';
import { useState } from 'react';

import { Dialog } from '@/components/ui/Dialog';
import { useDismissable } from '@/hooks/use-dismissable';

import { render, screen, waitFor } from '../../support/harness/render';

function Popover() {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  const { containerRef, triggerRef, onKeyDown } = useDismissable(open, () => setOpen(false));
  return (
    <>
      <textarea aria-label="Draft" />
      <p>Page text</p>
      {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- The hook listens on the wrapper. */}
      <div ref={containerRef} onKeyDown={onKeyDown}>
        <button ref={triggerRef} type="button" onClick={() => setOpen(!open)}>
          Trigger
        </button>
        {open ? (
          <div>
            <p>Heading</p>
            <button type="button" onClick={() => setOpen(false)}>
              Choose
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setOpened(true);
              }}
            >
              Open dialog
            </button>
          </div>
        ) : null}
      </div>
      {opened ? <Dialog title="Opened" onClose={() => setOpened(false)} /> : null}
    </>
  );
}

function focusedName(): string {
  const active = document.activeElement;
  if (!active || active === document.body) return 'nothing on the page';
  return active.getAttribute('aria-label') ?? active.textContent ?? active.tagName;
}

async function expectFocus(expected: string): Promise<void> {
  await waitFor(() => expect(focusedName(), 'control with focus').toBe(expected));
}

async function openPopover() {
  const user = userEvent.setup();
  render(<Popover />);
  await user.click(screen.getByRole('button', { name: 'Trigger' }));
  expect(screen.getByText('Heading')).toBeInTheDocument();
  return user;
}

const panel = () => screen.queryByText('Heading');

describe('focus after a popover closes', () => {
  it('goes back to the trigger after a choice with the keyboard', async () => {
    const user = await openPopover();
    await user.tab();
    await expectFocus('Choose');
    await user.keyboard('{Enter}');

    expect(panel()).not.toBeInTheDocument();
    await expectFocus('Trigger');
  });

  it('goes back to the trigger on Escape from inside the panel', async () => {
    const user = await openPopover();
    await user.tab();
    await user.keyboard('{Escape}');

    expect(panel()).not.toBeInTheDocument();
    await expectFocus('Trigger');
  });

  it('goes back to the trigger after a press on nothing that takes focus', async () => {
    const user = await openPopover();
    await user.click(screen.getByText('Page text'));

    expect(panel()).not.toBeInTheDocument();
    await expectFocus('Trigger');
  });

  it('stays on the control that a press outside landed on', async () => {
    const user = await openPopover();
    await user.click(screen.getByLabelText('Draft'));

    expect(panel()).not.toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expectFocus('Draft');
  });

  it('is in the dialog a choice opened, and on the trigger once that closes', async () => {
    const user = await openPopover();
    await user.click(screen.getByRole('button', { name: 'Open dialog' }));
    const dialog = await screen.findByRole('dialog', { name: 'Opened' });
    expect(dialog.contains(document.activeElement), 'focus inside the dialog').toBe(true);

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await expectFocus('Trigger');
  });

  it('lets Escape close the panel after a press on its heading', async () => {
    const user = await openPopover();
    await user.click(screen.getByText('Heading'));
    await expectFocus('Trigger');
    expect(panel()).toBeInTheDocument();
    await user.keyboard('{Escape}');

    expect(panel()).not.toBeInTheDocument();
  });
});
