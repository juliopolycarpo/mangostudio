/**
 * The account's folders, for the dashboard's grid.
 *
 * There is no Workspace entity behind this and there is deliberately not going
 * to be one: a "workspace" is every chat that shares an `environmentId` and a
 * `workdir`, plus the folders the picker remembers but nobody has opened a
 * session in yet. The hub does the grouping (`GET /chats/overview`), because it
 * is the one that has every chat; the remembered folders are added here.
 */

import type { ChatFolder } from '@mangostudio/shared/chat';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments/values';

import { workdirLabel } from '@/lib/paths';

export interface WorkspaceGroup extends Omit<ChatFolder, 'latestChat'> {
  /** `environmentId` + `workdir`, unique across groups; usable as a list key. */
  readonly key: string;
  /** Folder name for display, falling back to the path when it has no segment. */
  readonly name: string;
  /**
   * The chat whose Git summary stands for the whole folder. Null for a
   * remembered folder with no session yet.
   *
   * One representative rather than every chat in the group: they share a
   * worktree, so N sessions on one folder report one branch and one dirty
   * count between them, and reading N of them is N readings of one answer.
   */
  readonly latestChat: ChatFolder['latestChat'] | null;
}

export interface WorkspaceGroups {
  readonly groups: readonly WorkspaceGroup[];
  /** Folders past the limit, so the grid can say how much it is not showing. */
  readonly overflowCount: number;
}

/** More than this and the grid stops being a glance; the rest are counted. */
export const WORKSPACE_GROUP_LIMIT = 6;

/**
 * Identity key: same path on two environments is two different folders.
 * `JSON.stringify` over a tuple, not a delimited string, so no separator
 * choice needs to stay disjoint from every possible id or path.
 */
function groupKey({ environmentId, workdir }: Pick<ChatFolder, 'environmentId' | 'workdir'>) {
  return JSON.stringify([environmentId, workdir]);
}

/**
 * Folders with sessions first, in the hub's last-activity order, then folders
 * the picker remembers that nobody has a session in, in the order settings
 * stores them, which is most-recently-chosen first.
 *
 * Workdirs are compared as exact strings. Chats and the recent list are both
 * written by the same picker, so a normalization step here would only invent
 * disagreements between two values that came from one source.
 *
 * // Usage: workspaceGroups(overview.folders, workspaceSettings.recentWorkdirs)
 */
export function workspaceGroups(
  folders: readonly ChatFolder[],
  recentWorkdirs: readonly string[]
): WorkspaceGroups {
  const byKey = new Map<string, WorkspaceGroup>();
  const add = (folder: Omit<WorkspaceGroup, 'key' | 'name'>) => {
    const key = groupKey(folder);
    if (byKey.has(key)) return;
    byKey.set(key, { ...folder, key, name: workdirLabel(folder.workdir) ?? folder.workdir });
  };

  for (const folder of folders) add(folder);
  for (const workdir of recentWorkdirs) {
    if (!workdir) continue;
    // The workdir picker browses the hub's own filesystem, so a folder known
    // only from it is on Local, same as a chat created against it would be.
    add({
      environmentId: LOCAL_ENVIRONMENT_ID,
      workdir,
      sessionCount: 0,
      latestChat: null,
      runners: [],
    });
  }

  const groups = [...byKey.values()];
  return {
    groups: groups.slice(0, WORKSPACE_GROUP_LIMIT),
    overflowCount: Math.max(0, groups.length - WORKSPACE_GROUP_LIMIT),
  };
}
