/* Cheap whole-module may-throw analysis (see computeMayThrow). Pure function
 * of the IR module; the emitter consults the result to place unwind checks. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IrExpr, IrFunction, IrStmt, IrModule, IrType, SrcLoc } from "../ir/ir.js";
import { IrReader, IrWriter, functionDigestCached } from "../ir/codec.js";
import type { CachedStackCheckFact, EmitLocalFactsCache } from "./llvm/emit-local-facts.js";
import {
  isFfiCallbackParam,
  isRefCounted,
  MAY_THROW_ARR_METHODS,
  MAY_THROW_BYTES_METHODS,
  typeKey,
} from "../ir/ir.js";
import { MAY_THROW_LIB_FNS } from "../ir/builtin-effects.js";
import type { IrLibFn } from "../ir/builtin-signatures.js";
import { byteNumberAccess, byteNumberRange, isDataViewNumberMethod } from "../ir/byte-numbers.js";
import { findBytesHeaderMutators } from "../ir/bytes-header-mutators.js";
import { everyExprChild, everyStmtChild } from "../ir/traverse.js";
import { eachNodeOfKinds, type IrKindScan, type IrNodeIndex, type IrNodeKind } from "../ir/node-index.js";
import { hasRetainedFfiCallback } from "./ffi-callbacks.js";
import { verifiedBytesBounds } from "./llvm/bytes-bounds.js";
import { preservesDynTest } from "./llvm/checked-value-lifetimes.js";
import {
  computePublishedTypes,
  MUTATING_ARRAY_METHODS,
  MUTATING_COLLECTION_METHODS,
  type PublishedTypes,
  writesPublished,
} from "./publication.js";
import {
  analyzeIntegerRanges,
  INT32_RANGE,
  integerArithmeticRange,
  type IntegerRange,
  type IntegerRanges,
} from "../ir/integer-ranges.js";
import { stripCloneSuffix } from "../ir/clone-contracts.js";
import { Int32Slots } from "../ir/int32-slots.js";
import { VirtualTargets } from "../ir/virtual-targets.js";
import {
  bigintLiteralValue,
  inferExactUInt64Locals,
  isUInt64Value,
  provenNonZeroBigInt,
  uint64Mode,
  type UInt64Leaf,
} from "../ir/uint64-trees.js";
import type { FactsIndex } from "../contracts/facts-index.js";

/** The longest typed array every target allocates. The wasm32 runtime (scr_bytes.c) throws a
 * RangeError before allocating when the length exceeds SIZE_MAX / 8, and SIZE_MAX is 2^32 - 1
 * there. The NoThrow check (contracts/check.ts) holds on every target, so a size is proven only
 * up to this. */
const TYPED_ARRAY_MAX_LENGTH = 0x1fffffff;

/** Methods whose runtime paths allocate heap storage and can therefore raise
 * a catchable out-of-memory RangeError when `fallibleAlloc` is active. */
const ALLOC_BYTES_METHODS: ReadonlySet<string> = new Set([
  "slice",
  "subarray",
  "toReversed",
  "with",
  "join",
  "toArray",
  "toString",
  "toStringVar",
  "buffer",
  "dataViewNew",
  "bufferView",
]);
const ALLOC_ARR_METHODS: ReadonlySet<string> = new Set([
  "push",
  "pushSpread",
  "concatSpread",
  "unshift",
  "unshiftSpread",
  "pop",
  "shift",
  "join",
  "slice",
  "toReversed",
  "sortPrimitive",
  "toSortedPrimitive",
  "sortValues",
  "sortDense",
  "toSpliced",
  "with",
  "withUndefined",
  "splice",
  "spliceInsert",
  "flatCopy",
  "flatOne",
]);
const ALLOC_STR_METHODS: ReadonlySet<string> = new Set([
  "charAt",
  "slice",
  "substring",
  "repeat",
  "trim",
  "trimStart",
  "trimEnd",
  "split",
  "padStart",
  "padEnd",
  "toLowerCase",
  "toUpperCase",
  "normalize",
  "toWellFormed",
  "cpAtByte",
]);
const ALLOC_MAP_METHODS: ReadonlySet<string> = new Set([
  "set",
  "get",
  "clone",
  "keySet",
  "valueSet",
]);
const ALLOC_SET_METHODS: ReadonlySet<string> = new Set(["add", "clone", "toArray"]);

/** Why a function may throw (computeMayThrow's `explain` option): its own
 * throwing operation, or the first call edge to a function that may throw. */
export type MayThrowReason =
  | { kind: "seed"; what: string; loc: SrcLoc | null }
  | { kind: "call"; callee: string; loc: SrcLoc | null }
  | { kind: "indirect"; target: string; loc: SrcLoc | null };

/** Cheap may-throw analysis (cost discipline: functions that transitively
 * CANNOT throw pay for no pending-exception checks). A function may throw
 * iff it contains a `throw`, calls a may-throw function (direct `call` or
 * `new`-invoked constructor), or performs a `callValue` while ANY function
 * a closure is ever made over may throw (the callee of an indirect call is
 * unknown, but it must be a closure target of this whole-program module).
 * Fixpoint over the call graph; runtime traps (array OOB etc.) are aborts,
 * not exceptions, so most intrinsics never contribute. The module evaluator's
 * internal await and throwing library calls are the exceptions: both can
 * surface a catchable rejection/error and seed the fixpoint like a `throw`.
 *
 * Handlers discharge what they handle: a throwing operation or call inside
 * a `try` with a `catch`, or inside a `try`/`catch` whose `finally` never
 * completes normally (it returns, breaks or continues, which discards the
 * pending exception), cannot propagate out of that statement, so it adds no
 * seed and no call edge. The `catch` and `finally` bodies themselves are
 * analyzed like any other code, which keeps rethrows exact. Worker programs
 * and generator bodies keep the conservative answer: a termination request
 * and a generator's `.return()` unwind through `catch`. */
