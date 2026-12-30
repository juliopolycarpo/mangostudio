/**
 * The picker that continues a conversation started in a terminal.
 *
 * Grouped by vendor, because the two listings are genuinely different and
 * pretending otherwise would misrepresent one of them. Codex has a nullable
 * thread name and a preview of the first user message; Cursor's `session/list`
 * carries a session id, a folder and a timestamp and **no title at all**. A
 * Cursor row therefore shows its folder and its age and nothing else — an empty
 * title slot would read as missing data rather than as a fact about the vendor.
 *
 * Claude gets a row too, saying why it has no picker. Leaving it out would look
 * like an oversight; its CLI keeps history in a format its own documentation
 * calls internal and subject to change, and reading that is not something to do
 * quietly behind a feature that promises to continue *the* session someone
 * picked.
 *
 * The workspace filter defaults on. A session for a different repository is
 * almost never what anyone means by "continue what I was doing", and the
 * adoption call is filtered by the same folder, so an unfiltered browse is an
 * explicit choice rather than the default one.
 */

import { ERROR_CODES } from '@mangostudio/shared/errors';
import type {
  ExternalAgentDescriptor,
  ExternalAgentTargetId,
  ExternalAgentUnavailableReason,
  ExternalNativeSession,
} from '@mangostudio/shared/external-agents';
import { EXTERNAL_AGENT_TARGET_IDS } from '@mangostudio/shared/external-agents/values';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Loader2, RefreshCw } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Checkbox } from '@/components/ui/Checkbox';
import { Dialog } from '@/components/ui/Dialog';
import { MicroLabel } from '@/components/ui/MicroLabel';
import { Spinner } from '@/components/ui/Spinner';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_SM } from '@/lib/icon-sizes';
import { ApiError } from '@/lib/utils';
import { listExternalNativeSessions } from '@/services/external-agent-service';

import { externalUnavailableText } from './external-unavailable-text';

export interface ExternalSessionPickerProps {
  readonly environmentId: string;
  readonly environmentName: string;
  /** The chat's own folder, when it has one. Absent disables the filter entirely. */
  readonly workspacePath?: string;
  readonly agents: readonly ExternalAgentDescriptor[];
  readonly adoptingId?: string;
  readonly onAdopt: (session: ExternalNativeSession) => void;
  readonly onClose: () => void;
  /** Bumped by the container after a stale adoption, to force a reload. */
  readonly reloadToken?: number;
}

export function ExternalSessionPicker({
  environmentId,
  environmentName,
  workspacePath,
  agents,
  adoptingId,
  onAdopt,
  onClose,
  reloadToken = 0,
}: ExternalSessionPickerProps) {
  const { t } = useI18n();
  const labels = t.externalAgents.sessions;
  const [thisWorkspaceOnly, setThisWorkspaceOnly] = useState(workspacePath !== undefined);
  const filter = thisWorkspaceOnly ? workspacePath : undefined;

  return (
    <Dialog
      title={labels.title}
      onClose={onClose}
      closeDisabled={adoptingId !== undefined}
      description={formatMessage(labels.subtitle, { environment: environmentName })}
      size="lg"
      footer={
        <Button variant="secondary" onClick={onClose} disabled={adoptingId !== undefined}>
          {t.externalAgents.disclosure.close}
        </Button>
      }
    >
      {workspacePath ? (
        <label className="flex w-fit cursor-pointer items-center gap-2 text-sm text-fg">
          <Checkbox
            checked={thisWorkspaceOnly}
            onChange={(event) => setThisWorkspaceOnly(event.target.checked)}
          />
          {labels.thisWorkspaceOnly}
        </label>
      ) : null}

      <div className="space-y-5">
        {EXTERNAL_AGENT_TARGET_IDS.map((targetId) => {
          const descriptor = agents.find((agent) => agent.targetId === targetId);
          if (!descriptor) return null;
          return (
            <TargetGroup
              key={targetId}
              environmentId={environmentId}
              targetId={targetId}
              canList={descriptor.capabilities.sessionListing}
              missingReason={
                descriptor.installed ? undefined : (descriptor.unavailableReason ?? 'not-installed')
              }
              filter={filter}
              reloadToken={reloadToken}
              adoptingId={adoptingId}
              hasWorkspace={workspacePath !== undefined}
              onAdopt={onAdopt}
            />
          );
        })}
      </div>
    </Dialog>
  );
}

/** The agent lists one folder at a time, and the request named none. */
function needsFolder(error: unknown): boolean {
  return error instanceof ApiError && error.code === ERROR_CODES.EXTERNAL_SESSIONS_NEED_WORKSPACE;
}

