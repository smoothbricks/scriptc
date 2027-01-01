import { extendContractsForClones } from "./clone-contracts.js";
import { functionDigestCached } from "./codec.js";
import type { IrExpr, IrFunction, IrModule, IrStmt } from "./ir.js";
import {
  exprFunctionReference,
  FUNCTION_REFERENCE_KINDS,
  moduleFunctionReferences,
} from "./function-references.js";
import type { ReceiverReadLocalFactsCache } from "./receiver-readers.js";
import { reparseExpr, reparseStmt } from "./serialize.js";
import { everyStmtList, mapExprChildren, mapStmtChildren } from "./traverse.js";
import {
  eachTypedNodeOfKinds,
  lacksKinds,
  type IrNodeIndex,
  type IrNodeKind,
} from "./node-index.js";

/** Largest body (IR nodes) that is copied per callback target. */
const MAX_FUNCTION_NODES = 300;
/** Copies of one function, its own and those of closures it creates. */
const MAX_COPIES_PER_FUNCTION = 4;
/** Module-wide copied nodes: at least this many, or a quarter of the module. */
const MIN_COPIED_NODES = 6000;
const COPIED_NODE_FRACTION = 0.25;

/** Locals each function writes after declaring them, including bindings a
 * closure it creates writes through its environment (and transitively the
 * closures those create). A parameter or capture absent from its function's
 * set holds the value it entered with for the whole call. */
export function writtenLocals(
  mod: { readonly functions: readonly IrFunction[] },
  nodes?: IrNodeIndex,
  localFactsCache?: ReceiverReadLocalFactsCache,
): Map<string, Set<string>> {
  return rebindings(mod, nodes, localFactsCache).written;
}

/** The nodes that rebind a local or capture bindings. */
const REBINDING_KINDS: readonly IrNodeKind[] = [
  "assign",
  "forOf",
  "tryCatch",
  "assignExpr",
  "incDec",
  "closure",
];

/** The nodes the body facts of specializeCallbackCalls read: rebindings,
 * declarations, direct calls and function references. */
const BODY_FACT_KINDS: readonly IrNodeKind[] = [
  ...REBINDING_KINDS,
  "varDecl",
  "call",
  ...FUNCTION_REFERENCE_KINDS,
];

/** The rebindings one function's body makes: locals it writes after
 * declaring them, and the closures it creates over captured bindings. */
interface FunctionRebindings {
  ids: Set<string>;
  sites: { owner: string; fnName: string; captures: string[] }[];
}

/** Records `expr`'s rebinding into `into` (owner `fnName`). */
function noteExprRebinding(fnName: string, expr: IrExpr, into: FunctionRebindings): void {
  if (expr.kind === "assignExpr" || expr.kind === "incDec") into.ids.add(expr.localId);
  else if (expr.kind === "closure" && expr.captures.length)
    into.sites.push({ owner: fnName, fnName: expr.fnName, captures: expr.captures });
}

/** Records `stmt`'s rebinding into `into`. */
function noteStmtRebinding(stmt: IrStmt, into: FunctionRebindings): void {
  if (stmt.kind === "assign" || stmt.kind === "forOf") into.ids.add(stmt.localId);
  else if (stmt.kind === "tryCatch" && stmt.catchLocalId !== null) into.ids.add(stmt.catchLocalId);
}

const EMPTY_STRING_SET = new Set<string>();
const EMPTY_SITES: { owner: string; fnName: string; captures: string[] }[] = [];
const EMPTY_REBINDINGS: FunctionRebindings = { ids: EMPTY_STRING_SET, sites: EMPTY_SITES };

