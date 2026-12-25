import { describe, expect, it } from 'bun:test';

import {
  buildGenerateImageToolDefinition,
  createGenerateImageToolPlan,
  GENERATE_IMAGE_AUTO_MODEL,
  GENERATE_IMAGE_DEFAULT_QUALITY,
  GENERATE_IMAGE_TIMEOUT_SECONDS_DEFAULT,
  GENERATE_IMAGE_TIMEOUT_SECONDS_MAX,
  type GenerateImageToolOutcome,
  summarizeGenerateImageToolResult,
} from '../../../src/services/tools/builtin/generate-image';
import {
  TOOL_EXECUTION_TIMEOUT_PARAM,
  TOOL_EXECUTION_TIMEOUT_SECONDS_MIN,
} from '../../../src/services/tools/execution-timeout';
import { getTool } from '../../../src/services/tools/registry';

describe('generate_image tool planning', () => {
  it('builds a one-image plan from defaults', () => {
    const plan = createGenerateImageToolPlan(
      { prompt: '  Draw a mango robot  ' },
      { toolCallId: 'tool-1', parameters: {}, imageIds: ['image-1'] }
    );

    expect(plan).toEqual({
      toolCallId: 'tool-1',
      prompt: 'Draw a mango robot',
      count: 1,
      quality: GENERATE_IMAGE_DEFAULT_QUALITY,
      requestedModel: undefined,
      imageIds: ['image-1'],
      notes: [],
    });
  });

  it('uses settings and clamps requests to the configured maximum', () => {
    const plan = createGenerateImageToolPlan(
      { prompt: 'Paint mangoes', count: 8 },
      {
        toolCallId: 'tool-2',
        parameters: {
          defaultQuality: '2K',
          maxImagesPerCall: 2,
          defaultModel: 'gemini-image-model',
        },
        imageIds: ['image-a', 'image-b', 'image-c'],
      }
    );

    expect(plan).toMatchObject({
      count: 2,
      quality: '2K',
      requestedModel: 'gemini-image-model',
      imageIds: ['image-a', 'image-b'],
      notes: ['8 images were requested, but one call makes at most 2 (a setting of the user).'],
    });
  });

  it('lets call arguments override configured defaults when letAiDecideQuality is enabled', () => {
    const plan = createGenerateImageToolPlan(
      { prompt: 'Render a studio', count: 3, quality: '4K', model: 'custom-image-model' },
      {
        toolCallId: 'tool-3',
        parameters: {
          defaultQuality: '512px',
          maxImagesPerCall: 4,
          defaultModel: GENERATE_IMAGE_AUTO_MODEL,
          letAiDecideQuality: true,
        },
        imageIds: ['image-a', 'image-b', 'image-c'],
      }
    );

    expect(plan).toMatchObject({
      count: 3,
      quality: '4K',
      requestedModel: 'custom-image-model',
      imageIds: ['image-a', 'image-b', 'image-c'],
    });
  });

  it('ignores model quality argument when letAiDecideQuality is disabled', () => {
    const plan = createGenerateImageToolPlan(
      { prompt: 'Render a studio', count: 3, quality: '4K', model: 'custom-image-model' },
      {
        toolCallId: 'tool-3b',
        parameters: {
          defaultQuality: '2K',
          maxImagesPerCall: 4,
          defaultModel: GENERATE_IMAGE_AUTO_MODEL,
          letAiDecideQuality: false,
        },
        imageIds: ['image-1'],
      }
    );

    expect(plan).toMatchObject({
      count: 3,
      quality: '2K',
      notes: ['The requested quality "4K" was not used: the user\'s settings fix it at "2K".'],
    });
  });

  it('rejects invalid image requests before provider execution', () => {
    expect(() => createGenerateImageToolPlan({}, { toolCallId: 'tool-4', parameters: {} })).toThrow(
      'Missing required field "prompt".'
    );

    expect(() =>
      createGenerateImageToolPlan(
        { prompt: 'Paint', count: 0 },
        { toolCallId: 'tool-4', parameters: {} }
      )
    ).toThrow('Field "count" must be at least 1.');

    expect(() =>
      createGenerateImageToolPlan(
        { prompt: 'Paint', model: 42 },
        { toolCallId: 'tool-4', parameters: {} }
      )
    ).toThrow('Field "model" must be a string.');
  });

  it('reads an explicit null for every optional argument as absent', () => {
    const plan = createGenerateImageToolPlan(
      { prompt: 'Paint', count: null, quality: null, model: null },
      { toolCallId: 'tool-4b', parameters: { letAiDecideQuality: true } }
    );

    expect(plan).toMatchObject({ count: 1, quality: GENERATE_IMAGE_DEFAULT_QUALITY });
    expect(plan.requestedModel).toBeUndefined();
  });

  it('falls back to the configured default when a stored setting is malformed', () => {
    // Settings are not model output: a bad stored value degrades to the
    // default rather than failing the call the user is waiting on.
    const plan = createGenerateImageToolPlan(
      { prompt: 'Paint' },
      { toolCallId: 'tool-4c', parameters: { defaultModel: 42 } }
    );

    expect(plan.requestedModel).toBeUndefined();
  });

  it('falls back to the default when a stored quality is no longer a supported option', () => {
    // A preset saved before a quality was renamed or dropped is stale config,
    // not model output, so it degrades rather than throwing.
    const plan = createGenerateImageToolPlan(
      { prompt: 'Paint' },
      { toolCallId: 'tool-4d', parameters: { defaultQuality: '8K' } }
    );

    expect(plan.quality).toBe(GENERATE_IMAGE_DEFAULT_QUALITY);
  });

  it('still builds a definition when a stored quality is no longer supported', () => {
    // The same normalizer runs while the turn's tool definitions are assembled:
    // throwing here would fail the whole turn, not just one call.
    expect(() =>
      buildGenerateImageToolDefinition({ enabled: true, parameters: { defaultQuality: '8K' } })
    ).not.toThrow();
  });

  it('rejects invalid model quality when letAiDecideQuality is enabled', () => {
    expect(() =>
      createGenerateImageToolPlan(
        { prompt: 'Paint', quality: '8K' },
        {
          toolCallId: 'tool-5',
          parameters: { letAiDecideQuality: true },
        }
      )
    ).toThrow('Unsupported image quality: "8K".');
  });

  it('ignores invalid model quality when letAiDecideQuality is disabled', () => {
    const plan = createGenerateImageToolPlan(
      { prompt: 'Paint', quality: '8K' },
      {
        toolCallId: 'tool-6',
        parameters: { letAiDecideQuality: false, defaultQuality: '2K' },
      }
    );

    expect(plan).toMatchObject({ quality: '2K' });
  });
});

