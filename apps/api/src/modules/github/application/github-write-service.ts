/**
 * The three GitHub writes: open a pull request, mark one ready, check one out.
 *
 * Every one of them answers with the pull request *as it now stands*, and `gh`
 * cannot supply that: `pr create` prints a URL, `pr ready` and `pr checkout`
 * print a confirmation line. So each write is a mutation followed by one read
 * of the same row shape the list serves, which is what lets the panel replace a
 * row in place instead of refetching a page to find out what it just did.
 *
 * Each also drops this machine's cached reads and publishes an invalidation.
 * Without both, a user who opens a pull request watches a 60-second-old list
 * that does not contain it — which reads as the button having failed.
 */

import type {
  GithubCreatePrBody,
  GithubCreatePrResponse,
  GithubPrActionBody,
  GithubPrActionResponse,
  GithubPrCheckoutBody,
  GithubPrSummary,
  GithubWriteFailureReason,
  GithubWriteOperation,
} from '@mangostudio/shared/github';

import { createDiagnosticLogger } from '../../../lib/logger';
import { withRepoMutationLock as withRepoMutationLockDefault } from '../../git/application/git-mutation-lock';
import {
  GitWriteError,
  pushBranch,
  refuseToLoseDetachedHead as refuseToLoseDetachedHeadDefault,
  requireRepoRoot as requireRepoRootDefault,
} from '../../git/application/git-write-service';
import { GhPrSummaryOutputSchema, readGhOutput } from '../domain/gh-output';
import { toPrSummary } from '../domain/github-normalizers';
import {
  ghCli,
  type GhCommandTarget,
  GhMutationDeniedError,
  type GhRuntimeSelection,
  type GithubCli,
} from '../infrastructure/gh-cli';
import { readPullRequestTemplate } from '../infrastructure/pull-request-inputs';
import { type GithubCache, githubCache } from './github-cache';
import { publishGithubWriteInvalidation } from './github-realtime-service';
import { createGithubRepoResolver, type ResolveGithubRepo } from './github-repo-resolver';
import { type ReadPullRequestHead, readPullRequestHead } from './pull-request-head';

/** `https://github.com/owner/repo/pull/123` — the only thing `pr create` prints. */
const PR_URL_PATTERN = /https?:\/\/\S*\/pull\/(\d+)\b/;

const logger = createDiagnosticLogger('github-write');

/**
 * The change landed and only reading the pull request back failed. Its own class
 * so the answer does not say that nothing happened.
 */
export class GithubWriteReadbackError extends Error {
  constructor(options: ErrorOptions) {
    super('The GitHub write landed, but its pull request could not be read back.', options);
    this.name = 'GithubWriteReadbackError';
  }
}

/** No pull request can come out of the checked-out branch, so nothing was pushed. */
export class GithubHeadError extends Error {
  constructor(
    readonly reason: Extract<
      GithubWriteFailureReason,
      'head-is-base' | 'base-unknown' | 'no-commits'
    >
  ) {
    super(`The checked-out branch cannot be the head of a pull request: ${reason}.`);
    this.name = 'GithubHeadError';
  }
}

/** The push before the pull request failed, so `gh` was not asked for one. */
export class GithubPushError extends Error {
  constructor(override readonly cause: GitWriteError) {
    super('The branch could not be pushed.', { cause });
    this.name = 'GithubPushError';
  }
}

/** What every write needs to reach the right checkout on the right machine. */
export interface GithubWriteRequest {
  readonly workdir: string;
  readonly chatId: string;
  readonly selection: GhRuntimeSelection;
  readonly signal?: AbortSignal;
}

export interface GithubWriteService {
  readonly createPullRequest: (
    request: GithubWriteRequest,
    body: GithubCreatePrBody
  ) => Promise<GithubCreatePrResponse>;
  readonly markPullRequestReady: (
    request: GithubWriteRequest,
    body: GithubPrActionBody
  ) => Promise<GithubPrActionResponse>;
  readonly checkoutPullRequest: (
    request: GithubWriteRequest,
    body: GithubPrCheckoutBody
  ) => Promise<GithubPrActionResponse>;
}

