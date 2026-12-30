import { posix } from 'node:path';

import { escapeRegExp } from '../../lib/escape-reg-exp';
import { isJsonRecord } from '../../lib/script-guards';

// Regex-level GitHub workflow block extraction shared by the workflow policy
// tests. Isolating a single block keeps an assertion about one job or section
// from being masked or satisfied by a later one that happens to share the
// same content.

/**
 * Isolate a single top-level job's block (up to the next `  <job>:` header or
 * EOF). Returns '' when the job is absent.
 */
export function extractJobBlock(workflow: string, job: string): string {
  return new RegExp(`\\n  ${job}:\\n([\\s\\S]*?)(?=\\n  \\S|$)`).exec(workflow)?.[1] ?? '';
}

/** Isolate the body of the top-level `jobs:` section. */
function extractJobsBlock(workflow: string): string {
  return /\njobs:\n([\s\S]*?)(?=\n\S|$)/.exec(workflow)?.[1] ?? '';
}

/** Split the `jobs:` section into per-job blocks, in declaration order. */
export function extractJobBlocks(workflow: string): Array<{ job: string; block: string }> {
  const jobsBlock = extractJobsBlock(workflow);
  const headers = [...jobsBlock.matchAll(/^ {2}([\w-]+):$/gm)];
  return headers.map((header, index) => {
    const next = headers[index + 1];
    return {
      job: header[1],
      block: jobsBlock.slice(header.index ?? 0, next?.index),
    };
  });
}

/**
 * Split a job block into per-step blocks, in declaration order. Each block
 * starts at the step's `- ` list item, so keys are visible regardless of the
 * order they were written in.
 */
export function extractStepBlocks(jobBlock: string): string[] {
  return extractStepBlocksAtIndent(jobBlock, 6);
}

/**
 * Split YAML step lists whose `- ` markers sit at a fixed indent. Workflow job
 * steps use indent 6; composite-action steps use indent 4.
 */
export function extractStepBlocksAtIndent(source: string, indent: number): string[] {
  const marker = new RegExp(`^ {${indent}}- `, 'gm');
  const headers = [...source.matchAll(marker)];
  return headers.map((header, index) => {
    const next = headers[index + 1];
    return source.slice(header.index ?? 0, next?.index);
  });
}

/**
 * Isolate the one step whose `name:` is exactly `stepName`. `source` is a job
 * block (steps at indent 6, the default) or a composite-action manifest
 * (`indent: 4`).
 *
 * Throws when the step is absent or the name is ambiguous instead of returning
 * ''. An empty block makes a `not.toContain` guard pass and a `toContain` guard
 * fail with no hint, so a renamed step would read as a policy violation or, worse,
 * as a clean pass.
 *
 * // Usage: expect(extractStepBlock(extractJobBlock(workflow, 'verify'), 'Run gate')).toContain('if: always()')
 */
export function extractStepBlock(source: string, stepName: string, indent = 6): string {
  // The step's own `name:` key only: `- name:` or a sibling at indent + 2. A deeper `name:`
  // (an upload-artifact `with:` input, say) belongs to the action, not the step.
  const ownName = (pattern: string) =>
    new RegExp(`^(?: {${indent}}- | {${indent + 2}})name: ${pattern}\\s*(?:#.*)?$`, 'm');
  const steps = extractStepBlocksAtIndent(source, indent);
  const nameLine = ownName(escapeRegExp(stepName));
  const matches = steps.filter((step) => nameLine.test(step));
  if (matches.length !== 1) {
    const anyName = ownName('(.+?)');
    const names = steps.map((step) => anyName.exec(step)?.[1] ?? '<unnamed>');
    throw new Error(
      `(workflow step): expected exactly one step named "${stepName}" | received: ${matches.length} of [${names.join(', ')}]`
    );
  }
  return matches[0];
}

/**
 * Every step that runs `action` (`uses: <action>@<ref>`, or the bare local
 * path), for steps that carry no `name:`. `source` and `indent` as in
 * `extractStepBlock`. Returns [] when none match; assert the count at the call
 * site, because a loop over an empty list passes vacuously.
 *
 * // Usage: extractStepBlocksUsing(job, 'github/codeql-action/init') // [step]
 */
export function extractStepBlocksUsing(source: string, action: string, indent = 6): string[] {
  const usesLine = new RegExp(
    `^(?: {${indent}}- | {${indent + 2}})uses: ['"]?${escapeRegExp(action)}(?:@\\S+)?['"]?\\s*(?:#.*)?$`,
    'm'
  );
  return extractStepBlocksAtIndent(source, indent).filter((step) => usesLine.test(step));
}

/** One `run:` script as the runner receives it, and the path of its key, e.g. `jobs.build.steps[2].run`. */
export interface RunScript {
  readonly path: string;
  readonly script: string;
}

/**
 * Every `run:` script of a workflow, a composite-action manifest, or a job or
 * step block cut out of one. The YAML is parsed, so a quoted key, a flow mapping
 * and a folded scalar are read like any other spelling, and a script that itself
 * writes YAML stays one string. `defaults.run` holds a mapping, not a script,
 * and is left out.
 *
 * // Usage: runScripts(readText('.github/workflows/ci.yml')) // [{ path: 'jobs.lint.steps[2].run', script: 'bun run check' }, …]
 */
