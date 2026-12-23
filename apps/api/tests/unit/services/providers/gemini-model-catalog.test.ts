import { describe, expect, it } from 'bun:test';

import { geminiProvider } from '../../../../src/services/providers/gemini';
import { toGeminiModelInfo } from '../../../../src/services/providers/gemini/model-catalog';
import { insertTestUser } from '../../../support/factories';
import { createMockModel } from '../../../support/mocks/mock-gemini-client';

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

describe('geminiProvider.listModels', () => {
  it('lists nothing, and reports no failure, when no API key is configured', async () => {
    const user = await insertTestUser();

    expect(await geminiProvider.listModels(user.id)).toEqual([]);
    expect(geminiProvider.isModelListIncomplete?.(user.id)).toBe(false);
  });
});
