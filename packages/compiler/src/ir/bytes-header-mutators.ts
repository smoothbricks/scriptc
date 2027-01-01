/** Per-function reachability of external byte-view header mutations
 * (`experimental.updateExternalBytesView`).
 *
 * When a module sets `IrModule.bytesHeadersMutable = true` (JS resizable /
 * transferable buffers or FFI borrowed-view releases), every function treats
 * bytes headers as mutable. Otherwise, only functions that can transitively
 * reach `experimental.updateExternalBytesView` — directly, via known call /
 * constructor / virtual-dispatch edges, or via any opaque indirect, dynamic,
 * external-FFI, callback, or suspending operation — treat bytes headers as
 * mutable. Pure hot loops in the same module keep `!invariant.load`, header
 * hoisting, loop versioning, and bounds proofs intact. */
import { functionDigestCached } from "./codec.js";
import type { IrExpr, IrFunction, IrModule, IrStmt } from "./ir.js";
import {
  eachNodeOfKinds,
  eachTypedNodeOfKinds,
  type IrKindScan,
  type IrNodeIndex,
  type IrNodeKind,
} from "./node-index.js";
import { VirtualTargets } from "./virtual-targets.js";

const EXTERNAL_MUTATION_KINDS: readonly IrNodeKind[] = ["intrinsic", "libCall"];

const LEAF_LIB_CALL_PREFIXES: readonly string[] = [
  "math.",
  "bigint.",
  "num.",
  "number.",
  "str.",
  "string.",
  "strdec.",
  "bytes.",
  "buffer.",
  "sharedArrayBuffer.",
  "atomics.",
  "date.",
  "error.",
  "crypto.",
  "path.",
  "url.",
  "utf8.",
  "te.",
  "text.",
  "intl.",
  "icu.",
  "regex.",
  "regexp.",
  "perf.",
  "punycode.",
  "qs.",
  "mime.",
  "zlib.",
];

const CALLBACK_ARR_METHODS: ReadonlySet<string> = new Set([
  "sort",
  "toSorted",
  "map",
  "filter",
  "reduce",
  "reduceRight",
  "forEach",
  "some",
  "every",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "flatMap",
]);

function isLeafLibCall(fn: string, args: readonly IrExpr[]): boolean {
  for (const arg of args) {
    if (arg.type.kind === "func" || arg.type.kind === "dyn") return false;
  }
  for (const prefix of LEAF_LIB_CALL_PREFIXES) {
    if (fn.startsWith(prefix)) return true;
  }
  return false;
}

function hasCallbackOrDynArg(args: readonly IrExpr[]): boolean {
  for (const arg of args) {
    if (arg.type.kind === "func" || arg.type.kind === "dyn") return true;
  }
  return false;
}

let externalMutationCache = new WeakMap<IrModule, boolean>();
let mutatorsCache = new WeakMap<IrModule, ReadonlySet<string>>();

/** Releases all entries in `bytes-header-mutators.ts` WeakMaps so GC can
 * reclaim dead IR modules across embed sessions. */
export function clearBytesHeaderMutatorWeakMaps(): void {
  externalMutationCache = new WeakMap<IrModule, boolean>();
  mutatorsCache = new WeakMap<IrModule, ReadonlySet<string>>();
}

/** Structural interface for optional per-function disk caching of bytes-header
 * mutation summaries (`EmitLocalFactsCache`). */
export interface BytesHeaderLocalFact {
  readonly seeded: boolean;
  readonly calls: readonly string[];
  readonly ctors: readonly string[];
  readonly virtualCalls: readonly string[];
}

export interface BytesHeaderLocalFactsCache {
  readonly verify: boolean;
  getBytesHeader(digest: string): BytesHeaderLocalFact | null;
  setBytesHeader(digest: string, fact: BytesHeaderLocalFact): void;
}

const EMPTY_STR_ARRAY: readonly string[] = [];

