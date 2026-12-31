/** Fails with `expected <label>: <expected> <unit> | received: <received>`. */
export function expectCount(label: string, expected: number, received: number, unit = ''): void {
  if (expected === received) return;
  throw new Error(`expected ${label}: ${expected}${unit && ` ${unit}`} | received: ${received}`);
}

/** Fails with `expected <label> retained: true | received: false`. */
export function expectRetained(label: string, received: boolean): void {
  if (received) return;
  throw new Error(`expected ${label} retained: true | received: ${received}`);
}
