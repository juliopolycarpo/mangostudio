import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { readExecutableHeader } from '../lib/executable-header';
import { ALL_BINARY_TARGETS, type ReleasePlatformId } from '../lib/release-targets';
import {
  assertUnstampedRuntime,
  buildPathNeedles,
  canRunOnHost,
  cargoRuntimeBuildCommand,
  cargoRuntimeOutputPath,
  cargoTargetDir,
  embeddedBuildPathProblems,
  GLIBC_FLOOR,
  hostPlatformId,
  prebuiltRuntimePath,
  reportRuntimeVersion,
  resolveCargoHome,
  resolveRuntimeSource,
  runtimeBuildHint,
  runtimeBuildVersion,
  runtimeHeaderProblems,
  runtimeVersionProblem,
  rustTargetTriple,
  selectRuntimeTargets,
  verifyRuntimeBinary,
} from '../lib/runtime-build';
import { readReleaseStamp } from '../lib/runtime-stamp';
import {
  fakeElf,
  fakeMachO,
  fakePe,
  releaseStampSlot,
  withTail,
} from './support/executable-fixtures';
import { readText } from './support/read-text';
import { walkRuntimeImports } from './support/runtime-imports';
import { useScratchDirs } from './support/scratch-dirs';

const makeDir = useScratchDirs();

function target(platform: ReleasePlatformId) {
  const found = ALL_BINARY_TARGETS.find((candidate) => candidate.arch === platform);
  if (!found) throw new Error(`expected a release target for ${platform} | received: none`);
  return found;
}