function rebindings(
  mod: { readonly functions: readonly IrFunction[] },
  nodes?: IrNodeIndex,
  localFactsCache?: ReceiverReadLocalFactsCache,
): {
  written: Map<string, Set<string>>;
  /** Bindings of each function that a closure it creates writes. */
  closureWritten: Map<string, Set<string>>;
} {
  const scan = nodes?.scan(REBINDING_KINDS);
  const each: FunctionRebindings[] = new Array(mod.functions.length);
  let curFnName = "";
  let curOwn: FunctionRebindings = EMPTY_REBINDINGS;
  const onExpr = (expr: IrExpr): void => {
    noteExprRebinding(curFnName, expr, curOwn);
  };
  const onStmt = (stmt: IrStmt): void => {
    noteStmtRebinding(stmt, curOwn);
  };
  for (let i = 0; i < mod.functions.length; i++) {
    const fn = mod.functions[i]!;
    if (lacksKinds(fn, scan)) {
      each[i] = EMPTY_REBINDINGS;
      continue;
    }
    if (localFactsCache !== undefined && !localFactsCache.verify) {
      const hit = localFactsCache.getReceiverReadLocal(functionDigestCached(fn));
      if (hit !== null && (hit.flags & 2) !== 0) {
        if (hit.writtenLocalIds.length === 0) {
          each[i] = EMPTY_REBINDINGS;
        } else {
          const ids = new Set<string>();
          for (let j = 0; j < hit.writtenLocalIds.length; j++) ids.add(hit.writtenLocalIds[j]!);
          each[i] = { ids, sites: EMPTY_SITES };
        }
        continue;
      }
    }
    curFnName = fn.name;
    curOwn = { ids: new Set<string>(), sites: [] };
    eachTypedNodeOfKinds(fn, scan, onExpr, onStmt);
    each[i] = curOwn;
  }
  return closeRebindings(mod, each);
}

/** The module's rebindings from each function's own (`each`, in module
 * order):
 * a binding a closure writes through its environment is written by the
 * function that created the closure, transitively. */
function closeRebindings(
  mod: { readonly functions: readonly IrFunction[] },
  each: readonly FunctionRebindings[],
): { written: Map<string, Set<string>>; closureWritten: Map<string, Set<string>> } {
  const written = new Map<string, Set<string>>();
  const closureWritten = new Map<string, Set<string>>();
  const sites: { owner: string; fnName: string; captures: string[] }[] = [];
  const functions = new Map<string, IrFunction>();
  for (let index = 0; index < mod.functions.length; index++) {
    const fn = mod.functions[index]!;
    functions.set(fn.name, fn);
    const own = each[index]!;
    written.set(fn.name, own.ids);
    for (let s = 0; s < own.sites.length; s++) sites.push(own.sites[s]!);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (let s = 0; s < sites.length; s++) {
      const site = sites[s]!;
      const lifted = functions.get(site.fnName)?.captures;
      const inner = written.get(site.fnName);
      const outer = written.get(site.owner);
      if (!lifted || !inner || !outer) continue;
      for (let index = 0; index < site.captures.length; index++) {
        const id = site.captures[index]!;
        const capture = lifted[index];
        if (capture && inner.has(capture.localId) && !outer.has(id)) {
          outer.add(id);
          let set = closureWritten.get(site.owner);
          if (set === undefined) {
            set = new Set<string>();
            closureWritten.set(site.owner, set);
          }
          set.add(id);
          changed = true;
        }
      }
    }
  }
  return { written, closureWritten };
}

function countNodes(fn: IrFunction, index?: IrNodeIndex): number {
  const recorded = index?.nodeCount(fn);
  if (recorded !== undefined) return Math.min(recorded, MAX_FUNCTION_NODES + 1);
  let count = 0;
  everyStmtList(fn.body, {
    stmt: () => ++count <= MAX_FUNCTION_NODES,
    expr: () => ++count <= MAX_FUNCTION_NODES,
  });
  return count;
}

interface Candidate {
  fn: IrFunction;
  /** Indexes of callback parameters the body never rebinds. */
  slots: number[];
  nodes: number;
}

