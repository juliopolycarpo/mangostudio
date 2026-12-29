/**
 * Provider-specific API key validation.
 */

import type { ProviderType } from '@mangostudio/shared/types';

import {
  UnsafeBaseUrlError,
  validateBaseUrl,
} from '../../../services/providers/core/base-url-policy';
import {
  asProviderKeyCheckError,
  ProviderKeyCheckError,
} from '../../../services/providers/core/provider-key-check';
import { healthcheckProviderConnection } from '../../../services/providers/core/provider-readiness';
import { ChatGptOAuthError, ChatGptReauthRequiredError } from './chatgpt/oauth-client';

export { ProviderKeyCheckError, UnsafeBaseUrlError };

/** Errors that already say what is wrong, and answer for themselves. */
const SELF_DESCRIBING_ERRORS = [UnsafeBaseUrlError, ChatGptOAuthError, ChatGptReauthRequiredError];

/**
 * Validates an API key for the given provider. A key the provider does not
 * accept, or cannot be asked about, rejects with {@link ProviderKeyCheckError}.
 */
export async function validateProviderKey(
  provider: ProviderType,
  apiKey: string,
  options?: { baseUrl?: string; organizationId?: string; projectId?: string }
): Promise<void> {
  if (provider === 'openai-compatible' && !options?.baseUrl) {
    throw new Error('baseUrl is required for openai-compatible connectors.');
  }

  if (provider === 'deepseek' && options?.baseUrl) {
    await validateBaseUrl(options.baseUrl);
  }

  try {
    await healthcheckProviderConnection(provider, {
      apiKey,
      baseUrl: options?.baseUrl,
      organizationId: options?.organizationId,
      projectId: options?.projectId,
    });
  } catch (error) {
    if (SELF_DESCRIBING_ERRORS.some((kind) => error instanceof kind)) throw error;
    throw asProviderKeyCheckError(provider, error);
  }
}
