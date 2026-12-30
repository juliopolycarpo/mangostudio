import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLibraryLocation, type LocationDefinition } from '@mangostudio/shared/library/host';
import {
  type LibraryInstanceReaderFs,
  readLocationInstances,
} from '@mangostudio/shared/library/machine';

import { LibraryCache } from '../../../../src/modules/library/infrastructure/library-cache';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mango-library-reader-'));
});

afterEach(() => {
  removeFixtureDirSync({ role: 'instance-reader', path: root });
});

function skillLocation(): LocationDefinition {
  const location = getLibraryLocation('mango-skills');
  if (!location) throw new Error('Missing mango-skills test fixture.');
  return location;
}

/**
 * The Node file system plus one file that exists only for the reader: it is
 * listed in `directory`, and can be stat-ed, resolved and read like any other.
 * For names the host cannot store on disk.
 */
function nodeFsWithVirtualFile(
  directory: string,
  name: string,
  content: string
): LibraryInstanceReaderFs {
  // The reader may name the directory by its canonical path: /private/tmp on macOS,
  // the long form of an 8.3 short name on Windows (only `realpathSync.native` expands those).
  const directories = new Set([directory, realpathSync(directory), realpathSync.native(directory)]);
  const virtualPaths = new Set([...directories].map((each) => join(each, name)));
  const bytes = new TextEncoder().encode(content);
  const entry = {
    name,
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  };
  return {
    async readDirectory(path) {
      const entries = await readdir(path, { withFileTypes: true });
      return directories.has(path) ? [...entries, entry] : entries;
    },
    readFile: (path) => (virtualPaths.has(path) ? Promise.resolve(bytes) : readFile(path)),
    realPath: (path) => (virtualPaths.has(path) ? Promise.resolve(path) : realpath(path)),
    async stat(path) {
      if (virtualPaths.has(path)) {
        return { size: bytes.byteLength, mtimeMs: 0, isFile: true, isDirectory: false };
      }
      const value = await stat(path);
      return {
        size: value.size,
        mtimeMs: value.mtimeMs,
        isFile: value.isFile(),
        isDirectory: value.isDirectory(),
      };
    },
  };
}

