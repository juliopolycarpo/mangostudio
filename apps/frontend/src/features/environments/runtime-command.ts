/**
 * Command lines for a runtime on another machine, spelled so they run as
 * printed: the runtime is on no `PATH`, so each names the binary by path.
 */

import type { RuntimeManualCommands } from '@mangostudio/shared/environments';
import {
  DOWNLOADED_RUNTIME_COMMAND,
  powerShellQuote,
  shellQuote,
} from '@mangostudio/shared/environments/values';

type RuntimeShell = keyof typeof DOWNLOADED_RUNTIME_COMMAND;

const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/**
 * Calls an installed runtime by the path it reported, or the one it was
 * installed to. The leading `~/` stays outside the quotes, or no shell expands it.
 *
 * @example
 * installedRuntimeCommand('/home/Ana Lima/rt', 'setup'); // "'/home/Ana Lima/rt' setup"
 * installedRuntimeCommand('C:\\Ana Lima\\rt.exe', 'setup'); // "& 'C:\\Ana Lima\\rt.exe' setup"
 */
export function installedRuntimeCommand(path: string, args: string): string {
  if (WINDOWS_PATH.test(path)) {
    return /[^\w.:\\/-]/.test(path) ? `& ${powerShellQuote(path)} ${args}` : `${path} ${args}`;
  }
  const binary = path.startsWith('~/') ? `~/${shellQuote(path.slice(2))}` : shellQuote(path);
  return `${binary} ${args}`;
}

/** One shell a machine may have, with what the commands for it are built from. */
export interface RuntimeShellCommands {
  readonly shell: RuntimeShell;
  /** The runtime, as called from the folder it was downloaded to. */
  readonly runtime: string;
  /** Absent until the hub has answered which commands fit the machine. */
  readonly serviceInstall: string | undefined;
}

/**
 * The shells to print commands for: the machine's own once it has reported its
 * platform, and both while it has not.
 *
 * @example
 * runtimeShellCommands(lifecycle.data?.manualCommands).map(({ runtime }) => `${runtime} serve`);
 */
export function runtimeShellCommands(
  builds: readonly RuntimeManualCommands[] = []
): readonly RuntimeShellCommands[] {
  const shellOf = (build: RuntimeManualCommands): RuntimeShell =>
    build.platformId.startsWith('windows-') ? 'windows' : 'posix';
  return (['posix', 'windows'] as const).flatMap((shell) => {
    const build = builds.find((candidate) => shellOf(candidate) === shell);
    if (!build && builds.length > 0) return [];
    return {
      shell,
      runtime: DOWNLOADED_RUNTIME_COMMAND[shell],
      serviceInstall: build?.serviceInstall,
    };
  });
}
