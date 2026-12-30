/**
 * ChatGPT plan-quota telemetry: header/payload parsing and in-memory snapshots.
 *
 * The `x-codex-*` rate-limit headers and the `/wham` payload shapes are
 * unversioned backend internals, so all protocol knowledge stays in this file
 * and every shape is parsed defensively: a malformed or absent field degrades
 * to omission (never an error), and one malformed element never discards its
 * valid siblings.
 */

import type {
  ChatGptRedeemOutcome,
  ChatGptUsageSnapshot,
  ChatGptUsageStats,
  RedeemChatGptResetCreditResponse,
} from '@mangostudio/shared/connectors';

import type { ChatGptTokenBundle } from '../../../modules/connectors/infrastructure/chatgpt/oauth-client';
import { persistChatGptUsageSamples } from './usage-sample-store';

type UsageWindow = NonNullable<ChatGptUsageSnapshot['primary']>;
type AdditionalLimit = NonNullable<ChatGptUsageSnapshot['additionalLimits']>[number];
type ResetCredits = NonNullable<ChatGptUsageSnapshot['resetCredits']>;
type ResetCreditDetail = NonNullable<ResetCredits['credits']>[number];

/** Default limit family the backend reports headers under. */
const HEADER_LIMIT_ID = 'codex';

/** An endpoint snapshot older than this is refreshed on the next status read. */
const CHATGPT_USAGE_STALE_MS = 5 * 60_000;

/** How long status reads leave the endpoint alone after a failed fetch. */
const CHATGPT_USAGE_RETRY_MS = 60_000;

/** Coerces a number that may arrive as number or numeric string. */
function coerceNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Normalizes an epoch that may be reported in seconds or milliseconds. */
function toEpochMs(value: number): number {
  return value > 1e12 ? value : value * 1000;
}

function formatEpochDate(value: number): string | undefined {
  const date = new Date(toEpochMs(value));
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : undefined;
}

function formatCompactDate(value: number): string | undefined {
  if (!Number.isInteger(value)) return undefined;
  const compactDate = String(value);
  if (!/^\d{8}$/.test(compactDate)) return undefined;
  return `${compactDate.slice(0, 4)}-${compactDate.slice(4, 6)}-${compactDate.slice(6, 8)}`;
}

function coerceStartDate(value: unknown): string | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value;
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value > 1e9) return formatEpochDate(value) ?? String(value);
  return formatCompactDate(value) ?? String(value);
}

function compareStartDate(left: { startDate: unknown }, right: { startDate: unknown }): number {
  return String(left.startDate).localeCompare(String(right.startDate));
}

function coerceBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// ---------------------------------------------------------------------------
// Header parsing (passive capture from /responses)
// ---------------------------------------------------------------------------

function parseHeaderWindow(headers: Headers, prefix: string): UsageWindow | undefined {
  const usedPercent = coerceNumber(headers.get(`${prefix}-used-percent`));
  if (usedPercent === undefined) return undefined;

  const window: UsageWindow = { usedPercent };
  const windowMinutes = coerceNumber(headers.get(`${prefix}-window-minutes`));
  if (windowMinutes !== undefined) window.windowMinutes = windowMinutes;
  const resetAt = coerceNumber(headers.get(`${prefix}-reset-at`));
  if (resetAt !== undefined) window.resetsAt = toEpochMs(resetAt);
  return window;
}

/**
 * Parses the `x-codex-*` rate-limit response headers into a snapshot, or null
 * when the response carried no usage telemetry at all.
 */
export function parseChatGptUsageHeaders(
  headers: Headers,
  capturedAt = Date.now()
): ChatGptUsageSnapshot | null {
  const snapshot: ChatGptUsageSnapshot = { capturedAt, source: 'headers' };

  const primary = parseHeaderWindow(headers, `x-${HEADER_LIMIT_ID}-primary`);
  if (primary) snapshot.primary = primary;
  const secondary = parseHeaderWindow(headers, `x-${HEADER_LIMIT_ID}-secondary`);
  if (secondary) snapshot.secondary = secondary;

  const hasCredits = coerceBoolean(headers.get(`x-${HEADER_LIMIT_ID}-credits-has-credits`));
  const unlimited = coerceBoolean(headers.get(`x-${HEADER_LIMIT_ID}-credits-unlimited`));
  const balance = coerceNumber(headers.get(`x-${HEADER_LIMIT_ID}-credits-balance`));
  if (hasCredits !== undefined || unlimited !== undefined || balance !== undefined) {
    snapshot.credits = {
      ...(hasCredits !== undefined ? { hasCredits } : {}),
      ...(unlimited !== undefined ? { unlimited } : {}),
      ...(balance !== undefined ? { balance } : {}),
    };
  }

  const reachedType = headers.get(`x-${HEADER_LIMIT_ID}-rate-limit-reached-type`);
  if (reachedType) snapshot.limitReached = true;

  const promoMessage = headers.get(`x-${HEADER_LIMIT_ID}-promo-message`);
  if (promoMessage) snapshot.promoMessage = promoMessage;

  const hasTelemetry =
    snapshot.primary ||
    snapshot.secondary ||
    snapshot.credits ||
    snapshot.limitReached ||
    snapshot.promoMessage;
  return hasTelemetry ? snapshot : null;
}

