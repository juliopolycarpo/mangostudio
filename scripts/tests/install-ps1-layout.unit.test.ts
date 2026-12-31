import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { FIXTURE_DIR_PREFIX, sweepFixtureUserPath } from './support/windows-user-path';

// Same matrix as install-sh-layout.unit.test.ts, run against the real host
// PowerShell (powershell.exe on PATH via WSL interop) instead of bash.
//
// Two gates, because install.ps1's smoke check actually executes
// mangostudio.exe:
//  - POWERSHELL: powershell.exe must be reachable at all.
//  - WINDOWS_BINARY: a real windows-x64 mangostudio.exe, needed by every case
//    that goes through an install (fresh install, --use, --rollback, legacy
//    migration, the npm tarball, the smoke mismatch). Produce one locally
//    on Windows x64 with `VERSION=0.1.0 bun run build:binary`. For a cross-built
//    fixture, use `--compiler bytecode --platform windows-x64 --runtime-dir <dir>`
//    with a prebuilt Windows runtime. Point MANGOSTUDIO_TEST_WINDOWS_BINARY at
//    .mango/out/windows-x64/mangostudio.exe to run those cases.
// Cases that never smoke an exe (prune bookkeeping, unknown-line survival,
// uninstall, the --rollback/--use failure paths) hand-craft the on-disk
// layout directly and only need POWERSHELL, with a dummy mangostudio.exe.
//
// The "failed version probe" and "npm tarball extraction" cases need only
// POWERSHELL too: their fake exes are copies of System32 binaries, built in
// the test, or compiled by the host's own Windows PowerShell. They also run
// natively on Windows (the path helpers below are the identity there), which
// is how the release dry run's Windows job runs them: that is the only CI job
// with a Windows PowerShell.

const INSTALL_PS1 = join(import.meta.dir, '..', 'install', 'install.ps1');
const POWERSHELL = Bun.which('powershell.exe');
/** Every PowerShell of this host, for the cases where Windows PowerShell 5.1 and PowerShell 7 differ. */
const POWERSHELLS = ['powershell.exe', 'pwsh.exe'].filter((name) => Bun.which(name) !== null);
const WINDOWS_BINARY = process.env.MANGOSTUDIO_TEST_WINDOWS_BINARY;
const IS_WINDOWS = process.platform === 'win32';

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function sh(cmd: string[]): RunResult {
  const result = Bun.spawnSync({ cmd });
  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function toWindowsPath(linuxPath: string): string {
  if (IS_WINDOWS) return linuxPath;
  const result = sh(['wslpath', '-w', linuxPath]);
  if (result.exitCode !== 0)
    throw new Error(`wslpath -w failed for ${linuxPath}: ${result.stderr}`);
  return result.stdout.trim();
}

function toLinuxPath(windowsPath: string): string {
  if (IS_WINDOWS) return windowsPath;
  const result = sh(['wslpath', windowsPath]);
  if (result.exitCode !== 0) throw new Error(`wslpath failed for ${windowsPath}: ${result.stderr}`);
  return result.stdout.trim();
}

let windowsTempMount = '';
let tempDirs: string[] = [];

beforeAll(() => {
  if (!POWERSHELL) return;
  if (IS_WINDOWS) {
    windowsTempMount = tmpdir();
  } else {
    // A path under %TEMP% is one the Windows-side PowerShell can address
    // directly as C:\...; a \\wsl.localhost\... UNC path (what wslpath -w
    // would produce for a repo path) breaks junction creation and .cmd
    // execution, so every fixture lives here instead.
    const temp = sh([POWERSHELL, '-NoProfile', '-Command', '$env:TEMP']);
    windowsTempMount = toLinuxPath(temp.stdout.replace(/\r/g, '').trim());
  }
  // The first run of the script on a fresh Windows runner took 15.3 s, the
  // second 3.8 s and later ones ~0.6 s (issue #2661), so the first case timed
  // out. Pay that start here under the hook's own bound. -Prune touches
  // neither the user PATH nor anything outside the fixture.
  const warmup = layout();
  craftInstalledState(warmup, '0.1.0');
  const result = run(warmup.scriptPath, ['-Prune'], warmup.env);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
  expect(
    result.exitCode,
    `(install.ps1 warm-up): expected -Prune exit 0 | received: ${JSON.stringify(result)}`
  ).toBe(0);
}, 60_000);

// Fresh installs, -Use, and -Rollback all call Add-UserPath, which writes
// the fixture's bin dir into the real HKCU\Environment\Path — a machine-wide
// side effect that outlives the temp dir it points at. -Uninstall reverses
// it, but not every case in this matrix uninstalls (prune bookkeeping,
// unknown-line survival, the failure paths), so sweep by the mkdtemp prefix
// unconditionally rather than tracking which layouts actually ran a path
// mutation. The sweep reads the PATH after every case but writes it (about
// 7 s, a settings broadcast) only when an entry carries that prefix, and a
// failed write fails the case; see support/windows-user-path.ts.
function pruneStalePathEntries(): void {
  sweepFixtureUserPath(POWERSHELL as string);
}

afterEach(() => {
  // A killed powershell.exe can leave a lock on a file it briefly opened, and
  // failing cleanup here would otherwise replace the test's real failure with
  // an unrelated EACCES/EIO — so cleanup failures are best-effort.
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { force: true, recursive: true });
    } catch {
      // best-effort
    }
  }
  tempDirs = [];

  if (POWERSHELL) pruneStalePathEntries();
});

interface Layout {
  readonly linuxDir: string;
  readonly rootLinux: string;
  readonly binLinux: string;
  readonly root: string;
  readonly bin: string;
  readonly scriptPath: string;
  readonly env: Record<string, string>;
}

function layout(): Layout {
  const linuxDir = mkdtempSync(join(windowsTempMount, FIXTURE_DIR_PREFIX));
  tempDirs.push(linuxDir);
  const windowsDir = toWindowsPath(linuxDir);

  const scriptLinuxPath = join(linuxDir, 'install.ps1');
  writeFileSync(scriptLinuxPath, readFileSync(INSTALL_PS1, 'utf8'));

  const rootLinux = join(linuxDir, 'root');
  const binLinux = join(linuxDir, 'bin');

  return {
    linuxDir,
    rootLinux,
    binLinux,
    root: `${windowsDir}\\root`,
    bin: `${windowsDir}\\bin`,
    scriptPath: `${windowsDir}\\install.ps1`,
    env: {
      MANGOSTUDIO_INSTALL_DIR: `${windowsDir}\\root`,
      MANGOSTUDIO_BIN_DIR: `${windowsDir}\\bin`,
    },
  };
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// A flag name (-Use, -Prune, ...) must stay an unquoted bareword: PowerShell's
// parameter binder only recognises "-Name" as a parameter switch at parse
// time, before quoting is resolved. A quoted '-Use' is just a string value,
// so it silently falls through to positional binding instead of setting $Use.
function psArg(value: string): string {
  return /^-[A-Za-z]/.test(value) ? value : psQuote(value);
}

function run(
  scriptPath: string,
  args: string[],
  env: Record<string, string>,
  powershell: string | null = POWERSHELL
): RunResult {
  const assignments = Object.entries(env)
    .map(([key, value]) => `$env:${key} = ${psQuote(value)}`)
    .join('; ');
  const argString = args.map(psArg).join(' ');
  const command =
    `${assignments ? `${assignments}; ` : ''}& ${psQuote(scriptPath)} ${argString}`.trim();
  return sh([
    powershell as string,
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    command,
  ]);
}

function readCmd(binLinux: string): string {
  return readFileSync(join(binLinux, 'mangostudio.cmd'), 'utf8');
}

function originRecord(rootLinux: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(rootLinux, 'install-origin.json'), 'utf8'));
}

/**
 * Create a single-member ZIP with the host PowerShell, without a Unix zip dependency.
 * @example buildZipMember(join(stage, 'mangostudio.exe'), join(fixture, 'release.zip'));
 */
function buildZipMember(member: string, archive: string): string {
  const windowsMember = toWindowsPath(member);
  const windowsArchive = toWindowsPath(archive);
  const result = sh([
    POWERSHELL as string,
    '-NoProfile',
    '-Command',
    `Compress-Archive -LiteralPath ${psQuote(windowsMember)} -DestinationPath ${psQuote(windowsArchive)}`,
  ]);
  if (result.exitCode !== 0) {
    throw new Error(
      `ZIP fixture ${windowsArchive} from ${windowsMember} | expected PowerShell exit: 0 | received exit: ${result.exitCode}: ${result.stderr || result.stdout}`
    );
  }
  return windowsArchive;
}

// PowerShell (the process actually reading these) needs a C:\... path, not
// the /mnt/c/... one node:fs used to create the fixture.
function buildReleaseZip(linuxDir: string, name: string): string {
  const stageDir = join(linuxDir, `stage-${name}`);
  mkdirSync(stageDir, { recursive: true });
  copyFileSync(WINDOWS_BINARY as string, join(stageDir, 'mangostudio.exe'));
  const zipPath = join(linuxDir, name);
  return buildZipMember(join(stageDir, 'mangostudio.exe'), zipPath);
}

/** A zip with no mangostudio.exe at all — Expand-InstallArchive must Fail() on it, with no real exe needed. */
function buildZipMissingExe(linuxDir: string, name: string): string {
  const stageDir = join(linuxDir, `stage-bad-${name}`);
  mkdirSync(stageDir, { recursive: true });
  writeFileSync(join(stageDir, 'not-mangostudio.txt'), 'not a binary');
  const zipPath = join(linuxDir, name);
  return buildZipMember(join(stageDir, 'not-mangostudio.txt'), zipPath);
}

// %SystemRoot% is fixed for the life of the host, and reading it costs a
// PowerShell start (about 0.5 s) for each of the cases that copy a System32 binary.
let systemRootLinux: string | undefined;

/** A System32 binary, at the path this process can read and copy it from. */
function systemExecutable(name: string): string {
  if (systemRootLinux === undefined) {
    const root = sh([POWERSHELL as string, '-NoProfile', '-Command', '$env:SystemRoot']);
    systemRootLinux = toLinuxPath(root.stdout.replace(/\r/g, '').trim());
  }
  return join(systemRootLinux, 'System32', name);
}

/**
 * The tar that builds a fixture archive. Natively on Windows that is the
 * System32 bsdtar by full path: a GNU tar first on PATH (Git's usr\bin, which
 * is what `shell: bash` gives a hosted runner) cannot open a `C:\` path.
 */
function systemTar(): string {
  return IS_WINDOWS ? systemExecutable('tar.exe') : 'tar';
}

/**
 * An npm platform tarball whose package/mangostudio.exe is written by
 * `makeExe`: the real binary, unless a case needs a placeholder.
 */
function buildNpmTarball(
  linuxDir: string,
  makeExe: (target: string) => void = (target) => copyFileSync(WINDOWS_BINARY as string, target)
): string {
  const srcDir = join(linuxDir, 'npm-src');
  mkdirSync(join(srcDir, 'package'), { recursive: true });
  makeExe(join(srcDir, 'package', 'mangostudio.exe'));
  const tgzPath = join(linuxDir, 'mangostudio-npm.tgz');
  const tar = systemTar();
  const result = sh([tar, '-czf', tgzPath, '-C', srcDir, 'package']);
  if (result.exitCode !== 0) {
    throw new Error(
      `expected ${tar} to create ${tgzPath} | received exit ${result.exitCode}: ${result.stderr}`
    );
  }
  return toWindowsPath(tgzPath);
}

/** The real binary's own reported version, discovered once and reused as "the good version". */
function discoverRealVersion(): string {
  const linuxDir = mkdtempSync(join(windowsTempMount, `${FIXTURE_DIR_PREFIX}probe-`));
  tempDirs.push(linuxDir);
  const exePath = join(linuxDir, 'mangostudio.exe');
  copyFileSync(WINDOWS_BINARY as string, exePath);
  const windowsExePath = toWindowsPath(exePath);
  const result = sh([
    POWERSHELL as string,
    '-NoProfile',
    '-Command',
    `& ${psQuote(windowsExePath)} '--version'`,
  ]);
  return result.stdout.trim();
}

/** Hand-craft an installed layout without running the script, for cases that never smoke an exe. */
function craftInstalledState(
  layoutValue: Layout,
  version: string,
  options: { previousVersion?: string; extra?: Record<string, unknown> } = {}
): void {
  mkdirSync(join(layoutValue.rootLinux, version), { recursive: true });
  writeFileSync(join(layoutValue.rootLinux, version, 'mangostudio.exe'), 'not a real binary');
  mkdirSync(layoutValue.binLinux, { recursive: true });
  const cmdContent = `@echo off\r\n"${layoutValue.root}\\${version}\\mangostudio.exe" %*\r\n`;
  writeFileSync(join(layoutValue.binLinux, 'mangostudio.cmd'), cmdContent);

  const record: Record<string, unknown> = {
    origin: 'installer',
    channel: 'stable',
    version,
    ...(options.previousVersion ? { previousVersion: options.previousVersion } : {}),
    installedAt: '2026-01-01T00:00:00Z',
    source: 'local-archive',
    binDir: layoutValue.bin,
    ...options.extra,
  };
  writeFileSync(
    join(layoutValue.rootLinux, 'install-origin.json'),
    `${JSON.stringify(record, null, 2)}\n`
  );
}

/** Windows process ids are multiples of 4, so no process has it. */
const ENDED_PID = 99_999_999;

/** A version directory the installer would take for its own. */
function addVersion(l: Layout, version: string): void {
  mkdirSync(join(l.rootLinux, version), { recursive: true });
  writeFileSync(join(l.rootLinux, version, 'mangostudio.exe'), 'not a real binary');
}

