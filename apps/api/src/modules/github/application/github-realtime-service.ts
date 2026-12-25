/**
 * Tells the panel its GitHub data is stale, the moment a write lands.
 *
 * Reuses the git chat topic and the `github` scope that already exist in
 * `@mangostudio/shared/realtime` rather than inventing a mechanism: the GitHub
 * panel lives beside the git panel, subscribed to the same `git:<chatId>` topic,
 * and `GitScopeSchema` already carries `github` for exactly this.
 *
 * It does not go through `publishGitWriteInvalidation`, because that function's
 * scope map is keyed by *git* write operations and `pr checkout` is not one of
 * them. Publishing here keeps the mapping from a GitHub action to the slices it
 * invalidates next to the actions themselves.
 *
 * The publish fans out to every chat the same user has bound to the same
 * workdir on the same machine, not just the chat that made the write: a second
 * panel open on the repository reads the same GitHub state and the same working
 * tree, so it is exactly as stale as the first (#943). For `checkout`, which
 * already resolves the worktree root to serialize against the git write queue,
 * that fan-out widens to every chat bound anywhere under the root — a chat
 * bound to a package subdirectory of the same checkout shares the same HEAD,
 * index and working tree just as much as one bound to the root (#944). The
 * initiating chat is published synchronously and unconditionally; the sibling
 * enumeration runs after it and is failure-isolated,
 * because the write already happened and a lookup error must not turn it into
 * an apparent failure. A sibling counts when the runtime says its workdir is
 * the same directory (or under the same root), so a binding through a symlink,
 * or under another casing on a case-folding volume, still hears about the write
 * (#950; see `findSiblingChatIds`). Siblings in *other* checkouts of the same repository are
 * outside that set; they hear about the write on the repo-scoped topic, which
 * is published alongside (see `publishRepoInvalidation`, #945). The workdir
 * enumeration stays for tabs that never learned a repo key.
 */

import type { GithubWriteOperation } from '@mangostudio/shared/github';
import { type GitScope, gitTopic } from '@mangostudio/shared/realtime';

import { createDiagnosticLogger } from '../../../lib/logger';
import { getRealtimeBus } from '../../../services/realtime/realtime-bus';
import {
  publishRepoInvalidation,
  type RepoInvalidationOptions,
} from '../../git/application/repo-invalidation';
import { findSiblingChatIds } from './github-sibling-chats';

const logger = createDiagnosticLogger('github-realtime');

/**
 * What each write can change.
 *
 * `checkout` is the broad one and has to be: it fetches a ref and switches
 * branches, so the working tree, the branch list, the history and every diff on
 * screen are all about a different commit afterwards. Creating a pull request
 * or marking one ready touches GitHub and nothing on disk. Siblings share the
 * workdir, so the broad scopes apply to them just as much as to the initiator.
 */
const GITHUB_WRITE_SCOPES = {
  create: ['github'],
  ready: ['github'],
  checkout: ['state', 'branches', 'history', 'diffs', 'github'],
} as const satisfies Record<GithubWriteOperation, readonly GitScope[]>;

export interface GithubInvalidationTarget {
  readonly userId: string;
  readonly chatId: string;
  readonly environmentId: string;
  readonly workdir: string;
  /** The resolved worktree root, when the write already resolved one (checkout). */
  readonly root?: string;
}

export type ListSiblingChatIds = (
  target: GithubInvalidationTarget,
  signal: AbortSignal
) => Promise<string[]>;

/**
 * Bounds the sibling lookup. It resolves directories on the runtime, and a hung
 * mount must not keep a fire-and-forget fan-out alive indefinitely.
 */
const SIBLING_LOOKUP_TIMEOUT_MS = 15_000;

export interface GithubRealtimeOptions {
  /** Injected so a test can enumerate siblings without a database. */
  readonly listSiblingChatIds?: ListSiblingChatIds;
  /** Injected so a test can name the repository without spawning Git. */
  readonly repoInvalidation?: RepoInvalidationOptions;
}

const defaultListSiblingChatIds: ListSiblingChatIds = (target, signal) =>
  findSiblingChatIds(target, signal);

/**
 * Publishes only after the write has succeeded. Resolves once the fan-out has
 * been attempted; never rejects.
 *
 * @example
 * void publishGithubWriteInvalidation({ userId, chatId, environmentId, workdir }, 'checkout');
 */
export async function publishGithubWriteInvalidation(
  target: GithubInvalidationTarget,
  operation: GithubWriteOperation,
  options: GithubRealtimeOptions = {}
): Promise<void> {
  const bus = getRealtimeBus();
  const scopes = GITHUB_WRITE_SCOPES[operation];
  bus.publish(target.userId, {
    type: 'invalidate',
    topic: gitTopic(target.chatId),
    scopes: [...scopes],
  });

  // The repository-wide frame covers siblings the workdir enumeration below
  // cannot: other worktrees and subdirectories of the same repository. It does
  // not replace that enumeration, which still serves tabs that never learned a
  // repo key. Awaited so the function still resolves only once both fan-outs
  // have been attempted; it never rejects.
  const repoFrame = publishRepoInvalidation(
    {
      userId: target.userId,
      environmentId: target.environmentId,
      workdir: target.workdir,
      ...(target.root ? { root: target.root } : {}),
    },
    scopes,
    options.repoInvalidation
  );

  const listSiblingChatIds = options.listSiblingChatIds ?? defaultListSiblingChatIds;
  try {
    const chatIds = await listSiblingChatIds(
      target,
      AbortSignal.timeout(SIBLING_LOOKUP_TIMEOUT_MS)
    );
    for (const chatId of new Set(chatIds)) {
      if (chatId === target.chatId) continue;
      bus.publish(target.userId, {
        type: 'invalidate',
        topic: gitTopic(chatId),
        scopes: [...scopes],
      });
    }
  } catch (error) {
    logger.error('sibling_fanout_failed', {
      chatId: target.chatId,
      environmentId: target.environmentId,
      operation,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await repoFrame;
}
