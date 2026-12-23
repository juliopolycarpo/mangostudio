/**
 * Core types for the AI provider abstraction layer.
 */

import type { AgentId } from '@mangostudio/shared/agents';
import type { ChatAttachmentKind } from '@mangostudio/shared/chat';
import type { PromptCachePreference } from '@mangostudio/shared/provider-settings';
import type {
  AgentEvent,
  MessagePart,
  ProviderType,
  ReasoningEffort,
} from '@mangostudio/shared/types';

/** Chat workdir restriction policy (same shape as tool {@link ToolContext.workdirPolicy}). */
interface ProviderWorkdirPolicy {
  root: string;
  restricted: boolean;
}

export type { AgentEvent };

/** Minimal message shape for text generation context. */
export interface TextContextMessage {
  role: 'user' | 'ai';
  text: string;
}

/** Rich turn context used in agentic requests — includes parts and providerState. */
export interface ChatTurnContext {
  id: string;
  role: 'user' | 'ai';
  text: string;
  parts?: MessagePart[];
  providerState?: string | null;
  modelName?: string | null;
}

export interface ProviderRuntimeAttachment {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  kind: ChatAttachmentKind;
  bytes: Uint8Array;
}

export interface ModelCapabilities {
  text: boolean;
  image: boolean;
  streaming: boolean;
  reasoning?: boolean;
  tools?: boolean;
  statefulContinuation?: boolean;
  promptCaching?: boolean;
  parallelToolCalls?: boolean;
  reasoningWithTools?: boolean;
  structuredOutput?: boolean;
  fileAttachments?: boolean;
  imageInput?: boolean;
  pdfInput?: boolean;
  textFileInput?: boolean;
}

/** Provider-agnostic tool definition (passed to providers that support function calling). */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema object
}

/**
 * Request for schema-constrained model output.
 *
 * Providers that support native JSON Schema constraints (OpenAI Responses,
 * OpenAI-compatible Chat Completions with `response_format`, Gemini with
 * `response_format`) map this config to their vendor-specific wire format.
 * Providers without native support log a warning and continue unconstrained —
 * see each adapter for its degrade path.
 */
export interface StructuredOutputConfig {
  /** JSON Schema the model output must conform to. */
  schema: Record<string, unknown>;
  /** Schema name — required by OpenAI Responses and Chat Completions. */
  name: string;
  /** When true, enforce strict JSON Schema adherence. Defaults to true at the adapter. */
  strict?: boolean;
}

/** Generation configuration passed through to provider adapters. */
export interface GenerationConfig {
  thinkingEnabled: boolean;
  reasoningEffort: ReasoningEffort;
  tools?: ToolDefinition[];
  toolSettings?: Record<string, { enabled: boolean; parameters: Record<string, unknown> }>;
  maxToolIterations?: number;
  /**
   * Output limit for a streamed reply, thinking included where the vendor
   * counts it. `generateText` calls ignore it: short call sites (a title, a
   * commit message) set limits that a model which always thinks would spend
   * before writing any text.
   */
  maxOutputTokens?: number;
  promptCachePreference?: PromptCachePreference;
  parallelToolCallsEnabled?: boolean;
  /** Optional schema constraint for model output. Honored by supporting providers; others warn + continue. */
  structuredOutput?: StructuredOutputConfig;
  /**
   * When true (default), stateful providers may use server-side compaction
   * to reduce context window pressure during long conversations.
   * Set to false to disable provider-level compaction.
   */
  enableProviderCompaction?: boolean;
  /** Ratio used to derive provider-side compaction thresholds for cursor chains. */
  providerCompactionThreshold?: number;
}

/** Request for a single agentic turn — supports tool calling and provider-side continuation. */
export interface AgentTurnRequest {
  userId: string;
  /** Chat-owned runtime environment for provider-routed tool execution. */
  environmentId?: string;
  /** Owning chat — required for provider-routed tool execution and continuation logging. */
  chatId?: string;
  /** Assistant message of the turn — file mutations run by the provider join its checkpoint. */
  assistantMessageId?: string;
  /** Chat-bound server directory for builtin path tools when the provider runs its own tool loop. */
  workdir?: string;
  /** When set with `restricted: true`, builtin path tools must stay inside `workdir`. */
  workdirPolicy?: ProviderWorkdirPolicy;
  modelName: string;
  agentId?: AgentId;
  agentRuntimeHash?: string;
  systemPrompt?: string;
  /**
   * Stable subset of `systemPrompt` used for the continuation-envelope hash.
   * Excludes the sections that differ between turns (first-turn rule files and
   * the chat todo list), which would otherwise degrade stateful continuation to
   * replay.
   */
  continuationSystemPrompt?: string;
  /** Full persisted chat history (used when no valid cursor is available). */
  history: ChatTurnContext[];
  /** New user prompt — present only on the first iteration of a turn. */
  prompt?: string;
  /** Tool results to feed back — present on subsequent iterations (after tool execution). */
  toolResults?: Array<{
    callId: string;
    name: string;
    result: string;
    isError?: boolean;
  }>;
  toolDefinitions?: ToolDefinition[];
  /**
   * Raw provider state for the current call. Carries one of:
   *
   * - `durableProviderState` (AgentTurnExecutionState): a continuation envelope
   *   with a server-side cursor that survives across user turns (OpenAI
   *   Responses, Gemini Interactions).
   * - `turnLocalState` (AgentTurnExecutionState): accumulated in-memory
   *   messages exchanged within a single agentic turn, never persisted across
   *   turns (Anthropic, OpenAI-compatible).
   *
   * These two roles are documented in AgentTurnExecutionState
   * (core/continuation-envelope).
   */
  providerState?: string | null;
  signal?: AbortSignal;
  generationConfig?: GenerationConfig;
  attachments?: ProviderRuntimeAttachment[];
  modelCapabilities?: ModelCapabilities;
}

