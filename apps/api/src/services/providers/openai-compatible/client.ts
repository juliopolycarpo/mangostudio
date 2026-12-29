/**
 * OpenAI-compatible SDK client factory.
 * Creates an OpenAI client pointed at a custom base URL.
 */

import OpenAI from 'openai';

import { createClientCache } from '../core/client-cache';

const clientCache = createClientCache<OpenAI>('openai-compatible');

interface CompatibleClientOptions {
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
}

function createCacheKey(
  apiKey: string,
  baseUrl: string,
  options?: CompatibleClientOptions
): string {
  return [
    baseUrl,
    apiKey,
    String(options?.timeoutMs ?? ''),
    String(options?.maxRetries ?? ''),
  ].join('\u0000');
}

export function createCompatibleClient(
  apiKey: string,
  baseUrl: string,
  options: CompatibleClientOptions = {}
): OpenAI {
  return clientCache.getOrCreate(
    createCacheKey(apiKey, baseUrl, options),
    () =>
      new OpenAI({
        apiKey,
        baseURL: baseUrl,
        ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}),
        ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
      })
  );
}
