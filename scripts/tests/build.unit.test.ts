import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import ts from '@typescript/typescript6';

import {
  binaryBuildTargets,
  binaryCompileTsconfig,
  createTurboBuildCommand,
  discardStandaloneReadme,
  elysiaAotEntry,
  frontendDistAsidePath,
  hubBuildConfig,
  type HubBuildContext,
  hubCompileRoot,
  parseBinaryCompilerMode,
  selectBuildWorkspaces,
} from '../lib/build';
import { ROOT_DIR, WORKSPACES } from '../lib/config';
import { trimmedHubFeatures } from '../lib/hub-trim';
import { readText } from './support/read-text';

/** Spelled out here, not imported, so a rename or a dropped switch in the script fails the test. */
const AUTOLOAD_SWITCHES = [
  'autoloadDotenv',
  'autoloadBunfig',
  'autoloadTsconfig',
  'autoloadPackageJson',
] as const;

const HUB_BUILD: HubBuildContext = {
  entry: '/src/entry.ts',
  outfile: '/out/mangostudio',
  compiler: 'native',
  target: 'bun-linux-x64-musl',
  buildTime: '2026-01-01T00:00:00.000Z',
  buildInfo: { builtAt: '2026-01-01T00:00:00.000Z', gitSha: 'abc123def456', gitDirty: false },
  buildType: 'production',
  version: '0.1.0',
  platformId: 'linux-x64-musl',
};

/** The `compile` options of a hub build, which `hubBuildConfig` always gives as an object. */
function compileOptions(config: Bun.BuildConfig): Bun.CompileBuildOptions {
  if (typeof config.compile !== 'object') {
    throw new Error(`expected compile options: object | received: ${String(config.compile)}`);
  }
  return config.compile;
}

