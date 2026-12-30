import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { runGit } from '../../../../src/modules/git/infrastructure/git-cli';
import { runGh } from '../../../../src/modules/github/infrastructure/gh-cli';
import type { RuntimeClient } from '../../../../src/services/runtime-client';
import {
  getRuntimeClient,
  RuntimeConnectionManager,
  setRuntimeConnectionManagerForTests,
} from '../../../../src/services/runtime-client/runtime-connection-manager';
import type { ManagedRuntimeConnection } from '../../../../src/services/runtime-client/runtime-connector';
import { openFsCall } from '../../../../src/services/tools/builtin/_fs-utils';
import { buildShellTool } from '../../../../src/services/tools/builtin/_shell-tool';
import type { ToolContext } from '../../../../src/services/tools/types';
import { TEST_RUNTIME_MANIFEST } from '../../../support/runtime-fixture';

const USER_ID = 'user-1';
const ENVIRONMENT_ID = 'devbox';

/** A machine that starts connecting and answers only when the test says so. */
class SlowMachine {
  readonly client = { manifest: TEST_RUNTIME_MANIFEST } as RuntimeClient;
  readonly #answer = Promise.withResolvers<ManagedRuntimeConnection>();
  readonly #asked = Promise.withResolvers<void>();
  attempts = 0;
  /** Resolves once the hub has begun to connect. */
  readonly asked = this.#asked.promise;

  readonly manager = new RuntimeConnectionManager({
    resolveEnvironment: () =>
      Promise.resolve({
        id: ENVIRONMENT_ID,
        userId: USER_ID,
        name: 'Devbox',
        transportKind: 'stdio' as const,
        config: {},
        enabled: true,
      }),
    recordTransition: () => undefined,
    connectors: {
      stdio: () => {
        this.attempts += 1;
        this.#asked.resolve();
        return this.#answer.promise;
      },
    },
  });

  answer(): void {
    this.#answer.resolve({ client: this.client, close: () => undefined });
  }
}

/** How a call ended, or that it was still waiting. */
function outcomeOf(call: Promise<unknown>): Promise<string> {
  return Promise.race([
    call.then(
      () => 'finished',
      (error: Error) => `${error.name}: ${error.message}`
    ),
    Bun.sleep(1_000).then(() => 'still waiting for the machine'),
  ]);
}

describe('stopping a call while its machine is still connecting', () => {
  let machine: SlowMachine;

  beforeEach(() => {
    machine = new SlowMachine();
    setRuntimeConnectionManagerForTests(machine.manager);
  });

  afterEach(async () => {
    machine.answer();
    await machine.manager.closeAll();
    setRuntimeConnectionManagerForTests(undefined);
  });

  const scope = { userId: USER_ID, environmentId: ENVIRONMENT_ID };
  const toolContext = (signal: AbortSignal): ToolContext => ({
    ...scope,
    chatId: 'chat-1',
    parameters: {},
    signal,
  });
  const calls: [string, (signal: AbortSignal) => Promise<unknown>][] = [
    [
      'a shell command',
      (signal) =>
        Promise.resolve(buildShellTool('bash').execute({ command: 'true' }, toolContext(signal))),
    ],
    ['a file tool', (signal) => openFsCall(toolContext(signal))],
    ['a Git command', (signal) => runGit(['status'], { ...scope, cwd: '/work', signal })],
    ['a GitHub command', (signal) => runGh(['pr', 'view'], { ...scope, cwd: '/work', signal })],
  ];

  it.each(calls)('ends %s at once', async (_name, start) => {
    const stop = new AbortController();
    const outcome = outcomeOf(start(stop.signal));
    await machine.asked;
    stop.abort();
    expect(await outcome).toMatch(/abort|Stopped while the environment was connecting/i);
  });

  it('keeps the attempt for the next caller', async () => {
    const stop = new AbortController();
    const stopped = outcomeOf(getRuntimeClient(USER_ID, ENVIRONMENT_ID, stop.signal));
    await machine.asked;
    const other = getRuntimeClient(USER_ID, ENVIRONMENT_ID);
    stop.abort();
    expect(await stopped).toContain('AbortError');

    machine.answer();
    expect(await other).toBe(machine.client);
    expect(machine.attempts).toBe(1);
  });
});
