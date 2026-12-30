/**
 * Gemini Interactions API agentic turn streaming.
 *
 * Stateful — uses `previous_interaction_id` for server-side continuation.
 * Degrades to full replay on safe cursor loss and aborts unsafe tool loops.
 */

import { logDiagnostic } from '../../../lib/logger';
import {
  type AttachmentRoute,
  attachmentToBase64,
  selectAttachments,
} from '../core/attachment-content';
import { getModelContextLimit } from '../core/context-policy';
import {
  createContinuationEnvelope,
  parseContinuationEnvelope,
  serializeContinuationEnvelope,
} from '../core/continuation-envelope';
import { logProviderDegrade } from '../core/continuation-logger';
import { ReplyCutOffError } from '../core/cut-short-reply';
import { describeProviderFailure } from '../core/model-not-offered';
import { asCredentialRejection } from '../core/provider-credential-rejected';
import { buildGeminiInteractionsReplay } from '../core/replay-builder';
import { toolDefsToGeminiInteractions } from '../core/tool-mapper';
import type { AgentEvent, AgentTurnRequest } from '../types';
import { GEMINI_ATTACHMENT_LIMITS } from './attachments';
import { createGeminiClient } from './client';
import { createGeminiInteractionAccumulator } from './interaction-accumulator';
import { type InteractionSSEEvent, toInteractionParams } from './normalizers';
import { buildInteractionsThinkingConfig } from './reasoning-config';
import { getResolvedGeminiApiKey } from './secret';

/** The image types are those of the SDK's `ImageContentMimeType` that an upload can have. */
const GEMINI_INTERACTIONS_ATTACHMENTS: AttachmentRoute = {
  kinds: ['image', 'pdf', 'text'],
  imageTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif', 'image/gif'],
  limits: GEMINI_ATTACHMENT_LIMITS,
};

type GeminiInteractionInput = string | Array<Record<string, unknown>>;

/**
 * The current turn's input, before it is placed in an Interactions request.
 *
 * `user` carries what the user sent (plain text, or content blocks when there
 * are attachments); `steps` carries tool results and a prompt that follows
 * them, which are already Interactions steps and must not be wrapped in a
 * `user_input` step.
 */
type GeminiTurnInput =
  | { kind: 'user'; content: GeminiInteractionInput }
  | { kind: 'steps'; steps: Array<Record<string, unknown>> };

interface BuildGeminiInteractionParamsOptions {
  input: GeminiTurnInput;
  previousInteractionId?: string;
}

/**
 * Reads the cursor strictly through the canonical continuation envelope.
 * Legacy state formats and other providers' envelopes are treated as absent, so
 * the turn degrades to full replay instead.
 *
 * Model, prompt and toolset are not compared here. The turn's owner validates a
 * stored envelope before the first request, and inside a tool loop the previous
 * iteration minted it. A second comparison against `systemPrompt` would drop the
 * cursor whenever that prompt carries sections the envelope hash leaves out.
 */
function readInteractionCursor(providerState: string | null | undefined): string | undefined {
  const envelope = parseContinuationEnvelope(providerState);
  return envelope?.provider === 'gemini' ? envelope.cursor : undefined;
}

/** Renders the current turn on its own, without replayed history. */
function toCurrentTurnInput(input: GeminiTurnInput): GeminiInteractionInput {
  return input.kind === 'steps' ? input.steps : input.content;
}

/**
 * Renders the current turn as Interactions steps so it can follow replayed
 * history. User content becomes a `user_input` step; tool results are already
 * steps and pass through untouched.
 */
function toCurrentTurnSteps(input: GeminiTurnInput): Array<Record<string, unknown>> {
  if (input.kind === 'steps') return input.steps;

  const content =
    typeof input.content === 'string' ? [{ type: 'text', text: input.content }] : input.content;

  return content.length > 0 ? [{ type: 'user_input', content }] : [];
}

function buildGeminiReplayInput(
  history: AgentTurnRequest['history'],
  input: GeminiTurnInput
): GeminiInteractionInput {
  if (history.length === 0) {
    return toCurrentTurnInput(input);
  }

  return [...buildGeminiInteractionsReplay(history), ...toCurrentTurnSteps(input)];
}

