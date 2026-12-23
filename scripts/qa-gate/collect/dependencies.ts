// Dependency footprint parsed from bun.lock: workspace manifests, direct
// (dev)dependencies, and total locked packages.

import { join } from 'node:path';

import { ROOT_DIR } from '../../lib/config';
import type { DependencyStats } from './types';

// PR QA gate snapshots the base lockfile here so dependency deltas are measured
// against the base, not the overlaid head graph. Falls back to the live lock.
const DEPENDENCY_LOCK_SNAPSHOT = join(ROOT_DIR, '.mango/artifacts/qa-gate/base-bun.lock');

interface LockedWorkspace {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
}

/**
 * Count the dependencies in a bun.lock (JSONC) text. The root manifest, keyed
 * `""`, is not counted as a workspace, but its dependencies are.
 * @example parseDependencyStats(await Bun.file('bun.lock').text()).lockedPackages // 519
 */
export function parseDependencyStats(lockText: string): DependencyStats {
  const lock = Bun.JSONC.parse(lockText) as {
    readonly workspaces?: Readonly<Record<string, LockedWorkspace>>;
    readonly packages?: Readonly<Record<string, unknown>>;
  };
  if (!lock.workspaces || !lock.packages) {
    throw new Error(
      `expected bun.lock with workspaces and packages | received keys: ${Object.keys(lock).join(', ')}`
    );
  }
  const workspaces = Object.entries(lock.workspaces);
  const total = (section: 'dependencies' | 'devDependencies'): number =>
    workspaces.reduce(
      (sum, [, workspace]) => sum + Object.keys(workspace[section] ?? {}).length,
      0
    );
  return {
    workspaceManifests: workspaces.filter(([path]) => path !== '').length,
    directDependencies: total('dependencies'),
    directDevDependencies: total('devDependencies'),
    lockedPackages: Object.keys(lock.packages).length,
  };
}

/** Parse dependency counts from the base lock snapshot (or live bun.lock). */
export const collectDependencyStats = async (): Promise<DependencyStats> => {
  const lockPath = (await Bun.file(DEPENDENCY_LOCK_SNAPSHOT).exists())
    ? DEPENDENCY_LOCK_SNAPSHOT
    : join(ROOT_DIR, 'bun.lock');
  return parseDependencyStats(await Bun.file(lockPath).text());
};
