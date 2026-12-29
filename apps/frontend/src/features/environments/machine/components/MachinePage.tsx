/**
 * "This machine": the hub process serving this page, whether a service keeps
 * it alive, the install around it, doctor, and the log tail.
 *
 * The page is about the process it talks to, so an action that succeeds makes
 * the server go away for a moment. The status query keeps polling through
 * that and the banner says so; the page never pretends the old process is
 * still the one answering.
 */

import type { MachineActionResponse, MachineServiceAction } from '@mangostudio/shared/machine';
import { useState } from 'react';

import { Callout } from '@/components/ui/Callout';
import { useToast } from '@/components/ui/Toast';
import { environmentsMessages } from '@/features/environments/environments-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

import { EnvironmentPageState } from '../../components/EnvironmentPageState';
import { EnvironmentScopeHeader } from '../../components/EnvironmentScopeHeader';
import type { MachineActionResult } from '../api';
import { refusalMessage } from '../format';
import {
  useChangeMachineServiceMutation,
  useMachineStatus,
  useMachineUpdate,
  useRestartMachineMutation,
} from '../queries';
import { DoctorSection } from './DoctorSection';
import { HubProcessCard } from './HubProcessCard';
import { InstallFactsCard } from './InstallFactsCard';
import { LogTail } from './LogTail';
import { ServiceCard } from './ServiceCard';
import { UpdateCard } from './UpdateCard';

export function MachinePage() {
  const { t } = useI18n(environmentsMessages);
  const m = t.environments.machine;
  const { toast } = useToast();
  const status = useMachineStatus();
  const update = useMachineUpdate();
  const restart = useRestartMachineMutation();
  const service = useChangeMachineServiceMutation();
  // `pid` is the process that accepted the action: the sentence is about it.
  const [notice, setNotice] = useState<{ text: string; pid: number | null } | null>(null);

  /** The accepted action worded here, since the hub does not know this locale. */
  const acceptedNotice = (response: MachineActionResponse): string => {
    const accepted = m.actions.accepted;
    return formatMessage(accepted[response.outcome], {
      unit: response.unit ?? accepted.unnamedUnit,
    });
  };

  const settle = (pid: number | null) => (result: MachineActionResult) => {
    if (result.outcome === 'accepted') {
      setNotice({ text: acceptedNotice(result.response), pid });
      status.expectChange();
      return;
    }
    // The reason is a code; the sentence is the dictionaries'. The API's own
    // wording of it is English whatever the reader's locale.
    toast(refusalMessage(t, result), 'error');
  };
  const fail = () => toast(m.actions.failed, 'error');

  // Read at the click: by the time the answer is handled, its successor may
  // already be the one reporting.
  const servingPid = status.data?.hub.pid ?? null;
  const onRestart = () =>
    restart.mutate(undefined, { onSuccess: settle(servingPid), onError: fail });
  const onService = (action: MachineServiceAction) =>
    service.mutate(action, { onSuccess: settle(servingPid), onError: fail });

  const header = (
    <EnvironmentScopeHeader
      description={m.description}
      onRefresh={() => void status.refetch()}
      refreshing={status.isFetching && Boolean(status.data)}
    />
  );

  if (status.isPending && !status.data) {
    return (
      <div className="space-y-4">
        {header}
        <EnvironmentPageState variant="loading" />
      </div>
    );
  }

  if (!status.data) {
    return (
      <div className="space-y-4">
        {header}
        {status.awaitingChange ? (
          <EnvironmentPageState variant="loading" title={m.reconnecting} />
        ) : (
          <EnvironmentPageState variant="error" onRetry={() => void status.refetch()} />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {header}

      {/* 24px between cards, as on the Toolchains and Agents tabs. */}
      <div className="space-y-6">
        {/* Gone once another process answers; a wait that ends without a change
            keeps it, and while waiting it gains a suffix. */}
        {notice && notice.pid === status.data.hub.pid && (
          <Callout tone="info" title={notice.text} data-testid="machine-notice">
            {status.awaitingChange && status.error ? m.reconnecting : null}
          </Callout>
        )}

        <div className="grid gap-6 lg:grid-cols-2">
          <HubProcessCard
            status={status.data}
            isRestarting={restart.isPending}
            onRestart={onRestart}
          />
          <ServiceCard
            status={status.data}
            isPending={service.isPending}
            onInstall={() => onService('install')}
            onUninstall={() => onService('uninstall')}
          />
        </div>

        {/* Nothing while the query is pending or failed: the update card is
            extra context on top of a page that already works without it, not
            something worth a loading state of its own. */}
        {update.data && <UpdateCard status={update.data} onUpgraded={status.expectChange} />}

        <InstallFactsCard status={status.data} />
        <DoctorSection />
        <LogTail />
      </div>
    </div>
  );
}