function buildGeminiInteractionParams(
  req: AgentTurnRequest,
  options: BuildGeminiInteractionParamsOptions
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    model: req.modelName,
    input: options.previousInteractionId
      ? toCurrentTurnInput(options.input)
      : buildGeminiReplayInput(req.history, options.input),
    store: true,
    stream: true,
  };

  if (options.previousInteractionId) {
    params.previous_interaction_id = options.previousInteractionId;
  }
  if (req.systemPrompt?.trim()) {
    params.system_instruction = req.systemPrompt;
  }

  const toolDefs = req.toolDefinitions ?? [];
  if (toolDefs.length > 0) {
    params.tools = toolDefsToGeminiInteractions(toolDefs);
  }

  const thinkingConfig = req.generationConfig
    ? buildInteractionsThinkingConfig(
        req.modelName,
        req.generationConfig.thinkingEnabled,
        req.generationConfig.reasoningEffort
      )
    : undefined;
  const maxOutputTokens = req.generationConfig?.maxOutputTokens;
  const toolChoice = toolDefs.length > 0 ? req.toolChoice : undefined;
  if (thinkingConfig || maxOutputTokens || toolChoice) {
    params.generation_config = {
      ...thinkingConfig,
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
      ...(maxOutputTokens ? { max_output_tokens: maxOutputTokens } : {}),
    };
  }

  return params;
}

// Migrated from ESLint
async function createGeminiInteractionStream(
  ai: ReturnType<typeof createGeminiClient>,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined
): Promise<AsyncIterable<InteractionSSEEvent>> {
  const interactions = ai.interactions as {
    create: (
      request: ReturnType<typeof toInteractionParams>,
      options?: { signal?: AbortSignal }
    ) => Promise<AsyncIterable<InteractionSSEEvent>>;
  };

  if (!signal) {
    return interactions.create(toInteractionParams(params));
  }

  return interactions.create(toInteractionParams(params), { signal });
}

/**
 * Streams a single agentic turn using the Gemini Interactions API.
 *
 * @param req     - Turn request.
 * @param client  - Optional injected client for tests. When absent, a real
 *                  client is created from the resolved API key.
 */
export async function* streamGeminiAgentTurn(
  req: AgentTurnRequest,
  client?: ReturnType<typeof createGeminiClient>
): AsyncIterable<AgentEvent> {
  const ai = client ?? createGeminiClient(await getResolvedGeminiApiKey(req.userId, req.modelName));

  const previousInteractionId = readInteractionCursor(req.providerState);

  let input: GeminiTurnInput;
  if (req.toolResults && req.toolResults.length > 0) {
    input = {
      kind: 'steps',
      steps: [
        ...req.toolResults.map((tr) => ({
          type: 'function_result' as const,
          call_id: tr.callId,
          name: tr.name,
          result: tr.result,
          is_error: tr.isError ?? false,
        })),
        ...(req.prompt === undefined
          ? []
          : [{ type: 'user_input' as const, content: [{ type: 'text', text: req.prompt }] }]),
      ],
    };
  } else if (req.prompt !== undefined || (req.attachments?.length ?? 0) > 0) {
    input = { kind: 'user', content: buildGeminiInteractionInput(req) };
  } else {
    yield { type: 'turn_error', error: 'No input for Gemini interaction' };
    return;
  }

  const interactionParams = buildGeminiInteractionParams(req, { input, previousInteractionId });

  try {
    const stream = await createGeminiInteractionStream(ai, interactionParams, req.signal);

    yield* processGeminiInteractionStream(stream, req);
  } catch (err) {
    // Checked before the cursor heuristics below: a rejected key is the
    // connector's problem and must not be mistaken for an expired interaction.
    const rejection = asCredentialRejection('gemini', err);
    if (rejection) throw rejection;

    const errMsg = err instanceof Error ? err.message : String(err);

    const isCursorError =
      previousInteractionId !== undefined &&
      (/not found/i.test(errMsg) ||
        /expired/i.test(errMsg) ||
        /invalid.*interaction/i.test(errMsg) ||
        /INVALID_ARGUMENT/.test(errMsg) ||
        /NOT_FOUND/.test(errMsg));

    if (isCursorError) {
      if (req.toolResults && req.toolResults.length > 0) {
        logProviderDegrade({
          provider: 'gemini',
          reason: 'cursor_error',
          reasonCode: 'tool_result_cursor_loss',
          toolResults: true,
        });

        yield {
          type: 'continuation_degraded',
          from: 'interactions',
          to: 'tool_loop_aborted',
          reason: 'cursor_error during tool-result continuation',
          reasonCode: 'tool_result_cursor_loss' as const,
        };
        yield {
          type: 'turn_error',
          error: 'Server-side continuation cursor expired during tool execution.',
        };
        return;
      }

      logProviderDegrade({
        provider: 'gemini',
        model: req.modelName,
        reason: 'cursor_expired',
        reasonCode: 'cursor_expired',
      });

      yield {
        type: 'continuation_degraded',
        from: 'interactions',
        to: 'replay',
        reason: `interaction_expired: ${errMsg}`,
        reasonCode: 'cursor_expired' as const,
      };

      try {
        const retryParams = buildGeminiInteractionParams(req, { input });
        const retryStream = await createGeminiInteractionStream(ai, retryParams, req.signal);

        yield* processGeminiInteractionStream(retryStream, req);
      } catch (retryErr) {
        yield {
          type: 'turn_error',
          error: describeProviderFailure(
            req.modelName,
            retryErr,
            'Gemini retry after cursor loss failed'
          ),
        };
      }
    } else {
      yield { type: 'turn_error', error: describeProviderFailure(req.modelName, err, errMsg) };
    }
  }
}

