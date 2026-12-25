import type {
  ProviderCacheMetrics,
  ProviderCacheName,
  ProviderDeprecationMetrics,
  ProviderObservabilityLogEntry,
  ProviderObservabilityLogsResponse,
  ProviderObservabilityMetrics,
  ProviderObservabilityMetricsResponse,
  ProviderProbeMetrics,
  ProviderProbeOperation,
  ProviderUsageKind,
  ProviderUsageMetrics,
} from '@mangostudio/shared/observability';
import type { ProviderType } from '@mangostudio/shared/types';

import { listAccounts } from '../../../db/accounts';
import { getDb } from '../../../db/database';

const MAX_LOG_ENTRIES = 200;
const PERSIST_DEBOUNCE_MS = 5_000;
/** Upper bound on back-to-back writes one explicit flush makes while mutations keep arriving. */
const MAX_FLUSH_PASSES = 5;
const SNAPSHOT_ROW_ID = 'observability-state';
const CACHE_ORDER: ReadonlyArray<ProviderCacheName> = [
  'sdk-client',
  'prepared-runtime',
  'provider-route',
];
const PROBE_OPERATION_ORDER: ReadonlyArray<ProviderProbeOperation> = ['healthcheck', 'model-list'];

interface MutableCacheMetrics {
  hits: number;
  misses: number;
}

interface MutableUsageMetrics {
  textTurns: number;
  imageGenerations: number;
  inputTokens: number;
  lastUsedAt: number | undefined;
}

/** What one account did with a provider. No other account gets to see it. */
interface AccountProviderMetrics {
  usage: MutableUsageMetrics;
  /** Absent until the deprecation guard refuses a turn for this provider. */
  deprecation: ProviderDeprecationMetrics | undefined;
}

interface MutableProviderMetrics {
  caches: Map<ProviderCacheName, MutableCacheMetrics>;
  probeTimeouts: Map<ProviderProbeOperation, number>;
  /** By user id. Caches and probes belong to the hub's process and are not split. */
  accounts: Map<string, AccountProviderMetrics>;
}

interface PersistedUsageMetrics {
  textTurns: number;
  imageGenerations: number;
  inputTokens: number;
  lastUsedAt?: number;
}

interface PersistedAccountMetrics {
  usage?: PersistedUsageMetrics;
  deprecation?: ProviderDeprecationMetrics;
}

interface PersistedSnapshot {
  version: number;
  nextLogId: number;
  /**
   * `usage` and `deprecation` beside `accounts` are the sums over every account that
   * releases before `accounts` wrote.
   */
  providerMetrics: Array<
    PersistedAccountMetrics & {
      provider: ProviderType;
      caches: Array<[ProviderCacheName, MutableCacheMetrics]>;
      probeTimeouts: Array<[ProviderProbeOperation, number]>;
      accounts?: Array<[string, PersistedAccountMetrics]>;
    }
  >;
  recentLogs: ProviderObservabilityLogEntry[];
}

function createEmptyUsageMetrics(): MutableUsageMetrics {
  return { textTurns: 0, imageGenerations: 0, inputTokens: 0, lastUsedAt: undefined };
}

const providerMetrics = new Map<ProviderType, MutableProviderMetrics>();
const recentLogs: ProviderObservabilityLogEntry[] = [];
let nextLogId = 0;
let persistedNextLogId = 0;
let pendingFlush: ReturnType<typeof setTimeout> | undefined;
let dirty = false;
/** Bumped on every mutation so a flush can tell whether its snapshot is still current. */
let mutationRevision = 0;

function schedulePersist(): void {
  if (pendingFlush) {
    return;
  }

  pendingFlush = setTimeout(() => {
    pendingFlush = undefined;
    void persistSnapshot();
  }, PERSIST_DEBOUNCE_MS);
}

function markDirty(): void {
  mutationRevision++;
  dirty = true;
  schedulePersist();
}

