/**
 * Library mutations: rescan, the propagation preview/apply/undo triple, removal,
 * and taking back a "keep them different". The wizard's apply records that choice.
 *
 * A 409 from apply is not a bug to swallow — it means the disk moved between
 * the preview and the button, which is exactly the case the state hash exists
 * to catch — so it is surfaced as a typed result the wizard can act on rather
 * than a thrown error the UI would report as a generic failure.
 */

import { ERROR_CODES } from '@mangostudio/shared/errors';
import type {
  LibraryScanResult,
  PropagationApply,
  PropagationApplyRequest,
  PropagationPreview,
  PropagationPreviewRequest,
  PropagationUndo,
  RemovalApply,
  RemovalApplyRequest,
  RemovalPreview,
  RemovalPreviewRequest,
} from '@mangostudio/shared/library';

import { client } from '@/lib/api-client';
import { ApiError, unwrapApi } from '@/lib/utils';

import { libraryEnvironmentSearch } from './queries';

export type PropagationApplyResult =
  | { readonly outcome: 'applied'; readonly result: PropagationApply }
  /** The preview no longer describes the disk; the only fix is to preview again. */
  | { readonly outcome: 'stale' };

export type RemovalApplyResult =
  | { readonly outcome: 'removed'; readonly result: RemovalApply }
  | { readonly outcome: 'stale' }
  /**
   * The request would leave no copy of a resource anywhere and did not say so.
   * The wizard gates on this, so reaching it means the two disagreed about what
   * is left on disk — which is the user's cue to look again, not a bug to hide.
   */
  | { readonly outcome: 'last-copy-unacknowledged' };

interface EdenErrorLike {
  readonly status?: number;
  readonly value?: unknown;
}

export function rescanLibrary(force: boolean, environmentId?: string): Promise<LibraryScanResult> {
  return unwrapApi(
    client.api.library.rescan.post(undefined, {
      query: {
        force: force ? 'true' : 'false',
        ...libraryEnvironmentSearch(environmentId),
      },
    })
  );
}

/** Withdraws "keep them different" for a resource, on every machine. */
export async function forgetKeptDifferent(resourceKey: string): Promise<void> {
  await unwrapApi(client.api.library.divergence.acks({ key: resourceKey }).delete());
}

export function previewPropagation(
  request: PropagationPreviewRequest
): Promise<PropagationPreview> {
  return unwrapApi(client.api.library.propagate.preview.post(request));
}

export async function applyPropagation(
  request: PropagationApplyRequest
): Promise<PropagationApplyResult> {
  const { data, error } = await client.api.library.propagate.apply.post(request);
  if (error) {
    if ((error as EdenErrorLike).status === 409) return { outcome: 'stale' };
    throw new ApiError(error.value);
  }
  return { outcome: 'applied', result: data as PropagationApply };
}

export function undoPropagation(
  backupId: string,
  environmentId?: string
): Promise<PropagationUndo> {
  return unwrapApi(
    client.api.library.propagate.undo.post({
      backupId,
      ...(environmentId !== undefined && { environmentId }),
    })
  );
}

export function previewRemoval(request: RemovalPreviewRequest): Promise<RemovalPreview> {
  return unwrapApi(client.api.library.removal.preview.post(request));
}

export async function applyRemoval(request: RemovalApplyRequest): Promise<RemovalApplyResult> {
  const { data, error } = await client.api.library.removal.apply.post(request);
  if (error) {
    if ((error as EdenErrorLike).status === 409) return { outcome: 'stale' };
    const failure = new ApiError(error.value);
    if (failure.code === ERROR_CODES.LAST_COPY_UNACKNOWLEDGED) {
      return { outcome: 'last-copy-unacknowledged' };
    }
    throw failure;
  }
  return { outcome: 'removed', result: data as RemovalApply };
}

/**
 * Deletes one retained backup set. The explicit counterpart to pinning: a set
 * holding someone's only copy of a resource is never evicted automatically, so
 * reclaiming that disk has to be something the user asks for by name.
 */
export async function purgeBackup(backupId: string, environmentId?: string): Promise<void> {
  await unwrapApi(
    client.api.library.propagate.backups({ backupId }).delete(undefined, {
      query: environmentId === undefined ? {} : { environmentId },
    })
  );
}
