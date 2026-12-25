import type {
  EnvironmentTransportKind,
  RuntimeRemoval,
  SshEnvironmentConfig,
} from '@mangostudio/shared/environments';

import { environmentConfigFor, isEnvironmentConfigValid } from './environment-config';

/** What the decision needs of an environment. */
export interface RuntimeUser {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly transportKind: EnvironmentTransportKind;
  readonly config: unknown;
}

/**
 * Whether the hub may delete the runtime it placed on the machine of `environment`. One
 * machine has one managed runtime, so it stays while another environment starts it, and an
 * environment with a runtime path of its own does not use it at all. Undefined for a kind the
 * hub places no runtime for.
 *
 * `sameKind` holds the environments of every account: the runtime is the machine's, not the
 * account's.
 *
 * @example runtimeRemovalFor(record, await repository.listOfKind(record.transportKind));
 */
export function runtimeRemovalFor(
  environment: RuntimeUser,
  sameKind: readonly RuntimeUser[]
): RuntimeRemoval | undefined {
  if (environment.transportKind !== 'ssh' && environment.transportKind !== 'wsl') return undefined;
  if (environment.transportKind === 'ssh') {
    const runtimePath = environmentConfigFor('ssh', environment.config).remoteRuntimePath?.trim();
    if (runtimePath) return { allowed: false, reason: 'custom-path', runtimePath };
  }

  const sharing = sameKind.filter(
    (other) =>
      !(other.userId === environment.userId && other.id === environment.id) &&
      startsSameRuntime(environment, other)
  );
  if (sharing.length === 0) return { allowed: true };
  return {
    allowed: false,
    reason: 'shared',
    // What another account calls its machine is not this person's to read.
    environments: sharing
      .filter(({ userId }) => userId === environment.userId)
      .map(({ name }) => name),
    otherAccounts: sharing.some(({ userId }) => userId !== environment.userId),
  };
}

function startsSameRuntime(environment: RuntimeUser, other: RuntimeUser): boolean {
  if (other.transportKind !== environment.transportKind) return false;
  if (!isEnvironmentConfigValid(other.transportKind, other.config)) return false;
  if (environment.transportKind === 'wsl') {
    const [own, theirs] = [environment, other].map(({ config }) =>
      environmentConfigFor('wsl', config).distro.toLowerCase()
    );
    return own === theirs;
  }
  const theirs = environmentConfigFor('ssh', other.config);
  return (
    !theirs.remoteRuntimePath?.trim() &&
    mayBeSameLogin(environmentConfigFor('ssh', environment.config), theirs)
  );
}

/**
 * Whether two SSH targets can be one account on one machine. A user or port that is left out
 * comes from the SSH configuration, which the hub does not read, so it may equal any other.
 * Two different names of one machine cannot be recognized.
 */
function mayBeSameLogin(a: SshEnvironmentConfig, b: SshEnvironmentConfig): boolean {
  const matches = <T>(left: T | undefined, right: T | undefined) =>
    left === undefined || right === undefined || left === right;
  return (
    a.host.toLowerCase() === b.host.toLowerCase() &&
    matches(a.user, b.user) &&
    matches(a.port, b.port)
  );
}
