import {
  GenerationDeadlineError,
  SHORT_TEXT_GENERATION_TIMEOUT_MS,
} from '../../../services/providers/core/generation-deadline';
import { warmProviderForRequest } from '../../../services/providers/core/provider-readiness';
import { getProviderForResolvedModel } from '../../../services/providers/core/resolved-model-provider';
import type { TextGenerationRequest } from '../../../services/providers/types';
import { runTrackedReply } from './reply-shutdown';
import { resolveModel } from './resolve-model';
import { ProviderReplyError } from './turn-failure';

export interface GenerateShortTextInput extends Pick<
  TextGenerationRequest,
  'userId' | 'prompt' | 'systemPrompt' | 'signal'
> {
  /** The user's text model when omitted. */
  readonly requestedModel?: string;
  readonly maxOutputTokens: number;
}

export interface GeneratedShortText {
  readonly text: string;
  /** The model that wrote it, once the request was resolved. */
  readonly modelId: string;
}

/**
 * One reply to one prompt, outside any conversation: a title, a commit message,
 * a rewritten library file. Thinking is off and the short generation deadline
 * applies; a caller with a tighter one passes its `signal`. A refusal of the provider is
 * thrown as a {@link ProviderReplyError}, whose message may be shown.
 *
 * @example
 * const { text } = await generateShortText({ userId, prompt, systemPrompt, maxOutputTokens: 32 });
 */
export async function generateShortText({
  requestedModel,
  maxOutputTokens,
  ...request
}: GenerateShortTextInput): Promise<GeneratedShortText> {
  const { userId } = request;
  const resolvedModel = await resolveModel({ requestedModel, userId, type: 'text' });
  const { modelId, capabilities } = resolvedModel;
  const provider = await getProviderForResolvedModel(resolvedModel, userId);
  await warmProviderForRequest(provider.providerType, { userId, modelName: modelId });
  const { text } = await runTrackedReply(userId, request.signal, (signal) =>
    provider
      .generateText({
        ...request,
        signal,
        history: [],
        modelName: modelId,
        modelCapabilities: capabilities,
        timeoutMs: SHORT_TEXT_GENERATION_TIMEOUT_MS,
        generationConfig: { thinkingEnabled: false, reasoningEffort: 'low', maxOutputTokens },
      })
      .catch((error: unknown) => {
        // An abort is not the vendor's refusal, and a deadline has its own answer.
        if (signal.aborted || error instanceof GenerationDeadlineError) throw error;
        throw new ProviderReplyError(error);
      })
  );
  return { text, modelId };
}