/** Copies of callback-taking helpers per known callback target.
 *
 * A helper such as `mapInPlace(values, f)` or `sortBy(items, key)` called
 * from several sites with different callbacks has one body, so each call
 * of `f` inside it stays indirect: the backend's constant-callback analysis
 * (backend/llvm/constant-callbacks.ts) needs every incoming call to agree.
 * Here each direct call whose callback arguments resolve to known functions
 * (a closure literal, a declared function, a single-definition binding, or
 * a parameter of an enclosing copy) calls a copy of the helper made for
 * exactly that tuple of targets; every incoming call of a copy then agrees,
 * and LLVM sees direct calls it can inline.
 *
 * A copy is the original body verbatim under a new name: the same
 * parameters, locals, source name (stack frames), evaluation order,
 * exceptions and ownership. Callers still evaluate and pass the callback
 * value, and the backend still checks its code pointer before entering the
 * known target, so the choice of copy never affects behavior. Inside a
 * copy, calls that forward a specialized callback (recursion, helper
 * chains) call the copy for the same targets, and closures the copy creates
 * over a specialized callback get copies of their own, so a callback
 * captured by an inner arrow (`items.reduce((s, x) => s + key(x), 0)`)
 * resolves as well. The original stays for every other entry (unknown
 * callbacks, function values, exports) and is dropped once nothing can
 * reach it.
 *
 * Code growth is bounded: bodies above MAX_FUNCTION_NODES are never
 * copied, each function gets at most MAX_COPIES_PER_FUNCTION copies, and
 * the module's copied nodes stay within a fixed share of its size. A helper
 * whose direct calls all pass the same targets keeps its single body, which
 * the backend already specializes. `index`, an index of `mod`, gives the
 * body facts of the functions it records without walking them. */
export interface CallbackCallLocalFactsCache {
  readonly verify: boolean;
  getRewriteMask(digest: string): { readonly known: number; readonly changed: number } | null;
  setRewriteMaskBit(digest: string, bit: number, changed: boolean): void;
}

const REWRITE_BIT_CB_CALL_CAND = 131072;