export function computeMayThrow(
  mod: IrModule,
  options: {
    /** Native stack checks: true for the functions that check on entry (one
     * per call cycle, see stackCheckedFunctions); "everyCycleMember" for a
     * model in which every function on a cycle checks, which answers a
     * superset that does not depend on that choice. */
    stackChecks?: boolean | "everyCycleMember";
    explain?: boolean;
    /** computePublishedTypes(mod), when the caller already has it. */
    published?: ReturnType<typeof computePublishedTypes>;
    /** The module's node index, read instead of walking the bodies. */
    nodes?: IrNodeIndex;
    /** The caller's proven facts bound to the IR (supplies proven non-zero
     * divisors and proven in-bounds accesses). */
    facts?: FactsIndex;
    /** When true (or whenever `facts` is provided), CheckFree drops a bounds
     * throw only for accesses proven locally or attested by `facts`. */
    requireProofs?: boolean;
    /** Whole-program int32 slot facts (analyzeInt32Slots), when already
     * computed by the emitter: lets may-throw use the same inferred integer
     * ranges that function emission uses. */
    int32Slots?: Int32Slots;
    /** Answer which functions may end a host's step instead (llvm/
     * lent-region.ts): the named functions do, through the same call,
     * construction and indirect edges, and no handler stops it. Nothing
     * else seeds the answer. */
    endsStep?: ReadonlySet<string>;
    /** Heap allocations raise a catchable out-of-memory RangeError instead of
     * trapping (freestanding wasm32). Non-allocating functions stay non-throwing. */
    fallibleAlloc?: boolean;
    /** Target pointer width for target-dependent typed-array length bounds. */
    pointerBits?: 32 | 64;
    /** Precomputed constant global ranges from a full module when `mod` is a
     * scoped subgraph (contracts/check.ts checkNoThrow). */
    constantGlobals?: () => ReadonlyMap<string, IntegerRange>;
    /** Precomputed bytes-header mutators from a full module when `mod` is a
     * scoped subgraph (may be supplied lazily as a thunk). */
    bytesHeaderMutators?: ReadonlySet<string> | (() => ReadonlySet<string>);
    /** Optional emit-cache directory for persisting pure per-function local
     * may-throw summaries across incremental builds. */
    emitCacheDir?: string;
    /** Optional shared per-function local-facts cache for `stackCheckGraph`. */
    localFactsCache?: EmitLocalFactsCache;
  } = {},
): {
  fns: Set<string>;
  /** With `explain`: the reason each may-throw function was marked. */
  why?: Map<string, MayThrowReason>;
  indirect: boolean;
  /** Worker programs: the functions that poll for termination on entry. */
  workerEntryPolls?: Set<string>;
  /** With `stackChecks`: the functions that check the native stack guard on
   * entry (and may therefore throw the stack-overflow RangeError). */
  stackChecks?: Set<string>;
} {
  const terminations =
    (mod.workerThreads ?? mod.workers === true) === true
      ? workerTerminationPolls(mod, options.nodes)
      : null;
  const stackGraph =
    options.stackChecks === undefined || options.stackChecks === false
      ? null
      : stackCheckGraph(mod, options.nodes, options.localFactsCache);
  const stackChecks =
    stackGraph === null
      ? null
      : options.stackChecks === "everyCycleMember"
        ? stackGraph.cyclic
        : cycleGuards(stackGraph);
  // Stores that can reach a published object throw the frozen TypeError.
  const published =
    options.published !== undefined ? options.published : computePublishedTypes(mod);
  interface Facts {
    throws: boolean;
    callees: string[];
    callsValue: boolean;
    /** True when `callees` is already deduplicated (cached hit), skipping `new Set(f.callees)`. */
    calleesDeduplicated?: boolean;
    /** With `explain`: the first throwing operation, the first site of each
     * callee, and the first indirect call. */
    seed?: MayThrowReason;
    calleeLocs?: Map<string, SrcLoc>;
    callValueLoc?: SrcLoc;
  }
  const explain = options.explain === true;
  const fallibleAlloc = options.fallibleAlloc === true;
  const capturedFns = fallibleAlloc
    ? new Set(mod.functions.filter((fn) => fn.captures !== undefined).map((fn) => fn.name))
    : null;
  const facts = new Map<string, Facts>();
  const closureTargets = new Set<string>();
  // Whether a checked conversion into `type` can mint a function adapter: a
  // function type, or a record, tuple, array, collection, promise or union
  // that holds one in a member, an element or an arm. It is reachability in
  // the type graph: one query expands each record and union once, and when
  // it finds no function, none of the types it expanded holds one either, so
  // all of them are answered for good. (A walk that only remembers its own
  // path expands a type shared by many members once per path to it.)
  // The declarations by id, built at the first conversion that asks.
  let recordsById: Map<string, NonNullable<IrModule["records"]>[number]> | null = null;
  let unionsById: Map<string, NonNullable<IrModule["unions"]>[number]> | null = null;
  const holdsFunctionKnown = new Map<string, boolean>();
  const holdsFunction = (root: IrType): boolean => {
    const expanded = new Set<string>();
    const reaches = (type: IrType): boolean => {
      switch (type.kind) {
        case "func":
          return true;
        case "array":
        case "set":
          return reaches(type.elem);
        case "map":
          return reaches(type.key) || reaches(type.value);
        case "promise":
          return reaches(type.inner);
        case "record":
        case "union": {
          const key = type.kind === "record" ? `r:${type.shapeId}` : `u:${type.unionId}`;
          const known = holdsFunctionKnown.get(key);
          if (known !== undefined) return known;
          // Expanded earlier in this query: what it reaches is being, or
          // has been, looked at from there.
          if (expanded.has(key)) return false;
          expanded.add(key);
          let answer = false;
          if (type.kind === "record") {
            recordsById ??= new Map((mod.records ?? []).map((record) => [record.id, record]));
            const shape = recordsById.get(type.shapeId);
            answer =
              shape !== undefined &&
              (shape.fields.some((field) => reaches(field.type)) ||
                (shape.indexValue !== undefined && reaches(shape.indexValue)));
          } else {
            unionsById ??= new Map((mod.unions ?? []).map((union) => [union.id, union]));
            answer = unionsById.get(type.unionId)?.arms.some((arm) => reaches(arm)) === true;
          }
          if (answer) holdsFunctionKnown.set(key, true);
          return answer;
        }
        default:
          return false;
      }
    };
    const answer = reaches(root);
    if (!answer) for (const key of expanded) holdsFunctionKnown.set(key, false);
    return answer;
  };
  // FUNC-targeted dynChecks synthesize adapter closures outside the IR's
  // closure table; any callValue may then reach a throwing body.
  let sawDynFuncAdapter = false;
  // A bindAtCall generator binds parameters at the call. For an async one
  // that prologue still runs inside the call, so the async exclusion below
  // must not apply: the call can throw synchronously.
  const asyncFns = new Set(
    mod.functions
      .filter((fn) => fn.async && !(fn.generator !== undefined && fn.generator.bindAtCall === true))
      .map((fn) => fn.name),
  );
  // Generator functions follow the async exclusion: CALLING one only
  // allocates the suspended fiber (nothing runs, nothing can throw) — a
  // body throw surfaces at genResume, which seeds unconditionally below.
  // A bindAtCall generator (a parameter prologue that destructures or
  // defaults) is the exception: its spawn wrapper runs that prologue inside
  // the call, so the call can throw and takes an ordinary call edge.
  const genFns = new Set(
    mod.functions
      .filter((fn) => fn.generator !== undefined && fn.generator.bindAtCall !== true)
      .map((fn) => fn.name),
  );
  const callbackFfiImports = new Set(
    (mod.ffiImports ?? [])
      .filter((entry) => entry.params.some(isFfiCallbackParam))
      .map((entry) => entry.name),
  );
  const manifestHasRetainedCallback = hasRetainedFfiCallback(mod.ffiImports ?? []);
  // Method name → every class's implementation of it (virtualCall callees).
  const methodImpls = new Map<string, string[]>();
  const classes = new Map((mod.classes ?? []).map((cls) => [cls.name, cls]));
  const dispatch = new VirtualTargets(mod.classes ?? []);
  const constructorClasses = new Map<string, string>();
  const classValueCallers = new Map<string, Set<string>>();
  const tdzGlobals = new Set((mod.globals ?? []).filter((g) => g.tdz).map((g) => g.id));
  for (const cls of mod.classes ?? []) {
    constructorClasses.set(`%${cls.name}.constructor`, cls.name);
    for (const m of cls.methods ?? []) {
      let list = methodImpls.get(m);
      if (!list) methodImpls.set(m, (list = []));
      list.push(`%${cls.name}.${m}`);
    }
  }
  // Termination requests unwind through every handler of a worker program,
  // and so does the end of a step.
  const endsStep = options.endsStep;
  const handlersCatchAll = mod.workers !== true && endsStep === undefined;
  const strictProofs = options.requireProofs === true || options.facts !== undefined;
  const checkFreeSet = new Set(mod.contracts?.checkFree ?? []);
  const int32ParamsSet = new Set(mod.contracts?.int32Params ?? []);
  const int32LocalsSet = new Set(mod.contracts?.int32Locals ?? []);
  const int32ReturnsSet = new Set(mod.contracts?.int32Returns ?? []);
  const int32FieldsSet = new Set(mod.contracts?.int32Fields ?? []);
  const uint64ParamsSet = new Set(mod.contracts?.uint64Params ?? []);
  const uint64LocalsSet = new Set(mod.contracts?.uint64Locals ?? []);
  const uint64ReturnsSet = new Set(mod.contracts?.uint64Returns ?? []);
  const uint64FieldsSet = new Set(mod.contracts?.uint64Fields ?? []);
  const I64_MIN = -(1n << 63n);
  const I64_MAX = (1n << 63n) - 1n;
  const int32Slots =
    options.int32Slots ?? (int32FieldsSet.size > 0 ? new Int32Slots(classes) : null);
  const isCheckFree = (name: string): boolean => {
    if (checkFreeSet.has(name)) return true;
    const stripped = stripCloneSuffix(name);
    return stripped !== name && checkFreeSet.has(stripped);
  };
  // Ranges of the module's constant numeric globals, computed on the first range query.
  let constantGlobals: ReadonlyMap<string, IntegerRange> | null = null;
  const constants = (): ReadonlyMap<string, IntegerRange> =>
    (constantGlobals ??=
      options.constantGlobals !== undefined
        ? options.constantGlobals()
        : constantGlobalRanges(mod, options.nodes));
  let bytesHeaderMutatorsSet: ReadonlySet<string> | null = null;
  const getBytesHeaderMutators = (): ReadonlySet<string> => {
    if (bytesHeaderMutatorsSet === null) {
      bytesHeaderMutatorsSet =
        typeof options.bytesHeaderMutators === "function"
          ? options.bytesHeaderMutators()
          : (options.bytesHeaderMutators ?? findBytesHeaderMutators(mod, options.nodes));
    }
    return bytesHeaderMutatorsSet;
  };
  const useLocalCache =
    options.emitCacheDir !== undefined &&
    options.emitCacheDir !== "" &&
    !explain &&
    !fallibleAlloc &&
    endsStep === undefined &&
    !manifestHasRetainedCallback;
  const verifyLocalCache = useLocalCache && process.env["SCRIPTC_EMIT_VERIFY"] === "1";
  const contextFlags =
    (mod.workers === true ? 1 : 0) |
    (mod.bytesHeadersMutable === true ? 2 : 0) |
    (mod.bytesViewsRegistry === true ? 4 : 0) |
    (strictProofs ? 8 : 0);
  const emitCacheDir = options.emitCacheDir ?? "";
  const localCachePath = useLocalCache ? join(emitCacheDir, "may-throw-v4.bin") : "";
  const localCache = useLocalCache ? readMayThrowCacheShared(localCachePath) : null;
  let localCacheDirty = false;
  for (const fn of mod.functions) {
    const fnIsCheckFree = isCheckFree(fn.name);
    const fnFacts = options.facts?.functionFor(fn) ?? null;
    const fnContextFlags =
      contextFlags |
      (fnFacts !== null
        ? 16 |
          (fnFacts.checkFree ? 32 : 0) |
          (fnFacts.requirements?.established === true ? 64 : 0)
        : 0);
    // Functions with `fnFacts !== null` are safe to cache because every AST
    // site that consults `attestedAccesses`, `attestedDivs`, or `provenBytesGets`
    // (`bytesIntrinsic`, `bytesNew`, `bigint.*`, `%bigint.scalar.*`,
    // `getFnRanges()`, `isFnHeadersMutable()`) sets `fnLocalCacheable = false`,
    // and `fnContextFlags` separates fact-bearing vs fact-free entries.
    const canUseCacheForFn = localCache !== null && !fnIsCheckFree;
    let cachedVerifyHit: CachedLocalMayThrow | null = null;
    let cachedVerifyPubThrows = false;
    let fnDigest: string | null = null;
    if (canUseCacheForFn) {
      fnDigest = functionDigestCached(fn);
      const hit = localCache.get(fnDigest);
      if (hit !== undefined && hit.contextFlags === fnContextFlags) {
        let pubStatus = 0; // 0 = no throw, 1 = throws, -1 = must re-scan (guarded fieldSet may be privateStore)
        if (published !== null && hit.writeKeys.length > 0) {
          pubStatus = evaluatePublishedWriteKeys(published, hit.writeKeys);
        }
        if (pubStatus >= 0) {
          if (verifyLocalCache) {
            cachedVerifyHit = hit;
            cachedVerifyPubThrows = pubStatus === 1;
          } else {
            let hitThrows = hit.throws || pubStatus === 1;
            if (!hitThrows && hit.globalRefs.length > 0 && tdzGlobals.size > 0) {
              for (let gi = 0; gi < hit.globalRefs.length; gi++) {
                if (tdzGlobals.has(hit.globalRefs[gi]!)) {
                  hitThrows = true;
                  break;
                }
              }
            }
            const f: Facts = {
              throws: hitThrows,
              callees: [],
              callsValue: hit.callsValue,
              calleesDeduplicated: true,
            };
            for (let ci = 0; ci < hit.rawCallees.length; ci++) {
              const callee = hit.rawCallees[ci]!;
              if (!asyncFns.has(callee) && !genFns.has(callee)) f.callees.push(callee);
            }
            for (let cli = 0; cli < hit.closures.length; cli++)
              closureTargets.add(hit.closures[cli]!);
            if (terminations?.polls.has(fn.name)) f.throws = true;
            if (stackChecks?.has(fn.name)) f.throws = true;
            facts.set(fn.name, f);
            continue;
          }
        }
      }
    }
    let fnLocalCacheable = canUseCacheForFn;
    let tdzGlobalThrows = false;
    let publishedWriteThrows = false;
    const rawCalleesForCache: string[] | null = canUseCacheForFn ? [] : null;
    const closuresForCache: string[] | null = canUseCacheForFn ? [] : null;
    const globalRefsForCache: string[] | null = canUseCacheForFn ? [] : null;
    const writeKeysForCache: string[] | null = canUseCacheForFn ? [] : null;
    let fnLocalIds: Set<string> | null = null;
    if (canUseCacheForFn) {
      fnLocalIds = new Set<string>();
      for (let li = 0; li < fn.locals.length; li++) fnLocalIds.add(fn.locals[li]!.id);
      for (let pi = 0; pi < fn.params.length; pi++) fnLocalIds.add(fn.params[pi]!.localId);
      if (fn.captures !== undefined) {
        for (let ci = 0; ci < fn.captures.length; ci++) fnLocalIds.add(fn.captures[ci]!.localId);
      }
      if (fn.classCaptures !== undefined) {
        for (let ci = 0; ci < fn.classCaptures.length; ci++)
          fnLocalIds.add(fn.classCaptures[ci]!.localId);
      }
    }
    let fnHeadersMutableCache: boolean | undefined;
    const isFnHeadersMutable = (): boolean => {
      fnLocalCacheable = false;
      return (fnHeadersMutableCache ??=
        mod.bytesHeadersMutable === true || getBytesHeaderMutators().has(fn.name));
    };
    const fnCheckFree = !mod.workers && fnIsCheckFree && (strictProofs || !isFnHeadersMutable());
    let attestedAccessesCache: ReadonlySet<IrExpr | IrStmt> | null | undefined;
    const getAttestedAccesses = (): ReadonlySet<IrExpr | IrStmt> | undefined => {
      if (attestedAccessesCache === undefined) {
        attestedAccessesCache =
          fnFacts !== null && options.facts !== undefined
            ? options.facts.attestedAccesses(fn, fnFacts)
            : null;
      }
      return attestedAccessesCache === null ? undefined : attestedAccessesCache;
    };
    let attestedDivsCache: ReadonlySet<IrExpr> | null | undefined;
    const getAttestedDivs = (): ReadonlySet<IrExpr> | null => {
      if (attestedDivsCache === undefined) {
        attestedDivsCache =
          fnFacts !== null && options.facts !== undefined
            ? options.facts.attestedNonZeroDivisors(fn, fnFacts)
            : null;
      }
      return attestedDivsCache;
    };
    let strictBounds: ReadonlySet<IrExpr | IrStmt> | undefined;
    const getStrictBounds = (): ReadonlySet<IrExpr | IrStmt> =>
      (strictBounds ??= verifiedBytesBounds(
        fn,
        getFnRanges(),
        isFnHeadersMutable(),
        getAttestedAccesses(),
        options.pointerBits ?? 64,
      ));
    const localBoundsProven = (node: IrExpr | IrStmt): boolean =>
      !mod.workers && !isFnHeadersMutable() && getStrictBounds().has(node);
    const boundsDischarged = (node: IrExpr | IrStmt): boolean =>
      (fnCheckFree && (!strictProofs || getStrictBounds().has(node))) || localBoundsProven(node);
    const externalUint64Leaf: UInt64Leaf = (e) => {
      switch (e.kind) {
        case "varRef":
        case "assignExpr":
          return uint64LocalsSet.has(`\0${e.localId}`) ? "exact" : null;
        case "recordGet":
          return uint64FieldsSet.has(`${e.shapeId}\0${e.field}`) ? "exact" : null;
        case "call":
          return uint64ReturnsSet.has(e.callee) ? "exact" : null;
        case "libCall": {
          if (e.fn !== "bigint.fromF64" || e.args.length !== 1) return null;
          const arg = e.args[0]!;
          if (arg.kind === "numLit") {
            if (!Number.isSafeInteger(arg.value)) return null;
            return arg.value >= 0 ? "exact" : "wrap";
          }
          const r = getFnRanges().get(arg);
          if (r == null || !Number.isSafeInteger(r.min) || !Number.isSafeInteger(r.max))
            return null;
          return r.min >= 0 ? "exact" : "wrap";
        }
        default:
          return null;
      }
    };
    let knownUint64Locals: Set<string> | null = null;
    const getKnownUint64Locals = (): Set<string> => {
      fnLocalCacheable = false;
      if (knownUint64Locals !== null) return knownUint64Locals;
      const declared = new Set<string>();
      for (const local of fn.locals) {
        if (
          uint64LocalsSet.has(`${fn.name}\0${local.id}`) ||
          uint64ParamsSet.has(`${fn.name}\0${local.id}`)
        )
          declared.add(local.id);
      }
      const { inferred } = inferExactUInt64Locals(fn, declared, externalUint64Leaf);
      for (const id of inferred) declared.add(id);
      knownUint64Locals = declared;
      return declared;
    };
    const uint64Leaf: UInt64Leaf = (e) => {
      if (e.kind === "varRef" || e.kind === "assignExpr") {
        if (getKnownUint64Locals().has(e.localId) || uint64LocalsSet.has(`\0${e.localId}`))
          return "exact";
        return null;
      }
      return externalUint64Leaf(e);
    };
    let fnRanges: IntegerRanges | null = null;
    const getFnRanges = (): IntegerRanges => {
      fnLocalCacheable = false;
      if (fnRanges !== null) return fnRanges;
      const slotFacts = options.int32Slots?.facts(fn.name);
      const params = new Map<string, IntegerRange>(slotFacts?.params ?? []);
      for (const p of fn.params) {
        if (!params.has(p.localId) && int32ParamsSet.has(`${fn.name}\0${p.localId}`))
          params.set(p.localId, INT32_RANGE);
      }
      const slotLocals = slotFacts?.locals;
      const slotCall = slotFacts?.call;
      const slotField = slotFacts?.field;
      const provenGets =
        options.facts !== undefined
          ? options.facts.provenBytesGetsFor(fn, fnCheckFree, getAttestedAccesses(), fnFacts)
          : {};
      fnRanges = analyzeIntegerRanges(fn, {
        ...slotFacts,
        ...provenGets,
        ...(params.size > 0 ? { params } : {}),
        ...(slotLocals !== undefined || int32LocalsSet.size > 0 || constants().size > 0
          ? {
              locals: (id: string) =>
                constants().get(id) ??
                slotLocals?.(id) ??
                (int32LocalsSet.has(`${fn.name}\0${id}`) || int32LocalsSet.has(`\0${id}`)
                  ? INT32_RANGE
                  : null),
            }
          : {}),
        ...(slotCall !== undefined || int32ReturnsSet.size > 0
          ? {
              call: (callee: string) =>
                slotCall?.(callee) ?? (int32ReturnsSet.has(callee) ? INT32_RANGE : null),
            }
          : {}),
        ...(slotField !== undefined || int32Slots !== null
          ? {
              field: (className: string, field: string) => {
                const fromSlot = slotField?.(className, field);
                if (fromSlot !== undefined && fromSlot !== null) return fromSlot;
                const family = int32Slots?.family(className, field) ?? null;
                return family !== null && int32FieldsSet.has(family) ? INT32_RANGE : null;
              },
            }
          : {}),
      });
      return fnRanges;
    };
    const isProvenIntForBigInt = (arg: IrExpr): boolean => {
      if (arg.kind === "varRef") {
        if (
          int32ParamsSet.has(`${fn.name}\0${arg.localId}`) ||
          int32LocalsSet.has(`${fn.name}\0${arg.localId}`) ||
          int32LocalsSet.has(`\0${arg.localId}`)
        ) {
          return true;
        }
      } else if (arg.kind === "call" && int32ReturnsSet.has(arg.callee)) {
        return true;
      } else if (arg.kind === "fieldGet" && int32Slots !== null) {
        const family = int32Slots.family(arg.className, arg.field);
        if (family !== null && int32FieldsSet.has(family)) return true;
      }
      const r = getFnRanges().get(arg);
      return r !== null && r !== undefined;
    };
    const f: Facts = { throws: false, callees: [], callsValue: false };
    // Inside a region whose exceptions a handler of this function takes:
    // nothing seeds and no call edge can carry an exception out.
    let guarded = 0;
    const handlers = handlersCatchAll && !fn.generator;
    if (explain) f.calleeLocs = new Map();
    // TDZ reads and non-initializing writes can throw ReferenceError.
    // Capture locals carry the same flag as the declaring binding.
    // Every TDZ global counts for both reads and writes; the module's set is
    // shared by every function.
    let tdzLocals: ReadonlySet<string> = EMPTY_MT_SET;
    let mutableTdzLocals: ReadonlySet<string> = EMPTY_MT_SET;
    {
      let tdzSet: Set<string> | null = null;
      let mutTdzSet: Set<string> | null = null;
      for (let li = 0; li < fn.locals.length; li++) {
        const l = fn.locals[li]!;
        if (l.tdz) {
          if (tdzSet === null) tdzSet = new Set();
          tdzSet.add(l.id);
          if (l.mutable) {
            if (mutTdzSet === null) mutTdzSet = new Set();
            mutTdzSet.add(l.id);
          }
        }
      }
      if (tdzSet !== null) tdzLocals = tdzSet;
      if (mutTdzSet !== null) mutableTdzLocals = mutTdzSet;
    }
    const boxedLocals = fallibleAlloc
      ? new Set(fn.locals.filter((l) => l.boxed && !l.stackCell).map((l) => l.id))
      : null;
    // Traverse typed executable nodes without copying the IR into unknown.
    const visit = (rec: IrExpr | IrStmt): boolean => {
      const threw = f.throws;
      const callees = f.callees.length;
      if (writeKeysForCache !== null && guarded === 0) {
        const wk = publishedWriteKeyOf(rec);
        if (wk !== null) writeKeysForCache.push(wk);
      }
      if (published !== null && writesPublished(published, rec)) {
        if (canUseCacheForFn) {
          if (guarded === 0) publishedWriteThrows = true;
        } else {
          f.throws = true;
        }
      }
      switch (rec.kind) {
        case "throw":
        case "rethrow":
        // The deferred JS compile fence throws catchably when executed.
        case "runtimeFence":
          f.throws = true;
          break;
        case "varRef":
        case "incDec":
        case "assignExpr":
          if (
            globalRefsForCache !== null &&
            guarded === 0 &&
            (rec.localId.startsWith("%g.") || !fnLocalIds!.has(rec.localId))
          ) {
            globalRefsForCache.push(rec.localId);
          }
          if (tdzLocals.has(rec.localId)) {
            f.throws = true;
          } else if (tdzGlobals.has(rec.localId)) {
            if (canUseCacheForFn) {
              if (guarded === 0) tdzGlobalThrows = true;
            } else {
              f.throws = true;
            }
          }
          break;
        case "assign":
          // A declaration is allowed to fill an empty box. Legacy const
          // TDZ stores also initialize; only mutable subsequent stores
          // introduce the new write-side exception edge.
          if (rec.initializes !== true) {
            if (
              globalRefsForCache !== null &&
              guarded === 0 &&
              (rec.localId.startsWith("%g.") || !fnLocalIds!.has(rec.localId))
            ) {
              globalRefsForCache.push(rec.localId);
            }
            if (mutableTdzLocals.has(rec.localId)) {
              f.throws = true;
            } else if (tdzGlobals.has(rec.localId)) {
              if (canUseCacheForFn) {
                if (guarded === 0) tdzGlobalThrows = true;
              } else {
                f.throws = true;
              }
            }
          }
          break;
        case "dynCheck":
        case "caughtCheck":
          fnLocalCacheable = false;
          // A checked cast throws (catchably) on validation failure —
          // seeds the fixpoint exactly like a `throw` statement. A dynCheck
          // whose target holds a function (the target itself, or a member,
          // an element or an arm of it) can also mint an ADAPTER closure
          // whose body throws: argument/result validation inside a later
          // callValue, or the function behind it, which is not one of this
          // module's closures when a Node island made it. Those adapters are
          // emitter-synthesized, invisible to closureTargets, so they force
          // the indirect answer below.
          f.throws = true;
          if (!sawDynFuncAdapter && holdsFunction(rec.type)) sawDynFuncAdapter = true;
          break;
        case "mapIntrinsic":
        case "setIntrinsic": {
          const receiver = rec.receiver.type;
          const generic =
            receiver.kind === "map"
              ? receiver.key.kind === "dyn" && receiver.value.kind === "dyn"
              : receiver.kind === "set" && receiver.elem.kind === "dyn";
          if (generic && ["get", "set", "add", "has", "delete"].includes(rec.method))
            f.throws = true;
          else if (
            fallibleAlloc &&
            (rec.kind === "mapIntrinsic"
              ? ALLOC_MAP_METHODS.has(rec.method)
              : ALLOC_SET_METHODS.has(rec.method))
          )
            f.throws = true;
          break;
        }
        case "varDecl":
          if (boxedLocals !== null && boxedLocals.has(rec.localId)) f.throws = true;
          break;
        case "arrayLit":
        case "arrayNewLen":
        case "arraySet":
        case "mapNew":
        case "setNew":
        case "recordLit":
        case "recordClone":
        case "strConcat":
        case "regexLit":
          if (fallibleAlloc) f.throws = true;
          break;
        case "classRef":
          if (fallibleAlloc && rec.captures !== undefined) f.throws = true;
          break;
        case "unionWrap":
          if (
            fallibleAlloc &&
            rec.value.type.kind !== "undefinedT" &&
            rec.value.type.kind !== "nullT" &&
            rec.value.type.kind !== "void"
          )
            f.throws = true;
          break;
        case "fieldIncDec":
          // A checked-dynamic field's ++/-- validates the number out of
          // the box — that dynCheck throws catchably on non-numbers.
          if (rec.fieldDyn === true) f.throws = true;
          break;
        case "dynCall":
        // Prototype dispatch throws the same family (not-a-function,
        // cannot-read, the "not supported yet" Error, callback throws).
        case "dynInvoke":
          // Calling a dyn value throws catchably: the not-a-function
          // TypeError, the boxed thunk's per-argument checks, and
          // whatever the boxed closure itself throws all surface here.
          f.throws = true;
          break;
        case "dynKeyGet":
        case "dynHasKey":
          // The keyed read throws JS's TypeError on an undefined/null
          // receiver (the `?.` form answers undefined instead), and
          // HANDLE receivers can throw the unmodeled-property
          // "not supported yet" Error; Proxy get/has traps can throw too.
          f.throws = true;
          break;
        case "dynDestrCheck":
        case "dynIterN":
          // Destructuring guards throw V8's TypeErrors on nullish /
          // non-iterable sources.
          f.throws = true;
          break;
        case "awaitExpr":
        case "awaitUnionExpr":
          // Awaiting a rejected promise re-throws into the awaiter.
          f.throws = true;
          break;
        case "intrinsic":
          // Module dependency evaluation has await's rejection behavior,
          // while deliberately avoiding await's extra settled-promise turn.
          if (rec.name === "module.await") f.throws = true;
          // A cycle binding read before its declaration ran (TDZ).
          if (rec.name === "module.tdzCheck") f.throws = true;
          // console.trace formats an Error stack, and a program's own
          // Error.prepareStackTrace refuses that format with the named
          // Error (SC2020): the call leaves an exception pending, which the
          // emitter tests for right after it.
          if (rec.name === "console.trace") f.throws = true;
          // publish() / pinGraph() / runParallel*() throw on an unpublishable value.
          if (
            rec.name === "threads.publish" ||
            rec.name === "threads.pin" ||
            rec.name === "threads.runParallelBytes" ||
            rec.name === "threads.runParallelU32"
          )
            f.throws = true;
          // An InternTable array key longer than a table accepts.
          if (
            (rec.name === "itable.find" || rec.name === "itable.insert") &&
            rec.args[1]?.type.kind === "array"
          )
            f.throws = true;
          // The parallel loops' entry checks throw the RangeError the Node.js
          // implementation throws (count, grain, stride), and a detached
          // target throws the TypeError subarray throws.
          if (rec.name === "par.into" || rec.name === "par.reduce" || rec.name === "par.for")
            f.throws = true;
          break;
        case "yieldExpr":
          // A consumer .throw() surfaces at the yield (and .return()'s
          // GENRET sentinel unwinds from here too).
          f.throws = true;
          break;
        case "genResume":
          // A body exception (or the injected .throw payload on a
          // non-suspended generator) propagates into the resumer; the
          // reentrancy TypeError throws here too. Taking the yielded value
          // after a step only moves it out.
          if (rec.mode !== "value") f.throws = true;
          break;
        case "recordKeySet": {
          fnLocalCacheable = false;
          if (fallibleAlloc) {
            f.throws = true;
            break;
          }
          // A dynamic-keyed write can collide with a DECLARED field, where
          // a dyn value validates against the field's type (dynCheck) —
          // that path throws the catchable TypeError. A SIGNATURE-FREE
          // shape's write throws on a key MISS (scr_record_key_miss).
          // Overflow shapes with typed value slots never do.
          recordsById ??= new Map((mod.records ?? []).map((record) => [record.id, record]));
          const shape = recordsById.get(rec.shapeId);
          if (
            rec.overflowOnly !== true &&
            shape &&
            (!shape.indexValue || (shape.indexValue.kind === "dyn" && shape.fields.length > 0))
          ) {
            f.throws = true;
          }
          break;
        }
        case "jsonStringify": {
          if (fallibleAlloc) {
            f.throws = true;
            break;
          }
          // Composite roots can throw: dyn (a runtime handle inside the
          // dyn), and record/array/union roots whose types are recursive
          // (the circular-structure TypeError). Kind-level conservatism —
          // the emitters place the pending check only for cycle-capable
          // types, and a never-taken caller-side check costs one flag
          // read.
          const vt = rec.value.type.kind;
          if (vt === "dyn" || vt === "record" || vt === "array" || vt === "union") f.throws = true;
          break;
        }
        case "toString":
          if (
            rec.operand.type.kind === "dyn" ||
            rec.operand.type.kind === "union" ||
            rec.operand.type.kind === "caught" ||
            (fallibleAlloc && rec.operand.type.kind !== "record")
          )
            f.throws = true;
          break;
        case "libCall":
          if (rec.fn.startsWith("bigint.")) fnLocalCacheable = false;
          if (
            fallibleAlloc &&
            isRefCounted(rec.type) &&
            !(rec.fn.startsWith("bigint.") && uint64Mode(rec, uint64Leaf) !== null)
          ) {
            f.throws = true;
            break;
          }
          // The may-throw seed hook: throwing library calls (fs.*,
          // json.parse) count exactly like a `throw` statement.
          if (rec.fn === "bigint.parse" && rec.args[0]?.kind === "strLit") {
            try {
              BigInt(rec.args[0].value);
              break;
            } catch {
              // invalid literal still throws SyntaxError
            }
          }
          if (
            rec.fn === "bigint.fromF64" &&
            rec.args[0] !== undefined &&
            ((rec.args[0].kind === "numLit" && Number.isInteger(rec.args[0].value)) ||
              (rec.args[0].kind === "bin" &&
                (rec.args[0].op === ">>>" ||
                  rec.args[0].op === "|" ||
                  rec.args[0].op === "&" ||
                  rec.args[0].op === "^" ||
                  rec.args[0].op === "<<" ||
                  rec.args[0].op === ">>")) ||
              (rec.args[0].kind === "bytesIntrinsic" &&
                rec.args[0].method === "get" &&
                rec.args[0].receiver.type.kind === "bytes" &&
                rec.args[0].receiver.type.elem !== "f16" &&
                rec.args[0].receiver.type.elem !== "f32" &&
                rec.args[0].receiver.type.elem !== "f64" &&
                boundsDischarged(rec.args[0])) ||
              isProvenIntForBigInt(rec.args[0]))
          )
            break;
          // `BigInt.asUintN(bits, x)` / `BigInt.asIntN(bits, x)` only throw on
          // an invalid bit count (negative, non-integer, or exceeding the
          // runtime's BigInt limit). A width proven in [0, 64] never throws.
          if (
            (rec.fn === "bigint.asUintN" || rec.fn === "bigint.asIntN") &&
            rec.args.length === 2 &&
            (() => {
              const bits = rec.args[0]!;
              if (bits.kind === "numLit") {
                return Number.isInteger(bits.value) && bits.value >= 0 && bits.value <= 64;
              }
              const r = getFnRanges().get(bits);
              return r != null && r.min >= 0 && r.max <= 64;
            })()
          )
            break;
          // BigInt/UInt64 division is arbitrary-precision (boxed) or unsigned
          // `udiv`/`urem` (UInt64) — never signed `sdiv` (so INT_MIN / -1 does
          // not apply). A statically non-zero divisor (or cert attestation)
          // therefore discharges the RangeError throw completely.
          if (
            (rec.fn === "bigint.div" || rec.fn === "bigint.mod") &&
            rec.args.length === 2 &&
            (provenNonZeroBigInt(
              rec.args[1]!,
              fn.body,
              (id) => fn.locals.find((l) => l.id === id)?.boxed === true,
            ) ||
              getAttestedDivs()?.has(rec) === true)
          )
            break;
          // UInt64 shifts (`lshr`/`shl i64`) never throw; arbitrary-precision
          // right shift by a non-negative literal never grows magnitude and
          // never throws RangeError either.
          if (
            rec.fn === "bigint.shr" &&
            rec.args.length === 2 &&
            rec.args[1] !== undefined &&
            (() => {
              const v = bigintLiteralValue(rec.args[1]);
              return v !== null && v >= 0n;
            })()
          )
            break;
          if (
            (rec.fn === "bigint.shl" || rec.fn === "bigint.shr") &&
            ((fnCheckFree && !strictProofs) || uint64Mode(rec, uint64Leaf) !== null)
          )
            break;
          if (
            (rec.fn === "bigint.dataViewGet" ||
              rec.fn === "bigint.dataViewSet" ||
              rec.fn === "bigint.bufferRead") &&
            boundsDischarged(rec)
          )
            break;
          if (
            rec.fn === "bigint.bufferWrite" &&
            rec.args.length === 5 &&
            boundsDischarged(rec) &&
            rec.args[3]?.kind === "boolLit" &&
            (rec.args[3].value === false
              ? isUInt64Value(rec.args[1]!, uint64Leaf)
              : (() => {
                  const lit = bigintLiteralValue(rec.args[1]!);
                  return lit !== null && lit >= I64_MIN && lit <= I64_MAX;
                })())
          )
            break;
          if (MAY_THROW_LIB_FNS.has(rec.fn)) f.throws = true;
          break;
        case "ffiCall":
          fnLocalCacheable = false;
          // A native callback may run arbitrary scriptc code. With retained
          // descriptors any manifest binding may pump a previously stored
          // callback, so every FFI call is conservatively a checkpoint.
          if (mod.workers || callbackFfiImports.has(rec.import) || manifestHasRetainedCallback)
            f.throws = true;
          break;
        case "bytesNew": {
          fnLocalCacheable = false;
          if (fallibleAlloc) {
            f.throws = true;
            break;
          }
          // The size form (`new Uint8Array(n)`) throws a RangeError for a negative or infinite
          // size and for one above TYPED_ARRAY_MAX_LENGTH, the smallest limit across targets
          // (ToIndex truncates a fraction). A size the range analysis proves an integer in
          // [0, TYPED_ARRAY_MAX_LENGTH] cannot raise it; what remains is an allocation failure, an
          // abort like the other runtime traps. Checked inputs can also throw during element
          // conversion.
          const source = rec.source;
          if (source && source.type?.kind === "dyn") f.throws = true;
          else if (source && source.type?.kind === "f64") {
            const size = getFnRanges().get(source);
            if (!size || size.min < 0 || size.max > TYPED_ARRAY_MAX_LENGTH) f.throws = true;
          }
          break;
        }
        case "bytesIntrinsic": {
          fnLocalCacheable = false;
          // Numeric DataView and Buffer read/write operations throw catchable
          // RangeErrors unless both their offset bounds are proven (covered by
          // CheckFree, and attested or locally proven under strict proofs) and,
          // for Buffer integer writes, the written value is proven within the
          // target width's range (byte-numbers.ts). Other MAY_THROW_BYTES_METHODS
          // (setFrom, swap*, copy, fill, dataViewNew, bufferView, etc.) are
          // never discharged by CheckFree.
          const numAccess = byteNumberAccess(rec);
          if (numAccess !== null) {
            const boundsOk = boundsDischarged(rec);
            let valueOk = true;
            if (numAccess.write && !numAccess.dataView && !numAccess.floating) {
              const valueRange = byteNumberRange(numAccess);
              const knownValue = valueRange
                ? getFnRanges().get(rec.args[numAccess.valueArg]!)
                : null;
              valueOk =
                valueRange === null ||
                (knownValue !== undefined &&
                  knownValue !== null &&
                  knownValue.min >= valueRange.min &&
                  knownValue.max <= valueRange.max);
            }
            if (!boundsOk || !valueOk) f.throws = true;
            break;
          }
          // Same-element-type TypedArray.set() (and fused dst.set(src.subarray(...), off))
          // only throws RangeError when the target offset/slice bounds overflow dst.length
          // (or when the views registry can observe a detached buffer). Discharge it when
          // bounds are proven by CheckFree or local bytes-bounds.
          if (
            rec.method === "setFrom" &&
            !mod.bytesViewsRegistry &&
            rec.receiver.type.kind === "bytes" &&
            rec.args[0]?.type.kind === "bytes" &&
            rec.receiver.type.elem === rec.args[0].type.elem &&
            boundsDischarged(rec)
          ) {
            break;
          }
          if (
            MAY_THROW_BYTES_METHODS.has(rec.method) ||
            (fallibleAlloc && ALLOC_BYTES_METHODS.has(rec.method))
          ) {
            f.throws = true;
          }
          break;
        }
        case "arrIntrinsic":
          if (
            MAY_THROW_ARR_METHODS.has(rec.method) ||
            (fallibleAlloc && ALLOC_ARR_METHODS.has(rec.method))
          ) {
            f.throws = true;
          }
          break;
        case "arraySetLength":
          f.throws = true;
          break;
        case "strIntrinsic":
          // normalize and repeat validate their form/count; padStart and
          // padEnd throw Node's RangeError for a target past the maximum
          // string length.
          if (
            rec.method === "normalize" ||
            rec.method === "repeat" ||
            rec.method === "padStart" ||
            rec.method === "padEnd" ||
            (fallibleAlloc && ALLOC_STR_METHODS.has(rec.method))
          )
            f.throws = true;
          break;
        case "regexIntrinsic":
          // Keep the conservative exception check for these operations;
          // replaceAll and matchAll without /g throw Node's TypeError.
          if (
            rec.method === "replaceAll" ||
            rec.method === "split" ||
            rec.method === "matchAll" ||
            rec.method === "matchAllCaptures" ||
            rec.method === "matchAllInto" ||
            rec.method === "matchAllCapturesInto"
          ) {
            f.throws = true;
          }
          break;
        case "call": {
          // Calling an ASYNC function never unwinds the caller: a body
          // throw becomes a promise rejection (visible only at await).
          const callee = rec.callee;
          // `BigInt(bytes[i])` lowered through `%bigint.scalar.*(%bytes.idxOr.*)`:
          // an in-bounds read of an integer TypedArray always yields an exact
          // integer (never undefined/NaN/fraction), so it cannot throw.
          if (
            callee.startsWith("%bigint.scalar.") &&
            rec.args.length === 1 &&
            rec.args[0]!.kind === "call" &&
            rec.args[0]!.callee.startsWith("%bytes.idxOr.") &&
            rec.args[0]!.args[0]?.type.kind === "bytes" &&
            rec.args[0]!.args[0]!.type.elem !== "f16" &&
            rec.args[0]!.args[0]!.type.elem !== "f32" &&
            rec.args[0]!.args[0]!.type.elem !== "f64"
          ) {
            fnLocalCacheable = false;
            if (boundsDischarged(rec.args[0]!)) break;
          }
          if (rawCalleesForCache !== null && guarded === 0) rawCalleesForCache.push(callee);
          if (!asyncFns.has(callee) && !genFns.has(callee)) f.callees.push(callee);
          break;
        }
        case "new":
          if (fallibleAlloc) f.throws = true;
          if (rawCalleesForCache !== null && guarded === 0)
            rawCalleesForCache.push(`%${rec.className}.constructor`);
          f.callees.push(`%${rec.className}.constructor`);
          break;
        case "newValue": {
          fnLocalCacheable = false;
          if (fallibleAlloc) f.throws = true;
          // Construction through a class VALUE reaches the static class's
          // constructor or any strict descendant's — a sound (slightly
          // wide) cover is every constructor of the named class's
          // hierarchy; classval flows never leave it.
          const cls = rec.callee.type.kind === "classval" ? rec.callee.type.className : undefined;
          if (cls !== undefined && guarded === 0) {
            let list = classValueCallers.get(cls);
            if (!list) classValueCallers.set(cls, (list = new Set()));
            list.add(fn.name);
          }
          break;
        }
        case "virtualCall": {
          fnLocalCacheable = false;
          // Resolve the reachable implementations in the receiver class's
          // hierarchy (falling back to all classes implementing the method
          // name only for unknown/interface receivers or runtime classes).
          const resolved = dispatch.targets(rec.className, rec.method);
          const impls =
            resolved !== null && rec.targets !== undefined
              ? rec.targets.map((c) => `%${c}.${rec.method}`)
              : (resolved ?? methodImpls.get(rec.method));
          if (impls) f.callees.push(...impls);
          break;
        }
        case "callValue":
          if (guarded > 0) break;
          f.callsValue = true;
          if (explain) f.callValueLoc ??= rec.loc;
          break;
        case "closure":
          if (capturedFns !== null && capturedFns.has(rec.fnName)) f.throws = true;
          if (closuresForCache !== null) closuresForCache.push(rec.fnName);
          closureTargets.add(rec.fnName);
          break;
      }
      if (guarded > 0) {
        // A handler of this function takes the exception.
        f.throws = threw;
        f.callees.length = callees;
        return true;
      }
      if (explain) {
        if (!threw && f.throws)
          f.seed = { kind: "seed", what: describeThrowingNode(rec), loc: rec.loc };
        for (let i = callees; i < f.callees.length; i++)
          if (!f.calleeLocs!.has(f.callees[i]!)) f.calleeLocs!.set(f.callees[i]!, rec.loc);
        if (rec.kind === "newValue" && !f.calleeLocs!.has("\0classValue"))
          f.calleeLocs!.set("\0classValue", rec.loc);
      }
      return true;
    };
    const walkExpr = (node: IrExpr): boolean => {
      if (!visit(node)) return false;
      // Match lib-dispatch.ts's zero-alloc peephole: `<bytes>.buffer instanceof
      // ArrayBuffer / SharedArrayBuffer` compiles directly to an inline `ScrBytes::shared`
      // check on the receiver without allocating an ArrayBuffer handle.
      if (
        node.kind === "libCall" &&
        (node.fn === "sharedArrayBuffer.is" || node.fn === "arrayBuffer.is") &&
        node.args.length === 1 &&
        node.args[0]!.kind === "bytesIntrinsic" &&
        node.args[0]!.method === "buffer" &&
        node.args[0]!.args.length === 0 &&
        node.args[0]!.receiver.type.kind === "bytes"
      ) {
        return walkExpr(node.args[0]!.receiver);
      }
      return everyExprChild(node, walkExpr, walkStmt);
    };
    // Unreachable statements cannot throw, such as the frontend's trap after
    // a body that returns from both its try and its catch.
    const dead = unreachableStatements(fn.body);
    const walkStmt = (node: IrStmt): boolean => {
      if (dead.has(node)) return true;
      if (node.kind !== "tryCatch" || !handlers)
        return visit(node) && everyStmtChild(node, walkExpr, walkStmt);
      visit(node);
      // The catch takes everything the try body raises. A finally that
      // never completes normally discards whatever the try body or the
      // catch left pending; one that can complete normally re-raises it.
      const discards = node.finallyBody !== null && !completesNormally(node.finallyBody);
      const guardTry = node.catchBody !== null || discards;
      if (guardTry) guarded++;
      node.tryBody.every(walkStmt);
      if (guardTry) guarded--;
      if (discards) guarded++;
      node.catchBody?.every(walkStmt);
      if (discards) guarded--;
      node.finallyBody?.every(walkStmt);
      return true;
    };
    for (let bi = 0; bi < fn.body.length; bi++) {
      if (!walkStmt(fn.body[bi]!)) break;
    }
    const pureLocalThrows = f.throws;
    if (tdzGlobalThrows || publishedWriteThrows) f.throws = true;
    if (cachedVerifyHit !== null) {
      let cachedThrows = cachedVerifyHit.throws || cachedVerifyPubThrows;
      if (!cachedThrows && cachedVerifyHit.globalRefs.length > 0 && tdzGlobals.size > 0) {
        for (let gi = 0; gi < cachedVerifyHit.globalRefs.length; gi++) {
          if (tdzGlobals.has(cachedVerifyHit.globalRefs[gi]!)) {
            cachedThrows = true;
            break;
          }
        }
      }
      const cachedCallees = new Set<string>();
      for (let ci = 0; ci < cachedVerifyHit.rawCallees.length; ci++) {
        const callee = cachedVerifyHit.rawCallees[ci]!;
        if (!asyncFns.has(callee) && !genFns.has(callee)) cachedCallees.add(callee);
      }
      const freshCallees = new Set<string>(f.callees);
      const calleesMatch =
        cachedCallees.size === freshCallees.size &&
        [...cachedCallees].every((c) => freshCallees.has(c));
      if (
        cachedThrows !== f.throws ||
        cachedVerifyHit.callsValue !== f.callsValue ||
        !calleesMatch
      ) {
        throw new Error(
          `may-throw-v4 cache verify mismatch in ${fn.name}: ` +
            `cached(throws=${cachedThrows}, callsValue=${cachedVerifyHit.callsValue}, callees=${cachedCallees.size}) != ` +
            `fresh(throws=${f.throws}, callsValue=${f.callsValue}, callees=${freshCallees.size})`,
        );
      }
    } else if (
      fnLocalCacheable &&
      localCache !== null &&
      rawCalleesForCache !== null &&
      closuresForCache !== null &&
      globalRefsForCache !== null &&
      writeKeysForCache !== null
    ) {
      const digest = fnDigest ?? functionDigestCached(fn);
      const dedupCallees =
        rawCalleesForCache.length > 1 ? [...new Set(rawCalleesForCache)] : rawCalleesForCache;
      const dedupClosures =
        closuresForCache.length > 1 ? [...new Set(closuresForCache)] : closuresForCache;
      const dedupGlobalRefs =
        globalRefsForCache.length > 1 ? [...new Set(globalRefsForCache)] : globalRefsForCache;
      const dedupWriteKeys =
        writeKeysForCache.length > 1 ? [...new Set(writeKeysForCache)] : writeKeysForCache;
      if (!localCache.has(digest) && localCache.size >= MAX_MAY_THROW_ENTRIES) {
        const oldest = localCache.keys().next();
        if (!oldest.done) localCache.delete(oldest.value);
      }
      localCache.set(digest, {
        contextFlags: fnContextFlags,
        throws: pureLocalThrows,
        callsValue: f.callsValue,
        rawCallees: dedupCallees,
        closures: dedupClosures,
        globalRefs: dedupGlobalRefs,
        writeKeys: dedupWriteKeys,
      });
      localCacheDirty = true;
    }
    // A worker can be terminated at any of its polls: the noncatchable
    // stop unwinds like an exception from every function that polls.
    if (terminations?.polls.has(fn.name)) {
      if (explain && !f.throws)
        f.seed = { kind: "seed", what: "polls for worker termination", loc: fn.loc };
      f.throws = true;
    }
    // A stack-overflow check throws Node's RangeError from the entry.
    if (stackChecks?.has(fn.name)) {
      if (explain && !f.throws)
        f.seed = {
          kind: "seed",
          what: "can recurse (directly or through callbacks), so the stack guard may throw RangeError",
          loc: fn.loc,
        };
      f.throws = true;
    }
    facts.set(fn.name, f);
  }

  // Propagate each newly throwing function along reverse call edges once.
  // Repeated full scans take one pass per level of a caller-first chain.
  const callers = new Map<string, string[]>();
  const indirectCallers: string[] = [];
  const may = new Set<string>();
  const pending: string[] = [];
  const why = explain ? new Map<string, MayThrowReason>() : null;
  const mark = (name: string, reason?: MayThrowReason): void => {
    if (may.has(name)) return;
    may.add(name);
    pending.push(name);
    if (why !== null && reason !== undefined) why.set(name, reason);
  };
  const callEdge = (caller: string, callee: string): MayThrowReason | undefined =>
    why === null
      ? undefined
      : { kind: "call", callee, loc: facts.get(caller)?.calleeLocs?.get(callee) ?? null };
  const indirectEdge = (caller: string, target: string): MayThrowReason | undefined =>
    why === null
      ? undefined
      : { kind: "indirect", target, loc: facts.get(caller)?.callValueLoc ?? null };
  for (const [name, f] of facts) {
    if (endsStep === undefined ? f.throws : endsStep.has(name)) mark(name, f.seed);
    if (f.callsValue) indirectCallers.push(name);
    if (f.calleesDeduplicated === true || f.callees.length <= 1) {
      for (let ci = 0; ci < f.callees.length; ci++) {
        const callee = f.callees[ci]!;
        let list = callers.get(callee);
        if (!list) callers.set(callee, (list = []));
        list.push(name);
      }
    } else {
      for (const callee of new Set(f.callees)) {
        let list = callers.get(callee);
        if (!list) callers.set(callee, (list = []));
        list.push(name);
      }
    }
  }
  // A throwing constructor makes construction through its class value and
  // every ancestor's class value potentially throwing. Keep this hierarchy
  // summary separate from constructor functions: a throwing descendant must
  // not make direct `new Base()` or a sibling's constructor throw. Each class
  // is reached at most once, without materializing every descendant edge.
  const throwingHierarchies = new Set<string>();
  let indirect = sawDynFuncAdapter;
  if (indirect) for (const name of indirectCallers) mark(name, indirectEdge(name, ""));
  for (let i = 0; i < pending.length; i++) {
    const name = pending[i]!;
    if (!indirect && closureTargets.has(name) && !asyncFns.has(name) && !genFns.has(name)) {
      indirect = true;
      for (const caller of indirectCallers) mark(caller, indirectEdge(caller, name));
    }
    for (const caller of callers.get(name) ?? []) mark(caller, callEdge(caller, name));
    let cls = constructorClasses.get(name);
    while (cls !== undefined && !throwingHierarchies.has(cls)) {
      const def = classes.get(cls);
      if (!def) break;
      throwingHierarchies.add(cls);
      const valueCallers = classValueCallers.get(cls);
      if (valueCallers)
        for (const caller of valueCallers)
          mark(
            caller,
            why === null
              ? undefined
              : {
                  kind: "call",
                  callee: name,
                  loc: facts.get(caller)?.calleeLocs?.get("\0classValue") ?? null,
                },
          );
      cls = def.base;
    }
  }
  if (useLocalCache && localCacheDirty && localCache !== null) {
    writeMayThrowCache(localCachePath, emitCacheDir, localCache);
  }
  return {
    fns: may,
    ...(why !== null ? { why } : {}),
    indirect,
    ...(terminations
      ? { workerEntryPolls: entryPolls(mod, terminations.entry, stackGraph?.cyclic ?? null, may) }
      : {}),
    ...(stackChecks ? { stackChecks } : {}),
  };
}

