import type { PromptCachePreference } from '@mangostudio/shared/provider-settings';

/** The first GPT version that takes `prompt_cache_options`. Older models always cache. */
const FIRST_MAJOR = 5;
const FIRST_MINOR = 6;

/**
 * The request fields that carry the cache preference to OpenAI. The vendor
 * caches unless told otherwise, and has no "off": explicit mode without a
 * breakpoint is its documented way to neither read nor write the cache.
 *
 * @example
 * openAIPromptCacheParams('gpt-5.6', 'off'); // { prompt_cache_options: { mode: 'explicit' } }
 */
export function openAIPromptCacheParams(
  modelName: string,
  preference: PromptCachePreference | undefined
): { prompt_cache_options?: { mode: 'explicit' } } {
  if (preference !== 'off') return {};
  const version = /^gpt-(\d+)(?:\.(\d+))?/.exec(modelName);
  if (!version) return {};
  const major = Number(version[1]);
  const minor = Number(version[2] ?? 0);
  const supported = major > FIRST_MAJOR || (major === FIRST_MAJOR && minor >= FIRST_MINOR);
  return supported ? { prompt_cache_options: { mode: 'explicit' } } : {};
}
