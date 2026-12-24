import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, parse, resolve, sep } from 'node:path';

import { PathAccessError } from '../runtime-contract/service-errors';

/** Bounds symlink traversal, including chains whose final target exists. */
const MAX_SYMLINK_HOPS = 32;

interface PathParts {
  readonly root: string;
  readonly segments: readonly string[];
}

function splitSegments(path: string, physicalParents: boolean): string[] {
  const segments = path.split(sep).filter((segment) => segment.length > 0);
  // A POSIX trailing slash requires the preceding component to be a directory.
  if (physicalParents && path.endsWith(sep)) segments.push('.');
  return segments;
}

function splitAbsolutePath(path: string, physicalParents: boolean): PathParts {
  const root = parse(path).root;
  return { root, segments: splitSegments(path.slice(root.length), physicalParents) };
}

/**
 * Resolve a path through its nearest existing ancestor with a bounded symlink walk.
 * POSIX applies parent steps after expanding preceding links. Windows keeps
 * its native path normalization, including drive-relative paths. `~` is not
 * expanded: the result is the file that opening `inputPath` would reach.
 * // Usage: resolvePathThroughExistingAncestor('/workspace/link/new-file.txt')
 */
export function resolvePathThroughExistingAncestor(inputPath: string): string {
  return resolvePath(inputPath, sep === '/');
}

/**
 * Recover a destination that the old lexical atomic writer could have used.
 * Use only to identify files written before physical parent traversal.
 * // Usage: resolveLegacyLexicalWritePath('/home/me/.mango/.env')
 */
export function resolveLegacyLexicalWritePath(inputPath: string): string {
  return resolvePath(inputPath, false);
}

function resolvePath(inputPath: string, physicalParents: boolean): string {
  const absolutePath = physicalParents
    ? isAbsolute(inputPath)
      ? inputPath
      : `${process.cwd()}${sep}${inputPath}`
    : resolve(inputPath);
  const initial = splitAbsolutePath(absolutePath, physicalParents);
  let resolvedPath = initial.root;
  let pending = [...initial.segments];
  let hops = 0;

  while (pending.length > 0) {
    const segment = pending.shift();
    if (segment === undefined) break;
    const next = resolve(resolvedPath, segment);
    // Let the filesystem reject a parent or current-directory step through
    // a regular file before dropping that component from the resolved path.
    const candidate =
      physicalParents && (segment === '..' || segment === '.')
        ? `${resolvedPath}${sep}${segment}`
        : next;
    let entry: ReturnType<typeof lstatSync>;
    try {
      entry = lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // A parent step can erase a required directory. A terminal dot still
      // requires a directory, which cannot be created by a planned file write.
      const missingDirectory = pending.at(-1) === '.';
      if (physicalParents && (pending.includes('..') || missingDirectory)) {
        throw error;
      }
      return resolve(realpathSync(resolvedPath), segment, ...pending);
    }

    if (!entry.isSymbolicLink()) {
      resolvedPath = next;
      continue;
    }

    if (hops >= MAX_SYMLINK_HOPS) {
      throw new PathAccessError(`Too many symbolic links while resolving "${inputPath}".`);
    }
    hops += 1;

    const target = readlinkSync(candidate);
    if (physicalParents && !isAbsolute(target)) {
      pending = [...splitSegments(target, physicalParents), ...pending];
      continue;
    }
    const absoluteTarget = splitAbsolutePath(
      physicalParents ? target : resolve(dirname(candidate), target),
      physicalParents
    );
    resolvedPath = absoluteTarget.root;
    pending = [...absoluteTarget.segments, ...pending];
  }

  return realpathSync(resolvedPath);
}
