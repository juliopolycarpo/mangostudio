/**
 * The open list behind `Select` and `ChipSelect`: their rows, and the scroll
 * that keeps the keyboard cursor in view. Each control keeps its own trigger
 * and panel, which share nothing (see `use-listbox-select.ts`).
 *
 * Usage:
 *   <ListboxOptions listId={listId} ariaLabel="Theme" value={value} options={options}
 *     activeIndex={activeIndex} onActivate={setActiveIndex} onCommit={commit} />
 */

import { Check } from 'lucide-react';
import { useEffect } from 'react';

import type { ListboxOption } from '@/hooks/use-listbox-select';
import { ICON_MD } from '@/lib/icon-sizes';
import { cn } from '@/lib/utils';

export interface RichListboxOption extends ListboxOption {
  /** A second line under the label: a model's provider, a hostname, a hint, a warning. */
  readonly description?: string;
}

interface ListboxOptionsProps {
  /** The listbox's id; row `n` is `${listId}-${n}`, which the trigger's `aria-activedescendant` names. */
  readonly listId: string;
  readonly ariaLabel?: string;
  readonly value: string;
  readonly options: readonly RichListboxOption[];
  readonly activeIndex: number;
  readonly onActivate: (index: number) => void;
  readonly onCommit: (option: RichListboxOption) => void;
}

export function ListboxOptions({
  listId,
  ariaLabel,
  value,
  options,
  activeIndex,
  onActivate,
  onCommit,
}: ListboxOptionsProps) {
  // Focus never leaves the trigger, so nothing scrolls the panel on its own:
  // past the last visible row of a capped list the cursor moves and the page
  // does not, which is the one thing the native popup always got right.
  // `nearest` is a no-op for a row already in view, so hovering does not yank
  // the list. `useId` values contain characters a CSS selector cannot carry,
  // hence `getElementById` rather than `querySelector`.
  useEffect(() => {
    if (activeIndex < 0) return;
    document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, listId]);

  return (
    <div
      id={listId}
      // eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- The custom listbox renders rich options a native select cannot contain.
      role="listbox"
      aria-label={ariaLabel}
      // A press moves focus to the row it lands on, and choosing removes that
      // row, which drops focus to `body`: behind the dialog the control is in.
      // Only the focus move is cancelled; the click still arrives.
      onMouseDown={(event) => event.preventDefault()}
    >
      {options.map((option, index) => {
        const isSelected = option.value === value;
        return (
          <button
            key={option.value}
            id={`${listId}-${index}`}
            type="button"
            // eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- The custom listbox option carries rich content and selection behavior.
            role="option"
            aria-selected={isSelected}
            // Focus stays on the trigger and the cursor travels by
            // `aria-activedescendant`, so the options must not also be
            // their own tab stops.
            tabIndex={-1}
            disabled={option.disabled}
            onClick={() => onCommit(option)}
            // A move, not an enter: a list that opens or scrolls under a resting pointer
            // enters a row too, and would take the cursor from the keyboard.
            onMouseMove={() => onActivate(index)}
            className={cn(
              'flex min-h-8 w-full items-start justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-sm text-fg transition-colors',
              // Browsers keep a press on a disabled button to themselves, so it has to
              // land on the listbox for the handler above to hold the focus.
              'disabled:pointer-events-none disabled:opacity-50',
              index === activeIndex && !option.disabled && 'bg-fill-hover',
              isSelected && 'bg-fill-selected'
            )}
          >
            <span className="min-w-0 flex-1">
              <span className={cn('block truncate', isSelected && 'font-medium')}>
                {option.label}
              </span>
              {option.description ? (
                <span className="mt-0.5 block text-xs leading-relaxed text-fg-muted">
                  {option.description}
                </span>
              ) : null}
            </span>
            {isSelected ? (
              <Check size={ICON_MD} className="mt-0.5 shrink-0 text-accent-fg" />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
