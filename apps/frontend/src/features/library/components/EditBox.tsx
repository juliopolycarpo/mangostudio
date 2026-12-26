/**
 * The text of an "edit before adopting" resolution, and the picker that fills it
 * from one of the differing versions.
 *
 * A version takes the box at once only while the box holds nothing the person
 * wrote. Otherwise the pick waits for their answer, also when they typed while
 * the version was still being read.
 */

import type { PropagationPreviewEntry } from '@mangostudio/shared/library';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';
import { libraryMessages } from '@/features/library/library-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

import { hashPrefix, placeLabel } from '../format';
import type { EditBase, ResolutionDetail } from '../propagation';
import { libraryContentQueryOptions } from '../queries';
import { InlineNote } from './InlineNote';

interface EditBoxProps {
  readonly entry: PropagationPreviewEntry;
  readonly text: string;
  readonly base: EditBase | undefined;
  readonly onEdit: (detail: ResolutionDetail) => void;
  readonly environmentName?: (environmentId: string) => string;
}

export function EditBox({ entry, text, base, onEdit, environmentName }: EditBoxProps) {
  const { t } = useI18n(libraryMessages);
  const l = t.library.conflict.edit;
  const textareaId = useId();
  const [pickedHash, setPickedHash] = useState<string | null>(null);
  const picked = entry.sourceGroups.find((group) => group.contentHash === pickedHash);
  // The same read the resource page's comparison makes. Disabled until a pick, and
  // never served from the cache: it is keyed by location, so a cached copy can be
  // older than the version listed here.
  const source = picked ?? entry.sourceGroups[0];
  const query = useQuery({
    ...libraryContentQueryOptions(
      entry.resourceKey,
      source.contentLocationId,
      source.contentEnvironmentId
    ),
    enabled: picked !== undefined,
    staleTime: 0,
  });

  const copy = picked && query.isSuccess && !query.isFetching ? query.data : undefined;
  // A cut-off or lossily decoded text would be written back as the whole file.
  const refusal = copy?.truncated
    ? l.tooLarge
    : copy?.content.includes('\uFFFD')
      ? l.notText
      : undefined;
  const loaded = refusal === undefined ? copy?.content : undefined;
  const untouched = text.trim() === '' || text === base?.content || text === loaded;

  // `onEdit` is a new function on every render; the ref keeps the effect to one
  // run per load.
  const editRef = useRef(onEdit);
  editRef.current = onEdit;
  useEffect(() => {
    if (pickedHash === null || loaded === undefined || !untouched) return;
    editRef.current({
      editedContent: loaded,
      editBase: { contentHash: pickedHash, content: loaded },
    });
    setPickedHash(null);
  }, [pickedHash, loaded, untouched]);

  // The buttons go away with the question, so focus moves to the text.
  const answer = (detail?: ResolutionDetail) => {
    if (detail) onEdit(detail);
    setPickedHash(null);
    document.getElementById(textareaId)?.focus();
  };

  return (
    <div className="space-y-2 px-3 pt-1 pb-2">
      <div className="space-y-1">
        <p aria-hidden="true" className="text-fg-muted text-xs">
          {l.startFrom}
        </p>
        <Select
          ariaLabel={l.startFrom}
          placeholder={l.startFromNone}
          value={pickedHash ?? (text === base?.content ? base.contentHash : '')}
          onChange={setPickedHash}
          options={entry.sourceGroups.map((group) => ({
            value: group.contentHash,
            label: `${hashPrefix(group.contentHash)}…`,
            // The format too: the text is written as it is, whatever the destination reads.
            description: [
              group.placements
                .map(({ environmentId, locationId }) =>
                  placeLabel(environmentName, environmentId, locationId)
                )
                .join(', '),
              group.formats.join(', '),
            ].join(' · '),
          }))}
        />
      </div>

      {picked && query.isFetching && (
        <output className="block text-fg-muted text-xs">{l.loading}</output>
      )}
      {picked && query.isError && !query.isFetching && (
        <div className="flex flex-wrap items-center gap-2">
          <InlineNote tone="danger" role="alert">
            {l.loadError}
          </InlineNote>
          <Button variant="secondary" size="sm" onClick={() => void query.refetch()}>
            {l.retry}
          </Button>
        </div>
      )}
      {refusal && <InlineNote tone="warning">{refusal}</InlineNote>}
      {pickedHash !== null && loaded !== undefined && !untouched && (
        <Callout
          tone="warning"
          role="alert"
          title={formatMessage(l.replaceTitle, { version: hashPrefix(pickedHash) })}
        >
          <p>{l.replaceHint}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" onClick={() => answer()}>
              {l.keep}
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={() =>
                answer({
                  editedContent: loaded,
                  editBase: { contentHash: pickedHash, content: loaded },
                })
              }
            >
              {l.replace}
            </Button>
          </div>
        </Callout>
      )}

      <Textarea
        id={textareaId}
        value={text}
        onChange={(event) => onEdit({ editedContent: event.target.value })}
        placeholder={l.placeholder}
        aria-label={l.placeholder}
        rows={8}
        className="app-scrollbar font-mono text-xs"
      />
      {text.trim().length === 0 && <InlineNote tone="warning">{l.empty}</InlineNote>}
    </div>
  );
}
