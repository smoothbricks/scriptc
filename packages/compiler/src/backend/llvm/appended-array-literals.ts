/* Empty array literals that are about to receive elements.
 *
 * These construct through scr_arr_new_small / scr_arr_new_ops_small, which
 * keep the first slots in the array's own block. Reserving slots for every
 * empty literal would grow the arrays that stay empty (`cond ? xs : []`,
 * `?? []`, an empty flatMap result), so reserve only where the literal
 * initializes storage that the module appends to: a local or global binding that is a push/unshift/splice
 * receiver or an indexed-write target, or a class or record field that is
 * one directly or through a binding read from it. The choice never changes
 * behavior. */

import { unitLoopCounter } from "../../ir/integer-loops.js";
import type { IrExpr, IrLocal, IrModule, IrStmt } from "../../ir/ir.js";
import { eachNodeOfKinds, type IrNodeIndex, type IrNodeKind } from "../../ir/node-index.js";
import { everyExprChild, everyStmtChild } from "../../ir/traverse.js";

const APPENDING_METHODS: ReadonlySet<string> = new Set([
  "push",
  "pushSpread",
  "unshift",
  "unshiftSpread",
  "splice",
  "spliceInsert",
]);

function isEmptyLiteral(e: IrExpr): boolean {
  return (
    e.kind === "arrayLit" &&
    e.elems.length === 0 &&
    e.capacity === undefined &&
    e.type.kind === "array"
  );
}

/** The nodes that name an appended binding or field, and the stores that
 * initialize one. */
const TARGET_KINDS: readonly IrNodeKind[] = [
  "arrIntrinsic",
  "assignExpr",
  "arraySet",
  "varDecl",
  "assign",
];
const STORE_KINDS: readonly IrNodeKind[] = [
  "assignExpr",
  "varDecl",
  "assign",
  "fieldSet",
  "recordSet",
];

export interface AppendedArrayLiteralsResult {
  readonly literals: ReadonlySet<IrExpr>;
  readonly functions: ReadonlySet<string>;
}

export function findAppendedArrayLiteralsWithFunctions(
  module: IrModule,
  index?: IrNodeIndex,
): AppendedArrayLiteralsResult {
  // Bindings are function-scoped by id; module globals are shared. Build each
  // function's local set lazily only when a scan actually visits nodes in it.
  const localsOf = new Map<string, ReadonlySet<string>>();
  let currentFn = module.functions[0];
  let currentLocals: ReadonlySet<string> | undefined;
  const getLocals = (): ReadonlySet<string> => {
    if (currentLocals !== undefined) return currentLocals;
    const fn = currentFn!;
    let set = localsOf.get(fn.name);
    if (set === undefined) {
      const built = new Set<string>();
      for (let i = 0; i < fn.locals.length; i++) built.add(fn.locals[i]!.id);
      for (let i = 0; i < fn.params.length; i++) built.add(fn.params[i]!.localId);
      localsOf.set(fn.name, built);
      set = built;
    }
    currentLocals = set;
    return set;
  };
  const bindingKey = (fnName: string, localId: string): string =>
    getLocals().has(localId) ? `${fnName}\0${localId}` : localId;
  const fieldKey = (owner: string, field: string): string => `${owner}.${field}`;

  const fieldOf = (e: IrExpr | null): string | null =>
    e?.kind === "fieldGet"
      ? fieldKey(e.className, e.field)
      : e?.kind === "recordGet"
        ? fieldKey(e.shapeId, e.field)
        : null;
  const appendedBindings = new Set<string>();
  const appendedFields = new Set<string>();
  // Bindings that hold a field's array (`const d = this.d; d.push(x)`, and
  // the receiver temporaries the frontend introduces) append to the field.
  const fieldAliases = new Map<string, string[]>();
  const noteAlias = (fnName: string, localId: string, value: IrExpr | null): void => {
    const field = fieldOf(value);
    if (field === null) return;
    const key = bindingKey(fnName, localId);
    let list = fieldAliases.get(key);
    if (list === undefined) fieldAliases.set(key, (list = []));
    list.push(field);
  };
  const noteTarget = (fnName: string, target: IrExpr): void => {
    if (target.kind === "varRef") appendedBindings.add(bindingKey(fnName, target.localId));
    const field = fieldOf(target);
    if (field !== null) appendedFields.add(field);
  };
  const targets = index?.scan(TARGET_KINDS);
  const visitTarget = (node: IrExpr | IrStmt): void => {
    const fnName = currentFn!.name;
    if (node.kind === "arrIntrinsic" && APPENDING_METHODS.has(node.method))
      noteTarget(fnName, node.receiver);
    else if (node.kind === "assignExpr") noteAlias(fnName, node.localId, node.value);
    else if (node.kind === "arraySet") noteTarget(fnName, node.arr);
    else if (node.kind === "varDecl") noteAlias(fnName, node.localId, node.init);
    else if (node.kind === "assign") noteAlias(fnName, node.localId, node.value);
  };
  for (const fn of module.functions) {
    currentFn = fn;
    currentLocals = undefined;
    eachNodeOfKinds(fn, targets, visitTarget);
  }
  for (const binding of appendedBindings)
    for (const field of fieldAliases.get(binding) ?? []) appendedFields.add(field);

  const result = new Set<IrExpr>();
  const functions = new Set<string>();
  if (appendedBindings.size === 0 && appendedFields.size === 0) {
    return { literals: result, functions };
  }
  const consider = (fnName: string, value: IrExpr | null, appended: boolean): void => {
    if (value && appended && isEmptyLiteral(value)) {
      result.add(value);
      functions.add(fnName);
    }
  };
  const stores = index?.scan(STORE_KINDS);
  const visitStore = (node: IrExpr | IrStmt): void => {
    const fnName = currentFn!.name;
    if (node.kind === "assignExpr")
      consider(fnName, node.value, appendedBindings.has(bindingKey(fnName, node.localId)));
    else if (node.kind === "varDecl")
      consider(fnName, node.init, appendedBindings.has(bindingKey(fnName, node.localId)));
    else if (node.kind === "assign")
      consider(fnName, node.value, appendedBindings.has(bindingKey(fnName, node.localId)));
    else if (node.kind === "fieldSet")
      consider(fnName, node.value, appendedFields.has(fieldKey(node.className, node.field)));
    else if (node.kind === "recordSet")
      consider(fnName, node.value, appendedFields.has(fieldKey(node.shapeId, node.field)));
  };
  for (const fn of module.functions) {
    currentFn = fn;
    currentLocals = undefined;
    eachNodeOfKinds(fn, stores, visitStore);
  }
  return { literals: result, functions };
}

