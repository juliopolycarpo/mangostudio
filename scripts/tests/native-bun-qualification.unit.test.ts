import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import {
  NATIVE_QUALIFICATION_TIMEOUT_SECONDS,
  nativeQualificationEnvironment,
  parseNativeQualificationArgs,
  runNativeQualification,
} from '../lib/native-bun-qualification';
import type {
  NativeCommandOptions,
  NativeCommandReceipt,
  NativeProcess,
} from '../lib/native-bun-qualification-process';
import {
  collectNativeTestEvidence,
  nativeTestInventory,
  type NativeTestLane,
} from '../lib/native-bun-qualification-results';
import {
  NATIVE_BUILDS,
  nativeBuildTarget,
  type NativeCompilerArtifact,
  nativeCompilerArtifacts,
  nativeSourceChanged,
  requireNativeBuildFeatures,
  sealNativeArtifact,
  sealNativeSource,
} from '../lib/native-bun-qualification-source';
import { readText } from './support/read-text';
import { walkRuntimeImports } from './support/runtime-imports';
import { useScratchDirs } from './support/scratch-dirs';
import { extractJobBlock } from './support/workflow-blocks';

const makeDir = useScratchDirs();

async function file(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

function git(root: string, args: readonly string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`fixture git ${args[0]}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** The source's default test producer, reduced to the lines the inventory reads. */
const PRODUCER = [
  '// !hasExplicitLaneSelection || runUnitLane',
  '// !hasExplicitLaneSelection || runIntegrationLane',
  "// workspaceLaneTasks('test:unit')",
  "// workspaceLaneTasks('test:integration')",
  "const PROTOCOL_TEST_COMMAND = ['bun', './scripts/protocol/test.ts', '--ts-only'];",
  "runCommand('root:test:protocol', PROTOCOL_TEST_COMMAND, { cwd: ROOT_DIR });",
  '// createRootScriptsCommand(phase, rootScriptsBase)',
  "// rootScriptsTask('unit')",
  '',
].join('\n');

const PROTOCOL_TASKS_PATH = 'scripts/protocol/tasks.ts';
/** The protocol launcher's TypeScript suite task, as the source spells its argv. */
const PROTOCOL_TASKS = [
  'tasks.push({',
  "  label: 'protocol:bun-test',",
  "  cmd: ['bun', 'test', '--timeout', '15000', 'packages/protocol', ...bunTestArgs],",
  '});',
  '',
].join('\n');

/** An API test file that the root lane's `scripts` path filter also selects. */
const ALSO_RUNS = 'apps/api/tests/unit/runtime-slot-scripts.test.ts';

/** A committed source of the current shape; `bunVersion: null` leaves out `.bun-version`. */
async function checkout(
  options: { bunVersion?: string | null } = {}
): Promise<{ root: string; out: string; sha: string }> {
  const base = makeDir('native-qualification-');
  const root = join(base, 'source');
  await mkdir(root);
  await file(
    join(root, 'package.json'),
    JSON.stringify({
      packageManager: 'bun@1.4.2',
      scripts: {
        test: 'bun ./scripts/test.ts',
        'test:scripts:workers':
          'bun ./scripts/run-test-workers.ts --lane=root -- bun test --timeout 15000 --isolate=modules scripts',
      },
    })
  );
  if (options.bunVersion !== null)
    await file(join(root, '.bun-version'), options.bunVersion ?? '1.4.2\n');
  await file(join(root, 'scripts/test.ts'), PRODUCER);
  await file(join(root, PROTOCOL_TASKS_PATH), PROTOCOL_TASKS);
  await file(
    join(root, 'scripts/lib/config.ts'),
    "export const ALL_WORKSPACE_NAMES = ['frontend', 'api', 'shared'];\n"
  );
  await file(
    join(root, 'scripts/lib/test.ts'),
    "const task = phase === 'unit' ? '//#test:scripts:workers' : '//#test:scripts';\n"
  );
  await file(
    join(root, 'scripts/lib/test-lanes.ts'),
    `export const lanes = [{ id: 'root', workers: { alsoRuns: ['${ALSO_RUNS}'] } }];\n`
  );
  await file(join(root, ALSO_RUNS), '// tracked API test about scripts\n');
  await file(join(root, 'scripts/root.test.ts'), '// tracked root test\n');
  await file(join(root, 'packages/protocol/protocol.test.ts'), '// tracked protocol test\n');
  await file(join(root, '.gitignore'), 'node_modules/\n.turbo/\n.mango/artifacts/\n');
  const scripts = {
    api: {
      'test:unit':
        'MANGOSTUDIO_DIAGNOSTIC_LOGS=0 bun ../../scripts/run-test-workers.ts --lane=api-unit -- bun test --timeout 15000 --isolate=modules tests/unit',
      'test:integration':
        'MANGOSTUDIO_DIAGNOSTIC_LOGS=0 bun ../../scripts/run-test-workers.ts --lane=api-integration -- bun test --timeout 15000 tests/integration',
    },
    shared: { 'test:unit': 'bun test --timeout 15000 tests/unit' },
    frontend: {
      'test:unit':
        'bun test --tsconfig-override=./tsconfig.test.json --parallel=4 --isolate=modules --timeout 15000 tests/unit',
      'test:integration':
        'bun test --tsconfig-override=./tsconfig.test.json --parallel=4 --isolate=modules --timeout 15000 tests/integration',
    },
  };
  for (const workspace of ['api', 'shared', 'frontend'] as const) {
    await file(
      join(root, `apps/${workspace}/package.json`),
      JSON.stringify({
        scripts: scripts[workspace],
      })
    );
    await file(join(root, `apps/${workspace}/tests/unit/unit.test.ts`), '// tracked unit test\n');
    if (workspace !== 'shared')
      await file(
        join(root, `apps/${workspace}/tests/integration/integration.test.ts`),
        '// tracked integration test\n'
      );
  }
  git(root, ['init', '-q']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['add', '.']);
  git(root, [
    '-c',
    'user.name=Qualification fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--no-verify',
    '-qm',
    'test: qualification fixture',
  ]);
  return { root, out: join(base, 'receipts'), sha: git(root, ['rev-parse', 'HEAD']) };
}

function isTestCall(call: { readonly label: string }): boolean {
  return call.label.startsWith('test-');
}

async function emptyNativeCensus(): Promise<NativeProcess[]> {
  await Promise.resolve();
  return [];
}

class FakeNativeCommands {
  readonly calls: NativeCommandOptions[] = [];
  bunRevision = '1.4.2+744846f84';
  checkExit = 0;
  unitExit = 0;
  integrationExit = 0;
  installExit = 0;
  omitIntegration = false;
  mutateSource = false;
  mutateArtifact = false;
  unobservedLabel: string | null = null;
  /** A command whose runner fails before it can produce any receipt, as a refused Windows Job does. */
  receiptlessLabel: string | null = null;
  sdkFeatures: Record<'runtime' | 'fake', readonly string[]> = {
    runtime: ['stdio'],
    fake: ['stdio', 'testing'],
  };
  primaryFeatures: Record<'runtime' | 'fake', readonly string[]> = { runtime: [], fake: [] };

  run = async (options: NativeCommandOptions): Promise<NativeCommandReceipt> => {
    this.calls.push(options);
    if (options.label === this.receiptlessLabel)
      throw new Error(`fixture runner refused ${options.label} evidence`);
    let content = '';
    if (options.label === 'bun-revision') content = `${this.bunRevision}\n`;
    if (options.label === 'rustc-version') content = 'rustc 1.99.0\n';
    if (options.label === 'cargo-version') content = 'cargo 1.99.0\n';
    if (options.label === 'cargo-normal-tree') content = 'mangostudio-runtime v0.1.1\n';
    if (options.label.startsWith('build-')) {
      const target = options.env.CARGO_TARGET_DIR;
      if (!target) throw new Error('fake build expected its own target directory');
      const suffix = process.platform === 'win32' ? '.exe' : '';
      const path =
        options.label === 'build-runtime'
          ? `debug/mangostudio-runtime${suffix}`
          : `debug/examples/fake_cursor_agent${suffix}`;
      await file(join(target, path), options.label);
      const build = options.label === 'build-runtime' ? 'runtime' : 'fake';
      const rows = [
        {
          reason: 'compiler-artifact',
          package_id: 'mango-external-agents',
          target: { name: 'mango_external_agents', kind: ['lib'] },
          features: this.sdkFeatures[build],
          executable: null,
          filenames: [],
        },
        {
          reason: 'compiler-artifact',
          package_id: 'mangostudio-runtime',
          target: {
            name: build === 'runtime' ? 'mangostudio-runtime' : 'fake_cursor_agent',
            kind: [build === 'runtime' ? 'bin' : 'example'],
          },
          features: this.primaryFeatures[build],
          executable: join(target, path),
          filenames: [join(target, path)],
        },
        { reason: 'build-finished', success: true },
      ];
      content = `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
    }
    if (options.label === 'check' && this.mutateSource)
      await file(
        join(options.root, 'scripts/root.test.ts'),
        '// mutation hidden from command exit\n'
      );
    if (options.label === 'test-unit' || options.label === 'test-integration') {
      const seal = await sealNativeSource(options.root);
      const lanes = await nativeTestInventory(
        options.root,
        seal.files.map((entry) => entry.path)
      );
      const integration = options.label === 'test-integration';
      const ran = ranLanes(lanes, this.omitIntegration).filter(
        (lane) => lane.id.endsWith('-integration') === integration
      );
      content = testLog(ran);
      // `scripts/test.ts` creates this directory; only the coverage lanes write reports into it.
      await mkdir(join(options.root, '.mango/artifacts/junit'), { recursive: true });
      for (const lane of ran)
        if (lane.report) await file(join(options.root, lane.report), workerReport(lane));
      if (this.mutateArtifact && options.env.MANGOSTUDIO_RUNTIME_BINARY)
        await file(options.env.MANGOSTUDIO_RUNTIME_BINARY, 'changed runtime bytes');
    }
    await file(join(options.out, `logs/${options.label}.log`), content);
    await file(join(options.out, `logs/${options.label}.stdout.log`), content);
    return {
      label: options.label,
      command: options.command,
      environment: {},
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 0,
      exitCode:
        {
          check: this.checkExit,
          install: this.installExit,
          'test-unit': this.unitExit,
          'test-integration': this.integrationExit,
        }[options.label] ?? 0,
      signal: null,
      timedOut: false,
      timeoutSeconds: options.timeoutSeconds,
      errors: [],
      log: `logs/${options.label}.log`,
      settlement: {
        scope: 'observed descendants and command process group',
        rootObserved: options.label !== this.unobservedLabel,
        pollIntervalMs: 1_000,
        observed: [],
        survivors: [],
        snapshotErrors: [],
        empty: true,
      },
    };
  };
}

