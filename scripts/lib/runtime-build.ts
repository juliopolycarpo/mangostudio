// The cargo-built `mangostudio-runtime` as a distribution input: which Rust
// target each release platform maps to, where a prebuilt binary is expected,
// when the local machine may build one itself, and what a staged binary must
// look like before it ships beside the hub. Dependency-free: the runtime build
// legs run `scripts/build-runtime.ts` with `bun --no-install`.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import {
  compareDottedVersions,
  type ExecutableArch,
  type ExecutableFormat,
  type ExecutableHeader,
  readExecutableHeader,
} from './executable-header';
import {
  ALL_BINARY_TARGETS,
  type BinaryTarget,
  type ReleasePlatformId,
  type ReleaseRuntimeBinaryName,
  runtimeBinaryName,
} from './release-targets';
import { readReleaseStamp } from './runtime-stamp';
import { windowsShortPath } from './windows-short-path';

/** The cargo package (and binary) that ships as `mangostudio-runtime[.exe]`. */
const RUNTIME_CARGO_PACKAGE = 'mangostudio-runtime';

/**
 * The version a source checkout's hub reports, and so the one a runtime it
 * installs into a WSL distribution or mounts into a container must report:
 * the handshake only accepts a hub-managed runtime of the same release.
 */
const DEVELOPMENT_RUNTIME_VERSION = 'dev';

/**
 * The version `bun run build:runtime` stamps: `dev` with `--dev`, otherwise
 * the release version, resolved only when it is needed so a checkout without
 * a valid one can still build for itself.
 *
 * @example
 * runtimeBuildVersion({ dev: true }, resolveReleaseVersion); // → 'dev'
 */
export function runtimeBuildVersion(
  options: { readonly dev: boolean },
  resolveRelease: () => string
): string {
  return options.dev ? DEVELOPMENT_RUNTIME_VERSION : resolveRelease();
}

/**
 * Oldest glibc a released `linux-x64`/`linux-arm64` runtime may require. The
 * Bun-compiled hub beside it already needs `GLIBC_2.17` (its highest versioned
 * symbol), so a runtime linked against the same floor adds no new requirement
 * to the pair. cargo-zigbuild pins it through the `<triple>.2.17` suffix.
 */
export const GLIBC_FLOOR = '2.17';

type RuntimeOs = 'linux' | 'darwin' | 'windows';

const RUNTIME_OS_VALUES: readonly RuntimeOs[] = ['linux', 'darwin', 'windows'];

interface RuntimeTargetSpec {
  /** Rust target triple, without any cargo-zigbuild glibc suffix. */
  readonly triple: string;
  readonly os: RuntimeOs;
  readonly arch: ExecutableArch;
  /** Linux only: which C library the binary links. */
  readonly libc?: 'gnu' | 'musl';
}

const RUNTIME_TARGETS: Readonly<Record<ReleasePlatformId, RuntimeTargetSpec>> = {
  'linux-x64': { triple: 'x86_64-unknown-linux-gnu', os: 'linux', arch: 'x64', libc: 'gnu' },
  'linux-arm64': { triple: 'aarch64-unknown-linux-gnu', os: 'linux', arch: 'arm64', libc: 'gnu' },
  'linux-x64-musl': {
    triple: 'x86_64-unknown-linux-musl',
    os: 'linux',
    arch: 'x64',
    libc: 'musl',
  },
  'linux-arm64-musl': {
    triple: 'aarch64-unknown-linux-musl',
    os: 'linux',
    arch: 'arm64',
    libc: 'musl',
  },
  'darwin-x64': { triple: 'x86_64-apple-darwin', os: 'darwin', arch: 'x64' },
  'darwin-arm64': { triple: 'aarch64-apple-darwin', os: 'darwin', arch: 'arm64' },
  'windows-x64': { triple: 'x86_64-pc-windows-msvc', os: 'windows', arch: 'x64' },
  'windows-arm64': { triple: 'aarch64-pc-windows-msvc', os: 'windows', arch: 'arm64' },
};

const FORMAT_BY_OS: Readonly<Record<RuntimeOs, ExecutableFormat>> = {
  linux: 'elf',
  darwin: 'macho',
  windows: 'pe',
};

