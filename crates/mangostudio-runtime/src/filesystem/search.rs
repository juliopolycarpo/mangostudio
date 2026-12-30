//! Synchronous, bounded glob and grep operations for the runtime filesystem.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

use globset::GlobBuilder;
use mango_protocol::error::{RemoteError, codes};
use rquickjs::{CatchResultExt, Context, Function, Persistent, Runtime, context::intrinsic};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::capability::{
    BoundDir, CheckedChild, is_outside_policy_error, is_unreadable_error, open_checked_child,
    open_directory_if_present, open_existing_file, verify_opened_file,
};
use super::grep_prefilter::LinePrefilter;
use super::io::{check_cancel, detail_flag, io_error, open_read_scoped, path_error};
use super::policy::{CompiledPolicy, PathPolicy, absolute};
use super::text::clip_line;
use crate::result_value::object;
use crate::workspace::lexically_normalize;

const MAX_PATTERN_UTF16_UNITS: usize = 1_000;
const MAX_CANDIDATES: usize = 100_000;
const MAX_BRACE_ALTERNATIVES: usize = 1_000;
const GREP_FILE_BUDGET: Duration = Duration::from_secs(2);
/// The folder JavaScript package managers install into. It usually holds far more
/// files than the project itself, and they would use up the result limit.
const DEPENDENCY_DIRECTORY: &str = "node_modules";
/// The size up to which a file named directly in `path` is searched when
/// `max_file_size_bytes` is lower. That limit keeps a walk over many files short;
/// one file is bounded by [`GREP_FILE_BUDGET`].
const NAMED_FILE_MAX_BYTES: usize = 10_000_000;
/// Git's own data. Nearly every project has it, so a count of hidden entries that
/// includes it would say nothing.
const GIT_DIRECTORY: &str = ".git";
const QUICKJS_RUNTIME_BYTES: usize = 4 * 1024 * 1024;
const QUICKJS_INPUT_MULTIPLIER: usize = 8;

/// Parameters for the `fs.glob` contract method.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GlobParams {
    pub pattern: String,
    pub cwd: PathBuf,
    #[serde(deserialize_with = "deserialize_count")]
    pub max_results: usize,
    pub include_dotfiles: bool,
    pub absolute: bool,
    #[serde(default)]
    pub path_policy: PathPolicy,
}

/// Parameters for the `fs.grep` contract method.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GrepParams {
    pub pattern: String,
    pub input_path: String,
    pub resolved_path: PathBuf,
    pub glob: Option<String>,
    pub case_insensitive: bool,
    #[serde(deserialize_with = "deserialize_count")]
    pub max_results: usize,
    #[serde(deserialize_with = "deserialize_count")]
    pub max_matches_per_file: usize,
    #[serde(deserialize_with = "deserialize_size")]
    pub max_file_size_bytes: usize,
    pub include_dotfiles: bool,
    #[serde(default)]
    pub path_policy: PathPolicy,
    /// Whether `resolved_path` is the one file to search. Set by [`grep`].
    #[serde(skip)]
    names_a_file: bool,
}

// The catalog carries Number, not Integer. JS compares integer counters to
// these limits: count limits round up, while byte-size eligibility rounds down.
fn deserialize_count<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<usize, D::Error> {
    f64::deserialize(decoder).map(|value| value.ceil().max(0.0) as usize)
}

fn deserialize_size<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<usize, D::Error> {
    f64::deserialize(decoder).map(|value| value.floor().max(0.0) as usize)
}

/// Finds files and directories matching Bun's path-oriented glob subset.
pub(super) fn glob(params: GlobParams, cancel: &CancellationToken) -> Result<Value, RemoteError> {
    check_cancel(cancel)?;
    let search = search_root(&params.pattern, &params.cwd);
    let policy = params.path_policy.compile()?;
    policy.check(&params.cwd)?;
    policy.check(&search.root)?;
    let matcher = compile_glob(&params.pattern, &params.cwd)?;
    let dot_rule = DotRule::for_search(&params.pattern, &search);
    let mut dependencies = DependencyRule::new(&params.pattern, &search.root);
    let mut matches = Vec::with_capacity(params.max_results.min(5_000));
    let mut truncated = false;
    let mut candidates = 0;
    let mut hidden = 0usize;

    let incomplete = walk(
        &search.root,
        search.missing_root_is_empty,
        &policy,
        None,
        cancel,
        |entry| {
            let WalkEntry {
                relative,
                absolute,
                is_directory,
                allowed,
                ..
            } = entry;
            candidates += 1;
            if candidates > MAX_CANDIDATES {
                truncated = true;
                return Ok(WalkControl::Stop);
            }
            let match_path = if search.absolute {
                absolute.to_path_buf()
            } else {
                search.prefix.join(relative)
            };
            let relative_text = slash_path(&match_path);
            let dots = || dot_rule.check(&relative_text);
            let skip = is_directory
                && ((!params.include_dotfiles && !dots().below)
                    || (allowed && dependencies.skips(relative)));
            let next = if skip {
                WalkControl::SkipDirectory
            } else {
                WalkControl::Continue
            };
            let matched = matcher.is_match(&relative_text)
                && !(params.pattern.ends_with('/') && !is_directory)
                && !(is_directory
                    && params.pattern.ends_with("/**")
                    && relative_text == params.pattern.trim_end_matches("/**"));
            if allowed
                && !params.include_dotfiles
                && dot_rule.hides(&relative_text, is_directory, matched)
            {
                hidden += 1;
            }
            if !matched || (!params.include_dotfiles && !dots().path) || !allowed {
                return Ok(next);
            }
            if matches.len() >= params.max_results {
                truncated = true;
                return Ok(WalkControl::Stop);
            }
            matches.push(if params.absolute || search.absolute {
                absolute.to_string_lossy().into_owned()
            } else {
                search.display_path(&match_path)
            });
            Ok(next)
        },
    )
    .map_err(|error| {
        if error.code == codes::CANCELLED || error.details.is_some() {
            return error;
        }
        path_error(format!(
            "Cannot evaluate pattern \"{}\" in \"{}\": {}",
            params.pattern,
            params.cwd.display(),
            error.message
        ))
    })?;

    let mut result = object([
        ("pattern", Value::from(params.pattern)),
        ("cwd", json!(params.cwd)),
        (
            "matches",
            Value::Array(matches.into_iter().map(Value::String).collect()),
        ),
        ("truncated", Value::Bool(truncated || incomplete)),
    ]);
    report_count(&mut result, "skippedNodeModules", dependencies.skipped);
    report_count(&mut result, "skippedHidden", hidden);
    Ok(result)
}

/// Searches regular, non-binary files with an interruptible ECMAScript RegExp.
///
/// A folder search counts the files it leaves out by reason. A file named
/// directly that cannot be searched is an error with the reason.
pub(super) fn grep(
    mut params: GrepParams,
    cancel: &CancellationToken,
) -> Result<Value, RemoteError> {
    check_cancel(cancel)?;
    let policy = params.path_policy.compile()?;
    policy.check(&params.resolved_path)?;
    // Compiles the pattern once: it validates the request up front and its
    // engine then serves every candidate file of this operation.
    let mut matcher = GrepMatcher::new(&params.pattern, params.case_insensitive, cancel.clone())?;
    let (metadata, restricted_file, mut restricted_directory) = if policy.is_unrestricted() {
        (
            Some(fs::metadata(&params.resolved_path).map_err(|error| {
                path_error(format!("Cannot access \"{}\": {error}", params.input_path))
            })?),
            None,
            None,
        )
    } else {
        match open_directory_if_present(&policy, &params.resolved_path)? {
            Some(directory) => (None, None, Some(directory)),
            None => {
                let file = open_existing_file(&policy, &params.resolved_path)?;
                if !file.metadata().map_err(io_error)?.is_file() {
                    return Err(path_error(format!(
                        "Path \"{}\" is not a regular file or directory.",
                        params.input_path
                    )));
                }
                (None, Some(file), None)
            }
        }
    };
    let mut matches = Vec::with_capacity(params.max_results.min(5_000));
    let mut files = FileCounts::default();
    let mut hidden = 0usize;
    let mut skipped_dependencies = 0usize;
    let mut truncated = false;

    if restricted_file.is_some() || metadata.as_ref().is_some_and(fs::Metadata::is_file) {
        params.max_file_size_bytes = params.max_file_size_bytes.max(NAMED_FILE_MAX_BYTES);
        params.names_a_file = true;
        let display = params.resolved_path.to_string_lossy();
        let scan = match restricted_file {
            Some(file) => {
                scan_opened_file(file, &display, &params, &mut matcher, cancel, &mut matches)?
            }
            None => scan_file(
                &params.resolved_path,
                &display,
                &params,
                &policy,
                &mut matcher,
                cancel,
                &mut matches,
            )?,
        };
        if let Scan::Skipped(reason) = &scan {
            return Err(path_error(format!(
                "Cannot search \"{}\": {}.",
                params.input_path,
                reason.describe(params.max_file_size_bytes)
            )));
        }
        truncated = files.count(&scan);
    } else if restricted_directory.is_some() || metadata.as_ref().is_some_and(fs::Metadata::is_dir)
    {
        let filter = params
            .glob
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("**/*");
        let search = search_root(filter, &params.resolved_path);
        policy.check(&search.root)?;
        let file_matcher = compile_glob(filter, &params.resolved_path)?;
        // `*.ts` filters names, as in other search tools. Matched as a path, it
        // would find the files directly in the folder only.
        let positive = filter.trim_start_matches('!');
        let by_name = !positive.contains(std::path::is_separator);
        let dot_rule = if by_name && !is_excluding(filter) {
            DotRule::new(&format!("**/{positive}"))
        } else {
            DotRule::for_search(filter, &search)
        };
        let mut dependencies = DependencyRule::new(filter, &search.root);
        let mut candidates = 0usize;
        let opened_root = (search.root == params.resolved_path)
            .then(|| restricted_directory.take())
            .flatten();
        let incomplete = walk(
            &search.root,
            search.missing_root_is_empty,
            &policy,
            opened_root,
            cancel,
            |walked| {
                let WalkEntry {
                    relative,
                    absolute,
                    is_directory,
                    allowed,
                    file: entry,
                } = walked;
                candidates += 1;
                if candidates > MAX_CANDIDATES {
                    truncated = true;
                    return Ok(WalkControl::Stop);
                }
                let match_path = if search.absolute {
                    absolute.to_path_buf()
                } else {
                    search.prefix.join(relative)
                };
                let relative_text = slash_path(&match_path);
                let dots = || dot_rule.check(&relative_text);
                let matched = !is_directory
                    && file_matcher.is_match(if by_name {
                        relative_text.rsplit('/').next().unwrap_or(&relative_text)
                    } else {
                        &relative_text
                    });
                if allowed
                    && !params.include_dotfiles
                    && dot_rule.hides(&relative_text, is_directory, matched)
                {
                    hidden += 1;
                }
                if is_directory {
                    let skip = (!params.include_dotfiles && !dots().below)
                        || (allowed && dependencies.skips(relative));
                    return Ok(if skip {
                        WalkControl::SkipDirectory
                    } else {
                        WalkControl::Continue
                    });
                }
                if !matched || (!params.include_dotfiles && !dots().path) || !allowed {
                    return Ok(WalkControl::Continue);
                }
                let scan = if let Some(entry) = entry {
                    match open_candidate_file(&policy, absolute, entry)? {
                        Ok(file) => scan_opened_file(
                            file,
                            &search.display_path(&match_path),
                            &params,
                            &mut matcher,
                            cancel,
                            &mut matches,
                        )?,
                        Err(error) => Scan::failed(&error),
                    }
                } else {
                    scan_file(
                        absolute,
                        &search.display_path(&match_path),
                        &params,
                        &policy,
                        &mut matcher,
                        cancel,
                        &mut matches,
                    )?
                };
                truncated |= files.count(&scan);
                if matches.len() >= params.max_results {
                    truncated = true;
                    return Ok(WalkControl::Stop);
                }
                Ok(WalkControl::Continue)
            },
        )
        .map_err(|error| {
            if error.code == codes::CANCELLED || error.details.is_some() {
                return error;
            }
            path_error(format!(
                "Cannot search \"{}\": {}",
                params.input_path, error.message
            ))
        })?;
        truncated |= incomplete;
        skipped_dependencies = dependencies.skipped;
    } else {
        return Err(path_error(format!(
            "Path \"{}\" is not a regular file or directory.",
            params.input_path
        )));
    }

    let mut result = object([
        ("pattern", Value::from(params.pattern)),
        ("path", Value::from(params.input_path)),
        ("matches", Value::Array(matches)),
        ("filesScanned", json!(files.scanned)),
        ("truncated", Value::Bool(truncated)),
    ]);
    report_count(&mut result, "skippedNodeModules", skipped_dependencies);
    report_count(&mut result, "skippedHidden", hidden);
    report_count(&mut result, "skippedLargeFiles", files.large);
    report_count(&mut result, "skippedBinaryFiles", files.binary);
    report_count(&mut result, "skippedUnreadableFiles", files.unreadable);
    Ok(result)
}

/// A compiled path glob. A leading `!` excludes what the rest of the pattern matches against the
/// whole path.
struct PathGlob {
    matcher: globset::GlobMatcher,
    excluding: bool,
}

impl PathGlob {
    fn is_match(&self, path: &str) -> bool {
        self.matcher.is_match(path) != self.excluding
    }
}

/// Whether `pattern` names what it does not want: an odd number of leading `!`.
fn is_excluding(pattern: &str) -> bool {
    let marks = pattern.len() - pattern.trim_start_matches('!').len();
    marks % 2 == 1
}

struct SearchRoot {
    root: PathBuf,
    prefix: PathBuf,
    absolute: bool,
    explicit_current: bool,
    missing_root_is_empty: bool,
}

impl SearchRoot {
    fn display_path(&self, path: &Path) -> String {
        if self.explicit_current && !self.absolute {
            return format!(".{}{}", std::path::MAIN_SEPARATOR, path.to_string_lossy());
        }
        path.to_string_lossy().into_owned()
    }
}

fn search_root(pattern: &str, cwd: &Path) -> SearchRoot {
    let positive = pattern.trim_start_matches('!').trim_end_matches('/');
    let explicit_current = positive.starts_with("./");
    let positive = positive.strip_prefix("./").unwrap_or(positive);
    let path = Path::new(positive);
    let absolute = path.is_absolute();
    let mut prefix = PathBuf::new();
    let mut found_wildcard = false;
    for component in path.components() {
        let text = component.as_os_str().to_string_lossy();
        if component_has_glob(&text) {
            found_wildcard = true;
            break;
        }
        // The prefix is opened and shown as a path, so it holds the directory's
        // real name rather than its spelling in the pattern.
        if !cfg!(windows) && text.contains('\\') {
            prefix.push(unescape_glob(&text));
        } else {
            prefix.push(component);
        }
    }
    // A relative negative pattern matches entries outside its positive fixed
    // prefix, so it must retain the caller's original scan root.
    if is_excluding(pattern) && !absolute {
        prefix.clear();
        found_wildcard = true;
    }
    if !found_wildcard {
        prefix = prefix.parent().unwrap_or(Path::new("")).to_path_buf();
    }
    let root = if absolute {
        lexically_normalize(&prefix)
    } else {
        lexically_normalize(&cwd.join(&prefix))
    };
    SearchRoot {
        root,
        missing_root_is_empty: !prefix.as_os_str().is_empty(),
        prefix,
        absolute,
        explicit_current,
    }
}

fn component_has_glob(component: &str) -> bool {
    let mut escaped = false;
    for character in component.chars() {
        #[cfg(not(windows))]
        if !escaped && character == '\\' {
            escaped = true;
            continue;
        }
        if !escaped && matches!(character, '*' | '?' | '[' | '{') {
            return true;
        }
        escaped = false;
    }
    false
}

/// Removes the backslashes that escape characters in a glob component. Windows
/// has no escapes: a backslash there separates components.
///
/// A trailing backslash escapes nothing and is kept.
fn unescape_glob(component: &str) -> String {
    let mut literal = String::with_capacity(component.len());
    let mut characters = component.chars();
    while let Some(character) = characters.next() {
        if character == '\\' {
            literal.push(characters.next().unwrap_or(character));
        } else {
            literal.push(character);
        }
    }
    literal
}

fn compile_glob(pattern: &str, cwd: &Path) -> Result<PathGlob, RemoteError> {
    let normalized = pattern
        .trim_start_matches('!')
        .trim_start_matches("./")
        .trim_end_matches('/');
    let mut builder = GlobBuilder::new(normalized);
    builder
        .literal_separator(true)
        .backslash_escape(!cfg!(windows));
    let glob = builder.build().map_err(|error| {
        path_error(format!(
            "Cannot evaluate pattern \"{pattern}\" in \"{}\": {error}",
            cwd.display()
        ))
    })?;
    Ok(PathGlob {
        matcher: glob.compile_matcher(),
        excluding: is_excluding(pattern),
    })
}

fn check_pattern_length(pattern: &str) -> Result<(), RemoteError> {
    let units = pattern.encode_utf16().count();
    if units > MAX_PATTERN_UTF16_UNITS {
        return Err(grep_pattern_error(format!(
            "Pattern is {units} characters, past the {MAX_PATTERN_UTF16_UNITS}-character limit."
        )));
    }
    Ok(())
}

fn grep_pattern_error(message: impl Into<String>) -> RemoteError {
    RemoteError::new(codes::INTERNAL, message).with_detail("kind", "grep_pattern")
}

/// Matches one file may still contribute given the results collected so far.
fn match_allowance(params: &GrepParams, collected: usize) -> usize {
    params
        .max_matches_per_file
        .min(params.max_results.saturating_sub(collected))
}

/// What became of one file of a search.
#[derive(Debug, PartialEq)]
enum Scan {
    Complete,
    /// Matches were left out, the file used up [`GREP_FILE_BUDGET`], or it grew
    /// past the size limit while it was read.
    Incomplete,
    /// There was no file to search: it is gone, it is not a regular file, or no
    /// match allowance is left.
    Nothing,
    Skipped(SkipReason),
}

