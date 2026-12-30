import { describe, expect, test } from 'bun:test';

import { readText } from './support/read-text';

/**
 * The example config files are copied into a contributor's real `~/.mango`. A
 * secret in one of them is public, and a plain `cp` replaces the provider keys
 * and the auth secret of someone who already uses MangoStudio.
 */

const SETUP_DOCS = [
  '.github/CONTRIBUTING.md',
  'docs/guides/contributor-quickstart.md',
  'docs/pt-br/CONTRIBUTING.md',
  'docs/pt-br/guides/contributor-quickstart.md',
];

describe('example config files', () => {
  test('config.toml.example leaves the auth secret empty', () => {
    const { auth } = Bun.TOML.parse(readText('.mango/config.toml.example')) as {
      auth?: { secret?: unknown };
    };

    expect(auth?.secret, 'expected [auth] secret in config.toml.example: empty').toBe('');
  });

  test('.env.example names no auth secret, commented out or not', () => {
    const values = [...readText('.mango/.env.example').matchAll(/BETTER_AUTH_SECRET=(.*)/g)].map(
      ([, value]) => value
    );

    expect(values, 'expected BETTER_AUTH_SECRET in .env.example: one empty entry').toEqual(['']);
  });

  test.each(SETUP_DOCS)('%s never overwrites an existing config', (path) => {
    const copies = readText(path)
      .split('\n')
      .filter((line) => /^\s*cp\s.*\.mango\/.*example/.test(line));

    expect(copies.length, `expected copy commands in ${path}: 2`).toBe(2);
    expect(
      copies.filter((line) => !/^\s*cp -n /.test(line)),
      `expected every copy in ${path}: cp -n`
    ).toEqual([]);
  });
});