/** Whether control can reach the end of a statement list. Conservative:
 * false only when some statement certainly completes abruptly: `return`,
 * `throw`, `break` or `continue` (which leave the list), an `if` whose
 * branches both do, a `try` whose body and `catch` (or `finally`) do, a
 * `switch` with a `default` whose last case does and that no `break`
 * leaves, or a `while (true)`/`for (;;)` loop that no `break` leaves. */
export function completesNormally(stmts: readonly IrStmt[]): boolean {
  return completion().list(stmts);
}

function completion(): {
  list: (stmts: readonly IrStmt[]) => boolean;
  statement: (s: IrStmt) => boolean;
} {
  const memo = new Map<IrStmt, boolean>();
  const list = (stmts: readonly IrStmt[]): boolean => stmts.every(statement);
  const statement = (s: IrStmt): boolean => {
    let known = memo.get(s);
    if (known === undefined) {
      known = compute(s);
      memo.set(s, known);
    }
    return known;
  };
  const compute = (s: IrStmt): boolean => {
    switch (s.kind) {
      case "return":
      case "throw":
      case "rethrow":
      case "runtimeFence":
      case "break":
      case "continue":
        return false;
      case "if":
        return list(s.then) || list(s.else_ ?? []);
      case "block":
        return list(s.body) || breaksTo(s.body, s.labels ?? [], false);
      case "tryCatch":
        return (
          (list(s.tryBody) || (s.catchBody !== null && list(s.catchBody))) &&
          (s.finallyBody === null || list(s.finallyBody))
        );
      case "switch": {
        const last = s.cases[s.cases.length - 1];
        return (
          last === undefined ||
          !s.cases.some((c) => c.test === null) ||
          list(last.body) ||
          s.cases.some((c) => breaksTo(c.body, s.labels ?? [], true))
        );
      }
      case "while":
      case "doWhile":
      case "for": {
        const forever = s.cond === null || (s.cond.kind === "boolLit" && s.cond.value === true);
        return !forever || breaksTo(s.body, s.labels ?? [], true);
      }
      default:
        return true;
    }
  };
  return { list, statement };
}

