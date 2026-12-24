/**
 * Keeps xterm.js from answering questions in replayed output.
 *
 * Programs ask the terminal things inside their output, and xterm answers through `onData`, the
 * same event a keystroke uses. Nothing in the text tells the two apart: Shift+F3 and a cursor
 * position report can both read `ESC [1;2R`. The parser does. It runs a handler and the built-in
 * one after it in a single call, so an answer always comes out in the same task as the question,
 * and a keystroke never does.
 *
 * @example
 * const replayAnswers = createReplayAnswers(term);
 * term.onData((data) => replayAnswers.isAnswering() || send(data));
 * replayAnswers.expectReplay(scrollbackBytes);
 * replayAnswers.write(chunk, acknowledge);
 */

import type { IFunctionIdentifier, Terminal } from '@xterm/xterm';

/** Every CSI sequence xterm.js 6 may answer; the last one reports focus when it is switched on. */
const ANSWERED_CSI: readonly IFunctionIdentifier[] = [
  { final: 'c' },
  { prefix: '>', final: 'c' },
  { final: 'n' },
  { prefix: '?', final: 'n' },
  { intermediates: '$', final: 'p' },
  { prefix: '?', intermediates: '$', final: 'p' },
  { final: 't' },
  { prefix: '?', final: 'h' },
];
/** Palette, foreground, background and cursor colour. */
const ANSWERED_OSC = [4, 10, 11, 12] as const;
const CLIPBOARD_OSC = 52;

export interface ReplayAnswers {
  /** The next `bytes` given to `write` are a replay; 0 when none is expected any more. */
  expectReplay(bytes: number): void;
  write(bytes: Uint8Array, onParsed: () => void): void;
  /** Whether the `onData` event being handled is the answer to a replayed question. */
  isAnswering(): boolean;
}

export function createReplayAnswers(term: Terminal): ReplayAnswers {
  let expectedBytes = 0;
  /** Whether the chunk the parser is reading, or reads next, belongs to a replay. */
  let parsingReplay = false;
  let answering = false;

  // Returns false so the built-in handler runs next, in this same call.
  const beforeAnswer = (): boolean => {
    answering = parsingReplay;
    if (answering) queueMicrotask(() => (answering = false));
    return false;
  };
  for (const id of ANSWERED_CSI) term.parser.registerCsiHandler(id, beforeAnswer);
  for (const ident of ANSWERED_OSC) term.parser.registerOscHandler(ident, beforeAnswer);
  term.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, beforeAnswer);
  // The clipboard is read asynchronously, so its answer cannot be recognised later. Skipping the
  // sequence also keeps a replay from putting an old copy back on the user's clipboard.
  term.parser.registerOscHandler(CLIPBOARD_OSC, () => parsingReplay);

  return {
    expectReplay(bytes) {
      expectedBytes = bytes;
    },
    write(bytes, onParsed) {
      if (expectedBytes > 0) {
        expectedBytes = Math.max(0, expectedBytes - bytes.byteLength);
        // Parsing is queued, so the mark is queued in front of the chunk it describes.
        term.write('', () => (parsingReplay = true));
      }
      term.write(bytes, () => {
        parsingReplay = false;
        onParsed();
      });
    },
    isAnswering: () => answering,
  };
}
