import { describe, expect, test } from 'bun:test';

import { parseArgs, parseScriptArgs } from '../lib/args';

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
