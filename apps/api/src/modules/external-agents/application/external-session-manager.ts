/**
 * The lifecycle of one external agent session, from the hub's side.
 *
 * A session is the vendor's conversation. It outlives a turn, so its identity,
 * its ordering cursor and its continuation row all live here rather than on the
 * turn that happens to be running. What the turn controller gets back is a
 * handle: the calls it may make against this session, and one place events
 * arrive already ordered.
 *
 * Three properties this module exists to hold:
 *
 * - **One vendor session per chat.** Two simultaneous sends must not open two.
 *   A per-chat promise collapses the burst, and the continuation row's primary
 *   key is what makes it true rather than likely.
 * - **A continuation is only valid for its binding.** Environment, target,
 *   canonical workspace and vendor account are part of the session's identity;
 *   a change to any of them starts fresh and says so. Permission level and
 *   approval routing are not — the vendors accept those per turn, so restarting
 *   on a permission change would be a regression.
 * - **Nothing outlives its reason to exist.** Chat deletion, an environment
 *   change, a dropped runtime, a withdrawn consent and hub shutdown each close
 *   the session and tell the live turn why, instead of leaving a vendor process
 *   running for a conversation that is gone.
 */

import { RemoteError } from '@mangostudio/protocol';
import type { ToolchainSelection } from '@mangostudio/shared/environments';
import {
  EXTERNAL_AGENT_CAPACITY_CODE,
  type ExternalAgentAttachment,
  type ExternalAgentCapabilities,
  type ExternalAgentConfiguration,
  type ExternalAgentEventEnvelope,
  type ExternalAgentStartReviewParams,
  type ExternalAgentStartReviewResult,
  type ExternalAgentSteerResult,
  type ExternalAgentTargetId,
  type ExternalAgentTurnParams,
  type ExternalConversationResetReason,
  type ExternalTurnTerminalReason,
} from '@mangostudio/shared/external-agents';
import type { Kysely } from 'kysely';

import { getDb } from '../../../db/database';
import type { Database } from '../../../db/types';
import { createDiagnosticLogger } from '../../../lib/logger';
import {
  getExistingRuntimeClient,
  getRuntimeClient,
  type RuntimeClient,
} from '../../../services/runtime-client';
import { noReplyOf } from '../../../services/runtime-client/request-not-sent';
import { generateId } from '../../../utils/id';
import {
  resolveToolchainParams,
  toolchainService,
} from '../../environments/application/toolchain-service';
import {
  type ExternalEnvelopeVerdict,
  ExternalEventSequencer,
} from '../domain/external-event-sequencer';
import { resumeModeFor } from '../domain/external-resume-policy';
import {
  type ExternalRuntimeSessionState,
  runtimeSessionStateOf,
} from '../domain/external-runtime-session-state';
import type { ExternalAccountLimitsCacheKey } from '../infrastructure/external-account-limits-cache';
import {
  EXTERNAL_ADOPTION_LEASE_TTL_MS,
  type ExternalAdoptionLeaseKey,
  readAdoptionLease,
  refreshAdoptionLease,
  releaseAdoptionLease,
} from '../infrastructure/external-session-adoption-lease-repository';
import {
  continuationMatches,
  deleteContinuation,
  identifiedVendorAccount,
  readContinuation,
  setContinuationAccount,
  setContinuationUnresumable,
  UNVERIFIED_VENDOR_ACCOUNT,
  writeContinuation,
} from '../infrastructure/external-session-continuation-repository';

const logger = createDiagnosticLogger('external-session-manager');

/** Long enough for a cold vendor start on a remote machine, short enough to fail a send. */
const OPEN_TIMEOUT_MS = 60_000;
/** The turn call only registers the turn; the events that follow are unbounded by it. */
const CALL_TIMEOUT_MS = 30_000;
/**
 * How long a reap waits for the runtime's `close`, not how long the close may take.
 *
 * The runtime bounds a vendor close by the SDK's worst case for the harness plus its own cleanup
 * allowance, up to 38 s at the default limits, and finishes it even after the hub stopped
 * waiting, so this only decides how long a send or a chat update that reaps first is held. An
 * uncooperative vendor held them for the runtime's old 9 s bound; this keeps that order of wait.
 */
const CLOSE_WAIT_MS = 10_000;
/**
 * How long an open keeps retrying a runtime that is at its session cap.
 *
 * The runtime frees a closing session's slot only when the SDK finishes the close, and the hub
 * stops waiting for that close after {@link CLOSE_WAIT_MS}. A send that reaps one session and
 * then opens another therefore waits here, on the runtime's own signal, rather than failing on a
 * slot that is about to free.
 *
 * The hub cannot read the runtime's limits, so this is a literal: the longest close bound the
 * runtime enforces (the SDK's `close_worst_case` for the slowest harness, Codex's 36 s, plus the
 * supervisor's 2 s cleanup allowance, 38 s), plus the 2 s a cancelled open can hold its slot while
 * it settles, plus a 2 s margin. A Rust test in the runtime
 * (`hub_retry_window_tests.rs`) reads this declaration and fails when it and the runtime's bound
 * disagree, so change the two together.
 */
const CAPACITY_RETRY_MS = 42_000;
const CAPACITY_RETRY_INTERVAL_MS = 1_000;
/**
 * The same wait while the hub is stopping, for a close and for an open still in flight.
 * `requestShutdown` gives the whole stop 15 s, up to 7 s of it for running replies, and the
 * runtime reaps its children on its own when the hub's connection ends, so what the hub cannot
 * confirm in this time is left to it.
 */
const SHUTDOWN_CLOSE_WAIT_MS = 5_000;

/**
 * The chat's session was reaped while it was being opened — its consent, its
 * chat or its environment changed under the open. The caller has to fail the
 * send rather than run against a session nobody asked for.
 */
export class ExternalSessionReapedError extends Error {
  constructor(chatId: string) {
    super(`The external session for chat "${chatId}" was closed while it was opening.`);
    this.name = 'ExternalSessionReapedError';
  }
}

