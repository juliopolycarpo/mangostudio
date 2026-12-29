/**
 * Codex offers to always allow a command prefix and writes it into the option's
 * label as JSON (`["npm","publish"]`), so that word boundaries stay visible. A
 * shell-quoted command keeps them and reads as a command.
 */

const RULE_OPTION_ID = 'acceptWithExecpolicyAmendment';
/** A word a shell reads as itself, so it needs no quotes. */
const PLAIN_WORD = /^[\w./:=@%+,-]+$/;
/** Line breaks and control characters would vanish on a button; JSON spells them out. */
const UNSHOWABLE = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/**
 * The label with its trailing JSON command prefix written as a command. Any other
 * label, and a prefix that cannot be shown that way, comes back unchanged.
 *
 * // Usage: readableRuleLabel(option.id, option.rawLabel)
 */
export function readableRuleLabel(optionId: string, label: string): string {
  if (optionId !== RULE_OPTION_ID) return label;
  const start = label.indexOf('["');
  if (start === -1) return label;
  const words = parseWords(label.slice(start));
  if (!words) return label;
  return label.slice(0, start) + words.map(quoteWord).join(' ');
}

function parseWords(json: string): string[] | null {
  try {
    const value: unknown = JSON.parse(json);
    const isWords =
      Array.isArray(value) &&
      value.every((word) => typeof word === 'string' && !UNSHOWABLE.test(word));
    return isWords ? (value as string[]) : null;
  } catch {
    return null;
  }
}

function quoteWord(word: string): string {
  return PLAIN_WORD.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}
