/**
 * Step 2 — where the chosen versions get written.
 *
 * The single most useful thing this step can say is that one location serves
 * two targets. Checking `agents-skills` already satisfies both MangoStudio and
 * Codex; a user who does not know that will also check `codex-skills` and walk
 * away with a second copy they now have to keep in sync.
 *
 * Machines come first in the hierarchy, targets second. `~/.claude/skills` names
 * a different directory on every machine the user has, so a flat list of
 * locations would put several distinct destinations under one label — and the
 * one thing a cross-machine write must never be is ambiguous about where it
 * lands. A machine that cannot be reached is listed and unselectable, with the
 * reason, rather than omitted: absent reads as "you do not have that machine".
 */

import type {
  LibraryLocationId,
  LibraryLocationStatus,
  LibraryTargetId,
  PropagationPreview,
} from '@mangostudio/shared/library';
import { Link } from '@tanstack/react-router';
import { Server } from 'lucide-react';
import { useMemo, useState } from 'react';

import { MicroLabel } from '@/components/ui/MicroLabel';
import { libraryMessages } from '@/features/library/library-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_MD } from '@/lib/icon-sizes';
import { cn } from '@/lib/utils';

import { hashPrefix } from '../format';
import {
  destinationKey,
  destinationsByEnvironment,
  type OfferedDestination,
  pathsAlsoChanged,
  type WizardDraft,
} from '../propagation';
import { BlockedReason } from './BlockedReason';
import { ChoiceRow } from './ChoiceRow';
import { InlineNote } from './InlineNote';

interface DestinationStepProps {
  readonly preview: PropagationPreview;
  readonly draft: WizardDraft;
  readonly locations: readonly LibraryLocationStatus[];
  readonly environmentName: (environmentId: string) => string;
  readonly onToggle: (environmentId: string, locationId: LibraryLocationId) => void;
}

function groupByTarget(
  destinations: readonly OfferedDestination[]
): [LibraryTargetId, OfferedDestination[]][] {
  const groups = new Map<LibraryTargetId, OfferedDestination[]>();
  for (const destination of destinations) {
    const primary = destination.targetIds[0];
    if (primary === undefined) continue;
    const bucket = groups.get(primary);
    if (bucket) bucket.push(destination);
    else groups.set(primary, [destination]);
  }
  return [...groups];
}

export function DestinationStep({
  preview,
  draft,
  locations,
  environmentName,
  onToggle,
}: DestinationStepProps) {
  const { t } = useI18n(libraryMessages);
  const l = t.library;
  const machines = useMemo(() => destinationsByEnvironment(preview), [preview]);
  // The reminder is for someone who emptied the list. On a screen nobody has
  // touched, the intro line and the disabled Continue already say what is next,
  // and a warning there is the only alarm-coloured thing in the dialog.
  const [touched, setTouched] = useState(false);
  const toggle = (environmentId: string, locationId: LibraryLocationId) => {
    setTouched(true);
    onToggle(environmentId, locationId);
  };

  if (machines.length === 0) {
    return (
      <p className="text-fg-muted text-sm" data-testid="destination-none">
        {l.destination.none}
      </p>
    );
  }

  return (
    <div className="space-y-4" data-testid="destination-step">
      <p className="text-fg-muted text-sm">{l.destination.description}</p>
      {machines.map(([environmentId, machineDestinations]) => (
        <section
          key={environmentId}
          className="space-y-3"
          data-testid="destination-machine"
          data-environment-id={environmentId}
        >
          <h3 className="flex items-center gap-2 font-semibold text-fg text-sm">
            <Server size={ICON_MD} aria-hidden="true" className="text-fg-muted" />
            {environmentName(environmentId)}
          </h3>
          {groupByTarget(machineDestinations).map(([targetId, group]) => (
            <div key={targetId} className="space-y-1.5">
              <MicroLabel as="h4">{l.targets[targetId]}</MicroLabel>
              {group.map((destination) => (
                <DestinationRow
                  key={destinationKey(destination.environmentId, destination.locationId)}
                  destination={destination}
                  // Location health is per machine; the status list belongs to
                  // the environment the wizard was opened in, so it only
                  // describes that one.
                  status={
                    destination.environmentId === preview.entries[0]?.destinations[0]?.environmentId
                      ? locations.find((candidate) => candidate.id === destination.locationId)
                      : undefined
                  }
                  checked={draft.destinations.has(
                    destinationKey(destination.environmentId, destination.locationId)
                  )}
                  alsoChanged={pathsAlsoChanged(
                    preview,
                    draft,
                    destination.environmentId,
                    destination.locationId
                  )}
                  onToggle={toggle}
                />
              ))}
            </div>
          ))}
        </section>
      ))}
      {touched && draft.destinations.size === 0 && (
        <InlineNote tone="warning" data-testid="no-destination-selected">
          {l.destination.noneSelected}
        </InlineNote>
      )}
    </div>
  );
}

