/**
 * What an upgrade request turns into for a given install origin: the hub does
 * it itself, hands the job to the package manager that owns the binary, or
 * refuses with the exact command that would do it. One table, used by the CLI,
 * the machine route and the update banner, so no surface invents its own.
 */

import type {
  InstallManager,
  UpdateChannel,
  UpgradeRefusalReason,
} from '@mangostudio/shared/updates';

import { versionChannel } from './install-origin';
import { stripLeadingV } from './version-compare';

export const RELEASES_BASE_URL = 'https://github.com/juliopolycarpo/mangostudio/releases';
export const IMAGE_REPOSITORY = 'ghcr.io/juliopolycarpo/mangostudio';
const INSTALL_SH_URL = `${RELEASES_BASE_URL}/latest/download/install.sh`;
const INSTALL_PS1_URL = `${RELEASES_BASE_URL}/latest/download/install.ps1`;

export interface UpgradeRequest {
  readonly channel: UpdateChannel;
  /**
   * The exact version being installed, when already resolved: a stable
   * `x.y.z` or a canary `<root>-canary.<sha7>`. Absent means "the channel's
   * latest", which every package manager spells with a dist-tag.
   */
  readonly version?: string;
  /** Canary only: a pinned source commit. */
  readonly sha?: string;
}

export type UpgradePlan =
  /** The hub downloads, verifies and runs the embedded install script. */
  | { readonly kind: 'self' }
  /** A package manager owns the binary; `argv` is what `--yes` runs. */
  | { readonly kind: 'delegate'; readonly command: string; readonly argv: readonly string[] }
  /** Nothing to run from here; `command` is what the user runs instead. */
  | {
      readonly kind: 'refused';
      readonly reason: UpgradeRefusalReason;
      readonly command: string;
      readonly message: string;
    };

/** The install script's one-liner: the exact version when one is asked for, else the channel's newest. */
function shellInstaller(platform: NodeJS.Platform, request: UpgradeRequest): string {
  const windows = platform === 'win32';
  let flags = '';
  if (request.version) flags = `${windows ? '-Version' : '--version'} ${request.version}`;
  else if (request.channel === 'canary') flags = windows ? '-Canary' : '--canary';

  if (windows) {
    return `& ([scriptblock]::Create((irm ${INSTALL_PS1_URL})))${flags && ` ${flags}`}`;
  }
  return `curl -fsSL ${INSTALL_SH_URL} | bash${flags && ` -s -- ${flags}`}`;
}

/** The install scripts take no commit, so a refusal that prints one says how to get from there to it. */
function commitNote(request: UpgradeRequest): string {
  if (!request.sha || request.version) return '';
  return ` It installs the newest canary; from that install, "mangostudio upgrade --canary ${request.sha}" installs the commit.`;
}

/** Every published version. A canary's root belongs to its commit, so only the registry can name it. */
function listVersionsCommand(manager: 'npm' | 'bun' | 'pnpm'): string {
  return manager === 'bun'
    ? 'bun info mangostudio versions'
    : `${manager} view mangostudio versions --json`;
}

/** The npm spec a request maps to: a dist-tag for "latest", else the exact version. */
function npmSpec(request: UpgradeRequest): string {
  if (request.version) return `mangostudio@${request.version}`;
  return request.channel === 'canary' ? 'mangostudio@canary' : 'mangostudio@latest';
}

function npmFamilyArgv(manager: 'npm' | 'bun' | 'pnpm', spec: string): readonly string[] {
  switch (manager) {
    case 'npm':
      return ['npm', 'install', '-g', spec];
    case 'bun':
      return ['bun', 'add', '-g', spec];
    case 'pnpm':
      return ['pnpm', 'add', '-g', spec];
  }
}

function delegate(argv: readonly string[]): UpgradePlan {
  return { kind: 'delegate', command: argv.join(' '), argv };
}

function refused(reason: UpgradeRefusalReason, command: string, message: string): UpgradePlan {
  return { kind: 'refused', reason, command, message };
}

/** Canary images stopped with the `canary-<sha7>` tags; npm is the channel that kept every build. */
function dockerCanaryRefusal(request: UpgradeRequest): UpgradePlan {
  const discontinued =
    'Docker images are published for tagged releases only, and the existing canary tags are old builds.';
  if (request.sha && !request.version) {
    return refused(
      'container',
      listVersionsCommand('npm'),
      `${discontinued} On a machine with npm, find the version that ends in ${request.sha.slice(0, 7)} in the published list and install it with "npm install -g mangostudio@<version>".`
    );
  }
  return refused(
    'container',
    npmFamilyArgv('npm', npmSpec(request)).join(' '),
    `${discontinued} Install the canary from npm outside the container, or download a pre-release archive from ${RELEASES_BASE_URL}.`
  );
}

