import {
  createPromptChatTitle,
  type GenerateChatTitleResponse,
  sanitizeGeneratedChatTitle,
} from '@mangostudio/shared/chat';

import { generateShortText } from '../../generation/application/generate-short-text';

const CHAT_TITLE_SYSTEM_PROMPT =
  'Create a concise chat title from the user prompt. Return only the title, without quotes or punctuation wrappers.';
const CHAT_TITLE_PROMPT_PREFIX = 'User prompt:';
const CHAT_TITLE_MAX_OUTPUT_TOKENS = 32;

export class EmptyChatTitlePromptError extends Error {
  constructor() {
    super('A prompt is required to generate a chat title.');
    this.name = 'EmptyChatTitlePromptError';
  }
}

export interface GenerateChatTitleInput {
  userId: string;
  prompt: string;
  model: string;
}

export async function generateChatTitleUseCase(
  input: GenerateChatTitleInput
): Promise<GenerateChatTitleResponse> {
  const fallbackTitle = createPromptChatTitle(input.prompt);
  if (!fallbackTitle) throw new EmptyChatTitlePromptError();

  const { text } = await generateShortText({
    userId: input.userId,
    requestedModel: input.model,
    prompt: `${CHAT_TITLE_PROMPT_PREFIX}\n${input.prompt}`,
    systemPrompt: CHAT_TITLE_SYSTEM_PROMPT,
    maxOutputTokens: CHAT_TITLE_MAX_OUTPUT_TOKENS,
  });

  return { title: sanitizeGeneratedChatTitle(text, fallbackTitle) };
}
