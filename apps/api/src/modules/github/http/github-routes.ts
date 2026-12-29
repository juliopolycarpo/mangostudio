/**
 * The GitHub rail panel's HTTP surface.
 *
 * Two shapes of route, and the difference is the whole design. Eight are
 * chat-scoped: they resolve the chat's workdir *and* its environment, because
 * `gh` runs on the machine the chat is pinned to and the workdir is a path on
 * that machine. Threading only the workdir is the bug the previous change
 * fixed — it answered about the hub's filesystem and the hub's GitHub account —
 * so `resolveTarget` below returns both or neither, and no handler assembles a
 * selection on its own.
 *
 * The ninth, the inbox, is not chat-scoped at all. "Waiting on your review"
 * spans every repository the account can see, so there is no chat whose workdir
 * would pick one. It takes an `environmentId` to choose whose `gh` answers and
 * runs in that runtime's home directory.
 *
 * No read adds an error code. `gh-not-installed`, `not-authenticated`,
 * `no-remote` and `not-a-github-remote` are 200s carrying a state — a checkout
 * with no GitHub remote is a successful read of a repository that has nothing
 * to say — and `ApiErrorResponse` stays for calls that actually failed. A write
 * that failed answers `GITHUB_WRITE_FAILED`, naming the write and, when a person
 * can do something about it, the reason. A checkout that would leave commits on
 * no branch answers `DETACHED_COMMITS`, as the Git switches do.
 */

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import {
  type ApiErrorResponse,
  ApiErrorResponseSchema,
  ERROR_CODES,
} from '@mangostudio/shared/errors';
import {
  GITHUB_LIST_LIMIT_DEFAULT,
  GithubContextQuerySchema,
  GithubContextSchema,
  GithubCreatePrBodySchema,
  GithubCreatePrResponseSchema,
  GithubInboxQuerySchema,
  GithubInboxResponseSchema,
  GithubIssuesQuerySchema,
  GithubIssuesResponseSchema,
  GithubPrActionBodySchema,
  GithubPrActionResponseSchema,
  GithubPrCheckoutBodySchema,
  GithubPrChecksResponseSchema,
  GithubPrDetailResponseSchema,
  GithubPrRefQuerySchema,
  GithubPrsQuerySchema,
  GithubPrsResponseSchema,
  GithubPrThreadsResponseSchema,
  type GithubWriteFailureReason,
  type GithubWriteOperation,
  summarizeGhSubcommand,
} from '@mangostudio/shared/github';
import { Elysia, type ElysiaStatus, status } from 'elysia';

import { getDb } from '../../../db/database';
import { type ApiErrorStatus, apiErrorStatus } from '../../../lib/api-error-status';
import { environmentUnavailableResponse } from '../../../lib/environment-unavailable';
import { requireAuth } from '../../../plugins/auth-middleware';
import {
  chatAccessDenied,
  type ChatTargetRefusal,
  chatWorkdirConflict,
  resolveChatWorkdir,
} from '../../chats/application/chat-workdir';
import { gitWriteErrorBody } from '../../git/application/git-write-error-body';
import { GitWriteError } from '../../git/application/git-write-service';
import { type GetGithubContext, getGithubContext } from '../application/github-context-service';
import { type GithubReadService, githubReadService } from '../application/github-read-service';
import {
  GithubHeadError,
  GithubPushError,
  GithubWriteReadbackError,
  type GithubWriteService,
  githubWriteService,
} from '../application/github-write-service';
import { GithubOutputError } from '../domain/gh-output';
import { classifyGhWriteFailure } from '../domain/gh-write-failure';
import {
  GhCliError,
  GhCommandTooLongError,
  GhMutationDeniedError,
  type GhRuntimeSelection,
} from '../infrastructure/gh-cli';

/** Everything a chat-scoped GitHub call needs, resolved once per request. */
interface GithubTarget {
  readonly workdir: string;
  readonly chatId: string;
  readonly selection: GhRuntimeSelection;
}

export interface GithubRouteDeps {
  readonly resolveContext?: GetGithubContext;
  readonly reads?: GithubReadService;
  readonly writes?: GithubWriteService;
}

