import type {
  AdaptNote,
  LibraryLocationId,
  ResourceFormat,
  SubagentDescriptor,
} from '@mangostudio/shared/library';
import { type MarkdownFrontmatter, parseMarkdownFrontmatter } from '@mangostudio/shared/markdown';

import { parseTomlDocument } from '../../../../lib/toml';
import { extractFrontmatterBody, removeFrontmatterSeparator } from './frontmatter-framing';
import {
  dialectForMarkdownSubagentLocation,
  type MarkdownSubagentDialect,
} from './subagent-dialect';
import type { AdaptInput, AdaptResult, FormatAdapter } from './types';

type SubagentDialect = MarkdownSubagentDialect | 'codex';

interface ParsedSubagent {
  readonly descriptor: SubagentDescriptor;
  readonly sourceFields: ReadonlySet<string>;
}

/**
 * What `renderDescriptor` actually writes for each dialect, not what the dialect
 * is capable of storing. Loss notes are derived from this set: a field the
 * destination understands but the renderer never emits — Claude's `skills` on
 * the way to Codex, say — is still lost, and reporting it as carried over would
 * make the adapter claim a fidelity it does not have.
 */
const RENDERED_FIELDS: Readonly<Record<SubagentDialect, ReadonlySet<string>>> = {
  // https://antigravity.google/docs/subagents ("Frontmatter configuration"):
  // `model` there is a tier (`inherit`, `flash`, `pro`) and `tools` names its own
  // tools (`read_file`, `run_command`), so neither is a value another vendor
  // understands and neither is written.
  antigravity: new Set(['name', 'description']),
  claude: new Set(['name', 'description', 'model', 'tools']),
  codex: new Set(['name', 'description', 'model', 'developer_instructions']),
  cursor: new Set(['name', 'description', 'model']),
  mangostudio: new Set(['name', 'description', 'model', 'tools', 'role']),
};

export function createSubagentAdapter(from: ResourceFormat, to: ResourceFormat): FormatAdapter {
  return {
    kind: 'subagent',
    from,
    to,
    strategy: 'mechanical',
    lossy: true,
    // eslint-disable-next-line @typescript-eslint/require-await -- The adapter preserves its Promise-returning interface contract.
    adapt: async (input) => adaptSubagent(input),
  };
}

