/** Fails with `(<area>): expected <what>: <expected> | received: <actual>`, without the area if none. */
export function expectIdentical(what: string, expected: unknown, actual: unknown, area = ''): void {
  if (Object.is(expected, actual)) return;
  const prefix = area && `(${area}): `;
  throw new Error(`${prefix}expected ${what}: ${String(expected)} | received: ${String(actual)}`);
}
