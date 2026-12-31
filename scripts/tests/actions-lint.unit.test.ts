import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  assertSafeArchiveEntries,
  type BootstrapIo,
  bootstrapIo,
  ensureTool,
  installTool,
} from '../lib/actions-lint/bootstrap';
import {
  ALL_TOOL_NAMES,
  type PlatformKey,
  resolvePlatformKey,
  TOOL_MANIFEST,
  toolAssetUrl,
  type ToolManifestEntry,
} from '../lib/actions-lint/manifest';
import {
  type ActionsLintDeps,
  createActionlintCommand,
  createActionsLintTasks,
  createShellcheckCommand,
  createZizmorCommand,
  touchesActionsLintSurface,
} from '../lib/actions-lint/run';
import { handBuiltZip } from './support/hand-built-zip';
import { readText } from './support/read-text';
import { useScratchDirs } from './support/scratch-dirs';

const FAKE_ARCHIVE = new TextEncoder().encode('fake-archive-bytes');
const FAKE_SHA256 = createHash('sha256').update(FAKE_ARCHIVE).digest('hex');

const makeScratchDir = useScratchDirs();

function fakeEntry(overrides?: Partial<ToolManifestEntry>): ToolManifestEntry {
  const asset = { assetName: 'fake-tool-1.0.0.tar.gz', sha256: FAKE_SHA256 };
  return {
    name: 'actionlint',
    version: '1.0.0',
    baseUrl: 'https://example.invalid/releases/v1.0.0',
    binaryPath: 'fake-tool',
    assets: {
      'linux-x64': asset,
      'linux-arm64': asset,
      'darwin-x64': asset,
      'darwin-arm64': asset,
      'win32-x64': {
        assetName: 'fake-tool-1.0.0.zip',
        sha256: FAKE_SHA256,
        binaryPath: 'fake-tool.exe',
      },
    },
    ...overrides,
  };
}

class FakeBootstrapIo implements BootstrapIo {
  readonly downloads: string[] = [];
  readonly operations: string[] = [];
  bytes: Uint8Array = FAKE_ARCHIVE;
  entries = ['fake-tool'];
  binaryPath = 'fake-tool';
  binaryContent = '#!/bin/sh\n';
  downloadError: Error | null = null;

  download(url: string): Promise<Uint8Array> {
    this.downloads.push(url);
    if (this.downloadError) return Promise.reject(this.downloadError);
    return Promise.resolve(this.bytes);
  }

  listArchiveEntries(): Promise<string[]> {
    this.operations.push('list');
    return Promise.resolve(this.entries);
  }

  extractArchive(_archivePath: string, destDir: string): Promise<void> {
    this.operations.push('extract');
    const path = join(destDir, this.binaryPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, this.binaryContent);
    return Promise.resolve();
  }
}

function tempCacheDir(): string {
  return makeScratchDir('actions-lint-test-');
}

/** A Windows asset served from `bytes`: the real ZIP reader over an entry that pins them. */
function zipDownload(bytes: Uint8Array): { entry: ToolManifestEntry; io: BootstrapIo } {
  const entry = fakeEntry();
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const download = new FakeBootstrapIo();
  download.bytes = bytes;
  return {
    entry: {
      ...entry,
      assets: { ...entry.assets, 'win32-x64': { ...entry.assets['win32-x64'], sha256 } },
    },
    io: { ...bootstrapIo, download: download.download.bind(download) },
  };
}

