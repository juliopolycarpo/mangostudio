/**
 * One agent turn over Chat Completions, for providers that keep no server-side
 * state: DeepSeek and openai-compatible endpoints.
 *
 * History is replayed from the database every turn. What the turn itself adds
 * travels in `loopMessages`, turn-local state and never a cross-turn cursor.
 */

import type { ProviderType } from '@mangostudio/shared/types';
import type OpenAI from 'openai';

import { parseJsonWith } from '../../../lib/safe-parse';
import { streamChatCompletionsAgentTurnLoop } from '../core/agent-turn-stream-loop';
import type { AttachmentRoute } from '../core/attachment-content';
import { getModelContextLimit } from '../core/context-policy';
import { createContinuationEnvelope } from '../core/continuation-envelope';
import { buildChatCompletionsReplay } from '../core/replay-builder';
import { toolDefsToChatCompletions } from '../core/tool-mapper';
import type { AgentEvent, AgentTurnRequest } from '../types';
import { buildChatUserMessage } from './message-mapper';
import { extractReasoningChunks } from './normalizers';

type ChatMessage = OpenAI.ChatCompletionMessageParam;

interface StatelessChatTurn {
  readonly provider: ProviderType;
  readonly client: OpenAI;
  readonly req: AgentTurnRequest;
  /** Files this provider takes. They stay in `loopMessages`, so every step of the turn has them. */
  readonly attachments: AttachmentRoute;
  /** Request fields only this provider takes. */
  readonly extraBody?: Readonly<Record<string, unknown>>;
  readonly fallbackErrorMessage: string;
}

/**
 * Streams one iteration of the turn and hands back the messages it added.
 *
 * // Usage: yield* streamStatelessChatTurn({ provider: 'deepseek', client, req, extraBody, ... });
 */
export async function* streamStatelessChatTurn(turn: StatelessChatTurn): AsyncIterable<AgentEvent> {
  const { provider, client, req, extraBody } = turn;
  const loopMessages = [
    ...parseLoopMessages(provider, req.providerState),
    ...buildCurrentInput(req, turn.attachments),
  ];
  const maxOutputTokens = req.generationConfig?.maxOutputTokens;

  yield* streamChatCompletionsAgentTurnLoop({
    provider,
    modelName: req.modelName,
    signal: req.signal,
    openStream: () =>
      client.chat.completions.create(
        {
          model: req.modelName,
          messages: [
            ...(req.systemPrompt?.trim()
              ? [{ role: 'system' as const, content: req.systemPrompt }]
              : []),
            ...buildChatCompletionsReplay(req.history),
            ...loopMessages,
          ],
          ...(req.toolDefinitions?.length
            ? {
                tools: toolDefsToChatCompletions(req.toolDefinitions),
                tool_choice: req.toolChoice ?? 'auto',
              }
            : {}),
          // Not `max_completion_tokens`: DeepSeek and many compatible servers do not know it.
          ...(maxOutputTokens ? { max_tokens: maxOutputTokens } : {}),
          stream: true,
          stream_options: { include_usage: true },
          ...extraBody,
        },
        { signal: req.signal }
      ),
    extractReasoningChunks,
    complete: ({ accumulator, context }) => {
      const envelope = createContinuationEnvelope(
        provider,
        'stateless-loop',
        req,
        undefined,
        context.providerReportedInputTokens !== undefined
          ? {
              providerReportedInputTokens: context.providerReportedInputTokens,
              contextLimit: getModelContextLimit(req.modelName),
            }
          : undefined
      );

      return [
        {
          type: 'turn_completed' as const,
          providerState: JSON.stringify({
            ...envelope,
            // reasoning_content is on this message only while tool calls are
            // pending: DeepSeek needs it to continue the turn, and it must not
            // be carried into the next one.
            // See: https://api-docs.deepseek.com/guides/thinking_mode
            loopMessages: [...loopMessages, accumulator.buildAssistantMessage()],
          }),
        },
      ];
    },
    fallbackErrorMessage: turn.fallbackErrorMessage,
  });
}

/** Messages earlier iterations of this turn added; none when the state is not this provider's. */
function parseLoopMessages(
  provider: ProviderType,
  providerState: string | null | undefined
): ChatMessage[] {
  const loopMessages = parseJsonWith(providerState, (parsed) =>
    parsed.provider === provider && Array.isArray(parsed.loopMessages)
      ? (parsed.loopMessages as ChatMessage[])
      : null
  );
  return loopMessages ?? [];
}

/** What this iteration adds: tool results and a prompt that follows them, or the user prompt. */
function buildCurrentInput(req: AgentTurnRequest, route: AttachmentRoute): ChatMessage[] {
  if (req.toolResults?.length) {
    return [
      ...req.toolResults.map((toolResult) => ({
        role: 'tool' as const,
        tool_call_id: toolResult.callId,
        content: toolResult.result,
      })),
      ...(req.prompt === undefined ? [] : [{ role: 'user' as const, content: req.prompt }]),
    ];
  }
  if (req.prompt === undefined && !req.attachments?.length) return [];
  return [buildChatUserMessage(req, route)];
}
