/* The one-hop value provenance the optional-element scan follows for a local
 * binding: its declaration's initializer and every value a later write can
 * store. A `let` reassigned from several places contributes each one, so a
 * regex split result's possible-undefined entries stay with that value
 * whether the binding took it in the declaration or from an assignment.
 * The facts are cached per declaring file, with one walk for every binding
 * the scan asks about.
 *
 * This module reads only the AST and a symbol resolver, and imports nothing
 * from the lowering: a file's index is shared by every query and the scan
 * runs inside the program's own lowering. */

import * as ts from "../ts7/adapter.js";

export interface BindingSourceFacts {
  /** Expressions the binding's value can be: the declaration's initializer
   * and each plain or nullish assignment's right-hand side. */
  values: ts.Expression[];
  /** A write whose value is not one of `values` (a compound assignment,
   * ++/--, a for-of/for-in head, a destructuring target). */
  unknown: boolean;
}

let byFile = new WeakMap<ts.SourceFile, Map<ts.Symbol, BindingSourceFacts>>();

/** Releases cached per-file binding source facts between embed sessions. */
export function clearBindingSourceCaches(): void {
  byFile = new WeakMap<ts.SourceFile, Map<ts.Symbol, BindingSourceFacts>>();
}

export type PrefetchSymbols = (nodes: readonly ts.Node[]) => void;

const KINDS_BINDING_SOURCES = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.VariableDeclaration,
  ts.SyntaxKind.BinaryExpression,
  ts.SyntaxKind.PrefixUnaryExpression,
  ts.SyntaxKind.PostfixUnaryExpression,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.ForInStatement,
]);

/** The values the local binding `ident` names can hold, or null when it is
 * not a single-identifier variable declaration (a parameter, a destructured
 * binding, an import, an unresolvable name). */
export function bindingSourceFacts(
  resolve: (ident: ts.Identifier) => ts.Symbol | null | undefined,
  ident: ts.Identifier,
  prefetch?: PrefetchSymbols,
): BindingSourceFacts | null {
  const symbol = resolve(ident);
  const decl = symbol === null || symbol === undefined ? undefined : symbol.valueDeclaration;
  if (symbol === null || symbol === undefined || decl === undefined) return null;
  if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name)) return null;
  const file = ts.getSourceFileOfNode(decl);
  let index = byFile.get(file);
  if (index === undefined) {
    index = indexBindings(file, resolve, prefetch);
    byFile.set(file, index);
  }
  return index.get(symbol) ?? null;
}

function indexBindings(
  file: ts.SourceFile,
  resolve: (ident: ts.Identifier) => ts.Symbol | null | undefined,
  prefetch?: PrefetchSymbols,
): Map<ts.Symbol, BindingSourceFacts> {
  const index = new Map<ts.Symbol, BindingSourceFacts>();
  const facts = (symbol: ts.Symbol): BindingSourceFacts => {
    let entry = index.get(symbol);
    if (entry === undefined) {
      entry = { values: [], unknown: false };
      index.set(symbol, entry);
    }
    return entry;
  };
  const targets: ts.Identifier[] = [];
  const values: (ts.Expression | null)[] = [];
  const recordTarget = (target: ts.Expression, rhs: ts.Expression | null): void => {
    let value = target;
    while (ts.isParenthesizedExpression(value)) value = value.expression;
    if (ts.isIdentifier(value)) {
      targets.push(value);
      values.push(rhs);
      return;
    }
    if (!ts.isArrayLiteralExpression(value) && !ts.isObjectLiteralExpression(value)) return;
    ts.walkPreorderNodes(value, (node) => {
      if (ts.isIdentifier(node)) {
        targets.push(node);
        values.push(null);
        return "skip";
      }
      return undefined;
    });
  };
  ts.walkPreorderNodes(
    file,
    (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined
      ) {
        targets.push(node.name);
        values.push(assignedValue(node.initializer));
      } else if (ts.isBinaryExpression(node)) {
        const operator = node.operatorToken.kind;
        if (operator < ts.SyntaxKind.FirstAssignment || operator > ts.SyntaxKind.LastAssignment) {
          return undefined;
        }
        const target = withoutParens(node.left);
        if (ts.isIdentifier(target)) {
          if (
            operator === ts.SyntaxKind.EqualsToken ||
            operator === ts.SyntaxKind.QuestionQuestionEqualsToken ||
            operator === ts.SyntaxKind.BarBarEqualsToken ||
            operator === ts.SyntaxKind.AmpersandAmpersandEqualsToken
          ) {
            targets.push(target);
            values.push(assignedValue(node.right));
          } else {
            targets.push(target);
            values.push(null);
          }
        } else if (ts.isArrayLiteralExpression(target) || ts.isObjectLiteralExpression(target)) {
          recordTarget(target, null);
        }
      } else if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken ||
          node.operator === ts.SyntaxKind.MinusMinusToken)
      ) {
        recordTarget(node.operand as ts.Expression, null);
      } else if (
        (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
        !ts.isVariableDeclarationList(node.initializer)
      ) {
        recordTarget(node.initializer as ts.Expression, null);
      }
      return undefined;
    },
    KINDS_BINDING_SOURCES,
  );
  if (prefetch !== undefined && targets.length > 0) prefetch(targets);
  for (let i = 0; i < targets.length; i++) {
    const symbol = resolve(targets[i]!);
    if (symbol === null || symbol === undefined) continue;
    const rhs = values[i];
    if (rhs !== null && rhs !== undefined) facts(symbol).values.push(rhs);
    else facts(symbol).unknown = true;
  }
  return index;
}

/** `x = y = expr` assigns `expr` to both bindings: follow the chain so a
 * source is the value, not the inner assignment expression. */
function assignedValue(expression: ts.Expression): ts.Expression {
  let value = expression;
  for (;;) {
    value = withoutParens(value);
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.EqualsToken)
      value = value.right;
    else return value;
  }
}

function withoutParens(expression: ts.Expression): ts.Expression {
  let value = expression;
  while (ts.isParenthesizedExpression(value)) value = value.expression;
  return value;
}
