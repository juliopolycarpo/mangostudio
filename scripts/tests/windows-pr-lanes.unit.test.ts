import { describe, expect, test } from 'bun:test';

import { runLanesTogether, type TestLane, WINDOWS_PR_LANES } from '../ci/windows-pr-lanes';
import type { RunResult } from '../lib/exec';
import { readText } from './support/read-text';
import { extractJobBlock } from './support/workflow-blocks';

/** Records when each lane starts and ends, and ends a lane only when the test releases it. */
class FakeLaneRunner {
  readonly events: string[] = [];
  private readonly releases = new Map<string, (exitCode: number) => void>();

  run = (label: string, command: string[]): Promise<RunResult> => {
    this.events.push(`start ${label}: ${command.join(' ')}`);
    return new Promise((resolve) => {
      this.releases.set(label, (exitCode) => {
        this.events.push(`end ${label}`);
        resolve({ label, exitCode, duration: 0 });
      });
    });
  };

  end(label: string, exitCode: number): void {
    const release = this.releases.get(label);
    if (!release) throw new Error(`expected lane ${label} to be running | received: not started`);
    release(exitCode);
  }
}

const LANES: readonly TestLane[] = [
  { label: 'first', command: ['bun', 'first'] },
  { label: 'second', command: ['bun', 'second'] },
];

describe('runLanesTogether', () => {
  test('starts every lane before any lane ends', async () => {
    const runner = new FakeLaneRunner();
    const running = runLanesTogether(LANES, runner.run);

    expect(runner.events).toEqual(['start first: bun first', 'start second: bun second']);

    runner.end('second', 0);
    runner.end('first', 0);
    await running;
  });

  test('keeps lane order in the results and lets a failed lane leave the other running', async () => {
    const runner = new FakeLaneRunner();
    const running = runLanesTogether(LANES, runner.run);

    runner.end('first', 1);
    // The first lane failed; the second is still running and is waited for.
    expect(runner.events.at(-1)).toBe('end first');
    runner.end('second', 0);

    expect(await running).toEqual([
      { label: 'first', exitCode: 1, duration: 0 },
      { label: 'second', exitCode: 0, duration: 0 },
    ]);
  });
});

describe('the Windows pull-request lanes', () => {
  test('are the API unit lane and the root scripts lane, as their package scripts', () => {
    expect(WINDOWS_PR_LANES).toEqual([
      { label: 'api-unit', command: ['bun', 'run', '--filter', '@mangostudio/api', 'test:unit'] },
      { label: 'root-scripts', command: ['bun', 'run', 'test:scripts:workers'] },
    ]);
    const rootScripts = JSON.parse(readText('package.json')).scripts as Record<string, string>;
    const apiScripts = JSON.parse(readText('apps/api/package.json')).scripts as Record<
      string,
      string
    >;
    expect(rootScripts['test:scripts:workers'], 'root test:scripts:workers').toBeDefined();
    expect(apiScripts['test:unit'], 'api test:unit').toBeDefined();
  });

  test('run in one step of the workflow, and no step runs a lane on its own', () => {
    const job = extractJobBlock(
      readText('.github/workflows/windows-pr-tests.yml'),
      'windows-tests'
    );
    const runLines = job.match(/^ {8}run: .*$/gm) ?? [];
    expect(runLines.filter((line) => line.includes('windows-pr-lanes.ts'))).toEqual([
      '        run: bun scripts/ci/windows-pr-lanes.ts',
    ]);
    expect(
      runLines.filter((line) => /test:unit|test:scripts/.test(line)),
      'steps that run a lane directly'
    ).toEqual([]);
  });
});
