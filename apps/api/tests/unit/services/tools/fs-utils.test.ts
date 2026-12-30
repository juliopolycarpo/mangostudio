import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createTargetPaths,
  expandHome,
} from '../../../../src/services/runtime-client/target-paths';
import {
  createResultPathReporter,
  getRequiredPathArg,
  normalizePathList,
  normalizePathValidationSettings,
  normalizeStringList,
  PathAccessError,
  resolveAndValidatePath,
} from '../../../../src/services/tools/builtin/_fs-utils';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

const targetPaths = (pathStyle: 'posix' | 'win32', homeDir: string) =>
  createTargetPaths({
    platform: pathStyle === 'win32' ? 'win32' : 'linux',
    arch: 'x64',
    pathStyle,
    homeDir,
    shells: [],
    git: { available: false },
    features: {
      tools: true,
      git: true,
      probing: false,
      mcp: false,
      library: false,
      checkpoints: true,
    },
  });

const paths = targetPaths('posix', '/home/tester');
const windowsPaths = targetPaths('win32', 'C:\\Users\\tester');
// Cases built on `tmpdir()` need a target that shares the test host's path rules:
// under the POSIX target above, `C:\Users\...` is a relative path.
const hostPaths = targetPaths(process.platform === 'win32' ? 'win32' : 'posix', homedir());

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'fs-utils-test-'));
});

afterEach(() => {
  removeFixtureDirSync({ role: 'fs-utils', path: tempDir });
});

describe('normalizeStringList', () => {
  it('returns an empty array for undefined', () => {
    expect(normalizeStringList(undefined)).toEqual([]);
  });

  it('returns an empty array for null', () => {
    expect(normalizeStringList(null)).toEqual([]);
  });

  it('filters and trims string array items', () => {
    expect(normalizeStringList(['  a  ', 'b', '', '  '])).toEqual(['a', 'b']);
  });

  it('splits a string by newlines and trims', () => {
    expect(normalizeStringList('a\nb\n\n  c  ')).toEqual(['a', 'b', 'c']);
  });

  it('returns an empty array for a number', () => {
    expect(normalizeStringList(42)).toEqual([]);
  });
});

describe('normalizePathList', () => {
  it('maps legacy string arrays to enabled path entries', () => {
    expect(normalizePathList([' /tmp ', '', '/var'])).toEqual([
      { path: '/tmp', enabled: true },
      { path: '/var', enabled: true },
    ]);
  });

  it('keeps lenient filesystem-tool parsing for malformed path arrays', () => {
    expect(
      normalizePathList([{ path: ' /tmp ', enabled: true }, 42, { path: '', enabled: false }])
    ).toEqual([{ path: '/tmp', enabled: true }]);
  });
});

describe('normalizePathValidationSettings', () => {
  it('returns empty arrays by default', () => {
    const settings = normalizePathValidationSettings({});
    expect(settings.allowedPaths).toEqual([]);
    expect(settings.deniedPaths).toEqual([]);
  });

  it('normalizes path list parameters', () => {
    const settings = normalizePathValidationSettings({
      allowedPaths: [
        { path: '/home', enabled: true },
        { path: '/tmp', enabled: false },
      ],
      deniedPaths: [
        { path: '/etc', enabled: true },
        { path: '/root', enabled: true },
      ],
    });
    expect(settings.allowedPaths).toEqual([
      { path: '/home', enabled: true },
      { path: '/tmp', enabled: false },
    ]);
    expect(settings.deniedPaths).toEqual([
      { path: '/etc', enabled: true },
      { path: '/root', enabled: true },
    ]);
  });

  it('normalizes legacy string list parameters for backward compatibility', () => {
    const settings = normalizePathValidationSettings({
      allowedPaths: ['/home', '/tmp'],
      deniedPaths: '/etc\n/root',
    });
    expect(settings.allowedPaths).toEqual([
      { path: '/home', enabled: true },
      { path: '/tmp', enabled: true },
    ]);
    expect(settings.deniedPaths).toEqual([
      { path: '/etc', enabled: true },
      { path: '/root', enabled: true },
    ]);
  });
});

describe('getRequiredPathArg', () => {
  it('returns the trimmed path', () => {
    expect(getRequiredPathArg('  /tmp/file  ', 'path')).toBe('/tmp/file');
  });

  it('throws PathAccessError for an empty string', () => {
    expect(() => getRequiredPathArg('   ', 'path')).toThrow(PathAccessError);
  });

  it('throws PathAccessError naming the field for a non-string', () => {
    expect(() => getRequiredPathArg(42, 'path')).toThrow('Missing required path.');
  });
});

