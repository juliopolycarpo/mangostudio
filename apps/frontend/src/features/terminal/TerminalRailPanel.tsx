import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments/values';
import { Link } from '@tanstack/react-router';
import { Plus, TerminalSquare } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { Button, buttonClassName } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { useToast } from '@/components/ui/Toast';
import { useI18n } from '@/hooks/use-i18n';
import { ICON_LG, ICON_SM } from '@/lib/icon-sizes';

import { CloseTerminalDialog } from './CloseTerminalDialog';
import { LazyTerminalView } from './LazyTerminalView';
import { openFailureMessage } from './open-failure-message';
import {
  useCloseTerminalMutation,
  useOpenTerminalMutation,
  useRefreshTerminals,
  useRenameTerminalMutation,
  useTerminalSessionsQuery,
} from './services/terminal-service';
import { SessionTabs } from './SessionTabs';
import { onNewTerminalSessionRequest } from './terminal-panel-request';
import { TerminalListError } from './TerminalListError';
import { TerminalUnavailableNotice } from './TerminalUnavailableNotice';
import { useTerminalAvailability } from './use-terminal-availability';

export interface TerminalRailPanelProps {
  readonly chatId: string;
  readonly environmentId: string | null;
}

/**
 * The terminal rail panel: a tab strip of the chat's open sessions over one
 * live view of whichever tab is active.
 *
 * One socket at a time, on purpose. Switching tabs unmounts the previous
 * `TerminalView`, which detaches its socket — the server keeps that session
 * running and replays its scrollback on the next attach, so a chat with three
 * open shells costs one live connection, not three.
 *
 * @example
 * <TerminalRailPanel chatId="chat-1" environmentId="local" />
 */
