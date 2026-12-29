/** The Metrics page counts the images that the agent's image tool made. */

import { beforeAll, describe, expect, it } from 'bun:test';

import { getProviderObservabilityMetrics } from '../../../../src/services/providers/core/provider-observability';
import type { AIProvider } from '../../../../src/services/providers/types';
import {
  createGenerateImageToolPlan,
  generateImagesForToolPlan,
} from '../../../../src/services/tools/builtin/generate-image';
import { ensureTestUsers, insertTestConnector } from '../../../support/factories';
import { useProviderOverride } from '../../../support/providers/fake-agent-provider';
import { refuseAgentTurn } from '../../../support/providers/refuse-agent-turn';

const USER_ID = 'user-generate-image-usage';
const MODEL_ID = 'fake-usage-image-model';

/** Makes the first image and loses the connection, in Bun's words, on the second one. */
class HalfFailingImageProvider implements AIProvider {
  readonly providerType = 'openai-compatible' as const;
  private calls = 0;

  generateText: AIProvider['generateText'] = () => Promise.resolve({ text: '' });
  listModels: AIProvider['listModels'] = () => Promise.resolve([]);
  generateAgentTurnStream = refuseAgentTurn;
  healthcheck: AIProvider['healthcheck'] = () => Promise.resolve();
  generateImage: AIProvider['generateImage'] = () =>
    ++this.calls === 1
      ? Promise.resolve({ imageUrl: '/images/one.png' })
      : Promise.reject(
          new Error(
            'ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()'
          )
        );
}

const installProvider = useProviderOverride();

beforeAll(async () => {
  await ensureTestUsers({ id: USER_ID, name: 'Usage', email: `${USER_ID}@mangostudio.test` });
  await insertTestConnector(USER_ID, {
    id: 'generate-image-usage-connector',
    name: 'Usage connector',
    enabledModels: [MODEL_ID],
  });
});

describe('usage of the image tool', () => {
  it('counts each image that was made, and none that failed', async () => {
    installProvider(new HalfFailingImageProvider());
    const plan = createGenerateImageToolPlan(
      { prompt: 'two mangoes', count: 2, model: MODEL_ID },
      { toolCallId: 'call-1', parameters: { maxImagesPerCall: 4 } }
    );

    const outcomes = await Array.fromAsync(generateImagesForToolPlan(plan, { userId: USER_ID }));

    expect(outcomes.map(({ type }) => type)).toEqual(['completed', 'failed']);
    expect(outcomes[1]).toMatchObject({
      error: 'The connection to the model provider was lost. Try again.',
    });
    const { providers } = getProviderObservabilityMetrics(USER_ID);
    const usage = providers.find(({ provider }) => provider === 'openai-compatible')?.usage;
    expect(usage?.imageGenerations, 'images counted for the account').toBe(1);
  });
});
