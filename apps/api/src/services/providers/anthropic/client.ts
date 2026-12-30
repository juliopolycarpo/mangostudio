import Anthropic from '@anthropic-ai/sdk';

import { createClientCache } from '../core/client-cache';

const clientCache = createClientCache<Anthropic>('anthropic');

export function createAnthropicClient(apiKey: string): Anthropic {
  return clientCache.getOrCreate(apiKey, () => new Anthropic({ apiKey }));
}