describe('install.ps1 layout (hand-crafted state, no real exe needed)', () => {
  test.skipIf(!POWERSHELL)(
    '--prune keeps current and previous, removes others, leaves the rest alone',
    () => {
      const l = layout();
      craftInstalledState(l, '0.2.0', { previousVersion: '0.1.0' });
      mkdirSync(join(l.rootLinux, '0.1.0'), { recursive: true });
      addVersion(l, '0.0.9');
      mkdirSync(join(l.rootLinux, 'not-a-version'), { recursive: true });
      writeFileSync(join(l.rootLinux, 'random-file.txt'), 'keep-me');

      const result = run(l.scriptPath, ['-Prune'], l.env);

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(existsSync(join(l.rootLinux, '0.0.9'))).toBe(false);
      expect(statSync(join(l.rootLinux, '0.1.0')).isDirectory()).toBe(true);
      expect(statSync(join(l.rootLinux, '0.2.0')).isDirectory()).toBe(true);
      expect(statSync(join(l.rootLinux, 'not-a-version')).isDirectory()).toBe(true);
      expect(statSync(join(l.rootLinux, 'random-file.txt')).isFile()).toBe(true);
    }
  );

  test.skipIf(!POWERSHELL)(
    'unknown properties in install-origin.json survive a --prune rewrite',
    () => {
      const l = layout();
      craftInstalledState(l, '0.2.0', {
        previousVersion: '0.1.0',
        extra: { futureField: 'keep-me' },
      });
      mkdirSync(join(l.rootLinux, '0.1.0'), { recursive: true });

      const result = run(l.scriptPath, ['-Prune'], l.env);

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(originRecord(l.rootLinux).futureField).toBe('keep-me');
      expect(originRecord(l.rootLinux).version).toBe('0.2.0');
    }
  );

  for (const powershell of POWERSHELLS) {
    test(`a prune changes nothing in install-origin.json but prunePending (${powershell})`, () => {
      const l = layout();
      craftInstalledState(l, '0.2.0', {
        previousVersion: '0.1.0',
        extra: {
          binDir: 'C:\\Users\\Jos\u00e9\\bin',
          futureField: { label: '\u674e', at: '2026-02-03T04:05:06Z' },
        },
      });
      const before = originRecord(l.rootLinux);
      const save = (remaining: string) =>
        runDotSourced(l.scriptPath, `Save-PruneRecord ${psQuote(l.root)} ${remaining}`, powershell);

      const withLeftover = save("@('0.0.9')");

      expect(withLeftover.exitCode, JSON.stringify(withLeftover)).toBe(0);
      expect(originRecord(l.rootLinux)).toEqual({ ...before, prunePending: ['0.0.9'] });

      const clean = save('@()');

      expect(clean.exitCode, JSON.stringify(clean)).toBe(0);
      expect(originRecord(l.rootLinux)).toEqual(before);
    }, 30000);

    test(`an install records an ISO 8601 date whatever the user's calendar is (${powershell})`, () => {
      const l = layout();
      craftInstalledState(l, '0.2.0');

      // Thai uses the Buddhist calendar: 2026 is 2569 there.
      const result = runDotSourced(
        l.scriptPath,
        `[System.Threading.Thread]::CurrentThread.CurrentCulture = 'th-TH'; Save-OriginRecord -InstallRoot ${psQuote(l.root)} -OriginKind 'installer' -NewVersion '0.3.0' -OldVersion '0.2.0' -SourceKind '' -SourceSha '' -BinDir ${psQuote(l.bin)}`,
        powershell
      );

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      const installedAt = String(originRecord(l.rootLinux).installedAt);
      const ageMinutes = (Date.now() - Date.parse(installedAt)) / 60_000;
      expect(
        Math.abs(ageMinutes),
        `expected installedAt within minutes of now | received: ${installedAt}`
      ).toBeLessThan(10);
    }, 30000);
  }

  test.skipIf(!POWERSHELL)('-Rollback fails clearly when there is no previous version', () => {
    const l = layout();
    craftInstalledState(l, '0.1.0');

    const result = run(l.scriptPath, ['-Rollback'], l.env);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('no previous version recorded to roll back to');
  });

  test.skipIf(!POWERSHELL)('-Use fails clearly when the requested version is not installed', () => {
    const l = layout();
    craftInstalledState(l, '0.1.0');

    const result = run(l.scriptPath, ['-Use', '9.9.9'], l.env);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('version 9.9.9 is not installed');
  });

  // Named fake of the pointer switch, which would write the real user PATH.
  const FAKE_INVOKE_USE =
    'function Invoke-Use([string]$InstallRoot, [string]$BinDir, [string]$OriginKind, [string]$Requested) { Write-Output "fake Invoke-Use $Requested" }';

  for (const powershell of POWERSHELLS) {
    test(`an upgrade that stopped before the origin record keeps its rollback version (${powershell})`, () => {
      // The shim already names 0.3.0, the record still 0.2.0.
      const l = layout();
      craftInstalledState(l, '0.3.0', {
        previousVersion: '0.1.0',
        extra: { version: '0.2.0' },
      });
      for (const version of ['0.1.0', '0.2.0']) mkdirSync(join(l.rootLinux, version));
      const root = psQuote(l.root);
      const bin = psQuote(l.bin);

      const result = runDotSourced(
        l.scriptPath,
        [
          FAKE_INVOKE_USE,
          `Invoke-Prune ${root} ${bin}`,
          `Invoke-Rollback ${root} ${bin} 'installer'`,
          `$old = Resolve-CurrentVersion ${root} (Get-BinCmdPath ${bin})`,
          `Save-OriginRecord -InstallRoot ${root} -OriginKind 'upgrade' -NewVersion '0.3.0' -OldVersion $old -SourceKind '' -SourceSha '' -BinDir ${bin}`,
        ].join('; '),
        powershell
      );

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      const kept = existsSync(join(l.rootLinux, '0.2.0'));
      expect(kept, 'expected -Prune to keep 0.2.0 | received: pruned').toBe(true);
      expect(result.stdout).toContain('fake Invoke-Use 0.2.0');
      expect(originRecord(l.rootLinux)).toMatchObject({
        version: '0.3.0',
        previousVersion: '0.2.0',
      });
    }, 30000);
  }

  test.skipIf(!POWERSHELL)('-Uninstall removes the install root and the .cmd shim', () => {
    const l = layout();
    craftInstalledState(l, '0.1.0');

    const result = run(l.scriptPath, ['-Uninstall'], l.env);

    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    expect(existsSync(l.rootLinux)).toBe(false);
    expect(existsSync(join(l.binLinux, 'mangostudio.cmd'))).toBe(false);
  });

  test.skipIf(!POWERSHELL)(
    '-Uninstall leaves a .cmd shim that points outside the install root alone',
    () => {
      const l = layout();
      craftInstalledState(l, '0.1.0');
      mkdirSync(l.binLinux, { recursive: true });
      writeFileSync(
        join(l.binLinux, 'mangostudio.cmd'),
        `@echo off\r\n"${l.root}\\..\\elsewhere\\mangostudio.exe" %*\r\n`
      );

      const result = run(l.scriptPath, ['-Uninstall'], l.env);

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(existsSync(l.rootLinux)).toBe(false);
      expect(statSync(join(l.binLinux, 'mangostudio.cmd')).isFile()).toBe(true);
    }
  );

  // Named fake of the user PATH edit: reports the call and leaves the registry alone.
  const FAKE_REMOVE_USER_PATH =
    'function Remove-UserPath([string]$BinDir) { Write-Host "fake Remove-UserPath $BinDir"; return $true }';

  /** What another program keeps in a root like C:\Tools, some of it named like an entry of ours. */
  function addForeignEntries(rootLinux: string): string[] {
    mkdirSync(join(rootLinux, '1.2.3'), { recursive: true });
    writeFileSync(join(rootLinux, '1.2.3', 'other-program.exe'), 'keep-me');
    mkdirSync(join(rootLinux, '.staging-other'));
    writeFileSync(join(rootLinux, 'notes.txt'), 'keep-me');
    return ['.staging-other', '1.2.3', 'notes.txt'];
  }

  /** PowerShell that links `<root>\<name>` to `<root>\<target>` with a junction. */
  function junction(l: Layout, name: string, target: string): string {
    return `New-Item -ItemType Junction -Path ${psQuote(`${l.root}\\${name}`)} -Target ${psQuote(`${l.root}\\${target}`)} | Out-Null`;
  }

  for (const powershell of POWERSHELLS) {
    test(`-Prune in a shared root removes only versions with a hub or recorded as pending (${powershell})`, () => {
      const l = layout();
      craftInstalledState(l, '0.2.0', {
        previousVersion: '0.1.0',
        extra: { prunePending: ['0.0.8', '4.5.6', 'notes.txt'] },
      });
      addVersion(l, '0.1.0');
      addVersion(l, '0.0.9');
      mkdirSync(join(l.rootLinux, '0.0.8'));
      writeFileSync(join(l.rootLinux, '0.0.8', 'mangostudio-runtime.exe'), 'left over');
      const foreign = addForeignEntries(l.rootLinux);

      const result = runDotSourced(
        l.scriptPath,
        `${junction(l, '4.5.6', '1.2.3')}; Invoke-Prune ${psQuote(l.root)} ${psQuote(l.bin)}`,
        powershell
      );

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(
        readdirSync(l.rootLinux)
          .filter((name) => !name.startsWith('.launcher-'))
          .sort()
      ).toEqual(['0.1.0', '0.2.0', '4.5.6', 'install-origin.json', ...foreign].sort());
      expect(existsSync(join(l.rootLinux, '1.2.3', 'other-program.exe'))).toBe(true);
      const record = JSON.parse(
        readFileSync(join(l.rootLinux, 'install-origin.json'), 'utf8')
      ) as object;
      expect(record).not.toHaveProperty('prunePending');
    }, 30000);

    test(`-Uninstall removes a version an earlier prune left without its hub (${powershell})`, () => {
      const l = layout();
      craftInstalledState(l, '0.2.0', { extra: { prunePending: ['0.0.8'] } });
      mkdirSync(join(l.rootLinux, '0.0.8'));
      writeFileSync(join(l.rootLinux, '0.0.8', 'mangostudio-runtime.exe'), 'left over');
      const foreign = addForeignEntries(l.rootLinux);

      const result = runDotSourced(
        l.scriptPath,
        `${FAKE_REMOVE_USER_PATH}; Invoke-Uninstall ${psQuote(l.root)} ${psQuote(l.bin)}`,
        powershell
      );

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(readdirSync(l.rootLinux).sort()).toEqual(foreign);
    }, 30000);

    test(`-Uninstall in a shared root removes only what the installer put there (${powershell})`, () => {
      const l = layout();
      craftInstalledState(l, '0.2.0', { previousVersion: '0.1.0' });
      mkdirSync(join(l.rootLinux, '0.1.0'));
      writeFileSync(join(l.rootLinux, '0.1.0', 'mangostudio.exe'), 'not a real binary');
      const foreign = addForeignEntries(l.rootLinux);
      for (const scratch of [
        '.install-0.3.0-1234',
        '.staging-0.3.0-1234',
        '.rollback-0.2.0-1234',
        '.launcher-staging-0.3.0.12-1',
        '.launcher-trash-0.3.0.12-1',
      ]) {
        mkdirSync(join(l.rootLinux, scratch));
      }
      writeFileSync(join(l.rootLinux, '.launcher-0.3.0-canary.abc1234.lock'), '');
      writeFileSync(join(l.rootLinux, 'install-origin.json.tmp.1234'), '{}');
      writeFileSync(join(l.binLinux, 'other-tool.cmd'), 'keep-me');

      const result = runDotSourced(
        l.scriptPath,
        [
          junction(l, 'current', '0.2.0'),
          junction(l, '.current.1234', '0.2.0'),
          FAKE_REMOVE_USER_PATH,
          `Invoke-Uninstall ${psQuote(l.root)} ${psQuote(l.bin)}`,
        ].join('; '),
        powershell
      );

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(existsSync(l.rootLinux), `expected ${l.root} kept | received: removed`).toBe(true);
      expect(readdirSync(l.rootLinux).sort()).toEqual(foreign);
      expect(existsSync(join(l.rootLinux, '1.2.3', 'other-program.exe'))).toBe(true);
      expect(readdirSync(l.binLinux)).toEqual(['other-tool.cmd']);
      // other-tool.cmd is still found through this PATH entry.
      expect(result.stdout).not.toContain('fake Remove-UserPath');
      expect(result.stdout).toContain('kept the directory');
    }, 30000);

    test(`-Uninstall leaves a root that never held an install alone and says so (${powershell})`, () => {
      const l = layout();
      const foreign = addForeignEntries(l.rootLinux);
      mkdirSync(join(l.rootLinux, '.staging-1.2.3-77'));

      const result = runDotSourced(
        l.scriptPath,
        [
          junction(l, 'current', '1.2.3'),
          FAKE_REMOVE_USER_PATH,
          `Invoke-Uninstall ${psQuote(l.root)} ${psQuote(l.bin)}`,
        ].join('; '),
        powershell
      );

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(result.stdout).toContain('No MangoStudio install found in');
      expect(existsSync(l.rootLinux), `expected ${l.root} kept | received: removed`).toBe(true);
      expect(readdirSync(l.rootLinux).sort()).toEqual(
        ['.staging-1.2.3-77', 'current', ...foreign].sort()
      );
      expect(existsSync(join(l.rootLinux, '1.2.3', 'other-program.exe'))).toBe(true);
    }, 30000);

    test(`-Uninstall refuses while the hub runs and removes nothing (${powershell})`, () => {
      const l = layout();
      craftInstalledState(l, '0.2.0');
      writeFileSync(
        join(l.binLinux, 'mangostudio.cmd'),
        `@echo off\r\n"${l.root}\\0.2.0\\mangostudio.exe" %*\r\n`
      );
      const before = readdirSync(l.rootLinux).sort();

      const result = runDotSourced(
        l.scriptPath,
        [
          // What Windows does to the file of a running program.
          `$hub = [System.IO.File]::Open(${psQuote(`${l.root}\\0.2.0\\mangostudio.exe`)}, 'Open', 'Read', 'Read')`,
          FAKE_REMOVE_USER_PATH,
          `try { Invoke-Uninstall ${psQuote(l.root)} ${psQuote(l.bin)} } finally { $hub.Dispose() }`,
        ].join('; '),
        powershell
      );

      expect(result.exitCode, JSON.stringify(result)).not.toBe(0);
      expect(result.stderr.replace(/\s+/g, ' ')).toContain("Run 'mangostudio stop'");
      expect(result.stdout).not.toContain('fake Remove-UserPath');
      expect(readdirSync(l.rootLinux).sort()).toEqual(before);
      expect(existsSync(join(l.binLinux, 'mangostudio.cmd'))).toBe(true);
    }, 30000);

    test(`-Uninstall waits for a file that something holds only briefly (${powershell})`, () => {
      const l = layout();
      craftInstalledState(l, '0.2.0');

      const result = runDotSourced(
        l.scriptPath,
        [
          // As a virus scan does. It ends during the first wait.
          `$scan = [System.IO.File]::Open(${psQuote(`${l.root}\\0.2.0\\mangostudio.exe`)}, 'Open', 'Read', 'Read')`,
          "function Start-Sleep { Write-Host 'waited'; $scan.Dispose() }",
          FAKE_REMOVE_USER_PATH,
          `try { Invoke-Uninstall ${psQuote(l.root)} ${psQuote(l.bin)} } finally { $scan.Dispose() }`,
        ].join('; '),
        powershell
      );

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(result.stdout).toContain('waited');
      expect(existsSync(l.rootLinux), `expected ${l.root} removed | received: kept`).toBe(false);
    }, 30000);

    /** An install whose README.md is held against deletion, as `$held`. */
    function withHeldReadme() {
      const l = layout();
      craftInstalledState(l, '0.2.0');
      writeFileSync(join(l.rootLinux, '0.2.0', 'README.md'), 'readme');
      const hold = `$held = [System.IO.File]::Open(${psQuote(`${l.root}\\0.2.0\\README.md`)}, 'Open', 'Read', 'Read')`;
      return { l, hold, uninstall: `Invoke-Uninstall ${psQuote(l.root)} ${psQuote(l.bin)}` };
    }

    test(`-Uninstall retries a version that something holds only briefly (${powershell})`, () => {
      const { l, hold, uninstall } = withHeldReadme();

      const result = runDotSourced(
        l.scriptPath,
        [
          hold,
          "function Start-Sleep { Write-Host 'waited'; $held.Dispose() }",
          FAKE_REMOVE_USER_PATH,
          `try { ${uninstall} } finally { $held.Dispose() }`,
        ].join('; '),
        powershell
      );

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(result.stdout).toContain('waited');
      expect(existsSync(l.rootLinux), `expected ${l.root} removed | received: kept`).toBe(false);
    }, 30000);

    /** Runs `uninstall` while `hold` keeps a file, then `between`, then `uninstall` again. */
    function uninstallTwice(l: Layout, hold: string, uninstall: string, between: string[] = []) {
      return runDotSourced(
        l.scriptPath,
        [
          hold,
          FAKE_REMOVE_USER_PATH,
          `try { ${uninstall} } catch { Write-Host "failed: $($_.Exception.Message)" } finally { $held.Dispose() }`,
          `Write-Host "shim kept=$(Test-Path ${psQuote(`${l.bin}\\mangostudio.cmd`)})"`,
          `Write-Host "hub kept=$(Test-Path ${psQuote(`${l.root}\\0.2.0\\mangostudio.exe`)})"`,
          ...between,
          "Write-Host 'second run'",
          uninstall,
        ].join('; '),
        powershell
      );
    }

    for (const record of ['with', 'without']) {
      test(`a failed -Uninstall leaves the version whole and the next one finishes, ${record} install-origin.json (${powershell})`, () => {
        const { l, hold, uninstall } = withHeldReadme();
        // The Cargo launcher writes no record.
        if (record === 'without') rmSync(join(l.rootLinux, 'install-origin.json'));

        const result = uninstallTwice(l, hold, uninstall);

        expect(result.exitCode, JSON.stringify(result)).toBe(0);
        const [first, second] = result.stdout.split('second run');
        expect(first).toContain('failed: cannot remove');
        expect(first).toContain('shim kept=True');
        expect(first).toContain('hub kept=True');
        expect(first).not.toContain('fake Remove-UserPath');
        expect(second).toContain('fake Remove-UserPath');
        expect(second).not.toContain('No MangoStudio install found');
        expect(existsSync(l.rootLinux), `expected ${l.root} removed | received: kept`).toBe(false);
        expect(existsSync(join(l.binLinux, 'mangostudio.cmd'))).toBe(false);
      }, 30000);
    }

    test(`a held scratch entry does not hide an unfinished -Uninstall from the next one (${powershell})`, () => {
      const { l, uninstall } = withHeldReadme();
      rmSync(join(l.rootLinux, 'install-origin.json'));
      const staging = '.staging-0.2.0-1234';
      mkdirSync(join(l.rootLinux, staging));
      writeFileSync(join(l.rootLinux, staging, 'part'), 'part');
      const hold = `$held = [System.IO.File]::Open(${psQuote(`${l.root}\\${staging}\\part`)}, 'Open', 'Read', 'Read')`;

      const result = uninstallTwice(l, hold, uninstall);

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      const [first, second] = result.stdout.split('second run');
      expect(first).toContain('failed: cannot remove');
      expect(second).not.toContain('No MangoStudio install found');
      expect(existsSync(l.rootLinux), `expected ${l.root} removed | received: kept`).toBe(false);
    }, 30000);

    test(`a failed -Uninstall records no version for a later run to delete (${powershell})`, () => {
      const { l, hold, uninstall } = withHeldReadme();
      addVersion(l, '0.1.0');
      const foreign = `${l.root}\\0.1.0`;

      const result = uninstallTwice(l, hold, uninstall, [
        // Another program takes the name of the version the first run removed.
        `New-Item -ItemType Directory -Force ${psQuote(foreign)} | Out-Null`,
        `Set-Content -LiteralPath ${psQuote(`${foreign}\\other-program.exe`)} -Value 'keep' -Encoding Ascii`,
      ]);

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(readdirSync(l.rootLinux)).toEqual(['0.1.0']);
      expect(readdirSync(join(l.rootLinux, '0.1.0'))).toEqual(['other-program.exe']);
    }, 30000);

    test(`-Uninstall finishes what an interrupted one renamed aside (${powershell})`, () => {
      const l = layout();
      const aside = `.rollback-0.2.0-${'0123456789abcdef'.repeat(2)}`;
      mkdirSync(join(l.rootLinux, aside), { recursive: true });
      writeFileSync(join(l.rootLinux, aside, 'README.md'), 'readme');

      const result = runDotSourced(
        l.scriptPath,
        [
          `$held = [System.IO.File]::Open(${psQuote(`${l.root}\\${aside}\\README.md`)}, 'Open', 'Read', 'Read')`,
          "function Start-Sleep { Write-Host 'waited'; $held.Dispose() }",
          FAKE_REMOVE_USER_PATH,
          `try { Invoke-Uninstall ${psQuote(l.root)} ${psQuote(l.bin)} } finally { $held.Dispose() }`,
        ].join('; '),
        powershell
      );

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(result.stdout).toContain('waited');
      expect(result.stdout).not.toContain('No MangoStudio install found');
      expect(existsSync(l.rootLinux), `expected ${l.root} removed | received: kept`).toBe(false);
    }, 30000);

    test(`-Uninstall removes the default layout, bin directory and PATH entry included (${powershell})`, () => {
      const l = layout();
      craftInstalledState(l, '0.2.0');
      mkdirSync(join(l.rootLinux, 'bin'));
      writeFileSync(
        join(l.rootLinux, 'bin', 'mangostudio.cmd'),
        '@echo off\r\n"%~dp0..\\0.2.0\\mangostudio.exe" %*\r\n'
      );

      const result = runDotSourced(
        l.scriptPath,
        [
          junction(l, 'current', '0.2.0'),
          FAKE_REMOVE_USER_PATH,
          `Invoke-Uninstall ${psQuote(l.root)} ${psQuote(`${l.root}\\bin`)}`,
        ].join('; '),
        powershell
      );

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(existsSync(l.rootLinux) ? readdirSync(l.rootLinux) : []).toEqual([]);
      expect(existsSync(l.rootLinux), `expected ${l.root} removed once empty`).toBe(false);
      expect(result.stdout).toContain(`fake Remove-UserPath ${l.root}\\bin`);
    }, 30000);
  }

  test.skipIf(!POWERSHELL)(
    '-Prune and -Uninstall never fail on host architecture detection',
    () => {
      // Get-Platform used to run unconditionally at the top of Invoke-Main;
      // -Prune/-Use/-Rollback/-Uninstall never fetch an archive and so never
      // needed to classify the host, but an unrecognised
      // PROCESSOR_ARCHITECTURE would fail Get-Platform anyway and refuse
      // every one of them.
      const l = layout();
      craftInstalledState(l, '0.2.0', { previousVersion: '0.1.0' });
      const bogusArchEnv = {
        ...l.env,
        PROCESSOR_ARCHITECTURE: 'bogus-arch',
        PROCESSOR_ARCHITEW6432: '',
      };

      const pruneResult = run(l.scriptPath, ['-Prune'], bogusArchEnv);
      expect(pruneResult.exitCode, JSON.stringify(pruneResult)).toBe(0);
      expect(pruneResult.stderr).not.toContain('unsupported architecture');

      const uninstallResult = run(l.scriptPath, ['-Uninstall'], bogusArchEnv);
      expect(uninstallResult.exitCode, JSON.stringify(uninstallResult)).toBe(0);
      expect(uninstallResult.stderr).not.toContain('unsupported architecture');
    }
  );

  test.skipIf(!POWERSHELL)(
    '-Prune sweeps leftover .install-*/.staging-*/.rollback-* scratch directories',
    () => {
      // Left behind by an install/upgrade that failed before the swap, or
      // was interrupted mid-flight. None of them match the version-directory
      // pattern the main sweep looks for, so they accumulate forever unless
      // -Prune sweeps them explicitly.
      const l = layout();
      craftInstalledState(l, '0.1.0');
      mkdirSync(join(l.rootLinux, `.install-0.2.0-${ENDED_PID}`), { recursive: true });
      mkdirSync(join(l.rootLinux, `.staging-0.2.0-${ENDED_PID}`), { recursive: true });
      mkdirSync(join(l.rootLinux, `.rollback-0.0.9-${ENDED_PID}`), { recursive: true });

      const result = run(l.scriptPath, ['-Prune'], l.env);

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(existsSync(join(l.rootLinux, `.install-0.2.0-${ENDED_PID}`))).toBe(false);
      expect(existsSync(join(l.rootLinux, `.staging-0.2.0-${ENDED_PID}`))).toBe(false);
      expect(existsSync(join(l.rootLinux, `.rollback-0.0.9-${ENDED_PID}`))).toBe(false);
      expect(statSync(join(l.rootLinux, '0.1.0')).isDirectory()).toBe(true);
    }
  );

  test.skipIf(!POWERSHELL)(
    'a zip missing mangostudio.exe fails and leaves no .install-* scratch directory behind',
    () => {
      // Fails inside Expand-InstallArchive, before any smoke check — never
      // needs a real, working exe.
      const l = layout();
      const bad = buildZipMissingExe(l.linuxDir, 'mangostudio-9.9.9-windows-x64.zip');

      const result = run(l.scriptPath, ['-Local', bad], l.env);

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('missing mangostudio.exe');
      // readdir includes dotfiles, so a leftover staging directory cannot hide.
      const leftovers = readdirSync(l.rootLinux).filter((name) => name.startsWith('.install-'));
      expect(leftovers).toEqual([]);
    },
    // The one case here that builds and extracts a real archive: the budget of the
    // archive cases below, not the default sized for a single PowerShell call.
    90000
  );
});

