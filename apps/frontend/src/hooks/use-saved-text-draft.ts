import { useRef, useState } from 'react';

import { useCommitOnLeave } from '@/lib/page-leave';

const TEXT_SAVE_PAUSE_MS = 300;

/**
 * A text field bound to a saved value: what is typed is held here, saved after a
 * pause (and at once on leaving), and dropped only when the field is left with
 * that text saved.
 *
 * Binding the field to the saved value instead moves the caret to the end on every
 * late update, and lets a refetch replace what is being typed. `save` must reject
 * when the text was not stored; the text then stays in the field and `failed` is set.
 *
 * @example
 * const field = useSavedTextDraft(settings.prompt, savePrompt);
 * <Textarea {...field.props} />
 */
export function useSavedTextDraft(saved: string, save: (text: string) => unknown) {
  const [draft, setDraft] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [focused, setFocused] = useState(false);
  // Refs beside the state: the leave handlers and the save's answer read them
  // without waiting for a render.
  const draftRef = useRef<string | undefined>(undefined);
  const focusedRef = useRef(false);
  /** The text last handed to `save`, and not refused since. */
  const sentRef = useRef<string | undefined>(undefined);
  const confirmedRef = useRef<string | undefined>(undefined);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const hold = (text: string | undefined) => {
    draftRef.current = text;
    setDraft(text);
  };

  const drop = () => {
    clearTimeout(timerRef.current);
    sentRef.current = undefined;
    confirmedRef.current = undefined;
    setFailed(false);
    hold(undefined);
  };

  const dropIfDone = () => {
    if (!focusedRef.current && draftRef.current === confirmedRef.current) drop();
  };

  const send = async () => {
    clearTimeout(timerRef.current);
    const text = draftRef.current;
    if (text === undefined || text === sentRef.current) return;
    sentRef.current = text;
    try {
      await save(text);
    } catch {
      // A refusal of older text says nothing about what is in the field now.
      if (draftRef.current !== text) return;
      sentRef.current = undefined;
      setFailed(true);
      return;
    }
    confirmedRef.current = text;
    if (draftRef.current === text) setFailed(false);
    dropIfDone();
  };

  useCommitOnLeave(() => void send());

  return {
    failed,
    /** The field has focus, so its text is not yet what the user means to keep. */
    focused,
    /** Forget the draft, for a control that replaces the text (Reset to default). */
    drop,
    props: {
      value: draft ?? saved,
      onChange: (event: { target: { value: string } }) => {
        hold(event.target.value);
        clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => void send(), TEXT_SAVE_PAUSE_MS);
      },
      onFocus: () => {
        focusedRef.current = true;
        setFocused(true);
      },
      onBlur: () => {
        focusedRef.current = false;
        setFocused(false);
        void send();
        dropIfDone();
      },
    },
  };
}
