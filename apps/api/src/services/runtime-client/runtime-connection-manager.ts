import { CLOSE_CODES, RemoteError, RESERVED_ERROR_CODES } from '@mangostudio/protocol';
import type {
  EnvironmentConnectionState,
  EnvironmentConnectionStatus,
  EnvironmentTransportKind,
} from '@mangostudio/shared/environments';
import {
  ContainerFailureReasonSchema,
  LOCAL_ENVIRONMENT_ID,
  LOCAL_ENVIRONMENT_NAME,
  type LocalFailureReason,
  LocalFailureReasonSchema,
  SshFailureReasonSchema,
} from '@mangostudio/shared/environments';
import {
  type HubExternalAgentIsolation,
  narrowRuntimeErrorCode,
  RUNTIME_ALREADY_BOUND_CLOSE_CODE,
  type RuntimeCapabilityManifest,
  type RuntimeDiscoverResult,
  type RuntimeErrorCode,
} from '@mangostudio/shared/runtime-contract';
import type { RuntimeHealthReport } from '@mangostudio/shared/runtime-home';
import Value from 'typebox/value';

import { accountExists } from '../../db/accounts';
import { getDb } from '../../db/database';
import { raceAgainstAbort } from '../../lib/abort-race';
import { isAccountClosed } from '../../lib/account-gate';
import { getVersion, isDevelopmentVersion } from '../../lib/config';
import {
  EnvironmentUnavailableError,
  type EnvironmentUnavailableReason,
} from '../../lib/environment-unavailable';
import { createDiagnosticLogger, type DiagnosticLogger } from '../../lib/logger';
import { resolveRuntimeLaunchCommand, RuntimeBinaryNotFoundError } from '../../lib/runtime-paths';
import {
  type EnvironmentStateTransitionRecorder,
  recordEnvironmentStateTransition,
} from '../../modules/environments/application/record-environment-activity';
import {
  assertEnvironmentConfig,
  environmentConfigFor,
  isEnvironmentConfigValid,
} from '../../modules/environments/domain/environment-config';
import { wslLaunchCommand } from '../../modules/environments/domain/wsl-runtime-release';
import { environmentRepository } from '../../modules/environments/infrastructure/environment-repository';
import { resolveWslExecutable } from '../../modules/environments/infrastructure/wsl-executable';
import { wslProvisioner } from '../../modules/environments/infrastructure/wsl-provisioner';
import { publishEnvironmentInvalidation } from '../realtime/environment-invalidation';
import { connectContainerRuntime } from './connect-container-runtime';
import { connectHttpRuntime } from './connect-http-runtime';
import { connectSshRuntime } from './connect-ssh-runtime';
import { type HubWorkspaceBinding, STAND_IN_USER_ID } from './hub-workspace-authority';
import {
  capabilityManifestFromHealth,
  type PrunedHealthReport,
  pruneUnknownExternalAgentHealth,
} from './manifest-from-health';
import type { RuntimeClient } from './runtime-client';
import { registerRuntimeConnectionRelease } from './runtime-connection-release';
import {
  type ManagedRuntimeConnection,
  type RuntimeConnectContext,
  type RuntimeConnectionCloseReason,
  type RuntimeConnectPhase,
  type RuntimeEnvironmentDefinition,
  spawnedConnection,
} from './runtime-connector';
import {
  type RuntimeDiscoveryCache,
  runtimeDiscoveryCache,
  runtimeDiscoveryKey,
} from './runtime-discovery-cache';
import {
  type RuntimeLaunchFailure,
  RuntimeTerminationIncompleteError,
  spawnRuntimeChild,
} from './spawn-runtime-child';

/** Last `runtime.health` retained across disconnect the way the manifest is. */
export interface CachedRuntimeHealth {
  readonly health: RuntimeHealthReport;
  readonly readAtMs: number;
}

export type RuntimeEnvironmentResolver = (
  userId: string,
  environmentId: string
) => Promise<RuntimeEnvironmentDefinition | null>;

export type RuntimeEnvironmentConnector = (
  definition: RuntimeEnvironmentDefinition,
  onUnavailable: () => void,
  context: RuntimeConnectContext
) => Promise<ManagedRuntimeConnection>;

/**
 * Where an interactive connect got to before it answered.
 *
 * `pulling` is not a failure and not a timeout: the attempt owns the download
 * and keeps running, the card follows it over realtime, and a client that is
 * not subscribed can poll the environment's status instead.
 */
export type RuntimeConnectOutcome = 'connected' | 'pulling';

/** One connection a manager holds or is opening. A reconnect is a new revision. */
export interface RuntimeConnectionLease {
  readonly userId: string;
  readonly environmentId: string;
  readonly revision: number;
}

export interface RuntimeConnectionManagerOptions {
  readonly resolveEnvironment: RuntimeEnvironmentResolver;
  readonly connectors: Partial<Record<EnvironmentTransportKind, RuntimeEnvironmentConnector>>;
  readonly publish?: (userId: string) => void;
  /** Overridable so a test can assert transitions without touching the database. */
  readonly recordTransition?: EnvironmentStateTransitionRecorder;
  /**
   * Per-transport connect deadlines, defaulting to {@link CONNECT_DEADLINE_MS}.
   * A transport with no entry is unbounded here and bounds itself. Overridable
   * so a test can prove the deadline in milliseconds: `setSystemTime` moves
   * `Date.now()` and not timers, so the real 10s would be waited out for real.
   */
  readonly connectDeadlinesMs?: Partial<Record<EnvironmentTransportKind, number>>;
  /** Told of every new connection's manifest, so a changed build drops its cached surface. */
  readonly discoveryCache?: RuntimeDiscoveryCache;
  /**
   * Maximum release wait for an opener ignoring cancellation, defaulting to 6s.
   * Expiry rejects incomplete cleanup. Live connection closes remain awaited.
   */
  readonly openerReleaseTimeoutMs?: number;
  /**
   * How long a new connection waits for the `runtime.health` read that lists the agents the
   * runtime hosts, defaulting to {@link HOSTED_AGENTS_READ_TIMEOUT_MS}. The protocol session has
   * no request deadline of its own, so without this a peer that answers hello and then never
   * health would hold every connect.
   */
  readonly hostedAgentsReadTimeoutMs?: number;
  /**
   * Deadline on a `runtime.health` refresh whose caller names none, defaulting to
   * {@link MANIFEST_REFRESH_TIMEOUT_MS}. A caller's own `timeoutMs` wins.
   */
  readonly manifestRefreshTimeoutMs?: number;
  /** Where health entries the hub chose to skip are reported; tests record here. */
  readonly healthLogger?: DiagnosticLogger;
}

/**
 * Told when a peer that used to consent to external agents no longer does.
 *
 * The runtime closes its own sessions when its consent poll turns the capability
 * off, but that close emits no event and does not drop the socket, so nothing
 * else here would tell the hub that the vendor sessions it believes it owns are
 * gone. Registered rather than imported: the session manager lives in a module
 * that already depends on this file.
 */
export type ExternalAgentsRevokedObserver = (userId: string, environmentId: string) => void;
export type TerminalsRevokedObserver = (userId: string, environmentId: string) => void;

interface RuntimeConnectionEntry {
  /**
   * Why the last real connect attempt failed, kept so a refusal inside the
   * backoff window names that cause rather than a bare "backing off".
   */
  lastRefusalReason?: EnvironmentUnavailableReason;
  /** Who this connection belongs to, so a status sweep never crosses accounts. */
  userId: string;
  environmentId: string;
  revision: number;
  status: EnvironmentConnectionStatus;
  /** Display name, known once a definition resolved. Falls back to the id. */
  environmentName?: string;
  /**
   * The last settled state this entry reported to the activity feed.
   *
   * `undefined` until the first settled state is seen, which is what keeps a
   * hub restart quiet: entries start empty, so the `disconnected → connecting →
   * connected` walk that every environment does on the first read after a
   * restart has nothing to diff against and reports nothing.
   */
  announcedState?: SettledConnectionState;
  /** Known once a definition resolved; decides whether a backoff applies. */
  transportKind?: EnvironmentTransportKind;
  connection?: ManagedRuntimeConnection;
  /** Immutable build ceiling and handshake-only facts for the live connection. */
  announcedManifest?: RuntimeCapabilityManifest;
  connecting?: Promise<RuntimeClient>;
  /** Openers and closes still owning resources, even after callers stop waiting. */
  pendingTeardowns?: Set<Promise<void>>;
  /** Failed resource releases remain observable after their pending work settles. */
  failedTeardowns?: Set<Promise<void>>;
  /** Starts a bounded cancellation wait for each raw opener that has not settled. */
  pendingOpenings?: Set<() => void>;
  /** Shared by releases until every resource they observed has settled. */
  releasing?: Promise<void>;
  /** Consecutive failures since the last connection that proved itself. */
  failureCount: number;
  /** Epoch ms of the last successful handshake, used to judge that. */
  connectedAtMs?: number;
  /** Epoch ms the cached manifest was last read from the peer. */
  manifestReadAtMs?: number;
  /** In-flight background refresh, so reads coalesce onto one round-trip. */
  manifestRefresh?: Promise<void>;
  /**
   * Full `runtime.health` last read from the peer. Kept across disconnect so a
   * card can still show version/digest/slot after the socket drops.
   */
  health?: RuntimeHealthReport;
  /** Epoch ms {@link health} was last read. */
  healthReadAtMs?: number;
  /**
   * Target ids health named that this build cannot, already logged. A refresh
   * repeats every few seconds and the peer's answer does not change between
   * them, so each id is reported once per environment rather than per read.
   */
  skippedTargetIdsLogged?: Set<string>;
  /** Same rule for isolation methods this build has no enum member for. */
  skippedIsolationMethodsLogged?: Set<string>;
  /**
   * Epoch ms before which a lazy connect fails fast instead of respawning.
   * `Infinity` latches the environment until someone connects it explicitly.
   */
  retryAfterMs: number;
  /** The next transport loss is an intentional binary handoff, not a crash. */
  expectedUpdateDisconnect?: boolean;
  /**
   * Cancels the current attempt's long steps. Replaced per attempt and aborted
   * by `#release`, which is what a disconnect, a delete and shutdown all go
   * through — so the one affordance that stops a download is the one already on
   * the card.
   */
  abort?: AbortController;
  /**
   * Woken when an attempt on this entry enters the pull phase. Kept per entry
   * rather than per attempt so a second connect that coalesced onto an
   * in-flight one is told about the pull it joined instead of waiting it out.
   */
  pullWaiters?: Set<() => void>;
}

