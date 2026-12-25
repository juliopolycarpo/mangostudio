/**
 * One toolchain, compact: which version actually runs and whether that is fine.
 *
 * The version shown is the effective one — the binary a shell would reach —
 * never the newest installed, because the strip exists to answer "what runs"
 * and the Toolchains tab is where the other installations are accounted for.
 */

import type { RuntimeStatus } from '@mangostudio/shared/environments';

import { useI18n } from '@/hooks/use-i18n';

import { environmentsMessages } from '../environments-i18n';
import { effectiveInstallation, versionLabel } from '../format';
import { HealthBadge } from './HealthBadge';
import { ToolCard } from './ToolCard';

export function OverviewToolchainCard({ status }: { readonly status: RuntimeStatus }) {
  const { t } = useI18n(environmentsMessages);
  const e = t.environments;
  const { installation } = effectiveInstallation(status);

  return (
    <ToolCard
      kind="runtime"
      id={status.id}
      avatarSize="sm"
      density="compact"
      testId="overview-toolchain-card"
      dataAttributes={{ 'data-runtime-id': status.id }}
      subtitle={
        <p className="truncate font-mono text-xs text-fg-muted">
          {installation ? versionLabel(t, installation.version) : e.agents.notInstalled}
        </p>
      }
      actions={<HealthBadge health={status.health} />}
    />
  );
}
