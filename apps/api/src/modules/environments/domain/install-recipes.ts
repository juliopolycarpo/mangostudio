import type {
  InstallAction,
  InstallPlatform,
  InstallProbeEvent,
  InstallRecipeId,
  InstallUninstallTarget,
  InstallUnrunnableReason,
  RecipeInput,
  RuntimeId,
  VersionManagerId,
} from '@mangostudio/shared/environments';
import { renderShellCommand, shellQuote } from '@mangostudio/shared/environments';
import type { LibraryTargetId } from '@mangostudio/shared/library';
import { INSTALL_SCRIPT_MAX_BYTES } from '@mangostudio/shared/runtime-contract';

import {
  assertRecipeInput,
  toFnmDefaultArgument,
  toFnmVersionArgument,
  toNvmDefaultArgument,
  toNvmVersionArgument,
} from './recipe-input';

const INSTALLER_MIN_BYTES = 256;
const DEFAULT_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * winget's HRESULT for "no applicable update found" (0x8A15002B), read as a
 * signed exit code. A package already at the version winget would install
 * exits with this instead of 0 — accepting it is what keeps a re-run of
 * `install`/`upgrade` idempotent instead of reporting an already-current tool
 * as a failed install.
 */
const WINGET_NO_APPLICABLE_UPGRADE = -1978335189;

/** Every win32 script installer runs with the same locked-down flags. */
const POWERSHELL_ARGV_PREFIX = [
  'powershell',
  '-NoProfile',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass',
] as const;

const POSIX_PLATFORMS = ['darwin', 'linux'] as const;
const ALL_PLATFORMS = ['darwin', 'linux', 'win32'] as const;

/**
 * A vendor script this recipe fetches and executes on one platform. `sha256`
 * is set only when the URL is immutable enough to pin ahead of time — a
 * tagged release, never a "latest" alias — and the downloader refuses a body
 * that does not match it.
 */
export interface DownloadedInstaller {
  readonly url: string;
  readonly interpreter: 'bash' | 'sh' | 'powershell';
  readonly minBytes: number;
  readonly maxBytes: number;
  readonly sha256?: string;
}

export interface InstallRecipeBuildContext {
  readonly nvmDir?: string;
  readonly platform: InstallPlatform;
  /**
   * Absolute path of each resolved requirement, keyed by runtime id. Every
   * recipe that invokes the tool it manages (`bun upgrade`, `fnm install`,
   * `claude update`, …) reads its own binary from here rather than a bare
   * name on PATH — a service-launched runtime's own PATH is exactly the
   * problem this sidesteps.
   */
  readonly binaryPaths: Partial<Record<RuntimeId, string>>;
}

/**
 * One status surface a finished recipe invalidates.
 *
 * A union rather than a single id because the three detection services do not
 * share an id type: `getVersionManagerStatus` takes a `VersionManagerId`,
 * `getAgentCliStatus` takes a `LibraryTargetId`, and neither is a `RuntimeId`.
 * Carrying the id beside its kind is what lets the post-install probe dispatch
 * without a cast.
 *
 * `kind` is the wire event's own `target` rather than a second copy of the same
 * three strings: a declared surface is published verbatim as an
 * `InstallProbeEvent.target`, so one the wire stops carrying must stop being
 * declarable here in the same change — `Extract` collapses it to `never` and
 * every recipe declaring it fails to compile.
 */
type ProbeTarget = InstallProbeEvent['target'];

export type InstallRecipeProbe =
  | { readonly kind: Extract<ProbeTarget, 'runtime'>; readonly runtimeId: RuntimeId }
  | {
      readonly kind: Extract<ProbeTarget, 'version-manager'>;
      readonly versionManagerId: VersionManagerId;
    }
  | { readonly kind: Extract<ProbeTarget, 'agent'>; readonly targetId: LibraryTargetId };

export interface InstallRecipe {
  readonly id: InstallRecipeId;
  readonly runtimeId: RuntimeId;
  readonly action: InstallAction;
  readonly inputKind: RecipeInput['kind'];
  readonly platforms: readonly InstallPlatform[];
  readonly requires: readonly RuntimeId[];
  readonly writes: readonly string[];
  readonly networkAccess: boolean;
  readonly timeoutMs: number;
  /** Exit codes besides 0 that still mean success (winget's "already current"). */
  readonly acceptedExitCodes?: readonly number[];
  /**
   * Which status surfaces this recipe's completion makes stale, so the
   * post-install probe is a fact the recipe declares rather than a branch in
   * the application layer that a ninth recipe would silently miss. Required and
   * non-empty: a recipe whose effect nothing re-probes is invisible until the
   * next lazy read.
   */
  readonly probe: readonly [InstallRecipeProbe, ...InstallRecipeProbe[]];
  readonly download?: Partial<Record<InstallPlatform, DownloadedInstaller>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly profileLines?: readonly string[];
  /**
   * Absent when no vendor-documented unattended shape exists for this action
   * — `unrunnableReason` is then required, and `copyCommand` is the whole
   * offer. For a recipe with a `download`, the result ends where the script's
   * path belongs: the target's runtime writes the script to its own disk and
   * adds that path as the last argument.
   */
  readonly argv?: (input: RecipeInput, context: InstallRecipeBuildContext) => readonly string[];
  readonly copyCommand: (input: RecipeInput, platform: InstallPlatform) => string;
  /**
   * The bare name a user types for this recipe's own runtime, when it differs
   * from the runtime id (`agy` for `antigravity`). The preview shows it in
   * place of the absolute path while that path is unresolved, so the display
   * argv never names a command that does not exist.
   */
  readonly binaryName?: string;
  /**
   * What an uninstall deletes on this machine, when that depends on the
   * detected installation. The preview carries it to the confirmation dialog,
   * and the argv builder reads the same resolution, so the dialog never names
   * a path the run will not touch.
   */
  readonly uninstallTarget?: (context: InstallRecipeBuildContext) => InstallUninstallTarget;
  readonly unrunnableReason?: InstallUnrunnableReason;
}