/**
 * The response codes every chat-scoped GitHub route can answer with, declared once.
 *
 * Deliberately not `as const`: spread into a route's `response` map, a readonly
 * object makes Eden read the whole error channel as `unknown`, and every client
 * call site loses `error.value`. `api-client-types.test.ts` pins this.
 */
const CHAT_SCOPED_ERRORS = {
  403: ApiErrorResponseSchema,
  404: ApiErrorResponseSchema,
  409: ApiErrorResponseSchema,
  500: ApiErrorResponseSchema,
  503: ApiErrorResponseSchema,
};

/** 422 is what a push before the pull request can answer. */
const CHAT_SCOPED_WRITE_ERRORS = { ...CHAT_SCOPED_ERRORS, 422: ApiErrorResponseSchema };

/**
 * Builds the GitHub routes over injected services.
 *
 * @example
 * const routes = createGithubRoutes({ reads: fakeReadService });
 */
export function createGithubRoutes(deps: GithubRouteDeps = {}) {
  const resolveContext = deps.resolveContext ?? getGithubContext;
  const reads = deps.reads ?? githubReadService;
  const writes = deps.writes ?? githubWriteService;

  return new Elysia().use(requireAuth).group('/github', (app) =>
    app
      .get(
        '/context',
        {
          query: GithubContextQuerySchema,
          response: { 200: GithubContextSchema, ...CHAT_SCOPED_ERRORS },
        },
        async ({ query, request, set, user }) => {
          const target = await resolveTarget(query.chatId, user?.id ?? '');
          if ('error' in target) return target.error;
          return await guard(set, () =>
            resolveContext(target.workdir, target.selection, request.signal)
          );
        }
      )
      .get(
        '/inbox',
        {
          query: GithubInboxQuerySchema,
          response: {
            200: GithubInboxResponseSchema,
            // Declared because `guard` can answer it for any route; the inbox
            // never runs a write, so in practice it is not sent here.
            403: ApiErrorResponseSchema,
            500: ApiErrorResponseSchema,
            503: ApiErrorResponseSchema,
          },
        },
        async ({ query, set, user }) =>
          await guard(set, () =>
            reads.getInbox({
              // No chat, so no chat to take an environment from: the query says
              // which machine, and absent means this user's local one.
              selection: {
                userId: user?.id ?? '',
                environmentId: query.environmentId ?? LOCAL_ENVIRONMENT_ID,
              },
              limit: query.limit ?? GITHUB_LIST_LIMIT_DEFAULT,
              refresh: query.refresh,
            })
          )
      )
      .get(
        '/prs',
        {
          query: GithubPrsQuerySchema,
          response: { 200: GithubPrsResponseSchema, ...CHAT_SCOPED_ERRORS },
        },
        async ({ query, set, user }) => {
          const target = await resolveTarget(query.chatId, user?.id ?? '');
          if ('error' in target) return target.error;
          return await guard(set, () =>
            reads.listPullRequests({
              ...repoRequest(target),
              filter: query.filter ?? 'open',
              limit: query.limit ?? GITHUB_LIST_LIMIT_DEFAULT,
              refresh: query.refresh,
            })
          );
        }
      )
      .get(
        '/issues',
        {
          query: GithubIssuesQuerySchema,
          response: { 200: GithubIssuesResponseSchema, ...CHAT_SCOPED_ERRORS },
        },
        async ({ query, set, user }) => {
          const target = await resolveTarget(query.chatId, user?.id ?? '');
          if ('error' in target) return target.error;
          return await guard(set, () =>
            reads.listIssues({
              ...repoRequest(target),
              filter: query.filter ?? 'open',
              limit: query.limit ?? GITHUB_LIST_LIMIT_DEFAULT,
              refresh: query.refresh,
            })
          );
        }
      )
      .get(
        '/pr',
        {
          query: GithubPrRefQuerySchema,
          response: { 200: GithubPrDetailResponseSchema, ...CHAT_SCOPED_ERRORS },
        },
        async ({ query, set, user }) => {
          const target = await resolveTarget(query.chatId, user?.id ?? '');
          if ('error' in target) return target.error;
          return await guard(set, () =>
            reads.getPullRequest({
              ...repoRequest(target),
              number: query.number,
              refresh: query.refresh,
            })
          );
        }
      )
      .get(
        '/pr/checks',
        {
          query: GithubPrRefQuerySchema,
          response: { 200: GithubPrChecksResponseSchema, ...CHAT_SCOPED_ERRORS },
        },
        async ({ query, set, user }) => {
          const target = await resolveTarget(query.chatId, user?.id ?? '');
          if ('error' in target) return target.error;
          return await guard(set, () =>
            reads.getPullRequestChecks({
              ...repoRequest(target),
              number: query.number,
              refresh: query.refresh,
            })
          );
        }
      )
      .get(
        '/pr/review-threads',
        {
          query: GithubPrRefQuerySchema,
          response: { 200: GithubPrThreadsResponseSchema, ...CHAT_SCOPED_ERRORS },
        },
        async ({ query, set, user }) => {
          const target = await resolveTarget(query.chatId, user?.id ?? '');
          if ('error' in target) return target.error;
          return await guard(set, () =>
            reads.getReviewThreads({
              ...repoRequest(target),
              number: query.number,
              refresh: query.refresh,
            })
          );
        }
      )
      .post(
        '/pr',
        {
          body: GithubCreatePrBodySchema,
          response: { 200: GithubCreatePrResponseSchema, ...CHAT_SCOPED_WRITE_ERRORS },
        },
        async ({ body, request, set, user }) => {
          const target = await resolveTarget(body.chatId, user?.id ?? '');
          if ('error' in target) return target.error;
          return await guardWrite(set, 'create', () =>
            writes.createPullRequest(writeRequest(target, request.signal), body)
          );
        }
      )
      .post(
        '/pr/ready',
        {
          body: GithubPrActionBodySchema,
          response: { 200: GithubPrActionResponseSchema, ...CHAT_SCOPED_WRITE_ERRORS },
        },
        async ({ body, request, set, user }) => {
          const target = await resolveTarget(body.chatId, user?.id ?? '');
          if ('error' in target) return target.error;
          return await guardWrite(set, 'ready', () =>
            writes.markPullRequestReady(writeRequest(target, request.signal), body)
          );
        }
      )
      .post(
        '/pr/checkout',
        {
          body: GithubPrCheckoutBodySchema,
          response: { 200: GithubPrActionResponseSchema, ...CHAT_SCOPED_WRITE_ERRORS },
        },
        async ({ body, request, set, user }) => {
          const target = await resolveTarget(body.chatId, user?.id ?? '');
          if ('error' in target) return target.error;
          return await guardWrite(set, 'checkout', () =>
            writes.checkoutPullRequest(writeRequest(target, request.signal), body)
          );
        }
      )
  );
}