/** Input for text generation. */
export interface TextGenerationRequest {
  userId: string;
  /** Chat-owned runtime environment for provider-routed tool execution. */
  environmentId?: string;
  /** Owning chat — required for provider-routed tool execution and continuation logging. */
  chatId?: string;
  /** Assistant message of the turn — file mutations run by the provider join its checkpoint. */
  assistantMessageId?: string;
  workdir?: string;
  workdirPolicy?: ProviderWorkdirPolicy;
  history: TextContextMessage[];
  prompt: string;
  systemPrompt?: string;
  modelName: string;
  /** Optional signal to cancel the generation mid-stream. */
  signal?: AbortSignal;
  /**
   * Whole-response deadline in milliseconds for `generateText`
   * (`TEXT_GENERATION_TIMEOUT_MS` when omitted). A short call site (a title, a
   * commit message) passes a tighter budget; the DeepSeek stream, which carries
   * its own whole-response deadline, honors it too.
   */
  timeoutMs?: number;
  generationConfig?: GenerationConfig;
  providerState?: string; // for cross-turn continuity
  attachments?: ProviderRuntimeAttachment[];
  modelCapabilities?: ModelCapabilities;
}

/** Output from text generation. */
export interface TextGenerationResult {
  text: string;
  parts?: MessagePart[];
  providerState?: string;
}

/** A single chunk yielded during streaming — now type-discriminated. */
export interface StreamingChunk {
  type: 'text' | 'thinking' | 'tool_call' | 'tool_result' | 'error';
  text?: string;
  toolCallId?: string;
  name?: string;
  args?: Record<string, unknown>;
  content?: string;
  isError?: boolean;
  done: boolean;
}

/** Input for image generation. */
export interface ImageGenerationRequest {
  userId: string;
  prompt: string;
  systemPrompt?: string;
  referenceImageUrl?: string;
  imageSize?: string;
  modelName: string;
  /** Optional signal to abort a request already in flight with the provider. */
  signal?: AbortSignal;
}

/** Output from image generation. */
export interface ImageGenerationResult {
  imageUrl: string;
}

/** Declared model parameter with allowed values (from provider discovery). */
export interface ModelParameterInfo {
  id: string;
  values: string[];
}

/** Provider capabilities and metadata for a single model. */
export interface ModelInfo {
  modelId: string;
  displayName: string;
  description?: string;
  provider: ProviderType;
  /** Maximum input tokens accepted by the model (from provider API). */
  inputTokenLimit?: number;
  /** Provider-specific parameter definitions discovered from the model catalog. */
  parameters?: ModelParameterInfo[];
  capabilities: ModelCapabilities;
}

type ProviderWarmupPurpose = 'text' | 'stream-text' | 'agent-turn' | 'image';

export interface ProviderWarmupRequest {
  userId: string;
  modelName?: string;
  purpose: ProviderWarmupPurpose;
}

export interface ProviderHealthcheckRequest {
  apiKey?: string;
  baseUrl?: string;
  organizationId?: string;
  projectId?: string;
}

/**
 * Contract that all AI provider adapters must implement.
 * Optional methods (generateTextStream, generateImage, generateAgentTurnStream) may be absent
 * when the underlying provider does not support the capability.
 */
export interface AIProvider {
  readonly providerType: ProviderType;
  generateText(req: TextGenerationRequest): Promise<TextGenerationResult>;
  generateTextStream?(req: TextGenerationRequest): AsyncIterable<StreamingChunk>;
  generateImage?(req: ImageGenerationRequest): Promise<ImageGenerationResult>;
  /**
   * Streams a single agentic turn, emitting AgentEvent items.
   * The orchestrator calls this in a loop until turn_completed with no pending tool calls.
   */
  generateAgentTurnStream?(req: AgentTurnRequest): AsyncIterable<AgentEvent>;
  listModels(userId: string): Promise<ModelInfo[]>;
  /**
   * Whether the list `listModels` last returned is a stand-in for a failed or
   * partial listing. The catalog then lists again soon instead of keeping it.
   */
  isModelListIncomplete?(userId: string): boolean;
  invalidateModelCache?(userId?: string): void;
  /** Forgets which key each model runs on, and keeps the cached model list. */
  invalidatePreparedRuntime?(userId?: string): void;
  syncConfigFileConnectors?(userId: string): Promise<void>;
  warmup?(req: ProviderWarmupRequest): Promise<void>;
  healthcheck?(req: ProviderHealthcheckRequest): Promise<void>;
  validateApiKey(apiKey: string): Promise<void>;
  resolveApiKey(userId: string, modelName?: string): Promise<string>;
}
