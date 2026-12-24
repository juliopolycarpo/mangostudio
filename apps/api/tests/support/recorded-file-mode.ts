import { stat } from 'node:fs/promises';

/**
 * The `mode` member a runtime capture of `path` must carry: its permission bits,
 * or none on Windows.
 * // Usage: expect(captured).toEqual({ exists: true, hash, ...(await recordedFileMode(path)) })
 */
export async function recordedFileMode(path: string): Promise<{ readonly mode?: number }> {
  if (process.platform === 'win32') return {};
  return { mode: (await stat(path)).mode & 0o7777 };
}
