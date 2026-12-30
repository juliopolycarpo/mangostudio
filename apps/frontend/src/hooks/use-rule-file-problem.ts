import { useQuery } from '@tanstack/react-query';

import { client } from '@/lib/api-client';
import { ApiError, unwrapApi } from '@/lib/utils';

/**
 * Why the hub cannot read the rule file at `path`, in the hub's words, or
 * undefined when it can. Pass an empty path to ask nothing.
 *
 * Only an answer about the file counts: an unreachable hub says nothing about it.
 *
 * @example
 * const problem = useRuleFileProblem(editing ? '' : savedPath);
 */
export function useRuleFileProblem(path: string): string | undefined {
  const { error } = useQuery({
    queryKey: ['rule-file-preview', path],
    queryFn: async () => {
      await unwrapApi(client.api.settings['rule-files'].preview.post({ path }));
      return null;
    },
    enabled: path !== '',
    retry: false,
    // The usual answer to "not found" is to create the file in an editor and come back.
    refetchOnWindowFocus: 'always',
  });
  if (path === '' || !(error instanceof ApiError)) return undefined;
  return error.code === 'NOT_FOUND' || error.code === 'VALIDATION' ? error.message : undefined;
}
