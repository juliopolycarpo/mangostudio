import { MAX_TOOL_ITERATIONS_MAX, MAX_TOOL_ITERATIONS_MIN } from '../agentic-limits';
import type { MarkdownFrontmatter, MarkdownFrontmatterValue } from '../markdown/frontmatter';
import { parseMarkdownFrontmatter } from '../markdown/frontmatter';
import type { AgentId, AgentProfile, AgentRole } from './schemas';

const BUILT_IN_AGENT_IDS = ['default', 'explore'] as const;
const AGENT_ROLE_VALUES = ['primary', 'subagent', 'both'] as const;
const REASONING_EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const FRONTMATTER_BOUNDARY = '---';
/** Frontmatter keys that set a profile field; every other key is agent metadata. */
const PROFILE_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'model',
  'thinkingEnabled',
  'reasoningEffort',
  'maxToolIterations',
  'tools',
  'toolsEnabled',
  'role',
  'mode',
  'subagents',
]);
const USER_AGENT_ID_PATTERN = /^user:[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class AgentProfileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentProfileValidationError';
  }
}

export interface ParseAgentMarkdownOptions {
  readonly id: AgentId;
  readonly path?: string;
}

export const BUILT_IN_DEFAULT_AGENT: AgentProfile = Object.freeze({
  id: 'default',
  name: 'Default',
  description: 'Default task-focused agent profile.',
  kind: 'builtin',
  role: 'both',
  source: { type: 'builtin' as const },
  systemPrompt: '',
  toolNames: [],
  toolsEnabled: true,
  subagentIds: ['explore'] as const,
  metadata: {},
});

export const BUILT_IN_EXPLORE_AGENT: AgentProfile = Object.freeze({
  id: 'explore',
  name: 'Explore',
  description: 'Built-in subagent for bounded research and codebase exploration.',
  kind: 'builtin',
  role: 'subagent',
  source: { type: 'builtin' as const },
  systemPrompt:
    'Explore the requested problem space carefully. Gather relevant context, inspect available files or tools when useful, and return a concise, concrete final report.\n\nFinal report requirements:\n- Always end with a "Final Report" section.\n- Include: key findings, relevant file paths, tools/commands used, risks or unknowns, and recommended next steps.\n- Do not make changes unless explicitly asked.',
  toolNames: [],
  toolsEnabled: true,
  subagentIds: [],
  metadata: {},
});

export const BUILT_IN_AGENT_PROFILES: ReadonlyArray<AgentProfile> = Object.freeze([
  BUILT_IN_DEFAULT_AGENT,
  BUILT_IN_EXPLORE_AGENT,
]);

export function isAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && isValidAgentId(value);
}

export function assertAgentProfile(profile: AgentProfile): AgentProfile {
  if (!isValidAgentId(profile.id)) {
    throw new AgentProfileValidationError('Agent id must be default, explore, or user:<slug>.');
  }

  if (!profile.name.trim()) {
    throw new AgentProfileValidationError('Agent name must not be blank.');
  }

  if (!isAgentRole(profile.role)) {
    throw new AgentProfileValidationError('Agent role must be primary, subagent, or both.');
  }

  return profile;
}

