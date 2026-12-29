/**
 * One resource, in full: its distinct versions first, then who reads which.
 *
 * Content before coverage is deliberate. With no canonical copy the first
 * question is "what are my options?", and the replication count sitting next to
 * the modification time is what makes the common trap visible — the newest
 * version is frequently the one held in only one place.
 */

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments/values';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { LibraryResource, PropagationSourceGroup } from '@mangostudio/shared/library';
import { useQueries } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';

import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { MicroLabel } from '@/components/ui/MicroLabel';
import { EnvironmentScopeNotice } from '@/features/environments/components/EnvironmentScopeNotice';
import { useEnvironmentScope } from '@/features/environments/use-environment-scope';
import { libraryMessages } from '@/features/library/library-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_SM } from '@/lib/icon-sizes';
import { ApiError } from '@/lib/utils';

import { hashPrefix, libraryKindPath, validInstances } from '../format';
import { useCandidateLocations } from '../hooks/use-candidate-locations';
import {
  libraryEnvironmentSearch,
  libraryLocationsQueryOptions,
  libraryResourceQueryOptions,
  libraryTargetsQueryOptions,
} from '../queries';
import { ContentGroupList } from './ContentGroupList';
import { CoverageList } from './CoverageList';
import { InlineNote } from './InlineNote';
import { InstanceDiff } from './InstanceDiff';
import { KeptDifferentNotice } from './KeptDifferentNotice';
import { LibraryPageState } from './LibraryPageState';
import { PropagationWizard } from './PropagationWizard';
import { RemovalWizard } from './RemovalWizard';

/** Copies that differ, or cannot be compared, are the ones worth a second look. */
const DIVERGENCE_BADGE: Readonly<
  Record<LibraryResource['divergence'], 'neutral' | 'success' | 'warning'>
> = {
  single: 'neutral',
  uniform: 'success',
  divergent: 'warning',
  'not-comparable': 'neutral',
  incomparable: 'warning',
};

