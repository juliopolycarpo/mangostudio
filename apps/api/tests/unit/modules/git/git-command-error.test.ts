import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from 'bun:test';

import { gitCommandError } from '../../../../src/modules/git/http/git-routes';
import { GitCliError } from '../../../../src/modules/git/infrastructure/git-cli';

let logged: Mock<typeof console.error>;

beforeEach(() => {
  logged = spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  logged.mockRestore();
});

describe('gitCommandError', () => {
  it('logs a failure that did not come from the git command', () => {
    const answer = gitCommandError(new Error('database is locked'), {});

    expect(answer).toMatchObject({ status: 500, response: { error: 'Git command failed' } });
    expect(logged.mock.calls).toEqual([['[git] request failed', 'Error: database is locked']]);
  });

  it('keeps credentials in a remote URL out of the log', () => {
    const stderr = "fatal: unable to access 'https://ada:pw@git.test/repo.git/'";
    gitCommandError(new GitCliError(['fetch'], 128, stderr), {});

    expect(logged.mock.calls).toEqual([
      [
        '[git] command failed',
        {
          args: ['fetch'],
          exitCode: 128,
          stderr: "fatal: unable to access 'https://git.test/repo.git/'",
        },
      ],
    ]);
  });

  it('logs nothing when the client hung up', () => {
    gitCommandError(new GitCliError(['status'], null, '', true), {});
    gitCommandError(new DOMException('The operation was aborted.', 'AbortError'), {});

    expect(logged.mock.calls).toEqual([]);
  });
});
