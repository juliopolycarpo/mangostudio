import { describe, expect, it, jest } from 'bun:test';

import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/Menu';
import { SplitButton } from '@/components/ui/SplitButton';

import { render } from '../../../support/harness/render';

function MenuHarness({
  onSelect = jest.fn(),
  disabledSecond = false,
}: {
  readonly onSelect?: (item: string) => void;
  readonly disabledSecond?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button">outside</button>
      <Menu
        open={open}
        onOpenChange={setOpen}
        trigger={(props) => (
          <button type="button" aria-label="More actions" {...props}>
            ...
          </button>
        )}
      >
        <MenuItem onSelect={() => onSelect('first')}>First action</MenuItem>
        <MenuItem disabled={disabledSecond} onSelect={() => onSelect('second')}>
          Second action
        </MenuItem>
        <MenuSeparator />
        <MenuItem checked onSelect={() => onSelect('toggle')}>
          Toggled action
        </MenuItem>
      </Menu>
    </div>
  );
}

describe('Menu', () => {
  it('shows the whole text of an entry, whatever its length', async () => {
    const user = userEvent.setup();
    render(<MenuHarness />);

    await user.click(screen.getByRole('button', { name: 'More actions' }));

    expect(screen.getByRole('menu')).toHaveClass('w-max');
    const entry = screen.getByRole('menuitem', { name: 'First action' });
    // A fixed height or an ellipsis would hide the end of a long translation.
    expect(entry).not.toHaveClass('h-8');
    expect(entry.querySelector('.truncate')).toBeNull();
  });

  it('exposes menu semantics and opens from its trigger', async () => {
    const user = userEvent.setup();
    render(<MenuHarness />);

    const trigger = screen.getByRole('button', { name: 'More actions' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    await user.click(trigger);

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menu')).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'First action' })).toBeVisible();
    expect(screen.getByRole('menuitemcheckbox', { name: 'Toggled action' })).toBeChecked();
    expect(screen.getByRole('separator')).toBeInTheDocument();
  });

  it('runs the selected action', async () => {
    const user = userEvent.setup();
    const onSelect = jest.fn();
    render(<MenuHarness onSelect={onSelect} />);

    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'First action' }));

    expect(onSelect).toHaveBeenCalledWith('first');
  });

  it('closes on Escape and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    render(<MenuHarness />);

    const trigger = screen.getByRole('button', { name: 'More actions' });
    await user.click(trigger);
    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it('closes when a pointer lands outside the menu', async () => {
    const user = userEvent.setup();
    render(<MenuHarness />);

    await user.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menu')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'outside' }));

    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
  });

  it('moves focus across enabled items with the arrow keys', async () => {
    const user = userEvent.setup();
    render(<MenuHarness />);

    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'First action' })).toHaveFocus();

    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Second action' })).toHaveFocus();

    await user.keyboard('{ArrowUp}');
    expect(screen.getByRole('menuitem', { name: 'First action' })).toHaveFocus();

    // Wrapping backwards from the first item lands on the last one.
    await user.keyboard('{ArrowUp}');
    expect(screen.getByRole('menuitemcheckbox', { name: 'Toggled action' })).toHaveFocus();
  });

  it('skips disabled items while arrowing', async () => {
    const user = userEvent.setup();
    render(<MenuHarness disabledSecond />);

    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.keyboard('{ArrowDown}{ArrowDown}');

    expect(screen.getByRole('menuitemcheckbox', { name: 'Toggled action' })).toHaveFocus();
  });
});

