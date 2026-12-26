/**
 * The pairing half of a dial-in environment card: the address the runtime
 * dials, the credential it presents, and the commands to run on that machine.
 *
 * A token is readable exactly once. The panel therefore holds the issued string
 * in local state and says so plainly, rather than offering a "show token"
 * affordance the server could never honour.
 */

import type { RuntimePairingStatus } from '@mangostudio/shared/environments';
import { KeyRound, RefreshCw, Trash2 } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { environmentsMessages } from '@/features/environments/environments-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_MD } from '@/lib/icon-sizes';
import { resolveApiErrorMessage } from '@/lib/utils';

import {
  useIssueRuntimePairingMutation,
  useRevokeRuntimePairingMutation,
  useRuntimeLifecycleQuery,
  useRuntimePairingQuery,
} from '../queries';
import { runtimeShellCommands } from '../runtime-command';
import { CommandGroup, EntityPanel } from './EntityPanel';
import { ServiceInstallStep, ShellCommandLines } from './ShellCommandLines';

interface RuntimePairingPanelProps {
  readonly environmentId: string;
}

export function RuntimePairingPanel({ environmentId }: RuntimePairingPanelProps) {
  const { t, locale } = useI18n(environmentsMessages);
  const labels = t.environments.entities.pairing;
  const pairing = useRuntimePairingQuery(environmentId, true);
  const issue = useIssueRuntimePairingMutation(environmentId);
  const revoke = useRevokeRuntimePairingMutation(environmentId);
  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const status: RuntimePairingStatus | undefined = pairing.data;
  const busy = issue.isPending || revoke.isPending;

  const runIssue = async () => {
    setError(null);
    try {
      setIssuedToken((await issue.mutateAsync()).token);
    } catch (caught) {
      setError(resolveApiErrorMessage(caught, labels.issueFailed));
    }
  };

  const runRevoke = async () => {
    if (!window.confirm(labels.revokeConfirm)) return;
    setError(null);
    try {
      await revoke.mutateAsync();
      setIssuedToken(null);
    } catch (caught) {
      setError(resolveApiErrorMessage(caught, labels.revokeFailed));
    }
  };

  return (
    <EntityPanel
      testId="runtime-pairing-panel"
      icon={<KeyRound size={ICON_MD} />}
      title={labels.title}
      description={labels.description}
    >
      {status?.endpoint ? null : <Callout tone="warning">{labels.endpointUnset}</Callout>}

      {status?.token ? (
        <p className="text-xs text-fg-muted">
          {status.token.lastSeenAt
            ? formatMessage(labels.lastSeen, {
                when: new Date(status.token.lastSeenAt).toLocaleString(locale),
              })
            : labels.neverSeen}
        </p>
      ) : (
        <p className="text-xs text-fg-muted">{labels.noToken}</p>
      )}

      {issuedToken ? (
        <SetupSteps
          endpoint={status?.endpoint ?? null}
          token={issuedToken}
          environmentId={environmentId}
        />
      ) : null}

      {error ? (
        <Callout tone="danger" role="alert">
          {error}
        </Callout>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" onClick={() => void runIssue()} disabled={busy}>
          <RefreshCw size={ICON_MD} />
          {status?.token ? labels.rotate : labels.issue}
        </Button>
        {status?.token ? (
          <Button
            variant="subtle-danger"
            size="sm"
            onClick={() => void runRevoke()}
            disabled={busy}
          >
            <Trash2 size={ICON_MD} />
            {labels.revoke}
          </Button>
        ) : null}
      </div>
    </EntityPanel>
  );
}

/**
 * The command to run on the target machine, in both shells a target machine
 * plausibly has. The token never becomes an argument: a command line is
 * readable by every process on that machine, and this one is shown once.
 *
 * Two forms rather than one, because `printf %s '…' |` is not a command
 * `cmd.exe` or PowerShell has — a Windows operator following the POSIX line
 * gets a parse error, not a paired machine. PowerShell sets the documented
 * environment variable instead of piping, which keeps the secret out of argv
 * the same way and off the pipeline's newline handling.
 *
 * The runtime panel above prints the steps before this one. The service comes
 * after it, because `service install` refuses until `connect` has stored the
 * address and the token.
 */
function SetupSteps({
  endpoint,
  token,
  environmentId,
}: {
  readonly endpoint: string | null;
  readonly token: string;
  readonly environmentId: string;
}) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.entities.pairing;
  const lifecycle = useRuntimeLifecycleQuery(environmentId, true);
  const shells = runtimeShellCommands(lifecycle.data?.manualCommands);
  // Always `ws` or `wss`: a runtime from an older release dials nothing else.
  const target =
    endpoint ??
    `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${labels.endpointPlaceholder}/api/runtime`;
  const connectCommand = {
    posix: (runtime: string) =>
      `printf %s '${token}' | ${runtime} connect --hub ${target} --token -`,
    windows: (runtime: string) =>
      `$env:MANGOSTUDIO_RUNTIME_TOKEN='${token}'; ${runtime} connect --hub ${target}`,
  };

  return (
    <CommandGroup title={labels.tokenIssued}>
      <Callout tone="warning">{labels.tokenOnce}</Callout>
      <ShellCommandLines
        label={labels.stepConnect}
        powerShellLabel={labels.stepConnectPowerShell}
        shells={shells}
        command={({ shell, runtime }) => connectCommand[shell](runtime)}
      />
      <ServiceInstallStep
        shells={shells}
        label={labels.stepService}
        powerShellLabel={labels.stepConnectPowerShell}
        hint={labels.serviceHint}
      />
    </CommandGroup>
  );
}
