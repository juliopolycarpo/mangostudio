import { useState } from 'react';

import { Input } from '@/components/ui/Input';
import { isComposingKey } from '@/lib/keyboard';
import { useCommitOnLeave } from '@/lib/page-leave';

interface CommitNumberInputProps {
  id: string;
  value: number | '';
  onCommit: (value: number) => void;
  min?: number;
  max?: number;
  disabled?: boolean;
  normalize?: (value: number) => number;
  /** Moves a number outside `min`..`max` to the nearest end instead of dropping it. */
  clamp?: boolean;
  /** For a setting that can be unset: called when the field is emptied. Without it, emptying restores `value`. */
  onClear?: () => void;
  placeholder?: string;
}

/**
 * Keep a number draft local until blur or Enter. Escape restores the committed value.
 *
 * @example
 * <CommitNumberInput id="timeout" value={30} min={5} onCommit={saveTimeout} />
 */
export function CommitNumberInput({
  id,
  value,
  onCommit,
  min,
  max,
  disabled,
  normalize,
  clamp = false,
  onClear,
  placeholder,
}: CommitNumberInputProps) {
  const [draft, setDraft] = useState<string>();

  const commit = () => {
    setDraft(undefined);
    if (disabled || draft === undefined) return;
    if (draft.trim() === '') {
      if (value !== '') onClear?.();
      return;
    }
    const number = Number(draft);
    if (!Number.isFinite(number)) return;
    let next = normalize?.(number) ?? number;
    if (clamp) next = Math.min(max ?? next, Math.max(min ?? next, next));
    if (min !== undefined && next < min) return;
    if (max !== undefined && next > max) return;
    if (next !== value) onCommit(next);
  };
  useCommitOnLeave(commit);

  return (
    <Input
      id={id}
      type="number"
      min={min}
      max={max}
      step={1}
      value={draft ?? value}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (isComposingKey(event.nativeEvent)) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          commit();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          setDraft(undefined);
        }
      }}
      disabled={disabled}
      placeholder={placeholder}
      className="w-32 text-center"
    />
  );
}
