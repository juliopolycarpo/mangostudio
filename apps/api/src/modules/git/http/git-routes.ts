import {
  type ApiErrorResponse,
  ApiErrorResponseSchema,
  ERROR_CODES,
} from '@mangostudio/shared/errors';
import {
  AddWorktreeBodySchema,
  CheckoutRemoteBranchBodySchema,
  CommitBodySchema,
  CommitResponseSchema,
  CreateBranchBodySchema,
  DeleteBranchBodySchema,
  DiscardPathsBodySchema,
  GenerateCommitMessageBodySchema,
  GenerateCommitMessageResponseSchema,
  GitBatchStateRequestSchema,
  GitBatchStateResponseSchema,
  GitBranchesResponseSchema,
  GitCommitDetailsResponseSchema,
  GitCommitQuerySchema,
  GitDiffQuerySchema,
  GitDiffResponseSchema,
  GitFetchBodySchema,
  GitHeadMessageResponseSchema,
  GitHistoryQuerySchema,
  GitHistoryResponseSchema,
  GitPushBodySchema,
  GitPushResponseSchema,
  GitRemoteBodySchema,
  GitRepoStateSchema,
  GitStateQuerySchema,
  GitStatusSchema,
  GitWorktreeListResponseSchema,
  InitRepoBodySchema,
  InitRepoResponseSchema,
  RemoveWorktreeBodySchema,
  RenameBranchBodySchema,
  StagePathsBodySchema,
  StashApplyBodySchema,
  StashDropBodySchema,
  StashListResponseSchema,
  StashPopBodySchema,
  StashSaveBodySchema,
  SwitchBranchBodySchema,
  UnstagePathsBodySchema,
} from '@mangostudio/shared/git';
import { Elysia, type ElysiaStatus, status } from 'elysia';
import type { Kysely } from 'kysely';

import { getDb } from '../../../db/database';
import type { Database } from '../../../db/types';
import { type ApiErrorStatus, apiErrorStatus } from '../../../lib/api-error-status';
import { withoutUrlSecrets } from '../../../lib/credential-policy';
import {
  environmentUnavailableResponse,
  isEnvironmentUnavailable,
} from '../../../lib/environment-unavailable';
import { generationDeadlineResponse } from '../../../lib/generation-deadline-response';
import { requireAuth } from '../../../plugins/auth-middleware';
import { getAppSettings } from '../../app-settings/application/app-settings-service';
import {
  chatAccessDenied,
  type ChatTargetRefusal,
  chatWorkdirConflict,
  resolveChatWorkdir,
} from '../../chats/application/chat-workdir';
import {
  type ChatRecord,
  listByIdsForUser,
  listOtherChatWorkdirs,
} from '../../chats/infrastructure/chat-repository';
import { NoModelAvailableError } from '../../generation/application/resolve-model';
import { resolveRunnerAgentProfile } from '../../generation/application/resolve-runner-agent';
import { selectTurnModel } from '../../generation/application/select-turn-model';
import { ProviderReplyError } from '../../generation/application/turn-failure';
import { modelUnavailableResponse } from '../../generation/http/model-unavailable-response';
import {
  EmptyGeneratedCommitMessageError,
  generateCommitMessageUseCase,
  NoCommitChangesError,
} from '../application/generate-commit-message';
import { getBatchGitSummaries } from '../application/git-batch-status-service';
import {
  getCommitDetails,
  getFileDiff,
  getHeadMessage,
  listHistory,
} from '../application/git-navigation-service';
import type { GitInvalidationTarget } from '../application/git-realtime-service';
import { getRepoState } from '../application/git-status-service';
import { addWorktree, listWorktrees, removeWorktree } from '../application/git-worktree-service';
import { gitWriteErrorBody } from '../application/git-write-error-body';
import {
  checkoutRemoteBranch,
  commitChanges,
  createBranch,
  deleteBranch,
  discardPaths,
  fetchRemote,
  GitWriteError,
  initRepo,
  listBranches,
  pullFastForward,
  pushBranch,
  renameBranch,
  stagePaths,
  stashApply,
  stashDrop,
  stashList,
  stashPop,
  stashSave,
  switchBranch,
  unstagePaths,
} from '../application/git-write-service';
import type { OtherChatWorkdirs } from '../application/worktree-ownership';
import { GitCliError } from '../infrastructure/git-cli';

