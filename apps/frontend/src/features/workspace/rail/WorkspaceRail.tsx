import {
  WORKSPACE_PANEL_WIDTH_MAX,
  WORKSPACE_PANEL_WIDTH_MIN,
  type WorkspacePanelId,
  type WorkspacePanelSettings,
} from '@mangostudio/shared/workspaces';
import { PanelRightOpen } from 'lucide-react';
import {
  type Ref,
  startTransition,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

import { EdgeResizeHandle } from '@/components/layout/EdgeResizeHandle';
import { LazyChunkBoundary } from '@/components/layout/LazyChunkBoundary';
import { Button } from '@/components/ui/Button';
import { SELECTION_BAR } from '@/components/ui/selection-bar';
import { Spinner } from '@/components/ui/Spinner';
import { useChatTodos } from '@/features/chat/hooks/use-chat-todos';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useI18n } from '@/hooks/use-i18n';
import { useMediaQuery } from '@/hooks/use-media-query';
import { useResizableWidth } from '@/hooks/use-resizable-width';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_MD, ICON_SM } from '@/lib/icon-sizes';
import { preloadWhenIdle } from '@/lib/idle-preload';

import { getAvailableWorkspacePanels, type RailPanelDefinition } from './panel-registry';
import { onRailPanelRequest, rejectRailPanelRequest } from './rail-panel-request';
import { readRailCollapsed, readRailPanel, writeRailCollapsed, writeRailPanel } from './rail-state';
import { RailPanel } from './RailPanel';

const DESKTOP_RAIL_QUERY = '(min-width: 1024px)';
const COLLAPSED_RAIL_WIDTH = 48;
/**
 * How long a panel switch may keep the previous body up. Past this the body
 * shows the spinner instead, so a chunk that is slow (or hung) is visible and
 * announced, rather than only a highlight on the dock.
 */
const SLOW_PANEL_SWITCH_MS = 1_000;

interface WorkspaceRailProps {
  readonly chatId: string;
  readonly workdir: string | null;
  /** The machine the chat runs on. Null (the default) before it is known. */
  readonly environmentId?: string | null;
  readonly settings: WorkspacePanelSettings;
  readonly onWidthChange?: (width: number) => void;
  /**
   * Where the drawer's trigger is drawn below the desktop breakpoint: a slot in
   * the composer's tool row, which the chat page owns. Null (the default) draws
   * no trigger — the command palette still opens the drawer — rather than a
   * button floating over the transcript.
   */
  readonly triggerSlot?: HTMLElement | null;
}

