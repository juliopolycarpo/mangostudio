import { describe, expect, it } from 'bun:test';

import { GoogleGenAI } from '@google/genai/web';

import { geminiProvider } from '../../../../src/services/providers/gemini';
import { GEMINI_API_VERSION } from '../../../../src/services/providers/gemini/client';
import {
  listGeminiKeyModels,
  toGeminiModelInfo,
} from '../../../../src/services/providers/gemini/model-catalog';
import { insertTestUser } from '../../../support/factories';
import { createMockModel } from '../../../support/mocks/mock-gemini-client';
import { FakeGeminiHttp } from '../../../support/providers/fake-gemini-http';

describe('toGeminiModelInfo', () => {
  it('takes the model id from the resource name', () => {
    expect(
      toGeminiModelInfo(
        createMockModel({
          name: 'models/gemini-2.5-flash',
          displayName: 'Gemini 2.5 Flash',
          description: 'Fast',
          inputTokenLimit: 1_048_576,
        })
      )
    ).toMatchObject({
      modelId: 'gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      description: 'Fast',
      provider: 'gemini',
      inputTokenLimit: 1_048_576,
    });
  });

  it('shows the id when the model has no display name', () => {
    expect(
      toGeminiModelInfo(
        createMockModel({ name: 'models/gemini-2.5-flash', displayName: undefined })
      ).displayName
    ).toBe('gemini-2.5-flash');
  });

  it.each([
    { id: 'gemini-2.5-pro', actions: ['generateContent'], text: true, image: false },
    { id: 'gemini-embedding-001', actions: ['embedContent'], text: false, image: false },
    { id: 'gemini-2.5-flash-image', actions: ['generateContent'], text: false, image: true },
    { id: 'imagen-4.0-generate-001', actions: ['predict'], text: false, image: true },
  ])('reads text and image support of $id', ({ id, actions, text, image }) => {
    const { capabilities } = toGeminiModelInfo(
      createMockModel({ name: `models/${id}`, supportedActions: [...actions] })
    );

    expect(capabilities).toMatchObject({ text, image, tools: text, imageInput: text });
  });
});

describe('listGeminiKeyModels', () => {
  it.each([
    { behavior: 'stall', page: 'first', requests: 1 },
    { behavior: 'stall-next-page', page: 'next', requests: 2 },
  ] as const)('aborts the $page page request at the time limit', async ({ behavior, requests }) => {
    const peer = new FakeGeminiHttp(behavior);
    const client = new GoogleGenAI({
      apiKey: 'test',
      apiVersion: GEMINI_API_VERSION,
      httpOptions: { fetch: peer.fetch },
    });

    await expect(listGeminiKeyModels(client, 50)).rejects.toThrow(
      'Gemini model listing timed out.'
    );

    expect(peer.invocations).toBe(requests);
    expect(peer.signal?.aborted).toBe(true);
  });
});

describe('geminiProvider.listModels', () => {
  it('lists nothing, and reports no failure, when no API key is configured', async () => {
    const user = await insertTestUser();

    expect(await geminiProvider.listModels(user.id)).toEqual([]);
    expect(geminiProvider.isModelListIncomplete?.(user.id)).toBe(false);
  });
});