/**
 * 1s, 2s, 4s, 8s — the fifth failure hits the attempt cap and latches the
 * environment instead of waiting again. `RECONNECT_MAX_DELAY_MS` only binds if
 * `MAX_RECONNECT_ATTEMPTS` grows past the point where doubling reaches it.
 */
const RECONNECT_BASE_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 30_000;
const MAX_RECONNECT_ATTEMPTS = 5;

/**
 * How long a record a runtime refused as bound elsewhere waits before a lazy
 * caller may try it again. Deliberately slower than the crash backoff: the
 * refusal is not a fault that goes away on its own in seconds, and every retry
 * is a dial the holder's runtime has to answer.
 */
export const BOUND_ELSEWHERE_RETRY_MS = 60_000;

/** Logs each real connect failure once, with the full text the HTTP layer withholds. */
const connectLogger = createDiagnosticLogger('runtime-connection');

/** Reports what the hub chose not to read from a peer's health, once per id. */
const healthLogger = createDiagnosticLogger('runtime-health');

/**
 * True when the runtime closed the handshake with the already-bound code.
 *
 * @example
 * isBoundElsewhere(new RemoteError('UNAVAILABLE', 'closed', { closeCode: 4423 })); // true
 */
export function isBoundElsewhere(error: unknown): error is RemoteError {
  return (
    error instanceof RemoteError && error.details?.closeCode === RUNTIME_ALREADY_BOUND_CLOSE_CODE
  );
}

/**
 * How long a connection must survive to count as healthy. A runtime that dies
 * moments after every handshake would otherwise clear the failure count on each
 * attempt and never reach the cap, respawning for as long as callers keep
 * asking — the crash loop the backoff exists to stop.
 */
const HEALTHY_CONNECTION_MS = 10_000;

/**
 * How long the handshake manifest is trusted before an environment read asks
 * the peer again. Consent changes on the machine, not through the hub, so
 * there is nothing to invalidate on — the card would otherwise show the
 * profile the runtime had at connect until someone reconnected it.
 *
 * The refresh is a `runtime.health` round-trip per connected environment, so
 * it runs in the background and off the read path; the window is what keeps a
 * polling card from making one per poll.
 */
const MANIFEST_FRESHNESS_MS = 15_000;

/**
 * The default deadline on a `runtime.health` refresh. The protocol session fails a request only
 * when its caller names a deadline, so a refresh that named none would wait on a peer that went
 * quiet until the liveness ping dropped it (and a handler would wait until Bun's own limit).
 */
export const MANIFEST_REFRESH_TIMEOUT_MS = 10_000;

/** The default bound on the connect-time read of hosted agents; see the option. */
const HOSTED_AGENTS_READ_TIMEOUT_MS = 5_000;

/**
 * Transports where the hub cannot open the connection at all — the runtime
 * dials in when it is ready. Nothing here is retryable by the hub, so a backoff
 * would only be a timer counting down against an event it cannot cause.
 */
const DIAL_IN_TRANSPORT_KINDS = new Set<EnvironmentTransportKind>(['websocket']);

function isDialIn(transportKind: EnvironmentTransportKind | undefined): boolean {
  return transportKind !== undefined && DIAL_IN_TRANSPORT_KINDS.has(transportKind);
}

/**
 * How long an attempt may run before the hub stops believing in it, per
 * transport.
 *
 * `getClient` hands the entry's in-flight promise to every later caller, so one
 * attempt that never settles is a runtime every subsequent call waits on
 * forever, not one call that fails (#922). Every connector registered today
 * bounds itself, so none is listed: the hub's own Local runtime used to run in
 * this process with no spawn and therefore no bound, but it is now a spawned
 * child, held to the same handshake timeout as `stdio` (5s, 30s on Windows) —
 * which a shorter deadline here would cut off on a slow Windows start. The
 * remote transports bound themselves at lengths that suit what they do; a
 * cold image pull is legitimately minutes. A connector that cannot bound
 * itself belongs here.
 */
const CONNECT_DEADLINE_MS: Partial<Record<EnvironmentTransportKind, number>> = {};

/** A connection's map key: the same `(user, environment)` scope the discovery cache keys by. */
const connectionKey = runtimeDiscoveryKey;

/**
 * The states worth remembering. `connecting` is a step on the way to one of
 * these, so recording it would put two rows in the feed for every reconnect and
 * neither would say anything the next one does not.
 */
type SettledConnectionState = Exclude<EnvironmentConnectionState, 'connecting'>;

function settledState(status: EnvironmentConnectionStatus): SettledConnectionState | undefined {
  return status.state === 'connecting' ? undefined : status.state;
}

/**
 * Backoff is a deadline rather than a timer: nothing is scheduled, so a
 * disabled, deleted, or simply unused environment never respawns on its own,
 * and there is no pending callback for shutdown to forget to cancel. The next
 * caller that actually needs the runtime pays for the retry.
 */
function retryDeadline(failureCount: number, errorCode: RuntimeErrorCode, dialIn: boolean): number {
  // Latching a dial-in transport would be a dead state no button can clear:
  // the hub never dials, so nothing it does can produce the connection the
  // deadline is holding back. That includes a protocol mismatch — a runtime
  // that was upgraded and redials has to be able to take over.
  if (dialIn) return 0;
  // A stale binary cannot fix itself by being asked again; require a reinstall
  // and an explicit reconnect rather than burning attempts on it.
  if (
    errorCode === RESERVED_ERROR_CODES.PROTOCOL_MISMATCH ||
    failureCount >= MAX_RECONNECT_ATTEMPTS
  ) {
    return Number.POSITIVE_INFINITY;
  }
  const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** (failureCount - 1), RECONNECT_MAX_DELAY_MS);
  return Date.now() + delay;
}

/**
 * What a caller joins instead of opening a connection: the attempt in flight,
 * else the live connection. The attempt comes first because it installs its
 * connection before it has read which agents the runtime hosts.
 */
function joinableClient(
  entry: RuntimeConnectionEntry | undefined
): Promise<RuntimeClient> | RuntimeClient | undefined {
  return entry?.connecting ?? entry?.connection?.client;
}

function describeBackoff(environmentId: string, entry: RuntimeConnectionEntry): string {
  if (entry.retryAfterMs === Number.POSITIVE_INFINITY) {
    return `Environment "${environmentId}" stopped retrying after ${entry.failureCount} failed connection attempt(s). Reconnect it once the cause is fixed.`;
  }
  const seconds = Math.max(1, Math.ceil((entry.retryAfterMs - Date.now()) / 1_000));
  return `Environment "${environmentId}" is unavailable; the next connection attempt is allowed in ${seconds}s.`;
}

/**
 * The refusal for a connect attempt made inside the backoff window. When a
 * retry is scheduled it carries the wait, so the HTTP layer can send
 * `Retry-After`; a latched environment (infinite deadline) has none to give.
 */
function backoffUnavailable(
  environmentId: string,
  entry: RuntimeConnectionEntry
): EnvironmentUnavailableError {
  const message = describeBackoff(environmentId, entry);
  if (entry.retryAfterMs === Number.POSITIVE_INFINITY) {
    return new EnvironmentUnavailableError('stopped-retrying', message);
  }
  return new EnvironmentUnavailableError(entry.lastRefusalReason ?? 'backing-off', message, {
    retryAfterSeconds: (entry.retryAfterMs - Date.now()) / 1_000,
  });
}

/**
 * Every refusal this manager raises is a connect-time failure: nothing has been
 * sent to the runtime, so callers (and the HTTP layer) may treat it as safe to
 * retry. Runtime-sent `UNAVAILABLE` errors are deliberately a different type.
 */
function unavailable(
  message: string,
  reason: EnvironmentUnavailableReason = 'unavailable'
): EnvironmentUnavailableError {
  return new EnvironmentUnavailableError(reason, message);
}

/**
 * Callers branch on the unavailable code to decide that a tool call failed
 * because its target is gone, so every connect failure keeps that code when it
 * is thrown. The specific cause is preserved separately on the connection
 * status, which is what the Environments UI reads.
 */
function normalizeUnavailable(error: unknown): EnvironmentUnavailableError {
  if (error instanceof EnvironmentUnavailableError) return error;
  const details = error instanceof RemoteError ? error.details : undefined;
  const reason: EnvironmentUnavailableReason =
    details?.localFailureReason === 'binary-missing'
      ? 'binary-missing'
      : details?.closeCode === CLOSE_CODES.UNAUTHORIZED
        ? 'credential-refused'
        : 'start-failed';
  return new EnvironmentUnavailableError(
    reason,
    error instanceof Error ? error.message : String(error),
    { details }
  );
}

/**
 * What the card says about the peer's release. Remote transports connect
 * across a release boundary on purpose — `requireMatchingRelease` is off for
 * them — so the drift has to be reported rather than refused, and the compare
 * happens here because the hub is the only side that holds both strings.
 */
function peerRelease(
  runtimeVersion: string | undefined
): Pick<EnvironmentConnectionStatus, 'runtimeVersion' | 'runtimeVersionDrift'> {
  if (!runtimeVersion) return {};
  const hubVersion = getVersion();
  return {
    runtimeVersion,
    runtimeVersionDrift: !isDevelopmentVersion(hubVersion) && runtimeVersion !== hubVersion,
  };
}

function statusErrorCode(error: unknown): RuntimeErrorCode {
  return error instanceof RemoteError
    ? narrowRuntimeErrorCode(error.code)
    : RESERVED_ERROR_CODES.UNAVAILABLE;
}

/**
 * The transport-specific half of a failure, when the connector could name one.
 *
 * ssh and container launches produce one for the same reason: their
 * clients report several unrelated causes — an unverified host key, a refused
 * credential, a daemon nobody started, an image that does not exist — through
 * one exit status that `errorCode` cannot distinguish, and each needs a
 * different fix. Local names a missing binary, whose fix is a build or a
 * reinstall rather than a retry. Validated rather than trusted: the values come
 * back through an untyped details bag.
 */
function failureDetail(
  error: unknown
): Pick<
  EnvironmentConnectionStatus,
  'sshFailureReason' | 'containerFailureReason' | 'localFailureReason'
> {
  const details = error instanceof RemoteError ? error.details : undefined;
  const ssh = details?.sshFailureReason;
  const container = details?.containerFailureReason;
  const local = details?.localFailureReason;
  return {
    ...(Value.Check(SshFailureReasonSchema, ssh) ? { sshFailureReason: ssh } : {}),
    ...(Value.Check(ContainerFailureReasonSchema, container)
      ? { containerFailureReason: container }
      : {}),
    ...(Value.Check(LocalFailureReasonSchema, local) ? { localFailureReason: local } : {}),
  };
}

