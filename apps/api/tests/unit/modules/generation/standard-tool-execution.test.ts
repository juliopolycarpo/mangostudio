import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RemoteError, RESERVED_ERROR_CODES } from '@mangostudio/protocol';
import { renderShellCommand } from '@mangostudio/shared/environments';

import {
  classifyMcpElicitationCancelReason,
  executeStandardToolCallsWithProgress,
  type ToolExecutionProgressItem,
} from '../../../../src/modules/generation/application/standard-tool-execution';
import { getRuntimeConnectionManager } from '../../../../src/services/runtime-client/runtime-connection-manager';
import { buildShellTool } from '../../../../src/services/tools/builtin/_shell-tool';
import { TODO_WRITE_TOOL_NAME } from '../../../../src/services/tools/builtin/todo';
import { buildToolExecutionTimeoutDescriptor } from '../../../../src/services/tools/execution-timeout';
import { clearRegistry, registerTool } from '../../../../src/services/tools/registry';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';
import { useIsolatedToolRegistry } from '../../../support/setup/tool-registry-baseline';
import { isShellAvailable } from '../../../support/shell-availability';
import { waitUntil } from '../../../support/wait-until';

const hasBash = isShellAvailable('bash');
const bunExecutable =
  process.platform === 'win32' ? process.execPath.replaceAll('\\', '/') : process.execPath;

/**
 * How long a call may take to end or to start its child. It covers a Local runtime that does not
 * start: the hub gives up on it after 30 seconds on Windows, and its error then says more than a
 * test timeout. In runs 51759744102 and 51763096594 a call got no answer for 15 seconds on the
 * Windows runner, for a reason not found yet. The 5 seconds of the shell never fired there, so a
 * slow Git Bash does not explain it; a usual run needs 0.2 seconds besides those 5.
 */
const CALL_LIMIT_MS = 45_000;
const TEST_LIMIT_MS = CALL_LIMIT_MS + 15_000;

/** What the hub knows about the machine the call runs on, for a call that does not end. */
function describeLocalConnection(): string {
  const { state, handshaking, errorCode } = getRuntimeConnectionManager().getStatus(
    'user-1',
    'local'
  );
  return `Local connection: ${JSON.stringify({ state, handshaking, errorCode })}`;
}

