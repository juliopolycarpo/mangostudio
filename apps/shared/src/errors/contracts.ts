/** Canonical error code constants shared across API and frontend. */
export const ERROR_CODES = {
  UNAUTHORIZED: 'UNAUTHORIZED',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  NOT_FOUND: 'NOT_FOUND',
  NOT_A_DIRECTORY: 'NOT_A_DIRECTORY',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  VALIDATION: 'VALIDATION',
  CONFLICT: 'CONFLICT',
  OPERATION_EXPIRED: 'OPERATION_EXPIRED',
  PROVIDER_ERROR: 'PROVIDER_ERROR',
  /**
   * A model provider answered HTTP 401 or 403 to a connector's key: it was
   * revoked, expired, or lacks access to the model.
   *
   * Its own code, apart from `PROVIDER_ERROR`, because the remedy is the user's
   * and specific: fix that connector in Settings. Retrying or picking another
   * environment cannot help. Carried by a turn's `SSEErrorEvent` and by a failed
   * subagent result; the message never repeats the provider's own text, which
   * can echo part of the key.
   */
  PROVIDER_CREDENTIAL_REJECTED: 'PROVIDER_CREDENTIAL_REJECTED',
  /** A connector was not deleted because its key could not be removed from `config.toml` or `.env`. */
  CONNECTOR_KEY_NOT_REMOVED: 'CONNECTOR_KEY_NOT_REMOVED',
  /** A save was refused because the hub's keychain would not store a secret value; nothing changed. */
  SECRET_NOT_STORED: 'SECRET_NOT_STORED',
  /**
   * The environment a request targets could not be reached: its runtime is not
   * installed, failed to start, is backing off after a failure, or is disabled.
   * Sent with 503. An HTTP response carries `details.reason` (one of the
   * connection manager's reason classes) and `Retry-After` when the hub has
   * scheduled the next connect attempt; an `SSEErrorEvent` has no `details`,
   * so a stream carries the code and the fixed message only.
   *
   * Its own code, apart from `PROVIDER_ERROR`, so a client can tell "this
   * machine is offline, wait or pick another" from "a model or connector
   * provider rejected the call".
   */
  ENVIRONMENT_UNAVAILABLE: 'ENVIRONMENT_UNAVAILABLE',
  GENERATION_EMPTY: 'GENERATION_EMPTY',
  OWNERSHIP: 'OWNERSHIP',
  RATE_LIMITED: 'RATE_LIMITED',
  UNSUPPORTED: 'UNSUPPORTED',
  CHATGPT_REAUTH_REQUIRED: 'CHATGPT_REAUTH_REQUIRED',
  NOTHING_TO_COMMIT: 'NOTHING_TO_COMMIT',
  AMEND_WITHOUT_HEAD: 'AMEND_WITHOUT_HEAD',
  /** An amend names a commit that is no longer the latest one. */
  HEAD_CHANGED: 'HEAD_CHANGED',
  SIGNING_FAILED: 'SIGNING_FAILED',
  /** The signing key needs a passphrase, and nothing on that machine could give it to Git. */
  SIGNING_KEY_LOCKED: 'SIGNING_KEY_LOCKED',
  /** `git stash push` found no changes it may save, so no entry was made. */
  NOTHING_TO_STASH: 'NOTHING_TO_STASH',
  STASH_CONFLICT: 'STASH_CONFLICT',
  /**
   * The step would lose work of, or cannot run during, a merge, cherry-pick,
   * revert, rebase or `git am` in progress. `details.operation` is that Git
   * command.
   */
  GIT_OPERATION_UNFINISHED: 'GIT_OPERATION_UNFINISHED',
  /** Files are still in conflict, so nothing can be stashed. */
  GIT_CONFLICTS_UNRESOLVED: 'GIT_CONFLICTS_UNRESOLVED',
  /** Conflicted files to stage still have conflict markers; `details.paths` lists them, one per line. */
  CONFLICT_MARKERS: 'CONFLICT_MARKERS',
  /** The stash a request names is gone from the list, or the list has it more than once. */
  STASH_CHANGED: 'STASH_CHANGED',
  CHECKOUT_BLOCKED: 'CHECKOUT_BLOCKED',
  /** `details.tip` is the commit a forced delete has to name. */
  BRANCH_NOT_MERGED: 'BRANCH_NOT_MERGED',
  /** A forced delete names a commit the branch no longer points at. */
  BRANCH_CHANGED: 'BRANCH_CHANGED',
  /** A worktree removal names a commit that worktree no longer has checked out. */
  WORKTREE_CHANGED: 'WORKTREE_CHANGED',
  /** Git removes a worktree with submodules only by force, with what is in them. */
  WORKTREE_HAS_SUBMODULES: 'WORKTREE_HAS_SUBMODULES',
  /**
   * The step would leave a detached HEAD whose commits no branch, remote branch
   * or tag has. `details.tip` is the commit to name in `abandonCommit` to go on.
   */
  DETACHED_COMMITS: 'DETACHED_COMMITS',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  NON_FAST_FORWARD: 'NON_FAST_FORWARD',
  /** On a refused push, `details.tip` is the remote commit a forced push has to name. */
  HISTORY_DIVERGED: 'HISTORY_DIVERGED',
  /** A forced push names a commit the remote branch is no longer at. */
  REMOTE_CHANGED: 'REMOTE_CHANGED',
  GIT_LOCKED: 'GIT_LOCKED',
  GIT_COMMAND_FAILED: 'GIT_COMMAND_FAILED',
  /**
   * A pull request was not opened, marked ready or checked out.
   * `details.operation` says which, and `details.reason` why, when that is one of
   * the causes a person can act on (`GithubWriteFailureReason`).
   */
  GITHUB_WRITE_FAILED: 'GITHUB_WRITE_FAILED',
  /**
   * A library removal would leave no copy of a resource anywhere and the
   * request did not name it in `acknowledgeLastCopy`. Distinct from a plain
   * validation failure because the fix is the user's, not the client's.
   */
  LAST_COPY_UNACKNOWLEDGED: 'LAST_COPY_UNACKNOWLEDGED',
  /**
   * The hub already has an account and its configuration does not open sign-up.
   * Its own code, apart from `PERMISSION_DENIED`, because the remedy is a change
   * to the hub's configuration, not something the person signing up can do.
   */
  SIGN_UP_CLOSED: 'SIGN_UP_CLOSED',
  /** The password that confirms an account deletion is not the account's. */
  WRONG_PASSWORD: 'WRONG_PASSWORD',
  /** A stored key could not be removed, so the account it belongs to was not deleted. */
  ACCOUNT_KEY_NOT_REMOVED: 'ACCOUNT_KEY_NOT_REMOVED',
  /** The request carried a valid API key, but the owner has not enabled the external API. */
  EXTERNAL_API_DISABLED: 'EXTERNAL_API_DISABLED',
  /** An API key attempted an operation its scope or credential policy forbids. */
  API_KEY_SCOPE_FORBIDDEN: 'API_KEY_SCOPE_FORBIDDEN',
  /** The account already owns the maximum number of active API keys. */
  API_KEY_LIMIT_REACHED: 'API_KEY_LIMIT_REACHED',
  /**
   * An external agent would load third-party configuration out of a workspace
   * the user has not yet agreed to trust. Distinct from a plain permission
   * failure because the fix is one explicit choice, not a settings change.
   */
  EXTERNAL_WORKSPACE_UNTRUSTED: 'EXTERNAL_WORKSPACE_UNTRUSTED',
  /**
   * The machine an external agent would run on has not proved that vendor
   * logins belong to the MangoStudio user whose turn it is.
   *
   * Its own code because nothing the user can do in MangoStudio fixes it: the
   * remedy is a per-user OS account, a per-user container or a single-user hub,
   * which is an operator's change. A generic permission error would send people
   * looking through their own settings for a switch that does not exist.
   */
  EXTERNAL_ISOLATION_UNPROVEN: 'EXTERNAL_ISOLATION_UNPROVEN',
  /**
   * The user has not acknowledged this vendor's third-party disclosure, or has
   * acknowledged a materially different one. Distinct from a validation failure
   * because the request is well-formed and the fix is one explicit choice.
   */
  EXTERNAL_DISCLOSURE_REQUIRED: 'EXTERNAL_DISCLOSURE_REQUIRED',
  /**
   * Another MangoStudio chat already holds the native vendor session this
   * request tried to adopt.
   *
   * Its own code because the remedy is neither a retry nor a refresh: one
   * vendor session has one transcript, and the way out is to use the chat that
   * already has it — or to let that chat's lease expire.
   */
  EXTERNAL_SESSION_HELD: 'EXTERNAL_SESSION_HELD',
  /**
   * This agent lists its sessions one folder at a time and the request named none.
   *
   * Its own code because the remedy is neither a retry nor a refresh: the client
   * asks for a folder, where an empty list would claim the machine has no sessions.
   */
  EXTERNAL_SESSIONS_NEED_WORKSPACE: 'EXTERNAL_SESSIONS_NEED_WORKSPACE',
  /**
   * A native review was asked for on a workspace that is not a Git repository.
   *
   * MangoStudio's own precondition, not the vendor's: Codex runs the review
   * anyway and logs `fatal: not a git repository` internally, so a review of
   * uncommitted changes outside a repository would complete having reviewed
   * nothing. Its own code because the remedy is neither a retry nor a setting —
   * it is initializing a repository, or pointing the chat somewhere else.
   */
  EXTERNAL_REVIEW_REQUIRES_GIT: 'EXTERNAL_REVIEW_REQUIRES_GIT',
  /**
   * The turn named a model whose provider MangoStudio no longer offers.
   *
   * Its own code rather than a generic provider failure because nothing about
   * the request or the connector is broken — the ownership model changed, and
   * the way forward is a different model or the vendor's own CLI. The refusal
   * carries `ModelUnavailableDetails` so the client can render that choice
   * instead of an apology.
   */
  MODEL_PROVIDER_DEPRECATED: 'MODEL_PROVIDER_DEPRECATED',
  /** The hub's `[terminal] enabled` is off; the panel is hidden and opens are refused. */
  TERMINAL_DISABLED: 'TERMINAL_DISABLED',
  /** The user already holds the configured number of running terminal sessions. */
  TERMINAL_LIMIT: 'TERMINAL_LIMIT',
  /**
   * A terminal on the Local runtime — the hub's own OS account — was asked for
   * on a hub with more than one user. Its own code for the same reason
   * `EXTERNAL_ISOLATION_UNPROVEN` has one: the remedy is an operator's, not a
   * setting the user can find.
   */
  TERMINAL_NOT_ISOLATED: 'TERMINAL_NOT_ISOLATED',
  /**
   * An install, update or uninstall was refused because a different operation
   * is already changing the same runtime on the same machine. Carries
   * `details.runtimeId`, `details.runningRecipeId` and `details.runningRunId`
   * so the client can name the running operation. Its own code, apart from
   * `CONFLICT`, because the remedy is to wait for or cancel that run.
   */
  INSTALL_RUNTIME_BUSY: 'INSTALL_RUNTIME_BUSY',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
