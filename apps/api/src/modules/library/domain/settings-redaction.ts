import type { SettingsField } from '@mangostudio/shared/library';
import { isTomlTable } from '@mangostudio/shared/library/machine';

import { containsCredential, findCredentialArguments } from '../../../lib/credential-arguments';
import { looksCredentialShaped } from '../../../lib/credential-policy';

export interface SettingsRedactionOptions {
  readonly homeDir: string;
  readonly rootPath?: string;
}

/** Compiled once per document; recompiling it per leaf dominated the walk. */
type HomePattern = RegExp | null;

/**
 * Flatten settings into display fields while hiding credentials and private state.
 *
 * @example
 * redactSettingsDocument({ model: 'local' }, { homeDir: '/home/ada' });
 */
export function redactSettingsDocument(
  document: unknown,
  options: SettingsRedactionOptions
): SettingsField[] {
  const fields: SettingsField[] = [];
  collectFields(document, options.rootPath ?? '', fields, homePattern(options.homeDir));
  return fields;
}

function collectFields(
  value: unknown,
  path: string,
  fields: SettingsField[],
  home: HomePattern,
  fieldName = '',
  /**
   * True once any ancestor key was credential-shaped, or a table whose values may
   * all be credentials. Without it a credential name that maps to a table or array
   * of leaves — `[auth]`, `token = { … }` — would publish every leaf under it
   * verbatim, while the same name holding a single scalar is redacted.
   */
  inheritsCredential = false
): void {
  if (Array.isArray(value)) {
    const credentialPositions = new Set(
      findCredentialArguments(value.map((item) => (typeof item === 'string' ? item : ''))).map(
        ({ position }) => position
      )
    );
    for (const [index, item] of value.entries()) {
      collectFields(
        item,
        `${path}[${index}]`,
        fields,
        home,
        fieldName,
        inheritsCredential || credentialPositions.has(index + 1)
      );
    }
    return;
  }

  if (isTomlTable(value)) {
    for (const [key, item] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      // One marker at the root instead of descending. Dropping the subtree
      // silently made "this target has no such setting" and "this target has it
      // and we hid it" the same answer; marking every leaf would publish the
      // shape of the very thing being hidden.
      if (shouldOmitSubtree(key)) {
        fields.push({ path: relativizeHome(childPath, home), presentation: 'omitted' });
        continue;
      }
      collectFields(
        item,
        childPath,
        fields,
        home,
        key,
        inheritsCredential || isCredentialField(key, '') || holdsPrivateValues(childPath, item)
      );
    }
    return;
  }

  const renderedValue = renderScalarValue(value);
  const fieldPath = relativizeHome(path || '$', home);
  if (inheritsCredential || isCredentialField(fieldName, renderedValue)) {
    fields.push({ path: fieldPath, presentation: 'redacted' });
    return;
  }

  fields.push({
    path: fieldPath,
    presentation: 'value',
    value: relativizeHome(renderedValue, home),
  });
}

/**
 * Keep exactly the existing millisecond date display without changing stored precision.
 *
 * @example
 * renderScalarValue(new Date('1979-05-27T07:32:00Z')); // '1979-05-27T07:32:00.000Z'
 */
function renderScalarValue(value: unknown): string {
  if (typeof value !== 'object' || value === null) return String(value);
  if (value instanceof Date) return value.toISOString();
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- TOML temporal objects retain their existing string representation.
  const rendered = String(value);
  const tag = Object.prototype.toString.call(value);
  if (!/^\[object Temporal\.(?:Instant|PlainDateTime|PlainTime)\]$/.test(tag)) return rendered;
  return rendered.replace(
    /(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$/,
    (_match, fraction: string | undefined, zone: string | undefined) =>
      `.${(fraction ?? '').padEnd(3, '0').slice(0, 3)}${zone ?? ''}`
  );
}

function isCredentialField(name: string, value: string): boolean {
  const normalizedName = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return (
    looksCredentialShaped(normalizedName, '') ||
    containsCredential(value) ||
    /(?:^|[_-])keys?(?:$|[_-])|^tokens$/i.test(normalizedName)
  );
}

/**
 * Environment variables and HTTP headers: any of them may be a credential, whatever
 * its name (`GITHUB_PAT`, `X-Custom`), so only the names are shown.
 */
function holdsPrivateValues(path: string, value: unknown): boolean {
  if (!isTomlTable(value) && !Array.isArray(value)) return false;
  return /(?:^|\.)(?:env|environment|(?:http_?)?headers|shell_environment_policy\.set)$/i.test(
    path
  );
}

function homePattern(homeDir: string): HomePattern {
  if (!homeDir) return null;
  const escapedHome = homeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escapedHome}(?=$|[\\\\/])`, 'g');
}

function relativizeHome(value: string, home: HomePattern): string {
  return home ? value.replace(home, '~') : value;
}

/**
 * Keys whose whole subtree is never walked: session state, caches, telemetry
 * ids and stored credentials. Reported as an `omitted` marker rather than
 * dropped — see {@link SettingsField} — but the content behind one is never
 * read, hashed, or counted.
 */
function shouldOmitSubtree(key: string): boolean {
  const normalized = key.toLowerCase();
  return (
    normalized === 'authinfo' ||
    normalized.endsWith('cache') ||
    normalized.startsWith('statsig') ||
    normalized === 'installation_id' ||
    normalized.startsWith('session') ||
    normalized === 'credentials'
  );
}
