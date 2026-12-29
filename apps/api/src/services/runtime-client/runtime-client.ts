import {
  type EventFrame,
  RemoteError,
  type RequestOptions,
  RESERVED_ERROR_CODES,
} from '@mangostudio/protocol';
import {
  type ExternalAgentEventEnvelope,
  type ExternalAgentEventEnvelopeFrame,
  ExternalAgentEventSchema,
} from '@mangostudio/shared/external-agents';
import { directoryHashDomainOf } from '@mangostudio/shared/library';
import {
  CONSENT_DENIED_KIND,
  FileNotReadError,
  GrepPatternError,
  PartialReadError,
  PathAccessError,
  RUNTIME_EXTERNAL_AGENT_TOPIC,
  RUNTIME_TERMINAL_OUTPUT_TOPIC,
  type RuntimeCapabilityManifest,
  RuntimeConsentDeniedError,
  type RuntimeMethod,
  type RuntimeMethodMap,
  type RuntimePathPolicyParams,
  RuntimePolicyDeniedError,
  RuntimeSnapshotConflictError,
  type RuntimeTerminalOutputEvent,
  ShellExecutionError,
  StaleFileError,
  StaleLineNumbersError,
  UnobservedLineNumbersError,
} from '@mangostudio/shared/runtime-contract';

import { createDiagnosticLogger } from '../../lib/logger';
import { McpConnectionError } from '../mcp/types';
import { ToolArgumentError } from '../tools/arg-parsing';
import { ToolExecutionTimedOutError } from '../tools/execution-timeout';
import { checkAgainstContract, schemaByDiscriminant } from './contract-schema';
import { applyHubIsolationClaim, type HubSession } from './hub-session';
import { detailString } from './remote-error-details';
import { isRequestNotSent, noReplyOf } from './request-not-sent';
import { createTargetPaths, type TargetPaths } from './target-paths';
import { noteRuntimeFailure } from './unchanged-files';

const logger = createDiagnosticLogger('runtime-client');

/**
 * One contract method as the facade exposes it. Params and result come from the contract, so a
 * schema change reaches every caller through the typecheck.
 */
type RuntimeCall<K extends RuntimeMethod> = (
  params: RuntimeMethodMap[K]['params'],
  options?: RequestOptions
) => Promise<RuntimeMethodMap[K]['result']>;

