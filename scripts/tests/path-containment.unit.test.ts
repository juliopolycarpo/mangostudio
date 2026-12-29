import { describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';

import { isInside } from '../lib/path-containment';

const parent = resolve('/repo');

describe('isInside', () => {
  test.each([
    ['the parent itself', parent],
    ['a file under it', join(parent, 'a', 'b')],
    ['a folder whose name starts with two dots', join(parent, '..old', 'b')],
  ])('counts %s as inside', (_name, child) => {
    expect(isInside(parent, child)).toBe(true);
  });

  test.each([
    ['the folder above', resolve(parent, '..')],
    ['a sibling', resolve(parent, '..', 'other')],
    ['a sibling whose name starts with the parent name', `${parent}-other`],
  ])('counts %s as outside', (_name, child) => {
    expect(isInside(parent, child)).toBe(false);
  });

  test.if(process.platform === 'win32')('counts another Windows drive as outside', () => {
    expect(isInside('C:\\repo', 'D:\\repo\\a')).toBe(false);
  });
});
