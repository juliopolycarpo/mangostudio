import { describe, expect, it } from 'bun:test';

import { parseAgentMarkdown } from '@mangostudio/shared/agents';

import { parseTomlDocument } from '../../../../../src/lib/toml';
import { createSubagentAdapter } from '../../../../../src/modules/library/application/adapters/subagent-frontmatter';

describe('subagent frontmatter adapters', () => {
  it('reports Claude-only fields when normalizing same-format Markdown for Cursor', async () => {
    const adapter = createSubagentAdapter('markdown-frontmatter', 'markdown-frontmatter');
    const result = await adapter.adapt({
      content:
        '---\nname: "reviewer"\ndescription: "Reviews changes"\ntools: "Read, Grep"\npermissionMode: "plan"\n---\n\nReview the diff.\n',
      kind: 'subagent',
      from: 'markdown-frontmatter',
      to: 'markdown-frontmatter',
      resourceKey: 'subagent:reviewer',
      sourceLocationId: 'claude-agents',
      targetLocationId: 'cursor-agents',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.content).not.toContain('tools:');
    expect(result.content).not.toContain('permissionMode:');
    expect(result.notes.map((note) => note.field)).toEqual(['permissionMode', 'tools']);
  });

  it('carries a block-scalar description whole and reports no field its text resembles', async () => {
    const adapter = createSubagentAdapter('markdown-frontmatter', 'toml-agent');
    const result = await adapter.adapt({
      content:
        '---\nname: reviewer\ndescription: |\n  Example: review this.\n  Then stop.\n---\n\nReview the diff.\n',
      kind: 'subagent',
      from: 'markdown-frontmatter',
      to: 'toml-agent',
      resourceKey: 'subagent:reviewer',
      sourceLocationId: 'claude-agents',
      targetLocationId: 'codex-agents',
    });
    if (!result.ok) throw new Error(`Expected an adapted agent, received ${result.error.message}`);

    expect(parseTomlDocument(result.content).description).toBe('Example: review this.\nThen stop.');
    expect(result.notes).toEqual([]);
  });

  it('normalizes Claude Markdown into Codex TOML and reports unsupported fields once', async () => {
    const adapter = createSubagentAdapter('markdown-frontmatter', 'toml-agent');
    const result = await adapter.adapt({
      content: `---
name: "reviewer"
description: "Reviews changes"
model: "sonnet"
tools:
  - "Read"
  - "Grep"
permissionMode: "plan"
---

Review the diff.
`,
      kind: 'subagent',
      from: 'markdown-frontmatter',
      to: 'toml-agent',
      resourceKey: 'subagent:reviewer',
      sourceLocationId: 'claude-agents',
      targetLocationId: 'codex-agents',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(parseTomlDocument(result.content)).toEqual({
      name: 'reviewer',
      description: 'Reviews changes',
      model: 'sonnet',
      developer_instructions: 'Review the diff.\n',
    });
    expect(result.notes.map((note) => note.field)).toEqual(['permissionMode', 'tools']);
  });

  it('renders a Cursor-compatible Markdown descriptor from Codex TOML', async () => {
    const adapter = createSubagentAdapter('toml-agent', 'markdown-frontmatter');
    const result = await adapter.adapt({
      content:
        'name = "reviewer"\ndescription = "Reviews changes"\nmodel = "gpt-5"\ndeveloper_instructions = "Review carefully.\\n"\nsandbox_mode = "read-only"\n',
      kind: 'subagent',
      from: 'toml-agent',
      to: 'markdown-frontmatter',
      resourceKey: 'subagent:reviewer',
      sourceLocationId: 'codex-agents',
      targetLocationId: 'cursor-agents',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.content).toContain('name: "reviewer"');
    expect(result.content).toContain('description: "Reviews changes"');
    expect(result.content).toContain('model: "gpt-5"');
    expect(result.content).toEndWith('Review carefully.\n');
    expect(result.notes.map((note) => note.field)).toEqual(['sandbox_mode']);
  });

  it('reports fields the destination understands but the renderer never writes', async () => {
    const adapter = createSubagentAdapter('markdown-frontmatter', 'toml-agent');
    const result = await adapter.adapt({
      content:
        '---\nname: "reviewer"\ndescription: "Reviews changes"\nskills:\n  - "triage"\n---\n\nReview.\n',
      kind: 'subagent',
      from: 'markdown-frontmatter',
      to: 'toml-agent',
      resourceKey: 'subagent:reviewer',
      sourceLocationId: 'claude-agents',
      targetLocationId: 'codex-agents',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // `skills` exists in Codex's own schema, but this adapter does not carry it.
    expect(result.content).not.toContain('skills');
    expect(result.notes).toEqual([
      { code: 'field-dropped', field: 'skills', message: expect.any(String) },
    ]);
    expect(result.lossy).toBe(true);
  });

  it('marks a MangoStudio destination as a subagent instead of defaulting to primary', async () => {
    const adapter = createSubagentAdapter('markdown-frontmatter', 'markdown-frontmatter');
    const result = await adapter.adapt({
      content: '---\nname: "reviewer"\ndescription: "Reviews changes"\n---\n\nReview.\n',
      kind: 'subagent',
      from: 'markdown-frontmatter',
      to: 'markdown-frontmatter',
      resourceKey: 'subagent:reviewer',
      sourceLocationId: 'claude-agents',
      targetLocationId: 'mango-agents',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(parseAgentMarkdown(result.content, { id: 'user:reviewer' }).role).toBe('subagent');
    // Supplying a required destination default drops nothing.
    expect(result.lossy).toBe(false);
    expect(result.notes).toEqual([
      { code: 'metadata-added', field: 'role', message: expect.any(String) },
    ]);
  });

  // Source shape from https://antigravity.google/docs/subagents: `tools` names
  // Antigravity's own tools and `model` is one of `inherit`, `flash` or `pro`.
  const ANTIGRAVITY_AGENT = `---
name: code-auditor
description: Reviews code for security issues.
tools:
  - read_file
  - run_command
subagent: true
mainAgent: false
model: pro
commandExecutionPolicy: sandbox
skills:
  - skills/security-checklist
---

# System Prompt
Audit the code.
`;

  it('keeps Antigravity tool names and model tiers out of a Claude agent and reports them', async () => {
    const adapter = createSubagentAdapter('markdown-frontmatter', 'markdown-frontmatter');
    const result = await adapter.adapt({
      content: ANTIGRAVITY_AGENT,
      kind: 'subagent',
      from: 'markdown-frontmatter',
      to: 'markdown-frontmatter',
      resourceKey: 'subagent:code-auditor',
      sourceLocationId: 'antigravity-agents',
      targetLocationId: 'claude-agents',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.content).toContain('name: "code-auditor"');
    expect(result.content).toContain('description: "Reviews code for security issues."');
    expect(result.content).not.toContain('read_file');
    expect(result.content).not.toContain('model:');
    expect(result.content).toEndWith('# System Prompt\nAudit the code.\n');
    expect(result.notes.map((note) => note.field)).toEqual([
      'commandExecutionPolicy',
      'mainAgent',
      'model',
      'skills',
      'subagent',
      'tools',
    ]);
    expect(result.lossy).toBe(true);
  });

  it('still carries a Claude model and tools when the source is not Antigravity', async () => {
    const adapter = createSubagentAdapter('markdown-frontmatter', 'markdown-frontmatter');
    const result = await adapter.adapt({
      content:
        '---\nname: "reviewer"\ndescription: "Reviews"\nmodel: "sonnet"\ntools: "Read, Grep"\n---\n\nReview.\n',
      kind: 'subagent',
      from: 'markdown-frontmatter',
      to: 'markdown-frontmatter',
      resourceKey: 'subagent:reviewer',
      sourceLocationId: 'claude-agents',
      targetLocationId: 'mango-agents',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.content).toContain('model: "sonnet"');
    expect(result.content).toContain('"Read"');
  });

  it('renders an Antigravity destination with identity fields only', async () => {
    const adapter = createSubagentAdapter('markdown-frontmatter', 'markdown-frontmatter');
    const result = await adapter.adapt({
      content:
        '---\nname: "reviewer"\ndescription: "Reviews"\nmodel: "sonnet"\ntools: "Read, Grep"\n---\n\nReview.\n',
      kind: 'subagent',
      from: 'markdown-frontmatter',
      to: 'markdown-frontmatter',
      resourceKey: 'subagent:reviewer',
      sourceLocationId: 'claude-agents',
      targetLocationId: 'antigravity-agents',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.content).toBe('---\nname: "reviewer"\ndescription: "Reviews"\n---\n\nReview.\n');
    expect(result.notes.map((note) => note.field)).toEqual(['model', 'tools']);
  });

  it('accepts a BOM-prefixed source that discovery already reads as valid', async () => {
    const adapter = createSubagentAdapter('markdown-frontmatter', 'toml-agent');
    const result = await adapter.adapt({
      content: '﻿---\nname: "reviewer"\ndescription: "Reviews changes"\n---\n\nReview.\n',
      kind: 'subagent',
      from: 'markdown-frontmatter',
      to: 'toml-agent',
      resourceKey: 'subagent:reviewer',
      sourceLocationId: 'claude-agents',
      targetLocationId: 'codex-agents',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(parseTomlDocument(result.content).developer_instructions).toBe('Review.\n');
  });

  it('rejects invalid source framing without producing partial output', async () => {
    const adapter = createSubagentAdapter('markdown-frontmatter', 'toml-agent');
    const result = await adapter.adapt({
      content: '# Missing frontmatter',
      kind: 'subagent',
      from: 'markdown-frontmatter',
      to: 'toml-agent',
      resourceKey: 'subagent:broken',
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'invalid-source' } });
    expect('content' in result).toBe(false);
  });

  it('rejects missing required source metadata instead of inventing identity fields', async () => {
    const adapter = createSubagentAdapter('markdown-frontmatter', 'toml-agent');
    const result = await adapter.adapt({
      content: '---\nname: "reviewer"\n---\n\nReview the diff.\n',
      kind: 'subagent',
      from: 'markdown-frontmatter',
      to: 'toml-agent',
      resourceKey: 'subagent:reviewer',
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'invalid-source', message: expect.stringContaining('description') },
    });
    expect('content' in result).toBe(false);
  });
});
