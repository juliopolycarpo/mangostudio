import type {
  FixedRuleFileKind,
  PromptInjectionRole,
  PromptSendFrequency,
  PromptSettings,
  RuleFileSetting,
} from '@mangostudio/shared/prompt-rules';

import { loadFixedRuleFileContent, loadRuleFileContent } from './rule-file-resolver';

interface AppliedRuleFile {
  label: string;
  path: string;
  role: PromptInjectionRole;
}

export interface PromptCompositionResult {
  effectiveSystemPrompt: string;
  effectivePrompt: string;
  appliedRuleFiles: AppliedRuleFile[];
}

function ruleApplies(sendFrequency: PromptSendFrequency, isFirstTurn: boolean): boolean {
  if (sendFrequency === 'every-turn') return true;
  return isFirstTurn;
}

function buildRuleDelimiter(label: string, path: string, open: boolean): string {
  const tag = open ? 'mangostudio-rule-file' : '/mangostudio-rule-file';
  return `<${tag} label="${label}" path="${path}">`;
}

interface ApplicableRule {
  label: string;
  /** What the prompt and `appliedRuleFiles` show: the path as the user's setting names it. */
  path: string;
  injectionRole: PromptInjectionRole;
  sendFrequency: PromptSendFrequency;
  /**
   * Set for a built-in file. Its content is read from the library registry's
   * location, never from the stored `path`, which is only a label that cannot
   * follow `CLAUDE_CONFIG_DIR`.
   */
  fixedKind?: FixedRuleFileKind;
}

function collectApplicableRules(
  settings: PromptSettings | undefined,
  isFirstTurn: boolean
): ApplicableRule[] {
  if (!settings) return [];

  const rules: ApplicableRule[] = [];
  const allRules: Array<{ rule: RuleFileSetting; fixedKind?: FixedRuleFileKind }> = [
    { rule: settings.agentsMd, fixedKind: 'agents' },
    { rule: settings.claudeMd, fixedKind: 'claude' },
    ...settings.customRules.map((rule) => ({ rule })),
  ];

  for (const { rule, fixedKind } of allRules) {
    if (!rule.enabled) continue;
    if (!ruleApplies(rule.sendFrequency, isFirstTurn)) continue;

    rules.push({
      label: rule.label,
      path: rule.path,
      injectionRole: rule.injectionRole,
      sendFrequency: rule.sendFrequency,
      ...(fixedKind && { fixedKind }),
    });
  }

  return rules;
}

function loadApplicableRuleContent(rule: ApplicableRule): string | null {
  return rule.fixedKind ? loadFixedRuleFileContent(rule.fixedKind) : loadRuleFileContent(rule.path);
}

/** The rule's tagged content, or null when its file cannot be read. */
function renderRuleBlock(rule: ApplicableRule): string | null {
  const content = loadApplicableRuleContent(rule);
  if (content === null) return null;
  return `${buildRuleDelimiter(rule.label, rule.path, true)}\n${content}\n${buildRuleDelimiter(
    rule.label,
    rule.path,
    false
  )}`;
}

function composeSystemPrompt(
  baseSystemPrompt: string,
  rules: ApplicableRule[]
): { prompt: string; applied: AppliedRuleFile[] } {
  const applied: AppliedRuleFile[] = [];

  let result = baseSystemPrompt;
  for (const rule of rules) {
    if (rule.injectionRole !== 'system') continue;

    const block = renderRuleBlock(rule);
    if (block === null) continue;

    result += `\n\n${block}`;

    applied.push({ label: rule.label, path: rule.path, role: 'system' });
  }

  return { prompt: result, applied };
}

function composeUserPrompt(
  visiblePrompt: string,
  rules: ApplicableRule[]
): { prompt: string; applied: AppliedRuleFile[] } {
  const applied: AppliedRuleFile[] = [];
  const parts: string[] = [];

  for (const rule of rules) {
    if (rule.injectionRole !== 'user') continue;

    const block = renderRuleBlock(rule);
    if (block === null) continue;

    parts.push(block);

    applied.push({ label: rule.label, path: rule.path, role: 'user' });
  }

  return { prompt: prependRuleContext(parts, visiblePrompt), applied };
}

/** Puts rule blocks ahead of a user prompt, in one wrapper; no blocks, no change. */
function prependRuleContext(blocks: readonly string[], prompt: string): string {
  if (blocks.length === 0) return prompt;
  return `<mangostudio-rule-context>\n${blocks.join('\n\n')}\n</mangostudio-rule-context>\n\n${prompt}`;
}

export function composePrompt(input: {
  settings: PromptSettings | undefined;
  baseSystemPrompt: string;
  visiblePrompt: string;
  isFirstTurn: boolean;
}): PromptCompositionResult {
  const rules = collectApplicableRules(input.settings, input.isFirstTurn);

  const systemResult = composeSystemPrompt(input.baseSystemPrompt, rules);
  const userResult = composeUserPrompt(input.visiblePrompt, rules);

  return {
    effectiveSystemPrompt: systemResult.prompt,
    effectivePrompt: userResult.prompt,
    appliedRuleFiles: [...systemResult.applied, ...userResult.applied],
  };
}

export interface TextTurnPromptRules {
  /** The base prompt plus the every-turn system rules: the same text on every turn. */
  readonly stableSystemPrompt: string | undefined;
  /**
   * System rules this turn sends and the next will not. They must stay out of
   * the continuation hash, or the second turn of every chat would lose its
   * provider cursor.
   */
  readonly firstTurnSystemRules: string | undefined;
  /** The user prompt as the provider receives it this turn. */
  readonly toProviderPrompt: (prompt: string) => string;
  /**
   * The user prompt as later turns replay it. It keeps the first-turn rules,
   * which are never sent again, and leaves out the every-turn ones, which each
   * new prompt carries anyway.
   */
  readonly toReplayPrompt: (prompt: string) => string;
}

/**
 * Splits the user's rule files by role and frequency for a text turn. Files are
 * read once, here, so the prompt sent and the prompt stored cannot differ.
 *
 * // Usage: const rules = composeTextTurnRules({ settings, baseSystemPrompt, isFirstTurn })
 */
export function composeTextTurnRules(input: {
  settings: PromptSettings | undefined;
  baseSystemPrompt: string | undefined;
  isFirstTurn: boolean;
}): TextTurnPromptRules {
  const rendered = collectApplicableRules(input.settings, input.isFirstTurn).flatMap((rule) => {
    const block = renderRuleBlock(rule);
    return block === null ? [] : [{ rule, block }];
  });
  const blocks = (role: PromptInjectionRole, frequency?: PromptSendFrequency): string[] =>
    rendered
      .filter(
        ({ rule }) =>
          rule.injectionRole === role &&
          (frequency === undefined || rule.sendFrequency === frequency)
      )
      .map(({ block }) => block);
  const joinSections = (sections: string[]): string | undefined =>
    sections.length > 0 ? sections.join('\n\n') : undefined;

  return {
    stableSystemPrompt: joinSections([
      ...(input.baseSystemPrompt ? [input.baseSystemPrompt] : []),
      ...blocks('system', 'every-turn'),
    ]),
    firstTurnSystemRules: joinSections(blocks('system', 'first-turn')),
    toProviderPrompt: (prompt) => prependRuleContext(blocks('user'), prompt),
    toReplayPrompt: (prompt) => prependRuleContext(blocks('user', 'first-turn'), prompt),
  };
}