/** Expression kinds guaranteed not to invoke user JavaScript/TypeScript code
 * (getters, `toJSON`, `valueOf`, `Symbol.hasInstance`, callbacks, or FFI).
 * Any expression kind not listed here conservatively seeds its enclosing
 * function as a bytes-header mutator when the module uses
 * `experimental.updateExternalBytesView`. */
const PURE_NON_REENTRANT_EXPR_KINDS: ReadonlySet<IrExpr["kind"]> = new Set<IrExpr["kind"]>([
  "numLit",
  "boolLit",
  "strLit",
  "unitLit",
  "regexLit",
  "templateStrings",
  "varRef",
  "selfRef",
  "classRef",
  "moduleNsRef",
  "constCell",
  "chainRecv",
  "closure",
  "assignExpr",
  "incDec",
  "unary",
  "bin",
  "logical",
  "ternary",
  "nullish",
  "orDefault",
  "optChain",
  "seqExpr",
  "toBool",
  "toString",
  "strEq",
  "strCmp",
  "strConcat",
  "fieldGet",
  "fieldIncDec",
  "fieldAbsent",
  "recordGet",
  "recordHas",
  "recordLit",
  "recordClone",
  "recordKeyGet",
  "recordNullProto",
  "recordOvfKeys",
  "recordOvfHas",
  "arrayLit",
  "arrayNewLen",
  "arrayGet",
  "arrayHas",
  "arrayState",
  "bytesNew",
  "mapNew",
  "setNew",
  "upcast",
  "downcast",
  "unionWrap",
  "unionRetype",
  "unionNarrow",
  "unionDisc",
  "unionIsTag",
  "unionEq",
  "unionFuncEq",
  "unionKeyGet",
  "viewOf",
  "viewSource",
  "caughtTest",
  "caughtNarrow",
  "caughtCheck",
  "caughtToDyn",
  "dynScalarEq",
  "dynArrLit",
  "dynObjLit",
  "promiseWithResolvers",
]);

/** Node kinds that cannot trigger or propagate an external bytes-view header
 * mutation: every pure non-reentrant expression kind plus every statement kind
 * except `forOf`. Any new expression kind is automatically visited. */
const BYTES_MUTATOR_SKIPPED_KINDS: ReadonlySet<string> = new Set<IrNodeKind>([
  ...PURE_NON_REENTRANT_EXPR_KINDS,
  "return",
  "recordSet",
  "recordKeySet",
  "recordKeyDelete",
  "runtimeFence",
  "rethrow",
  "if",
  "varDecl",
  "exprStmt",
  "assign",
  "arraySet",
  "arraySetLength",
  "arraySetUndefined",
  "arrayDelete",
  "block",
  "break",
  "bytesSet",
  "fieldSet",
  "for",
  "while",
  "doWhile",
  "switch",
  "continue",
  "throw",
  "tryCatch",
  "genBindBarrier",
]);

/** Fast cached check for whether any function in `mod` directly mutates
 * external byte-view headers (`experimental.updateExternalBytesView` or
 * `posix.munmapShared`, which detaches the mmap root and derived views). */
export function hasExternalBytesViewMutation(mod: IrModule, nodes?: IrNodeIndex): boolean {
  const cached = externalMutationCache.get(mod);
  if (cached !== undefined) return cached;
  let found = false;
  const scan = nodes?.scan(EXTERNAL_MUTATION_KINDS);
  for (const fn of mod.functions) {
    eachNodeOfKinds(fn, scan, (node, statement) => {
      if (statement) return true;
      const e = node as IrExpr;
      if (
        (e.kind === "intrinsic" && e.name === "experimental.updateExternalBytesView") ||
        (e.kind === "libCall" && e.fn === "posix.munmapShared")
      ) {
        found = true;
        return false;
      }
      return true;
    });
    if (found) break;
  }
  externalMutationCache.set(mod, found);
  return found;
}

