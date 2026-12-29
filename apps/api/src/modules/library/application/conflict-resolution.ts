/**
 * Divergence acknowledgements: the way a user says "these copies should differ".
 *
 * Sometimes Cursor's copy of a skill genuinely ought to diverge from Claude's,
 * and a matrix that keeps flagging it trains people to ignore the flag. An
 * acknowledgement silences one specific divergence: it lists the versions the
 * user accepted, on every machine the wizard read. It holds for any copies made
 * up of those versions, so looking at one machine alone still honours it, and a
 * copy with any other content makes the resource report divergent again.
 */

import {
  type InvalidLibraryInstance,
  type LibraryDivergenceAck,
  type LibraryDivergenceAckRequest,
  type LibraryInvalidReason,
  type LibraryResource,
  type LibraryScanResult,
  parseResourceKey,
} from '@mangostudio/shared/library';

import { getDb } from '../../../db/database';
import { compareText } from '../../../lib/compare-text';
import { resolveActiveProfileId } from '../../../lib/profile-context';
import { computeHash } from '../../../utils/hash';
import { LibraryRequestError } from '../domain/library-request-error';
import {
  createDivergenceAckRepository,
  type DivergenceAckRecord,
  type DivergenceAckRepository,
} from '../infrastructure/divergence-ack-repository';
import {
  comparableHashAt,
  type ContentVersion,
  groupByVersion,
  type VersionedCopy,
} from './divergence';
import { discoverLibraryResources } from './library-discovery';
import { requireActiveProfileId } from './preview-request';

export interface DivergenceAckDeps {
  repository: DivergenceAckRepository;
  /** Forced, for the same reason preview forces: acking stale state is worse than not acking. */
  discover(userId: string, resource: LibraryResource['ref']): Promise<LibraryScanResult>;
  now(): number;
}

/** Resolved per call so importing this module never opens the database. */
function resolveDeps(overrides: Partial<DivergenceAckDeps>): DivergenceAckDeps {
  return {
    repository: overrides.repository ?? createDivergenceAckRepository(),
    discover:
      overrides.discover ??
      ((userId, ref) =>
        discoverLibraryResources(getDb(), userId, {
          force: true,
          kinds: [ref.kind],
        })),
    now: overrides.now ?? Date.now,
  };
}

/** Stable digest of an accepted divergence, independent of hash order. */
export function divergenceKeyFor(contentHashes: readonly string[]): string {
  return computeHash(
    `mangostudio/library/divergence\0${normalizeHashes(contentHashes).join('\n')}`
  );
}

/**
 * The distinct versions a user is being asked to accept. Copies the scanner
 * could not read carry no content and are not part of the divergence.
 */
function readableCopies(resource: LibraryResource): VersionedCopy[] {
  return resource.instances.flatMap((instance) =>
    instance.valid
      ? [
          {
            contentHash: instance.contentHash,
            comparableHash: comparableHashAt(resource, instance),
          },
        ]
      : []
  );
}

const UNVERIFIED_COPY_REASONS = new Set<LibraryInvalidReason>([
  'unreadable',
  'too-large',
  'path-escape',
  'unsafe-name',
]);

/**
 * Finds a listed copy whose content hash could not be verified.
 *
 * @example
 * if (findUnverifiedLibraryCopy(resource)) deferAcknowledgement();
 */
export function findUnverifiedLibraryCopy(
  resource: LibraryResource
): InvalidLibraryInstance | undefined {
  return resource.instances.find(
    (instance): instance is InvalidLibraryInstance =>
      !instance.valid && UNVERIFIED_COPY_REASONS.has(instance.invalidReason)
  );
}

export async function listDivergenceAcks(
  userId: string,
  overrides: Partial<DivergenceAckDeps> = {}
): Promise<LibraryDivergenceAck[]> {
  const deps = resolveDeps(overrides);
  const profileId = resolveActiveProfileId({ userId });
  const records = await deps.repository.list(userId, profileId);
  return records.map((record) => ({
    resourceKey: record.resourceKey,
    contentHashes: record.contentHashes,
    acknowledgedAtMs: record.acknowledgedAtMs,
  }));
}

/**
 * Records a divergence acknowledgement after checking it against the hub's own
 * disk.
 *
 * The scan is the hub host's, which is the Local environment's disk: this
 * verifies a request that names no environment (`POST /library/divergence/acks`).
 * A divergence reviewed across machines is recorded by
 * {@link recordDivergenceAck} from the hashes the preview read through each
 * machine's own runtime, never from this rescan.
 *
 * @example
 * await acknowledgeDivergence(userId, { resourceKey: 'skill:gh', contentHashes: [a, b] });
 */
