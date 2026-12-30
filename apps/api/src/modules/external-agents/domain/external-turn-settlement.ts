import type { ExternalTurnTerminalReason } from '@mangostudio/shared/external-agents';
import {
  externalActivityStatusForTerminal,
  lastContentIndex,
  unansweredApprovalSourceForTerminal,
} from '@mangostudio/shared/external-agents';
import type { ExternalTurnPart, MessagePart } from '@mangostudio/shared/types';

/**
 * Settles the parts of an external turn that is over, in place: the turn's own
 * record, the activities still running, the approvals nobody answered and the
 * text it stopped in. The live
 * transcript and the boot recovery of a stored one both end a turn here, so a
 * turn reads the same whoever ended it.
 *
 * An empty reasoning part is a phase the vendor opened and wrote nothing in: it
 * is removed, because a reload would show a permanently blank "Thinking" row. A
 * closed phase never leaves one behind, so this needs no record of which phase
 * is open. When the turn stopped in such a phase nothing is marked as cut off:
 * the prose before it is prose the vendor finished. Otherwise the last part that
 * is not a notice, which is an aside, is where the turn stopped.
 *
 * An activity that has a result keeps it. Vendors may exhaust their event budget
 * before they close one, so only work still running takes the turn's outcome.
 *
 * @example
 * settleExternalTurnParts(parts, turnPart, 'hub-restarted', Date.now());
 */
export function settleExternalTurnParts(
  parts: MessagePart[],
  turnPart: ExternalTurnPart,
  reason: ExternalTurnTerminalReason,
  at: number
): void {
  const stoppedIn = parts[lastContentIndex(parts)];
  if (reason !== 'completed' && (stoppedIn?.type === 'text' || stoppedIn?.type === 'thinking')) {
    stoppedIn.incomplete = true;
  }
  const activityStatus = externalActivityStatusForTerminal(reason);
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part?.type === 'thinking' && part.text === '') parts.splice(index, 1);
    if (part?.type !== 'external_activity' || part.status !== 'running') continue;
    part.status = activityStatus;
    if (activityStatus === 'failed') part.isError = true;
  }
  settleUnansweredApprovals(parts, reason, at);

  turnPart.status = 'terminal';
  // A settled turn is not waiting for anything.
  delete turnPart.waiting;
  turnPart.terminalReason = reason;
  turnPart.updatedAt = at;
}

/**
 * Marks every approval nobody answered as dead, in place, so its card stops asking. An answer that
 * is already recorded stays.
 *
 * @example
 * settleUnansweredApprovals(parts, 'cancelled-by-user', Date.now());
 */
export function settleUnansweredApprovals(
  parts: readonly MessagePart[],
  reason: ExternalTurnTerminalReason,
  at: number
): void {
  for (const part of parts) {
    if (part.type !== 'external_approval' || part.decisionSource !== undefined) continue;
    part.decisionSource = unansweredApprovalSourceForTerminal(reason);
    part.resolvedAt = at;
  }
}
