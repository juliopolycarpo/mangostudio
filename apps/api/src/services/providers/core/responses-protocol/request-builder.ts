/**
 * Responses protocol request construction.
 *
 * Keeps provider policy differences out of the stream loop: persistence,
 * continuation, instruction source, optional include fields, and unsupported
 * parameters are all resolved here.
 */

import type { PromptCachePreference } from '@mangostudio/shared/provider-settings';
import type { MessagePart, ProviderType, ReasoningEffort } from '@mangostudio/shared/types';
import type OpenAI from 'openai';

import type {
  AgentTurnRequest,
  ModelCapabilities,
  ProviderRuntimeAttachment,
  TextGenerationRequest,
} from '../../types';
import {
  type AttachmentRoute,
  attachmentToDataUrl,
  getAttachmentSupportKind,
  isAttachmentSupportedByProvider,
  unsupportedAttachmentNotes,
} from '../attachment-content';
import { getModelContextLimit } from '../context-policy';
import { buildOpenAIResponsesReplay } from '../replay-builder';

type ResponsesContinuationPolicy = 'previous-response-id' | 'stateless-replay';
export type ResponsesReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';
type ResponsesReasoningSummary = 'auto' | 'concise';

const REASONING_EFFORT_ORDER: readonly ResponsesReasoningEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
];

/** Per-request context available to policy-provided header builders. */
export interface ResponsesRequestHeaderContext {
  /** Stable id shared by every iteration of one agentic turn. */
  sessionId?: string;
}

export interface ResponsesRequestPolicy {
  readonly provider: ProviderType;
  /** Files this backend takes in a request. */
  readonly attachments: AttachmentRoute;
  readonly store: boolean;
  readonly continuation: ResponsesContinuationPolicy;
  readonly instructions: 'system-prompt' | { pinned: string };
  /**
   * When `instructions` is pinned, the per-request system prompt is injected
   * as the first input item with this role instead of being dropped.
   */
  readonly systemPromptRole?: 'developer' | 'user';
  readonly include?: readonly string[];
  readonly allowMaxOutputTokens: boolean;
  /** Highest reasoning effort the backend accepts; higher requests clamp to it. */
  readonly reasoningEffortCeiling?: ResponsesReasoningEffort;
  /** Reasoning summary mode for agentic turns (default: 'concise'). */
  readonly reasoningSummary?: ResponsesReasoningSummary;
  readonly extraHeaders?: (ctx: ResponsesRequestHeaderContext) => Record<string, string>;
  /**
   * Input context limit for a model on this backend. Defaults to the shared
   * per-model table; set it when the backend serves a smaller window than the
   * public API (e.g. the ChatGPT-plan backend).
   */
  readonly contextLimit?: (modelName: string) => number;
  /** Request fields for the user's cache preference, on a backend that lets a request choose. */
  readonly promptCacheParams?: (
    modelName: string,
    preference: PromptCachePreference | undefined
  ) => Record<string, unknown>;
}

/**
 * Resolves the input context limit for `modelName` under `policy`.
 *
 * @example
 * resolveResponsesContextLimit({ ...policy, contextLimit: () => 272_000 }, 'gpt-6-sol'); // 272000
 */
export function resolveResponsesContextLimit(
  policy: ResponsesRequestPolicy,
  modelName: string
): number {
  return (policy.contextLimit ?? getModelContextLimit)(modelName);
}

interface OpenAIUserContentRequest {
  attachments?: ProviderRuntimeAttachment[];
  modelCapabilities?: ModelCapabilities;
  prompt?: string;
}

export interface BuildResponsesCreateParamsOptions {
  model: string;
  input: Array<Record<string, unknown>>;
  policy: ResponsesRequestPolicy;
  instructions?: string;
  tools?: Array<Record<string, unknown>>;
  previousResponseId?: string | null;
  useReasoning?: boolean;
  reasoningEffort?: ResponsesReasoningEffort;
  reasoningSummary?: ResponsesReasoningSummary;
  toolChoice?: AgentTurnRequest['toolChoice'];
  parallelToolCalls?: boolean;
  maxOutputTokens?: number;
  enableCompaction?: boolean;
  providerCompactionThreshold?: number;
  promptCachePreference?: PromptCachePreference;
  contextLimit: number;
}

export interface BuildResponsesAgentTurnInputOptions {
  req: AgentTurnRequest;
  policy: ResponsesRequestPolicy;
  previousResponseId?: string | null;
  /** Turn-local items accumulated across tool iterations (stateless replay). */
  loopItems?: Array<Record<string, unknown>>;
}

export interface ResponsesRequestOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// SDK boundary casts — Responses API
//
// The SDK's ResponseInput and Tool types are complex unions that don't accept
// plain {role, content} objects or our tool definition shapes. These wrappers
// contain the single cast per pattern.
// ---------------------------------------------------------------------------

function toResponseInput(input: Array<Record<string, unknown>>): OpenAI.Responses.ResponseInput {
  return input as unknown as OpenAI.Responses.ResponseInput;
}

