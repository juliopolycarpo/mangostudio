import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { GitBranchInfo } from '@mangostudio/shared/git';
import { Check, ChevronDown, GitBranch, MoreHorizontal, Plus } from 'lucide-react';
import { type FormEvent, useRef, useState } from 'react';

import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Dialog } from '@/components/ui/Dialog';
import { FIELD_CLASS, Input } from '@/components/ui/Input';
import { Menu, MenuItem } from '@/components/ui/Menu';
import { MicroLabel } from '@/components/ui/MicroLabel';
import { useToast } from '@/components/ui/Toast';
import { BranchPrTag, useBranchPrAnnotations } from '@/features/github/components/BranchPrTag';
import { gitMessages } from '@/features/workspace/git-i18n';
import { useFocusReturn } from '@/hooks/use-dismissable';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_MD, ICON_SM } from '@/lib/icon-sizes';
import { ApiError, cn, resolveApiErrorMessage } from '@/lib/utils';

import { DialogCodeBlock, DialogPathList } from './components/DialogBlocks';
import { IconButton } from './components/IconButton';
import { operationRefusal } from './git-refusal-message';
import {
  useCheckoutRemoteBranch,
  useCreateBranch,
  useDeleteBranch,
  useGitBranches,
  useRenameBranch,
  useStashSave,
  useSwitchBranch,
} from './hooks/use-git-state';
import { detachedCommitOf, KeepCommitsDialog } from './KeepCommitsDialog';
import { shortHash } from './short-hash';

/** Where a switch goes, and what it was told to leave behind. */
interface SwitchTarget {
  readonly name: string;
  /**
   * Set only when the target is a remote-tracking ref: every attempt must then
   * create the local tracking branch, not `git switch` a local branch that does
   * not exist yet.
   */
  readonly remoteRef?: string;
  /** The detached commit the person agreed to give up. */
  readonly abandonCommit?: string;
}