describe('runtime target mapping', () => {
  test('maps every release platform to its Rust target triple', () => {
    expect(
      Object.fromEntries(ALL_BINARY_TARGETS.map(({ arch }) => [arch, rustTargetTriple(arch)]))
    ).toEqual({
      'linux-x64': 'x86_64-unknown-linux-gnu',
      'linux-arm64': 'aarch64-unknown-linux-gnu',
      'windows-x64': 'x86_64-pc-windows-msvc',
      'windows-arm64': 'aarch64-pc-windows-msvc',
      'darwin-x64': 'x86_64-apple-darwin',
      'darwin-arm64': 'aarch64-apple-darwin',
      'linux-x64-musl': 'x86_64-unknown-linux-musl',
      'linux-arm64-musl': 'aarch64-unknown-linux-musl',
    });
  });

  test('pins the glibc floor on gnu zig builds only', () => {
    expect(cargoRuntimeBuildCommand('linux-arm64', { zig: true }).slice(0, 8)).toEqual([
      'cargo',
      'zigbuild',
      '--release',
      '--locked',
      '-p',
      'mangostudio-runtime',
      '--target',
      `aarch64-unknown-linux-gnu.${GLIBC_FLOOR}`,
    ]);
    expect(cargoRuntimeBuildCommand('linux-x64-musl', { zig: true }).slice(1)).toContain(
      'x86_64-unknown-linux-musl'
    );
    expect(cargoRuntimeBuildCommand('linux-x64', { zig: false }).slice(0, 8)).toEqual([
      'cargo',
      'build',
      '--release',
      '--locked',
      '-p',
      'mangostudio-runtime',
      '--target',
      'x86_64-unknown-linux-gnu',
    ]);
    // zig is a Linux linker here; macOS and Windows keep their native toolchains.
    expect(cargoRuntimeBuildCommand('darwin-arm64', { zig: true })[1]).toBe('build');
  });

  test('remaps the Cargo home through a cfg(all()) rustflags table that keeps the Windows flag', () => {
    const command = cargoRuntimeBuildCommand('windows-x64', {
      zig: false,
      cargoHome: '/home/ci/.cargo',
    });
    expect(command.slice(-4, -2)).toEqual([
      '--config',
      `target.'cfg(all())'.rustflags=["--remap-path-prefix=/home/ci/.cargo=/cargo"]`,
    ]);
    expect(command.join(' ')).not.toContain('RUSTFLAGS');
  });

  test.each([
    ['a Windows home', String.raw`C:\Users\runneradmin\.cargo`],
    ['a home with spaces', '/home/Ana Maria/.cargo'],
    ['a home with a single quote', "/home/o'brien/.cargo"],
    ['a home with a double quote and a Windows path', String.raw`D:\"odd"\.cargo`],
  ])('the remap argument for %s parses as TOML into one exact rustc flag', (_name, home) => {
    const command = cargoRuntimeBuildCommand('linux-x64', { zig: false, cargoHome: home });
    expect(command.at(-2)).toBe('--config');
    const parsed = Bun.TOML.parse(command.at(-1) as string) as {
      target: Record<string, { rustflags: string[] }>;
    };
    expect(parsed.target['cfg(all())']?.rustflags).toEqual([`--remap-path-prefix=${home}=/cargo`]);
  });

  test('keeps the Cargo home out of the AWS-LC C code on windows-x64', () => {
    const command = cargoRuntimeBuildCommand('windows-x64', {
      zig: false,
      cargoHome: String.raw`C:\Users\ci\.cargo`,
    });
    expect(command.at(-2)).toBe('--config');
    expect(Bun.TOML.parse(command.at(-1) as string)).toEqual({
      env: { AWS_LC_SYS_CFLAGS: String.raw`/d1trimfile:C:\Users\ci\.cargo` },
    });
  });

  test('maps the Cargo home for clang-cl, which AWS-LC uses on windows-arm64', () => {
    const command = cargoRuntimeBuildCommand('windows-arm64', {
      zig: false,
      cargoHome: String.raw`C:\Users\ci\.cargo`,
      shortCargoHome: String.raw`C:\Users\ci\CARGO~1`,
    });
    expect(Bun.TOML.parse(command.at(-1) as string)).toEqual({
      env: {
        AWS_LC_SYS_CFLAGS:
          String.raw`/clang:-ffile-prefix-map=C:\Users\ci\.cargo=/cargo ` +
          String.raw`/clang:-ffile-prefix-map=C:\Users\ci\CARGO~1=/cargo`,
      },
    });
  });

  test.each([
    [
      'both spellings, since cl uses both',
      String.raw`C:\Users\ci\.cargo`,
      String.raw`/d1trimfile:C:\Users\ci\.cargo /d1trimfile:C:\Users\ci\CARGO~1`,
    ],
    [
      'only the short one when the long one has a space',
      String.raw`C:\Users\c i\.cargo`,
      String.raw`/d1trimfile:C:\Users\ci\CARGO~1`,
    ],
  ])('trims a Cargo home that has a short name by %s', (_name, cargoHome, flags) => {
    const command = cargoRuntimeBuildCommand('windows-x64', {
      zig: false,
      cargoHome,
      shortCargoHome: String.raw`C:\Users\ci\CARGO~1`,
    });
    expect(Bun.TOML.parse(command.at(-1) as string)).toEqual({ env: { AWS_LC_SYS_CFLAGS: flags } });
  });

  test.each([
    ['linux-x64', '/home/ci/.cargo'],
    ['darwin-arm64', '/Users/ci/.cargo'],
    ['windows-arm64', String.raw`C:\Users\Ana Maria\.cargo`],
    ['windows-x64', String.raw`C:\Users\Ana Maria\.cargo`],
  ] as const)('passes no AWS-LC flag for %s with Cargo home %s', (platform, cargoHome) => {
    const command = cargoRuntimeBuildCommand(platform, { zig: false, cargoHome });
    expect(command.join(' ')).not.toContain('AWS_LC_SYS_CFLAGS');
  });

  test.each(ALL_BINARY_TARGETS.map((built) => built.arch))(
    'compiles the locked AWS-LC for %s, not an installed one',
    (platform) => {
      const command = cargoRuntimeBuildCommand(platform, {
        zig: false,
        cargoHome: '/home/ci/.cargo',
      });
      const useSystem = command.indexOf('env.AWS_LC_SYS_USE_SYSTEM="0"');
      expect(command[useSystem - 1]).toBe('--config');
    }
  );

  test('flags the short Windows name of the Cargo home, which C code embeds', () => {
    const received = (text: string, needles: string[]) =>
      embeddedBuildPathProblems(Buffer.from(text), needles).map((p) => p.split('received: ')[1]);
    expect(
      received(
        String.raw`C:\Users\ci\CARGO~1\registry\src\INDEX~1\AWS-LC~1.0\x.c`,
        buildPathNeedles('/usr/local/cargo')
      )
    ).toEqual(['CARGO~1\\registry\\ (1 occurrence)']);
    expect(
      received(
        String.raw`E:\ANAMAR~1\RUST~1\registry\src\x.c`,
        buildPathNeedles(String.raw`E:\Ana Maria\rust.home`, String.raw`E:\ANAMAR~1\RUST~1`)
      )
    ).toEqual(['E:\\ANAMAR~1\\RUST~1 (1 occurrence)']);
  });

  test('flags a Windows-shaped binary that embeds either spelling of the builder paths', () => {
    const needles = buildPathNeedles(String.raw`E:\tools\cargo-home`);
    const registry = Buffer.from(
      String.raw`C:\Users\runneradmin\.cargo\registry\src\index.crates.io-1949cf8c6b5b557f\tokio-1.0\src\lib.rs`
    );
    expect(
      embeddedBuildPathProblems(registry, needles).map((p) => p.split('received: ')[1])
    ).toEqual(['.cargo\\registry\\ (1 occurrence)', '\\Users\\runneradmin\\ (1 occurrence)']);
    const customHome = Buffer.from('E:/tools/cargo-home/registry/src/x D:\\a\\repo\\repo\\x.rs');
    expect(
      embeddedBuildPathProblems(customHome, needles).map((p) => p.split('received: ')[1])
    ).toEqual(['D:\\a\\ (1 occurrence)', 'E:/tools/cargo-home (1 occurrence)']);
  });

  test('resolves the Cargo home from CARGO_HOME, then HOME, or USERPROFILE on Windows', () => {
    expect(
      resolveCargoHome({ CARGO_HOME: '/opt/cargo', HOME: '/home/a' }, 'linux'),
      'CARGO_HOME wins'
    ).toBe('/opt/cargo');
    expect(resolveCargoHome({ HOME: '/home/a', USERPROFILE: 'C:\\Users\\b' }, 'linux')).toBe(
      join('/home/a', '.cargo')
    );
    // Git Bash sets HOME on Windows, but Cargo reads USERPROFILE there.
    expect(resolveCargoHome({ HOME: '/c/Users/b', USERPROFILE: 'C:\\Users\\b' }, 'win32')).toBe(
      join('C:\\Users\\b', '.cargo')
    );
  });

  test('flags build paths left in a binary and names each one', () => {
    const leaked = Buffer.from(
      'x /home/runner/.cargo/registry/src/a/b.rs y /home/runner/.cargo/registry/src/c'
    );
    expect(embeddedBuildPathProblems(leaked, buildPathNeedles('/usr/local/cargo'))).toEqual([
      'expected no build path in the binary (remap it with --remap-path-prefix) | received: .cargo/registry/ (2 occurrences)',
      'expected no build path in the binary (remap it with --remap-path-prefix) | received: /home/runner/ (2 occurrences)',
    ]);
    const remapped = Buffer.from(
      '/cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tokio/src/x.rs'
    );
    expect(embeddedBuildPathProblems(remapped, buildPathNeedles('/usr/local/cargo'))).toEqual([]);
    expect(
      embeddedBuildPathProblems(
        Buffer.from('at /usr/local/cargo/registry'),
        buildPathNeedles('/usr/local/cargo')
      )
    ).toHaveLength(1);
  });

  test('glibc floor matches what the Bun hub already requires', () => {
    expect(GLIBC_FLOOR).toBe('2.17');
  });

  test('reads CARGO_TARGET_DIR from the checkout root, and <root>/target without it', () => {
    const received = {
      unset: cargoTargetDir('/repo', {}),
      blank: cargoTargetDir('/repo', { CARGO_TARGET_DIR: ' ' }),
      relative: cargoTargetDir('/repo', { CARGO_TARGET_DIR: join('moved', 'target') }),
      absolute: cargoTargetDir('/repo', { CARGO_TARGET_DIR: '/shared/target' }),
    };
    expect(received).toEqual({
      unset: join('/repo', 'target'),
      blank: join('/repo', 'target'),
      relative: join('/repo', 'moved', 'target'),
      absolute: '/shared/target',
    });
  });

  test('finds cargo output under the unsuffixed triple, with .exe on Windows', () => {
    expect(cargoRuntimeOutputPath('/repo/target', target('windows-arm64'))).toBe(
      join('/repo/target', 'aarch64-pc-windows-msvc', 'release', 'mangostudio-runtime.exe')
    );
  });

  test('names the host platform, or null off the release matrix', () => {
    expect(hostPlatformId('linux', 'x64')).toBe('linux-x64');
    expect(hostPlatformId('win32', 'arm64')).toBe('windows-arm64');
    expect(hostPlatformId('freebsd', 'x64')).toBeNull();
    expect(hostPlatformId('linux', 'ia32')).toBeNull();
  });

  test('a static musl runtime runs on a glibc host of the same CPU; nothing crosses OS or CPU', () => {
    expect(canRunOnHost('linux-x64-musl', 'linux-x64')).toBe(true);
    expect(canRunOnHost('linux-arm64', 'linux-x64')).toBe(false);
    expect(canRunOnHost('darwin-x64', 'linux-x64')).toBe(false);
    expect(canRunOnHost('linux-x64', null)).toBe(false);
  });

  test('selects platforms by id list and OS family, and names an unknown id', () => {
    expect(selectRuntimeTargets('linux-x64, windows-x64 darwin-arm64', 'linux')).toEqual([
      target('linux-x64'),
    ]);
    expect(selectRuntimeTargets(undefined, 'windows').map(({ arch }) => arch)).toEqual([
      'windows-x64',
      'windows-arm64',
    ]);
    expect(() => selectRuntimeTargets('linux-riscv64', undefined)).toThrow(
      '| received: linux-riscv64'
    );
    expect(() => selectRuntimeTargets(undefined, 'freebsd')).toThrow(
      'expected --os linux | darwin | windows | received: freebsd'
    );
  });
});

