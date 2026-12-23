/**
 * Finds what an interrupted removal left behind.
 *
 * The runtime removes a resource by renaming it to a sibling temp path first
 * and deleting that tree last, so a crash in between leaves a staged tree that
 * still holds the only copy (`crates/mangostudio-runtime/src/library/mutation/removal.rs`).
 */

import type { Dirent, Stats } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import type { PathEnv } from '../../runtime-env';
import type { LocationDefinition } from '../host';
import type { LibraryLocationId, LibraryStagedRemoval } from '../index';

export interface TreeRemovalFs {
  readdir(path: string): Promise<Dirent[]>;
  stat(path: string): Promise<Stats>;
}

export const nodeTreeRemovalFs: TreeRemovalFs = {
  readdir: (path) => readdir(path, { withFileTypes: true }),
  stat,
};

/** Captures the destination basename, which is how a leftover is traced home. */
const STAGED_PATTERN = /^\.(.+)\.[A-Za-z0-9_-]+\.removing$/;

/**
 * Where staged trees for a location land: beside the destination, which is the
 * location root for the directory layouts and its parent for a `single-file`
 * location, whose own path *is* the destination.
 */
export function stagedRemovalDirectory(location: LocationDefinition, env: PathEnv): string | null {
  const root = location.resolvePath(env);
  if (root === null) return null;
  return location.layout === 'single-file' ? dirname(root) : root;
}

/**
 * Staged trees an interrupted apply left behind, newest first.
 *
 * Reported, never swept automatically. A stale temp tree is the accepted cost
 * of never leaving a half-removed skill, and it still holds the only copy of
 * whatever that apply was moving — deleting it on startup would turn a crash
 * into data loss, quietly, at a moment nobody is watching.
 */
export async function findStagedRemovalLeftovers(
  input: { readonly locationId: LibraryLocationId; readonly directory: string },
  fs: TreeRemovalFs = nodeTreeRemovalFs
): Promise<LibraryStagedRemoval[]> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(input.directory);
  } catch {
    // An absent or unreadable location has no leftovers to report, and is
    // already reported as unreadable by the location probe.
    return [];
  }

  const leftovers = await Promise.all(
    entries
      .filter((entry) => STAGED_PATTERN.test(entry.name))
      .map(async (entry) => {
        const path = join(input.directory, entry.name);
        try {
          return {
            locationId: input.locationId,
            path,
            modifiedAtMs: Math.max(0, Math.round((await fs.stat(path)).mtimeMs)),
          };
        } catch {
          return null;
        }
      })
  );

  return leftovers
    .filter((leftover): leftover is LibraryStagedRemoval => leftover !== null)
    .sort(
      (left, right) => right.modifiedAtMs - left.modifiedAtMs || (left.path < right.path ? -1 : 1)
    );
}

/**
 * Leftovers across several locations, reported once each.
 *
 * Two locations can share a directory — `~/.claude` holds both `CLAUDE.md` and
 * `settings.json` — so a naive fan-out would report the same stale tree twice
 * and make one interrupted removal look like several.
 */
export async function findStagedRemovalsForLocations(
  locations: readonly LocationDefinition[],
  env: PathEnv,
  fs: TreeRemovalFs = nodeTreeRemovalFs
): Promise<LibraryStagedRemoval[]> {
  const scanned = new Map<string, LocationDefinition[]>();
  for (const location of locations) {
    const directory = stagedRemovalDirectory(location, env);
    if (directory === null) continue;
    const sharing = scanned.get(directory);
    if (sharing) sharing.push(location);
    else scanned.set(directory, [location]);
  }

  const found = await Promise.all(
    [...scanned].map(async ([directory, sharing]) => {
      const primary = sharing[0];
      if (primary === undefined) return [];
      const leftovers = await findStagedRemovalLeftovers({ locationId: primary.id, directory }, fs);
      // Scanned once per directory, then attributed per entry: the scan cannot
      // tell which of the locations sharing the directory a staged tree is from.
      return leftovers.map((leftover) => ({
        ...leftover,
        locationId: attributeLeftover(leftover.path, sharing, env, primary.id),
      }));
    })
  );
  return found.flat();
}

/**
 * Which of the locations sharing a directory a staged tree came from.
 *
 * `~/.claude` is the staging directory for both `CLAUDE.md` and `settings.json`,
 * so reporting `.settings.json.a1b2.removing` under whichever location happened
 * to claim the directory first sends `mango doctor` — and the user reading it —
 * to the wrong place. Only a `single-file` location owns a fixed basename, so
 * that is what the staged name is matched against; a directory layout stages its
 * slug directories under a root nothing else shares, and anything unmatched
 * stays with the location that claimed the directory.
 */
function attributeLeftover(
  path: string,
  sharing: readonly LocationDefinition[],
  env: PathEnv,
  fallback: LibraryLocationId
): LibraryLocationId {
  const original = STAGED_PATTERN.exec(basename(path))?.[1];
  if (original === undefined) return fallback;
  for (const candidate of sharing) {
    if (candidate.layout !== 'single-file') continue;
    const root = candidate.resolvePath(env);
    if (root !== null && basename(root) === original) return candidate.id;
  }
  return fallback;
}