/** Typed API-side facade over the transport-level runtime request multiplexer. */
export class RuntimeClient {
  readonly fs = {
    readFile: this.call('fs.read-file'),
    writeFile: this.call('fs.write-file'),
    createFile: this.call('fs.create-file'),
    editFile: this.call('fs.edit-file'),
    replaceRange: this.call('fs.replace-range'),
    deleteFile: this.call('fs.delete-file'),
    moveFile: this.call('fs.move-file'),
    listDirectory: this.call('fs.list-directory'),
    glob: this.call('fs.glob'),
    grep: this.call('fs.grep'),
    applyPatch: this.call('fs.apply-patch'),
  };
  readonly shell = {
    run: this.call('shell.run'),
  };
  readonly git = {
    exec: this.call('git.exec'),
  };
  /**
   * Two calls with one shape, because the runtime's consent gate reads the method
   * name and never the parameters: `exec` runs the read-only subcommands under
   * `git` consent, `mutate` runs the writing ones and additionally needs `shell`.
   * Choosing the wrong one here does not widen anything — the runtime keeps its
   * own allowlist per method and refuses the mismatch.
   */
  readonly gh = {
    exec: this.call('gh.exec'),
    mutate: this.call('gh.mutate'),
  };
  /**
   * Install execution on the target machine. The hub keeps the recipe, the audit
   * row and the decision to run at all; only the child process is over there.
   */
  readonly install = {
    run: this.call('install.run'),
    cancel: this.call('install.cancel'),
  };
  readonly update = {
    begin: this.call('runtime.update.begin'),
    chunk: this.call('runtime.update.chunk'),
    commit: this.call('runtime.update.commit'),
  };
  /**
   * MCP sessions live on the target machine, so every method here addresses one
   * by `serverId` rather than holding a client: the hub owns the rows and the
   * secrets, the runtime owns the connection.
   */
  readonly mcp = {
    connect: this.call('mcp.connect'),
    listTools: this.call('mcp.list-tools'),
    callTool: this.call('mcp.call-tool'),
    listResources: this.call('mcp.list-resources'),
    readResource: this.call('mcp.read-resource'),
    listPrompts: this.call('mcp.list-prompts'),
    getPrompt: this.call('mcp.get-prompt'),
    respondToElicitation: this.call('mcp.elicit-response'),
    disconnect: this.call('mcp.disconnect'),
  };
  /** Vendor-agent sessions run on the target machine and are addressed by hub-minted session ids. */
  readonly externalAgents = {
    discover: this.call('external-agent.discover'),
    open: this.call('external-agent.open'),
    turn: this.call('external-agent.turn'),
    respond: this.call('external-agent.respond'),
    steer: this.call('external-agent.steer'),
    /** A vendor-native review, delivered on the session's own event stream. */
    startReview: this.call('external-agent.start-review'),
    cancel: this.call('external-agent.cancel'),
    close: this.call('external-agent.close'),
    refreshAccountUsage: this.call('external-agent.refresh-account-usage'),
    /** The vendor's own conversation history on that machine, one page at a time. */
    listSessions: this.call('external-agent.list-sessions'),
    /**
     * Subscribes to one hub-owned session's events. Only the envelope frame is
     * validated; `event` itself may be a type this build doesn't recognize.
     */
    onEvent: (
      sessionId: string,
      listener: (event: ExternalAgentEventEnvelope) => void
    ): (() => void) =>
      this.hub.onEvent((frame) => {
        if (frame.topic !== RUNTIME_EXTERNAL_AGENT_TOPIC) return;
        // Every open session adds a listener on this topic, so the cheap
        // session match runs before the event-shape check below: a delta
        // stream otherwise pays one full schema check per unrelated
        // subscriber.
        //
        // The hub's session boundary already checked the *envelope* —
        // sessionId, sequence, nativeTurnId — against
        // `ExternalAgentEventEnvelopeFrameSchema` and would have closed the
        // connection had it failed, so `frame.payload` is expected to be one
        // here. The guard below stays anyway: a future test double, or a
        // transport that forwards a frame without going through that
        // boundary, must get an early return rather than a bare cast's
        // `TypeError` reaching the session's own dispatch loop. `event`
        // travels past that boundary unchecked on purpose: a runtime newer
        // than this hub's copy of `ExternalAgentEventSchema` can emit a
        // `type` this build has never heard of, and the envelope check must
        // not conflate that with a corrupt frame — dropping either loses a
        // sequence number nothing else will ever cover, so the *next*,
        // perfectly ordinary event reads as a gap and ends the turn. See
        // #964. Whether a *known* type's own shape is malformed is
        // `withKnownEventChecked`'s job.
        const envelope = frame.payload as ExternalAgentEventEnvelopeFrame | null;
        if (envelope?.sessionId !== sessionId) return;
        listener(withKnownEventChecked(envelope));
      }),
  };
  /**
   * Toolchain detection on the target machine. Every method takes what the hub
   * decided — which ids to look for, which of them it could install, which Node
   * releases it knows about — and returns the same status shapes the umbrella has
   * always published, resolved against that machine's PATH rather than the hub's.
   */
  readonly probing = {
    runtimes: this.call('probing.runtimes'),
    versionManagers: this.call('probing.version-managers'),
    agentClis: this.call('probing.agent-clis'),
  };
  readonly library = {
    scan: this.call('library.scan'),
    read: this.call('library.read'),
    readTree: this.call('library.read-tree'),
    locations: (
      params: RuntimeMethodMap['library.locations']['params'] = {},
      options?: RequestOptions
    ) => this.request('library.locations', params, options),
    settingsSources: (
      params: RuntimeMethodMap['library.settings-sources']['params'] = {},
      options?: RequestOptions
    ) => this.request('library.settings-sources', params, options),
    // Hub callers should pass an explicit timeoutMs (60_000 matches library reads).
    apply: this.call('library.apply'),
    remove: this.call('library.remove'),
    undo: this.call('library.undo'),
    backups: this.call('library.backups'),
    gc: this.call('library.gc'),
  };
  readonly snapshot = {
    capture: this.call('snapshot.capture'),
    hash: this.call('snapshot.hash'),
    revert: this.call('snapshot.revert'),
    /** Reads one bounded slice of a capture the runtime staged (`before.stagedId`). */
    readChunk: this.call('snapshot.read-chunk'),
    /** Appends one in-order slice to an upload a later `snapshot.revert` names. */
    stageChunk: this.call('snapshot.stage-chunk'),
    /** Drops a staged capture or upload; idempotent. */
    release: this.call('snapshot.release'),
  };
  readonly workspace = {
    browse: (
      params: RuntimeMethodMap['workspace.browse']['params'] = {},
      options?: RequestOptions
    ) => this.request('workspace.browse', params, options),
    validate: this.call('workspace.validate'),
    resolveContained: this.call('workspace.resolve-contained'),
  };
  /**
   * One interactive shell on the target machine, addressed by a hub-minted
   * session id exactly like the external-agent client above.
   */
  readonly terminal = {
    open: this.call('terminal.open'),
    attach: this.call('terminal.attach'),
    detach: this.call('terminal.detach'),
    write: this.call('terminal.write'),
    resize: this.call('terminal.resize'),
    ack: this.call('terminal.ack'),
    close: this.call('terminal.close'),
    list: (options?: RequestOptions) => this.request('terminal.list', {}, options),
    /**
     * Subscribes to one session's output frames, filtered by `streamId` the way
     * `externalAgents.onEvent` filters by `sessionId`.
     *
     * The topic has no buffer and frames are dispatched synchronously, while a
     * response only settles its promise a microtask later — so a frame the port
     * delivers in the same read as the `terminal.attach` response reaches an
     * empty listener set and is dropped. Subscribe *before* sending the request,
     * not after it resolves.
     */
    onOutput: (
      sessionId: string,
      listener: (event: RuntimeTerminalOutputEvent) => void
    ): (() => void) =>
      this.hub.onEvent((frame) => {
        if (frame.topic !== RUNTIME_TERMINAL_OUTPUT_TOPIC) return;
        if (frame.streamId !== sessionId) return;
        listener(frame.payload as RuntimeTerminalOutputEvent);
      }),
  };
  private targetPaths?: TargetPaths;
  private unenforcedContainment = false;
  private pathPolicyEnforced = false;

