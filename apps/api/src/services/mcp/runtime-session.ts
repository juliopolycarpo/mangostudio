/**
 * Opens an MCP session on the environment that owns the server row and hands
 * back the hub-side handle. Every request is a protocol call; the session, the
 * child process, and the socket all live on the target machine.
 *
 * Three things stay here on purpose: the secret store (one source of truth,
 * delivered at connect and held only in the runtime's memory), the pending
 * elicitation registry (fused to the turn's SSE pipeline), and the tool-call
 * id, which the hub mints and the runtime echoes back so a mid-call question
 * can be routed to the call that caused it.
 */
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import { DEFAULT_MCP_TIMEOUT_MS } from '@mangostudio/shared/mcp';
import {
  RUNTIME_MCP_ELICITATION_TOPIC,
  RUNTIME_MCP_SESSION_TOPIC,
  type RuntimeMcpElicitationEvent,
  type RuntimeMcpSecrets,
  type RuntimeMcpServerConfig,
  type RuntimeMcpSessionEvent,
} from '@mangostudio/shared/runtime-contract';

import { withoutUrlSecrets } from '../../lib/credential-policy';
import {
  environmentUnavailableText,
  isEnvironmentUnavailable,
} from '../../lib/environment-unavailable';
import { environmentRepository } from '../../modules/environments/infrastructure/environment-repository';
import type { RuntimeClient } from '../runtime-client/runtime-client';
import { getRuntimeClient } from '../runtime-client/runtime-connection-manager';
import { type McpCallDeadline, startMcpCallDeadline } from './call-deadline';
import { classifyMcpCallFailure } from './call-failure';
import { createPendingElicitation } from './elicitation-registry';
import { mcpEnvSecrets, mcpHeaderSecrets } from './mcp-secret-bundle';
import {
  assertSecretsMayReachEnvironment,
  type McpSecretTransportTarget,
} from './secret-transport-guard';
import {
  type McpClientHandle,
  McpConnectionError,
  type McpRequestOptions,
  type McpServerCapabilities,
  type McpServerRuntimeConfig,
} from './types';

/**
 * Head start the hub's protocol deadline gets over the runtime's own MCP
 * timeout. The two compose: whichever fires first decides the error the user
 * sees, and the runtime's is the one that can name the server, so the hub must
 * always be the slower of the pair.
 */
export const RUNTIME_MCP_CALL_GRACE_MS = 5_000;

/**
 * The longest one tool call waits on its server's forms, all of them together.
 * The runtime owns the limit (`FORM_WAIT_LIMIT` in its MCP client); the hub adds
 * the same head start as above, for a runtime that stopped answering.
 */
export const RUNTIME_MCP_FORM_WAIT_LIMIT_MS = 30 * 60_000;

/** Cap on delivering one elicitation answer back down; not a user-facing wait. */
const ELICIT_RESPONSE_TIMEOUT_MS = 10_000;

export interface ConnectMcpClientOptions {
  /** Owning user; required so elicitation requests can be auth-scoped. */
  userId: string;
  /** Header lookup override for tests; defaults to the secret-store bundle. */
  resolveHeaders?: (serverId: string) => Promise<Record<string, string>>;
  /** stdio environment-secret lookup override for tests. */
  resolveSecretEnv?: (serverId: string) => Promise<Record<string, string>>;
  /** Environment lookup override for tests; defaults to the owned-row read. */
  resolveTransport?: (environmentId: string) => Promise<McpSecretTransportTarget | null>;
  /** Fires once when the session drops out from under us (crash, socket close). */
  onSessionClosed?: () => void;
  /** Fires when the server announces `notifications/tools/list_changed`. */
  onToolListChanged?: () => void;
}

/**
 * Connects to an MCP server through its environment's runtime.
 * // Usage: const handle = await connectMcpClient(config, { userId })
 */
