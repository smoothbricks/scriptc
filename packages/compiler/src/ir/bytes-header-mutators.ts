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
import type { IrExpr, IrModule, IrStmt } from "./ir.js";
import { eachNodeOfKinds, type IrNodeIndex, type IrNodeKind } from "./node-index.js";
import { everyStmtList } from "./traverse.js";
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

const externalMutationCache = new WeakMap<IrModule, boolean>();
const mutatorsCache = new WeakMap<IrModule, ReadonlySet<string>>();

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

/** Computes the cached set of function names in `mod` that may observe or cause
 * a `ScrBytes` header (`data` pointer or `len`) mutation during their execution. */
export function findBytesHeaderMutators(mod: IrModule, nodes?: IrNodeIndex): ReadonlySet<string> {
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
    let seeded = false;
    const seed = (): void => {
      seeded = true;
      mutators.add(fn.name);
    };
    everyStmtList(fn.body, {
      expr: (e: IrExpr): boolean => {
        if (seeded) return false;
        switch (e.kind) {
          case "intrinsic":
            if (e.name === "experimental.updateExternalBytesView") seed();
            break;
          case "call":
            if (e.callee.startsWith("%bytes.idxOr.")) break;
            if (fnNames.has(e.callee)) addEdge(fn.name, e.callee);
            else seed();
            break;
          case "new": {
            const ctor = `%${e.className}.constructor`;
            if (fnNames.has(ctor)) addEdge(fn.name, ctor);
            break;
          }
          case "virtualCall": {
            const targets = dispatch.targets(e.className, e.method);
            if (targets === null) {
              seed();
            } else {
              for (const t of targets) {
                if (fnNames.has(t)) addEdge(fn.name, t);
                else seed();
              }
            }
            break;
          }
          case "bytesIntrinsic":
            if (e.method === "sortCompare" || hasCallbackOrDynArg(e.args)) seed();
            break;
          case "arrIntrinsic":
            if (
              CALLBACK_ARR_METHODS.has(e.method) ||
              hasCallbackOrDynArg(e.args) ||
              (e.receiver.type.kind === "array" && e.receiver.type.elem.kind === "dyn")
            ) {
              seed();
            }
            break;
          case "mapIntrinsic":
          case "setIntrinsic":
          case "strIntrinsic":
          case "regexIntrinsic":
            if (hasCallbackOrDynArg(e.args)) seed();
            break;
          case "libCall":
            if (!isLeafLibCall(e.fn, e.args)) seed();
            break;
          default:
            // Any expression kind not proven non-reentrant (including
            // jsonStringify, dynCheck, dynTest, instanceOf, callValue,
            // ffiCall, dynCall, etc.) may invoke user code.
            if (!PURE_NON_REENTRANT_EXPR_KINDS.has(e.kind)) seed();
            break;
        }
        return !seeded;
      },
      stmt: (s: IrStmt): boolean => {
        if (seeded) return false;
        if (s.kind === "forOf") {
          const k = s.iterable.type.kind;
          if (k !== "array" && k !== "bytes" && k !== "string" && k !== "map" && k !== "set") {
            seed();
            return false;
          }
        }
        return true;
      },
    });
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