function requireBinaryPath(context: InstallRecipeBuildContext, id: RuntimeId): string {
  const path = context.binaryPaths[id];
  if (!path) {
    throw new Error(`Absolute path for "${id}" is required to run this recipe.`);
  }
  return path;
}

/**
 * A vendor's install script per platform: one POSIX body shared by darwin and
 * linux, and optionally a PowerShell one for win32. Every downloaded installer
 * is held to the same size bounds, so they are filled in here rather than
 * restated per vendor.
 * // Usage: vendorDownloads({ posix: 'https://bun.com/install', interpreter: 'bash', win32: 'https://bun.sh/install.ps1' })
 */
function vendorDownloads(descriptor: {
  readonly posix: string;
  readonly interpreter: 'bash' | 'sh';
  readonly win32?: string;
  readonly sha256?: string;
}): Partial<Record<InstallPlatform, DownloadedInstaller>> {
  const bounds = { minBytes: INSTALLER_MIN_BYTES, maxBytes: INSTALL_SCRIPT_MAX_BYTES } as const;
  const posix: DownloadedInstaller = {
    url: descriptor.posix,
    interpreter: descriptor.interpreter,
    ...bounds,
    ...(descriptor.sha256 !== undefined && { sha256: descriptor.sha256 }),
  };

  return {
    darwin: posix,
    linux: posix,
    ...(descriptor.win32 !== undefined && {
      win32: { url: descriptor.win32, interpreter: 'powershell', ...bounds },
    }),
  };
}

function downloadFor(
  downloads: Partial<Record<InstallPlatform, DownloadedInstaller>>,
  platform: InstallPlatform
): DownloadedInstaller {
  // A preview is built for every recipe against the host's actual platform,
  // even one this recipe does not support — `supported` already reports that
  // separately. Falling back to any declared entry keeps the preview's argv
  // non-empty instead of throwing mid-listing.
  const download = downloads[platform] ?? Object.values(downloads)[0];
  if (!download) {
    throw new Error('Recipe declares no downloaded installer for any platform.');
  }
  return download;
}

function downloadedScriptArgv(downloads: Partial<Record<InstallPlatform, DownloadedInstaller>>) {
  return (input: RecipeInput, context: InstallRecipeBuildContext): readonly string[] => {
    assertRecipeInput(input, 'none');
    const { interpreter } = downloadFor(downloads, context.platform);
    return interpreter === 'powershell' ? [...POWERSHELL_ARGV_PREFIX, '-File'] : [interpreter];
  };
}

function downloadedCopyCommand(url: string, interpreter: 'bash' | 'sh'): string {
  return `curl -fsSL ${shellQuote(url)} | ${interpreter}`;
}

/** A constant script with no user input at all — never interpolated, so a bare `bash -c` is safe. */
function posixShellArgv(script: string) {
  return (input: RecipeInput): readonly string[] => {
    assertRecipeInput(input, 'none');
    return ['bash', '-c', script];
  };
}

/** Same shape for win32: a constant script string, never built from user input. */
function powershellCommandArgv(script: string) {
  return (input: RecipeInput): readonly string[] => {
    assertRecipeInput(input, 'none');
    return [...POWERSHELL_ARGV_PREFIX, '-Command', script];
  };
}

/** Dispatches on the target platform: win32 gets its own builder, everything else the POSIX one. */
function platformArgv(
  posix: (input: RecipeInput, context: InstallRecipeBuildContext) => readonly string[],
  win32: (input: RecipeInput, context: InstallRecipeBuildContext) => readonly string[]
) {
  return (input: RecipeInput, context: InstallRecipeBuildContext): readonly string[] =>
    context.platform === 'win32' ? win32(input, context) : posix(input, context);
}

/** Renders a self-contained argv (no absolute paths) as the command a user would type themselves. */
function argvCopyCommand(
  argv: (input: RecipeInput, context: InstallRecipeBuildContext) => readonly string[]
) {
  return (input: RecipeInput, platform: InstallPlatform): string =>
    renderShellCommand(argv(input, { platform, binaryPaths: {} }));
}

/** The literal command a user would type in their own shell, never the host's resolved absolute path. */
function literalCommand(argv: readonly string[]): string {
  return renderShellCommand(argv);
}

const WINGET_FLAGS = [
  '--exact',
  '--silent',
  '--accept-package-agreements',
  '--accept-source-agreements',
  '--disable-interactivity',
] as const;

function wingetArgv(action: 'install' | 'upgrade', packageId: string) {
  return (_input: RecipeInput, context: InstallRecipeBuildContext): readonly string[] => [
    requireBinaryPath(context, 'winget'),
    action,
    '--id',
    packageId,
    ...WINGET_FLAGS,
  ];
}

function wingetCopyCommand(action: 'install' | 'upgrade', packageId: string): string {
  return literalCommand(['winget', action, '--id', packageId, ...WINGET_FLAGS]);
}

/**
 * A recipe that hands one package to winget. Every one of them is win32-only,
 * needs the network, requires winget itself, and must accept winget's
 * "already current" exit code — so those are stated here rather than per
 * recipe, where the next one could omit `acceptedExitCodes` and report an
 * already-current tool as a failed install.
 * // Usage: wingetRecipe({ id: 'git.install.windows', runtimeId: 'git', action: 'install', packageId: 'Git.Git', writes: ['%ProgramFiles%\\Git'], probe: [{ kind: 'runtime', runtimeId: 'git' }] })
 */
