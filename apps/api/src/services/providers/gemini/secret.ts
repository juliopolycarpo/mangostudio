/**
 * Gemini API key validation and resolution, on top of the shared provider secret service.
 * Connector CRUD lives in modules/connectors.
 */

import { withAbortTimeout } from '../core/probe-timeout';
import { keyCheckReasonOf, ProviderKeyCheckError } from '../core/provider-key-check';
import { recordProviderProbeTimeout } from '../core/provider-observability';
import { createProviderSecretService, ProviderApiKeyMissingError } from '../core/secret-service';
import { GEMINI_API_VERSION } from './client';

const GEMINI_VALIDATION_URL = `https://generativelanguage.googleapis.com/${GEMINI_API_VERSION}/models/gemini-2.5-flash`;

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Error thrown when no active Gemini API key can be resolved. */
export class GeminiApiKeyMissingError extends ProviderApiKeyMissingError {
  constructor() {
    super('gemini');
    this.message = 'No Gemini API key is configured or enabled. Check your Connectors in Settings.';
    this.name = 'GeminiApiKeyMissingError';
  }
}

/** Checks a candidate key against the Gemini API, bounded by the provider probe timeout. */
export async function validateGeminiApiKey(
  apiKey: string,
  fetchImpl: FetchLike = fetch
): Promise<void> {
  let response: Response;
  try {
    response = await withAbortTimeout(
      (signal) =>
        fetchImpl(GEMINI_VALIDATION_URL, {
          method: 'GET',
          headers: { 'x-goog-api-key': apiKey },
          signal,
        }),
      'Gemini API validation timed out.',
      undefined,
      () =>
        recordProviderProbeTimeout({
          provider: 'gemini',
          operation: 'healthcheck',
          message: 'Gemini API validation timed out.',
        })
    );
  } catch (error) {
    throw new ProviderKeyCheckError('gemini', 'provider-unavailable', undefined, { cause: error });
  }

  if (response.ok) return;
  // Gemini answers 400, not 401, to a key that is not one.
  const reason = response.status === 400 ? 'key-rejected' : keyCheckReasonOf(response.status);
  throw new ProviderKeyCheckError('gemini', reason, response.status);
}

const geminiSecretService = createProviderSecretService({
  provider: 'gemini',
  tomlSection: 'gemini_api_keys',
  envVarPrefix: 'GEMINI_API_KEY',
});

export const syncGeminiConfigFileConnectors = geminiSecretService.syncConfigFileConnectors;
export const listUsableGeminiConnectors = geminiSecretService.listUsableConnectors;

export async function getResolvedGeminiApiKey(
  userId: string,
  requestedModel?: string
): Promise<string> {
  try {
    return await geminiSecretService.resolveApiKey(userId, requestedModel);
  } catch (error) {
    if (error instanceof ProviderApiKeyMissingError) throw new GeminiApiKeyMissingError();
    throw error;
  }
}