/** Whether a `break` in the statements leaves the construct that owns
 * them: one naming its labels, or (for loops and switches, `unlabeled`)
 * an unlabeled `break` that no nested loop or switch captures first. */
function breaksTo(
  stmts: readonly IrStmt[],
  labels: readonly string[],
  unlabeled: boolean,
): boolean {
  const walk = (s: IrStmt, captured: boolean): boolean => {
    switch (s.kind) {
      case "break":
        return s.label === undefined ? unlabeled && !captured : labels.includes(s.label);
      case "if":
        return (
          s.then.some((c) => walk(c, captured)) || (s.else_ ?? []).some((c) => walk(c, captured))
        );
      case "block":
        return s.body.some((c) => walk(c, captured));
      case "tryCatch":
        return [s.tryBody, s.catchBody ?? [], s.finallyBody ?? []].some((body) =>
          body.some((c) => walk(c, captured)),
        );
      case "switch":
        return s.cases.some((c) => c.body.some((inner) => walk(inner, true)));
      case "while":
      case "doWhile":
      case "for":
      case "forOf":
        return s.body.some((c) => walk(c, true));
      default:
        return false;
    }
  };
  return stmts.some((s) => walk(s, false));
}

/** Statements no execution reaches: those after a statement that cannot
 * complete normally in the same statement list. */
