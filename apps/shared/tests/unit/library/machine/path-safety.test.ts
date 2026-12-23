import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assertExpectedResourceEntry,
  LibraryWriteError,
  resolveContainedResourcePath,
} from '../../../../src/library/machine/path-safety';

it.skipIf(process.platform === 'win32')(
  'resolves and writes beneath the same physical location after a symlink and parent step',
  () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'library-resource-root-')));
    try {
      const physical = join(dir, 'physical');
      const physicalAssets = join(physical, 'assets');
      mkdirSync(join(physical, 'nested'), { recursive: true });
      mkdirSync(physicalAssets);
      mkdirSync(join(dir, 'assets'));
      symlinkSync(join(physical, 'nested'), join(dir, 'redirect'), 'dir');
      const locationRoot = [dir, 'redirect', '..', 'assets'].join('/');
      const lexical = join(dir, 'assets', 'skill');
      writeFileSync(lexical, 'lexical sibling');

      const result = resolveContainedResourcePath(locationRoot, 'skill');
      expect(result).toEqual({
        logicalPath: [locationRoot, 'skill'].join('/'),
        resolvedRoot: physicalAssets,
        resolvedPath: join(physicalAssets, 'skill'),
      });
      writeFileSync(result.logicalPath, 'physical resource');
      expect(readFileSync(result.resolvedPath, 'utf8')).toBe('physical resource');
      expect(readFileSync(lexical, 'utf8')).toBe('lexical sibling');

      const outside = join(dir, 'outside');
      mkdirSync(outside);
      symlinkSync(outside, join(physicalAssets, 'escaping'), 'dir');
      expect(() => resolveContainedResourcePath(locationRoot, 'escaping')).toThrow(
        'resolves outside'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

it.skipIf(process.platform === 'win32').each(['raw', 'symlink'])(
  'resolves a missing directory root with a trailing slash through a %s path',
  (kind) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'library-resource-root-')));
    try {
      const resolvedRoot = join(dir, 'missing');
      const link = join(dir, 'linked');
      symlinkSync('missing/', link, 'dir');
      const locationRoot = kind === 'raw' ? `${resolvedRoot}/` : link;

      const result = resolveContainedResourcePath(locationRoot, 'skill');
      expect(result).toEqual({
        logicalPath: join(locationRoot, 'skill'),
        resolvedRoot,
        resolvedPath: join(resolvedRoot, 'skill'),
      });
      mkdirSync(result.resolvedRoot);
      writeFileSync(result.logicalPath, 'new resource');
      expect(readFileSync(result.resolvedPath, 'utf8')).toBe('new resource');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

it.skipIf(process.platform === 'win32')(
  'resolves a dangling resource symlink with a trailing slash when planning a directory',
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'library-resource-root-')));
    try {
      const logicalPath = join(root, 'gh');
      const resolvedPath = join(root, 'new-gh');
      symlinkSync('new-gh/', logicalPath, 'dir');

      expect(() => resolveContainedResourcePath(root, 'gh')).toThrow('ENOENT');
      const result = resolveContainedResourcePath(root, 'gh', 'directory');
      expect(result).toEqual({ logicalPath, resolvedRoot: root, resolvedPath });
      mkdirSync(result.resolvedPath);
      expect(realpathSync(result.logicalPath)).toBe(result.resolvedPath);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);

let tempDir: string;
let locationRoot: string;
let outsideDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'mango-library-path-'));
  locationRoot = join(tempDir, 'location');
  outsideDir = join(tempDir, 'outside');
  mkdirSync(locationRoot);
  mkdirSync(outsideDir);
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('library path containment', () => {
  it.each(['../../etc/passwd', '/etc/passwd', 'a/../../b', '.', 'stream:name'])(
    'rejects unsafe slug %s',
    (slug) => {
      expect(() => resolveContainedResourcePath(locationRoot, slug)).toThrow(LibraryWriteError);
      try {
        resolveContainedResourcePath(locationRoot, slug);
      } catch (error) {
        expect(error).toMatchObject({ reason: 'invalid-slug' });
      }
    }
  );

  it('accepts a destination beneath a symlinked location root', () => {
    const dotfilesRoot = join(tempDir, 'dotfiles', 'skills');
    const linkedRoot = join(tempDir, 'linked-skills');
    mkdirSync(dotfilesRoot, { recursive: true });
    symlinkSync(dotfilesRoot, linkedRoot);
    const resolvedRoot = realpathSync(dotfilesRoot);

    expect(resolveContainedResourcePath(linkedRoot, 'gh')).toMatchObject({
      logicalPath: join(linkedRoot, 'gh'),
      resolvedRoot,
      resolvedPath: join(resolvedRoot, 'gh'),
    });
  });

  it('rejects a destination symlink that escapes the location root', () => {
    symlinkSync(outsideDir, join(locationRoot, 'gh'));

    expect(() => resolveContainedResourcePath(locationRoot, 'gh')).toThrow(/resolves outside/);
  });
});

describe('library destination entry types', () => {
  it('accepts regular directories and absent destinations', () => {
    expect(() => assertExpectedResourceEntry(locationRoot, 'directory')).not.toThrow();
    expect(() =>
      assertExpectedResourceEntry(join(locationRoot, 'not-created'), 'directory')
    ).not.toThrow();
  });

  it('refuses a FIFO with a typed write error', () => {
    if (process.platform === 'win32') return;
    const fifoPath = join(locationRoot, 'events');
    const created = spawnSync('mkfifo', [fifoPath]);
    expect(created.status).toBe(0);

    expect(() => assertExpectedResourceEntry(fifoPath, 'file')).toThrow(LibraryWriteError);
    try {
      assertExpectedResourceEntry(fifoPath, 'file');
    } catch (error) {
      expect(error).toMatchObject({ reason: 'unexpected-entry-type' });
    }
  });

  it('refuses a regular file where a directory resource would land', () => {
    const filePath = join(locationRoot, 'gh');
    writeFileSync(filePath, 'not a directory');

    expect(() => assertExpectedResourceEntry(filePath, 'directory')).toThrow(
      /not a regular directory/
    );
  });
});
