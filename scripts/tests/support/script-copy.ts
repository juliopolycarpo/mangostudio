/**
 * Runs a script from a copy of `scripts/` with a PATH that holds only recording
 * fakes, so a script that changes the machine or the checkout reaches nothing
 * real even when it runs.
 */

import { chmodSync, cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from '../../lib/config';

const FAKE_TOOLS = ['bun', 'bunx', 'cargo', 'npm', 'rustup', 'turbo'];

export interface ScriptRun {
  readonly exitCode: number;
  readonly output: string;
  /** One line per fake started: its name, its arguments and the first line of its stdin. */
  readonly calls: string;
}

/**
 * Copies `scripts/` into `root`, an empty directory the caller removes, and runs one of them.
 *
 * @example
 * runScriptCopy(makeScratchDir('e2e-'), 'test-e2e-setup.ts', []).calls;
 */
export function runScriptCopy(
  root: string,
  script: string,
  args: readonly string[],
  stdin = ''
): ScriptRun {
  cpSync(join(ROOT_DIR, 'scripts'), join(root, 'scripts'), {
    recursive: true,
    filter: (source) => !source.endsWith('tests'),
  });
  symlinkSync(join(ROOT_DIR, 'node_modules'), join(root, 'node_modules'), 'junction');
  // Windows does not follow the workspace links inside a linked `node_modules`, so the
  // workspace package the scripts import gets a direct link of its own.
  const workspacePackages = join(root, 'scripts', 'node_modules', '@mangostudio');
  mkdirSync(workspacePackages, { recursive: true });
  symlinkSync(join(ROOT_DIR, 'apps', 'shared'), join(workspacePackages, 'shared'), 'junction');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const record = join(root, 'calls');
  writeFileSync(record, '');
  for (const tool of FAKE_TOOLS) {
    // The stdin line shows whether the child got the runner's stdin or none.
    writeFileSync(
      join(bin, tool),
      `#!/bin/sh\nread -r line\necho "${tool} $* stdin=$line" >> '${record}'\n`
    );
    chmodSync(join(bin, tool), 0o755);
  }
  const result = Bun.spawnSync([process.execPath, `./scripts/${script}`, ...args], {
    cwd: root,
    env: { PATH: bin, HOME: root, USERPROFILE: root },
    stdin: Buffer.from(stdin),
    timeout: 10_000,
  });
  return {
    exitCode: result.exitCode ?? -1,
    output: result.stdout.toString() + result.stderr.toString(),
    calls: readFileSync(record, 'utf8'),
  };
}
