import type { GithubCreatePrResponse } from '@mangostudio/shared/github';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useId, useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Card } from '@/components/ui/Card';
import { Checkbox } from '@/components/ui/Checkbox';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';
import { useToast } from '@/components/ui/Toast';
import { githubMessages } from '@/features/github/github-i18n';
import { remoteFailureGuidance } from '@/features/workspace/remote-failure-guidance';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ApiError, resolveApiErrorMessage } from '@/lib/utils';

import { createPullRequest } from '../api';
import { githubWriteErrorMessage } from '../lib/write-error-message';
import { githubKeys } from '../queries';

interface CreatePrFormProps {
  readonly chatId: string;
  /**
   * True when the current branch has commits its upstream lacks, or no upstream.
   * Not a convenience flag: it decides whether the branch is pushed first, and
   * `gh` refuses a branch that is not fully pushed.
   */
  readonly needsPush: boolean;
  readonly defaultTitle: string;
  readonly onDone: () => void;
}

/**
 * The create-pull-request form, with the push it usually needs first.
 *
 * `gh pr create` asks where to push a branch the remote has never seen. Prompts
 * are disabled on the runtime, so it fails instead, on precisely the branch
 * somebody most wants a pull request for. So the request asks the hub to push first.
 * The hub does both: it alone can check, before the push, that a pull request can follow.
 * One button, because "push" and "create the pull request" are one intention.
 *
 * @example
 * <CreatePrForm chatId={chatId} needsPush defaultTitle="Fix the rail" onDone={close} />
 */
export function CreatePrForm({ chatId, needsPush, defaultTitle, onDone }: CreatePrFormProps) {
  const { t } = useI18n(githubMessages);
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [title, setTitle] = useState(defaultTitle);
  const [body, setBody] = useState('');
  const [draft, setDraft] = useState(false);
  // Set once the server says the pull request was created but could not be
  // read back; `url` is the link it recovered, if any.
  const [unreadable, setUnreadable] = useState<{ readonly url: string | null } | null>(null);
  const titleId = useId();
  const bodyId = useId();

  const mutation = useMutation({
    mutationFn: (): Promise<GithubCreatePrResponse> =>
      createPullRequest({
        chatId,
        title,
        body: body || undefined,
        draft,
        ...(needsPush && { push: true }),
      }),
    onSuccess: async (result) => {
      if (result.state === 'created-unreadable') {
        // The pull request exists; only its details could not be read back.
        // The form is replaced rather than left open with the draft in it,
        // because the obvious next click would open a duplicate.
        setUnreadable({ url: result.url });
        await queryClient.invalidateQueries({ queryKey: githubKeys.all });
        return;
      }
      if (result.state !== 'ok') {
        toast(t.github.connection[result.state], 'error');
        return;
      }
      toast(
        formatMessage(t.github.createPr.success, { number: String(result.pr.number) }),
        'success'
      );
      // Every list this could appear in, and the branch context that now has a
      // pull request where a moment ago it had none.
      await queryClient.invalidateQueries({ queryKey: githubKeys.all });
      onDone();
    },
    onError: (error) => {
      // A rejected push is about the remote, a rejected create about GitHub, so
      // the toast names the half that failed.
      if (error instanceof ApiError && error.details?.step === 'push') {
        const { pushError } = t.github.createPr;
        const guidance = remoteFailureGuidance(error, t.git.remote);
        toast(
          guidance ? `${pushError} ${guidance}` : resolveApiErrorMessage(error, pushError),
          'error'
        );
        return;
      }
      toast(githubWriteErrorMessage(error, 'create', t.github), 'error');
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim() || mutation.isPending) return;
    mutation.mutate();
  };

  if (unreadable) {
    return (
      <Callout
        tone="warning"
        title={t.github.createPr.createdUnreadable}
        action={
          <Button type="button" variant="secondary" size="sm" onClick={onDone}>
            {t.github.createPr.done}
          </Button>
        }
      >
        {unreadable.url ? (
          <a
            href={unreadable.url}
            target="_blank"
            rel="noopener noreferrer"
            className="text-fg underline"
          >
            {t.github.createPr.openOnGithub}
          </a>
        ) : null}
      </Callout>
    );
  }

  return (
    <form onSubmit={submit}>
      <Card padded={false} className="space-y-3 p-3">
        <Input
          id={titleId}
          label={t.github.createPr.titleLabel}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder={t.github.createPr.titlePlaceholder}
          maxLength={256}
        />
        <div className="flex flex-col gap-1">
          <label htmlFor={bodyId} className="text-sm font-medium text-fg">
            {t.github.createPr.bodyLabel}
          </label>
          <Textarea
            id={bodyId}
            value={body}
            onChange={(event) => setBody(event.target.value)}
            placeholder={t.github.createPr.bodyPlaceholder}
            rows={4}
          />
        </div>
        <label className="flex cursor-pointer items-center gap-2 text-sm text-fg">
          <Checkbox checked={draft} onChange={(event) => setDraft(event.target.checked)} />
          {t.github.createPr.draftLabel}
        </label>
        {needsPush ? <Callout tone="warning">{t.github.createPr.pushHint}</Callout> : null}
        <div className="flex justify-end gap-2">
          {/* Disabled while submitting: onDone only closes the form, it does not
              abort the push or create request, so an enabled Cancel would let a
              pull request appear moments after the form it was made in vanished. */}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onDone}
            disabled={mutation.isPending}
          >
            {t.github.createPr.cancel}
          </Button>
          <Button type="submit" size="sm" disabled={!title.trim() || mutation.isPending}>
            {needsPush ? t.github.actions.pushAndCreatePr : t.github.createPr.submit}
          </Button>
        </div>
      </Card>
    </form>
  );
}