// ---------------------------------------------------------------------------
// /wham/usage payload parsing
// ---------------------------------------------------------------------------

function parsePayloadWindow(value: unknown, capturedAt: number): UsageWindow | undefined {
  const record = asRecord(value);
  const usedPercent = coerceNumber(record?.used_percent);
  if (usedPercent === undefined) return undefined;

  const window: UsageWindow = { usedPercent };
  const windowSeconds = coerceNumber(record?.limit_window_seconds);
  if (windowSeconds !== undefined) window.windowMinutes = windowSeconds / 60;
  const resetAt = coerceNumber(record?.reset_at);
  const resetAfterSeconds = coerceNumber(record?.reset_after_seconds);
  if (resetAt !== undefined) {
    window.resetsAt = toEpochMs(resetAt);
  } else if (resetAfterSeconds !== undefined) {
    window.resetsAt = capturedAt + resetAfterSeconds * 1000;
  }
  return window;
}

/** Lossy per-element parse: a malformed entry never discards valid siblings. */
function parseAdditionalLimits(value: unknown, capturedAt: number): AdditionalLimit[] {
  if (!Array.isArray(value)) return [];

  const limits: AdditionalLimit[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (!record) continue;
    const limitName = typeof record.limit_name === 'string' ? record.limit_name : undefined;
    const rateLimit = asRecord(record.rate_limit);
    const window = parsePayloadWindow(rateLimit?.primary_window, capturedAt);
    if (limitName === undefined && window === undefined) continue;
    limits.push({
      ...(limitName !== undefined ? { limitName } : {}),
      ...(window !== undefined ? { window } : {}),
    });
  }
  return limits;
}

/**
 * Parses a `GET /wham/usage` payload into a snapshot, or null when the payload
 * is not an object.
 */
export function parseChatGptUsagePayload(
  payload: unknown,
  capturedAt = Date.now()
): ChatGptUsageSnapshot | null {
  const record = asRecord(payload);
  if (!record) return null;

  const snapshot: ChatGptUsageSnapshot = { capturedAt, source: 'endpoint' };

  if (typeof record.plan_type === 'string' && record.plan_type) {
    snapshot.planType = record.plan_type;
  }

  const rateLimit = asRecord(record.rate_limit);
  const primary = parsePayloadWindow(rateLimit?.primary_window, capturedAt);
  if (primary) snapshot.primary = primary;
  const secondary = parsePayloadWindow(rateLimit?.secondary_window, capturedAt);
  if (secondary) snapshot.secondary = secondary;

  const limitReached =
    coerceBoolean(rateLimit?.limit_reached) ??
    (typeof record.rate_limit_reached_type === 'string' && record.rate_limit_reached_type
      ? true
      : undefined);
  if (limitReached !== undefined) snapshot.limitReached = limitReached;

  const credits = asRecord(record.credits);
  if (credits) {
    const hasCredits = coerceBoolean(credits.has_credits);
    const unlimited = coerceBoolean(credits.unlimited);
    const balance = coerceNumber(credits.balance);
    if (hasCredits !== undefined || unlimited !== undefined || balance !== undefined) {
      snapshot.credits = {
        ...(hasCredits !== undefined ? { hasCredits } : {}),
        ...(unlimited !== undefined ? { unlimited } : {}),
        ...(balance !== undefined ? { balance } : {}),
      };
    }
  }

  const resetCredits = asRecord(record.rate_limit_reset_credits);
  const availableCount = coerceNumber(resetCredits?.available_count);
  if (availableCount !== undefined) {
    snapshot.resetCredits = { availableCount };
  }

  const additionalLimits = parseAdditionalLimits(record.additional_rate_limits, capturedAt);
  if (additionalLimits.length > 0) snapshot.additionalLimits = additionalLimits;

  return snapshot;
}

// ---------------------------------------------------------------------------
// /wham/rate-limit-reset-credits payload parsing
// ---------------------------------------------------------------------------

/**
 * The credit list rides on every connectors-list response, so a pathological
 * payload must never bloat it past a screenful.
 */
const MAX_RESET_CREDIT_DETAILS = 20;

