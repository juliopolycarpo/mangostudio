/**
 * The Local runtime inherits the hub's environment and passes git, gh and installers an allowlist
 * of it. A variable that `serve -d` drops never gets there, so the lists have to agree.
 */

import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { BACKGROUND_HUB_ENV_KEYS, DETACH_ENV_ALLOWLIST } from '../../apps/api/src/cli/detach';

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

/** Where the runtime looks up the user's agents, version managers and its own home. */
const LOOKUP_SOURCES = [
  'crates/mangostudio-runtime-cold/src/probing',
  'crates/mangostudio-runtime-cold/src/external_agents',
  'crates/mangostudio-runtime-core/src/config.rs',
];

/** Not from the user's shell: set by the hub or by Cargo, or gone when the login ends. */
const NOT_FROM_THE_USER = new Set([
  'SKILLS_DIR',
  'AGENTS_DIR',
  'MANGOSTUDIO_CONFIG_HOME',
  'CARGO_MANIFEST_DIR',
  'XDG_RUNTIME_DIR',
]);

/** Names of directories, such as `CODEX_HOME`, in the string literals of these sources. */
function lookedUpDirectories(): string[] {
  const names = LOOKUP_SOURCES.flatMap((path) => {
    const files = path.endsWith('.rs')
      ? [path]
      : readdirSync(join(REPO_ROOT, path), { recursive: true, encoding: 'utf8' })
          .filter((file) => file.endsWith('.rs'))
          .map((file) => join(path, file));
    return files.flatMap((file) =>
      [
        ...readFileSync(join(REPO_ROOT, file), 'utf8').matchAll(
          /"([A-Z][A-Z0-9_]*_(?:HOME|DIR|SYMLINK|INSTALL))"/g
        ),
      ].map((match) => match[1] ?? '')
    );
  });
  return [...new Set(names)].filter((name) => !NOT_FROM_THE_USER.has(name)).sort();
}

describe('a hub in the background', () => {
  it('keeps every directory variable that the runtime looks things up with', () => {
    const names = lookedUpDirectories();
    expect(names).toEqual(expect.arrayContaining(['CODEX_HOME', 'MANGO_HOME', 'NVM_SYMLINK']));
    const dropped = names.filter((name) => !BACKGROUND_HUB_ENV_KEYS.includes(name));
    expect(dropped, 'variables that neither serve -d nor a service passes on').toEqual([]);
  });
});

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