/**
 * DLLs that ship only with the Visual C++ Redistributable, not with Windows:
 * a runtime importing one dies with STATUS_DLL_NOT_FOUND on a machine that
 * never installed it. The CRT is linked statically instead (`.cargo/config.toml`).
 */
const MSVC_REDIST_DLL = /^(?:vcruntime|msvcp)\d.*\.dll$/i;

/** The glibc dynamic loader each gnu target must name as its `PT_INTERP`. */
const GLIBC_LOADER: Readonly<Record<ExecutableArch, string>> = {
  x64: '/lib64/ld-linux-x86-64.so.2',
  arm64: '/lib/ld-linux-aarch64.so.1',
};

/**
 * The Rust target triple a release platform builds for.
 *
 * @example
 * rustTargetTriple('linux-arm64-musl'); // → 'aarch64-unknown-linux-musl'
 */
export function rustTargetTriple(platform: ReleasePlatformId): string {
  return RUNTIME_TARGETS[platform].triple;
}

/**
 * The operating system a release platform's runtime runs on.
 *
 * @example
 * runtimeTargetOs('windows-arm64'); // → 'windows'
 */
function runtimeTargetOs(platform: ReleasePlatformId): RuntimeOs {
  return RUNTIME_TARGETS[platform].os;
}

/**
 * The cargo invocation that builds one platform's runtime. With `zig`, gnu
 * targets link through cargo-zigbuild against {@link GLIBC_FLOOR} and musl
 * targets use zig as their C toolchain; other targets ignore the flag.
 *
 * @example
 * cargoRuntimeBuildCommand('linux-x64', { zig: true });
 * // → ['cargo', 'zigbuild', '--release', '--locked', '-p', 'mangostudio-runtime',
 * //    '--target', 'x86_64-unknown-linux-gnu.2.17']
 */
export function cargoRuntimeBuildCommand(
  platform: ReleasePlatformId,
  options: {
    readonly zig: boolean;
    readonly cargoHome?: string;
    /** The {@link windowsShortPath} of the Cargo home; `cargoHome` itself when that is given alone. */
    readonly shortCargoHome?: string;
  }
): string[] {
  const spec = RUNTIME_TARGETS[platform];
  const zig = options.zig && spec.os === 'linux';
  const target = zig && spec.libc === 'gnu' ? `${spec.triple}.${GLIBC_FLOOR}` : spec.triple;
  const cargoHome = options.cargoHome ?? resolveCargoHome();
  const shortCargoHome = options.shortCargoHome ?? options.cargoHome ?? windowsShortPath(cargoHome);
  return [
    'cargo',
    zig ? 'zigbuild' : 'build',
    '--release',
    '--locked',
    '-p',
    RUNTIME_CARGO_PACKAGE,
    '--target',
    target,
    ...BUNDLED_AWS_LC_CONFIG_ARGS,
    ...remapCargoHomeConfigArgs(cargoHome),
    ...remapAwsLcSourceConfigArgs(platform, [cargoHome, shortCargoHome]),
  ];
}

/**
 * Where crate sources and git checkouts live: `CARGO_HOME`, else `~/.cargo`. On Windows Cargo
 * takes the home directory from `USERPROFILE` and ignores `HOME`, which Git Bash sets to a
 * different spelling, so the order differs by platform.
 */
export function resolveCargoHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const configured = env.CARGO_HOME?.trim();
  if (configured) return configured;
  const home = platform === 'win32' ? env.USERPROFILE : env.HOME;
  return join(home?.trim() || homedir(), '.cargo');
}

/**
 * Compiles the AWS-LC that `Cargo.lock` names. Without this, `aws-lc-sys` links an AWS-LC it finds
 * installed on the machine, which the runtime input digest cannot see.
 */
const BUNDLED_AWS_LC_CONFIG_ARGS = ['--config', 'env.AWS_LC_SYS_USE_SYSTEM="0"'] as const;

/** What a remapped Cargo home reads as in panic locations and strings. */
const CARGO_HOME_REMAP_TARGET = '/cargo';

