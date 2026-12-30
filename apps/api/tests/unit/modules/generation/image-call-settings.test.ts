/** What a `generate_image` call sends to the provider, and what the model reads about it. */
import { beforeAll, expect, it } from 'bun:test';

import { DEFAULT_PROMPT_SETTINGS } from '@mangostudio/shared/app-settings';
import type { MessagePart } from '@mangostudio/shared/types';

import { getDb } from '../../../../src/db/database';
import { patchAppSettingsSnapshot } from '../../../../src/modules/app-settings/infrastructure/app-settings-repository';
import { executeImageGenerationCall } from '../../../../src/modules/generation/application/stream-text-turn-helpers';
import type {
  AgentTurnRequest,
  AIProvider,
  ImageGenerationRequest,
  ImageGenerationResult,
} from '../../../../src/services/providers/types';
import { registerTools } from '../../../../src/services/tools/register-tools';
import { ensureTestUsers, insertTestConnector } from '../../../support/factories';
import { useProviderOverride } from '../../../support/providers/fake-agent-provider';
import { refuseAgentTurn } from '../../../support/providers/refuse-agent-turn';

const USER_ID = 'user-image-call-settings';
const MODEL_ID = 'fake-standard-size-image-model';

registerTools();

/** Makes every image at 1K and records what it was asked for. */
class StandardSizeImageProvider implements AIProvider {
  readonly providerType = 'openai-compatible' as const;
  readonly requests: ImageGenerationRequest[] = [];

  generateText: AIProvider['generateText'] = () => Promise.resolve({ text: '' });
  listModels: AIProvider['listModels'] = () => Promise.resolve([]);
  generateAgentTurnStream = refuseAgentTurn;
  healthcheck: AIProvider['healthcheck'] = () => Promise.resolve();

  generateImage = (request: ImageGenerationRequest): Promise<ImageGenerationResult> => {
    this.requests.push(request);
    return Promise.resolve({ imageUrl: '/images/mango.png', usedImageSize: '1K' });
  };
}

const installProvider = useProviderOverride();

beforeAll(async () => {
  await ensureTestUsers({
    id: USER_ID,
    name: 'Image Call Settings User',
    email: `${USER_ID}@mangostudio.test`,
  });
  await insertTestConnector(USER_ID, {
    id: `image-call-settings-${MODEL_ID}`,
    name: 'Image Call Settings Connector',
    enabledModels: [MODEL_ID],
  });
});

it('sends the image system prompt and tells the model what was cut or changed', async () => {
  const provider = new StandardSizeImageProvider();
  installProvider(provider);
  await patchAppSettingsSnapshot(getDb(), USER_ID, {
    promptSettings: { ...DEFAULT_PROMPT_SETTINGS, imageSystemPrompt: 'Watercolour only.' },
  });
  const allParts: MessagePart[] = [];
  const generatedImageArtifacts: Parameters<
    typeof executeImageGenerationCall
  >[3]['generatedImageArtifacts'] = [];
  const nextToolResults: NonNullable<AgentTurnRequest['toolResults']> = [];

  for await (const _event of executeImageGenerationCall(
    'image-settings-call',
    'generate_image',
    JSON.stringify({ prompt: 'Paint mangoes', model: MODEL_ID, count: 3 }),
    {
      userId: USER_ID,
      allowedToolNames: new Set(['generate_image']),
      toolSettings: new Map([
        [
          'generate_image',
          { enabled: true, parameters: { defaultQuality: '4K', maxImagesPerCall: 1 } },
        ],
      ]),
      allParts,
      generatedImageArtifacts,
      nextToolResults,
    }
  )) {
    // Only the request, the stored image and the result matter here.
  }

  expect(provider.requests).toEqual([
    expect.objectContaining({
      prompt: 'Paint mangoes',
      systemPrompt: 'Watercolour only.',
      imageSize: '4K',
    }),
  ]);
  expect(generatedImageArtifacts).toEqual([
    expect.objectContaining({ prompt: 'Paint mangoes', metadata: { quality: '1K' } }),
  ]);
  expect(JSON.parse(nextToolResults[0]?.result ?? 'null').notes).toEqual([
    '3 images were requested, but one call makes at most 1 (a setting of the user).',
    `Made at quality "1K", not "4K": "${MODEL_ID}" is not offered at "4K" here.`,
  ]);
});
