/**
 * Centralized image-model detection.
 *
 * Instead of scattering `startsWith('dall-e')` checks across providers,
 * all known image-model naming patterns live here. To support a new family
 * of image models, add a single RegExp entry to IMAGE_MODEL_PATTERNS.
 */

const IMAGE_MODEL_PATTERNS: RegExp[] = [
  /^dall-e/, // OpenAI DALL-E 2 / 3
  /^gpt-image/, // OpenAI GPT-Image-1+
  /^chatgpt-image/, // OpenAI ChatGPT image aliases
  /imagen-/, // Google Imagen family
  /^gemini-nano-banana/, // Google Nano Banana 2.1 / 3
  /-image/, // Generic convention (e.g. gemini-2.5-flash-image, gemini-2.0-flash-image-*)
  /^stable-diffusion/, // Stability AI (common in compatible providers)
  /^sdxl/, // SDXL variants
];

/** Returns true when `modelId` matches any known image-generation model pattern. */
export function isImageModelId(modelId: string): boolean {
  const id = modelId.toLowerCase();
  return IMAGE_MODEL_PATTERNS.some((pattern) => pattern.test(id));
}

/**
 * How a Gemini model is told to think: `gemini-2.5` takes a token budget,
 * `gemini-3` (Gemini 3 and every later model) takes a level, and
 * `gemini-legacy` does not think or is not a Gemini model.
 */
export type GeminiFamily = 'gemini-2.5' | 'gemini-3' | 'gemini-legacy';

/** Speech and live models: Google lists thinking as not supported, or serves them elsewhere. */
const GEMINI_WITHOUT_THINKING_CONTROL = /-(?:tts|live|transcribe|native-audio)(?:-|$)/;

/** Names without a version number that Google documents with thinking levels. */
const UNNUMBERED_GEMINI_WITH_LEVELS =
  /^gemini-(?:helium|nano-banana|robotics-er-2|(?:pro|flash|flash-lite)-latest)/;

/**
 * The family of a Gemini model id. The one place that reads the version: the
 * catalog and the request builder must agree on which models think.
 *
 * @example
 * getGeminiFamily('gemini-3-flash-preview'); // 'gemini-3'
 * getGeminiFamily('gemini-helium'); // 'gemini-3'
 */
export function getGeminiFamily(modelId: string): GeminiFamily {
  const id = modelId.toLowerCase();
  if (GEMINI_WITHOUT_THINKING_CONTROL.test(id)) return 'gemini-legacy';
  if (UNNUMBERED_GEMINI_WITH_LEVELS.test(id)) return 'gemini-3';
  const version = /^gemini-(\d+)(?:\.(\d+))?(?:-|$)/.exec(id);
  if (!version) return 'gemini-legacy';
  const major = Number(version[1]);
  if (major >= 3) return 'gemini-3';
  return major === 2 && Number(version[2] ?? 0) >= 5 ? 'gemini-2.5' : 'gemini-legacy';
}

/**
 * Reasoning-capable model families. Gemini has its own rule, {@link getGeminiFamily}.
 * Covers: o1/o3/o4-series, gpt-5+, Claude 3.5 Sonnet+, DeepSeek Flash/V4/R1/Reasoner.
 * Version-gated families match the major version and up, so a new major release
 * (`gpt-6-*`, `claude-opus-5-*`) keeps its effort control without a code change.
 */
const REASONING_MODEL_PATTERNS: RegExp[] = [
  /^o[1-9]/, // OpenAI o-series
  /^gpt-(?:[5-9]|\d{2,})/, // OpenAI GPT-5 family and later
  /^gpt-oss/, // OpenAI open-weight reasoning models
  /^codex-/, // OpenAI Codex models (codex-mini-latest, ...)
  /^claude-3-[57]-sonnet/, // Anthropic Claude 3.5 / 3.7 Sonnet (extended thinking)
  /^claude-(?:sonnet|opus|haiku|fable|mythos)-(?:[4-9]|\d{2,})/, // Anthropic named families 4+
  /^deepseek-(?:flash|v4)/, // DeepSeek's unversioned Flash name and V4 models
  /^deepseek-r1/, // DeepSeek R1
  /^deepseek-reasoner/, // DeepSeek Reasoner
];

/** Returns true when `modelId` matches a known reasoning-capable model family. */
export function isReasoningModel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  return (
    getGeminiFamily(id) !== 'gemini-legacy' ||
    REASONING_MODEL_PATTERNS.some((pattern) => pattern.test(id))
  );
}
