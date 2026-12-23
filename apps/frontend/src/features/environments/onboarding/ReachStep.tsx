/**
 * Step 1 — where the machine is.
 *
 * The same fields and the same validation the add dialog uses, so a value the
 * transport refuses cannot look submitable in one surface and not the other.
 * The preflight line is copyable rather than run for you: connecting once by
 * hand is what puts a host key in `known_hosts`, and the hub deliberately will
 * not make that trust decision on anybody's behalf.
 */

import { sshPreflightCommands } from '@mangostudio/shared/environments/values';

import { Callout } from '@/components/ui/Callout';
import { environmentsMessages } from '@/features/environments/environments-i18n';
import { useI18n } from '@/hooks/use-i18n';

import { CopyLine } from '../components/CopyLine';
import { SshField } from '../components/SshField';
import type { SshFormFields } from '../ssh-form';
import { isSshFormUsable, sshFormToConfig } from '../ssh-form';
import { StepActions } from './StepActions';

interface ReachStepProps {
  readonly form: SshFormFields;
  readonly onChange: (form: SshFormFields) => void;
  readonly onContinue: () => void;
}

export function ReachStep({ form, onChange, onContinue }: ReachStepProps) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.onboarding;
  const add = t.environments.entities.add;
  const config = sshFormToConfig(form);
  const fieldProps = {
    idPrefix: 'onboarding-ssh',
    form,
    onChange: (patch: Partial<SshFormFields>) => onChange({ ...form, ...patch }),
  };

  return (
    <div className="space-y-4" data-testid="onboarding-reach-step">
      <p className="text-sm text-fg-muted">{labels.reachIntro}</p>

      <div className="grid gap-3 sm:grid-cols-2">
        {/* eslint-disable-next-line jsx-a11y/no-autofocus -- Focus the host field when this step opens. */}
        <SshField field="host" {...fieldProps} autoFocus />
        <SshField field="user" {...fieldProps} markOptional />
        <SshField field="port" {...fieldProps} markOptional />
        <SshField field="identityFile" {...fieldProps} markOptional />
      </div>

      {/* Said here rather than discovered at the push: a Windows target is a
          non-goal of the ssh transport, and finding that out three steps in
          after a platform probe is a worse way to learn it. */}
      <Callout tone="info">{labels.reachWindows}</Callout>

      {config.host ? (
        <div className="space-y-2">
          <p className="text-sm text-fg-muted">{add.sshPreflight}</p>
          <CopyLine label={add.sshPreflightReach} value={sshPreflightCommands(config).reach} />
        </div>
      ) : null}

      <StepActions
        continueLabel={labels.continue}
        continueDisabled={!isSshFormUsable(form)}
        onContinue={onContinue}
      />
    </div>
  );
}
