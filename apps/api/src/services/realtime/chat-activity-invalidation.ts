import { CHAT_ACTIVITY_TOPIC } from '@mangostudio/shared/realtime';

import { getRealtimeBus } from './realtime-bus';

/**
 * Announces that the answer of `GET /api/chats/activity` changed for this
 * account. Signal-only, like every other topic.
 */
export function publishChatActivityInvalidation(userId: string): void {
  if (userId.length === 0) return;
  getRealtimeBus().publish(userId, {
    type: 'invalidate',
    topic: CHAT_ACTIVITY_TOPIC,
  });
}
