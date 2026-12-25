import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfigForTest, resetConfig } from '../../../../src/lib/config';
import {
  buildHubServiceDefinition,
  currentInstallOriginProbe,
  isAuthSecretPersisted,
  withoutUserinfo,
} from '../../../../src/modules/machine/application/hub-service';
import { hubServiceUnitName } from '../../../../src/modules/machine/domain/hub-service-identity';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

const isWindows = process.platform === 'win32';

describe('buildHubServiceDefinition', () => {
  it('forwards configuration, never secrets, and marks the unit', () => {
    const definition = buildHubServiceDefinition({
      executable: { argv: ['/opt/mangostudio'], pointer: 'external' },
      unitName: 'mangostudio.service',
      logFile: '/home/j/.mango/logs/service.log',
      platform: 'linux',
      env: {
        PATH: '/usr/bin',
        HTTPS_PROXY: 'http://alice:hunter2@proxy:3128',
        BETTER_AUTH_SECRET: 'secret',
        GEMINI_API_KEY_DEFAULT: 'secret',
        DATABASE_PATH: '/tmp/db',
        MANGO_HOME: '',
      },
    });
    expect(definition.argv).toEqual(['/opt/mangostudio', 'serve']);
    expect(definition.env).toEqual({
      PATH: '/usr/bin',
      HTTPS_PROXY: 'http://proxy:3128/',
      // Configuration this hub is running on, which the unit replacing it has
      // to run on too — see the handover test below.
      DATABASE_PATH: '/tmp/db',
      MANGO_LOG_FILE: '/home/j/.mango/logs/service.log',
      MANGOSTUDIO_SERVICE_UNIT: 'mangostudio.service',
    });
    expect(definition.workingDirectory).toBeUndefined();
    expect(definition.logFile).toBe('/home/j/.mango/logs/service.log');
  });

  it('carries where the tools of the user are, but no socket of the current login', () => {
    const toolLocations = {
      CLAUDE_CONFIG_DIR: '/srv/claude',
      GIT_SSL_CAINFO: '/etc/company/ca.pem',
      NVM_DIR: '/srv/nvm',
    };
    const definition = buildHubServiceDefinition({
      executable: { argv: ['/opt/mangostudio'], pointer: 'external' },
      unitName: 'mangostudio.service',
      logFile: '/home/j/.mango/logs/service.log',
      platform: 'linux',
      env: {
        ...toolLocations,
        SSH_AUTH_SOCK: '/tmp/ssh-1/agent.1',
        XDG_RUNTIME_DIR: '/run/user/1000',
      },
    });
    expect(definition.env).toEqual({
      ...toolLocations,
      MANGO_LOG_FILE: '/home/j/.mango/logs/service.log',
      MANGOSTUDIO_SERVICE_UNIT: 'mangostudio.service',
    });
  });

  it('carries every runtime-configuration key the hub was started with', () => {
    // A hub configured entirely through its environment, with no config.toml
    // and no .env: installing a unit stops this process and starts one from
    // the unit file, so anything the unit file does not say is a default.
    const definition = buildHubServiceDefinition({
      executable: { argv: ['/opt/mangostudio'], pointer: 'external' },
      unitName: 'mangostudio.service',
      logFile: '/home/j/.mango/logs/service.log',
      platform: 'linux',
      env: {
        DATABASE_PATH: '/srv/mango/database.sqlite',
        UPLOADS_DIR: '/srv/mango/uploads',
        PUBLIC_URL: 'https://mango.example',
        ALLOWED_ORIGINS: 'https://mango.example',
        TRUST_PROXY: 'true',
      },
    });

    expect(definition.env).toMatchObject({
      DATABASE_PATH: '/srv/mango/database.sqlite',
      UPLOADS_DIR: '/srv/mango/uploads',
      PUBLIC_URL: 'https://mango.example',
      ALLOWED_ORIGINS: 'https://mango.example',
      TRUST_PROXY: 'true',
    });
  });

  it('forwards the runtime binary override, so an installed unit honors it too', () => {
    // getRuntimeBinaryOverride (runtime-paths.ts) reads MANGOSTUDIO_RUNTIME_BINARY
    // directly from process.env on every stdio launch, exactly as
    // detach-env.test.ts's identical test already pins for a detached child.
    // Before this, an operator exporting it and then running `service install`
    // got a unit that silently fell back to the sibling binary or Bun the
    // moment the hub handed over to the service manager.
    const definition = buildHubServiceDefinition({
      executable: { argv: ['/opt/mangostudio'], pointer: 'external' },
      unitName: 'mangostudio.service',
      logFile: '/x.log',
      platform: 'linux',
      env: { MANGOSTUDIO_RUNTIME_BINARY: '/opt/mangostudio/mangostudio-runtime' },
    });

    expect(definition.env).toMatchObject({
      MANGOSTUDIO_RUNTIME_BINARY: '/opt/mangostudio/mangostudio-runtime',
    });
  });

  it('leaves the auth secret out even though it configures the hub', () => {
    const definition = buildHubServiceDefinition({
      executable: { argv: ['/opt/mangostudio'], pointer: 'external' },
      unitName: 'mangostudio.service',
      logFile: '/x.log',
      platform: 'linux',
      env: { BETTER_AUTH_SECRET: 'hunter2', BETTER_AUTH_URL: 'https://mango.example' },
    });

    // A unit file is not where a secret goes; `service install` refuses while
    // the secret lives nowhere a unit can read it instead.
    expect(definition.env).not.toHaveProperty('BETTER_AUTH_SECRET');
    expect(definition.env).toMatchObject({ BETTER_AUTH_URL: 'https://mango.example' });
  });

  it('lets an explicit bind target win over the environment it inherited', () => {
    const definition = buildHubServiceDefinition({
      executable: { argv: ['/opt/mangostudio'], pointer: 'external' },
      unitName: 'mangostudio.service',
      logFile: '/x.log',
      platform: 'linux',
      env: { API_PORT: '3000', API_HOST: '127.0.0.1' },
      target: { port: 4000, host: '0.0.0.0' },
    });

    expect(definition.env).toMatchObject({ API_PORT: '4000', API_HOST: '0.0.0.0' });
  });

  it('keeps the checkout as working directory for a source install', () => {
    const definition = buildHubServiceDefinition({
      executable: {
        argv: ['/usr/bin/bun', '/repo/cli.ts'],
        workingDirectory: '/repo',
        pointer: 'source',
      },
      unitName: 'com.mangostudio.hub',
      logFile: '/x.log',
      platform: 'linux',
      env: {},
      target: { port: 3000 },
    });
    expect(definition.argv).toEqual(['/usr/bin/bun', '/repo/cli.ts', 'serve']);
    expect(definition.workingDirectory).toBe('/repo');
    expect(definition.env).toMatchObject({ API_PORT: '3000' });
    expect(definition.env).not.toHaveProperty('API_HOST');
  });
});