/**
 * Run `script` with install.ps1 dot-sourced, so a case can call one of its
 * functions without the side effects of a full install (the script guards
 * `Invoke-Main` on `$MyInvocation.InvocationName`). The preferences are the ones
 * `Invoke-Main` sets for those functions.
 */
function runDotSourced(
  scriptPath: string,
  script: string,
  powershell: string | null = POWERSHELL
): RunResult {
  return sh([
    powershell as string,
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    `. ${psQuote(scriptPath)}; $ErrorActionPreference = 'Stop'; Set-StrictMode -Version Latest; ${script}`,
  ]);
}

describe('install.ps1 PATH value', () => {
  const BIN = 'C:\\Users\\ada\\mangostudio\\bin';
  const CASES = [
    { name: 'no value', path: null, added: BIN, removed: '' },
    // What a new Windows account has.
    { name: 'one entry', path: 'C:\\Apps;', added: `C:\\Apps;${BIN}`, removed: 'C:\\Apps' },
    {
      name: 'two entries',
      path: 'C:\\A;D:\\B',
      added: `C:\\A;D:\\B;${BIN}`,
      removed: 'C:\\A;D:\\B',
    },
    { name: 'only ours', path: BIN, added: BIN, removed: '' },
    {
      name: 'ours, written another way',
      path: `C:\\A;${BIN.toUpperCase()}\\`,
      added: `C:\\A;${BIN.toUpperCase()}\\`,
      removed: 'C:\\A',
    },
    {
      name: 'ours, glued to its neighbour by an older installer',
      path: `C:\\Apps${BIN};D:\\B`,
      added: `C:\\Apps;${BIN};D:\\B`,
      removed: 'C:\\Apps;D:\\B',
    },
  ];

  for (const powershell of POWERSHELLS) {
    test(`gains and loses the bin directory as an entry of its own (${powershell})`, () => {
      const l = layout();
      const calls = CASES.flatMap(({ path }) => {
        const value = path === null ? '$null' : psQuote(path);
        return [
          `Join-PathWith ${value} ${psQuote(BIN)}`,
          `Join-PathWithout ${value} ${psQuote(BIN)}`,
        ];
      });

      const result = runDotSourced(
        l.scriptPath,
        calls.map((call) => `Write-Output ('=' + (${call}))`).join('; '),
        powershell
      );

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      const values = result.stdout.split(/\r?\n/).filter((line) => line.startsWith('='));
      expect(
        CASES.map(({ name }, index) => ({
          name,
          added: values[index * 2]?.slice(1),
          removed: values[index * 2 + 1]?.slice(1),
        }))
      ).toEqual(CASES.map(({ name, added, removed }) => ({ name, added, removed })));
    }, 30000);
  }
});

describe('install.ps1 session preferences', () => {
  // Refuses the host before any download, so Invoke-Main runs without the network.
  const UNSUPPORTED_HOST =
    "$env:PROCESSOR_ARCHITECTURE = 'bogus-arch'; $env:PROCESSOR_ARCHITEW6432 = ''";
  // Named fake of the download: reports the progress preference it would run under.
  const FAKE_INVOKE_WEB_REQUEST =
    'function Invoke-WebRequest($Uri, $OutFile, [switch]$UseBasicParsing) { throw "fake Invoke-WebRequest progress=$ProgressPreference" }';

  for (const powershell of POWERSHELLS) {
    test(`iex leaves the preferences of the user's session alone (${powershell})`, () => {
      const l = layout();

      const result = sh([
        powershell,
        '-NoProfile',
        '-Command',
        [
          UNSUPPORTED_HOST,
          `$env:MANGOSTUDIO_INSTALL_DIR = ${psQuote(l.root)}`,
          `try { Get-Content -Raw -Encoding UTF8 ${psQuote(l.scriptPath)} | Invoke-Expression } catch { Write-Host "failed: $($_.Exception.Message)" }`,
          'Write-Host "error=$ErrorActionPreference progress=$ProgressPreference"',
          "try { $null = $neverAssigned; Write-Host 'strict=off' } catch { Write-Host 'strict=on' }",
        ].join('; '),
      ]);

      expect(result.stdout.replace(/\r/g, '').trim().split('\n'), result.stderr).toEqual([
        'failed: unsupported architecture: bogus-arch',
        'error=Continue progress=Continue',
        'strict=off',
      ]);
    }, 30000);

    test(`downloads run without the progress bar (${powershell})`, () => {
      const l = layout();

      const result = runDotSourced(
        l.scriptPath,
        [
          FAKE_INVOKE_WEB_REQUEST,
          `$env:MANGOSTUDIO_INSTALL_DIR = ${psQuote(l.root)}`,
          "$Version = '0.1.0'",
          'try { Invoke-Main } catch { Write-Host $_.Exception.Message }',
        ].join('; '),
        powershell
      );

      expect(result.stdout, result.stderr).toContain(
        'fake Invoke-WebRequest progress=SilentlyContinue'
      );
    }, 30000);
  }
});

describe('install.ps1 downloaded files', () => {
  /** Invoke-Main with an install that leaves a download held, as `$global:scan`. */
  function installWithHeldDownload(powershell: string, fakes: string[]) {
    const l = layout();
    const temp = l.scriptPath.replace(/\\install\.ps1$/, '');
    const result = runDotSourced(
      l.scriptPath,
      [
        // GetTempPath reads these, so the downloads stay inside the fixture.
        `$env:TMP = ${psQuote(temp)}; $env:TEMP = ${psQuote(temp)}`,
        `$env:MANGOSTUDIO_INSTALL_DIR = ${psQuote(l.root)}`,
        `function Install-FromRelease($InstallRoot, $BinDir, $OriginKind, $Platform, $TempDir) { $global:scan = [System.IO.File]::Open("$TempDir\\download.zip", 'Create', 'ReadWrite', 'None'); Write-Host 'installed' }`,
        ...fakes,
        'try { Invoke-Main } finally { $global:scan.Dispose() }',
      ].join('; '),
      powershell
    );
    const left = readdirSync(l.linuxDir).filter((name) => name.startsWith('mangostudio-install-'));
    return { result, left };
  }

  for (const powershell of POWERSHELLS) {
    test(`are removed once a brief hold ends (${powershell})`, () => {
      const { result, left } = installWithHeldDownload(powershell, [
        'function Start-Sleep { $global:scan.Dispose() }',
      ]);

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(left, 'expected the download directory removed').toEqual([]);
      expect(result.stdout).not.toContain('could not remove the downloads');
    }, 30000);

    test(`that stay held only warn after the install (${powershell})`, () => {
      const { result } = installWithHeldDownload(powershell, []);

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(result.stdout.replace(/\s+/g, ' ')).toContain('could not remove the downloads');
    }, 30000);
  }
});