export async function connectMcpClient(
  config: McpServerRuntimeConfig,
  options: ConnectMcpClientOptions
): Promise<McpClientHandle> {
  const runtime = await resolveRuntime(config, options.userId);
  // Resolve the environment before reading secrets: a missing non-local row
  // must fail closed rather than delivering credentials into a void.
  const transport = await resolveTransport(config, options);
  if (config.environmentId !== LOCAL_ENVIRONMENT_ID && transport === null) {
    throw new McpConnectionError(
      `MCP server "${config.slug}" runs on environment "${config.environmentId}", which was not found.`
    );
  }
  const secrets = await readSecrets(config, options);
  // Ordered deliberately: refuse before the connect, so a plaintext target
  // never sees the credential even in a request it goes on to reject.
  if (hasSecrets(secrets)) {
    assertSecretsMayReachEnvironment(config.slug, transport);
  }
  const { environmentId, secretSlot, ...wireConfig } = config;

  const capabilities = await connectSession(runtime, wireConfig, secrets, config);
  return createRuntimeMcpHandle({ runtime, config, capabilities, options });
}

async function resolveRuntime(
  config: McpServerRuntimeConfig,
  userId: string
): Promise<RuntimeClient> {
  try {
    return await getRuntimeClient(userId, config.environmentId);
  } catch (error) {
    // The status endpoint serves this message to the client, so a connect
    // failure contributes its fixed text; the manager already logged the detail.
    const reason = isEnvironmentUnavailable(error)
      ? environmentUnavailableText(error)
      : messageOf(error);
    throw new McpConnectionError(
      `MCP server "${config.slug}" runs on environment "${config.environmentId}", which is unavailable: ${reason}`,
      { cause: error }
    );
  }
}

async function readSecrets(
  config: McpServerRuntimeConfig,
  options: ConnectMcpClientOptions
): Promise<RuntimeMcpSecrets> {
  if (config.transport === 'stdio') {
    const env = await (options.resolveSecretEnv?.(config.id) ?? mcpEnvSecrets.read(config));
    return Object.keys(env).length > 0 ? { env } : {};
  }
  const headers = await (options.resolveHeaders?.(config.id) ?? mcpHeaderSecrets.read(config));
  return Object.keys(headers).length > 0 ? { headers } : {};
}

/**
 * The environment record behind a server, for the secret-transport check. Local
 * has no row: it is this process, which is the one place secrets already are.
 */
async function resolveTransport(
  config: McpServerRuntimeConfig,
  options: ConnectMcpClientOptions
): Promise<McpSecretTransportTarget | null> {
  if (options.resolveTransport) return await options.resolveTransport(config.environmentId);
  if (config.environmentId === LOCAL_ENVIRONMENT_ID) return null;
  return await environmentRepository.find(options.userId, config.environmentId);
}

async function connectSession(
  runtime: RuntimeClient,
  wireConfig: RuntimeMcpServerConfig,
  secrets: RuntimeMcpSecrets,
  config: McpServerRuntimeConfig
): Promise<McpServerCapabilities> {
  try {
    const result = await runtime.mcp.connect(
      { config: wireConfig, ...(hasSecrets(secrets) ? { secrets } : {}) },
      { timeoutMs: requestDeadline(config.timeoutMs) }
    );
    return result.capabilities;
  } catch (error) {
    hideUrlSecrets(error);
    if (error instanceof McpConnectionError) throw error;
    // A runtime words its own refusals the same way, so the lead is not said twice.
    const lead = `Failed to connect to MCP server "${config.slug}": `;
    const message = messageOf(error);
    throw new McpConnectionError(message.startsWith(lead) ? message : `${lead}${message}`, {
      cause: error,
    });
  }
}

function hasSecrets(secrets: RuntimeMcpSecrets): boolean {
  return secrets.env !== undefined || secrets.headers !== undefined;
}

interface RuntimeMcpHandleInput {
  readonly runtime: RuntimeClient;
  readonly config: McpServerRuntimeConfig;
  readonly capabilities: McpServerCapabilities;
  readonly options: ConnectMcpClientOptions;
}

