import type { GithubUnavailableState } from '@mangostudio/shared/github';
import type { UseQueryResult } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { Callout } from '@/components/ui/Callout';
import { EmptyState } from '@/components/ui/EmptyState';
import { Spinner } from '@/components/ui/Spinner';
import { githubMessages } from '@/features/github/github-i18n';
import { useI18n } from '@/hooks/use-i18n';

import { GithubNotConnected } from './GithubNotConnected';

/**
 * The loading / error / not-connected / empty ladder every list climbs.
 *
 * One component because every list degrades identically, and two copies of this
 * ladder is two places for the not-connected branch to drift — the same
 * reasoning that made the four unavailable states one shared union in the
 * contract.
 *
 * `EmptyState` for loading rather than a skeleton: that is the rail's idiom,
 * and `HubSkeletonLines` belongs to the home hub.
 */
export function GithubListGate<TOk extends { state: 'ok' }>({
  query,
  errorLabel,
  emptyLabel,
  emptyIcon,
  children,
}: {
  readonly query: UseQueryResult<TOk | GithubUnavailableState, Error>;
  readonly errorLabel: string;
  readonly emptyLabel: string;
  /** What the empty list is a list of, so an empty issue list does not wear a pull request. */
  readonly emptyIcon: ReactNode;
  readonly children: (payload: TOk) => ReactNode[];
}) {
  const { t } = useI18n(githubMessages);

  if (query.isPending) {
    return <EmptyState icon={<Spinner />} title={t.github.loading} className="min-h-24 py-4" />;
  }
  const loadError = query.isError ? <Callout tone="danger" title={errorLabel} /> : null;
  if (!query.data) return loadError;
  if (query.data.state !== 'ok') return <GithubNotConnected state={query.data.state} />;

  const rows = children(query.data as TOk);
  return (
    <>
      {loadError}
      {rows.length === 0 ? (
        <EmptyState icon={emptyIcon} title={emptyLabel} className="min-h-24 py-4" />
      ) : (
        <ul className="space-y-0.5">{rows}</ul>
      )}
    </>
  );
}
