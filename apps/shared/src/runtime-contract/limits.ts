/**
 * Numeric bounds a runtime enforces and a hub must not exceed.
 *
 * The runtime refuses a call past any of these, which makes them the runtime's
 * rules — but the hub advertises the same numbers in a tool's JSON schema and
 * validates against them before it sends anything, so the model is told the
 * truth and an over-long read is refused where it can still be explained. Two
 * copies of one ceiling would show up as a tool whose schema promises 5000
 * lines and a runtime that answers 2000.
 *
 * A leaf, like {@link ./errors}: constants only, importing nothing.
 */

/** Smallest `maxLines` a text read may ask for. */
export const READ_FILE_MIN_MAX_LINES = 1;

/** Largest `maxLines` a text read may ask for. */
export const READ_FILE_MAX_MAX_LINES = 5000;

/** Largest `startLine` a text read may ask for. */
export const READ_FILE_MAX_START_LINE = 10_000_000;

/** Longest single line a text read emits before truncating it. */
export const READ_FILE_MAX_LINE_CHARS = 2000;

/** Ceiling on the text a single windowed read may emit. */
export const READ_FILE_MAX_WINDOW_BYTES = 256 * 1024;

/** Ceiling on the bytes any single read may put in memory. */
export const READ_FILE_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Ceiling on a file read through `read_file`'s `hex` or `base64` view.
 *
 * Far below {@link READ_FILE_MAX_BYTES} because a byte view lands in the
 * model's context rather than being windowed away: base64 inflates by 4/3 and
 * hex by 2, so 256 KiB of file is already ~512 KiB of tokens.
 *
 * It shares a value with {@link READ_FILE_MAX_WINDOW_BYTES} and nothing else:
 * that one bounds the text a window may *emit*, while this bounds the bytes a
 * view may *consume* before transcoding inflates them. Deriving either from the
 * other would tie two budgets that are only coincidentally equal.
 */
export const READ_FILE_MAX_BINARY_VIEW_BYTES = 256 * 1024;

/** How many leading bytes a binary sniff looks at. */
export const BINARY_SNIFF_BYTES = 8 * 1024;

/**
 * Most bytes one `snapshot.read-chunk` returns or `snapshot.stage-chunk`
 * accepts. A checkpoint of any size crosses the wire as slices of this size, so
 * no frame grows with the file.
 */
export const SNAPSHOT_CHUNK_MAX_BYTES = 1024 * 1024;

/**
 * Largest snapshot the runtime still returns inline in a `before` record, and
 * the largest the hub still sends inline in a revert operation. Past it the
 * bytes move through the staging methods instead. The runtime owns the capture
 * side of this value (`SNAPSHOT_INLINE_MAX_BYTES` in its staging module); the
 * hub reads it here for the revert side.
 */
export const SNAPSHOT_INLINE_MAX_BYTES = 1024 * 1024;

/**
 * Largest file a checkpoint may hold, whatever limit a call asks for. The
 * runtime clamps `snapshotMaxBytes` to it so its staging area stays bounded.
 */
export const SNAPSHOT_HARD_MAX_BYTES = 1024 * 1024 * 1024;

/** Limit a mutation uses when it does not name `snapshotMaxBytes`. */
export const SNAPSHOT_DEFAULT_MAX_BYTES = 128 * 1024 * 1024;

/**
 * Largest snapshot a runtime that predates the staging methods captures, and so
 * the largest blob the hub still restores inline to one. Such a runtime has no
 * `snapshot.stage-chunk`, so a bigger blob (captured earlier by a newer runtime)
 * cannot be restored to it.
 */
export const SNAPSHOT_LEGACY_INLINE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Most bytes of staged-size blobs (past {@link SNAPSHOT_INLINE_MAX_BYTES}) one
 * assistant message's checkpoints may hold. A revert uploads all of them to the
 * runtime before it changes any file, so that every operation is validated
 * before the first write; the runtime's staging area holds twice this, so a
 * message under the cap can always be reverted. A capture that would cross it
 * is refused before the mutation runs, like a file past the per-file limit.
 */
export const SNAPSHOT_MESSAGE_STAGED_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * Most staged-size blobs one assistant message's checkpoints may hold, for the
 * same reason as {@link SNAPSHOT_MESSAGE_STAGED_MAX_BYTES}: the runtime stages
 * at most twice this many files at once.
 */
export const SNAPSHOT_MESSAGE_STAGED_MAX_BLOBS = 128;

/**
 * Largest installer script `install.run` carries. The hub stops a download at
 * this size and the runtime refuses a bigger one. The script travels in one
 * frame, so its base64 form has to stay well inside the protocol's default
 * frame limit (16 MiB).
 */
export const INSTALL_SCRIPT_MAX_BYTES = 2 * 1024 * 1024;