function createRuntimeMcpHandle(input: RuntimeMcpHandleInput): McpClientHandle {
  const { runtime, config, options } = input;
  const serverId = config.id;
  /**
   * The tool calls currently in flight, by the id the runtime echoes back. A
   * cancelled call has to cancel the question it raised, and the question has to
   * stop the call's deadline; it arrives on a different path than the call.
   */
  const activeCalls = new Map<string, { signal?: AbortSignal; deadline: McpCallDeadline }>();
  let closedByUs = false;
  let forgotten = false;
  let detachEvent: () => void = () => undefined;
  let detachClose: () => void = () => undefined;

  const forgetSession = () => {
    if (forgotten) return;
    forgotten = true;
    detachEvent();
    detachClose();
    if (!closedByUs) options.onSessionClosed?.();
  };

  detachEvent = runtime.onEvent((event) => {
    if (event.topic === RUNTIME_MCP_SESSION_TOPIC) {
      const payload = event.payload as RuntimeMcpSessionEvent;
      if (payload.serverId !== serverId) return;
      if (payload.change === 'tool-list-changed') {
        options.onToolListChanged?.();
        return;
      }
      forgetSession();
      return;
    }
    if (event.topic !== RUNTIME_MCP_ELICITATION_TOPIC) return;
    const payload = event.payload as RuntimeMcpElicitationEvent;
    if (payload.serverId !== serverId) return;
    void answerElicitation(payload);
  });

  // A runtime disconnect clears evt listeners without a farewell frame, so
  // MCP must also watch transport close — otherwise the hub keeps a dead handle.
  detachClose = runtime.onClose(() => {
    forgetSession();
  });

  async function answerElicitation(event: RuntimeMcpElicitationEvent): Promise<void> {
    const call = activeCalls.get(event.toolCallId);
    const signal = call?.signal;
    call?.deadline.formOpened();
    try {
      const result = await createPendingElicitation({
        userId: options.userId,
        serverId,
        serverSlug: config.slug,
        toolCallId: event.toolCallId,
        message: event.message,
        fields: [...event.fields],
        ...(signal ? { signal } : {}),
      });
      await runtime.mcp.respondToElicitation(
        {
          requestId: event.requestId,
          action: result.action,
          ...(result.content ? { content: result.content } : {}),
        },
        { timeoutMs: ELICIT_RESPONSE_TIMEOUT_MS }
      );
    } catch {
      // The pending entry settled, or the runtime is gone — either way the
      // tool call's own failure reports this to the turn. Swallow so the
      // fire-and-forget `void answerElicitation` never becomes an unhandled
      // rejection (abort of createPendingElicitation used to).
    } finally {
      call?.deadline.formClosed();
    }
  }

  /** Marks the session dead when the failure means the far end is unreachable. */
  function noteFailure(error: unknown): never {
    hideUrlSecrets(error);
    if (isSessionGone(error)) {
      forgetSession();
    }
    throw error;
  }

  const deadline = (options?: McpRequestOptions) =>
    requestDeadline(options?.timeoutMs ?? config.timeoutMs);

  let callToolChain: Promise<unknown> = Promise.resolve();

  return {
    getCapabilities: () => input.capabilities,

    async listTools(callOptions) {
      const result = await runtime.mcp
        .listTools({ serverId }, requestOptions(callOptions, deadline(callOptions)))
        .catch(noteFailure);
      return [...result.tools];
    },

    async callTool(name, args, callOptions) {
      const toolCallId = callOptions?.toolCallId?.trim();
      const signal = callOptions?.signal;
      signal?.throwIfAborted();

      // Abort must win while this call is still waiting behind an earlier one
      // (elicitation holds the head of the queue). Without the race, abort
      // sits behind the blocked head and deadlocks the caller that needs to
      // answer that elicitation before the queue can move.
      //
      // The race is only for the wait. Once the call reaches the runtime the
      // signal travels with it, and short-circuiting there would hand the
      // caller an abort while the request was still unwinding — and while
      // `activeCalls` still held the entry an elicitation routes through.
      let onAbort: (() => void) | undefined;
      const detachAbort = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        onAbort = undefined;
      };
      const abortWhileQueued =
        signal === undefined
          ? null
          : new Promise<never>((_, reject) => {
              onAbort = () => {
                reject(
                  signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
                );
              };
              signal.addEventListener('abort', onAbort, { once: true });
            });

      const previous = callToolChain;
      const queued = previous
        .catch(() => undefined)
        .then(async () => {
          detachAbort();
          signal?.throwIfAborted();
          const limit = startMcpCallDeadline({
            callMs: deadline(callOptions),
            formMs: RUNTIME_MCP_FORM_WAIT_LIMIT_MS + RUNTIME_MCP_CALL_GRACE_MS,
            label: `${config.slug}/${name}`,
          });
          if (toolCallId) {
            activeCalls.set(toolCallId, { ...(signal ? { signal } : {}), deadline: limit });
          }
          try {
            const reply = runtime.mcp.callTool(
              {
                serverId,
                toolName: name,
                args,
                ...(toolCallId ? { toolCallId } : {}),
                ...(callOptions?.timeoutMs !== undefined
                  ? { timeoutMs: callOptions.timeoutMs }
                  : config.timeoutMs !== null
                    ? { timeoutMs: config.timeoutMs }
                    : {}),
              },
              // No protocol `timeoutMs`: it could not stop for a form.
              { signal: signal ? AbortSignal.any([signal, limit.signal]) : limit.signal }
            );
            return await limit.bound(reply).catch(noteFailure);
          } finally {
            limit.dispose();
            if (toolCallId) activeCalls.delete(toolCallId);
          }
        });
      // Keep the chain moving even when this call loses to abortWhileQueued.
      callToolChain = queued.catch(() => undefined);
      const run = abortWhileQueued ? Promise.race([queued, abortWhileQueued]) : queued;
      return await run.finally(detachAbort);
    },

    async listResources(callOptions) {
      const result = await runtime.mcp
        .listResources({ serverId }, requestOptions(callOptions, deadline(callOptions)))
        .catch(noteFailure);
      return [...result.resources];
    },

    async readResource(uri, callOptions) {
      const result = await runtime.mcp
        .readResource({ serverId, uri }, requestOptions(callOptions, deadline(callOptions)))
        .catch(noteFailure);
      return [...result.contents];
    },

    async listPrompts(callOptions) {
      const result = await runtime.mcp
        .listPrompts({ serverId }, requestOptions(callOptions, deadline(callOptions)))
        .catch(noteFailure);
      return [...result.prompts];
    },

    getPrompt(name, args, callOptions) {
      return runtime.mcp
        .getPrompt(
          { serverId, promptName: name, ...(args ? { args } : {}) },
          requestOptions(callOptions, deadline(callOptions))
        )
        .catch(noteFailure);
    },

    async close(options) {
      closedByUs = true;
      forgetSession();
      if (options?.sessionReplaced) return;
      try {
        await runtime.mcp.disconnect({ serverId }, { timeoutMs: RUNTIME_MCP_CALL_GRACE_MS });
      } catch {
        // A runtime that is already gone has already dropped the session.
      }
    },
  };
}

