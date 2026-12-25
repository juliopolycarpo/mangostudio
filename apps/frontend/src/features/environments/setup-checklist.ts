/**
 * The Overview's "Setup" checklist: what a new machine needs before agents can
 * run on it, and the remedy that clears each row.
 *
 * Deliberately free of React, same reason format.ts is: every row's status is
 * a pure function of data the Toolchains, Agents, and This machine tabs
 * already fetch, so the rule is asserted directly rather than through a
 * render. No new endpoint backs this — it is a read of state those tabs
 * already own.
 */

import type {
  AgentCliStatus,
  InstallRecipePreview,
  RuntimeId,
  RuntimeStatus,
} from '@mangostudio/shared/environments';
import type { LoadedMessages } from '@mangostudio/shared/i18n';
import type { MachineStatus } from '@mangostudio/shared/machine';

import { formatMessage } from '@/lib/i18n-format';

import {
  effectiveInstallation,
  nodeInstallFollowUp,
  nodeInstallStep,
  nodeUpdateAffordance,
} from './format';
import type { InstallChainStep } from './install-chain';
import { displayName } from './tool-display-name';

/**
 * `unknown` is a check still running or one that failed. It carries no remedy:
 * offering to install a tool nobody managed to look for would be a guess.
 */
export type SetupRowStatus = 'done' | 'todo' | 'optional' | 'unknown';
type SetupRowId = 'git' | 'node' | 'bun' | 'agent' | 'hub-service';

/** A route this checklist links out to; every value is an existing tab. */
type SetupLinkTarget = '/environments/agents' | '/environments/machine' | '/environments/runtimes';

type SetupRemedy =
  | {
      readonly kind: 'install';
      readonly step: InstallChainStep;
      readonly followUp?: readonly InstallChainStep[];
      readonly label: string;
    }
  | { readonly kind: 'link'; readonly to: SetupLinkTarget; readonly label: string }
  | { readonly kind: 'copy'; readonly label: string; readonly value: string }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'none' };

export interface SetupRow {
  readonly id: SetupRowId;
  readonly status: SetupRowStatus;
  readonly label: string;
  readonly explanation: string;
  readonly remedy: SetupRemedy;
}

const OUTDATED_NODE_CODES = new Set(['outdated-lts', 'version-below-minimum']);

/**
 * Whether the Node that runs is flagged stale. Findings are per-status, not
 * per-installation: an old Node that is not on PATH also emits these codes, but
 * with `severity: 'info'` — detail a card still lists, and a reason to fail
 * the row only when it is about the one processes get.
 */
function isNodeOutdated(status: RuntimeStatus | undefined): boolean {
  if (!status) return false;
  const runs = effectiveInstallation(status).installation?.rawPath;
  return status.findings.some(
    (finding) =>
      OUTDATED_NODE_CODES.has(finding.code) &&
      (finding.severity !== 'info' || (runs !== undefined && finding.params?.path === runs))
  );
}

function gitRemedy(
  t: LoadedMessages<'environments'>,
  recipes: readonly InstallRecipePreview[],
  platform: string
): SetupRemedy {
  if (platform === 'win32') {
    const recipe = recipes.find((candidate) => candidate.id === 'git.install.windows');
    if (!recipe) return { kind: 'none' };
    return {
      kind: 'install',
      step: { recipe, input: { kind: 'none' } },
      label: formatMessage(t.environments.runtimes.install, { runtime: displayName(t, 'git') }),
    };
  }
  if (platform === 'darwin') {
    return {
      kind: 'copy',
      label: t.environments.overview.setup.gitDarwinRemedy,
      value: 'xcode-select --install',
    };
  }
  return { kind: 'text', text: t.environments.overview.setup.gitLinuxRemedy };
}

/**
 * One runtime's row inputs: the probed status, and whether this machine has
 * an effective installation of it. Every row asks the same two questions, and
 * "installed" means the same thing in all of them.
 */
function effectiveRuntime(
  runtimes: readonly RuntimeStatus[],
  id: RuntimeId
): { status: RuntimeStatus | undefined; installed: boolean } {
  const status = runtimes.find((runtime) => runtime.id === id);
  return { status, installed: Boolean(status && effectiveInstallation(status).installation) };
}

function gitRow(
  t: LoadedMessages<'environments'>,
  runtimes: readonly RuntimeStatus[],
  recipes: readonly InstallRecipePreview[],
  platform: string
): SetupRow {
  const { installed } = effectiveRuntime(runtimes, 'git');
  return {
    id: 'git',
    status: installed ? 'done' : 'todo',
    label: t.environments.overview.setup.git.label,
    explanation: t.environments.overview.setup.git.explanation,
    remedy: installed ? { kind: 'none' } : gitRemedy(t, recipes, platform),
  };
}

