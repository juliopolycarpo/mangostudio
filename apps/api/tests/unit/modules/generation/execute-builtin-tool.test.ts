import { describe, expect, it } from 'bun:test';

import { executeBuiltinTool } from '../../../../src/modules/generation/application/execute-builtin-tool';
import { ToolExecutionTimedOutError } from '../../../../src/services/tools/execution-timeout';
import type { RegisteredTool, ToolContext } from '../../../../src/services/tools/types';

/** A tool with a `timeoutSeconds` setting that records the signal it was handed. */
class FakeSlowTool {
  signal: AbortSignal | undefined;

  constructor(
    private readonly name: string,
    private readonly work: (signal: AbortSignal) => Promise<unknown>,
    private readonly managesOwnTimeout = false
  ) {}

  run(timeoutSeconds: number, context: Partial<ToolContext> = {}): Promise<unknown> {
    const tool: RegisteredTool = {
      definition: { name: this.name, description: 'slow', parameters: {} },
      settings: {
        title: this.name,
        description: 'slow',
        category: 'system',
        enabledByDefault: true,
        canDisable: true,
        managesOwnTimeout: this.managesOwnTimeout,
        defaultParameters: {},
        parameterDescriptors: [
          {
            name: 'timeoutSeconds',
            label: 'Timeout',
            description: 'Timeout',
            type: 'number',
            required: true,
            defaultValue: timeoutSeconds,
          },
        ],
      },
      execute: (_args, toolContext) => {
        this.signal = toolContext.signal;
        return this.work(toolContext.signal as AbortSignal);
      },
    };
    return executeBuiltinTool(
      { tool, effectiveSettings: { enabled: true, parameters: { timeoutSeconds } } },
      {},
      { userId: 'user', chatId: 'chat', environmentId: 'local', parameters: {}, ...context }
    );
  }
}

const never = () => new Promise<never>(() => undefined);

describe('executeBuiltinTool', () => {
  it('ends a tool that outlasts its configured limit and aborts its signal', async () => {
    const tool = new FakeSlowTool('slow_tool', never);

    await expect(tool.run(0.02)).rejects.toThrow('Tool "slow_tool" timed out after 20ms');
    expect(tool.signal?.aborted).toBe(true);
  });

  it('lets the image tool return what it made before its deadline', async () => {
    const tool = new FakeSlowTool(
      'generate_image',
      (signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () =>
            // Settles late, as the real tool does after its deadline rejection.
            setTimeout(() => resolve({ reason: signal.reason }), 5)
          );
        })
    );

    const result = (await tool.run(0.02)) as { reason: unknown };

    expect(result.reason).toBeInstanceOf(ToolExecutionTimedOutError);
  });

  it('sets no deadline of its own for a tool that manages one', async () => {
    const parent = new AbortController();
    const tool = new FakeSlowTool(
      'shell_tool',
      // Settles after the configured limit, as a shell does while it reaps its child.
      () => new Promise((resolve) => setTimeout(() => resolve('reaped'), 30)),
      true
    );

    await expect(tool.run(0.01, { signal: parent.signal })).resolves.toBe('reaped');
    expect(tool.signal).toBe(parent.signal);
  });

  it('aborts a running tool when the caller stops, with the caller reason', async () => {
    const parent = new AbortController();
    const started = Promise.withResolvers<void>();
    const tool = new FakeSlowTool(
      'slow_tool',
      (signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve(signal.reason));
          started.resolve();
        })
    );
    const running = tool.run(5, { signal: parent.signal });
    await started.promise;

    parent.abort('stopped');

    await expect(running).resolves.toBe('stopped');
  });

  it("passes the caller's abort on to the tool", async () => {
    const parent = new AbortController();
    const tool = new FakeSlowTool('slow_tool', (signal) => Promise.resolve(signal.aborted));
    parent.abort();

    await expect(tool.run(5, { signal: parent.signal })).resolves.toBe(true);
  });
});