export class RuntimeConnectionManager {
  readonly #connectors: RuntimeConnectionManagerOptions['connectors'];
  readonly #entries = new Map<string, RuntimeConnectionEntry>();
  readonly #closings = new WeakMap<ManagedRuntimeConnection, Promise<void>>();
  readonly #publishHook: (userId: string) => void;
  readonly #recordTransition: EnvironmentStateTransitionRecorder;
  readonly #resolveEnvironment: RuntimeEnvironmentResolver;
  readonly #discoveryCache: RuntimeDiscoveryCache;
  readonly #connectDeadlinesMs: Partial<Record<EnvironmentTransportKind, number>>;
  readonly #hostedAgentsReadTimeoutMs: number;
  readonly #manifestRefreshTimeoutMs: number;
  readonly #healthLogger: DiagnosticLogger;
  readonly #openerReleaseTimeoutMs: number;
  #externalAgentsRevoked: ExternalAgentsRevokedObserver | undefined;
  #terminalsRevoked: TerminalsRevokedObserver | undefined;
  #shutdown: Promise<void> | undefined;

  constructor(options: RuntimeConnectionManagerOptions) {
    this.#connectors = options.connectors;
    // Startup child teardown can take 5s (terminate + kill + exit grace). Allow
    // that to finish, leaving room in the server's 12s budget for final cleanup.
    this.#openerReleaseTimeoutMs = options.openerReleaseTimeoutMs ?? 6_000;
    this.#connectDeadlinesMs = options.connectDeadlinesMs ?? CONNECT_DEADLINE_MS;
    this.#hostedAgentsReadTimeoutMs =
      options.hostedAgentsReadTimeoutMs ?? HOSTED_AGENTS_READ_TIMEOUT_MS;
    this.#manifestRefreshTimeoutMs =
      options.manifestRefreshTimeoutMs ?? MANIFEST_REFRESH_TIMEOUT_MS;
    this.#healthLogger = options.healthLogger ?? healthLogger;
    this.#publishHook = options.publish ?? (() => undefined);
    this.#recordTransition = options.recordTransition ?? recordEnvironmentStateTransition;
    this.#resolveEnvironment = options.resolveEnvironment;
    this.#discoveryCache = options.discoveryCache ?? runtimeDiscoveryCache;
  }

