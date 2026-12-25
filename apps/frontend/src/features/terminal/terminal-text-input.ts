import type { Terminal } from '@xterm/xterm';

/** The `keyCode` of a key that went to an input method, whose text xterm reads by itself. */
const INPUT_METHOD_KEY_CODE = 229;

/**
 * Sends text that reaches the terminal without a key press: from an emoji picker, dictation or
 * an input method that commits at once. xterm leaves it out in screen reader mode, because there
 * an ordinary key also puts its letter in the text field, and sending that again would double it.
 *
 * The two are told apart by the `keypress` that comes right before the letter of a key.
 *
 * @example
 * term.open(container);
 * sendTextWithoutKeys(term);
 */
export function sendTextWithoutKeys(term: Pick<Terminal, 'textarea' | 'input'>): void {
  const field = term.textarea;
  if (!field) return;
  let handledElsewhere = false;

  field.addEventListener('keydown', (event) => {
    handledElsewhere = event.keyCode === INPUT_METHOD_KEY_CODE;
  });
  field.addEventListener('keypress', () => {
    handledElsewhere = true;
  });
  field.addEventListener('keyup', () => {
    handledElsewhere = false;
  });
  field.addEventListener('input', (event) => {
    const { data, inputType, isComposing } = event as InputEvent;
    const typed = handledElsewhere;
    handledElsewhere = false;
    if (inputType === 'insertText' && data && !typed && !isComposing) term.input(data);
  });
}
