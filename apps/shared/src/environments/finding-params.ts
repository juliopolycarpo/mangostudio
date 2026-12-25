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

/**
 * The severity the web page shows for a finding. `mango doctor` starts from it too, and shows a
 * failure as a warning, because the hub needs none of these tools.
 *
 * @example
 * findingSeverity({ code: 'not-found', params: { runtime: 'node' } }); // 'fail'
 */
export function findingSeverity(finding: RuntimeFinding): FindingSeverity {
  // The analyzer's own severity wins when it set one. An `info` finding is
  // explicitly detail that must not escalate — a stale install below the floor,
  // a floor belonging to a disabled consumer — so it renders and sorts below a
  // fail even though its code is one the table would otherwise promote. Without
  // this, a card could show a green `ok` badge above a red finding row.
  if (finding.severity === 'info') return 'warn';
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