/** `call`'s result, or an error that says whether Local was connected when the time was up. */
async function endedCall<T>(call: Promise<T>): Promise<T> {
  const timeUp = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    timeUp.reject(
      new Error(
        `expected the tool call to end | received: still running after ${CALL_LIMIT_MS}ms; ${describeLocalConnection()}`
      )
    );
  }, CALL_LIMIT_MS);
  try {
    return await Promise.race([call, timeUp.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** The id the child wrote, or null while it has not finished writing it. */
function readChildPid(pidFile: string): number | null {
  if (!existsSync(pidFile)) return null;
  const written = /^([1-9]\d*)\n$/.exec(readFileSync(pidFile, 'utf8'));
  return written && Number(written[1]);
}

function nativeChildCommand(pidFilename: string): string {
  return renderShellCommand([
    bunExecutable,
    '-e',
    `await Bun.write(${JSON.stringify(pidFilename)}, String(process.pid) + "\\n"); await Bun.sleep(${2 * TEST_LIMIT_MS});`,
  ]);
}

function bashSettings(timeoutSeconds: number) {
  return new Map([
    [
      'bash',
      {
        enabled: true,
        parameters: {
          timeoutSeconds,
          maxOutputBytes: 10_000,
          allowedEnvVars: [],
          deniedEnvVars: [],
        },
      },
    ],
  ]);
}

/** The shape an MCP failure reaches the hub in: classified by the runtime. */
function mcpFailure(failure: 'timeout' | 'server_closed', message: string): RemoteError {
  return new RemoteError('INTERNAL', message, {
    kind: 'mcp_call',
    serverSlug: 'fixture',
    mcpFailure: failure,
  });
}

describe('classifyMcpElicitationCancelReason', () => {
  it('distinguishes timeouts, closed sessions, and other tool failures', () => {
    expect(classifyMcpElicitationCancelReason(mcpFailure('timeout', 'timed out'))).toBe(
      'tool_timeout'
    );
    expect(classifyMcpElicitationCancelReason(mcpFailure('server_closed', 'closed'))).toBe(
      'server_closed'
    );
    expect(classifyMcpElicitationCancelReason(new Error('tool failed'))).toBe('tool_failed');
  });

  it('reports a runtime lost mid-call as a closed session, never a bare failure', () => {
    expect(
      classifyMcpElicitationCancelReason(
        new RemoteError(RESERVED_ERROR_CODES.UNAVAILABLE, 'Runtime connection was closed.')
      )
    ).toBe('server_closed');
  });

  it('prefers turn abort over MCP timeout classification', () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    expect(classifyMcpElicitationCancelReason(abortError)).toBe('turn_aborted');

    const parent = new AbortController();
    parent.abort();
    expect(
      classifyMcpElicitationCancelReason(mcpFailure('timeout', 'timed out'), parent.signal)
    ).toBe('turn_aborted');

    expect(classifyMcpElicitationCancelReason(mcpFailure('timeout', 'timed out'))).toBe(
      'tool_timeout'
    );
  });
});

async function collectProgress(
  run: AsyncIterable<ToolExecutionProgressItem>
): Promise<ToolExecutionProgressItem[]> {
  const items: ToolExecutionProgressItem[] = [];
  for await (const item of run) items.push(item);
  return items;
}

describe('executeStandardToolCallsWithProgress timeouts', () => {
  let tempDir: string;

  useIsolatedToolRegistry(() => registerTool(buildShellTool('bash')));

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'tool-timeout-test-'));
  });

  afterEach(() => {
    removeFixtureDirSync({ role: 'standard-tool-execution', path: tempDir });
  });

  it.skipIf(!hasBash)(
    'returns a typed timeout error and kills the shell child process',
    async () => {
      const pidFile = join(tempDir, 'pid.txt');
      const items = await endedCall(
        collectProgress(
          executeStandardToolCallsWithProgress(
            [
              [
                'call-1',
                {
                  name: 'bash',
                  argsStr: JSON.stringify({
                    command: nativeChildCommand('pid.txt'),
                    cwd: tempDir,
                  }),
                },
              ],
            ],
            {
              userId: 'user-1',
              chatId: 'chat-1',
              environmentId: 'local',
              settingsByToolName: bashSettings(5),
              allowedToolNames: new Set(['bash']),
            }
          )
        )
      );

      const execution = items.find((item) => item.kind === 'execution');
      expect(execution?.kind).toBe('execution');
      if (execution?.kind !== 'execution') return;
      expect(execution.execution.resultStr.toLowerCase()).toContain('timed out');
      expect(execution.execution.isError).toBe(true);

      const pid = readChildPid(pidFile);
      if (pid === null) throw new Error(`expected the child's id in ${pidFile} | received: none`);
      expect(() => process.kill(pid, 0)).toThrow();
    },
    TEST_LIMIT_MS
  );

  function runBash(command: string, timeoutSeconds: number, signal?: AbortSignal) {
    return endedCall(
      collectProgress(
        executeStandardToolCallsWithProgress(
          [['call-output', { name: 'bash', argsStr: JSON.stringify({ command, cwd: tempDir }) }]],
          {
            userId: 'user-1',
            chatId: 'chat-1',
            environmentId: 'local',
            settingsByToolName: bashSettings(timeoutSeconds),
            allowedToolNames: new Set(['bash']),
            signal,
          }
        )
      )
    ).then((items) => {
      const item = items.find((candidate) => candidate.kind === 'execution');
      return item?.kind === 'execution' ? (JSON.parse(item.execution.resultStr) as unknown) : null;
    });
  }

  it.skipIf(!hasBash)(
    'keeps what a command printed before its time limit',
    async () => {
      expect(await runBash('echo built step 1; echo warn >&2; sleep 60', 5)).toEqual({
        error: 'Command timed out after 5 seconds.',
        stdout: 'built step 1\n',
        stderr: 'warn\n',
      });
    },
    TEST_LIMIT_MS
  );

  it.skipIf(!hasBash)(
    'keeps the output within its size limit and says when it is cut',
    async () => {
      const result = await runBash('head -c 20000 /dev/zero | tr "\\0" x; sleep 60', 5);
      expect(result).toEqual({
        error: 'Command timed out after 5 seconds.',
        stdout: 'x'.repeat(10_000),
        stderr: '',
        truncated: true,
      });
    },
    TEST_LIMIT_MS
  );

  it.skipIf(!hasBash)(
    'keeps what a command printed before the user stopped it',
    async () => {
      const controller = new AbortController();
      const started = join(tempDir, 'started.txt');
      const run = runBash('echo built step 1; echo > started.txt; sleep 60', 60, controller.signal);
      try {
        await waitUntil(() => existsSync(started), `the marker at "${started}"`, CALL_LIMIT_MS);
        controller.abort();
        expect(await run).toEqual({
          error: 'Command stopped before it finished.',
          stdout: 'built step 1\n',
          stderr: '',
        });
      } finally {
        controller.abort();
        await run;
      }
    },
    2 * TEST_LIMIT_MS
  );

  it.skipIf(!hasBash)(
    'returns an abort error without a timeout message when cancelled early',
    async () => {
      const controller = new AbortController();
      const pidFile = join(tempDir, 'pid-abort.txt');
      const run = executeStandardToolCallsWithProgress(
        [
          [
            'call-abort',
            {
              name: 'bash',
              argsStr: JSON.stringify({
                command: nativeChildCommand('pid-abort.txt'),
                cwd: tempDir,
              }),
            },
          ],
        ],
        {
          userId: 'user-1',
          chatId: 'chat-1',
          environmentId: 'local',
          settingsByToolName: bashSettings((2 * TEST_LIMIT_MS) / 1000),
          allowedToolNames: new Set(['bash']),
          signal: controller.signal,
        }
      );
      let endedEarly: ToolExecutionProgressItem | undefined;
      const itemsPromise = collectProgress(run).then((items) => {
        endedEarly = items.at(-1);
        return items;
      });
      try {
        await waitUntil(
          () => {
            if (endedEarly) {
              throw new Error(
                `expected the call to run until it is cancelled | received: ${JSON.stringify(endedEarly)}`
              );
            }
            return readChildPid(pidFile) !== null;
          },
          `the native child PID file at "${pidFile}"`,
          CALL_LIMIT_MS,
          describeLocalConnection
        );
        const pid = Number(readChildPid(pidFile));
        expect(() => process.kill(pid, 0)).not.toThrow();
        controller.abort();

        const items = await itemsPromise;
        const execution = items.find((item) => item.kind === 'execution');
        expect(execution?.kind).toBe('execution');
        if (execution?.kind !== 'execution') return;

        expect(execution.execution.isError).toBe(true);
        expect(execution.execution.resultStr.toLowerCase()).not.toContain('timed out');
        expect(execution.execution.execution).toMatchObject({
          status: 'cancelled',
          reasonCode: 'user_cancelled',
        });
        expect(() => process.kill(pid, 0)).toThrow();
      } finally {
        controller.abort();
        await itemsPromise;
      }
    },
    TEST_LIMIT_MS
  );
});

