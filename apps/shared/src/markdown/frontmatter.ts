/**
 * Minimal YAML-frontmatter parser for markdown documents delimited by `---`
 * lines. Supports the scalar, block-scalar, inline-array, and block-array subset
 * used by agent and skill markdown files, not general YAML: a real parser rejects
 * files the vendors' own CLIs load, such as `description: Use when: asked`.
 *
 * `crates/mangostudio-runtime/src/library/frontmatter.rs` is the same parser in
 * Rust, and both replay `frontmatter-cases.json` from that crate's fixtures.
 */

const FRONTMATTER_BOUNDARY = '---';
const ARRAY_ITEM_PREFIX = '- ';
/**
 * `|` or `>`, then a chomping and an indentation indicator in either order. Text
 * after it other than a comment makes the value a plain scalar, as `> 5 files` is.
 */
const BLOCK_SCALAR_HEADER = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?(?:[\t ]+#.*)?$/;

export type MarkdownFrontmatterValue = string | number | boolean | ReadonlyArray<string>;
export type MarkdownFrontmatter = Record<string, MarkdownFrontmatterValue>;

export interface ParsedMarkdownDocument {
  readonly frontmatter: MarkdownFrontmatter;
  readonly body: string;
}

/**
 * Split a markdown document into frontmatter and body. Documents without a
 * complete `---` block yield an empty frontmatter and the unchanged input as
 * body. CRLF line endings are normalized before parsing.
 * // Usage: const { frontmatter, body } = parseMarkdownFrontmatter(markdown);
 */
export function parseMarkdownFrontmatter(markdown: string): ParsedMarkdownDocument {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n');
  if (lines[0]?.trim() !== FRONTMATTER_BOUNDARY) {
    return { frontmatter: {}, body: markdown };
  }

  const closingIndex = lines.findIndex(
    (line, index) => index > 0 && line.trim() === FRONTMATTER_BOUNDARY
  );
  if (closingIndex === -1) {
    return { frontmatter: {}, body: markdown };
  }

  return {
    frontmatter: parseFrontmatterLines(lines.slice(1, closingIndex)),
    body: lines.slice(closingIndex + 1).join('\n'),
  };
}

function parseFrontmatterLines(lines: ReadonlyArray<string>): MarkdownFrontmatter {
  const frontmatter: MarkdownFrontmatter = {};
  let arrayKey: string | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.startsWith('#')) {
      continue;
    }

    if (arrayKey && trimmedLine.startsWith(ARRAY_ITEM_PREFIX)) {
      const currentValue = frontmatter[arrayKey];
      frontmatter[arrayKey] = [
        ...(isStringArray(currentValue) ? currentValue : []),
        unquote(trimmedLine.slice(ARRAY_ITEM_PREFIX.length).trim()),
      ];
      continue;
    }

    arrayKey = undefined;
    const separatorIndex = trimmedLine.indexOf(':');
    if (separatorIndex === -1) {
      continue;
    }

    const key = trimmedLine.slice(0, separatorIndex).trim();
    const rawValue = trimmedLine.slice(separatorIndex + 1).trim();
    if (!key) {
      continue;
    }

    if (!rawValue) {
      frontmatter[key] = [];
      arrayKey = key;
      continue;
    }

    const header = BLOCK_SCALAR_HEADER.exec(rawValue);
    if (header) {
      const parentIndent = leadingSpaces(line);
      const start = index + 1;
      let end = start;
      while (end < lines.length && isBlockScalarLine(lines[end] ?? '', parentIndent)) end += 1;
      frontmatter[key] = readBlockScalar(lines.slice(start, end), parentIndent, {
        folded: header[1] === '>',
        chomping: header[2] ?? header[5],
        indentation: header[3] ?? header[4],
      });
      index = end - 1;
      continue;
    }

    frontmatter[key] = parseFrontmatterScalar(rawValue);
  }

  return frontmatter;
}

function leadingSpaces(line: string): number {
  return line.length - line.replace(/^ +/, '').length;
}

function isBlockScalarLine(line: string, parentIndent: number): boolean {
  const indent = leadingSpaces(line);
  return indent === line.length || indent > parentIndent;
}

/** Folding and chomping as YAML 1.2 section 8.1 defines them. */
function readBlockScalar(
  lines: ReadonlyArray<string>,
  parentIndent: number,
  header: {
    readonly folded: boolean;
    readonly chomping: string | undefined;
    readonly indentation: string | undefined;
  }
): string {
  // Without an indicator the first line with text sets the indentation.
  const firstTextLine = lines.find((line) => leadingSpaces(line) < line.length);
  const indent = header.indentation
    ? parentIndent + Number(header.indentation)
    : firstTextLine === undefined
      ? Number.POSITIVE_INFINITY
      : leadingSpaces(firstTextLine);

  let text = '';
  let hasText = false;
  let emptyLines = 0;
  let previousKeepsBreaks = false;
  for (const line of lines) {
    const content = line.slice(Math.min(indent, leadingSpaces(line)));
    if (!content) {
      emptyLines += 1;
      continue;
    }
    // Folding joins two lines unless either is indented further than the block.
    const keepsBreaks = !header.folded || /^[\t ]/.test(content);
    if (hasText && !keepsBreaks && !previousKeepsBreaks) {
      text += emptyLines === 0 ? ' ' : '\n'.repeat(emptyLines);
    } else {
      text += '\n'.repeat(emptyLines + (hasText ? 1 : 0));
    }
    text += content;
    hasText = true;
    emptyLines = 0;
    previousKeepsBreaks = keepsBreaks;
  }

  if (header.chomping === '-') return text;
  if (header.chomping === '+') return text + '\n'.repeat(emptyLines + (hasText ? 1 : 0));
  return hasText ? `${text}\n` : text;
}

function parseFrontmatterScalar(rawValue: string): MarkdownFrontmatterValue {
  if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
    return rawValue
      .slice(1, -1)
      .split(',')
      .map((value) => unquote(value.trim()))
      .filter(Boolean);
  }

  if (rawValue === 'true') {
    return true;
  }

  if (rawValue === 'false') {
    return false;
  }

  const numericValue = Number(rawValue);
  if (Number.isFinite(numericValue) && rawValue !== '') {
    return numericValue;
  }

  return unquote(rawValue);
}

function isStringArray(value: unknown): value is ReadonlyArray<string> {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * Our writers quote with `JSON.stringify`, so a double-quoted scalar is read
 * back the same way. Text that is not a valid JSON string, such as a
 * hand-written `"C:\Users"`, only loses its quotes.
 */
function unquote(value: string): string {
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }

  return value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1) : value;
}
