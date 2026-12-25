import { describe, expect, it } from 'bun:test';

import { DEFAULT_WORKSPACE_SETTINGS } from '@mangostudio/shared/app-settings';
import { RECENT_WORKDIRS_MAX } from '@mangostudio/shared/workspaces';

import { withRecentWorkdir } from '@/lib/recent-workdirs';

const withRecent = (recentWorkdirs: string[]) => ({
  ...DEFAULT_WORKSPACE_SETTINGS,
  recentWorkdirs,
});

describe('withRecentWorkdir', () => {
  it('moves a folder already listed to the head instead of listing it twice', () => {
    expect(withRecentWorkdir(withRecent(['/a', '/b']), '/b').recentWorkdirs).toEqual(['/b', '/a']);
  });

  it('drops the oldest folder once the list is full', () => {
    const full = Array.from({ length: RECENT_WORKDIRS_MAX }, (_, index) => `/old-${index}`);

    const recent = withRecentWorkdir(withRecent(full), '/new').recentWorkdirs;

    expect(recent).toEqual(['/new', ...full.slice(0, -1)]);
  });
});
