import { afterAll, beforeAll } from 'bun:test';
import { copyFileSync, linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { removeTreeWithRetry } from '../../lib/remove-tree';

/** Installs a Bun script as a command named `name` in `directory`. */
export type InstallFakeCli = (directory: string, name: string, source: string) => void;

/**
 * Returns the installer of named Bun fixtures that a subprocess finds through native PATH
 * lookup. Call it at the top of the file: Windows needs a compiled launcher, and the hooks this
 * registers compile it before the first test and remove it after the last. `bun build --compile`
 * took most of a 15 s test timeout on a loaded Windows runner (issue #2661), so it runs under a
 * bound of its own. Elsewhere a fake CLI is a plain script and the hooks do nothing.
 *
 * A file pays for its own launcher. A preload cannot share one: with `--isolate=modules` it
 * runs again for every file of the lane, and compiled about 400 of them.
 *
 * @example
 * const installFakeCli = useFakeCli();
 * it('reads gh', () => installFakeCli(directory, 'gh', 'console.log(JSON.stringify({ id: 42 }));'));
 */
export function useFakeCli(platform: NodeJS.Platform = process.platform): InstallFakeCli {
  if (platform !== 'win32') return installScript;
  const launcher = new CompiledFakeCli();
  beforeAll(() => {
    launcher.path();
  }, 120_000);
  afterAll(() => launcher.dispose());
  return (directory, name, source) => launcher.install(directory, name, source);
}

const installScript: InstallFakeCli = (directory, name, source) => {
  const script = source.startsWith('#!') ? source : `#!/usr/bin/env bun\n${source}`;
  writeFileSync(join(directory, name), script, { mode: 0o755 });
};

/**
 * Put the fixture directory first in the child's single native PATH value.
 * @example Bun.spawnSync(['bun', entrypoint], { env: fakeCliEnvironment(directory) });
 */
export function fakeCliEnvironment(
  directory: string,
  ambient: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const environment = { ...ambient };
  const inherited =
    ambient.PATH ?? Object.entries(ambient).find(([key]) => key.toLowerCase() === 'path')?.[1];
  for (const key of Object.keys(environment)) {
    if (key.toLowerCase() === 'path') delete environment[key];
  }
  environment.PATH = inherited ? `${directory}${delimiter}${inherited}` : directory;
  return environment;
}

/**
 * A native executable that runs the script beside it, compiled on first use.
 *
 * @example
 * const launcher = new CompiledFakeCli();
 * launcher.install(directory, 'gh', 'console.log("fixture");');
 * launcher.dispose();
 */
export class CompiledFakeCli {
  private launcher: string | undefined;

  /** The launcher's path; compiles it on the first call. */
  path(): string {
    return (this.launcher ??= compileLauncher());
  }

  /** Puts the launcher in `directory` as `name`, with the script it runs. */
  install(directory: string, name: string, source: string): void {
    const executable = join(directory, `${name}${executableSuffix}`);
    const launcher = this.path();
    writeFileSync(`${executable}.ts`, source);
    try {
      linkSync(launcher, executable);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      copyFileSync(launcher, executable);
    }
  }

  /** Removes the launcher. The next use compiles a new one. */
  dispose(): void {
    if (!this.launcher) return;
    removeTreeWithRetry(dirname(this.launcher));
    this.launcher = undefined;
  }
}

const executableSuffix = process.platform === 'win32' ? '.exe' : '';

function compileLauncher(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mango-fake-cli-'));
  const entrypoint = join(directory, 'launcher.ts');
  const executable = join(directory, `launcher${executableSuffix}`);
  try {
    writeFileSync(
      entrypoint,
      `const result = Bun.spawnSync([${JSON.stringify(process.execPath)}, process.execPath + '.ts', ...process.argv.slice(2)], {
        stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
      });
      process.exit(result.exitCode ?? 1);
      `
    );
    const result = Bun.spawnSync([
      process.execPath,
      'build',
      '--compile',
      '--no-compile-autoload-dotenv',
      '--no-compile-autoload-bunfig',
      entrypoint,
      '--outfile',
      executable,
    ]);
    if (result.exitCode !== 0) {
      throw new Error(
        `Expected native CLI fixture compilation exit 0 | received: ${result.exitCode} ${result.stderr.toString()}`
      );
    }
    return executable;
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
