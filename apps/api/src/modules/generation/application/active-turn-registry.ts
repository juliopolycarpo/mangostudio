import type { ChatActivityList, ChatActivityState } from '@mangostudio/shared/chat';
import type { ExternalAgentTargetId } from '@mangostudio/shared/external-agents';
import type { TurnInterruptionReasonCode } from '@mangostudio/shared/turn-recovery';

import { publishChatActivityInvalidation } from '../../../services/realtime/chat-activity-invalidation';
import { trackRunningReply } from './reply-shutdown';

/**
 * The server-owned identity of a live external turn.
 *
 * It hangs off the same registration as every other turn rather than living in
 * a parallel registry, so the stop button, the stale-row reconcile sweep and
 * turn recovery keep working on external turns without knowing what one is.
 */
export interface ActiveExternalTurn {
  /** Mutable: a turn still submitting may move to a reopened session. */
  sessionId: string;
  readonly targetId: ExternalAgentTargetId;
  readonly environmentId: string;
  /** Absent only in the window between registering the turn and the vendor naming it. */
  nativeTurnId?: string;
}

interface ActiveTurn {
  readonly userId: string;
  readonly chatId: string;
  readonly abort: (reasonCode: TurnInterruptionReasonCode) => void;
  /** Present only for turns a vendor CLI is running. */
  readonly external?: ActiveExternalTurn;
}

/** What a caller may learn about a turn it did not start. */
export interface ActiveTurnSnapshot {
  readonly messageId: string;
  readonly userId: string;
  readonly chatId: string;
  readonly external?: ActiveExternalTurn;
}

const activeTurns = new Map<string, ActiveTurn>();
/** What each turn waits for the person to answer. It goes with its turn, however that one ends. */
const turnWaits = new WeakMap<ActiveTurn, Set<string>>();

/** A live turn already holds this message; the caller must not start another. */
export class ActiveTurnConflictError extends Error {
  constructor(readonly messageId: string) {
    super(`A turn is already registered for message ${messageId}.`);
    this.name = 'ActiveTurnConflictError';
  }
}

/**
 * A row with isGenerating = 1 must never be observable while its live turn is
 * unregistered. Register the turn before inserting (or reopening) its
 * assistant row.
 *
 * A message holds one live turn. A second registration for the same message
 * throws instead of replacing the first, so a losing request can never take
 * over (and later drop) the winner's stop handle. The returned release removes
 * only this registration: once the entry is someone else's it does nothing.
 *
 * Throws `HubStoppingError` once the hub is stopping, and `AccountClosedError` for an
 * account that is being deleted.
 */
export function registerActiveTurn(messageId: string, turn: ActiveTurn): () => void {
  if (activeTurns.has(messageId)) throw new ActiveTurnConflictError(messageId);
  const releaseReply = trackRunningReply(turn.userId, turn.abort);
  activeTurns.set(messageId, turn);
  publishChatActivityInvalidation(turn.userId);
  return () => {
    releaseReply();
    if (activeTurns.get(messageId) !== turn) return;
    activeTurns.delete(messageId);
    publishChatActivityInvalidation(turn.userId);
  };
}

/**
 * Records that the chat's live turn waits for the person on `waitId`, or no
 * longer does. A chat with no live turn has nobody waiting, so it is ignored.
 *
 * // Usage: setTurnWait(chatId, request.requestId, true)
 */
export function setTurnWait(chatId: string, waitId: string, isPending: boolean): void {
  for (const turn of activeTurns.values()) {
    if (turn.chatId !== chatId) continue;
    const waits = turnWaits.get(turn) ?? new Set<string>();
    const wasWaiting = waits.size > 0;
    if (isPending) waits.add(waitId);
    else waits.delete(waitId);
    turnWaits.set(turn, waits);
    if (waits.size > 0 !== wasWaiting) publishChatActivityInvalidation(turn.userId);
  }
}

/** The account's chats with a live turn, and whether each waits for the person. */
export function listChatActivity(userId: string): ChatActivityList['items'] {
  const states = new Map<string, ChatActivityState>();
  for (const turn of activeTurns.values()) {
    if (turn.userId !== userId) continue;
    if (turnWaits.get(turn)?.size) states.set(turn.chatId, 'waiting');
    else if (!states.has(turn.chatId)) states.set(turn.chatId, 'answering');
  }
  return [...states].map(([chatId, state]) => ({ chatId, state }));
}

export function isActiveTurn(messageId: string): boolean {
  return activeTurns.has(messageId);
}

/** Every live turn of this hub, internal and external. // Usage: listActiveTurns() */
export function listActiveTurns(): ActiveTurnSnapshot[] {
  return [...activeTurns].map(([messageId, turn]) => snapshotOf(messageId, turn));
}

function snapshotOf(messageId: string, turn: ActiveTurn): ActiveTurnSnapshot {
  return {
    messageId,
    userId: turn.userId,
    chatId: turn.chatId,
    ...(turn.external ? { external: turn.external } : {}),
  };
}

/**
 * The chat's live turn, whoever runs it.
 *
 * A chat holds one turn at a time, and the check has to see internal and
 * external turns alike: a second send arriving while either is running is a
 * conflict, not a second vendor session.
 */
export function findActiveTurnByChat(chatId: string): ActiveTurnSnapshot | undefined {
  for (const [messageId, turn] of activeTurns) {
    if (turn.chatId === chatId) return snapshotOf(messageId, turn);
  }
  return undefined;
}

/**
 * Aborts every live MangoStudio turn of a chat and returns how many there were.
 * External turns are skipped: the external session manager ends those together
 * with their vendor process.
 *
 * // Usage: abortChatTurns(chatId, userId, 'user_cancelled')
 */
export function abortChatTurns(
  chatId: string,
  userId: string,
  reasonCode: TurnInterruptionReasonCode
): number {
  let aborted = 0;
  for (const turn of activeTurns.values()) {
    if (turn.chatId !== chatId || turn.userId !== userId || turn.external) continue;
    turn.abort(reasonCode);
    aborted += 1;
  }
  return aborted;
}

export function cancelActiveTurn(
  messageId: string,
  userId: string,
  chatId: string,
  reasonCode: TurnInterruptionReasonCode
): boolean {
  const turn = activeTurns.get(messageId);
  if (turn?.userId !== userId || turn.chatId !== chatId) return false;
  turn.abort(reasonCode);
  return true;
}
