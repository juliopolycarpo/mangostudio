import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';

import { assertDirectory, assertFile, assertSafeToDelete, fileError } from '../lib/fs-assert';
import { useScratchDirs } from './support/scratch-dirs';

// Exercises the helpers against a real isolated temp directory (mocking the
// filesystem would test nothing) and cleans it up so no data leaks.
const makeScratchDir = useScratchDirs();
const makeTempDir = (): string => makeScratchDir('mango-fs-assert-');

describe('assertFile', () => {
  test('passes for an existing file', () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'present');
    writeFileSync(filePath, 'data');

    expect(() => assertFile(filePath, 'present file')).not.toThrow();
  });

  test('throws for a missing path', () => {
    const dir = makeTempDir();

    expect(() => assertFile(join(dir, 'absent'), 'present file')).toThrow(
      `Missing present file: ${join(dir, 'absent')}`
    );
  });

  test('throws when a directory is found where a file is expected', () => {
    const dir = makeTempDir();
    const nested = join(dir, 'nested');
    mkdirSync(nested);

    expect(() => assertFile(nested, 'present file')).toThrow(`Missing present file: ${nested}`);
  });
});

describe('assertDirectory', () => {
  test('passes for an existing directory', () => {
    const dir = makeTempDir();

    expect(() => assertDirectory(dir, 'present dir')).not.toThrow();
  });

  test('throws for a missing path', () => {
    const dir = makeTempDir();

    expect(() => assertDirectory(join(dir, 'absent'), 'present dir')).toThrow(
      `Missing present dir: ${join(dir, 'absent')}`
    );
  });

  test('throws when a file is found where a directory is expected', () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'file');
    writeFileSync(filePath, 'data');

    expect(() => assertDirectory(filePath, 'present dir')).toThrow(
      `Missing present dir: ${filePath}`
    );
  });
});

describe('fileError', () => {
  test('returns no errors for an existing file', () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'present');
    writeFileSync(filePath, 'data');

    expect(fileError(filePath, 'binary')).toEqual([]);
  });

  test('reports a missing path', () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'absent');

    expect(fileError(filePath, 'binary')).toEqual([`Missing binary: ${filePath}`]);
  });

  test('reports a directory found where a file is expected distinctly from missing', () => {
    const dir = makeTempDir();
    const nested = join(dir, 'nested');
    mkdirSync(nested);

    expect(fileError(nested, 'binary')).toEqual([`Expected binary to be a file: ${nested}`]);
  });
});

describe('assertSafeToDelete', () => {
  const filesystemRoot = parse(resolve('.')).root;
  const rootDir = join(filesystemRoot, 'repo');
  const dockerLabel = 'Docker context';
  const options = {
    rootDir,
    allowedOutsideRoots: [tmpdir()],
    label: dockerLabel,
  };

  test('accepts the default docker-ctx path inside the workspace', () => {
    expect(() => assertSafeToDelete(join(rootDir, 'docker-ctx'), options)).not.toThrow();
  });

  test('accepts an explicit temp-dir override', () => {
    expect(() =>
      assertSafeToDelete(join(tmpdir(), 'mangostudio-docker-ctx'), options)
    ).not.toThrow();
  });

  test('rejects the filesystem root', () => {
    expect(() => assertSafeToDelete(filesystemRoot, options)).toThrow(
      `Refusing to remove ${dockerLabel} outside the workspace: ${filesystemRoot}`
    );
  });

  test('rejects the workspace root itself', () => {
    expect(() => assertSafeToDelete(rootDir, options)).toThrow(
      `Refusing to remove ${dockerLabel} outside the workspace: ${rootDir}`
    );
  });

  test('rejects a parent of the workspace root', () => {
    const parent = join(filesystemRoot, 'repo-parent');
    expect(() => assertSafeToDelete(parent, { ...options, rootDir: join(parent, 'repo') })).toThrow(
      `Refusing to remove ${dockerLabel} outside the workspace: ${parent}`
    );
  });

  test('accepts a folder of the workspace whose name starts with two dots', () => {
    expect(() => assertSafeToDelete(join(rootDir, '..cache'), options)).not.toThrow();
  });

  test('rejects a path outside the workspace and temp directory', () => {
    const outside = join(filesystemRoot, 'etc', 'passwd');
    expect(() => assertSafeToDelete(outside, options)).toThrow(
      `Refusing to remove ${dockerLabel} outside the workspace: ${outside}`
    );
  });

  test('rejects short absolute paths that previously passed the length guard', () => {
    const shortPath = join(filesystemRoot, 'a', 'b');
    expect(() => assertSafeToDelete(shortPath, options)).toThrow(
      `Refusing to remove ${dockerLabel} outside the workspace: ${shortPath}`
    );
  });
});
