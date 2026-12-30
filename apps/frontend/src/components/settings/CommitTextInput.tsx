import { useState } from 'react';

import { Input } from '@/components/ui/Input';
import { isComposingKey } from '@/lib/keyboard';
import { useCommitOnLeave } from '@/lib/page-leave';

interface CommitTextInputProps {
  id: string;
  value: string;
  onCommit: (value: string) => void;
  /** Why `value` cannot be saved, or undefined when it can. */
  problemWith: (value: string) => string | undefined;
  disabled?: boolean;
}

/**
 * Keep a text draft local until blur or Enter, for a value that is wrong while it is half typed.
 * A refused draft stays in the field with the reason under it; Escape restores the saved value.
 *
 * @example
 * <CommitTextInput id="tz" value="UTC" problemWith={timezoneProblem} onCommit={saveTimezone} />
 */
export function CommitTextInput({
  id,
  value,
  onCommit,
  problemWith,
  disabled,
}: CommitTextInputProps) {
  const [draft, setDraft] = useState<string>();
  const [problem, setProblem] = useState<string>();

  const reset = () => {
    setDraft(undefined);
    setProblem(undefined);
  };

  const commit = () => {
    if (disabled || draft === undefined) return;
    const next = draft.trim();
    const nextProblem = problemWith(next);
    setProblem(nextProblem);
    if (nextProblem) return;
    setDraft(undefined);
    if (next !== value) onCommit(next);
  };
  useCommitOnLeave(commit);

  return (
    <Input
      id={id}
      type="text"
      value={draft ?? value}
      error={problem}
      onChange={(event) => {
        setDraft(event.target.value);
        setProblem(undefined);
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (isComposingKey(event.nativeEvent)) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          commit();
        } else if (event.key === 'Escape' && draft !== undefined) {
          event.preventDefault();
          event.stopPropagation();
          reset();
        }
      }}
      disabled={disabled}
    />
  );
}
