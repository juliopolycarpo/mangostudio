/**
 * Everything that follows an install button: the confirmation dialog, the live
 * console, the outcome, and the copyable command when the guards refuse.
 *
 * It reads the flow from its `InstallScope` and nothing from the button, which
 * may be gone by the time there is an outcome to show.
 */

import type { InstallRecipePreview } from '@mangostudio/shared/environments';

import { Callout } from '@/components/ui/Callout';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

import { environmentsMessages } from '../environments-i18n';
import { chainStepLabel } from '../format';
import { chainStopped, chainTarget } from '../hooks/use-install-flow';
import { useInstallStream } from '../hooks/use-install-stream';
import { useToolIdentities } from '../identity/use-tool-identities';
import { runKindOf } from '../run-kind';
import { CopyCommandBlock } from './CopyCommandBlock';
import { InstallConfirmDialog } from './InstallConfirmDialog';
import { InstallConsole } from './InstallConsole';
import { useInstallScope } from './InstallScope';

export function InstallPanel() {
  const { t } = useI18n(environmentsMessages);
  const s = t.environments.install;
  const { resolve } = useToolIdentities();
  const { environmentId, flow } = useInstallScope();
  const { state } = flow;
  // `finished` keeps the runId of `running`, so the stream hook does not drop its
  // buffer the instant the exit event moves the flow forward.
  const progress = 'chain' in state ? state.chain : null;
  const stream = useInstallStream({
    runId: progress?.runId ?? null,
    onExit: flow.complete,
  });

  if (state.step === 'idle') return null;

  const runtimeName = (recipe: InstallRecipePreview) => resolve('runtime', recipe.runtimeId).name;
  const currentStep = progress?.steps[progress.index];
  const stepLabel =
    progress && progress.steps.length > 1 && currentStep
      ? chainStepLabel(t, progress.index, progress.steps.length, runtimeName(currentStep.recipe))
      : undefined;

  return (
    <div className="w-full space-y-3 empty:hidden">
      {state.step === 'error' && (
        <Callout tone="danger">
          <p>{s.runStatus[runKindOf(state.recipe.action)]['spawn-failed']}</p>
          {state.reason ? <p className="break-words">{state.reason}</p> : null}
        </Callout>
      )}

      {state.step === 'refused' && (
        <CopyCommandBlock
          recipe={state.recipe}
          message={state.message}
          environmentId={environmentId}
        />
      )}

      {(state.step === 'confirming' || (state.step === 'starting' && state.chain.index === 0)) && (
        <InstallConfirmDialog
          preparation={state.preparation}
          steps={state.chain.steps}
          isStarting={state.step === 'starting'}
          onConfirm={() => void flow.confirm()}
          onCancel={flow.dismiss}
        />
      )}

      {progress?.runId != null && currentStep && (
        <InstallConsole
          stream={stream}
          kind={runKindOf(currentStep.recipe.action)}
          {...(stepLabel && { stepLabel })}
          onCancel={() => void flow.cancel()}
          onClose={flow.dismiss}
        />
      )}

      {state.step === 'finished' && chainStopped(state.chain) && currentStep && (
        <Callout tone="danger" data-testid="install-chain-stopped">
          {formatMessage(s.chainStopped, {
            target: runtimeName(chainTarget(state.chain.steps)),
            prerequisite: runtimeName(currentStep.recipe),
          })}
        </Callout>
      )}
    </div>
  );
}
