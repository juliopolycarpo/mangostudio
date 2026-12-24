/** The longest text line, in characters, {@link createTextLineTee} lets pass unreported. */
const TEXT_LINE_MAX_CHARS = 1_048_576;

export interface TextLineTee {
  /** Takes decoded text, in any split. */
  readonly write: (text: string) => void;
  /** Flushes the unterminated line, if any, with a newline of its own. */
  readonly end: () => void;
}

/**
 * Passes decoded text to `output` a complete line at a time, so two pipes writing one log never
 * interleave inside a line. A line over `maxLineChars` is reported once with its length, flushed
 * as it stands and ended with a newline. Only the new text is searched for a newline, so a line
 * that spans many reads costs one pass, not one per read.
 * Example: const tee = createTextLineTee(writeLog, reportError); tee.write('a\nb'); tee.end();
 */
export function createTextLineTee(
  output: (text: string) => void,
  reportError: (message: string) => void,
  maxLineChars: number = TEXT_LINE_MAX_CHARS
): TextLineTee {
  let pieces: string[] = [];
  let pendingLength = 0;
  const hold = (text: string): void => {
    if (text === '') return;
    pieces.push(text);
    pendingLength += text.length;
  };
  const take = (): string => {
    const text = pieces.join('');
    pieces = [];
    pendingLength = 0;
    return text;
  };
  return {
    write: (text) => {
      const lastNewline = text.lastIndexOf('\n');
      if (lastNewline === -1) {
        hold(text);
      } else {
        output(take() + text.slice(0, lastNewline + 1));
        hold(text.slice(lastNewline + 1));
      }
      if (pendingLength > maxLineChars) {
        reportError(
          `Output line of ${pendingLength} characters exceeds the ${maxLineChars}-character limit; expected bounded text reporter lines`
        );
        output(`${take()}\n`);
      }
    },
    end: () => {
      if (pendingLength > 0) output(`${take()}\n`);
    },
  };
}