function TargetGroup({
  environmentId,
  targetId,
  canList,
  missingReason,
  filter,
  reloadToken,
  adoptingId,
  hasWorkspace,
  onAdopt,
}: {
  environmentId: string;
  targetId: ExternalAgentTargetId;
  /**
   * Whether the adapter says it can enumerate. The runtime derives the flag from
   * whether the adapter implements a listing at all, so a target without it
   * genuinely has nothing to show and is never asked.
   */
  canList: boolean;
  /** Why the agent is not there to ask, when it is not installed. */
  missingReason: ExternalAgentUnavailableReason | undefined;
  /** The one folder to list, or `undefined` for the whole machine. */
  filter: string | undefined;
  reloadToken: number;
  adoptingId?: string;
  /** Whether the chat has a folder, so the filter is there to turn on. */
  hasWorkspace: boolean;
  onAdopt: (session: ExternalNativeSession) => void;
}) {
  const { t } = useI18n();
  const labels = t.externalAgents.sessions;
  const listing = useInfiniteQuery({
    // Everything the answer depends on, so one that arrives after the filter
    // changed is filed under the filter it was asked with.
    queryKey: ['external-native-sessions', environmentId, targetId, filter ?? null, reloadToken],
    queryFn: ({ pageParam }) =>
      listExternalNativeSessions({
        environmentId,
        targetId,
        ...(filter ? { workspacePath: filter } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: canList,
    // Each request starts a vendor process: none is repeated unasked. Nothing is
    // kept past the group's life either, so every open lists afresh.
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });
  const sessions = listing.data?.pages.flatMap((page) => page.sessions);

  return (
    <section className="space-y-2">
      <MicroLabel as="h3">{t.externalAgents.target[targetId]}</MicroLabel>

      {!canList ? (
        <p className="text-xs text-fg-muted">
          {missingReason
            ? externalUnavailableText(missingReason, t)
            : targetId === 'claude'
              ? labels.unsupportedClaude
              : labels.unsupported}
        </p>
      ) : listing.isPending ? (
        <div className="flex items-center gap-2 text-xs text-fg-muted">
          <Spinner size="sm" />
          {labels.loading}
        </div>
      ) : sessions === undefined ? (
        needsFolder(listing.error) ? (
          <p className="text-xs text-fg-muted">
            {hasWorkspace ? labels.needsFolderFilter : labels.needsFolder}
          </p>
        ) : (
          <Callout tone="danger">{labels.loadFailed}</Callout>
        )
      ) : sessions.length === 0 ? (
        <p className="text-xs text-fg-muted">
          {filter !== undefined ? labels.emptyInWorkspace : labels.empty}
        </p>
      ) : (
        <>
          <ul className="space-y-1">
            {sessions.map((session) => (
              <li key={session.nativeSessionId}>
                <SessionRow
                  session={session}
                  busy={adoptingId === session.nativeSessionId}
                  disabled={adoptingId !== undefined}
                  onAdopt={() => onAdopt(session)}
                />
              </li>
            ))}
          </ul>
          {listing.isFetchNextPageError ? (
            <Callout tone="danger">{labels.loadFailed}</Callout>
          ) : null}
          {listing.hasNextPage ? (
            <Button
              variant="subtle"
              size="sm"
              loading={listing.isFetchingNextPage}
              onClick={() => void listing.fetchNextPage()}
            >
              <RefreshCw size={ICON_SM} />
              {labels.loadMore}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}

/**
 * One session.
 *
 * The heading is the vendor's title, then its preview, then nothing — and
 * "nothing" is a real branch rather than a fallback string for every vendor.
 * Cursor supplies neither, so its rows lead with the folder; only a target that
 * *should* have had text and did not gets the placeholder.
 *
 * Both strings are third-party text. They arrive already stripped of control
 * characters and cut to the session-title bound at the runtime boundary, and
 * they render as text nodes — never as markdown, never as HTML.
 */
function SessionRow({
  session,
  busy,
  disabled,
  onAdopt,
}: {
  session: ExternalNativeSession;
  busy: boolean;
  disabled: boolean;
  onAdopt: () => void;
}) {
  const { t } = useI18n();
  const labels = t.externalAgents.sessions;
  const heading = session.title ?? session.preview;

  return (
    <button
      type="button"
      onClick={onAdopt}
      disabled={disabled}
      className="flex w-full flex-col items-start gap-0.5 rounded-sm px-3 py-2 text-left transition-colors enabled:hover:bg-fill-hover disabled:opacity-50"
    >
      {heading ? (
        <span className="w-full truncate text-sm text-fg">{heading}</span>
      ) : session.workspacePath ? null : (
        <span className="w-full truncate text-sm text-fg-muted">{labels.noTitle}</span>
      )}
      <span className="flex w-full items-center gap-2 font-mono text-micro text-fg-subtle">
        {session.workspacePath ? (
          <span className="min-w-0 flex-1 truncate">{session.workspacePath}</span>
        ) : null}
        <span className="shrink-0">{relativeAge(session.updatedAtMs, labels)}</span>
        {busy ? <Loader2 size={ICON_SM} className="shrink-0 animate-spin" /> : null}
      </span>
    </button>
  );
}

/**
 * How long ago, coarsely.
 *
 * Coarse on purpose: the exact second a vendor last touched a thread is noise
 * beside "this morning". An absent timestamp renders as nothing rather than as
 * an epoch date — a row whose age the vendor did not report is still adoptable.
 */
function relativeAge(
  updatedAtMs: number | undefined,
  labels: { ageJustNow: string; ageMinutes: string; ageHours: string; ageDays: string }
): string {
  if (updatedAtMs === undefined) return '';
  const elapsed = Date.now() - updatedAtMs;
  if (elapsed < 60_000) return labels.ageJustNow;
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return formatMessage(labels.ageMinutes, { count: String(minutes) });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return formatMessage(labels.ageHours, { count: String(hours) });
  return formatMessage(labels.ageDays, { count: String(Math.floor(hours / 24)) });
}