describe('generate_image provider definition', () => {
  it('exposes timeoutSeconds in tool settings descriptors', () => {
    const descriptor = getTool('generate_image')?.settings.parameterDescriptors.find(
      (item) => item.name === TOOL_EXECUTION_TIMEOUT_PARAM
    );
    expect(descriptor).toMatchObject({
      type: 'number',
      defaultValue: GENERATE_IMAGE_TIMEOUT_SECONDS_DEFAULT,
      min: TOOL_EXECUTION_TIMEOUT_SECONDS_MIN,
      max: GENERATE_IMAGE_TIMEOUT_SECONDS_MAX,
    });
  });

  it('reflects the effective image count limit in the tool schema', () => {
    const definition = buildGenerateImageToolDefinition({
      enabled: true,
      parameters: { maxImagesPerCall: 2 },
    });
    const parameters = definition.parameters as {
      properties: { count: { maximum: number } };
    };

    expect(parameters.properties.count.maximum).toBe(2);
  });

  it('offers quality only when the user lets the model choose, and names the configured default', () => {
    const qualityOf = (letAiDecideQuality: boolean) =>
      (
        buildGenerateImageToolDefinition({
          enabled: true,
          parameters: { letAiDecideQuality, defaultQuality: '2K' },
        }).parameters as { properties: { quality?: { description: string } } }
      ).properties.quality;

    expect(qualityOf(false)).toBeUndefined();
    expect(qualityOf(true)?.description).toContain('configured default of 2K');
  });
});

describe('generate_image tool result summary', () => {
  it('returns concise image URLs and errors for model feedback', () => {
    const outcomes: GenerateImageToolOutcome[] = [
      {
        type: 'completed',
        imageId: 'image-1',
        prompt: 'Paint mangoes',
        imageUrl: '/images/mango-1.png',
        modelName: 'gemini-image-model',
        generationTime: '1.2s',
        createdAt: 10,
        quality: '1K',
      },
      {
        type: 'failed',
        imageId: 'image-2',
        prompt: 'Paint mangoes',
        error: 'Provider failed',
        modelName: 'gemini-image-model',
        generationTime: '0.4s',
        createdAt: 20,
      },
    ];

    expect(summarizeGenerateImageToolResult({ quality: '4K', notes: [] }, outcomes)).toEqual({
      images: [
        {
          imageId: 'image-1',
          imageUrl: '/images/mango-1.png',
          modelName: 'gemini-image-model',
          generationTime: '1.2s',
        },
      ],
      errors: [
        {
          imageId: 'image-2',
          error: 'Provider failed',
          modelName: 'gemini-image-model',
          generationTime: '0.4s',
        },
      ],
      count: 1,
      message: expect.stringMatching(/^Made 1 of 2 images; 1 failed\./),
      notes: ['Made at quality "1K", not "4K": "gemini-image-model" is not offered at "4K" here.'],
    });
  });
});