/**
 * The error codes a chat-scoped Git route can answer with, declared once.
 *
 * Deliberately not `as const`: spread into a route's `response` map, a readonly
 * object makes Eden read the whole error channel as `unknown`, and every client
 * call site loses `error.value`. `api-client-types.test.ts` pins this.
 */
const CHAT_GIT_ERRORS = {
  403: ApiErrorResponseSchema,
  404: ApiErrorResponseSchema,
  409: ApiErrorResponseSchema,
  422: ApiErrorResponseSchema,
  500: ApiErrorResponseSchema,
  503: ApiErrorResponseSchema,
};

/** A gateway can answer with a whole page; its start says what went wrong. */
const MAX_PROVIDER_REASON_LENGTH = 500;

function shortReason(reason: string): string {
  const characters = Array.from(reason);
  return characters.length <= MAX_PROVIDER_REASON_LENGTH
    ? reason
    : `${characters.slice(0, MAX_PROVIDER_REASON_LENGTH - 1).join('')}…`;
}

type GitCommandFailure = ElysiaStatus<503, ApiErrorResponse> | ElysiaStatus<500, ApiErrorResponse>;

/**
 * Answers a failure `gitWriteError` could not name, and logs it: the response says nothing
 * about the cause, so the log is the only place it shows.
 *
 * @example
 * catch (error) { return gitCommandError(error, set); }
 */
export function gitCommandError(
  error: unknown,
  set: { headers?: Record<string, string | number | string[]> }
): GitCommandFailure {
  const unavailable = environmentUnavailableResponse(error, set);
  if (unavailable) return unavailable;

  // A cancelled request is the client hanging up, not a server fault worth logging.
  if (error instanceof GitCliError) {
    if (!error.aborted) {
      console.error('[git] command failed', {
        args: error.args,
        exitCode: error.exitCode,
        stderr: withoutUrlSecrets(error.stderr),
      });
    }
  } else if (!(error instanceof Error && error.name === 'AbortError')) {
    console.error('[git] request failed', withoutUrlSecrets(String(error)));
  }
  return status(500, { error: 'Git command failed', code: ERROR_CODES.INTERNAL });
}

function gitWriteError(
  error: unknown,
  set: { headers?: Record<string, string | number | string[]> }
): GitCommandFailure | ApiErrorStatus<GitWriteError['status']> {
  if (!(error instanceof GitWriteError)) return gitCommandError(error, set);
  return apiErrorStatus(error.status, gitWriteErrorBody(error));
}

/** The checkout one chat-scoped request acts on, and whom its writes notify. */
interface ChatRepo {
  readonly workdir: string;
  readonly chat: ChatRecord;
  readonly invalidationTarget: GitInvalidationTarget;
}

async function routeWorkdir(
  chatId: string,
  userId: string
): Promise<ChatRepo | { error: ChatTargetRefusal }> {
  const resolution = await resolveChatWorkdir(chatId, userId, getDb());
  if (resolution.state === 'ok') {
    return {
      workdir: resolution.workdir,
      chat: resolution.chat,
      invalidationTarget: {
        userId,
        chatId: resolution.chat.id,
        environmentId: resolution.chat.environmentId,
      },
    };
  }
  if (resolution.state === 'no-workdir') {
    return { error: chatWorkdirConflict() };
  }
  return { error: chatAccessDenied(resolution) };
}

/**
 * Runs one Git call against a chat's checkout, answering the refusal when the
 * chat has none and mapping whatever the call throws.
 *
 * Only `run` is inside the catch: resolving the chat is a database read, and a
 * storage failure there must not be reported as "Git command failed".
 *
 * @example
 * await withChatRepo(set, query.chatId, userId, ({ workdir, invalidationTarget }) =>
 *   listBranches(workdir, request.signal, invalidationTarget)
 * );
 */
async function withChatRepo<T>(
  set: { headers?: Record<string, string | number | string[]> },
  chatId: string,
  userId: string,
  run: (repo: ChatRepo) => Promise<T>
): Promise<T | ChatTargetRefusal | ReturnType<typeof gitWriteError>> {
  const resolved = await routeWorkdir(chatId, userId);
  if ('error' in resolved) return resolved.error;
  try {
    return await run(resolved);
  } catch (error) {
    return gitWriteError(error, set);
  }
}

/**
 * Where the caller's other chats are bound on the caller's machine: the one
 * input every worktree list needs that the git layer, which holds no database,
 * cannot read itself.
 */