describe('expandHome', () => {
  it('expands ~ to the home directory the target reported', () => {
    expect(expandHome('~/test', paths)).toBe('/home/tester/test');
  });

  it('leaves absolute paths unchanged', () => {
    expect(expandHome('/usr/bin', paths)).toBe('/usr/bin');
  });

  it('leaves relative paths unchanged', () => {
    expect(expandHome('foo/bar', paths)).toBe('foo/bar');
  });

  it('expands bare ~ to home directory', () => {
    expect(expandHome('~', paths)).toBe('/home/tester');
  });

  it('expands ~ on a Windows target with its own separator', () => {
    expect(expandHome('~/test', windowsPaths)).toBe('C:\\Users\\tester\\test');
    expect(expandHome('~\\test', windowsPaths)).toBe('C:\\Users\\tester\\test');
  });

  it('leaves ~ alone when the target reports no home directory', () => {
    expect(expandHome('~/test', targetPaths('posix', ''))).toBe('~/test');
  });
});

describe('resolveAndValidatePath', () => {
  it('resolves and returns a valid path when no restrictions are set', () => {
    const resolved = resolveAndValidatePath(tempDir, {
      paths: hostPaths,
      settings: { allowedPaths: [], deniedPaths: [] },
    });
    expect(resolved).toBe(tempDir);
  });

  it('resolves a relative path from the chat workdir', () => {
    const resolved = resolveAndValidatePath('src/index.ts', {
      paths: hostPaths,
      settings: { allowedPaths: [], deniedPaths: [] },
      workdir: tempDir,
    });

    expect(resolved).toBe(join(tempDir, 'src/index.ts'));
  });

  it('uses the workdir policy root for relative paths when available', () => {
    const policyRoot = join(tempDir, 'policy-root');
    const resolved = resolveAndValidatePath('src/index.ts', {
      paths: hostPaths,
      settings: { allowedPaths: [], deniedPaths: [] },
      workdir: join(tempDir, 'context-workdir'),
      workdirPolicy: { root: policyRoot, restricted: false },
    });

    expect(resolved).toBe(join(policyRoot, 'src/index.ts'));
  });

  it('rejects a relative path when no chat workdir is available', () => {
    expect(() =>
      resolveAndValidatePath('src/index.ts', {
        paths,
        settings: { allowedPaths: [], deniedPaths: [] },
      })
    ).toThrow(
      'Relative path "src/index.ts" cannot be resolved: no working directory is bound to this chat. Pass an absolute path.'
    );
  });

  it('rejects a relative path when the workdir is not absolute on the target', () => {
    // A Windows workdir paired with a Linux target: `resolve` would answer with
    // the hub's own working directory rather than refusing.
    expect(() =>
      resolveAndValidatePath('src/index.ts', {
        paths,
        settings: { allowedPaths: [], deniedPaths: [] },
        workdirPolicy: { root: 'C:\\Users\\tester\\project', restricted: false },
      })
    ).toThrow(
      'the working directory "C:\\Users\\tester\\project" is not an absolute path on this environment'
    );
  });

  it('rejects a relative path that escapes a restricted workdir', () => {
    expect(() =>
      resolveAndValidatePath('../../etc/passwd', {
        paths: hostPaths,
        settings: { allowedPaths: [], deniedPaths: [] },
        workdirPolicy: { root: tempDir, restricted: true },
      })
    ).toThrow('outside the chat working directory');
  });

  it('allows paths inside an allowed directory', () => {
    const subDir = join(tempDir, 'sub');
    mkdirSync(subDir);
    const resolved = resolveAndValidatePath(subDir, {
      paths: hostPaths,
      settings: {
        allowedPaths: [{ path: tempDir, enabled: true }],
        deniedPaths: [],
      },
    });
    expect(resolved).toBe(subDir);
  });

  it('rejects paths outside the allowed list', () => {
    expect(() =>
      resolveAndValidatePath('/etc', {
        paths: hostPaths,
        settings: {
          allowedPaths: [{ path: tempDir, enabled: true }],
          deniedPaths: [],
        },
      })
    ).toThrow('is not in the allowed paths');
  });

  it('rejects denied paths', () => {
    expect(() =>
      resolveAndValidatePath('/etc/passwd', {
        paths,
        settings: {
          allowedPaths: [],
          deniedPaths: [{ path: '/etc/passwd', enabled: true }],
        },
      })
    ).toThrow(PathAccessError);
  });

  it('rejects paths inside a denied directory', () => {
    expect(() =>
      resolveAndValidatePath('/etc/ssh', {
        paths,
        settings: {
          allowedPaths: [],
          deniedPaths: [{ path: '/etc', enabled: true }],
        },
      })
    ).toThrow(PathAccessError);
  });

  it('allows paths when allowed list takes precedence over denied list', () => {
    const subDir = join(tempDir, 'nested');
    mkdirSync(subDir);
    const resolved = resolveAndValidatePath(subDir, {
      paths: hostPaths,
      settings: {
        allowedPaths: [{ path: tempDir, enabled: true }],
        deniedPaths: [{ path: '/unrelated', enabled: true }],
      },
    });
    expect(resolved).toBe(subDir);
  });

  it('rejects paths that match both allowed and denied (deny wins)', () => {
    const deniedSub = join(tempDir, 'secret');
    mkdirSync(deniedSub);
    expect(() =>
      resolveAndValidatePath(deniedSub, {
        paths: hostPaths,
        settings: {
          allowedPaths: [{ path: tempDir, enabled: true }],
          deniedPaths: [{ path: deniedSub, enabled: true }],
        },
      })
    ).toThrow('is in the denied paths');
  });

  it('expands ~ in settings paths against the target home', () => {
    expect(
      resolveAndValidatePath('~/notes', {
        paths,
        settings: {
          allowedPaths: [{ path: '~', enabled: true }],
          deniedPaths: [],
        },
      })
    ).toBe('/home/tester/notes');
  });

  it('ignores disabled allowed paths', () => {
    expect(() =>
      resolveAndValidatePath('/etc', {
        paths: hostPaths,
        settings: {
          allowedPaths: [
            { path: tempDir, enabled: true },
            { path: '/etc', enabled: false },
          ],
          deniedPaths: [],
        },
      })
    ).toThrow('is not in the allowed paths');
  });

  it('ignores disabled denied paths', () => {
    const subDir = join(tempDir, 'allowed');
    mkdirSync(subDir);
    const resolved = resolveAndValidatePath(subDir, {
      paths: hostPaths,
      settings: {
        allowedPaths: [],
        deniedPaths: [
          { path: tempDir, enabled: false },
          { path: '/other', enabled: true },
        ],
      },
    });
    expect(resolved).toBe(subDir);
  });
});

