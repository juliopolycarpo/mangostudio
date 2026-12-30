/**
 * Which folders the dashboard draws, and in what order. The hub groups the
 * chats; what is left here is adding the folders the picker remembers.
 */

import { describe, expect, it } from 'bun:test';

import type { ChatFolder } from '@mangostudio/shared/chat';

import {
  WORKSPACE_GROUP_LIMIT,
  workspaceGroups,
} from '../../../../src/features/home/lib/workspace-groups';

function folder(overrides: Partial<ChatFolder>): ChatFolder {
  return {
    environmentId: 'local',
    workdir: '/srv/mango',
    sessionCount: 1,
    latestChat: { id: 'a', title: 'Latest' },
    runners: [],
    ...overrides,
  };
}

describe('workspaceGroups', () => {
  it('shows the folder name, keeping the full path for the title', () => {
    const { groups } = workspaceGroups([folder({ workdir: '/srv/projects/mango' })], []);
    expect(groups[0].name).toBe('mango');
    expect(groups[0].workdir).toBe('/srv/projects/mango');
  });

  it('adds remembered folders nobody has a session in, after the ones that do', () => {
    const { groups } = workspaceGroups([folder({})], ['/srv/notes', '/srv/mango']);

    expect(groups.map((group) => group.workdir)).toEqual(['/srv/mango', '/srv/notes']);
    // The remembered-only folder has nothing to resume and no Git state to ask
    // for, which is what the null chat tells the grid.
    expect(groups[1].latestChat).toBeNull();
    expect(groups[1].sessionCount).toBe(0);
  });

  it('does not duplicate a folder that is both remembered and in use', () => {
    const { groups } = workspaceGroups([folder({ sessionCount: 3 })], ['/srv/mango']);
    expect(groups).toHaveLength(1);
    expect(groups[0].sessionCount).toBe(3);
  });

  it('counts the folders past the limit instead of drawing them', () => {
    const folders = Array.from({ length: WORKSPACE_GROUP_LIMIT + 2 }, (_unused, index) =>
      folder({ workdir: `/srv/repo-${index}` })
    );

    const { groups, overflowCount } = workspaceGroups(folders, []);
    expect(groups).toHaveLength(WORKSPACE_GROUP_LIMIT);
    expect(overflowCount).toBe(2);
  });

  it('pins a remembered-only folder to the local machine, the only one the picker browses', () => {
    const { groups } = workspaceGroups([], ['/srv/notes']);
    expect(groups[0].environmentId).toBe('local');
  });

  it('does not merge a remembered folder into a session on the same path elsewhere', () => {
    const { groups } = workspaceGroups(
      [folder({ workdir: '/workspace/project', environmentId: 'env-remote' })],
      ['/workspace/project']
    );

    expect(groups).toHaveLength(2);
  });
});