  /**
   * Announces a status change to this user's tabs, and to the activity feed when
   * the change settled somewhere new.
   *
   * A method rather than the injected hook itself so the ~16 sites that already
   * call `#publish` immediately after assigning `entry.status` keep working
   * unchanged — every one of them is a state change someone should hear about,
   * and a second call added beside each is a second call someone will forget.
   *
   * The loop walks every entry in the process and skips the ones belonging to
   * other accounts; it filters rather than scopes. On a hub holding a handful of
   * connections that is cheaper than the second index it would take to avoid.
   */
  #publish(userId: string): void {
    for (const entry of this.#entries.values()) {
      if (entry.userId !== userId) continue;
      const state = settledState(entry.status);
      if (state === undefined || state === entry.announcedState) continue;

      const previousState = entry.announcedState;
      entry.announcedState = state;
      if (previousState === undefined) continue;

      this.#recordTransition({
        userId,
        environmentId: entry.environmentId,
        environmentName: entry.environmentName ?? entry.environmentId,
        previousState,
        state,
      });
    }
    this.#publishHook(userId);
  }

  /** Replaces any previous observer; the hub registers one at startup. */
  onExternalAgentsRevoked(observer: ExternalAgentsRevokedObserver | undefined): void {
    this.#externalAgentsRevoked = observer;
  }

  /** Reports a terminal capability withdrawn on a live connection. */
  onTerminalsRevoked(observer: TerminalsRevokedObserver | undefined): void {
    this.#terminalsRevoked = observer;
  }

  getStatus(userId: string, environmentId: string): EnvironmentConnectionStatus {
    return (
      this.#entries.get(connectionKey(userId, environmentId))?.status ?? {
        state: 'disconnected',
      }
    );
  }

  /**
   * Last full `runtime.health` for this environment, including after disconnect.
   * Absent until {@link refreshManifest} (or an explicit health read) has run.
   */
  getCachedHealth(userId: string, environmentId: string): CachedRuntimeHealth | null {
    const entry = this.#entries.get(connectionKey(userId, environmentId));
    if (!entry?.health || entry.healthReadAtMs === undefined) return null;
    return { health: entry.health, readAtMs: entry.healthReadAtMs };
  }

  /**
   * Whether the live connection for this user/environment is a Local runtime
   * the single-user-host connector has proved is bound to one account.
   *
   * Reads the entry's current connection rather than the client passed in, so
   * a caller cannot be fooled by a `RuntimeClient` reference to a connection
   * that has since been superseded or released.
   */
  isIdentityAttested(userId: string, environmentId: string): boolean {
    return (
      this.#entries.get(connectionKey(userId, environmentId))?.connection?.identityAttested === true
    );
  }

  async getClient(
    userId: string,
    environmentId: string = LOCAL_ENVIRONMENT_ID
  ): Promise<RuntimeClient> {
    this.#assertRunning(userId, environmentId);
    const key = connectionKey(userId, environmentId);
    const entry = this.#entries.get(key);
    const joinable = joinableClient(entry);
    if (joinable) return await joinable;
    return await this.connect(userId, environmentId);
  }

  /**
   * The live connection, or the one already being opened — never a new
   * attempt. Rejects `UNAVAILABLE` when there is neither.
   *
   * For a background waiter that must not own reconnecting: every
   * non-forced `connect` counts toward the backoff latch, so a loop that
   * called {@link getClient} on its own would latch the environment for
   * every other caller, and churn a dial-in environment's status forever.
   * Reconnects stay with the user's Connect and the next ordinary caller.
   *
   * @example
   * const client = await manager.getExistingClient(userId, environmentId);
   */
  async getExistingClient(userId: string, environmentId: string): Promise<RuntimeClient> {
    this.#assertRunning(userId, environmentId);
    const joinable = joinableClient(this.#entries.get(connectionKey(userId, environmentId)));
    if (joinable) return await joinable;
    throw unavailable(
      `Environment "${environmentId}" has no live connection; expected one opened by a user or another caller.`
    );
  }

  /**
   * Opens a connection, or returns the live one. `force` marks the deliberate
   * connect actions — a user pressing Connect, or a route acting on their
   * behalf — which clear a backoff instead of being held by it.
   */
  async connect(
    userId: string,
    environmentId: string,
    options: { readonly force?: boolean } = {}
  ): Promise<RuntimeClient> {
    this.#assertRunning(userId, environmentId);
    const key = connectionKey(userId, environmentId);
    const current = this.#entries.get(key);
    const joinable = joinableClient(current);
    if (joinable) return await joinable;
    this.#assertAccountOpen(userId, environmentId);
    // Still synchronous with the caller here; the chain below loses it.
    const requestedBy = new Error('runtime connect requested');

    const entry = current ?? {
      userId,
      environmentId,
      revision: 0,
      status: { state: 'disconnected' as const },
      failureCount: 0,
      retryAfterMs: 0,
    };
    this.#entries.set(key, entry);
    if (options.force) {
      entry.failureCount = 0;
      entry.retryAfterMs = 0;
    } else if (Date.now() < entry.retryAfterMs) {
      throw backoffUnavailable(environmentId, entry);
    }
    const revision = ++entry.revision;
    const abort = new AbortController();
    entry.abort = abort;

    let closedWhileOpening = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const opening = Promise.resolve()
      .then(() => this.#resolveEnvironment(userId, environmentId))
      .then((definition) => {
        if (abort.signal.aborted || entry.revision !== revision) {
          throw unavailable('Runtime connection was closed.');
        }
        if (!definition) {
          throw unavailable(`Environment "${environmentId}" was not found.`);
        }
        entry.transportKind = definition.transportKind;
        entry.environmentName = definition.name;
        // Announced only now that the transport is known: the hub cannot dial a
        // dial-in machine, so asking for one is not an attempt anyone should see.
        if (!isDialIn(definition.transportKind)) {
          entry.status = { state: 'connecting', ...this.#cachedPeer(entry) };
          this.#publish(userId);
        }
        const deadlineMs = this.#connectDeadlinesMs[definition.transportKind];
        if (deadlineMs !== undefined) {
          deadline = setTimeout(() => {
            abort.abort(
              unavailable(
                `Connecting to environment "${definition.id}" timed out after ${
                  deadlineMs < 1_000 ? `${deadlineMs}ms` : `${Math.round(deadlineMs / 1_000)}s`
                }.`
              )
            );
          }, deadlineMs);
        }
        return this.#openConnection(
          definition,
          () => {
            closedWhileOpening = true;
            this.#markUnavailable(key, userId, revision);
          },
          {
            report: (phase) => {
              this.#reportPhase(entry, userId, revision, phase);
            },
            signal: abort.signal,
            requestedBy,
          }
        );
      });
    const handshaken = this.#ownOpening(entry, opening, (connection) => {
      if (entry.revision !== revision || abort.signal.aborted || closedWhileOpening) return false;
      this.#adopt(entry, connection, userId, environmentId);
      // The failure count is not cleared here: a handshake only shows the
      // runtime started, and one that dies straight after every start is
      // exactly the case the cap has to catch. `#markUnavailable` clears it
      // once the connection has actually lasted.
      entry.retryAfterMs = 0;
      entry.lastRefusalReason = undefined;
      entry.status = {
        state: 'connected',
        manifest: connection.client.manifest,
        ...peerRelease(connection.client.runtimeVersion),
        // Carried over from the `connecting` status this replaces, which only
        // this attempt could have set: the status was rebuilt from scratch
        // when the attempt started, and a superseded attempt cannot paint it.
        ...(entry.status.offlineRuntimeCache ? { offlineRuntimeCache: true } : {}),
      };
      this.#publish(userId);
      return true;
    });
    const connecting = raceAgainstAbort(handshaken, abort.signal, () => abort.signal.reason)
      .then(() => {
        clearTimeout(deadline);
        return this.#readHostedAgents(entry, revision, userId, environmentId);
      })
      .catch((error: unknown) => {
        if (isBoundElsewhere(error)) {
          const refusal = this.#markBoundElsewhere(entry, userId, revision, environmentId, error);
          if (entry.revision === revision) {
            connectLogger.warn('connect_failed', { environmentId, reason: refusal.reason, error });
          }
          throw refusal;
        }
        const refusal = normalizeUnavailable(error);
        // The machine is as absent as it was before the caller asked. Publishing
        // here would make every open tab ask again, and each answer publish the
        // next event, with no backoff to end it.
        if (isDialIn(entry.transportKind)) throw refusal;
        if (entry.revision === revision) {
          // The one place the full diagnostic is logged: once per real attempt,
          // not once per request that is refused while the backoff holds.
          connectLogger.warn('connect_failed', { environmentId, reason: refusal.reason, error });
          entry.lastRefusalReason = refusal.reason;
          const errorCode = statusErrorCode(error);
          entry.connection = undefined;
          entry.failureCount += 1;
          entry.retryAfterMs = retryDeadline(entry.failureCount, errorCode, false);
          entry.status = {
            state: 'error',
            errorCode,
            ...failureDetail(error),
            ...this.#cachedPeer(entry),
          };
          this.#publish(userId);
        }
        throw refusal;
      })
      .finally(() => {
        clearTimeout(deadline);
        if (entry.connecting === connecting) entry.connecting = undefined;
        if (entry.abort === abort) entry.abort = undefined;
      });
    entry.connecting = connecting;
    return await connecting;
  }

  /**
   * A person pressing Connect: opens the connection, but stops waiting once the
   * attempt commits to a cold image pull.
   *
   * The pull is bounded at half an hour, and no reverse proxy, load balancer or
   * browser holds an idle request that long — the socket is cut, the caller sees
   * a network error, and the download carries on with nothing watching it. So
   * this answers with where the attempt got to instead. The attempt itself is
   * unchanged: it stays registered as the entry's in-flight connect, so a second
   * Connect joins it rather than racing a second pull, a disconnect aborts it,
   * and its own `catch` records the failure on the status either way.
   *
   * Always forced, because that is what this method means — a deliberate connect
   * clears a backoff rather than being held by it.
   */
  async connectInteractive(userId: string, environmentId: string): Promise<RuntimeConnectOutcome> {
    const attempt = this.connect(userId, environmentId, { force: true });
    // `connect` installs the entry before its first await. `pullingImage` lives
    // only on the status of an attempt in flight, so finding it here means this
    // call joined one that is already downloading.
    const entry = this.#entries.get(connectionKey(userId, environmentId));
    if (!entry) return await attempt.then(() => 'connected' as const);
    if (entry.status.pullingImage) {
      this.#detach(attempt);
      return 'pulling';
    }

    let wake = (): void => undefined;
    const pulling = new Promise<'pulling'>((resolve) => {
      wake = () => resolve('pulling');
    });
    entry.pullWaiters ??= new Set();
    const waiters = entry.pullWaiters;
    waiters.add(wake);
    try {
      const outcome = await Promise.race([attempt.then(() => 'connected' as const), pulling]);
      if (outcome === 'pulling') this.#detach(attempt);
      return outcome;
    } finally {
      waiters.delete(wake);
    }
  }

  /** Installs a handshaken connection on `entry` and records its manifest for discovery. */
  #adopt(
    entry: RuntimeConnectionEntry,
    connection: ManagedRuntimeConnection,
    userId: string,
    environmentId: string
  ): void {
    entry.connection = connection;
    entry.announcedManifest = connection.client.manifest;
    this.#discoveryCache.observe(
      runtimeDiscoveryKey(userId, environmentId),
      connection.client.manifest
    );
    entry.connectedAtMs = Date.now();
    entry.manifestReadAtMs = entry.connectedAtMs;
  }

  /**
   * Lets an attempt this caller stopped waiting for finish on its own. Its
   * rejection is already recorded on the entry's status by `connect`; without
   * this it would also surface as an unhandled rejection.
   */
  #detach(attempt: Promise<RuntimeClient>): void {
    void attempt.catch(() => undefined);
  }

  /**
   * Takes over a connection the hub did not open.
   *
   * `connect()` cannot express this: it resolves an environment, dials it, and
   * hands back a client. For a dial-in transport the socket already exists and
   * the definition still has to be honoured — a disabled environment must be
   * refused here too, or disabling one would only stop the connections the hub
   * initiates. The revision bump both supersedes an incumbent connection and
   * invalidates any `connect()` still in flight, and the failure history goes
   * with it: a runtime that dialed in has proved the environment reachable,
   * whatever the hub's own attempts recorded while it was not.
   */
  async adopt(
    userId: string,
    environmentId: string,
    open: (onUnavailable: () => void) => Promise<ManagedRuntimeConnection>
  ): Promise<RuntimeClient> {
    this.#assertRunning(userId, environmentId);
    const definition = await this.#resolveEnvironment(userId, environmentId);
    this.#assertRunning(userId, environmentId);
    this.#assertAccountOpen(userId, environmentId);
    if (!definition) {
      throw unavailable(`Environment "${environmentId}" was not found.`);
    }
    if (!definition.enabled) {
      throw unavailable(`Environment "${definition.id}" is disabled.`);
    }

    const key = connectionKey(userId, environmentId);
    const entry = this.#entries.get(key) ?? {
      userId,
      environmentId,
      revision: 0,
      status: { state: 'disconnected' as const },
      failureCount: 0,
      retryAfterMs: 0,
    };
    this.#entries.set(key, entry);
    entry.transportKind = definition.transportKind;
    entry.environmentName = definition.name;

    const revision = ++entry.revision;
    const superseded = entry.connection;
    entry.connection = undefined;
    // The runtime is here; whatever the hub was still doing to reach it — a
    // pull, a provision — is now work towards a connection nobody needs.
    const supersededAbort = entry.abort;
    entry.status = { state: 'connecting', ...this.#cachedPeer(entry) };
    const abort = new AbortController();
    entry.abort = abort;
    let closedWhileOpening = false;
    const opening = this.#ownOpening(
      entry,
      Promise.resolve().then(() => {
        if (abort.signal.aborted) throw unavailable('Runtime connection was closed.');
        return open(() => {
          closedWhileOpening = true;
          this.#markUnavailable(key, userId, revision);
        });
      }),
      (connection) => {
        if (entry.revision !== revision || closedWhileOpening) return false;
        this.#adopt(entry, connection, userId, environmentId);
        entry.failureCount = 0;
        entry.retryAfterMs = 0;
        entry.status = {
          state: 'connected',
          manifest: connection.client.manifest,
          ...peerRelease(connection.client.runtimeVersion),
        };
        this.#publish(userId);
        return true;
      },
      'superseded'
    );
    const adopting = raceAgainstAbort(opening, abort.signal, () => abort.signal.reason)
      .then(() => this.#readHostedAgents(entry, revision, userId, environmentId))
      .catch((error: unknown) => {
        if (entry.revision === revision) {
          entry.status = { state: 'disconnected', ...this.#cachedPeer(entry) };
          this.#publish(userId);
        }
        throw normalizeUnavailable(error);
      })
      .finally(() => {
        if (entry.connecting === adopting) entry.connecting = undefined;
        if (entry.abort === abort) entry.abort = undefined;
      });
    // A caller that needs the runtime now joins this attempt. Dialing instead
    // would supersede it, and the runtime does not dial in again after that.
    entry.connecting = adopting;
    // Register the replacement before either callback can request shutdown.
    if (superseded) void this.#closeConnection(entry, superseded, 'superseded');
    supersededAbort?.abort(unavailable('Runtime connection was closed.'));
    this.#publish(userId);

    return await adopting;
  }

  /**
   * Reads which agents the runtime hosts before the connection is handed out.
   *
   * `hello` says only that the build hosts external agents. The list of targets
   * and the isolation attestation arrive with `runtime.health`, which is
   * otherwise read when an environment read finds the manifest stale: at least
   * {@link MANIFEST_FRESHNESS_MS} after the connect. A send or a discovery that
   * landed in that gap judged a runtime that was still starting as one hosting
   * no agent, and refused it as `runtime-unsupported`. Best effort: a peer that
   * cannot answer health yet keeps the handshake manifest and the later read.
   * Bounded by `hostedAgentsReadTimeoutMs`, so a peer that never answers costs
   * a connect that long and no more; it runs once per connection, here, not per
   * caller.
   */
  async #readHostedAgents(
    entry: RuntimeConnectionEntry,
    revision: number,
    userId: string,
    environmentId: string
  ): Promise<RuntimeClient> {
    const client = entry.connection?.client;
    if (!client) throw unavailable('Runtime connection was closed.');
    const needsRead =
      client.manifest.features.externalAgents === true &&
      client.manifest.externalAgents === undefined;
    if (!needsRead || entry.revision !== revision) return client;
    await this.refreshManifest(userId, environmentId, {
      timeoutMs: this.#hostedAgentsReadTimeoutMs,
    }).catch(() => undefined);
    return client;
  }

  /**
   * The detailed implementation surface of the environment's live runtime
   * (`runtime.discover`), read through the fingerprint-keyed cache this
   * manager invalidates. `undefined` for a peer that announced none; rejects
   * like {@link getExistingClient} when nothing is connected.
   *
   * @example
   * const surface = await manager.discoverImplementation(userId, environmentId);
   */
  async discoverImplementation(
    userId: string,
    environmentId: string
  ): Promise<RuntimeDiscoverResult | undefined> {
    const client = await this.getExistingClient(userId, environmentId);
    return await this.#discoveryCache.resolve(runtimeDiscoveryKey(userId, environmentId), client, {
      userId,
      environmentId,
    });
  }

  disconnect(userId: string, environmentId: string): void {
    this.#discoveryCache.forget(runtimeDiscoveryKey(userId, environmentId));
    const entry = this.#entries.get(connectionKey(userId, environmentId));
    if (!entry) return;

    void this.#release(entry);
    this.#publish(userId);
  }

  /** Releases every connection of the account, open or opening, and waits for the teardown. */
  async disconnectUser(userId: string): Promise<void> {
    const entries = [...this.#entries.values()].filter((entry) => entry.userId === userId);
    for (const { environmentId } of entries) {
      this.#discoveryCache.forget(runtimeDiscoveryKey(userId, environmentId));
    }
    const released = this.#awaitTeardowns(entries.map((entry) => this.#release(entry)));
    this.#publish(userId);
    await released;
  }

  /** Releases a connection only when it is still the one the caller observed. */
  disconnectIfCurrent(
    userId: string,
    environmentId: string,
    expectedClient: RuntimeClient
  ): boolean {
    const entry = this.#entries.get(connectionKey(userId, environmentId));
    if (entry?.connection?.client !== expectedClient) return false;

    void this.#release(entry);
    this.#publish(userId);
    return true;
  }

  /**
   * Marks the coming transport loss as a binary handoff rather than a crash,
   * and says so on the status so the card reads "updating" through the gap.
   */
  expectUpdateDisconnect(userId: string, environmentId: string): void {
    const entry = this.#entries.get(connectionKey(userId, environmentId));
    if (!entry) return;
    entry.expectedUpdateDisconnect = true;
    entry.status = { ...entry.status, updating: true };
    this.#publish(userId);
  }

  clearExpectedUpdateDisconnect(userId: string, environmentId: string): void {
    const entry = this.#entries.get(connectionKey(userId, environmentId));
    if (!entry) return;
    entry.expectedUpdateDisconnect = false;
    const { updating: _dropped, ...status } = entry.status;
    entry.status = status;
    this.#publish(userId);
  }

  /**
   * Every connection this manager holds or is opening.
   *
   * @example
   * const before = manager.heldConnections();
   */
  heldConnections(): RuntimeConnectionLease[] {
    return [...this.#entries.values()]
      .filter((entry) => entry.connection !== undefined || entry.connecting !== undefined)
      .map(({ userId, environmentId, revision }) => ({ userId, environmentId, revision }));
  }

  /**
   * Releases one connection and waits for its teardown, unless it was released or
   * replaced since `lease` was read.
   *
   * @example
   * await Promise.all(manager.heldConnections().map((lease) => manager.releaseConnection(lease)));
   */
  async releaseConnection(lease: RuntimeConnectionLease): Promise<void> {
    const entry = this.#entries.get(connectionKey(lease.userId, lease.environmentId));
    if (entry?.revision !== lease.revision) return;
    await this.#release(entry);
  }

  /**
   * Releases live connections and pending opens, waiting for their teardown.
   * Unsettled openers get a bounded cancellation wait so an unresponsive connector
   * cannot prevent server cleanup. Expiry rejects incomplete cleanup, and connections
   * that arrive later are still closed.
   */
  async closeAll(): Promise<void> {
    await this.#awaitTeardowns([...this.#entries.values()].map((entry) => this.#release(entry)));
  }

  /**
   * Permanently stops admission before releasing resources. Ordinary closeAll stays reusable.
   *
   * @example
   * await manager.shutdown();
   */
  shutdown(): Promise<void> {
    if (!this.#shutdown) {
      // Install the latch before abort/close callbacks can reenter the manager.
      const shutdown = Promise.withResolvers<void>();
      this.#shutdown = shutdown.promise;
      void this.closeAll().then(shutdown.resolve, shutdown.reject);
    }
    return this.#shutdown;
  }

  #assertRunning(userId: string, environmentId: string): void {
    if (this.#shutdown) {
      throw unavailable(
        `Cannot admit runtime connection for user "${userId}", environment "${environmentId}": the manager is no longer accepting connections; expected a running manager.`
      );
    }
  }

  /**
   * Nothing connects for an account that is being deleted, or was: its rows may be
   * gone already, and Local needs none. Connections it still has serve the teardown.
   */
  #assertAccountOpen(userId: string, environmentId: string): void {
    if (isAccountClosed(userId)) {
      throw unavailable(
        `Cannot connect environment "${environmentId}" for user "${userId}": the account is being deleted.`
      );
    }
  }

  /** Wait for every resource even when one close fails. */
  async #awaitTeardowns(teardowns: Promise<void>[]): Promise<void> {
    const results = await Promise.allSettled(teardowns);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }

  #trackTeardown(entry: RuntimeConnectionEntry, work: Promise<void>): Promise<void> {
    entry.pendingTeardowns ??= new Set();
    const pending = entry.pendingTeardowns;
    const tracked = work
      .catch((error: unknown) => {
        entry.failedTeardowns ??= new Set();
        entry.failedTeardowns.add(tracked);
        throw error;
      })
      .finally(() => pending.delete(tracked));
    pending.add(tracked);
    // Disconnect and transport loss have no waiter. Keep failures contained,
    // while releases still observe the original rejecting promise.
    void tracked.catch((error: unknown) => {
      console.warn(
        '[runtime] Releasing a runtime connection failed:',
        error instanceof Error ? error.message : 'unknown error'
      );
    });
    return tracked;
  }

  /** The opener owns a late connection until its close has finished. */
  #ownOpening(
    entry: RuntimeConnectionEntry,
    opening: Promise<ManagedRuntimeConnection>,
    accept: (connection: ManagedRuntimeConnection) => boolean,
    reason: RuntimeConnectionCloseReason = 'released'
  ): Promise<ManagedRuntimeConnection> {
    const ready = Promise.withResolvers<ManagedRuntimeConnection>();
    const expired = Promise.withResolvers<void>();
    entry.pendingOpenings ??= new Set();
    const pending = entry.pendingOpenings;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const boundOpening = () => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        pending.delete(boundOpening);
        expired.reject(
          unavailable(
            `Runtime opening cleanup incomplete for user "${entry.userId}", environment "${entry.environmentId}" after ${this.#openerReleaseTimeoutMs}ms; expected opening cleanup to complete after cancellation. Any late connection will still be closed.`
          )
        );
      }, this.#openerReleaseTimeoutMs);
    };
    pending.add(boundOpening);
    const finishOpening = () => {
      clearTimeout(timer);
      pending.delete(boundOpening);
    };
    const ownership = opening.then(
      async (connection) => {
        // Only an unsettled opener is bounded, never a connection's actual close.
        finishOpening();
        let accepted: boolean;
        try {
          accepted = accept(connection);
        } catch (error) {
          ready.reject(error);
          if (entry.connection === connection) entry.connection = undefined;
          await this.#closeConnection(entry, connection, reason);
          return;
        }
        if (!accepted) {
          ready.reject(unavailable('Runtime connection was closed.'));
          await this.#closeConnection(entry, connection, reason);
          return;
        }
        ready.resolve(connection);
      },
      (error: unknown) => {
        finishOpening();
        ready.reject(error);
        // An incomplete termination means the connector could not finish teardown.
        if (error instanceof RuntimeTerminationIncompleteError) throw error;
      }
    );
    void this.#trackTeardown(entry, Promise.race([ownership, expired.promise]));
    return ready.promise;
  }

  #closeConnection(
    entry: RuntimeConnectionEntry,
    connection: ManagedRuntimeConnection,
    reason?: RuntimeConnectionCloseReason
  ): Promise<void> {
    // Register before invoking close: even a synchronous callback can reenter
    // closeAll, and a synchronous throw must become a contained rejection.
    const existing = this.#closings.get(connection);
    if (existing) return existing;
    const closed = Promise.withResolvers<void>();
    const tracked = this.#trackTeardown(entry, closed.promise);
    this.#closings.set(connection, tracked);
    try {
      closed.resolve(connection.close(reason));
    } catch (error) {
      closed.reject(error);
    }
    return tracked;
  }

  /** Cancels the public connect, retaining resource ownership until teardown settles. */
  #release(entry: RuntimeConnectionEntry): Promise<void> {
    const previousRelease = entry.releasing;
    const release = Promise.withResolvers<void>();
    entry.releasing = release.promise;
    const abort = entry.abort;
    const connection = entry.connection;
    entry.revision += 1;
    entry.abort = undefined;
    entry.connection = undefined;
    entry.connecting = undefined;
    entry.connectedAtMs = undefined;
    entry.failureCount = 0;
    entry.retryAfterMs = 0;
    entry.expectedUpdateDisconnect = false;
    entry.status = { state: 'disconnected', ...this.#cachedPeer(entry) };
    for (const boundOpening of entry.pendingOpenings ?? []) boundOpening();
    abort?.abort(unavailable('Runtime connection was closed.'));
    if (connection) void this.#closeConnection(entry, connection, 'released');
    const teardowns = [...(entry.failedTeardowns ?? []), ...(entry.pendingTeardowns ?? [])];
    if (previousRelease) teardowns.push(previousRelease);
    void this.#awaitTeardowns(teardowns).then(release.resolve, release.reject);
    // Fire-and-forget disconnects must not create an unhandled rejection.
    void release.promise
      .finally(() => {
        if (entry.releasing === release.promise) entry.releasing = undefined;
      })
      .catch(() => undefined);
    return release.promise;
  }

  /**
   * Forgets a backoff without touching a live connection. Re-enabling an
   * environment says the cause was addressed, and the failures it collected
   * while disabled — every lazy call reaching it earned one — would otherwise
   * outlive that, latching it until someone pressed Connect.
   */
  clearBackoff(userId: string, environmentId: string): void {
    const entry = this.#entries.get(connectionKey(userId, environmentId));
    if (!entry || (entry.failureCount === 0 && entry.retryAfterMs === 0)) return;

    entry.failureCount = 0;
    entry.retryAfterMs = 0;
    if (entry.status.state === 'error') {
      entry.status = { state: 'disconnected', ...this.#cachedPeer(entry) };
    }
    this.#publish(userId);
  }

  /**
   * Drops cached peer identity (health, manifest, runtime version) for this
   * user/environment. Disconnect keeps those fields for transient drops; call
   * this when the environment's transport config changes so the card cannot
   * show the previous host.
   */
  clearHealth(userId: string, environmentId: string): void {
    this.#discoveryCache.forget(runtimeDiscoveryKey(userId, environmentId));
    const entry = this.#entries.get(connectionKey(userId, environmentId));
    if (!entry) return;
    const hadPeer =
      entry.health !== undefined ||
      entry.healthReadAtMs !== undefined ||
      entry.status.manifest !== undefined ||
      entry.status.runtimeVersion !== undefined;
    if (!hadPeer) return;
    entry.health = undefined;
    entry.healthReadAtMs = undefined;
    entry.status = {
      state: entry.status.state === 'connected' ? 'disconnected' : entry.status.state,
      ...(entry.status.errorCode ? { errorCode: entry.status.errorCode } : {}),
      ...(entry.status.sshFailureReason ? { sshFailureReason: entry.status.sshFailureReason } : {}),
    };
  }

  /**
   * Names what a still-connecting environment is waiting on.
   *
   * Only applied while this attempt is still the current one — a superseded
   * connect must not repaint a status the next one already owns. Nothing clears
   * the flag: every path out of `connect()` replaces the status wholesale, so
   * it lives exactly as long as the attempt that set it.
   */
  #reportPhase(
    entry: RuntimeConnectionEntry,
    userId: string,
    revision: number,
    phase: RuntimeConnectPhase
  ): void {
    if (entry.revision !== revision || entry.status.state !== 'connecting') return;

    if (phase === 'offline-cache') {
      if (entry.status.offlineRuntimeCache) return;
      entry.status = { ...entry.status, offlineRuntimeCache: true };
      this.#publish(userId);
      return;
    }

    if (phase === 'handshaking') {
      if (entry.status.handshaking) return;
      // A container launch pulls before it spawns, so the download is over by
      // the time the child exists. Leaving `pullingImage` up would keep the
      // card saying "pulling" for the whole handshake.
      entry.status = { ...entry.status, pullingImage: undefined, handshaking: true };
      this.#publish(userId);
      return;
    }

    if (entry.status.pullingImage) return;
    entry.status = { ...entry.status, pullingImage: true };
    this.#publish(userId);
    // Told after the status is set, so a waiter that reads it back sees the
    // phase it was woken for.
    for (const waiter of [...(entry.pullWaiters ?? [])]) waiter();
  }

  async #openConnection(
    definition: RuntimeEnvironmentDefinition,
    onUnavailable: () => void,
    context: RuntimeConnectContext
  ): Promise<ManagedRuntimeConnection> {
    if (!definition.enabled) {
      throw unavailable(`Environment "${definition.id}" is disabled.`);
    }
    if (!isEnvironmentConfigValid(definition.transportKind, definition.config)) {
      throw unavailable(`Environment "${definition.id}" has invalid configuration.`);
    }
    assertEnvironmentConfig(definition.transportKind, definition.config);

    const connector = this.#connectors[definition.transportKind];
    if (!connector) {
      throw unavailable(
        `The ${definition.transportKind} environment transport is not available yet.`
      );
    }

    // A runtime whose path style differs from the hub's is addressed on its own
    // terms: tools resolve `~` and relative input through the connection's
    // manifest, and the runtime re-checks the result against its own filesystem.
    return await connector(definition, onUnavailable, context);
  }

  /**
   * Records a runtime that refused this record because another record's live
   * connection holds it, and returns the rejection to throw.
   *
   * Not a failure toward the latch: nothing is wrong with this record, and the
   * holder may go away at any time. So the failure count is left alone and the
   * next lazy attempt waits {@link BOUND_ELSEWHERE_RETRY_MS} — slow enough that
   * two records pointing at one runtime cannot flap, and harmless because the
   * runtime refuses before it disturbs the holder.
   */
  #markBoundElsewhere(
    entry: RuntimeConnectionEntry,
    userId: string,
    revision: number,
    environmentId: string,
    error: RemoteError
  ): EnvironmentUnavailableError {
    if (entry.revision === revision) {
      entry.connection = undefined;
      entry.retryAfterMs = Date.now() + BOUND_ELSEWHERE_RETRY_MS;
      entry.lastRefusalReason = 'bound-elsewhere';
      entry.status = {
        state: 'error',
        errorCode: RESERVED_ERROR_CODES.UNAVAILABLE,
        boundElsewhere: true,
        ...this.#cachedPeer(entry),
      };
      this.#publish(userId);
    }
    const retrySeconds = BOUND_ELSEWHERE_RETRY_MS / 1_000;
    return new EnvironmentUnavailableError(
      'bound-elsewhere',
      `Environment "${environmentId}" was refused: its runtime is already bound to another environment record (close code ${RUNTIME_ALREADY_BOUND_CLOSE_CODE}); expected no live connection from another record. Retrying in ${retrySeconds}s; disconnect or remove the other record to use this one. (${error.message})`,
      // The wait is the manager's own, never a value a peer put in `details`.
      { details: { ...error.details, environmentId }, retryAfterSeconds: retrySeconds }
    );
  }

  /**
   * A runtime that dies is disconnected, not broken: the target is usually
   * still there and the next caller should get a fresh process. The backoff
   * deadline is what keeps a crash loop from respawning on every tool call.
   */
  #markUnavailable(key: string, userId: string, revision: number): void {
    const entry = this.#entries.get(key);
    if (entry?.revision !== revision || !entry.connection) return;

    const connection = entry.connection;
    entry.connection = undefined;
    void this.#closeConnection(entry, connection);
    if (entry.expectedUpdateDisconnect) {
      entry.expectedUpdateDisconnect = false;
      entry.connectedAtMs = undefined;
      entry.failureCount = 0;
      entry.retryAfterMs = 0;
      // `updating` outlives the flag on purpose: the flag exists to classify
      // this one loss, the field to keep the card honest across the whole gap
      // until the restarted runtime hands over a fresh connected status.
      entry.status = {
        state: 'disconnected',
        updating: true,
        ...this.#cachedPeer(entry),
      };
      this.#publish(userId);
      return;
    }
    // A connection that ran for a while and then died starts a fresh count; one
    // that died on arrival continues the old one toward the cap.
    const healthy = Date.now() - (entry.connectedAtMs ?? 0) >= HEALTHY_CONNECTION_MS;
    const dialIn = isDialIn(entry.transportKind);
    entry.connectedAtMs = undefined;
    entry.failureCount = dialIn ? 0 : healthy ? 1 : entry.failureCount + 1;
    entry.retryAfterMs = retryDeadline(
      entry.failureCount,
      RESERVED_ERROR_CODES.UNAVAILABLE,
      dialIn
    );
    entry.status = {
      // A latched deadline is what `error` means here, so read it rather than
      // re-deriving the cap and drifting from whatever else latches.
      state: entry.retryAfterMs === Number.POSITIVE_INFINITY ? 'error' : 'disconnected',
      errorCode: RESERVED_ERROR_CODES.UNAVAILABLE,
      ...this.#cachedPeer(entry),
    };
    this.#publish(userId);
  }

  /** Logs each health value the hub skipped (target id, isolation method) the first time this environment reports it. */
  #logSkippedHealthValues(
    entry: RuntimeConnectionEntry,
    environmentId: string,
    pruned: PrunedHealthReport
  ): void {
    const loggedTargets = (entry.skippedTargetIdsLogged ??= new Set<string>());
    const freshTargets = pruned.skippedTargetIds.filter((targetId) => !loggedTargets.has(targetId));
    if (freshTargets.length > 0) {
      for (const targetId of freshTargets) loggedTargets.add(targetId);
      this.#healthLogger.warn('unknown_external_agent_target_skipped', {
        environmentId,
        targetIds: freshTargets,
      });
    }

    const method = pruned.skippedIsolationMethod;
    const loggedMethods = (entry.skippedIsolationMethodsLogged ??= new Set<string>());
    if (method !== undefined && !loggedMethods.has(method)) {
      loggedMethods.add(method);
      this.#healthLogger.warn('unknown_identity_isolation_method_skipped', {
        environmentId,
        method,
      });
    }
  }

  /**
   * Re-reads `runtime.health` on a live connection, replaces the cached
   * handshake manifest, and publishes so environment cards refresh. Consent
   * changes mid-connection are invisible to the cosmetic filter until this
   * runs; the runtime still refuses correctly in the meantime.
   */
  async refreshManifest(
    userId: string,
    environmentId: string,
    options: { readonly timeoutMs?: number } = {}
  ): Promise<EnvironmentConnectionStatus> {
    const key = connectionKey(userId, environmentId);
    const entry = this.#entries.get(key);
    const client = entry?.connection?.client;
    if (!client || entry?.status.state !== 'connected') {
      return this.getStatus(userId, environmentId);
    }
    const revision = entry.revision;
    // Stamped before the round-trip, not after: a peer that is slow or failing
    // to answer must not be asked again by every read that arrives meanwhile.
    entry.manifestReadAtMs = Date.now();

    // Never unbounded: a caller that names no deadline gets the manager's.
    const pruned = pruneUnknownExternalAgentHealth(
      await client.health({
        timeoutMs: options.timeoutMs ?? this.#manifestRefreshTimeoutMs,
      })
    );
    const health = pruned.report;
    if (
      entry.revision !== revision ||
      entry.connection?.client !== client ||
      entry.status.state !== 'connected'
    ) {
      return this.getStatus(userId, environmentId);
    }
    this.#logSkippedHealthValues(entry, environmentId, pruned);
    entry.health = health;
    entry.healthReadAtMs = entry.manifestReadAtMs;
    client.replaceManifest(
      capabilityManifestFromHealth(health, entry.announcedManifest ?? client.manifest)
    );
    const manifest = client.manifest;
    const changed = !Value.Equal(entry.status.manifest, manifest);
    // A peer that withdrew this consent has already closed its vendor sessions,
    // silently. Reported before the status is replaced, so the comparison is
    // against what the hub last believed rather than what it is about to store.
    const externalAgentsRevoked =
      entry.status.manifest?.features.externalAgents === true &&
      manifest.features.externalAgents !== true;
    const terminalsRevoked =
      (entry.status.manifest?.features.shell === true && manifest.features.shell !== true) ||
      (entry.status.manifest?.terminal === true && manifest.terminal !== true);
    entry.status = {
      ...entry.status,
      state: 'connected',
      manifest,
      ...peerRelease(client.runtimeVersion),
    };
    if (externalAgentsRevoked) this.#externalAgentsRevoked?.(userId, environmentId);
    if (terminalsRevoked) this.#terminalsRevoked?.(userId, environmentId);
    // Only a real change publishes. The environment read that triggers the
    // background refresh is itself woken by this invalidation, so publishing
    // an identical manifest would make the card refetch on every window.
    if (changed) this.#publish(userId);
    return entry.status;
  }

  /**
   * Asks the peer for its manifest again when the cached one has aged past
   * {@link MANIFEST_FRESHNESS_MS}, without making the caller wait for it.
   *
   * Environment reads call this. The read answers from cache, and a consent
   * change that landed on the machine reaches the card through the
   * invalidation {@link refreshManifest} publishes when the answer differs.
   * A refusal is authoritative at the runtime either way; this is what keeps
   * the hub's cosmetic view from contradicting it.
   */
  refreshManifestIfStale(userId: string, environmentId: string): void {
    const entry = this.#entries.get(connectionKey(userId, environmentId));
    if (entry?.status.state !== 'connected' || entry.manifestRefresh) return;
    if (Date.now() - (entry.manifestReadAtMs ?? 0) < MANIFEST_FRESHNESS_MS) return;

    entry.manifestRefresh = this.refreshManifest(userId, environmentId)
      // A peer that cannot answer `runtime.health` is not a reason to fail the
      // environment read; the connection's own failure handling owns that.
      .catch(() => undefined)
      .then(() => {
        entry.manifestRefresh = undefined;
      });
  }

  /**
   * What is still true about the peer once the connection to it is gone: what
   * it could do, and which release said so. Carried across states so a card
   * that just lost its runtime still describes the machine it lost, rather
   * than blanking every field the moment the socket drops.
   */
  #cachedPeer(
    entry: RuntimeConnectionEntry
  ): Pick<EnvironmentConnectionStatus, 'manifest' | 'runtimeVersion'> {
    return {
      ...(entry.status.manifest ? { manifest: entry.status.manifest } : {}),
      ...(entry.status.runtimeVersion
        ? {
            runtimeVersion: entry.status.runtimeVersion,
            runtimeVersionDrift: entry.status.runtimeVersionDrift ?? false,
          }
        : {}),
    };
  }
}

