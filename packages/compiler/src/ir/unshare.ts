import type { IrExpr, IrFunction, IrModule, IrStmt } from "./ir.js";
import { reparseExpr, reparseStmt } from "./serialize.js";
import { everyStmtList, mapExprChildren, mapStmtChildren } from "./traverse.js";

function identityExpr(node: IrExpr): IrExpr {
  return node;
}

function identityStmt(node: IrStmt): IrStmt {
  return node;
}

/** High-water caps for non-embed processes (e.g. long-running test runners)
 * that never invoke `clearUnshareWeakSets()`. */
const UNSHARED_MODULES_MAX = 64;
const UNSHARED_FUNCTIONS_MAX = 65536;

/** Give every occurrence of an executable node its own object.
 *
 * Lowering helpers may place one node at several sites (a binding's varRef
 * read in a loop condition and in its body, a shared `break`). Analyses key
 * their facts by node identity (integer ranges, int32 write proofs, borrow
 * and lifetime facts), so a shared node carries one fact for all of its
 * sites: integer ranges keep the join, which loses what one site proves. A
 * serialized module gives every occurrence its own node; this makes the
 * in-memory module equivalent, so analyses and emission behave the same on
 * a module lowered in memory and on one read back from its artifact.
 * Functions without a repeated node are kept as they are; the input is
 * never mutated. */
const unsharedModules = new Set<IrModule>();
const unsharedFunctions = new Set<IrFunction>();

/** Releases all entries in `unshare.ts` caches so RC/GC can reclaim dead IR
 * modules and functions across embed sessions. */
export function clearUnshareWeakSets(): void {
  unsharedModules.clear();
  unsharedFunctions.clear();
}

/** Marks `fn` as holding freshly-constructed, disjoint nodes (for example,
 * decoded from a binary or JSON unit record) so `unshareNodes` and
 * `unshareAcrossFunctions` skip walking it. */
export function markFunctionUnshared(fn: IrFunction): void {
  if (unsharedFunctions.size >= UNSHARED_FUNCTIONS_MAX) unsharedFunctions.clear();
  unsharedFunctions.add(fn);
}

/** Clears the disjoint-nodes mark on `fn` when a pass splices statements into
 * its body in place. */
export function unmarkFunctionUnshared(fn: IrFunction): void {
  unsharedFunctions.delete(fn);
}

export function unshareNodes(mod: IrModule): IrModule {
  if (unsharedModules.has(mod)) return mod;
  const seenExpr = new Set<IrExpr>();
  const seenStmt = new Set<IrStmt>();
  const repeatedExpr = new Set<IrExpr>();
  const repeatedStmt = new Set<IrStmt>();
  const affected = new Set<IrFunction>();
  let current: IrFunction | null = null;
  // A repeated node marks the function holding the later occurrence. Its
  // subtree is walked again, so every node under it is repeated as well.
  const findVisitor = {
    expr: (node: IrExpr): boolean => {
      if (!seenExpr.has(node)) seenExpr.add(node);
      else {
        repeatedExpr.add(node);
        if (current !== null) affected.add(current);
      }
      return true;
    },
    stmt: (node: IrStmt): boolean => {
      if (!seenStmt.has(node)) seenStmt.add(node);
      else {
        repeatedStmt.add(node);
        if (current !== null) affected.add(current);
      }
      return true;
    },
  };
  const seenFn = new Set<IrFunction>();
  for (const fn of mod.functions) {
    if (unsharedFunctions.has(fn) && !seenFn.has(fn)) {
      seenFn.add(fn);
      continue;
    }
    seenFn.add(fn);
    current = fn;
    everyStmtList(fn.body, findVisitor);
  }
  current = null;
  if (affected.size === 0) {
    if (unsharedModules.size >= UNSHARED_MODULES_MAX) unsharedModules.clear();
    unsharedModules.add(mod);
    return mod;
  }
  // Rebuilding a function copies every node that has children; a repeated
  // childless node gets its own shallow copy at each of its sites there.
  // Both kinds of copy keep sharing the type and location objects.
  let exprCb: (node: IrExpr) => IrExpr = identityExpr;
  let stmtCb: (node: IrStmt) => IrStmt = identityStmt;
  exprCb = (node: IrExpr): IrExpr => {
    const copy = mapExprChildren(node, exprCb, stmtCb);
    return copy !== node || !repeatedExpr.has(node) ? copy : copyChildlessExpr(node);
  };
  stmtCb = (node: IrStmt): IrStmt => {
    const copy = mapStmtChildren(node, exprCb, stmtCb);
    return copy !== node || !repeatedStmt.has(node) ? copy : copyChildlessStmt(node);
  };
  let functions: IrFunction[];
  try {
    functions = mod.functions.map((fn) =>
      affected.has(fn) ? { ...fn, body: fn.body.map(stmtCb) } : fn,
    );
  } finally {
    exprCb = identityExpr;
    stmtCb = identityStmt;
  }
  const result: IrModule = {
    ...mod,
    functions,
  };
  if (unsharedModules.size >= UNSHARED_MODULES_MAX) unsharedModules.clear();
  unsharedModules.add(result);
  return result;
}

