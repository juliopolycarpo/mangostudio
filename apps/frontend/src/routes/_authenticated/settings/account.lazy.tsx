import { createLazyFileRoute } from '@tanstack/react-router';

import { AccountSettingsPage } from '@/features/settings/account';

export const Route = createLazyFileRoute('/_authenticated/settings/account')({
  component: AccountSettingsPage,
});
