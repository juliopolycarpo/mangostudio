import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { workspaceDirectories } from '../lib/clean-paths';
import { useScratchDirs } from './support/scratch-dirs';

const makeDir = useScratchDirs();

function repositoryWith(directories: readonly string[]): string {
  const root = makeDir('mango-clean-paths-');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ workspaces: ['apps/*', 'packages/*'] })
  );
  for (const directory of directories) mkdirSync(join(root, directory), { recursive: true });
  return root;
}

describe('workspaceDirectories', () => {
  test('finds the directory in every workspace the root manifest names', () => {
    const root = repositoryWith([
      'node_modules',
      'apps/api/node_modules',
      'packages/protocol/node_modules',
      'packages/cli',
    ]);

    expect(workspaceDirectories('node_modules', root)).toEqual([
      'apps/api/node_modules',
      'packages/protocol/node_modules',
    ]);
  });

  test('does not descend past the workspace itself', () => {
    const root = repositoryWith(['apps/api/src/dist', 'apps/api/node_modules/x/dist']);

    expect(workspaceDirectories('dist', root)).toEqual([]);
  });

  test('names the manifest when it declares no workspaces', () => {
    const root = makeDir('mango-clean-paths-');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ workspaces: 'apps/*' }));

    expect(() => workspaceDirectories('dist', root)).toThrow(
      /expected package\.json workspaces: an array of globs \| received: "apps\/\*"/
    );
  });
});