export function parseAgentMarkdown(
  markdown: string,
  options: ParseAgentMarkdownOptions
): AgentProfile {
  if (!isValidAgentId(options.id)) {
    throw new AgentProfileValidationError('Agent id must be default, explore, or user:<slug>.');
  }

  const { frontmatter, body } = parseMarkdownFrontmatter(markdown);
  const name = resolveAgentName(frontmatter.name, options.id);
  const role = resolveAgentRole(frontmatter.role, frontmatter.mode);
  const toolNames = normalizeStringList(frontmatter.tools);
  const subagentIds = normalizeStringList(frontmatter.subagents).filter(isAgentId);
  const model = optionalString(frontmatter.model);
  const toolsEnabled = resolveOptionalBoolean('toolsEnabled', frontmatter.toolsEnabled);
  const thinkingEnabled = resolveOptionalBoolean('thinkingEnabled', frontmatter.thinkingEnabled);
  const reasoningEffort = resolveReasoningEffort(frontmatter.reasoningEffort);
  const maxToolIterations = resolveMaxToolIterations(frontmatter.maxToolIterations);
  const profile: AgentProfile = {
    id: options.id,
    name,
    description: optionalString(frontmatter.description) ?? '',
    kind: isBuiltInAgentId(options.id) ? 'builtin' : 'user',
    role,
    source: options.path ? { type: 'markdown', path: options.path } : { type: 'markdown' },
    systemPrompt: body.trim(),
    ...(model ? { model } : {}),
    ...(thinkingEnabled !== undefined ? { thinkingEnabled } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(maxToolIterations !== undefined ? { maxToolIterations } : {}),
    toolNames,
    toolsEnabled: toolsEnabled ?? toolNames.length > 0,
    subagentIds,
    metadata: extractAgentMetadata(frontmatter),
  };

  return assertAgentProfile(profile);
}

/**
 * Renders a profile as the markdown {@link parseAgentMarkdown} reads back. The
 * hub writes this to disk and the editor shows it as the raw view.
 *
 * // Usage: const markdown = serializeAgentMarkdown(profile)
 */
export function serializeAgentMarkdown(profile: AgentProfile): string {
  const lines = [
    FRONTMATTER_BOUNDARY,
    `name: ${quoteYamlScalar(profile.name)}`,
    `description: ${quoteYamlScalar(profile.description)}`,
    `role: ${profile.role}`,
  ];

  if (profile.model) lines.push(`model: ${quoteYamlScalar(profile.model)}`);
  if (profile.thinkingEnabled !== undefined) {
    lines.push(`thinkingEnabled: ${profile.thinkingEnabled}`);
  }
  if (profile.reasoningEffort) lines.push(`reasoningEffort: ${profile.reasoningEffort}`);
  if (profile.maxToolIterations !== undefined) {
    lines.push(`maxToolIterations: ${profile.maxToolIterations}`);
  }
  if (profile.toolNames.length > 0) lines.push(...serializeStringList('tools', profile.toolNames));
  // Without the key a file with tools is enabled and one without is not, so only
  // the other two combinations need it.
  if (profile.toolsEnabled !== profile.toolNames.length > 0) {
    lines.push(`toolsEnabled: ${profile.toolsEnabled}`);
  }
  if (profile.subagentIds.length > 0) {
    lines.push(...serializeStringList('subagents', profile.subagentIds));
  }

  for (const [key, value] of Object.entries(profile.metadata)) {
    if (PROFILE_FRONTMATTER_KEYS.has(key)) continue;
    if (isScalarMetadataValue(value)) lines.push(`${key}: ${serializeMetadataValue(value)}`);
    if (isStringArray(value)) lines.push(...serializeStringList(key, value));
  }

  lines.push(FRONTMATTER_BOUNDARY, '', profile.systemPrompt.trim(), '');
  return lines.join('\n');
}

function serializeStringList(key: string, values: ReadonlyArray<string>): string[] {
  return [`${key}:`, ...values.map((value) => `  - ${quoteYamlScalar(value)}`)];
}

function serializeMetadataValue(value: string | number | boolean): string {
  return typeof value === 'string' ? quoteYamlScalar(value) : String(value);
}

function quoteYamlScalar(value: string): string {
  return JSON.stringify(value);
}

function isScalarMetadataValue(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function isStringArray(value: unknown): value is ReadonlyArray<string> {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function resolveOptionalBoolean(
  field: 'thinkingEnabled' | 'toolsEnabled',
  value: MarkdownFrontmatterValue | undefined
): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') return value;
  throw new AgentProfileValidationError(
    `Agent ${field} must be true or false, received: ${String(value)}.`
  );
}

function resolveReasoningEffort(
  value: MarkdownFrontmatterValue | undefined
): AgentProfile['reasoningEffort'] {
  if (value === undefined || isReasoningEffort(value)) return value;
  throw new AgentProfileValidationError(
    `Agent reasoningEffort must be one of ${REASONING_EFFORT_VALUES.join(', ')}, received: ${String(value)}.`
  );
}

function resolveMaxToolIterations(value: MarkdownFrontmatterValue | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MAX_TOOL_ITERATIONS_MIN &&
    value <= MAX_TOOL_ITERATIONS_MAX
  ) {
    return value;
  }
  throw new AgentProfileValidationError(
    `Agent maxToolIterations must be a whole number from ${MAX_TOOL_ITERATIONS_MIN} to ${MAX_TOOL_ITERATIONS_MAX}, received: ${String(value)}.`
  );
}

function resolveAgentRole(roleValue: unknown, modeValue: unknown): AgentRole {
  if (isAgentRole(roleValue)) {
    return roleValue;
  }

  if (modeValue === 'subagent') {
    return 'subagent';
  }

  if (modeValue === 'primary') {
    return 'primary';
  }

  if (roleValue !== undefined) {
    throw new AgentProfileValidationError('Agent role must be primary, subagent, or both.');
  }

  return 'primary';
}

function extractAgentMetadata(frontmatter: MarkdownFrontmatter): MarkdownFrontmatter {
  const metadata: MarkdownFrontmatter = {};
  for (const [key, value] of Object.entries(frontmatter)) {
    if (!PROFILE_FRONTMATTER_KEYS.has(key)) {
      metadata[key] = value;
    }
  }
  return metadata;
}

function resolveAgentName(value: unknown, id: AgentId): string {
  if (value === undefined) {
    return slugNameFromId(id);
  }

  if (typeof value !== 'string' || !value.trim()) {
    throw new AgentProfileValidationError('Agent name must not be blank.');
  }

  return value.trim();
}

function normalizeStringList(value: unknown): ReadonlyArray<string> {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }

  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }

  return [];
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmedValue = value.trim();
  return trimmedValue ? trimmedValue : undefined;
}

function slugNameFromId(id: AgentId): string {
  if (id === 'default') {
    return BUILT_IN_DEFAULT_AGENT.name;
  }

  return id
    .slice('user:'.length)
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function isValidAgentId(value: string): value is AgentId {
  return isBuiltInAgentId(value) || USER_AGENT_ID_PATTERN.test(value);
}

function isBuiltInAgentId(value: string): value is 'default' | 'explore' {
  return BUILT_IN_AGENT_IDS.some((agentId) => agentId === value);
}

function isAgentRole(value: unknown): value is AgentRole {
  return AGENT_ROLE_VALUES.some((role) => role === value);
}

export function isReasoningEffort(value: unknown): value is AgentProfile['reasoningEffort'] {
  return REASONING_EFFORT_VALUES.some((effort) => effort === value);
}
