import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import { DEFAULT_WORKSPACE_SETTINGS } from '@mangostudio/shared/app-settings';
import { fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';

import { Dialog } from '../../../src/components/ui/Dialog';
import {
  onGithubCreatePrRequest,
  requestGithubCreatePr,
} from '../../../src/features/github/lib/github-panel-request';
import {
  RAIL_PANEL_REQUEST_WINDOW_MS,
  requestRailPanel,
} from '../../../src/features/workspace/rail/rail-panel-request';
import { railCollapsedStorageKey } from '../../../src/features/workspace/rail/rail-state';
import { act, render, screen } from '../../support/harness/render';
import {
  advanceTimersByTimeAsync,
  restoreRealTimers,
  useFakeTimers,
} from '../../support/harness/timers';

const mocks = {
  todos: [
    {
      content: 'Verify the workspace rail',
      status: 'in_progress' as const,
    },
  ],
};

void mock.module('../../../src/features/chat/hooks/use-chat-todos', () => ({
  useChatTodos: () => ({ data: { todos: mocks.todos, updatedAt: Date.now() } }),
}));

// Declared at module level rather than inline in the factory: Bun lint's
// `noComponentHookFactories` rejects a component defined inside a function.
// Counts mounts: opening a collapsed rail onto another panel must never mount this one first.
const gitPanelMounts = { count: 0 };
function GitPanelStub({ chatId }: { chatId: string }) {
  const [stashOpen, setStashOpen] = useState(false);
  useEffect(() => {
    gitPanelMounts.count += 1;
  }, []);
  return (
    <>
      <div data-testid="git-panel-content">{chatId}</div>
      <button type="button" onClick={() => setStashOpen(true)}>
        Stash
      </button>
      {stashOpen ? <Dialog title="Stash changes" onClose={() => setStashOpen(false)} /> : null}
    </>
  );
}

void mock.module('../../../src/features/workspace/GitPanel', () => ({ GitPanel: GitPanelStub }));

// Stubbed for the same reason as the Git panel: without this every rail test
// would mount the real GitHub panel and its queries just to click between dock
// buttons.
function GithubPanelStub({ chatId }: { chatId: string }) {
  return <div data-testid="github-panel-content">{chatId}</div>;
}

void mock.module('../../../src/features/github/components/GithubPanel', () => ({
  GithubPanel: GithubPanelStub,
}));

// Below the mocks, never as a static import: those are evaluated first and the
// rail would bind the real todo hook and the real git panel.
const { WorkspaceRail } = await import('../../../src/features/workspace/rail/WorkspaceRail');

/**
 * `vi.stubGlobal` / `vi.unstubAllGlobals` have no `bun test` equivalent, so the
 * harness's own `matchMedia` is captured once and put back in `afterEach`.
 */
const harnessMatchMedia = globalThis.matchMedia;

function setDesktopMediaQuery(matches: boolean) {
  globalThis.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  })) as unknown as typeof globalThis.matchMedia;
}

/**
 * The slot the chat page's composer hands the rail below `lg`. A rail given none
 * draws no trigger, so the mobile tests need a real element to portal into.
 */
function mountTriggerSlot(): HTMLElement {
  const slot = document.createElement('span');
  slot.dataset.testSlot = '';
  document.body.appendChild(slot);
  return slot;
}

function renderRail(overrides: Partial<React.ComponentProps<typeof WorkspaceRail>> = {}) {
  return render(
    <WorkspaceRail
      chatId="chat-1"
      workdir="/srv/projects/mango"
      settings={DEFAULT_WORKSPACE_SETTINGS.sidePanel}
      {...overrides}
    />
  );
}