function nodeRemedy(
  t: LoadedMessages<'environments'>,
  status: RuntimeStatus | undefined,
  installed: boolean,
  recipes: readonly InstallRecipePreview[]
): SetupRemedy {
  if (!installed) {
    const step = nodeInstallStep(recipes);
    if (!step) return { kind: 'none' };
    const followUp = nodeInstallFollowUp(recipes, step);
    return {
      kind: 'install',
      step,
      ...(followUp.length > 0 && { followUp }),
      label: formatMessage(t.environments.runtimes.install, { runtime: displayName(t, 'node') }),
    };
  }
  if (!status) return { kind: 'none' };
  const affordance = nodeUpdateAffordance(status, recipes);
  if (affordance.kind === 'steps') {
    return {
      kind: 'install',
      step: affordance.primary,
      followUp: affordance.followUp,
      label: formatMessage(t.environments.runtimes.update, { runtime: displayName(t, 'node') }),
    };
  }
  // Managed by a version manager MangoStudio does not drive (Volta, a plain
  // system install): the fix is on the Toolchains tab, not a button here.
  return {
    kind: 'link',
    to: '/environments/runtimes',
    label: t.environments.overview.open.runtimes,
  };
}

function nodeRow(
  t: LoadedMessages<'environments'>,
  runtimes: readonly RuntimeStatus[],
  recipes: readonly InstallRecipePreview[]
): SetupRow {
  const { status, installed } = effectiveRuntime(runtimes, 'node');
  const done = installed && !isNodeOutdated(status);
  return {
    id: 'node',
    status: done ? 'done' : 'todo',
    label: t.environments.overview.setup.node.label,
    explanation: t.environments.overview.setup.node.explanation,
    remedy: done ? { kind: 'none' } : nodeRemedy(t, status, installed, recipes),
  };
}

function bunRow(t: LoadedMessages<'environments'>, runtimes: readonly RuntimeStatus[]): SetupRow {
  const { installed } = effectiveRuntime(runtimes, 'bun');
  return {
    id: 'bun',
    // Optional either way: Bun never blocks the checklist, it only reports
    // whether this machine already has it.
    status: installed ? 'done' : 'optional',
    label: t.environments.overview.setup.bun.label,
    explanation: t.environments.overview.setup.bun.explanation,
    remedy: { kind: 'none' },
  };
}

/** Who answers a chat: one of MangoStudio's own models, or an agent CLI. Either is enough. */
function agentRow(
  t: LoadedMessages<'environments'>,
  agents: readonly AgentCliStatus[] | undefined,
  hasModel: boolean | undefined
): SetupRow {
  const label = t.environments.overview.setup.agent.label;
  const explanation = t.environments.overview.setup.agent.explanation;
  // The hub lists MangoStudio among the agents, always installed and signed in. It
  // has no CLI: it answers with a model, which is `hasModel`.
  const clis = agents?.filter((agent) => agent.targetId !== 'mangostudio');
  // An installed CLI whose sign-in the probe cannot see (`unknown`, e.g. a
  // keychain) counts as ready: the user cannot be told to sign in to a state
  // we cannot read. Only a CLI seen to be signed out stays a todo.
  const hasCli = clis?.some(
    (agent) => agent.effective && (agent.authenticated || agent.authSignal === 'unknown')
  );
  if (hasCli || hasModel) {
    return { id: 'agent', status: 'done', label, explanation, remedy: { kind: 'none' } };
  }
  // One answer settles the row, but "neither" takes both.
  if (!clis || hasModel === undefined) {
    return { id: 'agent', status: 'unknown', label, explanation, remedy: { kind: 'none' } };
  }
  return {
    id: 'agent',
    status: 'todo',
    label,
    explanation,
    remedy: {
      kind: 'link',
      to: '/environments/agents',
      label: t.environments.overview.open.agents,
    },
  };
}

function hubServiceRow(
  t: LoadedMessages<'environments'>,
  machine: MachineStatus | undefined
): SetupRow {
  const running = Boolean(machine?.service.installed && machine.service.running);
  return {
    id: 'hub-service',
    status: running ? 'done' : 'todo',
    label: t.environments.overview.setup.hubService.label,
    explanation: t.environments.overview.setup.hubService.explanation,
    remedy: running
      ? { kind: 'none' }
      : {
          kind: 'link',
          to: '/environments/machine',
          label: t.environments.overview.open.machine,
        },
  };
}

/**
 * Every row of the Overview's setup checklist, in the order a newcomer would
 * clear them. An `undefined` source is a check without an answer, and its rows
 * are `unknown`; the agent row has two sources and needs only one of them to
 * be done. `platform` decides the Git remedy's shape and defaults to the
 * machine status's own report — its absence (a still-loading query) reads as
 * an unknown platform, which degrades to the Linux "your package manager"
 * text rather than guessing.
 */
export function buildSetupRows(
  t: LoadedMessages<'environments'>,
  runtimes: readonly RuntimeStatus[] | undefined,
  agents: readonly AgentCliStatus[] | undefined,
  recipes: readonly InstallRecipePreview[],
  machine: MachineStatus | undefined,
  hasModel: boolean | undefined
): readonly SetupRow[] {
  const platform = machine?.platform ?? '';
  const detected = runtimes ?? [];
  return [
    onceAnswered(runtimes, gitRow(t, detected, recipes, platform)),
    onceAnswered(runtimes, nodeRow(t, detected, recipes)),
    onceAnswered(runtimes, bunRow(t, detected)),
    agentRow(t, agents, hasModel),
    onceAnswered(machine, hubServiceRow(t, machine)),
  ];
}

/** `row`, or its `unknown` form while the check behind it has given no `answer`. */
function onceAnswered(answer: unknown, row: SetupRow): SetupRow {
  return answer === undefined ? { ...row, status: 'unknown', remedy: { kind: 'none' } } : row;
}
