/**
 * Agents screen: one card per agent CLI target, on the machine the scope picker
 * names.
 */

import { useI18n } from '@/hooks/use-i18n';

import { environmentsMessages } from '../environments-i18n';
import { useAgentCliStatuses, useInstallRecipes } from '../hooks/use-runtime-status';
import { useEnvironmentScope } from '../use-environment-scope';
import { AgentCliCard } from './AgentCliCard';
import { EnvironmentPageState } from './EnvironmentPageState';
import { EnvironmentScopeHeader } from './EnvironmentScopeHeader';
import { ScopedEnvironmentPage } from './ScopedEnvironmentPage';

export function AgentsPage() {
  const { t } = useI18n(environmentsMessages);
  const e = t.environments;
  const scope = useEnvironmentScope();
  const agents = useAgentCliStatuses(scope.environmentId);
  const recipes = useInstallRecipes(scope.environmentId);

  const header = (
    <EnvironmentScopeHeader
      description={e.agents.description}
      scope={scope}
      onRefresh={() => void agents.refetch()}
    />
  );

  const statuses = agents.data ?? [];

  return (
    <ScopedEnvironmentPage
      scope={scope}
      header={header}
      loading={agents.isPending && !agents.data}
      failed={Boolean(agents.error) && !agents.data}
      onRetry={() => void agents.refetch()}
    >
      {statuses.length === 0 ? (
        <EnvironmentPageState variant="empty" title={e.agents.empty} hint={e.agents.emptyHint} />
      ) : (
        <div className="space-y-6">
          {statuses.map((status) => (
            <AgentCliCard
              key={status.targetId}
              status={status}
              recipes={recipes.data ?? []}
              environmentId={scope.environmentId}
            />
          ))}
        </div>
      )}
    </ScopedEnvironmentPage>
  );
}
