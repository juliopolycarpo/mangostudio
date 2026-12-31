/**
 * Resolves once `pending` settles either way, or after `waitMs`, whichever comes first. It never
 * rejects: a caller that needs the outcome still holds `pending`.
 *
 * @example
 * await settledWithin(openInFlight, 5_000);
 */
export async function settledWithin(pending: Promise<unknown>, waitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    pending.then(
      () => undefined,
      () => undefined
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    }),
  ]);
  clearTimeout(timer);
}