/**
 * `--config` arguments that add `--remap-path-prefix=<cargoHome>=/cargo` to the
 * target's rustc flags, so a panic location reads
 * `/cargo/registry/src/index.crates.io-<hash>/tokio-1.x/src/…` rather than the
 * builder's home directory.
 *
 * It goes through a `target.'cfg(all())'` table because rustflags from
 * matching `cfg()` tables are concatenated: `RUSTFLAGS` or
 * `CARGO_ENCODED_RUSTFLAGS` would replace the Windows `+crt-static` flag in
 * `.cargo/config.toml`, and `[build] rustflags` would also reach dev builds
 * and debugger paths. With `--target` set, build scripts and proc macros
 * (host artifacts) are not affected. The value depends on the builder's Cargo
 * home only, which is stable between runs of one machine, so caches keep
 * their keys. The workspace root needs no remap: cargo hands rustc workspace
 * sources by relative path.
 *
 * @example
 * remapCargoHomeConfigArgs('/home/me/.cargo');
 * // → ['--config', `target.'cfg(all())'.rustflags=["--remap-path-prefix=/home/me/.cargo=/cargo"]`]
 */
function remapCargoHomeConfigArgs(cargoHome: string): string[] {
  const flag = `--remap-path-prefix=${cargoHome}=${CARGO_HOME_REMAP_TARGET}`;
  return ['--config', `target.'cfg(all())'.rustflags=[${JSON.stringify(flag)}]`];
}

/**
 * The flag that takes `cargoHome` out of `__FILE__`, for the compiler `aws-lc-sys` uses on each
 * Windows platform: MSVC's `cl` on x64, `clang-cl` on arm64, which ignores `/d1trimfile` and only
 * takes `-ffile-prefix-map` through `/clang:`. The crate maps its own paths elsewhere.
 */
const AWS_LC_PATH_FLAG: Partial<Record<ReleasePlatformId, (cargoHome: string) => string>> = {
  'windows-x64': (cargoHome) => `/d1trimfile:${cargoHome}`,
  'windows-arm64': (cargoHome) =>
    `/clang:-ffile-prefix-map=${cargoHome}=${CARGO_HOME_REMAP_TARGET}`,
};

/**
 * `--config` arguments that keep the Cargo home out of AWS-LC's C code on Windows. Its error
 * macros embed `__FILE__`, which rustc's remap does not reach.
 *
 * `spellings` are the Cargo home as given and as {@link windowsShortPath} spells it. The crate
 * names its sources to the compiler by the short one, and `cl` spells the files those include by
 * the long one. `AWS_LC_SYS_CFLAGS` reaches the crate alone and is split on whitespace, so a
 * spelling with a space gets no flag and {@link embeddedBuildPathProblems} reports the path.
 *
 * @example
 * remapAwsLcSourceConfigArgs('windows-x64', ['C:\\Users\\me\\.cargo', 'C:\\Users\\me\\CARGO~1']);
 * // → ['--config', 'env.AWS_LC_SYS_CFLAGS="/d1trimfile:C:\\\\Users\\\\me\\\\.cargo /d1trimfile:…"']
 */
function remapAwsLcSourceConfigArgs(
  platform: ReleasePlatformId,
  spellings: readonly string[]
): string[] {
  const pathFlag = AWS_LC_PATH_FLAG[platform];
  if (!pathFlag) return [];
  const flags = [...new Set(spellings)].filter((cargoHome) => !/\s/.test(cargoHome)).map(pathFlag);
  if (flags.length === 0) return [];
  return ['--config', `env.AWS_LC_SYS_CFLAGS=${JSON.stringify(flags.join(' '))}`];
}

/**
 * The directory `cargo build` run from `rootDir` writes to: `CARGO_TARGET_DIR`
 * when it is set (a relative one taken from `rootDir`), otherwise
 * `<rootDir>/target`. The hub resolves a source checkout's build the same way
 * (`workspaceCargoTargetDir`), so a moved target directory is found by both.
 *
 * @example
 * cargoTargetDir('/repo', { CARGO_TARGET_DIR: 'out' }); // → '/repo/out'
 */
export function cargoTargetDir(
  rootDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const moved = env.CARGO_TARGET_DIR?.trim();
  if (!moved) return join(rootDir, 'target');
  return isAbsolute(moved) ? moved : join(rootDir, moved);
}

/**
 * Where cargo leaves one platform's release runtime. cargo-zigbuild strips the
 * glibc suffix, so both builders share this path.
 *
 * @example
 * cargoRuntimeOutputPath('/repo/target', ALL_BINARY_TARGETS[0]);
 * // → '/repo/target/x86_64-unknown-linux-gnu/release/mangostudio-runtime'
 */