export function BranchControl({
  chatId,
  branch,
  detachedLabel,
}: {
  readonly chatId: string;
  readonly branch: GitBranchInfo;
  readonly detachedLabel: string;
}) {
  const { t } = useI18n(gitMessages);
  const { toast } = useToast();
  const labels = t.git.branch;
  const branches = useGitBranches(chatId);
  // The tags decorate rows inside the dropdown, so the pull request list they
  // come from is read only once the dropdown has been opened.
  const [menuOpen, setMenuOpen] = useState(false);
  const prAnnotations = useBranchPrAnnotations(chatId, menuOpen);
  const switchMutation = useSwitchBranch(chatId);
  const createMutation = useCreateBranch(chatId);
  const checkoutRemoteMutation = useCheckoutRemoteBranch(chatId);
  const stashMutation = useStashSave(chatId);
  const renameMutation = useRenameBranch(chatId);
  const deleteMutation = useDeleteBranch(chatId);
  const menuRef = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  useFocusReturn(menuOpen, summaryRef, menuRef);
  const [newBranch, setNewBranch] = useState('');
  const [rowMenu, setRowMenu] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  // `unmergedTip` upgrades the confirm dialog after Git refuses a safe delete: the
  // commit the dialog shows, and the only one a forced delete may discard.
  const [deleteTarget, setDeleteTarget] = useState<{ name: string; unmergedTip?: string } | null>(
    null
  );
  const [blockedSwitch, setBlockedSwitch] = useState<{
    target: SwitchTarget;
    paths: string[];
  } | null>(null);
  // A switch refused because it would leave commits that no branch has.
  const [losingSwitch, setLosingSwitch] = useState<{
    target: SwitchTarget;
    commit: string;
  } | null>(null);
  const branchName = branch.name ?? detachedLabel;
  /** Why a switch or a new branch failed, naming the operation that stands in the way. */
  const switchFailure = (error: unknown) =>
    operationRefusal(error, t.git.operation.switchRefused) ??
    resolveApiErrorMessage(error, labels.actionError);
  const pending =
    switchMutation.isPending ||
    createMutation.isPending ||
    stashMutation.isPending ||
    checkoutRemoteMutation.isPending;

  /** One attempt at a switch. Commits it would lose open a dialog; any other failure is thrown. */
  const attemptSwitch = async (target: SwitchTarget): Promise<void> => {
    const { name, remoteRef, abandonCommit } = target;
    const consent = abandonCommit ? { abandonCommit } : {};
    try {
      if (remoteRef) await checkoutRemoteMutation.mutateAsync({ remoteRef, ...consent });
      else await switchMutation.mutateAsync({ name, ...consent });
    } catch (error) {
      const commit = detachedCommitOf(error);
      if (!commit) throw error;
      setLosingSwitch({ target, commit });
      return;
    }
    menuRef.current?.removeAttribute('open');
    toast(formatMessage(labels.switched, { branch: name }), 'success');
  };

  const switchTo = async (target: SwitchTarget) => {
    try {
      await attemptSwitch(target);
    } catch (error) {
      if (error instanceof ApiError && error.code === ERROR_CODES.CHECKOUT_BLOCKED) {
        setBlockedSwitch({
          target,
          paths: error.details?.paths?.split('\n').filter(Boolean) ?? [],
        });
        return;
      }
      toast(switchFailure(error), 'error');
    }
  };

  const create = async (event: FormEvent) => {
    event.preventDefault();
    const name = newBranch.trim();
    if (!name) return;
    try {
      await createMutation.mutateAsync({ name });
      setNewBranch('');
      menuRef.current?.removeAttribute('open');
      toast(formatMessage(labels.created, { branch: name }), 'success');
    } catch (error) {
      toast(switchFailure(error), 'error');
    }
  };

  const stashAndSwitch = async () => {
    if (!blockedSwitch) return;
    try {
      try {
        await stashMutation.mutateAsync({
          message: formatMessage(labels.stashMessage, { branch: blockedSwitch.target.name }),
          includeUntracked: true,
        });
      } catch (error) {
        // Whatever blocked the switch is gone, so there is nothing left to save first.
        if (!(error instanceof ApiError && error.code === ERROR_CODES.NOTHING_TO_STASH)) {
          throw error;
        }
      }
      await attemptSwitch(blockedSwitch.target);
      setBlockedSwitch(null);
    } catch (error) {
      toast(switchFailure(error), 'error');
    }
  };

  const rename = async (event: FormEvent) => {
    event.preventDefault();
    const newName = renameValue.trim();
    if (!renameTarget || !newName) return;
    try {
      await renameMutation.mutateAsync({ name: renameTarget, newName });
      setRenameTarget(null);
      setRenameValue('');
      toast(formatMessage(labels.renamed, { branch: newName }), 'success');
    } catch (error) {
      toast(resolveApiErrorMessage(error, labels.actionError), 'error');
    }
  };

  const closeRename = () => {
    setRenameTarget(null);
    setRenameValue('');
  };

  const remove = async () => {
    if (!deleteTarget) return;
    try {
      await deleteMutation.mutateAsync({
        name: deleteTarget.name,
        ...(deleteTarget.unmergedTip && { force: deleteTarget.unmergedTip }),
      });
      toast(formatMessage(labels.deleted, { branch: deleteTarget.name }), 'success');
      setDeleteTarget(null);
    } catch (error) {
      // Git only reports unmerged work when it refuses the safe delete, so the
      // dialog earns its force option instead of offering it up front.
      if (error instanceof ApiError && error.code === ERROR_CODES.BRANCH_NOT_MERGED) {
        const unmergedTip = error.details?.tip;
        if (unmergedTip) {
          setDeleteTarget({ name: deleteTarget.name, unmergedTip });
          return;
        }
      }
      if (error instanceof ApiError && error.code === ERROR_CODES.BRANCH_CHANGED) {
        setDeleteTarget(null);
        toast(formatMessage(labels.deleteChanged, { branch: deleteTarget.name }), 'error');
        return;
      }
      toast(resolveApiErrorMessage(error, labels.actionError), 'error');
    }
  };

  const remotes = branches.data?.remotes ?? [];

  return (
    <>
      <details
        ref={menuRef}
        className="relative"
        onToggle={(event) => {
          const { open } = event.currentTarget;
          setMenuOpen(open);
          // A branch made in a terminal or editor since the last read belongs in the list.
          if (open) void branches.refetch({ cancelRefetch: false });
        }}
      >
        <summary
          ref={summaryRef}
          aria-label={labels.menu}
          className="flex h-8 cursor-pointer list-none items-center gap-2 rounded-sm px-2 text-fg transition-colors hover:bg-fill-hover [&::-webkit-details-marker]:hidden"
        >
          <GitBranch size={ICON_MD} className="shrink-0 text-fg-muted" />
          <span
            className="min-w-0 flex-1 truncate font-mono text-xs font-medium"
            title={branchName}
          >
            {branchName}
          </span>
          <ChevronDown size={ICON_SM} className="shrink-0 text-fg-muted" />
        </summary>
        {/* `overflow-visible` undoes the panel's clip: the row menu below is
            itself a panel and has to be able to leave this one. */}
        <div className="dropdown-panel absolute top-full right-0 left-0 mt-1 min-w-64 overflow-visible">
          {/* Scrolling is dropped while a row menu is open so the popover is not clipped by this container. */}
          <div
            className={`max-h-64 p-1 ${
              rowMenu === null ? 'app-scrollbar overflow-y-auto' : 'overflow-visible'
            }`}
          >
            {branches.isLoading ? (
              <p className="px-2 py-3 text-xs text-fg-muted">{t.common.loading}</p>
            ) : (
              <>
                <MicroLabel as="p" className="block px-2 py-1">
                  {labels.localSection}
                </MicroLabel>
                {branches.data?.branches.length ? (
                  branches.data.branches.map((item) => (
                    <div
                      key={item.name}
                      className={cn(
                        'flex items-center gap-1 rounded-sm pr-1 transition-colors hover:bg-fill-hover',
                        item.current && 'bg-fill-selected'
                      )}
                    >
                      <button
                        type="button"
                        disabled={pending || item.current}
                        onClick={() => void switchTo({ name: item.name })}
                        aria-label={formatMessage(labels.switchTo, { branch: item.name })}
                        title={item.name}
                        className="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm px-2 text-left disabled:cursor-default"
                      >
                        <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">
                          {item.name}
                        </span>
                        {/* Which pull request this branch became, and whether
                            it is merged — so "delete" is an informed click
                            rather than a guess. */}
                        <BranchPrTag annotation={prAnnotations.get(item.name)} />
                        {item.current ? (
                          <Check size={ICON_MD} className="shrink-0 text-accent-fg" />
                        ) : null}
                      </button>
                      <Menu
                        open={rowMenu === item.name}
                        onOpenChange={(next) => setRowMenu(next ? item.name : null)}
                        panelClassName="w-40"
                        trigger={(triggerProps) => (
                          <IconButton
                            label={formatMessage(labels.itemMenu, { branch: item.name })}
                            {...triggerProps}
                          >
                            <MoreHorizontal size={ICON_SM} />
                          </IconButton>
                        )}
                      >
                        <MenuItem
                          disabled={pending}
                          onSelect={() => {
                            setRowMenu(null);
                            setRenameValue(item.name);
                            setRenameTarget(item.name);
                          }}
                        >
                          {labels.rename}
                        </MenuItem>
                        <MenuItem
                          tone="danger"
                          disabled={pending || item.current}
                          onSelect={() => {
                            setRowMenu(null);
                            setDeleteTarget({ name: item.name });
                          }}
                        >
                          {labels.delete}
                        </MenuItem>
                      </Menu>
                    </div>
                  ))
                ) : (
                  <p className="px-2 py-3 text-xs text-fg-muted">{labels.empty}</p>
                )}
                {remotes.length > 0 ? (
                  <>
                    <MicroLabel as="p" className="mt-1 block px-2 py-1">
                      {labels.remoteSection}
                    </MicroLabel>
                    {remotes.map((item) => (
                      <button
                        key={item.ref}
                        type="button"
                        disabled={pending}
                        onClick={() => void switchTo({ name: item.name, remoteRef: item.ref })}
                        aria-label={formatMessage(labels.checkoutRemote, { branch: item.ref })}
                        title={item.ref}
                        className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-sm px-2 text-left transition-colors hover:bg-fill-hover disabled:cursor-default"
                      >
                        <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">
                          {item.ref}
                        </span>
                      </button>
                    ))}
                  </>
                ) : null}
              </>
            )}
          </div>
          <form onSubmit={(event) => void create(event)} className="border-t border-stroke p-2">
            <label className="sr-only" htmlFor="git-create-branch">
              {labels.create}
            </label>
            <div className="flex gap-2">
              <input
                id="git-create-branch"
                value={newBranch}
                onChange={(event) => setNewBranch(event.target.value)}
                placeholder={labels.createPlaceholder}
                className={cn(FIELD_CLASS, 'min-w-0 flex-1 font-mono text-xs')}
              />
              <Button
                type="submit"
                size="icon"
                disabled={pending || !newBranch.trim()}
                aria-label={labels.create}
              >
                <Plus size={ICON_MD} />
              </Button>
            </div>
          </form>
        </div>
      </details>

      {renameTarget ? (
        <Dialog
          size="sm"
          title={formatMessage(labels.renameTitle, { branch: renameTarget })}
          onSubmit={(event) => void rename(event)}
          onClose={closeRename}
          closeDisabled={renameMutation.isPending}
          footer={
            <>
              <Button
                type="button"
                variant="secondary"
                onClick={closeRename}
                disabled={renameMutation.isPending}
              >
                {labels.renameCancel}
              </Button>
              <Button
                type="submit"
                loading={renameMutation.isPending}
                disabled={!renameValue.trim() || renameValue.trim() === renameTarget}
              >
                {labels.renameConfirm}
              </Button>
            </>
          }
        >
          <Input
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
            aria-label={labels.renameLabel}
            placeholder={labels.createPlaceholder}
            className="font-mono"
          />
        </Dialog>
      ) : null}

      {deleteTarget ? (
        <ConfirmDialog
          title={
            deleteTarget.unmergedTip
              ? labels.deleteNotMergedTitle
              : formatMessage(labels.deleteTitle, { branch: deleteTarget.name })
          }
          description={deleteTarget.unmergedTip ? labels.deleteNotMergedHint : labels.deleteHint}
          confirmLabel={
            deleteTarget.unmergedTip ? labels.deleteNotMergedConfirm : labels.deleteConfirm
          }
          cancelLabel={labels.deleteCancel}
          isPending={deleteMutation.isPending}
          onConfirm={() => void remove()}
          onCancel={() => setDeleteTarget(null)}
        >
          <DialogCodeBlock className="truncate">{deleteTarget.name}</DialogCodeBlock>
          {deleteTarget.unmergedTip ? (
            <DialogCodeBlock>{shortHash(deleteTarget.unmergedTip)}</DialogCodeBlock>
          ) : null}
        </ConfirmDialog>
      ) : null}

      {losingSwitch ? (
        <KeepCommitsDialog
          chatId={chatId}
          commit={losingSwitch.commit}
          onContinue={(abandonCommit) => {
            setLosingSwitch(null);
            const { name, remoteRef } = losingSwitch.target;
            void switchTo({
              name,
              ...(remoteRef && { remoteRef }),
              ...(abandonCommit && { abandonCommit }),
            });
          }}
          onCancel={() => setLosingSwitch(null)}
        />
      ) : null}

      {blockedSwitch ? (
        <Dialog
          size="sm"
          title={labels.checkoutBlockedTitle}
          description={labels.checkoutBlockedHint}
          onClose={() => setBlockedSwitch(null)}
          closeDisabled={pending}
          footer={
            <>
              <Button
                type="button"
                variant="secondary"
                onClick={() => setBlockedSwitch(null)}
                disabled={pending}
              >
                {labels.cancel}
              </Button>
              <Button type="button" loading={pending} onClick={() => void stashAndSwitch()}>
                {labels.stashAndSwitch}
              </Button>
            </>
          }
        >
          {blockedSwitch.paths.length > 0 ? (
            <div className="space-y-1.5">
              <MicroLabel as="p" className="block">
                {labels.conflictingPaths}
              </MicroLabel>
              <DialogPathList paths={blockedSwitch.paths} />
            </div>
          ) : null}
        </Dialog>
      ) : null}
    </>
  );
}
