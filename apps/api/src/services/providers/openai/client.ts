/**
 * OpenAI SDK client factory and auth context types.
 */

import OpenAI from 'openai';

import { getOrCreateCachedClient } from '../core/client-cache';
import { PROVIDER_PROBE_TIMEOUT_MS, withAbortTimeout } from '../core/probe-timeout';
import {
  recordProviderCacheHit,
  recordProviderCacheMiss,
  recordProviderProbeTimeout,
} from '../core/provider-observability';

const BASE_URL = 'https://api.openai.com/v1';
const clientCache = new Map<string, OpenAI>();

interface OpenAIClientOptions {
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
}

function createCacheKey(ctx: OpenAIAuthContext, options?: OpenAIClientOptions): string {
  return [
    ctx.apiKey,
    ctx.organizationId ?? '',
    ctx.projectId ?? '',
    String(options?.timeoutMs ?? ''),
    String(options?.maxRetries ?? ''),
  ].join('\u0000');
}

/** All credentials needed to authenticate with the OpenAI API. */
export interface OpenAIAuthContext {
  apiKey: string;
  organizationId?: string | null;
  projectId?: string | null;
}

/**
 * Creates an OpenAI SDK client from a full auth context.
 * Passes organization and project so that project-scoped keys work correctly.
 */
export function createOpenAIClient(
  ctx: OpenAIAuthContext,
  options: OpenAIClientOptions = {}
): OpenAI {
  return getOrCreateCachedClient(
    clientCache,
    createCacheKey(ctx, options),
    () =>
      new OpenAI({
        apiKey: ctx.apiKey,
        baseURL: BASE_URL,
        ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}),
        ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
        ...(ctx.organizationId ? { organization: ctx.organizationId } : {}),
        ...(ctx.projectId ? { project: ctx.projectId } : {}),
      }),
    {
      onHit: () => recordProviderCacheHit('openai', 'sdk-client'),
      onMiss: () => recordProviderCacheMiss('openai', 'sdk-client'),
    }
  );
}

/**
 * Validates an OpenAI auth context by listing models through the SDK.
 * Uses the exact same client construction as runtime so that project/org
 * scoping cannot diverge between validation and generation. Rejects with the
 * SDK's own error, whose `status` says why.
 */
export async function validateOpenAIAuthContext(ctx: OpenAIAuthContext): Promise<void> {
  const client = createOpenAIClient(ctx, {
    timeoutMs: PROVIDER_PROBE_TIMEOUT_MS,
    maxRetries: 0,
  });
  await withAbortTimeout(
    (signal) => client.models.list({ signal }),
    'OpenAI API validation timed out.',
    PROVIDER_PROBE_TIMEOUT_MS,
    () =>
      recordProviderProbeTimeout({
        provider: 'openai',
        operation: 'healthcheck',
        message: 'OpenAI API validation timed out.',
      })
  );
}
