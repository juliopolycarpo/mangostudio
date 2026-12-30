/**
 * The SSH half of an environment card: where the hub reaches, what it runs
 * there, and — when a connection failed — which of the several unrelated causes
 * it was.
 *
 * The commands offered here are deliberately the ones a human types. MangoStudio
 * launches ssh in batch mode and cannot answer a prompt, so the first trust
 * decision about a host key has to happen at a terminal; a card that hid that
 * behind a button would be hiding the one step it cannot take.
 */

import type { Environment, SshEnvironmentConfig } from '@mangostudio/shared/environments';
import {
  DEFAULT_SSH_RUNTIME_PATH,
  sshPreflightCommands,
} from '@mangostudio/shared/environments/values';
import { Terminal } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { environmentsMessages } from '@/features/environments/environments-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_MD } from '@/lib/icon-sizes';
import { resolveApiErrorMessage } from '@/lib/utils';

import { useUpdateEnvironmentMutation } from '../queries';
import { type SshFormFields, sshFormToConfig, validateSshForm } from '../ssh-form';
import { CopyLine } from './CopyLine';
import { CommandGroup, EntityPanel } from './EntityPanel';
import { SshField } from './SshField';

interface SshPanelProps {
  readonly environment: Environment;
}

function formStateOf(environment: Environment): SshFormFields {
  const config = environment.config as Partial<SshEnvironmentConfig>;
  return {
    host: typeof config.host === 'string' ? config.host : '',
    user: typeof config.user === 'string' ? config.user : '',
    port: typeof config.port === 'number' ? String(config.port) : '',
    identityFile: typeof config.identityFile === 'string' ? config.identityFile : '',
    remoteRuntimePath: typeof config.remoteRuntimePath === 'string' ? config.remoteRuntimePath : '',
  };
}

export function SshPanel({ environment }: SshPanelProps) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.entities.ssh;
  const update = useUpdateEnvironmentMutation();
  const stored = formStateOf(environment);
  // Realtime keeps environment rows fresh; an untouched form follows them, and
  // one someone is typing into does not get overwritten mid-edit.
  const [draft, setDraft] = useState<SshFormFields | null>(null);
  const form = draft ?? stored;
  const [error, setError] = useState<string | null>(null);

  const config = sshFormToConfig(form);
  const invalid = validateSshForm(form);
  const changed = JSON.stringify(config) !== JSON.stringify(sshFormToConfig(stored));

  const fieldProps = {
    idPrefix: `ssh-${environment.id}`,
    form,
    onChange: (patch: Partial<SshFormFields>): void =>
      setDraft((current) => ({ ...(current ?? stored), ...patch })),
  };

  const save = async (): Promise<void> => {
    if (!changed || invalid.length > 0) return;
    setError(null);
    try {
      await update.mutateAsync({ id: environment.id, updates: { config } });
      // Anything typed while this was in flight is a newer draft, and is kept.
      setDraft((current) => (current === draft ? null : current));
    } catch (caught) {
      setError(resolveApiErrorMessage(caught, labels.saveFailed));
    }
  };

  return (
    <EntityPanel
      testId="ssh-panel"
      icon={<Terminal size={ICON_MD} />}
      title={labels.title}
      description={labels.description}
    >
      {environment.status.sshFailureReason ? (
        <Callout tone="warning" data-testid="ssh-failure-reason">
          {labels.reason[environment.status.sshFailureReason]}
        </Callout>
      ) : null}

      <SshField
        field="host"
        {...fieldProps}
        error={invalid.includes('host') ? labels.hostInvalid : undefined}
      />
      {/* Only the two short values share a line: half of a card cuts a host name or a path. */}
      <div className="grid gap-2 sm:grid-cols-2">
        <SshField field="user" {...fieldProps} markOptional />
        <SshField field="port" {...fieldProps} markOptional />
      </div>
      <SshField field="identityFile" {...fieldProps} markOptional />

      <div className="space-y-1">
        <SshField field="remoteRuntimePath" {...fieldProps} markOptional />
        <p className="text-xs text-fg-muted">
          {formatMessage(labels.runtimePathHint, { path: DEFAULT_SSH_RUNTIME_PATH })}
        </p>
      </div>

      {error ? (
        <Callout tone="danger" role="alert">
          {error}
        </Callout>
      ) : null}

      <Button
        variant="secondary"
        disabled={!changed || invalid.length > 0}
        loading={update.isPending}
        onClick={() => void save()}
      >
        {labels.save}
      </Button>

      {config.host ? <SshPreflight config={config} /> : null}
    </EntityPanel>
  );
}

function SshPreflight({ config }: { readonly config: SshEnvironmentConfig }) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.entities.ssh;
  const preflight = sshPreflightCommands(config);

  return (
    <CommandGroup title={labels.preflightTitle} hint={labels.preflightHint}>
      <CopyLine label={labels.preflightReach} value={preflight.reach} />
      <CopyLine label={labels.preflightRuntime} value={preflight.runtime} />
    </CommandGroup>
  );
}