export function cargoRuntimeOutputPath(targetDir: string, target: BinaryTarget): string {
  return join(targetDir, rustTargetTriple(target.arch), 'release', runtimeBinaryName(target.name));
}

/**
 * Throws unless `path` holds exactly one release stamp slot and it is still
 * empty. A prebuilt base stands in for cargo's own output, which is always
 * unstamped; `stampRuntimeFile` returns early when the slot already holds the
 * requested version, so a stamped base would otherwise pass without a word.
 *
 * @example
 * assertUnstampedRuntime('/tmp/base/mangostudio-runtime'); // throws if the slot holds a version
 */
export function assertUnstampedRuntime(path: string): void {
  const stamp = readReleaseStamp(readFileSync(path));
  if (stamp.version !== null) {
    throw new Error(
      `expected an unstamped runtime at ${path} | received release stamp: ${stamp.version}`
    );
  }
}

/**
 * The release platform this machine is, or `null` when no release targets it.
 * Linux hosts are taken to be glibc: the musl platforms are built on purpose,
 * never implied by the machine running the build.
 *
 * @example
 * hostPlatformId('darwin', 'arm64'); // → 'darwin-arm64'
 */
export function hostPlatformId(
  platform: string = process.platform,
  arch: string = process.arch
): ReleasePlatformId | null {
  const os = platform === 'win32' ? 'windows' : platform;
  if (os !== 'linux' && os !== 'darwin' && os !== 'windows') return null;
  if (arch !== 'x64' && arch !== 'arm64') return null;
  return `${os}-${arch}`;
}

/**
 * The file a runtime directory must hold for one target:
 * `<dir>/<platform-id>/mangostudio-runtime[.exe]`.
 *
 * @example
 * prebuiltRuntimePath('.mango/runtime', windowsX64); // → '.mango/runtime/windows-x64/mangostudio-runtime.exe'
 */
export function prebuiltRuntimePath(runtimeDir: string, target: BinaryTarget): string {
  return join(runtimeDir, target.arch, runtimeBinaryName(target.name));
}

export type RuntimeSource =
  | { readonly kind: 'prebuilt'; readonly path: string }
  | { readonly kind: 'cargo'; readonly command: readonly string[] };

export interface ResolveRuntimeSourceOptions {
  readonly target: BinaryTarget;
  /** Directory of prebuilt runtimes; authoritative for every target when set. */
  readonly runtimeDir?: string;
  readonly hostPlatform: ReleasePlatformId | null;
  readonly fileExists?: (path: string) => boolean;
}

/**
 * Decide where one target's runtime comes from. A runtime directory, when
 * given, is the only source — a missing file there is an error, never a
 * reason to build something else. Without one, only the host's own target is
 * built, with plain `cargo build`; every other target is an error that names
 * the file and layout it expected. There is no fallback to any other runtime.
 *
 * @example
 * resolveRuntimeSource({ target, hostPlatform: 'linux-x64' });
 * // → { kind: 'cargo', command: ['cargo', 'build', …, '--target', 'x86_64-unknown-linux-gnu'] }
 */
export function resolveRuntimeSource(options: ResolveRuntimeSourceOptions): RuntimeSource {
  const { target, runtimeDir, hostPlatform } = options;
  const fileExists = options.fileExists ?? existsSync;
  const name: ReleaseRuntimeBinaryName = runtimeBinaryName(target.name);

  if (runtimeDir) {
    const path = prebuiltRuntimePath(runtimeDir, target);
    if (fileExists(path)) return { kind: 'prebuilt', path };
    throw new Error(
      `Missing prebuilt runtime for ${target.arch}: expected ${path}. ` +
        `A runtime directory holds <dir>/<platform-id>/${name} for every requested target. ${runtimeBuildHint(
          target.arch,
          runtimeDir
        )}`
    );
  }

  if (target.arch === hostPlatform) {
    return { kind: 'cargo', command: cargoRuntimeBuildCommand(target.arch, { zig: false }) };
  }

  throw new Error(
    `No runtime binary for ${target.arch}: this machine (${hostPlatform ?? 'unsupported host'}) only ` +
      `cargo-builds its own target. Pass --runtime-dir <dir> (or RUNTIME_DIR) where ` +
      `<dir>/${target.arch}/${name} is a prebuilt runtime. ${runtimeBuildHint(target.arch, '<dir>')}`
  );
}