function summarizeBytesHeaderFn(
  fn: IrFunction,
  scan: IrKindScan | undefined,
): BytesHeaderLocalFact {
  let seeded = false;
  const callsSet = new Set<string>();
  const ctorsSet = new Set<string>();
  const virtualsSet = new Set<string>();

  eachTypedNodeOfKinds(
    fn,
    scan,
    (e: IrExpr): boolean => {
      if (seeded) return false;
      switch (e.kind) {
        case "intrinsic":
          if (e.name === "experimental.updateExternalBytesView") seeded = true;
          break;
        case "call":
          if (!e.callee.startsWith("%bytes.idxOr.")) callsSet.add(e.callee);
          break;
        case "new":
          ctorsSet.add(`%${e.className}.constructor`);
          break;
        case "virtualCall":
          virtualsSet.add(`${e.className}\0${e.method}`);
          break;
        case "bytesIntrinsic":
          if (e.method === "sortCompare" || hasCallbackOrDynArg(e.args)) seeded = true;
          break;
        case "arrIntrinsic":
          if (
            CALLBACK_ARR_METHODS.has(e.method) ||
            hasCallbackOrDynArg(e.args) ||
            (e.receiver.type.kind === "array" && e.receiver.type.elem.kind === "dyn")
          ) {
            seeded = true;
          }
          break;
        case "mapIntrinsic":
        case "setIntrinsic":
        case "strIntrinsic":
        case "regexIntrinsic":
          if (hasCallbackOrDynArg(e.args)) seeded = true;
          break;
        case "libCall":
          if (!isLeafLibCall(e.fn, e.args)) seeded = true;
          break;
        default:
          // Any expression kind not proven non-reentrant (including
          // jsonStringify, dynCheck, dynTest, instanceOf, callValue,
          // ffiCall, dynCall, etc.) may invoke user code.
          if (!PURE_NON_REENTRANT_EXPR_KINDS.has(e.kind)) seeded = true;
          break;
      }
      return !seeded;
    },
    (s: IrStmt): boolean => {
      if (seeded) return false;
      if (s.kind === "forOf") {
        const k = s.iterable.type.kind;
        if (k !== "array" && k !== "bytes" && k !== "string" && k !== "map" && k !== "set") {
          seeded = true;
          return false;
        }
      }
      return true;
    },
  );
  if (seeded) {
    return {
      seeded: true,
      calls: EMPTY_STR_ARRAY,
      ctors: EMPTY_STR_ARRAY,
      virtualCalls: EMPTY_STR_ARRAY,
    };
  }
  const toSorted = (s: ReadonlySet<string>): readonly string[] => {
    if (s.size === 0) return EMPTY_STR_ARRAY;
    const arr = [...s];
    if (arr.length > 1) arr.sort();
    return arr;
  };
  return {
    seeded: false,
    calls: toSorted(callsSet),
    ctors: toSorted(ctorsSet),
    virtualCalls: toSorted(virtualsSet),
  };
}

function bytesHeaderFactsEqual(a: BytesHeaderLocalFact, b: BytesHeaderLocalFact): boolean {
  if (a.seeded !== b.seeded) return false;
  if (a.seeded) return true;
  if (
    a.calls.length !== b.calls.length ||
    a.ctors.length !== b.ctors.length ||
    a.virtualCalls.length !== b.virtualCalls.length
  )
    return false;
  for (let i = 0; i < a.calls.length; i++) if (a.calls[i] !== b.calls[i]) return false;
  for (let i = 0; i < a.ctors.length; i++) if (a.ctors[i] !== b.ctors[i]) return false;
  for (let i = 0; i < a.virtualCalls.length; i++)
    if (a.virtualCalls[i] !== b.virtualCalls[i]) return false;
  return true;
}

/** Computes the cached set of function names in `mod` that may observe or cause
 * a `ScrBytes` header (`data` pointer or `len`) mutation during their execution. */
