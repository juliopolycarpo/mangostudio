/**
 * Lets programs copy to the user's clipboard with OSC 52, and never read it.
 *
 * The bytes on screen can come from any program, printed file or remote machine, so a request to
 * read gets no answer, as in most terminals. An empty answer is not harmless either: it repeats a
 * field of the request, which would type text of the sender's choice into the shell.
 *
 * @example
 * allowClipboardWrites(term);
 */

import { ClipboardAddon, type IClipboardProvider } from '@xterm/addon-clipboard';
import type { Terminal } from '@xterm/xterm';

import { writeClipboardText } from '@/lib/clipboard';

const CLIPBOARD_OSC = 52;

const writeOnlyClipboard: IClipboardProvider = {
  readText: () => '',
  // `selection` can name several targets (`cs`), and none means the clipboard, which is what tmux
  // sends. The add-on passes '' for a payload it cannot decode, which must not clear the clipboard.
  writeText: async (selection: string, text) => {
    const isForClipboard = selection === '' || selection.includes('c');
    if (isForClipboard && text !== '') await writeClipboardText(text);
  },
};

export function allowClipboardWrites(term: Terminal): void {
  term.loadAddon(new ClipboardAddon(undefined, writeOnlyClipboard));
  // Registered later, so xterm asks it first; true ends the sequence before the add-on answers.
  term.parser.registerOscHandler(CLIPBOARD_OSC, (data) => data.split(';')[1] === '?');
}
