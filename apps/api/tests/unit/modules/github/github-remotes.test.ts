import { describe, expect, it } from 'bun:test';

import type { RepoGit } from '../../../../src/modules/git/application/git-push-target';
import {
  findBaseRemote,
  type GitRemote,
  readRemotes,
} from '../../../../src/modules/github/application/github-remotes';

const RENAMED = {
  nameWithOwner: 'Acme/New-App',
  defaultBranch: 'main',
  url: 'https://github.com/Acme/New-App',
};

function remote(name: string, fetchUrl: string, ghResolved?: string): GitRemote {
  return { name, fetchUrl, pushUrls: [fetchUrl], ghResolved };
}

/** Git that answers `remote -v` and `config --get-regexp` with fixed output. */
function fakeGit(remoteList: string, config: string): RepoGit {
  return ([command]) =>
    Promise.resolve({
      stdout: command === 'remote' ? remoteList : config,
      stderr: '',
      exitCode: config || command === 'remote' ? 0 : 1,
    });
}

describe('readRemotes', () => {
  it('keeps the fetch URL, every push URL and the choice of `gh` apart', async () => {
    const remotes = await readRemotes(
      fakeGit(
        [
          'origin\thttps://github.com/acme/app (fetch) [blob:none]',
          'origin\tno_push (push)',
          'origin\t/srv/my mirrors/app.git (push)',
          'settings-only\t',
          '',
        ].join('\n'),
        'remote.origin.gh-resolved\nbase\0'
      )
    );

    expect(remotes).toEqual([
      {
        name: 'origin',
        fetchUrl: 'https://github.com/acme/app',
        pushUrls: ['no_push', '/srv/my mirrors/app.git'],
        ghResolved: 'base',
      },
    ]);
  });
});

describe('findBaseRemote', () => {
  const old = 'https://github.com/acme/app.git';
  const other = 'https://github.com/someone/app.git';

  it.each<[string, string | undefined, GitRemote[]]>([
    [
      'the current name wins over the order',
      'mine',
      [remote('upstream', other), remote('mine', 'git@github.com:acme/new-app.git')],
    ],
    [
      'upstream before github and origin',
      'upstream',
      [remote('github', other), remote('origin', other), remote('upstream', old)],
    ],
    ['github before origin', 'github', [remote('origin', other), remote('github', old)]],
    ['origin before other names', 'origin', [remote('a', other), remote('origin', old)]],
    ["Git's order among other names", 'a', [remote('a', old), remote('b', other)]],
    ['the default over the order', 'b', [remote('b', old, 'base'), remote('upstream', other)]],
    [
      'a path is passed over',
      'origin',
      [remote('origin', old), remote('upstream', '/srv/x/app.git')],
    ],
    [
      'another host is passed over',
      'origin',
      [remote('origin', old), remote('upstream', 'https://gitlab.com/acme/new-app')],
    ],
    [
      'SSH over the HTTPS port is the same host',
      'upstream',
      [remote('origin', other), remote('upstream', 'ssh://git@ssh.github.com:443/acme/app.git')],
    ],
    ['a lone SSH alias', 'origin', [remote('origin', 'git@work:acme/app.git')]],
    [
      'an SSH alias before another remote',
      undefined,
      [remote('origin', old), remote('upstream', 'git@work:acme/app.git')],
    ],
    ['a default repository without a remote', undefined, [remote('origin', old, 'acme/new-app')]],
    ['no remotes', undefined, []],
  ])('%s: %p', (_name, expected, remotes) => {
    expect(findBaseRemote(remotes, RENAMED)?.name).toBe(expected);
  });

  it('knows a renamed repository by both names', () => {
    expect(findBaseRemote([remote('origin', old)], RENAMED)?.repositoryNames).toEqual(
      new Set(['acme/new-app', 'acme/app'])
    );
  });
});