async function resolveEnvironment(
  userId: string,
  environmentId: string
): Promise<RuntimeEnvironmentDefinition | null> {
  if (environmentId === LOCAL_ENVIRONMENT_ID) {
    return {
      id: LOCAL_ENVIRONMENT_ID,
      userId,
      name: LOCAL_ENVIRONMENT_NAME,
      transportKind: 'in-process',
      config: {},
      enabled: true,
    };
  }
  return await environmentRepository.find(userId, environmentId);
}

/** Where a launch of the hub's own runtime reports which source chose the binary. */
const localLaunchLogger = createDiagnosticLogger('runtime-local');

export interface LocalRuntimeOpenOptions {
  readonly onUnavailable: () => void;
  /**
   * Who this Local connection speaks for. The runtime asks the hub whether a
   * workspace is authorized (`hub.workspace.authorize`), and the hub answers
   * for this binding only — the `local` stand-in owns no chats, so it is
   * refused everything.
   */
  readonly workspaceBinding: HubWorkspaceBinding;
  /** See {@link HubExternalAgentIsolation}; `withdrawn` once a second owner is known. */
  readonly externalAgentIsolation: HubExternalAgentIsolation;
  /** Aborted when the attempt is released; terminates a child still handshaking. */
  readonly signal: AbortSignal;
  /** Names the phase the attempt is in; see {@link RuntimeConnectPhase}. */
  readonly report?: (phase: RuntimeConnectPhase) => void;
}

