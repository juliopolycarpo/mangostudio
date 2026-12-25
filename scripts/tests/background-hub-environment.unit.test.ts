/**
 * The Local runtime inherits the hub's environment and passes git, gh and installers an allowlist
 * of it. A variable that `serve -d` drops never gets there, so the lists have to agree.
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DETACH_ENV_ALLOWLIST } from '../../apps/api/src/cli/detach';

const REPO_ROOT = join(import.meta.dir, '../..');

/** Names the runtime can use only in the terminal that started the hub. */
const TERMINAL_ONLY = new Set(['GPG_TTY']);

/** The string literals of one Rust list, without its comments. */
function rustList(path: string, name: string): string[] {
  const source = readFileSync(join(REPO_ROOT, path), 'utf8');
  const list = new RegExp(`const ${name}: [^=]+= &?\\[([\\s\\S]*?)\\];`).exec(source)?.[1];
  if (list === undefined) throw new Error(`expected a list ${name} in ${path} | received: none`);
  return [...list.replace(/\/\/.*$/gm, '').matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? '');
}

const GIT_LISTS = 'crates/mangostudio-runtime-cold/src/commands/environment.rs';
const INSTALL_LISTS = 'crates/mangostudio-runtime/src/install/environment.rs';

describe('a hub started with serve -d', () => {
  // Windows variable names are case-insensitive, and the lists spell some differently.
  const forwarded = new Set([...DETACH_ENV_ALLOWLIST].map((key) => key.toUpperCase()));

  for (const [path, name] of [
    [GIT_LISTS, 'NETWORK'],
    [GIT_LISTS, 'COMMON'],
    [GIT_LISTS, 'GIT'],
    [GIT_LISTS, 'GH'],
    [INSTALL_LISTS, 'INSTALL_ENV_KEYS'],
    [INSTALL_LISTS, 'WIN32_INSTALL_ENV_KEYS'],
  ] as const) {
    it(`keeps every variable of the runtime's ${name} list`, () => {
      const keys = rustList(path, name);
      expect(keys.length).toBeGreaterThan(0);
      const dropped = keys.filter(
        (key) => !TERMINAL_ONLY.has(key) && !forwarded.has(key.toUpperCase())
      );
      expect(dropped, 'variables that a background hub does not pass on').toEqual([]);
    });
  }
});