function wingetRecipe(descriptor: {
  readonly id: InstallRecipeId;
  readonly runtimeId: RuntimeId;
  readonly action: InstallAction;
  readonly packageId: string;
  readonly writes: readonly string[];
  readonly probe: readonly [InstallRecipeProbe, ...InstallRecipeProbe[]];
  /** Beyond winget itself — `winget.node.update` also needs the Node it upgrades. */
  readonly alsoRequires?: readonly RuntimeId[];
}): InstallRecipe {
  const packageAction = descriptor.action === 'update' ? 'upgrade' : 'install';
  return {
    id: descriptor.id,
    runtimeId: descriptor.runtimeId,
    action: descriptor.action,
    inputKind: 'none',
    platforms: ['win32'],
    requires: ['winget', ...(descriptor.alsoRequires ?? [])],
    writes: descriptor.writes,
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    acceptedExitCodes: [WINGET_NO_APPLICABLE_UPGRADE],
    probe: descriptor.probe,
    argv: wingetArgv(packageAction, descriptor.packageId),
    copyCommand: () => wingetCopyCommand(packageAction, descriptor.packageId),
  };
}

/**
 * A vendor CLI that updates itself in place: run by the absolute path the
 * probe resolved, but copied as a bare name, since that is what a user would
 * type. `commandName` is that typed name when it differs from the runtime id
 * (the Antigravity runtime's binary is `agy`).
 * // Usage: { id: 'bun.update', ...selfUpdateCommand('bun', 'upgrade') }
 * // Usage: { id: 'antigravity.update', ...selfUpdateCommand('antigravity', 'update', 'agy') }
 */
function selfUpdateCommand(
  id: RuntimeId,
  verb: string,
  commandName: string = id
): Pick<InstallRecipe, 'argv' | 'copyCommand' | 'binaryName'> {
  return {
    argv: (input, context) => {
      assertRecipeInput(input, 'none');
      return [requireBinaryPath(context, id), verb];
    },
    copyCommand: () => literalCommand([commandName, verb]),
    // Left off when it is the id itself, which is what the preview falls back
    // to anyway: an existing recipe's preview stays exactly as it was.
    ...(commandName !== id && { binaryName: commandName }),
  };
}

function nvmNodeArgv(
  operation: 'install' | 'set-default',
  input: RecipeInput,
  context: InstallRecipeBuildContext
): readonly string[] {
  const validated = assertRecipeInput(input, 'node-version');
  if (!context.nvmDir) {
    throw new Error('NVM directory is required.');
  }

  const argument =
    operation === 'install'
      ? toNvmVersionArgument(validated.version)
      : toNvmDefaultArgument(validated.version);
  const command =
    operation === 'install'
      ? '. "$NVM_DIR/nvm.sh" && nvm install "$1"'
      : '. "$NVM_DIR/nvm.sh" && nvm alias default "$1"';
  return ['bash', '-c', command, 'mangostudio-install', argument];
}

/**
 * Unlike nvm, fnm is a real binary rather than a shell function, so its
 * arguments are passed straight through argv — no `bash -c` shell source is
 * needed, and there is nothing here for a shell to expand in the first place.
 */
function fnmNodeArgv(
  operation: 'install' | 'set-default',
  input: RecipeInput,
  context: InstallRecipeBuildContext
): readonly string[] {
  const validated = assertRecipeInput(input, 'node-version');
  const fnmPath = requireBinaryPath(context, 'fnm');
  const argument =
    operation === 'install'
      ? toFnmVersionArgument(validated.version)
      : toFnmDefaultArgument(validated.version);
  // Never `fnm use`: that needs `fnm env` shell integration this recipe does
  // not have. `install` and `default` are the two subcommands that work from
  // a bare invocation.
  const subcommand = operation === 'install' ? 'install' : 'default';
  return [fnmPath, subcommand, argument];
}

const BUN_DOWNLOADS = vendorDownloads({
  posix: 'https://bun.com/install',
  interpreter: 'bash',
  win32: 'https://bun.sh/install.ps1',
});

const NVM_INSTALL_SCRIPT_URL = 'https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.7/install.sh';
// A tag URL is immutable, so this digest can be pinned; the downloader
// verifies the fetched body against it before anything runs.
const NVM_INSTALL_SCRIPT_SHA256 =
  '066ce4eaf4d78eaa6410433bc9ba58faaba646157cbbed6109153e6c24c5f8a5';
const NVM_DOWNLOADS = vendorDownloads({
  posix: NVM_INSTALL_SCRIPT_URL,
  interpreter: 'bash',
  sha256: NVM_INSTALL_SCRIPT_SHA256,
});
const NVM_PROFILE_LINES = [
  'export NVM_DIR="$HOME/.nvm"',
  '[ -s "$NVM_DIR/nvm.sh" ] && \\. "$NVM_DIR/nvm.sh" # This loads nvm',
  '[ -s "$NVM_DIR/bash_completion" ] && \\. "$NVM_DIR/bash_completion" # This loads nvm bash_completion',
];
function nvmScriptCopyCommand(input: RecipeInput, _platform: InstallPlatform): string {
  assertRecipeInput(input, 'none');
  return `curl -fsSL ${NVM_INSTALL_SCRIPT_URL} | PROFILE=/dev/null bash`;
}

const FNM_RELEASE_TAG = 'v1.39.0';
// fnm's installer lives in the repo at `.ci/install.sh`; fnm.vercel.app serves
// a moving copy, so the tagged raw URL is what makes the digest pinnable.
const FNM_INSTALL_SCRIPT_URL = `https://raw.githubusercontent.com/Schniz/fnm/${FNM_RELEASE_TAG}/.ci/install.sh`;
const FNM_INSTALL_SCRIPT_SHA256 =
  'a732195fcf0e69199a21043b9e987a0240d4b12488850c6b13abf2b3b517b522';
const FNM_DOWNLOADS = vendorDownloads({
  posix: FNM_INSTALL_SCRIPT_URL,
  interpreter: 'bash',
  sha256: FNM_INSTALL_SCRIPT_SHA256,
});