describe('actions-lint manifest', () => {
  test('pins a verified https release asset for every tool and platform', () => {
    for (const name of ALL_TOOL_NAMES) {
      const entry = TOOL_MANIFEST[name];
      expect(entry.name).toBe(name);
      expect(entry.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(entry.baseUrl).toMatch(
        new RegExp(`^https://github\\.com/[\\w.-]+/[\\w.-]+/releases/download/v${entry.version}$`)
      );
      for (const [platform, asset] of Object.entries(entry.assets)) {
        expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(asset.assetName).not.toContain('/');
        expect(toolAssetUrl(entry, platform as PlatformKey)).toBe(
          `${entry.baseUrl}/${asset.assetName}`
        );
        expect(asset.assetName).toEndWith(platform === 'win32-x64' ? '.zip' : '.tar.gz');
        if (platform === 'win32-x64') expect(asset.binaryPath).toBe(`${name}.exe`);
      }
    }
  });

  test('maps supported platforms and fails actionably on unsupported ones', () => {
    expect(resolvePlatformKey('linux', 'x64')).toBe('linux-x64');
    expect(resolvePlatformKey('darwin', 'arm64')).toBe('darwin-arm64');
    expect(resolvePlatformKey('win32', 'x64')).toBe('win32-x64');
    expect(() => resolvePlatformKey('win32', 'arm64')).toThrow(
      /no pinned binaries for win32\/arm64.*manifest\.ts.*Windows x64/s
    );
  });
});

describe('actions-lint bootstrap', () => {
  test('installs a checksum-verified binary into the cache', async () => {
    const cacheDir = tempCacheDir();
    const io = new FakeBootstrapIo();

    const binary = await installTool(fakeEntry(), 'linux-x64', cacheDir, io);

    expect(binary).toBe(join(cacheDir, 'actionlint', '1.0.0', 'linux-x64', 'fake-tool'));
    expect(await Bun.file(binary).exists()).toBe(true);
    expect(io.downloads).toEqual([
      'https://example.invalid/releases/v1.0.0/fake-tool-1.0.0.tar.gz',
    ]);
    expect(io.operations).toEqual(['list', 'extract']);
  });

  test('installs the Windows ZIP executable using the asset member override', async () => {
    const cacheDir = tempCacheDir();
    const { entry, io } = zipDownload(
      handBuiltZip([{ name: 'fake-tool.exe', content: 'Windows binary', method: 8 }])
    );

    const binary = await installTool(entry, 'win32-x64', cacheDir, io);

    expect(binary).toBe(join(cacheDir, 'actionlint', '1.0.0', 'win32-x64', 'fake-tool.exe'));
    expect(await Bun.file(binary).text()).toBe('Windows binary');
  });

  test('keeps same-version binaries from different platforms in separate caches', async () => {
    const cacheDir = tempCacheDir();
    const linux = new FakeBootstrapIo();
    linux.binaryContent = 'Linux binary';
    const darwin = new FakeBootstrapIo();
    darwin.binaryContent = 'macOS binary';

    const linuxBinary = await installTool(fakeEntry(), 'linux-x64', cacheDir, linux);
    const darwinBinary = await installTool(fakeEntry(), 'darwin-x64', cacheDir, darwin);

    expect(await Bun.file(linuxBinary).text()).toBe('Linux binary');
    expect(await Bun.file(darwinBinary).text()).toBe('macOS binary');
    expect(linux.downloads).toHaveLength(1);
    expect(darwin.downloads).toHaveLength(1);
  });

  test('does not share an in-flight bootstrap between Windows and Linux', async () => {
    const cacheDir = tempCacheDir();
    const entry = TOOL_MANIFEST.actionlint;
    const linuxBinary = join(cacheDir, 'actionlint', entry.version, 'linux-x64', 'actionlint');
    const windowsBinary = join(
      cacheDir,
      'actionlint',
      entry.version,
      'win32-x64',
      'actionlint.exe'
    );
    for (const binary of [linuxBinary, windowsBinary]) {
      mkdirSync(dirname(binary), { recursive: true });
      writeFileSync(binary, 'cached');
    }
    const io = new FakeBootstrapIo();
    io.downloadError = new Error('network must not be touched on a cache hit');

    const binaries = await Promise.all([
      ensureTool('actionlint', { cacheDir, platform: 'linux', arch: 'x64', io }),
      ensureTool('actionlint', { cacheDir, platform: 'win32', arch: 'x64', io }),
    ]);

    expect(binaries).toEqual([linuxBinary, windowsBinary]);
    expect(io.downloads).toEqual([]);
  });

  test('returns the cached binary offline without downloading', async () => {
    const cacheDir = tempCacheDir();
    const cached = join(cacheDir, 'actionlint', '1.0.0', 'linux-x64', 'fake-tool');
    mkdirSync(dirname(cached), { recursive: true });
    writeFileSync(cached, '#!/bin/sh\n');
    const io = new FakeBootstrapIo();
    io.downloadError = new Error('network must not be touched on a cache hit');

    expect(await installTool(fakeEntry(), 'linux-x64', cacheDir, io)).toBe(cached);
  });

  test('a failed download names the tool, version, URL and the need for network', async () => {
    const cacheDir = tempCacheDir();
    const io = new FakeBootstrapIo();
    io.downloadError = new Error('getaddrinfo EAI_AGAIN github.com');

    await expect(installTool(fakeEntry(), 'linux-x64', cacheDir, io)).rejects.toThrow(
      'Cannot download actionlint 1.0.0 from https://example.invalid/releases/v1.0.0/fake-tool-1.0.0.tar.gz: ' +
        'getaddrinfo EAI_AGAIN github.com. `bun run check` needs network access once per checkout ' +
        `to fetch its pinned workflow lint tools into ${cacheDir}.`
    );
  });

  test('rejects a checksum mismatch and installs nothing', async () => {
    const cacheDir = tempCacheDir();
    const entry = fakeEntry();
    const io = new FakeBootstrapIo();
    io.bytes = new TextEncoder().encode('tampered-bytes');

    await expect(installTool(entry, 'linux-x64', cacheDir, io)).rejects.toThrow(
      /SHA-256 mismatch .*Refusing to install/s
    );
    expect(io.operations).toEqual([]);
    expect(
      await Bun.file(join(cacheDir, 'actionlint', '1.0.0', 'linux-x64', 'fake-tool')).exists()
    ).toBe(false);
  });

  test('reads gzipped tars through the default archive I/O', async () => {
    const cacheDir = tempCacheDir();
    const archivePath = join(cacheDir, 'fixture.tar.gz');
    await Bun.Archive.write(archivePath, { 'fake-tool': 'tar binary' }, { compress: 'gzip' });
    const destination = join(cacheDir, 'extracted');

    expect(await bootstrapIo.listArchiveEntries(archivePath)).toEqual(['fake-tool']);
    await bootstrapIo.extractArchive(archivePath, destination);

    expect(await Bun.file(join(destination, 'fake-tool')).text()).toBe('tar binary');
  });

  test('rejects archives with traversal or absolute entry paths', async () => {
    expect(() => assertSafeArchiveEntries(['ok/nested', 'plain'])).not.toThrow();
    for (const path of [
      '../evil',
      'nested/../../evil',
      'nested\\..\\evil',
      '/etc/passwd',
      'C:\\evil',
      'C:/evil',
      'C:evil',
      '\\evil',
      '\\\\server\\share\\evil',
      '',
      'nul\0byte',
    ]) {
      expect(() => assertSafeArchiveEntries([path])).toThrow(
        `unsafe entry path: ${path}. Expected a relative path`
      );
    }

    const cacheDir = tempCacheDir();
    const io = new FakeBootstrapIo();
    io.entries = ['../outside-cache'];
    await expect(installTool(fakeEntry(), 'linux-x64', cacheDir, io)).rejects.toThrow(
      /unsafe entry path/
    );
    expect(io.operations).toEqual(['list']);
  });

  test('names why an install could not be published', async () => {
    const cacheDir = tempCacheDir();
    const installDir = join(cacheDir, 'actionlint', '1.0.0', 'linux-x64');
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(installDir, 'leftover'), '');

    const failure: unknown = await installTool(
      fakeEntry(),
      'linux-x64',
      cacheDir,
      new FakeBootstrapIo()
    ).then(
      () => 'installed',
      (error: unknown) => error
    );

    expect(String(failure)).toContain(`Remove ${installDir} if it is an incomplete install.`);
    expect(String(failure)).toMatch(/ENOTEMPTY|EEXIST|EPERM/);
  });

  test('rejects unsafe ZIP members before extraction', async () => {
    const cacheDir = tempCacheDir();
    const { entry, io } = zipDownload(
      handBuiltZip([{ name: 'nested\\..\\outside-cache', content: 'x', method: 0 }])
    );

    await expect(installTool(entry, 'win32-x64', cacheDir, io)).rejects.toThrow(
      /unsafe entry path: nested\\\.\.\\outside-cache/
    );
    expect(await Bun.file(join(cacheDir, 'outside-cache')).exists()).toBe(false);
  });

  test('reports the expected Windows member when an archive omits its executable', async () => {
    const cacheDir = tempCacheDir();
    const io = new FakeBootstrapIo();

    await expect(installTool(fakeEntry(), 'win32-x64', cacheDir, io)).rejects.toThrow(
      'Archive fake-tool-1.0.0.zip did not contain expected binary fake-tool.exe'
    );
  });
});