  /**
   * The manifest this connection announced, replaced in place after a consent
   * change. Owned here rather than read from the session because the session's
   * `hello` is what the peer said once, and `refreshManifest` is the hub
   * learning it changed without tearing the connection down.
   */
  private runtimeManifest: RuntimeCapabilityManifest;

  constructor(
    private readonly hub: HubSession,
    private readonly onUnavailable?: () => void,
    /** Named in the warning when this peer turns out not to enforce containment. */
    private readonly environmentId?: string
  ) {
    this.runtimeManifest = applyHubIsolationClaim(hub.manifest, hub.externalAgentIsolation);
  }

  get manifest(): RuntimeCapabilityManifest {
    return this.runtimeManifest;
  }

  /**
   * Path semantics of the target, for the resolution the hub still does before
   * it calls. Read from this client so a caller cannot pair one environment's
   * manifest with another environment's connection.
   */
  get paths(): TargetPaths {
    this.targetPaths ??= createTargetPaths(this.runtimeManifest);
    return this.targetPaths;
  }

  get runtimeVersion(): string {
    return this.hub.runtimeVersion;
  }

  /**
   * The wire minor this connection negotiated. A behaviour a minor added is
   * only there to rely on when this is at least that minor.
   *
   * @example
   * const ordered = client.effectiveMinor >= ORDERED_ANSWER_MINOR; // spec §6.2
   */
  get effectiveMinor(): number {
    return this.hub.effectiveMinor;
  }

  /**
   * Whether this peer says it re-checks the paths this hub names against the
   * policy the call carried. False for any runtime that predates the
   * declaration — the hub cannot read enforcement into silence.
   */
  get enforcesPathPolicy(): boolean {
    return this.runtimeManifest.enforcesPathPolicy === true;
  }