describe('resolveRuntimeSource', () => {
  test('stages a prebuilt runtime from <dir>/<platform>/', () => {
    expect(
      resolveRuntimeSource({
        target: target('windows-x64'),
        runtimeDir: '/prebuilt',
        hostPlatform: 'linux-x64',
        fileExists: () => true,
      })
    ).toEqual({
      kind: 'prebuilt',
      path: prebuiltRuntimePath('/prebuilt', target('windows-x64')),
    });
  });

  test('a missing prebuilt file is an error naming the file and layout, even for the host', () => {
    expect(() =>
      resolveRuntimeSource({
        target: target('linux-x64'),
        runtimeDir: '/prebuilt',
        hostPlatform: 'linux-x64',
        fileExists: () => false,
      })
    ).toThrow(
      `Missing prebuilt runtime for linux-x64: expected ${join('/prebuilt', 'linux-x64', 'mangostudio-runtime')}. A runtime directory holds <dir>/<platform-id>/mangostudio-runtime for every requested target. Build it with \`bun run build:runtime --platform linux-x64 --zig --rustup --out /prebuilt\` (zig and cargo-zigbuild on PATH).`
    );
  });

  test('builds only the host target with cargo when no directory is given', () => {
    expect(
      resolveRuntimeSource({ target: target('linux-x64'), hostPlatform: 'linux-x64' })
    ).toEqual({
      kind: 'cargo',
      command: cargoRuntimeBuildCommand('linux-x64', { zig: false }),
    });
  });

  test('darwin and windows hints name the host OS they need and the CI artifact', () => {
    expect(runtimeBuildHint('darwin-x64', 'out')).toBe(
      'A darwin-x64 runtime only builds on a macOS host: run `bun run build:runtime --platform darwin-x64 --rustup --out out` there, or download the `runtime-<source-sha>-darwin-x64` artifact from a Distribution Build run into out/.'
    );
    expect(() =>
      resolveRuntimeSource({ target: target('windows-arm64'), hostPlatform: 'linux-x64' })
    ).toThrow('A windows-arm64 runtime only builds on a Windows host');
  });

  test('a non-host target with no directory fails with the expected path and flag', () => {
    expect(() =>
      resolveRuntimeSource({ target: target('linux-arm64'), hostPlatform: 'linux-x64' })
    ).toThrow(
      'No runtime binary for linux-arm64: this machine (linux-x64) only cargo-builds its own target. Pass --runtime-dir <dir> (or RUNTIME_DIR) where <dir>/linux-arm64/mangostudio-runtime is a prebuilt runtime'
    );
  });
});