describe('actions-lint tasks', () => {
  const bins: Record<string, string> = {
    actionlint: '/cache/actionlint',
    zizmor: '/cache/zizmor',
    shellcheck: '/cache/shellcheck',
  };

  function deps(overrides?: Partial<ActionsLintDeps>): ActionsLintDeps & {
    commands: string[][];
  } {
    const commands: string[][] = [];
    return {
      commands,
      ensure: (name) => Promise.resolve(bins[name]),
      run: (label, cmd) => {
        commands.push(cmd);
        return Promise.resolve({ label, exitCode: 0, duration: 0 });
      },
      listShellScripts: () => ['scripts/install/install.sh'],
      ...overrides,
    };
  }

  test('runs actionlint with the pinned ShellCheck, zizmor blocking, ShellCheck with -x', async () => {
    const testDeps = deps();
    const results = await Promise.all(createActionsLintTasks(testDeps).map((task) => task()));

    expect(results.map((r) => `${r.label}:${r.exitCode}`)).toEqual([
      'root:actionlint:0',
      'root:zizmor:0',
      'root:shellcheck:0',
    ]);
    // Tasks run concurrently, so command order is not deterministic.
    expect(testDeps.commands).toHaveLength(3);
    expect(testDeps.commands).toContainEqual(
      createActionlintCommand('/cache/actionlint', '/cache/shellcheck')
    );
    expect(testDeps.commands).toContainEqual(createZizmorCommand('/cache/zizmor'));
    expect(testDeps.commands).toContainEqual(
      createShellcheckCommand('/cache/shellcheck', ['scripts/install/install.sh'])
    );
    expect(createZizmorCommand('/cache/zizmor')).toContain('--no-online-audits');
    expect(createZizmorCommand('/cache/zizmor')).toContain('pedantic');
    expect(createZizmorCommand('/cache/zizmor')).toContain('high');
    // Scoped to the one directory GitHub executes; a bare `.` recurses into
    // nested workflow directories that this repository never runs.
    expect(createZizmorCommand('/cache/zizmor')).toContain('.github');
    expect(createZizmorCommand('/cache/zizmor')).not.toContain('.');
    expect(createShellcheckCommand('/cache/shellcheck', ['a.sh'])).toContain(
      '--source-path=SCRIPTDIR'
    );
  });

  test('propagates a non-zero linter exit code unchanged', async () => {
    const failing = deps({
      run: (label) => Promise.resolve({ label, exitCode: 2, duration: 0 }),
    });
    const results = await Promise.all(createActionsLintTasks(failing).map((task) => task()));
    expect(results.every((r) => r.exitCode === 2)).toBe(true);
  });

  test('reports a bootstrap failure as a failing task instead of throwing', async () => {
    const broken = deps({
      ensure: () => Promise.reject(new Error('unsupported platform')),
    });
    const results = await Promise.all(createActionsLintTasks(broken).map((task) => task()));
    expect(results.map((r) => r.exitCode)).toEqual([1, 1, 1]);
    expect(results.map((r) => r.unavailableReason)).toEqual([
      'unsupported platform',
      'unsupported platform',
      'unsupported platform',
    ]);
  });

  test('skips the ShellCheck task cleanly when no shell scripts are tracked', async () => {
    const noScripts = deps({ listShellScripts: () => [] });
    const [, , shellcheck] = createActionsLintTasks(noScripts);
    expect((await shellcheck()).exitCode).toBe(0);
    expect(noScripts.commands.filter((cmd) => cmd[0] === '/cache/shellcheck')).toEqual([]);
  });

  test('scoped check runs trigger on workflow, bootstrap, and shell changes only', () => {
    expect(touchesActionsLintSurface(['.github/workflows/ci.yml'])).toBe(true);
    expect(touchesActionsLintSurface(['.github/actions/setup-mango/action.yml'])).toBe(true);
    expect(touchesActionsLintSurface(['scripts/lib/actions-lint/manifest.ts'])).toBe(true);
    expect(touchesActionsLintSurface(['scripts/install/install.sh'])).toBe(true);
    expect(touchesActionsLintSurface(['apps/api/src/app.ts', 'README.md'])).toBe(false);
  });

  test('check.ts wires the workflow analysis lane into full and scoped runs', () => {
    const checkScript = readText('scripts/check.ts');
    expect(checkScript).toContain('createActionsLintTasks');
    expect(checkScript).toContain('touchesActionsLintSurface');
  });
});