function requestOptions(
  callOptions: McpRequestOptions | undefined,
  timeoutMs: number
): { signal?: AbortSignal; timeoutMs: number } {
  return { ...(callOptions?.signal ? { signal: callOptions.signal } : {}), timeoutMs };
}

/**
 * The hub-side deadline for one MCP request: always later than the deadline
 * the runtime applies to the same request, so the timeout the user sees is the
 * one that knows which server stopped answering.
 */
export function requestDeadline(mcpTimeoutMs: number | null | undefined): number {
  return (mcpTimeoutMs ?? DEFAULT_MCP_TIMEOUT_MS) + RUNTIME_MCP_CALL_GRACE_MS;
}

/**
 * True when the failure means the session is gone, not that a call failed. A
 * current runtime also publishes `closed` for a lost session; an older one only
 * says so in the failure of the call.
 */
function isSessionGone(error: unknown): boolean {
  return classifyMcpCallFailure(error) === 'server_closed';
}

/**
 * Rewrites the messages of a failure and its causes in place. The runtime names the
 * whole URL of the server, whose query can hold its key, and the message goes on to
 * the settings page, the turn, the hub log and API keys.
 */
function hideUrlSecrets(error: unknown): void {
  for (let current = error; current instanceof Error; current = current.cause) {
    // An abort reason is a `DOMException`, whose message cannot be set.
    if (current instanceof DOMException) continue;
    current.message = withoutUrlSecrets(current.message);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
