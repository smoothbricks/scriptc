import { isBorrowSafeMath } from "./analysis.js";
import { functionDigestCached } from "./codec.js";
import type { IrExpr, IrFunction, IrLibFn, IrStmt } from "./ir.js";
import { eachNodeOfKinds, type IrKindScan, type IrNodeIndex, type IrNodeKind } from "./node-index.js";
import { everyExprChild, everyStmtChild } from "./traverse.js";

export interface CachedReceiverReadFactLike {
  readonly flags: number;
  readonly callees: readonly string[];
  readonly writtenLocalIds: readonly string[];
}

export interface ReceiverReadLocalFactsCache {
  readonly verify: boolean;
  getReceiverReadLocal(digest: string): CachedReceiverReadFactLike | null;
  setReceiverReadLocal(digest: string, fact: CachedReceiverReadFactLike): void;
}

const EMPTY_RR_STR_LIST: readonly string[] = [];
const WRITTEN_LOCAL_KINDS: readonly IrNodeKind[] = [
  "assign",
  "forOf",
  "tryCatch",
  "assignExpr",
  "incDec",
  "closure",
];

/** Expression kinds that run no user code of their own and never consult
 * the ambient receiver stack. Calls are admitted here and resolved through
 * the module call graph below; callValue brackets its own receiver. */
const RECEIVER_FREE_EXPRS = new Set<IrExpr["kind"]>([
  "numLit",
  "boolLit",
  "strLit",
  "unitLit",
  "varRef",
  "bin",
  "unary",
  "logical",
  "ternary",
  "seqExpr",
  "incDec",
  "fieldIncDec",
  "assignExpr",
  "toBool",
  "toString",
  "strConcat",
  "strEq",
  "strCmp",
  "nullish",
  "orDefault",
  "optChain",
  "chainRecv",
  "unionWrap",
  "unionRetype",
  "unionNarrow",
  "unionIsTag",
  "unionEq",
  "unionDisc",
  "upcast",
  "downcast",
  "dynFrom",
  "instanceOf",
  "fieldGet",
  "fieldAbsent",
  "recordGet",
  "recordHas",
  "recordLit",
  "recordClone",
  "arrayGet",
  "arrayHas",
  "arrayState",
  "arrayLit",
  "arrayNewLen",
  "selfRef",
  "closure",
  "callValue",
  "call",
  "new",
  "virtualCall",
  "libCall",
  "arrIntrinsic",
  "strIntrinsic",
  "mapIntrinsic",
  "setIntrinsic",
  "mapNew",
  "setNew",
  "bytesIntrinsic",
  "bytesNew",
  "intrinsic",
]);

const RECEIVER_FREE_STMTS = new Set<IrStmt["kind"]>([
  "varDecl",
  "assign",
  "exprStmt",
  "return",
  "if",
  "while",
  "doWhile",
  "for",
  "forOf",
  "switch",
  "block",
  "break",
  "continue",
  "fieldSet",
  "recordSet",
  "arraySet",
  "arraySetUndefined",
  "arraySetLength",
  "bytesSet",
  "throw",
  "rethrow",
  "tryCatch",
  // The deferred compile fence throws a fixed catchable Error
  // (scr_throw_error_msg_code).
  "runtimeFence",
]);

/** The kinds whose nodes the readers walk answers true for without looking
 * at them: every receiver-free statement, and the receiver-free expressions
 * other than calls, library calls, string conversions and data intrinsics. */
const TRIVIALLY_RECEIVER_FREE = new Set<string>([
  ...RECEIVER_FREE_STMTS,
  ...[...RECEIVER_FREE_EXPRS].filter(
    (kind) =>
      kind !== "call" &&
      kind !== "new" &&
      kind !== "virtualCall" &&
      kind !== "libCall" &&
      kind !== "toString" &&
      kind !== "arrIntrinsic" &&
      kind !== "strIntrinsic" &&
      kind !== "mapIntrinsic" &&
      kind !== "setIntrinsic" &&
      kind !== "bytesIntrinsic" &&
      kind !== "bytesNew" &&
      kind !== "intrinsic",
  ),
]);

/** Runtime library calls beyond scalar Math that only compute or build and
 * park a native error: the f64[] folds behind Math.max/min(...xs),
 * `new Error(message)` (scr_error_new), and the checked-read TypeError
 * (scr_throw_node_coded). */
