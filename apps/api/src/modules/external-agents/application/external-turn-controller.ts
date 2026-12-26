/**
 * One external turn, from the send that started it to its terminal state.
 *
 * Everything a later feature needs is decided here once: identity, single-flight
 * session creation, ordered and deduplicated event delivery, incremental
 * persistence, approval binding, cancellation and what happens after every kind
 * of disconnect. Steering, usage, reconnect and session adoption all read the
 * same envelope and the same transcript, so none of them has to invent its own
 * ordering rules.
 *
 * What this module deliberately does **not** do, and what the boundary tests
 * hold it to:
 *
 * 0. It never satisfies a vendor's request to run a tool. There is no path from
 *    an external event to executing anything — the neutral event contract has no
 *    member that could carry such a request, and the adapter refuses it before
 *    it reaches the hub.
 * 1. No tool executor. An external turn never calls `executeTool` and never
 *    touches the tool registry.
 * 2. No MangoStudio tool definitions cross to the vendor. The turn parameters
 *    are a closed schema with nowhere to put one.
 * 3. No permission engine. `restrictToolsToWorkdir`, tool settings and path
 *    policy are not evaluated: the vendor decides, MangoStudio relays.
 * 4. No budget. The agentic iteration limits do not apply; the vendor owns its
 *    loop, and only the byte and event caps bound it.
 * 5. Credential blindness. No vendor credential file is read and no MangoStudio
 *    connector secret is forwarded.
 * 6. No cross-user reuse. A session belongs to one user, and its continuation is
 *    only valid for the binding it was opened under.
 * 7. No mixed ownership. A chat whose runner is `mangostudio` cannot run an
 *    external turn, and the converse is enforced where internal turns start.
 */

import { RemoteError, RESERVED_ERROR_CODES } from '@mangostudio/protocol';
import {
  type ExternalAgentAttachment,
  type ExternalAgentConfiguration,
  type ExternalAgentError,
  type ExternalAgentEvent,
  ExternalAgentEventSchema,
  type ExternalAgentSteerResult,
  type ExternalAgentTargetId,
  type ExternalApprovalRequest,
  type ExternalConversationResetReason,
  type ExternalReviewTarget,
  type ExternalSteerDeliveryUnknownResult,
  type ExternalSteerRejectionReason,
  type ExternalSteerResponse,
  type ExternalTurnTerminalReason,
  type ExternalTurnWaitCause,
  type ExternalUsage,
  unansweredApprovalSourceForTerminal,
} from '@mangostudio/shared/external-agents';
import { RuntimeConsentDeniedError } from '@mangostudio/shared/runtime-contract';
import type { TurnInterruptionReasonCode } from '@mangostudio/shared/turn-recovery';
import type { InteractionMode } from '@mangostudio/shared/types';
import type { Kysely } from 'kysely';
import Value from 'typebox/value';

import type { Database } from '../../../db/types';
import {
  environmentUnavailableText,
  isEnvironmentUnavailable,
} from '../../../lib/environment-unavailable';
import { createDiagnosticLogger } from '../../../lib/logger';
import { publishChatListInvalidation } from '../../../services/realtime/chat-list-invalidation';
import { isRequestNotSent } from '../../../services/runtime-client/request-not-sent';
import { getRuntimeConnectionManager } from '../../../services/runtime-client/runtime-connection-manager';
import { generateId } from '../../../utils/id';
import { recordTurnCompletedActivity } from '../../chats/application/record-turn-activity';
import { getOwnedChat, type OwnedChatRecord } from '../../chats/infrastructure/chat-repository';
import {
  type ActiveExternalTurn,
  findActiveTurnByChat,
  registerActiveTurn,
  setTurnWait,
} from '../../generation/application/active-turn-registry';
import {
  finalizeCheckpointedAiResponse,
  persistTextTurnStart,
  updateChatAfterTurn,
} from '../../generation/infrastructure/conversation-persistence';
import { publishGitTurnCompletionInvalidation } from '../../git/application/git-realtime-service';
import { isExpectedTailOfEndedTurn } from '../domain/external-event-sequencer';
import {
  openFailureCodeFor,
  openRefusalFor,
  type OpenRefusalPresentation,
} from '../domain/external-open-refusal';
import { endLeavesConversationUnresumable } from '../domain/external-resume-policy';
import type { ExternalRuntimeSessionState } from '../domain/external-runtime-session-state';
import { turnErrorRemedyFor } from '../domain/external-turn-error-remedy';
import {
  classifySubmissionFailure,
  DEFAULT_RETRY_POLICY,
} from '../domain/external-turn-retry-policy';
import { ExternalTurnTranscript } from '../domain/external-turn-transcript';
import { UNVERIFIED_VENDOR_ACCOUNT } from '../infrastructure/external-session-continuation-repository';
import { sealAttemptsForMessage } from '../infrastructure/external-turn-attempt-repository';
import { cacheExternalAccountLimitsBestEffort } from './external-account-limits';
import {
  type AnswerExternalApprovalResult,
  type ExternalApprovalRegistry,
  externalApprovalRegistry,
} from './external-approval-registry';
import {
  type ExternalCommandCatalogCache,
  externalCommandCatalogCache,
} from './external-command-catalog-cache';
import {
  invalidateStaleDiscovery,
  type StaleDiscoveryScope,
} from './external-discovery-invalidation';
import {
  type ExternalSessionConsumer,
  type ExternalSessionHandle,
  type ExternalSessionManager,
  externalSessionManager,
} from './external-session-manager';
import { ExternalTranscriptWriter } from './external-transcript-writer';
import {
  type CancellableSleep,
  sleepUnlessAborted,
  type SubmissionOutcome,
  submitExternalTurn,
} from './external-turn-submission';

const logger = createDiagnosticLogger('external-turn-controller');

/** External turns are agent-shaped in every place that already branches on mode. */
const EXTERNAL_INTERACTION_MODE: Exclude<InteractionMode, 'image'> = 'agent';

/**
 * How long a turn's terminal path waits on a steer's runtime acknowledgement
 * before sealing the transcript without it.
 *
 * Far below the runtime's own steer timeout: that call is not aborted when the
 * turn ends, so waiting for it in full would leave Stop, or the vendor's own
 * completion, feeling hung for as long as that request does. Short enough that
 * the ordinary case — the vendor answers in well under a second — is never cut
 * short, long enough that a hung acknowledgement cannot make every send feel
 * broken.
 */
const STEER_TERMINATION_GRACE_MS = 3_000;

/**
 * How the hub decides that a turn whose last event it could not read is over.
 *
 * Silence alone proves nothing: a vendor mid-tool sends no events, and no heartbeat exists. So a
 * quiet window only prompts the hub to ask the runtime whether the session still has a turn
 * running (`runtime.health`); the answer decides.
 */
export interface UnrecognizedEventPolicy {
  /** The first quiet window after an unrecognized event, and the base of the recheck backoff. */
  readonly quietMs: number;
  /**
   * The longest wait between rechecks. A health report runs the runtime's `git` and `gh` probes,
   * so a turn that is simply busy is asked about less and less often, not every `quietMs`.
   */
  readonly maxRecheckMs: number;
  /**
   * The last resort: the turn ends this long after the last unrecognized event whatever the
   * runtime says or fails to say. Just past the runtime's own hard turn timeout (one hour, approvals
   * included), by which point it has ended the turn itself.
   */
  readonly lastResortMs: number;
  /** The deadline on one health read. */
  readonly healthDeadlineMs: number;
  /**
   * The pause between a health read that says `idle` and ending the turn. The runtime may mark a
   * session idle just before its terminal event reaches the hub; that event settles the turn
   * itself, so the hub must not race it with a second error.
   */
  readonly settleMs: number;
}

const DEFAULT_UNRECOGNIZED_EVENT_POLICY: UnrecognizedEventPolicy = {
  quietMs: 30_000,
  maxRecheckMs: 5 * 60_000,
  lastResortMs: 65 * 60_000,
  healthDeadlineMs: 5_000,
  settleMs: 1_000,
};

/** The error code recorded on a turn the hub ended after an unreadable event went unanswered. */
const UNRECOGNIZED_EVENT_ERROR_CODE = 'unrecognized_event';

/** The error code on a turn the runtime ended with a marked event kind this hub cannot read. */
const UNRECOGNIZED_TERMINAL_EVENT_ERROR_CODE = 'unrecognized_terminal_event';

