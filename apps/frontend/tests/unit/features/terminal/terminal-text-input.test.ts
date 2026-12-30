import { describe, expect, it } from 'bun:test';

import { sendTextWithoutKeys } from '../../../../src/features/terminal/terminal-text-input';

function terminalWithField() {
  const textarea = document.createElement('textarea');
  const sent: string[] = [];
  sendTextWithoutKeys({ textarea, input: (data) => sent.push(data) });
  const key = (type: string, keyCode = 65) => {
    const event = new KeyboardEvent(type, { key: 'a' });
    Object.defineProperty(event, 'keyCode', { value: keyCode });
    textarea.dispatchEvent(event);
  };
  const input = (data: string, init: InputEventInit = {}) =>
    textarea.dispatchEvent(new InputEvent('input', { data, inputType: 'insertText', ...init }));
  return { sent, key, input };
}

describe('sendTextWithoutKeys', () => {
  it('sends text that no key press came before, also between typed letters', () => {
    const { sent, key, input } = terminalWithField();
    input('🙂');
    key('keydown');
    key('keypress');
    input('a');
    input('ã');
    expect(sent).toEqual(['🙂', 'ã']);
  });

  it('leaves the letters of keys to xterm when a second key goes down before the first is up', () => {
    const { sent, key, input } = terminalWithField();
    key('keydown');
    key('keypress');
    input('a');
    key('keydown', 66);
    key('keyup');
    key('keypress', 66);
    input('b');
    expect(sent).toEqual([]);
  });

  it('leaves an input method that takes the keys, and a composition, to xterm', () => {
    const { sent, key, input } = terminalWithField();
    key('keydown', 229);
    input('か');
    key('keyup');
    input('かな', { isComposing: true });
    input('かな', { inputType: 'insertCompositionText' });
    expect(sent).toEqual([]);
  });

  it('leaves a paste to xterm', () => {
    const { sent, input } = terminalWithField();
    input('pasted', { inputType: 'insertFromPaste' });
    expect(sent).toEqual([]);
  });
});
