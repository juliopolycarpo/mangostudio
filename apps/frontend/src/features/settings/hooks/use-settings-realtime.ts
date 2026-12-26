import { SETTINGS_SCOPES, SETTINGS_TOPIC, type SettingsScope } from '@mangostudio/shared/realtime';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';

import { catalogKeys } from '@/hooks/use-model-catalog';
import { invalidateForSignal } from '@/lib/realtime/read-after-subscribe';
import { type RealtimeSignal } from '@/lib/realtime/realtime-client';
import { useRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import { isOwnWriterId } from '@/lib/realtime/writer-id';

import { agentSettingsKeys } from '../agents/queries';
import { appSettingsKeys } from '../app/queries';
import { connectorKeys } from '../connectors/hooks/use-connectors';
import { mcpServerKeys } from '../mcp/queries';
import { providerSettingsKeys } from '../providers/queries';
import { toolSettingsKeys } from '../tools/queries';

/**
 * Sections refreshed here. `tool-identity` rides the same topic but has its own
 * subscriber beside the identity query.
 */
type SettingsPageScope = Exclude<SettingsScope, 'tool-identity'>;

function isSettingsPageScope(scope: SettingsScope): scope is SettingsPageScope {
  return scope !== 'tool-identity';
}

/**
 * Section → cache families. A section maps to the roots of its own query-key
 * families, so a write to one section never refetches the others.
 */
const SECTION_QUERY_KEYS: Record<SettingsPageScope, readonly (readonly unknown[])[]> = {
  app: [appSettingsKeys.all],
  provider: [providerSettingsKeys.all],
  tool: [toolSettingsKeys.all],
  agent: [agentSettingsKeys.all],
  mcp: [mcpServerKeys.list()],
  models: [catalogKeys.all, connectorKeys.status],
};

/** Sections whose writes name their tab, and whose own mutation already refreshes the cache. */
const SECTIONS_SKIPPING_OWN_ECHO: ReadonlySet<SettingsPageScope> = new Set([
  'app',
  'agent',
  'mcp',
  'models',
]);

/**
 * Sections to refresh for a signal.
 *
 * App settings auto-save is optimistic: this tab already holds the value it
 * just wrote, and the server's echo of that write can land while the user is
 * still editing the same control. Refetching then would replace what they are
 * typing with what they typed a moment earlier. The writer id names the
 * originating tab, so the echo of this tab's own write drops the sections that
 * send one and nothing else — another tab's write, a hub-originated event, or a frame
 * from a hub that sends no writer id all apply at once.
 *
 * Dropping only the written section keeps the others live: a `provider` event
 * still applies during an app settings edit.
 */
function sectionsToRefresh(signal: RealtimeSignal): readonly SettingsPageScope[] {
  if (signal.type === 'subscribed') {
    // The ack covers every section: events published while the socket was
    // down are not replayed, so there is nothing narrower to go on.
    return SETTINGS_SCOPES.filter(isSettingsPageScope);
  }

  // Only exact-topic matches reach this listener, so a real event's scopes are
  // already settings sections.
  const scopes = (signal.message.scopes as readonly SettingsScope[] | undefined) ?? SETTINGS_SCOPES;
  const writerId = 'writerId' in signal.message ? signal.message.writerId : undefined;
  const ownEcho = isOwnWriterId(writerId);
  return scopes
    .filter(isSettingsPageScope)
    .filter((scope) => !(ownEcho && SECTIONS_SKIPPING_OWN_ECHO.has(scope)));
}

async function invalidateScopes(
  queryClient: QueryClient,
  scopes: readonly SettingsPageScope[],
  signal: RealtimeSignal
): Promise<void> {
  await Promise.all(
    scopes
      .flatMap((scope) => SECTION_QUERY_KEYS[scope])
      .map((queryKey) => invalidateForSignal(queryClient, signal, { queryKey }))
  );
}

/**
 * Keeps what the settings pages edit fresh in every signed-in tab: a chat reads
 * the agents, models and settings too, so writes from another tab, and writes
 * made on a sibling page, land without waiting for a window focus. Only queries
 * that are on screen refetch; the rest are marked stale.
 *
 * Mounted once with the app state rather than per page, so the subscription
 * survives navigation instead of churning a socket topic each time.
 * A subscription acknowledgement refreshes every section because events
 * published while the socket was down are not replayed.
 */
export function useSettingsRealtimeInvalidation(): void {
  const queryClient = useQueryClient();

  useRealtimeInvalidation(SETTINGS_TOPIC, 'settings-sections', (signal) =>
    invalidateScopes(queryClient, sectionsToRefresh(signal), signal)
  );
}