impl Scan {
    /// The outcome of a file that could not be opened or read.
    fn failed(error: &std::io::Error) -> Self {
        match error.kind() {
            std::io::ErrorKind::NotFound => Self::Nothing,
            _ => Self::Skipped(SkipReason::Unreadable(error.to_string())),
        }
    }
}

/// Why a file was not searched.
#[derive(Debug, PartialEq)]
enum SkipReason {
    Large(u64),
    Binary,
    Unreadable(String),
}

impl SkipReason {
    fn describe(&self, limit: usize) -> String {
        match self {
            Self::Large(size) => format!("it has {size} bytes and the limit is {limit} bytes"),
            Self::Binary => "it is a binary file".to_owned(),
            Self::Unreadable(error) => error.clone(),
        }
    }
}

/// The files of one grep: those searched, and those left out by reason.
#[derive(Default)]
struct FileCounts {
    scanned: usize,
    large: usize,
    binary: usize,
    unreadable: usize,
}

impl FileCounts {
    /// Adds one file. Returns whether it makes the answer incomplete.
    fn count(&mut self, scan: &Scan) -> bool {
        match scan {
            Scan::Complete | Scan::Incomplete => self.scanned += 1,
            Scan::Nothing => {}
            Scan::Skipped(SkipReason::Large(_)) => self.large += 1,
            Scan::Skipped(SkipReason::Binary) => self.binary += 1,
            Scan::Skipped(SkipReason::Unreadable(_)) => self.unreadable += 1,
        }
        *scan == Scan::Incomplete
    }
}

/// The check before a file is read: its reported length, or the outcome of a
/// file that is not read.
///
/// Files of the kernel, such as those in `/proc`, report a length of 0 and still
/// have content, so a named file is read whatever it reports. A search of a folder
/// does not: reading one of them can block or never end.
///
/// The metadata is taken lazily so an exhausted allowance costs no syscall.
///
/// # Example
///
/// ```ignore
/// let len = match scannable_len(params, matches.len(), || file.metadata()) {
///     Ok(len) => len,
///     Err(scan) => return Ok(scan),
/// };
/// ```
fn scannable_len(
    params: &GrepParams,
    collected: usize,
    metadata: impl FnOnce() -> std::io::Result<fs::Metadata>,
) -> Result<usize, Scan> {
    if match_allowance(params, collected) == 0 {
        return Err(Scan::Nothing);
    }
    let metadata = metadata().map_err(|error| Scan::failed(&error))?;
    #[cfg(test)]
    if let Some(change) = AFTER_LENGTH_CHECK.take() {
        change();
    }
    if !metadata.is_file() {
        return Err(Scan::Nothing);
    }
    match metadata.len() {
        0 if !params.names_a_file => Err(Scan::Complete),
        len if len > params.max_file_size_bytes as u64 => {
            Err(Scan::Skipped(SkipReason::Large(len)))
        }
        len => Ok(len as usize),
    }
}

fn scan_file(
    absolute: &Path,
    display: &str,
    params: &GrepParams,
    policy: &CompiledPolicy,
    matcher: &mut GrepMatcher,
    cancel: &CancellationToken,
    matches: &mut Vec<Value>,
) -> Result<Scan, RemoteError> {
    // Only a regular file is opened: opening a device can have effects.
    match fs::metadata(absolute) {
        Ok(metadata) if metadata.is_file() => {}
        Ok(_) => return Ok(Scan::Nothing),
        Err(error) => return Ok(Scan::failed(&error)),
    }
    let file = match open_read_scoped(policy, absolute) {
        Ok(file) => file,
        // The file may disappear or become unreadable after metadata checked it.
        // One file must not fail a search over many.
        Err(error) => {
            check_cancel(cancel)?;
            return Ok(Scan::Skipped(SkipReason::Unreadable(error.message)));
        }
    };
    scan_opened_file(file, display, params, matcher, cancel, matches)
}

/// Scans an opened file.
///
/// A file that grows past the size limit after its length was checked, such as a
/// live log, is searched up to its last whole line within the limit.
///
/// The caller owns the policy check performed on the open handle; this helper
/// deliberately never reconstructs the file's ambient path.
fn scan_opened_file(
    mut file: fs::File,
    display: &str,
    params: &GrepParams,
    matcher: &mut GrepMatcher,
    cancel: &CancellationToken,
    matches: &mut Vec<Value>,
) -> Result<Scan, RemoteError> {
    let len = match scannable_len(params, matches.len(), || file.metadata()) {
        Ok(len) => len,
        Err(scan) => return Ok(scan),
    };
    let mut bytes = Vec::with_capacity(len);
    let mut chunk = [0; 64 * 1024];
    loop {
        check_cancel(cancel)?;
        let remaining =
            (params.max_file_size_bytes.saturating_add(1) - bytes.len()).min(chunk.len());
        if remaining == 0 {
            break;
        }
        let count = match file.read(&mut chunk[..remaining]) {
            Ok(count) => count,
            Err(error) => return Ok(Scan::failed(&error)),
        };
        if count == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..count]);
        // Looks at the start only, so a binary file is left after its first chunk.
        if super::text::looks_binary(&bytes) {
            return Ok(Scan::Skipped(SkipReason::Binary));
        }
    }
    let cut = bytes.len() > params.max_file_size_bytes;
    if cut {
        bytes.truncate(params.max_file_size_bytes);
        let whole_lines = bytes.iter().rposition(|byte| *byte == b'\n');
        bytes.truncate(whole_lines.map_or(0, |end| end + 1));
    }
    // An empty text has no line, not one empty line for `^$` to match.
    let incomplete =
        !bytes.is_empty() && scan_bytes(bytes, display, params, matcher, cancel, matches)?;
    Ok(if cut || incomplete {
        Scan::Incomplete
    } else {
        Scan::Complete
    })
}

/// Adds the matching lines of a text. Returns whether some were left out.
fn scan_bytes(
    bytes: Vec<u8>,
    display: &str,
    params: &GrepParams,
    matcher: &mut GrepMatcher,
    cancel: &CancellationToken,
    matches: &mut Vec<Value>,
) -> Result<bool, RemoteError> {
    let content = String::from_utf8_lossy(&bytes);
    let prefilter = matcher.prefilter.clone();
    let regex = matcher.for_file(bytes.len())?;
    let matches_before_file = matches.len();
    let allowance = match_allowance(params, matches.len());
    let mut more_matches = false;
    let mut file_matches = 0usize;
    let strips_carriage_return = !names_carriage_return(&params.pattern);
    // The prefilter may yield no line at all, so cancellation is checked once
    // before the loop as well as per line.
    check_cancel(cancel)?;
    // The lossy `content`, not the raw bytes, is what the engine sees, so the
    // literal search runs on it too (a literal may contain U+FFFD).
    let lines: Box<dyn Iterator<Item = (usize, &str)>> = match prefilter.as_deref() {
        Some(prefilter) => Box::new(prefilter.candidate_lines(&content)),
        None => Box::new(content.split('\n').enumerate()),
    };
    for (index, mut line) in lines {
        check_cancel(cancel)?;
        // The `\r` of a CRLF ending is part of the line break, so `$` matches before it.
        // The prefilter's literals never hold one, so it keeps the same lines.
        if strips_carriage_return {
            line = line.strip_suffix('\r').unwrap_or(line);
        }
        match regex.is_match(line)? {
            JsMatch::Matched if matches.len() < params.max_results && file_matches < allowance => {
                matches
                    .push(json!({ "file": display, "line": index + 1, "text": clip_line(line) }));
                file_matches += 1;
            }
            JsMatch::Matched => {
                more_matches = true;
                break;
            }
            JsMatch::NotMatched => {}
            JsMatch::Interrupted => {
                // The scanner worker reports no partial matches when its timer
                // terminates it. Keeping these would claim results from a file
                // that was only partly searched.
                matches.truncate(matches_before_file);
                matcher.discard_engine();
                return Ok(true);
            }
        }
    }
    Ok(more_matches)
}

/// Whether `pattern` asks for a carriage return: a raw one, or `\r`, `\x0d`, `\u000d` or `\cM`.
/// Such a search is about line endings, so they stay on the lines.
fn names_carriage_return(pattern: &str) -> bool {
    pattern.contains('\r')
        // Each piece after a backslash starts an escape, unless the backslash was escaped.
        || pattern.replace(r"\\", "").split('\\').skip(1).any(|escape| {
            ["r", "x0d", "x0D", "u000d", "u000D", "cM", "cm"]
                .iter()
                .any(|name| escape.starts_with(name))
        })
}

/// The regular-expression engine of one grep operation.
///
/// Compiling the pattern and building its QuickJS context is the expensive
/// part of a scan, so it is done once and lent to every candidate file. What
/// is per file is reset in [`GrepMatcher::for_file`]: the heap limit, which is
/// sized to that file, and the wall-clock allowance. The matcher is owned by
/// one `grep` call on its blocking worker; nothing is shared or cached across
/// operations.
///
/// An engine whose file was interrupted is dropped rather than reset, so no
/// state of an abandoned match can reach the next file; the next
/// [`GrepMatcher::for_file`] compiles a fresh one.
///
/// # Example
///
/// ```ignore
/// let mut matcher = GrepMatcher::new("^needle", false, cancel.clone())?;
/// let regex = matcher.for_file(bytes.len())?;
/// let hit = regex.is_match("needle in a haystack")?;
/// ```
struct GrepMatcher {
    pattern: String,
    case_insensitive: bool,
    cancel: CancellationToken,
    file_budget: Duration,
    engine: Option<JavascriptRegex>,
    /// Lines without one of the pattern's required literals cannot match and
    /// skip the engine; `None` when the pattern has no certain literal.
    /// Shared so a scan can hold it beside the engine it borrows mutably.
    prefilter: Option<Arc<LinePrefilter>>,
}

impl GrepMatcher {
    /// Validates `pattern` and compiles it for the operation's files.
    fn new(
        pattern: &str,
        case_insensitive: bool,
        cancel: CancellationToken,
    ) -> Result<Self, RemoteError> {
        Self::with_file_budget(pattern, case_insensitive, cancel, GREP_FILE_BUDGET)
    }

    /// [`Self::new`] with a wall-clock allowance other than [`GREP_FILE_BUDGET`].
    fn with_file_budget(
        pattern: &str,
        case_insensitive: bool,
        cancel: CancellationToken,
        file_budget: Duration,
    ) -> Result<Self, RemoteError> {
        check_pattern_length(pattern)?;
        let mut matcher = Self {
            pattern: pattern.to_owned(),
            case_insensitive,
            cancel,
            file_budget,
            engine: None,
            prefilter: None,
        };
        matcher.engine = Some(matcher.compile(quickjs_heap_limit(pattern.len()))?);
        // Only once QuickJS accepted the pattern: the extractor assumes valid syntax.
        matcher.prefilter =
            LinePrefilter::for_pattern(pattern, regexp_flags(case_insensitive)).map(Arc::new);
        Ok(matcher)
    }

    fn compile(&self, heap_limit: usize) -> Result<JavascriptRegex, RemoteError> {
        JavascriptRegex::new(
            &self.pattern,
            self.case_insensitive,
            self.cancel.clone(),
            heap_limit,
        )
        // The interrupt handler also stops a compilation, which the engine
        // reports as an invalid pattern; a cancelled operation is not one.
        .map_err(|error| match check_cancel(&self.cancel) {
            Err(cancelled) => cancelled,
            Ok(()) => error,
        })
    }

    /// Prepares the engine for a file of `input_bytes` bytes.
    ///
    /// The heap limit is what a fresh engine would get for this file and the
    /// wall-clock allowance starts over, so an earlier file's size or slowness
    /// never counts against this one.
    fn for_file(&mut self, input_bytes: usize) -> Result<&JavascriptRegex, RemoteError> {
        let heap_limit = quickjs_heap_limit(input_bytes);
        let engine = match self.engine.take() {
            Some(engine) => engine,
            None => self.compile(heap_limit)?,
        };
        engine.set_heap_limit(heap_limit);
        engine.start_file_budget(self.file_budget);
        Ok(self.engine.insert(engine))
    }

    /// Drops the engine; the next file compiles a new one.
    fn discard_engine(&mut self) {
        self.engine = None;
    }
}

enum JsMatch {
    Matched,
    NotMatched,
    Interrupted,
}

struct JavascriptRegex {
    // Declared first: a persistent handle must be released before the
    // context and runtime it belongs to.
    test: Persistent<Function<'static>>,
    _runtime: Runtime,
    context: Context,
    cancel: CancellationToken,
    interruption: Arc<RegexInterruption>,
}

#[cfg(test)]
thread_local! {
    /// Engines built on this thread; grep runs synchronously on its caller's
    /// thread, so a test can count one operation's compilations without
    /// seeing another test's.
    static COMPILATIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
thread_local! {
    /// Runs once, between the next length check on this thread and the read, so a
    /// test can change the file there.
    static AFTER_LENGTH_CHECK: std::cell::Cell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::Cell::new(None) };
}

struct RegexInterruption {
    deadline: Mutex<Option<Instant>>,
    triggered: AtomicBool,
}

/// The flags of the `RegExp` every line is tested with. The literal prefilter
/// is built from the same string and refuses any flag it was not written for,
/// so a flag added here switches the prefilter off until the extractor learns it.
fn regexp_flags(case_insensitive: bool) -> &'static str {
    if case_insensitive { "i" } else { "" }
}

/// A QuickJS context with only what a grep pattern needs: `eval` for the two
/// scripts below, and the regular-expression compiler and `RegExp` itself. The
/// pattern is data handed to `new RegExp`, so Date, JSON, Proxy, Promise,
/// Map/Set, typed arrays and the rest of the standard library are never
/// reachable from it, and the context is cheaper to build than
/// `Context::full`. Lookbehind, named groups and Unicode property escapes live
/// in the regular-expression compiler, not in a separate intrinsic.
fn regexp_context(runtime: &Runtime) -> rquickjs::Result<Context> {
    Context::custom::<(
        intrinsic::Eval,
        intrinsic::RegExpCompiler,
        intrinsic::RegExp,
    )>(runtime)
}

impl JavascriptRegex {
    fn new(
        pattern: &str,
        case_insensitive: bool,
        cancel: CancellationToken,
        heap_limit: usize,
    ) -> Result<Self, RemoteError> {
        #[cfg(test)]
        COMPILATIONS.with(|count| count.set(count.get() + 1));
        let runtime =
            Runtime::new().map_err(|error| RemoteError::new(codes::INTERNAL, error.to_string()))?;
        runtime.set_memory_limit(heap_limit);
        // Stay below the blocking worker's native stack; an engine exception
        // must precede any OS-thread stack overflow.
        runtime.set_max_stack_size(512 * 1024);
        let interrupted_cancel = cancel.clone();
        let interruption = Arc::new(RegexInterruption {
            deadline: Mutex::new(None),
            triggered: AtomicBool::new(false),
        });
        let interrupted_deadline = Arc::clone(&interruption);
        runtime.set_interrupt_handler(Some(Box::new(move || {
            interrupted_cancel.is_cancelled() || interrupted_deadline.should_interrupt()
        })));
        let context = regexp_context(&runtime)
            .map_err(|error| RemoteError::new(codes::INTERNAL, error.to_string()))?;
        let source = serde_json::to_string(pattern).expect("a Rust string always serializes");
        let flags = serde_json::to_string(regexp_flags(case_insensitive))
            .expect("a Rust string always serializes");
        let test = context
            .with(|ctx| {
                ctx.eval::<(), _>(format!(
                    "globalThis.__mangoGrep = new RegExp({source}, {flags});"
                ))
                .catch(&ctx)
                .map_err(|error| error.to_string())?;
                // Compiled once so each line is a call, not a new program.
                ctx.eval::<Function, _>("(line) => __mangoGrep.test(line)")
                    .catch(&ctx)
                    .map(|test| Persistent::save(&ctx, test))
                    .map_err(|error| error.to_string())
            })
            .map_err(|error| {
                grep_pattern_error(format!("Invalid pattern \"{pattern}\": {error}"))
            })?;
        Ok(Self {
            test,
            _runtime: runtime,
            context,
            cancel,
            interruption,
        })
    }

    fn set_heap_limit(&self, heap_limit: usize) {
        self._runtime.set_memory_limit(heap_limit);
    }

    /// Starts the wall-clock allowance after compiling the regular expression.
    fn start_file_budget(&self, budget: Duration) {
        *self
            .interruption
            .deadline
            .lock()
            .expect("the regex deadline mutex is not poisoned") = Some(Instant::now() + budget);
        self.interruption.triggered.store(false, Ordering::Release);
    }

    fn is_match(&self, line: &str) -> Result<JsMatch, RemoteError> {
        if self.cancel.is_cancelled() {
            return Err(RemoteError::new(
                codes::CANCELLED,
                "Filesystem operation cancelled",
            ));
        }
        if self.interruption.expired() {
            return Ok(JsMatch::Interrupted);
        }
        match self.context.with(|ctx| {
            self.test
                .clone()
                .restore(&ctx)
                .and_then(|test| test.call::<_, bool>((line,)))
        }) {
            Ok(true) => Ok(JsMatch::Matched),
            Ok(false) => Ok(JsMatch::NotMatched),
            Err(_) if self.cancel.is_cancelled() => Err(RemoteError::new(
                codes::CANCELLED,
                "Filesystem operation cancelled",
            )),
            // The TypeScript scanner abandons a worker that hits its regex
            // resource limit. A compiled `RegExp#test` has no user error left
            // to report, so QuickJS errors here mean this file was incomplete.
            Err(_) => Ok(JsMatch::Interrupted),
        }
    }
}

impl RegexInterruption {
    fn expired(&self) -> bool {
        self.deadline
            .lock()
            .expect("the regex deadline mutex is not poisoned")
            .is_some_and(|deadline| Instant::now() >= deadline)
    }

    fn should_interrupt(&self) -> bool {
        let expired = self.expired();
        if expired {
            self.triggered.store(true, Ordering::Release);
        }
        expired
    }

    #[cfg(test)]
    fn was_triggered(&self) -> bool {
        self.triggered.load(Ordering::Acquire)
    }
}

fn quickjs_heap_limit(input_bytes: usize) -> usize {
    input_bytes
        .saturating_mul(QUICKJS_INPUT_MULTIPLIER)
        .saturating_add(QUICKJS_RUNTIME_BYTES)
}

