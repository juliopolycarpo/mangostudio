/**
 * How many errors a cause walk looks at, the first included. The hub's own
 * wrappers nest two or three deep; the bound keeps a cyclic `cause` from looping.
 */
const MAX_CAUSE_DEPTH = 4;

/**
 * The first answer `pick` gives for `error` or one of its causes, outermost first.
 * The walk ends at anything that is not an `Error`.
 *
 * @example
 * firstInCauseChain(error, (link) => (link instanceof RemoteError ? link : undefined));
 */
export function firstInCauseChain<T>(
  error: unknown,
  pick: (link: Error) => T | undefined
): T | undefined {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    const picked = pick(current);
    if (picked !== undefined) return picked;
    current = current.cause;
  }
  return undefined;
}