export function specializeCallbackCalls(
  mod: IrModule,
  symbolName: (name: string) => string = (name) => name,
  index?: IrNodeIndex,
  localFactsCache?: CallbackCallLocalFactsCache,
): IrModule {
  const functions = new Map(mod.functions.map((fn) => [fn.name, fn]));
  const copies = new Map<string, IrFunction>();
  // Helpers that may take callbacks: their callback parameters are final
  // once the walk below finds which of them the body rebinds.
  const helpers = new Map<string, IrFunction>();
  for (const fn of mod.functions) {
    if (
      !(fn.ownsPrototype || fn.name.startsWith("%arr.")) ||
      fn.name === mod.entry ||
      fn.async ||
      fn.generator !== undefined ||
      fn.captures !== undefined ||
      fn.classCaptures?.length ||
      fn.fastRead !== undefined ||
      fn.speculativeDispatch ||
      !fn.params.some((param) => param.type.kind === "func")
    )
      continue;
    helpers.set(fn.name, fn);
  }
  if (!helpers.size) return mod;

  // Function values, exports, entry points and methods: an original
  // reachable this way stays even when every direct call moves to a copy.
  const referenced = new Set<string>(moduleFunctionReferences(mod));
  for (const cls of mod.classes ?? [])
    for (const method of ["constructor", ...(cls.methods ?? [])])
      referenced.add(`%${cls.name}.${method}`);
  const funcGlobalIds = new Set<string>();
  for (const g of mod.globals ?? []) {
    if (g.type.kind === "func" && !g.mutable) funcGlobalIds.add(g.id);
  }
  const globalWrites = new Map<string, IrExpr[]>();
  // Two-phase scan:
  // Phase 1: cheaply find helper callers, function references, and writes to
  // immutable function-typed globals across all functions without allocating
  // per-function `values`/`counts`/`own` maps on the ~99% of functions that
  // neither are helpers nor call helpers nor hold closure captures.
  const phase1Kinds: readonly IrNodeKind[] =
    funcGlobalIds.size > 0
      ? ["call", ...FUNCTION_REFERENCE_KINDS, "assign", "assignExpr", "incDec"]
      : ["call", ...FUNCTION_REFERENCE_KINDS];
  const phase1Scan = index?.scan(phase1Kinds);
  const facts = index?.scan(BODY_FACT_KINDS);
  const emptyValues = new Map<string, IrExpr[]>();
  const emptyCounts = new Map<string, number>();
  const emptyCalls: (IrExpr & { kind: "call" })[] = [];
  type FnEntry = {
    fn: IrFunction;
    nodes: number;
    own: FunctionRebindings;
    values: Map<string, IrExpr[]>;
    counts: Map<string, number>;
    calls: (IrExpr & { kind: "call" })[];
  };
  const each: FnEntry[] = new Array(mod.functions.length);
  const needsDetailed = new Uint8Array(mod.functions.length);
  const hasAnyCall = new Uint8Array(mod.functions.length);
  for (let i = 0; i < mod.functions.length; i++) {
    const fn = mod.functions[i]!;
    const recNodes = index?.nodeCount(fn);
    if (helpers.has(fn.name) || (fn.captures !== undefined && fn.captures.length > 0)) {
      needsDetailed[i] = 1;
      continue;
    }
    if (recNodes === undefined) {
      needsDetailed[i] = 1;
      continue;
    }
    if (lacksKinds(fn, phase1Scan)) {
      if (localFactsCache !== undefined) {
        localFactsCache.setRewriteMaskBit(
          functionDigestCached(fn),
          REWRITE_BIT_CB_CALL_CAND,
          false,
        );
      }
      each[i] = {
        fn,
        nodes: Math.min(recNodes, MAX_FUNCTION_NODES + 1),
        own: EMPTY_REBINDINGS,
        values: emptyValues,
        counts: emptyCounts,
        calls: emptyCalls,
      };
      continue;
    }
    let digest: string | null = null;
    if (localFactsCache !== undefined) {
      digest = functionDigestCached(fn);
      const mask = localFactsCache.getRewriteMask(digest);
      if (
        !localFactsCache.verify &&
        mask !== null &&
        (mask.known & REWRITE_BIT_CB_CALL_CAND) !== 0 &&
        (mask.changed & REWRITE_BIT_CB_CALL_CAND) === 0
      ) {
        each[i] = {
          fn,
          nodes: Math.min(recNodes, MAX_FUNCTION_NODES + 1),
          own: EMPTY_REBINDINGS,
          values: emptyValues,
          counts: emptyCounts,
          calls: emptyCalls,
        };
        continue;
      }
    }
    let fnCallsHelper = false;
    let hasLocalCbRelevant = false;
    eachTypedNodeOfKinds(
      fn,
      phase1Scan,
      (expr) => {
        if (expr.kind === "call") {
          if (helpers.has(expr.callee)) fnCallsHelper = true;
          if (!hasLocalCbRelevant) {
            for (let ai = 0; ai < expr.args.length; ai++) {
              const arg = expr.args[ai];
              if (arg !== undefined && (arg.type.kind === "func" || arg.kind === "closure")) {
                hasLocalCbRelevant = true;
                break;
              }
            }
          }
        }
        if (expr.kind === "assignExpr" || expr.kind === "incDec") {
          if (expr.localId.startsWith("%g.")) hasLocalCbRelevant = true;
          if (funcGlobalIds.size > 0 && funcGlobalIds.has(expr.localId)) {
            globalWrites.set(expr.localId, []);
          }
        }
        const name = exprFunctionReference(expr);
        if (name !== undefined) {
          hasLocalCbRelevant = true;
          referenced.add(name);
        }
      },
      (stmt) => {
        if (stmt.kind === "assign") {
          if (stmt.localId.startsWith("%g.")) hasLocalCbRelevant = true;
          if (funcGlobalIds.size > 0 && funcGlobalIds.has(stmt.localId)) {
            const list = globalWrites.get(stmt.localId);
            if (list === undefined) globalWrites.set(stmt.localId, [stmt.value]);
            else list.push(stmt.value);
          }
        }
      },
    );
    if (localFactsCache !== undefined) {
      const fnDigest = digest ?? functionDigestCached(fn);
      const prev = localFactsCache.getRewriteMask(fnDigest);
      if (
        localFactsCache.verify &&
        prev !== null &&
        (prev.known & REWRITE_BIT_CB_CALL_CAND) !== 0 &&
        (prev.changed & REWRITE_BIT_CB_CALL_CAND) === 0 &&
        hasLocalCbRelevant
      ) {
        throw new Error(
          `emit-local-facts rewriteEligibilityMask verify mismatch (bit=${REWRITE_BIT_CB_CALL_CAND}) in ${fn.name}`,
        );
      }
      localFactsCache.setRewriteMaskBit(fnDigest, REWRITE_BIT_CB_CALL_CAND, hasLocalCbRelevant);
    }
    if (fnCallsHelper) {
      needsDetailed[i] = 1;
      hasAnyCall[i] = 1;
    } else {
      each[i] = {
        fn,
        nodes: Math.min(recNodes, MAX_FUNCTION_NODES + 1),
        own: EMPTY_REBINDINGS,
        values: emptyValues,
        counts: emptyCounts,
        calls: emptyCalls,
      };
    }
  }
  // Phase 2: detailed body scan ONLY for helpers, helper callers, and closures.
  let curFnName = "";
  let curRecorded: number | undefined = undefined;
  let curNodes = 0;
  let curOwn: FunctionRebindings = EMPTY_REBINDINGS;
  let curValues = emptyValues;
  let curCounts = emptyCounts;
  let curCalls = emptyCalls;
  const recordCur = (id: string, value: IrExpr | null, weight: number): void => {
    curCounts.set(id, (curCounts.get(id) ?? 0) + weight);
    if (value) {
      const list = curValues.get(id);
      if (list === undefined) curValues.set(id, [value]);
      else list.push(value);
    }
  };
  const visitBodyExpr = (expr: IrExpr): void => {
    if (curRecorded === undefined) curNodes++;
    noteExprRebinding(curFnName, expr, curOwn);
    if (expr.kind === "assignExpr" || expr.kind === "incDec") {
      recordCur(expr.localId, null, 2);
      if (funcGlobalIds.has(expr.localId)) globalWrites.set(expr.localId, []);
    }
    if (expr.kind === "call" && helpers.has(expr.callee)) curCalls.push(expr);
    const name = exprFunctionReference(expr);
    if (name !== undefined) referenced.add(name);
  };
  const visitBodyStmt = (stmt: IrStmt): void => {
    if (curRecorded === undefined) curNodes++;
    noteStmtRebinding(stmt, curOwn);
    if (stmt.kind === "varDecl") recordCur(stmt.localId, stmt.init, stmt.init ? 1 : 0);
    else if (stmt.kind === "assign") {
      if (funcGlobalIds.has(stmt.localId)) {
        const list = globalWrites.get(stmt.localId);
        if (list === undefined) globalWrites.set(stmt.localId, [stmt.value]);
        else list.push(stmt.value);
      }
      recordCur(stmt.localId, stmt.value, 1);
    } else if (stmt.kind === "forOf") recordCur(stmt.localId, null, 2);
    else if (stmt.kind === "tryCatch" && stmt.catchLocalId !== null)
      recordCur(stmt.catchLocalId, null, 2);
  };
  for (let i = 0; i < mod.functions.length; i++) {
    if (needsDetailed[i] === 0) continue;
    const fn = mod.functions[i]!;
    curRecorded = index?.nodeCount(fn);
    if (curRecorded !== undefined && lacksKinds(fn, facts)) {
      each[i] = {
        fn,
        nodes: Math.min(curRecorded, MAX_FUNCTION_NODES + 1),
        own: EMPTY_REBINDINGS,
        values: emptyValues,
        counts: emptyCounts,
        calls: emptyCalls,
      };
      continue;
    }
    curFnName = fn.name;
    curNodes = curRecorded ?? 0;
    curOwn = { ids: new Set<string>(), sites: [] };
    curValues = hasAnyCall[i] === 1 || helpers.has(fn.name) || curRecorded === undefined ? new Map<string, IrExpr[]>() : emptyValues;
    curCounts = curValues === emptyValues ? emptyCounts : new Map<string, number>();
    curCalls = curValues === emptyValues ? emptyCalls : [];
    eachTypedNodeOfKinds(
      fn,
      curRecorded === undefined ? undefined : facts,
      curValues === emptyValues
        ? (expr) => {
            noteExprRebinding(curFnName, expr, curOwn);
            if (
              funcGlobalIds.size > 0 &&
              (expr.kind === "assignExpr" || expr.kind === "incDec") &&
              funcGlobalIds.has(expr.localId)
            ) {
              globalWrites.set(expr.localId, []);
            }
            if (expr.kind === "call" && helpers.has(expr.callee)) {
              if (curCalls === emptyCalls) curCalls = [expr];
              else curCalls.push(expr);
            }
            const name = exprFunctionReference(expr);
            if (name !== undefined) referenced.add(name);
          }
        : visitBodyExpr,
      curValues === emptyValues
        ? (stmt) => {
            noteStmtRebinding(stmt, curOwn);
            if (
              funcGlobalIds.size > 0 &&
              stmt.kind === "assign" &&
              funcGlobalIds.has(stmt.localId)
            ) {
              const list = globalWrites.get(stmt.localId);
              if (list === undefined) globalWrites.set(stmt.localId, [stmt.value]);
              else list.push(stmt.value);
            }
          }
        : visitBodyStmt,
    );
    // If a closure body unexpectedly called a helper directly, collect its values/counts too.
    if (curValues === emptyValues && curCalls.length > 0) {
      curValues = new Map<string, IrExpr[]>();
      curCounts = new Map<string, number>();
      curCalls = [];
      curOwn = { ids: new Set<string>(), sites: [] };
      eachTypedNodeOfKinds(
        fn,
        curRecorded === undefined ? undefined : facts,
        visitBodyExpr,
        visitBodyStmt,
      );
    }
    each[i] = {
      fn,
      nodes: Math.min(curNodes, MAX_FUNCTION_NODES + 1),
      own: curOwn,
      values: curValues,
      counts: curCounts,
      calls: curCalls,
    };
  }
  const { written, closureWritten } = closeRebindings(
    mod,
    each.map((entry) => entry.own),
  );
  const nodesOf = new Map(each.map((entry) => [entry.fn.name, entry.nodes]));
  const candidates = new Map<string, Candidate>();
  for (const fn of helpers.values()) {
    const nodes = nodesOf.get(fn.name)!;
    if (nodes > MAX_FUNCTION_NODES) continue;
    const rebound = written.get(fn.name)!;
    const slots: number[] = [];
    fn.params.forEach((param, index) => {
      if (param.type.kind === "func" && !rebound.has(param.localId)) slots.push(index);
    });
    if (slots.length) candidates.set(fn.name, { fn, slots, nodes });
  }
  if (!candidates.size) return mod;

  // Single definitions of function-typed locals and globals.
  const definitions = new Map<string, Map<string, IrExpr>>();
  // The sum of countNodes over every function.
  let totalNodes = 0;
  for (const { fn, nodes, values, counts } of each) {
    const single = new Map<string, IrExpr>();
    const locals = new Set(fn.locals.map((local) => local.id));
    const shared = closureWritten.get(fn.name);
    for (const [id, list] of values)
      if (
        locals.has(id) &&
        counts.get(id) === 1 &&
        list.length === 1 &&
        list[0]!.kind === "closure" &&
        !shared?.has(id)
      )
        single.set(id, list[0]!);
    definitions.set(fn.name, single);
    totalNodes += nodes;
  }
  const globalDefinitions = new Map<string, IrExpr>();
  for (const global of mod.globals ?? [])
    if (global.type.kind === "func" && !global.mutable) {
      const list = globalWrites.get(global.id);
      if (list?.length === 1 && list[0]!.kind === "closure")
        globalDefinitions.set(global.id, list[0]!);
    }

  /** A callback target: a function a closure value is created over. */
  function target(value: IrExpr): string | null {
    if (value.kind !== "closure" || value.adapts) return null;
    const fn = functions.get(value.fnName) ?? copies.get(value.fnName);
    return fn && !fn.async && fn.generator === undefined ? value.fnName : null;
  }
  function resolve(owner: IrFunction, context: ReadonlyMap<string, string>, value: IrExpr) {
    if (value.kind === "closure") return target(value);
    if (value.kind !== "varRef") return null;
    const known = context.get(value.localId);
    if (known !== undefined) return known;
    const local = definitions.get(owner.name)?.get(value.localId);
    if (local) return target(local);
    const global = globalDefinitions.get(value.localId);
    return global && !owner.locals.some((l) => l.id === value.localId) ? target(global) : null;
  }
  /** Whether a call passes a callback its (copied) caller specializes. */
  function forwardsContext(
    context: ReadonlyMap<string, string>,
    call: IrExpr & { kind: "call" },
    candidate: Candidate,
  ): boolean {
    return candidate.slots.some((index) => {
      const arg = call.args[index];
      return arg?.kind === "varRef" && context.has(arg.localId);
    });
  }
  /** The targets a call passes in its callee's callback slots ("" when
   * none resolves), or null for a call that forwards its own callbacks. */
  function callKey(
    owner: IrFunction,
    context: ReadonlyMap<string, string>,
    call: IrExpr & { kind: "call" },
    candidate: Candidate,
  ): string | null {
    const self =
      context.size === 0 &&
      owner.name === candidate.fn.name &&
      candidate.slots.every((index) => {
        const arg = call.args[index];
        return arg?.kind === "varRef" && arg.localId === owner.params[index]!.localId;
      });
    if (self) return null;
    const targets = candidate.slots.map((index) => {
      const arg = call.args[index];
      return arg ? resolve(owner, context, arg) : null;
    });
    return targets.some((name) => name !== null)
      ? targets.map((name) => name ?? "").join("\0")
      : "";
  }

  // Which originals specialize their direct calls from ordinary bodies:
  // those whose calls pass several target tuples, or one tuple next to
  // unknown callbacks or function-value entries.
  const keysOf = new Map<string, Set<string>>();
  const unknown = new Set<string>();
  for (const { fn, calls } of each)
    for (const call of calls) {
      const candidate = candidates.get(call.callee);
      if (!candidate) continue;
      const key = callKey(fn, new Map(), call, candidate);
      if (key === "") unknown.add(call.callee);
      else if (key !== null) {
        const keys = keysOf.get(call.callee) ?? new Set<string>();
        keys.add(key);
        keysOf.set(call.callee, keys);
      }
    }
  const specialized = new Set<string>();
  for (const [name, keys] of keysOf)
    if (keys.size > 1 || unknown.has(name) || referenced.has(name)) specialized.add(name);
  if (!specialized.size) return mod;

  const names = new Set(mod.functions.map((fn) => symbolName(fn.name)));
  const budget = Math.max(MIN_COPIED_NODES, Math.floor(totalNodes * COPIED_NODE_FRACTION));
  let copiedNodes = 0;
  const perOrigin = new Map<string, number>();
  const memo = new Map<string, string>();
  const pending: {
    fn: IrFunction;
    source: IrFunction;
    context: Map<string, string>;
    lineage: ReadonlySet<string>;
  }[] = [];
  const sourceOf = new Map<string, string>();
  /** The copy of `source` for `key`, made on first use. `lineage` names
   * the sources of the copies whose bodies led here: a copy never makes a
   * new copy of its own source, so recursion that passes a new closure on
   * each level (`f(x, (v) => g(v))` inside `f`) calls the original instead
   * of copying once per level. */
  function copy(
    source: IrFunction,
    context: Map<string, string>,
    key: string,
    lineage: ReadonlySet<string>,
  ): string | null {
    const memoKey = `${source.name}\0${key}`;
    const existing = memo.get(memoKey);
    if (existing !== undefined) return existing;
    if (lineage.has(source.name)) return null;
    const nodes = candidates.get(source.name)?.nodes ?? countNodes(source, index);
    const count = perOrigin.get(source.name) ?? 0;
    if (
      nodes > MAX_FUNCTION_NODES ||
      count >= MAX_COPIES_PER_FUNCTION ||
      copiedNodes + nodes > budget
    )
      return null;
    perOrigin.set(source.name, count + 1);
    copiedNodes += nodes;
    let name = `${source.name}.cb${count}`;
    while (names.has(symbolName(name))) name += "_";
    names.add(symbolName(name));
    memo.set(memoKey, name);
    sourceOf.set(name, source.name);
    const fn: IrFunction = {
      ...source,
      name,
      params: source.params.map((param) => ({ ...param! })),
      locals: source.locals.map((local) => ({ ...local! })),
    };
    if (source.captures) fn.captures = source.captures.map((c) => ({ ...c! }));
    copies.set(name, fn);
    pending.push({ fn, source, context, lineage: new Set([...lineage, source.name]) });
    return name;
  }

  /** Rewrite `owner`'s body for a copy specialized to `context` (fresh
   * nodes throughout), or in place for the original (empty context). */
  function rewriteBody(
    owner: IrFunction,
    context: Map<string, string>,
    lineage: ReadonlySet<string>,
    fresh: boolean,
  ): IrStmt[] {
    const ownWritten = written.get(owner.name)!;
    const expr = (node: IrExpr): IrExpr => {
      // Nodes with children come back copied; a copy re-reads its leaves.
      let next = mapExprChildren(node, expr, stmt);
      if (fresh && next === node) next = reparseExpr(node);
      if (next.kind === "call") {
        const candidate = candidates.get(next.callee);
        if (
          !candidate ||
          !(specialized.has(next.callee) || forwardsContext(context, next, candidate))
        )
          return next;
        const key = callKey(owner, context, next, candidate);
        if (!key) return next;
        const targets = key.split("\0");
        const calleeContext = new Map<string, string>();
        candidate.slots.forEach((index, i) => {
          if (targets[i]) calleeContext.set(candidate.fn.params[index]!.localId, targets[i]!);
        });
        const name = copy(candidate.fn, calleeContext, key, lineage);
        return name ? { ...next, callee: name } : next;
      }
      if (next.kind === "closure" && context.size && !next.adapts) {
        const lifted = functions.get(next.fnName);
        if (!lifted?.captures || lifted.async || lifted.generator !== undefined) return next;
        const liftedWritten = written.get(lifted.name)!;
        const inner = new Map<string, string>();
        next.captures.forEach((id, index) => {
          const known = context.get(id);
          const capture = lifted.captures![index];
          if (known && capture && !ownWritten.has(id) && !liftedWritten.has(capture.localId))
            inner.set(capture.localId, known);
        });
        if (!inner.size) return next;
        const key = [...inner].map(([id, name]) => `${id}=${name}`).join("\0");
        const name = copy(lifted, inner, key, lineage);
        return name ? { ...next, fnName: name } : next;
      }
      return next;
    };
    const stmt = (node: IrStmt): IrStmt => {
      const next = mapStmtChildren(node, expr, stmt);
      return fresh && next === node ? reparseStmt(node) : next;
    };
    return owner.body.map(stmt);
  }

  const functionsOut = each.map(({ fn, calls }) => {
    // Most bodies call no specialized original; keep their nodes.
    const untouched = calls.every((call) => !specialized.has(call.callee));
    return untouched ? fn : { ...fn, body: rewriteBody(fn, new Map(), new Set(), false) };
  });
  for (let i = 0; i < pending.length; i++) {
    const { fn, source, context, lineage } = pending[i]!;
    fn.body = rewriteBody(source, context, lineage, true);
    functionsOut.push(fn);
  }
  if (!copies.size) return mod;

  // Drop originals no remaining code reaches: every direct call moved to a
  // copy and nothing names them as a value.
  const callers = new Map<string, Set<string>>();
  const call = (callee: string, caller: string): void => {
    if (!specialized.has(callee)) return;
    const set = callers.get(callee) ?? new Set<string>();
    set.add(caller);
    callers.set(callee, set);
  };
  functionsOut.forEach((fn, index) => {
    // A body the rewrite kept has the calls the walk recorded, and its
    // closures are already in `referenced`.
    const kept = each[index];
    if (kept !== undefined && kept.fn === fn) {
      for (const site of kept.calls) call(site.callee, fn.name);
      return;
    }
    everyStmtList(fn.body, {
      stmt: () => true,
      expr: (expr) => {
        if (expr.kind === "call") call(expr.callee, fn.name);
        if (expr.kind === "closure" && specialized.has(expr.fnName)) referenced.add(expr.fnName);
        return true;
      },
    });
  });
  const live = new Set<string>();
  const work: string[] = [];
  for (const fn of functionsOut)
    if (!specialized.has(fn.name) || referenced.has(fn.name)) {
      live.add(fn.name);
      work.push(fn.name);
    }
  const calls = new Map<string, string[]>();
  for (const [callee, set] of callers)
    for (const caller of set) calls.set(caller, [...(calls.get(caller) ?? []), callee]);
  while (work.length) {
    const name = work.pop()!;
    for (const callee of calls.get(name) ?? [])
      if (!live.has(callee)) {
        live.add(callee);
        work.push(callee);
      }
  }
  const out: IrModule = { ...mod, functions: functionsOut.filter((fn) => live.has(fn.name)) };
  if (mod.contracts) out.contracts = extendContractsForClones(mod.contracts, sourceOf);
  return out;
}