/**
 * Spawns the hub's own runtime binary over stdio and connects to it.
 *
 * There is no fallback: a binary that cannot be found fails the attempt with
 * {@link RuntimeBinaryNotFoundError}'s fix, rather than quietly serving Local
 * from some other runtime. A runtime from another release is refused unless
 * this hub is a development build, which has no release for it to match.
 */
async function openLocalRuntime(
  options: LocalRuntimeOpenOptions
): Promise<ManagedRuntimeConnection> {
  let launch: ReturnType<typeof resolveRuntimeLaunchCommand>;
  try {
    launch = resolveRuntimeLaunchCommand();
  } catch (error) {
    throw localLaunchFailure(error, error instanceof RuntimeBinaryNotFoundError);
  }
  localLaunchLogger.info('launch_selected', {
    environmentId: LOCAL_ENVIRONMENT_ID,
    source: launch.source,
    command: launch.command,
  });
  const hubVersion = getVersion();
  let binaryMissing = false;
  let connection: Awaited<ReturnType<typeof spawnRuntimeChild>>;
  try {
    connection = await spawnRuntimeChild({
      environmentId: LOCAL_ENVIRONMENT_ID,
      workspaceBinding: options.workspaceBinding,
      launch,
      hubVersion,
      requireMatchingRelease: !isDevelopmentVersion(hubVersion),
      externalAgentIsolation: options.externalAgentIsolation,
      describeFailure: (failure: RuntimeLaunchFailure) => {
        if (failure.spawnErrorCode !== 'ENOENT') return undefined;
        binaryMissing = true;
        return `The Local runtime binary was not found at ${failure.command}. Reinstall MangoStudio so it ships beside the hub, or set MANGOSTUDIO_RUNTIME_BINARY to a runtime binary.`;
      },
      onClosed: options.onUnavailable,
      onHandshakeStart: () => options.report?.('handshaking'),
      signal: options.signal,
    });
  } catch (error) {
    throw localLaunchFailure(error, binaryMissing);
  }
  return spawnedConnection(connection, options.onUnavailable, LOCAL_ENVIRONMENT_ID);
}