describe('discardStandaloneReadme', () => {
  test('removes a stale README and keeps the staged binaries', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'mangostudio-build-readme-'));
    try {
      mkdirSync(join(outDir, 'linux-x64'));
      writeFileSync(join(outDir, 'README.md'), 'from an earlier successful build');
      writeFileSync(join(outDir, 'linux-x64', 'mangostudio'), 'binary');

      discardStandaloneReadme(outDir);

      expect(
        {
          readme: existsSync(join(outDir, 'README.md')),
          binary: existsSync(join(outDir, 'linux-x64', 'mangostudio')),
        },
        'expected README.md removed and the binary kept'
      ).toEqual({ readme: false, binary: true });
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test('does nothing when no README exists', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'mangostudio-build-readme-'));
    try {
      expect(() => discardStandaloneReadme(outDir)).not.toThrow();
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

// A preload written to a temp directory has no node_modules above it. A bare package name in
// it sends Bun's auto-install to the npm registry, so the cases below waited on the network and
// timed out when it stalled. The preloads name the module by the file it resolves to here.
const FRONTEND_BUILD_HOST = pathToFileURL(
  Bun.resolveSync('@mangostudio/shared/frontend-build/host', ROOT_DIR)
).href;

/** Preload that reports uncacheable frontend inputs, so the script skips its planning step. */
function uncacheableInputsPreload(): string {
  return `
        import { mock } from 'bun:test';
        function fakeUncacheableFrontendInputs() { return ['--cache=local:,remote:']; }
        function fakeFrontendBuildHost() { return { frontendBuildCacheArguments: fakeUncacheableFrontendInputs }; }
        mock.module(${JSON.stringify(FRONTEND_BUILD_HOST)}, fakeFrontendBuildHost);
      `;
}

/** Preload that moves the checkout to `root` and answers Turbo commands for one scenario. */
function fakeTurboPreload(root: string, scenario: string): string {
  const dist = join(root, 'apps/frontend/dist');
  const metafile = join(root, 'apps/frontend/dist-metafile.json');
  const config = pathToFileURL(join(ROOT_DIR, 'scripts/lib/config.ts')).href;
  return `
        import { mock } from 'bun:test';
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        const config = ${JSON.stringify(config)};
        const originalConfig = await import(config);
        const root = ${JSON.stringify(root)};
        const dist = ${JSON.stringify(dist)};
        const metafile = ${JSON.stringify(metafile)};
        const scenario = ${JSON.stringify(scenario)};
        function fakeCheckoutConfig() { return { ...originalConfig, ROOT_DIR: root }; }
        function fakeFrontendCachePolicy() {
          return { frontendBuildCacheArguments: () => scenario === 'uncacheable' ? ['--cache=local:,remote:'] : [] };
        }
        function runFakeTurbo(input) {
          const command = Array.isArray(input) ? input : input.cmd;
          if (command[0] !== 'turbo') throw new Error('expected a Turbo command');
          const plan = !Array.isArray(input) && input.stdout === 'pipe';
          if (plan) {
            writeFileSync(join(root, 'planned'), JSON.stringify(command));
            if (scenario === 'plan-error') {
              const diagnostic = 'expected a workspace | received missing directory';
              return { stdout: new Response('').body, stderr: new Response(diagnostic).body, exited: Promise.resolve(17) };
            }
            const packageName = scenario === 'api' ? 'api' : 'frontend';
            const summary = JSON.stringify({ tasks: [{ taskId: '@mangostudio/' + packageName + '#build', directory: 'apps/' + packageName }] });
            return { stdout: new Response(summary).body, stderr: new Response('').body, exited: Promise.resolve(0) };
          }
          writeFileSync(join(root, 'executed'), JSON.stringify(command));
          if (scenario === 'frontend') {
            writeFileSync(join(dist, 'index.html'), 'cached bundle');
            writeFileSync(metafile, 'cached metadata');
          }
          return { pid: 100, exited: Promise.resolve(0), kill() {} };
        }
        mock.module(config, fakeCheckoutConfig);
        mock.module(${JSON.stringify(FRONTEND_BUILD_HOST)}, fakeFrontendCachePolicy);
        const nativeSpawn = Bun.spawn;
        Bun.spawn = (input, options) => {
          const command = Array.isArray(input) ? input : input.cmd;
          return command[0] === 'turbo' ? runFakeTurbo(input) : nativeSpawn(input, options);
        };
      `;
}

/** Stands in for the npm registry: answers 404 and keeps what it was asked. */
class FakeRegistry {
  readonly requests: string[] = [];
  private readonly server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      this.requests.push(`${request.method} ${new URL(request.url).pathname}`);
      return new Response('{"error":"Not found"}', { status: 404 });
    },
  });

  get url(): string {
    return `http://127.0.0.1:${this.server.port}/`;
  }

  stop(): Promise<void> {
    return this.server.stop(true);
  }
}