/**
 * Runs the verified installer with an explicit install dir, picked with the
 * same ladder the detector and fnm itself read (`fnm_root_candidates`): a
 * non-blank `FNM_DIR`, then the first folder that exists of fnm's default and
 * its two older ones, then the default. The
 * script's own default also honours `XDG_DATA_HOME`, which the detector never
 * reads, so leaving the choice to the script could install an fnm that the
 * next probe cannot find. `--force-install` stops the script from delegating
 * to Homebrew on macOS (it would land in a brew prefix, not in fnm's root);
 * it is a no-op on Linux. `--skip-shell` keeps the user's shell rc untouched,
 * and `--release` pins the binary to the same tag as the script.
 *
 * Constant script text: the installer path is the only value, passed as `$1`.
 */
const FNM_INSTALL_SHELL = [
  // eslint-disable-next-line no-template-curly-in-string -- bash `${var// /}` expansion for the target shell, not a JS placeholder
  'if [ -n "${FNM_DIR// /}" ]; then dir="$FNM_DIR"; else',
  '  dir="$HOME/.local/share/fnm"',
  '  for found in "$dir" "$HOME/.fnm" "$HOME/Library/Application Support/fnm"; do',
  '    if [ -d "$found" ]; then dir="$found"; break; fi',
  '  done',
  'fi',
  `exec bash "$1" --skip-shell --force-install --release ${FNM_RELEASE_TAG} --install-dir "$dir"`,
].join('\n');

function fnmInstallScriptArgv(input: RecipeInput) {
  assertRecipeInput(input, 'none');
  return ['bash', '-c', FNM_INSTALL_SHELL, 'mangostudio-install'];
}

function fnmScriptCopyCommand(input: RecipeInput, _platform: InstallPlatform): string {
  assertRecipeInput(input, 'none');
  return `curl -fsSL ${FNM_INSTALL_SCRIPT_URL} | bash -s -- --skip-shell --release ${FNM_RELEASE_TAG}`;
}

const CLAUDE_DOWNLOADS = vendorDownloads({
  posix: 'https://claude.ai/install.sh',
  interpreter: 'bash',
  win32: 'https://claude.ai/install.ps1',
});

const CODEX_DOWNLOADS = vendorDownloads({
  posix: 'https://chatgpt.com/codex/install.sh',
  interpreter: 'sh',
  win32: 'https://chatgpt.com/codex/install.ps1',
});

const CURSOR_DOWNLOADS = vendorDownloads({
  posix: 'https://cursor.com/install',
  interpreter: 'bash',
  win32: 'https://cursor.com/install?win32=true',
});

/** Where Cursor's install scripts put the CLI; `agent update` replaces the same files. */
const CURSOR_INSTALL_WRITES = [
  '$HOME/.local/bin/agent',
  '$HOME/.local/bin/cursor-agent',
  '$HOME/.local/share/cursor-agent',
  '%LOCALAPPDATA%\\cursor-agent',
  'HKCU\\Environment (user PATH)',
];

// Both URLs are the ones antigravity.google/docs/getting-started documents
// (CLI tab); the CMD installer there (`install.cmd`) is not used.
const ANTIGRAVITY_INSTALL_SH_URL = 'https://antigravity.google/cli/install.sh';
const ANTIGRAVITY_INSTALL_PS1_URL = 'https://antigravity.google/cli/install.ps1';
const ANTIGRAVITY_DOWNLOADS = vendorDownloads({
  posix: ANTIGRAVITY_INSTALL_SH_URL,
  interpreter: 'bash',
  win32: ANTIGRAVITY_INSTALL_PS1_URL,
});

/**
 * The Bun root a detected binary belongs to: the `.bun` directory holding
 * `bin/bun`, or `null` when the binary is anywhere else.
 *
 * `$BUN_INSTALL` is deliberately not expanded by the uninstall. It is a prefix,
 * not the Bun directory — detection joins `bin` onto it — so a machine that
 * points it at a shared location (`/usr/local`) would turn `rm -rf` into a
 * delete of that whole tree. Likewise a package-manager Bun
 * (`/opt/homebrew/bin/bun`) has a `bin/bun` but its parent is not Bun's to
 * remove. Only a directory literally named `.bun` is vouched for. Both
 * separators are read because the target platform, not the hub's, decides
 * which one the path uses.
 *
 * @example
 * bunRootOf('/home/me/.bun/bin/bun'); // '/home/me/.bun'
 * bunRootOf('C:\\Users\\me\\.bun\\bin\\bun.exe'); // 'C:\\Users\\me\\.bun'
 * bunRootOf('/usr/local/bin/bun'); // null
 */
export function bunRootOf(binaryPath: string): string | null {
  const root = /^(.+)[\\/]bin[\\/]bun(?:\.exe)?$/i.exec(binaryPath)?.[1];
  return root && /(?:^|[\\/])\.bun$/.test(root) ? root : null;
}

/** The Bun root the uninstall removes for a detected binary, and whether it will. */
export function bunUninstallTarget(context: InstallRecipeBuildContext): InstallUninstallTarget {
  const detectedPath = context.binaryPaths.bun ?? '';
  const root = bunRootOf(detectedPath);
  return { detectedPath, root, removable: root !== null };
}

/** A PowerShell single-quoted literal: nothing inside is expanded. */
function powershellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Removes the Bun root of the detected installation, and only a root named
 * `.bun` that proves itself one. When the detected binary is not under such a
 * root the script refuses at run time rather than throwing, so a card still
 * previews an installation it cannot uninstall.
 */
