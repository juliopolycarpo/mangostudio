import type { Chat, ChatActivityState } from '@mangostudio/shared/chat';
import type { GitSummary } from '@mangostudio/shared/git';
import { CHAT_SIDEBAR_WIDTH_MAX, CHAT_SIDEBAR_WIDTH_MIN } from '@mangostudio/shared/workspaces';
import {
  Hand,
  House,
  Image,
  LayoutGrid,
  MessageSquare,
  MonitorCog,
  Pencil,
  Plus,
  Search,
  SearchX,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';

import { EdgeResizeHandle } from '@/components/layout/EdgeResizeHandle';
import { Button } from '@/components/ui/Button';
import { ContextRing } from '@/components/ui/ContextRing';
import { EmptyState } from '@/components/ui/EmptyState';
import { FIELD_CLASS } from '@/components/ui/Input';
import { KbdHint } from '@/components/ui/KbdHint';
import { Logo } from '@/components/ui/Logo';
import { MicroLabel } from '@/components/ui/MicroLabel';
import { SELECTION_BAR } from '@/components/ui/selection-bar';
import { StatusDot } from '@/components/ui/StatusDot';
import { useToast } from '@/components/ui/Toast';
import { type ChatPaging, NO_MORE_CHATS } from '@/features/chat/chat-list-pages';
import { chatTitleLabel } from '@/features/chat/lib/chat-title';
import type { ChatSearchResult } from '@/features/chat/queries';
import type { ContextInfo } from '@/features/generation/types';
import type { AppPage } from '@/hooks/use-chat-route-actions';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useI18n } from '@/hooks/use-i18n';
import { useMediaQuery } from '@/hooks/use-media-query';
import { usePlural } from '@/hooks/use-plural';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_LG, ICON_MD, ICON_SM } from '@/lib/icon-sizes';
import { type Activation, activationOf, isComposingKey, newChatShortcutHint } from '@/lib/keyboard';
import { cn } from '@/lib/utils';

import { LIST_END_ATTRIBUTE, useLoadMoreOnVisible } from '../hooks/use-load-more-on-visible';
import { useLocalDayStart } from '../hooks/use-local-day-start';
import { ROW_IN_VIEW_ATTRIBUTE, useRowsInView } from '../hooks/use-rows-in-view';
import { filterChats } from '../lib/filter-chats';
import { chatGroupLabel, groupChatsByDate } from '../lib/group-chats';
import { runnerBadge } from '../lib/runner-badge';
import { DeleteChatDialog } from './DeleteChatDialog';
import { GitSummaryBadge } from './GitSummaryBadge';
import { NavItem } from './NavItem';

/**
 * Below this a chat row's metadata is two glyphs — the git badge's branch icon
 * and the runner's dot; from here up it has room for the words beside them, the
 * branch name and the runner's name. 256px (the default) and the 240px minimum
 * are the narrow case on purpose: a branch squeezed to "c…" is worse than none,
 * and every character the metadata keeps is one the chat title loses. The words
 * stay in the document at every width, so search and screen readers read them.
 */
const GIT_DETAIL_MIN_WIDTH = 320;

/** Tailwind's `md`: from here up the sidebar is part of the page, below it a drawer over the page. */
const DOCKED_SIDEBAR_QUERY = '(min-width: 768px)';

