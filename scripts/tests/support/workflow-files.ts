import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from '../../lib/config';
import { isJsonRecord } from '../../lib/script-guards';
import { extractJobBlocks, extractStepBlocks, extractStepBlocksAtIndent } from './workflow-blocks';

/** Repo-relative paths of every workflow under `.github/workflows/`. */
export function workflowFiles(): string[] {
  return readdirSync(join(ROOT_DIR, '.github', 'workflows'))
    .filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'))
    .map((file) => `.github/workflows/${file}`);
}

/**
 * Repo-relative path of one composite action's manifest. GitHub accepts either
 * spelling, so probe `action.yaml` before falling back to `action.yml` — naming
 * only the latter turns a legitimately named action into a missing-file crash.
 */
function actionManifest(actionName: string): string {
  const yaml = `.github/actions/${actionName}/action.yaml`;
  return existsSync(join(ROOT_DIR, yaml)) ? yaml : `.github/actions/${actionName}/action.yml`;
}

/** Repo-relative manifest paths of every composite action under `.github/actions/`. */
export function compositeActionFiles(): string[] {
  return readdirSync(join(ROOT_DIR, '.github', 'actions'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => actionManifest(entry.name));
}

const CACHE_SCOPED_USES =
  /(?:^|\n)\s*(?:-\s+)?uses:[ \t]*['"]?[.$]\/\.github\/actions\/cache-scoped['"]?[ \t]*(?:#.*)?$/m;

export interface CacheScopedCallSite {
  readonly file: string;
  /** Step `id:` when present, otherwise null. */
  readonly id: string | null;
  readonly inputs: Readonly<Record<string, string>>;
  readonly block: string;
}

/**
 * A step's `with:` inputs as the strings the action receives; an empty input is left out.
 * `step` is one step block, as `extractStepBlocks` returns it.
 * // Usage: parseWithInputs(step).family // 'bun'
 */
export function parseWithInputs(step: string): Record<string, string> {
  const parsed: unknown = Bun.YAML.parse(step);
  const inputs: unknown = Array.isArray(parsed) && isJsonRecord(parsed[0]) ? parsed[0].with : null;
  if (!isJsonRecord(inputs)) return {};
  return Object.fromEntries(
    Object.entries(inputs)
      .filter(([, value]) => value !== null && value !== '')
      .map(([input, value]) => [input, String(value)])
  );
}

function callSitesFromSteps(file: string, steps: string[]): CacheScopedCallSite[] {
  return steps
    .filter((step) => CACHE_SCOPED_USES.test(step))
    .map((block) => ({
      file,
      id: /^\s*(?:-\s+)?id:\s*(\S+)/m.exec(block)?.[1] ?? null,
      inputs: parseWithInputs(block),
      block,
    }));
}

/**
 * Every `cache-scoped` call site across workflows and composite manifests.
 * Workflow job steps sit at indent 6; composite-action steps sit at indent 4.
 */
export function cacheScopedCallSites(): CacheScopedCallSite[] {
  const sites: CacheScopedCallSite[] = [];

  for (const file of workflowFiles()) {
    const text = readFileSync(join(ROOT_DIR, file), 'utf8');
    const steps = extractJobBlocks(text).flatMap(({ block }) => extractStepBlocks(block));
    sites.push(...callSitesFromSteps(file, steps));
  }

  for (const file of compositeActionFiles()) {
    if (file.includes('/cache-scoped/')) continue;
    const text = readFileSync(join(ROOT_DIR, file), 'utf8');
    sites.push(...callSitesFromSteps(file, extractStepBlocksAtIndent(text, 4)));
  }

  return sites;
}

/**
 * Every `actions/upload-artifact` step block in a workflow. Blocks are anchored
 * at the step's list item rather than its `uses:` line, so a `with:` mapping
 * written above `uses:` is still part of the step callers assert on.
 */
export function uploadArtifactSteps(text: string): string[] {
  return extractJobBlocks(text)
    .flatMap(({ block }) => extractStepBlocks(block))
    .filter((step) => /^\s*(?:-\s+)?uses:\s*actions\/upload-artifact@/m.test(step));
}

/**
 * The artifact payload paths a step declares, one per line of its `path:` input. Reading the
 * paths rather than the whole step keeps step names and comments from being mistaken for a
 * payload; the action itself ignores a `#` line inside the list.
 */
export function uploadPaths(step: string): string[] {
  return (parseWithInputs(step).path ?? '')
    .split('\n')
    .map((path) => path.trim())
    .filter((path) => path !== '' && !path.startsWith('#'));
}