describe('createResultPathReporter', () => {
  /** The reporter is prepared once per result set; these cases feed it one path. */
  const report = (
    searchRoot: string,
    resultPath: string,
    options: Parameters<typeof createResultPathReporter>[1]
  ): string => createResultPathReporter(searchRoot, options)(resultPath);

  it('reports a path below the workdir relative to it', () => {
    expect(
      report('/home/tester/proj', '/home/tester/proj/src/a.ts', {
        paths,
        workdir: '/home/tester/proj',
      })
    ).toBe('src/a.ts');
  });

  it('anchors a search-root-relative match onto the workdir', () => {
    // The actual regression: the runtime answers `deep/a.ts` for a search rooted
    // at `src`, which names nothing from the workdir.
    expect(
      report('/home/tester/proj/src', 'deep/a.ts', { paths, workdir: '/home/tester/proj' })
    ).toBe('src/deep/a.ts');
  });

  it('lets an absolute match win over the search root', () => {
    // grep's single-file branch answers absolute; both branches share one mapper.
    expect(
      report('/home/tester/proj/src', '/home/tester/proj/a.ts', {
        paths,
        workdir: '/home/tester/proj',
      })
    ).toBe('a.ts');
  });

  it('reports the workdir itself as "." rather than the empty string', () => {
    expect(
      report('/home/tester/proj', '/home/tester/proj', { paths, workdir: '/home/tester/proj' })
    ).toBe('.');
  });

  it('falls back to absolute when the path is outside the workdir', () => {
    expect(report('/etc', '/etc/passwd', { paths, workdir: '/home/tester/proj' })).toBe(
      '/etc/passwd'
    );
  });

  it('falls back to absolute when no workdir is bound', () => {
    expect(report('/home/tester/proj', '/home/tester/proj/a.ts', { paths })).toBe(
      '/home/tester/proj/a.ts'
    );
  });

  it('anchors onto the search root when no workdir is bound', () => {
    expect(report('/home/tester/proj', 'a.ts', { paths })).toBe('/home/tester/proj/a.ts');
  });

  it('prefers the restriction root over the plain workdir', () => {
    expect(
      report('/home/tester/proj', '/home/tester/proj/src/a.ts', {
        paths,
        workdir: '/somewhere/else',
        workdirPolicy: { root: '/home/tester/proj', restricted: true },
      })
    ).toBe('src/a.ts');
  });

  it('expands a ~ workdir against the target home', () => {
    expect(
      report('/home/tester/proj', '/home/tester/proj/a.ts', { paths, workdir: '~/proj' })
    ).toBe('a.ts');
  });

  it('folds case on a Windows target, where a root and its contents may differ in casing', () => {
    expect(
      report('C:\\Users\\tester\\Proj', 'c:\\users\\tester\\proj\\src\\a.ts', {
        paths: windowsPaths,
        workdir: 'C:\\Users\\tester\\Proj',
      })
    ).toBe('src\\a.ts');
  });
});
