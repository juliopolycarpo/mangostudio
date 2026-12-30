import { join } from 'node:path';

import { ALL_WORKSPACE_NAMES, ROOT_DIR, type WorkspaceName } from '../lib/config';
import { SHARDED_LCOV_PATHS } from '../lib/test-lanes';
import { readCoveredSources } from './lcov-sources';
import { type CoverageSummary, parseLcovSummary } from './parse-lcov';
import { sourceBranchCoverageFromSources } from './source-branch-coverage';
import { sourceStatementCoverageFromSources } from './source-statement-coverage';

/**
 * A workspace's coverage from its LCOV file. Bun's LCOV has no statement or
 * branch records, so those two are counted from the covered sources.
 * @example (await readWorkspaceCoverageSummary('api')).lines.pct // 91.42
 */
export const readWorkspaceCoverageSummary = async (
  workspace: WorkspaceName,
  rootDir: string = ROOT_DIR
): Promise<CoverageSummary> => {
  const lcovPath = join(rootDir, SHARDED_LCOV_PATHS[workspace]);
  const summary = await parseLcovSummary(lcovPath);
  // Relative SF: records in Bun's LCOV output are workspace-relative; resolve
  // them against the workspace root, never the artifacts tree.
  const workspaceDir = join(rootDir, 'apps', workspace);
  // One read-and-parse pass feeds both counters: parsing every covered source
  // is the expensive half (measured ~2.5s for the frontend's 440 files).
  const sources = await readCoveredSources(lcovPath, workspaceDir);

  return {
    ...summary,
    branches: summary.branches ?? sourceBranchCoverageFromSources(sources),
    statements: summary.statements ?? sourceStatementCoverageFromSources(sources),
  };
};

export const coverageWorkspaceNames = (): readonly WorkspaceName[] => ALL_WORKSPACE_NAMES;