describe('build script', () => {
  test.each([
    ['uncacheable inputs', () => uncacheableInputsPreload()],
    ['fake Turbo', (directory: string) => fakeTurboPreload(directory, 'frontend')],
  ] as const)('the %s preload asks the package registry for nothing', async (_, source) => {
    const registry = new FakeRegistry();
    const directory = mkdtempSync(join(tmpdir(), 'mango-preload-registry-'));
    try {
      const preload = join(directory, 'preload.ts');
      const entry = join(directory, 'entry.ts');
      writeFileSync(preload, source(directory));
      writeFileSync(entry, '');
      // Not spawnSync: that would block the loop the fake registry answers on.
      const child = Bun.spawn([process.execPath, '--preload', preload, entry], {
        cwd: directory,
        env: { ...process.env, BUN_CONFIG_REGISTRY: registry.url },
        stdout: 'ignore',
        stderr: 'pipe',
      });
      const [exitCode, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ]);
      expect(exitCode, `(build script preload): expected exit 0 | received: ${stderr}`).toBe(0);
      expect(
        registry.requests,
        `(build script preload): expected no registry request | received: ${registry.requests[0]}`
      ).toEqual([]);
    } finally {
      await registry.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('keeps only build-capable workspaces', () => {
    expect(selectBuildWorkspaces(['frontend', 'shared', 'api'])).toEqual({
      runnableWorkspaces: ['frontend', 'api'],
      skippedWorkspaces: ['shared'],
    });
  });

  test('creates one filtered Turbo invocation for selected workspaces', () => {
    expect(createTurboBuildCommand(['api', 'frontend'])).toEqual([
      'turbo',
      'run',
      'build',
      '--filter=@mangostudio/api',
      '--filter=@mangostudio/frontend',
    ]);
  });

  test('passes a prelookup cache decision into filtered workspace builds', () => {
    expect(createTurboBuildCommand(['frontend'], ['--cache=local:,remote:'])).toEqual([
      'turbo',
      'run',
      'build',
      '--filter=@mangostudio/frontend',
      '--cache=local:,remote:',
    ]);
  });

  test('forwards general Turbo arguments and retains protocol workspace selection', () => {
    const child = Bun.spawnSync(
      [process.execPath, 'run', 'build:turbo', '--dry=json', '--filter=@mangostudio/protocol'],
      { cwd: ROOT_DIR, stdout: 'pipe', stderr: 'pipe' }
    );
    expect(child.exitCode, new TextDecoder().decode(child.stderr)).toBe(0);
    const result = JSON.parse(new TextDecoder().decode(child.stdout)) as {
      tasks: { taskId: string }[];
    };
    expect(result.tasks.map((task) => task.taskId)).toEqual(['@mangostudio/protocol#build']);
  });

  test('keeps owned Turbo cache flags before a forwarded task separator', () => {
    const directory = mkdtempSync(join(tmpdir(), 'turbo-cache-arguments-'));
    try {
      const preload = join(directory, 'force-uncacheable.ts');
      writeFileSync(preload, uncacheableInputsPreload());
      const child = Bun.spawnSync(
        [
          process.execPath,
          '--preload',
          preload,
          join(ROOT_DIR, 'scripts/build-turbo.ts'),
          '--dry=json',
          '--filter=@mangostudio/protocol',
          '--',
          '--tailwind-cache-probe',
        ],
        {
          cwd: ROOT_DIR,
          stdout: 'pipe',
          stderr: 'pipe',
          env: {
            ...process.env,
            PATH: `${join(ROOT_DIR, 'node_modules/.bin')}${delimiter}${process.env.PATH ?? ''}`,
          },
        }
      );
      expect(child.exitCode, new TextDecoder().decode(child.stderr)).toBe(0);
      const result = JSON.parse(new TextDecoder().decode(child.stdout)) as {
        tasks: { cliArguments: string[] }[];
      };
      expect(
        result.tasks[0].cliArguments,
        'owned cache flags must configure Turbo, not the task'
      ).toEqual(['--tailwind-cache-probe']);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each([
    ['default', [], 'frontend', true],
    ['directory selector', ['--filter=./apps/frontend', '--json'], 'frontend', true],
    ['API only', ['--filter=@mangostudio/api'], 'api', false],
    ['nested cwd', ['--cwd', 'apps', '--filter=@mangostudio/frontend'], 'frontend', true],
    ['external cwd', ['--cwd=..', '--filter=@mangostudio/frontend'], 'external', false],
    ['dry run', ['--dry=json', '--filter=@mangostudio/frontend'], 'dry', false],
    ['graph', ['--graph', '--filter=@mangostudio/frontend'], 'dry', false],
    ['invalid plan', ['--filter=./does-not-exist'], 'plan-error', false],
    ['uncacheable checkout', ['--filter=@mangostudio/frontend'], 'uncacheable', false],
  ] as const)(
    'only parks frontend outputs for a real cacheable build (%s)',
    (_, args, scenario, clears) => {
      const root = mkdtempSync(join(tmpdir(), 'mango-turbo-replay-'));
      try {
        const dist = join(root, 'apps/frontend/dist');
        const metafile = join(root, 'apps/frontend/dist-metafile.json');
        mkdirSync(dist, { recursive: true });
        writeFileSync(join(dist, 'stale.js'), 'old');
        writeFileSync(metafile, 'old');
        const probe = join(root, 'fake-turbo.ts');
        writeFileSync(probe, fakeTurboPreload(root, scenario));
        const result = Bun.spawnSync(
          [process.execPath, '--preload', probe, join(ROOT_DIR, 'scripts/build-turbo.ts'), ...args],
          { cwd: root, stdout: 'pipe', stderr: 'pipe' }
        );
        if (scenario === 'plan-error') {
          expect(result.exitCode, result.stderr.toString()).toBe(17);
          expect(result.stderr.toString()).toContain('received missing directory');
          expect(existsSync(join(root, 'executed'))).toBe(false);
          expect(readFileSync(join(dist, 'stale.js'), 'utf8')).toBe('old');
          expect(readFileSync(metafile, 'utf8')).toBe('old');
          return;
        }
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        expect(
          existsSync(join(dist, 'stale.js')),
          'expected stale chunk presence after Turbo'
        ).toBe(!clears);
        expect(existsSync(join(root, 'planned'))).toBe(
          scenario === 'frontend' || scenario === 'api'
        );
        expect(JSON.parse(readFileSync(join(root, 'executed'), 'utf8'))).toEqual([
          'turbo',
          'run',
          'build',
          ...args,
          ...(scenario === 'uncacheable' ? ['--cache=local:,remote:'] : []),
        ]);
        expect(readFileSync(metafile, 'utf8')).toBe(clears ? 'cached metadata' : 'old');
        expect(result.stdout.toString()).toBe('');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  test('exposes explicit root build scripts for turbo and binary packaging', () => {
    const manifest = JSON.parse(readText('package.json')) as {
      scripts?: Record<string, string>;
    };

    expect(manifest.scripts?.build).toBe('bun ./scripts/build.ts');
    expect(manifest.scripts?.['build:binary']).toBe('bun ./scripts/build.ts --binary');
    expect(manifest.scripts?.['build:turbo']).toBe('bun ./scripts/build-turbo.ts');
  });

  test('declares package-local Turbo outputs for build caching', () => {
    const apiTurbo = readText('apps/api/turbo.json');
    const frontendTurbo = readText('apps/frontend/turbo.json');

    for (const turboConfig of [apiTurbo, frontendTurbo]) {
      expect(turboConfig).toContain('"extends": ["//"]');
      expect(turboConfig).toContain('"dist/**"');
    }

    // The frontend build writes its metafile beside dist/ rather than inside
    // it, which also puts it outside the `dist/**` glob: without a second
    // declared output a cache hit restores the bundle and leaves a metafile
    // from some other build sitting next to it.
    expect(frontendTurbo).toContain('"dist-metafile.json"');
  });

  test('delegates workspace builds to one filtered Turbo command', () => {
    const buildScript = readText('scripts/build.ts');

    expect(buildScript).toContain('createTurboBuildCommand');
    expect(buildScript).toMatch(/runCommand\(\s*'build'/);
    expect(buildScript).not.toContain('runParallel(');
    expect(buildScript).toMatch(
      /buildsFrontend && cacheArguments.length === 0\s*\? await buildWithCleanFrontendOutputs\(ROOT_DIR, buildWorkspaces\)/
    );
  });

  test('keeps root formatting checks aware of Turbo configuration files', () => {
    const rootConfig = readText('scripts/lib/config.ts');

    expect(rootConfig).toContain("'turbo.jsonc'");
    expect(rootConfig).toContain("'apps/api/turbo.json'");
    expect(rootConfig).toContain("'apps/frontend/turbo.json'");
    expect(rootConfig).not.toContain('apps/runtime/');
  });

  test('stamps the build identity and the target platform into every standalone hub', () => {
    expect(hubBuildConfig(HUB_BUILD).define).toEqual({
      'process.env.BUILD_TIME': '"2026-01-01T00:00:00.000Z"',
      'process.env.BUILD_BUILT_AT': '"2026-01-01T00:00:00.000Z"',
      'process.env.BUILD_GIT_SHA': '"abc123def456"',
      'process.env.BUILD_GIT_DIRTY': '"false"',
      'process.env.BUILD_TYPE': '"production"',
      'process.env.VERSION': '"0.1.0"',
      'process.env.BUILD_PLATFORM_ID': '"linux-x64-musl"',
      'process.env.NODE_ENV': '"production"',
      'process.platform': '"linux"',
    });
  });

  test.each([
    ['windows-arm64', '"win32"'],
    ['darwin-x64', '"darwin"'],
    ['linux-arm64', '"linux"'],
  ] as const)('compiles the %s hub with process.platform as %s', (platformId, platform) => {
    expect(hubBuildConfig({ ...HUB_BUILD, platformId }).define?.['process.platform']).toBe(
      platform
    );
  });

  test('defaults to native AOT with trim, ESM and external sourcemaps', () => {
    const production = hubBuildConfig(HUB_BUILD);

    expect(production).toMatchObject({
      entrypoints: ['/src/entry.ts'],
      root: join(ROOT_DIR, 'apps/api'),
      tsconfig: binaryCompileTsconfig('native'),
      target: 'bun',
      format: 'esm',
      sourcemap: 'external',
      minify: true,
      bytecode: false,
      compile: {
        aot: true,
        target: 'bun-linux-x64-musl',
        outfile: '/out/mangostudio',
        disallowCodeGenerationFromStrings: true,
      },
    });
    expect(compileOptions(production).trim).toEqual({
      remove: trimmedHubFeatures('linux-x64-musl'),
    });
    expect(hubBuildConfig({ ...HUB_BUILD, buildType: 'development' }).minify).toBe(false);
  });

  test('compiles the routes of the hub app into native hubs only', () => {
    expect(elysiaAotEntry('native')).toBe(join(ROOT_DIR, 'apps/api/src/app.ts'));
    expect(elysiaAotEntry('bytecode')).toBeNull();
  });

  test('adds the AOT order options to the compile', () => {
    expect(compileOptions(hubBuildConfig(HUB_BUILD, { aotOrder: '/tmp/hub.order' }))).toMatchObject(
      { aot: true, aotOrder: '/tmp/hub.order' }
    );
    expect(compileOptions(hubBuildConfig(HUB_BUILD, { aotRecordOrder: true })).aotRecordOrder).toBe(
      true
    );
  });

  // `scripts/build.ts` hands the config to `scripts/compile-hub.ts` as JSON.
  test.each(['native', 'bytecode'] as const)('the %s config survives JSON', (compiler) => {
    const config = hubBuildConfig({ ...HUB_BUILD, compiler });
    expect(JSON.parse(JSON.stringify(config))).toEqual(config);
  });

  // The hub's configuration has one parser (apps/api/src/lib/config.ts). A
  // compiled hub that also reads `.env` or `bunfig.toml` from the directory it
  // happens to start in has a second one.
  test.each([
    ['production', 'native'],
    ['development', 'native'],
    ['production', 'bytecode'],
    ['development', 'bytecode'],
  ] as const)('the %s %s hub reads no configuration on its own', (buildType, compiler) => {
    const compile = compileOptions(hubBuildConfig({ ...HUB_BUILD, buildType, compiler }));

    expect(
      AUTOLOAD_SWITCHES.filter((name) => compile[name] !== false),
      `expected every autoload switch off in the ${buildType} ${compiler} hub | received: ${JSON.stringify(compile)}`
    ).toEqual([]);
  });

  test('native compilation discovers hub sources without ambient root tests', () => {
    const config = binaryCompileTsconfig('native');
    const read = ts.readConfigFile(config, ts.sys.readFile);
    expect(read.error, config).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT_DIR, undefined, config);
    expect(parsed.errors, config).toEqual([]);

    const roots = new Set(parsed.fileNames.map((path) => relative(ROOT_DIR, path)));
    const hub = join('apps', 'api', 'src', 'index.ts');
    const standaloneTest = join('scripts', 'tests', 'benchmark-runtime-version.unit.test.ts');
    expect(roots.has(hub), `expected native project to include ${hub}`).toBe(true);
    expect(roots.has(standaloneTest), `expected native project to exclude ${standaloneTest}`).toBe(
      false
    );
  });

  test('bytecode compilation uses the repository TypeScript config', () => {
    expect(binaryCompileTsconfig('bytecode')).toBe(join(ROOT_DIR, 'tsconfig.json'));
  });

  test('keeps broad trimmed ESM bytecode as an explicit fallback', () => {
    const config = hubBuildConfig({ ...HUB_BUILD, compiler: 'bytecode' });

    expect(config).toMatchObject({
      root: hubCompileRoot('bytecode'),
      format: 'esm',
      sourcemap: 'external',
      minify: true,
      bytecode: true,
      compile: { aot: false, trim: true, disallowCodeGenerationFromStrings: false },
    });
    expect(hubCompileRoot('bytecode')).toBe(ROOT_DIR);
  });

  test('uses the binary alias for standalone smoke builds', () => {
    expect(readText('scripts/test-build.ts')).toContain("'build:binary'");
  });

  test('loads the standalone smoke script before build output exists', () => {
    const result = Bun.spawnSync({
      cmd: ['bun', 'run', 'scripts/test-build.ts'],
      env: {
        ...process.env,
        DISTRIBUTION_CHANNEL: 'test',
        DISTRIBUTION_MANIFEST_PATH: join(
          tmpdir(),
          'mangostudio-missing-distribution-manifest.json'
        ),
        PLATFORM: 'linux-x64-musl',
        SKIP_BUILD: '1',
        SOURCE_SHA: 'abcdef0',
      },
    });
    const output = `${result.stdout.toString()}${result.stderr.toString()}`;

    expect(output).toContain('platform: linux-x64-musl');
    expect(output).toContain('Missing distribution manifest');
    expect(output).not.toContain('Building binary');
    expect(output).not.toContain('ReferenceError');
  });
});

describe('binary compiler selection', () => {
  test('selects native by default and accepts the explicit bytecode fallback', () => {
    expect(parseBinaryCompilerMode()).toBe('native');
    expect(parseBinaryCompilerMode('native')).toBe('native');
    expect(parseBinaryCompilerMode('bytecode')).toBe('bytecode');
  });

  test.each(['jit', '', null, 3])('names invalid compiler %j and the expected modes', (value) => {
    expect(() => parseBinaryCompilerMode(value)).toThrow(
      `expected binary compiler: native | bytecode | received: ${String(value)}`
    );
  });

  test('defaults native builds to the current target, including musl', () => {
    expect(binaryBuildTargets('native', 'linux-x64').map((target) => target.arch)).toEqual([
      'linux-x64',
    ]);
    expect(binaryBuildTargets('native', 'linux-arm64-musl').map((target) => target.arch)).toEqual([
      'linux-arm64-musl',
    ]);
    expect(
      binaryBuildTargets('native', 'windows-arm64', 'bun-windows-arm64').map(
        (target) => target.arch
      )
    ).toEqual(['windows-arm64']);
  });

  test('refuses cross-native builds before frontend or runtime setup', () => {
    expect(() => binaryBuildTargets('native', 'linux-x64', 'darwin-arm64')).toThrow(
      'expected native build target: linux-x64 | received: darwin-arm64'
    );
    expect(() => binaryBuildTargets('native', null)).toThrow(
      'expected a supported native build host | received: unknown platform or libc'
    );
    expect(() => binaryBuildTargets('bytecode', 'linux-x64', 'unknown')).toThrow(
      'expected a release platform or Bun target | received: unknown'
    );
  });

  test('retains all eight cross-build targets in bytecode mode', () => {
    expect(binaryBuildTargets('bytecode', 'linux-x64')).toHaveLength(8);
    expect(
      binaryBuildTargets('bytecode', 'linux-x64', 'darwin-arm64').map((target) => target.arch)
    ).toEqual(['darwin-arm64']);
  });
});

/**
 * What Turbo's default inputs would pick up: the untracked files Git does not
 * ignore, in a throwaway repository holding `gitignore` and one file under each
 * of `dirs`. The machine's own global ignore file is swapped for an empty one,
 * so the verdict belongs to the repository and not to whoever runs the test.
 */
function untrackedUnder(gitignore: string, dirs: readonly string[]): string[] {
  const repo = mkdtempSync(join(tmpdir(), 'mangostudio-aside-ignore-'));
  const git = (...args: string[]): string => {
    const result = Bun.spawnSync(['git', ...args], { cwd: repo });
    if (!result.success) throw new Error(`git ${args.join(' ')}: ${result.stderr.toString()}`);
    return result.stdout.toString();
  };
  try {
    git('init', '--quiet');
    const noGlobalIgnore = join(repo, '.git', 'no-global-ignore');
    writeFileSync(noGlobalIgnore, '');
    writeFileSync(join(repo, '.gitignore'), gitignore);
    for (const dir of dirs) {
      mkdirSync(join(repo, dir), { recursive: true });
      writeFileSync(join(repo, dir, 'index.html'), 'previous bundle');
    }
    const listed = git(
      '-c',
      `core.excludesFile=${noGlobalIgnore}`,
      'ls-files',
      '--others',
      '--exclude-standard'
    );
    return listed.split('\n').filter((file) => dirs.some((dir) => file.startsWith(`${dir}/`)));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

describe('frontendDistAsidePath', () => {
  const frontendDist = join(WORKSPACES.frontend.path, 'dist');
  const repoRelative = (path: string): string => relative(ROOT_DIR, path).split(sep).join('/');

  test('puts the previous bundle beside dist, one directory per pid', () => {
    const first = frontendDistAsidePath(frontendDist, 4242);
    const second = frontendDistAsidePath(frontendDist, 4243);
    const shape = {
      beside: dirname(first) === dirname(frontendDist),
      distinct: new Set([frontendDist, first, second]).size,
      keyedByPid: first.endsWith('4242'),
    };

    expect(
      shape,
      `expected backup beside dist, distinct per pid, keyed by pid: {"beside":true,"distinct":3,"keyedByPid":true} | received: ${JSON.stringify(shape)} (${first})`
    ).toEqual({ beside: true, distinct: 3, keyedByPid: true });
  });

  test('is the path withFrontendDistAside moves the bundle to', () => {
    const buildScript = readText('scripts/build.ts');

    expect(buildScript).toContain('frontendDistAsidePath(frontendDist, process.pid)');
    expect(buildScript).not.toContain('.aside-');
  });

  test('is listed as untracked when .gitignore has no rule for it', () => {
    // The control that keeps the next test honest: the probe must see an
    // unignored backup, or "nothing untracked" would pass for the wrong reason.
    const aside = repoRelative(frontendDistAsidePath(frontendDist, process.pid));

    expect(untrackedUnder('dist/\n', [aside])).toEqual([`${aside}/index.html`]);
  });

  test('is ignored by the root .gitignore, so Turbo never hashes the old bundle as frontend input', () => {
    const pids = [process.pid, 1, 2_147_483_647];
    const asides = pids.map((pid) => repoRelative(frontendDistAsidePath(frontendDist, pid)));
    const rule = `/${asides[0].replace(/\d+$/, '*')}/`;

    const untracked = untrackedUnder(readText('.gitignore'), asides);

    const verdict = untracked.length === 0 ? 'ignored' : `untracked ${untracked.join(', ')}`;
    expect(
      verdict,
      `expected dist backup ${asides[0]} (missing .gitignore rule: ${rule}): ignored | received: ${verdict}`
    ).toBe('ignored');
  });
});
