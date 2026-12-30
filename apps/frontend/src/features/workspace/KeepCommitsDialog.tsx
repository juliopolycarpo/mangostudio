import { ERROR_CODES } from '@mangostudio/shared/errors';
import { type FormEvent, useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/Input';
import { useToast } from '@/components/ui/Toast';
import { gitMessages } from '@/features/workspace/git-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ApiError, resolveApiErrorMessage } from '@/lib/utils';

import { DialogCodeBlock } from './components/DialogBlocks';
import { useCreateBranch } from './hooks/use-git-state';
import { shortHash } from './short-hash';

/** The commit a refused step would have lost, or undefined for any other failure. */
export function detachedCommitOf(error: unknown): string | undefined {
  if (!(error instanceof ApiError) || error.code !== ERROR_CODES.DETACHED_COMMITS) return undefined;
  return error.details?.tip;
}

/**
 * Asks what to do with commits that no branch or tag has, before the step the
 * hub refused leaves them behind. `onContinue` repeats that step: with no
 * argument once a branch holds the commits, or with the commit the person chose
 * to give up.
 *
 * @example
 * <KeepCommitsDialog chatId={chatId} commit={tip} onContinue={retry} onCancel={close} />
 */
export function KeepCommitsDialog({
  chatId,
  commit,
  onContinue,
  onCancel,
}: {
  readonly chatId: string;
  readonly commit: string;
  readonly onContinue: (abandonCommit?: string) => void;
  readonly onCancel: () => void;
}) {
  const { t } = useI18n(gitMessages);
  const { toast } = useToast();
  const labels = t.git.keepCommits;
  const createMutation = useCreateBranch(chatId);
  const [branch, setBranch] = useState('');
  const name = branch.trim();

  const keep = async (event: FormEvent) => {
    event.preventDefault();
    if (!name) return;
    try {
      await createMutation.mutateAsync({ name, at: commit });
    } catch (error) {
      toast(resolveApiErrorMessage(error, labels.createFailed), 'error');
      return;
    }
    toast(formatMessage(labels.created, { branch: name }), 'success');
    onContinue();
  };

  return (
    <Dialog
      size="sm"
      title={labels.title}
      description={labels.hint}
      onSubmit={(event) => void keep(event)}
      onClose={onCancel}
      closeDisabled={createMutation.isPending}
      footer={
        <>
          <Button
            type="button"
            variant="secondary"
            onClick={onCancel}
            disabled={createMutation.isPending}
          >
            {labels.cancel}
          </Button>
          <Button
            type="button"
            variant="subtle-danger"
            onClick={() => onContinue(commit)}
            disabled={createMutation.isPending}
          >
            {labels.abandon}
          </Button>
          <Button type="submit" loading={createMutation.isPending} disabled={!name}>
            {labels.create}
          </Button>
        </>
      }
    >
      <DialogCodeBlock>
        <span title={commit}>{shortHash(commit)}</span>
      </DialogCodeBlock>
      <Input
        label={labels.nameLabel}
        value={branch}
        onChange={(event) => setBranch(event.target.value)}
        placeholder={t.git.branch.createPlaceholder}
        className="font-mono"
        // eslint-disable-next-line jsx-a11y/no-autofocus -- Start in the one field this dialog asks for.
        autoFocus
      />
    </Dialog>
  );
}
