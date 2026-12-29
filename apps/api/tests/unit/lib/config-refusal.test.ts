/**
 * A config.toml that cannot be used stops the load instead of leaving every default in place,
 * which opened another database and reopened sign-up.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ConfigFileError,
  findConfigProblem,
  isContainerRuntime,
  loadConfig,
  resetConfig,
} from '../../../src/lib/config';
import { describeTomlError } from '../../../src/lib/toml';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';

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