/** A shallow copy of a node that mapExprChildren returns unchanged. Each
 * case spreads one node kind, so the copy is a plain record copy of that
 * kind. Any other kind is copied through the encoding. */
function copyChildlessExpr(node: IrExpr): IrExpr {
  switch (node.kind) {
    case "varRef":
      return { ...node };
    case "strLit":
      return { ...node };
    case "numLit":
      return { ...node };
    case "boolLit":
      return { ...node };
    case "unitLit":
      return { ...node };
    case "closure":
      return { ...node };
    case "moduleNsRef":
      return { ...node };
    case "incDec":
      return { ...node };
    case "chainRecv":
      return { ...node };
    case "regexLit":
      return { ...node };
    case "templateStrings":
      return { ...node };
    case "setNew":
      return { ...node };
    case "mapNew":
      return { ...node };
    case "dynObjLit":
      return { ...node };
    case "selfRef":
      return { ...node };
    case "promiseWithResolvers":
      return { ...node };
    case "classRef":
      return { ...node };
    case "fieldAbsent":
      return { ...node };
    default:
      return reparseExpr(node);
  }
}

/** A shallow copy of a statement that mapStmtChildren returns unchanged,
 * one case per kind as in copyChildlessExpr. */
function copyChildlessStmt(node: IrStmt): IrStmt {
  switch (node.kind) {
    case "break":
      return { ...node };
    case "continue":
      return { ...node };
    case "runtimeFence":
      return { ...node };
    case "rethrow":
      return { ...node };
    default:
      return reparseStmt(node);
  }
}

/** Gives each function its own nodes where a node is held by more than one
 * function, writing the copies back into the functions' bodies. Settling a
 * shared helper's locations rewrites nodes in place: a node the helper holds
 * together with another function would carry the helper's location into that
 * function, and a record-decoded copy of the function would not, so the two
 * builds of one program would differ. Node sharing inside one function is
 * kept; analyses may rely on it. */
export function unshareAcrossFunctions(functions: readonly IrFunction[]): void {
  const ownerExpr = new Map<IrExpr, number>();
  const ownerStmt = new Map<IrStmt, number>();
  const repeatedExpr = new Set<IrExpr>();
  const repeatedStmt = new Set<IrStmt>();
  const affected = new Set<number>();
  let currentIndex = 0;
  const findVisitor = {
    expr: (node: IrExpr): boolean => {
      const first = ownerExpr.get(node);
      if (first === undefined) ownerExpr.set(node, currentIndex);
      else if (first !== currentIndex) {
        repeatedExpr.add(node);
        affected.add(currentIndex);
      }
      return true;
    },
    stmt: (node: IrStmt): boolean => {
      const first = ownerStmt.get(node);
      if (first === undefined) ownerStmt.set(node, currentIndex);
      else if (first !== currentIndex) {
        repeatedStmt.add(node);
        affected.add(currentIndex);
      }
      return true;
    },
  };
  const seenFn = new Set<IrFunction>();
  for (let index = 0; index < functions.length; index++) {
    const fn = functions[index]!;
    if (unsharedFunctions.has(fn) && !seenFn.has(fn)) {
      seenFn.add(fn);
      continue;
    }
    seenFn.add(fn);
    currentIndex = index;
    everyStmtList(fn.body, findVisitor);
  }
  if (affected.size === 0) return;
  let exprCb: (node: IrExpr) => IrExpr = identityExpr;
  let stmtCb: (node: IrStmt) => IrStmt = identityStmt;
  exprCb = (node: IrExpr): IrExpr => {
    const copy = mapExprChildren(node, exprCb, stmtCb);
    return copy !== node || !repeatedExpr.has(node) ? copy : copyChildlessExpr(node);
  };
  stmtCb = (node: IrStmt): IrStmt => {
    const copy = mapStmtChildren(node, exprCb, stmtCb);
    return copy !== node || !repeatedStmt.has(node) ? copy : copyChildlessStmt(node);
  };
  try {
    for (const index of affected) {
      const fn = functions[index]!;
      fn.body = fn.body.map(stmtCb);
    }
  } finally {
    exprCb = identityExpr;
    stmtCb = identityStmt;
  }
}
