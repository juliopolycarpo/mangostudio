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
import { buildShellTool } from '../../../../src/services/tools/builtin/_shell-tool';
import { TODO_WRITE_TOOL_NAME } from '../../../../src/services/tools/builtin/todo';
import { buildToolExecutionTimeoutDescriptor } from '../../../../src/services/tools/execution-timeout';
import { clearRegistry, getAllTools, registerTool } from '../../../../src/services/tools/registry';
import type { RegisteredTool } from '../../../../src/services/tools/types';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';
import { isShellAvailable } from '../../../support/shell-availability';
import { waitUntil } from '../../../support/wait-until';

const hasBash = isShellAvailable('bash');
const bunExecutable =
  process.platform === 'win32' ? process.execPath.replaceAll('\\', '/') : process.execPath;

function nativeChildCommand(pidFilename: string): string {
  return renderShellCommand([
    bunExecutable,
    '-e',
    `await Bun.write(${JSON.stringify(pidFilename)}, String(process.pid) + "\\n"); await Bun.sleep(10000);`,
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

function snapshotRegistry(): RegisteredTool[] {
  return getAllTools().map((tool) => ({
    definition: { ...tool.definition },
    settings: { ...tool.settings, parameterDescriptors: [...tool.settings.parameterDescriptors] },
    execute: tool.execute,
    buildDefinition: tool.buildDefinition,
  }));
}

function restoreRegistry(snapshot: RegisteredTool[]): void {
  clearRegistry();
  for (const tool of snapshot) {
    registerTool(tool);
  }
}

async function collectProgress(
  run: AsyncIterable<ToolExecutionProgressItem>
): Promise<ToolExecutionProgressItem[]> {
  const items: ToolExecutionProgressItem[] = [];
  for await (const item of run) items.push(item);
  return items;
}

describe('executeStandardToolCallsWithProgress timeouts', () => {
  let snapshot: RegisteredTool[];
  let tempDir: string;

  beforeEach(() => {
    snapshot = snapshotRegistry();
    tempDir = mkdtempSync(join(tmpdir(), 'tool-timeout-test-'));
    clearRegistry();
    registerTool(buildShellTool('bash'));
  });

  afterEach(() => {
    restoreRegistry(snapshot);
    removeFixtureDirSync({ role: 'standard-tool-execution', path: tempDir });
  });

  it.skipIf(!hasBash)(
    'returns a typed timeout error and kills the shell child process',
    async () => {
      const pidFile = join(tempDir, 'pid.txt');
      const settingsByToolName = new Map([
        [
          'bash',
          {
            enabled: true,
            parameters: {
              timeoutSeconds: 5,
              maxOutputBytes: 10_000,
              allowedEnvVars: [],
              deniedEnvVars: [],
            },
          },
        ],
      ]);

      const items = await collectProgress(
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
            settingsByToolName,
            allowedToolNames: new Set(['bash']),
          }
        )
      );

      const execution = items.find((item) => item.kind === 'execution');
      expect(execution?.kind).toBe('execution');
      if (execution?.kind !== 'execution') return;

      expect(execution.execution.isError).toBe(true);
      expect(execution.execution.resultStr.toLowerCase()).toContain('timed out');

      await waitUntil(
        () => existsSync(pidFile) && /^[1-9]\d*\n$/.test(readFileSync(pidFile, 'utf8')),
        `the native child PID file at "${pidFile}"`,
        5_000
      );
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      expect(() => process.kill(pid, 0)).toThrow();
    },
    15_000
  );

  it.skipIf(!hasBash)(
    'returns an abort error without a timeout message when cancelled early',
    async () => {
      const controller = new AbortController();
      const pidFile = join(tempDir, 'pid-abort.txt');
      const settingsByToolName = new Map([
        [
          'bash',
          {
            enabled: true,
            parameters: {
              timeoutSeconds: 30,
              maxOutputBytes: 10_000,
              allowedEnvVars: [],
              deniedEnvVars: [],
            },
          },
        ],
      ]);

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
          settingsByToolName,
          allowedToolNames: new Set(['bash']),
          signal: controller.signal,
        }
      );
      const itemsPromise = collectProgress(run);
      try {
        await waitUntil(
          () => existsSync(pidFile) && /^[1-9]\d*\n$/.test(readFileSync(pidFile, 'utf8')),
          `the native child PID file at "${pidFile}"`,
          5_000
        );
        const pid = Number(readFileSync(pidFile, 'utf8').trim());
        expect(Number.isInteger(pid) && pid > 0).toBe(true);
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
    15_000
  );
});

describe('executeStandardToolCallsWithProgress time budget', () => {
  const BUDGET_TOOL_NAME = 'budgeted_fixture';
  let snapshot: RegisteredTool[];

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

  beforeEach(() => {
    snapshot = snapshotRegistry();
    clearRegistry();
    registerBudgetTool();
  });

  afterEach(() => {
    restoreRegistry(snapshot);
  });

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
  let snapshot: RegisteredTool[];

  beforeEach(() => {
    snapshot = snapshotRegistry();
    clearRegistry();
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

  afterEach(() => {
    restoreRegistry(snapshot);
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