function buildGeminiInteractionInput(req: AgentTurnRequest): GeminiInteractionInput {
  const attachments = req.attachments ?? [];
  if (attachments.length === 0) return req.prompt ?? '';

  const input: Record<string, unknown>[] = [];
  if (req.prompt?.trim()) input.push({ type: 'text', text: req.prompt });

  const { sent, notes } = selectAttachments(
    attachments,
    req.modelCapabilities,
    GEMINI_INTERACTIONS_ATTACHMENTS
  );
  for (const { attachment, kind } of sent) {
    if (kind === 'image') {
      input.push({
        type: 'image',
        data: attachmentToBase64(attachment),
        mime_type: attachment.mimeType,
      });
    } else {
      input.push({
        type: 'document',
        data: attachmentToBase64(attachment),
        mime_type: attachment.mimeType,
        name: attachment.originalName,
      });
    }
  }

  for (const note of notes) {
    input.push({ type: 'text', text: note });
  }

  return input;
}

/**
 * Processes a Gemini Interactions streaming response and yields AgentEvents.
 * Used by both the primary path and the cursor-loss retry path.
 */
export async function* processGeminiInteractionStream(
  stream: AsyncIterable<InteractionSSEEvent>,
  req: AgentTurnRequest
): AsyncIterable<AgentEvent> {
  const accumulator = createGeminiInteractionAccumulator();
  let sawExplicitError = false;

  try {
    for await (const event of stream) {
      for (const agentEvent of accumulator.mapEvent(event)) {
        yield agentEvent;
      }
      if (event.event_type === 'error') {
        sawExplicitError = true;
        break;
      }
    }
  } catch (error) {
    // Breaking awaits the SDK's iterator cleanup. A cleanup failure must
    // never replace an explicit provider error or send the turn into replay.
    if (!sawExplicitError) throw error;
    logDiagnostic('warn', 'gemini-interactions', 'stream_close_failed', {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  // `interaction.created` captures the id before any output, so an interaction
  // the API then abandons would otherwise mint a cursor and report a successful
  // turn. Failing here keeps the partial output the stream already yielded and
  // sends the turn down the loop's error path, which clears the chat's stored
  // state — so the next turn degrades to a full replay rather than chaining
  // onto a dead interaction.
  if (accumulator.abandonedReason) {
    yield { type: 'turn_error', error: accumulator.abandonedReason };
    return;
  }

  if (!accumulator.interactionId) {
    yield { type: 'turn_error', error: 'No interaction ID returned from Gemini streaming' };
    return;
  }

  if (!accumulator.completed && !req.signal?.aborted) {
    yield { type: 'turn_error', error: new ReplyCutOffError().message };
    return;
  }

  const envelope = createContinuationEnvelope(
    'gemini',
    'interactions',
    req,
    accumulator.interactionId,
    {
      providerReportedInputTokens: accumulator.providerReportedInputTokens,
      contextLimit: getModelContextLimit(req.modelName),
    }
  );

  yield { type: 'turn_completed', providerState: serializeContinuationEnvelope(envelope) };
}
