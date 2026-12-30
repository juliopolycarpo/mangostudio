import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';

/** Said under a text field whose last save failed; the field still shows the typed text. */
export function UnsavedTextNote({ shown }: { readonly shown: boolean }) {
  const { t } = useI18n(settingsMessages);
  if (!shown) return null;
  return (
    <p role="alert" className="mt-1 text-xs text-danger">
      {t.settings.autoSave.textKept}
    </p>
  );
}
