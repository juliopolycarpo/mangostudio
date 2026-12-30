/** Splits a command line into its words, for reading it and never for running it. */

/** A word with its quotes removed. */
export interface ScriptWord {
  text: string;
  /** It was quoted, so its text may be a script of its own, as in `bash -c "…"`. */
  quoted: boolean;
}

export interface ScriptParts {
  /** The commands of the script; an option and its value are always in the same one. */
  commands: ScriptWord[][];
  /** The scripts inside `$(…)` and backticks. Their text also stays in the word around them. */
  substitutions: string[];
}

/** `,`, `[` and `]` are here for printed lists such as `["curl", "--token", "x"]`. */
const WORD_END = /[\s,[\]<>]/;
const COMMAND_END = /[;&|()`]/;
const ESCAPABLE = /[\s,[\]<>;&|()`"'\\$]/;

/**
 * Splits a script at shell, `cmd` and printed-list separators. It accepts any text:
 * a quote without its partner is left out, a parenthesis without it separates. One
 * pass over the text, whatever is in it.
 *
 * @example
 * splitScript('A=1 run "x y"; next').commands.length; // 2
 */
export function splitScript(script: string): ScriptParts {
  const commands: ScriptWord[][] = [];
  const substitutions: string[] = [];
  const closingParentheses = matchParentheses(script);
  /** Quote characters that have no partner in the rest of the script. */
  const unpaired = new Set<string>();
  let command: ScriptWord[] = [];
  let word: ScriptWord | undefined;

  const append = (text: string, quoted = false) => {
    word ??= { text: '', quoted: false };
    word.text += text;
    word.quoted ||= quoted;
  };
  const endWord = () => {
    if (word) command.push(word);
    word = undefined;
  };
  const endCommand = () => {
    endWord();
    if (command.length > 0) commands.push(command);
    command = [];
  };

  for (let index = 0; index < script.length; index += 1) {
    const char = script.charAt(index);
    const next = script.charAt(index + 1);

    if (char === '\\' && ESCAPABLE.test(next)) {
      // A line that goes on is no part of a word; an escaped quote opens one a level down.
      if (next !== '\n') append(next, next === '"' || next === "'");
      index += 1;
      continue;
    }
    if (char === '$' && (next === "'" || next === '"')) continue; // `$'…'` is a quote too.

    if ((char === '"' || char === "'" || char === '`') && !unpaired.has(char)) {
      const end = findClosingQuote(script, index);
      if (end === -1) {
        unpaired.add(char);
      } else {
        const inside = script.slice(index + 1, end);
        if (char === '`') {
          substitutions.push(inside);
          append(script.slice(index, end + 1));
        } else {
          append(char === '"' ? inside.replace(/\\(["\\$`])/g, '$1') : inside, true);
        }
        index = end;
        continue;
      }
    }

    const closing = char === '$' && next === '(' ? closingParentheses.get(index + 1) : undefined;
    if (closing !== undefined) {
      substitutions.push(script.slice(index + 2, closing));
      append(script.slice(index, closing + 1));
      index = closing;
    } else if (COMMAND_END.test(char)) endCommand();
    else if (WORD_END.test(char)) endWord();
    else if (unpaired.has(char)) continue;
    else append(char);
  }
  endCommand();
  return { commands, substitutions };
}

/** Whether a text has anything that {@link splitScript} would take apart. */
export function isMoreThanOneWord(text: string): boolean {
  return /[\s,[\]<>;&|()`"']/.test(text);
}

/** The place of every `)` by the place of its `(`. */
function matchParentheses(script: string): Map<number, number> {
  const pairs = new Map<number, number>();
  const open: number[] = [];
  for (let index = 0; index < script.length; index += 1) {
    const char = script.charAt(index);
    if (char === '(') open.push(index);
    const start = char === ')' ? open.pop() : undefined;
    if (start !== undefined) pairs.set(start, index);
  }
  return pairs;
}

function findClosingQuote(script: string, start: number): number {
  const quote = script.charAt(start);
  if (quote === "'") return script.indexOf(quote, start + 1);
  for (let index = start + 1; index < script.length; index += 1) {
    if (script.charAt(index) === '\\') index += 1;
    else if (script.charAt(index) === quote) return index;
  }
  return -1;
}
