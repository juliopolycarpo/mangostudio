/**
 * Minimal YAML-frontmatter parser for markdown documents delimited by `---`
 * lines. Supports the scalar, block-scalar, inline-array, and block-array subset
 * used by agent and skill markdown files, not general YAML: a real parser rejects
 * files the vendors' own CLIs load, such as `description: Use when: asked`.
 * Only top-level keys are read; a mapping under a key reads as an empty array.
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
  const { frontmatterLines, body } = splitMarkdownFrontmatter(markdown);
  return { frontmatter: parseFrontmatterLines(frontmatterLines ?? []), body };
}

/**
 * The document's text on each side of its closing `---`, before any parsing.
 * `frontmatterLines` is undefined when the document has no complete block.
 * // Usage: const { frontmatterLines, body } = splitMarkdownFrontmatter(markdown);
 */
export function splitMarkdownFrontmatter(markdown: string): {
  readonly frontmatterLines: ReadonlyArray<string> | undefined;
  readonly body: string;
} {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n');
  if (lines[0]?.trim() !== FRONTMATTER_BOUNDARY) {
    return { frontmatterLines: undefined, body: markdown };
  }

  const closingIndex = lines.findIndex(
    (line, index) => index > 0 && line.trim() === FRONTMATTER_BOUNDARY
  );
  if (closingIndex === -1) {
    return { frontmatterLines: undefined, body: markdown };
  }

  return {
    frontmatterLines: lines.slice(1, closingIndex),
    body: lines.slice(closingIndex + 1).join('\n'),
  };
}

/** One top-level entry of a frontmatter with every line under it, or text between entries. */
export interface FrontmatterBlock {
  /** Undefined for blank lines, comments, and text before the first key. */
  readonly key: string | undefined;
  readonly value: MarkdownFrontmatterValue | undefined;
  readonly lines: ReadonlyArray<string>;
}

/**
 * Cuts a frontmatter into its top-level entries, so a writer can replace one and
 * leave the text of every other as it is. The lines of all blocks, in order, are
 * the lines given.
 *
 * Unlike {@link parseMarkdownFrontmatter}, which reads a nested key as one more
 * top-level key, this keeps nested lines inside the entry they belong to.
 */
export function splitFrontmatterBlocks(
  lines: ReadonlyArray<string>
): ReadonlyArray<FrontmatterBlock> {
  const blocks: { key: string | undefined; lines: string[] }[] = [];
  /** Blank lines and comments, which belong to an entry only when it goes on after them. */
  let undecided: string[] = [];
  let baseIndent: number | undefined;

  for (const line of lines) {
    const text = line.trim();
    const indent = leadingSpaces(line);
    if (!text || (text.startsWith('#') && indent <= (baseIndent ?? 0))) {
      undecided.push(line);
      continue;
    }

    const key = indent <= (baseIndent ?? indent) ? readTopLevelKey(text) : undefined;
    const current = blocks.at(-1);
    if (key === undefined && current) {
      current.lines.push(...undecided, line);
    } else {
      if (undecided.length > 0) blocks.push({ key: undefined, lines: undecided });
      blocks.push({ key, lines: [line] });
      if (key !== undefined) baseIndent ??= indent;
    }
    undecided = [];
  }
  if (undecided.length > 0) blocks.push({ key: undefined, lines: undecided });

  return blocks.map((block) => ({
    ...block,
    value: block.key === undefined ? undefined : parseFrontmatterLines(block.lines)[block.key],
  }));
}

function readTopLevelKey(text: string): string | undefined {
  if (text.startsWith(ARRAY_ITEM_PREFIX)) return undefined;
  return text.slice(0, Math.max(0, text.indexOf(':'))).trim() || undefined;
}

function parseFrontmatterLines(lines: ReadonlyArray<string>): MarkdownFrontmatter {
  const frontmatter: MarkdownFrontmatter = {};
  let arrayKey: string | undefined;
  let arrayItemWidth: number | undefined;
  // The least indented key so far: a whole block may be indented, and a line
  // indented further than its keys belongs to the value above it.
  let keyWidth = Number.POSITIVE_INFINITY;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.startsWith('#')) {
      continue;
    }

    const width = indentationWidth(line);
    if (arrayKey && trimmedLine.startsWith(ARRAY_ITEM_PREFIX)) {
      arrayItemWidth ??= width;
      // A list inside an item is not part of this one.
      if (width > arrayItemWidth) continue;
      const currentValue = frontmatter[arrayKey];
      frontmatter[arrayKey] = [
        ...(isStringArray(currentValue) ? currentValue : []),
        unquote(trimmedLine.slice(ARRAY_ITEM_PREFIX.length).trim()),
      ];
      continue;
    }

    if (width > keyWidth) {
      // Before any item this is a mapping, whose own lists are not the parent's.
      if (arrayItemWidth === undefined) arrayKey = undefined;
      continue;
    }

    arrayKey = undefined;
    arrayItemWidth = undefined;
    const separatorIndex = trimmedLine.indexOf(':');
    if (separatorIndex === -1) {
      continue;
    }

    const key = trimmedLine.slice(0, separatorIndex).trim();
    const rawValue = trimmedLine.slice(separatorIndex + 1).trim();
    if (!key) {
      continue;
    }
    keyWidth = width;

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

/** YAML forbids tabs here, but a line that starts with one is still not a top-level key. */
function indentationWidth(line: string): number {
  return line.length - line.replace(/^[\t ]+/, '').length;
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
