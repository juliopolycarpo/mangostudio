/**
 * Web storage that may be refused. A browser blocking site data throws from the
 * `localStorage` and `sessionStorage` getters themselves, and a full store throws
 * on write. What is kept there is a preference, so neither may break the page.
 */

type BrowserStorageArea = 'localStorage' | 'sessionStorage';

/**
 * The stored value, or null when there is none or storage is refused.
 *
 * Usage: `readBrowserStorage('localStorage', LOCALE_STORAGE_KEY)`
 */
export function readBrowserStorage(area: BrowserStorageArea, key: string): string | null {
  try {
    return window[area].getItem(key);
  } catch {
    return null;
  }
}

/**
 * Stores the value, or removes the key for null, when the browser allows it, and
 * otherwise does nothing.
 *
 * Usage: `writeBrowserStorage('sessionStorage', AMEND_CONFIRMED_KEY, 'true')`
 */
export function writeBrowserStorage(
  area: BrowserStorageArea,
  key: string,
  value: string | null
): void {
  try {
    if (value === null) window[area].removeItem(key);
    else window[area].setItem(key, value);
  } catch {
    // The choice then lasts only as long as the page holds it in memory.
  }
}