export const githubRoutes = createGithubRoutes();

/**
 * Resolves the chat's workdir and the machine it lives on, together.
 *
 * The environment travels with the workdir because one is meaningless without
 * the other: a path on a WSL host read on the hub names a different directory
 * or none at all.
 */
async function resolveTarget(
  chatId: string,
  userId: string
): Promise<GithubTarget | { error: ChatTargetRefusal }> {
  const resolution = await resolveChatWorkdir(chatId, userId, getDb());
  if (resolution.state === 'no-workdir') return { error: chatWorkdirConflict() };
  if (resolution.state !== 'ok') return { error: chatAccessDenied(resolution) };
  return {
    workdir: resolution.workdir,
    chatId: resolution.chat.id,
    selection: { userId, environmentId: resolution.chat.environmentId },
  };
}

function repoRequest(target: GithubTarget) {
  return { workdir: target.workdir, selection: target.selection };
}

function writeRequest(target: GithubTarget, signal: AbortSignal) {
  return { ...repoRequest(target), chatId: target.chatId, signal };
}

const GITHUB_WRITE_ERRORS: Readonly<Record<GithubWriteOperation, string>> = {
  create: 'The pull request could not be created',
  ready: 'The pull request could not be marked as ready for review',
  checkout: 'The pull request branch could not be checked out',
};

type ResponseHeaders = { headers?: Record<string, string | number | string[]> };

/**
 * Runs one GitHub read and turns any failure into a fixed 500 — except an
 * unreachable environment (503).
 *
 * gh's own output never reaches the body. Its stderr routinely carries the
 * repository, the branch, the account and occasionally an API URL with a
 * request id — none of which a client asked for — so the detail is logged and
 * the response says only that the read failed.
 */
