import { describe, expect, test } from 'bun:test';

import { ROOT_DIR } from '../lib/config';
import { readText } from './support/read-text';
import { extractJobBlock, extractStepBlocks } from './support/workflow-blocks';

/** Labels applied by hand or by an issue template, so they carry no glob in the labeler config. */
const MANUAL_ONLY_LABELS = [
  'type: refactor',
  'type: perf',
  'type: docs',
  'type: security',
  'type: hardening',
  'type: chore',
  'type: bug',
  'type: feature',
  'type: migration',
  'type: question',
];

/** Slice a labeler config into the body of a single label section. */
function extractLabelSection(labeler: string, start: string, end: string): string {
  const startIdx = labeler.indexOf(start);
  if (startIdx < 0) return '';
  const bodyStart = startIdx + start.length;
  const endIdx = labeler.indexOf(end, bodyStart);
  return endIdx < 0 ? labeler.slice(bodyStart) : labeler.slice(bodyStart, endIdx);
}

/** Every label defined by a top-level `"area: x":` / `"type: x":` key in the labeler config. */
function labelsFromLabeler(labeler: string): string[] {
  return [...labeler.matchAll(/^"((?:area|type): [^"]+)":/gm)].map(([, label]) => label as string);
}

/** Every label named by a `- \`area: x\`` / `- \`type: x\`` bullet in the reference doc. */
function labelsFromDoc(doc: string): string[] {
  const bullets = doc.split('\n').filter((line) => line.startsWith('- `'));
  return bullets.flatMap((line) => {
    // Only the text before the em dash names labels; the rest is glob/description
    // text. A single bullet may list several, e.g. "type: bug`, `type: feature".
    // Without a separator, scan the whole bullet rather than dropping its last char.
    const separator = line.indexOf(' — ');
    const leading = separator < 0 ? line.slice(2) : line.slice(2, separator);
    return [...leading.matchAll(/`((?:area|type): [^`]+)`/g)].map(([, label]) => label as string);
  });
}

/** Sorted set difference, used to name the drifted labels in the failure message. */
function missingFrom(expected: string[], actual: string[]): string[] {
  const present = new Set(actual);
  return [...new Set(expected)].filter((label) => !present.has(label)).sort();
}

describe('labeler coverage', () => {
  // A pull request that only touches an unmatched file fails the required label gate.
  test('gives every tracked file at least one label', () => {
    const config = Bun.YAML.parse(readText('.github/labeler.yml')) as Record<
      string,
      { 'changed-files': { 'any-glob-to-any-file': string | string[] }[] }[]
    >;
    const globs = Object.entries(config)
      .filter(([label]) => /^(?:area|type): /.test(label))
      .flatMap(([, rules]) => rules.flatMap((rule) => rule['changed-files']))
      .flatMap((rule) => rule['any-glob-to-any-file'])
      .map((glob) => new Bun.Glob(glob));
    const listed = Bun.spawnSync(['git', 'ls-files', '-z'], { cwd: ROOT_DIR });
    expect(listed.exitCode, listed.stderr.toString()).toBe(0);
    const tracked = listed.stdout.toString().split('\0').filter(Boolean);
    expect(tracked.length).toBeGreaterThan(0);

    expect(
      tracked.filter((file) => !globs.some((glob) => glob.match(file))),
      'expected a glob in .github/labeler.yml for every tracked file'
    ).toEqual([]);
  });

  test('classifies scripts and test-only changes', () => {
    const labeler = readText('.github/labeler.yml');

    expect(labeler).toContain('"area: build":');
    expect(labeler).toContain('- "scripts/**"');
    expect(labeler).toContain('"type: test":');
    expect(labeler).toContain('- "**/*.test.ts"');
    expect(labeler).toContain('- "**/*.spec.ts"');
    expect(labeler).toContain('- "scripts/tests/**"');
    expect(labeler).toContain('- "tests/**"');
  });

  test('classifies root dependency and tooling changes so the verify gate passes', () => {
    const labeler = readText('.github/labeler.yml');

    // Dependabot's bun ecosystem opens PRs touching only these two files; both
    // must map to a label or the "Verify classification labels" gate fails.
    expect(labeler).toContain('- "package.json"');
    expect(labeler).toContain('- "bun.lock"');
    expect(labeler).toContain('- "Dockerfile*"');
    expect(labeler).toContain('- "playwright*.config.ts"');
    expect(labeler).toContain('- "Cargo.toml"');
    expect(labeler).toContain('- "Cargo.lock"');
    expect(labeler).toContain('- "crates/**/*.md"');
  });

  test('classifies repo-meta and .github changes so the verify gate passes', () => {
    const labeler = readText('.github/labeler.yml');

    expect(labeler).toContain('- "LICENSE"');
    expect(labeler).toContain('- ".github/**/*.md"');
    expect(labeler).toContain('- ".github/dependabot.yml"');
  });

  test('splits dependency bumps into a dedicated label', () => {
    const labeler = readText('.github/labeler.yml');

    // Dependabot bun PRs must be classified as dependency maintenance, not
    // conflated with product build work; see issue #381.
    expect(labeler).toContain('"type: dependencies":');
    const depsSection = extractLabelSection(labeler, '"type: dependencies":', '"type: test":');
    expect(depsSection).toContain('- "package.json"');
    expect(depsSection).toContain('- "bun.lock"');
  });

  test('classifies the cargo-deny policy file as a dependency change', () => {
    const labeler = readText('.github/labeler.yml');

    // A PR touching only deny.toml (an advisory ignore or duplicate skip) must
    // still get a type label, or the classification gate fails.
    const depsSection = extractLabelSection(labeler, '"type: dependencies":', '"type: test":');
    expect(depsSection).toContain('- "deny.toml"');
  });

  test('keeps build manifests out of the dependencies label', () => {
    const labeler = readText('.github/labeler.yml');

    // The dependency label is a clean split from area: build, so build-only
    // manifests must not also be classified as dependency updates.
    const depsSection = extractLabelSection(labeler, '"type: dependencies":', '"type: test":');
    expect(depsSection).not.toContain('tsconfig');
    expect(depsSection).not.toContain('Dockerfile');
    expect(depsSection).not.toContain('turbo.jsonc');
    expect(depsSection).not.toContain('cliff.toml');
  });

  test('classifies DevX tooling as area: tooling, not area: build', () => {
    const labeler = readText('.github/labeler.yml');

    expect(labeler).toContain('"area: tooling":');
    const toolingSection = extractLabelSection(labeler, '"area: tooling":', '"area: db":');
    expect(toolingSection).toContain('- "bunfig.toml"');
    expect(toolingSection).toContain('- "lefthook.yml"');
    expect(toolingSection).toContain('- ".editorconfig"');
    expect(toolingSection).toContain('- ".gitattributes"');
    expect(toolingSection).toContain('- ".gitmessage"');
    expect(toolingSection).toContain('- ".gitignore"');
    expect(toolingSection).toContain('- ".claude/**"');
    expect(toolingSection).toContain('- ".cursor/rules/**"');
    expect(toolingSection).toContain('- ".agents/skills/**"');

    const buildSection = extractLabelSection(labeler, '"area: build":', '"area: docs":');
    expect(buildSection).not.toContain('bunfig.toml');
    expect(buildSection).not.toContain('lefthook.yml');
    expect(buildSection).not.toContain('.editorconfig');
    expect(buildSection).not.toContain('.gitattributes');
    expect(buildSection).not.toContain('.gitmessage');
    expect(buildSection).not.toContain('.gitignore');
  });

  test('classifies skills and MCP feature changes', () => {
    const labeler = readText('.github/labeler.yml');

    expect(labeler).toContain('"area: skills":');
    const skillsSection = extractLabelSection(labeler, '"area: skills":', '"area: mcp":');
    expect(skillsSection).toContain('- "apps/api/src/modules/skills/**"');
    expect(skillsSection).toContain('- "apps/frontend/src/features/settings/skills/**"');
    expect(skillsSection).toContain('- "apps/shared/src/skills/**"');

    expect(labeler).toContain('"area: mcp":');
    const mcpSection = extractLabelSection(labeler, '"area: mcp":', '"area: tooling":');
    expect(mcpSection).toContain('- "apps/api/src/services/mcp/**"');
    expect(mcpSection).toContain('- "apps/api/src/modules/mcp-servers/**"');
    expect(mcpSection).toContain('- "apps/frontend/src/features/settings/mcp/**"');
    expect(mcpSection).toContain('- "apps/shared/src/mcp/**"');
  });

  test('classifies the runtime boundary and its protocol client', () => {
    const labeler = readText('.github/labeler.yml');

    expect(labeler).toContain('"area: runtime":');
    const runtimeSection = extractLabelSection(labeler, '"area: runtime":', '"area: git":');
    expect(runtimeSection).not.toContain('apps/runtime/');
    expect(runtimeSection).toContain('- "crates/mangostudio-runtime/**"');
    expect(runtimeSection).toContain('- "crates/mangostudio-runtime-core/**"');
    expect(runtimeSection).toContain('- "crates/mangostudio-runtime-cold/**"');
    expect(runtimeSection).toContain('- "apps/shared/src/runtime-contract/**"');
    expect(runtimeSection).toContain('- "apps/api/src/services/runtime-client/**"');
    // The Mango Protocol is the hub/runtime wire contract; without these globs a
    // protocol-only pull request reaches the classification gate with no area:
    // or type: label. `docs/protocol/**` needs none — `docs/**` already carries
    // `area: docs`.
    expect(runtimeSection).toContain('- "spec/**"');
    expect(runtimeSection).toContain('- "packages/protocol/**"');
    expect(runtimeSection).toContain('- "crates/mango-protocol/**"');
    expect(runtimeSection).toContain('- "scripts/protocol/**"');
    expect(runtimeSection).toContain('- "crates/mangostudio-runtime-contract/**"');
    expect(runtimeSection).toContain('- "crates/mangostudio-runtime/**"');
    expect(runtimeSection).toContain('- "crates/mangostudio-runtime-core/**"');
    expect(runtimeSection).toContain('- "crates/mangostudio-runtime-cold/**"');
  });

  test('classifies the repository status feature as area: git', () => {
    const labeler = readText('.github/labeler.yml');

    expect(labeler).toContain('"area: git":');
    const gitSection = extractLabelSection(labeler, '"area: git":', '"area: auth":');
    expect(gitSection).toContain('- "apps/api/src/modules/git/**"');
    expect(gitSection).toContain('- "apps/api/src/modules/github/**"');
    expect(gitSection).toContain('- "apps/frontend/src/features/workspace/**"');
    expect(gitSection).toContain('- "apps/shared/src/git/**"');
    expect(gitSection).toContain('- "apps/shared/src/github/**"');
  });

  test('applies type: dependencies as a Dependabot auto-label for every ecosystem', () => {
    const dependabot = readText('.github/dependabot.yml');

    // One block per ecosystem; each must carry the auto-label so none of the
    // shipped ecosystems loses dependency classification. Asserted as a named
    // set rather than a count, so adding an ecosystem fails by name instead of
    // by an off-by-one nobody can read. One Cargo block owns the root workspace
    // and the second nightly-only lockfile under crates/mango-protocol/fuzz.
    const ecosystemBlocks = dependabot.split('package-ecosystem:').slice(1);
    expect(ecosystemBlocks.map((block) => block.trim().split('\n')[0])).toEqual([
      'github-actions',
      'bun',
      'cargo',
      'docker',
    ]);
    for (const block of ecosystemBlocks) {
      expect(block).toContain('"type: dependencies"');
      if (block.trimStart().startsWith('cargo')) expect(block).toContain('"area: runtime"');
    }
  });

  test('fails the labeler workflow when no classification label is applied', () => {
    const workflow = readText('.github/workflows/labeler.yml');

    expect(workflow).toContain('name: Verify classification labels');
    expect(workflow).toContain("name.startsWith('area: ')");
    expect(workflow).toContain("name.startsWith('type: ')");
    expect(workflow).toContain('No area: or type: label was applied');
  });

  test('syncs path labels while preserving Dependabot ecosystem classifications', () => {
    const workflow = readText('.github/workflows/labeler.yml');
    const labeler = extractStepBlocks(extractJobBlock(workflow, 'label')).find((step) =>
      /uses: actions\/labeler@/.test(step)
    );

    expect(labeler, 'expected the pinned labeler action in job label').toBeDefined();
    const syncInput = labeler
      ?.split('\n')
      .find((line) => /^ {10}sync-labels:/.test(line))
      ?.trim();
    expect(
      syncInput,
      'expected sync-labels for non-Dependabot authors so reverted paths lose stale labels without removing ecosystem labels'
    ).toBe('sync-labels: $' + "{{ github.event.pull_request.user.login != 'dependabot[bot]' }}");
  });

  test('preserves mapped labels when the file list may be truncated', () => {
    const labeler = readText('.github/labeler.yml');
    const caps = [...labeler.matchAll(/^max-files-changed:\s*(\d+)\s*$/gm)].map(
      (match) => match[1]
    );
    expect(caps, 'expected one 2999-file cap before the GitHub 3000-file limit').toEqual(['2999']);

    const sections = [...labeler.matchAll(/^"((?:area|type): [^"]+)":\s*$/gm)];
    expect(sections.length).toBeGreaterThan(0);
    const withoutFiles = sections.flatMap((section, index) => {
      const next = sections[index + 1];
      const body = labeler.slice(section.index, next?.index);
      return body.includes('changed-files:') ? [] : [section[1]];
    });
    expect(withoutFiles, 'expected all mapped labels to use changed-files rules').toEqual([]);
  });

  test('reads applied labels from the labeler output, not a second API call', () => {
    const workflow = readText('.github/workflows/labeler.yml');

    expect(workflow).toContain('ALL_LABELS: $' + '{{ steps.label.outputs.all-labels }}');
    expect(workflow).not.toContain('listLabelsOnIssue');
    expect(workflow).not.toContain('issues: read');
  });

  test('keeps the reference doc label set equal to the labeler config', () => {
    // The taxonomy lives in docs/reference/labels.md; the globs live here. Only
    // the label *set* is asserted — duplicating glob text would recreate the
    // manual sync this test exists to remove.
    const labeler = readText('.github/labeler.yml');
    const doc = readText('docs/reference/labels.md');

    const documented = labelsFromDoc(doc);
    const expected = [...labelsFromLabeler(labeler), ...MANUAL_ONLY_LABELS];

    expect(missingFrom(expected, documented)).toEqual([]);
    expect(missingFrom(documented, expected)).toEqual([]);
  });

  test('mirrors the reference doc label set in the pt-BR translation', () => {
    const doc = readText('docs/reference/labels.md');
    const translated = readText('docs/pt-br/reference/labels.md');

    const documented = labelsFromDoc(doc);
    const mirrored = labelsFromDoc(translated);

    expect(missingFrom(documented, mirrored)).toEqual([]);
    expect(missingFrom(mirrored, documented)).toEqual([]);
  });

  test('keeps classification fatal while owner routing shares the job', () => {
    const workflow = readText('.github/workflows/labeler.yml');
    // Parsed, not sliced: the comment above the routing step names continue-on-error, and a
    // text slice of the verify step would carry it.
    const parsed = Bun.YAML.parse(workflow) as {
      jobs: { label: { steps: Record<string, unknown>[] } };
    };
    const verify = parsed.jobs.label.steps.find(
      (step) => step.name === 'Verify classification labels'
    );

    // Routing moved in to save a runner wait (#2700); only it may be continue-on-error,
    // and its behaviour is pinned in pr-owner-routing.unit.test.ts.
    expect(verify, 'expected the verify step in job label').toBeDefined();
    expect(verify?.['continue-on-error']).toBeUndefined();
    expect(workflow).toContain('addAssignees');
    expect(workflow).toContain('requestReviewers');
  });
});