describe('runtimeHeaderProblems', () => {
  const glibcX64 = (strings: string[]) =>
    readExecutableHeader(
      fakeElf({ arch: 'x64', interpreter: '/lib64/ld-linux-x86-64.so.2', strings })
    );

  test('accepts a matching header for each OS family', () => {
    const options = { enforceGlibcFloor: true };
    expect(runtimeHeaderProblems('linux-x64', glibcX64(['GLIBC_2.17']), options)).toEqual([]);
    expect(
      runtimeHeaderProblems(
        'linux-arm64-musl',
        readExecutableHeader(fakeElf({ arch: 'arm64', interpreter: null })),
        options
      )
    ).toEqual([]);
    expect(
      runtimeHeaderProblems('darwin-x64', readExecutableHeader(fakeMachO('x64')), options)
    ).toEqual([]);
    expect(
      runtimeHeaderProblems('windows-arm64', readExecutableHeader(fakePe('arm64')), options)
    ).toEqual([]);
  });

  test('names a wrong format or CPU', () => {
    expect(
      runtimeHeaderProblems('windows-arm64', readExecutableHeader(fakePe('x64')), {
        enforceGlibcFloor: true,
      })
    ).toEqual(['expected pe arm64 | received: pe x64']);
    expect(
      runtimeHeaderProblems('darwin-arm64', glibcX64([]), { enforceGlibcFloor: true })
    ).toContain('expected macho arm64 | received: elf x64');
  });

  test('a musl target must be static and a gnu target must use the glibc loader', () => {
    expect(
      runtimeHeaderProblems('linux-x64-musl', glibcX64([]), { enforceGlibcFloor: true })
    ).toEqual([
      'expected a static musl executable (no PT_INTERP) | received interpreter: /lib64/ld-linux-x86-64.so.2',
    ]);
    expect(
      runtimeHeaderProblems(
        'linux-x64',
        readExecutableHeader(fakeElf({ arch: 'x64', interpreter: null })),
        { enforceGlibcFloor: true }
      )
    ).toEqual(['expected glibc loader /lib64/ld-linux-x86-64.so.2 | received: none (static)']);
  });

  test.each([
    ['linux-x64-musl', 'x64', '/lib/ld-musl-x86_64.so.1'],
    ['linux-arm64-musl', 'arm64', '/lib/ld-musl-aarch64.so.1'],
  ] as const)(
    'accepts the Bun hub loader for %s while keeping Rust static',
    (platform, arch, interpreter) => {
      const header = readExecutableHeader(fakeElf({ arch, interpreter }));
      expect(
        runtimeHeaderProblems(platform, header, {
          enforceGlibcFloor: true,
          muslLinkage: 'loader-or-static',
        })
      ).toEqual([]);
      expect(runtimeHeaderProblems(platform, header, { enforceGlibcFloor: true })).toContain(
        `expected a static musl executable (no PT_INTERP) | received interpreter: ${interpreter}`
      );
    }
  );

  test('a Windows runtime may not depend on the Visual C++ Redistributable', () => {
    const options = { enforceGlibcFloor: true };
    const dynamicCrt = readExecutableHeader(
      fakePe('arm64', {
        imports: ['KERNEL32.dll', 'VCRUNTIME140.dll', 'api-ms-win-crt-runtime-l1-1-0.dll'],
        delayImports: ['msvcp140_1.dll'],
      })
    );
    expect(runtimeHeaderProblems('windows-arm64', dynamicCrt, options)).toEqual([
      'expected no Visual C++ Redistributable imports (link with +crt-static) | received: VCRUNTIME140.dll, msvcp140_1.dll',
    ]);

    // What a +crt-static build imports: Windows' own DLLs only.
    const staticCrt = readExecutableHeader(
      fakePe('x64', { imports: ['KERNEL32.dll', 'ntdll.dll', 'bcryptprimitives.dll'] })
    );
    expect(runtimeHeaderProblems('windows-x64', staticCrt, options)).toEqual([]);
  });

  test('enforces the glibc floor only when asked', () => {
    const header = glibcX64(['GLIBC_2.17', 'GLIBC_2.34']);
    expect(runtimeHeaderProblems('linux-x64', header, { enforceGlibcFloor: true })).toEqual([
      `expected no symbol newer than GLIBC_${GLIBC_FLOOR} | received: GLIBC_2.34`,
    ]);
    expect(runtimeHeaderProblems('linux-x64', header, { enforceGlibcFloor: false })).toEqual([]);
  });
});

