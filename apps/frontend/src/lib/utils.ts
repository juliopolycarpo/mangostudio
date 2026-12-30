import { ERROR_CODES, normalizeApiErrorBody } from '@mangostudio/shared/errors';
import { type ClassValue, clsx } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

/**
 * Neutral, non-localized message used when a failed request carries no server
 * text. Render layers swap absent server messages for a localized label via
 * `resolveApiErrorMessage`. Duplicates `en.errors.unknown` on purpose (importing
 * `en` here would violate the frontend i18n import guard); a unit test pins
 * the two strings together.
 */
export const DEFAULT_API_ERROR_FALLBACK = 'An unknown error occurred';

/**
 * `tailwind-merge` only knows Tailwind's own scales. The design system names its
 * type sizes and elevations differently (`text-title`, `shadow-popover`), and an
 * unknown name is read as a colour — so `cn('text-title', 'text-danger')` would
 * drop the size, and `cn('text-sm', 'text-title')` would keep both and leave the
 * stylesheet order to pick the winner.
 */
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ['micro', 'title', 'headline'],
      shadow: ['popover', 'dialog'],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Error thrown by data-layer modules for failed API requests. `serverMessage`
 * is null when the server sent no usable error text.
 *
 * The body may arrive as the legacy `ApiErrorResponse` or as RFC 9457 problem
 * details, depending on what the request accepted and what the endpoint can
 * re-render. Nothing above this class is allowed to care: `normalizeApiErrorBody`
 * reads both, and for a negotiated body `serverMessage` is the problem's
 * `detail` — which is the same string the legacy `error` field would have
 * carried, so no rendered message changes.
 */
export class ApiError extends Error {
  readonly serverMessage: string | null;
  readonly code: string | null;
  readonly details: Readonly<Record<string, string>> | null;

  /**
   * Seconds the hub said to wait before asking again, from
   * `details.retryAfterSeconds` (the hub mirrors its `Retry-After` header there
   * so the value survives Eden's body-only error channel). Null when absent or
   * not a positive number.
   */
  get retryAfterSeconds(): number | null {
    const seconds = Number(this.details?.retryAfterSeconds);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  }

  constructor(value: unknown) {
    const normalized = normalizeApiErrorBody(value);
    super(normalized.message ?? DEFAULT_API_ERROR_FALLBACK);
    this.name = 'ApiError';
    this.serverMessage = normalized.message;
    this.code = normalized.code;
    this.details = normalized.details;
  }
}

interface ApiResult {
  readonly data: unknown;
  readonly error: { readonly value: unknown } | null;
}

/**
 * Awaits an Eden call and returns its success body, throwing `ApiError` for any
 * failed status. The body type is inferred from the route. A caller that answers
 * one status itself reads `error` directly, where Eden types it per status.
 *
 * @example const todos = await unwrapApi(client.api.chats({ id }).todos.get());
 */
export async function unwrapApi<Result extends ApiResult>(
  request: Promise<Result>
): Promise<Extract<Result, { readonly error: null }>['data']> {
  const { data, error } = await request;
  if (error) throw new ApiError(error.value);
  return data;
}

/**
 * Picks the user-facing message for a failed request: the API's own error text
 * when the server sent one, otherwise the caller's localized label.
 *
 * For a Git command that failed, the API's text is only "Commit failed.", so the
 * label comes first and what Git or its hook printed goes on the lines below it.
 */
export function resolveApiErrorMessage(error: unknown, localizedFallback: string): string {
  if (!(error instanceof ApiError)) return localizedFallback;
  if (error.code === ERROR_CODES.GIT_COMMAND_FAILED && error.details?.stderr) {
    return `${localizedFallback}\n${error.details.stderr}`;
  }
  return error.serverMessage ?? localizedFallback;
}
