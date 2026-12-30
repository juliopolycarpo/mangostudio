import { expect } from 'bun:test';
import { stat } from 'node:fs/promises';

/**
 * The `mode` and `owner` members a runtime capture of `path` must carry: its
 * permission bits, owner and group. The file must not have an access list.
 * Windows has no mode, and an owner only for a file with an access list of its
 * own, whose content the runtime's tests check.
 * // Usage: expect(captured).toEqual({ exists: true, hash, ...(await recordedFileAccess(path)) })
 */
export async function recordedFileAccess(
  path: string
): Promise<{ readonly mode?: number; readonly owner?: string }> {
  if (process.platform === 'win32') {
    return hasOwnEntries(path) ? { owner: expect.any(String) as unknown as string } : {};
  }
  const { mode, uid, gid } = await stat(path);
  return { mode: mode & 0o7777, owner: `${uid}:${gid}` };
}

/**
 * Whether a file on Windows has entries that did not come from its directory. A
 * new file has them too where the directory hands down none, as in the temporary
 * directory of a CI runner.
 */
function hasOwnEntries(path: string): boolean {
  const { exitCode, stdout, stderr } = Bun.spawnSync(['icacls', path]);
  // `BUILTIN\Users:(I)(RX)`: the mark `(I)` stands for inherited.
  const entries = stdout.toString().match(/:\(\S+/g) ?? [];
  if (exitCode !== 0 || entries.length === 0) {
    throw new Error(
      `(icacls): expected the entries of ${path} | received exit ${exitCode}: ${stdout}${stderr}`
    );
  }
  return entries.some((entry) => !entry.includes('(I)'));
}

/** A group this process may give a file to and new files do not get, if it is in one. */
export function anotherOwnGroup(): number | undefined {
  return process.getgroups?.().find((group) => group !== process.getgid?.());
}
