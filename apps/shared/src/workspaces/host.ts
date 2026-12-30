/**
 * Resolving a path against the hub's own filesystem.
 *
 * Kept out of the `workspaces` barrel for the reason `library/host` is: path
 * resolution reaches for `node:fs` and `node:path`, and the browser bundle
 * imports that barrel for its schemas.
 *
 * The hub uses this to find the real target of a file it writes or backs up on
 * its own machine. It does not decide whether a tool's path is inside a
 * workspace: the runtime that opens the file does that, in
 * `crates/mangostudio-runtime/src/workspace.rs`.
 */

export * from './path-containment';
