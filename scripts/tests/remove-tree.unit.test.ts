import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { removeTreeWithRetry } from '../lib/remove-tree';
import { readText } from './support/read-text';

/** A directory whose removal fails `failures` times with `code`, then succeeds. */
class FakeLockedDirectory {
  attempts = 0;
  constructor(
    private readonly failures: number,
    private readonly code: string
  ) {}

  remove = (): void => {
    this.attempts += 1;
    if (this.attempts <= this.failures) {
      throw Object.assign(new Error(`${this.code}: fake lock`), { code: this.code });
    }
  };
}

describe('removeTreeWithRetry', () => {
  test('removes a tree and accepts one that is already gone', () => {
    const directory = mkdtempSync(join(tmpdir(), 'mango-remove-tree-'));
    mkdirSync(join(directory, 'nested'));
    writeFileSync(join(directory, 'nested', 'file.txt'), 'x');

    removeTreeWithRetry(directory);

    expect(existsSync(directory), `(remove tree): expected removed: ${directory}`).toBe(false);
    expect(() => removeTreeWithRetry(directory)).not.toThrow();
  });

  test.each(['EBUSY', 'EPERM', 'ENOTEMPTY'])('retries %s until the lock clears', (code) => {
    const locked = new FakeLockedDirectory(3, code);

    removeTreeWithRetry('held', { remove: locked.remove, retryDelayMs: 1 });

    expect(locked.attempts, `(remove tree ${code}): expected 4 attempts`).toBe(4);
  });

  test('rethrows the transient error once the deadline has passed', () => {
    const locked = new FakeLockedDirectory(Number.POSITIVE_INFINITY, 'EBUSY');

    expect(() =>
      removeTreeWithRetry('held', { remove: locked.remove, deadlineMs: 20, retryDelayMs: 5 })
    ).toThrow('EBUSY: fake lock');
    expect(
      locked.attempts,
      `(remove tree): expected more than one attempt before the deadline | received: ${locked.attempts}`
    ).toBeGreaterThan(1);
  });

  test('rethrows any other error at once', () => {
    const denied = new FakeLockedDirectory(Number.POSITIVE_INFINITY, 'EACCES');

    expect(() => removeTreeWithRetry('held', { remove: denied.remove })).toThrow(
      'EACCES: fake lock'
    );
    expect(denied.attempts, '(remove tree EACCES): expected a single attempt').toBe(1);
  });
});

describe('removals under scripts/ do not rely on maxRetries', () => {
  /** Every TypeScript file under `scripts/`, as repository-relative paths. */
  function scriptSources(): string[] {
    return readdirSync(join(ROOT_DIR, 'scripts'), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .map((file) => join('scripts', file));
  }

  test('no rm or rmSync call passes maxRetries, which Bun ignores', () => {
    // Bun throws EBUSY at once whatever `maxRetries` says, so the option reads as a retry and
    // is none. `removeTreeWithRetry` is the retry.
    const call = /\brm(?:Sync)?\([^;]*?\bmaxRetries\b/s;
    // This file names the pattern it forbids.
    const offenders = scriptSources().filter(
      (file) => !file.endsWith('remove-tree.unit.test.ts') && call.test(readText(file))
    );

    expect(
      offenders,
      `(scripts removals): expected removeTreeWithRetry in place of rm(…, { maxRetries }) | received: ${offenders.join(', ')}`
    ).toEqual([]);
  });
});
