import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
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
import { dirname, join, resolve } from 'node:path';

import { resolvePathThroughExistingAncestor } from '../../../src/workspaces/path-containment';

let rootDir: string;
let outsideDir: string;

beforeEach(() => {
  // realpath up front: tmpdir() is a symlink on macOS, and the resolver
  // canonicalizes, so the expected paths need canonical roots.
  rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'contain-root-')));
  outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'contain-out-')));
  mkdirSync(join(rootDir, 'nested'));
  writeFileSync(join(rootDir, 'nested', 'file.txt'), 'hello');
});

afterEach(() => {
  rmSync(rootDir, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

describe('resolvePathThroughExistingAncestor', () => {
  it('applies parent steps through real directories', () => {
    expect(resolvePathThroughExistingAncestor(join(rootDir, 'nested', 'file.txt'))).toBe(
      join(rootDir, 'nested', 'file.txt')
    );
    expect(resolvePathThroughExistingAncestor(`${rootDir}/nested/../nested`)).toBe(
      join(rootDir, 'nested')
    );
    expect(resolvePathThroughExistingAncestor(`${rootDir}/nested/../../escape.txt`)).toBe(
      join(dirname(rootDir), 'escape.txt')
    );
  });

  it('follows a directory link to the place a new file would land', () => {
    const outerLink = join(rootDir, 'escape-link');
    symlinkSync(outsideDir, outerLink);
    expect(resolvePathThroughExistingAncestor(join(outerLink, 'any.txt'))).toBe(
      join(outsideDir, 'any.txt')
    );

    const innerLink = join(rootDir, 'inner-link');
    symlinkSync(join(rootDir, 'nested'), innerLink);
    expect(resolvePathThroughExistingAncestor(join(innerLink, 'file.txt'))).toBe(
      join(rootDir, 'nested', 'file.txt')
    );
  });

  it('follows a dangling link to the file a write through it would create', () => {
    // realpath reports a dangling link as ENOENT, but a write goes through it.
    const outerLink = join(rootDir, 'nested', 'dangling.txt');
    symlinkSync(join(outsideDir, 'planted.txt'), outerLink);
    expect(resolvePathThroughExistingAncestor(outerLink)).toBe(join(outsideDir, 'planted.txt'));

    const innerLink = join(rootDir, 'nested', 'pending.txt');
    symlinkSync(join(rootDir, 'nested', 'not-yet.txt'), innerLink);
    expect(resolvePathThroughExistingAncestor(innerLink)).toBe(
      join(rootDir, 'nested', 'not-yet.txt')
    );
  });

  it.skipIf(process.platform === 'win32')(
    'follows a directory link before applying a parent step in a path or relative link target',
    () => {
      mkdirSync(join(outsideDir, 'nested'));
      const target = join(outsideDir, 'secret.txt');
      writeFileSync(target, 'outside file');
      symlinkSync(join(outsideDir, 'nested'), join(rootDir, 'redirect'), 'dir');
      const link = join(rootDir, '.env');
      symlinkSync('redirect/../secret.txt', link);
      const candidate = `${rootDir}/redirect/../secret.txt`;
      expect(readFileSync(candidate, 'utf8')).toBe('outside file');
      expect(readFileSync(link, 'utf8')).toBe('outside file');

      expect(resolvePathThroughExistingAncestor(candidate)).toBe(target);
      expect(resolvePathThroughExistingAncestor(link)).toBe(target);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'rejects parent steps after a missing component, including within the missing suffix',
    () => {
      mkdirSync(join(outsideDir, 'nested'));
      symlinkSync(join(outsideDir, 'nested'), join(rootDir, 'redirect'), 'dir');
      const planned = `${rootDir}/missing/../redirect/../new/file.txt`;

      expect(() => resolvePathThroughExistingAncestor(planned)).toThrow('ENOENT');
      const partlyMissing = `${rootDir}/missing/child/../file.txt`;
      expect(() => resolvePathThroughExistingAncestor(partlyMissing)).toThrow('ENOENT');
    }
  );

  it.skipIf(process.platform === 'win32')(
    'reports ENOTDIR when a parent step attempts to traverse a regular file',
    () => {
      const candidate = `${rootDir}/nested/file.txt/../next.txt`;
      expect(() => resolvePathThroughExistingAncestor(candidate)).toThrow('ENOTDIR');
    }
  );

  it.skipIf(process.platform === 'win32')(
    'requires a directory at a trailing slash in raw paths and symlink targets',
    () => {
      const directory = join(rootDir, 'nested');
      const file = join(directory, 'file.txt');
      const missing = join(rootDir, 'missing');
      const link = join(rootDir, 'link');
      symlinkSync(`${file}/`, link);

      expect(() => resolvePathThroughExistingAncestor(`${file}/`)).toThrow('ENOTDIR');
      expect(() => resolvePathThroughExistingAncestor(link)).toThrow('ENOTDIR');
      expect(() => resolvePathThroughExistingAncestor(`${missing}/`)).toThrow('ENOENT');
      expect(() => resolvePathThroughExistingAncestor(`${missing}/.`)).toThrow('ENOENT');
      expect(resolvePathThroughExistingAncestor(`${directory}/`)).toBe(directory);

      const planned = join(rootDir, 'planned');
      symlinkSync('missing/', planned);
      expect(() => resolvePathThroughExistingAncestor(planned)).toThrow('ENOENT');
      expect(resolvePathThroughExistingAncestor(join(planned, 'file.txt'))).toBe(
        join(missing, 'file.txt')
      );
    }
  );

  it.skipIf(process.platform === 'win32')(
    'finds an existing directory behind a link and a parent step, not its lexical twin',
    () => {
      mkdirSync(join(rootDir, 'assets'));
      mkdirSync(join(outsideDir, 'assets'));
      mkdirSync(join(outsideDir, 'nested'));
      symlinkSync(join(outsideDir, 'nested'), join(rootDir, 'redirect'), 'dir');

      expect(resolvePathThroughExistingAncestor(`${rootDir}/redirect/../assets`)).toBe(
        join(outsideDir, 'assets')
      );
      expect(() => resolvePathThroughExistingAncestor(`${rootDir}/missing/../nested`)).toThrow(
        'ENOENT'
      );
    }
  );

  it('does not expand ~, so the result is the path the filesystem opens', () => {
    // Expanding here would name `$HOME/escape.txt` while the write landed in a
    // directory literally named `~`.
    expect(resolvePathThroughExistingAncestor('~/escape.txt')).toBe(resolve('~/escape.txt'));
  });

  it('keeps the name of a planned file that does not exist yet', () => {
    const planned = join(rootDir, 'nested', 'new-file.txt');
    expect(resolvePathThroughExistingAncestor(planned)).toBe(planned);
  });
});