const RECEIVER_FREE_LIB_FNS = new Set<IrLibFn>([
  "math.maxArr",
  "math.minArr",
  "error.new",
  "error.nodeThrow",
  "perf.now",
  "atomics.op",
]);

/** Intrinsics that only check a flag or switch the current lifetime
 * region: the module binding check (which throws a fixed ReferenceError)
 * and the LifetimeRegion operations. */
const RECEIVER_FREE_INTRINSICS = new Set<string>([
  "module.tdzCheck",
  "region.create",
  "region.enter",
  "region.leave",
  "region.release",
]);

function primitiveOperand(e: IrExpr): boolean {
  const kind = e.type.kind;
  return kind === "string" || kind === "f64" || kind === "bool";
}

/** A dynamic value boxed from a primitive, which converts to a string
 * without user code. */
function primitiveDynOperand(e: IrExpr): boolean {
  if (e.kind !== "dynFrom") return false;
  const kind = e.value.type.kind;
  return kind === "string" || kind === "f64" || kind === "bool" || kind === "undefinedT";
}

/** Whether a library call runs no user code: scalar Math, the members
 * above, `new Error(message, options)` over a primitive message without an
 * options object, and string and number members over primitive operands. */
function receiverFreeLibCall(e: Extract<IrExpr, { kind: "libCall" }>): boolean {
  if (isBorrowSafeMath(e.fn) || RECEIVER_FREE_LIB_FNS.has(e.fn)) return true;
  if (e.fn === "error.newOptions") return e.args.every(primitiveDynOperand);
  if (e.fn.startsWith("string.") || e.fn.startsWith("num.")) return e.args.every(primitiveOperand);
  if (e.fn.startsWith("bigint.")) return true;
  return false;
}

/** Typed container and string operations. Their runtime paths compare and
 * copy values but never call back into compiled code, as long as no
 * operand is a function or a checked value. */
/** Operands of a data intrinsic (receiver first), or null when `e` is not
 * one. A switch over the kinds keeps this inside the self-hosted subset,
 * which has no `in` on IR expression unions. */
function dataIntrinsicOperands(e: IrExpr): IrExpr[] | null {
  switch (e.kind) {
    case "arrIntrinsic":
    case "strIntrinsic":
    case "mapIntrinsic":
    case "setIntrinsic":
    case "bytesIntrinsic":
      return [e.receiver, ...e.args];
    // A typed source is copied element by element; a dynamic one may be an
    // iterable whose iterator is user code.
    case "bytesNew":
      return e.source === null ? [] : [e.source];
    case "mapNew":
    case "setNew":
      return [];
    default:
      return null;
  }
}

function opaqueOperand(e: IrExpr): boolean {
  const kind = e.type.kind;
  return kind === "func" || kind === "dyn" || kind === "caught";
}

/** The functions that may observe the ambient receiver stack when entered
 * without a fresh binding: the JS `this` read (libCall dyn.this), async and
 * generator creation (which snapshot it), checked-value operations,
 * diagnostics-channel stores, and anything outside the admitted kinds; then
 * every function that can reach one through a direct call, constructor or
 * virtual dispatch (a backward reachability fixpoint, so recursion such as
 * a tree walker's `evaluate` resolves exactly). A known callback outside
 * this set needs no receiver bracket. */
export class AmbientReceiverReaders {
  private readers: Set<string> | null = null;
  private byMethod: Map<string, string[]> | null = null;

  constructor(
    private readonly functions: ReadonlyMap<string, IrFunction>,
    /** The module's node index, read instead of walking the bodies it holds. */
    private readonly nodes?: IrNodeIndex,
    private readonly localFactsCache?: ReceiverReadLocalFactsCache,
  ) {}

  /** Precomputes receiver reader sets so concurrent workers read without
   * mutating lazy fields. */
  prewarm(): void {
    this.compute();
    this.methods();
  }

  /** Returns a prewarmed copy without the un-cloned `IrNodeIndex` reference so
   * `scr_pin` never walks main-thread scan caches through `receiverReaders`. */
  cloneForWorker(): AmbientReceiverReaders {
    const readers = this.compute();
    const byMethod = this.methods();
    const copy = new AmbientReceiverReaders(this.functions);
    copy.readers = readers;
    copy.byMethod = byMethod;
    return copy;
  }

  ignores(fn: IrFunction): boolean {
    if (fn.async || fn.generator) return false;
    return !this.compute().has(fn.name);
  }

