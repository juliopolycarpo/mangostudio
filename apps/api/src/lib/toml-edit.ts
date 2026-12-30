/**
 * Changes single keys of a TOML file as text, so the user's comments, commented-out settings and
 * layout stay. This is not a TOML editor: an edit it gets wrong, or a layout it does not know,
 * shows up as a different document, and the whole document is then written from its values.
 */
import { isTomlTable } from '@mangostudio/shared/library/machine';

import {
  deleteTomlSectionValue,
  parseTomlDocument,
  readTomlSource,
  setTomlSectionValue,
  stringifyTomlDocument,
  withTomlFilePath,
} from './toml';

/** One key to set, or to remove when `value` is undefined. */
export interface TomlEdit {
  readonly section: string;
  readonly key: string;
  readonly value: string | boolean | undefined;
}

/** One setting or table header with every line it spans; or one comment or blank line. */
interface TomlStatement {
  readonly text: string;
  /** The table it is in, or that it opens. Absent for a comment and under `[[...]]`. */
  readonly table?: readonly string[];
  /** Full path of the key it sets, table included. */
  readonly path?: readonly string[];
}

const KEY_SEGMENT = String.raw`(?:[\w-]+|"(?:[^"\\]|\\.)*"|'[^']*')`;
const KEY_AND_EQUALS = new RegExp(
  String.raw`^\s*${KEY_SEGMENT}(?:\s*\.\s*${KEY_SEGMENT})*\s*=[ \t]*`
);

/**
 * The new text of a TOML file after `edits`; a missing file is an empty one. Writes nothing.
 *
 * @example
 * writeFileAtomic(path, editTomlFile(path, [{ section: 'auth', key: 'secret', value: secret }]));
 */
export function editTomlFile(
  filePath: string,
  edits: readonly TomlEdit[],
  readSource: (path: string) => string = readTomlSource
): string {
  const source = readSource(filePath);
  return withTomlFilePath(filePath, () => editTomlSource(source, edits));
}

/**
 * {@link editTomlFile} on text that is already read. Throws a `TomlParseError` when `source` does
 * not parse.
 *
 * @example
 * editTomlSource('[a]\nb = true # why\n', [{ section: 'a', key: 'b', value: false }]);
 */
export function editTomlSource(source: string, edits: readonly TomlEdit[]): string {
  const intended = parseTomlDocument(source);
  for (const { section, key, value } of edits) {
    if (value === undefined) deleteTomlSectionValue(intended, section, key);
    else setTomlSectionValue(intended, section, key, value);
  }
  const edited = edits.reduce(editStatement, source);
  return describesDocument(edited, intended, edits) ? edited : stringifyTomlDocument(intended);
}

function describesDocument(
  text: string,
  intended: Record<string, unknown>,
  edits: readonly TomlEdit[]
): boolean {
  if (!parses(text)) return false;
  const actual = parseTomlDocument(text);
  const expected = { ...intended };
  // Without its last dotted key (`auth.secret = ""`) a section is absent, not empty.
  for (const { section } of edits) {
    for (const document of [actual, expected]) {
      const table = document[section];
      if (isTomlTable(table) && Object.keys(table).length === 0) delete document[section];
    }
  }
  return stringifyTomlDocument(actual) === stringifyTomlDocument(expected);
}

function editStatement(source: string, { section, key, value }: TomlEdit): string {
  const statements = readStatements(source);
  const texts = statements.map(({ text }) => text);
  const current = statements.findIndex(
    ({ path }) => path?.length === 2 && path[0] === section && path[1] === key
  );
  if (current !== -1) {
    texts[current] = value === undefined ? '' : replaceValue(texts[current], value);
    return texts.join('');
  }
  if (value === undefined) return source;

  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const insertAfter = (index: number, toml: string) => {
    const before = texts.slice(0, index + 1).join('');
    const separator = before === '' || before.endsWith('\n') ? '' : eol;
    return before + separator + toml.replaceAll('\n', eol) + texts.slice(index + 1).join('');
  };

  const inTable = statements
    .map(({ table }) => table?.length === 1 && table[0] === section)
    .lastIndexOf(true);
  if (inTable !== -1) return insertAfter(inTable, stringifyTomlDocument({ [key]: value }));

  // The section exists only as dotted keys, which a `[section]` header may not follow.
  const dotted = statements
    .map(({ table, path }) => table?.length === 0 && path?.[0] === section)
    .lastIndexOf(true);
  if (dotted !== -1) {
    const sectionKey = stringifyTomlDocument({ [section]: 0 }).replace(/ = 0\n$/, '');
    return insertAfter(dotted, `${sectionKey}.${stringifyTomlDocument({ [key]: value })}`);
  }

  const blankLine = source.trim() === '' ? '' : '\n';
  const table = stringifyTomlDocument({ [section]: { [key]: value } });
  return insertAfter(texts.length - 1, blankLine + table);
}

/** Replaces the value in `key = value # comment`, keeping the text on both sides of it. */
function replaceValue(statement: string, value: string | boolean): string {
  const start = KEY_AND_EQUALS.exec(statement)?.[0].length ?? 0;
  let end = statement.length;
  // The comment starts at the first `#` with a complete setting before it; others are in a string
  // or between the lines of an array.
  for (let hash = statement.indexOf('#', start); hash !== -1;) {
    if (parses(statement.slice(0, hash))) {
      end = hash;
      break;
    }
    hash = statement.indexOf('#', hash + 1);
  }
  end = statement.slice(0, end).trimEnd().length;
  const literal = stringifyTomlDocument({ value }).slice('value = '.length).trimEnd();
  return statement.slice(0, start) + literal + statement.slice(end);
}

function readStatements(source: string): TomlStatement[] {
  const lines = source.split(/(?<=\n)/);
  const statements: TomlStatement[] = [];
  let table: readonly string[] | undefined = [];
  for (let line = 0; line < lines.length;) {
    let text = lines[line++];
    // A multi-line string or array is complete at the first line where it parses.
    while (line < lines.length && !parses(text)) text += lines[line++];

    const key = KEY_AND_EQUALS.exec(text)?.[0];
    if (key !== undefined) {
      statements.push({ text, table, path: table && [...table, ...tablePath(`${key}0`)] });
    } else if (text.trimStart().startsWith('[')) {
      table = text.trimStart().startsWith('[[') ? undefined : tablePath(text);
      statements.push({ text, table });
    } else {
      statements.push({ text });
    }
  }
  return statements;
}

/** The names in one header or key, unquoted by the parser. @example tablePath('[a."b c"]') */
function tablePath(source: string): string[] {
  const path: string[] = [];
  let value: unknown = parseTomlDocument(source);
  while (isTomlTable(value)) {
    const [entry] = Object.entries(value);
    if (!entry) break;
    path.push(entry[0]);
    value = entry[1];
  }
  return path;
}

function parses(source: string): boolean {
  try {
    parseTomlDocument(source);
    return true;
  } catch {
    return false;
  }
}
