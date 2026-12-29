/**
 * Step 1 — which copies go.
 *
 * Every location the preview looked at appears, including the ones with nothing
 * to remove: "there is no copy here" is an answer, and hiding the row leaves the
 * user wondering whether the location was even checked. Nothing is pre-checked,
 * because the safe state is keeping everything.
 *
 * Rows are grouped by machine for the same reason the destination step is: one
 * location label names a different directory on each machine, and a delete form
 * is the last place ambiguity about *where* belongs.
 */

import type {
  LibraryLocationId,
  RemovalLocation,
  RemovalPreview,
  RemovalPreviewEntry,
} from '@mangostudio/shared/library';
import { Server } from 'lucide-react';

import { Callout } from '@/components/ui/Callout';
import { libraryMessages } from '@/features/library/library-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { usePlural } from '@/hooks/use-plural';
import { formatMessage, formatRelativeTime } from '@/lib/i18n-format';
import { ICON_SM } from '@/lib/icon-sizes';
import { cn } from '@/lib/utils';

import { hashPrefix, resourceKeyLabel } from '../format';
import {
  eliminatedGroups,
  isRemovable,
  type RemovalDraft,
  removalKey,
  versionOf,
} from '../removal';
import { BlockedReason } from './BlockedReason';
import { ChoiceRow } from './ChoiceRow';
import { InlineNote } from './InlineNote';

interface RemovalLocationStepProps {
  readonly preview: RemovalPreview;
  readonly draft: RemovalDraft;
  readonly environmentName: (environmentId: string) => string;
  readonly onToggle: (
    resourceKey: string,
    environmentId: string,
    locationId: LibraryLocationId
  ) => void;
}

/** Copies per machine, in the order the preview reported them. */
function byEnvironment(locations: readonly RemovalLocation[]): [string, RemovalLocation[]][] {
  const grouped = new Map<string, RemovalLocation[]>();
  for (const location of locations) {
    const existing = grouped.get(location.environmentId);
    if (existing) existing.push(location);
    else grouped.set(location.environmentId, [location]);
  }
  return [...grouped];
}

export function RemovalLocationStep({
  preview,
  draft,
  environmentName,
  onToggle,
}: RemovalLocationStepProps) {
  const { t } = useI18n(libraryMessages);
  const l = t.library;
  const eliminated = eliminatedGroups(preview, draft);

  return (
    <div className="space-y-4" data-testid="removal-location-step">
      <p className="text-fg-muted text-sm">{l.removal.locationsDescription}</p>

      {preview.staleStagedRemovals.length > 0 && (
        <Callout tone="warning" title={l.removal.staleStaged} data-testid="stale-staged-removals">
          <ul className="space-y-0.5">
            {preview.staleStagedRemovals.map((leftover) => (
              <li
                key={`${leftover.environmentId}:${leftover.path}`}
                className="break-all font-mono text-micro"
              >
                {environmentName(leftover.environmentId)} · {leftover.path}
              </li>
            ))}
          </ul>
        </Callout>
      )}

      {preview.entries.map((entry) => (
        <section key={entry.resourceKey} className="space-y-2" data-testid="removal-entry">
          <h3 className="font-semibold text-fg text-sm">{entry.ref.slug}</h3>
          {entry.locations.length === 0 ? (
            <p className="text-fg-muted text-sm">{l.removal.noLocations}</p>
          ) : (
            byEnvironment(entry.locations).map(([environmentId, locations]) => (
              <div
                key={environmentId}
                className="space-y-1.5"
                data-testid="removal-machine"
                data-environment-id={environmentId}
              >
                <p className="flex items-center gap-2 font-medium text-fg-muted text-xs">
                  <Server size={ICON_SM} aria-hidden="true" />
                  {environmentName(environmentId)}
                </p>
                {locations.map((location) => (
                  <RemovalRow
                    key={`${location.environmentId}:${location.locationId}`}
                    entry={entry}
                    location={location}
                    draft={draft}
                    // Set only on a marked copy whose version goes altogether.
                    lostCopies={
                      eliminated.find((group) => group.locations.includes(location))?.locations
                        .length
                    }
                    onToggle={onToggle}
                  />
                ))}
              </div>
            ))
          )}
        </section>
      ))}
    </div>
  );
}

function RemovalRow({
  entry,
  location,
  draft,
  lostCopies,
  onToggle,
}: {
  readonly entry: RemovalPreviewEntry;
  readonly location: RemovalLocation;
  readonly draft: RemovalDraft;
  readonly lostCopies: number | undefined;
  readonly onToggle: (
    resourceKey: string,
    environmentId: string,
    locationId: LibraryLocationId
  ) => void;
}) {
  const { t, locale } = useI18n(libraryMessages);
  const l = t.library;
  const plural = usePlural();
  const removable = isRemovable(location);
  const checked = draft.removing.has(
    removalKey(entry.resourceKey, location.environmentId, location.locationId)
  );
  const version = versionOf(location);
  const facts = [
    ...(version ? [formatMessage(l.removal.version, { hash: `${hashPrefix(version)}…` })] : []),
    ...(location.modifiedAtMs !== undefined
      ? [
          formatMessage(l.detail.modified, {
            when: formatRelativeTime(location.modifiedAtMs, locale),
          }),
        ]
      : []),
    ...(location.operation === 'absent' ? [l.removal.absent] : []),
  ];

  return (
    <ChoiceRow
      control="checkbox"
      bordered
      firstLine="xs"
      row={{
        'data-testid': 'removal-row',
        'data-environment-id': location.environmentId,
        'data-location-id': location.locationId,
        'data-operation': location.operation,
      }}
      checked={checked && removable}
      // Nothing else can be removed here, and the apply route rejects the
      // attempt outright, so the control is disabled rather than merely warned about.
      disabled={!removable}
      onChange={() => onToggle(entry.resourceKey, location.environmentId, location.locationId)}
    >
      <span className="block space-y-1">
        <span
          className={cn(
            'block break-all font-mono text-xs',
            removable ? 'text-fg' : 'text-fg-muted'
          )}
        >
          {location.path ?? location.locationId}
        </span>
        {facts.length > 0 && (
          <span className="block text-fg-muted text-xs">{facts.join(' · ')}</span>
        )}

        {/*
          Divergent copies are not interchangeable, and the minority version is
          often the newest work. Saying so is the whole point of the row.
        */}
        {lostCopies !== undefined && (
          <InlineNote tone="info" data-testid="eliminates-group">
            {plural(
              { one: l.removal.eliminatesGroupOne, other: l.removal.eliminatesGroupOther },
              lostCopies,
              { hash: `${hashPrefix(version ?? '')}…` }
            )}
          </InlineNote>
        )}

        {location.removesWith && (
          <InlineNote tone="info" data-testid="removes-with">
            {formatMessage(l.removal.removesWith, {
              paths: location.removesWith
                // A location says enough for another copy of this resource only.
                .map(({ path, resourceKey }) =>
                  resourceKey === entry.resourceKey
                    ? path
                    : `${path} (${resourceKeyLabel(resourceKey, l.kinds)})`
                )
                .join(', '),
            })}
          </InlineNote>
        )}

        {location.blockedReason && (
          <span className="block">
            <BlockedReason reason={location.blockedReason} paths={location.reasonPaths} />
          </span>
        )}
      </span>
    </ChoiceRow>
  );
}