describe('executeStandardToolCallsWithProgress time budget', () => {
  const BUDGET_TOOL_NAME = 'budgeted_fixture';

  /** A builtin that declares the shared timeout parameter and returns at once. */
  function registerBudgetTool(): void {
    registerTool({
      definition: { name: BUDGET_TOOL_NAME, description: 'Returns at once', parameters: {} },
      settings: {
        title: 'Budgeted',
        description: 'Returns at once',
        category: 'system',
        enabledByDefault: true,
        canDisable: true,
        defaultParameters: { timeoutSeconds: 12 },
        parameterDescriptors: [buildToolExecutionTimeoutDescriptor()],
      },
      execute: () => Promise.resolve({ ok: true }),
    });
  }

  async function runBudgetTool(timeoutSeconds: number) {
    const items = await collectProgress(
      executeStandardToolCallsWithProgress(
        [['budget-1', { name: BUDGET_TOOL_NAME, argsStr: '{}' }]],
        {
          userId: 'user-1',
          chatId: 'chat-1',
          environmentId: 'local',
          settingsByToolName: new Map([
            [BUDGET_TOOL_NAME, { enabled: true, parameters: { timeoutSeconds } }],
          ]),
          allowedToolNames: new Set([BUDGET_TOOL_NAME]),
        }
      )
    );
    return items.flatMap((item) =>
      item.kind === 'event' && item.event.type === 'tool_execution' ? [item.event.execution] : []
    );
  }

  useIsolatedToolRegistry(registerBudgetTool);

  it('stamps the configured limit on the running and terminal snapshots, not the queued one', async () => {
    const snapshots = await runBudgetTool(45);

    expect(snapshots.map((execution) => [execution.status, execution.timeoutMs])).toEqual([
      ['queued', undefined],
      ['running', 45_000],
      ['succeeded', 45_000],
    ]);
  });

  it('records no limit on a call rejected by policy before it started', async () => {
    const items = await collectProgress(
      executeStandardToolCallsWithProgress(
        [['budget-2', { name: BUDGET_TOOL_NAME, argsStr: '{}' }]],
        {
          userId: 'user-1',
          chatId: 'chat-1',
          environmentId: 'local',
          settingsByToolName: new Map(),
          allowedToolNames: new Set(),
        }
      )
    );
    const execution = items.find((item) => item.kind === 'execution');
    expect(execution?.kind).toBe('execution');
    if (execution?.kind !== 'execution') return;
    expect(execution.execution.execution).toMatchObject({
      status: 'failed',
      reasonCode: 'not_allowed',
    });
    expect(execution.execution.execution.timeoutMs).toBeUndefined();
  });

  it("stamps the tool's declared retry policy on the running and terminal snapshots", async () => {
    const snapshots = await runBudgetTool(45);

    // `budgeted_fixture` declares nothing, so it gets the cautious default.
    expect(snapshots.map((execution) => [execution.status, execution.retrySafety])).toEqual([
      ['queued', undefined],
      ['running', 'confirmation_required'],
      ['succeeded', 'confirmation_required'],
    ]);
  });

  it('stamps safe_read for a tool that declares itself a read', async () => {
    clearRegistry();
    registerTool({
      definition: { name: 'declared_read_fixture', description: 'Reads', parameters: {} },
      settings: {
        title: 'Declared read',
        description: 'Reads',
        category: 'system',
        enabledByDefault: true,
        canDisable: true,
        retrySafety: 'safe_read',
        defaultParameters: {},
        parameterDescriptors: [],
      },
      execute: () => Promise.resolve({ ok: true }),
    });
    const items = await collectProgress(
      executeStandardToolCallsWithProgress(
        [['read-1', { name: 'declared_read_fixture', argsStr: '{}' }]],
        {
          userId: 'user-1',
          chatId: 'chat-1',
          environmentId: 'local',
          settingsByToolName: new Map(),
          allowedToolNames: new Set(['declared_read_fixture']),
        }
      )
    );
    const running = items.flatMap((item) =>
      item.kind === 'event' &&
      item.event.type === 'tool_execution' &&
      item.event.execution.status === 'running'
        ? [item.event.execution]
        : []
    );
    expect(running.map((execution) => execution.retrySafety)).toEqual(['safe_read']);
  });

  it('records no retry policy on a call rejected by policy before it started', async () => {
    const items = await collectProgress(
      executeStandardToolCallsWithProgress(
        [['budget-3', { name: BUDGET_TOOL_NAME, argsStr: '{}' }]],
        {
          userId: 'user-1',
          chatId: 'chat-1',
          environmentId: 'local',
          settingsByToolName: new Map(),
          allowedToolNames: new Set(),
        }
      )
    );
    const execution = items.find((item) => item.kind === 'execution');
    if (execution?.kind !== 'execution') throw new Error('expected an execution item');
    expect(execution.execution.execution.retrySafety).toBeUndefined();
  });
});

