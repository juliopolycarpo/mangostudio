/**
 * Gemini API key validation and resolution, on top of the shared provider secret service.
 * Connector CRUD lives in modules/connectors.
 */

import { withAbortTimeout } from '../core/probe-timeout';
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

/** Error thrown when Gemini rejects a candidate API key. */
export class InvalidGeminiApiKeyError extends Error {
  constructor(message = 'Gemini rejected the API key. Verify that it is valid and enabled.') {
    super(message);
    this.name = 'InvalidGeminiApiKeyError';
  }
}

/** Error thrown when Gemini cannot be reached for validation. */
export class GeminiValidationUnavailableError extends Error {
  constructor(message = 'Unable to validate the Gemini API key right now. Try again.') {
    super(message);
    this.name = 'GeminiValidationUnavailableError';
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
    throw new GeminiValidationUnavailableError(error instanceof Error ? error.message : undefined);
  }

  if (response.ok) return;
  if ([400, 401, 403].includes(response.status)) throw new InvalidGeminiApiKeyError();
  throw new GeminiValidationUnavailableError();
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
