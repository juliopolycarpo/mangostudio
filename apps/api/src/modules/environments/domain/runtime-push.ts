/**
 * Stage-verify-publish a runtime binary into a slot.
 *
 * One known artifact, one known digest, one known path — not a general file
 * push. WSL and SSH both bind a {@link RuntimeCommandRunner} to this helper so
 * the audited install sequence lives in one place.
 *
 * Every script here is a constant (or a constant parameterized by a code-defined
 * slot). Values that vary — a version, bytes — travel as argv or stdin, never
 * spliced into the script string.
 */

import {
  mangoHomeDir,
  RUNTIME_AUDIT_LOG_FILE_NAME,
  RUNTIME_BINARY_BASENAME,
  RUNTIME_CONFIG_FILE_NAME,
  RUNTIME_CONFIG_LOCK_FILE_NAME,
  RUNTIME_CREDENTIALS_FILE_NAME,
  RUNTIME_CURRENT_LINK_NAME,
  type RuntimeSlot,
  runtimeSlotDir,
} from '@mangostudio/shared/runtime-home';

export interface RuntimeCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  /** Set when the command was killed rather than exiting, which a timeout does. */
  readonly signal?: string;
}

export interface RuntimeCommandOptions {
  readonly stdin?: Uint8Array;
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
  readonly onStdinProgress?: (bytesWritten: number) => void;
  /** When aborted, the runner should kill the in-flight child (e.g. SIGKILL). */
  readonly signal?: AbortSignal;
}

/**
 * Runs a shell script on a target machine. The script is a constant; every
 * value that varies travels as an argv entry or on stdin.
 */
export type RuntimeCommandRunner = (
  script: string,
  options?: RuntimeCommandOptions
) => Promise<RuntimeCommandResult>;

/**
 * A path inside a slot, quoted for the target's own shell.
 *
 * `$HOME` is expanded there rather than here: the hub does not know where a
 * remote home directory is, and neither `wsl.exe --exec` nor a non-login ssh
 * command expands it. The layout comes from the shared runtime home, so the
 * directory an install writes into and the one a launcher reads from cannot
 * drift.
 */
export function runtimeSlotShellPath(slot: RuntimeSlot, ...segments: readonly string[]): string {
  return `"${[runtimeSlotDir(slot, { mangoHome: mangoHomeDir('$HOME') }), ...segments].join('/')}"`;
}

function installScript(slot: RuntimeSlot, stage: string): string {
  const versionDir = runtimeSlotShellPath(slot, '$1');
  const livePath = runtimeSlotShellPath(slot, '$1', RUNTIME_BINARY_BASENAME);
  const stagedPath = runtimeSlotShellPath(slot, '$1', `${RUNTIME_BINARY_BASENAME}.incoming`);
  const currentLink = runtimeSlotShellPath(slot, RUNTIME_CURRENT_LINK_NAME);
  const slotDir = runtimeSlotShellPath(slot);

  // Capture the previous `current` target before the swap so prune can keep it.
  // `$1` is the version being published; every other version directory under the
  // slot is dropped — current + previous only. A version directory is one that
  // holds a runtime, or the stage of a push that was cut off: a serving runtime
  // keeps others here, such as `external-agents` (`prune_slot_versions` in Rust).
  // Skip symlinks (`current`) so we never follow them into the live version.
  // Compare with path prefixes so a version string that happens to contain `/`
  // still keeps the directories mkdir created for it.
  return (
    'set -e; ' +
    `prev=$(readlink ${currentLink} 2>/dev/null || true); ` +
    `mkdir -p ${versionDir}; ` +
    `${stage}; ` +
    `chmod +x ${stagedPath}; ` +
    `mv -f ${stagedPath} ${livePath}; ` +
    `ln -sfn "$1" ${currentLink}; ` +
    `keep=${slotDir}/"$1"; ` +
    `keep_prev=${slotDir}/"$prev"; ` +
    `for d in ${slotDir}/*; do ` +
    '[ -d "$d" ] || continue; ' +
    '[ -L "$d" ] && continue; ' +
    `[ -e "$d/${RUNTIME_BINARY_BASENAME}" ] || [ -e "$d/${RUNTIME_BINARY_BASENAME}.incoming" ] || continue; ` +
    'case "$keep" in "$d"|"$d"/*) continue ;; esac; ' +
    'if [ -n "$prev" ]; then case "$keep_prev" in "$d"|"$d"/*) continue ;; esac; fi; ' +
    'rm -rf "$d"; ' +
    'done'
  );
}