describe('readLocationInstances', () => {
  it('keeps malformed skills alongside valid siblings', async () => {
    const validDir = join(root, 'valid-skill');
    const invalidDir = join(root, 'broken-skill');
    mkdirSync(validDir);
    mkdirSync(invalidDir);
    writeFileSync(
      join(validDir, 'SKILL.md'),
      '---\nname: valid-skill\ndescription: Valid\n---\nBody\n'
    );

    const result = await readLocationInstances(skillLocation(), root, {
      cache: new LibraryCache(),
      force: false,
    });

    expect(result.instances).toHaveLength(2);
    expect(result.unreadableEntries).toEqual([]);
    expect(result.instances.find(({ ref }) => ref.slug === 'valid-skill')?.instance.valid).toBe(
      true
    );
    expect(result.instances.find(({ ref }) => ref.slug === 'broken-skill')?.instance).toMatchObject(
      {
        valid: false,
        invalidReason: 'missing-entrypoint',
      }
    );
  });

  it('returns an empty result for a missing location', async () => {
    const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const missingFs: LibraryInstanceReaderFs = {
      readDirectory: () => Promise.reject(missing),
      readFile: () => Promise.reject(new Error('unused')),
      realPath: () => Promise.reject(missing),
      stat: (path) =>
        path === '/'
          ? Promise.resolve({ size: 0, mtimeMs: 0, isDirectory: true, isFile: false })
          : Promise.reject(missing),
      hasEntry: () => Promise.resolve(false),
    };

    const result = await readLocationInstances(skillLocation(), '/missing', {
      cache: new LibraryCache(),
      force: false,
      fs: missingFs,
    });

    expect(result).toEqual({ instances: [], unreadableEntries: [] });
  });

  it('diagnoses an ENOENT listing when the root was resolved', async () => {
    const interruptedFs: LibraryInstanceReaderFs = {
      readDirectory: () => Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' })),
      readFile: () => Promise.reject(new Error('unused')),
      realPath: (path) => Promise.resolve(path),
      stat: () => Promise.reject(new Error('unused')),
    };
    const result = await readLocationInstances(skillLocation(), root, {
      cache: new LibraryCache(),
      force: false,
      fs: interruptedFs,
    });

    expect(result.locationDiagnostics ?? []).toEqual([
      { locationId: 'mango-skills', reason: 'unreadable' },
    ]);
  });

  it('diagnoses a listing that was refused even though the root resolves', async () => {
    const refusedFs: LibraryInstanceReaderFs = {
      readDirectory: () => Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })),
      readFile: () => Promise.reject(new Error('unused')),
      realPath: (path) => Promise.resolve(path),
      stat: () => Promise.reject(new Error('unused')),
    };
    const result = await readLocationInstances(skillLocation(), root, {
      cache: new LibraryCache(),
      force: false,
      fs: refusedFs,
    });
    expect(result.locationDiagnostics).toEqual([
      { locationId: 'mango-skills', reason: 'permission-denied' },
    ]);
  });

  it('reports a non-directory location instead of returning empty success', async () => {
    const path = join(root, 'configured-location');
    writeFileSync(path, 'not a directory');
    const result = await readLocationInstances(skillLocation(), path, {
      cache: new LibraryCache(),
      force: false,
    });

    expect(result.locationDiagnostics).toEqual([
      { locationId: 'mango-skills', reason: 'not-directory' },
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'diagnoses a dangling location even with a trailing slash',
    async () => {
      const path = join(root, 'configured-location');
      symlinkSync(join(root, 'missing'), path, 'dir');
      const result = await readLocationInstances(skillLocation(), `${path}/`, {
        cache: new LibraryCache(),
        force: false,
      });

      expect(result.locationDiagnostics).toEqual([
        { locationId: 'mango-skills', reason: 'unreadable' },
      ]);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'distinguishes a dangling single-file link from an absent optional file',
    async () => {
      const location = getLibraryLocation('claude-instructions');
      if (!location) throw new Error('Missing claude-instructions test fixture.');
      const path = join(root, 'CLAUDE.md');
      const target = join(root, 'instructions.md');
      const options = { cache: new LibraryCache(), force: true };

      expect((await readLocationInstances(location, path, options)).instances).toEqual([]);
      symlinkSync(target, path, 'file');

      const dangling = await readLocationInstances(location, path, options);
      expect(dangling.instances).toMatchObject([
        {
          ref: { kind: 'instruction', slug: 'global' },
          instance: {
            locationId: 'claude-instructions',
            valid: false,
            invalidReason: 'unreadable',
          },
        },
      ]);

      writeFileSync(target, 'These instructions are now available.\n');
      const linked = await readLocationInstances(location, path, options);
      expect(linked.instances).toMatchObject([
        { instance: { locationId: 'claude-instructions', valid: true } },
      ]);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'distinguishes a dangling configuration directory from an absent location',
    async () => {
      const instructions = getLibraryLocation('claude-instructions');
      if (!instructions) throw new Error('Missing claude-instructions test fixture.');
      const config = join(root, 'config');
      const target = join(root, 'dotfiles');
      const file = join(config, 'nested', 'CLAUDE.md');
      const skills = join(config, 'nested', 'skills');
      const options = { cache: new LibraryCache(), force: true };

      expect((await readLocationInstances(instructions, file, options)).instances).toEqual([]);
      expect(
        (await readLocationInstances(skillLocation(), skills, options)).locationDiagnostics
      ).toBeUndefined();

      symlinkSync(target, config, 'dir');
      const fileScan = await readLocationInstances(instructions, file, options);
      const skillScan = await readLocationInstances(skillLocation(), skills, options);
      expect({
        file: fileScan.instances.map(({ instance }) => ({
          locationId: instance.locationId,
          reason: instance.valid ? null : instance.invalidReason,
        })),
        skills: skillScan.locationDiagnostics ?? [],
      }).toEqual({
        file: [{ locationId: 'claude-instructions', reason: 'unreadable' }],
        skills: [{ locationId: 'mango-skills', reason: 'unreadable' }],
      });

      mkdirSync(target);
      expect((await readLocationInstances(instructions, file, options)).instances).toEqual([]);
      expect(
        (await readLocationInstances(skillLocation(), skills, options)).locationDiagnostics
      ).toBeUndefined();
    }
  );

  it('does not confirm absence when a parent is a file', async () => {
    const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const parent = join(root, 'parent');
    const blockedParentFs: LibraryInstanceReaderFs = {
      readDirectory: () => Promise.reject(missing),
      readFile: () => Promise.reject(new Error('unused')),
      realPath: () => Promise.reject(missing),
      stat: (path) =>
        path === parent
          ? Promise.resolve({ size: 1, mtimeMs: 0, isDirectory: false, isFile: true })
          : Promise.reject(missing),
      hasEntry: (path) => Promise.resolve(path === parent),
    };
    const result = await readLocationInstances(skillLocation(), join(parent, 'skills'), {
      cache: new LibraryCache(),
      force: true,
      fs: blockedParentFs,
    });

    expect(result.locationDiagnostics ?? []).toEqual([
      { locationId: 'mango-skills', reason: 'not-directory' },
    ]);
  });

  it('reports a file where a skill directory was expected', async () => {
    writeFileSync(join(root, 'not-a-directory'), 'content');

    const result = await readLocationInstances(skillLocation(), root, {
      cache: new LibraryCache(),
      force: false,
    });

    expect(result.instances[0]?.instance).toMatchObject({
      valid: false,
      invalidReason: 'unexpected-entry-type',
    });
  });

  it('names a skill folder by its whole name, so a dotted one is not the skill before the dot', async () => {
    for (const name of ['gh', 'gh.bak']) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, 'SKILL.md'), '---\nname: gh\ndescription: d\n---\n');
    }

    const result = await readLocationInstances(skillLocation(), root, {
      cache: new LibraryCache(),
      force: false,
    });

    const listed = result.instances
      .map(({ ref, instance }) => [ref.slug, instance.valid])
      .sort(([left], [right]) => String(left).localeCompare(String(right)));
    expect(listed).toEqual([
      ['gh', true],
      ['gh.bak', false],
    ]);
  });

  it('rejects a directory symlink that escapes the resource root before hashing it', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'mango-library-outside-'));
    const skillDir = join(root, 'escaped-skill');
    mkdirSync(skillDir);
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: escaped-skill\ndescription: Escaped\n---\n'
    );
    writeFileSync(join(outside, 'secret.txt'), 'outside');
    symlinkSync(outside, join(skillDir, 'references'));

    try {
      const result = await readLocationInstances(skillLocation(), root, {
        cache: new LibraryCache(),
        force: false,
      });

      expect(result.instances[0]?.instance).toMatchObject({
        valid: false,
        invalidReason: 'path-escape',
      });
    } finally {
      removeFixtureDirSync({ role: 'instance-reader', path: outside });
    }
  });

  it('rejects a resource directory symlink that escapes its location', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'mango-library-outside-resource-'));
    writeFileSync(
      join(outside, 'SKILL.md'),
      '---\nname: escaped-skill\ndescription: Escaped\n---\n'
    );
    symlinkSync(outside, join(root, 'escaped-skill'));

    try {
      const result = await readLocationInstances(skillLocation(), root, {
        cache: new LibraryCache(),
        force: false,
      });

      expect(result.instances[0]?.instance).toMatchObject({
        valid: false,
        invalidReason: 'path-escape',
      });
    } finally {
      removeFixtureDirSync({ role: 'instance-reader', path: outside });
    }
  });

  it('reports a leaf file whose name carries a newline as unsafe-name, not path-escape', async () => {
    const skillDir = join(root, 'newline-skill');
    mkdirSync(skillDir);
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: newline-skill\ndescription: Newline\n---\n'
    );

    const result = await readLocationInstances(skillLocation(), root, {
      cache: new LibraryCache(),
      force: false,
      // NTFS refuses a newline in a file name, so the file cannot be written
      // to disk on every host; the reader is shown it through its fs seam.
      fs: nodeFsWithVirtualFile(skillDir, 'a\nb.md', 'content'),
    });

    expect(result.instances[0]?.instance).toMatchObject({
      valid: false,
      invalidReason: 'unsafe-name',
    });
  });

  it('reports a directory whose name breaks the per-kind slug rule', async () => {
    const badSlugDir = join(root, 'Not_A_Skill');
    mkdirSync(badSlugDir);
    writeFileSync(join(badSlugDir, 'SKILL.md'), '---\nname: Not_A_Skill\ndescription: X\n---\n');

    const result = await readLocationInstances(skillLocation(), root, {
      cache: new LibraryCache(),
      force: false,
    });

    expect(result.instances[0]?.ref.slug).toBe('Not_A_Skill');
    expect(result.instances[0]?.instance).toMatchObject({
      valid: false,
      invalidReason: 'invalid-slug',
    });
  });

  it('reports a directory whose name breaks the library-wide slug pattern as unreadable, not dropped', async () => {
    const spacedDir = join(root, 'my skill');
    mkdirSync(spacedDir);
    writeFileSync(join(spacedDir, 'SKILL.md'), '---\nname: my skill\ndescription: X\n---\n');
    const validDir = join(root, 'valid-skill');
    mkdirSync(validDir);
    writeFileSync(join(validDir, 'SKILL.md'), '---\nname: valid-skill\ndescription: Valid\n---\n');

    const result = await readLocationInstances(skillLocation(), root, {
      cache: new LibraryCache(),
      force: false,
    });

    expect(result.unreadableEntries).toEqual([
      { locationId: skillLocation().id, name: 'my skill', reason: 'invalid-name' },
    ]);
    expect(result.instances.map(({ ref }) => ref.slug)).toEqual(['valid-skill']);
  });

  it('reports an oversized skill entrypoint without reading it', async () => {
    const skillDir = join(root, 'oversized-skill');
    mkdirSync(skillDir);
    writeFileSync(join(skillDir, 'SKILL.md'), 'x'.repeat(256 * 1024 + 1));
    let contentReads = 0;
    const countingFs: LibraryInstanceReaderFs = {
      readDirectory: (path) => readdir(path, { withFileTypes: true }),
      readFile(path) {
        contentReads += 1;
        return readFile(path);
      },
      realPath: (path) => realpath(path),
      async stat(path) {
        const value = await stat(path);
        return {
          size: value.size,
          mtimeMs: value.mtimeMs,
          isFile: value.isFile(),
          isDirectory: value.isDirectory(),
        };
      },
    };

    const result = await readLocationInstances(skillLocation(), root, {
      cache: new LibraryCache(),
      force: false,
      fs: countingFs,
    });

    expect(result.instances[0]?.instance).toMatchObject({
      valid: false,
      invalidReason: 'too-large',
    });
    expect(contentReads).toBe(0);
  });

  it('names a single-file resource from the registry, not from the filename', async () => {
    const location = getLibraryLocation('claude-instructions');
    if (!location) throw new Error('Missing claude-instructions test fixture.');
    const instructionFile = join(root, 'CLAUDE.md');
    writeFileSync(instructionFile, '# Global\n');

    const result = await readLocationInstances(location, instructionFile, {
      cache: new LibraryCache(),
      force: false,
    });

    expect(result.instances[0]?.ref).toEqual({ kind: 'instruction', slug: 'global' });
  });

  it('does not reopen unchanged content when the instance fingerprint is cached', async () => {
    const skillDir = join(root, 'cached-skill');
    mkdirSync(skillDir);
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: cached-skill\ndescription: Cached\n---\n'
    );
    let contentReads = 0;
    const countingFs: LibraryInstanceReaderFs = {
      readDirectory: (path) => readdir(path, { withFileTypes: true }),
      readFile(path) {
        contentReads += 1;
        return readFile(path);
      },
      realPath: (path) => realpath(path),
      async stat(path) {
        const value = await stat(path);
        return {
          size: value.size,
          mtimeMs: value.mtimeMs,
          isFile: value.isFile(),
          isDirectory: value.isDirectory(),
        };
      },
    };
    const cache = new LibraryCache();

    await readLocationInstances(skillLocation(), root, {
      cache,
      force: false,
      fs: countingFs,
    });
    const readsAfterFirstScan = contentReads;
    await readLocationInstances(skillLocation(), root, {
      cache,
      force: false,
      fs: countingFs,
    });

    expect(readsAfterFirstScan).toBeGreaterThan(0);
    expect(contentReads).toBe(readsAfterFirstScan);
  });
});
