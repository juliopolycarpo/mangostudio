import { describe, expect, it } from 'bun:test';

import { RemoteError } from '@mangostudio/protocol';

import { GitCliError } from '../../../../src/modules/git/infrastructure/git-cli';
import { GhCliError } from '../../../../src/modules/github/infrastructure/gh-cli';
import {
  mapRuntimeCliFailure,
  RuntimeCliError,
} from '../../../../src/services/runtime-client/runtime-cli-error';

const GIT = { ErrorClass: GitCliError, kind: 'git_execution', label: 'Git' } as const;
const GH = { ErrorClass: GhCliError, kind: 'gh_execution', label: 'GitHub CLI' } as const;

describe('RuntimeCliError', () => {
  it('keeps the tools apart while sharing the base', () => {
    const git = new GitCliError(['status'], 1, 'bad');
    const gh = new GhCliError(['pr', 'list'], 1, 'bad');

    expect(git).toBeInstanceOf(RuntimeCliError);
    expect(gh).toBeInstanceOf(RuntimeCliError);
    expect(git).not.toBeInstanceOf(GhCliError);
    expect(gh).not.toBeInstanceOf(GitCliError);
    expect([git.name, gh.name]).toEqual(['GitCliError', 'GhCliError']);
  });

  it('takes its message from stderr, then stdout, then the tool name', () => {
    expect(new GitCliError([], 1, ' from stderr \n', false, 'from stdout').message).toBe(
      'from stderr'
    );
    expect(new GitCliError([], 1, '  ', false, ' from stdout \n').message).toBe('from stdout');
    expect(new GitCliError([], 1, '').message).toBe('Git command failed.');
    expect(new GhCliError([], 1, '').message).toBe('GitHub CLI command failed.');
  });
});

describe('mapRuntimeCliFailure', () => {
  it('reads the exit code and both streams from the tool’s own failure', () => {
    const failure = mapRuntimeCliFailure(
      GIT,
      ['commit'],
      new RemoteError('INTERNAL', 'exited', {
        kind: 'git_execution',
        exitCode: 128,
        stderr: 'fatal',
        stdout: 'out',
        args: [],
      })
    );

    expect(failure).toBeInstanceOf(GitCliError);
    expect(failure).toMatchObject({
      args: ['commit'],
      exitCode: 128,
      stderr: 'fatal',
      stdout: 'out',
      aborted: false,
    });
  });

  it('does not read another tool’s details', () => {
    const failure = mapRuntimeCliFailure(
      GH,
      ['pr', 'list'],
      new RemoteError('INTERNAL', 'exited', {
        kind: 'git_execution',
        exitCode: 128,
        stderr: 'fatal',
      })
    );

    expect(failure).toBeInstanceOf(GhCliError);
    expect(failure).toMatchObject({ exitCode: null, stderr: 'exited' });
  });

  it('marks a cancelled call as aborted and names the tool', () => {
    const failure = mapRuntimeCliFailure(
      GH,
      ['pr', 'list'],
      new DOMException('stop', 'AbortError')
    );

    expect(failure).toMatchObject({
      aborted: true,
      exitCode: null,
      message: 'GitHub CLI command aborted.',
    });
  });

  it('names the tool when what was thrown is not an error', () => {
    expect(mapRuntimeCliFailure(GIT, ['status'], 'nope').message).toBe('Git command failed.');
  });
});
