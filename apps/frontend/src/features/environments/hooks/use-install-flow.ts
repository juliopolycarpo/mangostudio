/**
 * Drives one install from button press to re-probe — or a whole prerequisite
 * chain, which is the same thing with more than one step.
 *
 * The guard is evaluated from the recipe preview *before* any request goes out:
 * when installs are refused the feature degrades to a copyable command instead
 * of firing a request the server would only reject.
 *
 * A chain confirms once and then runs unattended. Each step is still prepared
 * against the server immediately before it runs, because a step's argv and its
 * requirements are only knowable once the step before it has landed — nvm's
 * directory does not exist while nvm is still being installed.
 *
 * The environments queries are refreshed once, when the flow stops for whatever
 * reason. Nothing between two steps reads them: the steps are fixed when the
 * chain begins, and the server probes the machine itself for each one.
 */

import type {
  InstallExitEvent,
  InstallPreparation,
  InstallRecipePreview,
} from '@mangostudio/shared/environments';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ApiError } from '@/lib/utils';

import { cancelInstall, prepareInstall, startInstall } from '../api';
import type { InstallChainStep } from '../install-chain';
import { environmentKeys } from '../queries';

export interface InstallChainProgress {
  /** Prerequisites first; the recipe the user asked for is last. */
  readonly steps: readonly InstallChainStep[];
  readonly index: number;
  /**
   * The run whose console is on screen. It outlives its own step so the output
   * of the step that just finished stays visible while the next one is being
   * prepared, rather than blinking out between runs.
   */
  readonly runId: string | null;
}

type InstallFlowState =
  | { readonly step: 'idle' }
  | { readonly step: 'preparing'; readonly chain: InstallChainProgress }
  | {
      readonly step: 'confirming';
      readonly chain: InstallChainProgress;
      readonly preparation: InstallPreparation;
    }
  | {
      readonly step: 'starting';
      readonly chain: InstallChainProgress;
      readonly preparation: InstallPreparation;
    }
  | { readonly step: 'running'; readonly chain: InstallChainProgress }
  | { readonly step: 'finished'; readonly chain: InstallChainProgress }
  /** No request was issued (or the server refused): show the copyable command. */
  | {
      readonly step: 'refused';
      readonly recipe: InstallRecipePreview;
      readonly message: string;
    }
  | {
      readonly step: 'error';
      readonly recipe: InstallRecipePreview;
      /** What the hub said went wrong; null when it said nothing or never answered. */
      readonly reason: string | null;
    };

export interface InstallFlow {
  readonly state: InstallFlowState;
  /** A request, a decision or a run is pending, so nothing else may begin. */
  readonly isActive: boolean;
  readonly begin: (steps: readonly InstallChainStep[]) => Promise<void>;
  readonly confirm: () => Promise<void>;
  readonly cancel: () => Promise<void>;
  readonly complete: (exit: InstallExitEvent) => void;
  readonly dismiss: () => void;
}

/**
 * A finished chain that never reached its target: the step it stopped on is not
 * the last one, so the steps after it never ran. Read from the chain rather than
 * stored beside it — two fields that must agree can stop agreeing.
 */
export function chainStopped(chain: InstallChainProgress): boolean {
  return chain.index < chain.steps.length - 1;
}

/** What the chain is for: the recipe of its last step. */
export function chainTarget(steps: readonly InstallChainStep[]): InstallRecipePreview {
  const last = steps.at(-1);
  if (!last) throw new Error('An install chain needs at least one step.');
  return last.recipe;
}

/**
 * The recipe to report when nothing should be attempted, or `null` when the
 * chain is runnable.
 *
 * Guards and platform support are properties of the machine, so they refuse the
 * whole chain, and so does a step the machine's runtime cannot run. Missing
 * requirements are only a refusal on the *first* step: every later step's
 * requirements are what the steps before it install.
 */
function chainRefusal(steps: readonly InstallChainStep[]): InstallRecipePreview | null {
  const target = chainTarget(steps);
  if (!target.guard.allowed) return target;
  const impossible = steps.find((step) => !step.recipe.supported || !step.recipe.runnable);
  if (impossible) return impossible.recipe;
  const first = steps[0];
  if (first && first.recipe.missingRequirements.length > 0) return first.recipe;
  return null;
}

