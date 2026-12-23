import { describe, expect, test } from 'bun:test';

import { parseArgs } from '../lib/args';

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