export function WorkspaceRail({
  chatId,
  workdir,
  environmentId = null,
  settings,
  onWidthChange,
  triggerSlot = null,
}: WorkspaceRailProps) {
  const { t } = useI18n();
  const todosQuery = useChatTodos(chatId);
  const todos = todosQuery.data?.todos ?? [];
  const panelTitles: Readonly<Record<WorkspacePanelId, string>> = {
    git: t.git.title,
    github: t.github.title,
    todos: t.chat.todo.title,
    terminal: t.terminal.title,
  };
  const availablePanels = useMemo(
    () => getAvailableWorkspacePanels({ chatId, workdir, todoCount: todos.length }, settings),
    [chatId, settings, todos.length, workdir]
  );
  // Only what the person asked for, in this visit or an earlier one. While there is
  // no such choice, or it is not on offer (todos not read yet), another stands in.
  const [chosenPanelId, setChosenPanelId] = useState<WorkspacePanelId | null>(() =>
    readRailPanel(chatId)
  );
  // The first panel on offer, picked again for a new folder. An agent's first todo adds a
  // panel too, but must not take away the one somebody is working in.
  const [standIn, setStandIn] = useState({ workdir, panelId: availablePanels[0]?.id });
  const standInPanel = availablePanels.find((panel) => panel.id === standIn.panelId);
  if (standIn.workdir !== workdir || (!standInPanel && availablePanels[0])) {
    setStandIn({ workdir, panelId: availablePanels[0]?.id });
  }
  // The previous panel, while its body stays up for one still loading. It is
  // released in a transition, so a chunk still on its way leaves that body on
  // screen instead of a spinner.
  const [heldPanelId, setHeldPanelId] = useState<WorkspacePanelId | null>(null);
  const activePanel =
    availablePanels.find((panel) => panel.id === chosenPanelId) ??
    standInPanel ??
    availablePanels[0];
  // The dock answers a click at once; the body follows once its chunk is in,
  // and the panel that was showing stays up until then (or the spinner, once
  // that takes longer than SLOW_PANEL_SWITCH_MS).
  const shownPanel = availablePanels.find((panel) => panel.id === heldPanelId) ?? activePanel;
  const shownPanelId = shownPanel?.id ?? null;
  const [slowSwitch, setSlowSwitch] = useState(false);
  const [collapsed, setCollapsedState] = useState(() => readRailCollapsed(chatId));
  const [mobileOpen, setMobileOpen] = useState(false);
  const { width, onResize, onResizeEnd } = useResizableWidth(settings.width, onWidthChange);
  const mobileTriggerRef = useRef<HTMLButtonElement>(null);
  const mobileCloseRef = useRef<HTMLButtonElement>(null);
  const isDesktop = useMediaQuery(DESKTOP_RAIL_QUERY);

  // Warm the other panels' chunks once the page is quiet, so the first click
  // on one is not a fetch. Only this idle warm-up is skipped under a data-saver
  // preference; hover and focus on a dock button still start the chunk, since
  // the person is about to ask for it.
  useEffect(
    () =>
      preloadWhenIdle(
        availablePanels.flatMap((panel) => (panel.lazyBody ? [panel.lazyBody.preload] : []))
      ),
    [availablePanels]
  );

  const closeMobile = useCallback(() => {
    setMobileOpen(false);
    mobileTriggerRef.current?.focus();
  }, []);

  // Escape and Tab go through the shared trap, so a dialog opened from a panel
  // answers its own Escape instead of taking the drawer (and any draft) with it.
  const mobileDrawerRef = useFocusTrap(closeMobile);
  useEffect(() => {
    if (mobileOpen) mobileCloseRef.current?.focus();
  }, [mobileOpen]);

  useEffect(() => {
    if (isDesktop) setMobileOpen(false);
  }, [isDesktop]);

  const setCollapsed = (nextCollapsed: boolean) => {
    setCollapsedState(nextCollapsed);
    writeRailCollapsed(chatId, nextCollapsed);
  };

  const bodyOnScreen = isDesktop ? !collapsed : mobileOpen;

  const selectPanel = useCallback(
    (panelId: WorkspacePanelId) => {
      // A panel this rail does not offer (hidden in settings, or a todo panel
      // with no todos) cannot be honoured. Say so, so a latch paired with the
      // request clears instead of arming a form in whichever chat shows that
      // panel next, and leave the rail on the panel it is already showing.
      if (!availablePanels.some((panel) => panel.id === panelId)) {
        rejectRailPanelRequest(panelId);
        return;
      }
      setChosenPanelId(panelId);
      writeRailPanel(chatId, panelId);
      // Only a body that is already showing is worth holding up while the next
      // one loads. Opening a collapsed rail or the drawer shows the requested
      // panel at once; holding back would mount the previous one first, with
      // its queries, for the length of the chunk fetch.
      setHeldPanelId(bodyOnScreen ? shownPanelId : null);
      if (bodyOnScreen) startTransition(() => setHeldPanelId(null));
      // Selecting a panel is a request to *see* it, so a collapsed rail opens.
      // Written through the same storage as the collapse button rather than
      // through `setCollapsed`, which is declared below this callback.
      setCollapsedState(false);
      writeRailCollapsed(chatId, false);
      // Below the desktop breakpoint the rail renders as a drawer gated on
      // `mobileOpen` rather than `collapsed`, so an external request that only
      // cleared `collapsed` picked a panel nothing on screen showed.
      if (!isDesktop) setMobileOpen(true);
    },
    [availablePanels, bodyOnScreen, chatId, isDesktop, shownPanelId]
  );

  // The rail has no keyboard shortcut for switching panels, so the command
  // palette and the Repository panel's branch chip are how a panel gets opened
  // from outside. A request for a panel that is not available is rejected in
  // `selectPanel` rather than applied and then undone by the fallback effect.
  useEffect(() => onRailPanelRequest(selectPanel), [selectPanel]);

  const switching = shownPanelId !== (activePanel?.id ?? null);
  useEffect(() => {
    if (!switching) return;
    const timer = setTimeout(() => setSlowSwitch(true), SLOW_PANEL_SWITCH_MS);
    return () => {
      clearTimeout(timer);
      setSlowSwitch(false);
    };
  }, [switching]);

  if (!activePanel || !shownPanel) return null;

  const ActivePanelContent = shownPanel.component;
  // Set while a chosen panel's body is still on its way and the previous one is up.
  const loadingPanelId = shownPanel.id === activePanel.id ? null : activePanel.id;
  const showingSpinner = slowSwitch && loadingPanelId !== null;
  // The header names what the body is: the previous panel while it is still up,
  // the chosen one once the spinner has replaced it.
  const activeTitle = panelTitles[(showingSpinner ? activePanel : shownPanel).id];
  const panelSpinner = (
    <div className="flex h-full items-center justify-center">
      <Spinner size="md" label={t.common.loading} />
    </div>
  );
  const panelContent = (
    closeMode: 'collapse' | 'close',
    onClose: () => void,
    closeButtonRef?: Ref<HTMLButtonElement>
  ) => (
    <RailPanel
      title={activeTitle}
      closeMode={closeMode}
      closeButtonRef={closeButtonRef}
      closeLabel={
        closeMode === 'collapse' ? t.workspace.sidePanelCollapse : t.workspace.sidePanelClose
      }
      onClose={onClose}
    >
      {showingSpinner ? (
        panelSpinner
      ) : (
        // Keyed by panel, so a failure in one panel's chunk does not follow the
        // person to the next one.
        <Suspense fallback={panelSpinner}>
          <LazyChunkBoundary key={shownPanel.id} onRetry={() => shownPanel.lazyBody?.reset()}>
            <ActivePanelContent
              chatId={chatId}
              workdir={workdir}
              todos={todos}
              environmentId={environmentId}
            />
          </LazyChunkBoundary>
        </Suspense>
      )}
    </RailPanel>
  );

  if (isDesktop) {
    return (
      <aside
        aria-label={t.workspace.sidePanelTitle}
        className="relative flex h-full shrink-0 border-l border-stroke bg-surface"
        style={{ width: collapsed ? COLLAPSED_RAIL_WIDTH : width }}
      >
        {!collapsed ? (
          <EdgeResizeHandle
            edge="left"
            width={width}
            min={WORKSPACE_PANEL_WIDTH_MIN}
            max={WORKSPACE_PANEL_WIDTH_MAX}
            label={t.workspace.sidePanelResize}
            onResize={onResize}
            onResizeEnd={onResizeEnd}
          />
        ) : null}
        <PanelDock
          panels={availablePanels}
          panelTitles={panelTitles}
          activePanelId={activePanel.id}
          loadingPanelId={loadingPanelId}
          collapsed={collapsed}
          navigationLabel={t.workspace.sidePanelNavigation}
          switchLabel={t.workspace.sidePanelSwitch}
          onSelect={selectPanel}
        />
        {!collapsed ? (
          <div className="min-w-0 flex-1">{panelContent('collapse', () => setCollapsed(true))}</div>
        ) : null}
      </aside>
    );
  }

  return (
    <>
      {/* The trigger is a tool chip in the composer's own row, reached through
          a portal into the slot the chat page hands down. It used to float over
          the transcript's corner, which cost the transcript a gutter (`pr-16`)
          that the composer and the notices did not share. */}
      {triggerSlot
        ? createPortal(
            <button
              ref={mobileTriggerRef}
              type="button"
              onClick={() => setMobileOpen(true)}
              aria-label={t.workspace.sidePanelOpen}
              title={t.workspace.sidePanelOpen}
              className="composer-chip composer-tool-chip"
            >
              <PanelRightOpen size={ICON_SM} className="shrink-0" />
            </button>,
            triggerSlot
          )
        : null}
      {mobileOpen ? (
        <>
          <div aria-hidden="true" onClick={closeMobile} className="fixed inset-0 z-[45] bg-scrim" />
          <aside
            ref={mobileDrawerRef}
            // eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- This custom dialog owns its focus and dismissal behavior.
            role="dialog"
            aria-modal="true"
            aria-label={t.workspace.sidePanelTitle}
            tabIndex={-1}
            className="fixed inset-y-0 right-0 z-50 flex w-[min(92vw,24rem)] border-l border-stroke bg-surface outline-none"
          >
            <PanelDock
              panels={availablePanels}
              panelTitles={panelTitles}
              activePanelId={activePanel.id}
              loadingPanelId={loadingPanelId}
              navigationLabel={t.workspace.sidePanelNavigation}
              switchLabel={t.workspace.sidePanelSwitch}
              onSelect={selectPanel}
            />
            <div className="min-w-0 flex-1">
              {panelContent('close', closeMobile, mobileCloseRef)}
            </div>
          </aside>
        </>
      ) : null}
    </>
  );
}

