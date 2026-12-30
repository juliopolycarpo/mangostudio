/**
 * What the header shows in place of the breadcrumb for a chat that has messages
 * but no folder. Such a chat is never asked for one, so this is where it gets one.
 *
 * // Usage: <ChooseWorkdirButton onClick={openWorkdirPicker} />
 */

import { FolderOpen } from 'lucide-react';

import { Button } from '@/components/ui/Button';
import { useI18n } from '@/hooks/use-i18n';
import { ICON_SM } from '@/lib/icon-sizes';

export function ChooseWorkdirButton({ onClick }: { readonly onClick: () => void }) {
  const { t } = useI18n();
  return (
    <Button type="button" variant="subtle" size="sm" onClick={onClick}>
      <FolderOpen size={ICON_SM} aria-hidden="true" />
      {t.workspace.chooseWorkdir}
    </Button>
  );
}
