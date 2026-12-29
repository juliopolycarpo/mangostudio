import { describe, expect, it } from 'bun:test';
import { posix, win32 } from 'node:path';

import { resolveContainedPath } from '../../../src/utils/paths';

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