export async function acknowledgeDivergence(
  userId: string,
  request: LibraryDivergenceAckRequest,
  overrides: Partial<DivergenceAckDeps> = {}
): Promise<LibraryDivergenceAck> {
  const deps = resolveDeps(overrides);
  const profileId = requireActiveProfileId(userId, request.profileId);
  const ref = parseResourceKey(request.resourceKey);
  if (!ref) {
    throw new LibraryRequestError(422, `Invalid library resource key: "${request.resourceKey}".`);
  }

  const { resources, locationDiagnostics } = await deps.discover(userId, ref);
  if (locationDiagnostics?.length) {
    const locations = locationDiagnostics.map(({ locationId }) => locationId).join(', ');
    throw new LibraryRequestError(
      409,
      `Cannot acknowledge divergence for "${request.resourceKey}" while these locations could not be scanned: ${locations}. Rescan and try again.`
    );
  }
  const resource = resources.find((candidate) => candidate.key === request.resourceKey);
  if (!resource) {
    throw new LibraryRequestError(404, `Library resource "${request.resourceKey}" was not found.`);
  }

  const unverified = findUnverifiedLibraryCopy(resource);
  if (unverified) {
    throw new LibraryRequestError(
      409,
      `Cannot acknowledge divergence for "${request.resourceKey}". The copy at "${unverified.locationId}" could not be verified (${unverified.invalidReason}).`
    );
  }
  const versions = groupByVersion(readableCopies(resource));
  if (versions.length < 2) {
    throw new LibraryRequestError(
      422,
      `Library resource "${request.resourceKey}" is not divergent.`
    );
  }
  // Accepting a divergence the client never saw would mute a version the user
  // has not looked at, so a rescan that disagrees rejects rather than records.
  // The client names each version by the file hash the scan lists for it.
  const listed = versions.map(({ contentHash }) => contentHash);
  if (divergenceKeyFor(request.contentHashes) !== divergenceKeyFor(listed)) {
    throw new LibraryRequestError(
      409,
      `Library resource "${request.resourceKey}" changed since it was reviewed. Rescan and try again.`
    );
  }

  return storeAcknowledgement(
    deps,
    userId,
    profileId,
    request.resourceKey,
    normalizeHashes(versions.map(({ version }) => version))
  );
}

/**
 * The hashes recorded here were read through a machine's runtime, which the hub
 * does not control, so what it persists is bounded: a runtime that reports
 * transport-sized strings must not turn into database growth. Real digests are
 * 64 hex characters; the cap leaves room without trusting the peer.
 *
 * The apply path runs this while planning, ahead of every write: it is the
 * check that cannot be allowed to fail once bytes have landed.
 *
 * @example
 * assertBoundedHashes('skill:gh', [hashA, hashB]);
 */
const MAX_ACK_HASHES = 64;
const MAX_ACK_HASH_LENGTH = 128;

export function assertBoundedHashes(resourceKey: string, contentHashes: readonly string[]): void {
  if (contentHashes.length > MAX_ACK_HASHES) {
    throw new LibraryRequestError(
      422,
      `Library resource "${resourceKey}" reports too many versions to acknowledge: expected at most ${MAX_ACK_HASHES} distinct content hashes, received ${contentHashes.length}.`
    );
  }
  const oversized = contentHashes.find((hash) => hash.length > MAX_ACK_HASH_LENGTH);
  if (oversized !== undefined) {
    throw new LibraryRequestError(
      422,
      `Library resource "${resourceKey}" reports a content hash of ${oversized.length} characters: expected at most ${MAX_ACK_HASH_LENGTH}, starting "${oversized.slice(0, 16)}".`
    );
  }
}

/**
 * Records an acknowledgement for versions that were already verified: the apply
 * path acknowledges the source groups its own forced preview just built from
 * every selected machine's runtime, and that preview is pinned to the request by
 * token and state hash. Rescanning the hub here would answer with the wrong
 * machine's files, so this takes the reviewed hashes as they are and only checks
 * what can be known without a scan: a well-formed key and at least two distinct
 * versions.
 *
 * @example
 * await recordDivergenceAck(userId, { resourceKey: 'skill:gh', contentHashes: [a, b] });
 */
export async function recordDivergenceAck(
  userId: string,
  request: LibraryDivergenceAckRequest,
  overrides: Partial<DivergenceAckDeps> = {}
): Promise<LibraryDivergenceAck> {
  const deps = resolveDeps(overrides);
  const profileId = requireActiveProfileId(userId, request.profileId);
  if (!parseResourceKey(request.resourceKey)) {
    throw new LibraryRequestError(422, `Invalid library resource key: "${request.resourceKey}".`);
  }
  const contentHashes = normalizeHashes(request.contentHashes);
  if (contentHashes.length < 2) {
    throw new LibraryRequestError(
      422,
      `Library resource "${request.resourceKey}" is not divergent: expected at least 2 distinct content hashes, received ${contentHashes.length}.`
    );
  }
  assertBoundedHashes(request.resourceKey, contentHashes);
  return await storeAcknowledgement(deps, userId, profileId, request.resourceKey, contentHashes);
}

async function storeAcknowledgement(
  deps: DivergenceAckDeps,
  userId: string,
  profileId: string,
  resourceKey: string,
  contentHashes: string[]
): Promise<LibraryDivergenceAck> {
  const acknowledgedAtMs = deps.now();
  await deps.repository.upsert(userId, profileId, {
    resourceKey,
    divergenceKey: divergenceKeyFor(contentHashes),
    contentHashes,
    acknowledgedAtMs,
  });
  return { resourceKey, contentHashes, acknowledgedAtMs };
}