const EMPTY_MT_SET: ReadonlySet<string> = new Set();
const EMPTY_STMT_SET: Set<IrStmt> = new Set();
const MAY_THROW_CACHE_MAGIC = [0x53, 0x43, 0x4d, 0x54, 4] as const; // "SCMT" v4
const MAX_MAY_THROW_ENTRIES = 65536;
const EMPTY_MT_STR_LIST: readonly string[] = [];

/** Bounded resident in-memory cache of loaded `may-throw-v4.bin` maps keyed by
 * `cachePath` so `ContractChecker.checkNoThrow()`, `LlEmitter`, and consecutive
 * builds share one resident map. Holds only plain string/boolean records (zero
 * `Ir*` objects) and is NOT cleared by `clearBackendWeakMaps()`. */
const sharedMayThrowCache = new Map<string, Map<string, CachedLocalMayThrow>>();

export function clearMayThrowMemoryCache(): void {
  sharedMayThrowCache.clear();
}

function readMayThrowCacheShared(cachePath: string): Map<string, CachedLocalMayThrow> {
  const existing = sharedMayThrowCache.get(cachePath);
  if (existing !== undefined) return existing;
  const loaded = readMayThrowCache(cachePath);
  if (sharedMayThrowCache.size >= 8) {
    const oldest = sharedMayThrowCache.keys().next();
    if (!oldest.done) sharedMayThrowCache.delete(oldest.value);
  }
  sharedMayThrowCache.set(cachePath, loaded);
  return loaded;
}

/** Encodes a node that may write into a published object/container as a
 * compact key (`"f:<cls>"`, `"c:<cls>"`, `"r:<shapeId>"`, `"t:<typeKey>"`),
 * or null if the node never triggers `writesPublished`. */
function publishedWriteKeyOf(node: IrExpr | IrStmt): string | null {
  switch (node.kind) {
    case "fieldSet":
      return `f:${node.className}`;
    case "fieldIncDec":
      return `c:${node.className}`;
    case "recordSet":
    case "recordKeySet":
    case "recordKeyDelete":
      return `r:${node.shapeId}`;
    case "arraySet":
    case "arraySetLength":
    case "arraySetUndefined":
    case "arrayDelete": {
      const t = node.arr.type;
      return t.kind === "array" || t.kind === "map" || t.kind === "set" ? `t:${typeKey(t)}` : null;
    }
    case "arrIntrinsic": {
      if (!MUTATING_ARRAY_METHODS.has(node.method)) return null;
      const t = node.receiver.type;
      return t.kind === "array" || t.kind === "map" || t.kind === "set" ? `t:${typeKey(t)}` : null;
    }
    case "mapIntrinsic":
    case "setIntrinsic": {
      if (!MUTATING_COLLECTION_METHODS.has(node.method)) return null;
      const t = node.receiver.type;
      return t.kind === "array" || t.kind === "map" || t.kind === "set" ? `t:${typeKey(t)}` : null;
    }
    default:
      return null;
  }
}

/** Evaluates cached `writeKeys` against `published`:
 * - returns `1` if any non-`fieldSet` write definitely hits a guarded type,
 * - returns `-1` if a `fieldSet` hits a guarded class (must re-scan for `privateStores`),
 * - returns `0` if NO write key touches any guarded class/record/container! */
function evaluatePublishedWriteKeys(
  published: PublishedTypes,
  writeKeys: readonly string[],
): number {
  let needsRescan = false;
  for (let i = 0; i < writeKeys.length; i++) {
    const k = writeKeys[i]!;
    const tag = k.charCodeAt(0);
    const rest = k.slice(2);
    if (tag === 102 /* 'f' */) {
      if (published.classGuarded(rest)) needsRescan = true;
    } else if (tag === 99 /* 'c' */) {
      if (published.classGuarded(rest)) return 1;
    } else if (tag === 114 /* 'r' */) {
      if (published.recordGuarded(rest)) return 1;
    } else if (tag === 116 /* 't' */) {
      if (published.containerGuardedKey(rest)) return 1;
    }
  }
  return needsRescan ? -1 : 0;
}