export function ResourceDetail({
  resourceKey,
  initialCompare = false,
}: {
  readonly resourceKey: string;
  /**
   * Opens the version comparison on arrival, for links that mean "show me what
   * differs" — the workspace hub's divergence card is the first of them.
   */
  readonly initialCompare?: boolean;
}) {
  const { t } = useI18n(libraryMessages);
  const l = t.library;
  const scope = useEnvironmentScope();
  const navigate = useNavigate();
  const isLocal = scope.environmentId === LOCAL_ENVIRONMENT_ID;
  const [comparing, setComparing] = useState(initialCompare);
  const [propagating, setPropagating] = useState(false);
  const [removing, setRemoving] = useState(false);

  // Every one of these is about the machine that was selected when it opened.
  // Without this, switching away only hides them, and switching back re-opens a
  // wizard over a different environment's instances.
  useEffect(() => {
    setComparing(false);
    setPropagating(false);
    setRemoving(false);
  }, [scope.environmentId]);

  const [resourceQuery, locationsQuery, targetsQuery] = useQueries({
    queries: [
      libraryResourceQueryOptions(resourceKey, scope.environmentId),
      libraryLocationsQueryOptions(scope.environmentId),
      libraryTargetsQueryOptions(),
    ],
  });

  const resource = resourceQuery.data;
  const locations = useMemo(() => locationsQuery.data ?? [], [locationsQuery.data]);
  const locationLabel = useMemo(
    () => (locationId: string) =>
      locations.find((candidate) => candidate.id === locationId)?.path ?? locationId,
    [locations]
  );

  const groups = useMemo(
    () => (resource ? contentGroupsOf(resource, scope.environmentId) : []),
    [resource, scope.environmentId]
  );
  const candidates = useCandidateLocations(locations, resource?.ref.kind);

  if (scope.environment && !scope.permitsLibrary) {
    return (
      <EnvironmentScopeNotice
        environment={scope.environment}
        reason="not-permitted"
        surface="library"
      />
    );
  }

  if (resourceQuery.isPending) return <LibraryPageState variant="loading" />;
  const notFound =
    resourceQuery.error instanceof ApiError && resourceQuery.error.code === ERROR_CODES.NOT_FOUND;
  // Removing the last copy makes the refetch answer "not found", and the wizard
  // still holds the result with its Undo. So an open wizard keeps the page.
  const wizardOpen = propagating || removing;
  // A failed refetch keeps the page too. Only the hub saying the resource is
  // gone takes a loaded one away.
  if (!resource || (notFound && !wizardOpen)) {
    return scope.environment && !scope.isConnected ? (
      <EnvironmentScopeNotice
        environment={scope.environment}
        reason="disconnected"
        surface="library"
      />
    ) : (
      <LibraryPageState
        variant="error"
        title={notFound ? l.detail.notFound : l.detail.loadError}
        onRetry={() => void resourceQuery.refetch()}
      />
    );
  }

  if (!isLocal && scope.environment && !scope.isConnected && !wizardOpen) {
    return (
      <EnvironmentScopeNotice
        environment={scope.environment}
        reason="disconnected"
        surface="library"
      />
    );
  }

  const invalid = resource.instances.filter((instance) => !instance.valid);
  const closeRemoval = () => {
    setRemoving(false);
    // The resource is gone, so this page has nothing left to show but an error.
    if (notFound) {
      void navigate({
        to: libraryKindPath(resource.ref.kind),
        search: libraryEnvironmentSearch(scope.environmentId),
      });
    }
  };

  return (
    <div className="space-y-6" data-testid="resource-detail" data-resource-key={resource.key}>
      {resourceQuery.error && !notFound && (
        <LibraryPageState
          variant="error"
          title={l.detail.loadError}
          onRetry={() => void resourceQuery.refetch()}
        />
      )}
      {/* The way back sits on its own line above the header, so the actions
          stay beside the name they act on — or wrap under it on a phone —
          rather than sharing a line with a 12px link. */}
      <div className="space-y-3">
        <Link
          to={libraryKindPath(resource.ref.kind)}
          search={libraryEnvironmentSearch(scope.environmentId)}
          className="inline-flex items-center gap-1.5 text-fg-muted text-xs hover:text-fg"
        >
          <ArrowLeft size={ICON_SM} aria-hidden="true" />
          {l.detail.back}
        </Link>
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            {/* The name, not the `kind:name` id: the kind is stated once, on the
                line below, and a second page-level heading under the umbrella's
                would outrank the page it sits in. It is a `text-base` section
                title; the groups under it are micro-labels, as in the Backups
                page, so the name is always the largest thing below the page's
                own title. */}
            <h2 className="font-semibold text-base text-fg">{resource.ref.slug}</h2>
            <p className="flex flex-wrap items-center gap-2 text-fg-muted text-sm">
              {l.kinds[resource.ref.kind]}
              <Badge
                variant={resource.keptDifferent ? 'neutral' : DIVERGENCE_BADGE[resource.divergence]}
              >
                {l.divergence[resource.divergence]}
              </Badge>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {candidates.isDetecting && (
              <span className="text-fg-muted text-xs" data-testid="detecting-agents">
                {l.locationSettings.detecting}
              </span>
            )}
            <Button
              variant="secondary"
              onClick={() => setRemoving(true)}
              disabled={!candidates.isResolved}
              data-testid="remove-resource"
            >
              {l.detail.remove}
            </Button>
            <Button onClick={() => setPropagating(true)} disabled={!candidates.isResolved}>
              {l.detail.propagate}
            </Button>
          </div>
        </header>
      </div>

      {resource.keptDifferent && <KeptDifferentNotice resourceKey={resource.key} />}
      {resource.divergence === 'not-comparable' && (
        <Callout tone="neutral" data-testid="not-comparable">
          {l.detail.notComparable}
        </Callout>
      )}
      {resource.divergence === 'incomparable' && (
        <Callout tone="warning" data-testid="incomparable">
          {l.detail.incomparable}
        </Callout>
      )}

      <section className="space-y-3">
        <MicroLabel as="h3">{l.detail.contentHeading}</MicroLabel>
        {groups.length === 0 ? (
          <p className="text-fg-muted text-sm">{l.detail.notFound}</p>
        ) : (
          <ContentGroupList groups={groups} locationLabel={locationLabel} />
        )}

        {/* Files of different vendors, settings and hooks, have nothing to compare line by line,
            and the hub does not hand out their content: they can hold keys. */}
        {groups.length >= 2 && resource.divergence === 'divergent' && (
          <div className="space-y-3">
            <Button variant="secondary" size="sm" onClick={() => setComparing((open) => !open)}>
              {comparing
                ? l.detail.compareHide
                : compareLabel(
                    l.detail.compare,
                    hashPrefix(groups[0].contentHash),
                    hashPrefix(groups[1].contentHash)
                  )}
            </Button>
            {comparing && (
              <InstanceDiff
                resourceKey={resource.key}
                kind={resource.ref.kind}
                left={{
                  locationId: groups[0].contentLocationId,
                  contentHash: groups[0].contentHash,
                }}
                right={{
                  locationId: groups[1].contentLocationId,
                  contentHash: groups[1].contentHash,
                }}
                whitespaceOnly={resource.whitespaceOnlyDivergence}
                environmentId={scope.environmentId}
              />
            )}
            {groups.length > 2 && <p className="text-fg-muted text-xs">{l.detail.compareSelect}</p>}
          </div>
        )}
      </section>

      {invalid.length > 0 && (
        <Callout tone="danger" data-testid="invalid-instances">
          <ul className="space-y-1">
            {invalid.map((instance) => (
              <li key={instance.locationId}>
                {formatMessage(l.detail.invalidInstance, {
                  location: locationLabel(instance.locationId),
                })}
                {instance.valid === false && ` — ${l.invalidReason[instance.invalidReason]}`}
              </li>
            ))}
          </ul>
        </Callout>
      )}

      <section className="space-y-3">
        <MicroLabel as="h3">{l.detail.coverageHeading}</MicroLabel>
        <CoverageList resource={resource} locationLabel={locationLabel} />
        {targetsQuery.isError && <InlineNote tone="danger">{l.matrix.loadError}</InlineNote>}
      </section>

      {propagating && (
        <PropagationWizard
          resourceKeys={[resource.key]}
          locationIds={candidates.locationIds}
          environmentId={scope.environmentId}
          onClose={() => setPropagating(false)}
        />
      )}

      {removing && (
        <RemovalWizard
          resourceKeys={[resource.key]}
          locationIds={candidates.locationIds}
          environmentId={scope.environmentId}
          onClose={closeRemoval}
        />
      )}
    </div>
  );
}