describe('install.ps1 shim target', () => {
  // cmd.exe decodes a .cmd in the console's OEM code page, so a path holding a
  // character outside that page cannot survive in the shim body whatever we
  // write it as — host-verified on Windows 11 24H2 at CP850: Oem, ASCII, UTF-8
  // with and without a BOM, and UTF-16 shims all fail to find
  // C:\Users\<CJK>\...\mangostudio.exe. cmd resolves %~dp0 itself, in
  // Unicode, so the target is written relative to the shim instead.
  const roots: readonly (readonly [string, string])[] = [
    ['ascii', 'root'],
    ['cjk', '\u674e\u6e2c\u8a66'],
    ['latin-1 outside ascii', 'Jos\u00e9'],
  ];

  for (const [label, leaf] of roots) {
    test.skipIf(!POWERSHELL)(`writes an ascii-only shim under a ${label} install root`, () => {
      const l = layout();
      const version = '0.1.1-canary.abc1234';
      const root = `${toWindowsPath(l.linuxDir)}\\${leaf}`;
      const bin = `${root}\\bin`;
      const result = runDotSourced(
        l.scriptPath,
        [
          `New-Item -ItemType Directory -Force (Join-Path ${psQuote(root)} '${version}') | Out-Null`,
          `$shim = Write-Shim ${psQuote(root)} '${version}' ${psQuote(bin)}`,
          '$bytes = [System.IO.File]::ReadAllBytes($shim)',
          // @(...) because install.ps1 sets StrictMode: an all-ascii shim makes
          // Where-Object return $null, which has no .Count.
          "Write-Output ('ascii=' + (@($bytes | Where-Object { $_ -gt 127 }).Count -eq 0))",
          `Write-Output ('body=' + ((Get-Content -Raw -Encoding Oem $shim) -replace "\`r?\`n", ' '))`,
          `Write-Output ('version=' + (Get-CurrentVersionFromCmd ${psQuote(root)} $shim))`,
        ].join('; ')
      );

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      // Not just "no ? placeholders": every byte in the file is ascii, so no
      // console code page can mangle the path cmd.exe has to resolve.
      expect(result.stdout).toContain('ascii=True');
      expect(result.stdout).toContain(
        `:run "%~dp0..\\${version}\\mangostudio.exe" %* & call exit /b %%errorlevel%%`
      );
      // The shim is still the single source of truth for "what is current".
      expect(result.stdout).toContain(`version=${version}`);
    });
  }

  // cmd.exe goes on reading a replaced shim at the old byte offset. A copy of
  // cmd.exe stands in for the hub: it replaces the shim that started it and
  // leaves with 75, which must be what the shim's cmd.exe reports.
  for (const running of ['one-line', 'current'] as const) {
    test.skipIf(!POWERSHELL)(`keeps the exit code when a ${running} shim is replaced`, () => {
      const l = layout();
      const oldVersion = '0.2.0';
      const newVersion = '0.2.0-canary.abc1234';
      for (const version of [oldVersion, newVersion]) {
        mkdirSync(join(l.rootLinux, version), { recursive: true });
        copyFileSync(systemExecutable('cmd.exe'), join(l.rootLinux, version, 'mangostudio.exe'));
      }
      writeFileSync(
        join(l.linuxDir, 'upgrade.cmd'),
        '@copy /y next.cmd bin\\mangostudio.cmd >nul\r\n@exit 75\r\n'
      );
      const write = (version: string) =>
        `$shim = Write-Shim ${psQuote(l.root)} '${version}' ${psQuote(l.bin)}`;
      const oneLine = `Set-Content -Path $shim -Encoding Oem -Value @('@echo off', '"%~dp0..\\root\\${oldVersion}\\mangostudio.exe" %*')`;
      const result = runDotSourced(
        l.scriptPath,
        [
          write(newVersion),
          `Copy-Item $shim (Join-Path ${psQuote(toWindowsPath(l.linuxDir))} 'next.cmd')`,
          write(oldVersion),
          ...(running === 'one-line' ? [oneLine] : []),
          `Set-Location -LiteralPath ${psQuote(toWindowsPath(l.linuxDir))}`,
          '& $shim /d /c upgrade.cmd',
          "Write-Output ('exit=' + $LASTEXITCODE)",
        ].join('; ')
      );

      expect(result.stdout, JSON.stringify(result)).toContain('exit=75');
    });
  }

  test.skipIf(!POWERSHELL)('keeps the absolute path when the bin dir has no relative form', () => {
    // A MANGOSTUDIO_BIN_DIR on another drive cannot be expressed relative to
    // the install root; that install keeps exactly the shim it had before.
    const l = layout();
    const root = `${toWindowsPath(l.linuxDir)}\\root`;
    const result = runDotSourced(
      l.scriptPath,
      `Write-Output ('target=' + (Get-ShimTarget 'Z:\\tools\\bin' (Join-Path ${psQuote(root)} '0.1.0\\mangostudio.exe')))`
    );

    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    expect(result.stdout).toContain(`target=${root}\\0.1.0\\mangostudio.exe`);
  });

  test.skipIf(!POWERSHELL)('still reads a version out of an absolute legacy shim', () => {
    // Every install made before this change has an absolute shim; the reader
    // must keep recognising one or an upgrade loses its current version.
    const l = layout();
    craftInstalledState(l, '0.1.0');
    const result = runDotSourced(
      l.scriptPath,
      `Write-Output ('version=' + (Get-CurrentVersionFromCmd ${psQuote(l.root)} ${psQuote(`${l.bin}\\mangostudio.cmd`)}))`
    );

    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    expect(result.stdout).toContain('version=0.1.0');
  });

  test.skipIf(!POWERSHELL)('-Uninstall removes a shim written in the relative form', () => {
    const l = layout();
    craftInstalledState(l, '0.1.0');
    // A relative target on the one-line shim, pointing at the same place.
    writeFileSync(
      join(l.binLinux, 'mangostudio.cmd'),
      '@echo off\r\n"%~dp0..\\root\\0.1.0\\mangostudio.exe" %*\r\n'
    );

    const result = run(l.scriptPath, ['-Uninstall'], l.env);

    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    expect(existsSync(join(l.binLinux, 'mangostudio.cmd'))).toBe(false);
  });

  test.skipIf(!POWERSHELL)(
    '-Uninstall leaves a relative shim that resolves outside the install root alone',
    () => {
      const l = layout();
      craftInstalledState(l, '0.1.0');
      writeFileSync(
        join(l.binLinux, 'mangostudio.cmd'),
        '@echo off\r\n"%~dp0..\\elsewhere\\0.1.0\\mangostudio.exe" %*\r\n'
      );

      const result = run(l.scriptPath, ['-Uninstall'], l.env);

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(existsSync(l.rootLinux)).toBe(false);
      expect(statSync(join(l.binLinux, 'mangostudio.cmd')).isFile()).toBe(true);
    }
  );
});

describe('install.ps1 current junction', () => {
  // Not a browsing shortcut: hub-executable.ts resolves a restart and a
  // service unit through <root>\\current\\mangostudio.exe, so a pointer that
  // is missing or left on the old version silently re-execs the build the
  // install just replaced.
  function seedVersions(l: Layout, versions: readonly string[]): void {
    mkdirSync(l.rootLinux, { recursive: true });
    for (const version of versions) {
      mkdirSync(join(l.rootLinux, version), { recursive: true });
      writeFileSync(join(l.rootLinux, version, 'keep.txt'), version);
    }
  }

  test.skipIf(!POWERSHELL)('moves the pointer without touching either version', () => {
    const l = layout();
    seedVersions(l, ['0.1.0', '0.2.0']);

    const result = runDotSourced(
      l.scriptPath,
      [
        `Set-CurrentJunction ${psQuote(l.root)} '0.1.0'`,
        `Set-CurrentJunction ${psQuote(l.root)} '0.2.0'`,
        `$cur = Get-Item (Join-Path ${psQuote(l.root)} 'current') -Force`,
        "Write-Output ('linkType=' + $cur.LinkType)",
        `Write-Output ('reads=' + (Get-Content -Raw (Join-Path ${psQuote(l.root)} 'current\\keep.txt')).Trim())`,
      ].join('; ')
    );

    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    expect(result.stdout).toContain('linkType=Junction');
    expect(result.stdout).toContain('reads=0.2.0');
    // Rename-Item moves the reparse point; the old target keeps its contents.
    expect(readFileSync(join(l.rootLinux, '0.1.0', 'keep.txt'), 'utf8')).toBe('0.1.0');
    expect(readFileSync(join(l.rootLinux, '0.2.0', 'keep.txt'), 'utf8')).toBe('0.2.0');
  });

  test.skipIf(!POWERSHELL)('leaves no staging junction behind', () => {
    const l = layout();
    seedVersions(l, ['0.1.0']);

    const result = runDotSourced(l.scriptPath, `Set-CurrentJunction ${psQuote(l.root)} '0.1.0'`);

    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    const leftovers = readdirSync(l.rootLinux).filter((name) => name.startsWith('.current'));
    expect(leftovers).toEqual([]);
  });

  test.skipIf(!POWERSHELL)('fails the install when the pointer cannot be replaced', () => {
    // A plain file squatting at <root>\\current: the swap must stop here
    // rather than report success with the pointer still on the old version.
    const l = layout();
    seedVersions(l, ['0.1.0']);
    writeFileSync(join(l.rootLinux, 'current'), 'not a junction');

    const result = runDotSourced(l.scriptPath, `Set-CurrentJunction ${psQuote(l.root)} '0.1.0'`);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('cannot point');
    expect(result.stderr).toContain('current at 0.1.0');
    expect(readFileSync(join(l.rootLinux, 'current'), 'utf8')).toBe('not a junction');
  });

  test.skipIf(!POWERSHELL)('-Prune unlinks an orphaned staging junction', () => {
    // Set-CurrentJunction killed between the create and the rename leaves
    // .current.<pid> behind. It is a reparse point, so the scratch sweep's
    // Remove-Item -Recurse would follow it and delete the version it points
    // at — the whole reason Remove-Junction exists.
    const l = layout();
    craftInstalledState(l, '0.1.0');
    writeFileSync(join(l.rootLinux, '0.1.0', 'keep.txt'), 'survives');
    const staged = runDotSourced(
      l.scriptPath,
      `New-Item -ItemType Junction -Path (Join-Path ${psQuote(l.root)} '.current.1234') -Target (Join-Path ${psQuote(l.root)} '0.1.0') | Out-Null`
    );
    expect(staged.exitCode, JSON.stringify(staged)).toBe(0);

    const result = run(l.scriptPath, ['-Prune'], l.env);

    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    expect(readdirSync(l.rootLinux)).not.toContain('.current.1234');
    expect(readFileSync(join(l.rootLinux, '0.1.0', 'keep.txt'), 'utf8')).toBe('survives');
  });

  test.skipIf(!POWERSHELL)('points at the new version before the shim is written', () => {
    // Ordering, not decoration: if the shim moved first, a junction failure
    // would leave the shim on the new version and the pointer on the old one.
    const script = readFileSync(INSTALL_PS1, 'utf8');
    const junction = script.indexOf('Set-CurrentJunction $InstallRoot $InstallVersion');
    const shim = script.indexOf('$shimPath = Write-Shim $InstallRoot $InstallVersion $BinDir');
    const useJunction = script.indexOf('Set-CurrentJunction $InstallRoot $requested');
    const useShim = script.indexOf('Write-Shim $InstallRoot $requested $BinDir');

    expect(junction).toBeGreaterThan(0);
    expect(junction).toBeLessThan(shim);
    expect(useJunction).toBeGreaterThan(0);
    expect(useJunction).toBeLessThan(useShim);
  });
});

