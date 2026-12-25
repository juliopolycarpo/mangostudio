/** What the model reads when a `generate_image` call made only some of the images it asked for. */
import { beforeAll, describe, expect, it } from 'bun:test';

import type { MessagePart } from '@mangostudio/shared/types';

import { executeStandardToolCallsWithProgress } from '../../../../src/modules/generation/application/standard-tool-execution';
import { executeImageGenerationCall } from '../../../../src/modules/generation/application/stream-text-turn-helpers';
import type {
  AgentTurnRequest,
  AIProvider,
  ImageGenerationResult,
} from '../../../../src/services/providers/types';
import { registerTools } from '../../../../src/services/tools/register-tools';
import { getDefaultToolSettings, getTool } from '../../../../src/services/tools/registry';
import { ensureTestUsers, insertTestConnector } from '../../../support/factories';
import { useProviderOverride } from '../../../support/providers/fake-agent-provider';
import { refuseAgentTurn } from '../../../support/providers/refuse-agent-turn';

const USER_ID = 'user-partial-image-call';
const MODEL_ID = 'fake-partial-image-model';
const ARGS = { prompt: 'Paint mangoes', model: MODEL_ID, count: 3 };

registerTools();

/** Makes the first image and refuses the rest, like a provider that hits its rate limit. */
class RateLimitedImageProvider implements AIProvider {
  readonly providerType = 'openai-compatible' as const;
  private callCount = 0;

  generateText: AIProvider['generateText'] = () => Promise.resolve({ text: '' });
  listModels: AIProvider['listModels'] = () => Promise.resolve([]);
  generateAgentTurnStream = refuseAgentTurn;
  healthcheck: AIProvider['healthcheck'] = () => Promise.resolve();

  generateImage = (): Promise<ImageGenerationResult> => {
    this.callCount += 1;
    return this.callCount === 1
      ? Promise.resolve({ imageUrl: '/images/mango-1.png' })
      : Promise.reject(new Error('Rate limit reached.'));
  };
}

const installProvider = useProviderOverride();

beforeAll(async () => {
  await ensureTestUsers({
    id: USER_ID,
    name: 'Partial Image Test User',
    email: `${USER_ID}@mangostudio.test`,
  });
  await insertTestConnector(USER_ID, {
    id: `partial-image-${MODEL_ID}`,
    name: 'Partial Image Test Connector',
    enabledModels: [MODEL_ID],
  });
});

const PARTIAL_RESULT = {
  count: 1,
  images: [expect.objectContaining({ imageUrl: '/images/mango-1.png' })],
  errors: [
    expect.objectContaining({ error: 'Rate limit reached.' }),
    expect.objectContaining({ error: 'Rate limit reached.' }),
  ],
  message: expect.stringMatching(/^Made 1 of 3 images; 2 failed\..*\(count: 2\)\.$/),
};

describe('a generate_image call that made only some images', () => {
  it('is a failed call for the model in a chat turn', async () => {
    installProvider(new RateLimitedImageProvider());
    const allParts: MessagePart[] = [];
    const nextToolResults: NonNullable<AgentTurnRequest['toolResults']> = [];
    for await (const _event of executeImageGenerationCall(
      'partial-image-call',
      'generate_image',
      JSON.stringify(ARGS),
      {
        userId: USER_ID,
        allowedToolNames: new Set(['generate_image']),
        toolSettings: new Map(),
        allParts,
        generatedImageArtifacts: [],
        nextToolResults,
      }
    )) {
      // Only the stored parts and the result matter here.
    }

    expect(nextToolResults).toHaveLength(1);
    expect(JSON.parse(nextToolResults[0]?.result ?? 'null')).toMatchObject(PARTIAL_RESULT);
    expect(nextToolResults[0]?.isError).toBe(true);
    expect(allParts.find((part) => part.type === 'tool_call')).toMatchObject({
      execution: { status: 'failed', reasonCode: 'execution_error' },
    });
  });

  it('is a failed call for a sub-agent', async () => {
    installProvider(new RateLimitedImageProvider());
    const outcomes: unknown[] = [];
    for await (const item of executeStandardToolCallsWithProgress(
      [['partial-image-call', { name: 'generate_image', argsStr: JSON.stringify(ARGS) }]],
      {
        userId: USER_ID,
        chatId: 'partial-image-chat',
        environmentId: 'local',
        allowedToolNames: new Set(['generate_image']),
        settingsByToolName: new Map(),
      }
    )) {
      if (item.kind === 'execution') outcomes.push(item.execution);
    }

    expect(outcomes).toEqual([
      expect.objectContaining({
        result: expect.objectContaining(PARTIAL_RESULT),
        isError: true,
        execution: expect.objectContaining({ status: 'failed', reasonCode: 'execution_error' }),
      }),
    ]);
  });
});

describe('the generate_image limit nobody chose', () => {
  it('leaves two minutes for every image a call may make', () => {
    const tool = getTool('generate_image');
    if (!tool) throw new Error('(registry): expected generate_image | received: no such tool');
    const { timeoutSeconds, maxImagesPerCall } = getDefaultToolSettings(tool).parameters;

    // OpenAI's guide gives a complex prompt up to 2 minutes, and images are made one by one.
    expect(Number(timeoutSeconds) / Number(maxImagesPerCall)).toBeGreaterThanOrEqual(120);
  });
});