export interface SidebarProps {
  currentPage: AppPage;
  onNavigate: (page: AppPage) => void;
  /** The chats loaded so far, newest first; the list may continue past them (`chatPaging`). */
  chats: Chat[];
  /**
   * How to read the chats beyond `chats`: the list asks for the next page when
   * its end scrolls into view. Omitted when the list is complete.
   */
  chatPaging?: ChatPaging | undefined;
  /**
   * The hub's matches for the text reported through `onSearchTextChange`, so a
   * search covers the whole history rather than the pages loaded. Without it,
   * or while it has failed, the search filters `chats`.
   */
  chatSearch?: ChatSearchResult | undefined;
  onSearchTextChange?: ((text: string) => void) | undefined;
  /**
   * The open chat when `chats` does not hold it (it is older than the pages
   * read, or was opened from a search). Shown above the list so the open chat
   * is always visible and highlighted.
   */
  pinnedChat?: Chat | null | undefined;
  currentChatId: string | null;
  onSelectChat: (chatId: string, activation?: Activation) => void;
  onUpdateChatTitle: (chatId: string, title: string) => void;
  /**
   * Settles when the chat is gone and rejects when it could not be deleted, so
   * the row can tell the person which of the two happened.
   */
  onDeleteChat: (chatId: string) => Promise<void>;
  onNewChat: () => void;
  contextCache?: Map<string, ContextInfo>;
  /** The chats with a live turn, by id; see `useChatActivity`. */
  chatActivity?: ReadonlyMap<string, ChatActivityState> | undefined;
  /**
   * Batched git badges keyed by chat id, fetched by the shell so this list
   * stays presentational. A missing key is still loading; `null` is a chat
   * with nothing to show (no workdir, not a repository).
   */
  gitSummaries?: Record<string, GitSummary | null>;
  /**
   * Told which chats with a workdir are in the list's scroll window (plus a
   * lookahead), sorted, once the window settles. The shell batches git state for
   * exactly these ids: the list renders every chat, but only these rows can
   * show a badge.
   */
  onGitRowsInViewChange?: (chatIds: readonly string[]) => void;
  /**
   * Machines needing attention right now, badged on the environments entry.
   * Counted by the shell for the same reason the git badges are fetched there:
   * this list stays a view over what it is handed.
   */
  environmentAlertCount?: number;
  isMobileOpen?: boolean;
  onMobileClose?: () => void;
  width: number;
  /** Every drag or keyboard step: the layout holds the width and reserves its space live. */
  onResize: (width: number) => void;
  onResizeEnd: () => void;
}

