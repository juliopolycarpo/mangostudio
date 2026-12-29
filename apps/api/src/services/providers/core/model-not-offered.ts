/**
 * One text for "the provider does not serve this model".
 *
 * Vendors retire models, and a chat keeps the one it was started with. Their own
 * answers ("model: claude-x", "Model Not Exist") do not say what to do next.
 */

import { droppedSocketText } from '../../../lib/dropped-connection';

/** The error a turn on a retired or unknown model ends with. */
export class ModelNotOfferedError extends Error {
  constructor(
    readonly modelId: string,
    options: ErrorOptions & { readonly cause: Error }
  ) {
    super(
      `The model "${modelId}" is not available: the provider has retired it, or this connector has no access to it. Choose another model. The provider answered: ${options.cause.message}`,
      options
    );
    this.name = 'ModelNotOfferedError';
  }
}

/**
 * How vendors word it when no machine-readable reason comes along: DeepSeek
 * "Model Not Exist", ChatGPT "The 'x' model is not supported when using Codex
 * with a ChatGPT account.", Gemini "models/x is not found for API version".
 */
const UNKNOWN_MODEL_TEXT =
  /\bmodel\b[^.]{0,40}\b(?:not exist|not supported when using)|\bmodels\/\S{1,100} is not found/i;

function readVendorCode(error: unknown): unknown {
  return (error as { code?: unknown }).code;
}

/**
 * Returns the shared error when `error` is a provider that does not know
 * `modelId`, and `undefined` for anything else.
 * // Usage: const unknown = asModelNotOffered(req.modelName, err); if (unknown) throw unknown;
 */
export function asModelNotOffered(
  modelId: string,
  error: unknown
): ModelNotOfferedError | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error instanceof ModelNotOfferedError) return error;
  // The SDK errors carry the HTTP status; a refusal of the request itself is a 400 or 404.
  const status = (error as { status?: unknown }).status;
  if (status !== 400 && status !== 404) return undefined;
  const isUnknownModel =
    readVendorCode(error) === 'model_not_found' ||
    // Anthropic: a `not_found_error` whose message is only the model it looked for.
    (status === 404 && error.message.includes(`model: ${modelId}`)) ||
    UNKNOWN_MODEL_TEXT.test(error.message);
  return isUnknownModel ? new ModelNotOfferedError(modelId, { cause: error }) : undefined;
}

/**
 * The text of a failed request on `modelId`, for a `turn_error` event.
 * // Usage: yield { type: 'turn_error', error: describeProviderFailure(req.modelName, err, 'Request failed') };
 */
export function describeProviderFailure(modelId: string, error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  // The event carries text only, so a dropped socket is named before its cause is lost.
  return droppedSocketText(error) ?? (asModelNotOffered(modelId, error) ?? error).message;
}

/**
 * Re-raises an answer that `modelId` is unknown as {@link ModelNotOfferedError}
 * and lets every other failure through untouched.
 * // Usage: yield* explainUnknownModel(req.modelName, streamResponses(client, req, policy));
 */
export async function* explainUnknownModel<T>(
  modelId: string,
  source: AsyncIterable<T>
): AsyncGenerator<T> {
  try {
    yield* source;
  } catch (error) {
    throw asModelNotOffered(modelId, error) ?? error;
  }
}