function ranLanes(lanes: readonly NativeTestLane[], omitIntegration: boolean): NativeTestLane[] {
  return lanes.filter((lane) => !omitIntegration || !lane.id.endsWith('integration'));
}

/** The merged JUnit report of a worker lane: one passing case per file. */
function workerReport(lane: NativeTestLane): string {
  const cases = lane.files.map((path) => `<testcase file="${path}" name="${lane.id} case" />`);
  return `<testsuites tests="${cases.length}">${cases.join('')}</testsuites>`;
}

/** One passing case per file, with the task prefix Turbo gives each lane's lines. */
function testLog(lanes: readonly NativeTestLane[]): string {
  return lanes
    .flatMap((lane) => {
      const count = lane.files.length;
      const cases = lane.files.flatMap((path) => [
        `${lane.cwd ? path.slice(lane.cwd.length + 1) : path}:`,
        `(pass) ${lane.id} case [1.00ms]`,
      ]);
      const summary = `Ran ${count} ${count === 1 ? 'test' : 'tests'} across ${count} ${count === 1 ? 'file' : 'files'}. [1.00ms]`;
      return [...cases, `${count} pass`, '0 fail', summary].map(
        (line) => `${lane.task ? `${lane.task}: ` : ''}${line}\n`
      );
    })
    .join('');
}

