import { describe, expect, it } from 'bun:test';

import { splitScript } from '../../../src/lib/script-words';

describe('splitScript', () => {
  it.each([
    ['a b; c && d | e', [['a', 'b'], ['c'], ['d'], ['e']]],
    ['Bash(A=1 run:*)', [['Bash'], ['A=1', 'run:*']]],
    ['["curl", "--token", "x"]', [['curl', '--token', 'x']]],
    [`-H"X: y z" 'a;b'`, [['-HX: y z', 'a;b']]],
    ['A=$(cat "f") `b c` d', [['A=$(cat "f")', '`b c`', 'd']]],
    [String.raw`"a \"b\" c" d\ e \"f`, [['a "b" c', 'd e', '"f']]],
    ['run \\\n --now', [['run', '--now']]],
    [`don't A="1`, [['dont', 'A=1']]],
    ['$(open', [['$'], ['open']]],
  ])('splits %j', (script, expected) => {
    const commands = splitScript(script).commands.map((words) => words.map(({ text }) => text));

    expect(commands).toEqual(expected);
  });

  it('marks the words that were quoted', () => {
    expect(splitScript('a "b"').commands).toEqual([
      [
        { text: 'a', quoted: false },
        { text: 'b', quoted: true },
      ],
    ]);
  });

  it('returns the scripts inside a command', () => {
    expect(splitScript('A=$(cat $(ls)) `b c`').substitutions).toEqual(['cat $(ls)', 'b c']);
  });
});
