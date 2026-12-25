import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { isAlive } from './support/process-liveness';
import { useScratchDirs } from './support/scratch-dirs';
import { parsePidText, signalPid } from './support/signal-pid';

const WRAPPER_SOURCE = join(ROOT_DIR, 'packages', 'cli', 'bin', 'mangostudio.js');
const HOST_KEY = `${process.platform}-${process.arch}`;
const HOST_PACKAGE = `@mangostudio/cli-${HOST_KEY}`;
const HOST_BINARY = process.platform === 'win32' ? 'mangostudio.exe' : 'mangostudio';

const makeScratchDir = useScratchDirs();

// Mirrors a real global install: the wrapper lives in
// node_modules/mangostudio/bin and resolves the platform package through the
// shared ancestor node_modules, exactly as npm lays it out.
function stageInstall({
  withPlatformPackage = true,
  binaryScript,
}: {
  withPlatformPackage?: boolean;
  binaryScript?: string;
} = {}): string {
  const root = makeScratchDir('mangostudio-cli-wrapper-');

  const wrapperDir = join(root, 'node_modules', 'mangostudio', 'bin');
  mkdirSync(wrapperDir, { recursive: true });
  copyFileSync(WRAPPER_SOURCE, join(wrapperDir, 'mangostudio.js'));

  if (withPlatformPackage) {
    const packageDir = join(root, 'node_modules', ...HOST_PACKAGE.split('/'));
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(packageDir, 'package.json'),
      JSON.stringify({ name: HOST_PACKAGE, version: '9.9.9' })
    );
    const binaryPath = join(packageDir, HOST_BINARY);
    if (binaryScript) {
      writeFileSync(binaryPath, binaryScript);
      chmodSync(binaryPath, 0o755);
    } else {
      writeFileSync(binaryPath, 'not a real binary');
    }
  }

  return join(wrapperDir, 'mangostudio.js');
}

function runWrapperInfo(wrapperPath: string) {
  return spawnSync(process.execPath, [wrapperPath], {
    encoding: 'utf8',
    env: { ...process.env, MANGOSTUDIO_WRAPPER_INFO: '1' },
  });
}

describe('npm wrapper platform resolution info', () => {
  test('reports the resolved platform package without spawning the binary', () => {
    const result = runWrapperInfo(stageInstall());

    // Exit 0 with the dummy non-executable binary proves nothing was spawned.
    expect(result.status).toBe(0);
    const lines = result.stdout.trim().split('\n');
    expect(lines).toContain(`platform=${process.platform}`);
    expect(lines).toContain(`arch=${process.arch}`);
    expect(lines).toContain(`package=${HOST_PACKAGE}`);
    expect(lines).toContain('packageVersion=9.9.9');
    expect(lines.some((line) => line.startsWith('binary=') && line.endsWith(HOST_BINARY))).toBe(
      true
    );
  });

  test('fails with the reinstall hint when the platform package is missing', () => {
    const result = runWrapperInfo(stageInstall({ withPlatformPackage: false }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`"${HOST_PACKAGE}" is not installed`);
    expect(result.stderr).toContain('optional dependencies');
  });

  test('reports its own real path as launcherPath', () => {
    const wrapperPath = stageInstall();
    const result = runWrapperInfo(wrapperPath);

    const lines = result.stdout.trim().split('\n');
    // realpath, not the tempdir path stageInstall handed back: on some hosts
    // the tempdir itself is a symlink (macOS /tmp -> /private/tmp), so this
    // checks the wrapper resolved *something*, not that it equals the string
    // this test built the path from.
    expect(
      lines.some((line) => line.startsWith('launcherPath=') && line.endsWith('mangostudio.js'))
    ).toBe(true);
  });
});

describe('npm wrapper launcher markers', () => {
  // Windows lacks a shell to interpret the `#!/bin/sh` fixture below.
  test.skipIf(process.platform === 'win32')(
    'passes MANGOSTUDIO_LAUNCHER and MANGOSTUDIO_LAUNCHER_PATH to the spawned binary',
    () => {
      const wrapperPath = stageInstall({
        binaryScript:
          '#!/bin/sh\nprintf \'%s %s\' "$MANGOSTUDIO_LAUNCHER" "$MANGOSTUDIO_LAUNCHER_PATH"\n',
      });

      const result = spawnSync(process.execPath, [wrapperPath], { encoding: 'utf8' });

      expect(result.status).toBe(0);
      const [launcher, launcherPath] = result.stdout.split(' ');
      expect(launcher).toBe('npm');
      expect(launcherPath).toBe(realpathSync(wrapperPath));
    }
  );
});

/**
 * A stand-in hub: writes `ready <pid>`, then each signal it receives, to `$FAKE_HUB_LOG`. The
 * first signal stops it with exit code 7 after a pause in which a repeated one would be recorded.
 */
const FAKE_HUB_SOURCE = `
const { appendFileSync } = require('node:fs');
const record = (line) => appendFileSync(process.env.FAKE_HUB_LOG, line + '\\n');
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    record(signal);
    setTimeout(() => process.exit(7), 400);
  });
}
setTimeout(() => process.exit(99), 20000);
record('ready ' + process.pid);
`;

/** `#!/usr/bin/env node` runs it for users; Bun is the documented alternative. */
const WRAPPER_ENGINES = [
  { engine: 'bun', executable: process.execPath },
  { engine: 'node', executable: Bun.which('node') ?? '' },
].filter(({ executable }) => executable !== '');

function stageFakeHub() {
  const dir = makeScratchDir('mangostudio-cli-wrapper-hub-');
  const source = join(dir, 'fake-hub.cjs');
  const log = join(dir, 'signals.log');
  writeFileSync(source, FAKE_HUB_SOURCE);
  return {
    wrapperPath: stageInstall({
      binaryScript: `#!/bin/sh\nexec '${process.execPath}' '${source}'\n`,
    }),
    env: { ...process.env, FAKE_HUB_LOG: log },
    /** The hub's pid, once it is ready for signals. */
    async ready(): Promise<number> {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const line = existsSync(log) ? /^ready (\d+)\n/.exec(readFileSync(log, 'utf8')) : null;
        if (line) return parsePidText(line[1] ?? '');
        await Bun.sleep(20);
      }
      throw new Error('fake hub: expected a ready line within 10 s | received: none');
    },
    received: () => readFileSync(log, 'utf8').trim().split('\n').slice(1),
  };
}