interface CachedLocalMayThrow {
  readonly contextFlags: number;
  readonly throws: boolean;
  readonly callsValue: boolean;
  readonly rawCallees: readonly string[];
  readonly closures: readonly string[];
  readonly globalRefs: readonly string[];
  readonly writeKeys: readonly string[];
}

function readMayThrowCache(cachePath: string): Map<string, CachedLocalMayThrow> {
  const out = new Map<string, CachedLocalMayThrow>();
  try {
    const buf = readFileSync(cachePath);
    if (buf.length < MAY_THROW_CACHE_MAGIC.length) return out;
    for (let i = 0; i < MAY_THROW_CACHE_MAGIC.length; i++) {
      if (buf[i] !== MAY_THROW_CACHE_MAGIC[i]) return out;
    }
    const r = new IrReader(buf);
    for (let i = 0; i < MAY_THROW_CACHE_MAGIC.length; i++) r.byte();
    const count = r.length();
    for (let i = 0; i < count; i++) {
      const digest = r.str();
      const contextFlags = r.byte();
      const flags = r.byte();
      const cLen = r.length();
      const rawCallees: string[] = cLen === 0 ? (EMPTY_MT_STR_LIST as string[]) : new Array<string>(cLen);
      for (let j = 0; j < cLen; j++) rawCallees[j] = r.str();
      const clLen = r.length();
      const closures: string[] = clLen === 0 ? (EMPTY_MT_STR_LIST as string[]) : new Array<string>(clLen);
      for (let j = 0; j < clLen; j++) closures[j] = r.str();
      const gLen = r.length();
      const globalRefs: string[] = gLen === 0 ? (EMPTY_MT_STR_LIST as string[]) : new Array<string>(gLen);
      for (let j = 0; j < gLen; j++) globalRefs[j] = r.str();
      const wLen = r.length();
      const writeKeys: string[] = wLen === 0 ? (EMPTY_MT_STR_LIST as string[]) : new Array<string>(wLen);
      for (let j = 0; j < wLen; j++) writeKeys[j] = r.str();
      if (out.size < MAX_MAY_THROW_ENTRIES) {
        out.set(digest, {
          contextFlags,
          throws: (flags & 1) !== 0,
          callsValue: (flags & 2) !== 0,
          rawCallees,
          closures,
          globalRefs,
          writeKeys,
        });
      }
    }
    return r.done() ? out : new Map();
  } catch {
    return new Map();
  }
}

function writeMayThrowCache(
  cachePath: string,
  cacheDir: string,
  entries: ReadonlyMap<string, CachedLocalMayThrow>,
): void {
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const w = new IrWriter();
    for (let i = 0; i < MAY_THROW_CACHE_MAGIC.length; i++) w.byte(MAY_THROW_CACHE_MAGIC[i]!);
    w.length(entries.size);
    for (const [digest, entry] of entries) {
      w.str(digest);
      w.byte(entry.contextFlags);
      w.byte((entry.throws ? 1 : 0) | (entry.callsValue ? 2 : 0));
      w.length(entry.rawCallees.length);
      for (let i = 0; i < entry.rawCallees.length; i++) w.str(entry.rawCallees[i]!);
      w.length(entry.closures.length);
      for (let i = 0; i < entry.closures.length; i++) w.str(entry.closures[i]!);
      w.length(entry.globalRefs.length);
      for (let i = 0; i < entry.globalRefs.length; i++) w.str(entry.globalRefs[i]!);
      w.length(entry.writeKeys.length);
      for (let i = 0; i < entry.writeKeys.length; i++) w.str(entry.writeKeys[i]!);
    }
    const stage = `${cachePath}.${process.pid}.tmp`;
    writeFileSync(stage, w.finish());
    renameSync(stage, cachePath);
  } catch {
    // Cache write failure is non-fatal.
  }
}

function hasNestedStmtList(s: IrStmt): boolean {
  switch (s.kind) {
    case "if":
    case "block":
    case "while":
    case "doWhile":
    case "for":
    case "forOf":
    case "switch":
    case "tryCatch":
      return true;
    default:
      return false;
  }
}

export function unreachableStatements(body: readonly IrStmt[]): Set<IrStmt> {
  if (body.length === 0) return EMPTY_STMT_SET;
  if (body.length === 1 && !hasNestedStmtList(body[0]!)) return EMPTY_STMT_SET;
  const dead = new Set<IrStmt>();
  const { statement } = completion();
  const list = (stmts: readonly IrStmt[]): void => {
    let live = true;
    for (const s of stmts) {
      if (!live) {
        dead.add(s);
        continue;
      }
      for (const inner of nestedLists(s)) list(inner);
      if (!statement(s)) live = false;
    }
  };
  list(body);
  return dead;
}

function nestedLists(s: IrStmt): readonly (readonly IrStmt[])[] {
  switch (s.kind) {
    case "if":
      return s.else_ === null ? [s.then] : [s.then, s.else_];
    case "block":
    case "while":
    case "doWhile":
    case "for":
    case "forOf":
      return [s.body];
    case "switch":
      return s.cases.map((c) => c.body);
    case "tryCatch":
      return [s.tryBody, s.catchBody ?? [], s.finallyBody ?? []];
    default:
      return [];
  }
}

/** Error constructors by runtime error kind (SCR_ERR_* in scr_runtime.h). */
const ERROR_KIND_NAMES: readonly string[] = [
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "DOMException",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
  "AssertionError",
  "SuppressedError",
];

/** A short description of a node that seeds the may-throw fixpoint. */
function describeThrowingNode(rec: IrExpr | IrStmt): string {
  switch (rec.kind) {
    case "throw":
      return "throw statement";
    case "rethrow":
      return "rethrow";
    case "runtimeFence":
      return "deferred compile fence";
    case "varRef":
    case "incDec":
    case "assignExpr":
    case "assign":
      return "binding accessed before initialization (ReferenceError)";
    case "dynCheck":
    case "caughtCheck":
      return "checked cast of a dynamic value (TypeError)";
    case "dynCall":
    case "dynInvoke":
      return "call through a dynamic value";
    case "dynKeyGet":
    case "dynHasKey":
      return "property access on a dynamic value (undefined or null receiver)";
    case "dynDestrCheck":
    case "dynIterN":
      return "destructuring a dynamic value";
    case "awaitExpr":
    case "awaitUnionExpr":
      return "await (a rejected promise throws)";
    case "yieldExpr":
    case "genResume":
      return "generator resumption";
    case "libCall": {
      // Compiler-resolved Node throws: name the error and its message.
      if (rec.fn === "error.nodeThrow" || rec.fn === "error.new") {
        const nodeThrow = rec.fn === "error.nodeThrow";
        const kind = rec.args[0];
        const message = nodeThrow ? rec.args[2] : rec.args[0];
        const name = nodeThrow
          ? kind?.kind === "numLit"
            ? (ERROR_KIND_NAMES[kind.value] ?? "Error")
            : "Error"
          : rec.type.kind === "object"
            ? rec.type.className.replace(/^%/, "")
            : "Error";
        return message?.kind === "strLit" ? `throws ${name}: ${message.value}` : `throws ${name}`;
      }
      return `library call ${rec.fn}`;
    }
    case "intrinsic":
      return `intrinsic ${rec.name}`;
    case "strIntrinsic":
    case "regexIntrinsic":
    case "arrIntrinsic":
    case "bytesIntrinsic":
    case "mapIntrinsic":
    case "setIntrinsic":
      return `${rec.kind} ${rec.method}`;
    case "arraySetLength":
      return "array length assignment (RangeError)";
    case "jsonStringify":
      return "JSON.stringify of a possibly circular value (TypeError)";
    case "toString":
      return "string conversion of a dynamic value";
    case "fieldSet":
    case "recordSet":
      return "write into a possibly published object (TypeError)";
    default:
      return rec.kind;
  }
}

/** The termination polls a worker program places on function entry. A
 * synchronous function on a call cycle that may throw needs none: every
 * caller tests the pending state after the call, and a descent that never
 * returns passes a stack-checked function of each cycle again and again
 * (stackCheckedFunctions) and ends at its guard, whose RangeError unwinds
 * through those tests. An outstanding terminate request keeps the alert word
 * nonzero, so the first test that runs afterwards (a post-call test, a loop
 * poll or the unwinding) stops the thread; dropping the entry poll only
 * delays the stop by bounded work, which Node's asynchronous terminate
 * allows. The entry poll's slow path rejoins the body, so every polled
 * function kept its arguments live across a call. */
function entryPolls(
  mod: IrModule,
  entry: Set<string>,
  cyclic: Set<string> | null,
  may: Set<string>,
): Set<string> {
  if (cyclic === null) return entry;
  // Calling an async or generator function never tests the caller's pending
  // state, and the module entry has no caller: those keep their polls.
  const keep = new Set(
    mod.functions.filter((fn) => fn.async || fn.generator !== undefined).map((fn) => fn.name),
  );
  keep.add(mod.entry);
  return new Set(
    [...entry].filter((name) => keep.has(name) || !cyclic.has(name) || !may.has(name)),
  );
}

/** Statement and expression kinds that cannot reenter scriptc code except
 * through the direct call edges recorded below (`call`, `new`,
 * `virtualCall`), and cannot block in the runtime. Everything else, such as
 * indirect calls, callbacks, awaits, dynamic operations and library calls, is
 * treated as unbounded. */
const BOUNDED_KINDS: ReadonlySet<string> = new Set([
  "varDecl",
  "assign",
  "exprStmt",
  "if",
  "block",
  "return",
  "throw",
  "rethrow",
  "tryCatch",
  "switch",
  "break",
  "continue",
  "while",
  "doWhile",
  "for",
  "forOf",
  "numLit",
  "strLit",
  "boolLit",
  "unitLit",
  "constCell",
  "varRef",
  "assignExpr",
  "incDec",
  "bin",
  "unary",
  "logical",
  "ternary",
  "strCmp",
  "strEq",
  "strConcat",
  "strIntrinsic",
  "call",
  "new",
  "virtualCall",
  "fieldGet",
  "fieldSet",
  "fieldIncDec",
  "fieldAbsent",
  "arrayGet",
  "arraySet",
  "arrayHas",
  "arrayLit",
  "arrayNewLen",
  "arrayDelete",
  "arraySetUndefined",
  "arrayState",
  "dynFrom",
  "recordGet",
  "recordSet",
  "recordHas",
  "recordLit",
  "mapIntrinsic",
  "setIntrinsic",
  "upcast",
  "downcast",
  "toBool",
  "seqExpr",
  "nullish",
  "orDefault",
  "optChain",
  "chainRecv",
  "selfRef",
  "unionWrap",
  "unionRetype",
  "arrayRetype",
  "unionNarrow",
  "unionDisc",
  "unionIsTag",
  "unionEq",
  "instanceOf",
  "closure",
  "classRef",
  // Throw-only and storage-only operations: they run no script code and
  // cannot block (truncation and stores release values, which runs no
  // script code either).
  "runtimeFence",
  "arraySetLength",
  "bytesSet",
  "caughtTest",
  "caughtNarrow",
]);

/** Typed-array reads that run no script code. */
export const BOUNDED_BYTES_METHODS: ReadonlySet<string> = new Set([
  "get",
  "length",
  "subarray",
  "sortNumeric",
  // Byte and element moves that read and write storage and never call back
  // into scriptc code: a typed array's slice, fill, copy, search and
  // conversion of numbers. The comparator sort (sortCompare) and the
  // dynamic source (setFromDyn) can run scriptc code and stay unbounded.
  "buffer",
  "byteLength",
  "byteOffset",
  "slice",
  "toReversed",
  "with",
  "copyWithin",
  "fill",
  "fillNum",
  "fillElem",
  "fillStr",
  "indexOf",
  "indexOfElem",
  "indexOfNum",
  "lastIndexOf",
  "lastIndexOfElem",
  "lastIndexOfNum",
  "includes",
  "includesElem",
  "includesNum",
  "equals",
  "compareBuf",
  "toArray",
  "bufferView",
  "dataViewNew",
  "setFrom",
  "copy",
  "swap16",
  "swap32",
  "swap64",
]);

/** These typed BigInt operations take already-converted operands. The native
 * implementation computes on limbs or bytes, or raises a built-in error;
 * it never calls back into the program. Operand evaluation is a separate node. */
export const BOUNDED_BIGINT_LIB_CALLS: ReadonlySet<IrLibFn> = new Set<IrLibFn>([
  "bigint.parse",
  "bigint.fromF64",
  "bigint.neg",
  "bigint.not",
  "bigint.add",
  "bigint.sub",
  "bigint.mul",
  "bigint.div",
  "bigint.mod",
  "bigint.pow",
  "bigint.and",
  "bigint.or",
  "bigint.xor",
  "bigint.shl",
  "bigint.shr",
  "bigint.eq",
  "bigint.eqString",
  "bigint.cmp",
  "bigint.cmpNumber",
  "bigint.truthy",
  "bigint.toString",
  "bigint.inspect",
  "bigint.toF64",
  "bigint.asUintN",
  "bigint.asIntN",
  "bigint.bufferRead",
  "bigint.bufferWrite",
  "bigint.dataViewGet",
  "bigint.dataViewSet",
]);

/** Raw POSIX leaf syscalls (`@scriptc/experimental`) that never throw, take
 * no script callback, and cannot reenter scriptc code. Keeping them bounded
 * prevents `stackCheckGraph` from adding a spurious reentry cycle and stack
 * guard (`SC7001`) when a `NoThrow` wrapper is stored in an object literal or
 * interface method. */
