import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { parsePositiveIntegers, roundTo } from '../bench/stream-numbers';
import { ROOT_DIR } from '../lib/config';

describe('streaming benchmark numbers', () => {
  test('rounds to two decimals unless told otherwise', () => {
    expect([roundTo(1.236), roundTo(1.26, 1), roundTo(3)]).toEqual([1.24, 1.3, 3]);
  });

  test('reads a comma-separated list', () => {
    expect(parsePositiveIntegers('--chunks', '200,2000')).toEqual([200, 2000]);
  });

  test.each(['0', '1.5', '200,x'])('refuses %s, naming the flag', (raw) => {
    const module = JSON.stringify(join(ROOT_DIR, 'scripts/bench/stream-numbers.ts'));
    const result = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `import { parsePositiveIntegers } from ${module}; parsePositiveIntegers('--chunks', '${raw}');`,
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    );

    expect(result.stderr.toString()).toContain(
      `\`--chunks\` must be positive integers | received: ${raw}`
    );
    expect(result.exitCode).toBe(1);
  });
});