function DestinationRow({
  destination,
  status,
  checked,
  alsoChanged,
  onToggle,
}: {
  readonly destination: OfferedDestination;
  readonly status: LibraryLocationStatus | undefined;
  readonly checked: boolean;
  readonly alsoChanged: readonly string[];
  readonly onToggle: (environmentId: string, locationId: LibraryLocationId) => void;
}) {
  const { t } = useI18n(libraryMessages);
  const l = t.library;
  const blocked = destination.blockedReason !== undefined;
  const otherTargets = destination.targetIds.slice(1);
  // Three facts at most, set apart by the product's `·` so they do not run into
  // one phrase ("Markdown with frontmatter Holds c3aab8…").
  const facts = [
    l.format[destination.toFormat],
    ...(destination.sharedByResources
      ? []
      : [
          destination.currentContentHash
            ? formatMessage(l.destination.currentContent, {
                hash: `${hashPrefix(destination.currentContentHash)}…`,
              })
            : l.destination.empty,
        ]),
    ...(status?.access === 'read-only' ? [l.destination.readOnly] : []),
  ];

  return (
    <ChoiceRow
      control="checkbox"
      bordered
      firstLine="xs"
      row={{
        'data-testid': 'destination-row',
        'data-environment-id': destination.environmentId,
        'data-location-id': destination.locationId,
        'data-blocked': blocked,
      }}
      checked={checked && !blocked}
      // A blocked destination can never be applied — the apply route rejects
      // it outright — so the checkbox is disabled rather than merely warned about.
      disabled={blocked}
      onChange={() => onToggle(destination.environmentId, destination.locationId)}
    >
      <span className="block space-y-1">
        <span
          className={cn('block break-all font-mono text-xs', blocked ? 'text-fg-muted' : 'text-fg')}
        >
          {destination.path ?? destination.locationId}
        </span>
        <span className="block text-fg-muted text-xs">{facts.join(' · ')}</span>

        {otherTargets.length > 0 && (
          <InlineNote tone="info" data-testid="serves-multiple-targets">
            {formatMessage(l.destination.servesMultipleTargets, {
              targets: otherTargets.map((targetId) => l.targets[targetId]).join(', '),
            })}
          </InlineNote>
        )}

        {alsoChanged.length > 0 && (
          <InlineNote tone="info" data-testid="also-changes">
            {formatMessage(l.destination.alsoChanges, { paths: alsoChanged.join(', ') })}
          </InlineNote>
        )}

        {destination.blockedReason && (
          <span className="block">
            <BlockedReason
              reason={destination.blockedReason}
              action={
                // 005 already surfaced an unwritable location; sending the user
                // there is more useful than restating the problem here.
                destination.blockedReason === 'location-unwritable' ? (
                  <Link
                    to="/environments/agents"
                    className="text-accent-fg underline underline-offset-2"
                  >
                    {l.destination.unwritableAction}
                  </Link>
                ) : undefined
              }
            />
          </span>
        )}
      </span>
    </ChoiceRow>
  );
}
