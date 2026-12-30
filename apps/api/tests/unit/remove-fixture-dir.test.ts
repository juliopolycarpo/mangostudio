import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import type { RemovalRetryDependencies } from '../support/github-fixture-cleanup';
import {
  type FixtureDirectory,
  removeFixtureDir,
  removeFixtureDirSync,
  removeTrackedFixtureDirs,
  type SyncRemovalDependencies,
  useFixtureDirs,
} from '../support/remove-fixture-dir';

/** A file system that refuses removal with `code` for the first `refusals` attempts, per path. */
class RefusingFixtureFileSystem implements RemovalRetryDependencies {
  clock = 0;
  readonly attempts = new Map<string, number>();

  constructor(
    private readonly refusals: (path: string) => number,
    private readonly code = 'EBUSY'
  ) {}

  remove = (path: string): Promise<void> => {
    const attempt = (this.attempts.get(path) ?? 0) + 1;
    this.attempts.set(path, attempt);
    if (attempt <= this.refusals(path)) {
      return Promise.reject(
        Object.assign(new Error(`${this.code}: resource busy or locked, rm '${path}'`), {
          code: this.code,
        })
      );
    }
    return Promise.resolve();
  };
  sleep = (milliseconds: number): Promise<void> => {
    this.clock += milliseconds;
    return Promise.resolve();
  };
  now = (): number => this.clock;
  describeHolders = (): Promise<string> => Promise.resolve('controlled holder');
  onRecovered = (): void => {};
}

const WORK: FixtureDirectory = { role: 'fake-gh-build', path: '/controlled/work' };

describe('removeFixtureDir', () => {
  it('succeeds once EBUSY clears within the retry window', async () => {
    const fileSystem = new RefusingFixtureFileSystem(() => 3);

    await removeFixtureDir(WORK, fileSystem);

    expect(fileSystem.attempts.get(WORK.path)).toBe(4);
  });

  it('names the role, path and errno when removal never succeeds', async () => {
    const fileSystem = new RefusingFixtureFileSystem(() => Infinity, 'EPERM');

    const error = (await removeFixtureDir(WORK, fileSystem).catch((cause: unknown) => cause)) as
      Error | undefined;

    expect(error, 'expected a rejection | received: resolved').toBeInstanceOf(Error);
    expect(error?.message).toContain('fake-gh-build fixture');
    expect(error?.message).toContain('/controlled/work');
    expect(error?.message).toContain('EPERM');
  });

  it('does not retry an error that is not a transient Windows refusal', async () => {
    const fileSystem = new RefusingFixtureFileSystem(() => Infinity, 'EACCES');

    const error = (await removeFixtureDir(WORK, fileSystem).catch((cause: unknown) => cause)) as
      Error | undefined;

    expect(fileSystem.attempts.get(WORK.path)).toBe(1);
    expect(error?.message).toContain('EACCES');
  });
});

describe('removeTrackedFixtureDirs', () => {
  it('untracks removed directories and keeps the failed one tracked', async () => {
    const stuck: FixtureDirectory = { role: 'capture-root', path: '/controlled/stuck' };
    const fine: FixtureDirectory = { role: 'workdir', path: '/controlled/fine' };
    const tracked = [stuck, fine];
    const fileSystem = new RefusingFixtureFileSystem((path) =>
      path === stuck.path ? Infinity : 0
    );

    const error = (await removeTrackedFixtureDirs(tracked, fileSystem).catch(
      (cause: unknown) => cause
    )) as AggregateError | undefined;

    expect(error, 'expected an AggregateError | received: resolved').toBeInstanceOf(AggregateError);
    expect(error?.message).toContain('capture-root fixture');
    expect(
      tracked,
      `expected only the stuck directory tracked | received: ${JSON.stringify(tracked)}`
    ).toEqual([stuck]);
    expect(fileSystem.attempts.get(fine.path)).toBe(1);
  });
});

describe('useFixtureDirs', () => {
  const made = { each: '', file: '' };

  // Hooks check the removals, not later tests, so the result does not depend on test order.
  // An outer hook runs after every hook of the inner scope.
  afterAll(() => {
    expect(existsSync(made.file), `expected removal of ${made.file} with its scope`).toBe(false);
  });

  describe('a scope that makes directories', () => {
    // Registered above the 'all' hook, so it runs before that hook removes the directory.
    afterAll(() => {
      expect(existsSync(made.file), `expected ${made.file} kept until its scope ends`).toBe(true);
    });
    const makeEachDir = useFixtureDirs('each-role');
    const makeFileDir = useFixtureDirs('file-role', 'all');
    // Registered below the 'each' hook, so it runs after that hook.
    afterEach(() => {
      expect(existsSync(made.each), `expected removal of ${made.each} after the test`).toBe(false);
      expect(existsSync(made.file), `expected ${made.file} kept after the test`).toBe(true);
    });

    it('creates distinct directories named after the role or the given prefix, then removes them', () => {
      made.each = makeEachDir();
      made.file = makeFileDir('chosen-');
      writeFileSync(join(made.each, 'content.txt'), 'x');

      expect(basename(made.each)).toMatch(/^each-role-/);
      expect(basename(made.file)).toMatch(/^chosen-/);
      expect(makeEachDir()).not.toBe(made.each);
    });
  });
});

/** A synchronous file system that refuses removal with `code` for the first `refusals` attempts. */
class RefusingSyncFixtureFileSystem implements SyncRemovalDependencies {
  clock = 0;
  attempts = 0;

  constructor(
    private readonly refusals: number,
    private readonly code = 'EBUSY'
  ) {}

  remove = (path: string): void => {
    this.attempts += 1;
    if (this.attempts <= this.refusals) {
      throw Object.assign(new Error(`${this.code}: resource busy or locked, rm '${path}'`), {
        code: this.code,
      });
    }
  };
  sleep = (milliseconds: number): void => {
    this.clock += milliseconds;
  };
  now = (): number => this.clock;
}

describe('removeFixtureDirSync', () => {
  it('succeeds once EBUSY clears within the retry window', () => {
    const fileSystem = new RefusingSyncFixtureFileSystem(3);

    removeFixtureDirSync(WORK, fileSystem);

    expect(fileSystem.attempts).toBe(4);
  });

  it('names the role, path and errno when removal never succeeds', () => {
    const fileSystem = new RefusingSyncFixtureFileSystem(Infinity, 'EPERM');

    expect(() => removeFixtureDirSync(WORK, fileSystem)).toThrow(
      /fake-gh-build fixture "\/controlled\/work": expected removal \| received EPERM/
    );
  });

  it('does not retry an error that is not a transient Windows refusal', () => {
    const fileSystem = new RefusingSyncFixtureFileSystem(Infinity, 'EACCES');

    expect(() => removeFixtureDirSync(WORK, fileSystem)).toThrow('EACCES');
    expect(fileSystem.attempts).toBe(1);
  });
});