describe('install.ps1 layout (real windows-x64 exe required)', () => {
  // Every case below is individually gated with test.skipIf(!POWERSHELL ||
  // !WINDOWS_BINARY); this one surfaces *why* they're skipped as a named,
  // always-visible entry instead of leaving that only in the file header.
  const reason = !POWERSHELL
    ? 'powershell.exe is not on PATH'
    : !WINDOWS_BINARY
      ? 'MANGOSTUDIO_TEST_WINDOWS_BINARY is not set; build on Windows with `bun run build:binary --platform windows-x64`, or cross-compile with `--compiler bytecode --runtime-dir <prebuilt-runtimes>`'
      : '';
  test.skipIf(!reason)(`skipped: ${reason}`, () => {
    // Body intentionally empty: this entry exists only to name the skip reason.
  });

  let goodVersion = '';
  beforeAll(() => {
    if (POWERSHELL && WINDOWS_BINARY) {
      goodVersion = discoverRealVersion();
    }
  }, 30000);

  test.skipIf(!POWERSHELL || !WINDOWS_BINARY)(
    'current is a junction to <version>, and the .cmd shim points at that version',
    () => {
      const l = layout();
      const archive = buildReleaseZip(l.linuxDir, `mangostudio-${goodVersion}-windows-x64.zip`);

      const result = run(l.scriptPath, ['-Local', archive], l.env);

      expect(result.stderr).toBe('');
      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(readCmd(l.binLinux)).toContain(`\\${goodVersion}\\mangostudio.exe`);
    },
    90000
  );

  test.skipIf(!POWERSHELL || !WINDOWS_BINARY)(
    'writes install-origin.json with the documented shape',
    () => {
      const l = layout();
      const archive = buildReleaseZip(l.linuxDir, `mangostudio-${goodVersion}-windows-x64.zip`);

      run(l.scriptPath, ['-Local', archive], l.env);
      const record = originRecord(l.rootLinux);

      expect(record).toMatchObject({
        origin: 'installer',
        channel: 'stable',
        version: goodVersion,
        source: 'local-archive',
      });
      expect(record.previousVersion).toBeUndefined();
      expect(typeof record.installedAt).toBe('string');
    },
    90000
  );

  test.skipIf(!POWERSHELL || !WINDOWS_BINARY)(
    'reinstalling the same version (a repair install) carries the existing previousVersion forward',
    () => {
      // Simulates: install 0.0.1 (placeholder); install goodVersion (normal
      // swap, previousVersion becomes 0.0.1); install goodVersion again (a
      // repair install / retried upgrade) — NewVersion == OldVersion this
      // time, so the anchor must not collapse onto goodVersion itself.
      const l = layout();
      craftInstalledState(l, '0.0.1', { previousVersion: '0.0.0' });
      const archive = buildReleaseZip(l.linuxDir, `mangostudio-${goodVersion}-windows-x64.zip`);

      const first = run(l.scriptPath, ['-Local', archive], l.env);
      expect(first.exitCode, JSON.stringify(first)).toBe(0);
      expect(originRecord(l.rootLinux).previousVersion).toBe('0.0.1');

      const second = run(l.scriptPath, ['-Local', archive], l.env);
      expect(second.exitCode, JSON.stringify(second)).toBe(0);
      expect(originRecord(l.rootLinux).previousVersion).toBe('0.0.1');
    },
    90000
  );

  test.skipIf(!POWERSHELL || !WINDOWS_BINARY)(
    'MANGOSTUDIO_INSTALL_ORIGIN=upgrade records origin: upgrade',
    () => {
      const l = layout();
      const archive = buildReleaseZip(l.linuxDir, `mangostudio-${goodVersion}-windows-x64.zip`);

      run(l.scriptPath, ['-Local', archive], { ...l.env, MANGOSTUDIO_INSTALL_ORIGIN: 'upgrade' });

      expect(originRecord(l.rootLinux).origin).toBe('upgrade');
    },
    90000
  );

  test.skipIf(!POWERSHELL || !WINDOWS_BINARY)(
    '-Use swaps version and previousVersion without downloading',
    () => {
      const l = layout();
      // Current starts at a placeholder version — -Use only needs the *target*
      // directory's exe to pass the smoke check, so the placeholder can stay a
      // dummy file; only goodVersion needs the real, working exe.
      const otherVersion = '0.0.1';
      craftInstalledState(l, otherVersion);
      mkdirSync(join(l.rootLinux, goodVersion), { recursive: true });
      copyFileSync(WINDOWS_BINARY as string, join(l.rootLinux, goodVersion, 'mangostudio.exe'));

      const result = run(l.scriptPath, ['-Use', goodVersion], l.env);

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(readCmd(l.binLinux)).toContain(`\\${goodVersion}\\mangostudio.exe`);
      const record = originRecord(l.rootLinux);
      expect(record.version).toBe(goodVersion);
      expect(record.previousVersion).toBe(otherVersion);
    },
    90000
  );

  test.skipIf(!POWERSHELL || !WINDOWS_BINARY)(
    'migrates a legacy root (a pre-existing .cmd shim, no install-origin.json) on the next install',
    () => {
      const l = layout();
      const legacyVersion = '0.0.9';
      mkdirSync(join(l.rootLinux, legacyVersion), { recursive: true });
      writeFileSync(join(l.rootLinux, legacyVersion, 'mangostudio.exe'), 'not a real binary');
      mkdirSync(l.binLinux, { recursive: true });
      writeFileSync(
        join(l.binLinux, 'mangostudio.cmd'),
        `@echo off\r\n"${l.root}\\${legacyVersion}\\mangostudio.exe" %*\r\n`
      );

      const archive = buildReleaseZip(l.linuxDir, `mangostudio-${goodVersion}-windows-x64.zip`);
      const result = run(l.scriptPath, ['-Local', archive], l.env);

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(statSync(join(l.rootLinux, legacyVersion, 'mangostudio.exe')).isFile()).toBe(true);
      expect(originRecord(l.rootLinux).previousVersion).toBe(legacyVersion);
    },
    90000
  );

  test.skipIf(!POWERSHELL || !WINDOWS_BINARY)(
    'installs an npm platform tarball given an explicit version',
    () => {
      const l = layout();
      const tarball = buildNpmTarball(l.linuxDir);

      const missingVersion = run(l.scriptPath, ['-Local', tarball], l.env);
      expect(missingVersion.exitCode).not.toBe(0);
      expect(missingVersion.stderr).toContain('-Version');

      const result = run(l.scriptPath, ['-Local', tarball, '-Version', goodVersion], l.env);

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(statSync(join(l.rootLinux, goodVersion, 'mangostudio.exe')).isFile()).toBe(true);
      expect(originRecord(l.rootLinux).source).toBe('npm-registry');
    },
    90000
  );

  test.skipIf(!POWERSHELL || !WINDOWS_BINARY)(
    'a smoke mismatch fails with the expected/received shape and leaves the pointer untouched',
    () => {
      const l = layout();
      const good = buildReleaseZip(l.linuxDir, `mangostudio-${goodVersion}-windows-x64.zip`);
      run(l.scriptPath, ['-Local', good], l.env);

      const mismatched = buildReleaseZip(l.linuxDir, 'mangostudio-mismatch-windows-x64.zip');
      const result = run(l.scriptPath, ['-Local', mismatched, '-Version', '9.9.9'], l.env);

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(`expected version: 9.9.9 | received: ${goodVersion}`);
      expect(readCmd(l.binLinux)).toContain(`\\${goodVersion}\\mangostudio.exe`);
      expect(existsSync(join(l.rootLinux, '9.9.9'))).toBe(false);
    },
    90000
  );
});

describe('install.ps1 canary tag selection', () => {
  // Mirrors `extract_canary_tag` in install.sh: canary cuts one release per
  // green commit, GitHub lists newest first, and the frozen pre-2026-09 rolling
  // tag (no sha suffix) must still resolve for an older install.
  const releases = (...tags: readonly string[]) =>
    `@(${tags.map((tag) => `[pscustomobject]@{ tag_name = '${tag}' }`).join(', ')})`;

  const selectFrom = (...tags: readonly string[]) =>
    runDotSourced(
      layout().scriptPath,
      `Write-Output ('tag=' + (Select-CanaryTag ${releases(...tags)}))`
    );

  test.skipIf(!POWERSHELL)('picks the newest per-commit canary tag', () => {
    const result = selectFrom('v0.1.2', 'v0.1.1-canary.abc1234', 'v0.1.1-canary.9876543');

    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    expect(result.stdout).toContain('tag=v0.1.1-canary.abc1234');
  });

  test.skipIf(!POWERSHELL)('accepts a git-describe style sha identifier', () => {
    const result = selectFrom('v0.1.1-canary.g0123456');

    expect(result.stdout).toContain('tag=v0.1.1-canary.g0123456');
  });

  test.skipIf(!POWERSHELL)('still resolves the frozen rolling tag', () => {
    const result = selectFrom('v0.1.2', 'v0.1.1-canary');

    expect(result.stdout).toContain('tag=v0.1.1-canary');
  });

  test.skipIf(!POWERSHELL)('selects nothing when no release is canary', () => {
    const result = selectFrom('v0.1.2', 'v0.2.0-rc.1');

    expect(result.stdout).toContain('tag=');
    expect(result.stdout).not.toContain('canary');
  });
});

