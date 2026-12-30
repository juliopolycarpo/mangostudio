import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type AuthSecretStorageTarget,
  ensureServeAuthSecret,
} from '../../../src/cli/auth-secret-setup';
import {
  loadConfigForTest,
  PUBLISHED_EXAMPLE_AUTH_SECRET,
  resetConfig,
} from '../../../src/lib/config';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';

const TMP_DIR = join('/tmp', `mango-auth-secret-setup-test-${process.pid}`);
const CONFIG_PATH = join(TMP_DIR, 'config.toml');
const ENV_PATH = join(TMP_DIR, '.env');
const VALID_SECRET = 'generated-secret-at-least-32-characters';

let savedAuthSecret: string | undefined;

beforeEach(() => {
  mkdirSync(TMP_DIR, { recursive: true });
  savedAuthSecret = process.env.BETTER_AUTH_SECRET;
  delete process.env.BETTER_AUTH_SECRET;
  resetConfig();
});

afterEach(() => {
  if (savedAuthSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = savedAuthSecret;
  resetConfig();
  removeFixtureDirSync({ role: 'auth-secret-setup', path: TMP_DIR });
});

describe('ensureServeAuthSecret', () => {
  it('stores a generated missing secret in .env', async () => {
    const lines: string[] = [];
    loadMissingAuthSecretConfig();

    await ensureServeAuthSecret(makeDeps('env', lines));

    expect(readFileSync(ENV_PATH, 'utf8')).toContain(`BETTER_AUTH_SECRET="${VALID_SECRET}"`);
    expect(process.env.BETTER_AUTH_SECRET).toBe(VALID_SECRET);
    expect(lines.join('\n')).toContain(ENV_PATH);
  });

  it('stores a generated missing secret in config.toml', async () => {
    writeFileSync(CONFIG_PATH, '[server]\nport = 4111\n');
    loadMissingAuthSecretConfig();

    await ensureServeAuthSecret(makeDeps('toml'));

    const content = readFileSync(CONFIG_PATH, 'utf8');
    expect(content).toContain('port = 4111');
    expect(content).toContain(`secret = "${VALID_SECRET}"`);
  });

  it('keeps the comments of config.toml when it stores the secret there', async () => {
    const example = (secret: string) =>
      `# my notes\n[auth]\nsecret = "${secret}" # signs logins\n# url = "https://mango.test"\n`;
    writeFileSync(CONFIG_PATH, example(''));
    loadMissingAuthSecretConfig();

    await ensureServeAuthSecret(makeDeps('toml'));

    expect(readFileSync(CONFIG_PATH, 'utf8')).toBe(example(VALID_SECRET));
  });

  it('does not prompt when a valid secret is already configured', async () => {
    let asked = false;
    loadConfigForTest({ auth: { secret: VALID_SECRET, url: '' }, configFilePath: CONFIG_PATH });

    await ensureServeAuthSecret({
      askStorageTarget: () => {
        asked = true;
        return Promise.resolve('env');
      },
      isInteractive: () => true,
    });

    expect(asked).toBe(false);
    expect(existsSync(ENV_PATH)).toBe(false);
  });

  it('refuses the published example secret, says how to replace it, and leaves the file alone', async () => {
    const example = `[auth]\nsecret = " ${PUBLISHED_EXAMPLE_AUTH_SECRET} "\n`;
    writeFileSync(CONFIG_PATH, example);
    loadConfigForTest({
      auth: { secret: ` ${PUBLISHED_EXAMPLE_AUTH_SECRET} `, url: '' },
      configFilePath: CONFIG_PATH,
    });

    const result = ensureServeAuthSecret(makeDeps('toml'));

    await expect(result).rejects.toThrow(/openssl rand -base64 32.*config\.toml/s);
    expect(readFileSync(CONFIG_PATH, 'utf8')).toBe(example);
  });

  it('rejects a configured secret that is too short', async () => {
    let asked = false;
    loadConfigForTest({ auth: { secret: 'short', url: '' }, configFilePath: CONFIG_PATH });

    const result = ensureServeAuthSecret({
      askStorageTarget: () => {
        asked = true;
        return Promise.resolve('env');
      },
      isInteractive: () => true,
    });

    await expect(result).rejects.toThrow(/must be at least 32 characters/);
    expect(asked).toBe(false);
  });

  it('rejects a missing secret when the terminal is non-interactive', async () => {
    loadMissingAuthSecretConfig();

    const result = ensureServeAuthSecret({ isInteractive: () => false });

    await expect(result).rejects.toThrow(/interactive terminal/);
    expect(existsSync(ENV_PATH)).toBe(false);
  });

  it.each([
    { from: 'a source checkout', standalone: false, command: 'bun run dev' },
    { from: 'the compiled hub', standalone: true, command: 'mangostudio serve' },
  ])('names the command $from has to generate one', async ({ standalone, command }) => {
    loadMissingAuthSecretConfig();

    const result = ensureServeAuthSecret({
      isInteractive: () => false,
      isStandalone: () => standalone,
    });

    await expect(result).rejects.toThrow(
      `Run ${command} in an interactive terminal to generate one automatically.`
    );
  });
});

describe('ensureServeAuthSecret without a terminal, for setup', () => {
  const unattended = (lines: string[] = []) => ({
    askStorageTarget: () => Promise.reject(new Error('asked a question with no terminal attached')),
    generateSecret: () => VALID_SECRET,
    isInteractive: () => false,
    log: (message: string) => lines.push(message),
    storeWithoutAsking: true,
  });

  it('stores a generated secret in .env beside what is there, without printing it', async () => {
    writeFileSync(ENV_PATH, 'API_PORT=4111\n');
    loadMissingAuthSecretConfig();
    const lines: string[] = [];

    await ensureServeAuthSecret(unattended(lines));

    expect(readFileSync(ENV_PATH, 'utf8')).toBe(
      `API_PORT=4111\nBETTER_AUTH_SECRET="${VALID_SECRET}"\n`
    );
    if (process.platform !== 'win32') expect(statSync(ENV_PATH).mode & 0o777).toBe(0o600);
    expect(lines).toEqual([`Saved generated BETTER_AUTH_SECRET to ${ENV_PATH}.`]);
  });

  it('writes nothing when the deployment sets the secret by environment', async () => {
    process.env.BETTER_AUTH_SECRET = 'deployment-secret-at-least-32-characters';
    loadConfigForTest({
      auth: { secret: process.env.BETTER_AUTH_SECRET, url: '' },
      configFilePath: CONFIG_PATH,
    });

    await ensureServeAuthSecret(unattended());

    expect(existsSync(ENV_PATH)).toBe(false);
    expect(process.env.BETTER_AUTH_SECRET).toBe('deployment-secret-at-least-32-characters');
  });

  it.each(['', '   '])('refuses when the environment passes a blank secret (%j)', async (blank) => {
    process.env.BETTER_AUTH_SECRET = blank;
    loadConfigForTest({ auth: { secret: blank, url: '' }, configFilePath: CONFIG_PATH });

    await expect(ensureServeAuthSecret(unattended())).rejects.toThrow(
      /set in this environment but empty/
    );
    expect(existsSync(ENV_PATH)).toBe(false);
  });
});

describe('ensureServeAuthSecret with a stored secret the loaded config does not show', () => {
  const STORED = 'stored-secret-at-least-32-characters-long';
  const cases = [
    ['a blank variable over .env', ENV_PATH, `BETTER_AUTH_SECRET=${STORED}\n`, /hides it/],
    [
      'a later blank line in .env',
      ENV_PATH,
      `BETTER_AUTH_SECRET=${STORED}\nBETTER_AUTH_SECRET=\n`,
      /hides it/,
    ],
    [
      'a blank .env value over config.toml',
      CONFIG_PATH,
      `[auth]\nsecret = "${STORED}"\n`,
      /hides it/,
    ],
    [
      'a config.toml that does not parse',
      CONFIG_PATH,
      `[auth]\nsecret = "${STORED}"\nport = \n`,
      /Cannot tell whether .*config\.toml already has an auth secret/,
    ],
  ] as const;

  for (const interactive of [true, false]) {
    it.each(cases)(
      `keeps it: %s (${interactive ? 'terminal' : 'script'})`,
      async (_name, path, content, refusal) => {
        writeFileSync(path, content);
        loadMissingAuthSecretConfig();

        const result = ensureServeAuthSecret({
          ...makeDeps('env'),
          isInteractive: () => interactive,
          storeWithoutAsking: true,
        });

        await expect(result).rejects.toThrow(refusal);
        expect(readFileSync(path, 'utf8')).toBe(content);
        expect(existsSync(ENV_PATH)).toBe(path === ENV_PATH);
      }
    );
  }
});

function loadMissingAuthSecretConfig(): void {
  loadConfigForTest({ auth: { secret: '', url: '' }, configFilePath: CONFIG_PATH });
}

function makeDeps(target: AuthSecretStorageTarget, lines: string[] = []) {
  return {
    askStorageTarget: () => Promise.resolve(target),
    generateSecret: () => VALID_SECRET,
    isInteractive: () => true,
    log: (message: string) => lines.push(message),
  };
}