async function guard<T>(
  set: ResponseHeaders,
  run: () => Promise<T>
): Promise<T | GithubSetupFailure | ElysiaStatus<500, ApiErrorResponse>> {
  try {
    return await run();
  } catch (error) {
    const setupFailure = githubSetupFailure(error, set);
    if (setupFailure) return setupFailure;
    logGithubFailure(error);
    return status(500, {
      error: 'GitHub context could not be read',
      code: error instanceof GithubOutputError ? error.code : ERROR_CODES.INTERNAL,
    });
  }
}

/**
 * {@link guard} for a write: the answer names the write that failed, and carries
 * the reason as a code when a person can act on it, for the client to phrase.
 * gh's output stays out of this body too; it only picks the code.
 */
async function guardWrite<T>(
  set: ResponseHeaders,
  operation: GithubWriteOperation,
  run: () => Promise<T>
): Promise<
  | T
  | GithubSetupFailure
  | ElysiaStatus<409 | 500, ApiErrorResponse>
  | ApiErrorStatus<GitWriteError['status']>
> {
  try {
    return await run();
  } catch (error) {
    const setupFailure = githubSetupFailure(error, set);
    if (setupFailure) return setupFailure;
    // The refusals of `refuseToLoseDetachedHead`, which a person can act on.
    if (
      error instanceof GitWriteError &&
      (error.code === ERROR_CODES.DETACHED_COMMITS ||
        error.code === ERROR_CODES.GIT_OPERATION_UNFINISHED)
    ) {
      return apiErrorStatus(error.status, gitWriteErrorBody(error));
    }
    if (error instanceof GithubPushError) {
      const body = gitWriteErrorBody(error.cause);
      return apiErrorStatus(error.cause.status, {
        ...body,
        details: { ...body.details, step: 'push' },
      });
    }
    if (!(error instanceof GithubHeadError)) {
      logGithubFailure(error instanceof GithubWriteReadbackError ? error.cause : error);
    }
    const reason = githubWriteFailureReason(error);
    const body: ApiErrorResponse = {
      error:
        reason === 'applied-unreadable'
          ? 'The change was made, but the pull request could not be read back'
          : GITHUB_WRITE_ERRORS[operation],
      code: ERROR_CODES.GITHUB_WRITE_FAILED,
      details: { operation, ...(reason ? { reason } : {}) },
    };
    return reason && reason !== 'applied-unreadable' ? status(409, body) : status(500, body);
  }
}

function githubWriteFailureReason(error: unknown): GithubWriteFailureReason | undefined {
  if (error instanceof GithubWriteReadbackError) return 'applied-unreadable';
  if (error instanceof GithubHeadError) return error.reason;
  if (error instanceof GhCommandTooLongError) return 'description-too-long';
  if (error instanceof GhCliError)
    return classifyGhWriteFailure(`${error.stderr}\n${error.stdout}`);
  return undefined;
}

type GithubSetupFailure = ElysiaStatus<503, ApiErrorResponse> | ElysiaStatus<403, ApiErrorResponse>;

/** The failures that are about the machine rather than the call. */
function githubSetupFailure(error: unknown, set: ResponseHeaders): GithubSetupFailure | undefined {
  const unavailable = environmentUnavailableResponse(error, set);
  if (unavailable) return unavailable;

  // The owner's consent setting, not a fault: say so, and 403 tells a client
  // that retrying cannot help. Nothing here comes from `gh`, so the message is
  // the error's own.
  if (error instanceof GhMutationDeniedError) {
    return status(403, { error: error.message, code: ERROR_CODES.PERMISSION_DENIED });
  }
  return undefined;
}

function logGithubFailure(error: unknown): void {
  if (error instanceof GhCliError) {
    // A cancelled request is the client hanging up, not a server fault worth logging.
    if (!error.aborted) {
      console.error('[github] gh command failed', {
        // Never the full argv: `gh pr create --title ... --body ...` carries
        // prose somebody wrote — often the repository's own pull-request
        // template — and that is not this log's to keep. The subcommand is
        // what an operator needs to see, matching the runtime's own audit log.
        args: summarizeGhSubcommand(error.args),
        exitCode: error.exitCode,
      });
    }
  } else if (error instanceof GithubOutputError) {
    console.error('[github] invalid gh output', { command: error.command });
  } else {
    console.error('[github] request failed', error);
  }
}
