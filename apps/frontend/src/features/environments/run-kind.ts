import type { InstallAction, RuntimeLifecycleAction } from '@mangostudio/shared/environments';
import type { Messages } from '@mangostudio/shared/i18n';

/** What a run on a machine does, in the words the console has for it. */
export type RunKind = keyof Messages['environments']['install']['runStatus'];

type RunAction = InstallAction | Exclude<RuntimeLifecycleAction, 'setup'>;

const RUN_KINDS: Record<RunAction, RunKind> = {
  install: 'install',
  reinstall: 'install',
  update: 'update',
  upgrade: 'update',
  uninstall: 'uninstall',
  'use-version': 'version',
  'set-default': 'version',
  download: 'download',
};

/**
 * The wording of a run started by `action`, so a removal never reads as an install.
 *
 * @example runKindOf(recipe.action)
 */
export function runKindOf(action: RunAction): RunKind {
  return RUN_KINDS[action];
}