function otherChatWorkdirsOf(target: GitInvalidationTarget): OtherChatWorkdirs {
  return () => listOtherChatWorkdirs(target.userId, target.environmentId, target.chatId, getDb());
}

/**
 * The model that answers the chat, so its diff goes to no provider the chat does not use. The
 * replies of a vendor's agent name the vendor's own models, which the hub cannot call.
 */
async function modelAnsweringChat(
  chat: ChatRecord,
  chatId: string,
  userId: string,
  db: Kysely<Database>
): Promise<string | null | undefined> {
  if (chat.runner.kind !== 'mangostudio') return chat.textModel ?? chat.model;
  const { profile } = await resolveRunnerAgentProfile({ db, userId, runner: chat.runner });
  return selectTurnModel({ chat, chatId, agentModel: profile.model }, db);
}

export const gitRoutes = new Elysia().use(requireAuth).group('/git', (app) =>
  app
    .get(
      '/state',
      {
        query: GitStateQuerySchema,
        response: {
          200: GitRepoStateSchema,
          403: ApiErrorResponseSchema,
          404: ApiErrorResponseSchema,
          500: ApiErrorResponseSchema,
          503: ApiErrorResponseSchema,
        },
      },
      async ({ query, request, set, user }) => {
        const resolution = await resolveChatWorkdir(query.chatId, user?.id ?? '', getDb());
        if (resolution.state === 'no-workdir') return { state: 'no-workdir' };
        if (resolution.state !== 'ok') return chatAccessDenied(resolution);

        try {
          return await getRepoState(resolution.workdir, request.signal, {
            userId: user?.id ?? '',
            environmentId: resolution.chat.environmentId,
          });
        } catch (error) {
          return gitCommandError(error, set);
        }
      }
    )
    .post(
      '/state/batch',
      {
        body: GitBatchStateRequestSchema,
        response: {
          200: GitBatchStateResponseSchema,
          500: ApiErrorResponseSchema,
          503: ApiErrorResponseSchema,
        },
      },
      async ({ body, request, set, user }) => {
        const userId = user?.id ?? '';
        // The ownership lookup is a database read, not Git. It stays outside
        // the catch — like `resolveChatWorkdir` on every sibling route — so a
        // storage failure is not reported (and silently unlogged) as
        // "Git command failed".
        const chats = await listByIdsForUser(body.chatIds, userId, getDb());
        try {
          return {
            states: await getBatchGitSummaries({
              chatIds: body.chatIds,
              chats,
              userId,
              signal: request.signal,
            }),
          };
        } catch (error) {
          return gitCommandError(error, set);
        }
      }
    )
    .post(
      '/init',
      {
        body: InitRepoBodySchema,
        response: {
          200: InitRepoResponseSchema,
          403: ApiErrorResponseSchema,
          404: ApiErrorResponseSchema,
          409: ApiErrorResponseSchema,
          500: ApiErrorResponseSchema,
          503: ApiErrorResponseSchema,
        },
      },
      async ({ body, request, set, user }) => {
        const resolved = await routeWorkdir(body.chatId, user?.id ?? '');
        if ('error' in resolved) return resolved.error;

        try {
          return await initRepo(resolved.workdir, resolved.invalidationTarget, request.signal);
        } catch (error) {
          return gitCommandError(error, set);
        }
      }
    )
    .post(
      '/stage',
      {
        body: StagePathsBodySchema,
        response: { 200: GitStatusSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          stagePaths(workdir, body, invalidationTarget, request.signal)
        )
    )
    .post(
      '/unstage',
      {
        body: UnstagePathsBodySchema,
        response: { 200: GitStatusSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          unstagePaths(workdir, body, invalidationTarget, request.signal)
        )
    )
    .post(
      '/discard',
      {
        body: DiscardPathsBodySchema,
        response: { 200: GitStatusSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          discardPaths(workdir, body, invalidationTarget, request.signal)
        )
    )
    .post(
      '/commit-message',
      {
        body: GenerateCommitMessageBodySchema,
        response: {
          200: GenerateCommitMessageResponseSchema,
          ...CHAT_GIT_ERRORS,
          502: ApiErrorResponseSchema,
          504: ApiErrorResponseSchema,
        },
      },
      async ({ body, request, set, user }) => {
        const db = getDb();
        const userId = user?.id ?? '';
        const resolved = await routeWorkdir(body.chatId, userId);
        if ('error' in resolved) return resolved.error;
        const { workdir, chat } = resolved;

        try {
          const repoState = await getRepoState(
            workdir,
            request.signal,
            resolved.invalidationTarget
          );
          if (repoState.state !== 'repo') {
            return status(409, {
              error:
                repoState.state === 'git-unavailable'
                  ? 'Git is not available on this system.'
                  : 'Working directory is not a Git repository',
              code: ERROR_CODES.CONFLICT,
            });
          }
          const settings = await getAppSettings(db, userId);
          return await generateCommitMessageUseCase({
            userId,
            environmentId: chat.environmentId,
            repoRoot: repoState.root,
            status: repoState.status,
            requestedModel: body.model,
            preferredModel: settings.gitSettings.commitMessage.preferredModel,
            chatModel: await modelAnsweringChat(chat, body.chatId, userId, db),
            systemPrompt: settings.gitSettings.commitMessage.systemPrompt,
            maxDiffBytes: settings.gitSettings.commitMessage.maxDiffKb * 1024,
            signal: request.signal,
          });
        } catch (error) {
          if (error instanceof GitCliError || isEnvironmentUnavailable(error)) {
            return gitCommandError(error, set);
          }
          if (error instanceof NoCommitChangesError) {
            return status(409, { error: error.message, code: ERROR_CODES.NOTHING_TO_COMMIT });
          }
          if (error instanceof EmptyGeneratedCommitMessageError) {
            return status(422, { error: error.message, code: ERROR_CODES.GENERATION_EMPTY });
          }
          if (error instanceof NoModelAvailableError) {
            const refusal = modelUnavailableResponse(error);
            return status(refusal.status, refusal.body);
          }
          if (error instanceof ProviderReplyError) {
            // Only the safe text: the cause can quote the key.
            const reason = withoutUrlSecrets(error.message);
            console.error('[git] commit message generation refused by the provider:', reason);
            return status(502, {
              error: shortReason(reason),
              code: ERROR_CODES.PROVIDER_ERROR,
            });
          }
          // A cancelled request is the client hanging up, not a server fault worth logging.
          if (!request.signal.aborted) {
            console.error('[git] commit message generation failed', error);
          }
          const timedOut = generationDeadlineResponse(error);
          if (timedOut) return timedOut;
          return status(500, {
            error: 'Commit message generation failed',
            code: ERROR_CODES.INTERNAL,
          });
        }
      }
    )
    .post(
      '/commit',
      {
        body: CommitBodySchema,
        response: { 200: CommitResponseSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) => {
        const userId = user?.id ?? '';
        return await withChatRepo(
          set,
          body.chatId,
          userId,
          async ({ workdir, invalidationTarget }) => {
            const { gitSettings } = await getAppSettings(getDb(), userId);
            return await commitChanges(
              workdir,
              body,
              gitSettings,
              invalidationTarget,
              request.signal
            );
          }
        );
      }
    )
    .get(
      '/head-message',
      {
        query: GitStateQuerySchema,
        response: { 200: GitHeadMessageResponseSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ query, request, set, user }) => {
        const userId = user?.id ?? '';
        return await withChatRepo(
          set,
          query.chatId,
          userId,
          async ({ workdir, invalidationTarget }) => {
            // `/commit` re-adds this user's trailer from the same setting, so the
            // form must not be prefilled with one it would then duplicate.
            const { gitSettings } = await getAppSettings(getDb(), userId);
            return await getHeadMessage(
              workdir,
              gitSettings.signOff,
              request.signal,
              invalidationTarget
            );
          }
        );
      }
    )
    .post(
      '/stash',
      {
        body: StashSaveBodySchema,
        response: { 200: GitRepoStateSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          stashSave(workdir, body, invalidationTarget, request.signal)
        )
    )
    .post(
      '/stash/pop',
      {
        body: StashPopBodySchema,
        response: { 200: GitRepoStateSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          stashPop(workdir, body, invalidationTarget, request.signal)
        )
    )
    .post(
      '/stash/apply',
      {
        body: StashApplyBodySchema,
        response: { 200: GitRepoStateSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          stashApply(workdir, body, invalidationTarget, request.signal)
        )
    )
    .post(
      '/stash/drop',
      {
        body: StashDropBodySchema,
        response: { 200: StashListResponseSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          stashDrop(workdir, body, invalidationTarget, request.signal)
        )
    )
    .get(
      '/stashes',
      {
        query: GitStateQuerySchema,
        response: { 200: StashListResponseSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ query, request, set, user }) =>
        await withChatRepo(set, query.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          stashList(workdir, request.signal, invalidationTarget)
        )
    )
    .get(
      '/branches',
      {
        query: GitStateQuerySchema,
        response: { 200: GitBranchesResponseSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ query, request, set, user }) =>
        await withChatRepo(set, query.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          listBranches(workdir, request.signal, invalidationTarget)
        )
    )
    .post(
      '/branches/switch',
      {
        body: SwitchBranchBodySchema,
        response: { 200: GitRepoStateSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          switchBranch(workdir, body, invalidationTarget, request.signal)
        )
    )
    .post(
      '/branches/checkout-remote',
      {
        body: CheckoutRemoteBranchBodySchema,
        response: { 200: GitRepoStateSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          checkoutRemoteBranch(workdir, body, invalidationTarget, request.signal)
        )
    )
    .post(
      '/branches',
      {
        body: CreateBranchBodySchema,
        response: { 200: GitRepoStateSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          createBranch(workdir, body, invalidationTarget, request.signal)
        )
    )
    .delete(
      '/branches',
      {
        body: DeleteBranchBodySchema,
        response: { 200: GitBranchesResponseSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          deleteBranch(workdir, body, invalidationTarget, request.signal)
        )
    )
    .post(
      '/branches/rename',
      {
        body: RenameBranchBodySchema,
        response: { 200: GitRepoStateSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          renameBranch(workdir, body, invalidationTarget, request.signal)
        )
    )
    .get(
      '/worktrees',
      {
        query: GitStateQuerySchema,
        response: { 200: GitWorktreeListResponseSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ query, request, set, user }) =>
        await withChatRepo(set, query.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          listWorktrees(
            workdir,
            request.signal,
            invalidationTarget,
            otherChatWorkdirsOf(invalidationTarget)
          )
        )
    )
    .post(
      '/worktrees',
      {
        body: AddWorktreeBodySchema,
        response: { 200: GitWorktreeListResponseSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          addWorktree(
            workdir,
            body,
            invalidationTarget,
            request.signal,
            otherChatWorkdirsOf(invalidationTarget)
          )
        )
    )
    .delete(
      '/worktrees',
      {
        body: RemoveWorktreeBodySchema,
        response: { 200: GitWorktreeListResponseSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          removeWorktree(
            workdir,
            body,
            invalidationTarget,
            request.signal,
            otherChatWorkdirsOf(invalidationTarget)
          )
        )
    )
    .get(
      '/history',
      {
        query: GitHistoryQuerySchema,
        response: { 200: GitHistoryResponseSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ query, request, set, user }) =>
        await withChatRepo(set, query.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          listHistory(workdir, query.cursor, request.signal, invalidationTarget)
        )
    )
    .get(
      '/commit',
      {
        query: GitCommitQuerySchema,
        response: { 200: GitCommitDetailsResponseSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ query, request, set, user }) =>
        await withChatRepo(set, query.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          getCommitDetails(workdir, query.hash, request.signal, invalidationTarget)
        )
    )
    .get(
      '/diff',
      {
        query: GitDiffQuerySchema,
        response: { 200: GitDiffResponseSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ query, request, set, user }) =>
        await withChatRepo(set, query.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          getFileDiff(workdir, query, request.signal, invalidationTarget)
        )
    )
    .post(
      '/fetch',
      {
        body: GitFetchBodySchema,
        response: { 200: GitRepoStateSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          fetchRemote(workdir, body.prune ?? false, invalidationTarget, request.signal)
        )
    )
    .post(
      '/pull',
      {
        body: GitRemoteBodySchema,
        response: { 200: GitRepoStateSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          pullFastForward(workdir, invalidationTarget, request.signal)
        )
    )
    .post(
      '/push',
      {
        body: GitPushBodySchema,
        response: { 200: GitPushResponseSchema, ...CHAT_GIT_ERRORS },
      },
      async ({ body, request, set, user }) =>
        await withChatRepo(set, body.chatId, user?.id ?? '', ({ workdir, invalidationTarget }) =>
          pushBranch(workdir, body, invalidationTarget, request.signal)
        )
    )
);