  /**
   * Directory-hash domain this peer computes. Older runtimes omit the field
   * and already hash under v2; silence is v2, never inferred from the protocol
   * version.
   */
  get directoryHashDomain(): number {
    return directoryHashDomainOf(this.runtimeManifest.directoryHashDomain);
  }

  /** One health truth: same payload as `mangostudio-runtime health --json`. */
  health(options?: RequestOptions) {
    return this.request('runtime.health', {}, options);
  }

  /**
   * The methods and feature groups this peer's build implements
   * (`runtime.discover`). Only a peer that announced `implementation` in hello
   * serves it; read it through `RuntimeConnectionManager.discoverImplementation`,
   * which caches it by fingerprint, rather than calling this per request.
   *
   * @example
   * const { methods } = await client.discoverImplementation();
   */
  discoverImplementation(options?: RequestOptions) {
    return this.request('runtime.discover', {}, options);
  }

  /**
   * Replaces the handshake manifest after a consent change.
   *
   * Used when the hub re-reads `runtime.health` so the cosmetic filter and the
   * environment card see the new allow set without tearing the connection down.
   */
  replaceManifest(manifest: RuntimeCapabilityManifest): void {
    this.runtimeManifest = applyHubIsolationClaim(manifest, this.hub.externalAgentIsolation);
    this.targetPaths = undefined;
    this.pathPolicyEnforced = false;
  }

  /**
   * Subscribes to the runtime's `evt` stream. Returns the unsubscribe; the
   * connection dropping clears every listener on its own, so a caller that
   * forgets one leaks nothing past the socket.
   */
  onEvent(listener: (event: EventFrame) => void): () => void {
    return this.hub.onEvent(listener);
  }

  /**
   * Subscribes to transport teardown. MCP handles use this so a dead runtime
   * connection cannot keep returning a handle whose session is already gone.
   */
  onClose(listener: () => void): () => void {
    return this.hub.onClose(listener);
  }

  /** The facade function for `method`, sent through {@link request} like every other call. */
  private call<K extends RuntimeMethod>(method: K): RuntimeCall<K> {
    return (params, options) => this.request(method, params, options);
  }

  private async request<K extends RuntimeMethod>(
    method: K,
    params: RuntimeMethodMap[K]['params'],
    options?: RequestOptions
  ): Promise<RuntimeMethodMap[K]['result']> {
    this.noteUnenforcedContainment(method, params);
    try {
      return await this.hub.request(method, params, options);
    } catch (error) {
      if (
        error instanceof RemoteError &&
        error.code === RESERVED_ERROR_CODES.UNAVAILABLE &&
        (isRequestNotSent(error) || noReplyOf(error)?.reason === 'connection-closed')
      ) {
        this.onUnavailable?.();
      }
      const failure = translateRuntimeError(error);
      noteRuntimeFailure(error, failure);
      throw failure;
    }
  }

  /**
   * Records that this hub sent a containment root to a peer that never said it
   * would honour one.
   *
   * `pathPolicy` is optional on the wire so a hub can keep talking to a runtime
   * built before the field existed, and that tolerance has no failure mode of
   * its own — the older peer accepts the field, ignores it, and answers exactly
   * like a peer that enforced it. What the hub loses is the enforcement, and
   * silently. So the send site is where the gap is observable, and this is it:
   * every path a restricted chat can take to the filesystem goes through
   * {@link request}.
   *
   * Once per connection, because the alternative is a line per tool call for a
   * condition that only an upgrade can change. An enforcing peer's manifest is
   * cached the same way, so a connection that enforces never re-derives that
   * fact past the first call.
   */
  private noteUnenforcedContainment(method: RuntimeMethod, params: unknown): void {
    if (this.unenforcedContainment || this.pathPolicyEnforced) return;
    // Every transport awaits the handshake before handing this client out, so
    // the manifest is there — but reading it is what this method is for, and a
    // diagnostic that can throw would fail the call it exists to describe. An
    // unread manifest is also not an answer: silence is not a peer saying no.
    const peer = this.peerIdentity();
    if (!peer) return;
    if (peer.manifest.enforcesPathPolicy === true) {
      this.pathPolicyEnforced = true;
      return;
    }
    if (!containmentRootOf(params)) return;

    this.unenforcedContainment = true;
    logger.warn('containment_unenforced', {
      environmentId: this.environmentId ?? 'unknown',
      runtimeVersion: peer.runtimeVersion,
      method,
    });
  }