describe('runtime version check', () => {
  test('compares --version output with the release verbatim', () => {
    expect(runtimeVersionProblem('0.0.0-dryrun\n', '0.0.0-dryrun')).toBeNull();
    expect(runtimeVersionProblem('mangostudio-runtime 0.1.1\n', '0.1.1')).toBe(
      'expected --version: 0.1.1 | received: mangostudio-runtime 0.1.1'
    );
    expect(runtimeVersionProblem('', '0.1.1')).toBe(
      'expected --version: 0.1.1 | received: (empty)'
    );
  });

  test.skipIf(process.platform === 'win32')(
    'a binary that never answers --version is named instead of stalling the build',
    async () => {
      const path = join(makeDir('runtime-version-'), 'mangostudio-runtime');
      const report = (body: string, budgetMs: number) => {
        writeFileSync(path, `#!/bin/sh\n${body}\n`);
        chmodSync(path, 0o755);
        return reportRuntimeVersion(path, '0.1.1', budgetMs);
      };

      expect(await report('echo 0.1.1', 20_000)).toEqual({ version: '0.1.1', problem: null });
      expect((await report('echo broken >&2; exit 3', 20_000)).problem).toBe(
        'expected --version to exit 0 | received: 3 broken'
      );
      // The second one leaves a child behind that keeps the pipes open.
      for (const silent of ['exec sleep 30', 'sleep 3 & exit 0']) {
        const startedAt = performance.now();
        expect((await report(silent, 200)).problem, silent).toBe(
          'expected --version to exit 0 | received: no answer within 200 ms'
        );
        expect(performance.now() - startedAt, silent).toBeLessThan(2_500);
      }
    }
  );

  test('verifyRuntimeBinary reports a file that is not an executable', async () => {
    const dir = makeDir('runtime-verify-');
    const path = join(dir, 'mangostudio-runtime');
    writeFileSync(path, 'not a binary');
    chmodSync(path, 0o755);
    const result = await verifyRuntimeBinary({
      path,
      target: target('linux-x64'),
      version: '0.1.1',
      hostPlatform: 'linux-x64',
      enforceGlibcFloor: true,
    });
    expect(result.header).toBeNull();
    expect(result.problems).toEqual([
      `${path}: expected an executable of at least 64 bytes (ELF, Mach-O, or PE32+) | received: 12 bytes`,
    ]);
  });

  test('verifyRuntimeBinary rejects a binary that embeds a Cargo registry path', async () => {
    const dir = makeDir('runtime-verify-');
    const path = join(dir, 'mangostudio-runtime.exe');
    const leak = '/home/builder/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tokio/x.rs';
    writeFileSync(
      path,
      Buffer.concat([withTail(fakePe('arm64'), releaseStampSlot('0.1.1')), Buffer.from(leak)])
    );
    const result = await verifyRuntimeBinary({
      path,
      target: target('windows-arm64'),
      version: '0.1.1',
      hostPlatform: 'linux-x64',
      enforceGlibcFloor: true,
    });
    expect(result.problems).toEqual([
      `${path}: expected no build path in the binary (remap it with --remap-path-prefix) | received: .cargo/registry/ (1 occurrence)`,
    ]);
  });

  test('verifyRuntimeBinary fails a target this host cannot run when its stamp is wrong', async () => {
    const dir = makeDir('runtime-verify-');
    const path = join(dir, 'mangostudio-runtime.exe');
    const verify = async (slot: Uint8Array) => {
      writeFileSync(path, withTail(fakePe('arm64'), slot));
      return verifyRuntimeBinary({
        path,
        target: target('windows-arm64'),
        version: '0.1.1-canary.1234abc',
        hostPlatform: 'linux-x64',
        enforceGlibcFloor: true,
      });
    };

    expect((await verify(releaseStampSlot())).problems).toEqual([
      `${path}: expected release stamp: 0.1.1-canary.1234abc | received: unstamped`,
    ]);
    expect((await verify(releaseStampSlot('0.1.1'))).problems).toEqual([
      `${path}: expected release stamp: 0.1.1-canary.1234abc | received: 0.1.1`,
    ]);
    expect((await verify(releaseStampSlot('0.1.1-canary.1234abc'))).problems).toEqual([]);
    writeFileSync(path, fakePe('arm64'));
    const missing = await verifyRuntimeBinary({
      path,
      target: target('windows-arm64'),
      version: '0.1.1',
      hostPlatform: 'linux-x64',
      enforceGlibcFloor: true,
    });
    expect(missing.problems[0]).toContain(
      'expected release stamp: 0.1.1 | received: expected exactly 1 release stamp slot'
    );
  });

  test('verifyRuntimeBinary does not run a binary built for another machine', async () => {
    const dir = makeDir('runtime-verify-');
    const path = join(dir, 'mangostudio-runtime.exe');
    writeFileSync(path, withTail(fakePe('arm64'), releaseStampSlot('0.1.1')));
    const result = await verifyRuntimeBinary({
      path,
      target: target('windows-arm64'),
      version: '0.1.1',
      hostPlatform: 'linux-x64',
      enforceGlibcFloor: true,
    });
    expect(result).toEqual({
      header: { format: 'pe', arch: 'arm64', interpreter: null, maxGlibc: null, dllImports: [] },
      reportedVersion: null,
      problems: [],
    });
  });
});

