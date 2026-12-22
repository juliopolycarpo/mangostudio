import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type BinaryCompilerMode, hubBuildConfig } from '../lib/build';
import { hostReleasePlatform } from '../lib/host-release-platform';
import { ALL_BINARY_TARGETS } from '../lib/release-targets';
import { removeTreeWithRetry } from '../lib/remove-tree';

const PROBE_VARIABLE = 'COMPILED_AUTOLOAD_PROBE';
const DOTENV_VALUE = 'read-from-working-directory-dotenv';
const PRELOAD_MARKER = 'bunfig-preload-ran';

let scratch: string;
let startDirectory: string;
let entry: string;

function binaryPath(name: string): string {
  return join(scratch, process.platform === 'win32' ? `${name}.exe` : name);
}

/** Compiles the probe with the hub's own config, changed only in what it compiles and where to. */
async function compileLikeHub(compiler: BinaryCompilerMode): Promise<string> {
  const host = ALL_BINARY_TARGETS.find(({ arch }) => arch === hostReleasePlatform());
  if (!host) throw new Error('expected a release platform host | received: unsupported host');
  const outfile = binaryPath(`hub-${compiler}`);
  const config = hubBuildConfig({
    entry,
    outfile,
    compiler,
    target: host.target,
    buildTime: '2026-01-01T00:00:00.000Z',
    buildInfo: { builtAt: '2026-01-01T00:00:00.000Z', gitSha: 'abc123def456', gitDirty: false },
    buildType: 'production',
    version: '0.1.0',
    platformId: host.arch,
  });
  const result = await Bun.build({ ...config, root: scratch, tsconfig: undefined, throw: false });
  expect(
    result.success,
    `expected the ${compiler} compilation to succeed | received: ${result.logs.map(String).join('\n')}`
  ).toBe(true);
  return outfile;
}

/** Compiles the probe with both autoloads on. */
async function compileControl(): Promise<string> {
  const outfile = binaryPath('autoload-control');
  const result = await Bun.build({
    entrypoints: [entry],
    target: 'bun',
    compile: { outfile, trim: true, autoloadDotenv: true, autoloadBunfig: true },
    throw: false,
  });
  expect(
    result.success,
    `expected the control compilation to succeed | received: ${result.logs.map(String).join('\n')}`
  ).toBe(true);
  return outfile;
}

/** Runs `binary` in a directory holding a `.env` and a `bunfig.toml`, with a clean environment. */
function runInConfiguredDirectory(binary: string): { stdout: string; stderr: string } {
  // The caller's environment minus the probe, so a variable set in the shell
  // running the tests cannot stand in for the one the `.env` file would supply.
  const { [PROBE_VARIABLE]: _inherited, ...inheritedEnvironment } = process.env;
  const result = Bun.spawnSync([binary], {
    cwd: startDirectory,
    env: { ...inheritedEnvironment, HOME: scratch, USERPROFILE: scratch },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return { stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'compiled-autoload-'));
  startDirectory = join(scratch, 'start-here');
  mkdirSync(startDirectory);
  writeFileSync(join(startDirectory, '.env'), `${PROBE_VARIABLE}=${DOTENV_VALUE}\n`);
  writeFileSync(join(startDirectory, 'preload.js'), `console.log('${PRELOAD_MARKER}');\n`);
  writeFileSync(join(startDirectory, 'bunfig.toml'), 'preload = ["./preload.js"]\n');
  entry = join(scratch, 'entry.ts');
  writeFileSync(entry, `console.log('probe=' + String(process.env.${PROBE_VARIABLE}));\n`);
});

afterAll(() => {
  // The directory holds executables that just ran; Windows keeps them locked for a moment.
  removeTreeWithRetry(scratch);
});

// The compiled hub's configuration has one parser, apps/api/src/lib/config.ts.
// A `.env` or `bunfig.toml` in whatever directory the hub is started from must
// not reach it.
describe('compiled binary configuration autoload', () => {
  // Without this the assertions below could pass because the fixture stopped
  // working, not because the switches did.
  test('control: a binary compiled without the opt-outs reads both files', async () => {
    const output = runInConfiguredDirectory(await compileControl());

    expect(
      output.stdout,
      `expected the control binary to print probe=${DOTENV_VALUE} | received: ${output.stdout}`
    ).toContain(`probe=${DOTENV_VALUE}`);
    expect(
      output.stdout,
      `expected the control binary to print ${PRELOAD_MARKER} | received: ${output.stdout}`
    ).toContain(PRELOAD_MARKER);
  });

  test.each(['native', 'bytecode'] as const)(
    'the %s hub compile options ignore the working directory .env and bunfig.toml',
    async (mode) => {
      const output = runInConfiguredDirectory(await compileLikeHub(mode));

      expect(
        output.stdout,
        `expected probe=undefined (no .env read) | received: ${output.stdout}`
      ).toContain('probe=undefined');
      expect(
        output.stdout,
        `expected no "${PRELOAD_MARKER}" line (no bunfig.toml read) | received: ${output.stdout}`
      ).not.toContain(PRELOAD_MARKER);
    }
  );
});
