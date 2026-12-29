/**
 * Hub-side account-quota refresh and cache read.
 *
 * A refresh asks an open session of the account. The agent SDK has no quota read
 * without one, so with none open the runtime answers nothing and the page says
 * when the number will move.
 */

import type { ExternalAccountLimits } from '@mangostudio/shared/external-agents';

import { getDb } from '../../../db/database';
import { createDiagnosticLogger } from '../../../lib/logger';
import { getRuntimeClient } from '../../../services/runtime-client';
import { recordActivity } from '../../activity/application/record-activity';
import { quotaActivityDelta } from '../domain/quota-activity';
import {
  type ExternalAccountLimitsCacheKey,
  readExternalAccountLimitsCache,
  writeExternalAccountLimitsCache,
} from '../infrastructure/external-account-limits-cache';
import { externalSessionManager } from './external-session-manager';

const logger = createDiagnosticLogger('external-account-limits');

/** Bound for a manual refresh, the vendor's own request included. */
const REFRESH_TIMEOUT_MS = 30_000;

export async function readCachedExternalAccountLimits(
  key: ExternalAccountLimitsCacheKey
): Promise<ExternalAccountLimits | undefined> {
  return await readExternalAccountLimitsCache(key, getDb());
}

export async function refreshExternalAccountLimits(
  key: ExternalAccountLimitsCacheKey
): Promise<ExternalAccountLimits | undefined> {
  try {
    const runtime = await getRuntimeClient(key.userId, key.environmentId);
    const sessionId = externalSessionManager.sessionOfAccount(key);
    const result = await runtime.externalAgents.refreshAccountUsage(
      {
        targetId: key.targetId,
        ...(sessionId ? { sessionId } : {}),
        timeoutMs: REFRESH_TIMEOUT_MS,
      },
      { timeoutMs: REFRESH_TIMEOUT_MS + 5_000 }
    );
    if (!result.limits) return undefined;
    // Read during this call, but stamped with the runtime machine's clock, which staleness
    // cannot be judged against.
    const limits = { ...result.limits, observedAtMs: Date.now() };
    await persistExternalAccountLimits(key, limits);
    return limits;
  } catch (error) {
    logger.warn('Account-limits refresh failed', {
      targetId: key.targetId,
      environmentId: key.environmentId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * The single write path for a quota snapshot, so the manual refresh and the
 * live-turn observation cannot disagree about what a change is.
 *
 * Reading the previous row before overwriting it is what makes the activity
 * event a *delta* rather than a reading — the plan's whole reason for the kind,
 * given the agents card already shows current quota.
 */
async function persistExternalAccountLimits(
  key: ExternalAccountLimitsCacheKey,
  limits: ExternalAccountLimits
): Promise<void> {
  const db = getDb();
  const previous = await readExternalAccountLimitsCache(key, db);
  await writeExternalAccountLimitsCache(key, limits, db);

  const delta = quotaActivityDelta(previous, limits);
  if (!delta) return;

  void recordActivity({
    userId: key.userId,
    kind: 'quota_refreshed',
    environmentId: key.environmentId,
    targetId: key.targetId,
    payload: { target: key.targetId, ...delta },
  });
}

/**
 * Fire-and-forget cache write for a live turn. A database failure must never
 * disturb the turn — degrade to "no cached snapshot" and log.
 */
export function cacheExternalAccountLimitsBestEffort(
  key: ExternalAccountLimitsCacheKey,
  limits: ExternalAccountLimits,
  context: { readonly sessionId: string }
): void {
  void persistExternalAccountLimits(key, limits).catch((error: unknown) => {
    logger.warn('account_limits_cache_failed', {
      sessionId: context.sessionId,
      error: String(error),
    });
  });
}