function toPersistedSnapshot(): PersistedSnapshot {
  return {
    version: 1,
    nextLogId,
    providerMetrics: Array.from(providerMetrics.entries()).map(([provider, metrics]) => ({
      provider,
      caches: Array.from(metrics.caches.entries()),
      probeTimeouts: Array.from(metrics.probeTimeouts.entries()),
      // `JSON.stringify` leaves out what is undefined.
      accounts: Array.from(metrics.accounts.entries()),
    })),
    recentLogs: [...recentLogs],
  };
}

/**
 * Restores the counters. `accountIds` are the accounts that exist: what a deleted one
 * did is dropped, and sums from before the counters were split are kept only when a
 * single account can have made them.
 */
function fromPersistedSnapshot(
  snapshot: PersistedSnapshot,
  accountIds: ReadonlyArray<string>
): void {
  providerMetrics.clear();
  recentLogs.length = 0;

  nextLogId = snapshot.nextLogId;
  persistedNextLogId = snapshot.nextLogId;

  for (const { usage, deprecation, ...entry } of snapshot.providerMetrics) {
    const sums: Array<[string, PersistedAccountMetrics]> =
      accountIds.length === 1 ? [[accountIds[0], { usage, deprecation }]] : [];
    const accounts = (entry.accounts ?? sums).filter(([userId]) => accountIds.includes(userId));
    providerMetrics.set(entry.provider, {
      caches: new Map(entry.caches),
      probeTimeouts: new Map(entry.probeTimeouts),
      accounts: new Map(
        accounts.map(([userId, account]) => [
          userId,
          {
            usage: { ...createEmptyUsageMetrics(), ...account.usage },
            deprecation: account.deprecation,
          },
        ])
      ),
    });
  }

  recentLogs.push(
    ...snapshot.recentLogs.map((entry) => ({ ...entry, message: withoutAddress(entry.message) }))
  );
}

/** Writes the current snapshot; resolves `false` only when the write failed. */
async function persistSnapshot(): Promise<boolean> {
  if (!dirty) {
    return true;
  }

  try {
    const db = getDb();
    const persistedRevision = mutationRevision;
    const json = JSON.stringify(toPersistedSnapshot());

    await db
      .insertInto('observability_snapshot')
      .values({
        id: SNAPSHOT_ROW_ID,
        snapshotJson: json,
        updatedAt: Date.now(),
      })
      .onConflict((oc) =>
        oc.column('id').doUpdateSet({ snapshotJson: json, updatedAt: Date.now() })
      )
      .execute();

    // A mutation that landed while the write awaited is not in `json`; it stays dirty.
    if (persistedRevision === mutationRevision) {
      dirty = false;
    }
    return true;
  } catch {
    // Persistence is best-effort; in-memory counters remain authoritative.
    return false;
  }
}

export async function loadObservabilitySnapshot(): Promise<void> {
  try {
    const db = getDb();
    const row = await db
      .selectFrom('observability_snapshot')
      .select('snapshotJson')
      .where('id', '=', SNAPSHOT_ROW_ID)
      .executeTakeFirst();

    if (row) {
      const parsed = JSON.parse(row.snapshotJson) as PersistedSnapshot;
      if (parsed.version === 1) {
        const accounts = await listAccounts(db);
        fromPersistedSnapshot(
          parsed,
          accounts.map(({ id }) => id)
        );
      }
    }
  } catch {
    // Missing table or malformed JSON means start fresh.
  }
}

/**
 * Persists the current snapshot now. A mutation recorded while a write is pending triggers another
 * pass (at most `MAX_FLUSH_PASSES`), so the caller, such as shutdown, resolves with the latest
 * state persisted. A failed write stops the loop; the state stays dirty for the next flush.
 *
 * @example
 * await flushObservabilitySnapshot();
 */
