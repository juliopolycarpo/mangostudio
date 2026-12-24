/**
 * Which account this tab's data belongs to.
 *
 * A tab holds far more of an account than its query cache: unsent drafts and sent
 * prompts in `sessionStorage`, module-level stores, the router's loader data, open
 * component state. Sign-in is a client-side navigation, so all of it outlives the
 * session. Rather than a list of stores to clear, which the next store would be
 * missing from, a second account gets a new page: the caller reloads, and the first
 * claim of a fresh page empties `sessionStorage` when it held somebody else's data.
 *
 * `localStorage` is left alone. It holds preferences of the browser (theme, locale,
 * panel layout) and records keyed by user or chat id, never text a user wrote.
 */

const TAB_ACCOUNT_KEY = 'mangostudio:tab-account';

/** The account this page has rendered for. Null until somebody is signed in. */
let pageUserId: string | null = null;

/** Empties the tab's storage unless it already belongs to `userId`. */
function takeOverStorage(userId: string): void {
  try {
    if (sessionStorage.getItem(TAB_ACCOUNT_KEY) === userId) return;
    sessionStorage.clear();
    sessionStorage.setItem(TAB_ACCOUNT_KEY, userId);
  } catch {
    // Storage is disabled, so nothing was kept in it. If only the write was refused,
    // the name is missing and the next page load empties the storage again.
  }
}

/**
 * Whether this page may show `userId`'s data. False means it already holds another
 * account's: render nothing and reload. A freshly loaded page never answers false,
 * so the reload cannot repeat.
 *
 * Safe to call while rendering: repeating a call changes nothing.
 *
 * @example
 * if (!claimTabForAccount(user.id)) window.location.reload();
 */
export function claimTabForAccount(userId: string): boolean {
  if (pageUserId === null) {
    takeOverStorage(userId);
    pageUserId = userId;
  }
  return pageUserId === userId;
}

/** Test seam: what a page load does to this module. */
export function resetTabAccountForTest(): void {
  pageUserId = null;
}