/**
 * How to produce one target's prebuilt runtime. Linux targets cross-build on a
 * Linux machine with zig; darwin and windows targets need their own OS (the
 * Apple SDK and the MSVC toolchain do not cross over) or CI's artifact.
 *
 * @example
 * runtimeBuildHint('linux-arm64', 'out');
 * // → 'Build it with `bun run build:runtime --platform linux-arm64 --zig --rustup --out out` (zig and cargo-zigbuild on PATH).'
 */
export function runtimeBuildHint(platform: ReleasePlatformId, outDir: string): string {
  if (RUNTIME_TARGETS[platform].os === 'linux') {
    return (
      `Build it with \`bun run build:runtime --platform ${platform} --zig --rustup --out ${outDir}\` ` +
      '(zig and cargo-zigbuild on PATH).'
    );
  }
  const os = RUNTIME_TARGETS[platform].os === 'darwin' ? 'macOS' : 'Windows';
  return (
    `A ${platform} runtime only builds on a ${os} host: run ` +
    `\`bun run build:runtime --platform ${platform} --rustup --out ${outDir}\` there, or download the ` +
    `\`runtime-<source-sha>-${platform}\` artifact from a Distribution Build run into ${outDir}/.`
  );
}

/**
 * Whether this machine can execute a target's runtime to ask its version. A
 * static musl runtime runs on any Linux host of the same CPU.
 *
 * @example
 * canRunOnHost('linux-x64-musl', 'linux-x64'); // → true
 */
export function canRunOnHost(
  platform: ReleasePlatformId,
  hostPlatform: ReleasePlatformId | null
): boolean {
  if (!hostPlatform) return false;
  const target = RUNTIME_TARGETS[platform];
  const host = RUNTIME_TARGETS[hostPlatform];
  return target.os === host.os && target.arch === host.arch;
}

/**
 * Everything wrong with a runtime's header for a target, or `[]`. Checks the
 * container format and CPU, that a gnu build asks for the glibc loader and a
 * musl runtime is static (a Bun hub may explicitly permit its musl loader),
 * that a Windows build imports no Visual C++
 * Redistributable DLL, and — when `enforceGlibcFloor` — that a gnu build
 * needs nothing newer than {@link GLIBC_FLOOR}.
 *
 * @example
 * runtimeHeaderProblems('linux-arm64', header, { enforceGlibcFloor: true }); // → []
 */
export function runtimeHeaderProblems(
  platform: ReleasePlatformId,
  header: ExecutableHeader,
  options: {
    readonly enforceGlibcFloor: boolean;
    readonly muslLinkage?: 'static' | 'loader-or-static';
  }
): string[] {
  const spec = RUNTIME_TARGETS[platform];
  const expectedFormat = FORMAT_BY_OS[spec.os];
  const problems: string[] = [];
  if (header.format !== expectedFormat || header.arch !== spec.arch) {
    problems.push(
      `expected ${expectedFormat} ${spec.arch} | received: ${header.format} ${header.arch}`
    );
  }
  const muslLoader = spec.arch === 'x64' ? '/lib/ld-musl-x86_64.so.1' : '/lib/ld-musl-aarch64.so.1';
  const validMuslLoader =
    options.muslLinkage === 'loader-or-static' && header.interpreter === muslLoader;
  if (spec.libc === 'musl' && header.interpreter !== null && !validMuslLoader) {
    problems.push(
      options.muslLinkage === 'loader-or-static'
        ? `expected musl loader ${muslLoader} or static executable | received interpreter: ${header.interpreter}`
        : `expected a static musl executable (no PT_INTERP) | received interpreter: ${header.interpreter}`
    );
  }
  if (spec.libc === 'gnu' && header.interpreter !== GLIBC_LOADER[spec.arch]) {
    problems.push(
      `expected glibc loader ${GLIBC_LOADER[spec.arch]} | received: ${header.interpreter ?? 'none (static)'}`
    );
  }
  const redistributable = header.dllImports.filter((dll) => MSVC_REDIST_DLL.test(dll));
  if (redistributable.length > 0) {
    problems.push(
      `expected no Visual C++ Redistributable imports (link with +crt-static) | received: ${redistributable.join(', ')}`
    );
  }
  if (
    spec.libc === 'gnu' &&
    options.enforceGlibcFloor &&
    header.maxGlibc &&
    compareDottedVersions(header.maxGlibc, GLIBC_FLOOR) > 0
  ) {
    problems.push(
      `expected no symbol newer than GLIBC_${GLIBC_FLOOR} | received: GLIBC_${header.maxGlibc}`
    );
  }
  return problems;
}

