import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR, type WorkspaceName, WORKSPACES } from './config';
import { trimmedHubFeatures } from './hub-trim';
import { type BinaryTarget, filterBinaryTargets, type ReleasePlatformId } from './release-targets';

const BUILDABLE_WORKSPACES: WorkspaceName[] = ['frontend', 'api'];

export type BinaryCompilerMode = 'native' | 'bytecode';

/** Resolve the TypeScript project used by the standalone compiler.
 * @example binaryCompileTsconfig('native')
 */
export function binaryCompileTsconfig(compiler: BinaryCompilerMode): string {
  return join(ROOT_DIR, compiler === 'native' ? 'tsconfig.native-build.json' : 'tsconfig.json');
}

/** Select the standalone compiler, naming invalid values. @example parseBinaryCompilerMode('native') */
export function parseBinaryCompilerMode(value: unknown = 'native'): BinaryCompilerMode {
  if (value === 'native' || value === 'bytecode') return value;
  throw new Error(`expected binary compiler: native | bytecode | received: ${String(value)}`);
}

/**
 * Native builds select the current platform and refuse cross-compilation before setup.
 * Bytecode builds retain the complete release-target selection.
 * @example binaryBuildTargets('native', 'linux-x64')
 */
export function binaryBuildTargets(
  compiler: BinaryCompilerMode,
  host: ReleasePlatformId | null,
  platform?: string
): BinaryTarget[] {
  if (compiler === 'native' && !host) {
    throw new Error('expected a supported native build host | received: unknown platform or libc');
  }
  const targets = filterBinaryTargets(
    platform ?? (compiler === 'native' ? (host ?? undefined) : undefined)
  );
  if (targets.length === 0) {
    throw new Error(`expected a release platform or Bun target | received: ${String(platform)}`);
  }
  const foreign =
    compiler === 'native' ? targets.find((target) => target.arch !== host) : undefined;
  if (foreign) {
    throw new Error(
      `expected native build target: ${host} | received: ${foreign.arch}. ` +
        'Run on the target platform, or select --compiler bytecode for cross-compilation.'
    );
  }
  return targets;
}

/** Which compile of the hub this is: a plain one, the one that records, or the one laid out by a record. */
export type AotOrderCompileOptions = Pick<Bun.CompileBuildOptions, 'aotOrder' | 'aotRecordOrder'>;

export interface HubBuildContext {
  /** The generated entry that embeds the frontend. */
  readonly entry: string;
  readonly outfile: string;
  readonly compiler: BinaryCompilerMode;
  readonly target: Bun.Build.CompileTarget;
  readonly buildTime: string;
  readonly buildInfo: {
    readonly builtAt: string;
    readonly gitSha: string;
    readonly gitDirty: boolean | 'unknown';
  };
  readonly buildType: string;
  readonly version: string;
  /** The release platform id (`linux-x64`, `windows-arm64`, ...) this target compiles for. */
  readonly platformId: ReleasePlatformId;
}

/** The `process.platform` a release platform's hub runs with. */
function processPlatform(platformId: ReleasePlatformId): NodeJS.Platform {
  if (platformId.startsWith('windows')) return 'win32';
  return platformId.startsWith('darwin') ? 'darwin' : 'linux';
}

/**
 * Constants stamped into every standalone hub: the build provenance the hub reports at runtime,
 * plus the release platform id (`BUILD_PLATFORM_ID`) a release binary reads back through
 * `resolveBuildPlatformId` to know which release asset it is, without having to guess from
 * `process.platform`/`process.arch` the way a source checkout must. `process.platform` is a
 * constant too, so a hub does not carry the branches of the other platforms.
 */
function hubBuildDefines(context: HubBuildContext): Record<string, string> {
  const constants: Record<string, string> = {
    'process.env.BUILD_TIME': context.buildTime,
    'process.env.BUILD_BUILT_AT': context.buildInfo.builtAt,
    'process.env.BUILD_GIT_SHA': context.buildInfo.gitSha,
    'process.env.BUILD_GIT_DIRTY': String(context.buildInfo.gitDirty),
    'process.env.BUILD_TYPE': context.buildType,
    'process.env.VERSION': context.version,
    'process.env.BUILD_PLATFORM_ID': context.platformId,
    'process.env.NODE_ENV': 'production',
    'process.platform': processPlatform(context.platformId),
  };
  return Object.fromEntries(
    Object.entries(constants).map(([name, value]) => [name, JSON.stringify(value)])
  );
}

