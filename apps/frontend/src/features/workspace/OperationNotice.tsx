import type { GitStatus } from '@mangostudio/shared/git';

import { Callout } from '@/components/ui/Callout';
import { gitMessages } from '@/features/workspace/git-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

/**
 * A merge with nothing staged or conflicted only needs its commit, which the
 * panel says in its own words next to the commit form.
 */
export function mergeNeedsCommit({ operation, staged, conflicted }: GitStatus): boolean {
  return operation?.kind === 'merge' && staged.length === 0 && conflicted.length === 0;
}

/**
 * Names the operation Git left in progress, with the commands that continue and
 * abort it. The panel runs neither: they belong to a terminal.
 *
 * @example
 * <OperationNotice status={status} />
 */
export function OperationNotice({ status }: { readonly status: GitStatus }) {
  const { t } = useI18n(gitMessages);
  const labels = t.git.operation;
  const { operation, staged, conflicted } = status;
  if (!operation || mergeNeedsCommit(status)) return null;

  const nothingStaged = staged.length === 0 && conflicted.length === 0;
  const hint = () => {
    if (operation.betweenCommits) {
      const applies = operation.kind === 'rebase' || operation.kind === 'am';
      return formatMessage(applies ? labels.appliedByHand : labels.betweenCommits, {
        operation: operation.kind,
      });
    }
    switch (operation.kind) {
      case 'merge':
        return labels.merge;
      case 'cherry-pick':
        return nothingStaged ? labels.cherryPickNothingStaged : labels.cherryPick;
      case 'revert':
        return nothingStaged ? labels.revertNothingStaged : labels.revert;
      case 'rebase':
      case 'am':
        return operation.replaying
          ? formatMessage(labels.replaying, { operation: operation.kind })
          : labels.paused;
    }
  };

  return (
    <Callout tone="warning" title={labels.titles[operation.kind]}>
      {hint()}
    </Callout>
  );
}