describe('Menu focus after a choice', () => {
  /** A menu whose items open a dialog, move focus themselves, or toggle. */
  function FocusHarness() {
    const [open, setOpen] = useState(false);
    const [confirming, setConfirming] = useState(false);
    const [checked, setChecked] = useState(false);
    return (
      <>
        <textarea aria-label="Composer" />
        <Menu
          open={open}
          onOpenChange={setOpen}
          trigger={(props) => (
            <button type="button" {...props}>
              Actions
            </button>
          )}
        >
          <MenuItem checked={checked} onSelect={() => setChecked(!checked)}>
            Prune
          </MenuItem>
          <MenuItem
            onSelect={() => {
              setOpen(false);
              setConfirming(true);
            }}
          >
            Delete
          </MenuItem>
          <MenuItem
            onSelect={() => {
              setOpen(false);
              screen.getByLabelText('Composer').focus();
            }}
          >
            Paste
          </MenuItem>
        </Menu>
        {confirming ? (
          <ConfirmDialog
            title="Delete it?"
            description="It is gone after this."
            confirmLabel="Confirm"
            cancelLabel="Cancel"
            onConfirm={() => setConfirming(false)}
            onCancel={() => setConfirming(false)}
          />
        ) : null}
      </>
    );
  }

  const focused = () => {
    const active = document.activeElement;
    if (!active?.isConnected || active === document.body) return 'nothing on the page';
    return active.getAttribute('aria-label') ?? active.textContent;
  };

  async function chooseWithKeyboard(presses: string) {
    const user = userEvent.setup();
    render(<FocusHarness />);
    await user.tab();
    await user.tab();
    await user.keyboard(`{Enter}${presses}{Enter}`);
    return user;
  }

  it('comes back to the trigger when a dialog opened from an item closes', async () => {
    const user = await chooseWithKeyboard('{ArrowDown}{ArrowDown}');
    await screen.findByRole('dialog', { name: 'Delete it?' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    expect(focused(), 'control with focus').toBe('Actions');
  });

  it('leaves focus where the chosen action put it', async () => {
    await chooseWithKeyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());

    expect(focused(), 'control with focus').toBe('Composer');
  });

  it('stays on a toggle, whose menu stays open', async () => {
    await chooseWithKeyboard('{ArrowDown}');

    expect(screen.getByRole('menuitemcheckbox', { name: 'Prune' })).toBeChecked();
    expect(focused(), 'control with focus').toBe('Prune');
  });
});

function SplitButtonHarness({
  onPrimary = jest.fn(),
  onSecondary = jest.fn(),
  disabled = false,
  menuDisabled = false,
  loading = false,
}: {
  readonly onPrimary?: () => void;
  readonly onSecondary?: () => void;
  readonly disabled?: boolean;
  readonly menuDisabled?: boolean;
  readonly loading?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <SplitButton
      onClick={onPrimary}
      disabled={disabled}
      menuDisabled={menuDisabled}
      loading={loading}
      menuLabel="More commit actions"
      open={open}
      onOpenChange={setOpen}
      menu={<MenuItem onSelect={onSecondary}>Commit and push</MenuItem>}
    >
      Commit
    </SplitButton>
  );
}

describe('SplitButton', () => {
  it('runs the primary action without opening the menu', async () => {
    const user = userEvent.setup();
    const onPrimary = jest.fn();
    render(<SplitButtonHarness onPrimary={onPrimary} />);

    await user.click(screen.getByRole('button', { name: 'Commit' }));

    expect(onPrimary).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('opens the variant menu from the chevron', async () => {
    const user = userEvent.setup();
    const onPrimary = jest.fn();
    const onSecondary = jest.fn();
    render(<SplitButtonHarness onPrimary={onPrimary} onSecondary={onSecondary} />);

    await user.click(screen.getByRole('button', { name: 'More commit actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Commit and push' }));

    expect(onSecondary).toHaveBeenCalledTimes(1);
    expect(onPrimary).not.toHaveBeenCalled();
  });

  it('keeps the menu reachable when the primary action is blocked', () => {
    render(<SplitButtonHarness disabled />);

    expect(screen.getByRole('button', { name: 'Commit' })).toBeDisabled();
    // The menu holds actions with their own preconditions, so a blocked primary
    // action must not seal them off.
    expect(screen.getByRole('button', { name: 'More commit actions' })).toBeEnabled();
  });

  // One control, one colour: a blocked primary half is the neutral grey of any
  // disabled button, so the chevron beside it must not stay the only mango in
  // the region.
  it('draws both halves in the accent while the primary action is available', () => {
    render(<SplitButtonHarness />);

    const chevron = screen.getByRole('button', { name: 'More commit actions' });
    expect(chevron.className).toContain('bg-accent');
    expect(chevron.className).toContain('border-accent-pressed');
  });

  it('drops the chevron to the secondary look while the primary half is blocked', () => {
    render(<SplitButtonHarness disabled />);

    const chevron = screen.getByRole('button', { name: 'More commit actions' });
    expect(chevron.className).not.toContain('bg-accent');
    expect(chevron.className).toContain('bg-control');
    // The secondary variant brings its own stroke; an accent edge would repaint it.
    expect(chevron.className).not.toContain('border-accent-pressed');
  });

  it('keeps the accent across the divider while the primary half is loading', () => {
    render(<SplitButtonHarness disabled loading menuDisabled />);

    const chevron = screen.getByRole('button', { name: 'More commit actions' });
    expect(chevron).toBeDisabled();
    // `aria-busy` is what exempts a disabled button from turning grey.
    expect(chevron).toHaveAttribute('aria-busy', 'true');
    expect(chevron.className).toContain('bg-accent');
    expect(chevron.className).toContain('border-accent-pressed');
  });
});
