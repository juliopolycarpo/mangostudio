/**
 * The folders holding work that is not committed anywhere.
 *
 * The one thing a multi-harness cockpit actually loses track of: a branch left
 * dirty in a session three days ago, on a machine you are not looking at.
 * One row per folder: its chats share a worktree, so each of them would report
 * the same files. The row opens the folder's latest chat.
 *
 * The folder the user is in right now is excluded: its state is already on
 * screen in the workspace card and the git rail beside it, and repeating it
 * here would push a genuinely forgotten one off the list.
 */

import type { ChatFolder } from '@mangostudio/shared/chat';
import type { GitSummary } from '@mangostudio/shared/git';

import { branchLabel } from '@/lib/git-branch';

interface UncommittedFolder {
  readonly chatId: string;
  readonly title: string;
  readonly branch: string | null;
  readonly changedFileCount: number;
  readonly ahead: number;
}

/** More than this and the card stops being a glance; the rest are counted. */
export const UNCOMMITTED_WORK_LIMIT = 4;

/** Names a folder: the same path on two machines is two of them. */
export type FolderLocation = Pick<ChatFolder, 'environmentId' | 'workdir'>;

export interface UncommittedWork {
  readonly rows: readonly UncommittedFolder[];
  /** Folders past the limit, so the card can say how much it is not showing. */
  readonly overflowCount: number;
}

/**
 * // Usage: uncommittedWork(overview.folders, gitSummaries, currentFolder)
 */
export function uncommittedWork(
  folders: readonly ChatFolder[],
  summaries: Readonly<Record<string, GitSummary | null>>,
  currentFolder: FolderLocation | null
): UncommittedWork {
  const dirty: UncommittedFolder[] = [];
  for (const { environmentId, workdir, latestChat: chat } of folders) {
    if (currentFolder?.environmentId === environmentId && currentFolder.workdir === workdir) {
      continue;
    }
    const summary = summaries[chat.id];
    if (!summary) continue;
    // Unpushed commits count too: work that exists only on this machine is
    // just as lost as work that exists only in the worktree, and a folder that
    // is clean-but-ahead is exactly the one nobody remembers to push.
    if (summary.changedFileCount === 0 && summary.ahead === 0) continue;
    dirty.push({
      chatId: chat.id,
      title: chat.title,
      branch: branchLabel(summary.branch, summary.detachedAt),
      changedFileCount: summary.changedFileCount,
      ahead: summary.ahead,
    });
  }

  // Most recently touched first — `folders` arrives in that order from the
  // hub, so the slice below keeps the rows the user is likeliest to want.
  return {
    rows: dirty.slice(0, UNCOMMITTED_WORK_LIMIT),
    overflowCount: Math.max(0, dirty.length - UNCOMMITTED_WORK_LIMIT),
  };
}
