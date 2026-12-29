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
  /** Set for an image whose header could be read. */
  imageSize?: { readonly width: number; readonly height: number };
  /** Set for a PDF; `pages` is absent when the page tree could not be read. */
  pdf?: { readonly pages?: number; readonly encrypted: boolean };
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

/** Generation configuration passed through to provider adapters. */
export interface GenerationConfig {
  thinkingEnabled: boolean;
  reasoningEffort: ReasoningEffort;
  /**
   * Output limit for a streamed reply, thinking included where the vendor
   * counts it. `generateText` calls ignore it: short call sites (a title, a
   * commit message) set limits that a model which always thinks would spend
   * before writing any text.
   */
  maxOutputTokens?: number;
  promptCachePreference?: PromptCachePreference;
  parallelToolCallsEnabled?: boolean;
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
  modelName: string;
  agentId?: AgentId;
  agentRuntimeHash?: string;
  systemPrompt?: string;
  /**
   * Stable subset of `systemPrompt` used for the continuation-envelope hash.
   * Excludes the sections that differ between turns (the Create images hint and
   * the chat todo list), which would otherwise degrade stateful continuation to
   * replay.
   */
  continuationSystemPrompt?: string;
  /** Full persisted chat history (used when no valid cursor is available). */
  history: ChatTurnContext[];
  /**
   * New user prompt: on the first iteration of a turn, or after `toolResults`
   * when the caller asks for something once the tools have answered.
   */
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
   * `none` asks for text only. The definitions still go out with it: Anthropic
   * wants the same `tools` on every request that carries tool results.
   */
  toolChoice?: 'none';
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
  attachments?: ProviderRuntimeAttachment[];
  modelCapabilities?: ModelCapabilities;
}

/** Output from text generation. */
export interface TextGenerationResult {
  text: string;
}

/** A single chunk yielded during streaming — now type-discriminated. */
export interface StreamingChunk {
  type: 'text' | 'thinking' | 'error';
  text?: string;
  content?: string;
  done: boolean;
}

/** An image the model should start from, typed from its bytes. */
export interface ReferenceImage {
  mimeType: string;
  base64: string;
}

/** Input for image generation. */
export interface ImageGenerationRequest {
  userId: string;
  prompt: string;
  systemPrompt?: string;
  referenceImage?: ReferenceImage;
  imageSize?: string;
  modelName: string;
  /** Optional signal to abort a request already in flight with the provider. */
  signal?: AbortSignal;
}

/** Output from image generation. */
export interface ImageGenerationResult {
  imageUrl: string;
  /**
   * The size preset the image was asked for from the vendor, when it is not the
   * `imageSize` of the request because the model does not offer that one.
   */
  usedImageSize?: string;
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
  /**
   * The connectors whose model list has this model. Left out when the list is
   * not read per connector (a stand-in list): then every connector offers it.
   */
  connectorIds?: string[];
}

export interface ProviderWarmupRequest {
  userId: string;
  modelName?: string;
}

export interface ProviderHealthcheckRequest {
  /** Trimmed and never empty: `healthcheckProviderConnection` checks it first. */
  apiKey: string;
  baseUrl?: string;
  organizationId?: string;
  projectId?: string;
}

/**
 * Contract that all AI provider adapters must implement.
 * Optional methods (generateTextStream, generateImage) may be absent when the
 * underlying provider does not support the capability.
 */
export interface AIProvider {
  readonly providerType: ProviderType;
  generateText(req: TextGenerationRequest): Promise<TextGenerationResult>;
  generateTextStream?(req: TextGenerationRequest): AsyncIterable<StreamingChunk>;
  generateImage?(req: ImageGenerationRequest): Promise<ImageGenerationResult>;
  /**
   * MIME types `generateImage` accepts as a reference image. Absent when it takes
   * none: a caller that has one must refuse, not drop it.
   */
  readonly referenceImageTypes?: readonly string[];
  /**
   * Streams a single agentic turn, emitting AgentEvent items.
   * The orchestrator calls this in a loop until turn_completed with no pending tool calls.
   */
  generateAgentTurnStream(req: AgentTurnRequest): AsyncIterable<AgentEvent>;
  listModels(userId: string): Promise<ModelInfo[]>;
  /**
   * Whether the list `listModels` last returned is a stand-in for a failed or
   * partial listing. The catalog then lists again soon instead of keeping it.
   */
  isModelListIncomplete?(userId: string): boolean;
  /**
   * What is known of a model `listModels` does not name, from its id alone. The
   * catalog keeps such a model while a connector has it enabled.
   */
  describeUnlistedModel?(modelId: string): ModelInfo;
  invalidateModelCache?(userId?: string): void;
  /** Forgets which key each model runs on, and keeps the cached model list. */
  invalidatePreparedRuntime?(userId?: string): void;
  syncConfigFileConnectors?(userId: string): Promise<void>;
  warmup?(req: ProviderWarmupRequest): Promise<void>;
  /** Checks candidate connector credentials against the vendor; rejects when they do not work. */
  healthcheck(req: ProviderHealthcheckRequest): Promise<void>;
}
