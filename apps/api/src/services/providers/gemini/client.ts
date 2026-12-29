/**
 * Gemini SDK client factory.
 * Creates a GoogleGenAI instance from an API key.
 */

import { GoogleGenAI } from '@google/genai/web';

import { createClientCache } from '../core/client-cache';

const clientCache = createClientCache<GoogleGenAI>('gemini');

/**
 * `@google/genai` 3.0 defaults the Gemini Developer API to `v1`, which lacks the
 * `*-latest` model aliases and the Interactions endpoint this provider relies on.
 * Pin `v1beta`, the 2.x default, so the wire contract does not move with the SDK.
 */
export const GEMINI_API_VERSION = 'v1beta';

/** Creates or reuses an API-key client. Example: createGeminiClient(resolvedApiKey). */
export function createGeminiClient(apiKey: string): GoogleGenAI {
  return clientCache.getOrCreate(
    apiKey,
    () => new GoogleGenAI({ apiKey, apiVersion: GEMINI_API_VERSION })
  );
}

/** Drops cached clients after credentials change. Example: resetGeminiClientCache(). */
export function resetGeminiClientCache(): void {
  clientCache.clear();
}