function toResponseTools(tools: Array<Record<string, unknown>>): OpenAI.Responses.Tool[] {
  return tools as unknown as OpenAI.Responses.Tool[];
}

// ---------------------------------------------------------------------------
// Responses create params builder
//
// Centralised construction so first call, cursor continuation, and replay
// retry all produce the same request shape.
// ---------------------------------------------------------------------------

function resolveProviderCompactionThreshold(value: number | undefined): number {
  if (!Number.isFinite(value)) return 0.85;
  return Math.min(0.99, Math.max(0.5, value as number));
}

export function buildResponsesCreateParams(
  options: BuildResponsesCreateParamsOptions
): Record<string, unknown> {
  const {
    model,
    input,
    policy,
    instructions,
    tools,
    previousResponseId,
    useReasoning,
    reasoningEffort = 'medium',
    reasoningSummary = 'concise',
    toolChoice,
    parallelToolCalls,
    maxOutputTokens,
    enableCompaction = true,
    providerCompactionThreshold,
    promptCachePreference,
    contextLimit,
  } = options;

  const compactThreshold = Math.floor(
    contextLimit * resolveProviderCompactionThreshold(providerCompactionThreshold)
  );
  const canCompact =
    policy.continuation === 'previous-response-id' && previousResponseId && enableCompaction;
  const contextManagement = canCompact
    ? { context_management: [{ type: 'compaction', compact_threshold: compactThreshold }] }
    : {};
  const include = policy.include?.length ? { include: [...policy.include] } : {};
  const outputLimit =
    policy.allowMaxOutputTokens &&
    typeof maxOutputTokens === 'number' &&
    Number.isFinite(maxOutputTokens) &&
    maxOutputTokens > 0
      ? { max_output_tokens: Math.floor(maxOutputTokens) }
      : {};

  return {
    model,
    input: toResponseInput(input),
    ...(instructions?.trim() ? { instructions } : {}),
    ...(policy.continuation === 'previous-response-id' && previousResponseId
      ? { previous_response_id: previousResponseId }
      : {}),
    ...(tools && tools.length > 0 ? { tools: toResponseTools(tools) } : {}),
    ...(tools && tools.length > 0 && toolChoice ? { tool_choice: toolChoice } : {}),
    ...(tools && tools.length > 0 && parallelToolCalls !== undefined
      ? { parallel_tool_calls: parallelToolCalls }
      : {}),
    store: policy.store,
    stream: true,
    ...include,
    ...(useReasoning ? { reasoning: { effort: reasoningEffort, summary: reasoningSummary } } : {}),
    ...outputLimit,
    ...contextManagement,
    ...policy.promptCacheParams?.(model, promptCachePreference),
  };
}

export function resolveResponsesInstructions(
  systemPrompt: string | undefined,
  policy: ResponsesRequestPolicy
): string | undefined {
  if (policy.instructions === 'system-prompt') return systemPrompt;
  return policy.instructions.pinned;
}