describe('install.ps1 canary release lookup (fake api.github.com)', () => {
  // The named fake of the releases API is a function called Invoke-RestMethod:
  // PowerShell resolves a function before the cmdlet of the same name, so
  // Get-CanaryTag reaches it exactly as it would reach the real call. A refusal
  // is raised as FakeGithubApiException, whose Response carries the status and
  // headers the way WebException (Windows PowerShell 5.1) and
  // HttpResponseException (PowerShell 7) do. Only single quotes appear in the
  // command, so it survives the powershell.exe argument quoting unchanged.
  // A PowerShell class, not Add-Type: Add-Type compiled C# in every case's
  // fresh process, and on a loaded Windows runner the first case ran past 15 s.
  const DEFINE_FAKE_EXCEPTION =
    'class FakeGithubApiException : System.Exception { [object]$Response; FakeGithubApiException([string]$message, [object]$apiResponse) : base($message) { $this.Response = $apiResponse } }';
  const RESET_EPOCH = '1790000000';
  const RESET_UTC = '2026-09-21T14:13:20Z';
  const TOKEN = 'ghp_FIXTURE_TOKEN_MUST_NOT_PRINT';

  /** The body of a fake Invoke-RestMethod that GitHub refused with this status and these headers. */
  const refusal = (status: number, headers: Record<string, string> = {}): string =>
    [
      '$h = New-Object System.Net.WebHeaderCollection',
      ...Object.entries(headers).map(
        ([name, value]) => `$h.Add(${psQuote(name)}, ${psQuote(value)})`
      ),
      `$r = [pscustomobject]@{ StatusCode = ${status}; Headers = $h }`,
      `throw [FakeGithubApiException]::new('The remote server returned an error: (${status}).', $r)`,
    ].join('; ');

  /**
   * Environment for one lookup: each entry is set, then the other token
   * variable stays unset so the test host's own tokens never decide the case.
   * Defaults to GITHUB_TOKEN=TOKEN.
   */
  interface TokenEnv {
    readonly GITHUB_TOKEN?: string;
    readonly GH_TOKEN?: string;
  }

  /** PowerShell that clears both token variables, then sets the ones in env. */
  const tokenSetup = (env: TokenEnv): string =>
    [
      'Remove-Item Env:GITHUB_TOKEN -ErrorAction SilentlyContinue',
      'Remove-Item Env:GH_TOKEN -ErrorAction SilentlyContinue',
      ...Object.entries(env).map(([name, value]) => `$env:${name} = ${psQuote(value)}`),
    ].join('; ');

  /** What Get-CanaryTag throws against the fake, or 'tag=<tag>' when it resolves. */
  const lookupMessage = (
    invokeRestMethodBody: string,
    env: TokenEnv = { GITHUB_TOKEN: TOKEN }
  ): string => {
    const result = runDotSourced(
      layout().scriptPath,
      `${DEFINE_FAKE_EXCEPTION}; ${tokenSetup(env)}; function Invoke-RestMethod { ${invokeRestMethodBody} }; $m = '<no failure>'; try { $m = 'tag=' + (Get-CanaryTag) } catch { $m = $_.Exception.Message }; [Console]::Out.Write($m)`
    );
    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    return result.stdout;
  };

  /**
   * What the fake Invoke-RestMethod saw: 'tag=<tag>;auth=<sent|none|other>;uri=<uri>'.
   * The fake compares the Authorization header to the expected Bearer value
   * itself, so the token never has to appear in the output.
   */
  const observedRequest = (env: TokenEnv, expectedToken: string): string => {
    const fake =
      "param($Uri, [switch]$UseBasicParsing, $Headers) $global:SeenUri = $Uri; $global:SeenAuth = 'none'; if ($Headers) { $global:SeenAuth = [string]$Headers['Authorization'] }; [pscustomobject]@{ tag_name = 'v0.1.1-canary.abc1234' }";
    const result = runDotSourced(
      layout().scriptPath,
      `${tokenSetup(env)}; function Invoke-RestMethod { ${fake} }; $tag = Get-CanaryTag; $auth = 'other'; if ($global:SeenAuth -eq 'none') { $auth = 'none' } elseif ($global:SeenAuth -ceq ${psQuote(`Bearer ${expectedToken}`)}) { $auth = 'sent' }; [Console]::Out.Write('tag=' + $tag + ';auth=' + $auth + ';uri=' + $global:SeenUri)`
    );
    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    expect(result.stdout + result.stderr).not.toContain(expectedToken);
    return result.stdout;
  };

  test.skipIf(!POWERSHELL)(
    'a rate-limited lookup names the status, the reset time, and how to proceed',
    () => {
      const message = lookupMessage(
        refusal(403, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': RESET_EPOCH })
      );

      expect(message).toContain('GitHub API rate limit exceeded (HTTP 403)');
      expect(message).toContain(`resets at ${RESET_UTC}`);
      expect(message).toContain('run the installer again');
      expect(message).not.toContain('no canary release found');
      expect(message).not.toContain(TOKEN);
    }
  );

  test.skipIf(!POWERSHELL)(
    'a secondary-limit 429 without a reset header still reads as a rate limit',
    () => {
      const message = lookupMessage(refusal(429, { 'Retry-After': '60' }));

      expect(message).toContain('GitHub API rate limit exceeded (HTTP 429)');
      expect(message).not.toContain('resets at');
      expect(message).not.toContain('no canary release found');
    }
  );

  test.skipIf(!POWERSHELL)('a 403 that is not a rate limit is reported as an API refusal', () => {
    const message = lookupMessage(
      refusal(403, { 'X-RateLimit-Remaining': '42', 'X-RateLimit-Reset': RESET_EPOCH })
    );

    expect(message).toContain('GitHub API request failed (HTTP 403)');
    expect(message).not.toContain('rate limit');
    expect(message).not.toContain('no canary release found');
  });

  test.skipIf(!POWERSHELL)('a failure with no HTTP response keeps the transport error', () => {
    const message = lookupMessage("throw 'The remote name could not be resolved: api.github.com'");

    expect(message).toContain('failed to fetch canary releases from');
    expect(message).toContain('The remote name could not be resolved');
  });

  test.skipIf(!POWERSHELL)('an empty release list still reports no canary release', () => {
    expect(lookupMessage('return @()')).toContain('no canary release found');
  });

  test.skipIf(!POWERSHELL)('a successful lookup returns the newest tag', () => {
    expect(lookupMessage("[pscustomobject]@{ tag_name = 'v0.1.1-canary.abc1234' }")).toBe(
      'tag=v0.1.1-canary.abc1234'
    );
  });

  const API_URL = 'https://api.github.com/repos/juliopolycarpo/mangostudio/releases?per_page=30';
  const OTHER_TOKEN = 'ghp_FIXTURE_OTHER_TOKEN_MUST_NOT_PRINT';

  test.skipIf(!POWERSHELL)('GITHUB_TOKEN is sent to the releases API as a Bearer header', () => {
    expect(observedRequest({ GITHUB_TOKEN: TOKEN }, TOKEN)).toBe(
      `tag=v0.1.1-canary.abc1234;auth=sent;uri=${API_URL}`
    );
  });

  test.skipIf(!POWERSHELL)('GH_TOKEN is used when GITHUB_TOKEN is unset', () => {
    expect(observedRequest({ GH_TOKEN: TOKEN }, TOKEN)).toContain(';auth=sent;');
  });

  test.skipIf(!POWERSHELL)('GITHUB_TOKEN wins over GH_TOKEN when both are set', () => {
    expect(observedRequest({ GITHUB_TOKEN: TOKEN, GH_TOKEN: OTHER_TOKEN }, TOKEN)).toContain(
      ';auth=sent;'
    );
  });

  test.skipIf(!POWERSHELL)('no token sends no Authorization header', () => {
    expect(observedRequest({}, TOKEN)).toBe(`tag=v0.1.1-canary.abc1234;auth=none;uri=${API_URL}`);
  });

  test.skipIf(!POWERSHELL)('a whitespace-only token counts as unset', () => {
    expect(observedRequest({ GITHUB_TOKEN: '   ' }, TOKEN)).toContain(';auth=none;');
  });

  test.skipIf(!POWERSHELL)('a token with an embedded space is refused without echoing it', () => {
    const message = lookupMessage("[pscustomobject]@{ tag_name = 'v0.1.1-canary.abc1234' }", {
      GITHUB_TOKEN: 'ghp_has space',
    });

    expect(message).toContain('GITHUB_TOKEN contains whitespace');
    expect(message).not.toContain('ghp_has');
  });

  test.skipIf(!POWERSHELL)('release asset downloads never receive the token', () => {
    const fake =
      "param($Uri, $OutFile, [switch]$UseBasicParsing, $Headers) $global:SeenHeaders = 'none'; if ($PSBoundParameters.ContainsKey('Headers')) { $global:SeenHeaders = 'present' }";
    const result = runDotSourced(
      layout().scriptPath,
      `${tokenSetup({ GITHUB_TOKEN: TOKEN, GH_TOKEN: OTHER_TOKEN })}; function Invoke-WebRequest { ${fake} }; Save-Url 'https://github.com/juliopolycarpo/mangostudio/releases/download/v0.1.1/SHA256SUMS' 'unused.txt'; [Console]::Out.Write('headers=' + $global:SeenHeaders)`
    );

    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    expect(result.stdout).toBe('headers=none');
  });

  test.skipIf(!POWERSHELL)('an anonymous rate-limited lookup suggests setting GITHUB_TOKEN', () => {
    const message = lookupMessage(
      refusal(403, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': RESET_EPOCH }),
      {}
    );

    expect(message).toContain('GitHub API rate limit exceeded (HTTP 403)');
    expect(message).toContain('set GITHUB_TOKEN');
  });

  test.skipIf(!POWERSHELL)(
    'a rate-limited lookup that already sent a token does not suggest one',
    () => {
      const message = lookupMessage(
        refusal(403, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': RESET_EPOCH }),
        { GH_TOKEN: TOKEN }
      );

      expect(message).toContain('GitHub API rate limit exceeded (HTTP 403)');
      expect(message).not.toContain('GITHUB_TOKEN');
      expect(message).not.toContain(TOKEN);
    }
  );
});

describe('install.ps1 failed version probe (fake mangostudio.exe)', () => {
  // The probe runs `<dir>\mangostudio.exe --version`; when it fails the
  // installer must say why. Windows reports a binary that cannot load through
  // the OS loader, not through the child's stderr, so what the message can
  // carry differs per failure: an exit code and stderr for a binary that ran, a
  // NTSTATUS exit code for a missing DLL, and only the engine's exception for
  // an image that is not a program at all. The text of a system exe's stderr
  // is localized, so these cases pin the shape of the message, not the words.
  const EXPECTED = '9.9.9';
  const FIRST_LINE = `expected version: ${EXPECTED} | received: <none>`;
  // Signed System32 console exes that reject `--version` on stderr. Their
  // messages come from the OS (FormatMessage), not from a `<name>.exe.mui`
  // beside them: renamed to mangostudio.exe, an exe like whoami.exe loses its
  // message table and says nothing.
  const STDERR_SYSTEM_EXES = ['icacls.exe', 'cacls.exe', 'sort.exe'] as const;
  // The loader's own message box can block a desktop session, and a patched or
  // freshly compiled exe is refused by Smart App Control, so the cases that
  // need one run only where MANGOSTUDIO_TEST_NATIVE_FAKES=1 says it is safe: a
  // hosted runner.
  const NATIVE_FAKES = process.env.MANGOSTUDIO_TEST_NATIVE_FAKES === '1';
  const nativeReason = NATIVE_FAKES
    ? ''
    : 'compiled and patched fake exes run only with MANGOSTUDIO_TEST_NATIVE_FAKES=1 (set by the release dry run)';

  test.skipIf(!nativeReason)(`skipped: ${nativeReason}`, () => {
    // Body intentionally empty: this entry exists only to name the skip reason.
  });

  type FakeLayout = Layout & { readonly fakeDir: string; readonly fakeExe: string };

  /** A layout whose `fake/` directory holds the mangostudio.exe under test. */
  function fakeLayout(makeExe: (target: string) => void): FakeLayout {
    const l = layout();
    const fakeLinux = join(l.linuxDir, 'fake');
    mkdirSync(fakeLinux, { recursive: true });
    const fakeExe = join(fakeLinux, 'mangostudio.exe');
    makeExe(fakeExe);
    return { ...l, fakeDir: toWindowsPath(fakeLinux), fakeExe };
  }

  /** What Test-SmokeOrFail throws for the fake, or '<no failure>' when the probe passes. */
  function probeMessage(l: FakeLayout): string {
    const result = runDotSourced(
      l.scriptPath,
      `$m = '<no failure>'; try { Test-SmokeOrFail ${psQuote(l.fakeDir)} ${psQuote(EXPECTED)} $false } catch { $m = $_.Exception.Message }; [Console]::Out.Write($m)`
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `expected the probe to report a message | received exit ${result.exitCode}: ${result.stderr}`
      );
    }
    return result.stdout.replace(/\r/g, '');
  }

  /** Runs the fake itself, so the test knows the exit code the OS gave without asking the installer. */
  function runFake(target: string): { exitCode: number; stderr: string } {
    const direct = Bun.spawnSync({ cmd: [target, '--version'] });
    return { exitCode: direct.exitCode ?? -1, stderr: direct.stderr.toString() };
  }

  function compileFake(target: string, body: string): void {
    const source = `using System; public static class Fake { public static int Main(string[] args) { ${body} } }`;
    const result = sh([
      POWERSHELL as string,
      '-NoProfile',
      '-Command',
      `Add-Type -TypeDefinition ${psQuote(source)} -OutputAssembly ${psQuote(toWindowsPath(target))} -OutputType ConsoleApplication`,
    ]);
    if (result.exitCode !== 0 || !existsSync(target)) {
      throw new Error(
        `expected a compiled fake exe at ${target} | received exit ${result.exitCode}: ${result.stderr}`
      );
    }
  }

  /** The same exe with the first character of its first imported DLL name changed, so the loader cannot find it. */
  function withMissingImport(source: Buffer): Buffer {
    const out = Buffer.from(source);
    const pe = out.readUInt32LE(0x3c);
    if (out.toString('latin1', pe, pe + 4) !== 'PE\0\0') {
      throw new Error(`expected a PE image | received no PE signature at 0x${pe.toString(16)}`);
    }
    const sections = out.readUInt16LE(pe + 6);
    const optional = pe + 24;
    const sectionTable = optional + out.readUInt16LE(pe + 20);
    const directories = optional + (out.readUInt16LE(optional) === 0x20b ? 112 : 96);
    const importRva = out.readUInt32LE(directories + 8);
    const toOffset = (rva: number): number => {
      for (let i = 0; i < sections; i += 1) {
        const section = sectionTable + i * 40;
        const start = out.readUInt32LE(section + 12);
        const size = Math.max(out.readUInt32LE(section + 8), out.readUInt32LE(section + 16));
        if (rva >= start && rva < start + size) return rva - start + out.readUInt32LE(section + 20);
      }
      throw new Error(`expected an RVA inside a section | received 0x${rva.toString(16)}`);
    };
    const nameOffset = toOffset(out.readUInt32LE(toOffset(importRva) + 12));
    out[nameOffset] = out[nameOffset] === 0x78 ? 0x79 : 0x78;
    return out;
  }

  /** A layout whose mangostudio.exe is the first System32 exe that fails `--version` with stderr. */
  function stderrSystemLayout(): FakeLayout & { readonly direct: ReturnType<typeof runFake> } {
    const seen: string[] = [];
    for (const name of STDERR_SYSTEM_EXES) {
      const l = fakeLayout((target) => copyFileSync(systemExecutable(name), target));
      const direct = runFake(l.fakeExe);
      if (direct.exitCode !== 0 && direct.stderr.trim() !== '') return { ...l, direct };
      seen.push(`${name}: exit ${direct.exitCode}, stderr ${JSON.stringify(direct.stderr)}`);
    }
    throw new Error(
      `expected one System32 exe to fail --version with stderr output | received: ${seen.join('; ')}`
    );
  }

  test.skipIf(!POWERSHELL)(
    'a probe that exits non-zero reports its exit code and its stderr',
    () => {
      const { direct, ...l } = stderrSystemLayout();

      const message = probeMessage(l);

      expect(message.split('\n')[0]).toBe(FIRST_LINE);
      expect(message).toContain(
        `expected: exit code: 0 | received: exit code: ${direct.exitCode} (0x`
      );
      expect(message).toMatch(/\n {2}stderr: \S/);
    },
    90000
  );

  const unloadable: ReadonlyArray<readonly [string, (target: string) => void]> = [
    [
      'a truncated PE image',
      (target) =>
        writeFileSync(target, readFileSync(systemExecutable('where.exe')).subarray(0, 512)),
    ],
    ['a text file', (target) => writeFileSync(target, 'this is not a program')],
    ['an empty file', (target) => writeFileSync(target, '')],
  ];

  for (const [label, makeExe] of unloadable) {
    test.skipIf(!POWERSHELL)(
      `${label} reports why it could not be started, without an exit code`,
      () => {
        const l = fakeLayout(makeExe);

        const message = probeMessage(l);

        expect(message.split('\n')[0]).toBe(FIRST_LINE);
        expect(message).toMatch(
          /\n {2}probe: .*mangostudio\.exe --version \| expected: it starts \| received: \S/
        );
        expect(message).not.toContain('exit code');
        // The engine's script position is noise, not the reason.
        expect(message).not.toContain('char:');
      },
      90000
    );
  }

  test.skipIf(!POWERSHELL || !NATIVE_FAKES)(
    'a binary missing a DLL it imports reports the loader status by name',
    () => {
      const l = fakeLayout((target) =>
        writeFileSync(target, withMissingImport(readFileSync(systemExecutable('where.exe'))))
      );

      const message = probeMessage(l);

      expect(message.split('\n')[0]).toBe(FIRST_LINE);
      expect(message).toContain(
        'received: exit code: -1073741515 (0xC0000135, STATUS_DLL_NOT_FOUND)'
      );
      expect(message).not.toContain('stderr:');
    },
    90000
  );

  test.skipIf(!POWERSHELL || !NATIVE_FAKES)(
    'a probe that floods stderr keeps its first ten lines and its exit code',
    () => {
      const l = fakeLayout((target) =>
        compileFake(
          target,
          'for (int i = 1; i <= 200; i++) Console.Error.WriteLine("flood line " + i); return 4;'
        )
      );

      const message = probeMessage(l);

      expect(message).toContain('received: exit code: 4 (0x00000004)');
      expect(message).toContain('stderr: flood line 1\n          flood line 2\n');
      expect(message).toContain('flood line 10');
      expect(message).not.toContain('flood line 11');
    },
    90000
  );

  test.skipIf(!POWERSHELL || !NATIVE_FAKES)(
    'a probe that exits non-zero in silence reports only its exit code',
    () => {
      const l = fakeLayout((target) => compileFake(target, 'return 5;'));

      const message = probeMessage(l);

      expect(message.split('\n')[0]).toBe(FIRST_LINE);
      expect(message).toContain('received: exit code: 5 (0x00000005)');
      expect(message).not.toContain('stderr:');
    },
    90000
  );

  /**
   * What Test-SmokeOrFail throws when Invoke-VersionProbe reports `stdout` and `exitCode`, or
   * '<no failure>'. The probe is replaced after dot-sourcing, so this needs no exe at all.
   */
  function stubbedProbeMessage(stdout: string, exitCode: number): string {
    const l = layout();
    const probe = `function Invoke-VersionProbe { [pscustomobject]@{ Stdout = @(${psQuote(stdout)}); Stderr = @(); ExitCode = ${exitCode}; StartError = $null } }`;
    const result = runDotSourced(
      l.scriptPath,
      `${probe}; $m = '<no failure>'; try { Test-SmokeOrFail ${psQuote(l.root)} ${psQuote(EXPECTED)} $false } catch { $m = $_.Exception.Message }; [Console]::Out.Write($m)`
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `expected the stubbed probe to report a message | received exit ${result.exitCode}: ${result.stderr}`
      );
    }
    return result.stdout.replace(/\r/g, '');
  }

  test.skipIf(!POWERSHELL)(
    'a probe that prints the expected version but exits non-zero fails, as install.sh does',
    () => {
      const message = stubbedProbeMessage(EXPECTED, 3);

      expect(message.split('\n')[0]).toBe(FIRST_LINE);
      expect(message).toContain('expected: exit code: 0 | received: exit code: 3 (0x00000003)');
    },
    90000
  );

  test.skipIf(!POWERSHELL)(
    'a probe that prints the expected version and exits zero passes',
    () => {
      expect(stubbedProbeMessage(EXPECTED, 0)).toBe('<no failure>');
    },
    90000
  );

  test.skipIf(!POWERSHELL || !NATIVE_FAKES)(
    'a real exe that prints the expected version but exits non-zero fails the probe',
    () => {
      const l = fakeLayout((target) =>
        compileFake(target, `Console.WriteLine("${EXPECTED}"); return 7;`)
      );

      const message = probeMessage(l);

      expect(message.split('\n')[0]).toBe(FIRST_LINE);
      expect(message).toContain('received: exit code: 7 (0x00000007)');
    },
    90000
  );

  test.skipIf(!POWERSHELL || !NATIVE_FAKES)(
    'a probe that prints the expected version passes, with or without a stderr warning',
    () => {
      const quiet = fakeLayout((target) =>
        compileFake(target, `Console.WriteLine("${EXPECTED}"); return 0;`)
      );
      const noisy = fakeLayout((target) =>
        compileFake(
          target,
          `Console.Error.WriteLine("a warning"); Console.WriteLine("${EXPECTED}"); return 0;`
        )
      );

      expect(probeMessage(quiet)).toBe('<no failure>');
      expect(probeMessage(noisy)).toBe('<no failure>');
    },
    90000
  );

  test.skipIf(!POWERSHELL)(
    'the full install fails with the probe diagnostic and installs nothing',
    () => {
      const l = layout();
      const staged = join(l.linuxDir, 'stage');
      mkdirSync(staged, { recursive: true });
      writeFileSync(join(staged, 'mangostudio.exe'), 'this is not a program');
      // Compress-Archive, not zip(1): a Windows runner has no zip, and a zip
      // keeps the case off the installer's tar.exe, which a GNU tar earlier on
      // the PATH can shadow.
      const archive = join(l.linuxDir, 'mangostudio-fake.zip');
      const packed = sh([
        POWERSHELL as string,
        '-NoProfile',
        '-Command',
        `Compress-Archive -LiteralPath ${psQuote(toWindowsPath(join(staged, 'mangostudio.exe')))} -DestinationPath ${psQuote(toWindowsPath(archive))}`,
      ]);
      expect(packed.exitCode, JSON.stringify(packed)).toBe(0);
      expect(existsSync(archive)).toBe(true);

      const result = run(
        l.scriptPath,
        ['-Local', toWindowsPath(archive), '-Version', EXPECTED],
        l.env
      );

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(FIRST_LINE);
      expect(result.stderr).toContain('expected: it starts | received:');
      expect(existsSync(join(l.rootLinux, EXPECTED))).toBe(false);
      expect(existsSync(join(l.binLinux, 'mangostudio.cmd'))).toBe(false);
    },
    90000
  );
});

describe('install.ps1 npm tarball extraction', () => {
  // `-Local <file>.tgz` goes through tar.exe with a `C:\` path. GNU tar (Git's
  // usr\bin, which is ahead of System32 on a GitHub-hosted windows-latest
  // runner) reads `C:` as a remote host and fails with "Cannot connect to C:
  // resolve failed"; the bsdtar in System32 does not. The installer must not
  // depend on which one PATH finds first. The archive holds a placeholder
  // mangostudio.exe, so a successful extraction ends at the version probe
  // ("expected: it starts"), which is how this case tells the two apart.
  const EXPECTED = '9.9.9';
  // The first line a failed extraction leaves on stderr. Tar's own reason comes
  // ahead of the installer's: `tar (child): Cannot connect to C: resolve
  // failed` from GNU tar, `tar.exe: Error opening archive: ...` from bsdtar.
  const TAR_FAILURE = /\btar(?:\.exe)?(?: \(child\))?: [^\n]*|tar\.exe failed to extract[^\n]*/i;

  /** The directory of the first GNU tar on PATH, or null: there is none, or this is WSL, whose PATH is not the Windows one. */
  function gnuTarDirectory(): string | null {
    if (!IS_WINDOWS) return null;
    const found = sh(['where.exe', 'tar.exe']).stdout.split(/\r?\n/).filter(Boolean);
    for (const candidate of found) {
      const banner = sh([candidate, '--version']).stdout;
      if (/GNU tar/i.test(banner)) return dirname(candidate);
    }
    return null;
  }

  /** A directory whose tar.exe is where.exe: it rejects tar's arguments, so it stands in for a tar PATH must not pick. */
  function decoyTarDirectory(linuxDir: string): string {
    const decoyDir = join(linuxDir, 'first-on-path');
    mkdirSync(decoyDir, { recursive: true });
    copyFileSync(systemExecutable('where.exe'), join(decoyDir, 'tar.exe'));
    return toWindowsPath(decoyDir);
  }

  /** PATH as the installer's PowerShell inherits it; under WSL that is the Windows one, not this process's. */
  function hostPath(): string {
    if (IS_WINDOWS) return process.env.Path ?? process.env.PATH ?? '';
    const path = sh([POWERSHELL as string, '-NoProfile', '-Command', '$env:Path']);
    return path.stdout.replace(/\r/g, '').trim();
  }

  test.skipIf(!POWERSHELL)(
    'extracts a local .tgz when another tar.exe, like a GNU tar, is first on PATH',
    () => {
      const gnuDir = gnuTarDirectory();
      // The hosted Windows runner is the lane with a real GNU tar; a runner
      // image that loses it would otherwise quietly settle for the decoy.
      if (IS_WINDOWS && process.env.GITHUB_ACTIONS === 'true' && gnuDir === null) {
        throw new Error('expected a GNU tar.exe on the hosted runner PATH | received: none');
      }
      const l = layout();
      const tarball = buildNpmTarball(l.linuxDir, (target) =>
        writeFileSync(target, 'this is not a program')
      );
      // With no GNU tar to borrow (WSL, a Windows host without Git's usr\bin on
      // PATH), a decoy keeps the case from passing on PATH order alone.
      const firstOnPath = gnuDir ?? decoyTarDirectory(l.linuxDir);
      const env = { ...l.env, Path: `${firstOnPath};${hostPath()}` };

      const result = run(l.scriptPath, ['-Local', tarball, '-Version', EXPECTED], env);

      const tarFailure = TAR_FAILURE.exec(result.stderr.replace(/\r/g, ''))?.[0] ?? '<none>';
      expect(
        tarFailure,
        `expected tar.exe to extract the .tgz | received: ${tarFailure} (first on PATH: ${gnuDir ? 'GNU tar' : 'where.exe as tar.exe'} in ${firstOnPath})`
      ).toBe('<none>');
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(`expected version: ${EXPECTED} | received: <none>`);
    },
    90000
  );

  /**
   * What `Get-SystemTarPath <args>` returns, or `error: <message>` when it fails. The values
   * are passed as parameters: unsetting SystemRoot inside the PowerShell host can break the
   * host itself, which would hide the function's own answer.
   */
  function systemTarOutcome(args: string): string {
    const l = layout();
    const result = runDotSourced(
      l.scriptPath,
      `try { Get-SystemTarPath ${args} } catch { 'error: ' + $_.Exception.Message }`
    );
    const outcome = result.stdout.replace(/\r/g, '').trim();
    if (result.exitCode !== 0 || outcome === '') {
      throw new Error(
        `(Get-SystemTarPath ${args}): expected a path or an error line on stdout | received exit ${result.exitCode}, stdout ${JSON.stringify(result.stdout)}, stderr ${JSON.stringify(result.stderr)}`
      );
    }
    return outcome;
  }

  test.skipIf(!POWERSHELL)(
    'resolves the system tar from windir when SystemRoot is unset',
    () => {
      const windowsTar = toWindowsPath(systemExecutable('tar.exe'));

      const outcome = systemTarOutcome("-SystemRoot '' -Windir $env:SystemRoot");

      expect(outcome).toBe(windowsTar);
    },
    90000
  );

  test.skipIf(!POWERSHELL)(
    'refuses, naming SystemRoot and windir, rather than falling back to a tar on PATH',
    () => {
      const outcome = systemTarOutcome("-SystemRoot '' -Windir ''");

      expect(outcome).toBe(
        'error: cannot locate the Windows system tar.exe | expected: SystemRoot or windir set | received: neither is set'
      );
    },
    90000
  );

  test.skipIf(!POWERSHELL)(
    'refuses, naming the path, when the Windows directory holds no tar.exe',
    () => {
      const emptyWindowsDir = toWindowsPath(layout().linuxDir);

      const outcome = systemTarOutcome(`-SystemRoot ${psQuote(emptyWindowsDir)}`);

      expect(outcome).toBe(
        `error: the Windows system tar.exe is missing | expected: ${emptyWindowsDir}\\System32\\tar.exe | received: no such file`
      );
    },
    90000
  );

  test.skipIf(!POWERSHELL)(
    'a .tgz tar cannot read fails naming the tar that ran and its exit code, and stages nothing',
    () => {
      const l = layout();
      const archive = join(l.linuxDir, 'corrupt.tgz');
      writeFileSync(archive, 'this is not an archive');
      const windowsArchive = toWindowsPath(archive);
      const windowsTar = toWindowsPath(systemExecutable('tar.exe'));

      // The exception message itself, as probeMessage reads it: rendered on
      // stderr, Windows PowerShell wraps it at the console width.
      const result = runDotSourced(
        l.scriptPath,
        `$m = '<no failure>'; try { Expand-InstallArchive ${psQuote(windowsArchive)} ${psQuote(EXPECTED)} ${psQuote(l.root)} | Out-Null } catch { $m = $_.Exception.Message }; [Console]::Out.Write($m)`
      );

      const message = result.stdout.replace(/\r/g, '');
      const exitCode = /received: exit code: ([1-9]\d*)$/.exec(message)?.[1] ?? '<non-zero>';
      expect(message).toBe(
        `${windowsTar} failed to extract ${windowsArchive} | expected: exit code: 0 | received: exit code: ${exitCode}`
      );
      // Neither the .install-* directory nor its .npm-staging sibling survives.
      expect(readdirSync(l.rootLinux)).toEqual([]);
    },
    90000
  );
});

describe('install.ps1 reinstall over an installed version', () => {
  // The smoke check needs a real hub and Add-UserPath writes the registry: named fakes for both.
  const FAKE_SMOKE_CHECK =
    'function Test-SmokeOrFail([string]$Dir, [string]$Expected, [bool]$RemoveOnFailure) { }';
  const FAKE_ADD_USER_PATH = 'function Add-UserPath([string]$BinDir) { return $false }';
  // Fails the rename that moves the checked scratch copy in, and only that one.
  const FAKE_RENAME_ITEM_REFUSING_THE_NEW_COPY = `function Rename-Item {
    [CmdletBinding()] param([string]$LiteralPath, [string]$NewName)
    if ((Split-Path $LiteralPath -Leaf).StartsWith('.install-')) { throw 'fake Rename-Item refused the new copy' }
    Microsoft.PowerShell.Management\\Rename-Item -LiteralPath $LiteralPath -NewName $NewName
  }`;

  /**
   * An installed 0.1.0 and the PowerShell that installs it again from a zip. The installed hub is a
   * copy of ping.exe, so a case can keep it running; the new one is a text file.
   */
  function reinstall() {
    const l = layout();
    craftInstalledState(l, '0.1.0');
    const installed = join(l.rootLinux, '0.1.0');
    copyFileSync(systemExecutable('ping.exe'), join(installed, 'mangostudio.exe'));
    // A copy made from WSL is read-only, which an installed executable is not.
    chmodSync(join(installed, 'mangostudio.exe'), 0o755);
    writeFileSync(join(installed, 'mangostudio-runtime.exe'), 'old runtime');
    const stage = join(l.linuxDir, 'stage');
    mkdirSync(stage);
    writeFileSync(join(stage, 'mangostudio.exe'), 'new hub');
    const archive = buildZipMember(
      join(stage, 'mangostudio.exe'),
      join(l.linuxDir, 'mangostudio-0.1.0-windows-x64.zip')
    );
    const script = [
      FAKE_SMOKE_CHECK,
      FAKE_ADD_USER_PATH,
      // The message goes to stdout: PowerShell 7 wraps an uncaught one at the console width.
      `try { Complete-Install ${psQuote(l.root)} ${psQuote(l.bin)} 'installer' ${psQuote(archive)} '0.1.0' 'local-archive' '' } catch { Write-Host "install failed: $($_.Exception.Message)" }`,
    ].join('; ');
    return { ...l, installed, script };
  }

  /** `script` while the installed hub runs with `workingDirectory`; reports whether it survived. */
  function withRunningHub(
    l: Layout,
    workingDirectory: string,
    script: string,
    entry = '0.1.0'
  ): string {
    return [
      `$hub = Start-Process ${psQuote(`${l.root}\\${entry}\\mangostudio.exe`)} -ArgumentList '-n', '120', '127.0.0.1' -WorkingDirectory ${psQuote(workingDirectory)} -WindowStyle Hidden -PassThru`,
      `try { Start-Sleep -Milliseconds 500; ${script} } finally { Write-Host "hub running=$(-not $hub.HasExited)"; Stop-Process -Id $hub.Id -Force; $hub.WaitForExit() }`,
    ].join('; ');
  }

  function expectOldInstallIntact(l: Layout, installed: string): void {
    const files = existsSync(installed) ? readdirSync(installed).sort() : [];
    expect(files).toEqual(['mangostudio-runtime.exe', 'mangostudio.exe']);
    const scratch = readdirSync(l.rootLinux).filter((name) => /^\.(install|rollback)-/.test(name));
    expect(scratch, 'expected no scratch copy left in the root').toEqual([]);
  }

  /** Refuses the new copy, and the first `refusals` renames of the old one back. */
  function fakeRenameItemHoldingTheOldCopy(refusals: number): string {
    return `$global:renamesBack = 0; function Rename-Item {
      [CmdletBinding()] param([string]$LiteralPath, [string]$NewName)
      $leaf = Split-Path $LiteralPath -Leaf
      if ($leaf.StartsWith('.install-')) { throw 'fake Rename-Item refused the new copy' }
      if ($leaf.StartsWith('.rollback-')) {
        $global:renamesBack++
        if ($global:renamesBack -le ${refusals}) { throw 'fake Rename-Item found the old copy held' }
      }
      Microsoft.PowerShell.Management\\Rename-Item -LiteralPath $LiteralPath -NewName $NewName
    }`;
  }

  for (const powershell of POWERSHELLS) {
    test(`retries putting a briefly held old version back (${powershell})`, () => {
      const { installed, script, ...l } = reinstall();

      const result = runDotSourced(
        l.scriptPath,
        `${fakeRenameItemHoldingTheOldCopy(1)}; ${script}`,
        powershell
      );

      expect(result.stdout, result.stderr).toContain('install failed: cannot replace');
      expectOldInstallIntact(l, installed);
    }, 90000);

    test(`cleans up and unlocks when the old version cannot be put back (${powershell})`, () => {
      const { script, ...l } = reinstall();

      const result = runDotSourced(
        l.scriptPath,
        `${fakeRenameItemHoldingTheOldCopy(1000)}; ${script}; Exit-VersionLock (Enter-VersionLock ${psQuote(l.root)} '0.1.0' 0); Write-Host 'lock=released'`,
        powershell
      );

      const output = result.stdout.replace(/\s+/g, ' ');
      expect(output, result.stderr).toContain('cannot put the old version back');
      expect(output).toContain('lock=released');
      const scratch = readdirSync(l.rootLinux).filter((name) => name.startsWith('.install-'));
      expect(scratch, 'expected the unpacked copy removed').toEqual([]);
    }, 90000);

    test(`replaces the version of a running hub and keeps the locked copy aside (${powershell})`, () => {
      const { installed, script, ...l } = reinstall();

      const result = runDotSourced(l.scriptPath, withRunningHub(l, l.root, script), powershell);

      expect(result.stdout, result.stderr).not.toContain('install failed');
      expect(result.stdout).toContain('hub running=True');
      expect(readFileSync(join(installed, 'mangostudio.exe'), 'utf8')).toBe('new hub');
      expect(result.stdout).toContain('The replaced copy is still in use');

      const pruned = run(l.scriptPath, ['-Prune'], l.env, powershell);

      expect(pruned.exitCode, JSON.stringify(pruned)).toBe(0);
      expect(readdirSync(l.rootLinux).filter((name) => name.startsWith('.rollback-'))).toEqual([]);
    }, 90000);

    test(`installs again in the same window while the first replaced copy is locked (${powershell})`, () => {
      const { installed, script, ...l } = reinstall();

      const result = runDotSourced(
        l.scriptPath,
        withRunningHub(l, l.root, `${script}; ${script}`),
        powershell
      );

      expect(result.stdout).toContain('The replaced copy is still in use');
      expect(result.stdout, result.stderr).not.toContain('install failed');
      expect(result.stdout.match(/Installed MangoStudio 0\.1\.0/g)).toHaveLength(2);
      expect(readFileSync(join(installed, 'mangostudio.exe'), 'utf8')).toBe('new hub');
    }, 90000);

    test(`leaves the install as it was when Windows refuses to move it (${powershell})`, () => {
      const { installed, script, ...l } = reinstall();

      // A process whose working directory is the version directory pins that directory.
      const result = runDotSourced(
        l.scriptPath,
        withRunningHub(l, `${l.root}\\0.1.0`, script),
        powershell
      );

      expect(result.stdout).toContain('hub running=True');
      expectOldInstallIntact(l, installed);
      expect(result.stdout, result.stderr).toContain('install failed: cannot replace');
    }, 90000);

    test(`an upgrade prunes, but keeps the version of a running hub and its runtime (${powershell})`, () => {
      const { installed, script: _script, ...l } = reinstall();
      const upgrade = (version: string): string => {
        const name = `mangostudio-${version}-windows-x64.zip`;
        const archive = buildZipMember(
          join(l.linuxDir, 'stage', 'mangostudio.exe'),
          join(l.linuxDir, name)
        );
        return `Complete-Install ${psQuote(l.root)} ${psQuote(l.bin)} 'upgrade' ${psQuote(archive)} '${version}' 'local-archive' ''`;
      };

      const running = runDotSourced(
        l.scriptPath,
        [
          FAKE_SMOKE_CHECK,
          FAKE_ADD_USER_PATH,
          `Set-CurrentJunction ${psQuote(l.root)} '0.1.0'`,
          // Through the junction, the way a restart starts the hub.
          withRunningHub(l, l.root, `${upgrade('0.2.0')}; ${upgrade('0.3.0')}`, 'current'),
        ].join('; '),
        powershell
      );

      expect(running.exitCode, JSON.stringify(running)).toBe(0);
      expect(running.stdout).toContain('Kept 0.1.0, which is in use');
      const kept = readdirSync(l.rootLinux).filter((name) => /^\d/.test(name));
      expect(kept.sort()).toEqual(['0.1.0', '0.2.0', '0.3.0']);
      expect(readdirSync(installed).sort()).toEqual(['mangostudio-runtime.exe', 'mangostudio.exe']);
      expect(originRecord(l.rootLinux).prunePending).toEqual(['0.1.0']);

      const restarted = runDotSourced(
        l.scriptPath,
        [FAKE_SMOKE_CHECK, FAKE_ADD_USER_PATH, upgrade('0.4.0')].join('; '),
        powershell
      );

      expect(restarted.exitCode, JSON.stringify(restarted)).toBe(0);
      const left = readdirSync(l.rootLinux).filter((name) => /^\d/.test(name));
      expect(left.sort()).toEqual(['0.3.0', '0.4.0']);
      expect(originRecord(l.rootLinux)).not.toHaveProperty('prunePending');
    }, 120000);

    test(`-Prune keeps a version whose hub runs from the copy a repair set aside (${powershell})`, () => {
      const { installed, script, ...l } = reinstall();
      for (const version of ['0.2.0', '0.3.0']) addVersion(l, version);
      const cmd = readCmd(l.binLinux);

      const result = runDotSourced(
        l.scriptPath,
        withRunningHub(
          l,
          l.root,
          [
            script,
            `Save-OriginRecord -InstallRoot ${psQuote(l.root)} -OriginKind 'upgrade' -NewVersion '0.3.0' -OldVersion '0.2.0' -SourceKind '' -SourceSha '' -BinDir ${psQuote(l.bin)}`,
            `Write-Shim ${psQuote(l.root)} '0.3.0' ${psQuote(l.bin)} | Out-Null`,
            `Invoke-Prune ${psQuote(l.root)} ${psQuote(l.bin)}`,
          ].join('; ')
        ),
        powershell
      );

      expect(result.stdout, result.stderr).toContain('Kept 0.1.0, which is in use');
      expect(existsSync(join(installed, 'mangostudio.exe'))).toBe(true);
      expect(readCmd(l.binLinux)).not.toBe(cmd);
      // The locked copy itself must not end the prune either.
      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(result.stdout).toContain('Could not remove .rollback-0.1.0-');
    }, 90000);

    test(`a failing prune does not fail the upgrade (${powershell})`, () => {
      const { script, ...l } = reinstall();

      const result = runDotSourced(
        l.scriptPath,
        `function Invoke-Prune { throw 'the disk is gone' }; ${script.replace("'installer'", "'upgrade'")}`,
        powershell
      );

      expect(result.exitCode, JSON.stringify(result)).toBe(0);
      expect(result.stdout).not.toContain('install failed');
      expect(result.stdout).toContain('the next upgrade tries again. the disk is gone');
      expect(result.stdout).toContain('Run: mangostudio serve');
      expect(originRecord(l.rootLinux).origin).toBe('upgrade');
    }, 60000);

    test(`the version stays locked until the record names it (${powershell})`, () => {
      const { script, ...l } = reinstall();

      const result = runDotSourced(
        l.scriptPath,
        `function Save-OriginRecord { param($InstallRoot, $OriginKind, $NewVersion, $OldVersion, $SourceKind, $SourceSha, $BinDir) try { Exit-VersionLock (Enter-VersionLock $InstallRoot $NewVersion 0); Write-Host 'lock=free' } catch { Write-Host 'lock=held' } }; ${script}; Exit-VersionLock (Enter-VersionLock ${psQuote(l.root)} '0.1.0' 0); Write-Host 'lock=released'`,
        powershell
      );

      expect(result.stdout, result.stderr).toContain('lock=held');
      expect(result.stdout, result.stderr).toContain('lock=released');
    }, 60000);

    test(`-Prune keeps the staging directory of a live upgrade (${powershell})`, () => {
      const l = layout();
      craftInstalledState(l, '0.1.0');

      const result = runDotSourced(
        l.scriptPath,
        `New-Item -ItemType Directory "${l.root}\\.staging-0.2.0-$PID" | Out-Null; Invoke-Prune ${psQuote(l.root)} ${psQuote(l.bin)}; Write-Host "kept=$(Test-Path "${l.root}\\.staging-0.2.0-$PID")"`,
        powershell
      );

      expect(result.stdout, result.stderr).toContain('kept=True');
    }, 60000);

    test(`waits for a new copy that something holds only briefly (${powershell})`, () => {
      const { installed, script, ...l } = reinstall();

      const result = runDotSourced(
        l.scriptPath,
        [
          FAKE_RENAME_ITEM_REFUSING_THE_NEW_COPY,
          // The first wait is where a virus scan of the new copy ends.
          "function Start-Sleep { Write-Host 'waited'; Remove-Item function:script:Rename-Item, function:Rename-Item -ErrorAction SilentlyContinue }",
          script,
        ].join('; '),
        powershell
      );

      expect(result.stdout, result.stderr).toContain('waited');
      expect(result.stdout, result.stderr).not.toContain('install failed');
      expect(readFileSync(join(installed, 'mangostudio.exe'), 'utf8')).toBe('new hub');
    }, 90000);

    test(`puts the old version back when the new one cannot move in (${powershell})`, () => {
      const { installed, script, ...l } = reinstall();

      const result = runDotSourced(
        l.scriptPath,
        `${FAKE_RENAME_ITEM_REFUSING_THE_NEW_COPY}; ${script}`,
        powershell
      );

      expect(result.stdout, result.stderr).toContain('refused the new copy');
      expectOldInstallIntact(l, installed);
    }, 90000);
  }
});

// The Cargo launcher serializes installs of one version on an exclusive lock on
// `<install root>\.launcher-<version>.lock`; install.ps1 takes it around the version directory
// swap and a prune's removal. The holder below is a launcher stand-in that shares nothing with
// install.ps1 but the lock file: its own FileStream.Lock over the largest range, which overlaps
// the launcher's whole-file LockFileEx.
describe('install.ps1 version lock', () => {
  /** Hold the lock of `version` in the Windows `root` for `seconds`, or until released. */
  async function holdLauncherLock(root: string, version: string, seconds: number) {
    const lockPath = `${root}\\.launcher-${version}.lock`;
    const holder = Bun.spawn({
      cmd: [
        POWERSHELL as string,
        '-NoProfile',
        '-Command',
        `$ErrorActionPreference = 'Stop'; $fs = New-Object System.IO.FileStream(${psQuote(lockPath)}, 'OpenOrCreate', 'ReadWrite', 'ReadWrite'); $fs.Lock(0, [long]::MaxValue); [Console]::Out.WriteLine('locked'); [Console]::Out.Flush(); Start-Sleep -Seconds ${seconds}`,
      ],
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const { value } = await holder.stdout.getReader().read();
    const announced = new TextDecoder().decode(value);
    if (!announced.includes('locked')) {
      holder.kill();
      throw new Error(
        `lock holder for ${lockPath} | expected: locked | received: ${JSON.stringify(announced)} ${await new Response(holder.stderr).text()}`
      );
    }
    return {
      async release() {
        holder.kill();
        await holder.exited;
      },
    };
  }

  // The same rule as install.sh: digits (at most 9) with an optional fraction of at most 3
  // digits are kept, anything else warns and falls back to 3600. Each answer is
  // "<value>=<seconds>/<warned>".
  test.skipIf(!POWERSHELL)(
    'Get-InstallLockTimeoutSeconds keeps plain digits and warns about anything else',
    () => {
      const l = layout();
      const values = [
        '0',
        '7',
        '123456789',
        '0.5',
        '1.25',
        '0.001',
        '10s',
        '-1',
        '+5',
        ' 5',
        '.5',
        '1.',
        '1.5.2',
        '1.2345',
        '1234567890',
      ];
      const script = values
        .map(
          (value) =>
            `$env:MANGOSTUDIO_INSTALL_LOCK_TIMEOUT = ${psQuote(value)}; ` +
            `$out = @(Get-InstallLockTimeoutSeconds 3>&1); ` +
            `Write-Output ('[' + ${psQuote(value)} + ']=' + $out[-1] + '/' + ($out.Count -gt 1))`
        )
        .join('; ');

      const result = runDotSourced(l.scriptPath, script);

      const lines = result.stdout.replace(/\r/g, '').split('\n');
      const expected = [
        '[0]=0/False',
        '[7]=7/False',
        '[123456789]=123456789/False',
        '[0.5]=0.5/False',
        '[1.25]=1.25/False',
        '[0.001]=0.001/False',
        '[10s]=3600/True',
        '[-1]=3600/True',
        '[+5]=3600/True',
        '[ 5]=3600/True',
        '[.5]=3600/True',
        '[1.]=3600/True',
        '[1.5.2]=3600/True',
        '[1.2345]=3600/True',
        '[1234567890]=3600/True',
      ];
      expect(
        lines.filter((line) => line.startsWith('[')),
        `expected the timeout rule of install.sh | received: ${JSON.stringify(result)}`
      ).toEqual(expected);
    },
    60000
  );

  test.skipIf(!POWERSHELL)(
    'Enter-VersionLock holds the lock until Exit-VersionLock and then gives up at the timeout',
    () => {
      const l = layout();
      mkdirSync(l.rootLinux, { recursive: true });

      const result = runDotSourced(
        l.scriptPath,
        `$env:MANGOSTUDIO_INSTALL_LOCK_TIMEOUT = '0.3'; ` +
          `$first = Enter-VersionLock ${psQuote(l.root)} '0.1.0'; ` +
          `Write-Output ('first=' + ($null -ne $first)); ` +
          `try { Enter-VersionLock ${psQuote(l.root)} '0.1.0' | Out-Null; Write-Output 'second=taken' } catch { Write-Output ('second=' + $_.Exception.Message) }; ` +
          `Exit-VersionLock $first; ` +
          `$third = Enter-VersionLock ${psQuote(l.root)} '0.1.0'; ` +
          `Write-Output ('third=' + ($null -ne $third)); Exit-VersionLock $third`
      );

      const lines = result.stdout.replace(/\r/g, '').split('\n');
      expect(lines, JSON.stringify(result)).toContain('first=True');
      expect(
        lines.find((line) => line.startsWith('second=')),
        `expected the second holder to give up at the timeout, naming the lock file | received: ${JSON.stringify(lines)}`
      ).toContain(`${l.root}\\.launcher-0.1.0.lock`);
      expect(lines, JSON.stringify(result)).toContain('third=True');
    },
    60000
  );

  test.skipIf(!POWERSHELL)(
    '-Prune leaves a version whose lock is held, and removes it once the lock is free',
    async () => {
      const l = layout();
      craftInstalledState(l, '0.2.0', { previousVersion: '0.1.0' });
      mkdirSync(join(l.rootLinux, '0.1.0'), { recursive: true });
      addVersion(l, '0.0.9');
      const lock = await holdLauncherLock(l.root, '0.0.9', 120);
      try {
        const held = run(l.scriptPath, ['-Prune'], {
          ...l.env,
          MANGOSTUDIO_INSTALL_LOCK_TIMEOUT: '0.3',
        });

        expect(held.exitCode, JSON.stringify(held)).toBe(0);
        expect(held.stdout).toContain('Could not remove 0.0.9');
        expect(existsSync(join(l.rootLinux, '0.0.9'))).toBe(true);
      } finally {
        await lock.release();
      }

      const free = run(l.scriptPath, ['-Prune'], l.env);

      expect(free.exitCode, JSON.stringify(free)).toBe(0);
      expect(existsSync(join(l.rootLinux, '0.0.9'))).toBe(false);
    },
    120000
  );

  test.skipIf(!POWERSHELL)(
    '-Prune waits for a held lock and removes the version once the holder is done',
    async () => {
      const l = layout();
      craftInstalledState(l, '0.2.0', { previousVersion: '0.1.0' });
      mkdirSync(join(l.rootLinux, '0.1.0'), { recursive: true });
      addVersion(l, '0.0.9');
      const lock = await holdLauncherLock(l.root, '0.0.9', 3);
      try {
        const result = run(l.scriptPath, ['-Prune'], l.env);

        expect(result.exitCode, JSON.stringify(result)).toBe(0);
        expect(result.stdout).toContain('Waiting for another installer');
        expect(result.stdout).toContain('Removed 0.0.9');
        expect(existsSync(join(l.rootLinux, '0.0.9'))).toBe(false);
      } finally {
        await lock.release();
      }
    },
    120000
  );

  test.skipIf(!POWERSHELL || !WINDOWS_BINARY)(
    'an install that outwaits the lock timeout fails naming the lock, keeps the tree and leaves no scratch',
    async () => {
      const goodVersion = discoverRealVersion();
      const l = layout();
      const archive = buildReleaseZip(l.linuxDir, `mangostudio-${goodVersion}-windows-x64.zip`);
      const first = run(l.scriptPath, ['-Local', archive], l.env);
      expect(first.exitCode, JSON.stringify(first)).toBe(0);
      const marker = join(l.rootLinux, goodVersion, 'old-install-marker');
      writeFileSync(marker, 'laid down by the first install');
      const lock = await holdLauncherLock(l.root, goodVersion, 120);
      try {
        const result = run(l.scriptPath, ['-Local', archive], {
          ...l.env,
          MANGOSTUDIO_INSTALL_LOCK_TIMEOUT: '0.3',
        });

        expect(result.exitCode, JSON.stringify(result)).not.toBe(0);
        // Windows PowerShell wraps stderr at the console width, so compare without whitespace.
        expect(result.stderr.replace(/\s+/g, '')).toContain(`.launcher-${goodVersion}.lock`);
        expect(existsSync(marker), `expected ${marker} untouched`).toBe(true);
        expect(readdirSync(l.rootLinux).filter((entry) => entry.startsWith('.install-'))).toEqual(
          []
        );
      } finally {
        await lock.release();
      }
    },
    180000
  );
});

describe('install.ps1 -Use', () => {
  // The named fake of the version probe runs a prune, standing in for one that starts while the
  // hub is slow to answer. Add-UserPath is faked so the case leaves the real PATH alone.
  for (const powershell of POWERSHELLS) {
    test(`a prune during the version probe keeps the version -Use is switching to (${powershell})`, () => {
      const l = layout();
      craftInstalledState(l, '0.3.0', { previousVersion: '0.2.0' });
      addVersion(l, '0.2.0');
      addVersion(l, '0.1.0');
      const [root, bin] = [psQuote(l.root), psQuote(l.bin)];

      const result = runDotSourced(
        l.scriptPath,
        [
          'function Add-UserPath([string]$BinDir) { return $false }',
          `function Test-SmokeOrFail([string]$Dir, [string]$Expected, [bool]$RemoveOnFailure) { Invoke-Prune ${root} ${bin} 0.3 }`,
          `Invoke-Use ${root} ${bin} 'installer' '0.1.0'`,
          `Exit-VersionLock (Enter-VersionLock ${root} '0.1.0' 0); Write-Host 'lock=released'`,
        ].join('; '),
        powershell
      );

      expect(result.stdout, result.stderr).toContain('Could not remove 0.1.0');
      expect(existsSync(join(l.rootLinux, '0.1.0', 'mangostudio.exe')), result.stdout).toBe(true);
      expect(result.stdout, result.stderr).toContain('lock=released');
      expect(originRecord(l.rootLinux).version).toBe('0.1.0');
    }, 60000);
  }
});

// Without these a server that stops answering holds the installer for good.
describe('install.ps1 network limits', () => {
  for (const powershell of POWERSHELLS) {
    test(`downloads and API requests give up on a server that stops answering (${powershell})`, () => {
      const l = layout();
      // Named fakes of both cmdlets, with the real one's timeout parameters.
      const fake = (name: string) =>
        `function ${name} { param($Uri, $OutFile, [switch]$UseBasicParsing, $Headers, $TimeoutSec, $OperationTimeoutSeconds) Write-Host "${name} connect=$TimeoutSec stall=$OperationTimeoutSeconds" }`;

      const result = runDotSourced(
        l.scriptPath,
        [
          fake('Invoke-WebRequest'),
          fake('Invoke-RestMethod'),
          "Save-Url 'https://example.invalid/asset' 'unused'",
          "Invoke-GitHubApi 'https://example.invalid/api' ''",
        ].join('; '),
        powershell
      );

      expect(result.stdout.replace(/\r/g, '').trim().split('\n'), result.stderr).toEqual([
        'Invoke-WebRequest connect=60 stall=60',
        'Invoke-RestMethod connect=60 stall=60',
      ]);
    }, 30000);
  }
});
