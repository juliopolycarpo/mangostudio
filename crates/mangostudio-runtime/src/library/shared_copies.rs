//! Which library copies are one file, over every registered location.
//!
//! `~/.codex/AGENTS.md` can be a link to `~/.claude/CLAUDE.md`,
//! `~/.claude/skills` a link to `~/.agents/skills`, and
//! `~/.claude/skills/gh` a link to `~/.agents/skills/gh`. Writing or removing
//! one copy then reaches another. The scan reports the relation to the hub and
//! the engines check it again before they touch a file. Locations the user
//! switched off count too: the agent that reads them does not know. The hub asks
//! for this only where a write or a removal follows, never to show the library.
//!
//! Copies are compared by file identity, so another letter case, a Windows
//! short name or a bind mount does not hide that a folder is the same one.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::{self, ErrorKind};
use std::path::Path;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;

use super::mutation::paths::{
    ResourceKind, SegmentEntry, native_segment, node_basename, node_dirname, node_join,
    resolve_like_node,
};
use super::names::{file_slug, matches_format};
use crate::file_identity::{ObjectIdentity, entry_identity};
use crate::probing::detection::path_env::PathEnv;
use crate::probing::locations::{
    LOCATION_DEFINITIONS, LocationDefinition, LocationLayout, location_by_id,
};

/// How long the locations may take, all read at once. One that takes longer, as
/// a lost network folder does, counts as unreadable; its thread ends when the
/// system answers.
const READ_LIMIT: Duration = Duration::from_secs(5);

/// `RuntimeLibraryCopyRef`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CopyRef {
    pub location_id: &'static str,
    pub slug: String,
}

impl CopyRef {
    /// How a backup manifest names the copy.
    pub(crate) fn name(&self) -> String {
        format!("{}/{}", self.location_id, self.slug)
    }

    pub(crate) fn is(&self, location_id: &str, slug: &str) -> bool {
        self.location_id == location_id && self.slug == slug
    }
}

/// `RuntimeLibrarySharedCopy`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct SharedCopy {
    #[serde(flatten)]
    pub copy: CopyRef,
    pub link: bool,
    pub removes: Vec<CopyRef>,
    pub changes: Vec<CopyRef>,
}

/// `RuntimeLibrarySharing`: what the scan tells the hub.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct LibrarySharing {
    /// Only the copies that share something.
    pub copies: Vec<SharedCopy>,
    /// Locations that are one folder or one file, so a copy made in one is in
    /// the others too.
    pub folders: Vec<Vec<&'static str>>,
    pub unreadable: Vec<&'static str>,
}

/// One copy, as some location reads it.
#[derive(Debug)]
pub(crate) struct LibraryCopy {
    pub id: CopyRef,
    /// The path a scan reports.
    pub path: String,
    /// The copy's own entry: its folder resolved, its own link not followed.
    pub entry: String,
    /// The entry, every link followed after it, and the content. One item
    /// unless the copy is a link.
    steps: Vec<Step>,
}

impl LibraryCopy {
    /// Whether the copy's own entry is a symlink or a Windows junction.
    pub(crate) fn is_link(&self) -> bool {
        self.steps.len() > 1
    }

    /// Whether this copy's entry goes away with the entry of `other`: it is
    /// the same one, seen through two folders, or somewhere below it.
    pub(crate) fn goes_with(&self, other: &Self) -> bool {
        let entries = self.steps.first().zip(other.steps.first());
        entries.is_some_and(|(entry, other)| entry.is_in(other))
    }

    /// How deep the entry is. A copy that holds another one is less deep.
    pub(crate) fn depth(&self) -> usize {
        self.steps.first().map_or(0, |entry| entry.folders.len())
    }
}

/// One object on disk, and every folder it is in, the nearest first.
#[derive(Debug)]
struct Step {
    own: ObjectIdentity,
    is_folder: bool,
    folders: Vec<ObjectIdentity>,
}

impl PartialEq for Step {
    /// A file or link counts per folder, because deleting one hard link leaves
    /// the other whole; a folder is in only one place.
    fn eq(&self, other: &Self) -> bool {
        self.own == other.own && (self.is_folder || self.folders.first() == other.folders.first())
    }
}

impl Step {
    fn at(platform: &str, path: &str) -> io::Result<Self> {
        let mut folders = Vec::new();
        let mut below = path.to_string();
        loop {
            let folder = node_dirname(platform, &below);
            if folder == below {
                break;
            }
            // One that cannot be identified holds no copy that was found here:
            // the copy itself would have failed its location.
            folders.extend(entry_identity(Path::new(&folder)).ok());
            below = folder;
        }
        Ok(Self {
            own: entry_identity(Path::new(path))?,
            is_folder: native_segment(path)? == SegmentEntry::Plain,
            folders,
        })
    }

    /// Whether this is `other` or anything below it. Two copies in one folder
    /// have their parents in common, which does not put one in the other.
    fn is_in(&self, other: &Self) -> bool {
        self == other || self.folders.contains(&other.own)
    }
}

