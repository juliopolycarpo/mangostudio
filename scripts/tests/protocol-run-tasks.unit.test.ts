import { describe, expect, test } from 'bun:test';

import type { RunResult } from '../lib/exec';
import { runProtocolTasks } from '../protocol/run-tasks';
import { protocolCheckTasks, type ProtocolTask } from '../protocol/tasks';

const POWERSET = 'protocol:feature-powerset';

/** Runs no command: records which other tasks were in flight while each one ran. */
class FakeTaskRunner {
  readonly alongside = new Map<string, Set<string>>();
  private readonly running = new Set<string>();

  constructor(private readonly endings: Readonly<Record<string, number | Error>> = {}) {}

  readonly run = async ({ label }: ProtocolTask): Promise<RunResult> => {
    const ending = this.endings[label] ?? 0;
    if (ending instanceof Error) throw ending;
    this.alongside.set(label, new Set(this.running));
    for (const other of this.running) this.alongside.get(other)?.add(label);
    this.running.add(label);
    // A macrotask, so every task started together is in flight before any ends.
    await Bun.sleep(0);
    this.running.delete(label);
    return { label, exitCode: ending, duration: 0 };
  };
}

const tasks = protocolCheckTasks([], { cargo: true, cargoHack: true });

describe('runProtocolTasks', () => {
  // Regression: two cargo-hack runs at once left Cargo.lock empty, since each
  // rewrites it in place from what it read.
  test('gives the feature powerset the checkout to itself and runs the rest at once', async () => {
    const runner = new FakeTaskRunner();
    const results = await runProtocolTasks(tasks, runner.run);
    expect(results.map(({ label }) => label).sort()).toEqual(
      tasks.map(({ label }) => label).sort()
    );
    expect([...(runner.alongside.get(POWERSET) ?? ['never ran'])], 'ran with the powerset').toEqual(
      []
    );
    expect(runner.alongside.get('protocol:clippy')?.size, 'lanes running beside clippy').toBe(
      tasks.length - 2
    );
  });

  test('reports a failed and an unstartable lane, and still runs every other one', async () => {
    const reported: string[] = [];
    const runner = new FakeTaskRunner({
      'protocol:clippy': 101,
      'protocol:doc': new Error('spawn cargo ENOENT'),
    });
    const results = await runProtocolTasks(tasks, runner.run, (message) => reported.push(message));
    const failed = results.filter(({ exitCode }) => exitCode !== 0);
    expect(failed.map(({ label, exitCode }) => [label, exitCode])).toEqual([
      ['protocol:clippy', 101],
      ['protocol:doc', 1],
    ]);
    expect(reported).toEqual(['expected protocol:doc to start | received: spawn cargo ENOENT']);
    expect(results.at(-1)).toMatchObject({ label: POWERSET, exitCode: 0 });
  });
});