export async function flushObservabilitySnapshot(): Promise<void> {
  if (pendingFlush) {
    clearTimeout(pendingFlush);
    pendingFlush = undefined;
  }

  for (let pass = 0; pass < MAX_FLUSH_PASSES && dirty; pass++) {
    if (!(await persistSnapshot())) {
      return;
    }
  }
}

function ensureProviderMetrics(provider: ProviderType): MutableProviderMetrics {
  const existing = providerMetrics.get(provider);
  if (existing) {
    return existing;
  }

  const created: MutableProviderMetrics = {
    caches: new Map(),
    probeTimeouts: new Map(),
    accounts: new Map(),
  };
  providerMetrics.set(provider, created);
  return created;
}

function ensureAccountMetrics(provider: ProviderType, userId: string): AccountProviderMetrics {
  const { accounts } = ensureProviderMetrics(provider);
  const existing = accounts.get(userId);
  if (existing) return existing;

  const created: AccountProviderMetrics = {
    usage: createEmptyUsageMetrics(),
    deprecation: undefined,
  };
  accounts.set(userId, created);
  return created;
}

function ensureCacheMetrics(
  provider: ProviderType,
  cacheName: ProviderCacheName
): MutableCacheMetrics {
  const metrics = ensureProviderMetrics(provider);
  const existing = metrics.caches.get(cacheName);
  if (existing) {
    return existing;
  }

  const created: MutableCacheMetrics = { hits: 0, misses: 0 };
  metrics.caches.set(cacheName, created);
  return created;
}

/**
 * A probe message without the address it ends with. Every account of the hub reads the
 * log, and the address comes from the connector of one of them.
 */
function withoutAddress(message: string): string {
  return message.replace(/ for \S+:\/\/\S*$/, '.');
}

function appendLog(entry: Omit<ProviderObservabilityLogEntry, 'id'>): void {
  recentLogs.unshift({
    id: String(++nextLogId),
    ...entry,
    message: withoutAddress(entry.message),
  });

  if (recentLogs.length > MAX_LOG_ENTRIES) {
    recentLogs.length = MAX_LOG_ENTRIES;
  }
}

export function recordProviderCacheHit(provider: ProviderType, cacheName: ProviderCacheName): void {
  ensureCacheMetrics(provider, cacheName).hits += 1;
  markDirty();
}

export function recordProviderCacheMiss(
  provider: ProviderType,
  cacheName: ProviderCacheName
): void {
  ensureCacheMetrics(provider, cacheName).misses += 1;
  markDirty();
}

export function recordProviderProbeTimeout(input: {
  provider: ProviderType;
  operation: ProviderProbeOperation;
  message: string;
}): void {
  const metrics = ensureProviderMetrics(input.provider);
  metrics.probeTimeouts.set(input.operation, (metrics.probeTimeouts.get(input.operation) ?? 0) + 1);

  appendLog({
    timestamp: Date.now(),
    provider: input.provider,
    kind: 'probe-timeout',
    operation: input.operation,
    message: input.message,
  });

  markDirty();
}

/**
 * Record a completed provider turn so usage counters stay in sync with traffic
 * mangostudio itself generated. Fire-and-forget: this only mutates in-memory
 * counters and schedules a debounced snapshot flush, so a failure here can never
 * block or slow a generation.
 *
 * // Usage: recordProviderTurn({ userId, provider: 'openai', kind: 'text', inputTokens: 1234 });
 */
export function recordProviderTurn(input: {
  userId: string;
  provider: ProviderType;
  kind: ProviderUsageKind;
  inputTokens?: number;
}): void {
  const { usage } = ensureAccountMetrics(input.provider, input.userId);
  if (input.kind === 'text') {
    usage.textTurns += 1;
  } else {
    usage.imageGenerations += 1;
  }
  if (input.inputTokens !== undefined && input.inputTokens > 0) {
    usage.inputTokens += input.inputTokens;
  }
  usage.lastUsedAt = Date.now();
  markDirty();
}