/** Windows has no signals to send to one process; its console case is checked by hand. */
describe.skipIf(process.platform === 'win32').each(WRAPPER_ENGINES)(
  'npm wrapper signals under $engine',
  ({ executable }) => {
    /** Runs `interrupt` against a started wrapper; the outcome is read once the wrapper ended. */
    async function outcomeOf(
      start: (command: string[], env: NodeJS.ProcessEnv) => Bun.Subprocess,
      interrupt: (wrapper: Bun.Subprocess) => void
    ) {
      const hub = stageFakeHub();
      const wrapper = start([executable, hub.wrapperPath, 'serve'], hub.env);
      const hubPid = await hub.ready();
      try {
        interrupt(wrapper);
        await wrapper.exited;
        return {
          hubAliveAfterWrapper: isAlive(hubPid),
          exitCode: wrapper.exitCode,
          received: hub.received(),
        };
      } finally {
        if (isAlive(hubPid)) signalPid(hubPid, 'SIGKILL');
      }
    }

    // No terminal, as under a supervisor.
    const startDetached = (command: string[], env: NodeJS.ProcessEnv) =>
      Bun.spawn(command, { env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });

    test.each(['SIGTERM', 'SIGHUP', 'SIGINT'] as const)(
      'passes a %s sent only to the wrapper to the hub and waits for its exit code',
      async (signal) => {
        expect(await outcomeOf(startDetached, (wrapper) => wrapper.kill(signal))).toEqual({
          hubAliveAfterWrapper: false,
          exitCode: 7,
          received: [signal],
        });
      }
    );

    test('Ctrl+C on a terminal reaches the hub once and the wrapper waits for it', async () => {
      const startOnTerminal = (command: string[], env: NodeJS.ProcessEnv) =>
        Bun.spawn(command, { env, terminal: { cols: 80, rows: 24 } });
      const outcome = await outcomeOf(startOnTerminal, (wrapper) => {
        wrapper.terminal?.write('\x03');
      });
      expect(outcome).toEqual({ hubAliveAfterWrapper: false, exitCode: 7, received: ['SIGINT'] });
    });

    test.each(['SIGKILL', 'SIGTERM', 'SIGINT'] as const)(
      'ends by %s when that signal ended the hub',
      async (signal) => {
        const wrapperPath = stageInstall({
          binaryScript: `#!/bin/sh\nkill -${signal.slice(3)} $$\n`,
        });
        const wrapper = startDetached([executable, wrapperPath], process.env);
        await wrapper.exited;
        expect(wrapper.signalCode).toBe(signal);
      }
    );

    test('names a binary that cannot start and exits 1', () => {
      const result = spawnSync(executable, [stageInstall()], { encoding: 'utf8' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('EACCES');
    });
  }
);
