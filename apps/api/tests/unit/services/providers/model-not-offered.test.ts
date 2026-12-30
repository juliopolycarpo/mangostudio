/**
 * A chat keeps its model after the vendor retires it. The vendors' own answers
 * ("model: claude-x", "Model Not Exist") do not say what to do, so every adapter
 * must name the model and tell the user to choose another.
 */
import { describe, expect, it } from 'bun:test';

import { GoogleGenAI } from '@google/genai/web';
import OpenAI from 'openai';

import {
  asModelNotOffered,
  describeProviderFailure,
  explainUnknownModel,
  ModelNotOfferedError,
} from '../../../../src/services/providers/core/model-not-offered';
import { GEMINI_API_VERSION } from '../../../../src/services/providers/gemini/client';
import { streamGeminiAgentTurn } from '../../../../src/services/providers/gemini/interactions-stream';
import { generateOpenAIImage } from '../../../../src/services/providers/openai/image-generation';
import type { AgentEvent, AgentTurnRequest } from '../../../../src/services/providers/types';
import { FakeGeminiHttp } from '../../../support/providers/fake-gemini-http';
import { KeyRejectingProviderFake } from '../../../support/providers/key-rejecting-providers';

function turnRequest(modelName: string): AgentTurnRequest {
  return { userId: 'user-retired-model', modelName, history: [], prompt: 'Hello' };
}

/** The text a failed turn ends with, whether the adapter yields or throws it. */
async function readFailure(source: AsyncIterable<AgentEvent>): Promise<string> {
  try {
    for await (const event of source) {
      if (event.type === 'turn_error') return event.error;
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return 'the turn did not fail';
}

function expectNamed(message: string, modelId: string, vendorText: string): void {
  expect(message).toContain(`The model "${modelId}" is not available`);
  expect(message).toContain('Choose another model');
  expect(message).toContain(vendorText);
}

describe('a turn on a model the provider does not serve', () => {
  it.each([
    {
      provider: 'openai' as const,
      modelId: 'gpt-4',
      status: 404,
      code: 'model_not_found',
      message: 'The model `gpt-4` does not exist or you do not have access to it.',
    },
    {
      provider: 'anthropic' as const,
      modelId: 'claude-sonnet-4-5',
      status: 404,
      code: 'not_found_error',
      message: 'model: claude-sonnet-4-5',
    },
    {
      provider: 'deepseek' as const,
      modelId: 'deepseek-chat',
      status: 400,
      code: 'invalid_request_error',
      message: 'Model Not Exist',
    },
    {
      provider: 'openai-compatible' as const,
      modelId: 'local-model',
      status: 404,
      code: 'model_not_found',
      message: 'model "local-model" not found',
    },
  ])('$provider names $modelId and what to do', async ({ provider, modelId, status, ...error }) => {
    const fake = new KeyRejectingProviderFake(provider, status, error);

    expectNamed(
      await readFailure(fake.streamAgentTurn(turnRequest(modelId))),
      modelId,
      error.message
    );
  });

  it('gemini names the model and what to do', async () => {
    const client = new GoogleGenAI({
      apiKey: 'fake-key',
      apiVersion: GEMINI_API_VERSION,
      httpOptions: {
        baseUrl: 'https://gemini.invalid',
        fetch: new FakeGeminiHttp('unknown-model').fetch,
        retryOptions: { attempts: 1 },
      },
    });

    expectNamed(
      await readFailure(streamGeminiAgentTurn(turnRequest('gemini-2.0-flash'), client)),
      'gemini-2.0-flash',
      'is not found for API version'
    );
  });

  it('an image model is named too', async () => {
    const client = new OpenAI({
      apiKey: 'fake-key',
      baseURL: 'https://provider.invalid/v1',
      maxRetries: 0,
      fetch: () =>
        Promise.resolve(
          Response.json(
            { error: { message: 'The model does not exist.', code: 'model_not_found' } },
            { status: 404 }
          )
        ),
    });

    const failure = await generateOpenAIImage(client, {
      userId: 'user-retired-model',
      prompt: 'a cat',
      modelName: 'dall-e-3',
    }).then(
      () => 'the request did not fail',
      (error: Error) => error.message
    );

    expectNamed(failure, 'dall-e-3', 'The model does not exist.');
  });
});

describe('asModelNotOffered', () => {
  const vendorError = (status: number, message: string) =>
    Object.assign(new Error(message), { status });

  it.each([
    { status: 400, message: 'This model does not support image input.' },
    { status: 400, message: 'max_tokens is too large for this model' },
    { status: 404, message: 'Previous response with id resp_1 not found.' },
    { status: 429, message: 'Model Not Exist' },
    { status: 500, message: 'models/gemini-x is not found' },
  ])('leaves HTTP $status "$message" as it is', ({ status, message }) => {
    const error = vendorError(status, message);

    expect(asModelNotOffered('some-model', error)).toBeUndefined();
    expect(describeProviderFailure('some-model', error, 'fallback')).toBe(message);
  });

  it('uses the fallback text for a thrown value that is not an error', () => {
    expect(describeProviderFailure('some-model', 'boom', 'Request failed')).toBe('Request failed');
  });

  it('passes a stream through, and re-raises its unknown model with the cause', async () => {
    const cause = vendorError(400, 'Model Not Exist');
    async function* failingAfterOne() {
      yield await Promise.resolve('first');
      throw cause;
    }
    const received: string[] = [];
    let thrown: unknown;

    try {
      for await (const item of explainUnknownModel('deepseek-chat', failingAfterOne())) {
        received.push(item);
      }
    } catch (error) {
      thrown = error;
    }

    expect(received).toEqual(['first']);
    expect(thrown).toBeInstanceOf(ModelNotOfferedError);
    expect((thrown as ModelNotOfferedError).cause).toBe(cause);
  });
});
