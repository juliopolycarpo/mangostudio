/**
 * One field of the ssh form, with its label and the message for a value ssh
 * would refuse.
 *
 * A field rather than the whole form: the add dialog, the environment card and
 * the onboarding wizard lay the same fields out differently, but a value one of
 * them flags must not look fine in another.
 *
 * // Usage: <SshField field="port" idPrefix="add-environment-ssh" form={form} onChange={patch} />
 */

import { DEFAULT_SSH_RUNTIME_PATH } from '@mangostudio/shared/environments/values';
import type { ComponentProps } from 'react';

import { Input } from '@/components/ui/Input';
import { environmentsMessages } from '@/features/environments/environments-i18n';
import { useI18n } from '@/hooks/use-i18n';

import { type SshFormField, type SshFormFields, validateSshForm } from '../ssh-form';

const ID_SUFFIX: Record<SshFormField, string> = {
  host: 'host',
  user: 'user',
  port: 'port',
  identityFile: 'identity',
  remoteRuntimePath: 'runtime-path',
};

/** What the field shows, and does, when left blank. */
const PLACEHOLDER: Partial<Record<SshFormField, string>> = {
  port: '22',
  remoteRuntimePath: DEFAULT_SSH_RUNTIME_PATH,
};

interface SshFieldProps extends Pick<ComponentProps<typeof Input>, 'autoFocus' | 'hint' | 'error'> {
  readonly field: SshFormField;
  readonly idPrefix: string;
  readonly form: SshFormFields;
  /** Adds "Optional" to the label, for a layout with no heading that says it. */
  readonly markOptional?: boolean;
  readonly onChange: (patch: Partial<SshFormFields>) => void;
}

export function SshField({
  field,
  idPrefix,
  form,
  markOptional = false,
  onChange,
  error,
  ...inputProps
}: SshFieldProps) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.entities.add;
  const label = {
    host: labels.sshHostLabel,
    user: labels.sshUserLabel,
    port: labels.sshPortLabel,
    identityFile: labels.sshIdentityFileLabel,
    remoteRuntimePath: labels.sshRuntimePathLabel,
  }[field];
  // A blank host blocks the form without a message: it is where everybody starts.
  const refused = form[field].trim().length > 0 && validateSshForm(form).includes(field);
  const refusal = field === 'port' ? labels.sshPortInvalid : labels.sshDashInvalid;

  return (
    <Input
      id={`${idPrefix}-${ID_SUFFIX[field]}`}
      label={markOptional ? `${label} · ${labels.optional}` : label}
      placeholder={PLACEHOLDER[field]}
      inputMode={field === 'port' ? 'numeric' : undefined}
      value={form[field]}
      error={error ?? (refused ? refusal : undefined)}
      onChange={(event) => onChange({ [field]: event.target.value })}
      {...inputProps}
    />
  );
}