export function buildResponsesRequestOptions(
  signal: AbortSignal | undefined,
  policy: ResponsesRequestPolicy,
  headerContext: ResponsesRequestHeaderContext = {}
): ResponsesRequestOptions {
  const headers = policy.extraHeaders?.(headerContext);
  return {
    ...(signal ? { signal } : {}),
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

/**
 * Builds the system-prompt input item for pinned-instructions policies.
 * Returns [] when the policy sends the system prompt via `instructions`.
 */
export function buildResponsesSystemPromptItem(
  systemPrompt: string | undefined,
  policy: ResponsesRequestPolicy
): Array<Record<string, unknown>> {
  if (policy.instructions === 'system-prompt' || !policy.systemPromptRole) return [];
  if (!systemPrompt?.trim()) return [];
  return [{ role: policy.systemPromptRole, content: systemPrompt }];
}

export function buildResponsesTextInput(
  req: TextGenerationRequest,
  policy: Pick<ResponsesRequestPolicy, 'attachments'>
): Array<Record<string, unknown>> {
  return [
    ...req.history.map((msg) => ({
      role: msg.role === 'ai' ? 'assistant' : 'user',
      content: msg.text,
    })),
    ...buildResponsesCurrentUserInput(req, policy),
  ];
}

function buildResponsesCurrentUserInput(
  req: Pick<
    AgentTurnRequest | TextGenerationRequest,
    'prompt' | 'attachments' | 'modelCapabilities'
  >,
  policy: Pick<ResponsesRequestPolicy, 'attachments'>
): Record<string, unknown>[] {
  const userMessage = buildResponsesUserMessage(req, policy);
  return userMessage ? [userMessage] : [];
}

/**
 * Builds the items this iteration adds to the conversation: tool outputs when
 * continuing a tool loop, then a prompt sent along with them, otherwise the
 * current user message. Shared by request
 * assembly and turn-local loop-state accumulation so the two never drift.
 */
export function buildResponsesCurrentTurnInput(
  req: AgentTurnRequest,
  policy: Pick<ResponsesRequestPolicy, 'attachments'>
): Array<Record<string, unknown>> {
  const toolOutputs =
    req.toolResults?.map((tr) => ({
      type: 'function_call_output',
      call_id: tr.callId,
      output: tr.result,
    })) ?? [];

  if (toolOutputs.length > 0) {
    return [
      ...toolOutputs,
      ...(req.prompt === undefined ? [] : [{ role: 'user', content: req.prompt }]),
    ];
  }
  return buildResponsesCurrentUserInput(req, policy);
}

export function buildResponsesAgentTurnInput({
  req,
  policy,
  previousResponseId,
  loopItems,
}: BuildResponsesAgentTurnInputOptions): Array<Record<string, unknown>> {
  const currentInput = buildResponsesCurrentTurnInput(req, policy);

  if (policy.continuation === 'previous-response-id' && previousResponseId) {
    return currentInput;
  }

  return [
    ...buildResponsesSystemPromptItem(req.systemPrompt, policy),
    ...buildResponsesReplayForPolicy(req.history, policy),
    ...(loopItems ?? []),
    ...currentInput,
  ];
}

export function buildResponsesUserMessage(
  req: OpenAIUserContentRequest,
  { attachments: route }: Pick<ResponsesRequestPolicy, 'attachments'>
): Record<string, unknown> | null {
  const attachments = req.attachments ?? [];
  if (attachments.length === 0) {
    return req.prompt !== undefined ? { role: 'user', content: req.prompt } : null;
  }

  const content: Record<string, unknown>[] = [];
  if (req.prompt?.trim()) content.push({ type: 'input_text', text: req.prompt });

  for (const attachment of attachments) {
    if (!isAttachmentSupportedByProvider(attachment, req.modelCapabilities, route)) {
      continue;
    }

    const supportKind = getAttachmentSupportKind(attachment);
    if (supportKind === 'image') {
      content.push({ type: 'input_image', image_url: attachmentToDataUrl(attachment) });
    } else if (supportKind === 'pdf' || supportKind === 'text') {
      content.push({
        type: 'input_file',
        filename: attachment.originalName,
        file_data: attachmentToDataUrl(attachment),
      });
    }
  }

  for (const note of unsupportedAttachmentNotes(attachments, req.modelCapabilities, route)) {
    content.push({ type: 'input_text', text: note });
  }

  return { role: 'user', content };
}

export function normalizeResponsesReasoningEffort(
  effort: ReasoningEffort,
  ceiling?: ResponsesReasoningEffort
): ResponsesReasoningEffort {
  const normalized =
    effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh'
      ? effort
      : 'high';
  if (!ceiling) return normalized;
  return REASONING_EFFORT_ORDER.indexOf(normalized) > REASONING_EFFORT_ORDER.indexOf(ceiling)
    ? ceiling
    : normalized;
}

function buildResponsesReplayForPolicy(
  history: AgentTurnRequest['history'],
  policy: ResponsesRequestPolicy
): Array<Record<string, unknown>> {
  if (policy.continuation === 'stateless-replay') {
    return buildStatelessResponsesReplay(history);
  }
  return buildOpenAIResponsesReplay(history);
}

function buildStatelessResponsesReplay(
  history: AgentTurnRequest['history']
): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];

  for (const turn of history) {
    if (!turn.parts || turn.parts.length === 0) {
      items.push({
        role: turn.role === 'ai' ? 'assistant' : 'user',
        content: turn.text,
      });
      continue;
    }

    if (turn.role === 'user') {
      items.push({ role: 'user', content: turn.text });
      continue;
    }

    let textContent = '';
    const flushText = () => {
      if (!textContent) return;
      items.push({ role: 'assistant', content: textContent });
      textContent = '';
    };

    // An allowlist: only these four part kinds are replayed. Every other kind, a display-only
    // `external_notice` or `system_event` among them, is deliberately left out of the model's input.
    for (const part of turn.parts) {
      if (part.type === 'text') {
        textContent += part.text;
        continue;
      }

      if (part.type === 'thinking') {
        const encryptedContent = getEncryptedReasoningContent(part);
        if (encryptedContent) {
          flushText();
          items.push({ type: 'reasoning', encrypted_content: encryptedContent });
        }
        continue;
      }

      if (part.type === 'tool_call') {
        flushText();
        items.push({
          type: 'function_call',
          call_id: part.toolCallId,
          name: part.name,
          arguments: JSON.stringify(part.args),
        });
        continue;
      }

      if (part.type === 'tool_result') {
        flushText();
        items.push({
          type: 'function_call_output',
          call_id: part.toolCallId,
          output: part.content,
        });
      }
    }

    flushText();
  }

  return items;
}

function getEncryptedReasoningContent(part: Extract<MessagePart, { type: 'thinking' }>): string {
  const extended = part as Extract<MessagePart, { type: 'thinking' }> & {
    encrypted_content?: unknown;
    encryptedContent?: unknown;
  };
  if (typeof extended.encrypted_content === 'string') return extended.encrypted_content;
  if (typeof extended.encryptedContent === 'string') return extended.encryptedContent;
  return '';
}
