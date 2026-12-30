/**
 * OpenAI bindings for the shared Responses protocol stream core.
 */

import type OpenAI from 'openai';

import { OPENAI_IMAGE_TYPES } from '../core/attachment-content';
import { explainUnknownModel } from '../core/model-not-offered';
import { rejectCredentialFailures } from '../core/provider-credential-rejected';
import type { ResponsesRequestPolicy } from '../core/responses-protocol/request-builder';
import { streamAgentTurnWithResponses, streamResponses } from '../core/responses-protocol/stream';
import type { AgentEvent, AgentTurnRequest, StreamingChunk, TextGenerationRequest } from '../types';
import { getOpenAIAttachmentLimits } from './attachments';
import { openAIPromptCacheParams } from './prompt-cache';

const OPENAI_RESPONSES_POLICY: ResponsesRequestPolicy = {
  provider: 'openai',
  attachments: (modelId) => ({
    kinds: ['image', 'pdf', 'text'],
    imageTypes: OPENAI_IMAGE_TYPES,
    limits: getOpenAIAttachmentLimits(modelId),
  }),
  store: true,
  continuation: 'previous-response-id',
  instructions: 'system-prompt',
  allowMaxOutputTokens: true,
  promptCacheParams: openAIPromptCacheParams,
};

export async function* streamWithResponsesAPI(
  client: OpenAI,
  req: TextGenerationRequest
): AsyncIterable<StreamingChunk> {
  yield* streamResponses(client, req, OPENAI_RESPONSES_POLICY);
}

export async function* streamAgentTurnWithResponsesAPI(
  client: OpenAI,
  req: AgentTurnRequest
): AsyncGenerator<AgentEvent> {
  // The shared core also serves ChatGPT, whose 401 policy needs the raw SDK
  // error to refresh its token, so the rejection is raised here, per adapter.
  yield* rejectCredentialFailures(
    'openai',
    explainUnknownModel(
      req.modelName,
      streamAgentTurnWithResponses(client, req, OPENAI_RESPONSES_POLICY)
    )
  );
}