describe('qualification inputs and seals', () => {
  test('retains compiled Cargo features and rejects incomplete compiler receipts', () => {
    const artifact = {
      reason: 'compiler-artifact',
      package_id: 'registry#sdk@0.3.2',
      target: { name: 'sdk', kind: ['lib'] },
      features: ['default', 'testing'],
      executable: null,
      filenames: ['sdk.rlib'],
    };
    const json = `${JSON.stringify(artifact)}\n${JSON.stringify({ reason: 'build-finished', success: true })}\n`;
    expect(nativeCompilerArtifacts(json)[0].features).toEqual(['default', 'testing']);
    expect(() => nativeCompilerArtifacts(JSON.stringify(artifact))).toThrow(
      'Missing or truncated Cargo build receipt'
    );
    expect(() => nativeCompilerArtifacts('{"reason":"compiler-artifact"}')).toThrow(
      'expected package, target, features'
    );
  });

  test('names a setup build by its exact arguments, whatever spells argv0', () => {
    const { runtime, fake } = NATIVE_BUILDS;
    expect(nativeBuildTarget(runtime.command)).toBe('runtime');
    expect(nativeBuildTarget(['C:\\cargo\\bin\\cargo.exe', ...fake.command.slice(1)])).toBe('fake');
    for (const other of [
      [...runtime.command, '--release'],
      runtime.command.slice(0, -1),
      ['cargo', 'test'],
      ['cargo'],
    ])
      expect(
        nativeBuildTarget(other),
        `expected no setup build for: ${other.join(' ')} | received: ${nativeBuildTarget(other)}`
      ).toBeNull();
  });

  test('returns the artifacts that prove a default feature graph and rejects any other', () => {
    const artifact = (
      overrides: Partial<NativeCompilerArtifact>,
      packageId = 'path+file:///repo/crates/mangostudio-runtime#0.1.1'
    ): NativeCompilerArtifact => ({
      packageId,
      target: 'unrelated',
      kind: ['lib'],
      features: [],
      executable: null,
      filenames: [],
      ...overrides,
    });
    const sdk = artifact(
      { features: ['testing', 'stdio'] },
      'registry#mango-external-agents@0.3.2'
    );
    const example = artifact({
      target: 'fake_cursor_agent',
      kind: ['example'],
      executable: '/out/fake_cursor_agent',
    });

    expect(requireNativeBuildFeatures([sdk, artifact({}), example], 'fake')).toEqual({
      sdk: [sdk],
      primary: [example],
    });
    expect(() => requireNativeBuildFeatures([sdk, example], 'runtime')).toThrow(
      'Invalid runtime SDK features [["testing","stdio"]]; expected ["stdio"]'
    );
    expect(() => requireNativeBuildFeatures([example], 'fake')).toThrow(
      'Invalid fake SDK features []; expected ["stdio","testing"]'
    );
    expect(() =>
      requireNativeBuildFeatures([sdk, { ...example, features: ['testing'] }], 'fake')
    ).toThrow('Invalid compiler executable fake_cursor_agent features [["testing"]]');
    expect(() =>
      requireNativeBuildFeatures([sdk, { ...example, executable: null }], 'fake')
    ).toThrow('expected an actual example executable with default empty features');
  });

  test('requires full SHA and distinct flag values', () => {
    expect(
      parseNativeQualificationArgs(['--root=source', '--out=receipts', '--sha', 'a'.repeat(40)]).sha
    ).toBe('a'.repeat(40));
    expect(() => parseNativeQualificationArgs(['--root', 'source'])).toThrow(
      'Missing --root or --out'
    );
    expect(() =>
      parseNativeQualificationArgs(['--root', 'source', '--out', 'receipts', '--sha', 'deadbeef'])
    ).toThrow('full 40-character');
    expect(() =>
      parseNativeQualificationArgs(['--root', 'source', '--root', 'other', '--out', 'receipts'])
    ).toThrow('expected one --root');
  });

  test('keeps an inline path value whole when the path itself contains an equals sign', () => {
    const parsed = parseNativeQualificationArgs(['--root=source=a', '--out=receipts=b=c']);
    expect(
      [parsed.root, parsed.out],
      `expected inline values: source=a, receipts=b=c | received: ${parsed.root}, ${parsed.out}`
    ).toEqual([resolve('source=a'), resolve('receipts=b=c')]);
  });

  test('keeps Turbo telemetry disabled after clearing every inherited TURBO_ selector', () => {
    const env = nativeQualificationEnvironment({ TURBO_TELEMETRY_DISABLED: '1', TURBO_TEAM: 'x' });
    expect(
      env.TURBO_TELEMETRY_DISABLED,
      `expected TURBO_TELEMETRY_DISABLED: 1 | received: ${env.TURBO_TELEMETRY_DISABLED}`
    ).toBe('1');
    expect(env.TURBO_TEAM).toBeUndefined();
    expect(nativeQualificationEnvironment({}).TURBO_TELEMETRY_DISABLED).toBe('1');
  });

  test('clears inherited subset/cache/Cargo configuration while retaining PATH', () => {
    const env = nativeQualificationEnvironment({
      PATH: '/fixture/path',
      MANGOSTUDIO_BUN_TEST_ARGS: '--shard=1/8',
      MANGO_TEST_WORKERS: '8',
      MANGOSTUDIO_RUNTIME_BINARY: '/old/runtime',
      TURBO_TOKEN: 'private',
      TURBO_FORCE: 'false',
      TURBO_CACHE_DIR: '/old/cache',
      RUSTFLAGS: '--cfg old',
      CARGO_TARGET_DIR: '/old/target',
      DATABASE_PATH: '/old/database',
    });
    expect(env.PATH).toBe('/fixture/path');
    expect(env.TURBO_FORCE).toBeUndefined();
    expect(env.MANGOSTUDIO_BUN_TEST_ARGS).toBe('');
    for (const key of [
      'MANGOSTUDIO_RUNTIME_BINARY',
      'TURBO_TOKEN',
      'TURBO_CACHE_DIR',
      'RUSTFLAGS',
      'CARGO_TARGET_DIR',
      'DATABASE_PATH',
      'MANGO_TEST_WORKERS',
    ])
      expect(env[key]).toBeUndefined();
  });

  test('detects tracked byte and executable mutations independently of HEAD', async () => {
    const source = await checkout();
    const before = await sealNativeSource(source.root);
    expect(before.head).toBe(source.sha);
    expect(before.status).toBe('');
    expect(nativeSourceChanged(before, await sealNativeSource(source.root))).toBe(false);
    await file(join(source.root, 'scripts/root.test.ts'), '// tracked root test\r\n');
    const after = await sealNativeSource(source.root);
    expect(after.head).toBe(before.head);
    expect(nativeSourceChanged(before, after)).toBe(true);
    const binary = join(source.out, 'binary');
    await file(binary, 'before');
    const artifact = await sealNativeArtifact(binary);
    await file(binary, 'after');
    expect((await sealNativeArtifact(binary)).sha256).not.toBe(artifact.sha256);
  });

  test('seals tracked symlink text and rejects a replacement with regular file bytes', async () => {
    const source = await checkout();
    const link = join(source.root, 'tracked-link');
    git(source.root, ['config', 'core.symlinks', 'true']);
    await symlink('scripts/root.test.ts', link);
    git(source.root, ['add', 'tracked-link']);
    const seal = await sealNativeSource(source.root);
    expect(seal.files.find((entry) => entry.path === 'tracked-link')?.mode).toBe('120000');
    expect(seal.files.find((entry) => entry.path === 'tracked-link')?.bytes).toBe(
      Buffer.byteLength('scripts/root.test.ts')
    );
    await rm(link);
    await file(link, 'scripts/root.test.ts');
    await expect(sealNativeSource(source.root)).rejects.toThrow(
      'expected filesystem symlink matching Git mode 120000'
    );
  });

  test('inventories all seven default lanes and rejects source producer drift', async () => {
    const source = await checkout();
    const seal = await sealNativeSource(source.root);
    const lanes = await nativeTestInventory(
      source.root,
      seal.files.map((entry) => entry.path)
    );
    expect(lanes.map((lane) => lane.id)).toEqual([
      'root',
      'protocol',
      'api-unit',
      'shared-unit',
      'frontend-unit',
      'api-integration',
      'frontend-integration',
    ]);
    await file(join(source.root, 'scripts/test.ts'), '// changed selection semantics\n');
    await expect(
      nativeTestInventory(
        source.root,
        seal.files.map((entry) => entry.path)
      )
    ).rejects.toThrow('Unknown default test producer');
  });

  test('accepts a baseline frontend script that still isolates a global per file', async () => {
    const source = await checkout();
    const tracked = (await sealNativeSource(source.root)).files.map((entry) => entry.path);
    const manifestPath = join(source.root, 'apps/frontend/package.json');
    const manifest = await Bun.file(manifestPath).text();

    await file(manifestPath, manifest.replaceAll('--isolate=modules', '--isolate'));
    const lanes = await nativeTestInventory(source.root, tracked);
    expect(lanes.find((lane) => lane.id === 'frontend-unit')?.script).toContain(' --isolate ');

    await file(manifestPath, manifest.replaceAll('--isolate=modules', '--no-isolate'));
    await expect(nativeTestInventory(source.root, tracked)).rejects.toThrow(
      /Invalid apps\/frontend\/package\.json test:unit: .*--no-isolate.*expected accepted direct producer/
    );
  });

  test('accepts the root and API unit worker scripts of this source and of older baselines', async () => {
    const source = await checkout();
    const tracked = (await sealNativeSource(source.root)).files.map((entry) => entry.path);
    const acceptedScript = async (
      id: 'root' | 'api-unit',
      script: string
    ): Promise<string | undefined> => {
      const [path, key] =
        id === 'root'
          ? ['package.json', 'test:scripts:workers']
          : ['apps/api/package.json', 'test:unit'];
      const manifestPath = join(source.root, path);
      const manifest = await Bun.file(manifestPath).json();
      manifest.scripts[key] = script;
      await file(manifestPath, JSON.stringify(manifest));
      const lanes = await nativeTestInventory(source.root, tracked);
      return lanes.find((lane) => lane.id === id)?.script;
    };

    const currentRoot: string = JSON.parse(readText('package.json')).scripts[
      'test:scripts:workers'
    ];
    expect(currentRoot).toContain(' --isolate=modules ');
    expect(await acceptedScript('root', currentRoot)).toBe(currentRoot);
    const previousRoot = currentRoot.replace(' --isolate=modules', '');
    expect(await acceptedScript('root', previousRoot)).toBe(previousRoot);

    const current: string = JSON.parse(readText('apps/api/package.json')).scripts['test:unit'];
    expect(current).toContain(' --isolate=modules ');
    expect(await acceptedScript('api-unit', current)).toBe(current);
    for (const isolation of [' --parallel=1 --isolate=modules', ' --parallel=1']) {
      const previous = current.replace(' --isolate=modules', isolation);
      expect(await acceptedScript('api-unit', previous)).toBe(previous);
    }
    await expect(
      acceptedScript('api-unit', current.replace('--isolate=modules', '--no-isolate'))
    ).rejects.toThrow(/Invalid apps\/api\/package\.json test:unit: .*--no-isolate/);
  });

  test('reads the protocol lane from the source and refuses a changed launcher or suite', async () => {
    const source = await checkout();
    const tracked = (await sealNativeSource(source.root)).files.map((entry) => entry.path);
    const protocol = async (): Promise<string | undefined> =>
      (await nativeTestInventory(source.root, tracked)).find((lane) => lane.id === 'protocol')
        ?.script;
    expect(await protocol()).toBe('bun test --timeout 15000 packages/protocol');

    await file(
      join(source.root, PROTOCOL_TASKS_PATH),
      PROTOCOL_TASKS.replace("'packages/protocol'", "'packages/protocol', '--retry', '2'")
    );
    await expect(
      protocol(),
      'expected the source suite argv with --retry to be refused | received: an accepted inventory'
    ).rejects.toThrow('expected an unfiltered single-attempt suite');

    await file(
      join(source.root, PROTOCOL_TASKS_PATH),
      PROTOCOL_TASKS.replace('...bunTestArgs', '...bunTestArgs, ...selection')
    );
    await expect(protocol()).rejects.toThrow('Unknown protocol test producer');

    await file(join(source.root, PROTOCOL_TASKS_PATH), PROTOCOL_TASKS);
    await file(
      join(source.root, 'scripts/test.ts'),
      PRODUCER.replace("'--ts-only']", "'--ts-only', '--', '--test-name-pattern', 'codec']")
    );
    await expect(protocol()).rejects.toThrow('Unknown protocol test producer');
  });

  test('refuses source scripts that select cases or repeat attempts', async () => {
    const source = await checkout();
    const seal = await sealNativeSource(source.root);
    for (const selector of [
      '--test-name-pattern=selected',
      '-t selected',
      '-tselected',
      '--only',
      '--changed=main',
      '--shard=1/2',
      '--path-ignore-patterns=ignored',
      '--retry=2',
      '--rerun-each=2',
    ]) {
      const manifest = await Bun.file(join(source.root, 'package.json')).json();
      manifest.scripts['test:scripts:workers'] =
        `bun ./scripts/run-test-workers.ts --lane=root -- bun test scripts ${selector}`;
      await file(join(source.root, 'package.json'), JSON.stringify(manifest));
      await expect(
        nativeTestInventory(
          source.root,
          seal.files.map((entry) => entry.path)
        )
      ).rejects.toThrow('expected an unfiltered single-attempt suite');
    }
  });
});