  /** A signature adapter body that observes the ambient receiver only by
   * forwarding it, unchanged, to the original it captures (a callValue on
   * that capture whose receiver is the plain `this` read). Such an adapter
   * ignores the receiver exactly when its original does. */
  forwardsOnly(fn: IrFunction): boolean {
    if (fn.async || fn.generator) return false;
    const original = fn.captures?.[0]?.localId;
    if (original === undefined) return false;
    const readers = this.compute();
    const edge = (name: string): boolean => this.functions.has(name) && !readers.has(name);
    const stmt = (node: IrStmt): boolean =>
      RECEIVER_FREE_STMTS.has(node.kind) && everyStmtChild(node, expr, stmt);
    const expr = (node: IrExpr): boolean => {
      if (node.kind === "callValue" && node.receiver !== undefined) {
        const receiver = node.receiver;
        return (
          receiver.kind === "libCall" &&
          receiver.fn === "dyn.this" &&
          receiver.args.length === 0 &&
          node.callee.kind === "varRef" &&
          node.callee.localId === original &&
          node.args.every(expr)
        );
      }
      return this.admits(node, edge) && everyExprChild(node, expr, stmt);
    };
    return fn.body.every(stmt);
  }

  /** Whether one expression node, apart from its children, leaves the
   * ambient receiver alone; `edge` admits a direct callee. */
  private admits(expr: IrExpr, edge: (name: string) => boolean): boolean {
    if (!RECEIVER_FREE_EXPRS.has(expr.kind)) return false;
    switch (expr.kind) {
      case "call":
        return edge(expr.callee);
      case "new":
        return edge(`%${expr.className}.constructor`);
      case "virtualCall": {
        // Any class's override may run: admit only when every
        // same-named method is itself receiver-free.
        const targets = this.methods().get(expr.method) ?? [];
        return targets.length > 0 && targets.every(edge);
      }
      case "libCall":
        return receiverFreeLibCall(expr);
      case "intrinsic":
        return RECEIVER_FREE_INTRINSICS.has(expr.name);
      case "toString":
        return !opaqueOperand(expr.operand);
      default: {
        const operands = dataIntrinsicOperands(expr);
        return operands === null || !operands.some(opaqueOperand);
      }
    }
  }

  private methods(): Map<string, string[]> {
    if (this.byMethod) return this.byMethod;
    const byMethod = new Map<string, string[]>();
    for (const name of this.functions.keys()) {
      const dot = name.lastIndexOf(".");
      if (!name.startsWith("%") || dot < 0) continue;
      const method = name.slice(dot + 1);
      const list = byMethod.get(method) ?? [];
      list.push(name);
      byMethod.set(method, list);
    }
    this.byMethod = byMethod;
    return byMethod;
  }

