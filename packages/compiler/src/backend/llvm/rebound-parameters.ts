import type { IrExpr, IrFunction, IrStmt, IrType } from "../../ir/ir.js";
import { everyExprChild, everyStmtChild } from "../../ir/traverse.js";
import { eachNodeOfKinds, type IrNodeIndex } from "../../ir/node-index.js";

/** Assignment statements: only these rebind a parameter. */
const ASSIGN_KINDS = ["assign"] as const;

/** Parameters that keep the borrowed calling convention although the body
 * rebinds them (`source = (source as LiteralType).regularType`). The
 * incoming value stays the caller's borrow; every value the body assigns is
 * owned through a separate owner slot, which each rebinding releases and
 * replaces and which the function scope releases on every exit. Reads see
 * the parameter slot, so whole-value uses retain as for any binding.
 *
 * Only plain statement assignments qualify: expression-position writes,
 * loop and catch bindings, declarations and captures keep the ordinary
 * owned parameter. Suspending bodies and environments use the owned ABI. */
const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>();

const EMPTY_STRING_ARRAY: readonly string[] = [];

/** Purely function-local part of `findReboundParameters`: returns the parameter
 * `localId`s of `fn` that are unboxed, non-TDZ, rebound by a statement-position
 * `assign`, and never written/captured in an invalidating position. Independent
 * of `plainReference` and `excluded`, so safe to cache by `functionDigestCached`. */
export function findReboundParametersRaw(fn: IrFunction, nodes?: IrNodeIndex): readonly string[] {
  if (fn.async || fn.generator || fn.captures || fn.classCaptures || fn.params.length === 0)
    return EMPTY_STRING_ARRAY;
  const assignScan = nodes?.scan(ASSIGN_KINDS);
  if (assignScan !== undefined && nodes!.lacksKinds(fn, assignScan)) return EMPTY_STRING_ARRAY;
  const locals = new Map<string, IrFunction["locals"][number]>();
  for (let i = 0; i < fn.locals.length; i++) {
    const l = fn.locals[i]!;
    locals.set(l.id, l);
  }
  let candidates: Set<string> | null = null;
  for (let i = 0; i < fn.params.length; i++) {
    const param = fn.params[i]!;
    const local = locals.get(param.localId);
    if (local !== undefined && !local.boxed && !local.tdz) {
      if (candidates === null) candidates = new Set<string>();
      candidates.add(param.localId);
    }
  }
  if (candidates === null) return EMPTY_STRING_ARRAY;
  if (assignScan !== undefined) {
    let assigned = false;
    eachNodeOfKinds(fn, assignScan, (node) => {
      if (node.kind === "assign" && candidates!.has(node.localId)) assigned = true;
      return !assigned;
    });
    if (!assigned) return EMPTY_STRING_ARRAY;
  }
  const rebound = new Set<string>();
  const invalid = new Set<string>();
  const expr = (e: IrExpr): boolean => {
    switch (e.kind) {
      case "assignExpr":
      case "incDec":
        invalid.add(e.localId);
        break;
      case "closure":
      case "classRef":
        for (const id of e.captures ?? []) invalid.add(id);
        break;
    }
    return everyExprChild(e, expr, stmtInExpr);
  };
  const stmt = (s: IrStmt, inExpression: boolean): boolean => {
    switch (s.kind) {
      case "assign":
        if (inExpression) invalid.add(s.localId);
        else rebound.add(s.localId);
        break;
      case "varDecl":
      case "forOf":
      case "rethrow":
        invalid.add(s.localId);
        break;
      case "tryCatch":
        if (s.catchLocalId !== null) invalid.add(s.catchLocalId);
        break;
    }
    return everyStmtChild(s, expr, inExpression ? stmtInExpr : stmtOutExpr);
  };
  const stmtInExpr = (s: IrStmt): boolean => stmt(s, true);
  const stmtOutExpr = (s: IrStmt): boolean => stmt(s, false);
  for (let i = 0; i < fn.body.length; i++) stmt(fn.body[i]!, false);
  const out: string[] = [];
  for (const id of candidates) if (rebound.has(id) && !invalid.has(id)) out.push(id);
  return out.length === 0 ? EMPTY_STRING_ARRAY : out;
}

export function findReboundParameters(
  fn: IrFunction,
  plainReference: (type: IrType) => boolean,
  excluded: ReadonlySet<string>,
  /** The module's node index: a body that assigns no candidate parameter is not walked. */
  nodes?: IrNodeIndex,
): ReadonlySet<string> {
  if (fn.async || fn.generator || fn.captures || fn.classCaptures || fn.params.length === 0)
    return EMPTY_STRING_SET;
  const assignScan = nodes?.scan(ASSIGN_KINDS);
  if (assignScan !== undefined && nodes!.lacksKinds(fn, assignScan)) return EMPTY_STRING_SET;
  const locals = new Map<string, IrFunction["locals"][number]>();
  for (let i = 0; i < fn.locals.length; i++) {
    const l = fn.locals[i]!;
    locals.set(l.id, l);
  }
  let candidates: Set<string> | null = null;
  for (let i = 0; i < fn.params.length; i++) {
    const param = fn.params[i]!;
    const local = locals.get(param.localId);
    if (
      local !== undefined &&
      !local.boxed &&
      !local.tdz &&
      !excluded.has(param.localId) &&
      plainReference(param.type)
    ) {
      if (candidates === null) candidates = new Set<string>();
      candidates.add(param.localId);
    }
  }
  if (candidates === null) return EMPTY_STRING_SET;
  // A parameter is rebound only by an assignment statement to it.
  if (assignScan !== undefined) {
    let assigned = false;
    eachNodeOfKinds(fn, assignScan, (node) => {
      if (node.kind === "assign" && candidates!.has(node.localId)) assigned = true;
      return !assigned;
    });
    if (!assigned) return EMPTY_STRING_SET;
  }
  const result = new Set<string>();
  const rebound = new Set<string>();
  const invalid = new Set<string>();
  const expr = (e: IrExpr): boolean => {
    switch (e.kind) {
      case "assignExpr":
      case "incDec":
        invalid.add(e.localId);
        break;
      case "closure":
      case "classRef":
        for (const id of e.captures ?? []) invalid.add(id);
        break;
    }
    return everyExprChild(e, expr, stmtInExpr);
  };
  const stmt = (s: IrStmt, inExpression: boolean): boolean => {
    switch (s.kind) {
      case "assign":
        if (inExpression) invalid.add(s.localId);
        else rebound.add(s.localId);
        break;
      case "varDecl":
      case "forOf":
      case "rethrow":
        invalid.add(s.localId);
        break;
      case "tryCatch":
        if (s.catchLocalId !== null) invalid.add(s.catchLocalId);
        break;
    }
    return everyStmtChild(s, expr, inExpression ? stmtInExpr : stmtOutExpr);
  };
  const stmtInExpr = (s: IrStmt): boolean => stmt(s, true);
  const stmtOutExpr = (s: IrStmt): boolean => stmt(s, false);
  for (const s of fn.body) stmt(s, false);
  for (const id of candidates) if (rebound.has(id) && !invalid.has(id)) result.add(id);
  return result;
}