/**
 * Stages a raw runtime binary from stdin into the slot, publishes it, and
 * prunes older version directories. `$1` is the version.
 */
export function runtimePushBinaryScript(slot: RuntimeSlot): string {
  const stagedPath = runtimeSlotShellPath(slot, '$1', `${RUNTIME_BINARY_BASENAME}.incoming`);
  return installScript(slot, `cat > ${stagedPath}`);
}

/**
 * Unpacks the runtime member out of a release platform archive on stdin.
 * Fallback for releases that only published archives. `$1` is the version.
 */
export function runtimePushArchiveScript(slot: RuntimeSlot): string {
  const stagedPath = runtimeSlotShellPath(slot, '$1', `${RUNTIME_BINARY_BASENAME}.incoming`);
  return installScript(slot, `tar -xzf - -O ${RUNTIME_BINARY_BASENAME} > ${stagedPath}`);
}

/** Reports the installed runtime's version via the slot's `current` link. */
export function runtimeVersionScript(slot: RuntimeSlot): string {
  const currentBinary = runtimeSlotShellPath(
    slot,
    RUNTIME_CURRENT_LINK_NAME,
    RUNTIME_BINARY_BASENAME
  );
  return `exec ${currentBinary} --version`;
}

/**
 * What stays in a slot when its runtime is removed: the consent the machine gave, and the
 * record of what hubs did there (`audit.log` with its rotated files).
 */
const KEPT_SLOT_ENTRIES = [
  RUNTIME_CONFIG_FILE_NAME,
  RUNTIME_CONFIG_LOCK_FILE_NAME,
  RUNTIME_CREDENTIALS_FILE_NAME,
  RUNTIME_AUDIT_LOG_FILE_NAME,
  `${RUNTIME_AUDIT_LOG_FILE_NAME}.*`,
].join('|');

/** Runs `body` for every entry `$d` a removal deletes. */
function forEachRemovedSlotEntry(slot: RuntimeSlot, body: string): string {
  return (
    `for d in ${runtimeSlotShellPath(slot)}/*; do ` +
    '[ -e "$d" ] || [ -L "$d" ] || continue; ' +
    'base=$(basename "$d"); ' +
    `case "$base" in ${KEPT_SLOT_ENTRIES}) continue ;; esac; ` +
    `${body}; ` +
    'done'
  );
}

/**
 * Removes version directories and the `current` link from a slot, leaving
 * {@link KEPT_SLOT_ENTRIES}.
 *
 * The `-L` test is why `current` actually goes: glob order reaches the version
 * directories first (digits sort before letters), so by the time the loop sees
 * `current` it is already dangling, and `-e` alone would skip it — leaving a
 * slot that `doctor` reads as installed-but-broken rather than absent.
 */
export function runtimeRemoveSlotBytesScript(slot: RuntimeSlot): string {
  return `set -e; ${forEachRemovedSlotEntry(slot, 'rm -rf "$d"')}`;
}

/**
 * Reports the approximate byte size of what {@link runtimeRemoveSlotBytesScript} deletes.
 *
 * GNU `du -sb` is preferred; the `-sk` fallback must run when `-b` fails.
 * Piping `du | awk` alone cannot fall through — awk exits 0 on empty stdin —
 * so each attempt captures `du`'s status in a command substitution first.
 */
export function runtimeSlotBytesScript(slot: RuntimeSlot): string {
  return (
    `set --; ${forEachRemovedSlotEntry(slot, 'set -- "$@" "$d"')}; ` +
    '[ $# -gt 0 ] || { echo 0; exit 0; }; ' +
    `if out=$(du -sb "$@" 2>/dev/null); then echo "$out" | awk '{s+=$1} END {print s}'; ` +
    `elif out=$(du -sk "$@" 2>/dev/null); then echo "$out" | awk '{s+=$1} END {print s*1024}'; ` +
    `else echo 0; fi`
  );
}

