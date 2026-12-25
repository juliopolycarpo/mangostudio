import { messages as core } from './en';
import { messages as environments } from './en-environments';
import { messages as git } from './en-git';
import { messages as github } from './en-github';
import { messages as library } from './en-library';
import { messages as onboarding } from './en-onboarding';
import { messages as settings } from './en-settings';
import type { Messages } from './types';

/**
 * The complete English dictionary, every feature key included. The frontend
 * never imports this value (it would put the feature keys back in the entry
 * chunk); it exists for tests and tooling that read every key.
 */
export const en: Messages = {
  ...core,
  ...settings,
  ...onboarding,
  // A feature namespace is split across `en.ts` and `en-<namespace>.ts`: join its halves.
  environments: {
    ...core.environments,
    ...environments.environments,
    // `entities` is split one level down: join its halves too.
    entities: { ...core.environments.entities, ...environments.environments.entities },
  },
  git: { ...core.git, ...git.git },
  github: { ...core.github, ...github.github },
  library: {
    ...core.library,
    ...library.library,
    cellStateShort: { ...core.library.cellStateShort, ...library.library.cellStateShort },
  },
};
export { messages as ptBR } from './pt-BR';
export type {
  CoreMessages,
  FeatureMessages,
  FeatureNamespace,
  Locale,
  LoadedMessages,
  Messages,
} from './types';
