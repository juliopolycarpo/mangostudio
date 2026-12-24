/** Credential-safe normalization for portable MCP HTTP URLs. */

import { Buffer } from 'node:buffer';

import { looksCredentialShaped } from '../../../lib/credential-policy';

export { looksCredentialShaped };

export interface AnalyzedMcpHttpUrl {
  /** Canonical URL with userinfo removed and credential query values redacted. */
  normalizedUrl: string;
  /** Basic auth derived from URL userinfo, kept server-side only. */
  embeddedAuthorization?: string;
  /** Query keys whose values cannot be represented safely in the portable format. */
  credentialQueryNames: string[];
}

export function analyzeMcpHttpUrl(value: string): AnalyzedMcpHttpUrl {
  const url = new URL(value);
  const hasUserInfo = url.username.length > 0 || url.password.length > 0;
  const embeddedAuthorization = hasUserInfo
    ? `Basic ${Buffer.from(`${decodeUserInfo(url.username)}:${decodeUserInfo(url.password)}`).toString('base64')}`
    : undefined;
  url.username = '';
  url.password = '';
  url.hash = '';

  const queryEntries = [...url.searchParams.entries()];
  const credentialQueryNames = [
    ...new Set(
      queryEntries.filter(([name, item]) => looksCredentialShaped(name, item)).map(([name]) => name)
    ),
  ].sort();
  if (credentialQueryNames.length > 0) {
    const credentialNames = new Set(credentialQueryNames);
    url.search = '';
    for (const [name, item] of queryEntries) {
      url.searchParams.append(name, credentialNames.has(name) ? '' : item);
    }
  }
  url.searchParams.sort();

  return {
    normalizedUrl: url.toString(),
    ...(embeddedAuthorization !== undefined && { embeddedAuthorization }),
    credentialQueryNames,
  };
}

function decodeUserInfo(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** An argument that holds a credential, named without its value. */
export interface CredentialArgument {
  /** 1-based place in the argument list. */
  position: number;
  /** The option, variable, header or query parameter the value belongs to. */
  name?: string;
}

/** Expanded by the server from its own environment, so not a value. */
const VARIABLE_REFERENCE_PATTERN = /\$\{[^}]*\}/g;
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
      (option !== undefined && !arg.startsWith('-')
        ? findNamedCredential(option, arg)
        : undefined) ?? findCredential(arg, option);
    return found ? [{ position: index + 1, ...found }] : [];
  });
}

type FoundCredential = Pick<CredentialArgument, 'name'>;

function isValuelessOption(arg: string): boolean {
  return /^--?[A-Za-z][\w.-]*$/.test(arg) && !/^--(?:no|disable|without)-/.test(arg);
}

/** `option` is the option `text` belongs to; only a header option may omit the space after `:`. */
function findCredential(text: string, option?: string): FoundCredential | undefined {
  const assignment = /^([\w.-]+)=(.*)$/s.exec(text);
  if (assignment) {
    const [, name = '', value = ''] = assignment;
    return findNamedCredential(name, value) ?? findCredential(value, name);
  }

  const isHeader = option !== undefined && /^(?:-H|--headers?)$/.test(option);
  const header = (isHeader ? /^([\w-]+):\s*(.*)$/s : /^([\w-]+):\s+(.*)$/s).exec(text);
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
  for (const [name, value] of url.searchParams) {
    const found = findNamedCredential(name, value);
    if (found) return found;
  }
  return undefined;
}