describe('WorkspaceRail', () => {
  beforeEach(() => {
    window.localStorage.clear();
    gitPanelMounts.count = 0;
    setDesktopMediaQuery(true);
  });

  afterEach(() => {
    for (const slot of document.querySelectorAll('[data-test-slot]')) slot.remove();
    globalThis.matchMedia = harnessMatchMedia;
  });

  it('switches registry panels in configured order', async () => {
    const user = userEvent.setup();
    renderRail({
      settings: {
        ...DEFAULT_WORKSPACE_SETTINGS.sidePanel,
        panelOrder: ['todos', 'git'],
      },
    });

    expect(await screen.findByText('Verify the workspace rail')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Show Repository panel' }));
    // The Git panel body is a lazy chunk: it appears once its import settles.
    expect(await screen.findByTestId('git-panel-content')).toHaveTextContent('chat-1');
  });

  it('remembers the collapsed state per chat', async () => {
    const user = userEvent.setup();
    const view = renderRail();

    await user.click(screen.getByRole('button', { name: 'Collapse agent side panel' }));
    expect(screen.queryByTestId('git-panel-content')).not.toBeInTheDocument();
    expect(window.localStorage.getItem(railCollapsedStorageKey('chat-1'))).toBe('true');

    view.unmount();
    renderRail();
    expect(screen.queryByTestId('git-panel-content')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Show Repository panel' }));
    expect(await screen.findByTestId('git-panel-content')).toBeVisible();
    expect(window.localStorage.getItem(railCollapsedStorageKey('chat-1'))).toBeNull();
  });

  it('comes back to the panel that was open in each chat', async () => {
    const user = userEvent.setup();
    const settings = {
      ...DEFAULT_WORKSPACE_SETTINGS.sidePanel,
      panelOrder: ['git', 'todos'] as const,
    };
    const pressed = (panel: string) =>
      screen.getByRole('button', { name: `Show ${panel} panel` }).getAttribute('aria-pressed');
    const show = (chatId: string) =>
      renderRail({ chatId, settings: { ...settings, panelOrder: [...settings.panelOrder] } });

    const first = show('chat-1');
    await user.click(await screen.findByRole('button', { name: 'Show Task list panel' }));
    first.unmount();

    const other = show('chat-2');
    expect(pressed('Repository')).toBe('true');
    other.unmount();

    // The todo panel is offered only once the todos are read; the choice waits for them.
    show('chat-1');
    await screen.findByRole('button', { name: 'Show Task list panel' });
    expect(pressed('Task list')).toBe('true');
    expect(await screen.findByText('Verify the workspace rail')).toBeVisible();
  });

  it('moves to the first panel a picked folder brings, when no panel was chosen', () => {
    const view = renderRail({ workdir: null });
    const pressed = () =>
      screen
        .getAllByRole('button', { name: /^Show .* panel$/ })
        .filter((button) => button.getAttribute('aria-pressed') === 'true')
        .map((button) => button.getAttribute('aria-label'));
    expect(pressed()).not.toEqual(['Show Repository panel']);

    view.rerender(
      <WorkspaceRail
        chatId="chat-1"
        workdir="/srv/projects/mango"
        settings={DEFAULT_WORKSPACE_SETTINGS.sidePanel}
      />
    );

    expect(pressed()).toEqual(['Show Repository panel']);
  });

  it('keeps the panel in use when the first todo brings one that comes before it', async () => {
    const settings: typeof DEFAULT_WORKSPACE_SETTINGS.sidePanel = {
      ...DEFAULT_WORKSPACE_SETTINGS.sidePanel,
      panelOrder: ['todos', 'git'],
    };
    const todos = mocks.todos.splice(0);
    try {
      const view = renderRail({ settings });
      await userEvent.setup().click(await screen.findByRole('button', { name: 'Stash' }));

      mocks.todos.push(...todos);
      view.rerender(
        <WorkspaceRail chatId="chat-1" workdir="/srv/projects/mango" settings={settings} />
      );

      expect(screen.getByRole('button', { name: 'Show Task list panel' })).toBeVisible();
      expect(screen.getByRole('dialog', { name: 'Stash changes' })).toBeVisible();
    } finally {
      mocks.todos.splice(0, mocks.todos.length, ...todos);
    }
  });

  // The current-item mark says "this panel is open". Folded down to the dock,
  // nothing is open, and a mark on whichever panel happened to be selected read
  // as a choice the person never made.
  it('marks the open panel in the dock, and no panel while the rail is collapsed', async () => {
    const user = userEvent.setup();
    renderRail();

    const repository = screen.getByRole('button', { name: 'Show Repository panel' });
    expect(repository).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: 'Collapse agent side panel' }));

    for (const button of screen.getAllByRole('button', { name: /^Show .* panel$/ })) {
      expect(button).toHaveAttribute('aria-pressed', 'false');
    }
    expect(repository).not.toHaveClass('bg-fill-selected');

    // The icon the person presses next still opens that panel, and marks it.
    await user.click(repository);
    expect(screen.getByRole('button', { name: 'Show Repository panel' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
  });

  it('resizes from the keyboard and persists the clamped width', async () => {
    const user = userEvent.setup();
    const onWidthChange = jest.fn();
    renderRail({ onWidthChange });

    await user.type(
      screen.getByRole('separator', { name: 'Resize agent side panel' }),
      '{ArrowLeft}'
    );
    expect(onWidthChange).toHaveBeenCalledWith(376);
  });

  it('stops tracking the pointer once a drag is cancelled', () => {
    const onWidthChange = jest.fn();
    renderRail({ onWidthChange });
    const handle = screen.getByRole('separator', { name: 'Resize agent side panel' });

    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 500 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 460 });
    expect(handle).toHaveAttribute('aria-valuenow', '400');

    fireEvent.pointerCancel(handle, { pointerId: 1 });
    // `toHaveBeenCalledExactlyOnceWith` is a Vitest matcher `bun test` does not
    // have; the pair below asserts the same thing.
    expect(onWidthChange).toHaveBeenCalledTimes(1);
    expect(onWidthChange).toHaveBeenCalledWith(400);

    // Merely hovering the handle afterwards must not keep resizing the rail.
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 300 });
    expect(handle).toHaveAttribute('aria-valuenow', '400');
  });

  it('opens the same panels in a mobile slide-over', async () => {
    const user = userEvent.setup();
    setDesktopMediaQuery(false);
    renderRail({ triggerSlot: mountTriggerSlot() });

    expect(screen.queryByRole('dialog', { name: 'Agent side panel' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Open agent side panel' }));
    expect(screen.getByRole('dialog', { name: 'Agent side panel' })).toBeVisible();
    expect(await screen.findByTestId('git-panel-content')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Close agent side panel' }));
    expect(screen.queryByRole('dialog', { name: 'Agent side panel' })).not.toBeInTheDocument();
    // Closing hands focus back to the trigger that opened the drawer.
    expect(screen.getByRole('button', { name: 'Open agent side panel' })).toHaveFocus();
  });

  it('keeps the drawer open when Escape closes a dialog opened from its panel', async () => {
    const user = userEvent.setup();
    setDesktopMediaQuery(false);
    renderRail({ triggerSlot: mountTriggerSlot() });
    await user.click(screen.getByRole('button', { name: 'Open agent side panel' }));
    await user.click(await screen.findByRole('button', { name: 'Stash' }));
    expect(screen.getByRole('dialog', { name: 'Stash changes' })).toBeVisible();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Stash changes' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Agent side panel' })).toBeVisible();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Agent side panel' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open agent side panel' })).toHaveFocus();
  });

  it('keeps Tab inside the mobile drawer, in both directions', async () => {
    const user = userEvent.setup();
    setDesktopMediaQuery(false);
    renderRail({ triggerSlot: mountTriggerSlot() });
    await user.click(screen.getByRole('button', { name: 'Open agent side panel' }));
    const last = await screen.findByRole('button', { name: 'Stash' });
    const first = screen.getByRole('button', { name: 'Show Repository panel' });

    last.focus();
    await user.tab();
    expect(first).toHaveFocus();
    await user.tab({ shift: true });
    expect(last).toHaveFocus();
  });

  it('draws the mobile trigger into the composer slot, and nowhere else', () => {
    setDesktopMediaQuery(false);
    const slot = mountTriggerSlot();
    renderRail({ triggerSlot: slot });

    // A tool chip beside the composer's other controls: nothing floats over the
    // transcript, so the transcript keeps the composer's edges.
    const trigger = screen.getByRole('button', { name: 'Open agent side panel' });
    expect(slot).toContainElement(trigger);
    expect(trigger.className).toContain('composer-tool-chip');
    expect(trigger.className).not.toContain('absolute');
    expect(trigger.className).not.toContain('fixed');
  });

  it('draws no trigger below lg when the page offers no slot', () => {
    setDesktopMediaQuery(false);
    renderRail();

    expect(screen.queryByRole('button', { name: 'Open agent side panel' })).not.toBeInTheDocument();
  });

  /**
   * The command palette and the Repository panel's branch chip request a
   * panel through this same channel on desktop and mobile alike. On desktop
   * that only has to pick the panel; on mobile the rail is a drawer gated on
   * its own open state, so the request has to open that too or the picked
   * panel renders behind a closed drawer nobody sees.
   */
  it('opens the mobile drawer for a panel requested from outside the rail', async () => {
    setDesktopMediaQuery(false);
    renderRail();

    expect(screen.queryByRole('dialog', { name: 'Agent side panel' })).not.toBeInTheDocument();
    act(() => {
      requestRailPanel('github');
    });

    expect(screen.getByRole('dialog', { name: 'Agent side panel' })).toBeVisible();
    // The drawer opens onto the requested panel; the previous one is never mounted behind it.
    expect(screen.queryByTestId('git-panel-content')).not.toBeInTheDocument();
    expect(await screen.findByTestId('github-panel-content')).toBeVisible();
    expect(gitPanelMounts.count, 'Git panel mounts while opening onto GitHub').toBe(0);
  });

  it('opens a collapsed rail straight onto the clicked panel, without mounting the previous one', async () => {
    const user = userEvent.setup();
    window.localStorage.setItem(railCollapsedStorageKey('chat-1'), 'true');
    renderRail();
    expect(screen.queryByTestId('git-panel-content')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Show GitHub panel' }));

    expect(await screen.findByTestId('github-panel-content')).toBeVisible();
    expect(screen.queryByTestId('git-panel-content')).not.toBeInTheDocument();
    expect(gitPanelMounts.count, 'Git panel mounts while opening onto GitHub').toBe(0);
  });

  /**
   * The palette awaits `navigate()` from /settings and then fires its request,
   * but the chat surface has not committed the rail yet — nothing is subscribed
   * when the request goes out. The rail still has to open onto the panel once
   * it mounts.
   */
  it('opens the panel a request named before the rail mounted', async () => {
    requestRailPanel('github');

    renderRail();

    expect(await screen.findByTestId('github-panel-content')).toBeVisible();
    expect(screen.queryByTestId('git-panel-content')).not.toBeInTheDocument();
  });

  /**
   * "Create pull request" from the palette arms the create-form latch and asks
   * the rail for the GitHub panel. A rail whose chat does not offer that panel
   * cannot honour the request, and the latch must not survive it: it would open
   * the form in whichever chat shows the GitHub panel next.
   */
  describe('a panel request for a panel this rail does not offer', () => {
    const githubHidden = {
      ...DEFAULT_WORKSPACE_SETTINGS.sidePanel,
      visiblePanelIds: ['git' as const],
    };

    it('leaves the rail on its panel and clears the create-form latch when already mounted', async () => {
      renderRail({ settings: githubHidden });
      expect(await screen.findByTestId('git-panel-content')).toBeVisible();

      act(() => {
        requestGithubCreatePr();
        requestRailPanel('github');
      });

      expect(screen.getByTestId('git-panel-content')).toBeVisible();
      const createForm = jest.fn();
      onGithubCreatePrRequest(createForm)();
      expect(
        createForm,
        'create form latch left armed by a rejected request'
      ).not.toHaveBeenCalled();
    });

    it('clears the create-form latch when the rail mounts afterwards and rejects the replay', async () => {
      requestGithubCreatePr();
      requestRailPanel('github');

      renderRail({ settings: githubHidden });
      expect(await screen.findByTestId('git-panel-content')).toBeVisible();

      const createForm = jest.fn();
      onGithubCreatePrRequest(createForm)();
      expect(
        createForm,
        'create form latch left armed by a rejected replay'
      ).not.toHaveBeenCalled();
    });
  });

  it('ignores a request that was made long before the rail mounted', async () => {
    useFakeTimers();
    requestRailPanel('github');
    await advanceTimersByTimeAsync(RAIL_PANEL_REQUEST_WINDOW_MS);
    await restoreRealTimers();

    renderRail();

    expect(await screen.findByTestId('git-panel-content')).toBeVisible();
    expect(screen.queryByTestId('github-panel-content')).not.toBeInTheDocument();
  });

  it('opens a collapsed rail onto a panel requested from outside, without mounting the previous one', async () => {
    window.localStorage.setItem(railCollapsedStorageKey('chat-1'), 'true');
    renderRail();

    act(() => {
      requestRailPanel('github');
    });

    expect(await screen.findByTestId('github-panel-content')).toBeVisible();
    expect(gitPanelMounts.count, 'Git panel mounts while opening onto GitHub').toBe(0);
  });
});