describe('buildHubServiceDefinition on Windows', () => {
  it('leaves PATH to the logon session instead of inlining it into the task', () => {
    const definition = buildHubServiceDefinition({
      executable: { argv: ['C:\\x\\mangostudio.cmd'], pointer: 'current' },
      unitName: 'MangoStudio Hub',
      logFile: 'C:\\x\\service.log',
      platform: 'win32',
      env: { PATH: 'C:\\very\\long', TZ: 'UTC' },
    });
    expect(definition.env).not.toHaveProperty('PATH');
    expect(definition.env).toMatchObject({ TZ: 'UTC' });
  });
});

describe('isAuthSecretPersisted', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mango-hub-secret-'));
  });

  afterEach(() => {
    removeFixtureDirSync({ role: 'hub-service', path: dir });
    resetConfig();
  });

  /** A `~/.mango` holding only the config file this test wants to be read. */
  function mangoHome(write: (mangoDir: string) => void): string {
    const mangoDir = join(dir, 'mango');
    mkdirSync(mangoDir, { recursive: true });
    write(mangoDir);
    return loadConfigForTest({ configFilePath: join(mangoDir, 'config.toml') }).configFilePath;
  }

  it('finds the secret in a plain config.toml', () => {
    const configFilePath = mangoHome((mangoDir) => {
      writeFileSync(join(mangoDir, 'config.toml'), '[auth]\nsecret = "hunter2-and-then-some"\n');
    });

    expect(isAuthSecretPersisted(loadConfigForTest({ configFilePath }))).toBe(true);
  });

  /**
   * Regression coverage for a `config.toml` symlinked into a dotfiles repo, the
   * arrangement `writeFileAtomic` exists to preserve (#617). The gate used to
   * read it through `O_NOFOLLOW`, so the link raised `ELOOP` and `service
   * install` refused with `secret-not-persisted` on a hub that boots fine.
   */
  it('finds the secret in a config.toml symlinked into a dotfiles repo', () => {
    if (isWindows) return;
    const target = join(dir, 'dotfiles', 'config.toml');
    mkdirSync(join(dir, 'dotfiles'), { recursive: true });
    writeFileSync(target, '[auth]\nsecret = "hunter2-and-then-some"\n');
    // No `.env` beside the link: the env branch must not answer this for us.
    const configFilePath = mangoHome((mangoDir) => {
      symlinkSync(target, join(mangoDir, 'config.toml'));
    });

    expect(isAuthSecretPersisted(loadConfigForTest({ configFilePath }))).toBe(true);
  });

  it('reports no secret when neither file holds one', () => {
    const configFilePath = mangoHome((mangoDir) => {
      writeFileSync(join(mangoDir, 'config.toml'), '[server]\nport = 3000\n');
    });

    expect(isAuthSecretPersisted(loadConfigForTest({ configFilePath }))).toBe(false);
  });

  it('reports no secret for a malformed config.toml rather than throwing', () => {
    const configFilePath = mangoHome((mangoDir) => {
      writeFileSync(join(mangoDir, 'config.toml'), '[auth\nsecret =\n');
    });

    expect(isAuthSecretPersisted(loadConfigForTest({ configFilePath }))).toBe(false);
  });

  it('prefers the .env beside the link over reading config.toml at all', () => {
    const configFilePath = mangoHome((mangoDir) => {
      writeFileSync(join(mangoDir, '.env'), 'BETTER_AUTH_SECRET=hunter2-and-then-some\n');
    });

    expect(isAuthSecretPersisted(loadConfigForTest({ configFilePath }))).toBe(true);
  });
});

