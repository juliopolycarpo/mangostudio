import {
  directoryHashDomainOf,
  type LibraryContentGroup,
  type LibraryDivergence,
  type LibraryInstance,
  type LibraryResource,
  type ResourceKind,
} from '@mangostudio/shared/library';
import {
  COMPARABLE_RESOURCE_KINDS,
  DIRECTORY_HASHED_RESOURCE_KINDS,
} from '@mangostudio/shared/library/host';

export interface InstanceComparison {
  readonly instance: LibraryInstance;
  readonly whitespaceHash?: string;
  /** Hash of the text in a converted copy; absent when the file is the text. */
  readonly comparableHash?: string;
  /**
   * Directory-hash domain this instance was hashed under. Absent means v2 —
   * the domain that shipped before the advertisement field. Ignored for
   * file-backed kinds — only the directory domain moved.
   */
  readonly directoryHashDomain?: number;
}

export interface DivergenceResult {
  readonly divergence: LibraryDivergence;
  readonly contentGroups: LibraryContentGroup[];
  readonly whitespaceOnlyDivergence: boolean;
}

export function describeDivergence(
  kind: ResourceKind,
  instances: readonly InstanceComparison[]
): DivergenceResult {
  const versions = groupByVersion(
    instances.flatMap(({ instance, comparableHash }) =>
      instance.contentHash
        ? [
            {
              contentHash: instance.contentHash,
              comparableHash,
              locationId: instance.locationId,
            },
          ]
        : []
    )
  );
  const contentGroups = versions
    .map(({ version, contentHash, members }) => ({
      contentHash,
      ...(version !== contentHash && { comparableHash: version }),
      locationIds: members.map(({ locationId }) => locationId).sort(),
      instanceCount: members.length,
    }))
    .sort(
      (left, right) =>
        right.instanceCount - left.instanceCount ||
        left.contentHash.localeCompare(right.contentHash)
    );

  if (!COMPARABLE_RESOURCE_KINDS.has(kind)) {
    return { divergence: 'not-comparable', contentGroups, whitespaceOnlyDivergence: false };
  }

  if (DIRECTORY_HASHED_RESOURCE_KINDS.has(kind) && hasMixedDirectoryHashDomains(instances)) {
    return { divergence: 'incomparable', contentGroups, whitespaceOnlyDivergence: false };
  }

  const comparableInstanceCount = contentGroups.reduce(
    (count, group) => count + group.instanceCount,
    0
  );
  const divergence =
    comparableInstanceCount <= 1 ? 'single' : contentGroups.length === 1 ? 'uniform' : 'divergent';
  const whitespaceHashes = new Set(
    instances.flatMap(({ whitespaceHash }) => (whitespaceHash ? [whitespaceHash] : []))
  );

  return {
    divergence,
    contentGroups,
    whitespaceOnlyDivergence:
      divergence === 'divergent' &&
      whitespaceHashes.size === 1 &&
      instances.every(({ whitespaceHash }) => whitespaceHash !== undefined),
  };
}

export interface VersionedCopy {
  /** Hash of the file, which every write and check uses. */
  readonly contentHash: string;
  readonly comparableHash?: string;
}

export interface ContentVersion<T> {
  /** What makes two copies the same version. */
  readonly version: string;
  /** File hash of the copy to read: one that is the text itself, when there is one. */
  readonly contentHash: string;
  /** The copy `contentHash` belongs to comes first; the rest keep their order. */
  readonly members: readonly [T, ...T[]];
}

/**
 * Groups copies by text rather than by file, so a converted copy sits with its
 * source. Identical files are always one version, whatever their formats.
 *
 * @example
 * groupByVersion([{ contentHash: 'mdc', comparableHash: 'text' }, { contentHash: 'text' }]);
 */
export function groupByVersion<T extends VersionedCopy>(copies: readonly T[]): ContentVersion<T>[] {
  const texts = new Set(
    copies.flatMap((copy) => (copy.comparableHash === undefined ? [copy.contentHash] : []))
  );
  const byVersion = new Map<string, [T, ...T[]]>();
  for (const copy of copies) {
    const version = texts.has(copy.contentHash)
      ? copy.contentHash
      : (copy.comparableHash ?? copy.contentHash);
    const members = byVersion.get(version);
    if (!members) byVersion.set(version, [copy]);
    else if (copy.contentHash === version && members[0].contentHash !== version)
      members.unshift(copy);
    else members.push(copy);
  }
  return Array.from(byVersion, ([version, members]) => ({
    version,
    contentHash: members[0].contentHash,
    members,
  }));
}

/**
 * The version of a grouped resource's copy, when that is not the copy's own
 * file hash. Read from its group, so it survives into a comparison across
 * machines.
 */
export function comparableHashAt(
  resource: LibraryResource,
  instance: LibraryInstance
): string | undefined {
  const group = resource.contentGroups.find(({ locationIds }) =>
    locationIds.includes(instance.locationId)
  );
  const version = group?.comparableHash ?? group?.contentHash;
  return version === instance.contentHash ? undefined : version;
}

function hasMixedDirectoryHashDomains(instances: readonly InstanceComparison[]): boolean {
  const domains = new Set<number>();
  for (const { instance, directoryHashDomain } of instances) {
    if (!instance.contentHash) continue;
    domains.add(directoryHashDomainOf(directoryHashDomain));
  }
  return domains.size > 1;
}
