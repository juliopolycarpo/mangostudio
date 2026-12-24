import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { initFixtureRepository, runFixtureGit } from '../../support/git-repository';
import { type FixtureDirectory, removeTrackedFixtureDirs } from '../../support/remove-fixture-dir';

const hasGit = Bun.which('git') !== null;
const directories: FixtureDirectory[] = [];
const globalConfigBefore = process.env.GIT_CONFIG_GLOBAL;

afterEach(async () => {
  if (globalConfigBefore === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = globalConfigBefore;
  await removeTrackedFixtureDirs(directories);
});

function scratch(): string {
  const path = mkdtempSync(join(tmpdir(), 'git-repository-'));
  directories.push({ role: 'git-repository', path });
  return path;
}

/** Points git at a global config that signs, rewrites line endings and refuses every commit. */
function installHostileGlobalConfig(directory: string): void {
  const hooks = join(directory, 'global-hooks');
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const config = join(directory, 'global.gitconfig');
  writeFileSync(
    config,
    [
      '[commit]',
      '\tgpgSign = true',
      '[gpg]',
      '\tprogram = no-such-signer',
      '[core]',
      '\tautocrlf = true',
      `\thooksPath = ${hooks.replaceAll('\\', '/')}`,
      '',
    ].join('\n')
  );
  process.env.GIT_CONFIG_GLOBAL = config;
}

describe.skipIf(!hasGit)('initFixtureRepository', () => {
  it('commits the files and keeps their bytes under a hostile global config', async () => {
    const directory = scratch();
    installHostileGlobalConfig(directory);
    const repository = join(directory, 'nested', 'repository');

    await initFixtureRepository(repository, {
      branch: 'trunk',
      files: { 'a.txt': 'one\n', 'deep/b.txt': 'two\n' },
    });

    expect(await runFixtureGit(repository, ['branch', '--show-current'])).toBe('trunk');
    expect(await runFixtureGit(repository, ['log', '--format=%s %an'])).toBe('initial Fixture');
    expect(await runFixtureGit(repository, ['status', '--porcelain'])).toBe('');
    writeFileSync(join(repository, 'a.txt'), 'changed\n');
    await runFixtureGit(repository, ['checkout', '--', 'a.txt']);
    expect(readFileSync(join(repository, 'a.txt'), 'utf8')).toBe('one\n');
  });

  it('leaves a repository without files unborn', async () => {
    const repository = scratch();

    await initFixtureRepository(repository);

    expect(existsSync(join(repository, '.git'))).toBe(true);
    await expect(runFixtureGit(repository, ['rev-parse', '--verify', 'HEAD'])).rejects.toThrow(
      /\(fixture git rev-parse --verify HEAD\): expected exit 0 in .* \| received 128/
    );
  });
});
