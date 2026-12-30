import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';

interface EditConflictNoticeProps {
  /** Replaces the draft with what is stored now. */
  readonly onLoadSaved: () => void;
  /** Keeps the edited fields and takes the stored value of every other one. */
  readonly onKeepMine: () => void;
}

/**
 * Said over a form with unsaved edits when what it edits was saved somewhere else. The draft
 * stays as typed until the user picks one of the two ways out, and a save is refused until then.
 *
 * // Usage: {hasNewerVersion && <EditConflictNotice onLoadSaved={reload} onKeepMine={rebase} />}
 */
export function EditConflictNotice({ onLoadSaved, onKeepMine }: EditConflictNoticeProps) {
  const { t } = useI18n(settingsMessages);
  const s = t.settings.editConflict;
  return (
    <Callout tone="warning" title={s.title} role="alert">
      <p>{s.description}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={onKeepMine}>
          {s.keepMine}
        </Button>
        <Button type="button" variant="secondary" size="sm" onClick={onLoadSaved}>
          {s.loadSaved}
        </Button>
      </div>
    </Callout>
  );
}