const BUN_UNINSTALL_ARGV = platformArgv(
  (input, context) => {
    assertRecipeInput(input, 'none');
    const { detectedPath: detected, root } = bunUninstallTarget(context);
    if (root === null) {
      return [
        'bash',
        '-c',
        `echo ${shellQuote(`refusing to remove the Bun at ${detected}: it is not inside a .bun directory`)} >&2; exit 1`,
      ];
    }
    return [
      'bash',
      '-c',
      [
        `root=${shellQuote(root)}`,
        '[ -x "$root/bin/bun" ] || { echo "refusing to remove $root: no bin/bun inside it" >&2; exit 1; }',
        'rm -rf -- "$root"',
      ].join('\n'),
    ];
  },
  (input, context) => {
    assertRecipeInput(input, 'none');
    const { detectedPath: detected, root } = bunUninstallTarget(context);
    if (root === null) {
      return [
        ...POWERSHELL_ARGV_PREFIX,
        '-Command',
        `Write-Error ${powershellQuote(`refusing to remove the Bun at ${detected}: it is not inside a .bun directory`)}; exit 1`,
      ];
    }
    return [
      ...POWERSHELL_ARGV_PREFIX,
      '-Command',
      [
        `$root = ${powershellQuote(root)}`,
        // `${root}` is delimited deliberately: PowerShell parses a bare `$root:`
        // as a drive-qualified variable and refuses to compile the script.
        'if (-not (Test-Path -LiteralPath "$root\\uninstall.ps1")) { ' +
          // eslint-disable-next-line no-template-curly-in-string -- literal PowerShell `${root}` delimiter for the target shell, not a JS placeholder
          'Write-Error "refusing to remove ${root}: no uninstall.ps1 inside it"; exit 1 }',
        '& "$root\\uninstall.ps1"',
      ].join('; '),
    ];
  }
);

const CLAUDE_UNINSTALL_ARGV = platformArgv(
  posixShellArgv('rm -f "$HOME/.local/bin/claude" && rm -rf "$HOME/.local/share/claude"'),
  powershellCommandArgv(
    'Remove-Item -Path "$env:USERPROFILE\\.local\\bin\\claude.exe" -Force; ' +
      'Remove-Item -Path "$env:USERPROFILE\\.local\\share\\claude" -Recurse -Force'
  )
);

