// Paths `bun run clean` removes from every workspace, read from the root
// manifest so a new workspace is cleaned without editing a list.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from './config';

/**
 * The existing `<workspace>/<name>` directories, as sorted repository-relative
 * paths. Matches one level below each workspace glob and nothing nested deeper.
 *
 * @example
 * workspaceDirectories('node_modules'); // ['apps/api/node_modules', …, 'packages/protocol/node_modules']
 */
export function workspaceDirectories(name: string, rootDir: string = ROOT_DIR): string[] {
  const { workspaces } = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as {
    workspaces?: unknown;
  };
  if (!Array.isArray(workspaces)) {
    throw new Error(
      `(clean): expected package.json workspaces: an array of globs | received: ${JSON.stringify(workspaces)}`
    );
  }
  return workspaces
    .flatMap((pattern: string) => [
      ...new Bun.Glob(`${pattern}/${name}`).scanSync({ cwd: rootDir, onlyFiles: false }),
    ])
    .map((path) => path.replaceAll('\\', '/'))
    .sort();
}