/**
 * Record a turn the deprecation guard refused.
 *
 * This is the whole telemetry story for a deprecation: a counter that a
 * maintainer can read before deciding the window has elapsed. It rides the
 * observability snapshot that already exists rather than opening a reporting
 * channel — nothing here leaves the machine.
 *
 * // Usage: recordDeprecatedProviderAttempt({ userId, provider: 'cursor', modelId: 'cursor/auto' });
 */
export function recordDeprecatedProviderAttempt(input: {
  userId: string;
  provider: ProviderType;
  modelId?: string;
}): void {
  const metrics = ensureAccountMetrics(input.provider, input.userId);
  metrics.deprecation = {
    refusedTurns: (metrics.deprecation?.refusedTurns ?? 0) + 1,
    lastAttemptedAt: Date.now(),
    ...(input.modelId ? { lastModelId: input.modelId } : {}),
  };
  markDirty();
}

function toProviderCacheMetrics(
  cacheName: ProviderCacheName,
  metrics: MutableCacheMetrics
): ProviderCacheMetrics {
  const total = metrics.hits + metrics.misses;
  return {
    cacheName,
    hits: metrics.hits,
    misses: metrics.misses,
    hitRate: total === 0 ? 0 : metrics.hits / total,
  };
}

function toProviderProbeMetrics(
  operation: ProviderProbeOperation,
  timeoutCount: number
): ProviderProbeMetrics {
  return {
    operation,
    timeoutCount,
  };
}

function toProviderUsageMetrics(metrics: MutableUsageMetrics): ProviderUsageMetrics | undefined {
  const { textTurns, imageGenerations, inputTokens, lastUsedAt } = metrics;
  if (textTurns === 0 && imageGenerations === 0 && inputTokens === 0) {
    return undefined;
  }
  return {
    textTurns,
    imageGenerations,
    inputTokens,
    ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
  };
}

function toProviderObservabilityMetrics(
  provider: ProviderType,
  metrics: MutableProviderMetrics,
  userId: string
): ProviderObservabilityMetrics {
  const caches = CACHE_ORDER.map((cacheName) => {
    const cacheMetrics = metrics.caches.get(cacheName);
    return toProviderCacheMetrics(cacheName, cacheMetrics ?? { hits: 0, misses: 0 });
  });

  const probeTimeouts = PROBE_OPERATION_ORDER.map((operation) =>
    toProviderProbeMetrics(operation, metrics.probeTimeouts.get(operation) ?? 0)
  );

  const account = metrics.accounts.get(userId);
  const usage = account && toProviderUsageMetrics(account.usage);

  return {
    provider,
    totalProbeTimeouts: probeTimeouts.reduce((total, item) => total + item.timeoutCount, 0),
    caches,
    probeTimeouts,
    ...(usage !== undefined ? { usage } : {}),
    ...(account?.deprecation ? { deprecatedAttempts: account.deprecation } : {}),
  };
}

/** The hub's caches and probes, with the turns, tokens and refusals of `userId` alone. */
export function getProviderObservabilityMetrics(
  userId: string
): ProviderObservabilityMetricsResponse {
  const providers = Array.from(providerMetrics.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([provider, metrics]) => toProviderObservabilityMetrics(provider, metrics, userId));

  return {
    generatedAt: Date.now(),
    providers,
  };
}

export function getProviderObservabilityLogs(
  limit = MAX_LOG_ENTRIES
): ProviderObservabilityLogsResponse {
  return {
    generatedAt: Date.now(),
    entries: recentLogs.slice(0, limit),
  };
}

/** Drops what a deleted account did, from memory and from the stored snapshot. */
export async function forgetAccountObservability(userId: string): Promise<void> {
  for (const { accounts } of providerMetrics.values()) accounts.delete(userId);
  markDirty();
  await flushObservabilitySnapshot();
}

export function resetProviderObservability(): void {
  providerMetrics.clear();
  recentLogs.length = 0;
  nextLogId = persistedNextLogId;
  mutationRevision++;
  dirty = true;

  schedulePersist();
}
