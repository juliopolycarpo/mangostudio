import { describe, expect, it } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { RuntimeConnectionLease } from '../../../src/services/runtime-client/runtime-connection-manager';
import { useFixtureDirs } from '../../support/remove-fixture-dir';
import {
  createRuntimeReaper,
  type ReapableRuntimeConnections,
} from '../../support/setup/runtime-reaper';

class FakeRuntimeConnections implements ReapableRuntimeConnections {
  readonly #held = new Map<string, RuntimeConnectionLease>();
  #revision = 0;

  open(userId: string): void {
    this.#revision += 1;
    this.#held.set(userId, { userId, environmentId: 'local', revision: this.#revision });
  }

  users(): string[] {
    return [...this.#held.keys()];
  }

  heldConnections(): RuntimeConnectionLease[] {
    return [...this.#held.values()];
  }

  releaseConnection(lease: RuntimeConnectionLease): Promise<void> {
    if (this.#held.get(lease.userId)?.revision === lease.revision) this.#held.delete(lease.userId);
    return Promise.resolve();
  }
}

function setup() {
  const connections = new FakeRuntimeConnections();
  let file = 'a.test.ts';
  const reaper = createRuntimeReaper(
    () => connections,
    () => file
  );
  return {
    connections,
    reaper,
    runFile: (name: string) => {
      file = name;
    },
  };
}

const REAPER = join(import.meta.dir, '../../support/setup/runtime-reaper.ts');

/** A preload that wires the real reaper over connections that are only names. */
const PRELOAD = `
import { afterEach, beforeEach } from 'bun:test';
import { createRuntimeReaper } from ${JSON.stringify(REAPER)};
const held = new Set();
globalThis.open = (userId) => held.add(userId);
globalThis.held = () => [...held];
const reaper = createRuntimeReaper(
  () => ({
    heldConnections: () => [...held].map((userId) => ({ userId, environmentId: 'local', revision: 1 })),
    releaseConnection: (lease) => Promise.resolve(void held.delete(lease.userId)),
  }),
  () => Bun.main
);
beforeEach(() => reaper.beforeTest());
afterEach(() => reaper.afterTest());
`;

const FIRST_FILE = `
import { test } from 'bun:test';
test('opens', () => open('first-test'));
test('still holds it', () => require('node:fs').writeFileSync('first.json', JSON.stringify(held())));
`;

const SECOND_FILE = `
import { beforeAll, test } from 'bun:test';
beforeAll(() => open('second-before-all'));
test('sees', () => require('node:fs').writeFileSync('second.json', JSON.stringify(held())));
`;

const makeFixtureDir = useFixtureDirs('runtime-reaper');

describe('test runtime reaper', () => {
  it('keeps what a file opened until the next file runs its first test', async () => {
    const { connections, reaper, runFile } = setup();
    await reaper.beforeTest();
    connections.open('file-a');
    reaper.afterTest();
    await reaper.beforeTest();
    expect(connections.users()).toEqual(['file-a']);
    reaper.afterTest();

    runFile('b.test.ts');
    connections.open('file-b-before-all');
    await reaper.beforeTest();

    expect(connections.users()).toEqual(['file-b-before-all']);
  });

  it('closes a connection opened between two files one file later', async () => {
    const { connections, reaper, runFile } = setup();
    await reaper.beforeTest();
    reaper.afterTest();
    connections.open('after-all');

    runFile('b.test.ts');
    await reaper.beforeTest();
    reaper.afterTest();
    runFile('c.test.ts');
    await reaper.beforeTest();

    expect(connections.users()).toEqual([]);
  });

  // The reaper rests on two things Bun does: `Bun.main` names the running file, and a file's
  // `beforeAll` runs before the preload's first `beforeEach` for it.
  it('does so under the hooks of a real unisolated run', async () => {
    const path = makeFixtureDir();
    writeFileSync(join(path, 'preload.js'), PRELOAD);
    writeFileSync(join(path, 'a.test.js'), FIRST_FILE);
    writeFileSync(join(path, 'b.test.js'), SECOND_FILE);
    const run = Bun.spawn(
      [process.execPath, 'test', '--preload', './preload.js', './a.test.js', './b.test.js'],
      { cwd: path, stdout: 'ignore', stderr: 'pipe' }
    );
    const [exitCode, stderr] = await Promise.all([run.exited, new Response(run.stderr).text()]);
    expect(exitCode, `expected bun test exit: 0 | received: ${exitCode} | ${stderr}`).toBe(0);

    const read = (name: string): unknown => JSON.parse(readFileSync(join(path, name), 'utf8'));
    expect(read('first.json')).toEqual(['first-test']);
    expect(read('second.json')).toEqual(['second-before-all']);
  });

  it('closes everything at the end', async () => {
    const { connections, reaper } = setup();
    connections.open('after-all');

    await reaper.releaseAll();

    expect(connections.users()).toEqual([]);
  });

  it('does nothing while no manager exists', async () => {
    const reaper = createRuntimeReaper(
      () => undefined,
      () => 'a.test.ts'
    );

    await reaper.beforeTest();
    reaper.afterTest();
    await expect(reaper.releaseAll()).resolves.toBeUndefined();
  });
});