export const INSTALL_RECIPES: readonly InstallRecipe[] = [
  {
    id: 'bun.install.official',
    runtimeId: 'bun',
    action: 'install',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: [],
    writes: ['$HOME/.bun', '$HOME/.bashrc or $HOME/.zshrc', '%USERPROFILE%\\.bun'],
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    probe: [{ kind: 'runtime', runtimeId: 'bun' }],
    download: BUN_DOWNLOADS,
    profileLines: ['export BUN_INSTALL="$HOME/.bun"', 'export PATH="$BUN_INSTALL/bin:$PATH"'],
    argv: downloadedScriptArgv(BUN_DOWNLOADS),
    copyCommand: (input, platform) => {
      assertRecipeInput(input, 'none');
      if (platform === 'win32') return 'powershell -c "irm bun.sh/install.ps1|iex"';
      return downloadedCopyCommand('https://bun.com/install', 'bash');
    },
  },
  {
    id: 'bun.update',
    runtimeId: 'bun',
    action: 'update',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: ['bun'],
    writes: ['$BUN_INSTALL/bin/bun'],
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    probe: [{ kind: 'runtime', runtimeId: 'bun' }],
    ...selfUpdateCommand('bun', 'upgrade'),
  },
  {
    id: 'bun.uninstall',
    runtimeId: 'bun',
    action: 'uninstall',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    // The detected binary names the root to remove; with no Bun there is
    // nothing to uninstall.
    requires: ['bun'],
    writes: ['$HOME/.bun', '%USERPROFILE%\\.bun'],
    networkAccess: false,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    probe: [{ kind: 'runtime', runtimeId: 'bun' }],
    argv: BUN_UNINSTALL_ARGV,
    uninstallTarget: bunUninstallTarget,
    // What a user types for the default root; the run itself removes the root
    // of the detected installation, which a copy has no machine to resolve.
    copyCommand: (_input, platform) =>
      platform === 'win32' ? '& "$env:USERPROFILE\\.bun\\uninstall.ps1"' : 'rm -rf ~/.bun',
  },
  {
    id: 'nvm.install',
    runtimeId: 'nvm',
    action: 'install',
    inputKind: 'none',
    platforms: POSIX_PLATFORMS,
    requires: [],
    writes: ['$NVM_DIR'],
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    probe: [{ kind: 'version-manager', versionManagerId: 'nvm' }],
    download: NVM_DOWNLOADS,
    env: { PROFILE: '/dev/null' },
    profileLines: NVM_PROFILE_LINES,
    argv: downloadedScriptArgv(NVM_DOWNLOADS),
    copyCommand: nvmScriptCopyCommand,
  },
  {
    id: 'nvm.update',
    runtimeId: 'nvm',
    action: 'update',
    inputKind: 'none',
    platforms: POSIX_PLATFORMS,
    // nvm has no separate updater: re-running the tagged install script is
    // the vendor-documented way to move `nvm.sh` itself to a newer release.
    requires: ['nvm'],
    writes: ['$NVM_DIR'],
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    probe: [{ kind: 'version-manager', versionManagerId: 'nvm' }],
    download: NVM_DOWNLOADS,
    env: { PROFILE: '/dev/null' },
    profileLines: NVM_PROFILE_LINES,
    argv: downloadedScriptArgv(NVM_DOWNLOADS),
    copyCommand: nvmScriptCopyCommand,
  },
  {
    id: 'nvm.node.install',
    runtimeId: 'node',
    action: 'use-version',
    inputKind: 'node-version',
    platforms: POSIX_PLATFORMS,
    requires: ['nvm'],
    writes: ['$NVM_DIR/versions/node'],
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    // Both surfaces move: a new managed version is a node the machine can
    // now run and a version nvm now lists.
    probe: [
      { kind: 'runtime', runtimeId: 'node' },
      { kind: 'version-manager', versionManagerId: 'nvm' },
    ],
    argv: (input, context) => nvmNodeArgv('install', input, context),
    copyCommand: (input) => {
      const validated = assertRecipeInput(input, 'node-version');
      return `nvm install ${shellQuote(toNvmVersionArgument(validated.version))}`;
    },
  },
  {
    id: 'nvm.node.set-default',
    runtimeId: 'node',
    action: 'set-default',
    inputKind: 'node-version',
    platforms: POSIX_PLATFORMS,
    requires: ['nvm'],
    writes: ['$NVM_DIR/alias/default'],
    networkAccess: false,
    timeoutMs: 30_000,
    probe: [
      { kind: 'runtime', runtimeId: 'node' },
      { kind: 'version-manager', versionManagerId: 'nvm' },
    ],
    argv: (input, context) => nvmNodeArgv('set-default', input, context),
    copyCommand: (input) => {
      const validated = assertRecipeInput(input, 'node-version');
      return `nvm alias default ${shellQuote(toNvmDefaultArgument(validated.version))}`;
    },
  },
  // winget's fnm manifest ships zip+portable: without Developer Mode there
  // is no stable symlink for it, which is why the node recipes below call
  // fnm by the absolute path the probe resolved rather than by name.
  {
    // The POSIX counterpart of the winget `fnm.install` below: the two never
    // share a platform, so a runtime still has one unattended install each.
    id: 'fnm.install.official',
    runtimeId: 'fnm',
    action: 'install',
    inputKind: 'none',
    platforms: POSIX_PLATFORMS,
    requires: [],
    writes: [
      '$FNM_DIR',
      '$HOME/.local/share/fnm',
      '$HOME/Library/Application Support/fnm',
      '$HOME/.fnm',
    ],
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    probe: [
      { kind: 'runtime', runtimeId: 'fnm' },
      { kind: 'version-manager', versionManagerId: 'fnm' },
    ],
    download: FNM_DOWNLOADS,
    argv: fnmInstallScriptArgv,
    copyCommand: fnmScriptCopyCommand,
  },
  wingetRecipe({
    id: 'fnm.install',
    runtimeId: 'fnm',
    action: 'install',
    packageId: 'Schniz.fnm',
    writes: [
      '%LOCALAPPDATA%\\Microsoft\\WinGet\\Packages\\Schniz.fnm*',
      '%LOCALAPPDATA%\\Microsoft\\WinGet\\Links',
    ],
    probe: [{ kind: 'runtime', runtimeId: 'fnm' }],
  }),
  {
    id: 'fnm.node.install',
    runtimeId: 'node',
    action: 'use-version',
    inputKind: 'node-version',
    platforms: ALL_PLATFORMS,
    requires: ['fnm'],
    writes: ['<FNM_DIR>/node-versions'],
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    // `fnm install --lts` also writes the `lts-latest` alias that
    // `fnm.node.set-default` relies on. Both surfaces move: a new managed
    // version is a node the machine can now run and a version fnm now lists.
    probe: [
      { kind: 'runtime', runtimeId: 'node' },
      { kind: 'version-manager', versionManagerId: 'fnm' },
    ],
    argv: (input, context) => fnmNodeArgv('install', input, context),
    copyCommand: (input) => {
      const validated = assertRecipeInput(input, 'node-version');
      return literalCommand(['fnm', 'install', toFnmVersionArgument(validated.version)]);
    },
  },
  {
    id: 'fnm.node.set-default',
    runtimeId: 'node',
    action: 'set-default',
    inputKind: 'node-version',
    platforms: ALL_PLATFORMS,
    requires: ['fnm'],
    writes: ['<FNM_DIR>/aliases/default'],
    networkAccess: false,
    timeoutMs: 30_000,
    probe: [
      { kind: 'runtime', runtimeId: 'node' },
      { kind: 'version-manager', versionManagerId: 'fnm' },
    ],
    argv: (input, context) => fnmNodeArgv('set-default', input, context),
    copyCommand: (input) => {
      const validated = assertRecipeInput(input, 'node-version');
      return literalCommand(['fnm', 'default', toFnmDefaultArgument(validated.version)]);
    },
  },
  // The per-machine MSI declares `elevatesSelf`, so a UAC prompt shows
  // regardless of `--silent`; over an existing nodejs.org MSI winget takes
  // its "found existing package, trying to upgrade" path instead of failing.
  wingetRecipe({
    id: 'winget.node.install',
    runtimeId: 'node',
    action: 'install',
    packageId: 'OpenJS.NodeJS.LTS',
    writes: ['%ProgramFiles%\\nodejs'],
    probe: [{ kind: 'runtime', runtimeId: 'node' }],
  }),
  // The `.LTS` package tracks the current LTS line, so this crosses majors
  // rather than only patching within one.
  wingetRecipe({
    id: 'winget.node.update',
    runtimeId: 'node',
    action: 'update',
    packageId: 'OpenJS.NodeJS.LTS',
    writes: ['%ProgramFiles%\\nodejs'],
    probe: [{ kind: 'runtime', runtimeId: 'node' }],
    alsoRequires: ['node'],
  }),
  // The Inno Setup installer self-elevates for an admin account.
  wingetRecipe({
    id: 'git.install.windows',
    runtimeId: 'git',
    action: 'install',
    packageId: 'Git.Git',
    writes: ['%ProgramFiles%\\Git'],
    probe: [{ kind: 'runtime', runtimeId: 'git' }],
  }),
  {
    id: 'claude.install',
    runtimeId: 'claude',
    action: 'install',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: [],
    writes: ['$HOME/.local/bin/claude', '$HOME/.claude', '%USERPROFILE%\\.local\\bin\\claude.exe'],
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    probe: [{ kind: 'agent', targetId: 'claude' }],
    download: CLAUDE_DOWNLOADS,
    argv: downloadedScriptArgv(CLAUDE_DOWNLOADS),
    copyCommand: (input, platform) => {
      assertRecipeInput(input, 'none');
      if (platform === 'win32') return 'irm https://claude.ai/install.ps1 | iex';
      return downloadedCopyCommand('https://claude.ai/install.sh', 'bash');
    },
  },
  {
    id: 'claude.update',
    runtimeId: 'claude',
    action: 'update',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: ['claude'],
    writes: ['$HOME/.local/bin/claude', '%USERPROFILE%\\.local\\bin\\claude.exe'],
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    probe: [{ kind: 'agent', targetId: 'claude' }],
    ...selfUpdateCommand('claude', 'update'),
  },
  {
    id: 'claude.uninstall',
    runtimeId: 'claude',
    action: 'uninstall',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: [],
    // Deliberately leaves `~/.claude` (settings, credentials) untouched — this
    // removes the binary, not the user's configuration. The versioned install
    // under `share` is named as well as the entry point: the argv deletes it
    // recursively, the confirm dialog discloses this list verbatim, and the
    // card reads it to decide whether the effective installation is one this
    // recipe owns — which for a vendor symlink resolves under `share`.
    writes: [
      '$HOME/.local/bin/claude',
      '$HOME/.local/share/claude',
      '%USERPROFILE%\\.local\\bin\\claude.exe',
      '%USERPROFILE%\\.local\\share\\claude',
    ],
    networkAccess: false,
    timeoutMs: 30_000,
    probe: [{ kind: 'agent', targetId: 'claude' }],
    argv: CLAUDE_UNINSTALL_ARGV,
    copyCommand: argvCopyCommand(CLAUDE_UNINSTALL_ARGV),
  },
  {
    id: 'codex.install',
    runtimeId: 'codex',
    action: 'install',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: [],
    writes: ['$HOME/.local/bin/codex', '$HOME/.codex', '%LOCALAPPDATA%\\Programs\\OpenAI\\Codex'],
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    // The script ends by asking whether to start Codex, on the terminal the hub was started
    // from; nobody answers there, and the install would run into its time limit.
    env: { CODEX_NON_INTERACTIVE: '1' },
    probe: [{ kind: 'agent', targetId: 'codex' }],
    download: CODEX_DOWNLOADS,
    argv: downloadedScriptArgv(CODEX_DOWNLOADS),
    copyCommand: (input, platform) => {
      assertRecipeInput(input, 'none');
      if (platform === 'win32') {
        return 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"';
      }
      return downloadedCopyCommand('https://chatgpt.com/codex/install.sh', 'sh');
    },
  },
  {
    id: 'codex.update',
    runtimeId: 'codex',
    action: 'update',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: ['codex'],
    writes: ['$HOME/.local/bin/codex', '%LOCALAPPDATA%\\Programs\\OpenAI\\Codex'],
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    // The standalone installer's `update` re-runs the vendor install script;
    // this is what makes that unattended instead of prompting.
    env: { CODEX_NON_INTERACTIVE: '1' },
    probe: [{ kind: 'agent', targetId: 'codex' }],
    ...selfUpdateCommand('codex', 'update'),
  },
  {
    id: 'codex.uninstall',
    runtimeId: 'codex',
    action: 'uninstall',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: [],
    // Not the rest of `~/.codex`, which holds the user's settings and sign-in.
    writes: [
      '$HOME/.local/bin/codex',
      '$HOME/.local/bin/codex-code-mode-host',
      '$HOME/.codex/packages/standalone',
      '%LOCALAPPDATA%\\Programs\\OpenAI\\Codex',
      '%USERPROFILE%\\.codex\\packages\\standalone',
    ],
    networkAccess: false,
    timeoutMs: 30_000,
    probe: [{ kind: 'agent', targetId: 'codex' }],
    // No vendor-documented unattended uninstall exists — offered as a
    // copyable command only.
    unrunnableReason: 'vendor-undocumented',
    copyCommand: (input, platform) => {
      assertRecipeInput(input, 'none');
      if (platform === 'win32') {
        return (
          'Remove-Item "$env:LOCALAPPDATA\\Programs\\OpenAI\\Codex" -Recurse -Force; ' +
          'Remove-Item "$env:USERPROFILE\\.codex\\packages\\standalone" -Recurse -Force'
        );
      }
      return 'rm -f ~/.local/bin/codex ~/.local/bin/codex-code-mode-host && rm -rf ~/.codex/packages/standalone';
    },
  },
  {
    id: 'cursor.install',
    runtimeId: 'cursor',
    action: 'install',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: [],
    writes: CURSOR_INSTALL_WRITES,
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    probe: [{ kind: 'agent', targetId: 'cursor' }],
    download: CURSOR_DOWNLOADS,
    argv: downloadedScriptArgv(CURSOR_DOWNLOADS),
    copyCommand: (input, platform) => {
      assertRecipeInput(input, 'none');
      if (platform === 'win32') return "irm 'https://cursor.com/install?win32=true' | iex";
      return downloadedCopyCommand('https://cursor.com/install', 'bash');
    },
  },
  {
    id: 'cursor.update',
    runtimeId: 'cursor',
    action: 'update',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: ['cursor'],
    writes: CURSOR_INSTALL_WRITES,
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    probe: [{ kind: 'agent', targetId: 'cursor' }],
    ...selfUpdateCommand('cursor', 'update', 'agent'),
  },
  {
    id: 'cursor.uninstall',
    runtimeId: 'cursor',
    action: 'uninstall',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: [],
    // The program only. `~/.cursor` holds the user's settings, skills and
    // agents. The `cursor-agent` folder around `versions` is also where Cursor
    // workers keep their logs and artifacts by default, and its Windows
    // installer says never to delete it.
    writes: [
      '$HOME/.local/bin/agent',
      '$HOME/.local/bin/cursor-agent',
      '$HOME/.local/share/cursor-agent/versions',
      '%LOCALAPPDATA%\\cursor-agent\\agent.*',
      '%LOCALAPPDATA%\\cursor-agent\\cursor-agent.*',
      '%LOCALAPPDATA%\\cursor-agent\\versions',
    ],
    networkAccess: false,
    timeoutMs: 30_000,
    probe: [{ kind: 'agent', targetId: 'cursor' }],
    // No vendor-documented unattended uninstall exists — offered as a
    // copyable command only.
    unrunnableReason: 'vendor-undocumented',
    copyCommand: (input, platform) => {
      assertRecipeInput(input, 'none');
      if (platform === 'win32') {
        return (
          'Get-ChildItem "$env:LOCALAPPDATA\\cursor-agent\\*" -File -Include agent.*, cursor-agent.* | Remove-Item -Force; ' +
          'Remove-Item "$env:LOCALAPPDATA\\cursor-agent\\versions" -Recurse -Force'
        );
      }
      // Other CLIs install an `agent` too, so only links into Cursor's own
      // folder are deleted.
      return (
        "find ~/.local/bin -maxdepth 1 \\( -name agent -o -name cursor-agent \\) -lname '*/cursor-agent/versions/*' -delete; " +
        'rm -rf ~/.local/share/cursor-agent/versions'
      );
    },
  },
  {
    id: 'antigravity.install',
    runtimeId: 'antigravity',
    action: 'install',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: [],
    // The scripts end by running `agy install`, which appends the PATH block
    // to `.bashrc` and `.profile` (observed with SHELL=/bin/bash; the zsh file
    // is unverified, so none is declared) and edits the Windows user PATH. The
    // recipe keeps that step, without `--skip-path`, so `agy` reaches the
    // user's terminal PATH as the vendor intends.
    writes: [
      '$HOME/.local/bin/agy',
      '$HOME/.bashrc',
      '$HOME/.profile',
      '%LOCALAPPDATA%\\agy\\bin',
      'HKCU\\Environment (user PATH)',
    ],
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    probe: [{ kind: 'agent', targetId: 'antigravity' }],
    download: ANTIGRAVITY_DOWNLOADS,
    argv: downloadedScriptArgv(ANTIGRAVITY_DOWNLOADS),
    copyCommand: (input, platform) => {
      assertRecipeInput(input, 'none');
      if (platform === 'win32') return `irm ${ANTIGRAVITY_INSTALL_PS1_URL} | iex`;
      return `curl -fsSL ${ANTIGRAVITY_INSTALL_SH_URL} | bash`;
    },
  },
  {
    id: 'antigravity.update',
    runtimeId: 'antigravity',
    action: 'update',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: ['antigravity'],
    writes: ['$HOME/.local/bin/agy', '%LOCALAPPDATA%\\agy\\bin'],
    networkAccess: true,
    timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    probe: [{ kind: 'agent', targetId: 'antigravity' }],
    // `agy update` is in the CLI reference's subcommand table ("Update
    // Antigravity CLI to the latest version"). It runs by the probed absolute
    // path and is copied as the bare `agy` a user would type.
    ...selfUpdateCommand('antigravity', 'update', 'agy'),
  },
  {
    id: 'antigravity.uninstall',
    runtimeId: 'antigravity',
    action: 'uninstall',
    inputKind: 'none',
    platforms: ALL_PLATFORMS,
    requires: [],
    // The binary only. `~/.gemini` (settings, credentials) is shared with the
    // Gemini CLI and stays untouched.
    writes: ['$HOME/.local/bin/agy', '%LOCALAPPDATA%\\agy\\bin'],
    networkAccess: false,
    timeoutMs: 30_000,
    probe: [{ kind: 'agent', targetId: 'antigravity' }],
    // No vendor-documented uninstall exists — offered as a copyable command only.
    unrunnableReason: 'vendor-undocumented',
    copyCommand: (input, platform) => {
      assertRecipeInput(input, 'none');
      if (platform === 'win32') return 'Remove-Item "$env:LOCALAPPDATA\\agy\\bin" -Recurse -Force';
      return 'rm -f ~/.local/bin/agy';
    },
  },
];