/**
 * Decide how a request is carried out for this origin.
 * // Usage: planUpgrade('bun', { channel: 'stable' }, { platform: 'linux' })
 */
export function planUpgrade(
  manager: InstallManager,
  requested: UpgradeRequest,
  context: { readonly platform: NodeJS.Platform }
): UpgradePlan {
  // `--version` accepts a leading `v` and a canary version. No registry names a
  // version with the `v`, and where canaries go does not depend on the flag used.
  const version = requested.version && stripLeadingV(requested.version);
  const request: UpgradeRequest = { ...requested, version };
  const canary =
    request.channel === 'canary' || (version !== undefined && versionChannel(version) === 'canary');
  const installer = shellInstaller(context.platform, request);
  switch (manager) {
    case 'self-managed':
      return { kind: 'self' };
    case 'npm':
    case 'bun':
    case 'pnpm':
      // A canary is published as `<root>-canary.<sha7>`, and nothing here can
      // turn a bare sha into that version: the root belongs to the commit
      // being asked for, not to this build, so guessing it installs a
      // different commit under the name of the one requested. Refuse the way
      // the cargo branch already refuses a sha, instead of silently handing
      // back the rolling `@canary`.
      if (request.sha !== undefined && request.version === undefined) {
        return refused(
          'channel-unsupported',
          listVersionsCommand(manager),
          `${manager} installs a published version, not a commit. Find the version that ends in ${request.sha.slice(0, 7)} in the published list and pass it to "mangostudio upgrade --version".`
        );
      }
      return delegate(npmFamilyArgv(manager, npmSpec(request)));
    case 'homebrew':
      if (canary) {
        return refused(
          'channel-unsupported',
          installer,
          `Homebrew publishes stable releases only. Switch to the shell installer for canary.${commitNote(request)}`
        );
      }
      if (request.version !== undefined) {
        return refused(
          'channel-unsupported',
          installer,
          'Homebrew upgrades a formula to whatever its tap publishes and cannot be pointed at an exact version. Use the shell installer to pin one.'
        );
      }
      return delegate(['brew', 'upgrade', 'mangostudio']);
    case 'scoop':
      if (canary) {
        return refused(
          'channel-unsupported',
          installer,
          `Scoop publishes stable releases only. Switch to the PowerShell installer for canary.${commitNote(request)}`
        );
      }
      if (request.version !== undefined) {
        return refused(
          'channel-unsupported',
          installer,
          'Scoop updates to the manifest in its bucket and cannot be pointed at an exact version. Use the PowerShell installer to pin one.'
        );
      }
      return delegate(['scoop', 'update', 'mangostudio']);
    case 'cargo':
      // crates.io canaries are no longer published. The `<root>-canary` crate
      // that exists is a frozen pre-2026-09-16 release, so installing it would
      // hand back a stale launcher or fail to resolve.
      if (canary || request.sha) {
        return refused(
          'channel-unsupported',
          installer,
          `crates.io no longer publishes canary builds. Switch to the shell installer for canary.${commitNote(request)}`
        );
      }
      if (request.version !== undefined) {
        return delegate([
          'cargo',
          'install',
          'mangostudio',
          '--version',
          request.version,
          '--locked',
        ]);
      }
      return delegate(['cargo', 'install', 'mangostudio', '--locked']);
    case 'docker':
      if (canary) return dockerCanaryRefusal(request);
      return refused(
        'container',
        `docker pull ${IMAGE_REPOSITORY}:${version ?? 'latest'}`,
        'A container is replaced by pulling the image, not upgraded in place.'
      );
    case 'source':
      return refused(
        'source-checkout',
        'git pull && bun run build',
        'This is a source checkout; rebuild it instead of upgrading a binary.'
      );
    case 'unknown':
      return refused(
        'unknown-origin',
        installer,
        `Could not tell how this binary was installed. Reinstall with the install script, which records its origin.${commitNote(request)}`
      );
  }
}

/** The one-line command to print beside "update available". // Usage: upgradeCommandFor(plan) */
export function upgradeCommandFor(plan: UpgradePlan, channel: UpdateChannel): string {
  if (plan.kind === 'self')
    return channel === 'canary' ? 'mangostudio upgrade --canary' : 'mangostudio upgrade';
  return plan.command;
}
