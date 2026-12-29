// The shipped editor configurations start processes by path and arguments that
// nothing else runs, so they rot silently.

import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';

interface LaunchConfiguration {
  readonly name: string;
  readonly program?: string;
  readonly args?: string[];
  readonly preLaunchTask?: string;
}

interface EditorTask {
  readonly label: string;
  readonly args?: string[];
}

const { configurations } = (await Bun.file(join(ROOT_DIR, '.vscode/launch.json')).json()) as {
  configurations: LaunchConfiguration[];
};
const { tasks } = (await Bun.file(join(ROOT_DIR, '.vscode/tasks.json')).json()) as {
  tasks: EditorTask[];
};

/** The hub's entry points, which print their usage and exit unless told to `serve`. */
const HUB_ENTRY = /(?:^|\/)src\/(?:index|dev)\.ts$/;

// The placeholder VS Code substitutes, spelled so that it is not read as a template string.
const WORKSPACE_FOLDER = ['$', '{workspaceFolder}'].join('');

describe('.vscode', () => {
  test('launches only programs the repository has', () => {
    const missing = configurations
      .map(({ program }) => program)
      .filter((program) => program?.startsWith(`${WORKSPACE_FOLDER}/`))
      .filter((program) => !existsSync(program?.replace(WORKSPACE_FOLDER, ROOT_DIR) ?? ''));

    expect(missing).toEqual([]);
  });

  test('tells the hub to serve wherever it starts it', () => {
    const commands = [
      ...configurations.map((entry) => [entry.name, [entry.program ?? '', ...(entry.args ?? [])]]),
      ...tasks.map((task) => [task.label, task.args ?? []]),
    ] as [string, string[]][];
    const hubStarts = commands.filter(([, words]) => words.some((word) => HUB_ENTRY.test(word)));

    expect(hubStarts.length).toBeGreaterThan(0);
    expect(
      hubStarts
        .filter(
          ([, words]) => words[words.findIndex((word) => HUB_ENTRY.test(word)) + 1] !== 'serve'
        )
        .map(([name]) => name)
    ).toEqual([]);
  });

  test('names a task that exists before each launch', () => {
    const labels = new Set(tasks.map(({ label }) => label));
    const unknown = configurations
      .flatMap(({ preLaunchTask }) => preLaunchTask ?? [])
      .filter((label) => !labels.has(label));

    expect(unknown).toEqual([]);
  });
});