const INSTALL_RECIPES_BY_ID = new Map(
  INSTALL_RECIPES.map((recipe) => [recipe.id, recipe] as const)
);

export function getInstallRecipe(id: InstallRecipeId): InstallRecipe {
  const recipe = INSTALL_RECIPES_BY_ID.get(id);
  if (!recipe) throw new Error(`Missing install recipe "${id}".`);
  return recipe;
}

/** A write entry spelled the Windows way: `%VAR%` expansion, or a backslash separator. */
const WIN32_WRITE_SHAPE = /^%[^%]+%|\\/;
/** A write entry spelled the POSIX way: `$VAR` expansion, `~`, or an absolute path. */
const POSIX_WRITE_SHAPE = /^[$~/]/;

/**
 * The paths a recipe declares it writes, narrowed to the ones that mean
 * anything on `platform`.
 *
 * A cross-platform recipe declares both spellings in one flat list
 * (`$HOME/.local/bin/claude` *and* `%USERPROFILE%\.local\bin\claude.exe`), and
 * every consumer reads that list as a fact about the machine in front of the
 * user: the uninstall confirmation names them as what it is about to delete,
 * and the card matches an installation's path against them to decide whether
 * the recipe owns it. Showing a Windows path in a Linux "this will remove"
 * dialog is wrong in the one place being precise matters most.
 *
 * An entry in neither spelling (`<FNM_DIR>/node-versions`) is a placeholder
 * that reads the same everywhere and is kept on every platform.
 *
 * // Usage: writesForPlatform(recipe.writes, 'linux') // ['$HOME/.local/bin/claude', …]
 */
export function writesForPlatform(
  writes: readonly string[],
  platform: InstallPlatform
): readonly string[] {
  const narrowed = writes.filter((write) =>
    platform === 'win32' ? !POSIX_WRITE_SHAPE.test(write) : !WIN32_WRITE_SHAPE.test(write)
  );
  // A recipe whose every entry reads as the other platform's is malformed
  // rather than silent: disclosing nothing would understate what runs.
  return narrowed.length > 0 ? narrowed : writes;
}

export function hasInstallRecipeForRuntime(
  runtimeId: RuntimeId,
  platform: string = process.platform
): boolean {
  return INSTALL_RECIPES.some(
    (recipe) =>
      recipe.runtimeId === runtimeId && recipe.platforms.includes(platform as InstallPlatform)
  );
}
