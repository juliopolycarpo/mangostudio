# Portable user-data backup

Stop the Hub (`mangostudio stop`) and stop external editors, runtimes and tools that write
its configured data. Then run:

```sh
mangostudio backup /private/destination/user-data.tar.gz
mangostudio backup /private/destination/user-data.tar.gz --no-checkpoints
```

No restore command is implemented. This version defines archive schema 1 for a later
validated recovery implementation; do not unpack an archive over a running installation.

The command resolves the configured database, uploads, generated images, tool avatars,
agent definitions, skills and checkpoints. It also takes your slash commands (`commands/`) and
global instructions (`AGENTS.md`) from the folder of `config.toml`, normally `~/.mango`; if one of
these two is a symlink, it is left out and listed. Checkpoints are included unless explicitly
omitted. Profile/app settings and user history live in the database. Missing optional roots
are recorded in the manifest.

A capture that has to stop names the entry the way the archive would (`uploads/album/cat.png`)
and says what to do. It stops for a file it may not read, a configured root that is a symlink
(even if dangling), a limit, and anything that changes while it runs. An entry inside a root that the
archive cannot hold does not stop it. The capture leaves out symlinks, hard links, special files,
names that some systems cannot store, and the second of two names that differ only in case. It
prints them with the reason, up to 20, and lists all of them under `skipped` in `manifest.json`.
Everything inside a folder on that list is missing too. All configured roots must be disjoint, including
checkpoints when omitted. The output must be outside those roots.
Capture refuses existing destinations and paths reserved for configuration or secrets before
staging, even when those managed files are absent.
Fix dangling symlinks along configured paths before capturing. Use explicit directory
paths without `..` components. Collapsing `..` after an
intermediate symlink can select a different directory from the one the application reads.

## Consistency boundary

Hub startup and capture share an exclusive SQLite lock beside the configured database.
The OS releases ownership if either process crashes; never unlink the lock database while
processes might use it. Both the lock and database must be regular files with one link.
A pre-upgrade running Hub is also refused through its state file. On shutdown, the Hub
refuses new replies, gives running ones 5 s to finish, aborts the rest (stored as
interrupted) and waits for them to settle before releasing ownership. If shutdown
runs out of time, the Hub exits with a failure and the OS releases the lock on exit.
Capture holds a SQLite write reservation while reading committed WAL pages and staging
referenced files. This reservation prevents concurrent database writes; the stopped Hub
prevents the application's media writes. Directory/file identity, size and timestamps are
checked again before publication, and an observed external mutation fails the capture.

External writers must be stopped. This is an offline application-data snapshot, not a
filesystem-wide snapshot or a guarantee against hostile concurrent editors. Remote
workspaces, vendor state, and files outside the named roots are not captured. Environment
metadata does not grant authorization or guarantee that another machine can reconnect.

## Privacy inventory

Raw config.toml, .env, keychains and vendor credential stores are never read into the archive.
The portable config contains only schema/root mappings by default. The private database
snapshot retains user/history, media references, profile/app settings, skill enablement,
todos, checkpoint metadata and tool identities. Environment and MCP names survive as
disabled metadata; launch parameters, environment variables, URLs and transport config
are removed. Provider settings keep only their known switches, numbers and fixed choices.
Tool/agent override payloads are conservatively omitted because they can carry arbitrary
credentials. Account credentials/password hashes, sessions, verification
values, API keys, pairing tokens, secret metadata, provider continuation state, audit/logging,
install state and unrecognized table rows are removed. Redaction and vacuum operate on a
private copy, never the source database. The retained Kysely migration ledger describes its
schema. A restore must validate migration compatibility before using it. Operation
receipts keep their IDs and terminal outcomes so settings references remain valid.
Capture removes private result snapshots and marks accepted or running work unresolved.

The directory walk excludes .env variants, credential/token/secret files by name, private key
formats, SSH identity filenames, .git, node_modules, caches, logs, audit and run directories.
A skill, agent or folder of commands that is named `audit`, `cache`, `log`, `logs` or `run` is kept.
One named like a secret (`secrets`, `tokens`, `credentials`) is still left out, so rename it
before the backup. The command prints up to 20 skipped paths, and `manifest.json` lists all.
It also excludes resolved managed secret paths and temporary files from atomic secret writes.
All remaining user content is copied verbatim: conversations, uploads, skills and checkpoint
contents may themselves contain secrets. This policy excludes application-managed credentials;
it cannot classify secrets embedded in arbitrary user-authored text or binary files. Inspect
and protect the archive accordingly.

```sh
mangostudio backup /private/destination/user-data.tar.gz --include-secrets
```

This opt-in warns and includes **only the resolved Hub auth secret**, named `hub-auth-secret`
in the manifest. It never exports OS keychain, connector or vendor-managed credentials.
Reauthorization is required after recovery. No broad credential-store export is supported.

## Format, limits and outcomes

A gzip tar contains regular members `manifest.json`, `database.sqlite`, `config.json`, and
files under named root IDs. Members have mode 0600, or 0700 for a file its owner could execute,
such as the script of a skill (POSIX only). The schema-first manifest records version, timestamp,
application version, consistency mode, configured source roots/presence, exclusions,
checkpoint/secret decisions and every data member's SHA-256 and byte count. Hashes identify
corruption, not trust. A future restore must validate all paths, types and limits before writes.

