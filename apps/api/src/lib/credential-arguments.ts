/** Finds credentials in a command and its arguments, whoever configured it. */

import { looksCredentialShaped } from './credential-policy';
import { isMoreThanOneWord, type ScriptWord, splitScript } from './script-words';

/** An argument that holds a credential, named without its value. */
export interface CredentialArgument {
  /** 1-based place in the argument list. */
  position: number;
  /** The option, variable, header or query parameter the value belongs to. */
  name?: string;
}

/**
 * What happens to an argument that is found. A `view` hides it, so a doubtful one
 * counts. An `export` refuses the whole server, so there `--key` counts only with a
 * value that looks generated.
 */
export type CredentialSearchPurpose = 'view' | 'export';

interface SearchContext {
  readonly purpose: CredentialSearchPurpose;
  /** How many scripts this text is inside of; 0 is an argument as the program gets it. */
  readonly depth: number;
}

type FoundCredential = Pick<CredentialArgument, 'name'>;

/** Scripts inside scripts that are still read. A deeper one counts as a credential. */
const MAX_SCRIPT_DEPTH = 5;
/** `--env=TOKEN=x` is two assignments in one word. */
const MAX_NESTED_ASSIGNMENTS = 4;

/** The kind of sign-in before a reference goes with it: `Bearer ${TOKEN} next` holds nothing. */
const SCHEME_BEFORE_REFERENCE = String.raw`(?:\b(?:basic|bearer)\s+)?`;
/**
 * Expanded from the environment, so not a value. `${TOKEN:-abc}` is one: it carries
 * its default. No pattern here can run past the start of the next reference, which
 * keeps the time linear in the length of the text.
 */
const BRACED_REFERENCE = String.raw`\$\{(?![^{}$]*:[-=][^{}$])[^{}$]*\}`;
/** Outside a script nothing expands `$ecret`, so only the usual spelling of a variable counts. */
const ARGUMENT_REFERENCE_PATTERN = new RegExp(
  `${SCHEME_BEFORE_REFERENCE}(?:${BRACED_REFERENCE}|\\$[A-Z_][A-Z\\d_]*(?![\\w]))`,
  'g'
);
const SCRIPT_REFERENCE_PATTERN = new RegExp(
  `${SCHEME_BEFORE_REFERENCE}(?:${BRACED_REFERENCE}|\\$(?:env:)?[a-z_]\\w*|%[a-z_]\\w*%)`,
  'gi'
);
const SUBSTITUTION_PATTERN = new RegExp(
  `${SCHEME_BEFORE_REFERENCE}(?:\\$\\(([^()]*)\\)|\`([^\`]*)\`)`,
  'gi'
);

/** `--auth oauth`, `Authorization: Bearer ${TOKEN}`: which kind of sign-in, not a secret. */
const SCHEME_PATTERN = /^(?:basic|bearer|digest|none|oauth2?|true|false)$/i;
/** `--token-file`, `--auth-type`: options about a credential that do not hold one. */
const CREDENTIAL_DETAIL_PATTERN =
  /[_-](?:file|path|dir|url|uri|type|mode|method|provider|limit|budget|manager|env|var|name|helper|stdin|store|command|ttl|timeout)$/i;
