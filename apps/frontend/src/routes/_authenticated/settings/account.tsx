import { createFileRoute } from '@tanstack/react-router';

import { accountSessionsQueryOptions } from '@/features/settings/account/queries';

export const Route = createFileRoute('/_authenticated/settings/account')({
  loader: ({ context: { queryClient } }) =>
    queryClient.prefetchQuery(accountSessionsQueryOptions()),
});