  /** Both handshake facts, or nothing when the handshake has not settled. */
  private peerIdentity(): { manifest: RuntimeCapabilityManifest; runtimeVersion: string } {
    return { manifest: this.runtimeManifest, runtimeVersion: this.hub.runtimeVersion };
  }
}

/**
 * One branch schema per `type` this build's `ExternalAgentEventSchema` union
 * names, read from the schema itself so the map checked against it can never
 * drift from the union it mirrors.
 */
const EXTERNAL_AGENT_EVENT_SCHEMA_BY_TYPE = schemaByDiscriminant(ExternalAgentEventSchema, 'type');

/**
 * The one `type` a malformed shape can actually strand a turn on.
 *
 * `external-turn-transcript.ts`'s switch only finalizes on `'completed'` and
 * `'error'`; `'completed'` finalizes on the type tag alone, so there is
 * nothing under it left to be malformed. `'cancelled'` is documented there as
 * "a marker, not a terminal" — dropping a broken one costs a reason label, not
 * the turn. Every other type is progress or metadata: `external-turn-
 * controller.ts` already treats *any* event that fails
 * `Value.Check(ExternalAgentEventSchema, …)` — known type, malformed, or
 * genuinely unrecognized — as inert (`unrecognized_event_type`) and moves on.
 * Re-checking those here and replacing them would override that decision with
 * a worse one: a malformed `usage` update should cost one progress line, not
 * the whole turn.
 */
const SETTLING_EXTERNAL_AGENT_EVENT_TYPE = 'error';

/**
 * The envelope's `event`, substituted with a synthetic `error` only when its
 * `type` is {@link SETTLING_EXTERNAL_AGENT_EVENT_TYPE} and its own shape fails
 * that branch: a malformed `error` event is the one case where leaving it
 * inert — the controller's ordinary path for anything else it cannot decode —
 * would silently strand the turn instead of ending it (#988). Everything else
 * passes through untouched.
 */
function withKnownEventChecked(
  envelope: ExternalAgentEventEnvelopeFrame
): ExternalAgentEventEnvelope {
  const type = eventTypeOf(envelope.event);
  if (type !== SETTLING_EXTERNAL_AGENT_EVENT_TYPE) {
    return envelope as unknown as ExternalAgentEventEnvelope;
  }
  const schema = EXTERNAL_AGENT_EVENT_SCHEMA_BY_TYPE.get(type);
  if (!schema) return envelope as unknown as ExternalAgentEventEnvelope;
  const check = checkAgainstContract(schema, envelope.event);
  if (check.ok) return envelope as unknown as ExternalAgentEventEnvelope;
  const violation = check.violation;
  logger.warn('external_agent_event_contract_violation', {
    sessionId: envelope.sessionId,
    type,
    path: violation.path,
    reason: violation.message,
  });
  return {
    ...envelope,
    event: {
      type: 'error',
      error: {
        code: 'contract_violation',
        message: `Event "${type}" does not match the contract at ${violation.path}: ${violation.message}.`,
      },
    },
  };
}

/** `event.type` when `event` is an object that carries one as a string, else undefined. */
function eventTypeOf(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const type = (event as { type?: unknown }).type;
  return typeof type === 'string' ? type : undefined;
}

/**
 * The containment root a call carries, from either shape that can hold one:
 * the `pathPolicy` every filesystem method mixes in, and `snapshot.revert`'s
 * own top-level field. Absent means the call was never restricted, which is
 * not a gap to report.
 */
function containmentRootOf(params: unknown): string | undefined {
  if (typeof params !== 'object' || params === null) return undefined;
  const direct = (params as { containmentRoot?: unknown }).containmentRoot;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const policy = (params as RuntimePathPolicyParams).pathPolicy;
  return policy?.containmentRoot;
}

