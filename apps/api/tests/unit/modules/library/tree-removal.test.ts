import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLibraryLocation } from '@mangostudio/shared/library/host';
import {
  findStagedRemovalLeftovers,
  findStagedRemovalsForLocations,
  stagedRemovalDirectory,
} from '@mangostudio/shared/library/machine';
import type { PathEnv } from '@mangostudio/shared/runtime-env';

import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mango-tree-removal-'));
});

afterEach(() => {
  removeFixtureDirSync({ role: 'tree-removal', path: root });
});

function seedTree(name: string): string {
  const path = join(root, name);
  mkdirSync(join(path, 'nested'), { recursive: true });
  writeFileSync(join(path, 'SKILL.md'), 'entrypoint\n');
  writeFileSync(join(path, 'nested', 'asset.txt'), 'asset\n');
  return path;
}

function locationOf(id: string) {
  const location = getLibraryLocation(id);
  if (!location) throw new Error(`Unknown test location: ${id}`);
  return location;
}

const env: PathEnv = { homeDir: '/home/test', platform: 'linux', env: {} };

describe('findStagedRemovalLeftovers', () => {
  it('reports a temp tree an interrupted removal left behind', async () => {
    mkdirSync(join(root, '.gh.abc.removing'), { recursive: true });

    const leftovers = await findStagedRemovalLeftovers({
      locationId: 'claude-skills',
      directory: root,
    });

    expect(leftovers).toHaveLength(1);
    expect(leftovers[0].path).toBe(join(root, '.gh.abc.removing'));
  });

  it('ignores ordinary entries and the writer’s own staging siblings', async () => {
    seedTree('gh');
    mkdirSync(join(root, '.gh.abc.staging'), { recursive: true });
    mkdirSync(join(root, '.gh.abc.previous'), { recursive: true });

    expect(
      await findStagedRemovalLeftovers({ locationId: 'claude-skills', directory: root })
    ).toEqual([]);
  });

  it('reports nothing for a location directory that does not exist', async () => {
    expect(
      await findStagedRemovalLeftovers({
        locationId: 'claude-skills',
        directory: join(root, 'missing'),
      })
    ).toEqual([]);
  });
});

describe('stagedRemovalDirectory', () => {
  it('stages beside the destination inside a directory location', () => {
    expect(stagedRemovalDirectory(locationOf('claude-skills'), env)).toBe(
      '/home/test/.claude/skills'
    );
  });

  it('stages in the parent of a single-file location, whose own path is the destination', () => {
    expect(stagedRemovalDirectory(locationOf('claude-instructions'), env)).toBe(
      '/home/test/.claude'
    );
  });
});

describe('findStagedRemovalsForLocations', () => {
  it('reports a shared directory once, not once per location that reads it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mango-tree-removal-home-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      mkdirSync(join(home, '.claude', '.CLAUDE.md.abc.removing'), { recursive: true });

      const leftovers = await findStagedRemovalsForLocations(
        [locationOf('claude-instructions'), locationOf('claude-settings')],
        { homeDir: home, platform: 'linux', env: {} }
      );

      expect(leftovers).toHaveLength(1);
    } finally {
      removeFixtureDirSync({ role: 'tree-removal', path: home });
    }
  });

  it('attributes a shared-directory leftover to the location it actually came from', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mango-tree-removal-home-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      // Both locations stage into `~/.claude`, and `claude-instructions` claims
      // the directory first. The staged name is the only thing that says which
      // of the two this tree was moved out of.
      mkdirSync(join(home, '.claude', '.settings.json.abc.removing'), { recursive: true });

      const leftovers = await findStagedRemovalsForLocations(
        [locationOf('claude-instructions'), locationOf('claude-settings')],
        { homeDir: home, platform: 'linux', env: {} }
      );

      expect(leftovers).toHaveLength(1);
      expect(leftovers[0]?.locationId).toBe('claude-settings');
    } finally {
      removeFixtureDirSync({ role: 'tree-removal', path: home });
    }
  });

  it('leaves an unrecognized leftover with the location that claimed the directory', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mango-tree-removal-home-'));
    try {
      mkdirSync(join(home, '.claude'), { recursive: true });
      mkdirSync(join(home, '.claude', '.mystery.abc.removing'), { recursive: true });

      const leftovers = await findStagedRemovalsForLocations(
        [locationOf('claude-instructions'), locationOf('claude-settings')],
        { homeDir: home, platform: 'linux', env: {} }
      );

      expect(leftovers[0]?.locationId).toBe('claude-instructions');
    } finally {
      removeFixtureDirSync({ role: 'tree-removal', path: home });
    }
  });
});