function delay(ms: number): { readonly promise: Promise<void>; readonly cancel: () => void } {
  let timer: ReturnType<typeof setTimeout>;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

/** A second send arrived while this chat already had a live turn. */
export class ExternalTurnConflictError extends Error {
  constructor(chatId: string) {
    super(`Chat "${chatId}" already has a turn in progress.`);
    this.name = 'ExternalTurnConflictError';
  }
}

/** The chat is not configured for the external runner this turn would use. */
export class ExternalTurnRunnerMismatchError extends Error {
  constructor(chatId: string, reason: string) {
    super(`Chat "${chatId}" cannot run an external turn: ${reason}`);
    this.name = 'ExternalTurnRunnerMismatchError';
  }
}

/** The session's adapter does not offer a vendor-native review of the working tree. */
export class ExternalTurnReviewUnsupportedError extends Error {
  constructor(chatId: string) {
    super(`The agent running chat "${chatId}" cannot review the working tree.`);
    this.name = 'ExternalTurnReviewUnsupportedError';
  }
}

/** An external turn needs a workspace; there is nothing for the vendor to run against without one. */
export class ExternalTurnWorkspaceMissingError extends Error {
  constructor(chatId: string) {
    super(`Chat "${chatId}" has no workspace directory for an external agent to run in.`);
    this.name = 'ExternalTurnWorkspaceMissingError';
  }
}

/**
 * Live delivery for a caller that is rendering the turn.
 *
 * This PR has no SSE route; the observer is how one is wired without the
 * controller having to know about transports. Only events that were applied to
 * the transcript are reported, so a client and a reloaded transcript can never
 * disagree about what happened.
 */
interface ExternalTurnObserver {
  onSession?(session: {
    readonly sessionId: string;
    readonly targetId: ExternalAgentTargetId;
    readonly resumed: boolean;
    readonly fallbackReason?: string;
    readonly conversationReset?: ExternalConversationResetReason;
  }): void;
  /**
   * Both message rows exist and are readable. Reported after the write rather
   * than when the ids are minted: a client told about a message the insert then
   * failed to create would render, and then reconcile against, a row that is not
   * there.
   */
  onTurnPrepared?(ids: {
    readonly userMessageId: string;
    readonly assistantMessageId: string;
  }): void;
  /**
   * `refusal` accompanies an `error` the hub synthesised for a session reopen the runtime refused
   * for a state of the agent; the vendor's own events never carry one.
   */
  onEvent?(event: ExternalAgentEvent, refusal?: OpenRefusalPresentation): void;
  /**
   * Reported once per steer, with the resolved outcome only — never the
   * optimistic intermediate state the durable record briefly holds while the
   * vendor call is in flight, because nothing live could have acted on it
   * anyway.
   */
  onSteer?(steer: {
    readonly clientMessageId: string;
    readonly text: string;
    readonly status: 'accepted' | 'rejected' | 'delivery-unknown';
    readonly reasonCode?: ExternalSteerRejectionReason;
  }): void;
  onTerminal?(reason: ExternalTurnTerminalReason, error?: ExternalAgentError): void;
  /**
   * The turn has waited longer than one backoff cap for the runtime to take it, for `cause`; or,
   * with `undefined`, it no longer is. Reported after the transcript recorded it, like every other
   * live report.
   */
  onWaiting?(cause: ExternalTurnWaitCause | undefined): void;
}

interface StartExternalTurnInput {
  readonly userId: string;
  readonly admittedChat?: OwnedChatRecord;
  readonly chatId: string;
  readonly prompt: string;
  readonly attachmentIds?: readonly string[];
  /**
   * The same attachments, with their bytes, for the vendor.
   *
   * Resolved by the preflight rather than here: a file that cannot be read has
   * to fail before the 200 is committed, or the user watches a stream open and
   * then die. `attachmentIds` beside it is what the *message row* records, and
   * the two are separate because one is a durable reference and the other is a
   * payload that never touches the database.
   */
  readonly attachments?: readonly ExternalAgentAttachment[];
  readonly configuration: ExternalAgentConfiguration;
  /**
   * The workspace as the runtime canonicalized it. Server-resolved: a
   * client-supplied path would be the vendor's working directory.
   */
  readonly canonicalWorkspacePath: string;
  /**
   * From discovery; absent when the adapter reported no account identity, and
   * `UNVERIFIED_VENDOR_ACCOUNT` when its account check failed.
   */
  readonly vendorAccountFingerprint?: string | null;
  /**
   * The environment's attested credential home.
   *
   * Required, not optional. A turn that reached here without one is a turn the
   * isolation gate should have refused, and making the field optional would let
   * a future call site omit it and silently opt out of the check.
   */
  readonly credentialHomeFingerprint: string;
  /**
   * Runs this turn as a vendor-native review instead of relaying `prompt`.
   *
   * The prompt is still persisted — it is what the transcript shows the user
   * asked for — but nothing composes it into vendor input: `review/start` takes
   * a target, not a message. Everything else about the turn is unchanged, which
   * is the point: ordering, persistence, approvals, cancellation and recovery
   * are the same code as for any other turn.
   */
  readonly review?: { readonly target: ExternalReviewTarget };
  readonly observer?: ExternalTurnObserver;
}

export interface ExternalTurnResult {
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly sessionId: string;
  readonly nativeTurnId?: string;
  readonly reason: ExternalTurnTerminalReason;
  readonly usage?: ExternalUsage;
  readonly error?: ExternalAgentError;
}

export interface ExternalTurnControllerDependencies {
  readonly sessions?: ExternalSessionManager;
  readonly approvals?: ExternalApprovalRegistry;
  readonly commandCatalog?: ExternalCommandCatalogCache;
  readonly now?: () => number;
  readonly newId?: () => string;
  /** Overrides {@link STEER_TERMINATION_GRACE_MS}; a test's only hook for it. */
  readonly steerTerminationGraceMs?: number;
  /** Overrides {@link DEFAULT_UNRECOGNIZED_EVENT_POLICY} field by field; a test's only hook for it. */
  readonly unrecognizedEventPolicy?: Partial<UnrecognizedEventPolicy>;
  /** The backoff wait; a test injects a fake clock here. */
  readonly sleep?: CancellableSleep;
  /** Jitter source in [0, 1). */
  readonly random?: () => number;
  /**
   * Handed each turn's submission as it starts, so a test can wait for the
   * loop's own outcome instead of for time to pass.
   */
  readonly observeSubmission?: (messageId: string, outcome: Promise<SubmissionOutcome>) => void;
  /**
   * Told when a refusal shows the cached discovery answer is stale: a turn that ended signed out,
   * or an open the runtime refused as signed out, gone, outdated or denied. Defaults to dropping
   * the cached discovery answer for the environment and asking the owner's clients to refetch it,
   * so what the app says about the agent is read again rather than served from before the refusal.
   */
  readonly onDiscoveryStale?: (scope: StaleDiscoveryScope) => void;
  /** A connect failure that waiting cannot fix. Defaults to a recorded protocol mismatch. */
  readonly isTerminalConnectFailure?: (
    error: unknown,
    scope: { readonly userId: string; readonly environmentId: string }
  ) => boolean;
}

/**
 * A protocol mismatch latches the environment exactly like repeated connect
 * failures do, and the fast-fail error for both is `UNAVAILABLE` — only the
 * recorded status still says which one it was. The count latch is a wait, the
 * mismatch is a refusal.
 */
function defaultIsTerminalConnectFailure(
  error: unknown,
  scope: { readonly userId: string; readonly environmentId: string }
): boolean {
  if (error instanceof RemoteError && error.code === RESERVED_ERROR_CODES.PROTOCOL_MISMATCH) {
    return true;
  }
  return (
    getRuntimeConnectionManager().getStatus(scope.userId, scope.environmentId).errorCode ===
    RESERVED_ERROR_CODES.PROTOCOL_MISMATCH
  );
}

/**
 * How an abort from the shared registry reads as an external terminal state.
 *
 * The stop button sends `user_cancelled`; the shutdown path sends
 * `server_restart`. Everything else is an abort whose origin the registry does
 * not name, and calling that a user cancellation would put a claim in the
 * transcript that nobody made.
 */
function terminalReasonForAbort(
  reasonCode: TurnInterruptionReasonCode
): ExternalTurnTerminalReason {
  switch (reasonCode) {
    case 'user_cancelled':
      return 'cancelled-by-user';
    case 'server_restart':
      return 'hub-restarted';
    case 'provider_error':
      return 'vendor-error';
    default:
      return 'runtime-disconnected';
  }
}

/**
 * How a failed call against a live session reads as a terminal state.
 *
 * `session-lost` comes from an argument refusal because the session id is the
 * only argument the hub chose: the rest of the call is schema-validated before
 * it is dispatched, so an argument the runtime rejects is the session it no
 * longer has.
 */
function terminalReasonForCallFailure(error: unknown): ExternalTurnTerminalReason {
  if (error instanceof RuntimeConsentDeniedError) return 'consent-revoked';
  if (error instanceof Error && error.name === 'ToolArgumentError') return 'session-lost';
  // Only the runtime's own uncertainty: a hub-observed no-reply that reaches
  // here is a session reopen, sent before any turn was, so nothing is unknown.
  if (classifySubmissionFailure(error) === 'acceptance-unknown') return 'acceptance-unknown';
  return 'vendor-error';
}

/**
 * The error a failed turn stores and streams. A connect failure (a reopen that
 * could not reach the environment) contributes its fixed text: the stored error
 * is read back by the client, and the manager's own message can name hub paths.
 *
 * @example
 * vendorErrorFrom(new Error('boom'), 'turn-start'); // { code: 'turn-start', message: 'boom' }
 */
export function vendorErrorFrom(error: unknown, code: string): ExternalAgentError {
  const message = isEnvironmentUnavailable(error)
    ? environmentUnavailableText(error)
    : error instanceof Error
      ? error.message
      : 'Unknown error';
  return { code, message: message.slice(0, 2_048) };
}

/**
 * Best-effort discriminant read for logging an event this hub does not
 * recognize.
 *
 * Bounded, because this reads the one payload on the path that nothing has
 * validated — that is the entire reason the caller is in this branch — so the
 * string is whatever the runtime put there, at whatever length.
 */
function readEventType(event: unknown): string | undefined {
  const type = (event as { readonly type?: unknown } | null)?.type;
  return typeof type === 'string' ? type.slice(0, 128) : undefined;
}

export interface ExternalTurnController {
  start(input: StartExternalTurnInput, db: Kysely<Database>): Promise<ExternalTurnResult>;
  /**
   * Answers a pending approval. Delegates the whole decision to the registry —
   * a caller cannot reach the vendor without passing its five-way binding,
   * option, expiry and idempotency checks.
   *
   * `sessionId` and `nativeTurnId` are server-owned and optional for the reason
   * the registry states: a caller that knows them (a live stream does, and so
   * does anything reading the persisted `external_turn` record) gets them
   * checked, which is what stops a delayed answer from a previous card matching
   * a later turn that reused its request id.
   */
  answerApproval(input: {
    readonly userId: string;
    readonly chatId: string;
    readonly requestId: string;
    readonly optionId: string;
    readonly sessionId?: string;
    readonly nativeTurnId?: string;
  }): Promise<AnswerExternalApprovalResult>;
  /**
   * Sends more input into the chat's currently running turn.
   *
   * `turn-already-completed` covers three histories the caller cannot tell
   * apart: no turn is running, one was but it ended, and `userId` does not
   * own the turn that is. The last one is deliberate — distinguishing it from
   * the other two would confirm that another user's turn is live on this
   * chat, the same reason a rejected approval answer never says "not yours."
   * `clientMessageId` is the idempotency key: a repeat with the same `text`
   * returns the outcome already recorded for it, without a second vendor
   * call. A repeat with different text under the same id is `id-reused`
   * rather than an answer to either attempt — it is a composer edit, not the
   * retry the id exists to make safe.
   *
   * A failure that does not say whether the vendor got the steer (the hub's
   * deadline, a connection closed under the call, an error the runtime
   * answered) resolves to `{ accepted: false, deliveryUnknown: true }` rather
   * than throwing, and the part is recorded `delivery-unknown`. The id keeps
   * that answer: the runtime drops its own steer receipt when the vendor call
   * fails, so dispatching the id again could deliver the steer twice.
   *
   * A refusal says whether the text was `recorded` in the transcript first.
   */
  steer(input: {
    readonly userId: string;
    readonly chatId: string;
    readonly clientMessageId: string;
    readonly text: string;
  }): Promise<ExternalSteerResponse>;
}

/**
 * The transcript of one chat's live turn, so an answered approval or a steer
 * reaches the durable record without waiting for the vendor to echo it back.
 */
interface LiveExternalTurn {
  readonly transcript: ExternalTurnTranscript;
  readonly writer: ExternalTranscriptWriter;
  /** Mutable: a turn still submitting may move to a reopened session. */
  sessionId: string;
  /** Mutable: the vendor's turn id arrives after the send is registered. */
  readonly external: ActiveExternalTurn;
  handle: ExternalSessionHandle;
  readonly observer: ExternalTurnObserver | undefined;
  /** Who started this turn — `steer` refuses a caller this does not match. */
  readonly userId: string;
  /**
   * A vendor-native review. Refuses steering: a review has no conversation to
   * redirect, and the vendor refuses it too — this answers without the round
   * trip and without depending on the vendor to keep doing so.
   */
  readonly review: boolean;
  /**
   * Every steer this turn has attempted, keyed by `clientMessageId` and never
   * evicted for the life of the turn.
   *
   * The text travels with the promise so a repeat under the same id is only
   * ever answered from cache when it repeats the same text too — the
   * idempotent retry a lost acknowledgement legitimately causes. An attempt
   * whose delivery is unknown stays cached exactly the same way: the caller
   * already recorded it and may have already called the vendor, so a naive
   * retry must reuse that answer rather than recording and dispatching a
   * second one for an outcome the server never learned.
   */
  readonly steerAttempts: Map<
    string,
    { readonly text: string; readonly promise: Promise<ExternalSteerResponse> }
  >;
  /**
   * `clientMessageId`s whose durable write has happened but whose outcome has
   * not been reported to `observer.onSteer` yet.
   *
   * While this is non-empty, `onEvent` notifications for vendor events that
   * arrive durably *after* one of these steers are held in
   * {@link LiveExternalTurn.deferredEvents} instead of sent immediately — the
   * durable transcript already put the steer first, and a live listener that
   * saw the vendor event first would render an order a reload disagrees with.
   */
  readonly pendingSteerIds: Set<string>;
  /**
   * Steers sent to the runtime and not answered yet, by `clientMessageId`, with
   * their text. The terminal path takes what is left when its grace ends, and
   * whoever takes an entry out decides that steer's outcome.
   */
  readonly unansweredSteers: Map<string, string>;
  /** `onEvent` notifications held back by a non-empty {@link pendingSteerIds}, in arrival order. */
  readonly deferredEvents: Array<() => void>;
  /** Terminal delivery has begun; no new steering attempt may be recorded. */
  terminating: boolean;
  /**
   * Exposed so `steer` can seal the turn itself when a steer attempt pushes
   * the transcript past its byte or event budget — the same terminal path
   * `onEnvelope` drives for a vendor event that does the same thing.
   */
  readonly terminate: (reason: ExternalTurnTerminalReason) => void;
  readonly cancelVendorAfter: (reason: ExternalTurnTerminalReason) => void;
}

/**
 * Delivers every `onEvent` a pending steer was holding back, in the order
 * they arrived.
 *
 * Also the fallback for a steer that never got to report itself — the
 * terminal path's grace period lapsing, most likely — so a vendor event the
 * durable transcript already holds is never silently missing from what a
 * live listener sees.
 */
function flushDeferredEvents(live: LiveExternalTurn | undefined): void {
  if (!live || live.deferredEvents.length === 0) return;
  for (const emit of live.deferredEvents.splice(0)) emit();
}

/** Tells the live view which session runs the turn, and what it says about the conversation. */
function announceSession(
  observer: ExternalTurnObserver | undefined,
  handle: ExternalSessionHandle,
  conversationReset: ExternalConversationResetReason | undefined
): void {
  observer?.onSession?.({
    sessionId: handle.sessionId,
    targetId: handle.targetId,
    resumed: handle.resumed,
    ...(handle.fallbackReason ? { fallbackReason: handle.fallbackReason } : {}),
    ...(conversationReset ? { conversationReset } : {}),
  });
}

/**
 * Asks the vendor to stop a turn the hub is done with, and only logs a refusal.
 *
 * Takes the handle rather than closing over the turn's: a reopen replaces that
 * one, and the log must name the session the cancel was sent to.
 */
function cancelQuietly(handle: ExternalSessionHandle, nativeTurnId: string | undefined): void {
  void handle.cancel(nativeTurnId).catch((error: unknown) => {
    logger.warn('cancel_failed', { sessionId: handle.sessionId, error: String(error) });
  });
}

export function createExternalTurnController(
  dependencies: ExternalTurnControllerDependencies = {}
): ExternalTurnController {
  const sessions = dependencies.sessions ?? externalSessionManager;
  const approvals = dependencies.approvals ?? externalApprovalRegistry;
  const commandCatalog = dependencies.commandCatalog ?? externalCommandCatalogCache;
  const now = dependencies.now ?? Date.now;
  const newId = dependencies.newId ?? generateId;
  const steerTerminationGraceMs =
    dependencies.steerTerminationGraceMs ?? STEER_TERMINATION_GRACE_MS;
  const unrecognizedEventPolicy: UnrecognizedEventPolicy = {
    ...DEFAULT_UNRECOGNIZED_EVENT_POLICY,
    ...dependencies.unrecognizedEventPolicy,
  };
  const sleep = dependencies.sleep ?? sleepUnlessAborted;
  const random = dependencies.random ?? Math.random;
  const isTerminalConnectFailure =
    dependencies.isTerminalConnectFailure ?? defaultIsTerminalConnectFailure;
  const onDiscoveryStale = dependencies.onDiscoveryStale ?? invalidateStaleDiscovery;
  const liveTurns = new Map<string, LiveExternalTurn>();

  /** Discardable bookkeeping: a failure here must never disturb the turn's ending. */
  function notifyDiscoveryStale(scope: StaleDiscoveryScope): void {
    try {
      onDiscoveryStale(scope);
    } catch (error) {
      logger.warn('discovery_invalidation_failed', {
        targetId: scope.targetId,
        error: String(error),
      });
    }
  }

  async function start(
    input: StartExternalTurnInput,
    db: Kysely<Database>
  ): Promise<ExternalTurnResult> {
    const chat = input.admittedChat ?? (await getOwnedChat(input.chatId, input.userId, db));
    if (!chat) throw new ExternalTurnRunnerMismatchError(input.chatId, 'chat not found');
    if (chat.runner.kind !== 'external') {
      // D14 the other way round: a MangoStudio chat's transcript must not gain a
      // turn a vendor produced. The repository forbids switching kinds once a
      // chat has messages; this forbids running the wrong one on it at all.
      throw new ExternalTurnRunnerMismatchError(input.chatId, 'its runner is MangoStudio');
    }
    if (!chat.workdir) throw new ExternalTurnWorkspaceMissingError(input.chatId);
    // Checked before the session is opened, so a rejected second send never
    // reaches the vendor at all.
    if (findActiveTurnByChat(input.chatId)) throw new ExternalTurnConflictError(input.chatId);

    const targetId = chat.runner.targetId;
    const handle = await sessions
      .ensureSession(sessionInputFor(input, chat.environmentId, targetId))
      .catch((error: unknown) => {
        // The open found the agent signed out, gone, outdated or denied: the cached descriptor is
        // stale, so tell the cache the way a turn that ended signed out does. The refusal itself
        // still reaches the caller, which presents it.
        if (openRefusalFor(targetId, error)) {
          notifyDiscoveryStale({
            userId: input.userId,
            environmentId: chat.environmentId,
            targetId,
          });
        }
        throw error;
      });
    // After the session is open, because only the adapter that answered `open`
    // can say what this machine's build supports — the descriptor the caller
    // preflighted against is cached, and this is not.
    if (input.review && !handle.capabilities.nativeReview) {
      throw new ExternalTurnReviewUnsupportedError(input.chatId);
    }
    // Taken, not read: the open's reset describes the send that first uses the session, and a
    // later turn on the same session continues the conversation this one started.
    const conversationReset = handle.takeConversationReset();
    announceSession(input.observer, handle, conversationReset);

    // The single-flight above can hand the same session to two sends that both
    // passed the check before either registered. Re-checking after the await is
    // what makes "never a second vendor session" true rather than likely.
    if (findActiveTurnByChat(input.chatId)) throw new ExternalTurnConflictError(input.chatId);

    return runTurn({ input, db, chat, targetId, handle, conversationReset });
  }

  /** What `start` opens with, and what a resubmission reopens, so both name the same binding. */
  function sessionInputFor(
    input: StartExternalTurnInput,
    environmentId: string,
    targetId: ExternalAgentTargetId
  ) {
    return {
      userId: input.userId,
      chatId: input.chatId,
      environmentId,
      targetId,
      canonicalWorkspacePath: input.canonicalWorkspacePath,
      vendorAccountFingerprint: input.vendorAccountFingerprint ?? null,
      credentialHomeFingerprint: input.credentialHomeFingerprint,
      configuration: input.configuration,
    };
  }

  async function runTurn(context: {
    readonly input: StartExternalTurnInput;
    readonly db: Kysely<Database>;
    readonly chat: { readonly environmentId: string };
    readonly targetId: ExternalAgentTargetId;
    readonly handle: ExternalSessionHandle;
    readonly conversationReset: ExternalConversationResetReason | undefined;
  }): Promise<ExternalTurnResult> {
    const { input, db, targetId } = context;
    let handle = context.handle;
    /**
     * What this send reports about its conversation. A reopen inside the send replaces the
     * session but not the send, so a reset an earlier session reported stands until a later one
     * reports its own: the reply still has none of the earlier messages.
     */
    let conversationReset = context.conversationReset;
    /**
     * Aborted by the first terminal writer. The submission loop reads it, so
     * a stop, a revocation or a shutdown ends every pending retry.
     */
    const stop = new AbortController();
    /**
     * Until the vendor accepts the turn, a dropped connection is not the end
     * of it: whether the turn was received is the submission loop's call.
     */
    let submitting = true;
    /** Mirrors the submission's latest attempt: sent, and not yet settled. */
    let dispatchPending = false;
    const startedAt = now();
    const userMessageId = newId();
    const assistantMessageId = newId();
    const transcript = new ExternalTurnTranscript({
      targetId,
      sessionId: handle.sessionId,
      startedAt,
    });
    if (conversationReset) transcript.markConversationReset(conversationReset);
    const writer = new ExternalTranscriptWriter(db, assistantMessageId, transcript, now);

    const settled = Promise.withResolvers<ExternalTurnTerminalReason>();
    let terminalReason: ExternalTurnTerminalReason | undefined;
    const external: ActiveExternalTurn = {
      sessionId: handle.sessionId,
      targetId,
      environmentId: context.chat.environmentId,
    };
    liveTurns.set(input.chatId, {
      transcript,
      writer,
      sessionId: handle.sessionId,
      external,
      handle,
      observer: input.observer,
      userId: input.userId,
      review: input.review !== undefined,
      steerAttempts: new Map(),
      pendingSteerIds: new Set(),
      unansweredSteers: new Map(),
      deferredEvents: [],
      terminating: false,
      terminate,
      cancelVendorAfter,
    });

    /** The first terminal writer wins; every later one is a no-op. */
    function terminate(requested: ExternalTurnTerminalReason): void {
      if (terminalReason) return;
      // A shutdown while a request may already be with the runtime cannot say
      // the vendor had the turn, and must not say it did not: the same mapping
      // the boot sweep applies to a receipt left `acceptance-unknown`.
      const reason =
        requested === 'hub-restarted' && submitting && dispatchPending
          ? 'acceptance-unknown'
          : requested;
      terminalReason = reason;
      disarmUnrecognizedEventWatchdog();
      stop.abort();
      const live = liveTurns.get(input.chatId);
      if (live?.transcript === transcript) live.terminating = true;
      // A steer is recorded before its runtime call. Give the in-flight call a
      // bounded chance to resolve and durably correct that record before
      // sealing the transcript, otherwise reload can disagree with the
      // returned outcome — but only a chance: that call is not aborted here,
      // so waiting for it in full would leave Stop, or the vendor's own
      // completion, blocked on however long a hung acknowledgement takes.
      const attempts = live
        ? [...live.steerAttempts.values()].map((attempt) => attempt.promise)
        : [];
      const grace = delay(steerTerminationGraceMs);
      void Promise.race([Promise.allSettled(attempts), grace.promise]).then(() => {
        grace.cancel();
        // Recorded `accepted` before it was sent, and nobody confirmed it.
        for (const [clientMessageId, text] of live?.unansweredSteers ?? []) {
          transcript.resolveSteerDeliveryUnknown(clientMessageId);
          live?.observer?.onSteer?.({ clientMessageId, text, status: 'delivery-unknown' });
        }
        live?.unansweredSteers.clear();
        // Whatever the race waited for, no vendor event the durable transcript
        // already holds may stay unreported — including one a steer that
        // never got the chance to resolve was holding back.
        flushDeferredEvents(live);
        transcript.finalize(reason, now());
        settled.resolve(reason);
      });
    }

    /**
     * Terminal states the hub declared while the vendor was still talking.
     *
     * Every other terminal reason either came from the vendor saying it was done
     * or arrived with the session already closed. These two are the hub's own
     * verdict on a turn nobody told the vendor to stop, so without this the
     * vendor keeps acting after the transcript says it ended, and the runtime
     * refuses the next send because the session still has an active turn.
     */
    function cancelVendorAfter(reason: ExternalTurnTerminalReason): void {
      if (reason !== 'limit-exceeded' && reason !== 'sequence-gap') return;
      cancelQuietly(handle, external.nativeTurnId);
    }

    /**
     * Approvals the vendor asked for before its own turn id reached the hub.
     *
     * The runtime publishes events as the adapter produces them, and the reply
     * to `external-agent.turn` is an ordinary response on the same socket, so an
     * eager vendor can ask a question before the hub knows what to address the
     * answer to. Holding those until the id arrives is what keeps such a turn
     * from blocking on a card nobody is allowed to answer.
     */
    const deferredApprovals: ExternalApprovalRequest[] = [];

    function bindApproval(request: ExternalApprovalRequest): void {
      const nativeTurnId = external.nativeTurnId;
      if (!nativeTurnId) {
        deferredApprovals.push(request);
        return;
      }
      approvals.register({
        binding: {
          userId: input.userId,
          chatId: input.chatId,
          sessionId: handle.sessionId,
          nativeTurnId,
          requestId: request.requestId,
        },
        request,
        forward: (optionId) =>
          handle.respond({ nativeTurnId, requestId: request.requestId, optionId }),
      });
    }

    /**
     * Applies one event the hub recognizes: transcript, live report, side effects, and the turn's
     * end when the event is terminal. The hub's own synthesized events take the same path, so a
     * turn it ends reads the same live and on reload.
     */
    function applyVendorEvent(event: ExternalAgentEvent, sequence: number): void {
      const application = transcript.apply(event, { sequence, at: now() });
      // `session_started` carries the vendor's own resumable session handle,
      // which is server-owned for the same reason the transcript omits it: a
      // client rendering the turn must see the hub-minted id `onSession`
      // reports and nothing that could address the vendor directly.
      if (event.type !== 'session_started') {
        const live = liveTurns.get(input.chatId);
        const emit = () => input.observer?.onEvent?.(event);
        // A pending steer's durable record already sits ahead of this event
        // in `transcript.parts`. Reporting the event now, before that steer
        // has been reported, would let a live listener see them in the
        // opposite order — held back until `steer` (or the terminal path's
        // grace fallback) flushes it, so live and reload always agree.
        if (live?.transcript === transcript && live.pendingSteerIds.size > 0) {
          live.deferredEvents.push(emit);
        } else {
          emit();
        }
      }

      if (event.type === 'account_limits') {
        // Discardable vendor state: a cache write must never disturb the turn.
        cacheExternalAccountLimitsBestEffort(
          {
            userId: input.userId,
            environmentId: context.chat.environmentId,
            targetId,
            // Filed as "no account identity" when the account check failed, where the client looks.
            vendorAccountFingerprint:
              input.vendorAccountFingerprint === UNVERIFIED_VENDOR_ACCOUNT
                ? null
                : (input.vendorAccountFingerprint ?? null),
          },
          event.limits,
          { sessionId: handle.sessionId }
        );
      }

      if (event.type === 'error' && turnErrorRemedyFor(targetId, event.error)?.kind === 'sign-in') {
        notifyDiscoveryStale({
          userId: input.userId,
          environmentId: context.chat.environmentId,
          targetId,
        });
      }

      if (event.type === 'commands_available') {
        // Last-known, not this chat's: a reload before this chat's own first
        // turn re-announces its catalog reads whatever a turn against this
        // (user, environment, target) wrote most recently, even one from a
        // different chat.
        commandCatalog.write(
          { userId: input.userId, environmentId: context.chat.environmentId, targetId },
          event.commands
        );
      }

      if (application.approvalRequested) {
        bindApproval(application.approvalRequested);
        setTurnWait(input.chatId, application.approvalRequested.requestId, true);
      }
      // The vendor's own end of a request: answered, expired or withdrawn.
      if (event.type === 'approval_resolved') setTurnWait(input.chatId, event.requestId, false);

      void writer.write({ force: application.durable });
      if (application.terminal) {
        terminate(application.terminal);
        cancelVendorAfter(application.terminal);
      }
    }

    /** Highest envelope sequence this consumer has seen, so a synthesized event continues it. */
    let lastSequence = 0;

    /**
     * One run of silence the hub is watching after an event it could not read. A new unrecognized
     * event replaces it; a recognized event, a terminal state or a new session handle ends it.
     */
    interface UnrecognizedEventEpisode {
      readonly type: string | undefined;
      readonly since: number;
      readonly watchedHandle: ExternalSessionHandle;
      timer?: ReturnType<typeof setTimeout>;
      settle?: { readonly cancel: () => void };
    }
    let unrecognizedEpisode: UnrecognizedEventEpisode | undefined;

    function disarmUnrecognizedEventWatchdog(): void {
      const episode = unrecognizedEpisode;
      unrecognizedEpisode = undefined;
      if (!episode) return;
      clearTimeout(episode.timer);
      episode.settle?.cancel();
    }

    function isCurrentEpisode(episode: UnrecognizedEventEpisode): boolean {
      return !terminalReason && unrecognizedEpisode === episode && episode.watchedHandle === handle;
    }

    /**
     * Starts watching for the end of a turn whose last event the hub could not read.
     *
     * A runtime newer than the hub can end a turn with an event type this hub's schema does not
     * know. Dropping it is right for progress (#964), but a dropped ending leaves nothing to
     * finalize the turn, and the session is reused across turns so no teardown will either.
     * Silence alone cannot say which it was: a vendor mid-tool sends nothing, and no heartbeat
     * exists. So after a quiet window the hub asks the runtime whether the session still has a
     * turn running, and ends the turn only when the answer is `idle` (see
     * {@link checkUnrecognizedEpisode}). Every unrecognized event restarts the watch and every
     * recognized one ends it, so a vendor that carries on is never asked about.
     */
    function armUnrecognizedEventWatchdog(type: string | undefined): void {
      if (terminalReason) return;
      disarmUnrecognizedEventWatchdog();
      const episode: UnrecognizedEventEpisode = { type, since: now(), watchedHandle: handle };
      unrecognizedEpisode = episode;
      scheduleEpisodeCheck(episode, 0);
    }

    /** The wait doubles per recheck, up to the policy's ceiling. */
    function scheduleEpisodeCheck(episode: UnrecognizedEventEpisode, attempt: number): void {
      const wait = Math.min(
        unrecognizedEventPolicy.quietMs * 2 ** attempt,
        unrecognizedEventPolicy.maxRecheckMs
      );
      episode.timer = setTimeout(() => {
        void checkUnrecognizedEpisode(episode, attempt);
      }, wait);
    }

    async function checkUnrecognizedEpisode(
      episode: UnrecognizedEventEpisode,
      attempt: number
    ): Promise<void> {
      if (!isCurrentEpisode(episode)) return;
      // The runtime's own approval timeout ends a question nobody answers, and the answer or the
      // lapse arrives as an event. A turn waiting on a person is quiet by design.
      if (transcript.pendingApprovalIds().length > 0) {
        scheduleEpisodeCheck(episode, attempt + 1);
        return;
      }
      if (now() - episode.since >= unrecognizedEventPolicy.lastResortMs) {
        logger.warn('unrecognized_event_last_resort', {
          sessionId: handle.sessionId,
          type: episode.type,
          lastResortMs: unrecognizedEventPolicy.lastResortMs,
        });
        endTurnAfterUnrecognizedEvent(episode, { cancelVendor: true });
        return;
      }

      let state: ExternalRuntimeSessionState;
      try {
        state = await episode.watchedHandle.runtimeState({
          timeoutMs: unrecognizedEventPolicy.healthDeadlineMs,
        });
      } catch (error) {
        // Not knowing is not a reason to end a turn that may be healthy.
        logger.warn('unrecognized_event_state_unavailable', {
          sessionId: episode.watchedHandle.sessionId,
          error: String(error),
        });
        if (isCurrentEpisode(episode)) scheduleEpisodeCheck(episode, attempt + 1);
        return;
      }
      if (!isCurrentEpisode(episode)) return;
      if (state !== 'idle') {
        // `running` is a vendor at work. `closing`, a row cut by the report's cap and a state this
        // hub has no word for prove nothing; a closing session reports its own teardown.
        scheduleEpisodeCheck(episode, attempt + 1);
        return;
      }

      // The runtime may mark the session idle just before its terminal event reaches the hub.
      const settle = delay(unrecognizedEventPolicy.settleMs);
      episode.settle = settle;
      await settle.promise;
      if (!isCurrentEpisode(episode)) return;
      // The runtime says nothing is running, so there is nothing for the vendor to cancel.
      endTurnAfterUnrecognizedEvent(episode, { cancelVendor: false });
    }

    /**
     * Ends the turn as a vendor error naming the unreadable event, through the same path as a
     * vendor event, so the stored transcript, the live stream and the terminal reason agree.
     */
    function endTurnAfterUnrecognizedEvent(
      episode: UnrecognizedEventEpisode,
      options: { readonly cancelVendor: boolean }
    ): void {
      unrecognizedEpisode = undefined;
      logger.warn('unrecognized_event_ended_turn', {
        sessionId: handle.sessionId,
        type: episode.type,
      });
      applyVendorEvent(
        {
          type: 'error',
          error: {
            code: UNRECOGNIZED_EVENT_ERROR_CODE,
            message: `The agent sent an event of type "${episode.type ?? 'unknown'}" that this version of MangoStudio does not recognize, and the turn stopped reporting, so it was ended.`,
          },
        },
        lastSequence
      );
      if (!options.cancelVendor) return;
      cancelQuietly(handle, external.nativeTurnId);
    }

    /**
     * Ends the turn on an event the runtime marked terminal but this hub's schema does not know.
     *
     * The outcome is unknown, so it is recorded as a vendor error naming the kind, through the same
     * path as every other ending. Nothing is cancelled: the runtime said the turn is over. The
     * vendor's payload stays dropped; the kind is logged for diagnostics. A turn ends once, so this
     * logs once per turn.
     */
    function endTurnOnUnrecognizedTerminalEvent(type: string | undefined): void {
      disarmUnrecognizedEventWatchdog();
      logger.warn('unrecognized_terminal_event_ended_turn', {
        sessionId: handle.sessionId,
        type,
      });
      applyVendorEvent(
        {
          type: 'error',
          error: {
            code: UNRECOGNIZED_TERMINAL_EVENT_ERROR_CODE,
            message: `The agent ended the turn with an event of type "${type ?? 'unknown'}" that this version of MangoStudio does not recognize, so how it ended is unknown.`,
          },
        },
        lastSequence
      );
    }

    const consumer: ExternalSessionConsumer = {
      onEnvelope(envelope, verdict) {
        if (terminalReason) return;
        switch (verdict.kind) {
          case 'duplicate':
            // A redelivery is a no-op, not an error.
            return;
          case 'gap':
            logger.warn('sequence_gap', {
              sessionId: handle.sessionId,
              expected: verdict.expected,
              received: verdict.received,
            });
            terminate('sequence-gap');
            cancelVendorAfter('sequence-gap');
            return;
          case 'after-terminal': {
            const type = readEventType(envelope.event);
            // The vendor's `cancelled` and `completed` after a turn the hub ended itself are the
            // ordinary tail; anything else is an event the sealed transcript never saw.
            const report = isExpectedTailOfEndedTurn(type) ? logger.debug : logger.warn;
            report('event_after_terminal', {
              sessionId: handle.sessionId,
              nativeTurnId: verdict.nativeTurnId,
              type,
            });
            return;
          }
          case 'foreign-turn':
            logger.warn('event_for_foreign_turn', {
              sessionId: handle.sessionId,
              nativeTurnId: verdict.nativeTurnId ?? null,
            });
            return;
          case 'apply':
            break;
        }

        // The sequencer only ever checked addressing, so an envelope can reach
        // here with an `event` this hub's copy of `ExternalAgentEventSchema`
        // does not recognize — a runtime newer than the hub. `transcript.apply`
        // switches on `event.type` exhaustively and has no `default`: an
        // unrecognized member would fall off the end and hand the caller
        // `undefined` where an `ExternalTranscriptApplication` is expected.
        // Inertness is decided here, at the one call site that would otherwise
        // break, not by refusing the envelope earlier — its sequence is already
        // spent, and that is the fix.
        lastSequence = envelope.sequence;
        if (!Value.Check(ExternalAgentEventSchema, envelope.event)) {
          const type = readEventType(envelope.event);
          // The runtime marked it as the turn's ending, so no wait is needed (#2537). Only an event
          // this hub cannot read gets here: a known kind keeps its own terminal handling, whatever
          // the marker says.
          if (envelope.terminal === true) {
            endTurnOnUnrecognizedTerminalEvent(type);
            return;
          }
          logger.warn('unrecognized_event_type', { sessionId: handle.sessionId, type });
          // Inert is right for progress and wrong for an ending: if this was the terminal event,
          // nothing else will ever finalize the turn. The hub cannot tell which it was, so it
          // waits to see whether the vendor keeps talking (#988).
          armUnrecognizedEventWatchdog(type);
          return;
        }

        // Any event the hub understands shows the vendor is still working.
        disarmUnrecognizedEventWatchdog();
        applyVendorEvent(envelope.event, envelope.sequence);
      },

      onTeardown(reason) {
        if (submitting && reason === 'runtime-disconnected') return;
        terminate(reason);
      },
    };
    let unsubscribe = handle.subscribe(consumer);
    const releaseHold = sessions.holdChat(
      {
        chatId: input.chatId,
        userId: input.userId,
        environmentId: context.chat.environmentId,
        targetId,
        credentialHomeFingerprint: input.credentialHomeFingerprint,
      },
      (reason) => terminate(reason)
    );

    /** The runtime said the stored conversation cannot take further turns, so the next open is new. */
    let replacedAsNonresumable = false;

    /** Errors that came out of {@link reacquire}, so `failStart` can tell a reopen from a turn call. */
    const reopenFailures = new WeakSet<object>();

    async function reacquire(): Promise<ExternalSessionHandle> {
      const next = await sessions
        .ensureSession({
          ...sessionInputFor(input, context.chat.environmentId, targetId),
          existingConnectionOnly: true,
          // A stop during a slow reconnect must not open a vendor session for the ended turn.
          signal: stop.signal,
        })
        .catch((error: unknown) => {
          if (typeof error === 'object' && error !== null) reopenFailures.add(error);
          throw error;
        });
      // A stop that landed during the open must not re-point a turn that ended.
      if (stop.signal.aborted) return next;
      if (next === handle || next.sessionId === handle.sessionId) return next;
      // The agent would not run further turns on the stored conversation, so the session that
      // runs this one started a new conversation, whatever its own open reported.
      const reported = next.takeConversationReset();
      conversationReset = replacedAsNonresumable ? 'nonresumable' : (reported ?? conversationReset);
      if (conversationReset) transcript.markConversationReset(conversationReset);
      unsubscribe();
      // An episode watches the session it saw the event on; the replacement starts with none.
      disarmUnrecognizedEventWatchdog();
      handle = next;
      unsubscribe = handle.subscribe(consumer);
      external.sessionId = handle.sessionId;
      transcript.rebindSession(handle.sessionId);
      const live = liveTurns.get(input.chatId);
      if (live?.transcript === transcript) {
        live.handle = handle;
        live.sessionId = handle.sessionId;
      }
      // The first announcement named the session that has since been replaced. Naming the one that
      // runs the turn keeps the live view and a reload on the same session and the same notice.
      announceSession(input.observer, handle, conversationReset);
      return handle;
    }

    const releaseActiveTurn = registerActiveTurn(assistantMessageId, {
      userId: input.userId,
      chatId: input.chatId,
      external,
      abort: (reasonCode) => {
        const reason = terminalReasonForAbort(reasonCode);
        // The turn ends now even if the vendor is slow to acknowledge: the user
        // pressed stop, and a cancel the vendor never answers must not leave the
        // transcript running.
        terminate(reason);
        cancelQuietly(handle, external.nativeTurnId);
      },
    });

    try {
      await persistTextTurnStart(
        {
          userId: input.userId,
          admittedRunnerKind: input.admittedChat?.runner.kind,
          userMessageId,
          assistantMessageId,
          chatId: input.chatId,
          displayPrompt: input.prompt,
          ...(input.attachmentIds ? { attachmentIds: [...input.attachmentIds] } : {}),
          timestamp: startedAt,
          interactionMode: EXTERNAL_INTERACTION_MODE,
          // The vendor's model when it named one, otherwise the vendor itself.
          // There is no MangoStudio model behind an external turn to report.
          modelName: input.configuration.model ?? targetId,
          assistantParts: transcript.parts,
        },
        db
      );
      input.observer?.onTurnPrepared?.({ userMessageId, assistantMessageId });

      const bindAccepted = (nativeTurnId: string): void => {
        submitting = false;
        releaseHold();
        external.nativeTurnId = nativeTurnId;
        transcript.bindNativeTurn(nativeTurnId);
        handle.beginTurn(nativeTurnId);
        for (const request of deferredApprovals.splice(0)) bindApproval(request);
        // The connection may have dropped while the reply was in flight; that
        // teardown was deferred to the submission and is now the turn's.
        if (!handle.isLive()) terminate('runtime-disconnected');
      };
      /**
       * Stores the error a start ended with and sends the same one to the live stream, so a reload
       * shows what the person watched.
       */
      const recordStartError = (
        stored: ExternalAgentError,
        refusal?: OpenRefusalPresentation
      ): void => {
        transcript.recordError(stored, refusal);
        input.observer?.onEvent?.({ type: 'error', error: stored }, refusal);
      };
      const failStart = (error: unknown, code: string): void => {
        // A reopen after a dropped connection can find what a first open finds: the agent signed
        // out, gone, outdated or denied. Present it as the first open does, and tell the cache.
        const refusal = openRefusalFor(targetId, error);
        // A refused reopen stores the runtime's own kind, which the person can quote to support;
        // the hub's label for where the start failed is the fallback, and what every other start
        // failure (the turn call itself) stores.
        const stored = vendorErrorFrom(
          error,
          reopenFailures.has(error as object) ? (openFailureCodeFor(error) ?? code) : code
        );
        recordStartError(stored, refusal);
        if (refusal) {
          notifyDiscoveryStale({
            userId: input.userId,
            environmentId: context.chat.environmentId,
            targetId,
          });
        }
        const reason = terminalReasonForCallFailure(error);
        terminate(reason);
        // The runtime no longer has this session, but the manager still caches
        // its handle and its continuation row. Left there, every later send is
        // handed the same dead session instead of opening a usable one. The
        // reap is not awaited — it drops the record synchronously, and only the
        // vendor's close call is slow.
        if (reason === 'session-lost') {
          void sessions.reapChat(input.chatId, reason).catch((reapError: unknown) => {
            logger.warn('reap_failed', {
              sessionId: handle.sessionId,
              error: String(reapError),
            });
          });
        }
      };

      // Not awaited: stop must not wait out an in-flight admission deadline.
      const submission = submitExternalTurn({
        db,
        messageId: assistantMessageId,
        chatId: input.chatId,
        userId: input.userId,
        environmentId: context.chat.environmentId,
        ...(input.review
          ? { review: { clientMessageId: userMessageId, target: input.review.target } }
          : {
              turn: {
                clientMessageId: userMessageId,
                input: input.prompt,
                configuration: input.configuration,
                ...(input.attachments?.length ? { attachments: input.attachments } : {}),
              },
            }),
        handle,
        reacquire,
        isTerminalConnectFailure: (error) =>
          isTerminalConnectFailure(error, {
            userId: input.userId,
            environmentId: context.chat.environmentId,
          }),
        signal: stop.signal,
        policy: DEFAULT_RETRY_POLICY,
        now,
        newId,
        random,
        sleep,
        onDispatchPending: (pending) => {
          dispatchPending = pending;
        },
        onSessionRetired: (state) => {
          if (state === 'nonresumable') replacedAsNonresumable = true;
        },
        onWaiting: (cause) => {
          // A turn that already ended has nothing to wait for; the terminal path settled the record.
          if (terminalReason) return;
          transcript.markWaiting(cause);
          // Durable like the stream chunk, so a reload mid-wait says what the stream said.
          void writer.write({ force: true });
          input.observer?.onWaiting?.(cause);
        },
        onLateAcceptance: cancelQuietly,
      });
      dependencies.observeSubmission?.(assistantMessageId, submission);
      submission.then(
        (outcome) => applySubmission(outcome),
        (error: unknown) => {
          // An unexpected fault in the loop itself — a database error on a
          // state write. The turn cannot be left spinning.
          logger.warn('submission_failed', {
            messageId: assistantMessageId,
            error: String(error),
          });
          if (!terminalReason) failStart(error, input.review ? 'review-start' : 'turn-start');
        }
      );

      function applySubmission(outcome: SubmissionOutcome): void {
        if (terminalReason) return;
        switch (outcome.kind) {
          case 'accepted':
            bindAccepted(outcome.nativeTurnId);
            return;
          case 'unresolved':
            // A local lost reply has no error part; preserve a committed
            // review error alongside its localized uncertainty notice.
            if (input.review && outcome.error)
              recordStartError(vendorErrorFrom(outcome.error, 'review-start'));
            terminate('acceptance-unknown');
            return;
          case 'receipt-failed':
            recordStartError(
              vendorErrorFrom(outcome.error, input.review ? 'review-receipt' : 'turn-receipt')
            );
            terminate('vendor-error');
            return;
          case 'refused':
            // A review is not resubmitted, and while it was submitting the
            // session's teardown was deferred to it: a request the closed
            // connection never sent is that disconnect, not a vendor answer.
            // No English error part: the localized terminal notice says it.
            if (input.review && isRequestNotSent(outcome.error)) {
              terminate('runtime-disconnected');
              return;
            }
            failStart(outcome.error, input.review ? 'review-start' : 'turn-start');
            return;
          case 'stopped':
            return;
        }
      }

      const reason = await settled.promise;
      return await finish({
        input,
        db,
        handle,
        transcript,
        writer,
        userMessageId,
        assistantMessageId,
        reason,
        nativeTurnId: external.nativeTurnId,
        startedAt,
      });
    } finally {
      stop.abort();
      releaseHold();
      unsubscribe();
      releaseActiveTurn();
      // The agent changes files with its own tools, which the hub does not see one by one.
      publishGitTurnCompletionInvalidation({
        userId: input.userId,
        chatId: input.chatId,
        environmentId: context.chat.environmentId,
      });
      if (liveTurns.get(input.chatId)?.transcript === transcript) liveTurns.delete(input.chatId);
    }
  }

  async function finish(context: {
    readonly input: StartExternalTurnInput;
    readonly db: Kysely<Database>;
    readonly handle: ExternalSessionHandle;
    readonly transcript: ExternalTurnTranscript;
    readonly writer: ExternalTranscriptWriter;
    readonly userMessageId: string;
    readonly assistantMessageId: string;
    readonly reason: ExternalTurnTerminalReason;
    readonly nativeTurnId: string | undefined;
    readonly startedAt: number;
  }): Promise<ExternalTurnResult> {
    const { db, handle, transcript, input, reason, nativeTurnId } = context;
    const at = now();

    // Before the message settles, so a settled turn always has its effect on the stored
    // conversation recorded: a hub that dies in between is covered by the boot sweep.
    await recordEndOnConversation(
      handle,
      reason,
      transcript.turnPart.error?.code,
      nativeTurnId !== undefined
    );

    // The transcript settled its own unanswered approvals when it ended the turn; this closes the
    // registry to late answers.
    if (nativeTurnId) {
      handle.endTurn(nativeTurnId);
      approvals.resolvePending(
        input.chatId,
        nativeTurnId,
        unansweredApprovalSourceForTerminal(reason),
        at
      );
    }

    await context.writer.flush();
    // A delta that lands after this must not arm a timer to write over the final row.
    context.writer.close();
    const finalized = await finalizeCheckpointedAiResponse(
      {
        id: context.assistantMessageId,
        userId: input.userId,
        chatId: input.chatId,
        text: transcript.text,
        parts: transcript.parts,
        generationTime: `${((at - context.startedAt) / 1000).toFixed(1)}s`,
        // Mirrors the placeholder: a chat listing must not show a MangoStudio
        // model for a turn MangoStudio did not run.
        modelName: input.configuration.model ?? handle.targetId,
      },
      db
    );
    if (!finalized) {
      logger.warn('already_finalized', { messageId: context.assistantMessageId });
    }
    // Best effort: the message row above is the turn's own terminal record,
    // and a receipt this leaves open is sealed by the boot sweep's receipt
    // pass, which visits attempts whose message is no longer generating.
    await sealAttemptsForMessage(context.assistantMessageId, reason, at, db).catch(
      (error: unknown) => {
        logger.warn('attempt_seal_failed', {
          messageId: context.assistantMessageId,
          error: String(error),
        });
      }
    );
    // Only the timestamp: an external turn has no MangoStudio agent profile, so
    // nothing that derives one from a completed turn applies to it.
    await updateChatAfterTurn(input.chatId, input.userId, at, db, {
      bestEffort: Boolean(input.admittedChat),
    });
    // Every terminal reason reaches here; only the one that produced work is
    // worth a feed row. A cancelled or errored turn is already visible in the
    // chat it happened in, and its `updatedAt` still moved — the sidebar's
    // signal comes from `updateChatAfterTurn`, just not a row to explain it.
    if (reason === 'completed') {
      void recordTurnCompletedActivity(input.userId, input.chatId, db);
    }

    input.observer?.onTerminal?.(reason, transcript.turnPart.error);

    return {
      userMessageId: context.userMessageId,
      assistantMessageId: context.assistantMessageId,
      sessionId: handle.sessionId,
      ...(nativeTurnId ? { nativeTurnId } : {}),
      reason,
      ...(transcript.usage ? { usage: transcript.usage } : {}),
      ...(transcript.turnPart.error ? { error: transcript.turnPart.error } : {}),
    };
  }

  /**
   * Records what the end of a turn means for the chat's stored conversation.
   *
   * A turn that may have killed the vendor's child marks the conversation unsafe to resume, for a
   * harness that would carry on the killed turn; a turn that completed on the same session
   * clears the mark, because the SDK refuses turns on a session it killed. A turn the vendor never
   * accepted ran nothing, so its failure is not a reason to mark. The handle keeps a mark the
   * store refuses and acts on it at the next open.
   */
  async function recordEndOnConversation(
    handle: ExternalSessionHandle,
    reason: ExternalTurnTerminalReason,
    errorCode: string | undefined,
    turnAccepted: boolean
  ): Promise<void> {
    if (endLeavesConversationUnresumable(handle.targetId, reason, errorCode, turnAccepted)) {
      await handle.setConversationUnresumable(true);
    } else if (reason === 'completed') {
      await handle.setConversationUnresumable(false);
    }
  }

  /** Whether `live` is no longer the turn that may still be steered for `chatId`. */
  function hasEnded(live: LiveExternalTurn, chatId: string): boolean {
    return live.terminating || live.transcript.terminated || liveTurns.get(chatId) !== live;
  }

  const instance: ExternalTurnController = {
    start,
    async answerApproval(input) {
      // The registry's five-way binding is only as strong as the values the
      // caller passes, and a client cannot pass the two that matter: the session
      // id and the vendor's turn id are server-owned and deliberately never
      // cross the wire. Reading them off the chat's *live* turn is what supplies
      // them — so an answer can only ever reach the turn running right now, and
      // a card left over from an earlier turn cannot match a later one that
      // happened to reuse its request id.
      const live = liveTurns.get(input.chatId);
      const result = await approvals.answer({
        ...input,
        ...(live ? { sessionId: live.sessionId } : {}),
        ...(live?.external.nativeTurnId ? { nativeTurnId: live.external.nativeTurnId } : {}),
      });
      if (result.status !== 'accepted') return result;
      setTurnWait(input.chatId, input.requestId, false);
      // The vendor's `approval_resolved` echo is optional, and a turn that ends
      // without one would leave the card pending for `finish` to seal as
      // expired — a durable record contradicting the authorization that was
      // actually sent. Applying it here is idempotent: a later echo for the
      // same request finds the decision already recorded and changes nothing.
      if (!live) return result;
      live.transcript.resolveApproval(input.requestId, {
        optionId: result.optionId,
        source: 'user',
        at: now(),
      });
      void live.writer.write({ force: true });
      return result;
    },
    async steer(input) {
      const live = liveTurns.get(input.chatId);
      if (!live || live.terminating || live.transcript.terminated || live.userId !== input.userId) {
        return { accepted: false, reasonCode: 'turn-already-completed', recorded: false };
      }
      // Before any durable record: a steer that cannot be delivered must not
      // leave "you, mid-turn" in a transcript nobody steered.
      if (live.review) {
        return { accepted: false, reasonCode: 'turn-not-steerable', recorded: false };
      }

      const existing = live.steerAttempts.get(input.clientMessageId);
      if (existing) {
        // Same id, different text: not the lost-acknowledgement retry this
        // cache exists for, but a composer edit reusing a stale id. Answering
        // from the earlier attempt's outcome would silently discard the edit.
        if (existing.text !== input.text) {
          return { accepted: false, reasonCode: 'id-reused', recorded: false };
        }
        return await existing.promise;
      }

      const attempt = (async (): Promise<ExternalSteerResponse> => {
        // Marks every vendor event applied from here until this steer is
        // reported as durably-after it, so `onEnvelope` holds them back
        // instead of notifying a live listener out of the durable order.
        live.pendingSteerIds.add(input.clientMessageId);
        let isStored = false;
        try {
          // Durable *and awaited* before any vendor call is attempted: a write
          // still queued when the process died would be exactly the acknowledgement
          // loss this exists to prevent. Every rejection below corrects this same
          // record in place rather than leaving it silently absent.
          const recorded = live.transcript.recordSteerAttempt(
            { clientMessageId: input.clientMessageId, text: input.text },
            now()
          );
          // On failure the steer never reached the runtime and never will: a
          // same-id retry reuses this rejected attempt. Left `accepted`, a
          // later checkpoint or the finalization would persist a delivery that
          // did not happen, and the correction must land before any write
          // queued behind this one snapshots the transcript. The caller still
          // sees the original failure. `turn-not-steerable` is the closest
          // closed reason that stays true: the turn may well still be running,
          // so `turn-already-completed` would tell the user it had finished.
          await live.writer.writeRequired(() =>
            live.transcript.resolveSteerRejected(input.clientMessageId, 'turn-not-steerable')
          );
          isStored = true;
          // The entry guard held when the write started, not when it resolved:
          // a cancel or any other terminal path can land while it was awaited.
          // The correction is in-memory only — the turn's final write is still
          // to come and carries it.
          if (recorded.terminal || hasEnded(live, input.chatId)) {
            live.transcript.resolveSteerRejected(input.clientMessageId, 'turn-already-completed');
            live.observer?.onSteer?.({
              clientMessageId: input.clientMessageId,
              text: input.text,
              status: 'rejected',
              reasonCode: 'turn-already-completed',
            });
            if (recorded.terminal) {
              // This steer is what pushed the transcript past its byte or event
              // budget. Its text is durably kept, matching how `apply` treats
              // the vendor event that does the same, but no vendor call follows
              // it: the turn is over, the same as any other budget breach.
              live.terminate(recorded.terminal);
              live.cancelVendorAfter(recorded.terminal);
            }
            return { accepted: false, reasonCode: 'turn-already-completed', recorded: true };
          }

          live.unansweredSteers.set(input.clientMessageId, input.text);
          const outcome = await resolveSteerOutcome(live, input);
          // The turn ended first and recorded this steer as unknown. A late answer
          // must not tell the caller something else than the transcript says.
          if (!live.unansweredSteers.delete(input.clientMessageId)) {
            return { accepted: false, deliveryUnknown: true };
          }
          if ('deliveryUnknown' in outcome) {
            live.transcript.resolveSteerDeliveryUnknown(input.clientMessageId);
            // Best effort, unlike the rejection below: the answer is already
            // decided, and a database error here must not turn it back into a
            // thrown failure that a same-id retry would replay as a 5xx. The
            // turn's own final write carries the correction either way.
            await live.writer.write({ force: true });
            live.observer?.onSteer?.({
              clientMessageId: input.clientMessageId,
              text: input.text,
              status: 'delivery-unknown',
            });
            return outcome;
          }
          if (!outcome.accepted) {
            live.transcript.resolveSteerRejected(input.clientMessageId, outcome.reasonCode);
            await live.writer.writeRequired();
          }
          live.observer?.onSteer?.({
            clientMessageId: input.clientMessageId,
            text: input.text,
            status: outcome.accepted ? 'accepted' : 'rejected',
            ...(outcome.accepted ? {} : { reasonCode: outcome.reasonCode }),
          });
          return outcome.accepted ? outcome : { ...outcome, recorded: true };
        } finally {
          live.pendingSteerIds.delete(input.clientMessageId);
          if (live.pendingSteerIds.size === 0) flushDeferredEvents(live);
          // A page that does not stream this turn reads the text from the transcript.
          if (isStored) publishChatListInvalidation(input.userId);
        }
      })();
      // Cached before it settles, and never deleted: a concurrent repeat
      // shares this promise, and one whose delivery is unknown (or that throws
      // before dispatch) stays cached too, so a retry reuses this same attempt
      // instead of recording and dispatching a second one.
      live.steerAttempts.set(input.clientMessageId, { text: input.text, promise: attempt });
      return await attempt;
    },
  };
  return instance;
}

/**
 * The two reasons only the vendor call can decide, plus the two the hub
 * already knows the answer to without making one.
 *
 * `not-supported` and a missing native turn id are checked first because
 * neither needs the runtime asked: a session whose capabilities never claimed
 * steering, or a turn the vendor has not named yet, cannot be steered no
 * matter what the call would say.
 */
async function resolveSteerOutcome(
  live: { readonly handle: ExternalSessionHandle; readonly external: ActiveExternalTurn },
  input: { readonly clientMessageId: string; readonly text: string }
): Promise<ExternalAgentSteerResult | ExternalSteerDeliveryUnknownResult> {
  if (!live.handle.capabilities.steering) return { accepted: false, reasonCode: 'not-supported' };
  const nativeTurnId = live.external.nativeTurnId;
  if (!nativeTurnId) return { accepted: false, reasonCode: 'turn-already-completed' };
  try {
    return await live.handle.steer({
      nativeTurnId,
      clientMessageId: input.clientMessageId,
      text: input.text,
    });
  } catch (error) {
    // Mirrors `terminalReasonForCallFailure`: an argument the runtime rejects
    // is the session it no longer has, because the session id is the only
    // argument the hub itself chose.
    if (error instanceof Error && error.name === 'ToolArgumentError') {
      return { accepted: false, reasonCode: 'session-lost' };
    }
    // The request provably never reached a vendor, so this is a refusal like
    // any other: it settles through the caller's rejection path and the id's
    // outcome is final.
    if (classifySubmissionFailure(error) === 'not-submitted') {
      // The closest closed reason that stays true: the turn may well still be
      // running, so `turn-already-completed` would say it had finished, and
      // `session-lost` would claim a loss the hub cannot prove.
      return { accepted: false, reasonCode: 'turn-not-steerable' };
    }
    // Any other failure (the hub's deadline, a connection closed under the
    // call, an error the runtime answered) cannot say whether the vendor took
    // the steer. It is neither accepted nor rejected, so it is reported as its
    // own outcome and the caller records it; the cause stays in the log.
    logger.warn('steer_delivery_unknown', {
      sessionId: live.handle.sessionId,
      clientMessageId: input.clientMessageId,
      error: String(error),
    });
    return { accepted: false, deliveryUnknown: true };
  }
}

/**
 * The hub's controller. One per process, because the live-turn map and the
 * approval registry it delegates to are process state: an answer posted to the
 * respond route has to reach the same instance that is streaming the turn.
 */
export const externalTurnController = createExternalTurnController();
