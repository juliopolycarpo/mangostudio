import { expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = join(import.meta.dir, '../../..');
const FAKE_CLI = JSON.stringify(pathToFileURL(join(import.meta.dir, 'fake-cli.ts')).href);
const INTENTIONAL_FAILURE = 'fixture failed after installing its launcher';

function runFixtureSuite(sources: readonly string[]) {
  const directory = mkdtempSync(join(tmpdir(), 'mango-fake-cli-suite-test-'));
  try {
    const files = sources.map((source, index) => {
      const path = join(directory, `fixture-${index}.test.ts`);
      writeFileSync(path, source);
      return path;
    });
    const environment = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/^(?:TMPDIR|TEMP|TMP)$/iu.test(name))
    );
    const result = Bun.spawnSync([process.execPath, 'test', '--isolate=modules', ...files], {
      cwd: ROOT,
      env: { ...environment, TMPDIR: directory, TEMP: directory, TMP: directory },
      timeout: 20_000,
    });
    return {
      exitCode: result.exitCode,
      diagnostics: result.stdout.toString() + result.stderr.toString(),
      cacheDirectories: readdirSync(directory).filter((name) => name.startsWith('mango-fake-cli-')),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** A file whose tests share the launcher of one `useFakeCli('win32')`; the last one can fail. */
function launcherUserFile(fail: boolean): string {
  return `
import { expect, test } from 'bun:test';
import { mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { useFakeCli } from ${FAKE_CLI};

const installFakeCli = useFakeCli('win32');
const launchers = () => readdirSync(tmpdir()).filter((name) => name.startsWith('mango-fake-cli-'));
let first = [];

test('first launcher user', () => {
  first = launchers();
  expect(first).toHaveLength(1);
  mkdirSync(join(tmpdir(), 'first'));
  installFakeCli(join(tmpdir(), 'first'), 'fixture', 'process.exitCode = 0;');
});

test('second launcher user', () => {
  mkdirSync(join(tmpdir(), 'second'));
  installFakeCli(join(tmpdir(), 'second'), 'fixture', 'process.exitCode = 0;');
  expect(launchers()).toEqual(first);
  ${fail ? `throw new Error(${JSON.stringify(INTENTIONAL_FAILURE)});` : ''}
});
`;
}

/** A file that installs no fake CLI, so it must not find or pay for a launcher. */
const NO_LAUNCHER_FILE = `
import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';

test('has no launcher', () => {
  expect(readdirSync(tmpdir()).filter((name) => name.startsWith('mango-fake-cli-'))).toEqual([]);
});
`;

test('compiles one launcher for the file that uses it and none for the others', () => {
  const result = runFixtureSuite([NO_LAUNCHER_FILE, launcherUserFile(false), NO_LAUNCHER_FILE]);
  expect(result.exitCode, result.diagnostics).toBe(0);
  expect(result.diagnostics).toContain('4 pass');
  expect(result.cacheDirectories).toEqual([]);
}, 30_000);

test('removes the launcher after a failing test', () => {
  const result = runFixtureSuite([launcherUserFile(true)]);
  expect(result.exitCode, result.diagnostics).toBe(1);
  expect(result.diagnostics).toContain('1 pass');
  expect(result.diagnostics).toContain('1 fail');
  expect(result.diagnostics).toContain(INTENTIONAL_FAILURE);
  expect(result.cacheDirectories).toEqual([]);
}, 30_000);

test('removes the private launcher directory when compiler spawning throws', () => {
  const result = runFixtureSuite([
    `
import { expect, spyOn, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { CompiledFakeCli } from ${FAKE_CLI};

test('compiler startup error leaves no directory', () => {
  function rejectCompilerStart(command) {
    expect(command).toContain('--compile');
    throw new Error('fixture compiler startup failed');
  }
  const compiler = spyOn(Bun, 'spawnSync').mockImplementationOnce(rejectCompilerStart);
  try {
    expect(() => new CompiledFakeCli().path()).toThrow('fixture compiler startup failed');
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith('mango-fake-cli-'))).toEqual([]);
  } finally {
    compiler.mockRestore();
  }
});
`,
  ]);
  expect(result.exitCode, result.diagnostics).toBe(0);
  expect(result.diagnostics).toContain('1 pass');
  expect(result.cacheDirectories).toEqual([]);
}, 30_000);