export function findAppendedArrayLiterals(
  module: IrModule,
  index?: IrNodeIndex,
): ReadonlySet<IrExpr> {
  return findAppendedArrayLiteralsWithFunctions(module, index).literals;
}

/** The capacity an empty literal is constructed with: `length`, evaluated
 * just before the construction, and the capacity hint the construction
 * consumes when one gave it. */
export interface ReservedLength {
  literal: IrExpr;
  length: IrExpr;
  hint: (IrStmt & { kind: "arraySetLength" }) | null;
}

/** `const xs = []` directly followed by a capacity hint for `xs` (an
 * `arraySetLength` with `reserve`) whose length reads only literals and
 * other locals: the literal can be constructed with that capacity, and the
 * hint then has nothing left to do. */
export function reservedArrayLength(stmts: readonly IrStmt[], i: number): ReservedLength | null {
  const decl = stmts[i];
  const next = stmts[i + 1];
  if (decl?.kind !== "varDecl" || decl.init === null || !isEmptyLiteral(decl.init)) return null;
  if (next?.kind !== "arraySetLength" || next.reserve !== true) return null;
  if (next.arr.kind !== "varRef" || next.arr.localId !== decl.localId) return null;
  return plainLength(next.length, decl.localId)
    ? { literal: decl.init, length: next.length, hint: next }
    : null;
}

function plainLength(e: IrExpr, array: string): boolean {
  switch (e.kind) {
    case "numLit":
      return true;
    case "varRef":
      return e.localId !== array;
    case "bin":
      return plainLength(e.left, array) && plainLength(e.right, array);
    case "ternary":
      return (
        plainLength(e.cond, array) && plainLength(e.then, array) && plainLength(e.else_, array)
      );
    default:
      return false;
  }
}

/** `const xs = []` directly followed by a loop that counts `i` from 0 by 1
 * while `i < n` and appends to `xs` once per iteration: one `xs.push(v)`
 * among the statements of its body, no other mention of `xs` in the loop,
 * and no `break` or `continue` that ends the loop or skips the rest of an
 * iteration. Unless the function returns or throws first, `xs` holds `n`
 * elements after the loop, so the literal can be constructed with capacity
 * for them instead of growing at each power of two.
 *
 * `n` is a plain length (plainLength) or the `length` of an array or byte
 * view that a local holds or that field reads reach from one, and names
 * neither `xs` nor `i`. Reading it once more before the construction has no
 * effect, and the counter's declaration between the two changes nothing it
 * reads. The capacity never changes behavior. */