/** A name that says "key" without saying of what: an API key, a TLS file or a sort column. */
const PLAIN_KEY_PATTERN = /(?:^|(?<!public)[_-])key$/i;
/** Names whose value is as often a file as the credential itself. */
const FILE_OR_CREDENTIAL_PATTERN = /(?:^|[_-])(?:private[_-]?key|credentials?)$/i;
const URL_PATTERN = /[a-z][a-z\d+.-]{0,30}:\/\/[^\s"'`<>]+/gi;

/**
 * Finds the arguments of a command that hold a credential: `--api-key=x`,
 * `--token x`, `-e TOKEN=x`, `--header "Authorization: Bearer x"` and URLs with
 * userinfo or a credential query parameter. An argument that is a command line is
 * read as one, with the scripts quoted inside it. A secret that is a bare positional
 * argument, or inside a JSON argument, has no name to recognise it by.
 *
 * @example
 * findCredentialArguments(['serve', '--api-key=abc']); // [{ position: 2, name: '--api-key' }]
 * findCredentialArguments(['-c', 'API_KEY=abc run']); // [{ position: 2, name: 'API_KEY' }]
 */
export function findCredentialArguments(
  args: readonly string[],
  purpose: CredentialSearchPurpose = 'view'
): CredentialArgument[] {
  return findInWords(
    args.map((text) => ({ text, quoted: true })),
    { purpose, depth: 0 }
  );
}

/** What a view shows in place of a value it must not show. */
export const HIDDEN_VALUE = '[hidden]';

/**
 * A command line for a view, with every word that holds a credential replaced.
 *
 * @example
 * hideCredentialArguments('bunx', ['server', '--api-key=abc']);
 * // { command: 'bunx', args: ['server', '[hidden]'] }
 */
export function hideCredentialArguments<Command extends string | null>(
  command: Command,
  args: readonly string[]
): { command: Command | typeof HIDDEN_VALUE; args: string[] } {
  // The command goes first, so its position is 1 and the first argument has 2.
  const hidden = new Set(
    findCredentialArguments([command ?? '', ...args]).map(({ position }) => position)
  );
  return {
    command: hidden.has(1) ? HIDDEN_VALUE : command,
    args: args.map((arg, index) => (hidden.has(index + 2) ? HIDDEN_VALUE : arg)),
  };
}

function findInWords(words: readonly ScriptWord[], context: SearchContext): CredentialArgument[] {
  return words.flatMap(({ text, quoted }, index) => {
    const option = findOptionBefore(words, index);
    const found =
      (option !== undefined && !isHeaderOption(option) && !text.startsWith('-')
        ? findNamedCredential(option, text, context)
        : undefined) ??
      findCredential(text, context, option) ??
      (quoted && isMoreThanOneWord(text) ? findInScript(text, context) : undefined);
    return found ? [{ position: index + 1, ...found }] : [];
  });
}

/** The option or variable a word is the value of: `--token x`, `$env:TOKEN = x`. */
function findOptionBefore(words: readonly ScriptWord[], index: number): string | undefined {
  const previous = words[index - 1]?.text;
  if (previous === undefined) return undefined;
  if (previous === '=') {
    // Unquoted it is a command whose output is the value, as in `$env:TOKEN = Get-Content f`.
    return words[index]?.quoted ? words[index - 2]?.text.replace(/^\$env:/i, '') : undefined;
  }
  return isValuelessOption(previous) ? previous : undefined;
}

function findInScript(script: string, outer: SearchContext): FoundCredential | undefined {
  const context = { ...outer, depth: outer.depth + 1 };
  if (context.depth > MAX_SCRIPT_DEPTH) return {};
  // Before the split, which takes a URL apart at `&`, `(` and `[`.
  for (const [url] of script.matchAll(URL_PATTERN)) {
    const found = findUrlCredential(url, context);
    if (found) return found;
  }
  const { commands, substitutions } = splitScript(script);
  for (const words of commands) {
    const [found] = findInWords(words, context);
    if (found) return found.name === undefined ? {} : { name: found.name };
  }
  for (const substitution of substitutions) {
    const found = findInScript(substitution, context);
    if (found) return found;
  }
  return undefined;
}

function isValuelessOption(arg: string): boolean {
  return /^--?[A-Za-z][\w.-]*$/.test(arg) && !/^--(?:no|disable|without)-/.test(arg);
}

/** Its value names the header, which says more than the option does. */
function isHeaderOption(option: string): boolean {
  return /^(?:-H|--headers?)$/.test(option);
}

/** `option` is the option `text` belongs to; only a header option may omit the space after `:`. */
function findCredential(
  text: string,
  context: SearchContext,
  option?: string,
  nestedAssignments = 0
): FoundCredential | undefined {
  // The prefix is for `$env:TOKEN=x` and npm's `//registry.test/:_authToken=x`.
  const assignment = /^(?:[^\s=]*:)?([\w.-]+)=(.*)$/s.exec(text);
  if (assignment && nestedAssignments < MAX_NESTED_ASSIGNMENTS) {
    const [, name = '', value = ''] = assignment;
    return (
      (startsCommandAfterHarmlessValue(value)
        ? undefined
        : findNamedCredential(name, value, context)) ??
      findCredential(value, context, name, nestedAssignments + 1)
    );
  }

  const header = (
    option !== undefined && isHeaderOption(option)
      ? /^([\w-]+):\s*(.*)$/s
      : /^(?:-H)?([\w-]+):\s+(.*)$/s
  ).exec(text);
  if (header) return findNamedCredential(header[1] ?? '', header[2] ?? '', context);

  return findNamedCredential('', text, context) ?? findUrlCredential(text, context);
}

/** `TOKEN=${TOKEN} ./run.sh`: the rest is a command, which is read as a script. */
function startsCommandAfterHarmlessValue(value: string): boolean {
  const rest = withoutReferences(value, SCRIPT_REFERENCE_PATTERN);
  return /^(["']?)(?:none|oauth2?|true|false)?\1[\s;&|)]/i.test(rest);
}

function findNamedCredential(
  name: string,
  value: string,
  context: SearchContext
): FoundCredential | undefined {
  // Without a name only the shape of a value counts, and the text may be a whole script.
  const isScript = context.depth > 0 || name === '';
  const literal = withoutReferences(
    value,
    isScript ? SCRIPT_REFERENCE_PATTERN : ARGUMENT_REFERENCE_PATTERN
  ).trim();
  if (literal === '' || SCHEME_PATTERN.test(literal)) return undefined;
  // What a permission rule leaves of `$TOKEN:*`, or a URL in parentheses of `$TOKEN)`.
  if (isScript && !/[\p{L}\d]/u.test(literal)) return undefined;
  // `--accessToken` and `auth.token` in the spelling the classifier knows.
  const words = name
    .replace(/^-+/, '')
    .replace(/([a-z\d])([A-Z])/g, '$1-$2')
    .replaceAll('.', '-');
  const classifiedName =
    CREDENTIAL_DETAIL_PATTERN.test(words) ||
    (FILE_OR_CREDENTIAL_PATTERN.test(words) && isPathOrFileName(literal))
      ? ''
      : words;
  if (
    !looksCredentialShaped(classifiedName, literal) &&
    !(PLAIN_KEY_PATTERN.test(classifiedName) && isPlainKeyCredential(literal, context.purpose))
  ) {
    return undefined;
  }
  return name === '' ? {} : { name };
}

/** What is left once the references are out: `Bearer ${TOKEN}` holds nothing. */
function withoutReferences(text: string, references: RegExp): string {
  if (!/[$`%]/.test(text)) return text;
  let rest = text;
  // Twice, for one reference inside another: `${TOKEN:-${OTHER}}`.
  for (let pass = 0; pass < 2; pass += 1) {
    rest = rest
      .replace(references, '')
      .replace(SUBSTITUTION_PATTERN, (whole, inParentheses?: string, inBackticks?: string) =>
        printsLiteral(inParentheses ?? inBackticks ?? '') ? whole : ''
      );
  }
  return rest;
}

/** `$(cat file)` holds nothing, but `$(echo ada:secret | base64)` does. */
function printsLiteral(command: string): boolean {
  const printed = /^\s*(?:echo|printf)\s([^|]*)/.exec(command)?.[1];
  return printed !== undefined && /[\p{L}\d]/u.test(printed.replace(/\s-\w+|^-\w+|%s|\\n/g, ''));
}

function isPlainKeyCredential(value: string, purpose: CredentialSearchPurpose): boolean {
  if (isPathOrFileName(value)) return false;
  return (
    purpose === 'view' ||
    (/^[\w+/=.~-]{16,}$/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value))
  );
}

function isPathOrFileName(value: string): boolean {
  if (value.endsWith('=')) return false; // Base64 may start with a slash.
  return (
    /^(?:~|\.{0,2}[\\/]|[A-Za-z]:[\\/])/.test(value) || /\.[A-Za-z][A-Za-z\d]{1,4}$/.test(value)
  );
}

/** Reads the text itself: a URL in a command line is often followed by something else. */
function findUrlCredential(text: string, context: SearchContext): FoundCredential | undefined {
  const parts = /^([a-z][a-z\d+.-]*):\/\/([^/?#]*)[^?#]*(?:\?([^#]*))?(?:#(.*))?$/is.exec(text);
  if (!parts) return undefined;
  const [, scheme = '', authority = '', query = '', fragment = ''] = parts;
  const userInfo = authority.slice(0, Math.max(0, authority.lastIndexOf('@')));
  if (hasUserInfoCredential(scheme, userInfo, context)) return {};
  const [name] = [query, fragment].flatMap((parameters) =>
    findCredentialParameters(new URLSearchParams(parameters), context)
  );
  return name === undefined ? undefined : { name };
}

/** A password, or over HTTP a user alone: `https://<token>@host` signs in with it. */
function hasUserInfoCredential(scheme: string, userInfo: string, context: SearchContext): boolean {
  const references = context.depth > 0 ? SCRIPT_REFERENCE_PATTERN : ARGUMENT_REFERENCE_PATTERN;
  const separator = userInfo.indexOf(':');
  const password = separator === -1 ? '' : userInfo.slice(separator + 1);
  if (password !== '') return withoutReferences(password, references) !== '';
  const user = separator === -1 ? userInfo : userInfo.slice(0, separator);
  return /^https?$/i.test(scheme) && withoutReferences(user, references) !== '';
}

function findCredentialParameters(parameters: URLSearchParams, context: SearchContext): string[] {
  return [...parameters].flatMap(([name, value]) =>
    findNamedCredential(name.toLowerCase() === 'key' ? 'api-key' : name, value, context)
      ? [name]
      : []
  );
}

/** The query parameters of a URL that hold a credential; `?key=` is one, as in Google's APIs. */
export function findCredentialQueryNames(url: URL): string[] {
  return [...new Set(findCredentialParameters(url.searchParams, { purpose: 'export', depth: 0 }))];
}