export function findBytesHeaderMutators(
  mod: IrModule,
  nodes?: IrNodeIndex,
  localFactsCache?: BytesHeaderLocalFactsCache,
): ReadonlySet<string> {
  if (mod.bytesHeadersMutable === true) {
    return new Set(mod.functions.map((fn) => fn.name));
  }
  const cached = mutatorsCache.get(mod);
  if (cached !== undefined) return cached;
  if (!hasExternalBytesViewMutation(mod, nodes)) {
    const empty: ReadonlySet<string> = new Set();
    mutatorsCache.set(mod, empty);
    return empty;
  }

  const fnNames = new Set(mod.functions.map((fn) => fn.name));
  const dispatch = new VirtualTargets(mod.classes ?? []);
  const mutators = new Set<string>();
  const reverseEdges = new Map<string, string[]>();
  const scan = nodes?.scanExcept(BYTES_MUTATOR_SKIPPED_KINDS);

  const addEdge = (caller: string, callee: string): void => {
    let callers = reverseEdges.get(callee);
    if (callers === undefined) {
      callers = [];
      reverseEdges.set(callee, callers);
    }
    callers.push(caller);
  };

  for (const fn of mod.functions) {
    if (fn.async === true || fn.generator !== undefined) {
      mutators.add(fn.name);
      continue;
    }
    let fact: BytesHeaderLocalFact;
    if (localFactsCache !== undefined) {
      const digest = functionDigestCached(fn);
      const hit = localFactsCache.getBytesHeader(digest);
      if (hit !== null) {
        if (localFactsCache.verify) {
          const fresh = summarizeBytesHeaderFn(fn, scan);
          if (!bytesHeaderFactsEqual(hit, fresh)) {
            throw new Error(`emit-local-facts bytesHeader verify mismatch in ${fn.name}`);
          }
        }
        fact = hit;
      } else {
        fact = summarizeBytesHeaderFn(fn, scan);
        localFactsCache.setBytesHeader(digest, fact);
      }
    } else {
      fact = summarizeBytesHeaderFn(fn, scan);
    }
    if (fact.seeded) {
      mutators.add(fn.name);
      continue;
    }
    let seeded = false;
    for (let i = 0; i < fact.calls.length; i++) {
      const callee = fact.calls[i]!;
      if (fnNames.has(callee)) addEdge(fn.name, callee);
      else {
        seeded = true;
        break;
      }
    }
    if (seeded) {
      mutators.add(fn.name);
      continue;
    }
    for (let i = 0; i < fact.ctors.length; i++) {
      const ctor = fact.ctors[i]!;
      if (fnNames.has(ctor)) addEdge(fn.name, ctor);
    }
    for (let i = 0; i < fact.virtualCalls.length; i++) {
      const vc = fact.virtualCalls[i]!;
      const sep = vc.indexOf("\0");
      const className = vc.slice(0, sep);
      const method = vc.slice(sep + 1);
      const targets = dispatch.targets(className, method);
      if (targets === null) {
        seeded = true;
        break;
      }
      for (let t = 0; t < targets.length; t++) {
        const target = targets[t]!;
        if (fnNames.has(target)) addEdge(fn.name, target);
        else {
          seeded = true;
          break;
        }
      }
      if (seeded) break;
    }
    if (seeded) mutators.add(fn.name);
  }

  // Reverse call-graph fixpoint: any caller of a mutator is also a mutator.
  const queue = [...mutators];
  for (let i = 0; i < queue.length; i++) {
    const callee = queue[i]!;
    const callers = reverseEdges.get(callee);
    if (callers === undefined) continue;
    for (const caller of callers) {
      if (!mutators.has(caller)) {
        mutators.add(caller);
        queue.push(caller);
      }
    }
  }
  mutatorsCache.set(mod, mutators);
  return mutators;
}
