/**
 * The one place a neutral external event becomes an SSE chunk.
 *
 * It lives in shared rather than in the streaming route because two consumers
 * have to agree about it exactly: the hub, which produces the chunks, and the
 * frontend reducer, which rebuilds message parts from them. The durable record
 * is built by the hub's transcript from the *same* neutral events, so any
 * difference between this mapping and that one shows up as a live render that
 * changes the moment the page is reloaded — the classic defect in a feature that
 * streams and persists the same thing twice.
 *
 * Keeping the function here lets one test drive both paths from a single event
 * sequence and compare the results, rather than trusting two switch statements
 * written weeks apart.
 *
 * Browser-safe: no Node builtins, directly or transitively.
 */

import type {
  ExternalAgentEvent,
  ExternalAgentRemedy,
  ExternalAgentTargetId,
  ExternalAgentUnavailableReason,
  ExternalConversationResetReason,
  ExternalSteerRejectionReason,
  ExternalTurnTerminalReason,
  ExternalTurnWaitCause,
} from '../external-agents/schemas';
import type { StreamChunk } from './schemas';

/**
 * Identity the hub resolved when the turn started and the vendor's own events
 * cannot carry.
 *
 * A turn is pinned to one vendor account for its whole life — that is what the
 * hub keys its own quota cache by — while the client's discovery cache is free
 * to notice a sign-out and a different account at any moment. Passing the
 * binding down with the events is what keeps the two from disagreeing.
 */
export interface ExternalTurnAccountBinding {
  /** `null` when the vendor has no account to fingerprint. */
  readonly vendorAccountFingerprint: string | null;
}

/** What the hub knows about a session once the runtime has opened one. */
export interface ExternalStreamSession {
  /** Hub-minted, not the vendor's own handle. */
  readonly sessionId: string;
  readonly targetId: ExternalAgentTargetId;
  readonly resumed: boolean;
  readonly fallbackReason?: string;
  /** Why the chat's earlier conversation did not carry into this session, when it did not. */
  readonly conversationReset?: ExternalConversationResetReason;
  /** The model the hub resolved, when it resolved one. */
  readonly model?: string;
}

/**
 * Announces how the turn ended, with the same value the durable record keeps.
 *
 * `done` says the stream is over; this says why. Without it a live view could
 * only ever show the vendor's own two outcomes, and reloading the page would
 * replace them with one of the hub's seven — a turn whose explanation changes
 * when the user refreshes.
 */
export function externalTurnCompletedChunk(reason: ExternalTurnTerminalReason): StreamChunk {
  return { type: 'external_turn_completed', reason, done: false };
}

/**
 * Announces that a turn the vendor has not received is waiting to be resubmitted, or, with no
 * cause, that it no longer is. Hub-originated: no vendor event describes it.
 *
 * @example
 * externalTurnWaitingChunk('runtime-busy'); // the turn is waiting
 * externalTurnWaitingChunk(undefined); // the wait is over
 */
export function externalTurnWaitingChunk(cause: ExternalTurnWaitCause | undefined): StreamChunk {
  return {
    type: 'external_turn_waiting',
    ...(cause !== undefined ? { cause } : {}),
    done: false,
  };
}

/** Announces the session a turn is running in, before any vendor output. */
export function externalSessionStartedChunk(session: ExternalStreamSession): StreamChunk {
  return {
    type: 'external_session_started',
    sessionId: session.sessionId,
    targetId: session.targetId,
    resumed: session.resumed,
    ...(session.fallbackReason !== undefined ? { fallbackReason: session.fallbackReason } : {}),
    ...(session.conversationReset !== undefined
      ? { conversationReset: session.conversationReset }
      : {}),
    ...(session.model !== undefined ? { model: session.model } : {}),
    done: false,
  };
}

/**
 * Announces the resolved outcome of a mid-turn steer, live.
 *
 * Hub-originated, like {@link externalSessionStartedChunk}: steering is the
 * user talking to the running turn, not something the vendor reported, so
 * there is no {@link ExternalAgentEvent} to project it from.
 */
export function externalSteerChunk(
  input:
    | {
        readonly clientMessageId: string;
        readonly text: string;
        readonly status: 'accepted' | 'delivery-unknown';
      }
    | {
        readonly clientMessageId: string;
        readonly text: string;
        readonly status: 'rejected';
        readonly reasonCode: ExternalSteerRejectionReason;
      }
): StreamChunk {
  if (input.status === 'rejected') {
    return {
      type: 'external_steer',
      clientMessageId: input.clientMessageId,
      text: input.text,
      status: 'rejected',
      reasonCode: input.reasonCode,
      done: false,
    };
  }
  return {
    type: 'external_steer',
    clientMessageId: input.clientMessageId,
    text: input.text,
    status: input.status,
    done: false,
  };
}

