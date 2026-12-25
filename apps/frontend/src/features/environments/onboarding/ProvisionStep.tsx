/**
 * The step that touches the machine, over the console the card already uses.
 *
 * Which run it starts is the whole difference between the two end states. An
 * ssh environment gets 020's push and nothing else — its consent is a separate
 * hub action against a stored config, and probing follows once it connects. A
 * paired one has no stored config to act against, so one run does the push, the
 * consent, the credential and the service over a channel that exists only while
 * it lasts.
 *
 * A run that ends badly is not a dead end: the environment row, whatever
 * landed on the machine and the card's own actions all survive it, and the
 * console holds the reason in the words 013 and 023 wrote for it.
 */

import type { Environment, RuntimeSetupBody } from '@mangostudio/shared/environments';
import { useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { environmentsMessages } from '@/features/environments/environments-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { resolveApiErrorMessage } from '@/lib/utils';

import { InstallConsole } from '../components/InstallConsole';
import { useInstallStream } from '../hooks/use-install-stream';
import {
  useCancelRuntimeInstallMutation,
  useRuntimeLifecycleQuery,
  useStartPairedBootstrapMutation,
  useStartRuntimeInstallMutation,
} from '../queries';
import type { SshFormFields } from '../ssh-form';
import { sshFormToConfig } from '../ssh-form';
import { StepActions } from './StepActions';
import type { OnboardingEndState } from './steps';

interface ProvisionStepProps {
  readonly environment: Environment;
  readonly endState: OnboardingEndState;
  readonly ssh: SshFormFields;
  readonly consent: RuntimeSetupBody | null;
  readonly onContinue: () => void;
  readonly onChangeConnection: () => void;
}

export function ProvisionStep({
  environment,
  endState,
  ssh,
  consent,
  onContinue,
  onChangeConnection,
}: ProvisionStepProps) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.onboarding;
  const install = useStartRuntimeInstallMutation(environment.id);
  const bootstrap = useStartPairedBootstrapMutation(environment.id);
  const cancel = useCancelRuntimeInstallMutation(environment.id);
  const lifecycle = useRuntimeLifecycleQuery(environment.id);
  const [runId, setRunId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Tracked apart from `stream`/`runId`: closing the console resets those,
  // and a Continue gate that forgot a failed run the moment its console closed
  // would not be a gate.
  const [succeeded, setSucceeded] = useState(false);

  const stream = useInstallStream({
    runId,
    streamPath: runId
      ? `/api/environments/${encodeURIComponent(environment.id)}/runtime/runs/${encodeURIComponent(runId)}/log`
      : null,
    onExit: (event) => {
      setSucceeded(event.status === 'succeeded');
      void lifecycle.refetch();
    },
  });

  const paired = endState === 'paired';
  const starting = install.isPending || bootstrap.isPending;
  const running = Boolean(
    runId && stream.phase !== 'finished' && stream.phase !== 'failed' && stream.phase !== 'idle'
  );

  const start = async () => {
    setError(null);
    setSucceeded(false);
    try {
      const started = paired
        ? await bootstrap.mutateAsync({
            ssh: sshFormToConfig(ssh),
            consent: requireConsent(consent),
          })
        : await install.mutateAsync('install');
      setRunId(started.runId);
    } catch (caught) {
      setError(resolveApiErrorMessage(caught, t.environments.entities.runtime.actionFailed));
    }
  };

  return (
    <div className="space-y-4" data-testid="onboarding-provision-step">
      <p className="text-sm text-fg-muted">
        {paired ? labels.provisionPairedIntro : labels.provisionSshIntro}
      </p>

      {runId ? null : (
        // Primary while the run has not started, because it is the step's one
        // action; the footer's Continue is grey until the run has succeeded.
        <Button
          variant="primary"
          loading={starting}
          onClick={() => void start()}
          data-testid="onboarding-provision-start"
        >
          {paired ? labels.provisionStartPaired : labels.provisionStartSsh}
        </Button>
      )}

      {error ? (
        <Callout tone="danger" role="alert">
          {error}
        </Callout>
      ) : null}

      {runId ? (
        <InstallConsole
          stream={stream}
          kind="install"
          onCancel={() => {
            // The hub rejects a second run for this environment while one is
            // still active, so the console must stay open — and `runId` must
            // stay set — until cancellation is confirmed. Clearing it on a
            // failed cancel would let a retry race the run it was meant to end.
            void (async () => {
              try {
                await cancel.mutateAsync(runId);
                setRunId(null);
              } catch (caught) {
                setError(
                  resolveApiErrorMessage(caught, t.environments.entities.runtime.actionFailed)
                );
              }
            })();
          }}
          onClose={() => setRunId(null)}
        />
      ) : null}

      <StepActions
        backLabel={labels.changeConnection}
        onBack={onChangeConnection}
        backDisabled={starting || running}
        continueLabel={labels.continue}
        continueDisabled={running || !succeeded}
        onContinue={onContinue}
      />
    </div>
  );
}

/**
 * The paired body cannot be assembled without a consent answer, and the flow
 * asks for one the step before. Reaching here without it is a wiring mistake,
 * not a state a user can produce.
 */
function requireConsent(consent: RuntimeSetupBody | null): RuntimeSetupBody {
  if (!consent) throw new Error('Consent was not recorded before provisioning.');
  return consent;
}
