import { useState } from 'react';

import { Textarea } from '@/components/ui/Textarea';

interface StringListInputProps {
  id: string;
  value: readonly string[];
  onChange: (value: string[]) => void;
  disabled: boolean;
}

function parseLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * A list edited as one entry per line.
 *
 * The list cannot hold the line break the user just typed, so the text itself is
 * kept while it still says the same as `value`. Rebuilding it from `value` on
 * every keystroke erased the break and joined two entries into one.
 *
 * @example
 * <StringListInput id="denied" value={['PATH']} onChange={saveDenied} disabled={false} />
 */
export function StringListInput({ id, value, onChange, disabled }: StringListInputProps) {
  const [draft, setDraft] = useState<string>();
  const text = value.join('\n');
  // A rolled-back save or another tab's write replaces what was being typed.
  const shown = draft !== undefined && parseLines(draft).join('\n') === text ? draft : text;

  return (
    <Textarea
      id={id}
      value={shown}
      onChange={(event) => {
        setDraft(event.target.value);
        onChange(parseLines(event.target.value));
      }}
      onBlur={() => setDraft(undefined)}
      disabled={disabled}
      rows={4}
    />
  );
}