export const BOUNDED_POSIX_LIB_CALLS: ReadonlySet<IrLibFn> = new Set<IrLibFn>([
  "posix.fsyncRaw",
  "posix.mmapReadOnly",
  "posix.unlinkatRaw",
  "posix.mkdiratRaw",
  "posix.openatRaw",
  "posix.cloneFileRaw",
  "posix.renameNoReplaceRaw",
  "posix.pwriteSync",
  "posix.mlockRaw",
  "posix.munlockRaw",
  "posix.madviseDontDumpRaw",
  "posix.explicitBzero",
  "posix.getentropyRaw",
  "posix.monotonicNs",
  "posix.openptRaw",
  "posix.pollFds",
  "posix.read",
  "posix.close",
  "posix.renameRaw",
  "posix.fstatIsFifoRaw",
  "posix.lstatModeUidRaw",
  "posix.pipeCloexecRaw",
  "posix.writev2Raw",
  "posix.setsockoptTimevalMsRaw",
  "posix.statfsRaw",
  "posix.fstatatRaw",
  "posix.fchmodatRaw",
  "posix.renameatRaw",
  "posix.signalLatchOpen",
  "posix.signalLatchFd",
  "posix.signalLatchDrain",
  "posix.signalLatchClose",
]);
/** Array methods that can call back into scriptc code (a comparator, or
 * element string conversion). */
const UNBOUNDED_ARR_METHODS: ReadonlySet<string> = new Set(["sortValues", "sortDense", "join"]);

function primitiveArgument(arg: IrExpr): boolean {
  const kind = arg.type.kind;
  return kind === "string" || kind === "f64" || kind === "bool";
}

function primitiveDynArgument(arg: IrExpr): boolean {
  if (arg.kind === "libCall" && (arg.fn === "dyn.undef" || arg.fn === "dyn.null")) return true;
  if (arg.kind !== "dynFrom") return false;
  const kind = arg.value.type.kind;
  return kind === "string" || kind === "f64" || kind === "bool" || kind === "undefinedT";
}

function staticContainer(type: IrType): boolean {
  return type.kind === "array" || type.kind === "set" || type.kind === "bytes";
}

/** Whether `rec` itself (not its operands) is such an operation. The arena
 * analysis (llvm/region-groups.ts) asks the same question: an operation
 * that can reenter scriptc code runs it with the caller's arena open. */
export function boundedNode(rec: IrExpr | IrStmt): boolean {
  if (BOUNDED_KINDS.has(rec.kind)) return true;
  switch (rec.kind) {
    case "arrIntrinsic":
      return !UNBOUNDED_ARR_METHODS.has(rec.method);
    case "dynTest":
      // Pure tag/brand checks over runtime values never invoke user code or
      // Symbol.hasInstance (e.g. `x instanceof Uint8Array`, `x instanceof Buffer`).
      return preservesDynTest(rec.test);
    case "libCall":
      // Built-in pure tag predicates read the runtime handle/bytes tag directly
      // (or peephole to an inline `ScrBytes::shared` check on `<bytes>.buffer`) and never
      // invoke user code or `Symbol.hasInstance`.
      if (
        rec.fn === "arrayBuffer.is" ||
        rec.fn === "sharedArrayBuffer.is" ||
        rec.fn === "arrayBuffer.isView" ||
        rec.fn === "dyn.dataViewIs" ||
        rec.fn === "dyn.undef" ||
        rec.fn === "dyn.null"
      ) {
        return true;
      }
      // `new TypedArray(buf.buffer, off?, len?)` / `new DataView(buf.buffer, off?, len?)`:
      // when arg 0 is a proven ArrayBuffer (`<bytes>.buffer`) and optional offset/length
      // are primitive or undefined, `scr_array_buffer_view*` only checks bounds and
      // allocates a view header — it never runs Symbol.iterator or user ToNumber hooks.
      if (
        rec.fn.startsWith("arrayBuffer.view") &&
        rec.args[0]?.kind === "bytesIntrinsic" &&
        rec.args[0].method === "buffer" &&
        rec.args.slice(1).every(primitiveDynArgument)
      ) {
        return true;
      }
      // A compiler-resolved Node error with literal arguments: it only throws.
      if (rec.fn === "error.new" || rec.fn === "error.nodeThrow") return true;
      // `new Error(message, options)` stays bounded while its message cannot
      // reach a user toString and no options object is passed.
      if (rec.fn === "error.newOptions") return rec.args.every(primitiveDynArgument);
      // `String.fromCharCode` and `String.fromCodePoint` accept a packed `f64[]`,
      // a `bytes` view (spread typed array), or primitive `f64` codes and encode
      // directly in the runtime without invoking script callbacks or conversions.
      if (rec.fn === "string.fromCharCode" || rec.fn === "string.fromCodePoint") {
        return rec.args.every(
          (arg) =>
            primitiveArgument(arg) ||
            arg.type.kind === "bytes" ||
            (arg.type.kind === "array" && arg.type.elem.kind === "f64"),
        );
      }
      // String and number library calls over primitives cannot reach a user
      // callback or conversion (`str.atob`/`str.btoa`/`str.localeCase` take
      // `dyn` and stay unbounded so user `toString()` hooks keep stack guards).
      if (
        rec.fn.startsWith("string.") ||
        rec.fn.startsWith("str.") ||
        rec.fn.startsWith("num.") ||
        rec.fn.startsWith("number.")
      )
        return rec.args.every(primitiveArgument);
      // A callback-free process write is not bounded: the runtime's stdio
      // hook hands the chunk to the stream's CURRENT write method, which a
      // program (or a dynamically typed alias it passed the stream through)
      // can replace with code that writes again. That re-entry edge keeps
      // the stack check on a recursive writer or hook cycle.
      return (
        rec.fn.startsWith("math.") ||
        BOUNDED_BIGINT_LIB_CALLS.has(rec.fn) ||
        BOUNDED_POSIX_LIB_CALLS.has(rec.fn)
      );
    case "intrinsic":
      // A module binding read before its declaration ran only throws. A USDT
      // probe site is a linker-patched instruction: it runs no script code,
      // so it cannot reenter, whatever tracer is attached. A hardware bit
      // intrinsic is a bare `llvm.ctpop`/`llvm.cttz` over an operand the
      // lowering admits only as a number or a bigint, so it converts nothing
      // and calls nothing; its operand is visited on its own.
      return (
        rec.name === "module.tdzCheck" ||
        rec.name === "experimental.probeEnabled" ||
        rec.name === "experimental.probeFire" ||
        rec.name === "experimental.popcnt32" ||
        rec.name === "experimental.ctz32" ||
        rec.name === "experimental.popcnt64" ||
        rec.name === "experimental.ctz64" ||
        rec.name === "experimental.pointerSize" ||
        rec.name === "experimental.wasmMemorySize" ||
        rec.name === "experimental.wasmMemoryGrow" ||
        rec.name === "experimental.wasmLinearMemoryView" ||
        rec.name === "experimental.externalBytesView" ||
        rec.name === "experimental.updateExternalBytesView"
      );
    case "bytesIntrinsic":
      // The scalar access can throw on bounds, but cannot invoke script. Its operands are visited separately.
      return BOUNDED_BYTES_METHODS.has(rec.method) || isDataViewNumberMethod(rec.method);
    case "toString": {
      const operand = rec.operand.type.kind;
      return operand === "f64" || operand === "bool" || operand === "string";
    }
    // Allocations: literal entries are visited on their own, and a static
    // seed or source is a finite container walk (a dynamic iterable could
    // run a user iterator).
    case "mapNew":
      return true;
    case "setNew":
      return rec.seed === undefined || staticContainer(rec.seed.type);
    case "bytesNew":
      // A numeric length allocates a zero-filled typed array (or throws RangeError)
      // and never invokes user code or Symbol.iterator.
      return (
        rec.source === null || rec.source.type.kind === "f64" || staticContainer(rec.source.type)
      );
    default:
      return false;
  }
}

/** Where a worker program must poll for termination so that every unbounded
 * execution observes it promptly: every loop polls on entry and then in
 * bounded batches, and a function polls on entry unless it is bounded. A
 * function is bounded when all of its operations are listed above and it is
 * not part of a direct call cycle; then every execution of it either
 * finishes after finitely many steps or reaches a polling callee. `polls`
 * names the functions that poll (and therefore may unwind with the
 * termination sentinel); `entry` the subset that polls on entry. */
/** The kinds call-graph census below can skip: boundedNode answers true
 * for them, and the census reads nothing else from them. */
const CENSUS_SKIPPED_KINDS: ReadonlySet<string> = new Set(
  [...BOUNDED_KINDS].filter(
    (kind) =>
      !["while", "doWhile", "for", "forOf", "call", "new", "virtualCall", "closure"].includes(kind),
  ),
);

export function workerTerminationPolls(
  mod: IrModule,
  nodes?: IrNodeIndex,
): {
  entry: Set<string>;
  polls: Set<string>;
} {
  const methodImpls = new Map<string, string[]>();
  for (const cls of mod.classes ?? []) {
    for (const m of cls.methods ?? []) {
      let list = methodImpls.get(m);
      if (!list) methodImpls.set(m, (list = []));
      list.push(`%${cls.name}.${m}`);
    }
  }
  const names = new Set(mod.functions.map((fn) => fn.name));
  const edges = new Map<string, string[]>();
  const entry = new Set<string>();
  const polls = new Set<string>();
  const scan = nodes?.scanExcept(CENSUS_SKIPPED_KINDS);
  for (const fn of mod.functions) {
    const out: string[] = [];
    let bounded = fn.async !== true && fn.generator === undefined && fn.name !== mod.entry;
    let loops = false;
    const visit = (rec: IrExpr | IrStmt): void => {
      if (!boundedNode(rec)) bounded = false;
      switch (rec.kind) {
        case "while":
        case "doWhile":
        case "for":
        case "forOf":
          loops = true;
          break;
        case "call":
          out.push(rec.callee);
          break;
        case "new":
          out.push(`%${rec.className}.constructor`);
          break;
        case "virtualCall":
          out.push(...(methodImpls.get(rec.method) ?? []));
          break;
      }
    };
    eachNodeOfKinds(fn, scan, visit);
    edges.set(
      fn.name,
      out.filter((callee) => names.has(callee)),
    );
    if (!bounded) entry.add(fn.name);
    if (loops) polls.add(fn.name);
  }
  for (const name of cyclicFunctions(edges)) entry.add(name);
  for (const name of entry) polls.add(name);
  return { entry, polls };
}

/** The call graph that bounds recursion, and the functions on its cycles:
 * the ones that can take part in unbounded recursion. Direct edges are
 * calls, constructions and virtual dispatch. A function containing any
 * operation that can reenter scriptc code other than through those edges
 * (an indirect call, a callback-taking or dynamic operation, a library call;
 * see boundedNode) also reaches every function that such an operation can
 * invoke: closure targets and class members, behind one shared `reentry`
 * node. */
interface StackCheckGraph {
  edges: Map<string, string[]>;
  cyclic: Set<string>;
}

const REENTRY = "\0reentry";

/** The functions that check the native stack guard on entry: one function
 * of every cycle of the call graph (stackCheckGraph), which bounds every
 * unbounded recursion, since its frames repeat the cycle's guarded function
 * again and again. Non-recursive functions, including leaf callbacks, stay
 * check-free. See cycleGuards for the choice. */
export function stackCheckedFunctions(mod: IrModule, nodes?: IrNodeIndex): Set<string> {
  return cycleGuards(stackCheckGraph(mod, nodes));
}

const EMPTY_STACK_STR_ARRAY: readonly string[] = [];

function summarizeStackCheckFn(
  fn: IrFunction,
  scan: IrKindScan | undefined,
): CachedStackCheckFact {
  let reenters = false;
  let directCalls: Set<string> | null = null;
  let virtualCalls: Set<string> | null = null;
  let closures: Set<string> | null = null;
  const visit = (rec: IrExpr | IrStmt): void => {
    if (!boundedNode(rec)) reenters = true;
    switch (rec.kind) {
      case "call":
        if (directCalls === null) directCalls = new Set();
        directCalls.add(rec.callee);
        break;
      case "new":
        if (directCalls === null) directCalls = new Set();
        directCalls.add(`%${rec.className}.constructor`);
        break;
      case "virtualCall": {
        if (virtualCalls === null) virtualCalls = new Set();
        const key =
          rec.targets !== undefined
            ? `1:${rec.className}\0${rec.method}\0${rec.targets.join("\0")}`
            : `0:${rec.className}\0${rec.method}`;
        virtualCalls.add(key);
        break;
      }
      case "closure":
        if (closures === null) closures = new Set();
        closures.add(rec.fnName);
        break;
    }
  };
  eachNodeOfKinds(fn, scan, visit);
  const toSorted = (s: Set<string> | null): readonly string[] => {
    if (s === null || s.size === 0) return EMPTY_STACK_STR_ARRAY;
    const arr = [...s];
    if (arr.length > 1) arr.sort();
    return arr;
  };
  return {
    reenters,
    directCalls: toSorted(directCalls),
    virtualCalls: toSorted(virtualCalls),
    closures: toSorted(closures),
  };
}

