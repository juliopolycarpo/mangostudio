import { useQuery } from '@tanstack/react-query';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export interface SignUpAvailability {
  /** The hub has not answered yet. */
  readonly pending: boolean;
  /**
   * The hub answered that it takes no new account. False when it could not be
   * asked: the form then stays, and the sign-up itself says what is wrong.
   */
  readonly closed: boolean;
}

/**
 * Whether the hub takes new accounts, for the pages shown before sign-in.
 *
 * Never served from the cache: the first sign-up closes the hub, and the same tab
 * may come back to the sign-in page right after it.
 *
 * // Usage: const signUp = useSignUpStatus();
 */
export function useSignUpStatus(): SignUpAvailability {
  const { data, isPending } = useQuery({
    queryKey: ['auth', 'sign-up-status'],
    queryFn: () => unwrapApi(client.api.auth['sign-up-status'].get()),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  return { pending: isPending, closed: data?.open === false };
}