/// What one location holds.
struct LocationCopies {
    /// Where its folder, or its single file, really is, or would be created.
    resolved: Option<String>,
    /// That folder or file, once it exists.
    root: Option<Step>,
    copies: Vec<LibraryCopy>,
}

type ReadLocation = fn(&str, &'static LocationDefinition, &str) -> io::Result<LocationCopies>;

/// Every copy on this machine at one moment.
pub(crate) struct LibraryCopies {
    copies: Vec<LibraryCopy>,
    /// Each location that was read, and what it resolves to.
    roots: Vec<(&'static LocationDefinition, String, Option<Step>)>,
    /// Each location that could not be read, and its path.
    unreadable: Vec<(&'static LocationDefinition, String)>,
}

impl LibraryCopies {
    /// Looks at every registered location, switched off or not.
    ///
    /// # Example
    ///
    /// ```ignore
    /// // ~/.codex/AGENTS.md -> ../.claude/CLAUDE.md
    /// let copies = LibraryCopies::read(&env);
    /// let claude = copies.find("claude-instructions", "global").unwrap();
    /// assert!(copies.removed_with(claude)[0].id.is("codex-instructions", "global"));
    /// ```
    pub(crate) fn read(env: &PathEnv) -> Self {
        Self::read_within(READ_LIMIT, env, read_location)
    }

    fn read_within(limit: Duration, env: &PathEnv, read_location: ReadLocation) -> Self {
        let deadline = Instant::now() + limit;
        let started: Vec<_> = LOCATION_DEFINITIONS
            .iter()
            .filter_map(|location| {
                let root = (location.resolve_path)(env)?;
                let (sender, answer) = mpsc::channel();
                let (platform, path) = (env.platform.clone(), root.clone());
                // A thread that cannot start drops the sender: also unreadable.
                let _ = std::thread::Builder::new().spawn(move || {
                    let _ = sender.send(read_location(&platform, location, &path));
                });
                Some((location, root, answer))
            })
            .collect();
        let mut read = Self {
            copies: Vec::new(),
            roots: Vec::new(),
            unreadable: Vec::new(),
        };
        for (location, root, answer) in started {
            let left = deadline.saturating_duration_since(Instant::now());
            let Ok(Ok(found)) = answer.recv_timeout(left) else {
                read.unreadable.push((location, root));
                continue;
            };
            read.copies.extend(found.copies);
            let root = found.resolved;
            read.roots
                .extend(root.map(|resolved| (location, resolved, found.root)));
        }
        read
    }

    pub(crate) fn find(&self, location_id: &str, slug: &str) -> Option<&LibraryCopy> {
        self.copies
            .iter()
            .find(|copy| copy.id.is(location_id, slug))
    }

    /// Paths that could not be read and hold the same kind of copy as
    /// `location_id`. A link to one of its copies may be in there.
    pub(crate) fn unreadable_beside(&self, location_id: &str) -> Vec<&str> {
        let kind = location_by_id(location_id).map(|location| location.kind);
        let beside = self
            .unreadable
            .iter()
            .filter(|(location, _)| Some(location.kind) == kind);
        beside.map(|(_, path)| path.as_str()).collect()
    }

    /// The copies that cannot outlive `copy`'s own entry: links to it, and the
    /// same entry seen through a linked folder. A link takes nothing with it.
    pub(crate) fn removed_with(&self, copy: &LibraryCopy) -> Vec<&LibraryCopy> {
        self.reached(copy, copy.steps.first())
    }

    /// The copies that change when `copy` is written: a write goes through links.
    pub(crate) fn changed_with(&self, copy: &LibraryCopy) -> Vec<&LibraryCopy> {
        self.reached(copy, copy.steps.last())
    }

    /// The other copies that a write to this location and slug reaches, whether
    /// the copy exists or the write creates it.
    pub(crate) fn changed_by_write(&self, location_id: &str, slug: &str) -> Vec<CopyRef> {
        if let Some(copy) = self.find(location_id, slug) {
            let changed = self.changed_with(copy).into_iter();
            return changed.map(|other| other.id.clone()).collect();
        }
        let Some((_, resolved, folder)) = self.roots.iter().find(|root| root.0.id == location_id)
        else {
            return Vec::new();
        };
        let beside = self
            .roots
            .iter()
            .filter(|(location, other, _)| location.id != location_id && other == resolved);
        let created = beside.map(|(location, ..)| CopyRef {
            location_id: location.id,
            slug: location.resource_slug.unwrap_or(slug).to_string(),
        });
        // The location can be a link to a folder inside a skill.
        let around = self.copies.iter().filter(|copy| {
            let content = copy.steps.last().zip(folder.as_ref());
            content.is_some_and(|(content, folder)| folder.is_in(content))
        });
        created.chain(around.map(|copy| copy.id.clone())).collect()
    }

    fn reached(&self, copy: &LibraryCopy, target: Option<&Step>) -> Vec<&LibraryCopy> {
        let uses = |other: &&LibraryCopy| {
            target.is_some_and(|target| {
                other.steps.iter().any(|step| step.is_in(target))
                    || other.steps.last().is_some_and(|step| target.is_in(step))
            })
        };
        let others = self.copies.iter().filter(|other| other.id != copy.id);
        others.filter(uses).collect()
    }

    pub(crate) fn report(&self) -> LibrarySharing {
        let ids = |copies: Vec<&LibraryCopy>| -> Vec<CopyRef> {
            copies.into_iter().map(|copy| copy.id.clone()).collect()
        };
        let copies = self.copies.iter().map(|copy| SharedCopy {
            copy: copy.id.clone(),
            link: copy.is_link(),
            removes: ids(self.removed_with(copy)),
            changes: ids(self.changed_with(copy)),
        });
        let mut folders = BTreeMap::<&str, Vec<_>>::new();
        for (location, resolved, _) in &self.roots {
            folders.entry(resolved).or_default().push(location.id);
        }
        LibrarySharing {
            copies: copies
                .filter(|row| row.link || !row.removes.is_empty() || !row.changes.is_empty())
                .collect(),
            folders: folders.into_values().filter(|ids| ids.len() > 1).collect(),
            unreadable: self.unreadable.iter().map(|(at, _)| at.id).collect(),
        }
    }
}

fn is_absent(error: &io::Error) -> bool {
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

/// A location that is not there holds nothing, which is not a failure. A link
/// that is there and cannot be followed is one. The links are walked here, so
/// that does not depend on which error the system gives.
fn read_location(
    platform: &str,
    location: &'static LocationDefinition,
    root: &str,
) -> io::Result<LocationCopies> {
    let resolved = follow(platform, root).map(|(_, resolved)| resolved);
    if resolved.is_none() && Path::new(root).is_symlink() {
        return Err(io::Error::other("the link cannot be followed"));
    }
    let folder = resolved.as_deref().map(|path| Step::at(platform, path));
    let copies = match copies_in(platform, location, root) {
        Err(error) if is_absent(&error) => Vec::new(),
        copies => copies?,
    };
    Ok(LocationCopies {
        resolved,
        root: folder.and_then(Result::ok),
        copies,
    })
}

/// The copies in one location. A link that leads nowhere is not a copy.
fn copies_in(
    platform: &str,
    location: &'static LocationDefinition,
    root: &str,
) -> io::Result<Vec<LibraryCopy>> {
    let (folder, names) = if location.layout == LocationLayout::SingleFile {
        (node_dirname(platform, root), vec![node_basename(root)])
    } else {
        let names: io::Result<Vec<_>> = std::fs::read_dir(root)?
            .map(|entry| Ok(entry?.file_name().to_string_lossy().into_owned()))
            .collect();
        (root.to_string(), names?)
    };
    let Some((_, resolved)) = follow(platform, &folder) else {
        return std::fs::metadata(&folder).map(|_| Vec::new());
    };
    let mut copies = Vec::new();
    for name in names {
        let slug = match location.layout {
            LocationLayout::SingleFile => location.resource_slug.unwrap_or_default(),
            _ if name.starts_with('.') => continue,
            LocationLayout::DirectoryOfFiles if !matches_format(&name, location.format) => continue,
            LocationLayout::DirectoryOfFiles => file_slug(&name),
            LocationLayout::DirectoryOfDirs => &name,
        };
        let entry = node_join(platform, &[&resolved, &name]);
        let mut paths = vec![entry.clone()];
        if let SegmentEntry::Link(_) = native_segment(&entry)? {
            let Some((links, content)) = follow(platform, &entry) else {
                continue;
            };
            paths = links;
            paths.push(content);
        }
        let steps: io::Result<_> = paths.iter().map(|path| Step::at(platform, path)).collect();
        match steps {
            Ok(steps) => copies.push(LibraryCopy {
                id: CopyRef {
                    location_id: location.id,
                    slug: slug.to_string(),
                },
                path: Path::new(&folder)
                    .join(&name)
                    .to_string_lossy()
                    .into_owned(),
                entry,
                steps,
            }),
            Err(error) if is_absent(&error) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(copies)
}

/// Every link met while resolving `path`, and what it resolves to.
fn follow(platform: &str, path: &str) -> Option<(Vec<String>, String)> {
    let links = RefCell::new(Vec::new());
    let resolved = resolve_like_node(platform, path, ResourceKind::Directory, &|candidate| {
        let segment = native_segment(candidate)?;
        if matches!(segment, SegmentEntry::Link(_)) {
            links.borrow_mut().push(candidate.to_string());
        }
        Ok(segment)
    })?;
    Some((links.into_inner(), resolved))
}

#[cfg(test)]
#[path = "shared_copies_tests.rs"]
mod tests;
