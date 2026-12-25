import { RECENT_WORKDIRS_MAX, type WorkspaceSettings } from '@mangostudio/shared/workspaces';

/**
 * Puts a folder at the head of the picker's Recent list. The list has no machine
 * attached, so callers pass only folders on Local.
 *
 * @example
 * withRecentWorkdir(settings, '/srv/app').recentWorkdirs; // => ['/srv/app', ...the others]
 */
export function withRecentWorkdir(settings: WorkspaceSettings, workdir: string): WorkspaceSettings {
  return {
    ...settings,
    recentWorkdirs: [
      workdir,
      ...settings.recentWorkdirs.filter((recent) => recent !== workdir),
    ].slice(0, RECENT_WORKDIRS_MAX),
  };
}