export function appendingLoopLength(
  stmts: readonly IrStmt[],
  i: number,
  locals: ReadonlyMap<string, IrLocal>,
): ReservedLength | null {
  const decl = stmts[i];
  const loop = stmts[i + 1];
  if (decl?.kind !== "varDecl" || decl.init === null || !isEmptyLiteral(decl.init)) return null;
  if (loop?.kind !== "for") return null;
  const counted = unitLoopCounter(loop, locals);
  if (counted === null) return null;
  const xs = decl.localId;
  const length = counted.limit;
  const viewLength =
    (length.kind === "arrIntrinsic" || length.kind === "bytesIntrinsic") &&
    length.method === "length" &&
    length.args.length === 0 &&
    fieldPath(length.receiver);
  if (!(viewLength || plainLength(length, xs))) return null;
  if (mentions(length, new Set([xs, counted.localId]), null)) return null;
  let receiver: IrExpr | null = null;
  for (const s of loop.body) {
    if (s.kind !== "exprStmt" || s.expr.kind !== "arrIntrinsic" || s.expr.method !== "push")
      continue;
    if (s.expr.receiver.kind !== "varRef" || s.expr.receiver.localId !== xs) continue;
    if (receiver !== null || s.expr.args.length !== 1) return null;
    receiver = s.expr.receiver;
  }
  if (receiver === null || stmtMentions(loop, new Set([xs]), receiver)) return null;
  if (loop.body.some((s) => leavesIteration(s, false, false))) return null;
  return { literal: decl.init, length, hint: null };
}

/** A local, or a field read from one. */
function fieldPath(e: IrExpr): boolean {
  return (
    e.kind === "varRef" || ((e.kind === "fieldGet" || e.kind === "recordGet") && fieldPath(e.obj))
  );
}

/** Whether `e` reads, captures or assigns one of `ids` anywhere but at
 * `skip`. */
function mentions(root: IrExpr, ids: ReadonlySet<string>, skip: IrExpr | null): boolean {
  const noMentionExpr = (e: IrExpr): boolean => {
    if (e === skip) return true;
    if ((e.kind === "varRef" || e.kind === "incDec" || e.kind === "assignExpr") && ids.has(e.localId))
      return false;
    if (e.kind === "closure") {
      for (let i = 0; i < e.captures.length; i++) if (ids.has(e.captures[i]!)) return false;
    }
    return everyExprChild(e, noMentionExpr, noMentionStmt);
  };
  const noMentionStmt = (s: IrStmt): boolean => {
    if ((s.kind === "varDecl" || s.kind === "assign" || s.kind === "forOf") && ids.has(s.localId))
      return false;
    return everyStmtChild(s, noMentionExpr, noMentionStmt);
  };
  return !noMentionExpr(root);
}

function stmtMentions(root: IrStmt, ids: ReadonlySet<string>, skip: IrExpr | null): boolean {
  const noMentionExpr = (e: IrExpr): boolean => {
    if (e === skip) return true;
    if ((e.kind === "varRef" || e.kind === "incDec" || e.kind === "assignExpr") && ids.has(e.localId))
      return false;
    if (e.kind === "closure") {
      for (let i = 0; i < e.captures.length; i++) if (ids.has(e.captures[i]!)) return false;
    }
    return everyExprChild(e, noMentionExpr, noMentionStmt);
  };
  const noMentionStmt = (s: IrStmt): boolean => {
    if ((s.kind === "varDecl" || s.kind === "assign" || s.kind === "forOf") && ids.has(s.localId))
      return false;
    return everyStmtChild(s, noMentionExpr, noMentionStmt);
  };
  return !noMentionStmt(root);
}

const alwaysTrue = (): boolean => true;

/** Whether a `break` or `continue` in `s` ends the loop whose body holds it
 * or skips the rest of its iteration: a labeled one anywhere, an unlabeled
 * `continue` outside nested loops, an unlabeled `break` outside nested
 * loops and switches. */
function leavesIteration(root: IrStmt, nestedLoop: boolean, nestedSwitch: boolean): boolean {
  const noLeave00 = (s: IrStmt): boolean => {
    if (s.kind === "break" || s.kind === "continue") return false;
    if (s.kind === "for" || s.kind === "forOf" || s.kind === "while" || s.kind === "doWhile")
      return everyStmtChild(s, alwaysTrue, noLeave10);
    if (s.kind === "switch") return everyStmtChild(s, alwaysTrue, noLeave01);
    return everyStmtChild(s, alwaysTrue, noLeave00);
  };
  const noLeave10 = (s: IrStmt): boolean => {
    if (s.kind === "break" || s.kind === "continue") return s.label === undefined;
    return everyStmtChild(s, alwaysTrue, noLeave10);
  };
  const noLeave01 = (s: IrStmt): boolean => {
    if (s.kind === "break") return s.label === undefined;
    if (s.kind === "continue") return false;
    if (s.kind === "for" || s.kind === "forOf" || s.kind === "while" || s.kind === "doWhile")
      return everyStmtChild(s, alwaysTrue, noLeave10);
    return everyStmtChild(s, alwaysTrue, noLeave01);
  };
  if (nestedLoop) return !noLeave10(root);
  if (nestedSwitch) return !noLeave01(root);
  return !noLeave00(root);
}