/**
 * Compare a runtime's `--version` output with the release it must report.
 * Returns the mismatch, or `null` when it matches.
 *
 * @example
 * runtimeVersionProblem('0.1.1\n', '0.1.1'); // → null
 */
export function runtimeVersionProblem(stdout: string, expected: string): string | null {
  const reported = stdout.trim();
  return reported === expected
    ? null
    : `expected --version: ${expected} | received: ${reported || '(empty)'}`;
}

/**
 * Strings that mark a builder's directory inside a binary. The fixed ones
 * match any builder's Cargo registry or a GitHub runner home without knowing
 * the machine (a prebuilt runtime is verified on a different machine than it
 * was built on), in both path spellings: `/` for Linux and macOS, `\` for
 * Windows (`C:\Users\runneradmin\…`, `D:\a\…`). The rest is this machine's own
 * Cargo home, which may be custom such as `/usr/local/cargo`, in both spellings, and its short
 * Windows name, which C code embeds (`C:\Users\me\CARGO~1`).
 */
export function buildPathNeedles(
  cargoHome: string = resolveCargoHome(),
  shortCargoHome: string = windowsShortPath(cargoHome)
): string[] {
  const needles = [
    '.cargo/registry/',
    '.cargo\\registry\\',
    'CARGO~1\\registry\\',
    '/home/runner/',
    '/Users/runner/',
    '\\Users\\runneradmin\\',
    'D:\\a\\',
  ];
  if (cargoHome.length >= 8 && cargoHome !== CARGO_HOME_REMAP_TARGET) {
    needles.push(cargoHome, cargoHome.replaceAll('\\', '/'), cargoHome.replaceAll('/', '\\'));
    needles.push(shortCargoHome);
  }
  return [...new Set(needles)];
}

/**
 * One problem per needle found in the binary's bytes, naming the path and how
 * often it appears. A leaked build path discloses the builder's home or CI
 * layout and costs bytes in every panic location.
 *
 * @example
 * embeddedBuildPathProblems(Buffer.from('/home/runner/.cargo/registry/x'), ['/home/runner/']);
 * // → ['expected no build path in the binary | received: /home/runner/ (1 occurrence)']
 */
export function embeddedBuildPathProblems(bytes: Buffer, needles: readonly string[]): string[] {
  const problems: string[] = [];
  for (const needle of needles) {
    let count = 0;
    for (let at = bytes.indexOf(needle); at !== -1; at = bytes.indexOf(needle, at + 1)) count++;
    if (count > 0) {
      problems.push(
        `expected no build path in the binary (remap it with --remap-path-prefix) | received: ${needle} (${count} occurrence${count === 1 ? '' : 's'})`
      );
    }
  }
  return problems;
}

/**
 * What is wrong with the release stamp in a runtime's bytes, or `[]`. Reads the slot back instead
 * of running the binary, so a target this host cannot execute (a cross-built darwin or arm64
 * runtime) is checked too.
 *
 * @example
 * releaseStampProblems(bytes, '0.1.1'); // → ['expected release stamp: 0.1.1 | received: unstamped']
 */
function releaseStampProblems(bytes: Uint8Array, version: string): string[] {
  try {
    const stamped = readReleaseStamp(bytes).version;
    return stamped === version
      ? []
      : [`expected release stamp: ${version} | received: ${stamped ?? 'unstamped'}`];
  } catch (caught) {
    return [
      `expected release stamp: ${version} | received: ${caught instanceof Error ? caught.message : String(caught)}`,
    ];
  }
}

export interface RuntimeVerification {
  /** `null` when the file is not a recognisable executable at all. */
  readonly header: ExecutableHeader | null;
  /** `null` when the runtime cannot run on this machine. */
  readonly reportedVersion: string | null;
  readonly problems: readonly string[];
}

