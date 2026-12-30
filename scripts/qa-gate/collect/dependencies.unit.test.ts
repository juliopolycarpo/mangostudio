import { describe, expect, it } from 'bun:test';

import { parseDependencyStats } from './dependencies';

const LOCK = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "root", "devDependencies": { "turbo": "^2" } },
    "apps/api": {
      "name": "api",
      "dependencies": { "elysia": "^2", "kysely": "^1" },
      "devDependencies": { "typescript": "^6" },
    },
    "packages/protocol": { "name": "protocol", "dependencies": { "typebox": "^1" } },
  },
  "catalogs": {
    "tooling": { "typescript": "^6" },
  },
  "packages": {
    "elysia": ["elysia@2.0.0", "", {}, "sha512-a"],
    "kysely": ["kysely@1.0.0", "", {}, "sha512-b"],
  },
}
`;

describe('parseDependencyStats', () => {
  it('counts workspaces without the root, and ignores catalogs', () => {
    expect(parseDependencyStats(LOCK)).toEqual({
      workspaceManifests: 2,
      directDependencies: 3,
      directDevDependencies: 2,
      lockedPackages: 2,
    });
  });

  it('names what it received when the text is not a bun.lock', () => {
    expect(() => parseDependencyStats('{ "name": "x" }')).toThrow(
      'expected bun.lock with workspaces and packages | received keys: name'
    );
  });
});
