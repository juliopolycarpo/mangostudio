import { WORKSPACE_PANEL_IDS, type WorkspacePanelId } from '@mangostudio/shared/workspaces';

import { readBrowserStorage, writeBrowserStorage } from '@/lib/browser-storage';

const COLLAPSED_STORAGE_PREFIX = 'mangostudio:workspace-rail-collapsed:';

export function railCollapsedStorageKey(chatId: string): string {
  return `${COLLAPSED_STORAGE_PREFIX}${chatId}`;
}

export function readRailCollapsed(chatId: string): boolean {
  return readBrowserStorage('localStorage', railCollapsedStorageKey(chatId)) === 'true';
}

export function writeRailCollapsed(chatId: string, collapsed: boolean): void {
  writeBrowserStorage('localStorage', railCollapsedStorageKey(chatId), collapsed ? 'true' : null);
}

const PANEL_STORAGE_PREFIX = 'mangostudio:workspace-rail-panel:';

function railPanelStorageKey(chatId: string): string {
  return `${PANEL_STORAGE_PREFIX}${chatId}`;
}

/** The panel last chosen in this chat; null when none was, or the stored name is unknown. */
export function readRailPanel(chatId: string): WorkspacePanelId | null {
  const stored = readBrowserStorage('localStorage', railPanelStorageKey(chatId));
  return WORKSPACE_PANEL_IDS.find((id) => id === stored) ?? null;
}

export function writeRailPanel(chatId: string, panelId: WorkspacePanelId): void {
  writeBrowserStorage('localStorage', railPanelStorageKey(chatId), panelId);
}