describe('assertUnstampedRuntime', () => {
  function writeRuntime(bytes: Uint8Array): { dir: string; path: string } {
    const dir = makeDir('runtime-unstamped-');
    const path = join(dir, 'mangostudio-runtime');
    writeFileSync(path, bytes);
    return { dir, path };
  }

  test('accepts a binary whose slot is empty', () => {
    const { path } = writeRuntime(
      withTail(fakeElf({ arch: 'x64', interpreter: null }), releaseStampSlot())
    );
    expect(() => assertUnstampedRuntime(path)).not.toThrow();
  });

  test('refuses a binary that already carries a version, naming it', () => {
    const { path } = writeRuntime(
      withTail(fakeElf({ arch: 'x64', interpreter: null }), releaseStampSlot('0.1.1'))
    );
    expect(() => assertUnstampedRuntime(path)).toThrow(
      `expected an unstamped runtime at ${path} | received release stamp: 0.1.1`
    );
  });

  test('refuses a binary with no stamp slot', () => {
    const { path } = writeRuntime(fakeElf({ arch: 'x64', interpreter: null }));
    expect(() => assertUnstampedRuntime(path)).toThrow('exactly 1 release stamp slot');
  });
});

describe('build-runtime --prebuilt-unstamped', () => {
  // A platform this machine cannot run, so verification reads headers and never executes the fixture.
  const foreign = hostPlatformId() === 'linux-arm64' ? 'linux-x64' : 'linux-arm64';
  const loader =
    foreign === 'linux-arm64' ? '/lib/ld-linux-aarch64.so.1' : '/lib64/ld-linux-x86-64.so.2';

  function runBuild(prebuilt: Uint8Array, extra: readonly string[] = []) {
    const dir = makeDir('runtime-prebuilt-');
    const input = join(dir, 'base');
    writeFileSync(input, prebuilt);
    const out = join(dir, 'out');
    const child = Bun.spawnSync({
      cmd: [
        process.execPath,
        '--no-install',
        'scripts/build-runtime.ts',
        '--platform',
        foreign,
        '--out',
        out,
        '--prebuilt-unstamped',
        input,
        '--dev',
        ...extra,
      ],
      cwd: join(import.meta.dir, '..', '..'),
      // No cargo, rustup or zig on PATH: reaching any of them would be a loud failure.
      env: { PATH: dir, HOME: dir },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return {
      dir,
      out,
      exitCode: child.exitCode,
      output: `${child.stdout.toString()}${child.stderr.toString()}`,
    };
  }

  test('stages, stamps and verifies the base without running cargo', () => {
    const run = runBuild(
      withTail(
        fakeElf({ arch: foreign === 'linux-arm64' ? 'arm64' : 'x64', interpreter: loader }),
        releaseStampSlot()
      )
    );
    expect(run.output).toContain('prebuilt unstamped base');
    expect(run.exitCode).toBe(0);
    const staged = readFileSync(join(run.out, foreign, 'mangostudio-runtime'));
    expect(readReleaseStamp(staged).version).toBe('dev');
  });

  test('refuses an already stamped base before staging anything', () => {
    const run = runBuild(
      withTail(
        fakeElf({ arch: foreign === 'linux-arm64' ? 'arm64' : 'x64', interpreter: loader }),
        releaseStampSlot('0.1.1')
      )
    );
    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain('expected an unstamped runtime');
    expect(run.output).toContain('received release stamp: 0.1.1');
    expect(existsSync(join(run.out, foreign))).toBe(false);
  });

  test('refuses a base for a binary of the wrong CPU, as cargo output would be', () => {
    const run = runBuild(
      withTail(
        fakeElf({ arch: foreign === 'linux-arm64' ? 'x64' : 'arm64', interpreter: loader }),
        releaseStampSlot()
      )
    );
    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain('failed verification');
  });

  test('refuses more than one platform', () => {
    const run = runBuild(
      withTail(fakeElf({ arch: 'x64', interpreter: loader }), releaseStampSlot()),
      ['--platform', 'linux-x64,linux-arm64']
    );
    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain('expected --prebuilt-unstamped with exactly one platform');
  });
});

describe('runtime build wiring', () => {
  test('help documents the prebuilt flag', () => {
    expect(readText('scripts/build-runtime.ts')).toContain('--prebuilt-unstamped <path>');
  });

  test('build-runtime.ts stays dependency-free so CI can run it with --no-install', () => {
    const walk = walkRuntimeImports('scripts/build-runtime.ts');
    expect([...walk.externalSpecifiers.keys()].filter((spec) => !spec.startsWith('node:'))).toEqual(
      []
    );
  });

  test('the binary build no longer compiles the TypeScript runtime', () => {
    const buildScript = readText('scripts/build.ts');
    expect(buildScript).not.toContain('apps/runtime/src/cli.ts');
    expect(buildScript).toContain('resolveRuntimeSource');
  });

  test('stamps dev with --dev and never resolves the release version for it', () => {
    const refuse = (): string => {
      throw new Error('expected no release version lookup for a --dev build');
    };
    expect(runtimeBuildVersion({ dev: true }, refuse)).toBe('dev');
    expect(runtimeBuildVersion({ dev: false }, () => '1.2.3')).toBe('1.2.3');
  });

  test('exposes the runtime build as a root script', () => {
    const manifest = JSON.parse(readText('package.json')) as { scripts: Record<string, string> };
    expect(manifest.scripts['build:runtime']).toBe('bun ./scripts/build-runtime.ts');
  });
});