function translateRuntimeError(error: unknown): Error {
  if (!(error instanceof RemoteError)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  if (error.code === RESERVED_ERROR_CODES.CANCELLED) {
    const aborted = new DOMException(error.message, 'AbortError');
    // Keep dispatch and cleanup facts without changing the AbortError facade.
    Object.defineProperty(aborted, 'cause', { value: error });
    return aborted;
  }
  if (error.code === RESERVED_ERROR_CODES.TIMEOUT) {
    // `cause` keeps whether the hub or the runtime decided it timed out.
    return new ToolExecutionTimedOutError(error.message, { cause: error });
  }
  if (error.code === RESERVED_ERROR_CODES.DENIED) {
    // `DENIED` is any policy refusal, and consent is one. Only a consent
    // refusal may become the error callers present as "turn on consent".
    if (isConsentRefusal(error)) return consentDeniedFrom(error);
    return new RuntimePolicyDeniedError(error.message, error.details ?? {}, { cause: error });
  }

  const kind = detailString(error, 'kind');
  const resolvedPath = detailString(error, 'resolvedPath') ?? error.message;
  switch (kind) {
    case 'path_access':
      return new PathAccessError(error.message);
    case 'tool_argument':
      // The cause keeps the runtime's details, such as the session state an external-agent
      // refusal names, for a caller that reads more than the message.
      return new ToolArgumentError(error.message, { cause: error });
    case 'grep_pattern':
      return new GrepPatternError(error.message);
    case 'file_not_read':
      return withMessage(new FileNotReadError(resolvedPath), error.message);
    case 'partial_read':
      return withMessage(
        new PartialReadError(resolvedPath, detailNumber(error, 'coveredThroughLine')),
        error.message
      );
    case 'stale_file':
      return withMessage(new StaleFileError(resolvedPath), error.message);
    case 'stale_line_numbers':
      return withMessage(
        new StaleLineNumbersError(resolvedPath, detailNumber(error, 'validThroughLine')),
        error.message
      );
    case 'unobserved_line_numbers':
      return withMessage(new UnobservedLineNumbersError(resolvedPath), error.message);
    case 'shell_execution':
      return new ShellExecutionError(error.message);
    case 'snapshot_conflict':
      return withMessage(new RuntimeSnapshotConflictError(resolvedPath), error.message);
    case 'mcp_connection':
      return new McpConnectionError(error.message, { cause: error });
    case 'consent_denied':
      // Older peers that still emit INTERNAL + details.kind=consent_denied.
      return consentDeniedFrom(error);
    default:
      // `mcp_call` deliberately stays a RemoteError: the turn pipeline
      // classifies it from the `mcpFailure` detail the runtime attached, and
      // wrapping it here would drop that. External-agent refusals likewise
      // retain their kind, dispatch and cleanup facts for the submission policy.
      return error;
  }
}

/**
 * Whether a wire `DENIED` is the machine owner's consent refusal.
 *
 * The runtime marks one with `details.kind = "consent_denied"`
 * (`consent_denial` in `crates/mangostudio-runtime-core/src/ports/authorization.rs`,
 * and the TypeScript runtime's `consentDenial` before it). A `missing`
 * capability list also counts: it is what a consent refusal names, and no
 * runtime has sent one without the kind, so that clause is a defensive
 * fallback for a peer that drops the kind rather than a shape seen in the field.
 */
function isConsentRefusal(error: RemoteError): boolean {
  return (
    detailString(error, 'kind') === CONSENT_DENIED_KIND || Array.isArray(error.details?.missing)
  );
}

function consentDeniedFrom(error: RemoteError): RuntimeConsentDeniedError {
  const missing = error.details?.missing;
  return new RuntimeConsentDeniedError(error.message, {
    capability: detailString(error, 'capability'),
    method: detailString(error, 'method'),
    slot: detailString(error, 'slot'),
    ...(Array.isArray(missing)
      ? { missing: missing.filter((entry): entry is string => typeof entry === 'string') }
      : {}),
  });
}

function detailNumber(error: RemoteError, key: string): number {
  const value = error.details?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function withMessage<T extends Error>(error: T, message: string): T {
  error.message = message;
  return error;
}
