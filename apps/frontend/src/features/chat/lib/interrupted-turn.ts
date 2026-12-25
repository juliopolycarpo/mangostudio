import type { Message } from '@mangostudio/shared/chat';
import { isTurnCheckpointPart, type TurnCheckpointPart } from '@mangostudio/shared/turn-recovery';

import { isRefusedRow } from './refused-sends';

/** The turn a user can resume, and the checkpoint evidence to offer. */
export interface InterruptedTurn {
  readonly messageId: string;
  readonly checkpoint: TurnCheckpointPart;
}

/**
 * The interrupted turn the chat ended on, or null.
 *
 * Only the newest reply counts. Once a later turn has answered, the chat has
 * moved on, and resuming the older turn would restart work the user left behind.
 * A send the hub refused is no such turn.
 *
 * @example
 * const interrupted = findInterruptedTurn(messages);
 * if (interrupted) showResumeNotice(interrupted.messageId, interrupted.checkpoint);
 */
export function findInterruptedTurn(messages: readonly Message[]): InterruptedTurn | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== 'ai' || isRefusedRow(message)) continue;
    // Narrow on the discriminator first: this runs on every streamed delta, and
    // only a part that claims to be an interrupted turn is worth a schema check.
    const candidate = message.parts?.find(
      (part) => part.type === 'turn_checkpoint' && part.status === 'interrupted'
    );
    return candidate && isTurnCheckpointPart(candidate)
      ? { messageId: message.id, checkpoint: candidate }
      : null;
  }
  return null;
}
