import { stat } from 'node:fs/promises';

/**
 * The `mode` and `owner` members a runtime capture of `path` must carry: its
 * permission bits, owner and group, or none on Windows. The file must not have
 * an access list.
 * // Usage: expect(captured).toEqual({ exists: true, hash, ...(await recordedFileAccess(path)) })
 */
export async function recordedFileAccess(
  path: string
): Promise<{ readonly mode?: number; readonly owner?: string }> {
  if (process.platform === 'win32') return {};
  const { mode, uid, gid } = await stat(path);
  return { mode: mode & 0o7777, owner: `${uid}:${gid}` };
}

/** A group this process may give a file to and new files do not get, if it is in one. */
export function anotherOwnGroup(): number | undefined {
  return process.getgroups?.().find((group) => group !== process.getgid?.());
}
