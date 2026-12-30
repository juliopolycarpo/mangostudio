import { describe, expect, it } from 'bun:test';

import { getGeminiFamily, isImageModelId, isReasoningModel } from '../../src/utils/model-detection';

describe('isImageModelId', () => {
  it.each([
    'dall-e-2',
    'dall-e-3',
    'chatgpt-image-latest',
    'gpt-image-1',
    'gpt-image-2',
    'gpt-image-2-hd',
    'imagen-4.0-generate-001',
    'gemini-2.5-flash-image',
    'gemini-2.0-flash-image-generation',
    'gemini-3-pro-image',
    'gemini-nano-banana-2.1',
    'gemini-nano-banana-3',
    'stable-diffusion-xl-1024-v1-0',
    'sdxl-turbo',
  ])('recognises %s as an image model', (modelId) => {
    expect(isImageModelId(modelId)).toBe(true);
  });

  it.each([
    'gpt-4o',
    'gpt-4o-mini',
    'claude-3-opus',
    'gemini-2.0-flash',
    'text-embedding-ada-002',
    'whisper-1',
  ])('rejects %s as a non-image model', (modelId) => {
    expect(isImageModelId(modelId)).toBe(false);
  });

  it('is case-insensitive', () => {
    expect(isImageModelId('DALL-E-3')).toBe(true);
    expect(isImageModelId('GPT-IMAGE-1')).toBe(true);
  });
});

describe('getGeminiFamily', () => {
  it.each([
    ['gemini-2.5-pro', 'gemini-2.5'],
    ['gemini-2.5-flash-lite', 'gemini-2.5'],
    ['gemini-3-pro-preview', 'gemini-3'],
    ['gemini-3.1-pro-preview', 'gemini-3'],
    ['gemini-4-neon', 'gemini-3'],
    ['gemini-10-ultra', 'gemini-3'],
    ['gemini-helium', 'gemini-3'],
    ['gemini-robotics-er-2-preview', 'gemini-3'],
    ['gemini-2.0-flash', 'gemini-legacy'],
    ['gemini-1.5-pro', 'gemini-legacy'],
    ['gemini-3.8-flash-tts', 'gemini-legacy'],
    ['gemini-embedding-001', 'gemini-legacy'],
    ['some-unknown-model', 'gemini-legacy'],
  ] as const)('puts %s in %s', (modelId, family) => {
    expect(getGeminiFamily(modelId)).toBe(family);
  });
});

describe('isReasoningModel', () => {
  it.each([
    'o1-preview',
    'o3-mini',
    'o4',
    'gpt-5-turbo',
    'gpt-5',
    'gpt-5.5',
    'gpt-5.6-luna',
    'gpt-5.6-terra',
    'gpt-5.6-sol',
    'gpt-6-luna',
    'gpt-6-sol',
    'gpt-6-astra',
    'gpt-10',
    'claude-3-5-sonnet-20241022',
    'claude-sonnet-4-202505',
    'claude-opus-4-20250514',
    'claude-sonnet-5-5',
    'claude-opus-5-5',
    'claude-fable-5-1',
    'claude-mythos-5-2',
    'claude-haiku-4-5-20251001',
    'claude-3-7-sonnet-20250219',
    'gpt-oss-120b',
    'codex-mini-latest',
    'gemini-2.5-flash',
    'gemini-3.0-pro',
    'gemini-3-flash-preview',
    'gemini-3.8-flash',
    'gemini-4-carbon',
    'gemini-helium',
    'gemini-flash-latest',
    'deepseek-flash',
    'deepseek-v4',
    'deepseek-r1',
    'deepseek-reasoner',
  ])('recognises %s as a reasoning model', (modelId) => {
    expect(isReasoningModel(modelId)).toBe(true);
  });

  it.each([
    'gpt-4o',
    'gpt-4o-mini',
    'gpt-4.1',
    'gpt-image-2',
    'claude-3-opus',
    'claude-3-haiku-20240307',
    'gemini-2.0-flash',
    'deepseek-v3',
    'text-embedding-ada-002',
  ])('rejects %s as a non-reasoning model', (modelId) => {
    expect(isReasoningModel(modelId)).toBe(false);
  });

  it('is case-insensitive', () => {
    expect(isReasoningModel('O1-PREVIEW')).toBe(true);
    expect(isReasoningModel('GPT-5-TURBO')).toBe(true);
    expect(isReasoningModel('DEEPSEEK-R1')).toBe(true);
  });
});
