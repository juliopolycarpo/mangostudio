//! A port of `apps/shared/src/markdown/frontmatter.ts`'s
//! `parseMarkdownFrontmatter`, limited to the frontmatter half (the body is
//! never read by a scan).
//!
//! The parser is a deliberately tiny YAML subset — scalars, block scalars,
//! inline arrays, block arrays — and its quirks are part of the wire: a scalar
//! that `Number()` accepts becomes a number, so `name: 1e3` titles a resource
//! `1000`. Only top-level keys are read; a mapping under a key reads as an empty
//! array. Every rule below mirrors a line of the TypeScript original, and
//! `tests/fixtures/library-markdown/frontmatter-cases.json` is the case table
//! both hosts replay.

use std::collections::HashMap;

use super::js::{js_finite_number, js_number_to_string, js_trim};

const FRONTMATTER_BOUNDARY: &str = "---";
const ARRAY_ITEM_PREFIX: &str = "- ";

/// One frontmatter value, as `MarkdownFrontmatterValue` types it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum FrontmatterValue {
    /// A scalar that was neither a boolean nor a finite number.
    Text(String),
    /// A scalar `Number()` accepted as finite.
    Number(f64),
    /// `true` or `false`, exactly.
    Bool(bool),
    /// An inline `[a, b]` or block `- item` array.
    Array(Vec<String>),
}

impl FrontmatterValue {
    /// `scalarString` in `instance-reader.ts`: strings pass through, numbers
    /// and booleans print as `String(value)` would, arrays have no scalar.
    #[must_use]
    pub(crate) fn scalar_string(&self) -> Option<String> {
        match self {
            Self::Text(text) => Some(text.clone()),
            Self::Number(value) => Some(js_number_to_string(*value)),
            Self::Bool(value) => Some(value.to_string()),
            Self::Array(_) => None,
        }
    }
}

/// The frontmatter of `markdown`, keyed by name; empty when the document has
/// no complete `---` block.
///
/// # Example
///
/// ```ignore
/// let frontmatter = parse_frontmatter("---\nname: 1e3\n---\nbody");
/// assert_eq!(frontmatter["name"].scalar_string().as_deref(), Some("1000"));
/// ```
#[must_use]
pub(crate) fn parse_frontmatter(markdown: &str) -> HashMap<String, FrontmatterValue> {
    let normalized = markdown.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    if lines.first().map(|line| js_trim(line)) != Some(FRONTMATTER_BOUNDARY) {
        return HashMap::new();
    }
    let Some(closing) = lines
        .iter()
        .enumerate()
        .skip(1)
        .find(|(_, line)| js_trim(line) == FRONTMATTER_BOUNDARY)
        .map(|(index, _)| index)
    else {
        return HashMap::new();
    };
    parse_lines(&lines[1..closing])
}

fn parse_lines(lines: &[&str]) -> HashMap<String, FrontmatterValue> {
    let mut frontmatter = HashMap::new();
    let mut array_key: Option<String> = None;
    let mut array_item_width: Option<usize> = None;
    // The least indented key so far: a whole block may be indented, and a line
    // indented further than its keys belongs to the value above it.
    let mut key_width = usize::MAX;
    let mut index = 0;
    while let Some(line) = lines.get(index) {
        index += 1;
        let trimmed = js_trim(line);
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let width = indentation_width(line);
        if let Some(key) = array_key.as_ref()
            && let Some(item) = trimmed.strip_prefix(ARRAY_ITEM_PREFIX)
        {
            // A list inside an item is not part of this one.
            if width > *array_item_width.get_or_insert(width) {
                continue;
            }
            let mut items = match frontmatter.remove(key) {
                Some(FrontmatterValue::Array(items)) => items,
                _ => Vec::new(),
            };
            items.push(unquote(js_trim(item)));
            frontmatter.insert(key.clone(), FrontmatterValue::Array(items));
            continue;
        }
        if width > key_width {
            // Before any item this is a mapping, whose own lists are not the
            // parent's.
            if array_item_width.is_none() {
                array_key = None;
            }
            continue;
        }
        array_key = None;
        array_item_width = None;
        let Some(separator) = trimmed.find(':') else {
            continue;
        };
        let key = js_trim(&trimmed[..separator]);
        let raw = js_trim(&trimmed[separator + 1..]);
        if key.is_empty() {
            continue;
        }
        key_width = width;
        if raw.is_empty() {
            frontmatter.insert(key.to_string(), FrontmatterValue::Array(Vec::new()));
            array_key = Some(key.to_string());
            continue;
        }
        if let Some(header) = BlockScalarHeader::parse(raw) {
            let parent_indent = leading_spaces(line);
            let block = &lines[index..];
            let length = block
                .iter()
                .position(|line| !is_blank(line) && leading_spaces(line) <= parent_indent)
                .unwrap_or(block.len());
            let text = header.read(&block[..length], parent_indent);
            frontmatter.insert(key.to_string(), FrontmatterValue::Text(text));
            index += length;
            continue;
        }
        frontmatter.insert(key.to_string(), parse_scalar(raw));
    }
    frontmatter
}

