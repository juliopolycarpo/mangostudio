/**
 * What a module runs when it loads, which is what a bundler must keep even when
 * nothing the module exports is used. The policies that let the bundler drop
 * unused modules (`sideEffects` of `@mangostudio/shared`, and the frontend
 * build's TypeBox plugin) check their claim with this.
 *
 * Variable initializers are not statements the bundler must keep, so
 * `export const Schema = Type.Object(...)` does not count.
 */

import ts from '@typescript/typescript6';

/** Top-level statement kinds that only declare; a bundler may drop them with their module. */
const DECLARATION_KINDS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.VariableStatement,
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.EnumDeclaration,
  ts.SyntaxKind.ModuleDeclaration,
  ts.SyntaxKind.ExportDeclaration,
  ts.SyntaxKind.ExportAssignment,
  ts.SyntaxKind.EmptyStatement,
]);

/**
 * What a module runs at load, as `kind at line` strings; empty for a pure module.
 *
 * @example
 * loadTimeStatements('a.ts', 'register();'); // => ['ExpressionStatement at line 1']
 */
export function loadTimeStatements(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  const found: string[] = [];
  for (const statement of file.statements) {
    const isBareImport = ts.isImportDeclaration(statement) && statement.importClause === undefined;
    const isDeclaration =
      (ts.isImportDeclaration(statement) && !isBareImport) || DECLARATION_KINDS.has(statement.kind);
    if (isDeclaration) continue;
    const { line } = file.getLineAndCharacterOfPosition(statement.getStart(file));
    found.push(`${ts.SyntaxKind[statement.kind]} at line ${line + 1}`);
  }
  return found;
}
