/**
 * Shell rendering for an argv and its parts, shared because two surfaces must agree on
 * it: the API builds the copyable command from it, and the frontend shows the
 * exact argv in the dialog that asks the user to approve running it. A second
 * implementation would let those two drift apart.
 */

/** Quotes one argument so a POSIX shell reads it back as the same string. */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

/**
 * A PowerShell single-quoted literal: nothing inside is expanded.
 *
 * PowerShell 5.1 and 7 take the four typographic single quotes for the ASCII one, so the
 * apostrophe of `C:\Users\D’Angelo` would end the literal too. Each is doubled.
 *
 * @example
 * powerShellQuote("it's"); // "'it''s'"
 */
export function powerShellQuote(value: string): string {
  return `'${value.replace(/['\u2018-\u201B]/g, '$&$&')}'`;
}

/** Reads back the value of a literal {@link powerShellQuote} wrote. */
export function powerShellUnquote(literal: string): string {
  return literal.slice(1, -1).replace(/(['\u2018-\u201B])\1/g, '$1');
}

/** Renders an argv as a single shell line, each argument quoted as needed. */
export function renderShellCommand(argv: readonly string[]): string {
  return argv.map(shellQuote).join(' ');
}
