/** Number helpers shared by the streaming benchmarks. */

import { fatal } from '../lib/args';

/** Rounds to `digits` decimals. Example: roundTo(1.2345) // 1.23 */
export function roundTo(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Reads a comma-separated list of positive integers, or exits naming the flag. Example: parsePositiveIntegers('--chunks', '200,2000') // [200, 2000] */
export function parsePositiveIntegers(flag: string, raw: string): number[] {
  return raw.split(',').map((item) => {
    const value = Number(item);
    if (!Number.isInteger(value) || value < 1) {
      fatal(`\`${flag}\` must be positive integers | received: ${raw}`);
    }
    return value;
  });
}
