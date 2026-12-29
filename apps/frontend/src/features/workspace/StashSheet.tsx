import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { StashEntry } from '@mangostudio/shared/git';
import { ArchiveRestore, Copy, Trash2, X } from 'lucide-react';
import { type ReactNode, useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Checkbox } from '@/components/ui/Checkbox';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Dialog } from '@/components/ui/Dialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { Spinner } from '@/components/ui/Spinner';
import { useToast } from '@/components/ui/Toast';
import { gitMessages } from '@/features/workspace/git-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_MD, ICON_SM } from '@/lib/icon-sizes';
import { ApiError, resolveApiErrorMessage } from '@/lib/utils';

import { DialogCodeBlock } from './components/DialogBlocks';
import { IconButton } from './components/IconButton';
import { RowList } from './components/RowList';
import { unfinishedOperationOf } from './git-refusal-message';
import {
  useGitStashes,
  useStashApply,
  useStashDrop,
  useStashPop,
  useStashSave,
} from './hooks/use-git-state';

/** The stash stack, moved off the panel body into a modal opened from the overflow menu. */
export function StashSheet({
  chatId,
  onClose,
}: {
  readonly chatId: string;
  readonly onClose: () => void;
}) {
  const { t } = useI18n(gitMessages);
  const { toast } = useToast();
  const labels = t.git.stash;
  const stashesQuery = useGitStashes(chatId);
  const saveMutation = useStashSave(chatId);
  const popMutation = useStashPop(chatId);
  const applyMutation = useStashApply(chatId);
  const dropMutation = useStashDrop(chatId);
  const [message, setMessage] = useState('');
  const [includeUntracked, setIncludeUntracked] = useState(false);
  const [dropRequest, setDropRequest] = useState<StashEntry | null>(null);
  const pending =
    saveMutation.isPending ||
    popMutation.isPending ||
    applyMutation.isPending ||
    dropMutation.isPending;

  const save = async () => {
    try {
      await saveMutation.mutateAsync({ message: message.trim(), includeUntracked });
      setMessage('');
      setIncludeUntracked(false);
      toast(labels.saveSuccess, 'success');
    } catch (error) {
      if (error instanceof ApiError && error.code === ERROR_CODES.NOTHING_TO_STASH) {
        const nothingSaved = includeUntracked
          ? labels.nothingSaved
          : formatMessage(labels.nothingSavedTracked, { option: labels.includeUntracked });
        toast(nothingSaved, 'error');
        return;
      }
      const unfinished = unfinishedOperationOf(error);
      if (unfinished) {
        // A rebase or `git am` is refused only while it applies a commit.
        const replaying = unfinished === 'rebase' || unfinished === 'am';
        const template = replaying ? labels.operationReplaying : labels.operationUnfinished;
        toast(formatMessage(template, { operation: unfinished }), 'error');
        return;
      }
      if (error instanceof ApiError && error.code === ERROR_CODES.GIT_CONFLICTS_UNRESOLVED) {
        toast(labels.conflictsUnresolved, 'error');
        return;
      }
      toast(resolveApiErrorMessage(error, labels.actionError), 'error');
    }
  };

  const stashErrorMessage = (error: unknown) =>
    isStashChanged(error) ? labels.changedError : resolveApiErrorMessage(error, labels.actionError);

  const restore = async (mode: 'pop' | 'apply', hash: string) => {
    try {
      if (mode === 'pop') await popMutation.mutateAsync({ hash });
      else await applyMutation.mutateAsync({ hash });
      toast(mode === 'pop' ? labels.popSuccess : labels.applySuccess, 'success');
    } catch (error) {
      toast(stashErrorMessage(error), 'error');
    }
  };

  const confirmDrop = async () => {
    if (!dropRequest) return;
    try {
      await dropMutation.mutateAsync({ hash: dropRequest.hash });
      setDropRequest(null);
      toast(labels.dropSuccess, 'success');
    } catch (error) {
      // The entry this dialog describes cannot be dropped any more.
      if (isStashChanged(error)) setDropRequest(null);
      toast(stashErrorMessage(error), 'error');
    }
  };

  return (
    <>
      <Dialog
        title={labels.title}
        onClose={onClose}
        closeDisabled={pending}
        headerAction={
          <IconButton label={labels.close} onClick={onClose} disabled={pending}>
            <X size={ICON_MD} />
          </IconButton>
        }
      >
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Input
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            aria-label={labels.messageLabel}
            placeholder={labels.messagePlaceholder}
          />
          <label className="flex cursor-pointer items-center gap-2 text-sm text-fg">
            <Checkbox
              checked={includeUntracked}
              onChange={(event) => setIncludeUntracked(event.target.checked)}
            />
            {labels.includeUntracked}
          </label>
          <Button
            type="submit"
            variant="secondary"
            className="w-full"
            loading={saveMutation.isPending}
            disabled={pending}
          >
            {saveMutation.isPending ? labels.saving : labels.save}
          </Button>
        </form>

        {stashesQuery.error ? <Callout tone="danger" title={labels.loadError} /> : null}
        {stashesQuery.isLoading ? (
          <EmptyState icon={<Spinner />} title={labels.loading} className="min-h-24" />
        ) : !stashesQuery.data ? null : stashesQuery.data.stashes.length ? (
          <RowList>
            {stashesQuery.data.stashes.map((stash) => (
              <li key={`${stash.hash}:${stash.index}`} className="space-y-2 p-3">
                <div className="min-w-0">
                  <p className="break-words text-sm font-medium text-fg">{stash.message}</p>
                  {stash.branch ? (
                    <p className="truncate font-mono text-micro text-fg-subtle">{stash.branch}</p>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-2">
                  <StashAction
                    label={formatMessage(labels.applyLabel, { message: stash.message })}
                    text={labels.apply}
                    icon={<Copy size={ICON_SM} />}
                    disabled={pending}
                    onClick={() => void restore('apply', stash.hash)}
                  />
                  <StashAction
                    label={formatMessage(labels.popLabel, { message: stash.message })}
                    text={labels.pop}
                    icon={<ArchiveRestore size={ICON_SM} />}
                    disabled={pending}
                    onClick={() => void restore('pop', stash.hash)}
                  />
                  <StashAction
                    label={formatMessage(labels.dropLabel, { message: stash.message })}
                    text={labels.drop}
                    icon={<Trash2 size={ICON_SM} />}
                    tone="danger"
                    disabled={pending}
                    onClick={() => setDropRequest(stash)}
                  />
                </div>
              </li>
            ))}
          </RowList>
        ) : (
          <EmptyState title={labels.empty} className="min-h-24" />
        )}
      </Dialog>

      {dropRequest ? (
        <ConfirmDialog
          title={labels.dropTitle}
          description={labels.dropHint}
          confirmLabel={labels.dropConfirm}
          cancelLabel={labels.dropCancel}
          isPending={dropMutation.isPending}
          onConfirm={() => void confirmDrop()}
          onCancel={() => setDropRequest(null)}
        >
          <DialogCodeBlock className="break-words">{dropRequest.message}</DialogCodeBlock>
        </ConfirmDialog>
      ) : null}
    </>
  );
}

function isStashChanged(error: unknown): boolean {
  return error instanceof ApiError && error.code === ERROR_CODES.STASH_CHANGED;
}

function StashAction({
  label,
  text,
  icon,
  tone = 'default',
  disabled,
  onClick,
}: {
  readonly label: string;
  readonly text: string;
  readonly icon: ReactNode;
  readonly tone?: 'default' | 'danger';
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant={tone === 'danger' ? 'subtle-danger' : 'secondary'}
      size="sm"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
      {text}
    </Button>
  );
}