describe('qualification workflow', () => {
  // Checkouts and the evidence upload carry no step bound of their own.
  const UNBOUNDED_STEP_MINUTES = 10;

  test('uses no external packages in the producer source graph', () => {
    const { externalSpecifiers } = walkRuntimeImports('scripts/ci/native-bun-qualification.ts');
    expect([...externalSpecifiers]).toEqual([]);
  });

  test('runs the producer with Bun auto-install disabled and no tooling install', () => {
    const job = extractJobBlock(
      readText('.github/workflows/native-bun-qualification.yml'),
      'qualify'
    );

    expect(job).toContain('run: bun --no-install tooling/scripts/ci/native-bun-qualification.ts');
    expect(job).not.toMatch(/\bbun install\b/);
  });

  test('gives the job its bounded pre-steps and unbounded steps beyond the producer budget', () => {
    const job = extractJobBlock(
      readText('.github/workflows/native-bun-qualification.yml'),
      'qualify'
    );
    const jobMinutes = Number(/^ {4}timeout-minutes: (\d+)$/m.exec(job)?.[1]);
    const boundedStepMinutes = [...job.matchAll(/^ {8}timeout-minutes: (\d+)$/gm)].reduce(
      (total, step) => total + Number(step[1]),
      0
    );
    const required =
      NATIVE_QUALIFICATION_TIMEOUT_SECONDS / 60 + boundedStepMinutes + UNBOUNDED_STEP_MINUTES;

    expect(
      boundedStepMinutes,
      'expected the Windows probe (10) and the quieting step (2) to declare their own bounds'
    ).toBe(12);
    expect(
      jobMinutes >= required,
      `expected qualify timeout-minutes: at least ${required} (producer ${NATIVE_QUALIFICATION_TIMEOUT_SECONDS / 60} + bounded steps ${boundedStepMinutes} + other steps ${UNBOUNDED_STEP_MINUTES}) | received: ${jobMinutes}`
    ).toBe(true);
  });
});

