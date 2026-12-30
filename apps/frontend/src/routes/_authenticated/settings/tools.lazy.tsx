import { createLazyFileRoute } from '@tanstack/react-router';

import { ToolSettingsPage } from '@/features/settings/tools';

export const Route = createLazyFileRoute('/_authenticated/settings/tools')({
  component: ToolSettingsPage,
});
