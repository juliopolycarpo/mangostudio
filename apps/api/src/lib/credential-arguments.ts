/** Finds credentials in the arguments of a command, whoever configured it. */

import { looksCredentialShaped } from './credential-policy';

/** An argument that holds a credential, named without its value. */
export interface CredentialArgument {
  /** 1-based place in the argument list. */
  position: number;
  /** The option, variable, header or query parameter the value belongs to. */
  name?: string;
}

/**
 * Expanded by the server from its own environment, so not a value. `${TOKEN:-abc}`
 * is one: it carries its default.
 */
const VARIABLE_REFERENCE_PATTERN = /\$\{(?![^}]*:-[^}])[^}]*\}/g;
/** `--auth oauth`, `Authorization: Bearer ${TOKEN}`: which kind of sign-in, not a secret. */
const SCHEME_PATTERN = /^(?:basic|bearer|digest|none|oauth2?|true|false)$/i;
/** `--token-file`, `--auth-type`: options about a credential that do not hold one. */
const CREDENTIAL_DETAIL_PATTERN =
  /[_-](?:file|path|dir|url|uri|type|mode|method|provider|limit|budget|manager|env|var|name)$/i;

/**
 * Finds the arguments of a stdio server that hold a credential: `--api-key=x`,
 * `--token x`, `-e TOKEN=x`, `--header "Authorization: Bearer x"` and URLs with
 * userinfo or a credential query parameter. A secret that is a bare positional
 * argument, or inside a JSON argument, has no name to recognise it by.
 *
 * @example
 * findCredentialArguments(['serve', '--api-key=abc']); // [{ position: 2, name: '--api-key' }]
 */
export function findCredentialArguments(args: readonly string[]): CredentialArgument[] {
  return args.flatMap((arg, index) => {
    const option = index > 0 && isValuelessOption(args[index - 1]) ? args[index - 1] : undefined;
    const found =
      (option !== undefined && !isHeaderOption(option) && !arg.startsWith('-')
        ? findNamedCredential(option, arg)
        : undefined) ?? findCredential(arg, option);
    return found ? [{ position: index + 1, ...found }] : [];
  });
}

/** Quoted parts belong to the word around them, as in `--header="X-Api-Key: x"`. */
const COMMAND_WORD_PATTERN = /(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"',[\]])+/g;

/**
 * Whether a string holds a credential, on its own or as a word of a command line
 * or of a printed argument list such as `["curl", "--token", "x"]`.
 *
 * @example
 * containsCredential('curl -H "X-Api-Key: abc" https://api.test'); // true
 */
export function containsCredential(text: string): boolean {
  if (findCredentialArguments([text]).length > 0) return true;
  const words = (text.match(COMMAND_WORD_PATTERN) ?? []).map((word) =>
    word.replace(/^(["'])(.*)\1$/s, '$2').replace(/^([\w.-]+=)(["'])(.*)\2$/s, '$1$3')
  );
  return findCredentialArguments(words).length > 0;
}

type FoundCredential = Pick<CredentialArgument, 'name'>;

function isValuelessOption(arg: string): boolean {
  return /^--?[A-Za-z][\w.-]*$/.test(arg) && !/^--(?:no|disable|without)-/.test(arg);
}

/** Its value names the header, which says more than the option does. */
function isHeaderOption(option: string): boolean {
  return /^(?:-H|--headers?)$/.test(option);
}

/** `option` is the option `text` belongs to; only a header option may omit the space after `:`. */
function findCredential(text: string, option?: string): FoundCredential | undefined {
  const assignment = /^([\w.-]+)=(.*)$/s.exec(text);
  if (assignment) {
    const [, name = '', value = ''] = assignment;
    return findNamedCredential(name, value) ?? findCredential(value, name);
  }

  const header = (
    option !== undefined && isHeaderOption(option) ? /^([\w-]+):\s*(.*)$/s : /^([\w-]+):\s+(.*)$/s
  ).exec(text);
  if (header) return findNamedCredential(header[1] ?? '', header[2] ?? '');

  return findNamedCredential('', text) ?? findUrlCredential(text);
}

function findNamedCredential(name: string, value: string): FoundCredential | undefined {
  // What is left once the references are out: `Bearer ${TOKEN}` holds nothing.
  const literal = value.replace(VARIABLE_REFERENCE_PATTERN, '').trim();
  if (literal === '' || SCHEME_PATTERN.test(literal)) return undefined;
  // `--accessToken` and `auth.token` in the spelling the classifier knows.
  const words = name
    .replace(/^-+/, '')
    .replace(/([a-z\d])([A-Z])/g, '$1-$2')
    .replaceAll('.', '-');
  const classifiedName = CREDENTIAL_DETAIL_PATTERN.test(words) ? '' : words;
  if (!looksCredentialShaped(classifiedName, literal)) return undefined;
  return name === '' ? {} : { name };
}

function findUrlCredential(text: string): FoundCredential | undefined {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (/^https?:$/.test(url.protocol) && url.username !== '') return {};
  const [name] = findCredentialQueryNames(url);
  return name === undefined ? undefined : { name };
}

/** The query parameters of a URL that hold a credential; `?key=` is one, as in Google's APIs. */
export function findCredentialQueryNames(url: URL): string[] {
  const names = [...url.searchParams].flatMap(([name, value]) =>
    findNamedCredential(name.toLowerCase() === 'key' ? 'api-key' : name, value) ? [name] : []
  );
  return [...new Set(names)];
}