/**
 * The turn that asked for a session stopped before the open finished, so no
 * vendor session was kept for it. Distinct from a reap: nothing about the
 * chat's consent or environment changed.
 */
export class ExternalSessionOpenStoppedError extends Error {
  constructor(chatId: string) {
    super(`The external session for chat "${chatId}" was not opened: its turn was stopped.`);
    this.name = 'ExternalSessionOpenStoppedError';
  }
}

/**
 * The conversation this chat adopted is open in another MangoStudio chat, so it was not opened here.
 *
 * Only an adoption the vendor has not confirmed yet ends this way: the user picked that conversation
 * by name, and a new one in its place would be the wrong answer. Any other chat starts a new
 * conversation and says so.
 */
export class ExternalSessionHeldError extends Error {
  constructor(chatId: string) {
    super(`The session adopted by chat "${chatId}" is already open in another MangoStudio chat.`);
    this.name = 'ExternalSessionHeldError';
  }
}

/**
 * Settles with `pending`, or rejects as soon as `signal` aborts.
 *
 * The losing promise is left running (a connect cannot be cancelled from here), so its rejection is
 * swallowed to keep it from surfacing as unhandled.
 */
function untilStopped<T>(
  pending: Promise<T>,
  signal: AbortSignal | undefined,
  chatId: string
): Promise<T> {
  if (!signal) return pending;
  if (signal.aborted) {
    pending.catch(() => undefined);
    return Promise.reject(new ExternalSessionOpenStoppedError(chatId));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      pending.catch(() => undefined);
      reject(new ExternalSessionOpenStoppedError(chatId));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Resolves once `pending` settles either way, or after `waitMs`, whichever comes first. */
async function settledWithin(pending: Promise<unknown>, waitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    pending.then(
      () => undefined,
      () => undefined
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Whether a failed `external-agent.close` is only the hub giving up its wait.
 *
 * The runtime has no cancel token on a close, so a close the hub timed out on is still running
 * there and finishes on its own; any other failure means the close was never asked or was refused.
 *
 * @example
 * isUnconfirmedClose(hubDeadlineError); // true
 */
export function isUnconfirmedClose(error: unknown): boolean {
  return noReplyOf(error)?.reason === 'deadline';
}

/** Everything a stored continuation is only valid for. */
interface ExternalSessionBinding {
  readonly userId: string;
  readonly chatId: string;
  readonly environmentId: string;
  readonly targetId: ExternalAgentTargetId;
  readonly canonicalWorkspacePath: string;
  /** Null without an identity to compare; `UNVERIFIED_VENDOR_ACCOUNT` when the check failed. */
  readonly vendorAccountFingerprint: string | null;
  /**
   * The attested credential home behind this environment's vendor logins.
   *
   * Part of the binding, so a session opened against one OS identity is never
   * resumed against another. Null only on rows written before the attestation
   * existed; a live session cannot reach here without one, because the turn
   * controller refuses to start without an attestation.
   */
  readonly credentialHomeFingerprint: string | null;
}

export interface EnsureExternalSessionInput extends ExternalSessionBinding {
  readonly configuration: ExternalAgentConfiguration;
  /**
   * Open only on a connection that already exists or is already being opened.
   * A turn waiting to resubmit sets it, so its retries never become connect
   * attempts of their own.
   */
  readonly existingConnectionOnly?: boolean;
  /**
   * The turn's stop signal. Once it aborts, the open ends with
   * {@link ExternalSessionOpenStoppedError} instead of starting a vendor
   * session nobody is waiting for, and a session already opened is closed.
   */
  readonly signal?: AbortSignal;
}

/** How a reap was asked for. */
export interface ReapOptions {
  readonly keepContinuation?: boolean;
  /**
   * The user took the environment away — disconnected, disabled, repointed,
   * rotated its token or removed it. Unlike a dropped socket, that ends a turn
   * still waiting to resubmit: reconnecting would undo what the user just did.
   */
  readonly explicit?: boolean;
}

/** What a turn submits, before the session adds its own id. */
export interface ExternalTurnInput {
  readonly clientMessageId: string;
  readonly input: string;
  readonly configuration: ExternalAgentConfiguration;
  readonly attachments?: readonly ExternalAgentAttachment[];
}

/** Who a submission loop that currently holds no live session belongs to. */
export interface ExternalChatHoldScope {
  readonly chatId: string;
  readonly userId: string;
  readonly environmentId: string;
  readonly targetId: ExternalAgentTargetId;
  /** So a home that becomes contested also reaches a turn that has no session at that moment. */
  readonly credentialHomeFingerprint: string | null;
}

/** What arrives on the session's event topic, already ordered and deduplicated. */
export interface ExternalSessionConsumer {
  onEnvelope(envelope: ExternalAgentEventEnvelope, verdict: ExternalEnvelopeVerdict): void;
  /** The session went away for a reason the turn has to record. */
  onTeardown(reason: ExternalTurnTerminalReason): void;
}

/**
 * The calls a turn may make against one session, plus its ordered event feed.
 *
 * The handle is deliberately narrower than the runtime client: it cannot open,
 * discover or address another session, so a turn holding one cannot reach past
 * the conversation it was started for.
 */
export interface ExternalSessionHandle {
  readonly sessionId: string;
  readonly nativeSessionId: string;
  readonly targetId: ExternalAgentTargetId;
  readonly resumed: boolean;
  readonly fallbackReason?: string;
  /**
   * What this session's open says about the chat's earlier conversation, once.
   *
   * Returns `nonresumable` when the hub deliberately opened a new conversation because the
   * stored one is not safe to resume or another chat has taken it over, `unavailable` when the
   * open asked the agent to resume and it said it could not, and nothing otherwise (a harness
   * whose resume is confirmed lazily, Claude, says nothing at open: its `resumed: false` means
   * unconfirmed, not failed). The first call takes the answer: the turn that first uses the
   * session reports it, and later turns on the same session continue the conversation that turn
   * started.
   */
  takeConversationReset(): ExternalConversationResetReason | undefined;
  readonly effectiveConfiguration: ExternalAgentConfiguration;
  readonly capabilities: ExternalAgentCapabilities;
  /** Replaces any previous consumer; one turn runs on a session at a time. */
  subscribe(consumer: ExternalSessionConsumer): () => void;
  beginTurn(nativeTurnId: string): void;
  endTurn(nativeTurnId: string): void;
  /** False once the session was torn down — its connection dropped, or it was reaped. */
  isLive(): boolean;
  /**
   * Forgets this session after the runtime refused a turn because the session itself is closed,
   * keeping the vendor conversation's continuation so the next open resumes it. Torn down as a
   * dropped connection is: the turn being submitted is not ended by it, and its submission
   * reopens. Does nothing once the session is no longer the chat's own.
   *
   * With `dropContinuation` the stored conversation goes too, so the next open starts a new one;
   * for a vendor session the agent will not run further turns on.
   */
  retire(options?: { readonly dropContinuation?: boolean }): Promise<void>;
  /**
   * Records whether the stored conversation is unsafe to resume (see `endLeavesConversationUnresumable`).
   * Never rejects. A mark the store refuses is kept in memory, and until a write lands the next
   * open of this chat starts a new conversation instead of resuming this one: failing to remember a
   * kill must not become resuming the killed turn.
   */
  setConversationUnresumable(unresumable: boolean): Promise<void>;
  /**
   * The exact params a turn is submitted with. Built once per attempt and kept:
   * the runtime answers a repeated `clientMessageId` from its receipt only when
   * the params are identical, so a resend must never rebuild them.
   */
  turnParams(input: ExternalTurnInput): ExternalAgentTurnParams;
  /** Submits exactly `params`; resolves with the vendor's turn id. */
  sendTurn(params: ExternalAgentTurnParams): Promise<string>;
  respond(input: {
    readonly nativeTurnId: string;
    readonly requestId: string;
    readonly optionId: string;
  }): Promise<void>;
  steer(input: {
    readonly nativeTurnId: string;
    readonly clientMessageId: string;
    readonly text: string;
  }): Promise<ExternalAgentSteerResult>;
  /**
   * Builds the exact review request once, for a receipt-safe resend.
   *
   * @example
   * const params = handle.reviewParams({ clientMessageId, target });
   */
  reviewParams(input: ExternalReviewInput): ExternalAgentStartReviewParams;
  /**
   * Starts a vendor-native review as this session's turn, sending the preserved
   * params without rebuilding them.
   *
   * Returns the same `nativeTurnId` an ordinary turn does, plus the thread the
   * vendor ran the review on. Both are persisted by the caller: inline delivery
   * puts the review on this session's own thread, and a value that disagrees is
   * a turn whose events would never be correlated.
   *
   * The current runner configuration is not sent. A review inherits the
   * sandbox, approval policy and model this session was opened with; a later
   * permission change takes effect on the next ordinary turn, not by
   * reconfiguring this one.
   *
   * @example
   * const started = await handle.sendReview(params);
   */
  sendReview(params: ExternalAgentStartReviewParams): Promise<ExternalAgentStartReviewResult>;
  cancel(nativeTurnId?: string): Promise<void>;
  /**
   * Asks the runtime whether it still has a turn running on this session (`runtime.health`).
   * Rejects when the runtime cannot answer within `timeoutMs`; the caller decides what silence
   * means. Only `idle` proves the turn is over.
   */
  runtimeState(options: { readonly timeoutMs: number }): Promise<ExternalRuntimeSessionState>;
}

/** The native review input, without the session owned by its handle. */
export type ExternalReviewInput = Pick<
  ExternalAgentStartReviewParams,
  'clientMessageId' | 'target'
>;

export interface ExternalSessionManager {
  ensureSession(input: EnsureExternalSessionInput): Promise<ExternalSessionHandle>;
  /**
   * Closes the chat's session and tells its live turn why. `keepContinuation`
   * decides whether the vendor conversation can still be resumed afterwards —
   * a dropped runtime can, a changed binding cannot.
   */
  reapChat(
    chatId: string,
    reason: ExternalTurnTerminalReason,
    options?: ReapOptions
  ): Promise<void>;
  /**
   * Reaps every session matching a scope. Used by consent, environment and user
   * changes.
   *
   * Every field narrows; an omitted one matches everything. `targetId` exists
   * because a disclosure is withdrawn from *one vendor*: without it, refusing
   * Anthropic would also kill the OpenAI turn running in the next tab, which is
   * a different company's consent that nobody withdrew.
   * `credentialHomeFingerprint` exists because a contested credential home says
   * nothing about the same user's sessions on their other machines.
   */
  reapScope(
    scope: {
      readonly userId?: string;
      readonly environmentId?: string;
      readonly targetId?: ExternalAgentTargetId;
      readonly credentialHomeFingerprint?: string;
    },
    reason: ExternalTurnTerminalReason,
    options?: ReapOptions
  ): Promise<void>;
  reapAll(reason: ExternalTurnTerminalReason): Promise<void>;
  /**
   * Registers a turn that is still submitting, so every reap that would have
   * reached its session reaches it too — including while it has no session,
   * waiting to reconnect. A dropped connection (`runtime-disconnected`) is not
   * reported here: whether that ends the turn is the submission's decision.
   */
  holdChat(
    scope: ExternalChatHoldScope,
    onReap: (reason: ExternalTurnTerminalReason) => void
  ): () => void;
  /**
   * Whether a chat has this vendor conversation open, or is opening a session to resume it.
   *
   * The adoption lease cannot answer that: it is refreshed only by an open, so it lapses under a
   * session that stays warm, and a conversation MangoStudio started itself never had one.
   */
  holdsNativeSession(key: ExternalAdoptionLeaseKey): boolean;
  /** An open session signed in to this account, for a read that any of them can answer. */
  sessionOfAccount(key: ExternalAccountLimitsCacheKey): string | undefined;
  liveSessionCount(): number;
}

export interface ExternalSessionManagerOptions {
  readonly resolveRuntimeClient?: (userId: string, environmentId: string) => Promise<RuntimeClient>;
  /** The live or connecting client only; never a new connect. */
  readonly resolveExistingRuntimeClient?: (
    userId: string,
    environmentId: string
  ) => Promise<RuntimeClient>;
  readonly resolveToolchain?: (
    userId: string,
    environmentId: string
  ) => Promise<ToolchainSelection>;
  readonly db?: () => Kysely<Database>;
  readonly now?: () => number;
  readonly newSessionId?: () => string;
  readonly callTimeoutMs?: number;
  /** How long an open retries a runtime at its session cap. Defaults to {@link CAPACITY_RETRY_MS}. */
  readonly capacityRetryMs?: number;
  /** Pause between those retries. Defaults to one second. */
  readonly capacityRetryIntervalMs?: number;
  /** How long shutdown waits on a close or an open. Defaults to {@link SHUTDOWN_CLOSE_WAIT_MS}. */
  readonly shutdownCloseWaitMs?: number;
}

interface OpenedSession {
  readonly nativeSessionId: string;
  readonly resumed: boolean;
  readonly fallbackReason?: string;
  /** Taken by the first turn that uses the session; see `takeConversationReset`. */
  conversationReset?: ExternalConversationResetReason;
  readonly effectiveConfiguration: ExternalAgentConfiguration;
  readonly capabilities: ExternalAgentCapabilities;
}

interface SessionRecord {
  readonly sessionId: string;
  /** Replaced once, when a session that began with a failed account check learns its account. */
  binding: ExternalSessionBinding;
  readonly client: RuntimeClient;
  readonly sequencer: ExternalEventSequencer;
  readonly open: OpenedSession;
  unsubscribe: () => void;
  consumer?: ExternalSessionConsumer;
  closing: boolean;
}

function sameNativeSession(
  left: ExternalAdoptionLeaseKey,
  right: ExternalAdoptionLeaseKey
): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.targetId === right.targetId &&
    left.nativeSessionId === right.nativeSessionId
  );
}

export function createExternalSessionManager(
  options: ExternalSessionManagerOptions = {}
): ExternalSessionManager {
  const resolveRuntimeClient = options.resolveRuntimeClient ?? getRuntimeClient;
  const resolveExistingRuntimeClient =
    options.resolveExistingRuntimeClient ?? getExistingRuntimeClient;
  const resolveToolchain =
    options.resolveToolchain ??
    ((userId: string, environmentId: string) => toolchainService.resolve(userId, environmentId));
  const resolveDb = options.db ?? getDb;
  const now = options.now ?? Date.now;
  const newSessionId = options.newSessionId ?? generateId;
  const callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const capacityRetryMs = options.capacityRetryMs ?? CAPACITY_RETRY_MS;
  const capacityRetryIntervalMs = options.capacityRetryIntervalMs ?? CAPACITY_RETRY_INTERVAL_MS;
  const shutdownCloseWaitMs = options.shutdownCloseWaitMs ?? SHUTDOWN_CLOSE_WAIT_MS;

  const sessions = new Map<string, SessionRecord>();
  const holds = new Map<
    string,
    Set<{
      readonly scope: ExternalChatHoldScope;
      readonly onReap: (reason: ExternalTurnTerminalReason) => void;
    }>
  >();
  let shuttingDown: ExternalTurnTerminalReason | undefined;

  function notifyHolds(
    chatId: string,
    reason: ExternalTurnTerminalReason,
    explicit: boolean
  ): void {
    // A socket that dropped on its own is the submission's to judge; one the
    // user took away is not.
    if (reason === 'runtime-disconnected' && !explicit) return;
    for (const hold of [...(holds.get(chatId) ?? [])]) hold.onReap(reason);
  }
  /**
   * The single-flight. It is an optimization over the primary key, not a
   * substitute for it: it collapses one hub's concurrent sends into one open,
   * while the continuation row is what guarantees a chat never ends up
   * remembering two vendor sessions.
   */
  const opening = new Map<
    string,
    {
      readonly promise: Promise<ExternalSessionHandle>;
      readonly binding: ExternalSessionBinding;
      /** The stop signal of the caller that started this open, if it had one. */
      readonly signal: AbortSignal | undefined;
    }
  >();
  /** The vendor conversation each in-flight open is resuming, by chat. Cleared as the open settles. */
  const resuming = new Map<string, ExternalAdoptionLeaseKey>();
  /**
   * Bumped by every reap. An open is slow — it starts a process on someone
   * else's machine — and a consent revocation or a chat deletion landing while
   * one is in flight would otherwise register the session it was told not to
   * have. Comparing the generation across the await is what closes that.
   */
  const reapGenerations = new Map<string, number>();
  /** Like {@link reapGenerations}, for the reaps that also dropped the continuation. */
  const withdrawalGenerations = new Map<string, number>();
  /**
   * Chats whose unresumable mark could not be written, by the runtime session it belongs to.
   * Read by the next open, which then starts a new conversation and retries the write.
   */
  const unwrittenMarks = new Map<string, string>();

  async function setUnresumable(
    chatId: string,
    sessionId: string,
    unresumable: boolean
  ): Promise<void> {
    try {
      await setContinuationUnresumable(chatId, sessionId, unresumable, resolveDb());
      if (unwrittenMarks.get(chatId) === sessionId) unwrittenMarks.delete(chatId);
    } catch (error) {
      logger.warn('conversation_mark_failed', {
        sessionId,
        unresumable,
        error: error instanceof Error ? error.message : String(error),
      });
      // Only a mark is a safety fact. Failing to clear one costs context, not correctness.
      if (unresumable) unwrittenMarks.set(chatId, sessionId);
    }
  }

  function handleFor(record: SessionRecord): ExternalSessionHandle {
    const turnParams = (input: ExternalTurnInput): ExternalAgentTurnParams => ({
      sessionId: record.sessionId,
      clientMessageId: input.clientMessageId,
      input: input.input,
      configuration: input.configuration,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    });
    const sendTurn = async (params: ExternalAgentTurnParams): Promise<string> => {
      const result = await record.client.externalAgents.turn(params, {
        timeoutMs: callTimeoutMs,
      });
      return result.nativeTurnId;
    };
    const reviewParams = (input: ExternalReviewInput): ExternalAgentStartReviewParams => ({
      sessionId: record.sessionId,
      clientMessageId: input.clientMessageId,
      target: input.target,
    });
    const sendReview = (
      params: ExternalAgentStartReviewParams
    ): Promise<ExternalAgentStartReviewResult> =>
      record.client.externalAgents.startReview(params, { timeoutMs: callTimeoutMs });
    return {
      sessionId: record.sessionId,
      nativeSessionId: record.open.nativeSessionId,
      targetId: record.binding.targetId,
      resumed: record.open.resumed,
      ...(record.open.fallbackReason ? { fallbackReason: record.open.fallbackReason } : {}),
      takeConversationReset() {
        const taken = record.open.conversationReset;
        record.open.conversationReset = undefined;
        return taken;
      },
      effectiveConfiguration: record.open.effectiveConfiguration,
      capabilities: record.open.capabilities,
      subscribe(consumer) {
        record.consumer = consumer;
        return () => {
          if (record.consumer === consumer) record.consumer = undefined;
        };
      },
      isLive() {
        return !record.closing && sessions.get(record.binding.chatId) === record;
      },
      async retire(options) {
        if (record.closing || sessions.get(record.binding.chatId) !== record) return;
        await reap(
          record.binding.chatId,
          'runtime-disconnected',
          options?.dropContinuation !== true
        );
      },
      setConversationUnresumable(unresumable) {
        return setUnresumable(record.binding.chatId, record.sessionId, unresumable);
      },
      turnParams,
      sendTurn,
      beginTurn(nativeTurnId) {
        record.sequencer.beginTurn(nativeTurnId);
      },
      endTurn(nativeTurnId) {
        record.sequencer.endTurn(nativeTurnId);
      },
      async respond(input) {
        await record.client.externalAgents.respond(
          {
            sessionId: record.sessionId,
            nativeTurnId: input.nativeTurnId,
            requestId: input.requestId,
            optionId: input.optionId,
          },
          { timeoutMs: callTimeoutMs }
        );
      },
      async steer(input) {
        return await record.client.externalAgents.steer(
          {
            sessionId: record.sessionId,
            nativeTurnId: input.nativeTurnId,
            clientMessageId: input.clientMessageId,
            input: input.text,
          },
          { timeoutMs: callTimeoutMs }
        );
      },
      reviewParams,
      sendReview,
      async cancel(nativeTurnId) {
        await record.client.externalAgents.cancel(
          { sessionId: record.sessionId, ...(nativeTurnId ? { nativeTurnId } : {}) },
          { timeoutMs: callTimeoutMs }
        );
      },
      async runtimeState(options) {
        const health = await record.client.health({ timeoutMs: options.timeoutMs });
        return runtimeSessionStateOf(health.externalAgents, record.sessionId);
      },
    };
  }

  function teardown(chatId: string, reason: ExternalTurnTerminalReason): SessionRecord | undefined {
    const record = sessions.get(chatId);
    if (!record) return undefined;
    sessions.delete(chatId);
    record.closing = true;
    record.unsubscribe();
    // The turn is told before the vendor call, so a slow close cannot leave the
    // transcript spinning while the session is already gone.
    record.consumer?.onTeardown(reason);
    record.consumer = undefined;
    return record;
  }

  /**
   * Opens, retrying while the runtime is at its session cap.
   *
   * A runtime frees a closing session's slot only when the SDK has finished the close, which the
   * hub stopped waiting for after {@link CLOSE_WAIT_MS}. The refusal is the runtime's own kind, so
   * nothing else is retried; a reap of this chat during the wait ends it.
   */
  async function openRetryingAtCapacity(
    open: () => Promise<OpenedSession>,
    reaped: () => boolean,
    chatId: string,
    signal: AbortSignal | undefined
  ): Promise<OpenedSession> {
    const deadline = Date.now() + capacityRetryMs;
    const stopIfUnwanted = () => {
      if (reaped()) throw new ExternalSessionReapedError(chatId);
      // A stopped turn has no use for the slot it is waiting on.
      if (signal?.aborted) throw new ExternalSessionOpenStoppedError(chatId);
    };
    for (;;) {
      try {
        return await open();
      } catch (error) {
        const atCapacity =
          error instanceof RemoteError && error.details?.kind === EXTERNAL_AGENT_CAPACITY_CODE;
        if (!atCapacity || Date.now() >= deadline) throw error;
        stopIfUnwanted();
        await new Promise((resolve) => setTimeout(resolve, capacityRetryIntervalMs));
        stopIfUnwanted();
      }
    }
  }

  async function closeRemote(record: SessionRecord, waitMs: number): Promise<void> {
    try {
      await record.client.externalAgents.close(
        { sessionId: record.sessionId },
        { timeoutMs: waitMs }
      );
    } catch (error) {
      // A runtime that is already gone cannot be asked to close anything, and
      // reaping must not fail because of it. A close the hub merely stopped waiting for is a
      // different event: the runtime is still closing it and frees its slot when it ends.
      const report = isUnconfirmedClose(error) ? logger.info : logger.warn;
      report(isUnconfirmedClose(error) ? 'session_close_unconfirmed' : 'session_close_failed', {
        sessionId: record.sessionId,
        error: error instanceof Error ? error.message : 'unknown error',
      });
    }
  }

  async function reap(
    chatId: string,
    reason: ExternalTurnTerminalReason,
    keepContinuation: boolean,
    explicit = false,
    waitMs = CLOSE_WAIT_MS
  ): Promise<void> {
    reapGenerations.set(chatId, (reapGenerations.get(chatId) ?? 0) + 1);
    const record = teardown(chatId, reason);
    try {
      notifyHolds(chatId, reason, explicit);
      if (!keepContinuation) {
        withdrawalGenerations.set(chatId, (withdrawalGenerations.get(chatId) ?? 0) + 1);
        // The lease goes with the pointer it protects. Keeping it would leave the
        // vendor session unadoptable by anyone until it expired, on behalf of a
        // chat that is no longer attached to it.
        await deleteContinuation(chatId, resolveDb());
        await releaseAdoptionLease(chatId, resolveDb());
      }
    } finally {
      // The record is already gone, so nothing else could ever close this session.
      if (record) await closeRemote(record, waitMs);
    }
  }

  function isHeldByChatOtherThan(
    chatId: string | undefined,
    key: ExternalAdoptionLeaseKey
  ): boolean {
    for (const [holder, record] of sessions) {
      const { environmentId, targetId } = record.binding;
      const { nativeSessionId } = record.open;
      const open = { environmentId, targetId, nativeSessionId };
      if (holder !== chatId && sameNativeSession(open, key)) return true;
    }
    for (const [holder, claimed] of resuming) {
      if (holder !== chatId && sameNativeSession(claimed, key)) return true;
    }
    return false;
  }

  /**
   * Claims a stored conversation for the open that is about to resume it, or answers `false` when
   * another chat has it: adopted under a lease that is still current, or open right now.
   *
   * The claim is made before the lease is read, and an adoption takes its lease before it asks
   * {@link ExternalSessionManager.holdsNativeSession}, so when the two race one of them sees the other.
   */
  async function claimForResume(
    chatId: string,
    key: ExternalAdoptionLeaseKey,
    db: Kysely<Database>
  ): Promise<boolean> {
    if (isHeldByChatOtherThan(chatId, key)) return false;
    resuming.set(chatId, key);
    const lease = await readAdoptionLease(key, db);
    if (!lease || lease.chatId === chatId || lease.expiresAt <= now()) return true;
    resuming.delete(chatId);
    return false;
  }

  /**
   * What an open says about the earlier conversation: `nonresumable` when the hub chose a new
   * one, also because the chat's account, machine or folder is no longer the one it belongs to, `unavailable` when it asked the agent to resume and the agent declined by name.
   */
  function conversationResetOf(
    startedFresh: boolean,
    askedToResume: boolean,
    opened: { readonly resumed: boolean; readonly fallbackReason?: string }
  ): { readonly conversationReset?: ExternalConversationResetReason } {
    if (startedFresh) return { conversationReset: 'nonresumable' };
    if (askedToResume && !opened.resumed && opened.fallbackReason) {
      return { conversationReset: 'unavailable' };
    }
    return {};
  }

  async function openSession(input: EnsureExternalSessionInput): Promise<ExternalSessionHandle> {
    const db = resolveDb();
    const binding: ExternalSessionBinding = {
      userId: input.userId,
      chatId: input.chatId,
      environmentId: input.environmentId,
      targetId: input.targetId,
      canonicalWorkspacePath: input.canonicalWorkspacePath,
      vendorAccountFingerprint: input.vendorAccountFingerprint,
      credentialHomeFingerprint: input.credentialHomeFingerprint,
    };

    const generation = reapGenerations.get(input.chatId) ?? 0;
    const reaped = () => (reapGenerations.get(input.chatId) ?? 0) !== generation;
    const withdrawalGeneration = withdrawalGenerations.get(input.chatId) ?? 0;
    const withdrawn = () => (withdrawalGenerations.get(input.chatId) ?? 0) !== withdrawalGeneration;
    const stored = await readContinuation(input.chatId, db);
    // A conversation of another binding is never offered to the vendor: resuming it would hand one
    // binding's conversation to a different one. Its row stays until this open has a replacement to
    // write, so an open that fails costs nothing if the binding comes back.
    const matching = stored && continuationMatches(stored, binding) ? stored : undefined;
    const replacesOtherBinding = stored !== undefined && matching === undefined;
    // A conversation marked unsafe to resume is not offered to the vendor: resuming it could
    // carry on a turn the user stopped. The open starts a new one and the turn says so.
    const unsafeToResume =
      matching?.unresumable === true ||
      (matching !== undefined && unwrittenMarks.get(input.chatId) === matching.runtimeSessionId);
    // Nor is one another chat took over since this chat last had it open: resuming it would put two
    // chats' turns into one vendor transcript.
    const heldElsewhere =
      matching !== undefined &&
      !unsafeToResume &&
      !(await claimForResume(input.chatId, matching, db));
    if (heldElsewhere && matching.pendingAdoption) throw new ExternalSessionHeldError(input.chatId);
    const startsFresh = unsafeToResume || heldElsewhere;
    if (startsFresh) await releaseAdoptionLease(input.chatId, db);
    const resumable = startsFresh ? undefined : matching;

    // A connect can take many seconds, and a stop that lands meanwhile must not be followed by an
    // `external-agent.open`, which spawns a vendor process on the runtime.
    const client = await untilStopped(
      (input.existingConnectionOnly ? resolveExistingRuntimeClient : resolveRuntimeClient)(
        input.userId,
        input.environmentId
      ),
      input.signal,
      input.chatId
    );
    const toolchain = await resolveToolchainParams(client.manifest, () =>
      resolveToolchain(input.userId, input.environmentId)
    );
    if (input.signal?.aborted) throw new ExternalSessionOpenStoppedError(input.chatId);
    const sessionId = newSessionId();
    const openParams = {
      sessionId,
      targetId: input.targetId,
      workspacePath: input.canonicalWorkspacePath,
      configuration: input.configuration,
      ...(resumable ? { resumeRef: resumable.nativeSessionId } : {}),
      // The ordinary turn path wants a conversation, not a failure, when the
      // vendor has forgotten the session — but an adopted one is the opposite
      // case. The user picked *that* conversation by name, so its first open
      // fails rather than silently handing back an empty one; every open
      // after the vendor confirms the resume is an ordinary turn again.
      resumeMode: resumeModeFor(input.targetId, resumable?.pendingAdoption === true),
      timeoutMs: OPEN_TIMEOUT_MS,
      ...toolchain,
    } satisfies Parameters<typeof client.externalAgents.open>[0];
    const opened = await openRetryingAtCapacity(
      () => client.externalAgents.open(openParams, { timeoutMs: OPEN_TIMEOUT_MS }),
      reaped,
      input.chatId,
      input.signal
    );
    const closeOpened = () =>
      client.externalAgents
        .close({ sessionId }, { timeoutMs: CLOSE_WAIT_MS })
        .catch(() => undefined);
    // The stop landed while the vendor was starting: nothing is registered or written yet, so
    // closing the session is the whole cleanup and the stored continuation stays as it was.
    if (input.signal?.aborted) {
      await closeOpened();
      throw new ExternalSessionOpenStoppedError(input.chatId);
    }

    // The last account that was verified stays on record through a failed check, in the live session
    // and in its row, so a later answer that names a different one is still recognised as a change.
    const recordedBinding: ExternalSessionBinding =
      binding.vendorAccountFingerprint === UNVERIFIED_VENDOR_ACCOUNT && resumable
        ? { ...binding, vendorAccountFingerprint: resumable.vendorAccountFingerprint }
        : binding;
    const sequencer = new ExternalEventSequencer();
    const record: SessionRecord = {
      sessionId,
      binding: recordedBinding,
      client,
      sequencer,
      open: {
        nativeSessionId: opened.nativeSessionId,
        // A resume that fell back opened a fresh conversation, whatever the row
        // said. Reporting the vendor's own answer is what lets the UI say so.
        resumed: opened.resumed,
        ...(opened.fallbackReason ? { fallbackReason: opened.fallbackReason } : {}),
        // A resume the agent declined on open, by name: only then did a conversation the chat had
        // fail to continue. An unconfirmed lazy resume says nothing yet.
        ...conversationResetOf(
          startsFresh || replacesOtherBinding,
          resumable !== undefined,
          opened
        ),
        effectiveConfiguration: opened.effectiveConfiguration,
        capabilities: opened.capabilities,
      },
      unsubscribe: () => undefined,
      closing: false,
    };

    const unsubscribeEvents = client.externalAgents.onEvent(sessionId, (envelope) => {
      const verdict = sequencer.admit(envelope);
      record.consumer?.onEnvelope(envelope, verdict);
    });
    const unsubscribeClose = client.onClose(() => {
      if (record.closing) return;
      // The vendor conversation may well survive the socket, so the row stays
      // and the next send resumes it.
      void reap(input.chatId, 'runtime-disconnected', true).catch(() => undefined);
    });
    record.unsubscribe = () => {
      unsubscribeEvents();
      unsubscribeClose();
    };

    try {
      await writeContinuation(
        {
          ...recordedBinding,
          chatId: input.chatId,
          runtimeSessionId: sessionId,
          nativeSessionId: opened.nativeSessionId,
          effectiveConfiguration: opened.effectiveConfiguration,
          updatedAt: now(),
          // Cleared by the vendor's own confirmation, not by having tried: a
          // strict open that did not resume never reaches here, and one that did
          // has nothing left to be strict about.
          pendingAdoption: resumable?.pendingAdoption === true && !opened.resumed,
        },
        db
      );
      // The lease protected the conversation this open just replaced.
      if (replacesOtherBinding) await releaseAdoptionLease(input.chatId, db);
      // A chat that is still opening sessions is still using the conversation it
      // adopted, so the claim is renewed by use rather than by a timer. Scoped to
      // this chat, so a lease that expired and was taken over cannot be reclaimed
      // by continuing to send.
      if (resumable) {
        await refreshAdoptionLease(input.chatId, now() + EXTERNAL_ADOPTION_LEASE_TTL_MS, db);
      }

      // Checked after the last await and registered on the same tick, so a reap
      // that landed while the vendor was starting cannot be followed by the row it
      // just deleted, or by a session the owner has already refused.
      if (reaped()) throw new ExternalSessionReapedError(input.chatId);
      if (input.signal?.aborted) throw new ExternalSessionOpenStoppedError(input.chatId);
    } catch (error) {
      // The vendor session is open and nothing else knows its id, so whatever went wrong it is
      // closed here. A write can fail because of the reap itself: a deleted chat takes the row the
      // continuation refers to with it, and the caller is told about the reap, not the constraint.
      record.unsubscribe();
      const reapedWhileOpening = reaped();
      try {
        // Only a reap that drops the continuation withdraws the row. A stop, a lost connection or
        // the user's Disconnect leaves the conversation the open just started or resumed on
        // record, so the next turn resumes it instead of silently starting over.
        if (withdrawn()) await deleteContinuation(input.chatId, db);
      } finally {
        await closeOpened();
      }
      throw reapedWhileOpening ? new ExternalSessionReapedError(input.chatId) : error;
    }
    sessions.set(input.chatId, record);
    // The row just written describes the new conversation, which the old mark does not concern.
    unwrittenMarks.delete(input.chatId);

    return handleFor(record);
  }

  /** Gives a live session that began with a failed account check the account a later one names. */
  async function learnAccount(live: SessionRecord, account: string | null): Promise<void> {
    const { chatId, vendorAccountFingerprint } = live.binding;
    if (vendorAccountFingerprint !== UNVERIFIED_VENDOR_ACCOUNT) return;
    if (account === UNVERIFIED_VENDOR_ACCOUNT) return;
    live.binding = { ...live.binding, vendorAccountFingerprint: account };
    await setContinuationAccount(chatId, live.sessionId, account, resolveDb());
  }

  async function ensureSession(input: EnsureExternalSessionInput): Promise<ExternalSessionHandle> {
    if (shuttingDown) throw new ExternalSessionReapedError(input.chatId);
    const live = sessions.get(input.chatId);
    if (live && !live.closing) {
      if (continuationMatches(live.binding, input)) {
        await learnAccount(live, input.vendorAccountFingerprint);
        return handleFor(live);
      }
      // The live session belongs to a binding this chat no longer has. Closing
      // it here is what keeps a vendor process from outliving the environment,
      // workspace or account that justified it. The stored row is the open's to replace, and what
      // tells it that a conversation was left behind.
      await reap(input.chatId, 'session-lost', true);
      // Shutdown may have landed during that close, and an open started now would read the
      // generation its reap already bumped and register.
      if (shuttingDown) throw new ExternalSessionReapedError(input.chatId);
    }
    return openSession(input);
  }

  return {
    ensureSession(input) {
      // Shared only with a send that wants the same session. A concurrent send
      // whose binding differs would otherwise be handed a session opened against
      // another environment, workspace or account, so it waits for the open to
      // settle and then takes the ordinary path, which reaps and reopens. The
      // same goes for a caller with another stop signal: joining would either
      // end its open with someone else's stop or ignore its own.
      const inflight = opening.get(input.chatId);
      if (inflight) {
        return continuationMatches(inflight.binding, input) && inflight.signal === input.signal
          ? inflight.promise
          : inflight.promise.catch(() => undefined).then(() => this.ensureSession(input));
      }

      const pending = ensureSession(input).finally(() => {
        if (opening.get(input.chatId)?.promise === pending) opening.delete(input.chatId);
        resuming.delete(input.chatId);
      });
      opening.set(input.chatId, { promise: pending, binding: input, signal: input.signal });
      return pending;
    },

    reapChat(chatId, reason, reapOptions) {
      return reap(
        chatId,
        reason,
        reapOptions?.keepContinuation === true,
        reapOptions?.explicit === true
      );
    },

    async reapScope(scope, reason, reapOptions) {
      const inScope = (
        binding: Pick<
          ExternalSessionBinding,
          'userId' | 'environmentId' | 'targetId' | 'credentialHomeFingerprint'
        >
      ): boolean =>
        (!scope.userId || binding.userId === scope.userId) &&
        (!scope.environmentId || binding.environmentId === scope.environmentId) &&
        (!scope.targetId || binding.targetId === scope.targetId) &&
        (!scope.credentialHomeFingerprint ||
          binding.credentialHomeFingerprint === scope.credentialHomeFingerprint);

      const chatIds = new Set<string>();
      for (const [chatId, record] of sessions) {
        if (inScope(record.binding)) chatIds.add(chatId);
      }
      // A session still opening is not in `sessions` yet, and skipping it would
      // let the open register a vendor process for a consent, environment or
      // user that has already been revoked. Reaping by chat id bumps the
      // generation the open re-reads after its last await, so it closes what it
      // started instead.
      for (const [chatId, inflight] of opening) {
        if (inScope(inflight.binding)) chatIds.add(chatId);
      }
      // A turn between attempts may hold no session at all, and a revocation
      // it never hears about would let it reconnect and submit anyway.
      for (const [chatId, chatHolds] of holds) {
        if ([...chatHolds].some((hold) => inScope(hold.scope))) chatIds.add(chatId);
      }

      await Promise.all(
        [...chatIds].map((chatId) =>
          reap(
            chatId,
            reason,
            reapOptions?.keepContinuation === true,
            reapOptions?.explicit === true
          )
        )
      );
    },

    holdChat(scope, onReap) {
      const entry = { scope, onReap };
      const chatHolds = holds.get(scope.chatId) ?? new Set();
      chatHolds.add(entry);
      holds.set(scope.chatId, chatHolds);
      return () => {
        chatHolds.delete(entry);
        if (chatHolds.size === 0 && holds.get(scope.chatId) === chatHolds) {
          holds.delete(scope.chatId);
        }
      };
    },

    async reapAll(reason) {
      shuttingDown = reason;
      // Concurrently: each close can spend the full call timeout on a runtime
      // that stopped answering, and serializing them would add that to shutdown
      // once per chat while later vendor processes have not been asked to stop.
      // Settled, not raced: a reap that rejects must not return control while the
      // others still run, because shutdown closes the database right after this.
      // An open still in flight closes what it started once it sees the reap; waiting for it
      // lets that close go out while the connection and the database are still up.
      const opens = [...opening.values()].map(({ promise }) =>
        settledWithin(promise, shutdownCloseWaitMs)
      );
      const results = await Promise.allSettled([
        // Shutdown keeps continuation: the vendor conversation is still the one
        // this chat resumes when the hub comes back.
        ...[...new Set([...sessions.keys(), ...holds.keys(), ...opening.keys()])].map((chatId) =>
          reap(chatId, reason, true, false, shutdownCloseWaitMs)
        ),
        ...opens,
      ]);
      const failures = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason as unknown] : []
      );
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) {
        throw new AggregateError(failures, 'Several external session reaps failed at shutdown.');
      }
    },

    holdsNativeSession(key) {
      return isHeldByChatOtherThan(undefined, key);
    },

    sessionOfAccount(key) {
      return [...sessions.values()].find(
        ({ binding, closing }) =>
          !closing &&
          binding.userId === key.userId &&
          binding.environmentId === key.environmentId &&
          binding.targetId === key.targetId &&
          identifiedVendorAccount(binding.vendorAccountFingerprint) === key.vendorAccountFingerprint
      )?.sessionId;
    },

    liveSessionCount() {
      return sessions.size;
    },
  };
}

/** The hub's session manager. One per process. */
export const externalSessionManager = createExternalSessionManager();
