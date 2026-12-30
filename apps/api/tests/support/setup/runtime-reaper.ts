/**
 * Closes the runtime connections that finished test files leave behind. The manager keeps one per
 * `(user, environment)` for the life of the process, and every test user brings its own Local
 * runtime child, so the unisolated integration lane would hold them all until it ends.
 *
 * What a file holds when its last test ends is closed when the next file runs its first test.
 * The end of the process (or of the isolate) closes what is left.
 *
 * A preload has no per-file `afterAll` (one registered there fires once per process without
 * `--isolate`), and closing after every test would start a new runtime for each test of a file
 * that shares a user.
 */

import type {
  RuntimeConnectionLease,
  RuntimeConnectionManager,
} from '../../../src/services/runtime-client/runtime-connection-manager';

export type ReapableRuntimeConnections = Pick<
  RuntimeConnectionManager,
  'heldConnections' | 'releaseConnection'
>;

export interface RuntimeReaper {
  beforeTest(): Promise<void>;
  afterTest(): void;
  releaseAll(): Promise<void>;
}

/**
 * @param connections - The manager to reap, or `undefined` while nothing created one.
 * @param currentFile - Identifies the test file that is running.
 *
 * @example
 * const reaper = createRuntimeReaper(getOwnRuntimeConnectionManager, () => Bun.main);
 * beforeEach(() => reaper.beforeTest());
 * afterEach(() => reaper.afterTest());
 */
export function createRuntimeReaper(
  connections: () => ReapableRuntimeConnections | undefined,
  currentFile: () => string
): RuntimeReaper {
  let file: string | undefined;
  /**
   * Held when the last test ended. What the next file's `beforeAll` opens comes later, so it is
   * not in here.
   */
  let leftByLastTest: RuntimeConnectionLease[] = [];

  const held = (): RuntimeConnectionLease[] => connections()?.heldConnections() ?? [];
  const release = async (leases: readonly RuntimeConnectionLease[]): Promise<void> => {
    await Promise.all(leases.map((lease) => connections()?.releaseConnection(lease)));
  };

  return {
    async beforeTest() {
      const running = currentFile();
      if (running === file) return;
      file = running;
      const earlier = leftByLastTest;
      leftByLastTest = [];
      await release(earlier);
    },
    afterTest() {
      leftByLastTest = held();
    },
    async releaseAll() {
      await release(held());
    },
  };
}
