/**
 * A config.toml that cannot be used stops the load instead of leaving every default in place,
 * which opened another database and reopened sign-up.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  ConfigFileError,
  findConfigProblem,
  isContainerRuntime,
  loadConfig,
  resetConfig,
  resolveUserPath,
} from '../../../src/lib/config';
import { describeTomlError } from '../../../src/lib/toml';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';

const SECRET = 'sk-private-fixture-SECRET';

let directory: string;
let configPath: string;
let warnSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'mango-config-refusal-'));
  configPath = join(directory, 'config.toml');
  warnSpy = spyOn(console, 'warn').mockImplementation(() => undefined);
  resetConfig();
});

afterEach(() => {
  warnSpy.mockRestore();
  resetConfig();
  removeFixtureDirSync({ role: 'config-refusal', path: directory });
});

/** What `loadConfig` says about this document. */
function refusalOf(document: string): string {
  writeFileSync(configPath, document);
  const problem = findConfigProblem(() => loadConfig(configPath));
  if (problem === undefined) throw new Error(`(config) expected a refusal for: ${document}`);
  return problem;
}

describe('a config file that cannot be used', () => {
  it('names the file, the line and the reason of a document that does not parse', () => {
    expect(refusalOf('[security]\nallowSignUp = True\n')).toBe(
      `Cannot parse config file ${configPath}, line 2: Strings must be quoted: "...". Correct the file and try again.`
    );
  });

  it('names the line that opens a string which never ends', () => {
    expect(describeTomlError('a = 1\nb = """\ntext\n')).toContain('Unterminated');
  });

  it('refuses a config.toml that cannot be read', () => {
    // A directory is unreadable for every user, root included.
    mkdirSync(configPath);

    expect(findConfigProblem(() => loadConfig(configPath))).toStartWith(
      `Cannot read config file ${configPath}: EISDIR`
    );
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses a config.toml without read permission',
    () => {
      writeFileSync(configPath, '[server]\nport = 1\n');
      chmodSync(configPath, 0o000);

      expect(findConfigProblem(() => loadConfig(configPath))).toStartWith(
        `Cannot read config file ${configPath}: EACCES`
      );
    }
  );

  it('refuses a .env beside it that cannot be read', () => {
    mkdirSync(join(directory, '.env'));

    expect(findConfigProblem(() => loadConfig(configPath))).toStartWith(
      `Cannot read config file ${join(directory, '.env')}: EISDIR`
    );
  });

  it('loads the defaults when there is no file', () => {
    expect(loadConfig(configPath).server.port).toBe(3001);
  });
});

describe('the container probe', () => {
  it('still answers when the config cannot be loaded', () => {
    const load = () => {
      throw new ConfigFileError('Cannot parse config file /x/config.toml');
    };

    expect(typeof isContainerRuntime(load)).toBe('boolean');
  });
});

describe('a key of the wrong type', () => {
  it.each([
    ['[server]\nhost = 1', 'server.host is an integer, expected a host name or an address'],
    ['[server]\nhost = ""', 'server.host is empty, expected a host name or an address'],
    ['[server]\nport = "3005"', 'server.port is a string, expected a positive integer up to 65535'],
    ...['70000', '0', '-1', '3001.5'].map((port) => [
      `[server]\nport = ${port}`,
      'server.port is out of range or not an integer, expected a positive integer up to 65535',
    ]),
    ['[database]\npath = 5', 'database.path is an integer, expected a string'],
    [`[auth]\nsecret = ["${SECRET}"]`, 'auth.secret is a list, expected a string'],
    ['[auth]\nurl = true', 'auth.url is a boolean, expected a string'],
    ['[security]\ntrustProxy = "true"', 'security.trustProxy is a string, expected true or false'],
    ['[security]\nallowSignUp = 0', 'security.allowSignUp is an integer, expected true or false'],
    [
      '[security]\nallowDirectLoopback = "no"',
      'security.allowDirectLoopback is a string, expected true or false',
    ],
    ['[terminal]\nenabled = "false"', 'terminal.enabled is a string, expected true or false'],
    ['security = false', '[security] is a boolean, expected a table'],
  ])('refuses %j', (document, problem) => {
    const message = refusalOf(document);

    expect(message).toBe(
      `Invalid config file ${configPath}: ${problem}. Correct the file and try again.`
    );
    expect(message).not.toContain(SECRET);
  });

  it('warns and keeps the default for a key that guards nothing', () => {
    writeFileSync(
      configPath,
      `[uploads]\ndir = 7\n[terminal]\nidle_timeout_minutes = "${SECRET}"\nscrollback_kib = -1\n`
    );

    const config = loadConfig(configPath);

    expect(config.configWarnings).toEqual([
      `${configPath}: uploads.dir is an integer, expected a string; the default applies.`,
      `${configPath}: terminal.idle_timeout_minutes is a string, expected a positive integer; the default applies.`,
      expect.stringContaining('terminal.scrollback_kib is out of range or not an integer'),
    ]);
    expect(config.terminal.idleTimeoutMinutes).toBe(30);
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(SECRET);
    expect(warnSpy.mock.calls.length).toBe(3);
  });

  it('accepts keys it does not know', () => {
    writeFileSync(configPath, '[security]\nfromANewerVersion = "x"\n[newer]\nkey = 1\n');

    expect(loadConfig(configPath).configWarnings).toEqual([]);
  });
});

describe('a configured path', () => {
  // Resolved, so that they name the current drive on Windows.
  const root = resolve('/');
  const homeDir = resolve('/home/me');
  const checkout = resolve('/checkout');
  const configDir = join(homeDir, '.mango');
  const intended = join(configDir, 'data', 'db.sqlite');
  const old = join(root, 'data', 'db.sqlite');
  const at = (standalone: boolean, existing: string[] = []) => ({
    configDir,
    homeDir,
    sourceRoot: standalone ? root : checkout,
    standalone,
    exists: (path: string) => existing.includes(path),
  });

  it('expands ~', () => {
    expect(resolveUserPath('~/db.sqlite', at(true))).toEqual({ path: `${homeDir}/db.sqlite` });
    expect(resolveUserPath('~', at(false))).toEqual({ path: homeDir });
  });

  it('is relative to the config folder in the binary and to the checkout from source', () => {
    expect(resolveUserPath('./data/db.sqlite', at(true))).toEqual({
      path: intended,
    });
    expect(resolveUserPath('./data/db.sqlite', at(false))).toEqual({
      path: join(checkout, 'data', 'db.sqlite'),
    });
  });

  it('keeps the old location while only it holds the data', () => {
    expect(resolveUserPath('./data/db.sqlite', at(true, [old]))).toEqual({
      path: old,
      replaces: intended,
    });
    expect(resolveUserPath('./data/db.sqlite', at(true, [old, intended]))).toEqual({
      path: intended,
    });
  });

  it('expands ~ in config.toml when the config is loaded', () => {
    const name = `mango-tilde-${process.pid}.sqlite`;
    writeFileSync(configPath, `[database]\npath = "~/${name}"\n`);

    const { database } = loadConfig(configPath);

    expect(database.path).toBe(`${homedir()}/${name}`);
  });
});