/** What a machine's command printed and exited with, kept apart from the error's text. */
export interface RuntimePushRemoteOutput {
  readonly exitCode: number;
  /** The command's stderr, or its stdout when stderr was empty. */
  readonly output: string;
}

export interface RuntimePushErrorOptions {
  /**
   * The failed command's own output. Present only where the error came from a
   * command's result, so a client-facing line can classify the cause without
   * reading `message`, which embeds that same output.
   */
  readonly remote?: RuntimePushRemoteOutput;
}

/**
 * `message` is worded for the hub operator and embeds remote output, so it
 * belongs in the hub log. A line a client reads is built from `remote` instead.
 */
export class RuntimePushError extends Error {
  readonly remote?: RuntimePushRemoteOutput;

  constructor(message: string, options: RuntimePushErrorOptions = {}) {
    super(message);
    this.name = 'RuntimePushError';
    if (options.remote !== undefined) this.remote = options.remote;
  }
}

/** The failed result's own output, for {@link RuntimePushError} to carry. */
export function remoteOutputOf(result: RuntimeCommandResult): RuntimePushRemoteOutput {
  return { exitCode: result.exitCode, output: result.stderr.trim() || result.stdout.trim() };
}

export interface PushRuntimeBinaryParams {
  readonly runner: RuntimeCommandRunner;
  readonly slot: RuntimeSlot;
  readonly version: string;
  readonly bytes: Uint8Array;
  /** When true, pipe as a platform archive and extract; otherwise cat the raw binary. */
  readonly fromArchive?: boolean;
  readonly timeoutMs?: number;
  readonly onStdinProgress?: (bytesWritten: number) => void;
  readonly signal?: AbortSignal;
}

/**
 * Push verified bytes into a slot, confirm `--version`, and prune older
 * version directories. The caller is responsible for digest verification against
 * the release manifest before calling this.
 */
export async function pushRuntimeBinary(params: PushRuntimeBinaryParams): Promise<void> {
  if (params.signal?.aborted) {
    throw new RuntimePushError(`Runtime push into the ${params.slot} slot was cancelled.`);
  }

  const script = params.fromArchive
    ? runtimePushArchiveScript(params.slot)
    : runtimePushBinaryScript(params.slot);

  const result = await params.runner(script, {
    stdin: params.bytes,
    args: [params.version],
    timeoutMs: params.timeoutMs,
    onStdinProgress: params.onStdinProgress,
    signal: params.signal,
  });
  // Only the caller's own abort is a cancel; a killed command is described below.
  if (params.signal?.aborted) {
    throw new RuntimePushError(`Runtime push into the ${params.slot} slot was cancelled.`);
  }
  if (result.exitCode !== 0) {
    throw new RuntimePushError(
      `Could not place the runtime in the ${params.slot} slot: ${describeResult(result)}`,
      { remote: remoteOutputOf(result) }
    );
  }

  const check = await params.runner(runtimeVersionScript(params.slot), {
    timeoutMs: params.timeoutMs,
    signal: params.signal,
  });
  if (params.signal?.aborted) {
    throw new RuntimePushError(`Runtime push into the ${params.slot} slot was cancelled.`);
  }
  if (check.exitCode !== 0) {
    throw new RuntimePushError(
      `The runtime was placed in the ${params.slot} slot but does not run: ${describeResult(check)}`,
      { remote: remoteOutputOf(check) }
    );
  }
  if (check.stdout.trim() !== params.version) {
    throw new RuntimePushError(
      `The runtime in the ${params.slot} slot reports version ${check.stdout.trim()} rather than ${params.version}.`
    );
  }
}

/** Why a command did not succeed, in the operator's words: its output, its signal or its exit code. */
export function describeResult(result: RuntimeCommandResult): string {
  const detail = result.stderr.trim() || result.stdout.trim();
  if (result.signal) {
    const cause = `it was stopped by ${result.signal}`;
    return detail ? `${detail} (${cause})` : cause;
  }
  return detail || `the command exited with code ${result.exitCode}`;
}
