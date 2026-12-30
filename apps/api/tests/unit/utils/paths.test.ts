import { describe, expect, it } from 'bun:test';
import { posix, win32 } from 'node:path';

import { isInside, resolveContainedPath } from '../../../src/utils/paths';

describe('isInside', () => {
  it.each([
    ['/srv/data', true],
    ['/srv/data/..old/b', true],
    ['/srv', false],
    ['/srv/data-other', false],
  ])('POSIX: %j under /srv/data is %j', (child, expected) => {
    expect(isInside('/srv/data', child, posix)).toBe(expected);
  });

  it('counts another Windows drive as outside', () => {
    expect(isInside('C:\\data', 'D:\\data\\a', win32)).toBe(false);
  });
});

describe('resolveContainedPath', () => {
  it.each([
    ['notes.md', '/skills/pdf/notes.md'],
    ['scripts/../notes.md', '/skills/pdf/notes.md'],
    ['..notes.md', '/skills/pdf/..notes.md'],
    ['/skills/pdf/notes.md', '/skills/pdf/notes.md'],
    ['', null],
    ['..', null],
    ['../pdf-other/notes.md', null],
    ['/etc/passwd', null],
  ])('POSIX: %j', (requested, expected) => {
    expect(resolveContainedPath('/skills/pdf', requested, posix)).toBe(expected);
  });

  // Regression: the way to another drive has no `..`, so a skill could read `D:\work\.env`.
  it.each([
    ['scripts/fix.ps1', 'C:\\skills\\pdf\\scripts\\fix.ps1'],
    ['c:\\SKILLS\\pdf\\notes.md', 'c:\\SKILLS\\pdf\\notes.md'],
    ['..\\other\\notes.md', null],
    ['C:\\Users\\me\\.ssh\\id_rsa', null],
    ['D:\\work\\.env', null],
    ['D:.env', null],
    ['\\\\nas\\share\\secret.txt', null],
  ])('Windows: %j', (requested, expected) => {
    expect(resolveContainedPath('C:\\skills\\pdf', requested, win32)).toBe(expected);
  });
});
