import type { RuntimeShellKind } from '@mangostudio/shared/runtime-contract';

/**
 * Reports whether a shell kind can run on this machine, so a suite can skip
 * where it cannot. PowerShell counts on Windows only, as the runtime offers it.
 *
 * @example
 * isShellAvailable('zsh'); // false on a machine without zsh
 */
export function isShellAvailable(kind: RuntimeShellKind): boolean {
  if (kind === 'powershell') {
    return (
      process.platform === 'win32' &&
      (Bun.which('pwsh') !== null || Bun.which('powershell') !== null)
    );
  }
  return Bun.which(kind) !== null;
}
