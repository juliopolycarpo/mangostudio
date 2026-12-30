/**
 * A list of editable rows with a remove button on each and an Add button under
 * them — the shape shared by a command's arguments and its key/value pairs.
 */

import { Plus, X } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';

import { SettingsField } from '@/components/settings/SettingsField';
import { Button } from '@/components/ui/Button';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { ICON_MD, ICON_SM } from '@/lib/icon-sizes';

interface EntryListProps<T> {
  readonly label: string;
  readonly hint?: string;
  readonly entries: readonly T[];
  /**
   * What the Add button adds ("Add argument"). The visible word is the same for every list on
   * the form, so this is its accessible name: three buttons all called "Add" say nothing.
   */
  readonly addLabel: string;
  /** Said in `fg-subtle` while the list is empty, so a lone Add button is not all there is. */
  readonly emptyLabel: string;
  /** The fields of one row, each in a `min-w-0 flex-1` box so the row shares its width. */
  readonly renderEntry: (entry: T, index: number) => ReactNode;
  readonly onAdd: () => void;
  readonly onRemove: (index: number) => void;
}

export function EntryList<T>({
  label,
  hint,
  entries,
  addLabel,
  emptyLabel,
  renderEntry,
  onAdd,
  onRemove,
}: EntryListProps<T>) {
  const { t } = useI18n(settingsMessages);
  const s = t.settings.mcp;
  const rowsRef = useRef<HTMLDivElement>(null);
  // Set by Add, so rows that arrive with a saved server do not take the focus.
  const focusNewRow = useRef(false);

  useEffect(() => {
    if (!focusNewRow.current) return;
    focusNewRow.current = false;
    rowsRef.current?.lastElementChild?.querySelector('input')?.focus();
  }, [entries.length]);

  return (
    <SettingsField label={label} hint={hint}>
      {entries.length === 0 ? (
        <p className="text-xs text-fg-subtle">{emptyLabel}</p>
      ) : (
        <div ref={rowsRef} className="space-y-2">
          {entries.map((entry, index) => (
            // eslint-disable-next-line react/no-array-index-key -- rows have no stable identity while being typed
            <div key={index} className="flex items-center gap-2">
              {renderEntry(entry, index)}
              <Button
                type="button"
                variant="subtle"
                size="icon"
                aria-label={s.removeEntry}
                onClick={() => onRemove(index)}
              >
                <X size={ICON_MD} />
              </Button>
            </div>
          ))}
        </div>
      )}
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="self-start"
        aria-label={addLabel}
        onClick={() => {
          focusNewRow.current = true;
          onAdd();
        }}
      >
        <Plus size={ICON_SM} />
        {s.addEntry}
      </Button>
    </SettingsField>
  );
}