  private compute(): Set<string> {
    if (this.readers) return this.readers;
    const readers = new Set<string>();
    const callers = new Map<string, string[]>();
    const cache = this.localFactsCache;
    let scan: IrKindScan | undefined;
    let writtenScan: IrKindScan | undefined;
    const methods = cache !== undefined ? this.methods() : null;
    for (const fn of this.functions.values()) {
      let fnDigest: string | null = null;
      if (cache !== undefined && !cache.verify) {
        fnDigest = functionDigestCached(fn);
        const hit = cache.getReceiverReadLocal(fnDigest);
        if (hit !== null) {
          if ((hit.flags & 1) !== 0) {
            readers.add(fn.name);
          } else {
            let reads = false;
            const cList = hit.callees;
            for (let i = 0; i < cList.length; i++) {
              const entry = cList[i]!;
              if (entry.startsWith("v:")) {
                const targets = methods !== null ? methods.get(entry.slice(2)) : undefined;
                if (targets === undefined || targets.length === 0) {
                  reads = true;
                  break;
                }
                for (let j = 0; j < targets.length; j++) {
                  const t = targets[j]!;
                  if (!this.functions.has(t)) {
                    reads = true;
                    break;
                  }
                  let list = callers.get(t);
                  if (list === undefined) {
                    list = [];
                    callers.set(t, list);
                  }
                  list.push(fn.name);
                }
                if (reads) break;
              } else {
                if (!this.functions.has(entry)) {
                  reads = true;
                  break;
                }
                let list = callers.get(entry);
                if (list === undefined) {
                  list = [];
                  callers.set(entry, list);
                }
                list.push(fn.name);
              }
            }
            if (reads) readers.add(fn.name);
          }
          continue;
        }
      }
      scan ??= this.nodes?.scanExcept(TRIVIALLY_RECEIVER_FREE);
      const callees = new Set<string>();
      const rawEdgesForCache = cache !== undefined ? new Set<string>() : null;
      let reads = fn.async === true || fn.generator !== undefined;
      const edge = (name: string): boolean => {
        if (!this.functions.has(name)) return false;
        callees.add(name);
        return true;
      };
      if (!reads) {
        eachNodeOfKinds(fn, scan, (node, statement) => {
          if (!statement) {
            const expr = node as IrExpr;
            if (rawEdgesForCache !== null) {
              if (expr.kind === "call") rawEdgesForCache.add(expr.callee);
              else if (expr.kind === "new") rawEdgesForCache.add(`%${expr.className}.constructor`);
              else if (expr.kind === "virtualCall") rawEdgesForCache.add(`v:${expr.method}`);
            }
          }
          const free = statement
            ? RECEIVER_FREE_STMTS.has((node as IrStmt).kind)
            : this.admits(node as IrExpr, edge);
          if (!free) reads = true;
          return free;
        });
      }
      if (cache !== undefined) {
        // Only cache `readsDirect = true` when reading does NOT depend on a
        // missing module callee (so adding a callee later cannot stale it).
        const digest = fnDigest ?? functionDigestCached(fn);
        const existing = cache.getReceiverReadLocal(digest);
        if (existing === null) {
          writtenScan ??= this.nodes?.scan(WRITTEN_LOCAL_KINDS);
          const writtenIds = new Set<string>();
          let hasClosure = false;
          eachNodeOfKinds(fn, writtenScan, (node, statement) => {
            if (statement) {
              const s = node as IrStmt;
              if (s.kind === "assign" || s.kind === "forOf") writtenIds.add(s.localId);
              else if (s.kind === "tryCatch" && s.catchLocalId !== null)
                writtenIds.add(s.catchLocalId);
            } else {
              const e = node as IrExpr;
              if (e.kind === "assignExpr" || e.kind === "incDec") writtenIds.add(e.localId);
              else if (e.kind === "closure" && e.captures.length > 0) hasClosure = true;
            }
          });
          // Recompute purely-local `readsDirect` (true if async/gen or hits a
          // non-call non-admitted node; external calls go into `rawEdgesForCache`).
          let pureDirect = fn.async === true || fn.generator !== undefined;
          if (!pureDirect && reads) {
            pureDirect = false;
            eachNodeOfKinds(fn, scan, (node, statement) => {
              const free = statement
                ? RECEIVER_FREE_STMTS.has((node as IrStmt).kind)
                : node.kind === "call" || node.kind === "new" || node.kind === "virtualCall"
                  ? true
                  : this.admits(node as IrExpr, () => true);
              if (!free) pureDirect = true;
              return free;
            });
          }
          const toSorted = (set: Set<string> | null): readonly string[] => {
            if (set === null || set.size === 0) return EMPTY_RR_STR_LIST;
            const arr: string[] = [];
            for (const s of set) arr.push(s);
            if (arr.length > 1) arr.sort();
            return arr;
          };
          const flags = (pureDirect ? 1 : 0) | (!hasClosure ? 2 : 0);
          cache.setReceiverReadLocal(digest, {
            flags,
            callees: pureDirect ? EMPTY_RR_STR_LIST : toSorted(rawEdgesForCache),
            writtenLocalIds: toSorted(writtenIds),
          });
        }
      }
      if (reads) readers.add(fn.name);
      for (const callee of callees) {
        const list = callers.get(callee) ?? [];
        list.push(fn.name);
        callers.set(callee, list);
      }
    }
    const work = [...readers];
    while (work.length > 0) {
      for (const caller of callers.get(work.pop()!) ?? []) {
        if (readers.has(caller)) continue;
        readers.add(caller);
        work.push(caller);
      }
    }
    this.readers = readers;
    return readers;
  }
}

/** A known callback that cannot observe ambient this needs no receiver
 * stack bracket. Standalone form of AmbientReceiverReaders over the given
 * functions (by default only the callback itself, so any call stays on the
 * ABI path). */
export function callbackIgnoresReceiver(
  fn: IrFunction,
  functions: ReadonlyMap<string, IrFunction> = new Map([[fn.name, fn]]),
): boolean {
  return new AmbientReceiverReaders(functions).ignores(fn);
}