/**
 * Projects one neutral event onto the wire.
 *
 * `null` means the event has no chunk of its own, not that it was dropped:
 *
 * - `session_started` carries the vendor's resumable handle and is announced
 *   instead through {@link externalSessionStartedChunk} with the hub's id.
 * - `completed` is one of ten ways a turn ends, and the hub decides eight of
 *   them, so the terminal state is announced once through
 *   {@link externalTurnCompletedChunk} instead of twice with different
 *   vocabularies.
 * - `cancelled` is dropped for the same reason and not a different one: it is
 *   a *marker* the vendor stopped early, read by whoever decides the terminal
 *   reason, and the `completed` right behind it is what announces the end.
 */
export function externalAgentEventToStreamChunk(
  event: ExternalAgentEvent,
  binding?: ExternalTurnAccountBinding,
  /** What the hub offers beside an `error` event (see `externalRemedyForError`); ignored otherwise. */
  errorRemedy?: ExternalAgentRemedy,
  /** The unavailable reason the hub recorded beside that `error` event; ignored otherwise. */
  errorReason?: {
    readonly unavailableReason: ExternalAgentUnavailableReason;
    readonly requiredVersion?: string;
  }
): StreamChunk | null {
  switch (event.type) {
    case 'session_started':
    case 'cancelled':
    case 'completed':
      return null;

    case 'commands_available':
      return { type: 'external_commands', commands: [...event.commands], done: false };

    case 'text_delta':
      return { type: 'external_text', text: event.text, done: false };

    case 'reasoning_delta':
      return { type: 'external_reasoning', text: event.text, done: false };

    case 'reasoning_started':
      return { type: 'external_reasoning_started', done: false };

    case 'reasoning_ended':
      return { type: 'external_reasoning_ended', done: false };

    case 'activity_started':
      return {
        type: 'external_activity_started',
        callId: event.callId,
        name: event.activity.name,
        kind: event.activity.kind,
        title: event.activity.title,
        ...(event.activity.detail !== undefined ? { detail: event.activity.detail } : {}),
        ...(event.activity.truncated ? { truncated: true } : {}),
        done: false,
      };

    case 'activity_updated':
      return {
        type: 'external_activity_updated',
        callId: event.callId,
        update: event.update,
        done: false,
      };

    case 'activity_completed':
      return {
        type: 'external_activity_completed',
        callId: event.callId,
        status: event.result.status,
        ...(event.result.detail !== undefined ? { detail: event.result.detail } : {}),
        // Derived here rather than by the reducer so the flag comes from the
        // same rule the persisted part is built with.
        ...(event.result.status === 'failed' ? { isError: true } : {}),
        ...(event.result.truncated ? { truncated: true } : {}),
        done: false,
      };

    case 'approval_requested':
      return {
        type: 'external_approval_request',
        requestId: event.request.requestId,
        kind: event.request.kind,
        title: event.request.title,
        ...(event.request.detail !== undefined ? { detail: event.request.detail } : {}),
        options: [...event.request.options],
        expiresAtMs: event.request.expiresAtMs,
        ...(event.request.truncated ? { truncated: true } : {}),
        done: false,
      };

    case 'approval_resolved':
      return {
        type: 'external_approval_status',
        requestId: event.requestId,
        decision: event.decision,
        done: false,
      };

    case 'usage':
      return { type: 'external_usage', usage: event.usage, done: false };

    case 'thread_usage':
      return { type: 'external_thread_usage', usage: event.usage, done: false };

    case 'account_limits':
      return {
        type: 'external_account_limits',
        limits: event.limits,
        // Stamped from the turn, not read off the snapshot: the vendor names a
        // target and nothing else, and the account is the half of the identity
        // the client cannot safely re-derive.
        ...(binding?.vendorAccountFingerprint
          ? { vendorAccountFingerprint: binding.vendorAccountFingerprint }
          : {}),
        done: false,
      };

    case 'notice':
      return {
        type: 'external_notice',
        severity: event.severity,
        title: event.title,
        ...(event.description !== undefined ? { description: event.description } : {}),
        done: false,
      };

    case 'error':
      return {
        type: 'external_error',
        error: event.error,
        ...(errorRemedy ? { remedy: errorRemedy } : {}),
        ...(errorReason ? { unavailableReason: errorReason.unavailableReason } : {}),
        ...(errorReason?.requiredVersion ? { requiredVersion: errorReason.requiredVersion } : {}),
        done: false,
      };
  }
}