/**
 * The compare button's label with its two hash prefixes in mono, as the version
 * rows above it print them: the template is split at its placeholders, so the
 * words stay in the interface font and only the identifiers change face.
 *
 * // Usage: compareLabel(l.detail.compare, '44ef9a', 'c3d457') // Compare 44ef9a… ↔ c3d457…
 */
function compareLabel(template: string, left: string, right: string): ReactNode[] {
  const hashes: Readonly<Record<string, string>> = { '{left}': left, '{right}': right };
  return template
    .split(/(\{left\}|\{right\})/)
    .filter((part) => part.length > 0)
    .map((part) =>
      part in hashes ? (
        <span key={part} className="font-mono text-xs">
          {hashes[part]}…
        </span>
      ) : (
        part
      )
    );
}

/**
 * Rebuilds the propagation source-group shape from a plain resource, so the
 * detail view and the wizard render versions through one component. Only
 * readable copies join a group: an unreadable one has no content to compare and
 * is reported separately.
 */
function contentGroupsOf(
  resource: LibraryResource,
  environmentId: string
): PropagationSourceGroup[] {
  const instances = validInstances(resource);
  return resource.contentGroups.flatMap((group) => {
    const members = instances.filter((instance) => group.locationIds.includes(instance.locationId));
    // The copy `contentHash` belongs to, which is the one to read.
    const files = members.filter((instance) => instance.contentHash === group.contentHash);
    if (files.length === 0) return [];
    const locationIds = members.map((instance) => instance.locationId).sort();
    return [
      {
        contentHash: group.contentHash,
        placements: locationIds.map((locationId) => ({ environmentId, locationId })),
        instanceCount: members.length,
        formats: [...new Set(files.map((instance) => instance.format))].sort(),
        newestModifiedAtMs: Math.max(...members.map((instance) => instance.modifiedAtMs)),
        sizeBytes: files[0].sizeBytes,
        contentLocationId: files[0].locationId,
        // The detail view describes one machine, so every group on it is that
        // machine's. The wizard is where copies from several machines meet.
        contentEnvironmentId: environmentId,
        contentPath: files[0].path,
      },
    ];
  });
}