The archive is written as a stream, so memory does not grow with the size of the data: a hub with
a 1 GB database, 20,000 checkpoint files and a 9 GiB file took 172 MB. It does grow with the number of
files, because the manifest lists each one. Capture permits 200,000 scanned entries, 200,000 data
members, 256 GiB per file (including the database), 1 TiB of expanded data and depth 32. The
destination needs room for the archive. The folder of the database needs room for two copies of it
until the capture is done.
Compression is fixed to gzip level 6. A name over 100 bytes or with non-ASCII characters, and a file
of 8 GiB or more, use a pax header, which every current `tar` reads. It leaves
out Windows-reserved names, forbidden characters, trailing dots/spaces and case/Unicode collisions.
Copies of the database are made in a `.mango-backup-database-*` folder beside the database, never
in the destination, because the first copy still holds credentials. Other staging is adjacent to the
destination. Both are private (0700 directory / 0600 files on POSIX),
and cleaned up after capture. The next capture also removes database copies that a crash left. On Windows, the current user SID is resolved
with whoami and icacls removes inherited grants and grants that user full access before
any data is staged. Failure to establish this ACL refuses capture. Choose a private destination
directory as well. One exclusively created descriptor writes, protects and flushes the
archive; if another entry has taken its place by then, the capture is refused. The final hard
link still names a file within owner-private staging. This protects against replacement by
other unprivileged accounts, not a hostile process already running as the same user.
Cancellation is checked between bounded operations;
a single SQLite operation finishes before cancellation is observed.
Ctrl+C, SIGTERM and closing the terminal all cancel a capture, and it removes its staging before
it ends. A signal repeated within 5 seconds changes nothing. If the cleanup hangs, for example on
a network share that stopped answering, Ctrl+C or SIGTERM after those 5 seconds ends the process
at once and can leave the staging folders behind.

A backup whose output goes to a file goes on when the terminal closes. For a large hub over SSH, use
`nohup mangostudio backup <file> > backup.log 2>&1 &` and read the log for the result.

To check an archive, unpack it into a new, private folder and compare the hashes. This needs `jq`;
on macOS use `shasum -a 256 -c` in place of `sha256sum -c`:

```sh
mkdir -m 700 unpacked
tar -xzf user-data.tar.gz -C unpacked
cd unpacked
jq -r '.files[] | "\(.sha256)  \(.path)"' manifest.json | sha256sum -c --quiet
```

No output means that every file matches.

The archive is flushed and published through an exclusive atomic hard link, so success never names a
partly written file. On a filesystem without hard links, such as exFAT and some network shares,
capture creates an empty file with the archive's name and then renames the archive over it. Neither
way replaces an existing file, but a crash between those two steps can leave the empty file, which
you can delete. Failures and cancellation before publication leave no output. Once the archive has
its name, cancellation leaves the complete archive in place and any cleanup failure is reported as a
warning. A crash, or a cleanup that failed or was ended early, can leave private `.mango-backup-*`
staging. Remove it after confirming the process stopped. A crash after publication can leave a
complete archive without a success message. Verify its manifest and member hashes before relying on
it.

## Database copies made before an update

A new version can change the database when it starts. An older version cannot open the changed
database, and says which version can:

```text
Server failed to start: the database was updated by version 0.3.0 of MangoStudio, and this version (0.2.0) cannot open it.
```

`mangostudio serve -d` prints the same message as `mangostudio serve`. The version comes from the
`hub_schema_versions` table, where every start records the running version and its last
migration. A database updated by a version from before that table has no version to name.

Before the Hub changes an existing database, it saves a copy in `database-copies`, next to the
database (`~/.mango/database-copies` by default):

- The name holds the version that made the change and the time in UTC, for example
  `database.sqlite.before-0.3.0-20270104T091500Z.sqlite`.
- The two newest copies are kept. Older ones are deleted after the update succeeds. Files with
  other names are never touched.
- The copy holds everything in the database, credentials included. On POSIX the directory is
  0700 and the file 0600.
- It is a copy of the database only. It has no uploads, images, skills or checkpoints.
- The Hub holds the lock described under [Consistency boundary](#consistency-boundary) while it
  copies and migrates, so a backup or a second Hub cannot run at the same time.
- The copy needs free space for twice the size of the database, plus 64 MiB. With less, or when
  the copy fails for another reason, the Hub logs a warning and updates the database without a
  copy. The update itself is one transaction: if it fails, the database stays as it was.

MangoStudio never puts a copy back by itself, because the current database can hold newer
chats. To go back to a copy by hand:

1. Stop the Hub with `mangostudio stop`, or `mangostudio service stop` for a service. For the
   [system unit](deployment.md#systemd-service), use `sudo systemctl stop mangostudio`.
2. Move `database.sqlite`, `database.sqlite-wal` and `database.sqlite-shm` (the last two may not
   exist) to another folder. Move all three together: a leftover `-wal` file does not belong to
   the copy and can damage it. Keep them, since they hold everything saved after the update.
3. Copy the folders `images`, `uploads`, `tool-images` and `checkpoints` (in `~/.mango` by default)
   to that other folder too. Copy them, do not move them: the older version needs the files its
   chats show. It also deletes files that only the newer database lists. Many versions delete every
   generated image older than a day that their own database does not know, and any version deletes
   the files of a chat you delete and the oldest copies for undoing changes.
4. Copy the file from `database-copies` to `database.sqlite` in its old place.
5. Install the older version, for example with `mangostudio upgrade --rollback --no-restart`,
   and start it.

Everything saved after the update is missing from the copy. To return to it, install the newer
version, stop the Hub and move the files from step 2 back. Then copy the files that are missing
from the folders of step 3 back into them, without replacing any.

`mangostudio upgrade --rollback` reads the database first. When the previous version cannot open
it, or nothing shows that it can, the command prints a warning with the copies before it asks
or continues.