function adaptSubagent(input: AdaptInput): AdaptResult {
  try {
    const targetDialect = dialectFor(input.to, input.targetLocationId);
    const sourceDialect = dialectForMarkdownSubagentLocation(input.sourceLocationId);
    const parsed = parseDescriptor(input.content, input.from, sourceDialect);
    const notes = adaptationNotes(parsed, targetDialect, sourceDialect);
    return {
      ok: true,
      content: renderDescriptor(parsed.descriptor, targetDialect),
      notes,
      requiresReview: false,
      // Only a dropped field loses information; supplying a required
      // destination default does not.
      lossy: notes.some((note) => note.code === 'field-dropped'),
    };
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'invalid-source',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Fields an Antigravity agent file holds that mean nothing to another vendor:
 * its tool names and its model tiers are Antigravity's own vocabulary, so
 * copying them would write `model: "pro"` into a Claude agent.
 */
const ANTIGRAVITY_LOCAL_FIELDS: ReadonlySet<string> = new Set(['tools', 'model']);

function parseDescriptor(
  content: string,
  format: ResourceFormat,
  sourceDialect?: MarkdownSubagentDialect
): ParsedSubagent {
  if (format === 'toml-agent') {
    const value = parseTomlDocument(content);
    const name = requiredString(value.name, 'name');
    const description = requiredString(value.description, 'description');
    const body = requiredBody(value.developer_instructions, 'developer_instructions');
    const model = optionalString(value.model);
    return {
      descriptor: { name, description, body, ...(model && { model }) },
      sourceFields: new Set(Object.keys(value)),
    };
  }

  const parsed = parseMarkdownFrontmatter(content);
  const body = extractFrontmatterBody(content);
  if (body === undefined) {
    throw new TypeError('Subagent markdown does not contain a complete frontmatter block.');
  }
  const name = requiredString(parsed.frontmatter.name, 'name');
  const description = requiredString(parsed.frontmatter.description, 'description');
  const antigravitySource = sourceDialect === 'antigravity';
  const tools = antigravitySource ? [] : stringList(parsed.frontmatter.tools);
  const model = antigravitySource ? undefined : optionalString(parsed.frontmatter.model);
  return {
    descriptor: {
      name,
      description,
      body: removeFrontmatterSeparator(body),
      ...(tools.length > 0 && { tools }),
      ...(model && { model }),
    },
    sourceFields: new Set(Object.keys(parsed.frontmatter)),
  };
}

function renderDescriptor(descriptor: SubagentDescriptor, dialect: SubagentDialect): string {
  if (dialect === 'codex') {
    return [
      `name = ${JSON.stringify(descriptor.name)}`,
      `description = ${JSON.stringify(descriptor.description)}`,
      ...(descriptor.model ? [`model = ${JSON.stringify(descriptor.model)}`] : []),
      `developer_instructions = ${JSON.stringify(descriptor.body)}`,
      '',
    ].join('\n');
  }

  const lines = [
    '---',
    `name: ${JSON.stringify(descriptor.name)}`,
    `description: ${JSON.stringify(descriptor.description)}`,
  ];
  // MangoStudio reads its own agent markdown with `role` defaulting to
  // `primary`, so a subagent written without it would load as a primary agent.
  if (dialect === 'mangostudio') lines.push('role: subagent');
  if (descriptor.model && dialect !== 'antigravity') {
    lines.push(`model: ${JSON.stringify(descriptor.model)}`);
  }
  if ((dialect === 'claude' || dialect === 'mangostudio') && descriptor.tools?.length) {
    lines.push('tools:', ...descriptor.tools.map((tool) => `  - ${JSON.stringify(tool)}`));
  }
  lines.push('---', '', descriptor.body);
  return lines.join('\n');
}

function adaptationNotes(
  parsed: ParsedSubagent,
  targetDialect: SubagentDialect,
  sourceDialect?: MarkdownSubagentDialect
): AdaptNote[] {
  const renderedFields = RENDERED_FIELDS[targetDialect];
  const dropped = new Set(
    [...parsed.sourceFields].filter(
      (field) =>
        field !== 'developer_instructions' &&
        // Written only if the destination renders it *and* the parse kept it.
        (!renderedFields.has(field) ||
          (sourceDialect === 'antigravity' && ANTIGRAVITY_LOCAL_FIELDS.has(field)))
    )
  );
  if (parsed.descriptor.tools?.length && !renderedFields.has('tools')) dropped.add('tools');

  const notes: AdaptNote[] = [...dropped].sort(compareText).map((field) => ({
    code: 'field-dropped',
    field,
    message: `${field} is not carried into ${displayDialect(targetDialect)} and was dropped`,
  }));
  if (targetDialect === 'mangostudio' && !parsed.sourceFields.has('role')) {
    notes.push({
      code: 'metadata-added',
      field: 'role',
      message: 'role was set to subagent, which MangoStudio requires to load this as a subagent',
    });
  }
  return notes;
}

function dialectFor(format: ResourceFormat, locationId?: LibraryLocationId): SubagentDialect {
  if (format === 'toml-agent') return 'codex';
  if (format === 'agent-profile-db') return 'mangostudio';
  const fromLocation = dialectForMarkdownSubagentLocation(locationId);
  if (fromLocation) return fromLocation;
  if (locationId?.startsWith('cursor-')) return 'cursor';
  return 'claude';
}

function displayDialect(dialect: SubagentDialect): string {
  switch (dialect) {
    case 'antigravity':
      return 'Antigravity';
    case 'claude':
      return 'Claude';
    case 'codex':
      return 'Codex';
    case 'cursor':
      return 'Cursor';
    case 'mangostudio':
      return 'MangoStudio';
  }
}

function requiredString(value: unknown, field: string): string {
  const resolved = optionalString(value);
  if (!resolved) throw new TypeError(`Subagent ${field} must be a non-empty string.`);
  return resolved;
}

function requiredBody(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`Subagent ${field} must be a non-empty string.`);
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stringList(value: MarkdownFrontmatter[string]): readonly string[] {
  if (Array.isArray(value))
    return value
      .map(String)
      .map((item) => item.trim())
      .filter(Boolean);
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