export function useInstallFlow(environmentId?: string): InstallFlow {
  const queryClient = useQueryClient();
  const [state, setState] = useState<InstallFlowState>({ step: 'idle' });
  const requestIdRef = useRef(0);
  /** A run has started since the last refresh, so the cached answers are out of date. */
  const refreshOwedRef = useRef(false);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      if (!refreshOwedRef.current) return;
      refreshOwedRef.current = false;
      // Only marked stale: the cards that show these answers are leaving too, and
      // read them again when they come back.
      void queryClient.invalidateQueries({ queryKey: environmentKeys.all, refetchType: 'none' });
    };
  }, [queryClient]);

  /** Every way a flow stops while on screen goes through here, so none skips the refresh. */
  const stop = useCallback(
    (outcome: InstallFlowState) => {
      setState(outcome);
      if (!refreshOwedRef.current) return;
      refreshOwedRef.current = false;
      void queryClient.invalidateQueries({ queryKey: environmentKeys.all });
    },
    [queryClient]
  );

  const dismiss = useCallback(() => {
    requestIdRef.current += 1;
    stop({ step: 'idle' });
  }, [stop]);

  /**
   * Prepares one step so the confirmation can show the exact argv the server
   * will run, including a downloaded installer's origin and size. Returns the
   * preparation, or `null` when the request was refused or superseded — both
   * of which have already written the state they need.
   */
  const prepareStep = useCallback(
    async (chain: InstallChainProgress, requestId: number): Promise<InstallPreparation | null> => {
      const step = chain.steps[chain.index];
      if (!step) return null;
      const result = await prepareInstall({
        recipeId: step.recipe.id,
        input: step.input,
        ...(environmentId && { environmentId }),
      });
      if (requestIdRef.current !== requestId) return null;
      if (result.outcome === 'refused') {
        stop({ step: 'refused', recipe: result.recipe, message: result.message });
        return null;
      }
      return result.preparation;
    },
    [environmentId, stop]
  );

  const startStep = useCallback(
    async (
      chain: InstallChainProgress,
      preparation: InstallPreparation,
      requestId: number
    ): Promise<void> => {
      const step = chain.steps[chain.index];
      if (!step) return;
      const result = await startInstall({
        recipeId: step.recipe.id,
        input: step.input,
        ...(environmentId && { environmentId }),
        ...(preparation.preparationId && { preparationId: preparation.preparationId }),
      });
      if (requestIdRef.current !== requestId) {
        // Closed while the request was on its way: the run must not go on with
        // nothing on screen to show it. Leaving the screen is not a cancel, and
        // an attached run belongs to whoever started it.
        if (mountedRef.current && result.outcome === 'started' && !result.run.attached) {
          await cancelInstall(result.run.runId);
        }
        return;
      }
      if (result.outcome === 'refused') {
        stop({ step: 'refused', recipe: result.recipe, message: result.message });
        return;
      }
      refreshOwedRef.current = true;
      setState({ step: 'running', chain: { ...chain, runId: result.run.runId } });
    },
    [environmentId, stop]
  );

  /**
   * One place decides what a thrown request means: the run is over and the
   * chain's target is what failed to install. A superseded run owns no state —
   * whichever run replaced it has already written its own.
   */
  const runGuarded = useCallback(
    async (
      requestId: number,
      steps: readonly InstallChainStep[],
      action: () => Promise<void>
    ): Promise<void> => {
      try {
        await action();
      } catch (error) {
        if (requestIdRef.current !== requestId) return;
        stop({
          step: 'error',
          recipe: chainTarget(steps),
          reason: error instanceof ApiError ? error.serverMessage : null,
        });
      }
    },
    [stop]
  );

  /**
   * Runs the next step of a chain the user already confirmed. Nothing is asked
   * again: one affordance was pressed, so one decision was made.
   */
  const advance = useCallback(
    async (chain: InstallChainProgress): Promise<void> => {
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;
      const next: InstallChainProgress = { ...chain, index: chain.index + 1 };

      setState({ step: 'preparing', chain: next });
      await runGuarded(requestId, next.steps, async () => {
        const preparation = await prepareStep(next, requestId);
        if (!preparation || requestIdRef.current !== requestId) return;
        setState({ step: 'starting', chain: next, preparation });
        await startStep(next, preparation, requestId);
      });
    },
    [prepareStep, runGuarded, startStep]
  );

  const begin = useCallback(
    async (steps: readonly InstallChainStep[]) => {
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;

      const refused = chainRefusal(steps);
      if (refused) {
        setState({ step: 'refused', recipe: refused, message: '' });
        return;
      }

      const chain: InstallChainProgress = { steps, index: 0, runId: null };
      setState({ step: 'preparing', chain });
      await runGuarded(requestId, steps, async () => {
        const preparation = await prepareStep(chain, requestId);
        if (!preparation || requestIdRef.current !== requestId) return;
        setState({ step: 'confirming', chain, preparation });
      });
    },
    [prepareStep, runGuarded]
  );

  const confirm = useCallback(async () => {
    const current = state;
    if (current.step !== 'confirming') return;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;

    setState({ step: 'starting', chain: current.chain, preparation: current.preparation });
    await runGuarded(requestId, current.chain.steps, () =>
      startStep(current.chain, current.preparation, requestId)
    );
  }, [runGuarded, startStep, state]);

  const cancel = useCallback(async () => {
    if (state.step !== 'running' || !state.chain.runId) return;
    try {
      await cancelInstall(state.chain.runId);
    } catch {
      // The run may have finished between render and click; the exit event is
      // the authority on the outcome either way.
    }
  }, [state]);

  /**
   * Called when the stream reports its exit: the decision to run the next step.
   *
   * Only a success continues the chain. Installing Node on top of an nvm that
   * failed would fail too — with a worse message than the one already on
   * screen — so a step that did not succeed ends the run.
   */
  const complete = useCallback(
    (exit: InstallExitEvent) => {
      if (state.step !== 'running') return;
      const { chain } = state;
      if (exit.status === 'succeeded' && chainStopped(chain)) {
        void advance(chain);
        return;
      }
      stop({ step: 'finished', chain });
    },
    [advance, state, stop]
  );

  const isActive =
    state.step === 'preparing' ||
    state.step === 'confirming' ||
    state.step === 'starting' ||
    state.step === 'running';

  return useMemo(
    () => ({ state, isActive, begin, confirm, cancel, complete, dismiss }),
    [state, isActive, begin, confirm, cancel, complete, dismiss]
  );
}
