import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLibraryLocation } from '../../../../src/library/host';
import { LibraryCache, readLocationInstances } from '../../../../src/library/machine';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'mango-library-alias-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** `slug title valid` of each instance of a location, through a shared cache. */
async function describeAll(locationId: string, path: string, cache: LibraryCache) {
  const location = getLibraryLocation(locationId);
  if (!location) throw new Error(`Expected location ${locationId}, received undefined.`);
  const { instances } = await readLocationInstances(location, path, { cache, force: false });
  return instances.map(({ ref, instance }) => `${ref.slug} ${instance.title} ${instance.valid}`);
}

describe('library entries that share one file', () => {
  it('judges a skill and a link to it each by its own name', async () => {
    const target = join(directory, 'zeta');
    mkdirSync(target);
    writeFileSync(join(target, 'SKILL.md'), '---\nname: zeta\ndescription: A skill\n---\n');
    symlinkSync(target, join(directory, 'alias'), 'junction');

    // A shared answer is wrong for one of the two, whichever is read first.
    expect((await describeAll('claude-skills', directory, new LibraryCache())).sort()).toEqual([
      'alias zeta false',
      'zeta zeta true',
    ]);
  });

  it('titles each location that reads one file by its own name', async () => {
    const settings = join(directory, 'settings.json');
    writeFileSync(settings, '{}');
    const cache = new LibraryCache();

    expect(await describeAll('claude-settings', settings, cache)).toEqual([
      'settings settings true',
    ]);
    expect(await describeAll('claude-hooks', settings, cache)).toEqual(['hooks hooks true']);
  });
});