describe('executeStandardToolCallsWithProgress result shaping', () => {
  useIsolatedToolRegistry(() => {
    registerTool({
      definition: {
        name: TODO_WRITE_TOOL_NAME,
        description: 'Return a malformed todo result',
        parameters: {},
      },
      settings: {
        title: 'Todo',
        description: 'Return a malformed todo result',
        category: 'system',
        enabledByDefault: true,
        canDisable: true,
        defaultParameters: {},
        parameterDescriptors: [],
      },
      execute: () => Promise.resolve(null),
    });
  });

  it('fails the lifecycle when a successful tool result cannot be shaped', async () => {
    const items = [];
    for await (const item of executeStandardToolCallsWithProgress(
      [['todo-1', { name: TODO_WRITE_TOOL_NAME, argsStr: '{}' }]],
      {
        userId: 'user-1',
        chatId: 'chat-1',
        environmentId: 'local',
        settingsByToolName: new Map(),
        allowedToolNames: new Set([TODO_WRITE_TOOL_NAME]),
      }
    )) {
      items.push(item);
    }

    const statuses = items.flatMap((item) =>
      item.kind === 'event' && item.event.type === 'tool_execution'
        ? [item.event.execution.status]
        : []
    );
    expect(statuses).toEqual(['queued', 'running', 'failed']);

    const execution = items.find((item) => item.kind === 'execution');
    expect(execution?.kind).toBe('execution');
    if (execution?.kind !== 'execution') return;
    expect(execution.execution).toMatchObject({
      isError: true,
      result: { error: expect.any(String) },
      execution: { status: 'failed', reasonCode: 'execution_error' },
    });
  });
});
