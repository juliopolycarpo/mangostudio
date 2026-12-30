/**
 * The distinct versions of a resource, most-replicated first.
 *
 * Content groups come before coverage on every screen that shows both, because
 * with no source of truth the first question is "what are my options?" — and
 * `modified` sits next to the replication count precisely because the newest
 * version is often the minority one.
 */

import type { LibraryLocationId, PropagationSourceGroup } from '@mangostudio/shared/library';

import { formatBytes } from '@/features/environments/format';
import { libraryMessages } from '@/features/library/library-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { usePlural } from '@/hooks/use-plural';
import { formatMessage, formatRelativeTime } from '@/lib/i18n-format';

import { hashPrefix, placeLabel } from '../format';
import { ChoiceRow } from './ChoiceRow';

interface ContentGroupListProps {
  readonly groups: readonly PropagationSourceGroup[];
  /** Makes every version a choice, in the radio group `name` so other choices can join it. */
  readonly choice?: {
    readonly name: string;
    readonly selectedHash?: string;
    readonly onSelect: (contentHash: string) => void;
  };
  readonly locationLabel?: (locationId: LibraryLocationId) => string;
  /** Set when the versions can be on several machines; each place then names its own. */
  readonly environmentName?: (environmentId: string) => string;
}

export function ContentGroupList({
  groups,
  choice,
  locationLabel,
  environmentName,
}: ContentGroupListProps) {
  const { t, locale } = useI18n(libraryMessages);
  const plural = usePlural();
  const l = t.library;

  // How many copies hold this version, how recently, and how big — the three
  // facts that tell two versions apart before their text is opened.
  const metaOf = (group: PropagationSourceGroup) =>
    [
      plural({ one: l.detail.copiesOne, other: l.detail.copiesOther }, group.instanceCount),
      formatMessage(l.detail.modified, {
        when: formatRelativeTime(group.newestModifiedAtMs, locale),
      }),
      formatBytes(group.sizeBytes),
    ].join(' · ');

  return (
    <ul className={choice ? 'space-y-1' : 'space-y-2'} data-testid="content-group-list">
      {groups.map((group) => {
        const places = group.placements.map(({ environmentId, locationId }) =>
          placeLabel(environmentName, environmentId, locationLabel?.(locationId) ?? locationId)
        );
        const body = (
          <>
            <span className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium font-mono text-fg text-xs">
                {hashPrefix(group.contentHash)}…
              </span>
              <span className="text-fg-muted text-xs">{metaOf(group)}</span>
            </span>
            <span className="mt-0.5 block break-all font-mono text-fg-muted text-micro">
              {/* One line per copy once the machine is named: a comma list of pairs
                  does not read at phone width. */}
              {environmentName
                ? places.map((place) => (
                    <span key={place} className="block">
                      {place}
                    </span>
                  ))
                : places.join(', ')}
            </span>
          </>
        );

        if (!choice) {
          return (
            <li
              key={group.contentHash}
              className="rounded-md border border-stroke bg-surface px-3 py-2"
              data-testid="content-group"
              data-content-hash={group.contentHash}
            >
              {body}
            </li>
          );
        }

        return (
          <li
            key={group.contentHash}
            data-testid="content-group"
            data-content-hash={group.contentHash}
          >
            <ChoiceRow
              control="radio"
              firstLine="xs"
              name={choice.name}
              checked={choice.selectedHash === group.contentHash}
              onChange={() => choice.onSelect(group.contentHash)}
              data-testid="adopt-group"
            >
              {body}
            </ChoiceRow>
          </li>
        );
      })}
    </ul>
  );
}