/// What follows `|` or `>` on the line that opens a block scalar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BlockScalarHeader {
    folded: bool,
    /// `-` strips the final line breaks, `+` keeps them all, `None` keeps one.
    chomping: Option<char>,
    indentation: Option<usize>,
}

impl BlockScalarHeader {
    /// `BLOCK_SCALAR_HEADER`: at most one chomping and one indentation
    /// indicator, in either order. Text after them other than a comment makes
    /// the value a plain scalar, as `> 5 files` is.
    fn parse(raw: &str) -> Option<Self> {
        let (indicators, comment) = raw.split_once(['\t', ' ']).unwrap_or((raw, "#"));
        if !comment.trim_start_matches(['\t', ' ']).starts_with('#') {
            return None;
        }
        let mut characters = indicators.chars();
        let mut header = Self {
            folded: match characters.next()? {
                '>' => true,
                '|' => false,
                _ => return None,
            },
            chomping: None,
            indentation: None,
        };
        for character in characters {
            match character {
                '+' | '-' if header.chomping.is_none() => header.chomping = Some(character),
                '1'..='9' if header.indentation.is_none() => {
                    header.indentation = character.to_digit(10).map(|digit| digit as usize);
                }
                _ => return None,
            }
        }
        Some(header)
    }

    /// `readBlockScalar`: folding and chomping as YAML 1.2 section 8.1 defines
    /// them.
    fn read(self, lines: &[&str], parent_indent: usize) -> String {
        // Without an indicator the first line with text sets the indentation.
        let indent = self.indentation.map_or_else(
            || {
                lines
                    .iter()
                    .find(|line| !is_blank(line))
                    .map_or(usize::MAX, |line| leading_spaces(line))
            },
            |indentation| parent_indent + indentation,
        );
        let mut text = String::new();
        let mut has_text = false;
        let mut empty_lines = 0;
        let mut previous_keeps_breaks = false;
        for line in lines {
            let content = &line[indent.min(leading_spaces(line))..];
            if content.is_empty() {
                empty_lines += 1;
                continue;
            }
            // Folding joins two lines unless either is indented further than
            // the block.
            let keeps_breaks = !self.folded || content.starts_with(['\t', ' ']);
            if has_text && !keeps_breaks && !previous_keeps_breaks {
                if empty_lines == 0 {
                    text.push(' ');
                }
                text.push_str(&"\n".repeat(empty_lines));
            } else {
                text.push_str(&"\n".repeat(empty_lines + usize::from(has_text)));
            }
            text.push_str(content);
            has_text = true;
            empty_lines = 0;
            previous_keeps_breaks = keeps_breaks;
        }
        let final_breaks = match self.chomping {
            Some('-') => 0,
            Some(_) => empty_lines + usize::from(has_text),
            None => usize::from(has_text),
        };
        text.push_str(&"\n".repeat(final_breaks));
        text
    }
}

