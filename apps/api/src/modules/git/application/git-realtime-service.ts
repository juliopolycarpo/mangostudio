import {
  type GitScope,
  gitTopic,
  type GitWriteOperation,
  gitWriteScopes,
} from '@mangostudio/shared/realtime';

import { getRealtimeBus } from '../../../services/realtime/realtime-bus';
import { publishRepoInvalidationForChat } from './repo-invalidation';

const FILE_MUTATION_SCOPES = ['state', 'diffs'] as const satisfies readonly GitScope[];
const TURN_COMPLETION_SCOPES = [
  'state',
  'diffs',
  'history',
  'github',
] as const satisfies readonly GitScope[];
const FILE_MUTATION_DEBOUNCE_MS = 500;
const pendingFileMutationInvalidations = new Map<string, ReturnType<typeof setTimeout>>();

export interface GitInvalidationTarget {
  readonly userId: string;
  readonly chatId: string;
  readonly environmentId: string;
}

function invalidationKey(target: GitInvalidationTarget): string {
  return `${target.userId}\0${target.chatId}`;
}

/**
 * The per-chat frame goes out synchronously. The repository-wide frame follows
 * it from a lookup (the chat's workdir, then its repository key) that never
 * rejects, so a write is never reported failed because the key was unavailable.
 */
function publishGitInvalidation(target: GitInvalidationTarget, scopes: readonly GitScope[]): void {
  getRealtimeBus().publish(target.userId, {
    type: 'invalidate',
    topic: gitTopic(target.chatId),
    scopes: [...scopes],
  });
  void publishRepoInvalidationForChat(target, scopes);
}

/** Publishes only after the owning application mutation has succeeded. */
export function publishGitWriteInvalidation(
  target: GitInvalidationTarget,
  operation: GitWriteOperation
): void {
  publishGitInvalidation(target, gitWriteScopes[operation]);
}

/** Coalesces a burst of checkpointed tool writes into one trailing refresh. */
export function scheduleGitFileMutationInvalidation(target: GitInvalidationTarget): void {
  const key = invalidationKey(target);
  const pending = pendingFileMutationInvalidations.get(key);
  if (pending) clearTimeout(pending);

  pendingFileMutationInvalidations.set(
    key,
    setTimeout(() => {
      pendingFileMutationInvalidations.delete(key);
      publishGitInvalidation(target, FILE_MUTATION_SCOPES);
    }, FILE_MUTATION_DEBOUNCE_MS)
  );
}

/**
 * A completed turn refreshes the broader state. If it finishes inside the file
 * debounce window, this superset replaces the still-pending narrow refresh.
 */
export function publishGitTurnCompletionInvalidation(target: GitInvalidationTarget): void {
  const key = invalidationKey(target);
  const pending = pendingFileMutationInvalidations.get(key);
  if (pending) {
    clearTimeout(pending);
    pendingFileMutationInvalidations.delete(key);
  }
  publishGitInvalidation(target, TURN_COMPLETION_SCOPES);
}

/** Clears process-local debounce state between integration tests. */
export function resetGitRealtimeInvalidationsForTests(): void {
  for (const pending of pendingFileMutationInvalidations.values()) {
    clearTimeout(pending);
  }
  pendingFileMutationInvalidations.clear();
}
