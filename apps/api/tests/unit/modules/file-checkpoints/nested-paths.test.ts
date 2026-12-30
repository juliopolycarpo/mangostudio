import { describe, expect, it } from 'bun:test';

import {
  pathWithAbove,
  separatorOf,
} from '../../../../src/modules/file-checkpoints/domain/nested-paths';

describe('nested paths', () => {
  it.each([
    ['/work/a/b', '/', ['', '/work', '/work/a', '/work/a/b']],
    ['C:\\work\\a', '\\', ['C:', 'C:\\work', 'C:\\work\\a']],
    ['/odd\\name/a', '/', ['', '/odd\\name', '/odd\\name/a']],
  ] as const)('reads the separator of %s from the path itself', (path, separator, expected) => {
    expect(separatorOf(path)).toBe(separator);
    expect(pathWithAbove(path)).toEqual([...expected]);
  });
});