enum WalkControl {
    Continue,
    /// Goes on without listing the directory that was just visited.
    SkipDirectory,
    Stop,
}

/// One directory entry as a walk reports it.
struct WalkEntry<'a> {
    /// The entry's path below the walk root.
    relative: &'a Path,
    /// The entry's path in the spelling the caller requested.
    absolute: &'a Path,
    is_directory: bool,
    /// Whether the path policy admits the entry. Decided once by the walk, so
    /// a visitor never resolves the path again. A walk without a policy admits
    /// everything.
    allowed: bool,
    /// The entry as a capability handle: set only for an allowed non-directory
    /// of a capability walk, which must open it through this handle.
    file: Option<&'a cap_std::fs::DirEntry>,
}

/// Visits everything below `root`. Returns whether a directory was left out
/// because this process may not read it, which makes the answer incomplete.
/// `root` itself has to be readable.
fn walk(
    root: &Path,
    missing_root_is_empty: bool,
    policy: &CompiledPolicy,
    opened_root: Option<BoundDir>,
    cancel: &CancellationToken,
    visit: impl FnMut(WalkEntry<'_>) -> Result<WalkControl, RemoteError>,
) -> Result<bool, RemoteError> {
    if policy.is_unrestricted() {
        walk_ambient(root, missing_root_is_empty, cancel, visit)
    } else if let Some(opened_root) = opened_root {
        walk_opened_capability(root, opened_root, policy, cancel, visit)
    } else {
        walk_capability(root, missing_root_is_empty, policy, cancel, visit)
    }
}

fn walk_ambient(
    root: &Path,
    missing_root_is_empty: bool,
    cancel: &CancellationToken,
    mut visit: impl FnMut(WalkEntry<'_>) -> Result<WalkControl, RemoteError>,
) -> Result<bool, RemoteError> {
    let mut unreadable = false;
    let mut directories = vec![PathBuf::new()];
    while let Some(relative_directory) = directories.pop() {
        check_cancel(cancel)?;
        let absolute_directory = root.join(&relative_directory);
        let entries = match fs::read_dir(&absolute_directory) {
            Ok(entries) => entries,
            Err(error)
                if missing_root_is_empty
                    && relative_directory.as_os_str().is_empty()
                    && matches!(
                        error.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                    ) =>
            {
                return Ok(false);
            }
            Err(error) if !relative_directory.as_os_str().is_empty() => {
                unreadable |= is_denied(error)?;
                continue;
            }
            Err(error) => return Err(io_error(error)),
        };
        for entry in entries {
            check_cancel(cancel)?;
            let entry = entry.map_err(io_error)?;
            let relative = relative_directory.join(entry.file_name());
            let absolute = root.join(&relative);
            let is_directory = entry.file_type().map_err(io_error)?.is_dir();
            match visit(WalkEntry {
                relative: &relative,
                absolute: &absolute,
                is_directory,
                allowed: true,
                file: None,
            })? {
                WalkControl::Continue if is_directory => directories.push(relative),
                WalkControl::Continue | WalkControl::SkipDirectory => {}
                WalkControl::Stop => return Ok(unreadable),
            }
        }
    }
    Ok(unreadable)
}

/// Whether a directory below the root of a walk may not be read. One that is
/// gone since its parent was listed leaves nothing out.
fn is_denied(error: std::io::Error) -> Result<bool, RemoteError> {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => Ok(true),
        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory => Ok(false),
        _ => Err(io_error(error)),
    }
}

fn walk_capability(
    root: &Path,
    missing_root_is_empty: bool,
    policy: &CompiledPolicy,
    cancel: &CancellationToken,
    visit: impl FnMut(WalkEntry<'_>) -> Result<WalkControl, RemoteError>,
) -> Result<bool, RemoteError> {
    walk_capability_with_hook(root, missing_root_is_empty, policy, cancel, || {}, visit)
}

/// [`walk_capability`], with a step between opening the root and listing it so
/// a test can swap the root there.
fn walk_capability_with_hook(
    root: &Path,
    missing_root_is_empty: bool,
    policy: &CompiledPolicy,
    cancel: &CancellationToken,
    after_root_open: impl FnOnce(),
    visit: impl FnMut(WalkEntry<'_>) -> Result<WalkControl, RemoteError>,
) -> Result<bool, RemoteError> {
    let root_path = root.to_path_buf();
    let root = match open_directory_if_present(policy, root)? {
        Some(root) => root,
        None if missing_root_is_empty => return Ok(false),
        None => return Err(io_error(std::io::Error::from(std::io::ErrorKind::NotFound))),
    };
    after_root_open();
    walk_opened_capability(&root_path, root, policy, cancel, visit)
}

fn walk_opened_capability(
    root_path: &Path,
    root: BoundDir,
    policy: &CompiledPolicy,
    cancel: &CancellationToken,
    mut visit: impl FnMut(WalkEntry<'_>) -> Result<WalkControl, RemoteError>,
) -> Result<bool, RemoteError> {
    // Resolved once: every entry's policy check needs the absolute spelling.
    let root_absolute = absolute(root_path)?;
    // The root is re-opened from the filesystem root, as `with_dir` always does,
    // and cloned out so the walk can keep it and open its children below it.
    let root_handle = match root.with_dir(|handle| handle.try_clone().map_err(io_error)) {
        Ok(handle) => handle,
        Err(error) if is_anchor_reopen_error(&error) => return Ok(false),
        Err(error) => return Err(error),
    };
    // Depth-first, one frame per directory on the path to the one being listed.
    // A frame keeps its handle and the names of its subdirectories still to
    // visit, not handles to them: a directory with thousands of subdirectories
    // would otherwise hold thousands of descriptors, and every descriptor past
    // the table's current size grows it, which stalls on a process with several
    // threads. Subdirectories are visited last to first, so the order matches a
    // stack that pushes each one as it is listed.
    let mut frames: Vec<WalkFrame> = Vec::new();
    let mut unreadable = false;
    let mut entering = Some(CheckedChild {
        dir: root_handle,
        final_path: root.final_path().to_path_buf(),
    });
    let mut entering_relative = PathBuf::new();
    loop {
        if let Some(directory) = entering.take() {
            check_cancel(cancel)?;
            let relative_directory = std::mem::take(&mut entering_relative);
            let requested_directory = root_absolute.join(&relative_directory);
            // The directory was checked when it was opened, so its non-symlink
            // children are authorized from that one check instead of by
            // resolving every entry's path again.
            let plain_children =
                policy.plain_children_of(&requested_directory, &directory.final_path);
            let mut subdirectories = Vec::new();
            let entries = match directory.dir.entries() {
                Ok(entries) => entries,
                Err(error) if !frames.is_empty() => {
                    unreadable |= is_denied(error)?;
                    continue;
                }
                Err(error) => return Err(io_error(error)),
            };
            for entry in entries {
                check_cancel(cancel)?;
                let entry = entry.map_err(io_error)?;
                let name = entry.file_name();
                let relative = relative_directory.join(&name);
                // Preserve the requested spelling for matching and display. The
                // capability helpers validate the handle's final host path before
                // it can be read or traversed.
                let absolute = root_path.join(&relative);
                let file_type = entry.file_type().map_err(io_error)?;
                let is_directory = file_type.is_dir();
                // Only a child known to be a directory or a regular file takes
                // the shortcut. A symlink may point anywhere, and a type the
                // filesystem did not report (`DT_UNKNOWN`) may be one, so those
                // are resolved in full; so is every entry off Unix, where a
                // reparse point is not guaranteed to report as a symlink.
                // The reported type is trusted only to decide whether a name
                // is listed. A filesystem that reports a symlink as a regular
                // file can disclose a name that already sits inside an allowed
                // directory, nothing more: contents are read through a handle
                // checked by `verify_opened_file`, and descent goes through
                // `open_checked_child`, which opens without following a symlink.
                let allowed = if cfg!(unix) && (is_directory || file_type.is_file()) {
                    plain_children.allows(&name)
                } else {
                    policy.allows(&absolute)
                };
                match visit(WalkEntry {
                    relative: &relative,
                    absolute: &absolute,
                    is_directory,
                    allowed,
                    file: (!is_directory && allowed).then_some(&entry),
                })? {
                    WalkControl::Continue if is_directory && allowed => subdirectories.push(name),
                    WalkControl::Continue | WalkControl::SkipDirectory => {}
                    WalkControl::Stop => return Ok(unreadable),
                }
            }
            frames.push(WalkFrame {
                dir: directory.dir,
                relative: relative_directory,
                subdirectories,
            });
        }
        let Some(frame) = frames.last_mut() else {
            return Ok(unreadable);
        };
        let Some(name) = frame.subdirectories.pop() else {
            frames.pop();
            continue;
        };
        let relative = frame.relative.join(&name);
        // A child that vanished or turned into a symlink since its parent was
        // listed is skipped. So is one that resolves outside the policy: the
        // frame's handle follows its directory when it is renamed, so that is a
        // parent moved out of the policy mid-walk, and its subtree is simply no
        // longer inside the search. One that may not be read is left out, and
        // any other failure ends the request.
        entering = match open_checked_child(policy, &root_path.join(&relative), &frame.dir, &name) {
            Ok(child) => child,
            Err(error) if is_outside_policy_error(&error) => None,
            Err(error) if is_unreadable_error(&error) => {
                unreadable = true;
                None
            }
            Err(error) => return Err(error),
        };
        entering_relative = relative;
    }
}

/// A directory the capability walk has listed and is still descending into.
struct WalkFrame {
    dir: cap_std::fs::Dir,
    relative: PathBuf,
    /// Names of the subdirectories not yet visited, the next one last.
    subdirectories: Vec<std::ffi::OsString>,
}

fn is_anchor_reopen_error(error: &RemoteError) -> bool {
    detail_flag(error, "anchorReopen") == Some(true)
}

fn open_candidate_file(
    policy: &CompiledPolicy,
    path: &Path,
    entry: &cap_std::fs::DirEntry,
) -> Result<std::io::Result<fs::File>, RemoteError> {
    let mut options = cap_std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt as _;

        options.custom_flags(nix::libc::O_NONBLOCK);
    }
    let file = match entry.open_with(&options) {
        Ok(file) => file,
        // One file must not fail a search over many.
        Err(error) => return Ok(Err(error)),
    };
    verify_opened_file(policy, path, file).map(Ok)
}

fn slash_path(path: &Path) -> String {
    path.to_string_lossy()
        .replace(std::path::MAIN_SEPARATOR, "/")
}

/// Keeps a search out of every [`DEPENDENCY_DIRECTORY`] unless the caller named
/// one, in the pattern or in the path to search.
struct DependencyRule {
    named: bool,
    /// Directories left out that the pattern could have matched in.
    skipped: usize,
}

impl DependencyRule {
    fn new(pattern: &str, root: &Path) -> Self {
        Self {
            // An excluding pattern names what it does not want.
            named: (!is_excluding(pattern) && pattern.contains(DEPENDENCY_DIRECTORY))
                || root
                    .components()
                    .any(|component| component.as_os_str() == DEPENDENCY_DIRECTORY),
            skipped: 0,
        }
    }

    /// Whether the search stays out of `directory`. Counts it if so, so ask once
    /// for each directory, and only for one the search would otherwise enter.
    fn skips(&mut self, directory: &Path) -> bool {
        let skips = !self.named
            && directory
                .file_name()
                .is_some_and(|name| name == DEPENDENCY_DIRECTORY);
        self.skipped += usize::from(skips);
        skips
    }
}

/// Adds the count only when there is one, so other answers cost the model nothing.
fn report_count(result: &mut Value, name: &str, count: usize) {
    if count > 0 {
        result[name] = json!(count);
    }
}

/// What a pattern allows when hidden names are left out: a name with a leading
/// dot counts only where the pattern spells that dot.
struct DotRule {
    /// The components of each pattern that the braces stand for.
    alternatives: Vec<Vec<PatternComponent>>,
}

/// All that the rule has to know about one component of a pattern.
#[derive(Clone, Copy, PartialEq, Eq)]
enum PatternComponent {
    AnyDepth,
    Hidden,
    Visible,
}

/// The answer of a [`DotRule`] about one path.
struct Allowed {
    path: bool,
    /// Whether anything inside the path can be allowed. A search does not list
    /// a directory where nothing can, however large the directory is.
    below: bool,
}

impl DotRule {
    /// The rule of a search for `pattern`. An excluding pattern names what it does not want, so
    /// it allows no hidden name beyond those of the folder an absolute pattern starts in.
    fn for_search(pattern: &str, search: &SearchRoot) -> Self {
        if !is_excluding(pattern) {
            return Self::new(pattern);
        }
        if search.prefix.as_os_str().is_empty() {
            return Self::new("**/*");
        }
        Self::new(&format!("{}/**/*", slash_path(&search.prefix)))
    }

    fn new(pattern: &str) -> Self {
        #[cfg(windows)]
        let pattern = pattern.replace('\\', "/");
        #[cfg(windows)]
        let pattern = pattern.as_str();
        let positive = pattern.trim_start_matches('!').trim_end_matches('/');
        let positive = positive.strip_prefix("./").unwrap_or(positive);
        let mut alternatives = Vec::new();
        for alternative in expand_braces(positive) {
            let components = alternative
                .split('/')
                .filter(|part| !part.is_empty())
                .map(|part| match part {
                    "**" => PatternComponent::AnyDepth,
                    _ if part.starts_with('.') => PatternComponent::Hidden,
                    _ => PatternComponent::Visible,
                })
                .collect();
            // Most braces list names or endings, which are all the same here.
            if !alternatives.contains(&components) {
                alternatives.push(components);
            }
        }
        Self { alternatives }
    }

    /// Whether the entry at `path` is left out only because its own name is
    /// hidden. `matched` says whether the pattern matches the entry itself; a
    /// directory also counts when the pattern could match below it.
    fn hides(&self, path: &str, is_directory: bool, matched: bool) -> bool {
        let name_start = path.rfind('/').map_or(0, |slash| slash + 1);
        let (parent, name) = path.split_at(name_start);
        if !name.starts_with('.') || name == GIT_DIRECTORY {
            return false;
        }
        let hidden = self.check(path);
        let visible = self.check(&format!("{parent}{}", name.replacen('.', "_", 1)));
        (matched && visible.path && !hidden.path)
            || (is_directory && visible.below && !hidden.below)
    }

    fn check(&self, path: &str) -> Allowed {
        let hidden: Vec<_> = path
            .split('/')
            .filter(|part| !part.is_empty())
            .map(|part| part.starts_with('.'))
            .collect();
        let mut allowed = Allowed {
            path: false,
            below: false,
        };
        for components in &self.alternatives {
            let mut previous = vec![false; hidden.len() + 1];
            previous[0] = true;
            for component in components {
                allowed.below |= previous[hidden.len()];
                let any_depth = *component == PatternComponent::AnyDepth;
                let mut current = if any_depth {
                    previous.clone()
                } else {
                    vec![false; hidden.len() + 1]
                };
                for (index, hidden) in hidden.iter().enumerate() {
                    let reached = if any_depth {
                        current[index]
                    } else {
                        previous[index]
                    };
                    if reached && (!hidden || *component == PatternComponent::Hidden) {
                        current[index + 1] = true;
                    }
                }
                allowed.below |= any_depth && current[hidden.len()];
                previous = current;
            }
            allowed.path |= previous[hidden.len()];
        }
        allowed
    }
}

/// The patterns that the braces of `pattern` stand for: `{a,b/c}/*` gives `a/*`
/// and `b/c/*`. The caller has compiled the pattern, so its braces are closed.
///
/// Braces multiply. Past [`MAX_BRACE_ALTERNATIVES`] the pattern is returned as
/// it is, and a hidden name or a slash inside its braces then finds less.
fn expand_braces(pattern: &str) -> Vec<String> {
    let mut expanded = Vec::new();
    let mut pending = vec![pattern.to_owned()];
    while let Some(next) = pending.pop() {
        if expanded.len() + pending.len() >= MAX_BRACE_ALTERNATIVES {
            return vec![pattern.to_owned()];
        }
        match first_braces(&next) {
            Some((before, alternatives, after)) => pending.extend(
                alternatives
                    .iter()
                    .map(|alternative| format!("{before}{alternative}{after}")),
            ),
            None => expanded.push(next),
        }
    }
    expanded
}

/// Splits `pattern` at its first braces into what is before them, their
/// alternatives, and what is after them.
fn first_braces(pattern: &str) -> Option<(&str, Vec<&str>, &str)> {
    let mut characters = pattern.char_indices();
    let (mut open, mut depth, mut alternatives) = (0, 0usize, Vec::new());
    let mut start = 0;
    while let Some((index, character)) = characters.next() {
        match character {
            // Neither an escaped character nor one in a class is a brace.
            '\\' if !cfg!(windows) => {
                characters.next();
            }
            '[' => {
                let mut first = true;
                for (_, character) in characters.by_ref() {
                    match character {
                        '!' | '^' if first => {}
                        ']' if !first => break,
                        _ => first = false,
                    }
                }
            }
            '{' => {
                if depth == 0 {
                    (open, start) = (index, index + 1);
                }
                depth += 1;
            }
            ',' if depth == 1 => {
                alternatives.push(&pattern[start..index]);
                start = index + 1;
            }
            '}' if depth > 0 => {
                depth -= 1;
                if depth == 0 {
                    alternatives.push(&pattern[start..index]);
                    return Some((&pattern[..open], alternatives, &pattern[index + 1..]));
                }
            }
            _ => {}
        }
    }
    None
}

#[cfg(test)]
#[path = "grep_prefilter_parity_tests.rs"]
mod prefilter_parity_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::scratch_dir;
    use mangostudio_runtime_core::assert_wire_eq;

    fn token() -> CancellationToken {
        CancellationToken::new()
    }

    #[test]
    fn wire_number_limits_preserve_javascript_counter_comparisons() {
        let params: GrepParams = serde_json::from_value(json!({
            "pattern":"x", "inputPath":".", "resolvedPath":".",
            "caseInsensitive":false,"maxResults":1.0,"maxMatchesPerFile":1.25,
            "maxFileSizeBytes":1.75,"includeDotfiles":false
        }))
        .unwrap();
        assert_eq!(params.max_results, 1);
        assert_eq!(params.max_matches_per_file, 2);
        assert_eq!(params.max_file_size_bytes, 1);
    }
    fn glob_params(root: &Path, pattern: &str) -> GlobParams {
        GlobParams {
            pattern: pattern.to_owned(),
            cwd: root.to_path_buf(),
            max_results: 100,
            include_dotfiles: false,
            absolute: false,
            path_policy: PathPolicy::default(),
        }
    }
    pub(super) fn grep_params(root: &Path, pattern: &str) -> GrepParams {
        GrepParams {
            pattern: pattern.to_owned(),
            input_path: ".".to_owned(),
            resolved_path: root.to_path_buf(),
            glob: None,
            case_insensitive: false,
            max_results: 100,
            max_matches_per_file: 10,
            max_file_size_bytes: 1024 * 1024,
            include_dotfiles: false,
            names_a_file: false,
            path_policy: PathPolicy::default(),
        }
    }

    /// Appends `added` to `path` right after the search has checked its length.
    fn grow_after_length_check(path: &Path, added: &str) {
        let (path, added) = (path.to_path_buf(), added.to_owned());
        AFTER_LENGTH_CHECK.set(Some(Box::new(move || {
            use std::io::Write as _;
            let mut file = fs::OpenOptions::new().append(true).open(path).unwrap();
            file.write_all(added.as_bytes()).unwrap();
        })));
    }

    fn lines_of(result: &Value) -> Vec<&str> {
        result["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|found| found["text"].as_str().unwrap())
            .collect()
    }

    #[test]
    fn grep_searches_a_file_that_grows_after_the_length_check() {
        let root = scratch_dir("filesystem-grep-grows");
        let log = root.join("live.log");
        for named in [true, false] {
            fs::write(&log, "hit one\n").unwrap();
            let searched: &Path = if named { &log } else { &root };
            grow_after_length_check(&log, "hit two\n");

            let result = grep(grep_params(searched, "hit"), &token())
                .unwrap_or_else(|error| panic!("named {named}: {}", error.message));

            assert_eq!(lines_of(&result), ["hit one", "hit two"], "named {named}");
            assert_eq!(result["truncated"], false, "named {named}");
            assert_eq!(result.get("skippedUnreadableFiles"), None, "named {named}");
        }
    }

    #[test]
    fn grep_searches_the_whole_lines_within_the_limit_of_a_file_that_grows_past_it() {
        let root = scratch_dir("filesystem-grep-grows-past-limit");
        let log = root.join("live.log");
        // With a limit of 16 bytes the cut falls inside "hit three".
        for (start, added, found) in [
            ("hit one\n", "hit 2\nhit three\n", &["hit one", "hit 2"][..]),
            ("hit", " and no line ending within the limit", &[][..]),
        ] {
            fs::write(&log, start).unwrap();
            let mut params = grep_params(&root, "hit|^$");
            params.max_file_size_bytes = 16;
            grow_after_length_check(&log, added);

            let result = grep(params, &token()).unwrap();

            // The empty string after the last line ending matches `^$`, as in any file.
            let lines: Vec<_> = lines_of(&result)
                .into_iter()
                .filter(|line| !line.is_empty())
                .collect();
            assert_eq!(lines, found, "{start:?} + {added:?}");
            assert_eq!(result["truncated"], true, "{start:?} + {added:?}");
            assert_eq!(result["filesScanned"], 1, "{start:?} + {added:?}");
            assert_eq!(result.get("skippedLargeFiles"), None);
            assert_eq!(result.get("skippedUnreadableFiles"), None);
        }
    }

    #[test]
    fn grep_reads_a_file_of_size_zero_only_when_it_is_named() {
        let root = scratch_dir("filesystem-grep-size-zero");
        let file = root.join("reports-nothing");
        for (named, found) in [(true, &["hit"][..]), (false, &[][..])] {
            fs::write(&file, "").unwrap();
            let searched: &Path = if named { &file } else { &root };
            grow_after_length_check(&file, "hit\n");

            let result = grep(grep_params(searched, "hit"), &token()).unwrap();

            assert_eq!(lines_of(&result), found, "named {named}");
            assert_eq!(result["filesScanned"], 1, "named {named}");
        }
    }

    #[test]
    fn grep_finds_no_line_in_an_empty_named_file() {
        let root = scratch_dir("filesystem-grep-empty-named");
        let file = root.join("empty.txt");
        fs::write(&file, "").unwrap();
        let result = grep(grep_params(&file, "^$"), &token()).unwrap();
        assert_eq!(result["matches"], json!([]));
        assert_eq!(result["filesScanned"], 1);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn grep_reads_a_named_proc_file_that_reports_size_zero() {
        let status = Path::new("/proc/self/status");
        assert_eq!(fs::metadata(status).unwrap().len(), 0, "reported size");
        let result = grep(grep_params(status, "^Name:"), &token()).unwrap();
        assert_eq!(result["matches"].as_array().unwrap().len(), 1, "{result}");
    }

    #[test]
    fn scannable_len_admits_only_non_empty_regular_files_within_the_size_limit() {
        let root = scratch_dir("filesystem-scannable-len");
        fs::write(root.join("empty.txt"), "").unwrap();
        fs::write(root.join("small.txt"), "abc").unwrap();
        fs::write(root.join("large.txt"), "abcdef").unwrap();
        let mut params = grep_params(&root, "x");
        params.max_file_size_bytes = 4;
        let len = |name: &str| scannable_len(&params, 0, || fs::metadata(root.join(name)));
        assert_eq!(len("small.txt"), Ok(3), "small regular file");
        assert_eq!(len("empty.txt"), Err(Scan::Complete), "size 0 in a folder");
        assert_eq!(
            len("large.txt"),
            Err(Scan::Skipped(SkipReason::Large(6))),
            "file past max_file_size_bytes"
        );
        assert_eq!(len("."), Err(Scan::Nothing), "directory");
        assert_eq!(len("missing.txt"), Err(Scan::Nothing), "missing file");

        params.names_a_file = true;
        let named = scannable_len(&params, 0, || fs::metadata(root.join("empty.txt")));
        assert_eq!(named, Ok(0), "size 0, named");
    }

    #[test]
    fn scannable_len_skips_without_reading_metadata_once_the_allowance_is_spent() {
        let root = scratch_dir("filesystem-scannable-len-allowance");
        let mut params = grep_params(&root, "x");
        params.max_results = 2;
        let unread = || -> std::io::Result<fs::Metadata> {
            panic!("metadata read although the result allowance is exhausted")
        };
        assert_eq!(scannable_len(&params, 2, unread), Err(Scan::Nothing));
        params.max_matches_per_file = 0;
        assert_eq!(scannable_len(&params, 0, unread), Err(Scan::Nothing));
    }

    #[test]
    fn glob_uses_bun_style_braces_recursive_patterns_dotfiles_and_native_order() {
        let root = scratch_dir("filesystem-search-glob");
        fs::create_dir_all(root.join("src/nested")).unwrap();
        fs::create_dir_all(root.join(".hidden")).unwrap();
        fs::create_dir_all(root.join("other")).unwrap();
        for (path, content) in [
            ("a.txt", "a"),
            ("b.md", "b"),
            (".hidden.txt", "h"),
            ("src/a.ts", "a"),
            ("src/.dot.ts", "d"),
            ("src/nested/b.ts", "b"),
            ("other/visible.md", "v"),
            (".hidden/visible.ts", "v"),
            (".hidden/.secret.ts", "s"),
            (".hidden/.dot.ts", "d"),
        ] {
            fs::write(root.join(path), content).unwrap();
        }
        let result = glob(glob_params(&root, "**/*.ts"), &token()).unwrap();
        assert_eq!(
            result["matches"],
            json!([
                format!("src{}a.ts", std::path::MAIN_SEPARATOR),
                format!(
                    "src{}nested{}b.ts",
                    std::path::MAIN_SEPARATOR,
                    std::path::MAIN_SEPARATOR
                )
            ])
        );
        let result = glob(glob_params(&root, "*.{txt,md}"), &token()).unwrap();
        let native_order: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name == "a.txt" || name == "b.md")
            .collect();
        assert_eq!(result["matches"], json!(native_order));
        let result = glob(glob_params(&root, "**/.dot.ts"), &token()).unwrap();
        assert_eq!(
            result["matches"],
            json!([format!("src{}.dot.ts", std::path::MAIN_SEPARATOR)])
        );
        let result = glob(glob_params(&root, ".hidden/*"), &token()).unwrap();
        assert_eq!(
            result["matches"],
            json!([format!(".hidden{}visible.ts", std::path::MAIN_SEPARATOR)])
        );
        let mut params = glob_params(&root, "**/*.ts");
        params.include_dotfiles = true;
        let result = glob(params, &token()).unwrap();
        assert!(
            result["matches"]
                .as_array()
                .unwrap()
                .contains(&json!(format!(
                    ".hidden{}.secret.ts",
                    std::path::MAIN_SEPARATOR
                )))
        );
        let result = glob(glob_params(&root, "!**/*.{ts,txt,md}"), &token()).unwrap();
        let mut folders: Vec<_> = result["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|found| found.as_str().unwrap().replace('\\', "/"))
            .collect();
        folders.sort();
        assert_eq!(folders, ["other", "src", "src/nested"]);
        let result = glob(glob_params(&root, "./*.txt"), &token()).unwrap();
        assert_eq!(
            result["matches"],
            json!([format!(".{}a.txt", std::path::MAIN_SEPARATOR)])
        );
        let result = glob(glob_params(&root, "./src/*.ts"), &token()).unwrap();
        assert_eq!(
            result["matches"],
            json!([format!(
                ".{}src{}a.ts",
                std::path::MAIN_SEPARATOR,
                std::path::MAIN_SEPARATOR
            )])
        );
        assert_eq!(
            glob(glob_params(&root, "missing/*.txt"), &token()).unwrap()["matches"],
            json!([])
        );
        assert_eq!(
            glob(glob_params(&root, "a.txt/*"), &token()).unwrap()["matches"],
            json!([])
        );

        let missing_cwd = root.join("missing");
        assert!(glob(glob_params(&missing_cwd, "*"), &token()).is_err());
    }

    /// Regression: after a leading `!` only the first path component was negated, so most
    /// excluding filters left out every file and answered "no matches".
    #[test]
    fn a_leading_negation_excludes_what_the_pattern_matches_against_the_whole_path() {
        const ALL: [&str; 6] = [
            "a.test.ts",
            "a.ts",
            "src/b.test.ts",
            "src/b.ts",
            "src/lib/c.ts",
            "tests/d.ts",
        ];
        let root = scratch_dir("filesystem-search-leading-negation");
        for file in ALL.iter().chain([
            &".env",
            &".hidden/h.ts",
            &"src/.cache/i.ts",
            &"node_modules/n.ts",
        ]) {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "needle\n").unwrap();
        }
        // The pattern, and the files it leaves out.
        let cases: [(&str, &[&str]); 9] = [
            ("!tests/**", &["tests/d.ts"]),
            ("!**/*.test.ts", &["a.test.ts", "src/b.test.ts"]),
            ("!**/tests/**", &["tests/d.ts"]),
            ("!src/lib/**", &["src/lib/c.ts"]),
            ("!src/**/*.test.ts", &["src/b.test.ts"]),
            ("!**/node_modules/**", &[]),
            ("!src/*.ts", &["src/b.test.ts", "src/b.ts"]),
            ("!.hidden/**", &[]),
            (
                "!{tests,src}/**",
                &["src/b.test.ts", "src/b.ts", "src/lib/c.ts", "tests/d.ts"],
            ),
        ];
        let relative = |found: &str| found.replace('\\', "/");
        for (pattern, excluded) in cases {
            let expected: Vec<_> = ALL
                .iter()
                .filter(|file| !excluded.contains(file))
                .map(ToString::to_string)
                .collect();

            let mut parameters = grep_params(&root, "needle");
            parameters.glob = Some(pattern.to_owned());
            let result = grep(parameters, &token()).unwrap();
            let mut searched: Vec<_> = result["matches"]
                .as_array()
                .unwrap()
                .iter()
                .map(|hit| relative(hit["file"].as_str().unwrap()))
                .collect();
            searched.sort();
            assert_eq!(
                searched, expected,
                "expected grep in \"{pattern}\" to search these files"
            );

            let result = glob(glob_params(&root, pattern), &token()).unwrap();
            let mut listed: Vec<_> = result["matches"]
                .as_array()
                .unwrap()
                .iter()
                .map(|found| relative(found.as_str().unwrap()))
                .filter(|found| root.join(found).is_file())
                .collect();
            listed.sort();
            assert_eq!(
                listed, expected,
                "expected glob \"{pattern}\" to list these files"
            );
        }
    }

    #[test]
    fn an_absolute_excluding_pattern_searches_under_a_hidden_folder_it_spells() {
        let root = scratch_dir("filesystem-search-absolute-negation");
        let base = root.join(".base");
        fs::create_dir_all(base.join(".inner")).unwrap();
        for file in ["keep.ts", "drop.js", ".inner/secret.ts"] {
            fs::write(base.join(file), "needle\n").unwrap();
        }
        let pattern = format!("!{}/*.js", base.to_string_lossy().replace('\\', "/"));

        let result = glob(glob_params(&root, &pattern), &token()).unwrap();

        assert_eq!(result["matches"], json!([base.join("keep.ts")]));
    }

    #[test]
    fn relative_parent_globs_scan_and_authorize_the_fixed_prefix() {
        let root = scratch_dir("filesystem-search-parent-prefix");
        let cwd = root.join("inside");
        let outside = root.join("outside");
        fs::create_dir(&cwd).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("match.txt"), "needle\n").unwrap();
        let expected = Path::new("..").join("outside").join("match.txt");

        let result = glob(glob_params(&cwd, "../outside/*.txt"), &token()).unwrap();
        assert_eq!(result["matches"], json!([expected]));

        let mut grep_parameters = grep_params(&cwd, "needle");
        grep_parameters.glob = Some("../outside/*.txt".to_string());
        let result = grep(grep_parameters, &token()).unwrap();
        assert_eq!(result["matches"][0]["file"], json!(expected));

        let mut denied = glob_params(&cwd, "../outside/*.txt");
        denied.path_policy.allowed_roots = vec![cwd];
        assert_eq!(
            glob(denied, &token()).unwrap_err().details.unwrap()["kind"],
            "path_access"
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn escaped_glob_metacharacters_match_literal_names_for_glob_and_grep() {
        let root = scratch_dir("filesystem-search-escaped-glob");
        fs::write(root.join("a*b.txt"), "needle\n").unwrap();
        fs::write(root.join("axb.txt"), "needle\n").unwrap();

        let result = glob(glob_params(&root, r"a\*b.txt"), &token()).unwrap();
        assert_eq!(result["matches"], json!(["a*b.txt"]));

        let mut grep_parameters = grep_params(&root, "needle");
        grep_parameters.glob = Some(r"a\*b.txt".to_string());
        let result = grep(grep_parameters, &token()).unwrap();
        assert_eq!(result["matches"].as_array().unwrap().len(), 1);
        assert_eq!(result["matches"][0]["file"], "a*b.txt");
    }

    #[cfg(not(windows))]
    #[test]
    fn escaped_glob_metacharacters_in_a_fixed_directory_name_the_real_directory() {
        let root = scratch_dir("filesystem-search-escaped-prefix");
        fs::create_dir_all(root.join("a[1]/sub")).unwrap();
        fs::create_dir(root.join("a1")).unwrap();
        for file in ["a[1]/b.txt", "a[1]/sub/c.txt", "a1/b.txt"] {
            fs::write(root.join(file), "needle\n").unwrap();
        }
        let absolute = format!(r"{}/a\[1\]/*.txt", root.display());
        let absolute_match = root.join("a[1]/b.txt").display().to_string();

        // Every expectation is what `new Bun.Glob(pattern).scanSync` returns for this tree.
        for (pattern, expected) in [
            (r"a\[1\]/*.txt", vec!["a[1]/b.txt"]),
            (r"a\[1\]/b.txt", vec!["a[1]/b.txt"]),
            (r"./a\[1\]/*.txt", vec!["./a[1]/b.txt"]),
            (r"a\[1\]/**/*.txt", vec!["a[1]/b.txt", "a[1]/sub/c.txt"]),
            (r"a[1]/*.txt", vec!["a1/b.txt"]),
            (&absolute, vec![absolute_match.as_str()]),
        ] {
            let result = glob(glob_params(&root, pattern), &token()).unwrap();
            let mut matches: Vec<_> = result["matches"]
                .as_array()
                .unwrap()
                .iter()
                .map(|path| path.as_str().unwrap())
                .collect();
            matches.sort_unstable();
            assert_eq!(matches, expected, "glob {pattern}");

            let mut grep_parameters = grep_params(&root, "needle");
            grep_parameters.glob = Some(pattern.to_string());
            let result = grep(grep_parameters, &token()).unwrap();
            let mut files: Vec<_> = result["matches"]
                .as_array()
                .unwrap()
                .iter()
                .map(|found| found["file"].as_str().unwrap())
                .collect();
            files.sort_unstable();
            assert_eq!(files, expected, "grep with glob {pattern}");
        }

        let mut denied = glob_params(&root, r"a\[1\]/*.txt");
        denied.path_policy.allowed_roots = vec![root.join("a1"), root.to_path_buf()];
        denied.path_policy.denied_roots = vec![root.join("a[1]")];
        assert_eq!(
            glob(denied, &token()).unwrap_err().details.unwrap()["kind"],
            "path_access",
            "expected the policy to see the real directory name"
        );
    }

    #[test]
    fn unescape_glob_keeps_escaped_characters_and_a_trailing_backslash() {
        for (component, expected) in [
            ("plain", "plain"),
            (r"a\[1\]", "a[1]"),
            (r"\*\?\{\}", "*?{}"),
            (r"a\\b", r"a\b"),
            (r"a\", r"a\"),
        ] {
            assert_eq!(
                unescape_glob(component),
                expected,
                "component {component:?}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_backslash_separates_components_in_a_windows_glob_prefix() {
        let root = scratch_dir("filesystem-search-windows-prefix");
        fs::create_dir_all(root.join("outer").join("inner")).unwrap();
        fs::write(root.join("outer").join("inner").join("b.txt"), "x").unwrap();
        let search = search_root(r"outer\inner\*.txt", &root);
        assert_eq!(search.prefix, Path::new("outer").join("inner"));
        assert_eq!(search.root, root.join("outer").join("inner"));
    }

    #[test]
    fn grep_supports_js_constructs_crlf_and_the_final_empty_line() {
        let root = scratch_dir("filesystem-search-grep");
        fs::write(root.join("sample.txt"), "Foofoo\r\nfoofoo\nlast\n").unwrap();
        for (pattern, expected) in [
            ("(?<=foo)foo", 2),
            ("(foo)\\1", 2),
            ("(?<word>foo)\\k<word>", 2),
        ] {
            let mut params = grep_params(&root, pattern);
            params.case_insensitive = true;
            let result = grep(params, &token()).unwrap();
            assert_eq!(
                result["matches"].as_array().unwrap().len(),
                expected,
                "{pattern}"
            );
        }
        let result = grep(grep_params(&root, "^$"), &token()).unwrap();
        assert_eq!(
            result["matches"],
            json!([{ "file": "sample.txt", "line": 4, "text": "" }])
        );
    }

    /// Regression: the `\r` of a CRLF ending stayed on the line, so `$` did not match before it.
    #[test]
    fn grep_reads_crlf_as_a_line_break_unless_the_pattern_asks_for_the_carriage_return() {
        let lf = "import a;\n\nconst b = 1;\nfoo(b)\n\n";
        let root = scratch_dir("filesystem-search-grep-crlf");
        fs::write(root.join("lf.ts"), lf).unwrap();
        fs::write(root.join("crlf.ts"), lf.replace('\n', "\r\n")).unwrap();
        let search = |pattern: &str, file: &str| {
            let result = grep(grep_params(&root.join(file), pattern), &token()).unwrap();
            result["matches"]
                .as_array()
                .unwrap()
                .iter()
                .map(|hit| (hit["line"].as_u64().unwrap(), hit["text"].clone()))
                .collect::<Vec<_>>()
        };
        // With and without a literal for the prefilter to find.
        for pattern in [
            ";$",
            "a;$",
            r"\)$",
            r"foo\(b\)$",
            "^$",
            "[^;]$",
            r"\s+$",
            "b",
            // A backslash and an `r`, not a carriage return.
            r"\\r|;$",
        ] {
            assert_eq!(
                search(pattern, "crlf.ts"),
                search(pattern, "lf.ts"),
                "expected \"{pattern}\" to find the same lines and text in CRLF as in LF"
            );
        }
        for pattern in [r"\r$", "\r$", r"\x0D$", r"\u000d$", r"\cM$", r";\r?$"] {
            let found = search(pattern, "crlf.ts");
            assert!(
                found
                    .iter()
                    .any(|(line, text)| *line == 1 && text == "import a;\r"),
                "expected \"{pattern}\" to see the carriage return | received: {found:?}"
            );
        }
    }

    #[test]
    fn grep_preserves_explicit_current_paths_and_empty_fixed_prefixes() {
        let root = scratch_dir("filesystem-search-grep-prefix");
        fs::write(root.join("sample.txt"), "needle\n").unwrap();
        let mut params = grep_params(&root, "needle");
        params.glob = Some("./*.txt".to_string());
        let result = grep(params, &token()).unwrap();
        assert_eq!(
            result["matches"][0]["file"],
            format!(".{}sample.txt", std::path::MAIN_SEPARATOR)
        );

        for filter in ["missing/*.txt", "sample.txt/*"] {
            let mut params = grep_params(&root, "needle");
            params.glob = Some(filter.to_string());
            let result = grep(params, &token()).unwrap();
            assert_eq!(result["matches"], json!([]));
            assert_eq!(result["filesScanned"], 0);
        }
    }

    #[cfg(windows)]
    #[test]
    fn dot_rules_accept_native_absolute_windows_patterns() {
        let rule = DotRule::new(r"C:\workspace\*.txt");
        assert!(rule.check("C:/workspace/file.txt").path);
    }

    #[test]
    fn grep_enforces_caps_binary_filter_policy_and_cancellation() {
        let root = scratch_dir("filesystem-search-bounds");
        fs::write(root.join("a.txt"), "hit\nhit\nhit\n").unwrap();
        fs::write(root.join("binary.txt"), b"hit\0").unwrap();
        let mut params = grep_params(&root, "hit");
        params.max_matches_per_file = 1;
        let result = grep(params, &token()).unwrap();
        assert_eq!(result["matches"].as_array().unwrap().len(), 1);
        assert_eq!(result["filesScanned"], 1);
        assert_eq!(result["truncated"], true);
        let cancelled = token();
        cancelled.cancel();
        assert_eq!(
            glob(glob_params(&root, "**/*"), &cancelled)
                .unwrap_err()
                .code,
            codes::CANCELLED
        );
    }

    /// A pre-cancelled grep is refused before it compiles its policy, its
    /// pattern, or touches the path: the invalid pattern and missing root
    /// here would each fail differently if any of that work ran first.
    #[test]
    fn grep_refuses_a_pre_cancelled_call_before_any_work() {
        let root = scratch_dir("filesystem-search-precancel");
        let cancelled = token();
        cancelled.cancel();
        let params = grep_params(&root.join("missing"), "(unclosed");

        let refused = grep(params, &cancelled);
        let code = refused.as_ref().err().map(|error| error.code.clone());
        assert_eq!(
            code.as_deref(),
            Some(codes::CANCELLED),
            "expected a pre-cancelled grep refused as {} | received: {refused:?}",
            codes::CANCELLED
        );
    }

    #[test]
    fn search_roots_must_be_authorized_before_the_walk_starts() {
        let dir = scratch_dir("filesystem-search-root-policy");
        let allowed = dir.join("allowed");
        let outside = dir.join("outside");
        fs::create_dir(&allowed).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "secret").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![allowed.clone()],
            ..PathPolicy::default()
        };

        let mut params = glob_params(&outside, "**/*");
        params.path_policy = policy.clone();
        let error = glob(params, &token()).unwrap_err();
        assert_eq!(error.details.unwrap()["kind"], "path_access");

        let mut params = glob_params(&allowed, &format!("{}/**/*", outside.display()));
        params.path_policy = policy.clone();
        let error = glob(params, &token()).unwrap_err();
        assert_eq!(error.details.unwrap()["kind"], "path_access");

        let mut params = grep_params(&outside, "secret");
        params.path_policy = policy;
        let error = grep(params, &token()).unwrap_err();
        assert_eq!(error.details.unwrap()["kind"], "path_access");
    }

    #[test]
    fn glob_and_grep_answer_with_exactly_their_documented_fields() {
        let root = scratch_dir("filesystem-search-whole-results");
        fs::write(root.join("match.txt"), "one\nneedle two\n").unwrap();

        assert_wire_eq!(
            glob(glob_params(&root, "*.txt"), &token()).unwrap(),
            json!({
                "pattern": "*.txt",
                "cwd": root.to_string_lossy(),
                "matches": ["match.txt"],
                "truncated": false,
            }),
            "expected the whole fs.glob answer | received a different object"
        );
        assert_wire_eq!(
            grep(grep_params(&root, "needle"), &token()).unwrap(),
            json!({
                "pattern": "needle",
                "path": ".",
                "matches": [{"file": "match.txt", "line": 2, "text": "needle two"}],
                "filesScanned": 1,
                "truncated": false,
            }),
            "expected the whole fs.grep answer | received a different object"
        );
    }

    #[test]
    fn restricted_glob_and_grep_keep_their_existing_result_shapes() {
        let root = scratch_dir("filesystem-search-capability-results");
        fs::write(root.join("match.txt"), "needle\n").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        };

        let mut glob_parameters = glob_params(&root, "*.txt");
        glob_parameters.path_policy = policy.clone();
        assert_eq!(
            glob(glob_parameters, &token()).unwrap()["matches"],
            json!(["match.txt"])
        );

        let mut grep_parameters = grep_params(&root, "needle");
        grep_parameters.path_policy = policy;
        assert_eq!(
            grep(grep_parameters, &token()).unwrap()["matches"],
            json!([{ "file": "match.txt", "line": 1, "text": "needle" }])
        );
    }

    #[test]
    fn restricted_grep_still_reads_files_when_the_size_limit_is_usize_max() {
        let root = scratch_dir("filesystem-search-capability-max-size");
        fs::write(root.join("match.txt"), "needle\n").unwrap();
        let mut parameters = grep_params(&root, "needle");
        parameters.max_file_size_bytes = usize::MAX;
        parameters.path_policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        };
        assert_eq!(
            grep(parameters, &token()).unwrap()["matches"],
            json!([{ "file": "match.txt", "line": 1, "text": "needle" }]),
            "expected the match to survive an unbounded maxFileSizeBytes"
        );
    }

    #[cfg(unix)]
    #[test]
    fn restricted_grep_rejects_non_regular_root_handles() {
        use nix::sys::stat::Mode;
        use nix::unistd::mkfifo;

        let root = scratch_dir("filesystem-search-capability-fifo");
        let fifo = root.join("input");
        mkfifo(&fifo, Mode::S_IRUSR | Mode::S_IWUSR).unwrap();
        let mut parameters = grep_params(&fifo, "needle");
        parameters.input_path = "input".to_string();
        parameters.path_policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        };

        assert_eq!(
            grep(parameters, &token()).unwrap_err().message,
            "Path \"input\" is not a regular file or directory."
        );
    }

    #[cfg(unix)]
    #[test]
    fn restricted_grep_skips_unmatched_fifo_before_opening_candidates() {
        use nix::sys::stat::Mode;
        use nix::unistd::mkfifo;

        let root = scratch_dir("filesystem-search-unmatched-fifo");
        mkfifo(root.join("unmatched.fifo").as_path(), Mode::S_IRUSR).unwrap();
        let mut parameters = grep_params(&root, "needle");
        parameters.glob = Some("*.txt".to_owned());
        parameters.path_policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        };

        let result = grep(parameters, &token()).unwrap();

        assert_eq!(result["matches"], json!([]));
        assert_eq!(result["filesScanned"], 0);
        assert_eq!(result["truncated"], false);
    }

    #[cfg(unix)]
    #[test]
    fn restricted_walk_never_reads_through_a_root_swapped_after_authorization() {
        let sandbox = scratch_dir("filesystem-search-capability-swap");
        let allowed = sandbox.join("allowed");
        let root = allowed.join("workspace");
        let parked = allowed.join("workspace-before-swap");
        let outside = sandbox.join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(root.join("in-scope.txt"), "safe").unwrap();
        fs::write(outside.join("in-scope.txt"), "leaked").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![allowed],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let swap_root = || {
            fs::rename(&root, &parked).unwrap();
            std::os::unix::fs::symlink(&outside, &root).unwrap();
        };
        let mut offered_file = false;

        walk_capability_with_hook(&root, false, &policy, &token(), swap_root, |entry| {
            offered_file |= !entry.is_directory && entry.file.is_some();
            Ok(WalkControl::Continue)
        })
        .unwrap();

        assert!(!offered_file, "the replacement path must never be opened");
    }

    /// A root with an in-policy file, a symlinked directory and a symlinked file
    /// that both point outside the containment root, and an in-policy symlink.
    #[cfg(unix)]
    fn escape_fixture(name: &str) -> (crate::test_support::ScratchDir, PathBuf, PathPolicy) {
        use std::os::unix::fs::symlink;

        let sandbox = scratch_dir(name);
        let root = sandbox.join("root");
        let outside = sandbox.join("outside");
        fs::create_dir_all(root.join("inside")).unwrap();
        fs::create_dir_all(outside.join("deep")).unwrap();
        fs::write(root.join("inside/kept.txt"), "needle kept\n").unwrap();
        fs::write(outside.join("secret.txt"), "needle leaked\n").unwrap();
        fs::write(outside.join("deep/secret.txt"), "needle leaked deep\n").unwrap();
        symlink(&outside, root.join("linked-dir")).unwrap();
        symlink(outside.join("secret.txt"), root.join("linked-file.txt")).unwrap();
        // Relative, so the capability sandbox can follow it.
        symlink("inside/kept.txt", root.join("linked-inside.txt")).unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.clone()],
            containment_root: Some(root.clone()),
            ..PathPolicy::default()
        };
        (sandbox, root, policy)
    }

    #[cfg(unix)]
    #[test]
    fn restricted_glob_never_reports_or_follows_a_symlink_that_escapes_the_root() {
        let (_sandbox, root, policy) = escape_fixture("filesystem-search-glob-escape");
        let mut params = glob_params(&root, "**/*");
        params.path_policy = policy;

        let result = glob(params, &token()).unwrap();
        let mut matches: Vec<&str> = result["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|path| path.as_str().unwrap())
            .collect();
        matches.sort_unstable();

        assert_eq!(
            matches,
            ["inside", "inside/kept.txt", "linked-inside.txt"],
            "expected only entries that resolve inside {} | a `linked-dir` or `linked-file.txt` entry means an escaping symlink was reported or followed",
            root.display()
        );
    }

    #[cfg(unix)]
    #[test]
    fn restricted_grep_never_reads_through_a_symlink_that_escapes_the_root() {
        let (_sandbox, root, policy) = escape_fixture("filesystem-search-grep-escape");
        let mut params = grep_params(&root, "needle");
        params.path_policy = policy;

        let result = grep(params, &token()).unwrap();
        let mut files: Vec<&str> = result["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|hit| hit["file"].as_str().unwrap())
            .collect();
        files.sort_unstable();

        assert_eq!(
            files,
            ["inside/kept.txt", "linked-inside.txt"],
            "expected hits only from files that resolve inside {} | a `leaked` hit means an escaping symlink was followed",
            root.display()
        );
        assert_eq!(result["filesScanned"], 2);
    }

    /// Every path a walk reports below `root`, in the order it reports them.
    fn walked_paths(root: &Path, policy: &CompiledPolicy) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        walk(root, false, policy, None, &token(), |entry| {
            paths.push(entry.relative.to_path_buf());
            Ok(WalkControl::Continue)
        })
        .unwrap();
        paths
    }

    #[test]
    fn a_search_leaves_node_modules_out_unless_the_caller_names_it() {
        let root = scratch_dir("filesystem-search-node-modules");
        for file in [
            "src/app.js",
            "node_modules/a/index.js",
            "web/node_modules/b/index.js",
        ] {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "needle\n").unwrap();
        }
        let policies = || {
            let confined = PathPolicy {
                allowed_roots: vec![root.to_path_buf()],
                ..PathPolicy::default()
            };
            [("open", PathPolicy::default()), ("confined", confined)]
        };
        let sorted = |mut files: Vec<String>| {
            files.sort();
            files
        };
        // (pattern, directory to search, files found, `skippedNodeModules`)
        let cases: [(&str, &str, &[&str], Value); 8] = [
            ("**/*.js", "", &["src/app.js"], json!(2)),
            ("{src,web}/**/*.js", "", &["src/app.js"], json!(2)),
            ("!node_modules/**/*.js", "", &["src/app.js"], json!(2)),
            ("src/**/*.js", "", &["src/app.js"], Value::Null),
            // Nothing below a folder can match, so none was left out.
            ("./*.js", "", &[], Value::Null),
            (
                "**/node_modules/**/*.js",
                "",
                &["node_modules/a/index.js", "web/node_modules/b/index.js"],
                Value::Null,
            ),
            (
                "web/node_modules/**/*.js",
                "",
                &["web/node_modules/b/index.js"],
                Value::Null,
            ),
            ("**/*.js", "node_modules/a", &["index.js"], Value::Null),
        ];
        for (pattern, directory, files, skipped) in cases {
            for (policy, path_policy) in policies() {
                let mut parameters = glob_params(&root.join(directory), pattern);
                parameters.path_policy = path_policy.clone();
                let result = glob(parameters, &token()).unwrap();
                let found = result["matches"].as_array().unwrap().iter();
                // An excluding pattern also lists the folders it does not match.
                let found = found
                    .map(|path| path.as_str().unwrap().replace('\\', "/"))
                    .filter(|path| root.join(directory).join(path).is_file());
                assert_eq!(
                    (
                        sorted(found.collect()),
                        result.get("skippedNodeModules").cloned()
                    ),
                    (
                        files.iter().map(|file| (*file).to_owned()).collect(),
                        (!skipped.is_null()).then(|| skipped.clone())
                    ),
                    "expected {policy} glob \"{pattern}\" in \"{directory}\" to answer (matches, skippedNodeModules)"
                );

                let mut parameters = grep_params(&root.join(directory), "needle");
                parameters.glob = Some(pattern.to_owned());
                parameters.path_policy = path_policy;
                let result = grep(parameters, &token()).unwrap();
                let found = result["matches"].as_array().unwrap().iter();
                let found = found.map(|hit| hit["file"].as_str().unwrap().replace('\\', "/"));
                assert_eq!(
                    (
                        sorted(found.collect()),
                        result.get("skippedNodeModules").cloned()
                    ),
                    (
                        files.iter().map(|file| (*file).to_owned()).collect(),
                        (!skipped.is_null()).then(|| skipped.clone())
                    ),
                    "expected {policy} grep in \"{pattern}\" in \"{directory}\" to answer (files, skippedNodeModules)"
                );
            }
        }
    }

    /// A search without a policy, and one confined to `root`. They walk and open
    /// files in different ways.
    fn open_and_confined(root: &Path) -> [(&'static str, PathPolicy); 2] {
        let confined = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        };
        [("open", PathPolicy::default()), ("confined", confined)]
    }

    #[test]
    fn a_grep_filter_without_a_slash_matches_file_names_at_any_depth() {
        let root = scratch_dir("filesystem-grep-name-filter");
        for file in ["top.ts", "src/a.ts", "src/deep/b.ts", "src/deep/c.js"] {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "needle\n").unwrap();
        }
        let cases: [(&str, &[&str]); 8] = [
            ("*.ts", &["src/a.ts", "src/deep/b.ts", "top.ts"]),
            ("*.{js,jsx}", &["src/deep/c.js"]),
            ("b.ts", &["src/deep/b.ts"]),
            ("!*.ts", &["src/deep/c.js"]),
            ("./*.ts", &["./top.ts"]),
            ("src/*.ts", &["src/a.ts"]),
            ("**/*.js", &["src/deep/c.js"]),
            ("{src/a,b}.ts", &["src/a.ts"]),
        ];
        for (filter, files) in cases {
            for (policy, path_policy) in open_and_confined(&root) {
                let mut parameters = grep_params(&root, "needle");
                parameters.glob = Some(filter.to_owned());
                parameters.path_policy = path_policy;
                let result = grep(parameters, &token()).unwrap();
                let found = result["matches"].as_array().unwrap().iter();
                let mut found: Vec<_> = found
                    .map(|hit| hit["file"].as_str().unwrap().replace('\\', "/"))
                    .collect();
                found.sort();
                assert_eq!(
                    found, files,
                    "expected {policy} grep in \"{filter}\" to search these files"
                );
            }
        }
    }

    #[test]
    fn a_search_counts_the_files_it_left_out_by_reason() {
        let root = scratch_dir("filesystem-search-skipped");
        for directory in ["src", ".git", ".github/workflows", ".cache"] {
            fs::create_dir_all(root.join(directory)).unwrap();
        }
        fs::write(root.join("src/app.yml"), "needle\n").unwrap();
        fs::write(root.join(".git/config.yml"), "needle\n").unwrap();
        fs::write(root.join(".github/workflows/ci.yml"), "needle\n").unwrap();
        fs::write(root.join(".hidden.yml"), "needle\n").unwrap();
        fs::write(root.join("large.yml"), "needle\n".repeat(200)).unwrap();
        fs::write(root.join("binary.yml"), b"needle\0").unwrap();
        let counts = |result: &Value| {
            let fields = result.as_object().unwrap().iter();
            let fields = fields.filter(|(name, _)| name.starts_with("skipped"));
            Value::Object(
                fields
                    .map(|(name, count)| (name.clone(), count.clone()))
                    .collect(),
            )
        };
        // Two hidden folders and one hidden file; `.git` is not worth a count.
        let everything =
            json!({ "skippedBinaryFiles": 1, "skippedHidden": 3, "skippedLargeFiles": 1 });
        let cases: [(&str, Value, u64); 5] = [
            ("*.yml", everything, 1),
            (
                "./*.yml",
                json!({ "skippedBinaryFiles": 1, "skippedHidden": 1, "skippedLargeFiles": 1 }),
                0,
            ),
            (".github/**", json!({}), 1),
            ("src/**", json!({}), 1),
            ("src/*.ts", json!({}), 0),
        ];
        for (filter, skipped, scanned) in cases {
            for (policy, path_policy) in open_and_confined(&root) {
                let mut parameters = grep_params(&root, "needle");
                parameters.glob = Some(filter.to_owned());
                parameters.max_file_size_bytes = 1_000;
                parameters.path_policy = path_policy;
                let result = grep(parameters, &token()).unwrap();
                assert_eq!(
                    (counts(&result), result["filesScanned"].clone()),
                    (skipped.clone(), json!(scanned)),
                    "expected {policy} grep in \"{filter}\" to answer (skipped, filesScanned)"
                );
            }
        }
        for (pattern, skipped) in [
            ("**/*.yml", json!({ "skippedHidden": 3 })),
            ("*.yml", json!({ "skippedHidden": 1 })),
            (".github/**", json!({})),
        ] {
            for (policy, path_policy) in open_and_confined(&root) {
                let mut parameters = glob_params(&root, pattern);
                parameters.path_policy = path_policy;
                assert_eq!(
                    counts(&glob(parameters, &token()).unwrap()),
                    skipped,
                    "expected {policy} glob \"{pattern}\" to answer (skipped)"
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_grep_counts_the_files_it_may_not_read() {
        use std::os::unix::fs::PermissionsExt as _;

        if nix::unistd::geteuid().is_root() {
            eprintln!("skipping permission assertion while running as root");
            return;
        }
        let root = scratch_dir("filesystem-grep-unreadable-file");
        let locked = root.join("locked.txt");
        fs::write(&locked, "needle\n").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        for (policy, path_policy) in open_and_confined(&root) {
            let mut parameters = grep_params(&root, "needle");
            parameters.path_policy = path_policy.clone();
            let result = grep(parameters, &token()).unwrap();
            assert_eq!(
                (&result["filesScanned"], &result["skippedUnreadableFiles"]),
                (&json!(0), &json!(1)),
                "expected {policy} grep to answer (filesScanned, skippedUnreadableFiles)"
            );
            let mut parameters = grep_params(&locked, "needle");
            parameters.path_policy = path_policy;
            let error = grep(parameters, &token()).expect_err("a named file has to be readable");
            assert!(
                error.message.contains("Permission denied"),
                "expected {policy} grep of the file to say why | received: {}",
                error.message
            );
        }
    }

    #[test]
    fn a_file_named_directly_is_searched_past_the_folder_limit_or_refused_with_the_reason() {
        let root = scratch_dir("filesystem-grep-named-file");
        let log = root.join("build.log");
        fs::write(&log, format!("{}needle\n", "hay\n".repeat(1_000))).unwrap();
        let huge = root.join("huge.log");
        fs::File::create(&huge)
            .unwrap()
            .set_len(NAMED_FILE_MAX_BYTES as u64 + 1)
            .unwrap();
        let binary = root.join("image.bin");
        fs::write(&binary, b"needle\0").unwrap();
        for (policy, path_policy) in open_and_confined(&root) {
            let search = |path: &Path| {
                let mut parameters = grep_params(path, "needle");
                parameters.input_path = path.file_name().unwrap().to_string_lossy().into_owned();
                parameters.max_file_size_bytes = 1_000;
                parameters.path_policy = path_policy.clone();
                grep(parameters, &token())
                    .map(|result| result["matches"][0]["line"].clone())
                    .map_err(|error| error.message)
            };
            assert_eq!(search(&log), Ok(json!(1_001)), "{policy} grep of a log");
            assert_eq!(
                search(&huge),
                Err(
                    "Cannot search \"huge.log\": it has 10000001 bytes and the limit is 10000000 bytes."
                        .to_owned()
                ),
                "{policy} grep of a file past every limit"
            );
            assert_eq!(
                search(&binary),
                Err("Cannot search \"image.bin\": it is a binary file.".to_owned()),
                "{policy} grep of a binary file"
            );
        }
    }

    #[test]
    fn a_grep_cuts_a_long_line_as_a_file_read_does() {
        let root = scratch_dir("filesystem-grep-long-line");
        fs::write(
            root.join("bundle.js"),
            format!("needle{}\n", "x".repeat(5_000)),
        )
        .unwrap();
        let result = grep(grep_params(&root, "needle"), &token()).unwrap();
        assert_eq!(
            result["matches"][0]["text"],
            json!(format!("needle{}…[truncated]", "x".repeat(1_994))),
            "expected 2000 characters of the line and the mark"
        );
    }

    #[test]
    fn dependencies_do_not_use_up_the_limit_of_a_grep() {
        let root = scratch_dir("filesystem-search-node-modules-limit");
        for index in 0..20 {
            let package = root.join(format!("node_modules/package-{index}"));
            fs::create_dir_all(&package).unwrap();
            fs::write(package.join("index.js"), "needle\n").unwrap();
        }
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/app.js"), "needle\n").unwrap();
        let mut parameters = grep_params(&root, "needle");
        parameters.max_results = 5;
        let result = grep(parameters, &token()).unwrap();
        assert_eq!(
            (&result["matches"], &result["truncated"]),
            (
                &json!([{ "file": Path::new("src").join("app.js"), "line": 1, "text": "needle" }]),
                &json!(false)
            ),
            "expected the project's own match and no others"
        );
    }

    /// Runs one glob and one grep, each with and without a policy, and checks
    /// what they find and whether they call the answer complete.
    #[cfg(unix)]
    fn assert_finds(root: &Path, pattern: &str, files: &[&str], truncated: bool) {
        let confined = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        };
        for (name, path_policy) in [("open", PathPolicy::default()), ("confined", confined)] {
            let mut parameters = glob_params(root, pattern);
            parameters.path_policy = path_policy.clone();
            let result = glob(parameters, &token())
                .map(|result| (result["matches"].clone(), result["truncated"].clone()))
                .map_err(|error| error.message);
            assert_eq!(
                result,
                Ok((json!(files), json!(truncated))),
                "expected {name} glob \"{pattern}\" to answer (matches, truncated)"
            );

            let mut parameters = grep_params(root, "needle");
            parameters.glob = Some(pattern.to_owned());
            parameters.path_policy = path_policy;
            let result = grep(parameters, &token())
                .map(|result| (result["filesScanned"].clone(), result["truncated"].clone()))
                .map_err(|error| error.message);
            assert_eq!(
                result,
                Ok((json!(files.len()), json!(truncated))),
                "expected {name} grep in \"{pattern}\" to answer (filesScanned, truncated)"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_search_never_opens_a_directory_its_pattern_cannot_match_in() {
        use std::os::unix::fs::PermissionsExt as _;

        if nix::unistd::geteuid().is_root() {
            eprintln!("skipping permission assertion while running as root");
            return;
        }
        let root = scratch_dir("filesystem-search-pruned");
        fs::create_dir_all(root.join("src/.cache")).unwrap();
        fs::write(root.join("src/a.txt"), "needle\n").unwrap();
        // Listing it fails, so a search that answers did not try.
        let closed = root.join("src/.cache");
        fs::set_permissions(&closed, fs::Permissions::from_mode(0o000)).unwrap();
        for pattern in ["**/*.txt", "src/*", "{src,lib}/**/*.txt", "src/[a.]*"] {
            assert_finds(&root, pattern, &["src/a.txt"], false);
        }
        fs::set_permissions(root.join("src"), fs::Permissions::from_mode(0o000)).unwrap();
        fs::write(root.join("b.txt"), "needle\n").unwrap();
        assert_finds(&root, "./*.txt", &["./b.txt"], false);
        fs::set_permissions(root.join("src"), fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&closed, fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_directory_makes_a_search_incomplete_but_does_not_fail_it() {
        use std::os::unix::fs::PermissionsExt as _;

        if nix::unistd::geteuid().is_root() {
            eprintln!("skipping permission assertion while running as root");
            return;
        }
        let root = scratch_dir("filesystem-search-unreadable");
        fs::create_dir_all(root.join("src/locked/below")).unwrap();
        fs::write(root.join("src/locked/hidden.txt"), "needle\n").unwrap();
        fs::write(root.join("src/seen.txt"), "needle\n").unwrap();
        let locked = root.join("src/locked");
        // Without read permission the listing fails; without search permission
        // the listing works and entering a subdirectory fails.
        for mode in [0o000, 0o600] {
            fs::set_permissions(&locked, fs::Permissions::from_mode(mode)).unwrap();
            assert_finds(&root, "src/s*.txt", &["src/seen.txt"], false);
            assert_finds(&root, "**/s*.txt", &["src/seen.txt"], true);
        }
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let error = glob(glob_params(&root, "src/locked/*"), &token())
            .expect_err("the root of a search has to be readable");
        assert!(
            error.message.contains("Permission denied"),
            "expected the refused root to be reported | received: {}",
            error.message
        );
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[test]
    fn a_search_enters_every_directory_that_holds_an_allowed_path() {
        let paths = [
            "a", "a/b", "a/b/c", ".a", ".a/b", ".a/b/c", "a/.b", "a/.b/c", ".a/.b/c", "a/b/.c",
            "a/b/c/d",
        ];
        let patterns = [
            "*",
            "**",
            "**/*",
            "a/*",
            "a/**",
            "./a/**/",
            "**/c",
            "*/*/c",
            ".a/**",
            ".*/**",
            "**/.b/**",
            ".a/.b/*",
            "{.a,a}/**",
            "[.a]*/**",
            "!a/**",
            "!.a/*",
            "**/.c",
        ];
        for pattern in patterns {
            for path in paths {
                let allowed = DotRule::new(pattern).check(path);
                let holds_allowed = paths.iter().any(|below| {
                    below
                        .strip_prefix(path)
                        .is_some_and(|rest| rest.starts_with('/'))
                        && DotRule::new(pattern).check(below).path
                });
                assert!(
                    allowed.below || !holds_allowed,
                    "expected \"{pattern}\" to enter \"{path}\", which holds an allowed path"
                );
            }
        }
        let enters = |pattern, path| DotRule::new(pattern).check(path).below;
        for (pattern, path) in [("**/*.rs", ".git"), ("**/.env", ".git"), ("*.rs", "src")] {
            assert!(
                !enters(pattern, path),
                "expected \"{pattern}\" to skip \"{path}\""
            );
        }
        for (pattern, path) in [(".github/**", ".github"), ("**/.b/*", "a/.b"), ("**", "a")] {
            assert!(
                enters(pattern, path),
                "expected \"{pattern}\" to enter \"{path}\""
            );
        }
    }

    #[test]
    fn braces_that_hold_slashes_or_hidden_names_find_every_alternative() {
        let root = scratch_dir("filesystem-search-brace-slash");
        for path in [
            "a/1.ts",
            "b/c/2.ts",
            "b/3.ts",
            ".github/4.ts",
            "src/5.ts",
            "src/.cache/6.ts",
        ] {
            let path = root.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "needle\n").unwrap();
        }
        for (pattern, expected) in [
            ("{a,b/c}/*.ts", ["a/1.ts", "b/c/2.ts"].as_slice()),
            ("{b/{c,d},a}/*.ts", &["a/1.ts", "b/c/2.ts"]),
            ("{.github,src}/**/*.ts", &[".github/4.ts", "src/5.ts"]),
            ("{,b/}c/*.ts", &["b/c/2.ts"]),
            ("src/{.cache,lib}/*.ts", &["src/.cache/6.ts"]),
            ("{src,b}/*.ts", &["b/3.ts", "src/5.ts"]),
        ] {
            let result = glob(glob_params(&root, pattern), &token()).unwrap();
            let mut found: Vec<_> = result["matches"]
                .as_array()
                .unwrap()
                .iter()
                .map(|path| path.as_str().unwrap().replace('\\', "/"))
                .collect();
            found.sort();
            assert_eq!(found, expected, "glob \"{pattern}\"");

            let mut parameters = grep_params(&root, "needle");
            parameters.glob = Some(pattern.to_owned());
            let result = grep(parameters, &token()).unwrap();
            assert_eq!(
                result["filesScanned"],
                expected.len(),
                "grep in \"{pattern}\""
            );
        }
    }

    #[test]
    fn braces_expand_into_every_alternative() {
        for (pattern, expected) in [
            ("*.rs", ["*.rs"].as_slice()),
            ("{a,b/c}/*", &["a/*", "b/c/*"]),
            ("{a,{b,c}d}{,/e}", &["a", "a/e", "bd", "bd/e", "cd", "cd/e"]),
            ("[{,}]{a,b}", &["[{,}]a", "[{,}]b"]),
            ("[!]{]{a,b}", &["[!]{]a", "[!]{]b"]),
            #[cfg(not(windows))]
            ("\\{a,b\\}{c,d}", &["\\{a,b\\}c", "\\{a,b\\}d"]),
        ] {
            let mut expanded = expand_braces(pattern);
            expanded.sort();
            assert_eq!(expanded, expected, "expansion of \"{pattern}\"");
        }
        let exploding = "{a,b}".repeat(40);
        assert_eq!(expand_braces(&exploding), [exploding.as_str()]);
    }

    #[test]
    fn capability_walk_reports_entries_in_the_ambient_walks_order() {
        let root = scratch_dir("filesystem-search-walk-order");
        for directory in ["a/x", "a/y", "b/z/deep", "c", "d/e"] {
            fs::create_dir_all(root.join(directory)).unwrap();
        }
        for file in [
            "a/x/1.txt",
            "a/y/2.txt",
            "b/z/deep/3.txt",
            "b/4.txt",
            "d/e/5.txt",
        ] {
            fs::write(root.join(file), "x").unwrap();
        }
        let ambient = walked_paths(&root, &PathPolicy::default().compile().unwrap());
        let restricted = walked_paths(
            &root,
            &PathPolicy {
                allowed_roots: vec![root.to_path_buf()],
                ..PathPolicy::default()
            }
            .compile()
            .unwrap(),
        );

        assert_eq!(ambient.len(), 14, "expected every entry of the fixture");
        assert_eq!(
            restricted, ambient,
            "expected the capability walk to visit entries in the ambient walk's order"
        );
    }

    /// The descriptors this process holds on a directory at or below `root`,
    /// read from `/proc`. Counting only this test's own scratch tree keeps the
    /// measurement independent of descriptors that tests running on other
    /// threads open and close; a count of every descriptor would flake under
    /// `cargo test`, which runs them in one process.
    #[cfg(target_os = "linux")]
    fn descriptors_held_below(root: &Path) -> usize {
        fs::read_dir("/proc/self/fd")
            .unwrap()
            .filter_map(|descriptor| fs::read_link(descriptor.ok()?.path()).ok())
            .filter(|target| target.starts_with(root))
            .count()
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn capability_walk_holds_descriptors_for_the_current_path_not_for_every_sibling() {
        const SIBLINGS: usize = 300;
        let scratch = scratch_dir("filesystem-search-walk-descriptors");
        // `/proc` reports resolved paths, so compare against the resolved root.
        let root = fs::canonicalize(&scratch).unwrap();
        for index in 0..SIBLINGS {
            let directory = root.join(format!("dir-{index}"));
            fs::create_dir(&directory).unwrap();
            fs::write(directory.join("file.txt"), "x").unwrap();
        }
        let policy = PathPolicy {
            allowed_roots: vec![root.clone()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        assert_eq!(
            descriptors_held_below(&root),
            0,
            "expected no descriptor on the fixture before the walk starts"
        );
        let mut most_held = 0;
        let mut files = 0;

        walk(&root, false, &policy, None, &token(), |entry| {
            if !entry.is_directory {
                files += 1;
                most_held = most_held.max(descriptors_held_below(&root));
            }
            Ok(WalkControl::Continue)
        })
        .unwrap();

        assert_eq!(files, SIBLINGS, "expected one file in each directory");
        assert!(
            (1..8).contains(&most_held),
            "expected a walk over {SIBLINGS} sibling directories to hold the root and the current directory, a handful of descriptors | most held below {} during the walk: {most_held}",
            root.display()
        );
    }

    /// Swaps the directory `victim` for a symlink to `outside` the moment the
    /// walk reports `victim` itself. The walk enters a directory only after it
    /// listed its parent in full, so the swap always lands between listing and
    /// descent.
    #[cfg(unix)]
    struct SwapListedDirectory {
        victim: PathBuf,
        /// `victim` as the walk reports it, relative to the search root.
        victim_relative: PathBuf,
        parked: PathBuf,
        outside: PathBuf,
        done: std::cell::Cell<bool>,
    }

    #[cfg(unix)]
    impl SwapListedDirectory {
        fn swap_when_reported(&self, reported: &Path) {
            if reported != self.victim_relative || self.done.replace(true) {
                return;
            }
            fs::rename(&self.victim, &self.parked).unwrap();
            std::os::unix::fs::symlink(&self.outside, &self.victim).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn restricted_walk_never_enters_a_subdirectory_swapped_for_a_symlink_after_it_was_listed() {
        let sandbox = scratch_dir("filesystem-search-listed-swap");
        let root = sandbox.join("root");
        let outside = sandbox.join("outside");
        fs::create_dir_all(root.join("victim")).unwrap();
        fs::create_dir_all(root.join("bystander")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(root.join("victim/inside.txt"), "inside").unwrap();
        fs::write(root.join("bystander/kept.txt"), "kept").unwrap();
        fs::write(outside.join("secret.txt"), "leaked").unwrap();
        let swap = SwapListedDirectory {
            victim: root.join("victim"),
            victim_relative: PathBuf::from("victim"),
            parked: sandbox.join("parked"),
            outside,
            done: std::cell::Cell::new(false),
        };
        let policy = PathPolicy {
            allowed_roots: vec![root.clone()],
            containment_root: Some(root.clone()),
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let mut seen = Vec::new();

        walk(&root, false, &policy, None, &token(), |entry| {
            seen.push(entry.relative.to_path_buf());
            swap.swap_when_reported(entry.relative);
            Ok(WalkControl::Continue)
        })
        .unwrap();

        assert!(
            swap.done.get(),
            "expected the walk to report `victim` and trigger the swap | seen: {seen:?}"
        );
        // `victim` was reported as a directory, so the walk tried to enter it
        // and `open_checked_child` had to refuse the symlink in its place. An
        // entry below it, from the symlink target or the parked directory,
        // means the walk entered one of them.
        let below_victim: Vec<_> = seen
            .iter()
            .filter(|path| path.starts_with("victim") && path.as_path() != Path::new("victim"))
            .collect();
        assert!(
            below_victim.is_empty(),
            "expected the walk to skip the symlink that replaced `victim` and list nothing below it | entries below victim: {below_victim:?}"
        );
        assert!(
            seen.contains(&Path::new("bystander").join("kept.txt")),
            "expected the unrelated sibling to still be walked | seen: {seen:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn restricted_walk_skips_the_subtree_of_a_directory_renamed_out_of_the_policy_mid_walk() {
        let sandbox = scratch_dir("filesystem-search-parent-moved");
        let root = sandbox.join("root");
        let relocated = sandbox.join("relocated");
        fs::create_dir_all(root.join("parent/child")).unwrap();
        fs::create_dir_all(root.join("bystander")).unwrap();
        fs::write(root.join("parent/child/deep.txt"), "moved").unwrap();
        fs::write(root.join("bystander/kept.txt"), "kept").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.clone()],
            containment_root: Some(root.clone()),
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let moved_when = Path::new("parent").join("child");
        let mut moved = false;
        let mut seen = Vec::new();

        let outcome = walk(&root, false, &policy, None, &token(), |entry| {
            seen.push(entry.relative.to_path_buf());
            // `parent/child` is reported while the walk holds `parent`'s handle
            // and still has to descend into `child` through it. Renaming
            // `parent` now leaves that handle outside the policy.
            if entry.relative == moved_when && !moved {
                fs::rename(root.join("parent"), &relocated).unwrap();
                moved = true;
            }
            Ok(WalkControl::Continue)
        });

        assert!(
            outcome.is_ok(),
            "expected the walk to finish and skip the moved subtree | received: {:?}",
            outcome.err().map(|error| error.message)
        );
        assert!(
            moved,
            "expected the walk to report `parent/child` and trigger the rename | seen: {seen:?}"
        );
        assert!(
            !seen.contains(&moved_when.join("deep.txt")),
            "expected nothing below the renamed `parent` to be listed | seen: {seen:?}"
        );
        assert!(
            seen.contains(&Path::new("bystander").join("kept.txt")),
            "expected the unrelated sibling to still be walked | seen: {seen:?}"
        );
    }

    /// Runs `mklink /J`, the junction a restricted walk must not follow out.
    #[cfg(windows)]
    fn create_junction(link: &Path, target: &Path) {
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "expected `mklink /J` to create {} | stderr: {}",
            link.display(),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[cfg(windows)]
    #[test]
    fn restricted_glob_and_grep_never_follow_a_junction_out_of_the_root() {
        let sandbox = scratch_dir("filesystem-search-junction-escape");
        let root = sandbox.join("root");
        let outside = sandbox.join("outside");
        fs::create_dir_all(root.join("inside")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(root.join("inside").join("kept.txt"), "needle kept\n").unwrap();
        fs::write(outside.join("secret.txt"), "needle leaked\n").unwrap();
        create_junction(&root.join("linked-dir"), &outside);
        let policy = PathPolicy {
            allowed_roots: vec![root.clone()],
            containment_root: Some(root.clone()),
            ..PathPolicy::default()
        };

        let mut params = glob_params(&root, "**/*.txt");
        params.path_policy = policy.clone();
        let globbed = glob(params, &token()).unwrap();
        let found: Vec<String> = globbed["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|path| path.as_str().unwrap().replace('\\', "/"))
            .collect();
        assert_eq!(
            found,
            ["inside/kept.txt"],
            "expected only entries that resolve inside {} | a `linked-dir/secret.txt` entry means the junction was followed",
            root.display()
        );

        let mut params = grep_params(&root, "needle");
        params.path_policy = policy;
        let grepped = grep(params, &token()).unwrap();
        let files: Vec<String> = grepped["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|hit| hit["file"].as_str().unwrap().replace('\\', "/"))
            .collect();
        assert_eq!(
            files,
            ["inside/kept.txt"],
            "expected hits only from files that resolve inside {} | a `leaked` hit means the junction was followed",
            root.display()
        );
    }

    #[test]
    fn restricted_glob_and_grep_skip_a_denied_root_below_the_search_root() {
        let sandbox = scratch_dir("filesystem-search-denied-child");
        let root = sandbox.join("root");
        fs::create_dir_all(root.join("private/nested")).unwrap();
        fs::create_dir_all(root.join("private-notes")).unwrap();
        fs::write(root.join("public.txt"), "needle public\n").unwrap();
        fs::write(root.join("private/secret.txt"), "needle private\n").unwrap();
        fs::write(root.join("private/nested/deep.txt"), "needle deep\n").unwrap();
        fs::write(root.join("private-notes/note.txt"), "needle note\n").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            denied_roots: vec![root.join("private")],
            ..PathPolicy::default()
        };

        let mut params = glob_params(&root, "**/*.txt");
        params.path_policy = policy.clone();
        let globbed = glob(params, &token()).unwrap();
        let mut found: Vec<String> = globbed["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|path| path.as_str().unwrap().replace('\\', "/"))
            .collect();
        found.sort_unstable();
        assert_eq!(
            found,
            ["private-notes/note.txt", "public.txt"],
            "expected the denied `private` tree to vanish while the `private-notes` sibling stays"
        );

        let mut params = grep_params(&root, "needle");
        params.path_policy = policy;
        let grepped = grep(params, &token()).unwrap();
        let mut files: Vec<String> = grepped["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|hit| hit["file"].as_str().unwrap().replace('\\', "/"))
            .collect();
        files.sort_unstable();
        assert_eq!(files, ["private-notes/note.txt", "public.txt"]);
    }

    #[test]
    fn grep_regex_validation_uses_the_service_error_shape() {
        for pattern in ["(", &"a".repeat(MAX_PATTERN_UTF16_UNITS + 1)] {
            let error = GrepMatcher::new(pattern, false, token()).err().unwrap();
            assert_eq!(error.code, codes::INTERNAL);
            assert_eq!(
                error
                    .details
                    .as_ref()
                    .and_then(|details| details.get("kind")),
                Some(&json!("grep_pattern"))
            );
            assert!(
                error
                    .message
                    .starts_with(&format!("Invalid pattern \"{pattern}\":"))
                    || error.message.starts_with("Pattern is ")
            );
        }
    }

    #[test]
    fn regexp_keeps_ecmascript_non_unicode_utf16_semantics() {
        // `/^..$/` is true in JavaScript without the `u` flag because an astral
        // character has two UTF-16 code units. Rust Unicode regex engines return
        // false here, which was the concrete parity gap in the first port.
        let regex = JavascriptRegex::new("^..$", false, token(), quickjs_heap_limit(4)).unwrap();
        regex.start_file_budget(GREP_FILE_BUDGET);
        assert!(matches!(regex.is_match("😀").unwrap(), JsMatch::Matched));
    }

    /// `typeof name` evaluated in the context grep builds its engine in.
    fn typeof_in_regexp_context(name: &str) -> String {
        let runtime = Runtime::new().unwrap();
        let context = regexp_context(&runtime).unwrap();
        context.with(|ctx| ctx.eval::<String, _>(format!("typeof {name}")).unwrap())
    }

    #[test]
    fn the_regexp_context_exposes_regexp_and_none_of_the_optional_standard_library() {
        for name in ["RegExp", "Object", "Array", "String", "Function"] {
            assert_eq!(
                typeof_in_regexp_context(name),
                "function",
                "expected `{name}` to be available to the engine's own scripts"
            );
        }
        for name in [
            "Date",
            "JSON",
            "Proxy",
            "Promise",
            "Map",
            "Set",
            "WeakRef",
            "Uint8Array",
            "DOMException",
            "performance",
        ] {
            assert_eq!(
                typeof_in_regexp_context(name),
                "undefined",
                "expected `{name}` to be absent from the grep engine's global object"
            );
        }
    }

    /// Every pattern feature a user can reach through `fs.grep` (it passes `i`
    /// or no flag, never `u`) still compiles and matches in the slim context.
    #[test]
    fn the_regexp_context_still_runs_every_pattern_feature_grep_can_reach() {
        let escaped_e_acute = format!("{}u00e9", '\\');
        let cases: Vec<(String, bool, &str, bool)> = vec![
            (
                "(?<year>\\d{4})-(?<month>\\d\\d)".into(),
                false,
                "on 2026-11-16",
                true,
            ),
            (
                "(?<year>\\d{4})-(?<month>\\d\\d)".into(),
                false,
                "on 26-11-16",
                false,
            ),
            ("(?<q>['\"])x\\k<q>".into(), false, "say \"x\"", true),
            ("(?<q>['\"])x\\k<q>".into(), false, "say \"x'", false),
            ("(a)\\1".into(), false, "baab", true),
            ("(?<=id=)\\d+".into(), false, "id=5", true),
            ("(?<=id=)\\d+".into(), false, "5", false),
            ("(?<!id=)\\d+$".into(), false, "id=5", false),
            ("(?<!id=)\\d+$".into(), false, "xid5", true),
            ("foo(?=bar)".into(), false, "foobar", true),
            ("foo(?!bar)".into(), false, "foobar", false),
            ("a+?b".into(), false, "aaab", true),
            // Without the `u` flag a property escape is the letter `p` and a literal brace pair.
            ("\\p{L}".into(), false, "p{L}", true),
            ("\\p{L}".into(), false, "\u{e9}", false),
            (escaped_e_acute, false, "caf\u{e9}", true),
            ("\u{3c3}".into(), true, "\u{3c2}", true),
            ("NEEDLE".into(), true, "a needle", true),
            ("[\\s\\S]\\b".into(), false, "ab", true),
        ];
        for (pattern, case_insensitive, line, expected) in cases {
            let regex = JavascriptRegex::new(
                &pattern,
                case_insensitive,
                token(),
                quickjs_heap_limit(line.len()),
            )
            .unwrap_or_else(|error| {
                panic!("pattern {pattern:?}: expected it to compile | received: {error:?}")
            });
            regex.start_file_budget(GREP_FILE_BUDGET);
            let matched = matches!(regex.is_match(line).unwrap(), JsMatch::Matched);
            assert_eq!(
                matched, expected,
                "pattern {pattern:?} (ignore case {case_insensitive}) over {line:?}: expected \
                 test() = {expected}"
            );
        }
    }

    #[test]
    fn regexp_matches_each_line_passed_as_an_argument_verbatim() {
        let pattern = "^q\"\\\\\u{2028}x\\u0000$";
        let regex = JavascriptRegex::new(pattern, false, token(), quickjs_heap_limit(16)).unwrap();
        regex.start_file_budget(GREP_FILE_BUDGET);
        for (line, expected) in [
            ("q\"\\\u{2028}x\0", true),
            ("q\"\\\u{2028}x", false),
            ("q\"\\\u{2028}x\0", true),
        ] {
            let matched = matches!(regex.is_match(line).unwrap(), JsMatch::Matched);
            assert_eq!(matched, expected, "line {line:?} against {pattern:?}");
        }
    }

    #[test]
    fn regexp_interrupts_a_single_catastrophic_match() {
        let regex =
            JavascriptRegex::new("^(a+)+$", false, token(), quickjs_heap_limit(50_001)).unwrap();
        // Compiling is deliberately outside the file budget. A 10 ms allowance
        // leaves enough time to enter the engine but cannot complete this match.
        regex.start_file_budget(Duration::from_millis(10));
        let line = format!("{}b", "a".repeat(50_000));
        assert!(matches!(
            regex.is_match(&line).unwrap(),
            JsMatch::Interrupted
        ));
        assert!(
            regex.interruption.was_triggered(),
            "QuickJS must invoke the interrupt callback during the match"
        );
    }

    #[test]
    fn unfinished_file_discards_its_partial_matches_but_keeps_earlier_files() {
        let root = scratch_dir("filesystem-grep-incomplete");
        let path = root.join("slow.txt");
        fs::write(&path, format!("a\n{}b", "a".repeat(50_000))).unwrap();
        let params = grep_params(&root, "^(a+)+$");
        let previous = json!({"file":"earlier.txt","line":1,"text":"a"});
        let mut matches = vec![previous.clone()];
        let mut matcher = GrepMatcher::new(&params.pattern, false, token()).unwrap();
        let scan = scan_file(
            &path,
            "slow.txt",
            &params,
            &params.path_policy.compile().unwrap(),
            &mut matcher,
            &token(),
            &mut matches,
        );
        assert_eq!(scan.unwrap(), Scan::Incomplete);
        assert_eq!(matches, vec![previous]);
    }

    #[test]
    fn grep_keeps_a_utf8_bom_like_buns_utf8_reader() {
        let root = scratch_dir("filesystem-search-bom");
        fs::write(root.join("bom.txt"), b"\xef\xbb\xbffirst\n").unwrap();
        assert!(
            grep(grep_params(&root, "^first"), &token()).unwrap()["matches"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            grep(grep_params(&root, "^\u{feff}first"), &token()).unwrap()["matches"],
            json!([{ "file": "bom.txt", "line": 1, "text": "\u{feff}first" }])
        );
    }

    // ---- one engine per operation -------------------------------------------

    fn budgeted_matcher(pattern: &str, budget_ms: u64) -> GrepMatcher {
        GrepMatcher::with_file_budget(pattern, false, token(), Duration::from_millis(budget_ms))
            .unwrap()
    }

    fn compilations() -> usize {
        COMPILATIONS.with(std::cell::Cell::get)
    }

    /// Scans one in-memory file through a matcher shared with earlier files.
    fn scan(matcher: &mut GrepMatcher, params: &GrepParams, content: &[u8]) -> (bool, Vec<Value>) {
        let mut matches = Vec::new();
        let incomplete = scan_bytes(
            content.to_vec(),
            "file.txt",
            params,
            matcher,
            &token(),
            &mut matches,
        )
        .unwrap();
        (incomplete, matches)
    }

    fn matched_lines(matches: &[Value]) -> Vec<u64> {
        matches
            .iter()
            .map(|entry| entry["line"].as_u64().unwrap())
            .collect()
    }

    /// The engine's `(heap limit, live heap bytes)`.
    fn engine_memory(matcher: &GrepMatcher) -> (i64, i64) {
        let usage = matcher.engine.as_ref().unwrap()._runtime.memory_usage();
        (usage.malloc_limit, usage.malloc_size)
    }

    /// A file whose first line needs 6-8 MB of backtracking state under
    /// `^(?:a|b)*$`: past the ~4.8 MB a 100 KB file is given, within the
    /// ~12.8 MB this 1.1 MB file is given.
    fn heavy_line_in_a_large_file() -> Vec<u8> {
        let mut file = format!("{}\n", "a".repeat(100_000)).into_bytes();
        file.extend(std::iter::repeat_n(b'x', 1_000_000));
        file
    }

    #[test]
    fn a_grep_operation_compiles_its_pattern_once_for_every_candidate_file() {
        let root = scratch_dir("filesystem-search-compile-once");
        for index in 0..6 {
            fs::write(root.join(format!("file-{index}.txt")), "needle\nhay\n").unwrap();
        }
        fs::write(root.join("binary.bin"), b"needle\0").unwrap();

        let before = compilations();
        let result = grep(grep_params(&root, "needle"), &token()).unwrap();
        let compiled = compilations() - before;

        assert_eq!(
            (&result["filesScanned"], &result["skippedBinaryFiles"]),
            (&json!(6), &json!(1)),
            "fixture must offer 7 candidates"
        );
        assert_eq!(
            result["matches"].as_array().unwrap().len(),
            6,
            "fixture must match in each of the 6 text files"
        );
        assert_eq!(
            compiled, 1,
            "expected 1 engine compilation for 7 candidate files | received: {compiled}"
        );
    }

    #[test]
    fn a_single_file_grep_compiles_its_pattern_once() {
        let root = scratch_dir("filesystem-search-compile-once-file");
        fs::write(root.join("only.txt"), "needle\n").unwrap();
        let mut params = grep_params(&root.join("only.txt"), "needle");
        params.input_path = "only.txt".to_owned();

        let before = compilations();
        let result = grep(params, &token()).unwrap();
        let compiled = compilations() - before;

        assert_eq!(result["matches"].as_array().unwrap().len(), 1);
        assert_eq!(
            compiled, 1,
            "expected 1 engine compilation for a single file | received: {compiled}"
        );
    }

    #[test]
    fn an_interrupted_file_costs_the_operation_one_more_compilation_not_one_per_file() {
        let params = grep_params(Path::new("."), "^(a+)+$");
        let mut matcher = budgeted_matcher(&params.pattern, 300);
        let before = compilations();

        let slow = format!("{}b", "a".repeat(50_000));
        assert!(scan(&mut matcher, &params, slow.as_bytes()).0);
        for _ in 0..3 {
            assert_eq!(matched_lines(&scan(&mut matcher, &params, b"aaa").1), [1]);
        }

        let rebuilt = compilations() - before;
        assert_eq!(
            rebuilt, 1,
            "expected 1 recompilation after the interrupted file | received: {rebuilt}"
        );
    }

    #[test]
    fn the_wall_clock_allowance_restarts_for_every_file() {
        let params = grep_params(Path::new("."), "needle");
        let mut matcher = budgeted_matcher("needle", 300);
        assert_eq!(
            matched_lines(&scan(&mut matcher, &params, b"needle").1),
            [1]
        );

        // The first file's allowance is spent while the next one is read.
        std::thread::sleep(Duration::from_millis(400));

        let (incomplete, matches) = scan(&mut matcher, &params, b"needle");
        assert!(
            !incomplete && matched_lines(&matches) == [1],
            "expected the second file to get its own 300ms allowance | received: \
             incomplete={incomplete} matches={matches:?}"
        );
    }

    #[test]
    fn recompiling_after_an_interruption_under_a_cancelled_token_reports_cancellation() {
        let cancel = token();
        let mut matcher = GrepMatcher::new("needle", false, cancel.clone()).unwrap();
        matcher.discard_engine();
        cancel.cancel();

        let outcome = matcher.for_file(6);

        let code = outcome.as_ref().err().map(|error| error.code.clone());
        assert_eq!(
            code.as_deref(),
            Some(codes::CANCELLED),
            "expected the recompilation refused as {} | received: {:?}",
            codes::CANCELLED,
            outcome.map(|_| "an engine").map_err(|error| error.message)
        );
    }

    #[test]
    fn a_timeout_on_one_file_still_lets_the_next_file_match() {
        let root = scratch_dir("filesystem-grep-timeout-then-match");
        let slow = root.join("slow.txt");
        let fast = root.join("fast.txt");
        fs::write(&slow, format!("aa\n{}b\n", "a".repeat(50_000))).unwrap();
        fs::write(&fast, "aaa\nbbb\n").unwrap();
        let params = grep_params(&root, "^(a+)+$");
        let policy = params.path_policy.compile().unwrap();
        let mut matcher = budgeted_matcher(&params.pattern, 300);
        let mut matches = Vec::new();

        let mut scan_one = |path: &Path, display: &str| {
            scan_file(
                path,
                display,
                &params,
                &policy,
                &mut matcher,
                &token(),
                &mut matches,
            )
            .unwrap()
        };
        let slow_scan = scan_one(&slow, "slow.txt");
        let fast_scan = scan_one(&fast, "fast.txt");

        assert_eq!(
            (slow_scan, fast_scan),
            (Scan::Incomplete, Scan::Complete),
            "expected only the catastrophic file to time out"
        );
        assert_eq!(
            matches,
            vec![json!({ "file": "fast.txt", "line": 1, "text": "aaa" })],
            "expected only the file after the timeout to report a match"
        );
    }

    #[test]
    fn adversarial_expressions_time_out_their_file_and_never_poison_the_next() {
        for (pattern, slow_line) in [
            ("^(a+)+$", format!("{}b", "a".repeat(50_000))),
            ("(a|aa)+$", format!("{}b", "a".repeat(50_000))),
            ("^(?:a|b)*$", "a".repeat(400_000)),
        ] {
            let params = grep_params(Path::new("."), pattern);
            let mut matcher = budgeted_matcher(pattern, 300);

            let (_, leaked) = scan(&mut matcher, &params, slow_line.as_bytes());
            assert!(leaked.is_empty(), "{pattern}: partial matches leaked");
            let (incomplete, matches) = scan(&mut matcher, &params, b"aaa");

            assert!(!incomplete, "{pattern}: the next file must complete");
            assert_eq!(matched_lines(&matches), [1], "{pattern}: the next file");
        }
    }

    #[test]
    fn the_heap_limit_is_reset_to_each_files_size() {
        let mut matcher = GrepMatcher::new("x", false, token()).unwrap();
        for input_bytes in [10, 3_000_000, 0, 200_000_000, 10] {
            matcher.for_file(input_bytes).unwrap();
            assert_eq!(
                engine_memory(&matcher).0,
                i64::try_from(quickjs_heap_limit(input_bytes)).unwrap(),
                "expected the heap limit for a {input_bytes}-byte file"
            );
        }
    }

    #[test]
    fn heap_exhaustion_is_judged_against_the_current_files_size() {
        let small_file = "a".repeat(100_000).into_bytes();
        let params = grep_params(Path::new("."), "^(?:a|b)*$");
        let mut matcher = GrepMatcher::new(&params.pattern, false, token()).unwrap();

        assert_eq!(matched_lines(&scan(&mut matcher, &params, b"a").1), [1]);
        let (raised, matches) = scan(&mut matcher, &params, &heavy_line_in_a_large_file());
        assert!(
            !raised && matched_lines(&matches) == [1],
            "expected the large file to fit its raised heap limit | received: \
             incomplete={raised} matches={matches:?}"
        );

        let (lowered, matches) = scan(&mut matcher, &params, &small_file);
        assert!(
            lowered && matches.is_empty(),
            "expected the small file to exhaust the heap limit of its own size, not the \
             large file's | received: incomplete={lowered} matches={matches:?}"
        );
        assert_eq!(
            matched_lines(&scan(&mut matcher, &params, b"a").1),
            [1],
            "expected the next file to scan after heap exhaustion"
        );
    }

    #[test]
    fn a_large_file_leaves_no_residual_heap_for_the_next_file() {
        let params = grep_params(Path::new("."), "^(?:a|b)*$");
        let mut matcher = GrepMatcher::new(&params.pattern, false, token()).unwrap();
        matcher.for_file(2).unwrap();
        let (_, baseline) = engine_memory(&matcher);

        let large = heavy_line_in_a_large_file();
        assert_eq!(matched_lines(&scan(&mut matcher, &params, &large).1), [1]);

        let (_, residual) = engine_memory(&matcher);
        assert!(
            residual <= baseline + 64 * 1024,
            "expected the heap back at its {baseline}-byte baseline after a large file | \
             received: {residual} bytes"
        );
    }

    #[test]
    fn cancelling_interrupts_a_running_match_and_the_shared_engine_stays_cancelled() {
        let cancel = token();
        let mut matcher = GrepMatcher::new("^(a+)+$", false, cancel.clone()).unwrap();
        let regex = matcher.for_file(50_001).unwrap();
        let trigger = cancel.clone();
        let canceller = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            trigger.cancel();
        });
        let started = Instant::now();

        let outcome = regex.is_match(&format!("{}b", "a".repeat(50_000)));
        let elapsed = started.elapsed();
        canceller.join().unwrap();

        let code = outcome.as_ref().err().map(|error| error.code.clone());
        assert_eq!(
            code.as_deref(),
            Some(codes::CANCELLED),
            "expected the match cancelled as {} | received: {:?}",
            codes::CANCELLED,
            outcome.map(|_| "a completed match")
        );
        assert!(
            elapsed < GREP_FILE_BUDGET,
            "expected cancellation before the {GREP_FILE_BUDGET:?} file budget | received: {elapsed:?}"
        );
        let params = grep_params(Path::new("."), "x");
        let next = scan_bytes(
            b"x".to_vec(),
            "next.txt",
            &params,
            &mut matcher,
            &cancel,
            &mut Vec::new(),
        );
        assert_eq!(next.unwrap_err().code, codes::CANCELLED);
    }

    #[test]
    fn parallel_greps_share_no_engine_budget_or_cancellation() {
        let root = scratch_dir("filesystem-grep-parallel");
        fs::write(root.join("slow.txt"), format!("{}b\n", "a".repeat(50_000))).unwrap();
        fs::write(root.join("a.txt"), "needle\nhay\n").unwrap();
        fs::write(root.join("b.txt"), "Needle\n").unwrap();
        let cancelled = token();

        std::thread::scope(|scope| {
            let trigger = cancelled.clone();
            scope.spawn(move || {
                std::thread::sleep(Duration::from_millis(50));
                trigger.cancel();
            });
            let doomed = scope.spawn(|| grep(grep_params(&root, "^(a+)+$"), &cancelled));
            let siblings: Vec<_> = (0..4)
                .map(|index| {
                    let root = root.to_path_buf();
                    scope.spawn(move || {
                        let mut params = grep_params(&root, "needle");
                        params.case_insensitive = index % 2 == 1;
                        let before = compilations();
                        let result = grep(params, &token()).unwrap();
                        (index, result, compilations() - before)
                    })
                })
                .collect();

            let outcome = doomed.join().unwrap();
            assert_eq!(
                outcome.as_ref().err().map(|error| error.code.as_str()),
                Some(codes::CANCELLED),
                "expected the cancelled grep to stop with {} | received: {:?}",
                codes::CANCELLED,
                outcome.as_ref().map(|_| "a result")
            );
            for sibling in siblings {
                let (index, result, compiled) = sibling.join().unwrap();
                let expected = if index % 2 == 1 { 2 } else { 1 };
                assert_eq!(
                    result["matches"].as_array().unwrap().len(),
                    expected,
                    "grep {index} must see only its own pattern and files"
                );
                assert_eq!(compiled, 1, "grep {index} engine compilations");
            }
        });
    }

    // ---- parity with the per-file engine (also run against the base) --------

    fn grep_lines(pattern: &str, case_insensitive: bool, content: &[u8]) -> Vec<u64> {
        let root = scratch_dir("filesystem-grep-parity");
        fs::write(root.join("case.txt"), content).unwrap();
        let mut params = grep_params(&root.join("case.txt"), pattern);
        params.input_path = "case.txt".to_owned();
        params.case_insensitive = case_insensitive;
        params.max_matches_per_file = 1_000;
        let result = grep(params, &token()).unwrap();
        matched_lines(result["matches"].as_array().unwrap())
    }

    #[test]
    fn parity_captures_and_lookarounds_follow_ecmascript() {
        for (pattern, content, expected) in [
            (r"(\w)\1", "book\nbok\nfoo", vec![1, 3]),
            (r"(?<y>\d{4})-\k<y>", "2020-2020\n2020-2021", vec![1]),
            (r"foo(?=bar)", "foobar\nfoobaz", vec![1]),
            (r"foo(?!bar)", "foobar\nfoobaz", vec![2]),
            (r"(?<=\$)\d+", "$12\n12", vec![1]),
            (r"(?<!\$)\b\d+", "$12\n12", vec![2]),
            (r"^(a|ab)(c|bcd)(d*)$", "abcd\nacd\nxbcd", vec![1, 2]),
        ] {
            assert_eq!(
                grep_lines(pattern, false, content.as_bytes()),
                expected,
                "pattern {pattern:?} over {content:?}"
            );
        }
    }

    #[test]
    fn parity_unicode_matches_utf16_code_units_without_the_u_flag() {
        for (pattern, ci, content, expected) in [
            ("^..$", false, "😀\né\nab", vec![1, 3]),
            ("^.$", false, "😀\né\nab", vec![2]),
            ("^[😀]$", false, "😀", vec![]),
            ("^[😀]{2}$", false, "😀", vec![1]),
            (r"^\u{1F600}$", false, "😀", vec![]),
            (r"^😀$", false, "😀", vec![1]),
            ("é", true, "É\ne", vec![1]),
            ("σ", true, "ς\nΣ", vec![1, 2]),
            ("k", true, "\u{212a}\nK", vec![2]),
            ("ß", true, "SS\nß", vec![2]),
            (r"^\w+$", false, "café\ncafe", vec![2]),
        ] {
            assert_eq!(
                grep_lines(pattern, ci, content.as_bytes()),
                expected,
                "pattern {pattern:?} (ignore case: {ci}) over {content:?}"
            );
        }
    }

    #[test]
    fn parity_line_terminators_and_invalid_utf8_are_matched_as_the_reader_yields_them() {
        assert_eq!(grep_lines("foo$", false, b"foo\r\nfoo\n"), vec![1, 2]);
        assert_eq!(
            grep_lines("foo$", false, b"foo\r\r\nfoo\rx\n"),
            Vec::<u64>::new()
        );
        assert_eq!(
            grep_lines("^foo.$", false, b"foo\r\nfoo\xe2\x80\xa8\n"),
            Vec::<u64>::new()
        );
        assert_eq!(grep_lines(r"^��$", false, b"\xff\xfe\nab"), vec![1]);
        assert_eq!(grep_lines("^$", false, b"a\n\nb\n"), vec![2, 4]);
    }

    #[test]
    fn a_binary_file_is_left_after_its_first_chunk() {
        use std::io::Seek as _;

        let root = scratch_dir("filesystem-grep-binary-early-exit");
        let path = root.join("large.bin");
        fs::write(&path, vec![0; 512 * 1024]).unwrap();
        let file = fs::File::open(&path).unwrap();
        // A clone shares the read position.
        let mut position = file.try_clone().unwrap();
        let params = grep_params(&root, "needle");
        let mut matcher = GrepMatcher::new("needle", false, token()).unwrap();

        let scan = scan_opened_file(
            file,
            "large.bin",
            &params,
            &mut matcher,
            &token(),
            &mut Vec::new(),
        )
        .unwrap();

        assert!(matches!(scan, Scan::Skipped(SkipReason::Binary)));
        let read = position.stream_position().unwrap();
        assert!(
            read <= 64 * 1024,
            "(binary grep): expected at most 65536 bytes read | received: {read}"
        );
    }

    #[test]
    fn parity_binary_detection_looks_only_at_the_first_8_kib() {
        let root = scratch_dir("filesystem-grep-parity-binary");
        fs::write(root.join("early.txt"), b"needle\0tail\n").unwrap();
        let mut late = vec![b'x'; 8 * 1024];
        late.extend_from_slice(b"\nneedle\0tail\n");
        fs::write(root.join("late.txt"), late).unwrap();

        let result = grep(grep_params(&root, "needle"), &token()).unwrap();

        assert_eq!(result["filesScanned"], 1);
        assert_eq!(result["skippedBinaryFiles"], 1);
        assert_eq!(
            result["matches"],
            json!([{ "file": "late.txt", "line": 2, "text": "needle\0tail" }])
        );
    }

    #[test]
    fn parity_invalid_patterns_are_refused_before_the_path_is_touched() {
        let root = scratch_dir("filesystem-grep-parity-invalid");
        for pattern in [
            "(",
            ")",
            "[b-a]",
            "a{2,1}",
            "*a",
            r"(?<n>a)(?<n>b)",
            r"(?<=a)+",
            "\\",
        ] {
            let error =
                grep(grep_params(&root.join("missing"), pattern), &token()).expect_err(pattern);
            assert_eq!(
                error
                    .details
                    .as_ref()
                    .and_then(|details| details.get("kind")),
                Some(&json!("grep_pattern")),
                "pattern {pattern:?} must be refused as grep_pattern | received: {error:?}"
            );
        }
    }

    #[test]
    fn parity_deeply_nested_groups_stay_an_engine_result_on_a_small_stack() {
        let nested = format!("{}a{}", "(?:".repeat(240), ")".repeat(240));
        let outcome = std::thread::Builder::new()
            .stack_size(2 * 1024 * 1024)
            .spawn(move || {
                let root = scratch_dir("filesystem-grep-parity-nesting");
                fs::write(root.join("a.txt"), "a\nb\n").unwrap();
                grep(grep_params(&root, &nested), &token()).map(|result| result["matches"].clone())
            })
            .unwrap()
            .join()
            .expect("a deeply nested pattern must not overflow the thread stack");
        assert_eq!(
            outcome
                .as_ref()
                .ok()
                .map(|matches| matches.as_array().unwrap().len()),
            Some(1),
            "expected 1 match for the nested group | received: {outcome:?}"
        );
    }

    #[test]
    fn parity_multi_file_order_equals_the_files_scanned_one_by_one() {
        let root = scratch_dir("filesystem-grep-parity-order");
        fs::create_dir_all(root.join("deep/er")).unwrap();
        for (path, content) in [
            ("a.txt", "x1\nno\nx2\n"),
            ("b.txt", "no\n"),
            ("deep/c.txt", "x3\nx4\n"),
            ("deep/er/d.txt", "x5\n"),
            ("e.bin", "x6\0"),
        ] {
            fs::write(root.join(path), content).unwrap();
        }
        let mut params = grep_params(&root, r"x\d");
        params.max_matches_per_file = 1;
        let together = grep(params, &token()).unwrap();

        let mut one_by_one = Vec::new();
        for entry in together["matches"].as_array().unwrap() {
            let file = entry["file"].as_str().unwrap();
            let mut single = grep_params(&root.join(file), r"x\d");
            single.input_path = file.to_owned();
            single.max_matches_per_file = 1;
            let alone = grep(single, &token()).unwrap();
            // A lone file is displayed by its resolved path, not the directory's.
            let mut first = alone["matches"][0].clone();
            first["file"] = json!(file);
            one_by_one.push(first);
        }

        assert_eq!(together["filesScanned"], 4);
        assert_eq!(together["skippedBinaryFiles"], 1);
        assert_eq!(together["matches"].as_array().unwrap().len(), 3);
        assert_eq!(
            together["matches"].as_array().unwrap(),
            &one_by_one,
            "expected each file's first match alone to equal its place in the directory result"
        );
    }
}
