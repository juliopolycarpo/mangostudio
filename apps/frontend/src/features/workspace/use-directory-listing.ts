import type { ValidatePathResponse } from '@mangostudio/shared/workspaces';
import { queryOptions, skipToken, useQuery } from '@tanstack/react-query';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

const workspaceDirectoryKeys = {
  all: ['workspace-directories'] as const,
  listing: (path?: string, scope?: DirectoryScope) =>
    [
      ...workspaceDirectoryKeys.all,
      scope?.chatId ?? null,
      scope?.environmentId ?? null,
      path ?? null,
    ] as const,
  validation: (path?: string, scope?: DirectoryScope) =>
    [
      ...workspaceDirectoryKeys.all,
      'validation',
      scope?.chatId ?? null,
      scope?.environmentId ?? null,
      path ?? null,
    ] as const,
};

/**
 * Which machine to browse. A chat names it through its own environment; an
 * environment names it directly, for a picker opened before any chat exists.
 *
 * A caller with a chat passes that chat's environment too: the chat can move to
 * another machine, and without the environment in the key the folders of the
 * previous machine would answer for the new one. Only the chat is sent, because
 * the endpoint refuses both at once.
 */
export interface DirectoryScope {
  readonly chatId?: string;
  readonly environmentId?: string;
}

function scopeQuery(scope: DirectoryScope | undefined): DirectoryScope {
  if (scope?.chatId) return { chatId: scope.chatId };
  return scope?.environmentId ? { environmentId: scope.environmentId } : {};
}

function directoryListingQueryOptions(path?: string, scope?: DirectoryScope) {
  return queryOptions({
    queryKey: workspaceDirectoryKeys.listing(path, scope),
    queryFn: async () => {
      const query = {
        ...(path ? { path } : {}),
        ...scopeQuery(scope),
      };
      return unwrapApi(client.api.workspace.fs.get({ query }));
    },
  });
}

export function useDirectoryListing(
  path: string | undefined,
  enabled: boolean,
  scope?: DirectoryScope
) {
  return useQuery({ ...directoryListingQueryOptions(path, scope), enabled });
}

export function validateWorkspacePath(
  path: string,
  scope?: DirectoryScope
): Promise<ValidatePathResponse> {
  return unwrapApi(
    client.api.workspace.fs.validate.post({
      path,
      ...scopeQuery(scope),
    })
  );
}

/**
 * Whether a folder chosen earlier can still be used, as its machine says now.
 * Idle without a path. A failed request is an error of the query, not an answer
 * about the folder: `data.ok === false` is the only "no".
 *
 * // Usage: const check = useWorkspacePathValidation(state.workdir, { environmentId });
 */
export function useWorkspacePathValidation(path: string | undefined, scope?: DirectoryScope) {
  return useQuery({
    queryKey: workspaceDirectoryKeys.validation(path, scope),
    queryFn: path === undefined ? skipToken : () => validateWorkspacePath(path, scope),
  });
}
