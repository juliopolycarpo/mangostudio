import { WORKSPACE_PANEL_IDS, type WorkspacePanelId } from '@mangostudio/shared/workspaces';

const COLLAPSED_STORAGE_PREFIX = 'mangostudio:workspace-rail-collapsed:';

export function railCollapsedStorageKey(chatId: string): string {
  return `${COLLAPSED_STORAGE_PREFIX}${chatId}`;
}

export function readRailCollapsed(chatId: string): boolean {
  try {
    return window.localStorage.getItem(railCollapsedStorageKey(chatId)) === 'true';
  } catch {
    return false;
  }
}

export function writeRailCollapsed(chatId: string, collapsed: boolean): void {
  try {
    if (collapsed) {
      window.localStorage.setItem(railCollapsedStorageKey(chatId), 'true');
    } else {
      window.localStorage.removeItem(railCollapsedStorageKey(chatId));
    }
  } catch {
    // Per-chat layout state is best-effort when storage is unavailable.
  }
}

const PANEL_STORAGE_PREFIX = 'mangostudio:workspace-rail-panel:';

function railPanelStorageKey(chatId: string): string {
  return `${PANEL_STORAGE_PREFIX}${chatId}`;
}

/** The panel last chosen in this chat; null when none was, or the stored name is unknown. */
export function readRailPanel(chatId: string): WorkspacePanelId | null {
  try {
    const stored = window.localStorage.getItem(railPanelStorageKey(chatId));
    return WORKSPACE_PANEL_IDS.find((id) => id === stored) ?? null;
  } catch {
    return null;
  }
}

export function writeRailPanel(chatId: string, panelId: WorkspacePanelId): void {
  try {
    window.localStorage.setItem(railPanelStorageKey(chatId), panelId);
  } catch {
    // Per-chat layout state is best-effort when storage is unavailable.
  }
}
