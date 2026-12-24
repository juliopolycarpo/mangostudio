/**
 * The frame of a tab that describes one machine: its header, then either the
 * reason there is nothing to describe or the tab's own content.
 *
 * The order is the point. Consent comes first, because a machine that forbids
 * probing never answers; and a failed load on a machine that is not connected
 * is reported as that, not as an error to retry.
 *
 * Picking another machine starts its content from nothing. An install running on
 * the machine left behind finishes there, and no later step of its chain starts:
 * nobody would see it run.
 */

import { Fragment, type ReactNode } from 'react';

import type { EnvironmentScope } from '../use-environment-scope';
import { EnvironmentPageState } from './EnvironmentPageState';
import { EnvironmentScopeNotice } from './EnvironmentScopeNotice';

interface ScopedEnvironmentPageProps {
  readonly scope: EnvironmentScope;
  readonly header: ReactNode;
  /** Still waiting, with nothing to show yet. */
  readonly loading: boolean;
  /** Failed, with nothing to show. */
  readonly failed: boolean;
  readonly onRetry: () => void;
  readonly children: ReactNode;
}

export function ScopedEnvironmentPage({
  scope,
  header,
  loading,
  failed,
  onRetry,
  children,
}: ScopedEnvironmentPageProps) {
  const content = () => {
    if (scope.environment && !scope.permitsProbing) {
      return <EnvironmentScopeNotice environment={scope.environment} reason="not-permitted" />;
    }
    if (loading) return <EnvironmentPageState variant="loading" />;
    if (failed) {
      return scope.environment && !scope.isConnected ? (
        <EnvironmentScopeNotice environment={scope.environment} reason="disconnected" />
      ) : (
        <EnvironmentPageState variant="error" onRetry={onRetry} />
      );
    }
    return children;
  };

  return (
    <div className="space-y-4">
      {header}
      {/* Two machines have the same runtimes and agents, so without the key a card
          would carry its install, or its failed probe, to the machine picked next. */}
      <Fragment key={scope.environmentId}>{content()}</Fragment>
    </div>
  );
}