describe('withoutUserinfo', () => {
  it('strips credentials and leaves everything else alone', () => {
    expect(withoutUserinfo('http://alice:hunter2@proxy:3128')).toBe('http://proxy:3128/');
    expect(withoutUserinfo('http://proxy:3128')).toBe('http://proxy:3128');
    expect(withoutUserinfo('not a url')).toBe('not a url');
  });
});

describe('currentInstallOriginProbe', () => {
  it('shares platform, execPath, home and localAppData with the executable probe', () => {
    const probe = currentInstallOriginProbe();

    expect(probe.platform).toBe(process.platform);
    expect(probe.execPath.length).toBeGreaterThan(0);
    expect(probe.home.length).toBeGreaterThan(0);
    expect(probe.version.length).toBeGreaterThan(0);
    expect(typeof probe.standalone).toBe('boolean');
    expect(typeof probe.container).toBe('boolean');
    expect(probe.env).toBe(process.env);
  });

  it('reads a file that exists and returns null for one that does not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mango-install-origin-probe-'));
    const file = join(dir, 'present.txt');
    writeFileSync(file, 'hello');

    const probe = currentInstallOriginProbe();

    expect(probe.readFile(file)).toBe('hello');
    expect(probe.readFile(join(dir, 'absent.txt'))).toBeNull();

    removeFixtureDirSync({ role: 'hub-service', path: dir });
  });

  it('accepts overrides for the fields a caller wants to fix', () => {
    const probe = currentInstallOriginProbe({ execPath: '/fixed/path', version: '9.9.9' });

    expect(probe.execPath).toBe('/fixed/path');
    expect(probe.version).toBe('9.9.9');
  });
});

describe('hubServiceUnitName', () => {
  it('names the unit the way each supervisor does', () => {
    expect(hubServiceUnitName('linux')).toBe('mangostudio.service');
    expect(hubServiceUnitName('darwin')).toBe('com.mangostudio.hub');
    expect(hubServiceUnitName('win32')).toBe('MangoStudio Hub');
  });
});
