/**
 * One install button. It starts the flow its `InstallScope` owns; the scope's
 * `InstallPanel` shows everything that follows.
 *
 * When the recipe needs something the machine does not have, the button offers
 * the chain that gets there — "Install nvm, then Node" — rather than an install
 * that would be refused for a requirement the catalog could have satisfied. A
 * requirement nothing here installs is stated instead of offered: an affordance
 * that cannot succeed is worse than a sentence saying so.
 */

import type { InstallRecipePreview, RecipeInput } from '@mangostudio/shared/environments';
import type { ReactNode } from 'react';
import { useEffect, useId, useMemo } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

import { environmentsMessages } from '../environments-i18n';
import { runtimeNameList } from '../format';
import { useToolIdentities } from '../identity/use-tool-identities';
import type { InstallChainStep } from '../install-chain';
import { resolveInstallChain } from '../install-chain';
import { CopyCommandBlock } from './CopyCommandBlock';
import { useInstallScope } from './InstallScope';

interface InstallActionProps {
  recipe: InstallRecipePreview | undefined;
  input: RecipeInput;
  label: string;
  /**
   * Every recipe the server offers for this machine. Required, because a
   * recipe's missing requirements can only be turned into a chain — or
   * reported as unreachable — by looking at what else is on offer.
   */
  catalog: readonly InstallRecipePreview[];
  variant?: 'primary' | 'secondary' | 'subtle' | 'subtle-danger';
  icon?: ReactNode;
  /**
   * Steps appended after `recipe`'s own resolved chain, run in the same
   * confirmation and console — a "make it the default" step that only means
   * anything once the install before it has landed. Kept out of the button's
   * own chain-prerequisite wording: these finish what `label` already
   * promised rather than naming a second visible milestone.
   */
  followUpSteps?: readonly InstallChainStep[];
}

export function InstallAction({
  recipe,
  input,
  label,
  catalog,
  variant = 'secondary',
  icon,
  followUpSteps,
}: InstallActionProps) {
  const { t } = useI18n(environmentsMessages);
  const s = t.environments.install;
  const { resolve } = useToolIdentities();
  const { environmentId, flow, startedBy, begin } = useInstallScope();
  const { state, dismiss } = flow;
  const actionId = useId();
  const isMine = startedBy === actionId;
  const refusedByGuard = isMine && state.step === 'refused' && !state.recipe.guard.allowed;
  const guardAllowedNow = recipe?.guard.allowed === true;
  // A refusal that was the guard's alone ends when the guard flips — the
  // one-click enable re-fetches the catalog, and the card must offer the
  // install again instead of keeping the stale copy block on screen.
  useEffect(() => {
    if (refusedByGuard && guardAllowedNow) dismiss();
  }, [refusedByGuard, guardAllowedNow, dismiss]);

  // Every call site writes `input` as a literal, so depending on the object
  // itself would re-walk the catalog on every render of every card — and these
  // cards re-render on a 15s status poll. The chain depends on the input's
  // value, so the value is what the memo keys on.
  const inputKey = input.kind === 'node-version' ? `node-version:${input.version}` : input.kind;
  const chain = useMemo(
    () => (recipe ? resolveInstallChain(catalog, recipe, input) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- inputKey represents the input by value.
    [catalog, inputKey, recipe]
  );

  // A recipe the server never listed cannot be run or explained, so the whole
  // affordance stays out of the way instead of rendering a dead button.
  if (!recipe || !chain) return null;

  const runtimeName = (id: InstallRecipePreview['runtimeId']) => resolve('runtime', id).name;

  // No vendor-documented unattended shape exists: the copyable command is the
  // whole offer, and a "Run" button that could never fire would only invite a
  // click that goes nowhere.
  if (!recipe.runnable) {
    return (
      <div className="space-y-2" data-testid="install-unrunnable">
        <p className="text-sm text-fg-muted">
          {s.unrunnable[recipe.unrunnableReason ?? 'vendor-undocumented']}
        </p>
        <CopyCommandBlock recipe={recipe} environmentId={environmentId} />
      </div>
    );
  }

  if (chain.kind === 'unresolved') {
    return (
      <Callout tone="warning" data-testid="install-unresolved">
        {formatMessage(s.requirementUnavailable, {
          target: runtimeName(recipe.runtimeId),
          requirements: runtimeNameList(resolve, chain.missing),
        })}
      </Callout>
    );
  }

  // The panel already shows what came of this button: its console, or the
  // command to copy instead.
  const showsConsole = 'chain' in state && state.chain.runId !== null;
  if (isMine && (state.step === 'refused' || showsConsole)) return null;

  // Prerequisites (for the button's "Install X, then Y" wording) come only
  // from `recipe`'s own missing-requirement chain — a follow-up step is not a
  // second milestone the button announces, just how the promised one finishes.
  const prerequisites = chain.steps.slice(0, -1);
  const steps: readonly InstallChainStep[] =
    followUpSteps && followUpSteps.length > 0 ? [...chain.steps, ...followUpSteps] : chain.steps;

  return (
    <Button
      variant={variant}
      size="sm"
      loading={isMine && (state.step === 'preparing' || state.step === 'starting')}
      // The scope runs one install at a time; a second would take its console.
      disabled={!isMine && flow.isActive}
      onClick={() => begin(actionId, steps)}
    >
      {icon}
      {prerequisites.length === 0
        ? label
        : formatMessage(s.chainLabel, {
            prerequisites: runtimeNameList(
              resolve,
              prerequisites.map((step) => step.recipe.runtimeId)
            ),
            target: runtimeName(recipe.runtimeId),
          })}
    </Button>
  );
}