/**
 * A failed Local launch as the connection manager reports it: `UNAVAILABLE`
 * unless the launch produced a more specific code, with
 * `localFailureReason: 'binary-missing'` when no binary was there to run, so
 * the card names the build or reinstall instead of a generic outage.
 *
 * @example
 * localLaunchFailure(new RuntimeBinaryNotFoundError(['/repo/target/debug/mangostudio-runtime']), true);
 * // → RemoteError UNAVAILABLE, details: { localFailureReason: 'binary-missing' }
 */
export function localLaunchFailure(error: unknown, binaryMissing: boolean): RemoteError {
  const typed = error instanceof RemoteError ? error : null;
  if (!binaryMissing && typed) return typed;
  const code = typed ? narrowRuntimeErrorCode(typed.code) : RESERVED_ERROR_CODES.UNAVAILABLE;
  const message = error instanceof Error ? error.message : String(error);
  return new RemoteError(code, message, {
    ...typed?.details,
    ...(binaryMissing ? { localFailureReason: 'binary-missing' satisfies LocalFailureReason } : {}),
  });
}

/**
 * The binding a Local connection answers `hub.workspace.authorize` for:
 * `userId`'s chats on the Local environment, and nothing else.
 *
 * @example
 * localWorkspaceBinding('u1'); // { userId: 'u1', environmentId: 'local' }
 */
function localWorkspaceBinding(userId: string): HubWorkspaceBinding {
  return { userId, environmentId: LOCAL_ENVIRONMENT_ID };
}

export interface LocalRuntimeConnectorOptions {
  /** Whether an account is still there; a deleted one stops counting as an owner. */
  readonly accountExists?: (userId: string) => Promise<boolean>;
  /** Replaces the spawn of the real binary; for tests. */
  readonly open?: (options: LocalRuntimeOpenOptions) => Promise<ManagedRuntimeConnection>;
  /** How long the serial chain waits on one attempt. Overridable for tests. */
  readonly chainDeadlineMs?: number;
}

/**
 * How long the chain waits for a link before letting the next attempt start.
 *
 * Serializing attempts is load-bearing — it is what makes the successful
 * claimant the only one that can observe the owner binding as empty — but
 * waiting on the previous attempt *forever* is not part of what that buys. An
 * attempt that never settles would otherwise dam every later local connect in
 * the process, including ones for a different user that the wedged one has no
 * claim over. A spawned Local runtime settles on its own within its handshake
 * timeout, so this is a backstop: it lets the next attempt start beside a slow
 * one (a Windows start may take most of its 30s budget) instead of queueing.
 *
 * Releasing the chain does not release the attempt's claim. The chain only
 * stops *waiting*; the attempt keeps running until its spawn settles, so an
 * abandoned open can still complete. Its {@link LocalCredentialClaim} stays
 * reserved until the open itself settles, which is what lets the next attempt
 * see a second owner that has not finished connecting yet.
 */
const LOCAL_CHAIN_DEADLINE_MS = 10_000;

/** Resolves when `attempt` settles, or when the chain stops waiting for it. */
function advanceChainAfter(attempt: Promise<unknown>, deadlineMs: number): Promise<void> {
  const settled = attempt.then(
    () => undefined,
    () => undefined
  );
  const abandoned = Promise.withResolvers<void>();
  const timer = setTimeout(abandoned.resolve, deadlineMs);
  void settled.then(() => {
    clearTimeout(timer);
  });
  return Promise.race([settled, abandoned.promise]);
}

/**
 * One Local open's hold on the OS credential home, reserved before the open
 * starts and released only when that open settles.
 *
 * Scoped to one attempt rather than to its user, so an older attempt that
 * settles late releases its own claim and never a newer one by the same user.
 * `withdrawn` is set, never cleared, once a second owner is known; an open that
 * completes under a withdrawn claim is closed rather than admitted.
 */
interface LocalCredentialClaim {
  readonly userId: string;
  withdrawn: boolean;
}

const CONNECT_CALLER_FRAMES = 12;

/**
 * The call frames that asked for a Local connect, without the message line, so
 * a withdrawal can name the code that caused it.
 * @example connectCallerFrames(new Error('Local connect requested')); // => ['at getClient (...)', ...]
 */
export function connectCallerFrames(request: Error): string[] {
  return (request.stack ?? '')
    .split('\n')
    .slice(1)
    .map((frame) => frame.trim())
    .filter((frame) => frame.length > 0)
    .slice(0, CONNECT_CALLER_FRAMES);
}

/**
 * Binds the hub process's OS credential home to one MangoStudio user.
 *
 * Separate Local runtime sessions still share the same OS account. The
 * first authenticated owner may be attested while it is the only owner the
 * process has served. If a second owner appears — bound, or still opening —
 * every attested connection is closed, every pending claim is withdrawn before
 * that owner connects, and this connector falls back to unproven isolation until
 * every account but one is deleted. Local filesystem and shell access keep working for both users,
 * but neither can launch a vendor process through shared credentials.
 *
 * @example
 * const connector = createLocalRuntimeConnector();
 * const connection = await connector(localDefinition, onUnavailable, context);
 * if (connection.identityAttested) { ... }
 */