function stackCheckFactsEqual(a: CachedStackCheckFact, b: CachedStackCheckFact): boolean {
  if (
    a.reenters !== b.reenters ||
    a.directCalls.length !== b.directCalls.length ||
    a.virtualCalls.length !== b.virtualCalls.length ||
    a.closures.length !== b.closures.length
  )
    return false;
  for (let i = 0; i < a.directCalls.length; i++)
    if (a.directCalls[i] !== b.directCalls[i]) return false;
  for (let i = 0; i < a.virtualCalls.length; i++)
    if (a.virtualCalls[i] !== b.virtualCalls[i]) return false;
  for (let i = 0; i < a.closures.length; i++) if (a.closures[i] !== b.closures[i]) return false;
  return true;
}

function stackCheckGraph(
  mod: IrModule,
  nodes?: IrNodeIndex,
  localFactsCache?: EmitLocalFactsCache,
): StackCheckGraph {
  const methodImpls = new Map<string, string[]>();
  const memberPrefixes = new Set<string>();
  const dispatch = new VirtualTargets(mod.classes ?? []);
  for (const cls of mod.classes ?? []) {
    memberPrefixes.add(`%${cls.name}.`);
    for (const m of cls.methods ?? []) {
      let list = methodImpls.get(m);
      if (!list) methodImpls.set(m, (list = []));
      list.push(`%${cls.name}.${m}`);
    }
  }
  const names = new Set(mod.functions.map((fn) => fn.name));
  const edges = new Map<string, string[]>();
  const targets = new Set<string>();
  const scan = nodes?.scanExcept(CENSUS_SKIPPED_KINDS);
  for (const fn of mod.functions) {
    const dot = fn.name.indexOf(".");
    if (dot > 0 && memberPrefixes.has(fn.name.slice(0, dot + 1))) targets.add(fn.name);
    let fact: CachedStackCheckFact;
    if (localFactsCache !== undefined) {
      const digest = functionDigestCached(fn);
      const hit = localFactsCache.getStackCheck(digest);
      if (hit !== null) {
        if (localFactsCache.verify) {
          const fresh = summarizeStackCheckFn(fn, scan);
          if (!stackCheckFactsEqual(hit, fresh)) {
            throw new Error(`emit-local-facts stackCheck verify mismatch in ${fn.name}`);
          }
        }
        fact = hit;
      } else {
        fact = summarizeStackCheckFn(fn, scan);
        localFactsCache.setStackCheck(digest, fact);
      }
    } else {
      fact = summarizeStackCheckFn(fn, scan);
    }
    const callees: string[] = [];
    for (let i = 0; i < fact.directCalls.length; i++) {
      const callee = fact.directCalls[i]!;
      if (names.has(callee)) callees.push(callee);
    }
    for (let i = 0; i < fact.virtualCalls.length; i++) {
      const entry = fact.virtualCalls[i]!;
      const hasTargets = entry.charCodeAt(0) === 49; // '1'
      const rest = entry.slice(2);
      const sep1 = rest.indexOf("\0");
      const className = rest.slice(0, sep1);
      const resolved = dispatch.targets(
        className,
        hasTargets ? rest.slice(sep1 + 1, rest.indexOf("\0", sep1 + 1)) : rest.slice(sep1 + 1),
      );
      if (hasTargets) {
        const sep2 = rest.indexOf("\0", sep1 + 1);
        const method = rest.slice(sep1 + 1, sep2);
        if (resolved !== null) {
          const targetPart = rest.slice(sep2 + 1);
          if (targetPart.length > 0) {
            const recTargets = targetPart.split("\0");
            for (let t = 0; t < recTargets.length; t++) {
              const impl = `%${recTargets[t]!}.${method}`;
              if (names.has(impl)) callees.push(impl);
            }
          }
        } else {
          const impls = methodImpls.get(method);
          if (impls !== undefined) {
            for (let t = 0; t < impls.length; t++) {
              const impl = impls[t]!;
              if (names.has(impl)) callees.push(impl);
            }
          }
        }
      } else {
        const method = rest.slice(sep1 + 1);
        const impls = resolved ?? methodImpls.get(method);
        if (impls !== undefined) {
          for (let t = 0; t < impls.length; t++) {
            const impl = impls[t]!;
            if (names.has(impl)) callees.push(impl);
          }
        }
      }
    }
    for (let i = 0; i < fact.closures.length; i++) targets.add(fact.closures[i]!);
    if (fact.reenters) callees.push(REENTRY);
    edges.set(fn.name, callees);
  }
  edges.set(
    REENTRY,
    [...targets].filter((name) => names.has(name)),
  );
  const cyclic = cyclicFunctions(edges);
  cyclic.delete(REENTRY);
  return { edges, cyclic };
}

/** The longest run of calls between unchecked functions of a cycle that
 * cycleGuards allows; deeper runs get a check. Acyclic call chains below a
 * check are as deep as the program makes them already, so this keeps the
 * stack used between two checks of the same order. */
const MAX_UNCHECKED_CYCLE_RUN = 32;

/** A small set of functions that meets every cycle of the stack-check graph
 * (a feedback vertex set), chosen greedily: functions that cannot lie on a
 * remaining cycle (no caller or no callee left among the candidates) drop
 * out, a function that calls itself is chosen, and otherwise the function
 * with the most caller-callee pairs, the one that breaks the most cycles,
 * is chosen and removed; ties go to the earlier function. The reentry node
 * is not a function and is never chosen. A last pass in topological order
 * of the unchosen cycle functions adds a check where a run of them would
 * exceed MAX_UNCHECKED_CYCLE_RUN calls. */
function cycleGuards(graph: StackCheckGraph): Set<string> {
  const { edges, cyclic } = graph;
  const chosen = new Set<string>();
  if (cyclic.size === 0) return chosen;
  const order = new Map<string, number>();
  const callees = new Map<string, Set<string>>();
  const callers = new Map<string, Set<string>>();
  const candidates = [...[...edges.keys()].filter((name) => cyclic.has(name)), REENTRY];
  for (const name of candidates) {
    order.set(name, order.size);
    callees.set(name, new Set());
    callers.set(name, new Set());
  }
  for (const name of candidates)
    for (const callee of edges.get(name) ?? [])
      if (callees.has(callee)) {
        callees.get(name)!.add(callee);
        callers.get(callee)!.add(name);
      }
  // Max-heap of [score, order, name]; an entry is stale once its function
  // is gone or its score changed, and is skipped when popped.
  const heap: [number, number, string][] = [];
  const score = (name: string): number =>
    name === REENTRY ? -1 : callers.get(name)!.size * callees.get(name)!.size;
  const above = (x: [number, number, string], y: [number, number, string]): boolean =>
    x[0] > y[0] || (x[0] === y[0] && x[1] < y[1]);
  const push = (name: string): void => {
    heap.push([score(name), order.get(name)!, name]);
    for (let i = heap.length - 1; i > 0;) {
      const parent = (i - 1) >> 1;
      if (!above(heap[i]!, heap[parent]!)) break;
      [heap[i], heap[parent]] = [heap[parent]!, heap[i]!];
      i = parent;
    }
  };
  const pop = (): [number, number, string] => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      for (let i = 0; ;) {
        let best = i;
        for (const child of [2 * i + 1, 2 * i + 2])
          if (child < heap.length && above(heap[child]!, heap[best]!)) best = child;
        if (best === i) break;
        [heap[i], heap[best]] = [heap[best]!, heap[i]!];
        i = best;
      }
    }
    return top;
  };
  const doomed: string[] = [];
  const remove = (name: string): void => {
    const out = callees.get(name)!;
    const into = callers.get(name)!;
    callees.delete(name);
    callers.delete(name);
    for (const callee of out)
      if (callee !== name) {
        const set = callers.get(callee)!;
        set.delete(name);
        if (set.size === 0) doomed.push(callee);
        else push(callee);
      }
    for (const caller of into)
      if (caller !== name) {
        const set = callees.get(caller)!;
        set.delete(name);
        if (set.size === 0) doomed.push(caller);
        else push(caller);
      }
  };
  // Removes the functions that can no longer lie on a cycle, transitively.
  const settle = (): void => {
    while (doomed.length > 0) {
      const name = doomed.pop()!;
      if (callees.has(name)) remove(name);
    }
  };
  for (const name of candidates) {
    if (callees.get(name)!.size === 0 || callers.get(name)!.size === 0) doomed.push(name);
    else push(name);
  }
  settle();
  for (const name of candidates)
    if (callees.get(name)?.has(name) === true) {
      chosen.add(name);
      remove(name);
      settle();
    }
  while (heap.length > 0) {
    const [entryScore, , name] = pop();
    if (!callees.has(name) || entryScore !== score(name) || name === REENTRY) continue;
    chosen.add(name);
    remove(name);
    settle();
  }
  // Bound the runs of unchecked cycle functions (acyclic once the chosen
  // ones are removed; the reentry node takes no frame): the longest run
  // ending at each function, in topological order, and a check where it
  // would grow too long.
  const unchecked = candidates.filter((name) => !chosen.has(name));
  const pending = new Map<string, number>(unchecked.map((name) => [name, 0]));
  for (const name of unchecked)
    for (const callee of new Set(edges.get(name)))
      if (pending.has(callee)) pending.set(callee, pending.get(callee)! + 1);
  const run = new Map<string, number>();
  const ready = unchecked.filter((name) => pending.get(name) === 0);
  for (let i = 0; i < ready.length; i++) {
    const name = ready[i]!;
    let depth = (run.get(name) ?? 0) + (name === REENTRY ? 0 : 1);
    if (depth > MAX_UNCHECKED_CYCLE_RUN && name !== REENTRY) {
      chosen.add(name);
      depth = 0;
    }
    for (const callee of new Set(edges.get(name))) {
      if (!pending.has(callee)) continue;
      run.set(callee, Math.max(run.get(callee) ?? 0, depth));
      const left = pending.get(callee)! - 1;
      pending.set(callee, left);
      if (left === 0) ready.push(callee);
    }
  }
  return chosen;
}

/** Functions on a cycle of the call graph (Tarjan's strongly connected
 * components, iterative so deep call chains cannot exhaust the stack). */
function cyclicFunctions(edges: ReadonlyMap<string, readonly string[]>): Set<string> {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cyclic = new Set<string>();
  let next = 0;
  for (const root of edges.keys()) {
    if (index.has(root)) continue;
    const work: { name: string; edge: number }[] = [{ name: root, edge: 0 }];
    index.set(root, next);
    low.set(root, next++);
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const callees = edges.get(frame.name) ?? [];
      if (frame.edge < callees.length) {
        const callee = callees[frame.edge++]!;
        if (callee === frame.name) cyclic.add(callee);
        if (!index.has(callee)) {
          index.set(callee, next);
          low.set(callee, next++);
          stack.push(callee);
          onStack.add(callee);
          work.push({ name: callee, edge: 0 });
        } else if (onStack.has(callee)) {
          low.set(frame.name, Math.min(low.get(frame.name)!, index.get(callee)!));
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.name, Math.min(low.get(parent.name)!, low.get(frame.name)!));
      if (low.get(frame.name) !== index.get(frame.name)) continue;
      const component: string[] = [];
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
      } while (member !== frame.name);
      if (component.length > 1) for (const name of component) cyclic.add(name);
    }
  }
  return cyclic;
}

const CONSTANT_GLOBAL_WRITE_KINDS: readonly IrNodeKind[] = ["assign", "assignExpr", "incDec"];

/** The range of each immutable numeric global the module writes exactly once, by an integer
 * constant expression (`const NODE_HEAD_MAX: Int32 = 64 * 1024`). A read that runs before that
 * write sees the global's zero, so every range includes 0. A global with another write, or an
 * initializer that is no constant expression, has none. */
export function constantGlobalRanges(
  mod: IrModule,
  nodes?: IrNodeIndex,
): Map<string, IntegerRange> {
  const immutable = new Set<string>();
  for (const g of mod.globals ?? []) {
    if (!g.mutable && g.tdz !== true && g.type.kind === "f64") immutable.add(g.id);
  }
  const ranges = new Map<string, IntegerRange>();
  if (immutable.size === 0) return ranges;
  const written = new Map<string, IrExpr | null>();
  const note = (id: string, value: IrExpr | null): void => {
    if (immutable.has(id)) written.set(id, written.has(id) ? null : value);
  };
  const scan = nodes?.scan(CONSTANT_GLOBAL_WRITE_KINDS);
  for (const fn of mod.functions) {
    eachNodeOfKinds(fn, scan, (node) => {
      if (node.kind === "assign") note(node.localId, node.value);
      else if (node.kind === "assignExpr" || node.kind === "incDec") note(node.localId, null);
    });
  }
  const resolving = new Set<string>();
  const rangeOf = (e: IrExpr): IntegerRange | null => {
    if (e.kind === "numLit") {
      return Number.isSafeInteger(e.value) && !Object.is(e.value, -0)
        ? { min: e.value, max: e.value }
        : null;
    }
    if (e.kind === "varRef") return globalRange(e.localId);
    if (e.kind === "bin" && e.type.kind === "f64") {
      const left = rangeOf(e.left);
      const right = left === null ? null : rangeOf(e.right);
      return left !== null && right !== null ? integerArithmeticRange(e.op, left, right) : null;
    }
    return null;
  };
  const globalRange = (id: string): IntegerRange | null => {
    const known = ranges.get(id);
    if (known !== undefined) return known;
    const value = written.get(id);
    if (value === undefined || value === null || resolving.has(id)) return null;
    resolving.add(id);
    const range = rangeOf(value);
    resolving.delete(id);
    if (range === null) return null;
    const withZero = { min: Math.min(range.min, 0), max: Math.max(range.max, 0) };
    ranges.set(id, withZero);
    return withZero;
  };
  for (const id of immutable) globalRange(id);
  return ranges;
}
