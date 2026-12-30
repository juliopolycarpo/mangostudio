import { describe, expect, it } from 'bun:test';

import { gitReason } from '../../../../src/modules/git/domain/git-reason';

describe('gitReason', () => {
  it.each([
    ['a colour code', '\x1b[1;31merror\x1b[0m: lint failed\n', 'error: lint failed'],
    ['a terminal link', '\x1b]8;;file:///a.ts\x07a.ts\x1b]8;;\x07 is wrong', 'a.ts is wrong'],
    ['a cursor move', '\x1b[?25l\x1b[2K\x1b[1Gchecking', 'checking'],
    ['a progress line', 'files: 10%\rfiles: 100%\r\ndone\r\n', 'files: 100%\ndone'],
    ['a bell and a backspace', 'no\x07 tests\b', 'no tests'],
    [
      'blank lines and tabs',
      'error: overwritten:\n\n\ta.ts\nAborting\n',
      'error: overwritten:\na.ts\nAborting',
    ],
    ['only control characters', '\x1b[0m\n\x07', ''],
  ])('prints %s as plain text', (_, output, expected) => {
    expect(gitReason(output)).toBe(expected);
  });

  it.each([
    'https://ana:s3cret@git.example/a.git',
    'https://ana:s3@cret@git.example/a.git',
    'https://s3cret@git.example/a.git',
    'https://ana:s3?cret@git.example/a.git',
    'https://git.example/a.git?private_token=s3cret',
    'https://ana:\x1b[1ms3cret\x1b[0m@git.example/a.git',
  ])('removes the login from %p', (url) => {
    expect(gitReason(`fatal: unable to access '${url}'`)).toBe(
      "fatal: unable to access 'https://git.example/a.git'"
    );
  });

  it('keeps the first three and the last four lines of long output', () => {
    const output = Array.from({ length: 500 }, (_, index) => `line ${index + 1}`).join('\n');

    expect(gitReason(output).split('\n')).toEqual([
      'line 1',
      'line 2',
      'line 3',
      '…',
      'line 497',
      'line 498',
      'line 499',
      'line 500',
    ]);
  });

  it("keeps every line of Git's notice about a missing identity", () => {
    const notice = `Author identity unknown

*** Please tell me who you are.

Run

  git config --global user.email "you@example.com"
  git config --global user.name "Your Name"

to set your account's default identity.
Omit --global to set the identity only in this repository.

fatal: unable to auto-detect email address (got 'root@box.(none)')
`;
    expect(gitReason(notice).split('\n')).toEqual([
      'Author identity unknown',
      '*** Please tell me who you are.',
      'Run',
      'git config --global user.email "you@example.com"',
      'git config --global user.name "Your Name"',
      "to set your account's default identity.",
      'Omit --global to set the identity only in this repository.',
      "fatal: unable to auto-detect email address (got 'root@box.(none)')",
    ]);
  });

  it('keeps the start and the end of a line over 120 characters', () => {
    expect(gitReason('x'.repeat(120))).toBe('x'.repeat(120));
    expect(gitReason(`${'x'.repeat(5000)}${'y'.repeat(40)}`)).toBe(
      `${'x'.repeat(79)}…${'y'.repeat(40)}`
    );
    const lock = `fatal: Unable to create '/home/${'folder/'.repeat(20)}.git/index.lock': File exists.`;
    expect(gitReason(lock), 'the file and the reason at the end').toEndWith(
      "/.git/index.lock': File exists."
    );
  });
});
