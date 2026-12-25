import { describe, expect, it } from 'bun:test';

import Value from 'typebox/value';

import {
  AgentMarkdownPreviewResponseSchema,
  type AgentProfile,
  AgentProfileSchema,
  AgentProfileUpsertBodySchema,
  AgentProfileValidationError,
  assertAgentProfile,
  BUILT_IN_DEFAULT_AGENT,
  BUILT_IN_EXPLORE_AGENT,
  DeleteAgentProfileResponseSchema,
  parseAgentMarkdown,
  serializeAgentMarkdown,
} from '../../src/agents';

describe('agent contracts', () => {
  it('normalizes the built-in default and explore profiles', () => {
    const builtInProfiles = [BUILT_IN_DEFAULT_AGENT, BUILT_IN_EXPLORE_AGENT];
    expect(builtInProfiles).toEqual([
      expect.objectContaining({
        id: 'default',
        name: 'Default',
        kind: 'builtin',
        role: 'both',
        source: { type: 'builtin' },
        subagentIds: ['explore'],
      }),
      expect.objectContaining({
        id: 'explore',
        name: 'Explore',
        kind: 'builtin',
        role: 'subagent',
        source: { type: 'builtin' },
      }),
    ]);

    for (const profile of builtInProfiles) {
      expect(Value.Check(AgentProfileSchema, profile)).toBe(true);
    }
  });

  it('parses markdown frontmatter with array tools', () => {
    const profile = parseAgentMarkdown(
      `---
name: Research Agent
description: Finds relevant project context.
model: claude-sonnet-4-5
tools:
  - grep
  - read
role: both
subagents:
  - user:reviewer
---
Use the repository context before answering.
`,
      { id: 'user:research-agent', path: '/agents/research.md' }
    );

    expect(profile).toEqual({
      id: 'user:research-agent',
      name: 'Research Agent',
      description: 'Finds relevant project context.',
      kind: 'user',
      role: 'both',
      source: { type: 'markdown', path: '/agents/research.md' },
      systemPrompt: 'Use the repository context before answering.',
      model: 'claude-sonnet-4-5',
      toolNames: ['grep', 'read'],
      toolsEnabled: true,
      subagentIds: ['user:reviewer'],
      metadata: {},
      frontmatter: expect.stringMatching(/^name: Research Agent\n[^]*\n {2}- user:reviewer$/),
    });
    expect(Value.Check(AgentProfileSchema, profile)).toBe(true);
  });

  it('parses comma-separated tools and maps subagent mode to role', () => {
    const profile = parseAgentMarkdown(
      `---
name: Reviewer
tools: grep, read, lsp
mode: subagent
---
Review the patch for correctness.
`,
      { id: 'user:reviewer' }
    );

    expect(profile.role).toBe('subagent');
    expect(profile.toolNames).toEqual(['grep', 'read', 'lsp']);
    expect(profile.toolsEnabled).toBe(true);
    expect(profile.systemPrompt).toBe('Review the patch for correctness.');
  });

  it('preserves unconsumed frontmatter fields as metadata', () => {
    const profile = parseAgentMarkdown(
      `---
name: Guarded Agent
permission: ask
color: mango
temperature: 0.2
---
Stay inside the allowed scope.
`,
      { id: 'user:guarded-agent' }
    );

    expect(profile.metadata).toEqual({
      permission: 'ask',
      color: 'mango',
      temperature: 0.2,
    });
  });

  it('rejects invalid ids, blank names, and invalid roles', () => {
    expect(() =>
      parseAgentMarkdown('---\nname: Valid\n---\nPrompt', { id: 'user:Invalid' })
    ).toThrow(AgentProfileValidationError);

    expect(() =>
      parseAgentMarkdown('---\nname:   \n---\nPrompt', { id: 'user:blank-name' })
    ).toThrow(AgentProfileValidationError);

    expect(() =>
      parseAgentMarkdown('---\nname: Valid\nrole: worker\n---\nPrompt', { id: 'user:bad-role' })
    ).toThrow(AgentProfileValidationError);
  });

  it('parses the reasoning fields', () => {
    const profile = parseAgentMarkdown(
      '---\nname: Deep\nthinkingEnabled: false\nreasoningEffort: xhigh\nmaxToolIterations: 40\n---\nPrompt',
      { id: 'user:deep' }
    );

    expect(profile).toMatchObject({
      thinkingEnabled: false,
      reasoningEffort: 'xhigh',
      maxToolIterations: 40,
      metadata: {},
    });
    expect(Value.Check(AgentProfileSchema, profile)).toBe(true);
  });

  it('leaves the reasoning fields unset when the file does not name them', () => {
    const profile = parseAgentMarkdown('---\nname: Plain\n---\nPrompt', { id: 'user:plain' });

    expect(Object.keys(profile)).not.toContain('thinkingEnabled');
    expect(Object.keys(profile)).not.toContain('reasoningEffort');
    expect(Object.keys(profile)).not.toContain('maxToolIterations');
  });

  it.each([
    ['thinkingEnabled: sometimes', 'thinkingEnabled must be true or false, received: sometimes'],
    ['toolsEnabled: sometimes', 'toolsEnabled must be true or false, received: sometimes'],
    ['reasoningEffort: extreme', 'reasoningEffort must be one of low, medium'],
    ['maxToolIterations: many', 'whole number from 1 to 1000, received: many'],
    ['maxToolIterations: 0', 'whole number from 1 to 1000, received: 0'],
    ['maxToolIterations: 1001', 'whole number from 1 to 1000, received: 1001'],
    ['maxToolIterations: 2.5', 'whole number from 1 to 1000, received: 2.5'],
  ])('rejects %s and names the value', (line, message) => {
    expect(() =>
      parseAgentMarkdown(`---\nname: Bad\n${line}\n---\nPrompt`, { id: 'user:bad' })
    ).toThrow(message);
  });

  it('serializes every field the parser reads back', () => {
    const profile: AgentProfile = {
      id: 'user:writer',
      name: 'Writer: notes',
      description: 'Drafts release notes.',
      kind: 'user',
      role: 'both',
      source: { type: 'markdown' },
      systemPrompt: 'Write clearly.',
      model: 'some-model',
      thinkingEnabled: true,
      reasoningEffort: 'low',
      maxToolIterations: 1,
      toolNames: ['read_file'],
      toolsEnabled: true,
      subagentIds: ['explore'],
      metadata: { color: 'mango', tags: ['a', 'b'], temperature: 0.2 },
    };

    const { frontmatter, ...fields } = parseAgentMarkdown(serializeAgentMarkdown(profile), {
      id: 'user:writer',
    });
    expect(fields).toEqual(profile);
    expect(frontmatter).toContain('color: "mango"');
  });

  it.each([
    'Says "hello"',
    String.raw`Reads C:\new\table`,
    'First line\nSecond line',
    'Scope: api # and docs',
    '---',
    'Revisão 🥭',
  ])('keeps the text %j unchanged over repeated saves', (text) => {
    let profile: AgentProfile = {
      ...parseAgentMarkdown('Prompt', { id: 'user:quoted' }),
      name: text,
      description: text,
      metadata: { note: text, tags: [text] },
    };
    for (let save = 0; save < 3; save += 1) {
      profile = parseAgentMarkdown(serializeAgentMarkdown(profile), { id: 'user:quoted' });
    }

    expect(profile).toMatchObject({
      name: text,
      description: text,
      metadata: { note: text, tags: [text] },
    });
  });

  it.each<{ toolsEnabled: boolean; toolNames: string[]; lines: string[] }>([
    { toolsEnabled: true, toolNames: [], lines: ['toolsEnabled: true'] },
    { toolsEnabled: false, toolNames: ['read_file'], lines: ['toolsEnabled: false'] },
    // The tool list alone already says these, so the file stays as it was.
    { toolsEnabled: true, toolNames: ['read_file'], lines: [] },
    { toolsEnabled: false, toolNames: [], lines: [] },
  ])('keeps toolsEnabled $toolsEnabled with tools $toolNames', ({ lines, ...tools }) => {
    const markdown = serializeAgentMarkdown({
      ...parseAgentMarkdown('Prompt', { id: 'user:tools' }),
      ...tools,
    });

    expect(parseAgentMarkdown(markdown, { id: 'user:tools' })).toMatchObject({
      ...tools,
      metadata: {},
    });
    expect(markdown.split('\n').filter((line) => line.startsWith('toolsEnabled'))).toEqual(lines);
  });

  describe('saving an agent another program wrote', () => {
    const ID = { id: 'user:reviewer' } as const;
    const FILE = `---
# Used by CI as well.
name: reviewer
description: >-
  Reviews
  patches.
tools: Read, Grep  # vendor spelling

hooks:
  Stop:
    - command: echo hi
      name: not the agent
# A comment inside the entry.
    - matcher: "*"
mcpServers: {docs: {command: bunx, args: [a, b]}}
permissions:
- allow: x
quoted: 'single'
---

Review.
`;

    it('changes nothing when no field changed', () => {
      expect(serializeAgentMarkdown(parseAgentMarkdown(FILE, ID))).toBe(FILE);
    });

    it('changes only the entries of the edited fields', () => {
      const profile = parseAgentMarkdown(FILE, ID);
      const saved = serializeAgentMarkdown({
        ...profile,
        description: 'Reviews.',
        model: 'opus',
        systemPrompt: 'Review well.',
      });

      expect(saved).toBe(
        FILE.replace('description: >-\n  Reviews\n  patches.', 'description: "Reviews."')
          .replace("quoted: 'single'\n", 'quoted: \'single\'\nmodel: "opus"\n')
          .replace('Review.\n', 'Review well.\n')
      );
    });

    it('does not read a nested key as a field of the agent', () => {
      const profile = parseAgentMarkdown(FILE, ID);

      expect(profile.name).toBe('reviewer');
      expect(Object.keys(profile.metadata)).toEqual([
        'hooks',
        'mcpServers',
        'permissions',
        'quoted',
      ]);
    });

    it('keeps CRLF line endings', () => {
      const file = FILE.replaceAll('\n', '\r\n');

      expect(serializeAgentMarkdown(parseAgentMarkdown(file, ID))).toBe(file);
    });

    it('removes a cleared field, and replaces every spelling of the role', () => {
      const profile = parseAgentMarkdown(
        '---\nname: A\nmode: subagent\nmodel: opus\ntoolsEnabled: true\ntools:\n- a\n---\nPrompt',
        ID
      );
      const { model: _model, ...rest } = profile;
      const saved = serializeAgentMarkdown({
        ...rest,
        role: 'both',
        toolNames: [],
        toolsEnabled: false,
      });

      expect(saved).toBe('---\nname: A\nrole: both\n---\n\nPrompt\n');
    });

    it('refuses a frontmatter whose own text would end it', () => {
      expect(() =>
        assertAgentProfile({
          ...parseAgentMarkdown(FILE, ID),
          frontmatter: 'name: A\n---\nB',
        })
      ).toThrow('must not contain a --- line');
    });
  });

  it('keeps the text of block scalars when a hand-written agent is saved', () => {
    const profile = parseAgentMarkdown(
      '---\nname: Writer\ndescription: >\n  Use when: asked.\n  Drafts text.\nnotes: |\n  One: 1\n  Two\n---\n\nWrite.\n',
      { id: 'user:writer' }
    );
    expect(profile.description).toBe('Use when: asked. Drafts text.');
    expect(profile.metadata).toEqual({ notes: 'One: 1\nTwo\n' });

    expect(parseAgentMarkdown(serializeAgentMarkdown(profile), { id: 'user:writer' })).toEqual(
      profile
    );
  });

  it('writes a metadata entry named like a profile field nowhere', () => {
    const markdown = serializeAgentMarkdown({
      ...parseAgentMarkdown('Prompt', { id: 'user:shadow' }),
      reasoningEffort: 'low',
      metadata: { reasoningEffort: 'max' },
    });

    expect(markdown.match(/reasoningEffort:.*/g)).toEqual(['reasoningEffort: low']);
  });

  it('keeps markdown without frontmatter as the system prompt', () => {
    const profile = parseAgentMarkdown('Use the whole file as instructions.', {
      id: 'user:plain-agent',
    });

    expect(profile.name).toBe('Plain Agent');
    expect(profile.systemPrompt).toBe('Use the whole file as instructions.');
    expect(profile.toolNames).toEqual([]);
    expect(profile.toolsEnabled).toBe(false);
  });

  it('validates agent settings request and response contract shapes', () => {
    const body = {
      name: 'Researcher',
      description: 'Finds project context.',
      role: 'both',
      systemPrompt: 'Read first.',
      reasoningEffort: 'high',
      maxToolIterations: 1_000,
      toolNames: ['read_file'],
      toolsEnabled: true,
      subagentIds: ['user:reviewer'],
      metadata: { color: 'mango' },
    };
    const preview = {
      markdown: '---\nname: Researcher\n---\nRead first.',
      profile: {
        id: 'user:researcher',
        kind: 'user',
        source: { type: 'markdown', path: '/tmp/researcher.md' },
        ...body,
      },
    };

    expect(Value.Check(AgentProfileUpsertBodySchema, body)).toBe(true);
    expect(Value.Check(AgentMarkdownPreviewResponseSchema, preview)).toBe(true);
    expect(Value.Check(DeleteAgentProfileResponseSchema, { success: true })).toBe(true);
  });
});
