/* Whether the program reads util.inspect's function value.
 *
 * Node's inspect, format and console renderings read three tables live on
 * every call: `util.inspect.defaultOptions` supplies the options a call
 * does not give, and `util.inspect.styles`/`util.inspect.colors` supply the
 * SGR codes of a colored leaf. The compiler folds inspects of typed values
 * into their exact text at build time, which bakes those tables' built-in
 * contents. That is Node's behavior for a program that cannot change them,
 * and wrong for one that can.
 *
 * A program can only reach the tables through util.inspect's function
 * value: either a member access (`inspect.defaultOptions.depth = 1`,
 * `inspect.colors.yellow = [101, 102]`, `inspect.styles`), or the value in
 * any other position (a store, a call argument, a destructuring target),
 * from which the tables can be reached later. Reading `inspect.custom` is
 * not such a use (a symbol read reaches no table), and a direct call
 * (`inspect(value)`) does not read the value at all.
 *
 * So one occurrence decides for the whole program: this census finds it,
 * and every static rendering then routes through the runtime, which reads
 * the tables per call. A program without one keeps the folded renderings
 * byte for byte.
 *
 * The census resolves the value by symbol (an import binding of "util", a
 * namespace import's `inspect` member, a CommonJS require binding), never
 * by the spelling of an identifier. A value aliased through an untyped
 * binding (`const i = inspect as any`) is still a read of the value at the
 * alias, which the census counts. */
import * as ts from "../ts7/adapter.js";
import { withoutParenthesesTypeWrappers } from "../outer-expressions.js";
import { canonicalBuiltinModule } from "../program.js";
import type { Lowerer } from "./lowerer.js";

/** Whether the program reads util.inspect's function value anywhere, so a
 * static inspect rendering could disagree with the tables it reads at run
 * time. Cached on the lowerer (Lowerer.inspectTablesTouched). */
export function programTouchesInspectTables(lowerer: Lowerer): boolean {
  const known = lowerer.inspectTablesTouched;
  if (known !== null) return known;
  const touched = census(lowerer);
  lowerer.inspectTablesTouched = touched;
  return touched;
}

/** Whether `expr` is util.inspect's function value: the binding a named
 * import of `inspect` from "util" declares (also through CommonJS require
 * spellings), or the `inspect` member of the util module namespace. */
function isInspectValue(lowerer: Lowerer, expr: ts.Expression): boolean {
  const value = withoutParenthesesTypeWrappers(expr);
  if (ts.isIdentifier(value)) {
    const binding = lowerer.builtinImportOf(value);
    return binding !== null && binding.module === "util" && binding.member === "inspect";
  }
  if (ts.isPropertyAccessExpression(value) && value.name.text === "inspect")
    return lowerer.builtinNamespaceModuleOf(value.expression) === "util";
  return false;
}

/** Whether an occurrence of the inspect value cannot reach a table: the
 * callee of a direct call, a declaration (an import specifier, a binding
 * name), a type query, or the base of a `.custom` read. */
function unreachableUse(node: ts.Node): boolean {
  const parent = node.parent;
  if (parent === undefined) return false;
  if (ts.isCallExpression(parent) && parent.expression === node) return true;
  if (
    ts.isImportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isExportSpecifier(parent)
  )
    return true;
  if (ts.isBindingElement(parent) && parent.name === node) return true;
  if (
    ts.isPropertyAccessExpression(parent) &&
    parent.expression === node &&
    parent.name.text === "custom"
  )
    return true;
  for (let p: ts.Node | undefined = parent; p !== undefined; p = p.parent)
    if (ts.isTypeQueryNode(p)) return true;
  return false;
}

/** Collects the local identifier names that ESM imports in `file` could bind to
 * `util.inspect` (either directly from `"util"`/`"node:util"` or through a
 * non-builtin re-export facade). Returns `null` when the file mentions
 * `"require"`, so CommonJS require/destructuring bindings fall back to checking
 * identifiers directly. */
function candidateInspectIdentifierNames(
  file: ts.SourceFile,
  hasInspect: boolean,
): Set<string> | null {
  if (ts.sourceTextIncludes(file, "require")) return null;
  const names = new Set<string>();
  const statements = file.statements.nodes;
  for (let i = 0; i < statements.length; i++) {
    const stmt = statements[i];
    if (stmt === undefined || !ts.isImportDeclaration(stmt)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    const spec = stmt.moduleSpecifier.text;
    const builtin = canonicalBuiltinModule(spec);
    if (builtin === "util") {
      const elements = bindings.elements.nodes;
      for (let j = 0; j < elements.length; j++) {
        const el = elements[j];
        if (el === undefined) continue;
        const imported = el.propertyName !== undefined ? el.propertyName.text : el.name.text;
        if (imported === "inspect") names.add(el.name.text);
      }
    } else if (builtin === null && (hasInspect || spec.includes("util"))) {
      const elements = bindings.elements.nodes;
      for (let j = 0; j < elements.length; j++) {
        const el = elements[j];
        if (el !== undefined) names.add(el.name.text);
      }
    }
  }
  return names;
}

/** Whether a single source file reads `util.inspect`'s function value in a
 * position that can reach its tables. Used by both whole-program `census` and
 * per-file `front-facts` caching. */
export function fileTouchesInspectTables(lowerer: Lowerer, file: ts.SourceFile): boolean {
  if (file.isDeclarationFile) return false;
  const hasUtil = ts.sourceTextIncludes(file, "util");
  const hasInspect = ts.sourceTextIncludes(file, "inspect");
  if (!hasUtil && !hasInspect) return false;
  const candidates = candidateInspectIdentifierNames(file, hasInspect);
  if (candidates !== null && candidates.size === 0 && !hasInspect) return false;
  let found = false;
  // The walk is iterative: an expression nested thousands of levels deep
  // must not overflow the JS stack before the expression lowering's own
  // named depth fence can fire.
  ts.walkPreorderNodes(file, (node) => {
    if (ts.isIdentifier(node)) {
      if (candidates !== null) {
        if (!candidates.has(node.text)) return undefined;
      } else if (!hasUtil && node.text !== "inspect") {
        return undefined;
      }
      if (!unreachableUse(node) && isInspectValue(lowerer, node)) {
        found = true;
        return "stop";
      }
      return undefined;
    }
    if (
      hasInspect &&
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "inspect" &&
      !unreachableUse(node) &&
      isInspectValue(lowerer, node)
    ) {
      found = true;
      return "stop";
    }
    return undefined;
  });
  return found;
}

/** Whether any source file of the program reads the inspect value in a
 * position that can reach its tables. */
function census(lowerer: Lowerer): boolean {
  // Implementation files only: a declaration writes no expression, and the
  // narrower call never fetches a declaration's syntax tree.
  for (const file of lowerer.program.getImplementationSourceFiles()) {
    if (fileTouchesInspectTables(lowerer, file)) return true;
  }
  return false;
}