/// YAML forbids tabs here, but a line that starts with one is still not a
/// top-level key.
fn indentation_width(line: &str) -> usize {
    line.len() - line.trim_start_matches(['\t', ' ']).len()
}

fn leading_spaces(line: &str) -> usize {
    line.len() - line.trim_start_matches(' ').len()
}

fn is_blank(line: &str) -> bool {
    leading_spaces(line) == line.len()
}

fn parse_scalar(raw: &str) -> FrontmatterValue {
    if raw.len() >= 2 && raw.starts_with('[') && raw.ends_with(']') {
        let items = raw[1..raw.len() - 1]
            .split(',')
            .map(|item| unquote(js_trim(item)))
            .filter(|item| !item.is_empty())
            .collect();
        return FrontmatterValue::Array(items);
    }
    match raw {
        "true" => return FrontmatterValue::Bool(true),
        "false" => return FrontmatterValue::Bool(false),
        _ => {}
    }
    if let Some(value) = js_finite_number(raw) {
        return FrontmatterValue::Number(value);
    }
    FrontmatterValue::Text(unquote(raw))
}

/// `unquote`: reads a double-quoted scalar as `JSON.parse` does, and strips one
/// matching pair of `"` or `'` from anything else. A lone quote character both
/// starts and ends with itself, and `slice(1, -1)` makes it empty.
///
/// An escaped lone surrogate, which `JSON.parse` accepts, has no Rust `String`
/// and keeps its escapes here.
fn unquote(value: &str) -> String {
    let double_quoted = value.starts_with('"') && value.ends_with('"');
    if double_quoted && let Ok(text) = serde_json::from_str(value) {
        return text;
    }
    if !double_quoted && !(value.starts_with('\'') && value.ends_with('\'')) {
        return value.to_string();
    }
    value
        .get(1..value.len() - 1)
        .unwrap_or_default()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lone_quote_unquotes_to_empty_like_slice() {
        assert_eq!(unquote("\""), "");
        assert_eq!(unquote("'a'"), "a");
        assert_eq!(unquote("\"a'"), "\"a'");
    }

    #[test]
    fn frontmatter_cases_parse_as_the_shared_table_says() {
        let table: serde_json::Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/library-markdown/frontmatter-cases.json"
        ))
        .expect("the shared frontmatter case table is JSON");
        for case in table["cases"].as_array().expect("cases is an array") {
            let name = case["name"].as_str().expect("every case has a name");
            let document = case["document"].as_str().expect("every case has one");
            let received: serde_json::Value = parse_frontmatter(document)
                .into_iter()
                .map(|(key, value)| (key, as_json(value)))
                .collect::<serde_json::Map<_, _>>()
                .into();
            assert_eq!(
                received, case["frontmatter"],
                "{name}: {document:?} | expected {} | received {received}",
                case["frontmatter"]
            );
        }
    }

    fn as_json(value: FrontmatterValue) -> serde_json::Value {
        match value {
            FrontmatterValue::Text(text) => text.into(),
            // The table writes whole numbers without a fraction, as JavaScript does.
            FrontmatterValue::Number(number) if number.fract() == 0.0 => (number as i64).into(),
            FrontmatterValue::Number(number) => number.into(),
            FrontmatterValue::Bool(value) => value.into(),
            FrontmatterValue::Array(items) => items.into(),
        }
    }

    #[test]
    fn block_arrays_attach_to_the_key_that_opened_them() {
        let parsed = parse_frontmatter("---\ntools:\n  - read\n  - \"write\"\nname: x\n---\n");
        assert_eq!(
            parsed.get("tools"),
            Some(&FrontmatterValue::Array(vec![
                "read".into(),
                "write".into()
            ]))
        );
        assert_eq!(
            parsed.get("name"),
            Some(&FrontmatterValue::Text("x".into()))
        );
    }

    #[test]
    fn an_unterminated_block_is_no_frontmatter() {
        assert!(parse_frontmatter("---\nname: x\n").is_empty());
        assert!(parse_frontmatter("name: x\n---\n").is_empty());
    }
}
