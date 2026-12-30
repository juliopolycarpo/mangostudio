/**
 * Thinking, effort and `max_tokens` for Anthropic Messages requests.
 *
 * Single source of truth for which thinking form a Claude model takes, shared by
 * the agentic tool loop and the plain text paths. Claude 4.7 and later answer
 * `enabled` with a 400, and Claude 4.5 and earlier answer `adaptive` with one:
 * https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration
 */

import type Anthropic from '@anthropic-ai/sdk';
import type { ReasoningEffort } from '@mangostudio/shared/types';

/** The fields of a Messages request that bound and steer its output. */
export interface AnthropicOutputParams {
  max_tokens: number;
  thinking?: Anthropic.ThinkingConfigParam;
  output_config?: Anthropic.OutputConfig;
}

type AnthropicThinkingSupport =
  /** Takes only a fixed token budget. */
  | { readonly form: 'budget' }
  | {
      readonly form: 'adaptive';
      /** Thinks even when the request has no `thinking` field. */
      readonly thinksByDefault: boolean;
      readonly supportsXhighEffort: boolean;
    };

/** Claude 3.x, and Claude 4 up to 4.5: `claude-opus-4-20250514`, `claude-haiku-4-5`. */
const BUDGET_ONLY_MODEL = /^claude-(?:3-|(?:opus|sonnet|haiku)-4(?:-[0-5])?(?:-\d{6,8}|-latest)?$)/;
/** Claude 4.x, which here means 4.6 and later: the budget-only names are matched first. */
const ADAPTIVE_CLAUDE_4_MODEL = /^claude-[a-z]+-4-/;
const CLAUDE_4_6_MODEL = /^claude-[a-z]+-4-6(?!\d)/;

/**
 * The models that think unless told not to, and the value that turns it off.
 * Every other model that thinks by default answers both values with a 400:
 * https://platform.claude.com/docs/en/build-with-claude/thinking/turn-off
 */
const THINKING_OFF_BY_MODEL: ReadonlyMap<string, 'disabled' | 'between_tools'> = new Map([
  ['claude-opus-5', 'disabled'],
  ['claude-sonnet-5', 'disabled'],
  ['claude-haiku-5-5', 'disabled'],
  ['claude-sonnet-5-5', 'between_tools'],
]);

const DEFAULT_BUDGET_TOKENS = 2048;
/** Smallest thinking budget the API accepts. */
const MIN_BUDGET_TOKENS = 1024;

const DEFAULT_MAX_TOKENS = 8192;
const DEFAULT_MAX_TOKENS_WITH_BUDGET = 16_000;
/**
 * Adaptive thinking has no budget of its own and counts toward `max_tokens`, so
 * the limit has to hold both the thinking and the reply.
 */
const DEFAULT_MAX_TOKENS_WITH_ADAPTIVE = 64_000;
/** The SDK refuses more than 21,333 without streaming. */
const DEFAULT_MAX_TOKENS_WITH_ADAPTIVE_UNSTREAMED = 16_000;

const BUDGET_TOKENS_BY_EFFORT: Record<ReasoningEffort, number> = {
  low: 1024,
  medium: 2048,
  high: 8192,
  xhigh: 8192,
  max: 8192,
};

/**
 * Only the older models are listed: an unknown name is most likely a newer
 * Claude, and every one since 4.7 takes adaptive thinking alone.
 */
function getAnthropicThinkingSupport(model: string): AnthropicThinkingSupport {
  const id = model.toLowerCase();
  if (BUDGET_ONLY_MODEL.test(id)) return { form: 'budget' };
  return {
    form: 'adaptive',
    thinksByDefault: !ADAPTIVE_CLAUDE_4_MODEL.test(id),
    supportsXhighEffort: !CLAUDE_4_6_MODEL.test(id),
  };
}

/**
 * Builds the output fields of a streamed request in the form `model` accepts.
 *
 * With thinking off, a model that cannot stop thinking gets the lowest effort.
 */
// Usage: const params = buildAnthropicOutputParams({ model: 'claude-opus-5-6', thinkingEnabled: true, effort: 'high' });
export function buildAnthropicOutputParams(input: {
  readonly model: string;
  readonly thinkingEnabled: boolean;
  readonly effort: ReasoningEffort;
  /** The user's output limit; a default with room for thinking applies when omitted. */
  readonly maxOutputTokens?: number;
}): AnthropicOutputParams {
  const { model, thinkingEnabled, effort, maxOutputTokens } = input;
  const support = getAnthropicThinkingSupport(model);

  if (support.form === 'budget') {
    const thinking = thinkingEnabled ? buildThinkingBudget(effort, maxOutputTokens) : undefined;
    return {
      max_tokens:
        maxOutputTokens ?? (thinking ? DEFAULT_MAX_TOKENS_WITH_BUDGET : DEFAULT_MAX_TOKENS),
      ...(thinking ? { thinking } : {}),
    };
  }

  if (thinkingEnabled) {
    return {
      max_tokens: maxOutputTokens ?? DEFAULT_MAX_TOKENS_WITH_ADAPTIVE,
      // Claude 4.7 and later leave the thinking text empty unless asked for it.
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: {
        effort: effort === 'xhigh' && !support.supportsXhighEffort ? 'high' : effort,
      },
    };
  }

  const thinkingOff = THINKING_OFF_BY_MODEL.get(model.toLowerCase());
  if (support.thinksByDefault && !thinkingOff) {
    return {
      max_tokens: maxOutputTokens ?? DEFAULT_MAX_TOKENS_WITH_ADAPTIVE,
      output_config: { effort: 'low' },
    };
  }
  return {
    max_tokens: maxOutputTokens ?? DEFAULT_MAX_TOKENS,
    ...(thinkingOff ? { thinking: { type: thinkingOff } } : {}),
  };
}

/** `max_tokens` for a request that is not streamed and does not ask for thinking. */
export function resolveUnstreamedMaxTokens(model: string): number {
  const support = getAnthropicThinkingSupport(model);
  return support.form === 'adaptive' && support.thinksByDefault
    ? DEFAULT_MAX_TOKENS_WITH_ADAPTIVE_UNSTREAMED
    : DEFAULT_MAX_TOKENS;
}

/**
 * `max_tokens` counts thinking too and must exceed the budget, so under a user
 * limit thinking takes at most half of it, and is left out when that half is
 * below the smallest budget the API accepts.
 */
function buildThinkingBudget(
  effort: ReasoningEffort,
  maxOutputTokens = Number.POSITIVE_INFINITY
): Anthropic.ThinkingConfigEnabled | undefined {
  const budgetTokens = Math.min(
    BUDGET_TOKENS_BY_EFFORT[effort] ?? DEFAULT_BUDGET_TOKENS,
    Math.floor(maxOutputTokens / 2)
  );
  if (budgetTokens < MIN_BUDGET_TOKENS) return undefined;
  return { type: 'enabled', budget_tokens: budgetTokens };
}
