import type { RuntimeFinding, RuntimeFindingCode } from './schemas';

/** How bad a finding is to a reader, which drives its colour and its sort position. */
export type FindingSeverity = 'fail' | 'warn';

const FAIL_CODES: ReadonlySet<RuntimeFindingCode> = new Set<RuntimeFindingCode>([
  'not-found',
  'not-executable',
  'version-below-minimum',
  'version-below-minimum-for',
  'cli-not-installed',
  'version-probe-failed',
]);

/** The findings that only say a tool is not there. */
const ABSENCE_CODES: ReadonlySet<RuntimeFindingCode> = new Set<RuntimeFindingCode>([
  'not-found',
  'cli-not-installed',
]);

/** The tools MangoStudio's setup needs; any other one may simply be missing. */
const REQUIRED_TOOLS: ReadonlySet<string> = new Set(['node', 'git']);

/**
 * Whether a finding is detail that is not a problem: the analyzer marked it
 * `info`, or it is the unmarked absence of an optional tool, which is how a
 * runtime older than that marking reports one. A runtime that wants such an
 * absence to count sends `warn`.
 *
 * @example
 * isQuietFinding({ code: 'cli-not-installed', params: { targetId: 'codex' } }); // true
 */
export function isQuietFinding(finding: RuntimeFinding): boolean {
  if (finding.severity !== undefined) return finding.severity === 'info';
  if (!ABSENCE_CODES.has(finding.code)) return false;
  const { runtime, manager, targetId } = finding.params ?? {};
  const tool = runtime ?? manager ?? targetId;
  return tool !== undefined && !REQUIRED_TOOLS.has(tool);
}

/**
 * The severity the web page shows for a finding. `mango doctor` starts from it too, and shows a
 * failure as a warning, because the hub needs none of these tools.
 *
 * @example
 * findingSeverity({ code: 'not-found', params: { runtime: 'node' } }); // 'fail'
 */
export function findingSeverity(finding: RuntimeFinding): FindingSeverity {
  // Detail must not escalate (a stale install below the floor, a floor belonging
  // to a disabled consumer, an optional tool that is not there), so it renders
  // and sorts below a fail even though its code is one the table would otherwise
  // promote. Without this, a card could show a green `ok` badge above a red
  // finding row.
  if (isQuietFinding(finding)) return 'warn';
  return FAIL_CODES.has(finding.code) ? 'fail' : 'warn';
}

/** Params that name a tool by id rather than carrying a value. */
const IDENTIFIER_PARAMS = ['runtime', 'targetId', 'consumer', 'manager'] as const;
export type FindingIdentifierParam = (typeof IDENTIFIER_PARAMS)[number];

/** Params carrying a zero-based PATH index that is shown one-based. */
const PATH_INDEX_PARAMS: ReadonlySet<string> = new Set(['effectivePathIndex', 'shadowedPathIndex']);

function isIdentifierParam(key: string): key is FindingIdentifierParam {
  return (IDENTIFIER_PARAMS as readonly string[]).includes(key);
}

/** PATH entries are shown one-based: `PATH #1` is the first directory searched. */
export function pathPosition(pathIndex: number): number {
  return pathIndex + 1;
}

/**
 * A finding's params as its template reads them: identifiers become the name
 * `nameOf` gives them, PATH indices one-based, and a version manager's `manager`
 * stands in for a missing `{runtime}`. An `ltsStatus` stays the status code,
 * since its words depend on the language it is shown in.
 *
 * @example
 * findingTemplateParams(finding, (_param, id) => displayName(id));
 */
export function findingTemplateParams(
  finding: RuntimeFinding,
  nameOf: (param: FindingIdentifierParam, id: string) => string
): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(finding.params ?? {})) {
    if (isIdentifierParam(key)) {
      params[key] = nameOf(key, value);
    } else if (PATH_INDEX_PARAMS.has(key)) {
      const parsed = Number(value);
      params[key] = Number.isFinite(parsed) ? String(pathPosition(parsed)) : value;
    } else {
      params[key] = value;
    }
  }

  // `not-found` is shared by runtimes and version managers, but its template
  // names the subject `{runtime}`; a version manager's finding carries
  // `manager` instead, so that name is the subject when no runtime is given.
  if (params.runtime === undefined && params.manager !== undefined) {
    params.runtime = params.manager;
  }
  return params;
}
