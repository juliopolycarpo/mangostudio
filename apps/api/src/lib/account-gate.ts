/**
 * Decides whether an account may start anything. Its deletion closes the account
 * here first, and then nothing new begins for it: requests, replies, machine
 * connections and browser sockets all ask. What had already begun is either known to
 * its own registry, which the deletion stops, or counted here until it is finished.
 *
 * A deleted account stays closed for as long as the process runs. Something that
 * still holds its id must not find the way open again.
 */

/** Something was asked to start for an account that is being, or was, deleted. */
export class AccountClosedError extends Error {
  constructor() {
    super('This account is being deleted.');
    this.name = 'AccountClosedError';
  }
}

const closedAccounts = new Set<string>();
const workByAccount = new Map<string, Set<object>>();

/** Whether `userId` is being or was deleted since the hub started. */
export function isAccountClosed(userId: string): boolean {
  return closedAccounts.has(userId);
}

/** Throws {@link AccountClosedError} for an account that may start nothing. */
export function assertAccountOpen(userId: string): void {
  if (isAccountClosed(userId)) throw new AccountClosedError();
}

/**
 * Closes the account. Returns what opens it again after a deletion that failed, or
 * null when it is closed already.
 *
 * @example
 * const reopen = closeAccount(userId);
 */
export function closeAccount(userId: string): (() => void) | null {
  if (closedAccounts.has(userId)) return null;
  closedAccounts.add(userId);
  return () => void closedAccounts.delete(userId);
}

/**
 * Counts work that writes for the account until the returned function is called.
 * `work` identifies it, for {@link accountWorkEnds}. Throws when the account is closed.
 *
 * @example
 * const end = beginAccountWork(user.id, request);
 */
export function beginAccountWork(userId: string, work: object = {}): () => void {
  assertAccountOpen(userId);
  const running = workByAccount.get(userId) ?? new Set();
  running.add(work);
  workByAccount.set(userId, running);
  return () => {
    running.delete(work);
    if (running.size === 0 && workByAccount.get(userId) === running) workByAccount.delete(userId);
  };
}

/** Whether counted work of the account is running, apart from `except`. */
export function hasAccountWork(userId: string, except?: object): boolean {
  return [...(workByAccount.get(userId) ?? [])].some((work) => work !== except);
}

/**
 * Waits until all counted work of the account but `except` has ended. False when
 * some is still running after `limitMs`.
 *
 * @example
 * const idle = await accountWorkEnds(userId, 20_000, deletionRequest);
 */
export async function accountWorkEnds(
  userId: string,
  limitMs: number,
  except?: object
): Promise<boolean> {
  const deadline = performance.now() + limitMs;
  while (hasAccountWork(userId, except)) {
    if (performance.now() >= deadline) return false;
    await Bun.sleep(25);
  }
  return true;
}