export async function forgetDivergenceAck(
  userId: string,
  resourceKey: string,
  overrides: Partial<DivergenceAckDeps> = {}
): Promise<void> {
  const deps = resolveDeps(overrides);
  const profileId = resolveActiveProfileId({ userId });
  await deps.repository.remove(userId, profileId, [resourceKey]);
}

/**
 * The distinct readable versions of each resource across every copy handed in.
 * Callers pass one entry per machine holding the resource. An unreadable
 * copy excludes that resource's entire hash set from acknowledgement checks
 * until all its copies can be read.
 */
function readableVersionsByKey(
  resources: readonly LibraryResource[]
): Map<string, ContentVersion<VersionedCopy>[]> {
  const copies = new Map<string, VersionedCopy[]>();
  const incomplete = new Set<string>();
  for (const resource of resources) {
    if (incomplete.has(resource.key)) continue;
    if (findUnverifiedLibraryCopy(resource)) {
      incomplete.add(resource.key);
      copies.delete(resource.key);
      continue;
    }
    copies.set(resource.key, [...(copies.get(resource.key) ?? []), ...readableCopies(resource)]);
  }
  return new Map([...copies].map(([key, found]) => [key, groupByVersion(found)] as const));
}

export interface AcknowledgedKeysOptions {
  /**
   * False when a machine in scope could not be scanned. Its copies are missing
   * from `resources`, so a hash set that looks changed may only be incomplete,
   * and one that looks unchanged may hide a new version: no acknowledgement is
   * honoured for this answer, and none is deleted either.
   */
  readonly complete?: boolean;
}

/**
 * A version is accepted under its own hash or under the hash of any of its
 * files: records made while copies were told apart by file hold the latter.
 */
function acceptsAll(
  record: DivergenceAckRecord,
  versions: readonly ContentVersion<VersionedCopy>[]
): boolean {
  const accepted = new Set(record.contentHashes);
  return versions.every(
    ({ version, members }) =>
      accepted.has(version) || members.some(({ contentHash }) => accepted.has(contentHash))
  );
}

/**
 * Which of these resources the user has already accepted as divergent, dropping
 * acknowledgements whose content has moved on. Pruning here rather than on a
 * schedule keeps "the flag returns when the content changes again" true without
 * a background job that could lag behind the next scan.
 *
 * `resources` may hold several entries per key, one per machine scanned; they
 * are compared as one merged set of versions. Only a version the user never
 * accepted retires a row: a missing one may be on a machine this caller did not
 * ask about.
 *
 * @example
 * const kept = await acknowledgedResourceKeys(userId, [onLocal, onRemote]);
 */
export async function acknowledgedResourceKeys(
  userId: string,
  resources: readonly LibraryResource[],
  overrides: Partial<DivergenceAckDeps> = {},
  options: AcknowledgedKeysOptions = {}
): Promise<ReadonlySet<string>> {
  const deps = resolveDeps(overrides);
  const profileId = resolveActiveProfileId({ userId });
  const complete = options.complete !== false;
  const versionsByKey = readableVersionsByKey(resources);
  const records = await deps.repository.listFor(userId, profileId, [...versionsByKey.keys()]);

  const current = new Set<string>();
  const expired: string[] = [];
  for (const record of records) {
    const versions = versionsByKey.get(record.resourceKey) ?? [];
    if (!acceptsAll(record, versions)) {
      expired.push(record.resourceKey);
      continue;
    }
    // A match over an incomplete scan proves nothing: the machine that could
    // not answer may hold a version the user never accepted.
    if (complete && versions.length > 1) current.add(record.resourceKey);
  }
  if (complete) await deps.repository.remove(userId, profileId, expired);
  return current;
}

/**
 * Marks the divergent resources of one machine's scan that the user decided to
 * keep different. Reads only: a page view never retires an acknowledgement.
 *
 * @example
 * const resources = await markKeptDifferent(userId, scan.resources);
 */
export async function markKeptDifferent(
  userId: string,
  resources: readonly LibraryResource[],
  overrides: Partial<DivergenceAckDeps> = {}
): Promise<LibraryResource[]> {
  const divergent = resources.filter(({ divergence }) => divergence === 'divergent');
  if (divergent.length === 0) return [...resources];
  const deps = resolveDeps(overrides);
  const versionsByKey = readableVersionsByKey(divergent);
  const records = await deps.repository.listFor(userId, resolveActiveProfileId({ userId }), [
    ...versionsByKey.keys(),
  ]);
  const kept = new Set(
    records
      .filter((record) => acceptsAll(record, versionsByKey.get(record.resourceKey) ?? []))
      .map(({ resourceKey }) => resourceKey)
  );
  return resources.map((resource) =>
    kept.has(resource.key) ? { ...resource, keptDifferent: true as const } : resource
  );
}

function normalizeHashes(contentHashes: readonly string[]): string[] {
  return [...new Set(contentHashes)].sort(compareText);
}