/**
 * The `Bun.build` config of a standalone hub, as plain JSON values: `scripts/compile-hub.ts` reads
 * it from its command line.
 *
 * `native` compiles to machine code and removes the Bun features the hub never uses
 * (`hub-trim.ts`). `bytecode` is an explicit fallback that can cross-compile, where trimming only
 * drops Bun's command-line tools.
 *
 * The four `autoload` switches keep the compiled hub from reading configuration out of whatever
 * directory it is started in. Hub configuration has one parser, `apps/api/src/lib/config.ts`, which
 * reads `config.toml` and the `.env` beside it. A `.env` in the working directory is a second reader
 * that lands in the process environment, so it outranks both of those. They are spelled out so a
 * changed Bun default cannot turn one on silently.
 * @example hubBuildConfig({ ...context, compiler: 'native' }, { aotRecordOrder: true })
 */
export function hubBuildConfig(
  context: HubBuildContext,
  order: AotOrderCompileOptions = {}
): Bun.BuildConfig {
  const native = context.compiler === 'native';
  return {
    entrypoints: [context.entry],
    root: hubCompileRoot(context.compiler),
    // Native AOT needs a project for the generated entry outside the API
    // tree. That project excludes ambient root tests. Bytecode uses the root project.
    tsconfig: binaryCompileTsconfig(context.compiler),
    target: 'bun',
    format: 'esm',
    sourcemap: 'external',
    minify: context.buildType === 'production',
    bytecode: !native,
    define: hubBuildDefines(context),
    compile: {
      target: context.target,
      outfile: context.outfile,
      aot: native,
      trim: native ? { remove: trimmedHubFeatures(context.platformId) } : true,
      // Without the interpreter a string cannot run as code. This makes the attempt an `EvalError`,
      // which TypeBox probes for and falls back on.
      disallowCodeGenerationFromStrings: native,
      autoloadDotenv: false,
      autoloadBunfig: false,
      autoloadTsconfig: false,
      autoloadPackageJson: false,
      ...order,
    },
  };
}

/**
 * The module whose routes Elysia's build plugin compiles ahead of time, or null when the plugin is
 * not used. The bytecode hub keeps a JIT, so its routes compile when it runs.
 * @example elysiaAotEntry('native') // '<root>/apps/api/src/app.ts'
 */
export function elysiaAotEntry(compiler: BinaryCompilerMode): string | null {
  return compiler === 'native' ? join(hubCompileRoot(compiler), 'src/app.ts') : null;
}

/** The directory the hub compile runs in, which is also its bundle root. */
export function hubCompileRoot(compiler: BinaryCompilerMode): string {
  return compiler === 'native' ? join(ROOT_DIR, 'apps/api') : ROOT_DIR;
}

export interface BuildSelection {
  runnableWorkspaces: WorkspaceName[];
  skippedWorkspaces: WorkspaceName[];
}

/** Select only workspaces that expose a build entrypoint. // Usage: selectBuildWorkspaces(['api']); */
export function selectBuildWorkspaces(workspaces: WorkspaceName[]): BuildSelection {
  return {
    runnableWorkspaces: workspaces.filter(isBuildWorkspace),
    skippedWorkspaces: workspaces.filter((workspace) => !isBuildWorkspace(workspace)),
  };
}

/** Build a filtered Turbo build command. // Usage: createTurboBuildCommand(['frontend']); */
export function createTurboBuildCommand(
  workspaces: WorkspaceName[],
  cacheArguments: readonly string[] = []
): string[] {
  const filters = workspaces.map((workspace) => `--filter=${WORKSPACES[workspace].packageName}`);
  return ['turbo', 'run', 'build', ...filters, ...cacheArguments];
}

function isBuildWorkspace(workspace: WorkspaceName): boolean {
  return BUILDABLE_WORKSPACES.includes(workspace);
}

/**
 * Where the standalone build parks the previous frontend bundle while the
 * sidecar rebuilds: a sibling of `dist/` keyed by the build's pid, so two
 * builds never share one. Turbo hashes every file Git does not ignore, so the
 * root `.gitignore` must carry a rule matching this name; the build-script test
 * takes the name from here and fails when no rule matches it.
 * // Usage: frontendDistAsidePath('/repo/apps/frontend/dist', 4242) // → '/repo/apps/frontend/dist.aside-4242'
 */
export function frontendDistAsidePath(frontendDist: string, pid: number): string {
  return `${frontendDist}.aside-${pid}`;
}

/**
 * Delete the standalone `README.md` left by an earlier build, before a binary build starts.
 *
 * The README is the completion marker `archive-assets.ts` looks for, written only after every
 * platform has built and verified. A failed rebuild into a dirty output directory must not pass
 * for a finished one on the strength of the previous build's README.
 * // Usage: discardStandaloneReadme('.mango/out')
 */
export function discardStandaloneReadme(outDir: string): void {
  rmSync(join(outDir, 'README.md'), { force: true });
}
