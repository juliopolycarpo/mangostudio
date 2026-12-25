import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { gitFixtureEnv } from './git-fixture-env';

/**
 * Runs `git` in a fixture repository and returns its trimmed output; a non-zero exit throws with
 * the arguments and stderr. It is asynchronous so a runtime child the test talks to over stdio
 * keeps being served while git runs.
 *
 * @example
 * await runFixtureGit(repo, ['commit', '-m', 'second']);
 */
export async function runFixtureGit(cwd: string, args: readonly string[]): Promise<string> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    env: gitFixtureEnv(),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(
      `(fixture git ${args.join(' ')}): expected exit 0 in ${cwd} | received ${exitCode}: ${stderr.trim()}`
    );
  }
  return stdout.trim();
}

/**
 * Adds the repository at `source` to the one at `path` as the submodule `name`, and commits it.
 *
 * @example
 * await addFixtureSubmodule(repo, library, 'vendor');
 */
export async function addFixtureSubmodule(
  path: string,
  source: string,
  name: string
): Promise<void> {
  // Git refuses to clone a submodule from a local path unless told that it may.
  const allowLocal = ['-c', 'protocol.file.allow=always'];
  await runFixtureGit(path, [...allowLocal, 'submodule', 'add', source, name]);
  await runFixtureGit(path, ['commit', '-m', `add ${name}`]);
}

export interface FixtureRepositoryOptions {
  /** The initial branch; Git's own default when omitted. */
  readonly branch?: string;
  /** Files to write and commit as `initial`, by path relative to the repository. */
  readonly files?: Readonly<Record<string, string | Uint8Array>>;
}

/**
 * Makes commits in the repository at `path` work the same way on every machine. Call it on a
 * clone; {@link initFixtureRepository} already does. The settings go in the repository's own
 * config because the code under test runs git there too, with the environment of the runtime and
 * not {@link gitFixtureEnv}.
 *
 * @example
 * await configureFixtureRepository(clonedPeer);
 */
export async function configureFixtureRepository(path: string): Promise<void> {
  await runFixtureGit(path, ['config', 'user.email', 'fixture@mangostudio.test']);
  await runFixtureGit(path, ['config', 'user.name', 'Fixture']);
  await runFixtureGit(path, ['config', 'commit.gpgSign', 'false']);
  // Git for Windows ships `core.autocrlf=true` at system scope, so a checkout or a stash would
  // write CRLF where a test asserts the bytes it wrote.
  await runFixtureGit(path, ['config', 'core.autocrlf', 'false']);
  // A developer machine may set core.hooksPath globally (e.g. to force Signed-off-by). The
  // repository's own hooks directory outranks it, and hooks a test installs there still run.
  await runFixtureGit(path, ['config', 'core.hooksPath', join(path, '.git', 'hooks')]);
}

/**
 * Creates a repository at `path`, which may not exist yet, set up by
 * {@link configureFixtureRepository}.
 *
 * @example
 * await initFixtureRepository(workdir, { branch: 'main', files: { 'a.txt': 'one\n' } });
 */
export async function initFixtureRepository(
  path: string,
  options: FixtureRepositoryOptions = {}
): Promise<void> {
  await mkdir(path, { recursive: true });
  await runFixtureGit(path, [
    'init',
    ...(options.branch ? [`--initial-branch=${options.branch}`] : []),
  ]);
  await configureFixtureRepository(path);

  const files = Object.entries(options.files ?? {});
  if (files.length === 0) return;
  for (const [name, content] of files) {
    await mkdir(dirname(join(path, name)), { recursive: true });
    await writeFile(join(path, name), content);
  }
  await runFixtureGit(path, ['add', '-A']);
  await runFixtureGit(path, ['commit', '-m', 'initial']);
}