export interface VerifyRuntimeBinaryOptions {
  readonly path: string;
  readonly target: BinaryTarget;
  readonly version: string;
  readonly hostPlatform: ReleasePlatformId | null;
  readonly enforceGlibcFloor: boolean;
}

/** `--version` answers in milliseconds; this only ends a binary that hangs at startup. */
const VERSION_REPORT_BUDGET_MS = 60_000;

/**
 * Run `<binary> --version` for at most `budgetMs` and compare what it reports.
 *
 * @example
 * await reportRuntimeVersion(path, '0.1.1', 60_000); // { version: '0.1.1', problem: null }
 */
export async function reportRuntimeVersion(
  path: string,
  version: string,
  budgetMs: number
): Promise<{ version: string; problem: string | null }> {
  const child = Bun.spawn([path, '--version'], { stdout: 'pipe', stderr: 'pipe' });
  const answer = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Raced, not only killed: a process the binary started can hold its pipes open.
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(null);
    }, budgetMs);
  });
  const answered = await Promise.race([answer, expired]);
  clearTimeout(timer);
  if (!answered) {
    const problem = `expected --version to exit 0 | received: no answer within ${budgetMs} ms`;
    return { version: '', problem };
  }
  const [stdout, stderr, exitCode] = answered;
  const problem =
    exitCode === 0
      ? runtimeVersionProblem(stdout, version)
      : `expected --version to exit 0 | received: ${exitCode} ${stderr.trim()}`;
  return { version: stdout.trim(), problem };
}

/**
 * Check a staged runtime from its bytes, and — when this machine can run it —
 * that it reports the release version. Never throws for a wrong binary: the
 * caller decides how to report `problems`.
 *
 * @example
 * const { problems } = await verifyRuntimeBinary({ path, target, version: '0.1.1', hostPlatform: 'linux-x64', enforceGlibcFloor: true });
 */
export async function verifyRuntimeBinary(
  options: VerifyRuntimeBinaryOptions
): Promise<RuntimeVerification> {
  const { path, target, version, hostPlatform, enforceGlibcFloor } = options;
  let header: ExecutableHeader;
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
    header = readExecutableHeader(bytes);
  } catch (caught) {
    const reason = caught instanceof Error ? caught.message : String(caught);
    return { header: null, reportedVersion: null, problems: [`${path}: ${reason}`] };
  }

  const problems = [
    ...runtimeHeaderProblems(target.arch, header, { enforceGlibcFloor }),
    ...embeddedBuildPathProblems(bytes, buildPathNeedles()),
    ...releaseStampProblems(bytes, version),
  ].map((problem) => `${path}: ${problem}`);
  if (!canRunOnHost(target.arch, hostPlatform)) {
    return { header, reportedVersion: null, problems };
  }

  const reported = await reportRuntimeVersion(path, version, VERSION_REPORT_BUDGET_MS);
  if (reported.problem) problems.push(`${path}: ${reported.problem}`);
  return { header, reportedVersion: reported.version, problems };
}

/**
 * Select the release targets named by `--platform` and `--os`. Throws, naming
 * the unknown value and the accepted ones, rather than silently building less.
 *
 * @example
 * selectRuntimeTargets('linux-x64 windows-x64', 'linux'); // → [linux-x64 target]
 */
export function selectRuntimeTargets(
  platforms: string | undefined,
  os: string | undefined
): BinaryTarget[] {
  const requested = (platforms ?? '').split(/[\s,]+/).filter(Boolean);
  const known = ALL_BINARY_TARGETS.map((target) => target.arch as string);
  const unknown = requested.filter((id) => !known.includes(id));
  if (unknown.length > 0) {
    throw new Error(
      `expected --platform ids from ${known.join(', ')} | received: ${unknown.join(', ')}`
    );
  }
  if (os !== undefined && !RUNTIME_OS_VALUES.includes(os as RuntimeOs)) {
    throw new Error(`expected --os ${RUNTIME_OS_VALUES.join(' | ')} | received: ${os}`);
  }
  return ALL_BINARY_TARGETS.filter(
    (target) =>
      (requested.length === 0 || requested.includes(target.arch)) &&
      (os === undefined || runtimeTargetOs(target.arch) === os)
  );
}
