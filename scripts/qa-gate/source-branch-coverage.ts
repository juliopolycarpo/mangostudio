import * as ts from '@typescript/typescript6';

import {
  addTotals,
  type CoverageTotals,
  type CoveredSource,
  lineOf,
  maxHitsInNode,
} from './lcov-sources';
import { type CoverageBucket, coverageBucket } from './parse-lcov';

const SHORT_CIRCUIT_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

const statementCovered = (
  sourceFile: ts.SourceFile,
  lineHits: ReadonlyMap<number, number>,
  statement: ts.Statement
): boolean => {
  if (ts.isBlock(statement)) {
    return statement.statements.some((child) => maxHitsInNode(sourceFile, lineHits, child) > 0);
  }
  return maxHitsInNode(sourceFile, lineHits, statement) > 0;
};

const maxHitsInStatement = (
  sourceFile: ts.SourceFile,
  lineHits: ReadonlyMap<number, number>,
  statement: ts.Statement
): number => {
  if (ts.isBlock(statement)) {
    return Math.max(
      0,
      ...statement.statements.map((child) => maxHitsInNode(sourceFile, lineHits, child))
    );
  }
  return maxHitsInNode(sourceFile, lineHits, statement);
};

const implicitElseCovered = (
  sourceFile: ts.SourceFile,
  lineHits: ReadonlyMap<number, number>,
  node: ts.IfStatement
): boolean => {
  const conditionLine = lineOf(sourceFile, node.expression.getStart(sourceFile));
  const conditionHits = lineHits.get(conditionLine) ?? 0;
  const thenHits = maxHitsInStatement(sourceFile, lineHits, node.thenStatement);
  return conditionHits > thenHits;
};

const countIfStatement = (
  sourceFile: ts.SourceFile,
  lineHits: ReadonlyMap<number, number>,
  node: ts.IfStatement
): CoverageTotals => {
  const thenCovered = statementCovered(sourceFile, lineHits, node.thenStatement);
  const elseCovered = node.elseStatement
    ? statementCovered(sourceFile, lineHits, node.elseStatement)
    : implicitElseCovered(sourceFile, lineHits, node);
  return { total: 2, covered: Number(thenCovered) + Number(elseCovered) };
};

const countConditionalExpression = (
  sourceFile: ts.SourceFile,
  lineHits: ReadonlyMap<number, number>,
  node: ts.ConditionalExpression
): CoverageTotals => ({
  total: 2,
  covered:
    Number(maxHitsInNode(sourceFile, lineHits, node.whenTrue) > 0) +
    Number(maxHitsInNode(sourceFile, lineHits, node.whenFalse) > 0),
});

const countSwitchStatement = (
  sourceFile: ts.SourceFile,
  lineHits: ReadonlyMap<number, number>,
  node: ts.SwitchStatement
): CoverageTotals => {
  let covered = 0;
  for (const clause of node.caseBlock.clauses) {
    const hit = clause.statements.some(
      (statement) => maxHitsInNode(sourceFile, lineHits, statement) > 0
    );
    const clauseHits = lineHits.get(lineOf(sourceFile, clause.getStart(sourceFile))) ?? 0;
    if (hit || clauseHits > 0) covered++;
  }
  return { total: node.caseBlock.clauses.length, covered };
};

const countShortCircuit = (
  sourceFile: ts.SourceFile,
  lineHits: ReadonlyMap<number, number>,
  node: ts.BinaryExpression
): CoverageTotals => {
  const leftLine = lineOf(sourceFile, node.left.getStart(sourceFile));
  const leftHits = lineHits.get(leftLine) ?? 0;
  const rightHits = maxHitsInNode(sourceFile, lineHits, node.right);
  return { total: 2, covered: Number(rightHits > 0) + Number(leftHits > rightHits) };
};

const countBranches = (
  sourceFile: ts.SourceFile,
  lineHits: ReadonlyMap<number, number>,
  node: ts.Node = sourceFile
): CoverageTotals => {
  let totals: CoverageTotals = { total: 0, covered: 0 };
  if (ts.isIfStatement(node))
    totals = addTotals(totals, countIfStatement(sourceFile, lineHits, node));
  if (ts.isConditionalExpression(node))
    totals = addTotals(totals, countConditionalExpression(sourceFile, lineHits, node));
  if (ts.isSwitchStatement(node))
    totals = addTotals(totals, countSwitchStatement(sourceFile, lineHits, node));
  if (ts.isBinaryExpression(node) && SHORT_CIRCUIT_OPERATORS.has(node.operatorToken.kind)) {
    totals = addTotals(totals, countShortCircuit(sourceFile, lineHits, node));
  }
  node.forEachChild((child) => {
    totals = addTotals(totals, countBranches(sourceFile, lineHits, child));
  });
  return totals;
};

/** Branch bucket from already-parsed sources, so one `readCoveredSources`
 * pass can feed both this and the statement counter. */
export const sourceBranchCoverageFromSources = (
  sources: readonly CoveredSource[]
): CoverageBucket => {
  let totals: CoverageTotals = { total: 0, covered: 0 };

  for (const { sourceFile, lineHits } of sources) {
    totals = addTotals(totals, countBranches(sourceFile, lineHits));
  }

  return coverageBucket(totals.total, totals.covered);
};