export function TerminalRailPanel({ chatId, environmentId }: TerminalRailPanelProps) {
  const { t } = useI18n();
  const { toast } = useToast();
  const refreshTerminals = useRefreshTerminals();
  const [activeId, setActiveId] = useState<string | null>(null);
  // The session "New terminal" just opened, until the user picks a tab: only
  // that one takes the keyboard.
  const [justOpenedId, setJustOpenedId] = useState<string | null>(null);
  const [closingId, setClosingId] = useState<string | null>(null);

  const {
    unavailable,
    message: unavailableHint,
    tone: unavailableTone,
    reason: unavailableReason,
  } = useTerminalAvailability(environmentId);
  const sessionsQuery = useTerminalSessionsQuery(
    environmentId ?? '',
    chatId,
    environmentId !== null
  );
  // Memoized so the empty fallback keeps one identity: it is an effect
  // dependency below, and a fresh `[]` on every render re-runs that effect for
  // the whole time the query has no data.
  const sessions = useMemo(() => sessionsQuery.data ?? [], [sessionsQuery.data]);

  const openMutation = useOpenTerminalMutation();
  const openTerminal = openMutation.mutate;
  const renameMutation = useRenameTerminalMutation();
  const closeMutation = useCloseTerminalMutation();

  useEffect(() => {
    if (activeId !== null && sessions.some((session) => session.id === activeId)) return;
    setActiveId(sessions[0]?.id ?? null);
  }, [activeId, sessions]);

  // The mutation object changes each render; its mutate function is stable.
  const openSession = useCallback(() => {
    if (!environmentId || unavailable) return;
    openTerminal(
      { environmentId, chatId },
      {
        onSuccess: (session) => {
          setActiveId(session.id);
          setJustOpenedId(session.id);
        },
        onError: (error) => toast(openFailureMessage(t, error), 'error'),
      }
    );
  }, [environmentId, chatId, unavailable, t, toast, openTerminal]);

  // The command palette's "New terminal session" row: fires whether or not
  // this panel happened to be mounted yet. Subscribing is deferred until the
  // environment is known, because subscribing consumes the latched request and
  // `openSession` would then drop it on its own `!environmentId` guard — the
  // palette opens the rail and fires in the same tick, so the first mount is
  // exactly the one that has not resolved the chat's machine yet.
  useEffect(
    () => (environmentId ? onNewTerminalSessionRequest(openSession) : undefined),
    [environmentId, openSession]
  );

  function selectSession(id: string): void {
    setJustOpenedId(null);
    setActiveId(id);
  }

  function confirmClose(): void {
    if (!closingId) return;
    const id = closingId;
    closeMutation.mutate(id, {
      onSuccess: () => setClosingId(null),
      onError: () => toast(t.terminal.closeFailed, 'error'),
    });
  }

  function popOut(id: string): void {
    window.open(`/terminal/${id}`, '_blank', 'noopener');
  }

  // The rail body is edge-to-edge, so the notice brings its own gutter and sits
  // at the top where the eye lands, instead of floating mid-panel.
  if (!environmentId || (unavailable && sessions.length === 0)) {
    return (
      <div className="p-4">
        <TerminalUnavailableNotice
          message={unavailableHint}
          tone={unavailableTone}
          reason={unavailableReason}
          action={
            // At the cap with nothing open in this chat, the terminals filling
            // it belong to other chats, and nothing in this rail can close
            // them. `/terminal` lists every session on the machine.
            environmentId && unavailable && unavailableReason === 'limit' ? (
              <Link
                to="/terminal"
                search={{
                  environmentId: environmentId === LOCAL_ENVIRONMENT_ID ? undefined : environmentId,
                }}
                className={buttonClassName('secondary', 'sm')}
              >
                {t.terminal.manageSessions}
              </Link>
            ) : undefined
          }
        />
      </div>
    );
  }

  if (sessionsQuery.isError && !sessionsQuery.data) {
    return (
      <div className="p-4">
        <TerminalListError
          onRetry={() => void sessionsQuery.refetch()}
          retrying={sessionsQuery.isFetching}
        />
      </div>
    );
  }

  if (sessionsQuery.isSuccess && sessions.length === 0) {
    return (
      // Top-anchored like the unavailable notice above, and with the page's
      // icon: a title and a button floating mid-column in a tall empty dock read
      // as a different empty state from `/terminal`'s.
      <EmptyState
        icon={<TerminalSquare size={ICON_LG} />}
        className="justify-start pt-12"
        title={t.terminal.empty}
        hint={t.terminal.emptyHint}
        action={
          // `secondary`, as every empty state's way in is: mango marks the one
          // primary action of the screen, and in the dock that is the chat's.
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={openSession}
            loading={openMutation.isPending}
          >
            <Plus size={ICON_SM} />
            {t.terminal.newSession}
          </Button>
        }
      />
    );
  }

  const closingSession = sessions.find((session) => session.id === closingId) ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <SessionTabs
        sessions={sessions}
        activeId={activeId}
        onSelect={selectSession}
        onNew={openSession}
        newSessionPending={openMutation.isPending}
        newSessionDisabled={unavailable}
        newSessionHint={unavailableHint}
        onRequestClose={setClosingId}
        onRename={(id, title) =>
          renameMutation.mutate(
            { id, body: { title } },
            { onError: () => toast(t.terminal.renameFailed, 'error') }
          )
        }
        onPopOut={popOut}
      />
      {/* `pl-2` on top of the view's own 8px inset: the panel's gutter is 16px
          (the title above, the tab label), and the terminal text began 8px to
          the left of it, the only edge in the dock that did not line up. The
          wrapper paints `canvas` so the extra strip matches the view. */}
      <div className="min-h-0 flex-1 bg-canvas pl-2">
        {activeId ? (
          <LazyTerminalView
            key={activeId}
            sessionId={activeId}
            takesFocus={activeId === justOpenedId}
            onExit={refreshTerminals}
          />
        ) : null}
      </div>
      {closingSession ? (
        <CloseTerminalDialog
          session={closingSession}
          isPending={closeMutation.isPending}
          onConfirm={confirmClose}
          onCancel={() => setClosingId(null)}
        />
      ) : null}
    </div>
  );
}
