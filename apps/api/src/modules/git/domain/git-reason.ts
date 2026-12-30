import { withoutUrlSecrets } from '../../../lib/credential-policy';
import { withoutKeys } from '../../../lib/without-keys';

const LINES_AT_START = 3;
const LINES_AT_END = 4;
const LINE_LENGTH_AT_START = 79;
const LINE_LENGTH_AT_END = 40;
/** Terminal control characters left once the escape sequences are gone, except the line feed. */
const CONTROL_CHARACTERS = /[^\P{Cc}\n]/gu;

/**
 * What Git or a hook printed about a failure, as plain text short enough for a
 * notice: no colour codes, no URL logins or queries, no blank lines, and of long
 * output only the first three and the last four lines. Git explains itself in the
 * first lines and a hook sums up in its last ones.
 *
 * @example
 * gitReason('\x1b[31merror\x1b[0m: lint failed\n'); // 'error: lint failed'
 */
export function gitReason(output: string): string {
  // Keys first: they include a URL password with a "?" in it, which would look like a query.
  const lines = withoutUrlSecrets(withoutKeys(Bun.stripANSI(output)))
    .split(/\r?\n/)
    // A progress line rewrites itself after each carriage return; a terminal shows the last state.
    .map((line) => line.trimEnd().split('\r').at(-1) ?? '')
    .map((line) => line.replaceAll('\t', ' ').replace(CONTROL_CHARACTERS, '').trim())
    .filter(Boolean)
    .map(shortLine);
  // One line more than fits stays: the "…" would take its place without saving any.
  if (lines.length <= LINES_AT_START + LINES_AT_END + 1) return lines.join('\n');
  return [...lines.slice(0, LINES_AT_START), '…', ...lines.slice(-LINES_AT_END)].join('\n');
}

/** Cuts the middle: Git names a file by its long path and says after it what is wrong. */
function shortLine(line: string): string {
  const characters = Array.from(line);
  if (characters.length <= LINE_LENGTH_AT_START + 1 + LINE_LENGTH_AT_END) return line;
  const start = characters.slice(0, LINE_LENGTH_AT_START).join('');
  return `${start}…${characters.slice(-LINE_LENGTH_AT_END).join('')}`;
}