export interface GithubWriteServiceOptions {
  readonly client?: GithubCli;
  readonly resolveRepo?: ResolveGithubRepo;
  readonly cache?: GithubCache;
  /** Injected so a test can supply a template without a filesystem. */
  readonly pullRequestTemplate?: (request: GithubWriteRequest) => Promise<string>;
  readonly publish?: typeof publishGithubWriteInvalidation;
  /**
   * Injected so a test can serialize a checkout without a real git checkout
   * or the runtime connection `requireRepoRoot` resolves it through.
   */
  readonly requireRepoRoot?: typeof requireRepoRootDefault;
  readonly withRepoMutationLock?: typeof withRepoMutationLockDefault;
  readonly refuseToLoseDetachedHead?: typeof refuseToLoseDetachedHeadDefault;
  /** Injected, like `push`, so a test can open a pull request without a checkout. */
  readonly readHead?: ReadPullRequestHead;
  readonly push?: typeof pushBranch;
}

/**
 * Builds the three writes over one gh facade.
 *
 * @example
 * const writes = createGithubWriteService({ client: fakeCli });
 * await writes.markPullRequestReady(request, { chatId, number: 42 });
 */
export function createGithubWriteService(
  options: GithubWriteServiceOptions = {}
): GithubWriteService {
  const client = options.client ?? ghCli;
  const resolveRepo = options.resolveRepo ?? createGithubRepoResolver(client);
  const cache = options.cache ?? githubCache;
  const pullRequestTemplate = options.pullRequestTemplate ?? readPullRequestTemplate;
  const publish = options.publish ?? publishGithubWriteInvalidation;
  const requireRepoRoot = options.requireRepoRoot ?? requireRepoRootDefault;
  const withRepoMutationLock = options.withRepoMutationLock ?? withRepoMutationLockDefault;
  const refuseToLoseDetachedHead =
    options.refuseToLoseDetachedHead ?? refuseToLoseDetachedHeadDefault;
  const readHead = options.readHead ?? readPullRequestHead;
  const push = options.push ?? pushBranch;

  const target = (request: GithubWriteRequest): GhCommandTarget => ({
    cwd: request.workdir,
    selection: request.selection,
    ...(request.signal ? { signal: request.signal } : {}),
  });

  /** Reads back the row the panel will render, after the mutation succeeded. */
  async function readSummary(
    request: GithubWriteRequest,
    number: number
  ): Promise<GithubPrSummary> {
    const result = await client.run('pr.view-summary', { number }, target(request));
    return readGhOutput('pr.view-summary', result.stdout, GhPrSummaryOutputSchema, toPrSummary);
  }

  /** Drops the stale reads and tells the panels, in that order. */
  function settle(
    request: GithubWriteRequest,
    operation: GithubWriteOperation,
    root?: string
  ): void {
    cache.clear(request.selection);
    // Fire-and-forget: the initiating chat is published synchronously inside,
    // and the sibling fan-out that follows is failure-isolated there.
    void publish(
      {
        userId: request.selection.userId,
        chatId: request.chatId,
        environmentId: request.selection.environmentId,
        workdir: request.workdir,
        ...(root ? { root } : {}),
      },
      operation
    );
  }

  /**
   * `pr ready` and `pr checkout` differ only in the command they run, so they
   * share the ladder, the read-back and the invalidation rather than repeating
   * them — which is also how the two stay unable to drift apart.
   */
  async function runPrAction(
    request: GithubWriteRequest,
    { number, abandonCommit }: GithubPrCheckoutBody,
    command: 'pr.ready' | 'pr.checkout',
    operation: GithubWriteOperation
  ): Promise<GithubPrActionResponse> {
    const resolution = await resolveRepo(request.workdir, request.selection, request.signal);
    if (resolution.state !== 'ok') return resolution;

    const runMutation = () => client.run(command, { number }, target(request));
    // `pr checkout` fetches a ref and switches the working tree, exactly what
    // the git write service's own mutations do — and it runs outside their
    // queue unless it takes the same lock. Serializing it here is what stops
    // a checkout from racing a stage, commit, branch switch, or worktree
    // operation on the same repository against a moving index or working tree.
    // The resolved root also widens the invalidation fan-out below to every
    // chat under it, not just chats bound to this exact workdir string (#944).
    let root: string | undefined;
    if (command === 'pr.checkout') {
      const checkoutRoot = await requireRepoRoot(
        request.workdir,
        request.signal,
        request.selection
      );
      root = checkoutRoot;
      await withRepoMutationLock(
        request.selection,
        checkoutRoot,
        async () => {
          await refuseToLoseDetachedHead(checkoutRoot, request.selection, abandonCommit);
          return await runMutation();
        },
        request.signal
      );
    } else {
      await runMutation();
    }
    // The mutation already landed on GitHub or the working tree at this
    // point; only the convenience readback below can still fail. Settling
    // first means an aborted, timed-out, or unparseable readback still leaves
    // the cache and realtime subscribers correct, instead of quietly keeping
    // the pre-mutation state and inviting a retry of something that already
    // happened.
    settle(request, operation, root);
    try {
      return { state: 'ok', pr: await readSummary(request, number) };
    } catch (error) {
      throw new GithubWriteReadbackError({ cause: error });
    }
  }

  return {
    async createPullRequest(request, body) {
      const resolution = await resolveRepo(request.workdir, request.selection, request.signal);
      if (resolution.state !== 'ok') return resolution;

      // Everything that rules the pull request out comes before the push, which cannot be undone.
      const { workdir, selection, chatId, signal } = request;
      const head = await readHead({ workdir, selection, signal });
      const conflict = head?.baseConflict(resolution.repo, body.base);
      if (conflict === 'head-is-base' || (conflict && body.push)) {
        throw new GithubHeadError(conflict);
      }
      if (await head?.addsNoCommits(resolution.repo, body.base)) {
        throw new GithubHeadError('no-commits');
      }
      if (body.push) {
        if (!(await client.canMutate(selection))) throw new GhMutationDeniedError();
        try {
          await push(workdir, { branchOnly: true }, { ...selection, chatId }, signal);
        } catch (error) {
          throw error instanceof GitWriteError ? new GithubPushError(error) : error;
        }
      }

      // Empty is a legitimate body and still passed as `--body=`: omitting the
      // flag is what sends gh to the interactive editor, which cannot open
      // under `GH_PROMPT_DISABLED=1`.
      const prBody = body.body ?? (await pullRequestTemplate(request));
      const created = await client.run(
        'pr.create',
        {
          title: body.title,
          body: prBody,
          draft: body.draft ?? false,
          ...(body.base ? { base: body.base } : {}),
        },
        target(request)
      );

      // Same ordering as runPrAction, and for the same reason: gh pr create
      // already opened the pull request by the time this line runs, so
      // settling before parsing its URL and reading it back keeps a
      // malformed readback from masking a mutation that already succeeded.
      settle(request, 'create');
      // Unlike `pr ready` and `pr checkout`, nothing past this point may
      // surface as a failure: the pull request exists, and a form that reports
      // otherwise invites the caller to open a second one. Say it was created,
      // and link it when we can.
      const opened = parsePullRequestUrl(created.stdout);
      if (opened === null) {
        logger.warn('create_url_unrecognised', {
          chatId: request.chatId,
          environmentId: request.selection.environmentId,
        });
        return { state: 'created-unreadable', url: null };
      }
      try {
        const pr = await readSummary(request, opened.number);
        return { state: 'ok', repo: resolution.repo, pr };
      } catch (error) {
        logger.warn('create_readback_failed', {
          chatId: request.chatId,
          environmentId: request.selection.environmentId,
          error: error instanceof Error ? error.message : String(error),
        });
        return { state: 'created-unreadable', url: opened.url };
      }
    },

    async markPullRequestReady(request, body) {
      return await runPrAction(request, body, 'pr.ready', 'ready');
    },

    async checkoutPullRequest(request, body) {
      return await runPrAction(request, body, 'pr.checkout', 'checkout');
    },
  };
}

/** The process-wide write service the routes use; tests inject their own. */
export const githubWriteService = createGithubWriteService();

/**
 * Recovers the new pull request's URL and number from what `gh pr create`
 * prints, or `null` when nothing in it names one.
 *
 * Reading the number back from the URL — rather than running a bare `gh pr
 * view` on the current branch — answers about the pull request that was just
 * opened, not about whatever branch the working tree is on by the time it runs.
 */
function parsePullRequestUrl(stdout: string): { url: string; number: number } | null {
  const match = PR_URL_PATTERN.exec(stdout);
  if (!match?.[1]) return null;
  return { url: match[0], number: Number.parseInt(match[1], 10) };
}
