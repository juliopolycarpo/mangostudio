/**
 * Step 2 — the one real decision in the flow.
 *
 * Both answers reach the same machine over the same ssh credentials; what
 * differs is who dials whom afterwards. That is worth asking once, in these
 * words, rather than leaving somebody to infer it from a transport name.
 *
 * The environment row is created here, so abandoning the flow after this point
 * leaves a normal environment card rather than something stranded.
 */

import type {
  CreateEnvironmentBody,
  Environment,
  UpdateEnvironmentBody,
} from '@mangostudio/shared/environments';
import { Cable, KeyRound } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';

import { PickOneRow } from '@/components/settings/PickOneRow';
import { Callout } from '@/components/ui/Callout';
import { Input } from '@/components/ui/Input';
import { environmentsMessages } from '@/features/environments/environments-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { ICON_MD } from '@/lib/icon-sizes';
import { resolveApiErrorMessage } from '@/lib/utils';

import {
  ENVIRONMENT_ID_MAX_LENGTH,
  ENVIRONMENT_NAME_MAX_LENGTH,
  isEnvironmentIdMalformed,
  suggestEnvironmentId,
} from '../environment-id';
import {
  useCheckRuntimePairingMutation,
  useCreateEnvironmentMutation,
  useUpdateEnvironmentMutation,
} from '../queries';
import type { SshFormFields } from '../ssh-form';
import { sshFormToConfig } from '../ssh-form';
import { StepActions } from './StepActions';
import type { OnboardingEndState } from './steps';

interface EndStateStepProps {
  readonly ssh: SshFormFields;
  readonly endState: OnboardingEndState;
  /** Set once this step has created the row. */
  readonly existing: Environment | undefined;
  readonly onEndState: (endState: OnboardingEndState) => void;
  readonly onCreated: (environmentId: string) => void;
  readonly onContinue: () => void;
  readonly onBack: () => void;
}

export function EndStateStep({
  ssh,
  endState,
  existing,
  onEndState,
  onCreated,
  onContinue,
  onBack,
}: EndStateStepProps) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.onboarding;
  const add = t.environments.entities.add;
  const create = useCreateEnvironmentMutation();
  const update = useUpdateEnvironmentMutation();
  const groupId = useId();

  const [name, setName] = useState(existing?.name ?? ssh.host);
  const [id, setId] = useState('');
  const [idEdited, setIdEdited] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmedName = name.trim();
  const effectiveId = existing?.id ?? (idEdited ? id.trim() : suggestEnvironmentId(trimmedName));
  const idInvalid = isEnvironmentIdMalformed(effectiveId);

  // Asking the hub for its own dial address needs a pairable row, so the gate
  // can only answer once one exists. Continue asks it, and asks again on the
  // next press: no new surface, and the answer still arrives at step 2 instead
  // of three steps later with a provisioned machine that has nowhere to dial.
  const pairing = useCheckRuntimePairingMutation();
  const pending = create.isPending || update.isPending || pairing.isPending;

  const submit = async () => {
    setError(null);
    const body: CreateEnvironmentBody =
      endState === 'paired'
        ? {
            id: effectiveId,
            name: trimmedName,
            transportKind: 'websocket',
            // Nothing to configure hub-side: the machine identifies itself with
            // the credential the bootstrap hands it over ssh.
            config: {},
          }
        : {
            id: effectiveId,
            name: trimmedName,
            transportKind: 'ssh',
            config: sshFormToConfig(ssh),
          };
    let environmentId = existing?.id;
    try {
      if (!environmentId) {
        environmentId = (await create.mutateAsync(body)).id;
        onCreated(environmentId);
      } else {
        // Back from the install step, with the address, user, port or key corrected, and the
        // name with it when the address had given it its typo. A paired row stores only the
        // name: the provision step sends the rest itself.
        const updates: UpdateEnvironmentBody = {
          ...(trimmedName !== existing?.name && { name: trimmedName }),
          ...(endState === 'ssh' && { config: body.config }),
        };
        if (Object.keys(updates).length > 0)
          await update.mutateAsync({ id: environmentId, updates });
      }
    } catch (caught) {
      setError(
        resolveApiErrorMessage(
          caught,
          existing ? t.environments.entities.ssh.saveFailed : add.createFailed
        )
      );
      return;
    }
    if (endState === 'paired') {
      try {
        // Going on without an address would provision a machine that has nowhere to call back to.
        if ((await pairing.mutateAsync(environmentId)).endpoint === null) return;
      } catch {
        setError(labels.endStatePairingUnavailable);
        return;
      }
    }
    onContinue();
  };

  const choices: readonly {
    readonly value: OnboardingEndState;
    readonly label: string;
    readonly icon: ReactNode;
  }[] = [
    { value: 'ssh', label: labels.endStateSsh, icon: <KeyRound size={ICON_MD} /> },
    { value: 'paired', label: labels.endStatePaired, icon: <Cable size={ICON_MD} /> },
  ];

  return (
    <div className="space-y-4" data-testid="onboarding-end-state-step">
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-fg">{labels.endStateLabel}</legend>
        {/* Real radios rather than styled buttons: this is one choice out of
            two, and arrow-key navigation and the announced group come free. The
            current row wears the navigation's mark, as every pick-one list does. */}
        <div className="grid gap-2">
          {choices.map((choice) => (
            <PickOneRow
              key={choice.value}
              name={groupId}
              checked={endState === choice.value}
              disabled={Boolean(existing)}
              onSelect={() => onEndState(choice.value)}
              icon={choice.icon}
              title={choice.label}
            />
          ))}
        </div>
        <p className="text-xs text-fg-muted">
          {endState === 'paired' ? labels.endStatePairedHint : labels.endStateSshHint}
        </p>
      </fieldset>

      {pairing.data?.endpoint === null ? (
        <Callout tone="warning" role="alert" data-testid="onboarding-public-url-gate">
          {t.environments.entities.pairing.endpointUnset}
        </Callout>
      ) : null}

      <Input
        id="onboarding-name"
        label={add.nameLabel}
        value={name}
        maxLength={ENVIRONMENT_NAME_MAX_LENGTH}
        error={name.length > 0 && trimmedName.length === 0 ? add.nameRequired : undefined}
        onChange={(event) => setName(event.target.value)}
      />
      {existing ? null : (
        <div className="space-y-1">
          <Input
            id="onboarding-id"
            label={add.idLabel}
            value={effectiveId}
            maxLength={ENVIRONMENT_ID_MAX_LENGTH}
            error={idInvalid ? add.idInvalid : undefined}
            onChange={(event) => {
              setIdEdited(true);
              setId(event.target.value);
            }}
          />
          {!idInvalid && <p className="text-xs text-fg-muted">{add.idHint}</p>}
        </div>
      )}

      {error ? (
        <Callout tone="danger" role="alert">
          {error}
        </Callout>
      ) : null}

      <StepActions
        backLabel={labels.back}
        onBack={onBack}
        continueLabel={labels.continue}
        backDisabled={pending}
        continuePending={pending}
        continueDisabled={
          trimmedName.length === 0 || (!existing && (effectiveId.length === 0 || idInvalid))
        }
        onContinue={() => void submit()}
      />
    </div>
  );
}