describe('full qualification receipts', () => {
  // One case per graph: a full fake run takes 3-5 s on Windows, so four in one test
  // outlast the lane's 15 s budget there.
  for (const target of ['runtime', 'fake'] as const) {
    for (const featureType of ['sdk', 'primary'] as const) {
      test(`rejects an altered ${target} ${featureType} feature graph before validation`, async () => {
        const source = await checkout();
        const fake = new FakeNativeCommands();
        if (featureType === 'sdk') fake.sdkFeatures[target] = ['different'];
        else fake.primaryFeatures[target] = ['different'];
        const receipt = await runNativeQualification(source, {
          runCommand: fake.run,
          snapshotProcesses: emptyNativeCensus,
        });
        expect(receipt.status).toBe('setup-failed');
        expect(receipt.setupErrors.join('\n')).toContain('features');
        expect(receipt.setupErrors.join('\n')).toContain('different');
        expect(fake.calls.some((call) => call.label === 'check' || isTestCall(call))).toBe(false);
      });
    }
  }

  test.each([
    { selector: 'canary', revision: '1.4.4-canary.1+98a436596', accepted: true },
    { selector: 'canary', revision: '1.4.5-canary.22+abcdef123', accepted: true },
    { selector: 'canary', revision: '1.4.2+744846f84', accepted: false },
    { selector: 'canary', revision: '1.4.4-canary.1+not-a-hash', accepted: false },
    { selector: 'canary', revision: 'garbage', accepted: false },
    { selector: '1.4.3', revision: '1.4.3+744846f84', accepted: true },
    { selector: 'v1.4.2', revision: '1.4.2+744846f84', accepted: true },
    { selector: '1.4.2-canary.7', revision: '1.4.2-canary.7+744846f84', accepted: true },
    { selector: '1.4.3', revision: '1.4.2+744846f84', accepted: false },
    { selector: '1.4.2', revision: '1.4.2-canary.1+744846f84', accepted: false },
    { selector: '1.4.2', revision: '1.4.2+broken', accepted: false },
    { selector: 'nightly', revision: '1.4.2+744846f84', accepted: false },
    { selector: '', revision: '1.4.2+744846f84', accepted: false },
  ])(
    'honours source Bun selector $selector for revision $revision',
    async ({ selector, revision, accepted }) => {
      // The package manager marker intentionally differs from several selectors:
      // this qualification belongs to the source checkout, not the tooling checkout.
      const source = await checkout({ bunVersion: `${selector}\n` });
      const fake = new FakeNativeCommands();
      fake.bunRevision = revision;
      const receipt = await runNativeQualification(source, {
        runCommand: fake.run,
        snapshotProcesses: emptyNativeCensus,
      });
      expect(
        receipt.status,
        `selector ${JSON.stringify(selector)} and revision ${JSON.stringify(revision)}`
      ).toBe(accepted ? 'qualified' : 'setup-failed');
      expect(receipt.toolchain['bun-revision']).toBe(`${revision}\n`);
      if (accepted) {
        expect(receipt.setupErrors).toEqual([]);
        expect(fake.calls.some((call) => call.label === 'install')).toBe(true);
      } else {
        expect(receipt.setupErrors.join('\n')).toContain(JSON.stringify(revision));
        expect(fake.calls.some((call) => call.label === 'install')).toBe(false);
      }
    }
  );

  test('refuses a checkout without .bun-version even when package.json pins the running Bun', async () => {
    const source = await checkout({ bunVersion: null });
    const fake = new FakeNativeCommands();
    const receipt = await runNativeQualification(source, {
      runCommand: fake.run,
      snapshotProcesses: emptyNativeCensus,
    });
    expect(receipt.status).toBe('setup-failed');
    expect(receipt.setupErrors).toEqual([
      'Error: Missing .bun-version; expected the source checkout to select its Bun there',
    ]);
    expect(fake.calls.some((call) => call.label === 'install')).toBe(false);
  });

  test('passes a complete single-attempt run with immutable source/artifacts and explicit binaries', async () => {
    const source = await checkout();
    const fake = new FakeNativeCommands();
    const receipt = await runNativeQualification(source, {
      runCommand: fake.run,
      snapshotProcesses: emptyNativeCensus,
    });
    expect(receipt.status).toBe('qualified');
    expect(receipt.setupErrors).toEqual([]);
    expect(receipt.validationErrors).toEqual([]);
    expect(receipt.tests?.complete).toBe(true);
    expect(receipt.terminal.empty).toBe(true);
    expect(
      fake.calls
        .filter((call) => call.label === 'check' || isTestCall(call))
        .map((call) => call.command)
    ).toEqual([
      ['bun', 'run', 'check'],
      ['bun', 'run', 'test', '--unit'],
      ['bun', 'run', 'test', '--integration'],
    ]);
    expect(receipt.commandPolicy.fullCommands).toEqual([
      'bun run check',
      'bun run test --unit',
      'bun run test --integration',
    ]);
    const targets = fake.calls
      .filter((call) => call.label.startsWith('build-'))
      .map((call) => call.env.CARGO_TARGET_DIR);
    expect(new Set(targets).size).toBe(2);
    const physicalTargets = join(await realpath(source.out), 'targets');
    expect(targets.every((target) => target?.startsWith(physicalTargets))).toBe(true);
    const testCall = fake.calls.find(isTestCall);
    expect(fake.calls.find((call) => call.label === 'rustc-version')?.timeoutSeconds).toBe(180);
    // Both builds draw on one 900 s budget: the runtime's own cap, then whatever is left.
    const fakeBuildTimeout =
      fake.calls.find((call) => call.label === 'build-fake-agent')?.timeoutSeconds ?? 0;
    expect(fake.calls.find((call) => call.label === 'build-runtime')?.timeoutSeconds).toBe(720);
    expect(
      fakeBuildTimeout > 870 && fakeBuildTimeout <= 900,
      `expected fake-agent build timeout: the rest of the 900 s build budget | received: ${fakeBuildTimeout}`
    ).toBe(true);
    expect(testCall?.env.MANGOSTUDIO_RUNTIME_BINARY).toBe(receipt.artifactsBefore[0].path);
    expect(testCall?.env.MANGOSTUDIO_FAKE_CURSOR_AGENT).toBe(receipt.artifactsBefore[1].path);
    expect(JSON.parse(await readFile(join(source.out, 'receipt.json'), 'utf8')).status).toBe(
      'qualified'
    );
    expect(
      (await collectNativeTestEvidence(source.root, source.out, receipt.tests?.inventory ?? []))
        .complete
    ).toBe(true);
  });

  test('owns a fresh outer cache while allowing nested Turbo fixtures to hit their caches', async () => {
    const source = await checkout();
    const fake = new FakeNativeCommands();
    const receipt = await runNativeQualification(source, {
      runCommand: fake.run,
      snapshotProcesses: emptyNativeCensus,
    });
    expect(receipt.status).toBe('qualified');
    const env = fake.calls.find(isTestCall)?.env;
    expect(env).toBeDefined();
    const fixture = join(source.out, 'nested-cache-probe');
    await file(
      join(fixture, 'package.json'),
      JSON.stringify({
        name: 'native-cache-probe',
        private: true,
        packageManager: 'bun@1.4.2',
        workspaces: ['packages/*'],
      })
    );
    await file(
      join(fixture, 'turbo.json'),
      JSON.stringify({ tasks: { probe: { inputs: ['input.txt'], outputs: [] } } })
    );
    await file(
      join(fixture, 'packages/probe/package.json'),
      JSON.stringify({ name: 'native-cache-probe-task', scripts: { probe: 'bun --revision' } })
    );
    await file(join(fixture, 'packages/probe/input.txt'), 'unchanged probe input');
    const outputs: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const child = Bun.spawn({
        cmd: [
          join(ROOT_DIR, 'node_modules', '.bin', 'turbo'),
          'run',
          'probe',
          '--cache-dir',
          join(fixture, '.turbo-cache'),
          '--ui=stream',
          '--log-order=stream',
        ],
        cwd: fixture,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(exitCode, `expected nested Turbo exit 0 | received: ${exitCode}: ${stderr}`).toBe(0);
      outputs.push(stdout);
    }
    expect(
      outputs[1],
      `expected a warm nested Turbo cache hit | received: ${outputs[1]}`
    ).toContain(':probe: cache hit');
    expect(outputs[0]).toContain(':probe: cache miss');
    const cache = join(await realpath(source.out), 'targets', 'turbo');
    expect(fake.calls.every((call) => call.env.TURBO_CACHE_DIR === cache)).toBe(true);
    expect(fake.calls.every((call) => call.env.TURBO_FORCE === undefined)).toBe(true);
    expect(await readdir(cache)).toEqual([]);
  });

  test('runs test once after a failing check and retains the failing check receipt', async () => {
    const source = await checkout();
    const fake = new FakeNativeCommands();
    fake.checkExit = 1;
    const receipt = await runNativeQualification(source, {
      runCommand: fake.run,
      snapshotProcesses: emptyNativeCensus,
    });
    expect(receipt.status).toBe('validation-failed');
    expect(fake.calls.filter(isTestCall)).toHaveLength(2);
    expect(receipt.tests?.complete).toBe(true);
    expect(receipt.validationErrors.join('\n')).toContain('check: exit 1');
  });

  // #3832: a failed unit phase of one `bun run test` hid every integration file.
  test('runs and records integration after a failed unit command, and stays unqualified', async () => {
    const source = await checkout();
    const fake = new FakeNativeCommands();
    fake.unitExit = 1;
    const receipt = await runNativeQualification(source, {
      runCommand: fake.run,
      snapshotProcesses: emptyNativeCensus,
    });
    expect(receipt.status).toBe('validation-failed');
    expect(receipt.validationErrors).toEqual(['test-unit: exit 1, signal null']);
    expect(fake.calls.filter(isTestCall).map((call) => call.timeoutSeconds)).toEqual([900, 600]);
    expect(receipt.tests?.lanes.filter((lane) => lane.id.endsWith('-integration'))).toMatchObject([
      { id: 'api-integration', summary: { tests: 1, files: 1 }, errors: [] },
      { id: 'frontend-integration', summary: { tests: 1, files: 1 }, errors: [] },
    ]);
  });

  test('stays unqualified when only the integration command fails', async () => {
    const source = await checkout();
    const fake = new FakeNativeCommands();
    fake.integrationExit = 1;
    const receipt = await runNativeQualification(source, {
      runCommand: fake.run,
      snapshotProcesses: emptyNativeCensus,
    });
    expect(receipt.status).toBe('validation-failed');
    expect(receipt.validationErrors).toEqual(['test-integration: exit 1, signal null']);
  });

  test('runs integration after a unit command that left no receipt, as on Windows', async () => {
    const source = await checkout();
    const fake = new FakeNativeCommands();
    fake.receiptlessLabel = 'test-unit';
    const receipt = await runNativeQualification(source, {
      runCommand: fake.run,
      snapshotProcesses: emptyNativeCensus,
    });
    expect(receipt.status).toBe('validation-failed');
    expect(receipt.commands.map((command) => command.label)).toContain('test-integration');
    expect(receipt.terminal.errors).toEqual([
      'test-unit: no command receipt; expected observed terminal settlement',
    ]);
  });

  test('never reports an empty terminal census for a command that left no receipt', async () => {
    const source = await checkout();
    const fake = new FakeNativeCommands();
    fake.receiptlessLabel = 'check';
    const receipt = await runNativeQualification(source, {
      runCommand: fake.run,
      snapshotProcesses: emptyNativeCensus,
    });
    expect(receipt.status).toBe('validation-failed');
    expect(receipt.commands.some((command) => command.label === 'check')).toBe(false);
    expect(fake.calls.filter(isTestCall)).toHaveLength(2);
    expect(
      receipt.terminal.empty,
      `expected terminal census empty: false | received: ${receipt.terminal.empty} with errors ${JSON.stringify(receipt.terminal.errors)}`
    ).toBe(false);
    expect(receipt.terminal.errors).toEqual([
      'check: no command receipt; expected observed terminal settlement',
    ]);
  });

  test('requires an observed full-suite root while recording fast metadata scope honestly', async () => {
    const source = await checkout();
    const fake = new FakeNativeCommands();
    fake.unobservedLabel = 'check';
    const receipt = await runNativeQualification(source, {
      runCommand: fake.run,
      snapshotProcesses: emptyNativeCensus,
    });
    expect(receipt.status).toBe('validation-failed');
    expect(receipt.validationErrors.join('\n')).toContain('check: command root was never observed');
    expect(fake.calls.filter(isTestCall)).toHaveLength(2);
    const metadataSource = await checkout();
    const metadata = new FakeNativeCommands();
    metadata.unobservedLabel = 'rustc-version';
    const qualified = await runNativeQualification(metadataSource, {
      runCommand: metadata.run,
      snapshotProcesses: emptyNativeCensus,
    });
    expect(qualified.status).toBe('qualified');
    expect(
      qualified.commands.find((command) => command.label === 'rustc-version')?.settlement
        .rootObserved
    ).toBe(false);
  });

  test('refuses misleading zero-exit receipts with skipped integration lanes', async () => {
    const source = await checkout();
    const fake = new FakeNativeCommands();
    fake.omitIntegration = true;
    const receipt = await runNativeQualification(source, {
      runCommand: fake.run,
      snapshotProcesses: emptyNativeCensus,
    });
    expect(receipt.commands.find((command) => command.label === 'test-integration')?.exitCode).toBe(
      0
    );
    expect(receipt.status).toBe('validation-failed');
    expect(receipt.tests?.complete).toBe(false);
    expect(receipt.validationErrors.join('\n')).toContain(
      'api-integration: Missing 1 required JUnit files'
    );
    expect(receipt.validationErrors.join('\n')).toContain(
      'frontend-integration: Missing 1 required files'
    );
  });

  test('retains setup failure separately and rejects mismatched source identity', async () => {
    const source = await checkout();
    const fake = new FakeNativeCommands();
    fake.installExit = 1;
    const receipt = await runNativeQualification(source, {
      runCommand: fake.run,
      snapshotProcesses: emptyNativeCensus,
    });
    expect(receipt.status).toBe('setup-failed');
    expect(receipt.setupErrors.join('\n')).toContain('install: exit 1');
    expect(fake.calls.some(isTestCall)).toBe(false);
    expect(
      JSON.parse(await readFile(join(source.out, 'receipt.json'), 'utf8')).sourceAfter.head
    ).toBe(source.sha);
    const other = await checkout();
    const mismatch = await runNativeQualification(
      { ...other, sha: 'f'.repeat(40) },
      { runCommand: fake.run, snapshotProcesses: emptyNativeCensus }
    );
    expect(mismatch.status).toBe('setup-failed');
    expect(mismatch.setupErrors.join('\n')).toContain(`Source HEAD ${other.sha}; expected`);
  });

  test('rejects source and runtime changes after validation', async () => {
    const source = await checkout();
    const fake = new FakeNativeCommands();
    fake.mutateSource = true;
    fake.mutateArtifact = true;
    const receipt = await runNativeQualification(source, {
      runCommand: fake.run,
      snapshotProcesses: emptyNativeCensus,
    });
    expect(receipt.status).toBe('validation-failed');
    expect(receipt.validationErrors).toContain(
      'Source HEAD, tree, tracked bytes, or clean status changed during qualification'
    );
    expect(receipt.validationErrors).toContain(
      'Explicit runtime/fake-agent artifact bytes changed during qualification'
    );
  });
});