interface PanelDockProps {
  readonly panels: readonly RailPanelDefinition[];
  readonly panelTitles: Readonly<Record<WorkspacePanelId, string>>;
  readonly activePanelId: WorkspacePanelId;
  /** The chosen panel whose body has not replaced the previous one yet. */
  readonly loadingPanelId?: WorkspacePanelId | null;
  /**
   * The rail is folded down to this strip, so no panel is on screen. Every icon
   * is idle then: the current-item mark (fill, accent bar, `aria-pressed`) says
   * "this one is open", and showing it on a panel nothing displays reads as a
   * selection the person never made — one that changed from chat to chat.
   */
  readonly collapsed?: boolean;
  readonly navigationLabel: string;
  readonly switchLabel: string;
  readonly onSelect: (panelId: WorkspacePanelId) => void;
}

function PanelDock({
  panels,
  panelTitles,
  activePanelId,
  loadingPanelId = null,
  collapsed = false,
  navigationLabel,
  switchLabel,
  onSelect,
}: PanelDockProps) {
  return (
    <nav
      aria-label={navigationLabel}
      className="flex w-12 shrink-0 flex-col items-center gap-1 border-r border-stroke bg-sidebar py-2"
    >
      {panels.map((panel) => {
        const Icon = panel.icon;
        const title = panelTitles[panel.id];
        const active = !collapsed && panel.id === activePanelId;
        return (
          <Button
            key={panel.id}
            type="button"
            variant="subtle"
            size="icon"
            onClick={() => onSelect(panel.id)}
            // Warm the chunk while the pointer or the keyboard is on its way to the click.
            onPointerEnter={() => panel.lazyBody?.preload()}
            onFocus={() => panel.lazyBody?.preload()}
            aria-label={formatMessage(switchLabel, { panel: title })}
            aria-pressed={active}
            aria-busy={panel.id === loadingPanelId}
            title={title}
            // The current panel's mark is the shared selection bar, moved out to the
            // dock's own edge (`before:-left-2`) like the sidebar's current page: the
            // fill alone would not survive a grayscale screen.
            className={`relative ${
              active
                ? `bg-fill-selected text-fg ${SELECTION_BAR} before:-left-2`
                : 'text-fg-muted enabled:hover:text-fg'
            }`}
          >
            <Icon size={ICON_MD} />
          </Button>
        );
      })}
    </nav>
  );
}