export function runScripts(source: string): RunScript[] {
  const found: RunScript[] = [];
  const visit = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      for (const [index, item] of node.entries()) visit(item, `${path}[${index}]`);
    } else if (isJsonRecord(node)) {
      for (const [key, value] of Object.entries(node)) {
        const child = path === '' ? key : `${path}.${key}`;
        if (key === 'run' && typeof value === 'string') found.push({ path: child, script: value });
        else visit(value, child);
      }
    }
  };
  visit(Bun.YAML.parse(source), '');
  return found;
}

/** The trimmed, nonblank lines of every `run:` script in `source`. // Usage: runScriptLines(jobBlock) */
export function runScriptLines(source: string): string[] {
  return runScripts(source)
    .flatMap(({ script }) => script.split('\n'))
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Isolate the body of a top-level block mapping (`concurrency:`, `env:`,
 * `permissions:` with children). Returns '' when the key is absent or written
 * inline (`permissions: {}`), so an inline value is asserted with an anchored
 * line match instead.
 */
export function extractTopLevelBlock(workflow: string, key: string): string {
  return new RegExp(`\\n${key}:\\n([\\s\\S]*?)(?=\\n\\S|$)`).exec(workflow)?.[1] ?? '';
}

/** Isolate the body of the top-level `on:` trigger section. */
export function extractOnBlock(workflow: string): string {
  return extractTopLevelBlock(workflow, 'on');
}

/** List the keys declared at the top level of a section body (indent 2). */
export function sectionKeys(sectionBody: string): string[] {
  return [...sectionBody.matchAll(/^ {2}([\w-]+):/gm)].map((match) => match[1]);
}

/**
 * Parse a job block's flow-sequence `needs: [a, b]` list. Returns [] when
 * absent.
 *
 * Matches across newlines, not just one line: Bun's YAML formatter wraps a
 * flow sequence onto its own indented lines once it passes the repo's
 * 100-column `lineWidth` (`needs:\n  [\n    a,\n    b,\n  ]`), and a job's
 * `needs` list grows over time — a parser that only recognised the single-
 * line form would quietly go back to reporting `[]` the next time the formatter
 * reformats a list that has grown past the width, exactly as it already did
 * once.
 */
export function parseNeedsList(jobBlock: string): string[] {
  const list = /\n\s+needs:\s*\[([\s\S]*?)\]/.exec(jobBlock)?.[1];
  return list
    ? list
        .split(',')
        .map((need) => need.trim())
        .filter(Boolean)
    : [];
}

/**
 * Jobs that must appear in an aggregate gate's `needs`: every job except the
 * gate producers and any job that directly lists a gate in its needs.
 * That second clause excludes canary-style publishers without naming them.
 */
export function expectedGateNeeds(workflow: string): string[] {
  return extractJobBlocks(workflow)
    .filter(
      ({ job, block }) =>
        job !== 'gate' &&
        job !== 'gate-unique' &&
        !(
          job === 'semver-checks' &&
          /^ {4}name: cargo-semver-checks \(informational\)$/m.test(block) &&
          /^ {4}continue-on-error: true$/m.test(block)
        ) &&
        !parseNeedsList(block).some((need) => need === 'gate' || need === 'gate-unique')
    )
    .map(({ job }) => job)
    .sort();
}

/**
 * JavaScript inputs of actions/github-script in workflows and composite actions.
 * Parse YAML rather than matching source lines: quoted keys, flow mappings and
 * folded or multiline scalars are equally capable of interpolating source.
 * Report the job/step path because YAML decoding can change source line layout.
 *
 * @example githubScripts(workflow).filter(({ script }) => script.includes("${{"))
 */
export function githubScripts(source: string): Array<{ path: string; script: string }> {
  const document = Bun.YAML.parse(source) as {
    jobs?: Record<string, { steps?: GithubScriptStep[] }>;
    runs?: { steps?: GithubScriptStep[] };
  };
  const found: Array<{ path: string; script: string }> = [];
  const collect = (steps: GithubScriptStep[] | undefined, path: string) => {
    for (const [index, step] of (steps ?? []).entries()) {
      // The runner decodes a standalone expression string as a literal before
      // validating uses; repository owner/name lookup is case-insensitive.
      const reference = step.uses?.replace(
        /^\$\{\{\s*'((?:[^']|'')*)'\s*\}\}$/,
        (_expression, literal: string) => literal.replaceAll("''", "'")
      );
      const [repositoryPath, revision, ...extra] = reference?.split('@') ?? [];
      const [owner, repository, ...directories] =
        repositoryPath?.split(/[\\/]+/).filter(Boolean) ?? [];
      if (
        !revision ||
        extra.length !== 0 ||
        owner?.toLowerCase() !== 'actions' ||
        repository?.toLowerCase() !== 'github-script'
      )
        continue;
      const root = posix.resolve('/_actions', owner, repository, revision);
      if (posix.resolve(root, directories.join('/')) !== root) continue;
      // The runner treats input names case-insensitively and exports INPUT_SCRIPT.
      for (const [input, script] of Object.entries(step.with ?? {})) {
        if (input.toLowerCase() !== 'script' || typeof script !== 'string') continue;
        found.push({ path: `${path}.steps[${index}]`, script });
      }
    }
  };
  for (const [job, value] of Object.entries(document.jobs ?? {})) {
    collect(value.steps, `jobs.${job}`);
  }
  collect(document.runs?.steps, 'runs');
  return found;
}

interface GithubScriptStep {
  uses?: string;
  with?: Record<string, unknown>;
}