export function createLocalRuntimeConnector(
  options: LocalRuntimeConnectorOptions = {}
): RuntimeEnvironmentConnector {
  const open = options.open ?? openLocalRuntime;
  const chainDeadlineMs = options.chainDeadlineMs ?? LOCAL_CHAIN_DEADLINE_MS;
  const accountStillExists = options.accountExists ?? (() => Promise.resolve(true));
  /** Who the credential home was attested to; more than one once a second account arrived. */
  const owners = new Set<string>();
  let connectSerial: Promise<void> = Promise.resolve();
  const claims = new Set<LocalCredentialClaim>();
  const active = new Set<{
    readonly userId: string;
    readonly connection: ManagedRuntimeConnection;
    readonly identityAttested: boolean;
    readonly onUnavailable: () => void;
  }>();

  /** Forgets deleted accounts, so the next account of an emptied hub is its single user. */
  const hasOtherOwner = async (userId: string): Promise<boolean> => {
    for (const owner of [...owners]) {
      if (owner !== userId && !(await accountStillExists(owner))) owners.delete(owner);
    }
    return [...owners, ...[...claims].map((claim) => claim.userId)].some(
      (owner) => owner !== userId
    );
  };

  const withdrawAttestation = async (
    arrivingUserId: string,
    arrivingRequest: Error
  ): Promise<void> => {
    for (const claim of claims) {
      claim.withdrawn = true;
    }
    const attested = [...active].filter((entry) => entry.identityAttested);
    // Closing these reaches their callers as `closed with 4000` and no reason,
    // the same text a crashed child gives. This line is what tells them apart.
    if (attested.length > 0) {
      localLaunchLogger.warn('attestation_withdrawn', {
        arrivingUserId,
        closedUserIds: attested.map((entry) => entry.userId),
        // Names who asked for the arriving connect; in #2662 it was not the
        // test that lost its connection.
        arrivingCallerFrames: connectCallerFrames(arrivingRequest),
      });
    }
    const closed = await Promise.allSettled(
      attested.map(async (entry) => {
        try {
          await entry.connection.close('released');
        } finally {
          entry.onUnavailable();
        }
      })
    );
    if (closed.some((result) => result.status === 'rejected')) {
      throw unavailable('Could not revoke Local single-user-host attestation.');
    }
    for (const entry of attested) {
      active.delete(entry);
    }
  };

  const admit = async (
    userId: string,
    onUnavailable: () => void,
    context: RuntimeConnectContext,
    claim: LocalCredentialClaim
  ) => {
    const requested = claim.withdrawn ? 'withdrawn' : 'single-user';
    const connection = await open({
      onUnavailable,
      workspaceBinding: localWorkspaceBinding(userId),
      externalAgentIsolation: requested,
      signal: context.signal,
      report: context.report,
    });
    // Asked for attestation, but a second owner arrived while this open was
    // still running and withdrew the claim: the connection carries an
    // attestation that claim no longer grants.
    // Closing it is part of this attempt: the close is awaited before the
    // rejection, and a close that fails surfaces its own error instead.
    if (requested === 'single-user' && claim.withdrawn) {
      await connection.close('released');
      throw unavailable(
        `Local single-user-host attestation was withdrawn while it was connecting: user "${userId}" is no longer the only MangoStudio user of this hub's OS account; expected exactly one.`
      );
    }
    // A failed open never reaches this line, so it cannot bind the home.
    // Every other live claim is this user's, so no other owner can be bound.
    owners.add(userId);
    // Read back rather than assumed: the runtime is the side that decides
    // whether it can prove anything about its credential home, and a hub that
    // asked for an attestation it did not get must not act as though it had.
    const entry = {
      userId,
      connection,
      identityAttested: connection.client.manifest.identityIsolation !== undefined,
      onUnavailable,
    };
    active.add(entry);
    return {
      client: connection.client,
      identityAttested: entry.identityAttested,
      async close(reason?: RuntimeConnectionCloseReason) {
        active.delete(entry);
        await connection.close(reason);
      },
    };
  };

  return (definition, onUnavailable, context) => {
    // The manager's request names the code that asked for it; a direct call
    // still has its caller here, before the serial chain hides it.
    const request = context.requestedBy ?? new Error('Local connect requested');
    const attempt = connectSerial.then(async () => {
      if (definition.id !== LOCAL_ENVIRONMENT_ID) {
        throw unavailable('Single-user-host attestation is reserved for the Local environment.');
      }
      const userId = definition.userId;
      if (!userId) {
        throw unavailable('The Local runtime requires a bound MangoStudio user.');
      }
      // CLI/setup probes use this documented stand-in when no authenticated user
      // exists. They may inspect Local, but they neither consume nor establish
      // the one real-user binding and therefore receive no identity attestation.
      if (userId === STAND_IN_USER_ID) {
        return await open({
          onUnavailable,
          workspaceBinding: localWorkspaceBinding(userId),
          externalAgentIsolation: 'withdrawn',
          signal: context.signal,
          report: context.report,
        });
      }
      // Reserved before any await, so an attempt that starts while this one is
      // still revoking or opening sees it as an owner.
      const claim: LocalCredentialClaim = { userId, withdrawn: false };
      claims.add(claim);
      try {
        if (await hasOtherOwner(userId)) {
          // Both stay owners even when an open fails: the home has been shared.
          for (const { userId: claimant } of claims) owners.add(claimant);
          await withdrawAttestation(userId, request);
        }
        return await admit(userId, onUnavailable, context, claim);
      } finally {
        claims.delete(claim);
      }
    });
    connectSerial = advanceChainAfter(attempt, chainDeadlineMs);
    return attempt;
  };
}

/** Where a stdio launch reports which source chose the binary. */
const stdioLaunchLogger = createDiagnosticLogger('runtime-stdio');

async function connectStdioRuntime(
  definition: RuntimeEnvironmentDefinition,
  onUnavailable: () => void,
  context: RuntimeConnectContext
): Promise<ManagedRuntimeConnection> {
  const config = environmentConfigFor('stdio', definition.config);
  const launch = resolveRuntimeLaunchCommand(config.binaryPath);
  const hubVersion = getVersion();
  // Which source won is otherwise only inferable from the resolved command
  // itself — a sibling binary and a `binaryPath` override can name the same
  // path, and so can an override and a workspace build.
  stdioLaunchLogger.info('launch_selected', {
    environmentId: definition.id,
    source: launch.source,
    command: launch.command,
  });
  const connection = await spawnRuntimeChild({
    environmentId: definition.id,
    workspaceBinding: { userId: definition.userId, environmentId: definition.id },
    launch,
    ...(config.cwd ? { cwd: config.cwd } : {}),
    hubVersion,
    // A development hub has no release for a cargo build to match.
    requireMatchingRelease: !isDevelopmentVersion(hubVersion),
    onClosed: onUnavailable,
    onHandshakeStart: () => context.report('handshaking'),
    signal: context.signal,
  });
  return spawnedConnection(connection, onUnavailable, definition.id);
}

/**
 * A WSL distribution is a launcher over the stdio transport rather than a
 * protocol of its own, so the only work here is making sure a runtime the hub's
 * own release built for Linux is in the distribution first. That is also how a
 * hub update is absorbed: the stale binary is replaced instead of failing the
 * handshake with nothing the user can act on.
 *
 * Exported for the same reason `connectSshRuntime` is: so its failure
 * classification is testable directly rather than only through a live
 * `getRuntimeConnectionManager()` singleton.
 */
export async function connectWslRuntime(
  definition: RuntimeEnvironmentDefinition,
  onUnavailable: () => void,
  context?: Partial<RuntimeConnectContext>
): Promise<ManagedRuntimeConnection> {
  if (process.platform !== 'win32') {
    throw unavailable(
      `Environment "${definition.id}" runs in a WSL distribution, which only a Windows host can start.`
    );
  }
  const { distro } = environmentConfigFor('wsl', definition.config);
  await wslProvisioner.ensure(distro, {
    onOfflineCache: () => context?.report?.('offline-cache'),
    // A first provision downloads a release and pushes it across a 9P share.
    // It is not the phase `pullingImage` names, so a connect still waits for
    // it — but a disconnect must not leave it running against a distribution
    // nobody is connecting to any more.
    signal: context?.signal,
  });

  const wslExecutable = resolveWslExecutable();
  const connection = await spawnRuntimeChild({
    environmentId: definition.id,
    workspaceBinding: { userId: definition.userId, environmentId: definition.id },
    launch: wslLaunchCommand(distro, wslExecutable.path),
    hubVersion: getVersion(),
    describeFailure: (failure: RuntimeLaunchFailure) =>
      failure.spawnErrorCode === 'ENOENT'
        ? `WSL could not be started at "${wslExecutable.path}". Install WSL, or set MANGO_WSL_EXE to the wsl.exe path if it is installed somewhere else.`
        : undefined,
    onClosed: onUnavailable,
    // The provision above already watches `signal`; without it here too, a
    // cancel that lands after the distribution is ready would still run the
    // runtime spawn and handshake to completion before being discarded.
    signal: context?.signal,
    onHandshakeStart: () => context?.report?.('handshaking'),
  });
  return spawnedConnection(connection, onUnavailable, definition.id);
}

/**
 * The connector for transports the hub never dials. It is registered rather
 * than omitted so `connect()` keeps its meaning: asking for a connection the
 * hub cannot open fails with a message naming what will open it, instead of
 * "the websocket transport is not available yet", which is not true.
 */
function refuseDialInRuntime(
  definition: RuntimeEnvironmentDefinition
): Promise<ManagedRuntimeConnection> {
  return Promise.reject(
    unavailable(
      `Environment "${definition.id}" connects when its runtime dials in. Install the runtime on that machine and run "mangostudio-runtime connect".`
    )
  );
}

let managerInstance: RuntimeConnectionManager | undefined;
/** A manager a test installed is that test's to close; see {@link getOwnRuntimeConnectionManager}. */
let managerInstalledByTest = false;

/**
 * The manager this module built, if anything has asked for one. Never creates it, and never
 * returns one a test installed.
 *
 * @example
 * const held = getOwnRuntimeConnectionManager()?.heldConnections() ?? [];
 */
export function getOwnRuntimeConnectionManager(): RuntimeConnectionManager | undefined {
  return managerInstalledByTest ? undefined : managerInstance;
}

export function getRuntimeConnectionManager(): RuntimeConnectionManager {
  if (managerInstance) return managerInstance;
  managerInstance = new RuntimeConnectionManager({
    resolveEnvironment,
    connectors: {
      'in-process': createLocalRuntimeConnector({
        accountExists: (userId) => accountExists(getDb(), userId),
      }),
      stdio: connectStdioRuntime,
      wsl: connectWslRuntime,
      websocket: refuseDialInRuntime,
      http: connectHttpRuntime,
      ssh: connectSshRuntime,
      container: connectContainerRuntime,
    },
    publish: publishEnvironmentInvalidation,
  });
  // The CLI releases connections through this handle rather than importing
  // this module, so a command that never opened a runtime never loads it.
  registerRuntimeConnectionRelease(closeAllRuntimeConnections);
  return managerInstance;
}

/** Releases every runtime connection this process opened. Used by shutdown. */
export async function closeAllRuntimeConnections(): Promise<void> {
  await managerInstance?.closeAll();
}

/**
 * Permanently stops runtime admission and waits for teardown during server shutdown.
 *
 * @example
 * await shutdownRuntimeConnections();
 */
export async function shutdownRuntimeConnections(): Promise<void> {
  await managerInstance?.shutdown();
}

/**
 * The live or connecting client for an environment, without opening one.
 *
 * @example
 * const client = await getExistingRuntimeClient(userId, environmentId);
 */
export function getExistingRuntimeClient(
  userId: string,
  environmentId: string
): Promise<RuntimeClient> {
  return getRuntimeConnectionManager().getExistingClient(userId, environmentId);
}

/**
 * The client for an environment, opening its connection when there is none.
 *
 * `signal` ends only this caller's wait, with an `AbortError`. The attempt goes
 * on: other callers may share it, and the next one finds the machine connected.
 *
 * @example
 * const runtime = await getRuntimeClient(context.userId, context.environmentId, context.signal);
 */
export function getRuntimeClient(
  userId = 'local',
  environmentId: string = LOCAL_ENVIRONMENT_ID,
  signal?: AbortSignal
): Promise<RuntimeClient> {
  const client = getRuntimeConnectionManager().getClient(userId, environmentId);
  if (!signal) return client;
  return raceAgainstAbort(
    client,
    signal,
    () => new DOMException('Stopped while the environment was connecting.', 'AbortError')
  );
}

export function setRuntimeConnectionManagerForTests(
  manager: RuntimeConnectionManager | undefined
): void {
  managerInstance = manager;
  managerInstalledByTest = manager !== undefined;
  registerRuntimeConnectionRelease(closeAllRuntimeConnections);
}
