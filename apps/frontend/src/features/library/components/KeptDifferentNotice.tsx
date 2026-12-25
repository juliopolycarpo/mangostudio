/**
 * Says that the user decided a resource's copies should differ, and takes that
 * decision back.
 */

import { useMutation, useQueryClient } from '@tanstack/react-query';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { libraryMessages } from '@/features/library/library-i18n';
import { useI18n } from '@/hooks/use-i18n';

import { forgetKeptDifferent } from '../api';
import { libraryKeys } from '../queries';
import { InlineNote } from './InlineNote';

export function KeptDifferentNotice({ resourceKey }: { readonly resourceKey: string }) {
  const { t } = useI18n(libraryMessages);
  const l = t.library.detail.keptDifferent;
  const queryClient = useQueryClient();
  const undo = useMutation({
    mutationFn: () => forgetKeptDifferent(resourceKey),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: libraryKeys.all }),
  });

  return (
    <Callout
      tone="neutral"
      title={l.title}
      data-testid="kept-different"
      action={
        <Button
          variant="secondary"
          size="sm"
          onClick={() => undo.mutate()}
          loading={undo.isPending}
        >
          {l.undo}
        </Button>
      }
    >
      {l.description}
      {undo.isError && <InlineNote tone="danger">{l.undoError}</InlineNote>}
    </Callout>
  );
}
