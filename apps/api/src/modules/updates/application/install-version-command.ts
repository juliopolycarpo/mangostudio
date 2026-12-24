/** The command that installs one exact version on this machine, for a message to print. */

import { getVersion } from '../../../lib/config';
import { currentInstallOriginProbe } from '../../machine/application/hub-service';
import {
  detectInstallOrigin,
  type InstallOriginProbe,
  versionChannel,
} from '../domain/install-origin';
import { planUpgrade, upgradeCommandFor } from '../domain/upgrade-plan';

const CANARY_SOURCE_SHA = /-canary\.g?([0-9a-f]{7,40})$/i;

/**
 * Names the package manager's own command where one owns the binary. A manager that cannot pin
 * a version gets its plain upgrade command, which installs that version or a newer one.
 * @example installVersionCommand('1.9.0'); // 'mangostudio upgrade --version 1.9.0'
 */
export function installVersionCommand(
  version: string,
  probe: InstallOriginProbe = currentInstallOriginProbe()
): string {
  const { manager } = detectInstallOrigin(probe);
  const channel = versionChannel(version);
  const context = { platform: probe.platform, currentVersion: getVersion() };
  const pinned = planUpgrade(manager, { channel, version }, context);
  if (pinned.kind === 'self') {
    if (channel === 'stable') return `mangostudio upgrade --version ${version}`;
    const sha = CANARY_SOURCE_SHA.exec(version)?.[1];
    return `mangostudio upgrade --canary${sha ? ` ${sha}` : ''}`;
  }
  if (pinned.kind === 'refused' && pinned.reason === 'channel-unsupported') {
    return upgradeCommandFor(planUpgrade(manager, { channel }, context), channel);
  }
  return pinned.command;
}
