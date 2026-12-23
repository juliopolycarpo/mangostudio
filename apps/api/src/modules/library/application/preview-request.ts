/**
 * What propagation and removal previews read out of a request, and the inputs
 * both derive from it. Only the parts that are the same rule live here: each
 * operation keeps its own blocked reasons, divergence verdict and token payload.
 */

import { libraryLocationsFor } from '@mangostudio/shared/app-settings';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import {
  enabledLibraryLocations,
  type LibraryLocationId,
  type LibraryResourceRef,
  parseResourceKey,
} from '@mangostudio/shared/library';
import { getLibraryLocation, type LocationDefinition } from '@mangostudio/shared/library/host';

import { getDb } from '../../../db/database';
import { assertRequestedProfileId, ProfileMismatchError } from '../../../lib/profile-context';
import { getAppSettings } from '../../app-settings/application/app-settings-service';
import { LibraryRequestError } from '../domain/library-request-error';
import type { LibraryStateSlice } from './preview-state';

/**
 * The active profile, refusing a request that names a different one with a 400.
 *
 * @example
 * const profileId = requireActiveProfileId(userId, request.profileId);
 */
export function requireActiveProfileId(userId: string, requested: string | undefined) {
  try {
    return assertRequestedProfileId(requested, { userId });
  } catch (error) {
    if (error instanceof ProfileMismatchError) {
      throw new LibraryRequestError(400, error.message);
    }
    throw error;
  }
}

/** Deduplicates while preserving request order, so the response is predictable. */
export function parseRequestedResources(keys: readonly string[]): Map<string, LibraryResourceRef> {
  const refs = new Map<string, LibraryResourceRef>();
  for (const key of keys) {
    const ref = parseResourceKey(key);
    if (!ref) throw new LibraryRequestError(422, `Invalid library resource key: "${key}".`);
    refs.set(key, ref);
  }
  return refs;
}

/** Registry definitions of the requested locations, deduplicated in request order. */
export function parseRequestedLocations(ids: readonly LibraryLocationId[]): LocationDefinition[] {
  const locations = new Map<LibraryLocationId, LocationDefinition>();
  for (const id of ids) {
    const location = getLibraryLocation(id);
    if (!location) throw new LibraryRequestError(422, `Unknown library location: "${id}".`);
    locations.set(id, location);
  }
  return [...locations.values()];
}

/**
 * Machines in scope, deduplicated, order preserved. Omitting the field means
 * Local alone — the only thing a client written before machines were selectable
 * could have meant.
 */
export function parseRequestedEnvironments(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) return [LOCAL_ENVIRONMENT_ID];
  return [...new Set(ids)];
}

/**
 * The home locations this user enabled.
 *
 * Every propagation destination and removal target is home-scoped: v1 defines
 * no workspace location, and writing into a repository is a consent question
 * this seam deliberately does not answer.
 */
export async function enabledHomeLocationIds(
  userId: string
): Promise<ReadonlySet<LibraryLocationId>> {
  return enabledLibraryLocations(
    libraryLocationsFor(await getAppSettings(getDb(), userId)),
    'home'
  );
}

/**
 * The state-hash input for each machine, narrowed to the requested locations:
 * hashing every location a machine reports would make an unrelated directory
 * appearing elsewhere invalidate a preview that never mentioned it.
 *
 * @example
 * const stateHash = hashLibraryState(stateSlicesFor(snapshots, locations));
 */
export function stateSlicesFor(
  snapshots: readonly LibraryStateSlice[],
  locations: readonly LocationDefinition[]
): LibraryStateSlice[] {
  return snapshots.map((snapshot) => ({
    environmentId: snapshot.environmentId,
    resources: snapshot.resources,
    statuses: new Map(
      locations.flatMap((location) => {
        const status = snapshot.statuses.get(location.id);
        return status ? [[location.id, status] as const] : [];
      })
    ),
  }));
}
