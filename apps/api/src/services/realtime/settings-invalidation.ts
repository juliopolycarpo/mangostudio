/**
 * Publishes settings invalidation events on the realtime bus.
 *
 * The `settings` topic is shared by several modules, each owning one section,
 * so the mapping lives beside the bus instead of inside any one of them.
 */
import {
  type RealtimeInvalidateEvent,
  RealtimeWriterIdSchema,
  SETTINGS_TOPIC,
  type SettingsScope,
} from '@mangostudio/shared/realtime';
import Value from 'typebox/value';

import { getRealtimeBus } from './realtime-bus';

/**
 * Fire-and-forget, and only after the owning write succeeded: the socket is an
 * optimization, so a missing subscriber or a failed fan-out must never affect
 * the response the caller is about to return.
 *
 * `writerId` names the tab that made the write so it can skip the echo of its
 * own change. It is relayed, not trusted: an id that is not a valid
 * `RealtimeWriterId` is dropped rather than published, which makes the event
 * read as anyone else's write and costs that tab one redundant refetch.
 */
export function publishSettingsInvalidation(
  userId: string,
  scope: SettingsScope,
  writerId?: string
): void {
  // Routes resolve the id as `user?.id ?? ''`; an unauthenticated write has no
  // subscriber to reach anyway.
  if (userId.length === 0) return;

  getRealtimeBus().publish(userId, settingsEvent(scope, writerId));
}

/**
 * Announces that the models and connectors an account sees changed. `userId` is
 * undefined for a connector every account shares, which reaches them all.
 *
 * @example publishModelCatalogInvalidation(connector.userId ?? undefined, writerId);
 */
export function publishModelCatalogInvalidation(
  userId: string | undefined,
  writerId?: string
): void {
  if (userId === undefined) getRealtimeBus().broadcast(settingsEvent('models', writerId));
  else publishSettingsInvalidation(userId, 'models', writerId);
}

function settingsEvent(scope: SettingsScope, writerId?: string): RealtimeInvalidateEvent {
  return {
    type: 'invalidate',
    topic: SETTINGS_TOPIC,
    scopes: [scope],
    ...(writerId !== undefined && Value.Check(RealtimeWriterIdSchema, writerId)
      ? { writerId }
      : {}),
  };
}
