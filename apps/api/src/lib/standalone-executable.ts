/**
 * Whether this process is a compiled standalone executable. Its own module so
 * that `config.ts`, which `runtime-paths.ts` imports, can ask too.
 */

import { basename } from 'node:path';

function isBunBinary(execPath: string): boolean {
  const executableName = basename(execPath).toLowerCase();
  return executableName === 'bun' || executableName === 'bun.exe';
}

/**
 * Returns true when the API is running as a compiled standalone executable.
 *
 * @example
 * isStandaloneExecutable(); // false under `bun run`
 */
export function isStandaloneExecutable(): boolean {
  return !isBunBinary(process.execPath);
}