/** Parses an ISO-8601 timestamp into epoch ms, or undefined when unparseable. */
function parseIsoEpochMs(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Lossy single-credit parse: returns undefined when the identity fields are missing. */
function parseResetCreditDetail(credit: Record<string, unknown>): ResetCreditDetail | undefined {
  if (typeof credit.id !== 'string' || credit.id === '') return undefined;
  if (typeof credit.status !== 'string' || credit.status === '') return undefined;

  const detail: ResetCreditDetail = { id: credit.id, status: credit.status };
  if (typeof credit.reset_type === 'string' && credit.reset_type) {
    detail.resetType = credit.reset_type;
  }
  const grantedAt = parseIsoEpochMs(credit.granted_at);
  if (grantedAt !== undefined) detail.grantedAt = grantedAt;
  const expiresAt = parseIsoEpochMs(credit.expires_at);
  if (expiresAt !== undefined) detail.expiresAt = expiresAt;
  const redeemedAt = parseIsoEpochMs(credit.redeemed_at);
  if (redeemedAt !== undefined) detail.redeemedAt = redeemedAt;
  if (typeof credit.title === 'string' && credit.title) detail.title = credit.title;
  if (typeof credit.description === 'string' && credit.description) {
    detail.description = credit.description;
  }
  return detail;
}

/**
 * Parses a `GET /wham/rate-limit-reset-credits` payload. Unknown credit
 * statuses are treated as opaque (not available), and a credit whose
 * `expires_at` is already past is skipped for "next expiring" even when its
 * status still says available. Per-credit details (including redeemed and
 * expired ones — they are the reset history) are parsed lossily per element.
 */
export function parseChatGptResetCreditsPayload(
  payload: unknown,
  now = Date.now()
): ResetCredits | null {
  const record = asRecord(payload);
  if (!record) return null;

  const entries = Array.isArray(record.credits) ? record.credits : [];
  let availableFromList = 0;
  let nextExpiresAt: number | undefined;
  const details: ResetCreditDetail[] = [];
  for (const entry of entries) {
    const credit = asRecord(entry);
    if (!credit) continue;
    if (details.length < MAX_RESET_CREDIT_DETAILS) {
      const detail = parseResetCreditDetail(credit);
      if (detail) details.push(detail);
    }
    if (credit.status !== 'available') continue;
    availableFromList += 1;
    const expiresAt = parseIsoEpochMs(credit.expires_at);
    if (expiresAt === undefined || expiresAt <= now) continue;
    if (nextExpiresAt === undefined || expiresAt < nextExpiresAt) nextExpiresAt = expiresAt;
  }

  const availableCount = coerceNumber(record.available_count) ?? availableFromList;
  return {
    availableCount,
    ...(nextExpiresAt !== undefined ? { nextExpiresAt } : {}),
    ...(details.length > 0 ? { credits: details } : {}),
  };
}

// ---------------------------------------------------------------------------
// /wham/rate-limit-reset-credits/consume payload parsing
// ---------------------------------------------------------------------------

const REDEEM_OUTCOMES: readonly ChatGptRedeemOutcome[] = [
  'reset',
  'nothing_to_reset',
  'no_credit',
  'already_redeemed',
];

function isRedeemOutcome(value: unknown): value is ChatGptRedeemOutcome {
  return typeof value === 'string' && (REDEEM_OUTCOMES as readonly string[]).includes(value);
}

/**
 * Parses a `POST /wham/rate-limit-reset-credits/consume` payload. Returns null
 * for an unknown outcome code — a redemption spends a scarce user perk, so an
 * unrecognized outcome must surface as an error, never be guessed at.
 */
export function parseChatGptRedeemResponse(
  payload: unknown
): RedeemChatGptResetCreditResponse | null {
  const record = asRecord(payload);
  if (!record || !isRedeemOutcome(record.code)) return null;
  return { code: record.code, windowsReset: coerceNumber(record.windows_reset) ?? 0 };
}

// ---------------------------------------------------------------------------
// /wham/profiles/me payload parsing
// ---------------------------------------------------------------------------

/**
 * Parses the `stats` block of a `GET /wham/profiles/me` payload into usage
 * stats, or null when the payload carries no stats at all. Daily buckets are
 * parsed lossily per element and sorted ascending by date.
 */
export function parseChatGptProfileStats(payload: unknown): ChatGptUsageStats | null {
  const stats = asRecord(asRecord(payload)?.stats);
  if (!stats) return null;

  const result: ChatGptUsageStats = {};
  const lifetimeTokens = coerceNumber(stats.lifetime_tokens);
  if (lifetimeTokens !== undefined) result.lifetimeTokens = lifetimeTokens;
  const peakDailyTokens = coerceNumber(stats.peak_daily_tokens);
  if (peakDailyTokens !== undefined) result.peakDailyTokens = peakDailyTokens;
  const longestRunningTurnSec = coerceNumber(stats.longest_running_turn_sec);
  if (longestRunningTurnSec !== undefined) result.longestRunningTurnSec = longestRunningTurnSec;
  const currentStreakDays = coerceNumber(stats.current_streak_days);
  if (currentStreakDays !== undefined) result.currentStreakDays = currentStreakDays;
  const longestStreakDays = coerceNumber(stats.longest_streak_days);
  if (longestStreakDays !== undefined) result.longestStreakDays = longestStreakDays;

  if (Array.isArray(stats.daily_usage_buckets)) {
    const buckets: NonNullable<ChatGptUsageStats['dailyUsage']> = [];
    for (const entry of stats.daily_usage_buckets) {
      const bucket = asRecord(entry);
      const tokens = coerceNumber(bucket?.tokens);
      const startDate = coerceStartDate(bucket?.start_date);
      if (startDate === undefined) continue;
      if (tokens === undefined) continue;
      buckets.push({ startDate, tokens });
    }
    if (buckets.length > 0) {
      buckets.sort(compareStartDate);
      result.dailyUsage = buckets;
    }
  }

  return Object.keys(result).length > 0 ? result : null;
}

// ---------------------------------------------------------------------------
// In-memory snapshot store (keyed by ChatGPT account id)
// ---------------------------------------------------------------------------

/** The newest snapshot of each capture path; neither path reports every field. */
type AccountUsage = Partial<Record<ChatGptUsageSnapshot['source'], ChatGptUsageSnapshot>> & {
  /** Names the token, because a new one is worth asking with at once. */
  readonly endpointFailure?: { readonly at: number; readonly accessToken: string };
};

/** Who a usage read is for, and the token it asks with. */
type ChatGptUsageReader = Pick<ChatGptTokenBundle, 'accountId' | 'accessToken'>;

const usageStore = new Map<string, AccountUsage>();

/**
 * Records a snapshot; within a capture path, the newest `capturedAt` wins.
 * A promo message is sticky: the header only appears occasionally, so newer
 * headers without one keep the last seen message until another replaces it
 * (dismissal is a frontend concern).
 */
export function recordChatGptUsageSnapshot(
  accountId: string,
  snapshot: ChatGptUsageSnapshot
): void {
  const usage = usageStore.get(accountId) ?? {};
  const existing = usage[snapshot.source];
  if (existing && existing.capturedAt > snapshot.capturedAt) return;
  const promoMessage = snapshot.promoMessage ?? existing?.promoMessage;
  usageStore.set(accountId, {
    ...usage,
    [snapshot.source]: promoMessage === undefined ? snapshot : { ...snapshot, promoMessage },
  });
}

/**
 * Combines both capture paths. Headers carry no plan, reset credits or
 * additional limits, so newer headers update the endpoint snapshot instead of
 * replacing it. They omit `limitReached` when no limit is hit, so that field
 * follows the headers even when absent.
 */
export function getChatGptUsageSnapshot(accountId: string): ChatGptUsageSnapshot | null {
  const { endpoint, headers } = usageStore.get(accountId) ?? {};
  if (!endpoint || !headers) return endpoint ?? headers ?? null;
  if (headers.capturedAt > endpoint.capturedAt) {
    return { ...endpoint, limitReached: undefined, ...headers };
  }
  return headers.promoMessage === undefined
    ? endpoint
    : { ...endpoint, promoMessage: headers.promoMessage };
}

/** Records that fetching from the endpoint failed, so status reads pause before retrying. */
export function recordChatGptUsageFetchFailure(
  { accountId, accessToken }: ChatGptUsageReader,
  at = Date.now()
): void {
  usageStore.set(accountId, {
    ...usageStore.get(accountId),
    endpointFailure: { at, accessToken },
  });
}

/**
 * Whether the endpoint is due another fetch. Headers do not count: each reply
 * brings them, and the endpoint-only fields would never refresh during a chat.
 */
export function isChatGptUsageStale(
  { accountId, accessToken }: ChatGptUsageReader,
  now = Date.now()
): boolean {
  const { endpoint, endpointFailure } = usageStore.get(accountId) ?? {};
  if (endpointFailure?.accessToken === accessToken) {
    const sinceFailure = now - endpointFailure.at;
    if (sinceFailure >= 0 && sinceFailure < CHATGPT_USAGE_RETRY_MS) return false;
  }
  return !endpoint || now - endpoint.capturedAt > CHATGPT_USAGE_STALE_MS;
}

/**
 * Passive capture hook for `/responses` (and other backend) response headers.
 * Sample persistence is fire-and-forget here — this runs on the streaming hot
 * path and the write is best-effort by design.
 */
export function captureChatGptUsageHeaders(accountId: string, headers: Headers): void {
  const snapshot = parseChatGptUsageHeaders(headers);
  if (!snapshot) return;
  recordChatGptUsageSnapshot(accountId, snapshot);
  void persistChatGptUsageSamples(accountId, snapshot);
}

export function resetChatGptUsageStoreForTests(): void {
  usageStore.clear();
}
