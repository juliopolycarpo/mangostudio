import { describe, expect, spyOn, test } from 'bun:test';

import { integerFlag, parseArgs, parseScriptArgs } from '../lib/args';

describe('parseArgs value flags', () => {
  test.each([
    ['--runtime-dir=/tmp/a=b/rt', '/tmp/a=b/rt'],
    ['--runtime-dir=/tmp/rt', '/tmp/rt'],
    ['--runtime-dir==x', '=x'],
  ])('%s keeps everything after the first =', (argument, value) => {
    expect(parseArgs({ valueFlags: ['--runtime-dir'] }, [argument]).values).toEqual({
      '--runtime-dir': value,
    });
  });

  test('an empty inline value is not taken from the next argument', () => {
    const parsed = parseArgs({ valueFlags: ['--base'] }, ['--base=', 'main']);

    expect(parsed.values).toEqual({});
    expect(parsed.positional).toEqual(['--base=', 'main']);
  });
});

describe('parseScriptArgs', () => {
  const options = { booleanFlags: ['--json'], valueFlags: ['--dist'] };

  test('returns the flags and values it was told about', () => {
    expect(parseScriptArgs(options, 'Usage: x', ['--json', '--dist', 'out'])).toEqual({
      flags: { '--json': true },
      values: { '--dist': 'out' },
      positional: [],
    });
  });

  test.each([
    ['a misspelled flag', ['--dits', 'out'], '--dits out'],
    ['a value flag without a value', ['--dist'], '--dist'],
    ['a value flag followed by a flag', ['--dist', '--json'], '--dist'],
    ['a workspace flag', ['--api'], '--api'],
    ['--all', ['--all'], '--all'],
  ])('refuses %s and prints the usage', (_name, args, refused) => {
    expect(() => parseScriptArgs(options, 'Usage: x', args)).toThrow(
      `Unknown or incomplete argument(s): ${refused}\nUsage: x`
    );
  });
});

describe('parseScriptArgs positionals', () => {
  test('returns up to the number the script takes', () => {
    expect(parseScriptArgs({ maxPositionals: 1 }, 'Usage: x', ['1.2.3']).positional).toEqual([
      '1.2.3',
    ]);
  });

  test.each([
    ['a second one', ['1.2.3', 'extra'], '1.2.3 extra'],
    ['a flag in its place', ['--dry-run'], '--dry-run'],
  ])('refuses %s', (_name, args, refused) => {
    expect(() => parseScriptArgs({ maxPositionals: 1 }, 'Usage: x', args)).toThrow(
      `Unknown or incomplete argument(s): ${refused}\nUsage: x`
    );
  });
});

describe('integerFlag', () => {
  test('takes the value, or the fallback without one', () => {
    expect(integerFlag('--runs', '3', 15)).toBe(3);
    expect(integerFlag('--runs', undefined, 15)).toBe(15);
    expect(integerFlag('--warmup', '0', 2, 0)).toBe(0);
  });

  test.each(['0', '1.5', 'many'])('exits naming the flag for %s', (raw) => {
    const exit = spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exited');
    });
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => integerFlag('--runs', raw, 15)).toThrow('exited');
      expect(logged.mock.calls.flat().join(' ')).toContain(
        `\`--runs\` must be an integer >= 1 | received: ${raw}`
      );
    } finally {
      exit.mockRestore();
      logged.mockRestore();
    }
  });
});