export function Sidebar({
  currentPage,
  onNavigate,
  chats,
  chatPaging = NO_MORE_CHATS,
  chatSearch,
  onSearchTextChange,
  pinnedChat,
  currentChatId,
  onSelectChat,
  onUpdateChatTitle,
  onDeleteChat,
  onNewChat,
  contextCache,
  chatActivity,
  gitSummaries,
  onGitRowsInViewChange,
  environmentAlertCount = 0,
  isMobileOpen = false,
  onMobileClose,
  width,
  onResize,
  onResizeEnd,
}: SidebarProps) {
  const [editingChatId, setEditingChatId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [query, setQueryState] = useState('');
  const setQuery = (next: string) => {
    setQueryState(next);
    onSearchTextChange?.(next);
  };
  const deferredQuery = useDeferredValue(query);
  const [pendingDelete, setPendingDelete] = useState<Chat | null>(null);
  const [isDeleting, setDeleting] = useState(false);
  const editInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const { toast } = useToast();
  const { t, locale } = useI18n();
  const plural = usePlural();
  const isDocked = useMediaQuery(DOCKED_SIDEBAR_QUERY);
  // The open drawer covers the page, so it takes the keyboard the way a dialog does. The trap
  // sits on an element that is always mounted: it engages when the ref is handed over.
  const isDrawerOpen = isMobileOpen && !isDocked;
  const drawerRef = useFocusTrap(() => onMobileClose?.());

  useEffect(() => {
    const field = editInputRef.current;
    if (editingChatId && field) {
      field.focus();
      // The whole name, selected so typing replaces it, with the caret at its
      // start: `select()` leaves the caret at the end, and a field narrower
      // than the name scrolls there and hides the beginning of what is being
      // renamed.
      field.setSelectionRange(0, field.value.length, 'backward');
      field.scrollLeft = 0;
    }
  }, [editingChatId]);

  // The field starts from the name the row shows, and saving that name unchanged
  // is not a rename: it would store "New chat" as a real title and stop the first
  // prompt from naming the chat.
  const handleStartEdit = (chat: Chat) => {
    setEditingChatId(chat.id);
    setEditTitle(chatTitleLabel(chat.title, t.chat.untitled));
  };

  const handleSaveEdit = (chatId: string) => {
    // A row may come from the pinned chat or the hub's matches rather than `chats`.
    const isEdited = (c: Chat) => c.id === chatId;
    const current = (
      chats.find(isEdited) ??
      (pinnedChat && isEdited(pinnedChat) ? pinnedChat : undefined) ??
      chatSearch?.chats.find(isEdited)
    )?.title;
    const shown = current === undefined ? undefined : chatTitleLabel(current, t.chat.untitled);
    if (editTitle.trim() && editTitle !== shown) {
      onUpdateChatTitle(chatId, editTitle.trim());
    }
    setEditingChatId(null);
  };

  const handleCancelEdit = () => {
    setEditingChatId(null);
  };

  // The toast follows the request, not the click: deletion is a round trip that
  // can fail, and "Chat deleted" over a chat that is still there is a lie.
  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await onDeleteChat(pendingDelete.id);
      toast(t.chat.deleted, 'success');
    } catch {
      toast(t.chat.deleteFailed, 'error');
    } finally {
      setDeleting(false);
      setPendingDelete(null);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent, chatId: string) => {
    if (isComposingKey(e.nativeEvent)) return;
    if (e.key === 'Enter') {
      handleSaveEdit(chatId);
    } else if (e.key === 'Escape') {
      // Taken here, or the open drawer would close with the field.
      e.preventDefault();
      handleCancelEdit();
    }
  };

  const handleMobileNav = (page: AppPage) => {
    onNavigate(page);
    onMobileClose?.();
  };

  const navPages = [
    { page: 'home', icon: House, label: t.home.nav },
    { page: 'studio', icon: Image, label: t.studio.title },
    { page: 'gallery', icon: LayoutGrid, label: t.gallery.title },
    { page: 'environments', icon: MonitorCog, label: t.environments.nav },
    { page: 'settings', icon: Settings, label: t.common.settings },
  ] as const;
  // Only the environments entry carries one today; a map rather than a
  // conditional at each call site so the two nav renders below cannot drift on
  // which entries are badged.
  const navBadges: Partial<Record<AppPage, string>> =
    environmentAlertCount > 0
      ? {
          environments: plural(
            { one: t.home.machines.navAlertsOne, other: t.home.machines.navAlertsOther },
            environmentAlertCount
          ),
        }
      : {};

  const badgeLabels = t.sidebar.runner;
  const groupLabels = t.sidebar.groups;
  // The day the buckets are relative to, as a dependency rather than a
  // `new Date()` read inside: the shell stays mounted across midnight, and a
  // `now` captured by the memo would hold yesterday's headings over today's
  // chats until something unrelated invalidated it.
  const dayStartMs = useLocalDayStart();
  // Memoized because `deferredQuery` is deferred: without this, React renders
  // once urgently with the old query and once more with the new one, and both
  // passes redo the whole filter, the bucketing and one `Intl.DateTimeFormat`
  // per month group — so the deferral would cost a second pass and buy nothing.
  const searching = deferredQuery.trim().length > 0;
  // A search is the hub's to answer, so it covers chats no loaded page holds. A
  // failed search falls back to filtering what is loaded, which can miss chats
  // but never claims more than it read.
  const hubSearch = searching && chatSearch && !chatSearch.isError ? chatSearch : null;
  // Until the first reply there are no matches yet, and the loaded pages are the
  // best answer there is; every later text keeps the previous matches on screen.
  const source =
    hubSearch && !(hubSearch.isPending && hubSearch.chats.length === 0) ? hubSearch.chats : chats;
  const listPaging = hubSearch ? hubSearch.paging : chatPaging;
  const { visibleCount, groups } = useMemo(() => {
    const now = new Date(dayStartMs);
    // The hub's matches are filtered again by the text typed since: they stay
    // on screen while the reply for the next keystroke is on its way, and the
    // rows that no longer match leave at once.
    const visible = filterChats(
      source,
      deferredQuery,
      (chat) => runnerBadge(chat.runner, badgeLabels).label
    );
    const pinned =
      !searching && pinnedChat
        ? [{ key: 'pinned', label: t.sidebar.currentChatGroup, chats: [pinnedChat] }]
        : [];
    return {
      visibleCount: visible.length,
      groups: [
        ...pinned,
        ...groupChatsByDate(visible, now).map((group) => ({
          ...group,
          label: chatGroupLabel(group, groupLabels, locale, now),
        })),
      ],
    };
  }, [
    source,
    deferredQuery,
    searching,
    pinnedChat,
    badgeLabels,
    groupLabels,
    t.sidebar.currentChatGroup,
    locale,
    dayStartMs,
  ]);

  const listRef = useRef<HTMLElement>(null);
  useRowsInView({
    rootRef: listRef,
    rowsKey: groups,
    onChange: (ids) => onGitRowsInViewChange?.(ids),
  });

  // A failed page is not retried on its own, or a hub that refuses it would be
  // asked again by every effect run: the reader retries with the button below.
  const canLoadMore = listPaging.hasMore && !listPaging.isLoadingMore && !listPaging.loadFailed;
  const listEndRef = useRef<HTMLDivElement>(null);
  useLoadMoreOnVisible({
    rootRef: listRef,
    sentinelRef: listEndRef,
    enabled: canLoadMore,
    loadedKey: source.length,
    onVisible: () => void listPaging.loadMore(),
  });

  return (
    <>
      {/* Mobile overlay backdrop. `z-[45]`: above the sticky header (`z-40`) so the veil covers it, below the drawer (`z-50`). */}
      {isMobileOpen && (
        <div
          className="fixed inset-0 z-[45] bg-scrim md:hidden"
          onClick={onMobileClose}
          aria-hidden="true"
        />
      )}
      {/* The width preference is a desktop one. The slide-over is most of the
          screen instead (`85vw`, capped at `max-w-sm`), so a phone's chat titles
          get the room the 256px preference would have taken from them. */}
      <aside
        {...(isDrawerOpen
          ? {
              ref: drawerRef,
              role: 'dialog',
              'aria-modal': true,
              'aria-label': t.common.appName,
              tabIndex: -1,
            }
          : {})}
        style={{ ['--chat-sidebar-width' as string]: `${width}px` }}
        className={`bg-sidebar outline-none flex-col h-full w-[85vw] max-w-sm md:w-(--chat-sidebar-width) md:max-w-none border-r border-stroke fixed left-0 top-0 z-50 transition-transform duration-(--duration-slow) ease-standard
          ${isMobileOpen ? 'flex translate-x-0' : 'hidden -translate-x-full'} md:flex md:translate-x-0
        `}
      >
        {/* 48px, the header's own height, so the brand and the page title sit on
            one baseline across the sidebar's edge. */}
        <div className="flex h-12 shrink-0 items-center gap-2 px-4">
          <Logo className="size-6 shrink-0" />
          <h1 className="truncate text-sm font-semibold text-fg">{t.common.appName}</h1>
          <Button
            variant="subtle"
            size="icon"
            onClick={onMobileClose}
            className="ml-auto md:hidden"
            aria-label={t.common.closeMenu}
          >
            <X size={ICON_LG} />
          </Button>
        </div>

        <div className="mb-2 flex items-center gap-2 px-3">
          <Button
            variant="primary"
            onClick={onNewChat}
            className="flex-1 justify-between"
            data-testid="sidebar-new-chat"
          >
            <span className="flex items-center gap-2">
              <Plus size={ICON_MD} />
              <span>{t.chat.newChat}</span>
            </span>
            <KbdHint
              keys={newChatShortcutHint()}
              className="border-on-accent bg-transparent text-on-accent"
            />
          </Button>
        </div>

        <div className="relative mb-2 px-3">
          <Search
            size={ICON_SM}
            aria-hidden="true"
            className="pointer-events-none absolute left-6 top-1/2 -translate-y-1/2 text-fg-subtle"
          />
          <input
            ref={searchInputRef}
            type="text"
            // A query is not prose: the squiggle under "codex" or a folder name
            // reads as an error in a field that has none to report.
            spellCheck={false}
            autoComplete="off"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query.length > 0 && !isComposingKey(e.nativeEvent)) {
                e.stopPropagation();
                setQuery('');
              }
            }}
            placeholder={t.sidebar.searchPlaceholder}
            aria-label={t.sidebar.searchPlaceholder}
            // `pr-8` keeps the query clear of the button below; on a coarse
            // pointer that button grows to its 44px floor, and the text keeps
            // clear of that too.
            className={cn(FIELD_CLASS, 'pl-8 pr-8 pointer-coarse:pr-12')}
          />
          {/* The clear control, and the sign that the list is filtered once the
              eye leaves the field. Escape does the same, but a phone has none. */}
          {query.length > 0 ? (
            <Button
              variant="subtle"
              size="icon-sm"
              onClick={() => {
                setQuery('');
                searchInputRef.current?.focus();
              }}
              aria-label={t.sidebar.clearSearch}
              title={t.sidebar.clearSearch}
              data-testid="sidebar-search-clear"
              className="absolute right-4 top-1/2 -translate-y-1/2 text-fg-subtle hover:text-fg"
            >
              <X size={ICON_SM} aria-hidden="true" />
            </Button>
          ) : null}
        </div>

        {/* Mobile quick shortcuts */}
        <div className="mb-3 px-3 md:hidden" data-testid="mobile-shortcuts">
          <div className="grid grid-cols-3 gap-2">
            {navPages.map(({ page, icon, label }) => (
              <NavItem
                key={page}
                icon={icon}
                label={label}
                active={currentPage === page}
                orientation="vertical"
                onClick={() => handleMobileNav(page)}
              />
            ))}
          </div>
        </div>

        <nav
          ref={listRef}
          className="hide-scrollbar flex-1 overflow-y-auto px-3 pb-2"
          aria-label={t.chat.sectionLabel}
        >
          {searching && visibleCount === 0 && !listPaging.hasMore && !hubSearch?.isPending ? (
            <EmptyState
              icon={<SearchX size={ICON_LG} />}
              title={formatMessage(t.common.noResultsFor, { query: deferredQuery.trim() })}
              hint={t.sidebar.searchNoResultsHint}
            />
          ) : null}
          {groups.map((group) => (
            <div key={group.key}>
              <MicroLabel as="div" className="px-2 pb-1 pt-4">
                {group.label}
              </MicroLabel>
              <ul className="space-y-0.5">
                {group.chats.map((chat) => {
                  const ctx = contextCache?.get(chat.id);
                  const badge = runnerBadge(chat.runner, badgeLabels);
                  const gitSummary = gitSummaries?.[chat.id] ?? null;
                  const isCurrent = currentPage === 'chat' && currentChatId === chat.id;
                  const editing = editingChatId === chat.id;
                  const title = chatTitleLabel(chat.title, t.chat.untitled);
                  // The open chat shows its reply and its cards itself.
                  const activity = isCurrent ? undefined : chatActivity?.get(chat.id);
                  const activityLabel = activity && t.sidebar.activity[activity];
                  // Hidden from assistive tech so the select button's accessible
                  // name stays the chat title: a button flattens its descendants
                  // into that name, and the ring contributes both an SVG <title>
                  // and its percentage.
                  //
                  // One 20px slot for both occupants (the 20px ring, the 16px
                  // icon), centred in it: sized to its content the column would
                  // step 4px between a chat with a ring and one without, and
                  // every title below would start at a different x. A live turn takes
                  // the slot for the same reason: nothing in the row moves. Its two
                  // states differ in shape, and the button says which in words.
                  const leadingIcon = (
                    <span
                      aria-hidden="true"
                      title={activityLabel}
                      data-activity={activity}
                      className="flex size-5 shrink-0 items-center justify-center"
                    >
                      {activity === 'waiting' ? (
                        <Hand size={ICON_MD} className="text-warning" />
                      ) : activity === 'answering' ? (
                        <StatusDot tone="accent" pulse />
                      ) : ctx ? (
                        <ContextRing ratio={ctx.estimatedUsageRatio} severity={ctx.severity} />
                      ) : (
                        <MessageSquare size={ICON_MD} />
                      )}
                    </span>
                  );
                  // Shared by the select button and the inline editor so the icon
                  // sits in the same place in both modes.
                  const leadClassName =
                    'flex h-8 min-w-0 flex-1 items-center gap-2 rounded-sm pl-2 pr-2 text-left';
                  return (
                    // The row cannot carry `role="button"`: rename, delete and the
                    // inline editor are interactive descendants, which that role
                    // makes presentational. Selection is its own button instead.
                    <li
                      key={chat.id}
                      // Only a chat with a workdir can have a git badge, so only
                      // its row is worth reporting as in view.
                      {...(chat.workdir ? { [ROW_IN_VIEW_ATTRIBUTE]: chat.id } : {})}
                      className={cn(
                        'group relative flex items-center rounded-sm transition-colors',
                        isCurrent
                          ? cn('bg-fill-selected font-medium text-fg', SELECTION_BAR)
                          : 'text-fg-muted hover:bg-fill-hover hover:text-fg'
                      )}
                    >
                      {editing ? (
                        <div className={leadClassName}>
                          {leadingIcon}
                          <input
                            ref={editInputRef}
                            type="text"
                            value={editTitle}
                            onChange={(e) => setEditTitle(e.target.value)}
                            onKeyDown={(e) => handleKeyDown(e, chat.id)}
                            onBlur={() => handleSaveEdit(chat.id)}
                            aria-label={t.chat.editTitle}
                            // `-ml-2` takes back the field's own `px-2`, so the
                            // name stays where the row printed it instead of
                            // stepping 8px right on entering rename.
                            className={cn(FIELD_CLASS, 'h-7 min-w-0 flex-1 -ml-2 px-2')}
                          />
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={(event) => {
                            onSelectChat(chat.id, activationOf(event));
                            handleMobileNav('chat');
                          }}
                          aria-current={isCurrent ? 'page' : undefined}
                          className={`${leadClassName} cursor-pointer focus-visible:outline-offset-[-2px]`}
                        >
                          {leadingIcon}
                          <span className="truncate text-sm" title={title}>
                            {title}
                          </span>
                          {activityLabel ? (
                            <span className="sr-only">, {activityLabel}</span>
                          ) : null}
                        </button>
                      )}

                      {!editing && (
                        <>
                          {/*
                           * The badge yields the slot to the row actions on hover
                           * and on focus — but only where hovering is possible.
                           * On a coarse pointer there is no hover to reveal
                           * anything, so the actions of the open chat stay up,
                           * and only that chat's: each is a 44px touch target,
                           * and two of them on every row took most of it and
                           * left a destructive button one tap away throughout
                           * the list. The other rows keep the title's width and
                           * the runner's dot; the git badge gives way, and the
                           * runner's name down to the dot (still read aloud, and
                           * still what search matches), and on the open chat the
                           * badge gives its place to the actions. The same name
                           * gives way on a sidebar narrower than
                           * `GIT_DETAIL_MIN_WIDTH`, where the dot beside the title
                           * is worth more characters of it than the word is.
                           *
                           * Bounded to a share of the row, and allowed to shrink
                           * inside it, so a long branch gives way to the title
                           * rather than taking the whole row: the branch label
                           * truncates first, the runner chip never does.
                           */}
                          <span
                            className={cn(
                              'flex min-w-0 max-w-[40%] shrink items-center gap-1.5 overflow-hidden pr-2 font-mono text-micro text-fg-subtle group-hover:hidden group-focus-within:hidden',
                              isCurrent && 'pointer-coarse:hidden'
                            )}
                          >
                            {gitSummary ? (
                              <span className="flex min-w-0 pointer-coarse:hidden">
                                <GitSummaryBadge
                                  summary={gitSummary}
                                  expanded={width >= GIT_DETAIL_MIN_WIDTH}
                                />
                              </span>
                            ) : null}
                            <StatusDot tone="neutral" className={badge.dotClassName} />
                            <span
                              className={cn(
                                'shrink-0 pointer-coarse:sr-only',
                                width < GIT_DETAIL_MIN_WIDTH && 'sr-only'
                              )}
                            >
                              {badge.label}
                            </span>
                          </span>
                          {/*
                           * `group-focus-within` is what makes these reachable:
                           * the select button is tabbable, so focusing it un-hides
                           * the buttons, which then enter the tab order.
                           */}
                          <div
                            className={cn(
                              'hidden shrink-0 items-center gap-0.5 pr-1 group-hover:flex group-focus-within:flex',
                              isCurrent && 'pointer-coarse:flex'
                            )}
                          >
                            <Button
                              variant="subtle"
                              size="icon-sm"
                              onClick={() => handleStartEdit(chat)}
                              aria-label={t.chat.editTitle}
                              title={t.chat.editTitle}
                            >
                              <Pencil size={ICON_SM} aria-hidden="true" />
                            </Button>
                            <Button
                              variant="subtle-danger"
                              size="icon-sm"
                              onClick={() => setPendingDelete(chat)}
                              aria-label={t.chat.deleteTitle}
                              title={t.chat.deleteTitle}
                            >
                              <Trash2 size={ICON_SM} aria-hidden="true" />
                            </Button>
                          </div>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          {listPaging.hasMore ? (
            // The observed end of the list. It stays mounted while a page loads,
            // so the observer is not rebuilt around a node that keeps changing.
            <div
              ref={listEndRef}
              {...{ [LIST_END_ATTRIBUTE]: '' }}
              className="flex min-h-8 items-center justify-center py-2"
            >
              {listPaging.loadFailed ? (
                <Button
                  variant="subtle"
                  onClick={() => void listPaging.loadMore()}
                  data-testid="sidebar-load-more"
                >
                  {t.sidebar.loadMore}
                </Button>
              ) : (
                <output className="text-xs text-fg-subtle">
                  {listPaging.isLoadingMore ? t.sidebar.loadingMore : null}
                </output>
              )}
            </div>
          ) : null}
        </nav>

        {/* `px-3`, the chat list's own inset, so a selected page's pill and its
            accent bar sit on the same two edges as a selected chat's. */}
        <div className="mt-auto hidden space-y-0.5 border-t border-stroke px-3 py-2 md:block">
          {navPages.map(({ page, icon, label }) => (
            <NavItem
              key={page}
              icon={icon}
              label={label}
              active={currentPage === page}
              {...(navBadges[page] ? { badgeLabel: navBadges[page] } : {})}
              onClick={() => handleMobileNav(page)}
            />
          ))}
        </div>

        <div className="absolute inset-y-0 right-0 hidden md:block">
          <EdgeResizeHandle
            edge="right"
            width={width}
            min={CHAT_SIDEBAR_WIDTH_MIN}
            max={CHAT_SIDEBAR_WIDTH_MAX}
            label={t.workspace.chatSidebarResize}
            onResize={onResize}
            onResizeEnd={onResizeEnd}
          />
        </div>
      </aside>

      {/* Outside the `aside`: its slide transform makes it the containing block
          for anything `fixed` inside it, and the dialog would be laid out as a
          sliver of the sidebar instead of over the window. */}
      {pendingDelete ? (
        <DeleteChatDialog
          chatId={pendingDelete.id}
          title={chatTitleLabel(pendingDelete.title, t.chat.untitled)}
          isPending={isDeleting}
          onConfirm={() => void handleConfirmDelete()}
          onCancel={() => setPendingDelete(null)}
        />
      ) : null}
    </>
  );
}
