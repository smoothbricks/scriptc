/* Contract types (@scriptc/types), the IR side. The frontend collects the
 * written annotations (frontend/contract-types.ts) keyed by the source
 * locations the lowering stamps on IR functions, bindings and classes; this
 * pass binds them to IR names and checks each contract against every write
 * in the whole program:
 *
 * - NoThrow<T>: the function is outside the may-throw fixpoint
 *   (backend/may-throw.ts, where handlers discharge what they catch), or
 *   the diagnostic names the throwing path.
 * - Int32: every value stored into the slot is an int32 by construction,
 *   proven by the same integer range analysis the int32 storage uses,
 *   assuming every Int32 slot holds an int32 (sound by induction: every
 *   write is checked under that assumption).
 * - Int32[]: every element stored into an array that can reach the slot is
 *   an int32 (contracts/int32-elements.ts), so present element reads
 *   through slots only such arrays reach are int32s.
 * - Acyclic: the class or object type cannot lie on a reference cycle, by
 *   the cycle analysis that decides tracing (backend/cycle-analysis.ts), or
 *   the diagnostic shows the cycle.
 * - Immutable<T>: no mutation can reach a value that may come from an
 *   Immutable slot, values stored into Immutable slots are fresh (nothing
 *   else references them), and such values never escape to code the IR
 *   cannot see. Module constants built from fresh literals become immortal.
 * - ProgramLifetime (class marker): the class is a hierarchy root in an
 *   executable; its hierarchy is then never freed and takes no reference
 *   counts (classes.ts programLifetimeClass).
 *
 * Verified facts land on the IR as `contracts` (IrContracts). */
import type { DiagnosticCode } from "../diagnostics/codes.js";
import type { ScrDiagnostic, ScrDiagnosticCause } from "../diagnostics/diagnostic.js";
import { findBytesHeaderMutators } from "../ir/bytes-header-mutators.js";
import type {
  IrClassDef,
  IrContracts,
  IrExpr,
  IrFunction,
  IrGlobal,
  IrModule,
  IrStmt,
  IrType,
  SrcLoc,
} from "../ir/ir.js";
import { isFfiCallbackParam, isRefCounted, typeKey } from "../ir/ir.js";
import {
  eachExprOfKinds,
  eachStmtOfKinds,
  eachTypedNodeOfKinds,
  IrNodeIndex,
  nodeIndexFor,
  type IrNodeKind,
} from "../ir/node-index.js";
import { ALWAYS_THROW_LIB_FNS } from "../ir/builtin-effects.js";
import { everyExprChild, everyStmtChild, everyStmtList } from "../ir/traverse.js";
import { isUInt64Value, type UInt64Mode } from "../ir/uint64-trees.js";
import {
  analyzeIntegerRanges,
  INT32_RANGE,
  integerArithmeticRange,
  withinInt32,
  type IntegerRange,
  type IntegerRanges,
  type IntegerSlotFacts,
} from "../ir/integer-ranges.js";
import { findInitializerBindings, withInitializerBindings } from "../ir/initializer-bindings.js";
import { unshareNodes } from "../ir/unshare.js";
import {
  classCaseSwitchClasses,
  dynamicallyExposedClasses,
  dynamicallyStoredFamilies,
  dynamicFieldStores,
  dynamicStoreWrites,
  functionCallFacts,
  Int32Slots,
  int32Literal,
  isClassDispatchHelper,
  isPlainObjectImpossibleClassCase,
  isPlainObjectImpossibleGuard,
  isReachableDispatchHelper,
  matchUnexposedCallbackSeq,
  typedRefBranchClass,
  type DynamicallyExposedClasses,
  type DynamicFieldStores,
  type DynamicStoreWrite,
} from "../ir/int32-slots.js";
import { functionDigestCached } from "../ir/codec.js";
import { elementFactCacheKey, provenBytesFactsDigest } from "../ir/int32-range-cache.js";
import { provenCharCodeReads } from "../ir/string-index-bounds.js";
import {
  computeMayThrow,
  constantGlobalRanges,
  type MayThrowReason,
} from "../backend/may-throw.js";
import { computePublishedTypes } from "../backend/publication.js";
import { stripCloneSuffix } from "../ir/clone-contracts.js";
import { specializeDirectCallbacks } from "../ir/direct-callback-specialization.js";
import { VirtualTargets } from "../ir/virtual-targets.js";
import {
  computeTraced,
  explainCycle,
  type CycleEdgeLabel,
  type CycleExplanation,
  type CycleStep,
} from "../backend/cycle-analysis.js";
import { computeCycleMutability, hierarchyUnitOfClass } from "../backend/cycle-mutability.js";
import { EmitLocalFactsCache } from "../backend/llvm/emit-local-facts.js";
import { InternalCompilerError } from "../errors.js";
import { Int32ContractCache, type Int32ContractRefs } from "./int32-cache.js";
import { SourceLocations } from "../backend/source-locations.js";
import { Int32ElementContracts } from "./int32-elements.js";
import {
  contractLocKey,
  type ContractAnnotations,
  type ContractNote,
} from "../frontend/contract-types.js";
import { planInlineArrays } from "../ir/inline-arrays.js";
import { checkInlineArraySources } from "../ir/inline-array-sources.js";
import { FactsIndex, spendable } from "./facts-index.js";
import type { ProvenFacts } from "./facts.js";
import { stepLocalRefusals } from "./step-local.js";

export interface ProofCheckOptions {
  facts?: ProvenFacts;
  requireProofs?: boolean;
  /** Optional emit-cache directory so `checkNoThrow` reuses `may-throw-v2.bin`. */
  emitCacheDir?: string;
}

const RESIDENT_CONTRACT_CACHE_MAX_DIRS = 3;
const residentContractCacheByDir = new Map<string, Int32ContractCache>();

function getResidentContractCache(cacheDir: string): Int32ContractCache {
  const existing = residentContractCacheByDir.get(cacheDir);
  if (existing !== undefined) return existing;
  const created = new Int32ContractCache(cacheDir);
  if (residentContractCacheByDir.size >= RESIDENT_CONTRACT_CACHE_MAX_DIRS) {
    const oldest = residentContractCacheByDir.keys().next();
    if (!oldest.done) residentContractCacheByDir.delete(oldest.value);
  }
  residentContractCacheByDir.set(cacheDir, created);
  return created;
}

/** The largest array index: 2^32 - 2 (ECMA-262 array index). */
const MAX_ARRAY_INDEX = 2 ** 32 - 2;

export interface ContractCheckResult {
  diagnostics: ScrDiagnostic[];
  /** Performance warnings: InlineArray fields that keep ordinary arrays
   * (SC6105). */
  warnings: ScrDiagnostic[];
  contracts: IrContracts | null;
  /** The unshared module checked (so callers can hand it directly to emission
   * without re-running `unshareNodes`). */
  module: IrModule;
  /** The node index built during checking, when constructed (also cached in
   * `nodeIndexFor(result.module)`). */
  nodes?: IrNodeIndex;
}

const CLOSURE_KINDS: readonly IrNodeKind[] = ["closure"];
const CALL_KINDS: readonly IrNodeKind[] = ["call"];
const CALL_VALUE_KINDS: readonly IrNodeKind[] = ["callValue"];
const INTRINSIC_KINDS: readonly IrNodeKind[] = ["intrinsic"];
const STR_INTRINSIC_KINDS: readonly IrNodeKind[] = ["strIntrinsic"];
const FIELD_SET_KINDS: readonly IrNodeKind[] = ["fieldSet"];
const GLOBAL_WRITE_KINDS: readonly IrNodeKind[] = ["varDecl", "assign", "assignExpr"];
const PARAM_CALL_KINDS: readonly IrNodeKind[] = ["call", "new", "virtualCall"];
const BIND_INTERFACE_METHOD_KINDS: readonly IrNodeKind[] = [
  "varDecl",
  "assign",
  "forOf",
  "tryCatch",
  "fieldSet",
  "recordSet",
  "arraySet",
  "assignExpr",
  "new",
  "call",
  "virtualCall",
  "recordLit",
  "dynFrom",
  "arrIntrinsic",
  "libCall",
];
const NO_THROW_CALL_KINDS: readonly IrNodeKind[] = [
  "call",
  "new",
  "virtualCall",
  "closure",
  "newValue",
  "ffiCall",
  "classRef",
];
const INT32_WRITE_KINDS: readonly IrNodeKind[] = [
  "assignExpr",
  "incDec",
  "fieldIncDec",
  "call",
  "new",
  "virtualCall",
  "varDecl",
  "assign",
  "forOf",
  "tryCatch",
  "fieldSet",
];
const IMMUTABLE_CROSS_SLOT_KINDS: readonly IrNodeKind[] = [
  "varRef",
  "fieldGet",
  "recordGet",
  "arrayGet",
  "mapIntrinsic",
  "setIntrinsic",
  "arrIntrinsic",
  "call",
  "virtualCall",
  "forOf",
  "closure",
];

function alwaysTrueExpr(_e: IrExpr): boolean {
  return true;
}

function alwaysTrueStmt(_s: IrStmt): boolean {
  return true;
}

/** Walk every expression and statement of a function body, parents first. */
function walk(
  body: readonly IrStmt[],
  visit: { expr?: (e: IrExpr) => void; stmt?: (s: IrStmt) => void },
): void {
  const onExpr = visit.expr;
  const onStmt = visit.stmt;
  everyStmtList(body as IrStmt[], {
    expr:
      onExpr !== undefined
        ? (e: IrExpr): boolean => {
            onExpr(e);
            return true;
          }
        : alwaysTrueExpr,
    stmt:
      onStmt !== undefined
        ? (s: IrStmt): boolean => {
            onStmt(s);
            return true;
          }
        : alwaysTrueStmt,
  });
}

/** Whether two expressions name the same storage place (`xs`, `this.rows`,
 * `b.rows`) without evaluating anything. */
function samePlace(a: IrExpr, b: IrExpr): boolean {
  if (a.kind === "varRef" && b.kind === "varRef") return a.localId === b.localId;
  if (a.kind === "fieldGet" && b.kind === "fieldGet")
    return a.className === b.className && a.field === b.field && samePlace(a.obj, b.obj);
  if (a.kind === "recordGet" && b.kind === "recordGet")
    return a.field === b.field && samePlace(a.obj, b.obj);
  return false;
}

/** The element type of an array value, or undefined for anything else. */
function arrayElement(type: IrType): IrType | undefined {
  return type.kind === "array" ? type.elem : undefined;
}

/** Whether values of `type` cannot be shared between two containers:
 * primitives, including strings, which are immutable. A copy whose
 * elements are all this kind shares no mutable storage with its source. */
function cannotAlias(type: IrType): boolean {
  return !isRefCounted(type) || type.kind === "string";
}

/** Whether reading an element of an Immutable array can yield an Immutable
 * value. Only an element whose type can reference an object can be one: a
 * number, string or boolean element of an Immutable array carries nothing
 * writable, so an ordinary indexed read of a `number[]` yields a plain value
 * (even though the read's `number | undefined` result is a refcounted box). */
function immutableElement(type: IrType, arrayDerived: boolean): boolean {
  const elem = arrayElement(type);
  return arrayDerived && elem !== undefined && !cannotAlias(elem);
}

/** Visit the `varRef`s that a stored value carries into the container
 * without handing them to other code: the value itself and the structural
 * slots a construction puts it in (array and record literals, Map and Set
 * seeds, and the wrappers that pass a value through unchanged). A call's
 * arguments are deliberately not visited: the callee may keep them, so
 * `out.push(stash(out))` is an escape of `out`, not part of the stored
 * value. */
function storedReads(e: IrExpr, visit: (ref: IrExpr) => void): void {
  switch (e.kind) {
    case "varRef":
      visit(e);
      return;
    case "arrayLit":
      for (const elem of e.elems) storedReads(elem, visit);
      return;
    case "recordLit":
      for (const field of e.fields) storedReads(field.value, visit);
      return;
    case "mapNew":
      for (const pair of e.seed ?? []) {
        storedReads(pair.key, visit);
        storedReads(pair.value, visit);
      }
      return;
    case "setNew":
      if (e.seed !== undefined) storedReads(e.seed, visit);
      return;
    case "upcast":
    case "downcast":
    case "unionWrap":
    case "unionRetype":
    case "unionNarrow":
      storedReads(e.value, visit);
      return;
    case "ternary":
      storedReads(e.then, visit);
      storedReads(e.else_, visit);
      return;
    // `(stmts..., value)` runs its statements for their effect — each is
    // checked as a use on its own — and stores `result`.
    case "seqExpr":
      storedReads(e.result, visit);
      return;
    default:
      return;
  }
}

function baseName(file: string): string {
  const slash = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  return slash >= 0 ? file.slice(slash + 1) : file;
}

const EMPTY_ANNOTATIONS: ContractAnnotations = {
  functions: new Map(),
  bindings: new Map(),
  fields: new Map(),
  recordFields: [],
  interfaceMethods: [],
  acyclic: [],
  classes: new Map(),
  inlineArrays: new Map(),
  singleOwner: new Map(),
  diagnostics: [],
  count: 0,
};
/** An array of typed arrays: what checkImmutableParams proves of a kept
 * export's parameter. */
const isColumnList = (type: IrType): boolean => type.kind === "array" && type.elem.kind === "bytes";

/** Whether a kept export takes a column list, so the contracts run although
 * no annotation asks for them. */
export function keepsColumnLists(mod: IrModule): boolean {
  const kept = new Set(mod.exportedFunctions ?? []);
  return mod.functions.some(
    (fn) => kept.has(fn.name) && fn.params.some((p) => isColumnList(p.type)),
  );
}
export function checkContracts(
  mod: IrModule,
  annotations: ContractAnnotations | undefined,
  sourceTexts: ReadonlyMap<string, string>,
  proofs?: ProofCheckOptions,
): ContractCheckResult {
  const prof = process.env["SCRIPTC_PROFILE_LOWERING"] === "1";
  const t0 = prof ? performance.now() : 0;
  // Range proofs are keyed by node identity: check the module emission sees.
  const unshared = unshareNodes(mod);
  const t1 = prof ? performance.now() : 0;
  const checker = new ContractChecker(
    unshared,
    annotations ?? EMPTY_ANNOTATIONS,
    sourceTexts,
    proofs,
  );
  const res = checker.run(prof, t0, t1);
  return res;
}

class ContractChecker {
  readonly diagnostics: ScrDiagnostic[] = [];
  readonly warnings: ScrDiagnostic[] = [];
  private readonly reported = new Set<string>();
  private readonly positions: SourceLocations;
  readonly functions = new Map<string, IrFunction>();
  readonly classes = new Map<string, IrClassDef>();
  private readonly fnByLoc = new Map<string, IrFunction[]>();
  private readonly localsByLoc = new Map<string, { fn: IrFunction; localId: string }[]>();
  private readonly globalsByLoc = new Map<string, string[]>();
  private readonly classesByLoc = new Map<string, IrClassDef[]>();
  /** Every class's implementation of each method name. */
  private readonly methodImpls = new Map<string, string[]>();
  private readonly virtualTargets: VirtualTargets;
  private readonly contracts: IrContracts = {};
  /** Whether any verified fact was recorded. */
  private recorded = false;
  readonly factsIndex: FactsIndex | null;
  private readonly requireProofs: boolean;
  private readonly emitCacheDir: string | undefined;
  private _nodes: IrNodeIndex | null = null;
  private _exposed: DynamicallyExposedClasses | null = null;
  private _dynamicStores: DynamicFieldStores | null = null;
  private _callFacts: ReturnType<typeof functionCallFacts> | null = null;
  private _immutableCrossSlotReaders: Map<string, Set<IrFunction>> | null = null;
  private _localFactsCache: EmitLocalFactsCache | null | undefined = undefined;

  get nodes(): IrNodeIndex {
    return (this._nodes ??= nodeIndexFor(this.mod));
  }

  get cacheDir(): string | undefined {
    return this.emitCacheDir;
  }

  getLocalFactsCache(): EmitLocalFactsCache | undefined {
    if (this._localFactsCache === undefined) {
      this._localFactsCache =
        this.emitCacheDir !== undefined && this.emitCacheDir !== ""
          ? new EmitLocalFactsCache(this.emitCacheDir)
          : null;
    }
    return this._localFactsCache ?? undefined;
  }

  getDynamicStores(): DynamicFieldStores {
    return (this._dynamicStores ??= dynamicFieldStores(
      this.mod,
      undefined,
      undefined,
      this.nodes,
      this.getLocalFactsCache(),
    ));
  }

  getExposed(): DynamicallyExposedClasses {
    return (this._exposed ??= dynamicallyExposedClasses(
      this.mod,
      undefined,
      undefined,
      this.nodes,
      this.getLocalFactsCache(),
    ));
  }

  getCallFacts(): ReturnType<typeof functionCallFacts> {
    if (this._callFacts !== null) return this._callFacts;
    const children = new Map<string, string[]>();
    for (const cls of this.classes.values()) if (cls.base) push(children, cls.base, cls.name);
    const subtree = (name: string): string[] => {
      const out: string[] = [];
      const stack = [name];
      while (stack.length) {
        const next = stack.pop()!;
        out.push(next);
        for (const child of children.get(next) ?? []) stack.push(child);
      }
      return out;
    };
    this._callFacts = functionCallFacts(
      this.mod,
      this.classes,
      subtree,
      this.nodes,
      this.getExposed(),
      this.getLocalFactsCache(),
    );
    return this._callFacts;
  }

  /** Lazily built map from cross-function Immutable slot (`g:`, `f:`, `s:`,
   * `e:`, `mk:`, `mv:`, `se:`, `r:`) to the functions that read it. Shared
   * across all `checkImmutableParams` seeds. */
  getImmutableCrossSlotReaders(): ReadonlyMap<string, ReadonlySet<IrFunction>> {
    if (this._immutableCrossSlotReaders !== null) return this._immutableCrossSlotReaders;
    const map = new Map<string, Set<IrFunction>>();
    const slots = new Int32Slots(this.classes);
    const add = (slot: string, fn: IrFunction): void => {
      let set = map.get(slot);
      if (set === undefined) {
        set = new Set();
        map.set(slot, set);
      }
      set.add(fn);
    };
    const localFacts = this.getLocalFactsCache();
    let scan: ReturnType<IrNodeIndex["scan"]> | undefined;
    const applyRawSlots = (rawSlots: readonly string[], fn: IrFunction): void => {
      for (let i = 0; i < rawSlots.length; i++) {
        const raw = rawSlots[i]!;
        if (raw.startsWith("fg:")) {
          const cut = raw.indexOf("\0");
          const family = slots.family(raw.slice(3, cut), raw.slice(cut + 1));
          if (family !== null) add(`f:${family}`, fn);
        } else if (raw.startsWith("vc:")) {
          const cut = raw.indexOf("\0");
          for (const impl of this.dispatchTargets(raw.slice(3, cut), raw.slice(cut + 1))) {
            add(`r:${impl}`, fn);
          }
        } else {
          add(raw, fn);
        }
      }
    };
    for (const fn of this.mod.functions) {
      let fnDigest: string | null = null;
      if (localFacts !== undefined && !localFacts.verify) {
        fnDigest = functionDigestCached(fn);
        const cached = localFacts.getImmutableCrossReaders(fnDigest);
        if (cached !== null) {
          applyRawSlots(cached, fn);
          continue;
        }
      }
      scan ??= this.nodes.scan(IMMUTABLE_CROSS_SLOT_KINDS);
      const rawSet = localFacts !== undefined ? new Set<string>() : null;
      const addRaw = (raw: string): void => {
        if (rawSet !== null) rawSet.add(raw);
      };
      eachTypedNodeOfKinds(
        fn,
        scan,
        (node) => {
          switch (node.kind) {
            case "varRef":
              if (node.localId.startsWith("%g.")) {
                const k = `g:${node.localId}`;
                add(k, fn);
                addRaw(k);
              }
              break;
            case "fieldGet": {
              addRaw(`fg:${node.className}\0${node.field}`);
              const family = slots.family(node.className, node.field);
              if (family !== null) add(`f:${family}`, fn);
              break;
            }
            case "recordGet": {
              const k = `s:${node.obj.type.kind === "record" ? node.obj.type.shapeId : ""}\0${node.field}`;
              add(k, fn);
              addRaw(k);
              break;
            }
            case "arrayGet": {
              const k = `e:${typeKey(node.arr.type)}`;
              add(k, fn);
              addRaw(k);
              break;
            }
            case "mapIntrinsic": {
              const tk = typeKey(node.receiver.type);
              if (MAP_ELEMENT_READS.has(node.method)) {
                add(`mv:${tk}`, fn);
                add(`mk:${tk}`, fn);
                addRaw(`mv:${tk}`);
                addRaw(`mk:${tk}`);
              }
              if (COLLECTION_COPIES.has(node.method)) {
                add(`e:${tk}`, fn);
                add(`mk:${tk}`, fn);
                add(`mv:${tk}`, fn);
                add(`se:${tk}`, fn);
                addRaw(`e:${tk}`);
                addRaw(`mk:${tk}`);
                addRaw(`mv:${tk}`);
                addRaw(`se:${tk}`);
              }
              break;
            }
            case "setIntrinsic": {
              const tk = typeKey(node.receiver.type);
              if (SET_ELEMENT_READS.has(node.method)) {
                add(`se:${tk}`, fn);
                addRaw(`se:${tk}`);
              }
              if (COLLECTION_COPIES.has(node.method)) {
                add(`e:${tk}`, fn);
                add(`mk:${tk}`, fn);
                add(`mv:${tk}`, fn);
                add(`se:${tk}`, fn);
                addRaw(`e:${tk}`);
                addRaw(`mk:${tk}`);
                addRaw(`mv:${tk}`);
                addRaw(`se:${tk}`);
              }
              break;
            }
            case "arrIntrinsic":
              if (ARR_COPIES.has(node.method)) {
                const tk = typeKey(node.receiver.type);
                add(`e:${tk}`, fn);
                add(`mk:${tk}`, fn);
                add(`mv:${tk}`, fn);
                add(`se:${tk}`, fn);
                addRaw(`e:${tk}`);
                addRaw(`mk:${tk}`);
                addRaw(`mv:${tk}`);
                addRaw(`se:${tk}`);
              }
              break;
            case "call":
              if (node.args[0] !== undefined && node.callee.startsWith("%arr.idxOr.")) {
                const k = `e:${typeKey(node.args[0].type)}`;
                add(k, fn);
                addRaw(k);
              } else {
                const k = `r:${node.callee}`;
                add(k, fn);
                addRaw(k);
              }
              break;
            case "virtualCall":
              addRaw(`vc:${node.className}\0${node.method}`);
              for (const impl of this.dispatchTargets(node.className, node.method))
                add(`r:${impl}`, fn);
              break;
            case "closure":
              for (const id of node.captures) {
                if (id.startsWith("%g.")) {
                  const k = `g:${id}`;
                  add(k, fn);
                  addRaw(k);
                }
              }
              break;
          }
        },
        (node) => {
          if (node.kind === "forOf") {
            const tk = typeKey(node.iterable.type);
            add(`e:${tk}`, fn);
            add(`se:${tk}`, fn);
            addRaw(`e:${tk}`);
            addRaw(`se:${tk}`);
          }
        },
      );
      if (localFacts !== undefined && rawSet !== null) {
        const digest = fnDigest ?? functionDigestCached(fn);
        const arr: string[] = [];
        for (const s of rawSet) arr.push(s);
        if (arr.length > 1) arr.sort();
        localFacts.setImmutableCrossReaders(digest, arr);
      }
    }
    this._immutableCrossSlotReaders = map;
    return map;
  }

  constructor(
    readonly mod: IrModule,
    readonly notes: ContractAnnotations,
    readonly sources: ReadonlyMap<string, string>,
    proofs?: ProofCheckOptions,
  ) {
    this.positions = new SourceLocations(sources, undefined, mod.writtenSources);
    this.factsIndex = proofs?.facts
      ? new FactsIndex(proofs.facts, this.positions, mod.classes)
      : null;
    this.requireProofs = proofs?.requireProofs === true || proofs?.facts !== undefined;
    this.emitCacheDir = proofs?.emitCacheDir;
    for (const fn of mod.functions) {
      this.functions.set(fn.name, fn);
      // Synthetic dynamic-class helpers (%dyn.*) carry the location of the
      // code that first needed them, which is not their declaration.
      if (!fn.name.startsWith("%dyn.") && notes.functions.size > 0) {
        const k = contractLocKey(fn.loc);
        if (notes.functions.has(k)) push(this.fnByLoc, k, fn);
      }
      if (notes.bindings.size > 0) {
        for (const local of fn.locals) {
          if (local.source) {
            const k = contractLocKey(local.source.loc);
            if (notes.bindings.has(k)) push(this.localsByLoc, k, { fn, localId: local.id });
          }
        }
      }
    }
    if (notes.bindings.size > 0) {
      for (const g of mod.globals ?? []) {
        if (g.source) {
          const k = contractLocKey(g.source.loc);
          if (notes.bindings.has(k)) push(this.globalsByLoc, k, g.id);
        }
      }
    }
    for (const cls of mod.classes ?? []) {
      this.classes.set(cls.name, cls);
      push(this.classesByLoc, contractLocKey(cls.loc), cls);
      for (const m of cls.methods ?? []) push(this.methodImpls, m, `%${cls.name}.${m}`);
    }
    this.virtualTargets = new VirtualTargets(mod.classes ?? []);
  }

  /* ── reporting ── */

  where(loc: SrcLoc | null): string {
    if (loc === null) return "?";
    const pos = this.positions.position(loc);
    return pos ? `${baseName(pos.file)}:${pos.line}:${pos.column}` : baseName(loc.file);
  }

  text(loc: SrcLoc, max = 60): string {
    const source = this.sources.get(loc.file);
    if (source === undefined || loc.end <= loc.start) return "";
    const raw = source.slice(loc.start, loc.end).replace(/\s+/g, " ").trim();
    return raw.length > max ? `${raw.slice(0, max - 3)}...` : raw;
  }

  report(
    code: DiagnosticCode,
    loc: SrcLoc,
    message: string,
    hint: string,
    causes?: readonly ScrDiagnosticCause[],
  ): void {
    const key = `${code}\0${contractLocKey(loc)}\0${message}`;
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.diagnostics.push({
      code,
      loc,
      message,
      hint,
      ...(causes !== undefined && causes.length > 0 ? { causes } : {}),
    });
  }

  /** The implementations a virtual call can run, or null when a
   * runtime-provided or unknown class keeps the dispatch out of view. A proof
   * about the call's result rests on this answer alone. */
  virtualTargetsOf(className: string, method: string): readonly string[] | null {
    return this.virtualTargets.targets(className, method);
  }

  /** The module functions a virtual call can run: the implementations its
   * receiver's class admits, as lowering dispatches them (VirtualTargets),
   * or every implementation of the method name when a runtime-provided or
   * unknown class keeps the dispatch out of view. */
  dispatchTargets(className: string, method: string): readonly string[] {
    return this.virtualTargets.targets(className, method) ?? this.methodImpls.get(method) ?? [];
  }

  displayName(fnName: string): string {
    const baseName = stripCloneSuffix(fnName);
    const fn = this.functions.get(baseName);
    const method = /^%(.*)\.([^.]+)$/.exec(baseName);
    if (method && !baseName.startsWith("%fn") && !baseName.startsWith("%init")) {
      const cls = this.classes.get(method[1]!);
      const owner = cls?.jsName ?? method[1]!;
      return `${owner}.${method[2]}`;
    }
    if (fn?.sourceName !== undefined && fn.sourceName !== "<anonymous>") return fn.sourceName;
    if (fn !== undefined && /^%fn\.[0-9a-f]{12}$/.test(baseName))
      return `the function at ${this.where(fn.loc)}`;
    return baseName.replace(/^%/, "");
  }

  /** A short TypeScript-like spelling of an IR type, for messages. */
  typeText(t: IrType): string {
    switch (t.kind) {
      case "f64":
        return "number";
      case "bool":
        return "boolean";
      case "undefinedT":
        return "undefined";
      case "nullT":
        return "null";
      case "object":
        return this.classes.get(t.className)?.jsName ?? t.className.replace(/^%(m\d+\.)?/, "");
      case "union": {
        const def = this.mod.unions?.find((u) => u.id === t.unionId);
        return def ? def.arms.map((a) => this.typeText(a)).join(" | ") : "a union";
      }
      default:
        return t.kind;
    }
  }

  /** Why a throwing parameter access exists although the source type looks
   * safe: the frontend compiles a parameter as `T | undefined` (or null)
   * when a caller can pass a missing value, typically a non-null asserted
   * element read `xs[i]!`, so the TypeError Node raises inside the callee
   * happens there too. Names the parameter and the first such call. */
  private widenedParams(fnName: string | undefined): string {
    const fn = fnName === undefined ? undefined : this.functions.get(fnName);
    if (fn === undefined) return "";
    const nullable = (t: IrType): boolean =>
      t.kind === "undefinedT" ||
      t.kind === "nullT" ||
      (t.kind === "union" &&
        this.mod.unions
          ?.find((u) => u.id === t.unionId)
          ?.arms.some((a) => a.kind === "undefinedT" || a.kind === "nullT") === true);
    const params = fn.params.filter((p) => nullable(p.type));
    if (params.length === 0) return "";
    const p = params[0]!;
    const index = fn.params.indexOf(p);
    let site: SrcLoc | null = null;
    let fromDyn = false;
    for (const caller of this.mod.functions) {
      if (caller.name.startsWith("%dyn.")) {
        if (!fromDyn) {
          walk(caller.body, {
            expr: (e) => {
              if (fromDyn || e.kind !== "call" || e.callee !== fn.name) return;
              const arg = e.args[index];
              if (arg !== undefined && nullable(arg.type)) fromDyn = true;
            },
          });
        }
        continue;
      }
      if (site !== null) break;
      walk(caller.body, {
        expr: (e) => {
          if (site !== null || e.kind !== "call" || e.callee !== fn.name) return;
          const arg = e.args[index];
          if (arg !== undefined && nullable(arg.type)) site = arg.loc;
        },
      });
    }
    const name = p.name;
    const because =
      site !== null
        ? `: the argument at ${this.where(site)} can be missing`
        : fromDyn
          ? ": a dynamic dispatch call can omit or widen it"
          : "";
    return ` (parameter '${name}' is compiled as ${this.typeText(p.type)}${because})`;
  }

  /* ── binding annotations to IR ── */

  bindingsOf(key: string): { fn: IrFunction | null; id: string }[] {
    const locals = (this.localsByLoc.get(key) ?? []).map((l) => ({ fn: l.fn, id: l.localId }));
    const globals = (this.globalsByLoc.get(key) ?? []).map((id) => ({ fn: null, id }));
    return [...locals, ...globals];
  }

  functionsAt(key: string): readonly IrFunction[] {
    return this.fnByLoc.get(key) ?? [];
  }

  classesAt(key: string): readonly IrClassDef[] {
    return this.classesByLoc.get(key) ?? [];
  }

  run(prof = false, tUnshareStart = 0, tUnshareEnd = 0): ContractCheckResult {
    try {
      const tRun0 = prof ? performance.now() : 0;
      this.checkProgramLifetime();
      this.checkInlineArrays();
      this.checkSingleOwner();
      this.checkCheckFree();
      this.checkStepLocal();
      this.checkAcyclic();
      const tBasic = prof ? performance.now() : 0;
      const getExposed = (): DynamicallyExposedClasses => this.getExposed();
      const elements = new Int32ElementContracts(this, getExposed);
      elements.analyze();
      const tElem = prof ? performance.now() : 0;
      const int32 = new Int32Contracts(this, elements, getExposed);
      int32.run();
      const tInt32 = prof ? performance.now() : 0;
      const uint64 = new UInt64Contracts(this);
      uint64.run();
      const tU64 = prof ? performance.now() : 0;
      this.checkNoThrow();
      const tNoThrow = prof ? performance.now() : 0;
      const immutable = new ImmutableContracts(this);
      immutable.run();
      const tImmut = prof ? performance.now() : 0;
      this.checkImmutableParams();
      if (prof) {
        const tEnd = performance.now();
        console.error(
          `scriptc contracts ${JSON.stringify({
            unshare_ms: Math.round(tUnshareEnd - tUnshareStart),
            ctor_ms: Math.round(tRun0 - tUnshareEnd),
            basic_ms: Math.round(tBasic - tRun0),
            elements_ms: Math.round(tElem - tBasic),
            int32_ms: Math.round(tInt32 - tElem),
            uint64_ms: Math.round(tU64 - tInt32),
            noThrow_ms: Math.round(tNoThrow - tU64),
            immutable_ms: Math.round(tImmut - tNoThrow),
            immutParams_ms: Math.round(tEnd - tImmut),
            total_ms: Math.round(tEnd - tUnshareStart),
          })}`,
        );
      }
      if (this.diagnostics.length > 0)
        return {
          diagnostics: this.diagnostics,
          warnings: this.warnings,
          contracts: null,
          module: this.mod,
          ...(this._nodes !== null ? { nodes: this._nodes } : {}),
        };
      const c = this.contracts;
      return {
        diagnostics: [],
        warnings: this.warnings,
        contracts: this.recorded ? c : null,
        module: this.mod,
        ...(this._nodes !== null ? { nodes: this._nodes } : {}),
      };
    } finally {
      if (this._localFactsCache !== null && this._localFactsCache !== undefined) {
        this._localFactsCache.flush();
        this._localFactsCache = null;
      }
    }
  }

  record(field: keyof IrContracts, values: readonly string[]): void {
    const list = [...new Set(values)].sort();
    if (list.length === 0) return;
    this.contracts[field] = list;
    this.recorded = true;
  }

  /** The parameters of kept exports that are arrays of typed arrays, and that
   * no write reaches through any reference: not the array, not an element,
   * not a buffer or a view over one. A binding may lend such a parameter as a
   * shared slice of slices (a host never hands a shared slice to code that
   * writes it); `readonly` in the type says nothing about the elements.
   * Inferred, never annotated: a parameter some
   * write or unchecked escape reaches is recorded nowhere and reports
   * nothing. */
  private checkImmutableParams(): void {
    const proven: string[] = [];
    for (const name of this.mod.exportedFunctions ?? []) {
      const fn = this.functions.get(name);
      if (fn === undefined) continue;
      fn.params.forEach((param, index) => {
        if (!isColumnList(param.type)) return;
        const pass = new ImmutableContracts(this, `l:${fn.name}\0${param.localId}`);
        pass.run();
        if (pass.reachesNoWrite()) proven.push(`${fn.name}\0${index}`);
      });
    }
    this.record("immutableParams", proven);
  }
  /* ── ProgramLifetime ── */

  /** `class C implements ProgramLifetime`: a memory-only promise, so no
   * program behavior depends on it except that instances are never freed.
   * Checked: the class is the root of its hierarchy (every subclass, and so
   * every value of any static type in the hierarchy, is then program-
   * lifetime, which is what lets the backend elide reference counting on
   * those static types); and the build is an executable (library hosts own
   * the lifetimes of the objects they receive). Publication to other
   * threads needs no check: an instance carries a reference count of its
   * own until publication marks it like any other object it reaches
   * (classes.ts programLifetimeRc). Static code has no WeakRef, and a
   * FinalizationRegistry never runs its cleanup callbacks; weak collections
   * stay correct because an entry keyed by an object that is never freed is
   * never observable as removed. */
  private checkProgramLifetime(): void {
    if (this.notes.classes.size === 0) return;
    const roots: string[] = [];
    for (const [key, note] of this.notes.classes)
      for (const cls of this.classesAt(key)) {
        if (cls.base !== undefined) {
          const base = this.classes.get(cls.base);
          const baseName = base?.jsName ?? cls.base.replace(/^%(m\d+\.)?/, "");
          this.report(
            "SC7008",
            note.loc,
            `'${note.name}' is declared ProgramLifetime but extends '${baseName}'`,
            base === undefined || base.runtime === true
              ? "ProgramLifetime applies to classes the program owns end to end; built-in bases (errors, emitters, streams) keep runtime state that is released with the object"
              : `declare ProgramLifetime on the root class '${baseName}' instead; it applies to every subclass`,
          );
          continue;
        }
        if (this.mod.lib !== undefined) {
          this.report(
            "SC7008",
            note.loc,
            `'${note.name}' is declared ProgramLifetime in a library build`,
            "a library's host decides when the objects it receives are released; ProgramLifetime is checked in executables only",
          );
          continue;
        }
        roots.push(cls.name);
      }
    if (roots.length === 0) return;
    this.record("programLifetime", roots);
  }

  /* ── InlineArray ── */

  /** `readonly f: InlineArray<C>` (experimental, ir/inline-arrays.ts): the
   * field's elements may live in the instance itself, which only a field
   * written once from a constructor argument and never again can have.
   * Checked: the class and C are ProgramLifetime classes, the constructor of
   * the declaring class writes the field once from one of its parameters,
   * every subclass constructor passes it one of its own through super(...),
   * nothing else writes the field, no read of it is compared by identity
   * (two reads need not give the same array), and no instance of the
   * hierarchy is constructed through a class value. A field whose instances
   * become dynamic values that generic code may read it through keeps an
   * ordinary array, with a warning (SC6105). */
  private checkInlineArrays(): void {
    if (this.notes.inlineArrays.size === 0) return;
    const roots = new Set(this.contracts.programLifetime ?? []);
    const lifetime = (className: string): boolean => {
      let cls = this.classes.get(className);
      while (cls?.base !== undefined) cls = this.classes.get(cls.base);
      return cls !== undefined && roots.has(cls.name);
    };
    const entries: string[] = [];
    const notes = new Map<string, ContractNote>();
    for (const [key, note] of this.notes.inlineArrays) {
      const at = key.lastIndexOf("\0");
      const field = key.slice(at + 1);
      for (const cls of this.classesAt(key.slice(0, at))) {
        if (!lifetime(cls.name)) {
          this.report(
            "SC7009",
            note.loc,
            `'${note.name}' is an InlineArray field of a class that is not ProgramLifetime`,
            "declare the root class of the hierarchy `implements ProgramLifetime`: inline elements live in the instance, which is never freed",
          );
          continue;
        }
        const entry = `${cls.name}\0${field}`;
        entries.push(entry);
        notes.set(entry, note);
      }
    }
    if (entries.length === 0) return;
    const plan = planInlineArrays(
      { ...this.mod, contracts: { ...this.mod.contracts, inlineArrays: entries } },
      lifetime,
    );
    for (const r of plan.rejected) {
      const note = notes.get(`${r.declaringClass}\0${r.field}`)!;
      const at = r.loc === undefined ? "" : ` (at ${this.where(r.loc)})`;
      // A dynamic view reads the field as Node.js does when the elements
      // stay in an ordinary array.
      if (r.ordinary) {
        this.warnings.push({
          code: "SC6105",
          loc: note.loc,
          message: `'${note.name}' keeps its elements in an ordinary array: ${r.reason}${at}`,
          hint: "read the field in typed code only, and keep the class's instances out of dynamic code that reads it, to keep the elements in the instance",
        });
        continue;
      }
      this.report(
        "SC7009",
        note.loc,
        `'${note.name}' cannot keep its InlineArray contract: ${r.reason}${at}`,
        "write the field once in the constructor from one of its parameters (subclasses pass theirs through super(...)), never again, and keep the class's instances out of class values",
      );
    }
    // Where the arrays come from and who writes them (ir/inline-array-sources.ts).
    for (const issue of checkInlineArraySources(this.mod, plan)) {
      const note = notes.get(`${issue.declaringClass}\0${issue.field}`)!;
      const from = issue.origin === undefined ? "" : ` (from ${this.where(issue.origin)})`;
      this.report(
        "SC7009",
        issue.loc,
        `'${note.name}' (InlineArray): ${issue.reason}${from}`,
        "an InlineArray field holds its array for good: build a new array for each constructor call, and never write to an array a field holds",
      );
    }
    const kept = new Set<string>();
    for (const cls of plan.classes.values()) kept.add(`${cls.declaringClass}\0${cls.field}`);
    this.record("inlineArrays", [...kept]);
  }

  /* ── SingleOwner ── */

  /** `class C implements SingleOwner` (experimental, backend/tree-classes.ts):
   * instances carry no reference count, and releasing the owner frees the
   * nodes it holds. The proof runs in the backend, which sees every use
   * (tree-classes.ts); this records the marked classes and reports the builds
   * in which the proof does not run: a library's host owns the lifetimes of
   * the objects it receives, so the class keeps its count there. */
  private checkSingleOwner(): void {
    if (this.notes.singleOwner.size === 0) return;
    const marked: string[] = [];
    for (const [key, note] of this.notes.singleOwner)
      for (const cls of this.classesAt(key)) {
        if (this.mod.lib !== undefined) {
          this.report(
            "SC7010",
            note.loc,
            `'${note.name}' is declared SingleOwner in a library build`,
            "a library's host owns the lifetimes of the objects it receives; SingleOwner is checked in executables only",
          );
          continue;
        }
        marked.push(cls.name);
      }
    this.record("singleOwner", marked);
  }

  /* ── Acyclic ── */

  private checkAcyclic(): void {
    if (this.notes.acyclic.length === 0) return;
    const stores = this.getDynamicStores();
    const traced = computeTraced(
      this.mod,
      stores,
      computeCycleMutability(this.mod, hierarchyUnitOfClass(this.mod), stores, this.nodes),
    );
    const proven: string[] = [];
    // Object types are structural in the IR: name a record by the
    // interface or alias that declared it Acyclic.
    for (const { note, unit } of this.notes.acyclic)
      if (unit != null && unit.startsWith("record:")) this.unitNames.set(unit, note.name);
    for (const { note, classKey, unit } of this.notes.acyclic) {
      // A class may lower to several IR classes (generic instantiations);
      // an unused type has no unit and no values, so it holds trivially.
      const units =
        classKey !== undefined
          ? this.classesAt(classKey).map((cls) => `object:${cls.name}`)
          : unit != null
            ? [unit]
            : [];
      for (const key of units) {
        const isTraced = key.startsWith("union:")
          ? traced.unions.has(key.slice("union:".length))
          : traced.shapes.has(key);
        if (!isTraced) {
          proven.push(key);
          continue;
        }
        const why = explainCycle(this.mod, key);
        this.report(
          "SC7007",
          note.loc,
          `'${note.name}' is declared Acyclic but can lie on a reference cycle: ${why ? this.cycleText(key, why) : "the cycle analysis traces it"}`,
          why ? this.cycleHint(why) : "remove Acyclic",
        );
        break;
      }
    }
    this.record("acyclic", proven);
  }

  private readonly unitNames = new Map<string, string>();

  /** A unit key's spelling: a class name, a record's declared name or
   * `{ a, b }`, the arms of a union. */
  unitText(key: string): string {
    const named = this.unitNames.get(key);
    if (named !== undefined) return named;
    const colon = key.indexOf(":");
    const kind = key.slice(0, colon),
      id = key.slice(colon + 1);
    if (kind === "object" || kind === "subtree")
      return this.typeText({ kind: "object", className: id });
    if (kind === "union") return this.typeText({ kind: "union", unionId: id });
    const record = this.mod.records?.find((r) => r.id === id);
    return record ? `{ ${record.fields.map((f) => f.name).join(", ")} }` : "an object";
  }

  private fieldText(field: string): string {
    if (field === "%dynProperties") return "(dynamic properties)";
    if (field === "<listeners>") return "(event listeners)";
    if (field === "<class>") return "(class object)";
    if (field === "<overflow>") return "[key]";
    return field;
  }

  /** The path as `A.f → B.g → A`, folding union and subclass hops into the
   * field that reaches them. */
  private stepsText(steps: readonly CycleStep[], end: string): string {
    const parts: string[] = [];
    // A slot of class type C holding a subclass D reads `D (as a C)`.
    let asBase: string | null = null;
    const unit = (key: string): string => {
      const text = this.unitText(key);
      const suffix = asBase !== null && asBase !== text ? ` (as a ${asBase})` : "";
      asBase = null;
      return `${text}${suffix}`;
    };
    for (const step of steps) {
      if (step.label.kind === "subclass") {
        asBase ??= this.unitText(step.from);
        continue;
      }
      if (step.label.kind === "field")
        parts.push(`${unit(step.from)}.${this.fieldText(step.label.field)}`);
    }
    parts.push(unit(end));
    return parts.join(" → ");
  }

  private cycleText(key: string, why: CycleExplanation): string {
    switch (why.kind) {
      case "hierarchy":
        return `its subclass '${this.unitText(why.member)}' shares its object layout, and ${this.cycleText(why.member, why.because)}`;
      case "intrinsic": {
        const holds =
          why.holds === "func"
            ? "a function"
            : why.holds === "dyn"
              ? "a dynamic value"
              : why.holds === "caught"
                ? "a caught exception"
                : why.holds === "promise"
                  ? "a promise"
                  : why.holds === "weakKey"
                    ? "the value of a WeakMap or WeakSet entry it is the key of"
                    : "a class object";
        const field =
          why.field === "%dynProperties"
            ? `${this.unitText(why.owner)} instances reach dynamic code, whose properties`
            : why.field === ""
              ? this.unitText(why.owner)
              : `${this.unitText(why.owner)}.${this.fieldText(why.field)}`;
        const path = why.steps.length > 0 ? `${this.stepsText(why.steps, why.owner)}, and ` : "";
        return `${path}${field} can hold ${holds}, which can reference any object, including a ${this.unitText(key)}`;
      }
      case "cycle": {
        const mutable = why.steps.find(
          (s): s is CycleStep & { label: CycleEdgeLabel & { kind: "field" } } =>
            s.label.kind === "field" && (s.label.mutable || s.label.via !== undefined),
        );
        let reason = "";
        if (mutable) {
          const where = `${this.unitText(mutable.from)}.${this.fieldText(mutable.label.field)}`;
          if (mutable.label.via !== undefined)
            reason = ` (${where} is ${mutable.label.via === "array" ? "an array" : `a ${mutable.label.via === "map" ? "Map" : "Set"}`}, whose contents can change)`;
          else {
            const write = this.writeOutsideConstructor(mutable.from, mutable.label.field);
            reason = ` (${where} can be assigned after construction${write !== null ? `, as at ${this.where(write)}` : ""})`;
          }
        }
        return `${this.stepsText(why.steps, key)}${reason}`;
      }
    }
  }

  private cycleHint(why: CycleExplanation): string {
    const inner = why.kind === "hierarchy" ? why.because : why;
    if (inner.kind === "intrinsic" && inner.holds === "weakKey")
      return "the value of a weak entry can hold the entry's own key; key the collection by another object, or remove Acyclic";
    if (inner.kind === "intrinsic")
      return "a function, dynamic or promise field can capture the object itself; store plain data instead, or remove Acyclic";
    if (
      inner.kind === "cycle" &&
      !inner.steps.some(
        (s) => s.label.kind === "field" && s.label.mutable && s.label.via === undefined,
      )
    )
      return "an array, Map or Set can come to hold an object that refers back; make the element type unable to reach this type, or remove Acyclic";
    return "assign the reference only in the constructor (before `this` escapes), so a new object can only point to older ones, or remove Acyclic";
  }

  /** The first store into the field outside its own class's constructors. */
  private writeOutsideConstructor(unit: string, field: string): SrcLoc | null {
    const colon = unit.indexOf(":");
    const kind = unit.slice(0, colon),
      id = unit.slice(colon + 1);
    let found: SrcLoc | null = null;
    for (const fn of this.mod.functions) {
      if (found !== null) break;
      const ctor = /^%(.*)\.constructor$/.exec(fn.name)?.[1];
      const self = ctor !== undefined ? fn.params[0]?.localId : undefined;
      walk(fn.body, {
        stmt: (s) => {
          if (found !== null) return;
          if (kind === "record" && s.kind === "recordSet" && s.shapeId === id && s.field === field)
            found = s.loc;
          else if (
            kind !== "record" &&
            s.kind === "fieldSet" &&
            s.field === field &&
            this.sameHierarchy(s.className, id) &&
            !(self !== undefined && s.obj.kind === "varRef" && s.obj.localId === self)
          )
            found = s.loc;
        },
      });
    }
    return found;
  }

  private sameHierarchy(a: string, b: string): boolean {
    const root = (name: string): string => {
      let cur = name;
      for (let cls = this.classes.get(cur); cls?.base !== undefined; cls = this.classes.get(cur))
        cur = cls.base;
      return cur;
    };
    return root(a) === root(b);
  }

  /* ── NoThrow ── */

  private checkNoThrow(): void {
    const targets: { fn: IrFunction; note: ContractNote }[] = [];
    for (const [key, list] of this.notes.functions)
      for (const note of list)
        if (note.marker === "NoThrow")
          for (const fn of this.fnByLoc.get(key) ?? []) targets.push({ fn, note });
    if (targets.length === 0) return;
    // Target-independent: the native stack guard (Linux, macOS) counts, so a
    // contract holds on every platform. Every function on a call cycle counts
    // as checking it, a superset of the functions the backend picks, so the
    // answer does not depend on that choice.
    const baseModForMayThrow = this.recorded
      ? {
          ...this.mod,
          contracts: { ...this.mod.contracts, ...this.contracts },
        }
      : this.mod;

    // Scope to the transitive callee subgraph reachable from `targets` when
    // no indirect/unknown call survives direct-callback specialization. Any
    // surviving indirect call can reach closures or dynamic function adapters
    // anywhere in the module, so fall back conservatively to the full module.
    const subclasses = new Map<string, string[]>();
    for (const cls of this.classes.values()) if (cls.base) push(subclasses, cls.base, cls.name);
    const reachable = new Set<string>();
    const queue: IrFunction[] = [];
    const enqueueName = (name: string): void => {
      if (reachable.has(name)) return;
      const fn = this.functions.get(name);
      if (fn === undefined) return;
      reachable.add(name);
      queue.push(fn);
    };
    for (const { fn } of targets) enqueueName(fn.name);
    const hasCallbackFfi = (this.mod.ffiImports ?? []).some((entry) =>
      entry.params.some(isFfiCallbackParam),
    );
    let sawDynamic = false;
    const callScan = this.nodes.scan(NO_THROW_CALL_KINDS);
    for (let head = 0; head < queue.length && !sawDynamic; head++) {
      const fn = queue[head]!;
      eachExprOfKinds(fn, callScan, (node) => {
        if (sawDynamic) return false;
        switch (node.kind) {
          case "call":
            enqueueName(node.callee);
            break;
          case "new":
            enqueueName(`%${node.className}.constructor`);
            break;
          case "virtualCall":
            for (const impl of this.dispatchTargets(node.className, node.method)) enqueueName(impl);
            if (node.targets !== undefined)
              for (const cls of node.targets) enqueueName(`%${cls}.${node.method}`);
            break;
          case "closure":
            enqueueName(node.fnName);
            break;
          case "newValue": {
            const cls =
              node.callee.type.kind === "classval" ? node.callee.type.className : undefined;
            if (cls === undefined) {
              sawDynamic = true;
              return false;
            }
            const stack = [cls];
            while (stack.length > 0) {
              const cur = stack.pop()!;
              enqueueName(`%${cur}.constructor`);
              for (const sub of subclasses.get(cur) ?? []) stack.push(sub);
            }
            break;
          }
          case "classRef": {
            const stack = [node.className];
            while (stack.length > 0) {
              const cur = stack.pop()!;
              enqueueName(`%${cur}.constructor`);
              for (const sub of subclasses.get(cur) ?? []) stack.push(sub);
            }
            break;
          }
          case "ffiCall":
            if (hasCallbackFfi) {
              sawDynamic = true;
              return false;
            }
            break;
        }
        return true;
      });
    }

    let modForMayThrow: IrModule | null = null;
    let mayThrowNodes: IrNodeIndex | null = null;
    let scoped = false;
    if (!sawDynamic && reachable.size < this.mod.functions.length) {
      const scopedBase: IrModule = {
        ...baseModForMayThrow,
        functions: this.mod.functions.filter((fn) => reachable.has(fn.name)),
      };
      const scopedBaseNodes = new IrNodeIndex(scopedBase, this.nodes);
      const scopedCallValScan = scopedBaseNodes.scan(CALL_VALUE_KINDS);
      const scopedHasCallValue = scopedBase.functions.some(
        (fn) => !scopedBaseNodes.lacksKinds(fn, scopedCallValScan),
      );
      const specialized = scopedHasCallValue
        ? specializeDirectCallbacks(scopedBase, undefined, scopedBaseNodes)
        : scopedBase;
      const specializedNodes =
        specialized === scopedBase
          ? scopedBaseNodes
          : new IrNodeIndex(specialized, scopedBaseNodes);
      const hasIndirect =
        scopedHasCallValue &&
        (() => {
          const callValScan = specializedNodes.scan(CALL_VALUE_KINDS);
          return specialized.functions.some((fn) => !specializedNodes.lacksKinds(fn, callValScan));
        })();
      if (!hasIndirect) {
        modForMayThrow = specialized;
        mayThrowNodes = specializedNodes;
        scoped = true;
      }
    }
    if (modForMayThrow === null || mayThrowNodes === null) {
      const baseNodes =
        baseModForMayThrow === this.mod
          ? this.nodes
          : new IrNodeIndex(baseModForMayThrow, this.nodes);
      const baseCallValScan = baseNodes.scan(CALL_VALUE_KINDS);
      const baseHasCallValue = baseModForMayThrow.functions.some(
        (fn) => !baseNodes.lacksKinds(fn, baseCallValScan),
      );
      modForMayThrow = baseHasCallValue
        ? specializeDirectCallbacks(baseModForMayThrow, undefined, baseNodes)
        : baseModForMayThrow;
      mayThrowNodes =
        modForMayThrow === baseModForMayThrow
          ? baseNodes
          : new IrNodeIndex(modForMayThrow, baseNodes);
    }
    let published: ReturnType<typeof computePublishedTypes> | undefined;
    if (scoped) {
      let needsPublished =
        baseModForMayThrow.workers === true ||
        (baseModForMayThrow.freezableArrays?.length ?? 0) > 0;
      if (!needsPublished) {
        const intrinsicScan = this.nodes.scan(INTRINSIC_KINDS);
        for (let i = 0; i < baseModForMayThrow.functions.length; i++) {
          if (
            this.nodes.hasMatchingExpr(
              baseModForMayThrow.functions[i]!,
              intrinsicScan,
              (e) =>
                e.kind === "intrinsic" &&
                (e.name === "threads.publish" || e.name === "itable.value"),
            )
          ) {
            needsPublished = true;
            break;
          }
        }
      }
      published = needsPublished ? computePublishedTypes(baseModForMayThrow, this.nodes) : null;
    }
    const localFactsCache = this.getLocalFactsCache();
    const mayThrowBaseOpts = {
      stackChecks: "everyCycleMember" as const,
      nodes: mayThrowNodes,
      ...(scoped
        ? {
            published: published ?? null,
            constantGlobals: () => constantGlobalRanges(this.mod, this.nodes),
            bytesHeaderMutators: () =>
              findBytesHeaderMutators(this.mod, this.nodes, localFactsCache),
          }
        : {}),
      ...(this.factsIndex !== null ? { facts: this.factsIndex } : {}),
      ...(this.requireProofs ? { requireProofs: true } : {}),
      ...(localFactsCache !== undefined ? { localFactsCache } : {}),
    };
    let mt = computeMayThrow(modForMayThrow, {
      ...mayThrowBaseOpts,
      ...(this.emitCacheDir !== undefined && this.emitCacheDir !== ""
        ? { emitCacheDir: this.emitCacheDir }
        : {}),
    });
    const versionsByBase = new Map<string, string[]>();
    for (const candidate of modForMayThrow.functions) {
      const base = stripCloneSuffix(candidate.name);
      const list = versionsByBase.get(base);
      if (list) list.push(candidate.name);
      else versionsByBase.set(base, [candidate.name]);
    }
    // Only request detailed `explain` traces when a NoThrow contract actually
    // fails, so passing builds get 100% `may-throw-v2.bin` cache reuse.
    const anyViolation = targets.some(({ fn }) => {
      if (fn.async === true || fn.generator !== undefined) return false;
      const versions = versionsByBase.get(fn.name) ?? [fn.name];
      return versions.some((name) => mt.fns.has(name));
    });
    if (anyViolation) {
      mt = computeMayThrow(modForMayThrow, {
        ...mayThrowBaseOpts,
        explain: true,
      });
    }
    const proven: string[] = [];
    for (const { fn, note } of targets) {
      if (fn.async === true || fn.generator !== undefined) {
        this.report(
          "SC7001",
          note.loc,
          `'${note.name}' is declared NoThrow, but async functions and generators report errors through promises and resumption, which the contract does not cover`,
          "remove NoThrow from async functions and generators",
        );
        continue;
      }
      const versions = versionsByBase.get(fn.name) ?? [fn.name];
      const throwingName = versions.find((name) => mt.fns.has(name));
      if (throwingName === undefined) {
        proven.push(fn.name);
        continue;
      }
      const steps: string[] = [];
      // The function's own stack guard throws on entry, outside any handler.
      const ownStackGuard = mt.stackChecks?.has(throwingName) === true;
      const seen = new Set<string>();
      let current: string | undefined = throwingName;
      while (current !== undefined && !seen.has(current) && steps.length < 8) {
        seen.add(current);
        const reason: MayThrowReason | undefined = mt.why?.get(current);
        if (reason === undefined) break;
        if (reason.kind === "seed") {
          steps.push(`${reason.what} at ${this.where(reason.loc)}${this.widenedParams(current)}`);
          current = undefined;
        } else if (reason.kind === "call") {
          steps.push(`calls '${this.displayName(reason.callee)}' at ${this.where(reason.loc)}`);
          current = reason.callee;
        } else {
          steps.push(
            reason.target === ""
              ? `calls a function value at ${this.where(reason.loc)} (dynamic callbacks may throw)`
              : `calls a function value at ${this.where(reason.loc)}, and the function value '${this.displayName(reason.target)}' may throw`,
          );
          current = reason.target === "" ? undefined : reason.target;
        }
      }
      this.report(
        "SC7001",
        note.loc,
        `'${note.name}' is declared NoThrow but may throw: ${steps.join(" → ")}`,
        ownStackGuard
          ? "remove the recursion or remove NoThrow; a recursive function's stack guard throws on entry, outside any try/catch"
          : (this.mod.workerThreads ?? this.mod.workers === true) === true
            ? "remove the throwing operation from the path (or the recursion), or remove NoThrow; in worker programs try/catch does not discharge the contract, since a termination request unwinds through catch"
            : "remove the throwing operation from the path (or the recursion), catch it with try/catch, or remove NoThrow",
      );
    }
    this.record("noThrow", proven);
  }

  /* ── CheckFree ── */

  /** The files the build carries text for, as SourceLocations.files names
   * them: every source, and every file read only in a rewritten form. */
  private sourceFiles(): string[] {
    const files: string[] = [];
    this.sources.forEach((_, file) => files.push(file));
    for (const source of this.mod.writtenSources ?? [])
      if (!this.sources.has(source.file)) files.push(source.file);
    return files;
  }
  private checkCheckFree(): void {
    // Fail closed when the provider refuses a compiled file: its facts were
    // proven on other text, so none of them hold here.
    const refused = this.factsIndex?.refusals(this.sourceFiles()) ?? [];
    if (refused.length > 0) {
      for (const { file, reason } of refused) {
        this.report(
          "SC7005",
          { file, start: 0, end: 0 },
          `the proven facts for '${baseName(file)}' are refused: ${reason}`,
          "prove the current source again and pass the new facts",
        );
      }
      return;
    }

    let bytesHeaderMutators: ReadonlySet<string> | null = null;
    const isBytesHeaderMutator = (fnName: string): boolean => {
      if (bytesHeaderMutators === null)
        bytesHeaderMutators = findBytesHeaderMutators(
          this.mod,
          this.nodes,
          this.getLocalFactsCache(),
        );
      return bytesHeaderMutators.has(fnName);
    };
    const names = new Set<string>();
    for (const [key, list] of this.notes.functions) {
      for (const note of list) {
        if (note.marker !== "CheckFree") continue;
        for (const fn of this.fnByLoc.get(key) ?? []) {
          if (
            !this.requireProofs &&
            (this.mod.bytesHeadersMutable === true || isBytesHeaderMutator(fn.name))
          ) {
            this.report(
              "SC7005",
              note.loc,
              `CheckFree on '${note.name}' is not allowed when typed-array view headers can mutate or detach during execution`,
              "remove CheckFree or avoid mutating/detaching typed-array views",
            );
            continue;
          }
          if (this.requireProofs || this.factsIndex !== null) {
            const fnFacts = this.factsIndex?.functionFor(fn) ?? null;
            if (fnFacts === null || !fnFacts.checkFree || !spendable(fnFacts)) {
              this.report(
                "SC7005",
                note.loc,
                fnFacts?.checkFree === true
                  ? `CheckFree on '${note.name}' rests on entry obligations its callers do not all establish`
                  : `CheckFree on '${note.name}' requires a proven CheckFree fact`,
                "pass proven facts for this function (--facts <module>) or remove CheckFree",
              );
              continue;
            }
          }
          names.add(fn.name);
        }
      }
    }
    // Also honor functions the facts prove CheckFree directly.
    if (this.factsIndex !== null) {
      for (const fn of this.mod.functions) {
        if (fn.async === true || fn.generator !== undefined) continue;
        if (
          !this.requireProofs &&
          (this.mod.bytesHeadersMutable === true || isBytesHeaderMutator(fn.name))
        ) {
          continue;
        }
        const fnFacts = this.factsIndex.functionFor(fn);
        if (fnFacts !== null && fnFacts.checkFree && spendable(fnFacts)) {
          names.add(fn.name);
        }
      }
    }
    if (names.size > 0) this.record("checkFree", [...names]);
  }

  /* ── step-local allocations ── */

  /** Refuses each step-local fact the IR contradicts (step-local.ts). A
   * refused file is reported by checkCheckFree and proves nothing. */
  private checkStepLocal(): void {
    const index = this.factsIndex;
    if (index === null || index.refusals(this.sourceFiles()).length > 0) return;
    for (const fn of this.mod.functions) {
      const fnFacts = index.functionFor(fn);
      if (fnFacts === null) continue;
      for (const { site, reason } of stepLocalRefusals(fn, index.attestedStepLocal(fn, fnFacts)))
        this.report(
          "SC7005",
          site.loc,
          `the proven facts make '${this.text(site.loc)}' step-local, but ${reason}`,
          "prove the current source again; a step-local value is read and passed down, never kept past its step",
        );
    }
  }
}

/** The explicit int32 form of a written expression: `x++` and compound
 * assignments become an assignment of the `| 0` result. */
function int32Rewrite(text: string): string {
  const step = /^(.+?)\s*(\+\+|--)$/.exec(text) ?? /^(\+\+|--)\s*(.+)$/.exec(text);
  if (step) {
    const target = step[1] === "++" || step[1] === "--" ? step[2]! : step[1]!;
    const op = (step[1] === "++" || step[1] === "--" ? step[1] : step[2]!)[0]!;
    return `${target} = (${target} ${op} 1) | 0`;
  }
  const compound = /^([^=]+?)\s*(\*\*|>>>|<<|>>|[-+*/%&|^])=\s*(.+)$/.exec(text);
  if (compound) return `${compound[1]} = (${compound[1]} ${compound[2]} ${compound[3]}) | 0`;
  const assignment = /^([^=]+?)\s*=\s*([^=].*)$/.exec(text);
  if (assignment) return `${assignment[1]} = ${orZero(assignment[2]!)}`;
  return orZero(text);
}

/** `text | 0`, parenthesized unless `text` binds tighter than `|` for sure
 * (a name, member chain, literal or call without nested parentheses). */
function orZero(text: string): string {
  return /^[\w$.]+(\([^()]*\))?$/.test(text) ? `${text} | 0` : `(${text}) | 0`;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** The hidden ABI slot of the defaulted parameter whose body local is `bodyLocal`, or null when `bodyLocal` is not
 * the body copy of one. The lowerer marks the slot (`IrParam.defaultOf`) where it builds the prologue
 * `const x = slot is undefined ? e : narrow(slot)` (lowerer.declareParams); a program's own optional parameter and
 * a ternary it writes the same way are never marked, so they are not taken for it. The prologue is read for `e`. */
function defaultedSlot(fn: IrFunction, bodyLocal: string): string | null {
  const slot = fn.params.find((p) => p.defaultOf === bodyLocal);
  if (slot === undefined) return null;
  for (const s of fn.body) {
    if (s.kind !== "varDecl" || s.localId !== bodyLocal) continue;
    const init = s.init;
    if (init?.kind !== "ternary" || init.cond.kind !== "unionIsTag" || init.cond.negated)
      return null;
    const read = init.else_.kind === "unionNarrow" ? init.else_.value : null;
    const test = init.cond.value;
    return read?.kind === "varRef" &&
      test.kind === "varRef" &&
      read.localId === slot.localId &&
      test.localId === slot.localId
      ? slot.localId
      : null;
  }
  return null;
}

/* ─────────────────────────────── Int32 ─────────────────────────────── */

const EMPTY_PARAM_RANGES: ReadonlyMap<string, IntegerRange> = new Map();

class Int32Contracts {
  private readonly slots: Int32Slots;
  /** Field families, with the note that declared them. */
  private readonly fields = new Map<string, ContractNote>();
  private readonly params = new Map<string, ContractNote>(); // fn\0localId
  /** Pre-indexed Int32 parameter ranges per function to avoid O(F*P) scans in int32Facts. */
  private readonly paramsByFn = new Map<string, Map<string, IntegerRange>>();
  /** Callees that have at least one Int32 or defaulted Int32 parameter. */
  private readonly paramCallees = new Set<string>();
  private readonly returns = new Map<string, ContractNote>(); // fn
  private readonly locals = new Map<string, ContractNote>(); // fn\0localId or \0globalId
  /** Functions that own at least one Int32 local slot. */
  private readonly localsByFn = new Set<string>();
  private hasGlobalLocals = false;
  /** `%dyn.class.protocol.<n>` helpers proven closed-world for an Int32
   * interface method contract: every reachable receiver class dispatches to
   * a verified Int32 method arm, so the fallback return is unreachable. */
  private readonly verifiedProtocolDispatches = new Set<string>();
  /** The hidden ABI slot (`number | undefined`) of each defaulted parameter `x: Int32 = e`, with the note of `x`:
   * the body local `x` reads the slot only when an argument was passed, so every argument must be an int32
   * (or the undefined that selects the default), which the call sites are checked for. */
  private readonly defaulted = new Map<string, ContractNote>(); // fn\0slotLocalId

  private recordParam(fnName: string, localId: string, note: ContractNote): void {
    this.params.set(`${fnName}\0${localId}`, note);
    this.paramCallees.add(fnName);
    let map = this.paramsByFn.get(fnName);
    if (!map) {
      map = new Map();
      this.paramsByFn.set(fnName, map);
    }
    map.set(localId, INT32_RANGE);
  }

  private recordLocalKey(key: string, note: ContractNote): void {
    this.locals.set(key, note);
    const cut = key.indexOf("\0");
    if (cut === 0) this.hasGlobalLocals = true;
    else if (cut > 0) this.localsByFn.add(key.slice(0, cut));
  }

  private exposedCache: DynamicallyExposedClasses | null = null;
  private get exposed(): DynamicallyExposedClasses {
    return (this.exposedCache ??= this.getExposed());
  }

  constructor(
    private readonly c: ContractChecker,
    private readonly elements: Int32ElementContracts,
    private readonly getExposed: () => DynamicallyExposedClasses,
  ) {
    this.slots = new Int32Slots(c.classes);
  }

  run(): void {
    if (!this.bind()) return;
    const scalars = this.fields.size + this.params.size + this.returns.size + this.locals.size;
    if (scalars === 0 && !this.elements.active) return;
    this.structural();
    this.writes();
    this.c.record("int32Fields", [...this.fields.keys()]);
    this.c.record("int32Params", [...this.params.keys()]);
    this.c.record("int32Returns", [...this.returns.keys()]);
    this.c.record("int32Locals", [...this.locals.keys()]);
    this.c.record("int32Elements", [...this.elements.int32Slots]);
  }

  private refuse(
    note: ContractNote,
    why: string,
    hint: string,
    at?: SrcLoc,
    causes?: readonly ScrDiagnosticCause[],
  ): void {
    this.c.report(
      "SC7003",
      at ?? note.loc,
      `the Int32 contract on '${note.name}' cannot be checked: ${why}`,
      hint,
      causes,
    );
  }

  private bind(): boolean {
    const c = this.c;
    for (const [key, list] of c.notes.functions)
      for (const note of list) {
        if (note.marker !== "Int32" || note.elements === true) continue;
        for (const fn of c.functionsAt(key)) {
          if (fn.async === true || fn.generator !== undefined) {
            this.refuse(
              note,
              "async functions and generators return promises or iterators",
              "annotate the awaited value where it is stored instead",
            );
            continue;
          }
          if (fn.returnType.kind !== "f64") {
            this.refuse(
              note,
              "the result is not a plain number",
              "write Int32 only on a number result",
            );
            continue;
          }
          this.returns.set(fn.name, note);
        }
      }
    for (const [key, note] of c.notes.bindings) {
      if (note.marker !== "Int32" || note.elements === true) continue;
      for (const b of c.bindingsOf(key)) {
        const type = b.fn
          ? b.fn.locals.find((l) => l.id === b.id)?.type
          : c.mod.globals?.find((g) => g.id === b.id)?.type;
        if (type?.kind !== "f64") {
          this.refuse(
            note,
            "the binding is not a plain number (optional and union types are not int32 slots)",
            "declare it as a required Int32",
          );
          continue;
        }
        if (b.fn === null) {
          this.recordLocalKey(`\0${b.id}`, note);
          continue;
        }
        this.recordLocalKey(`${b.fn.name}\0${b.id}`, note);
        if (b.fn.params.some((p) => p.localId === b.id)) this.recordParam(b.fn.name, b.id, note);
        const slot = defaultedSlot(b.fn, b.id);
        if (slot !== null) {
          this.defaulted.set(`${b.fn.name}\0${slot}`, note);
          this.paramCallees.add(b.fn.name);
        }
      }
    }
    for (const [key, note] of c.notes.fields) {
      if (note.marker !== "Int32" || note.elements === true) continue;
      const cut = key.lastIndexOf("\0");
      const field = key.slice(cut + 1);
      for (const cls of c.classesAt(key.slice(0, cut))) {
        const def = cls.fields.find((f) => f.name === field);
        if (!def) {
          this.refuse(
            note,
            `the compiled class has no field '${field}'`,
            "annotate an ordinary instance field",
          );
          continue;
        }
        if (def.type.kind !== "f64") {
          this.refuse(
            note,
            "the field is not a plain number",
            "declare the field as a required Int32",
          );
          continue;
        }
        const family = this.slots.family(cls.name, field);
        if (family !== null) this.fields.set(family, note);
      }
    }
    // Captured bindings: every capture of an Int32 local shares its box.
    this.propagateCaptures();
    if (c.notes.interfaceMethods.length > 0) this.bindInterfaceMethods();
    return true;
  }

  /** Bind and verify Int32 return contracts declared on interface methods
   * (`interface I { m(...): Int32 }`). Every explicitly implementing class
   * method and every class method reachable through a closed-world protocol
   * dispatch is checked as an Int32 return; open or non-class implementers
   * are refused with SC7003. */
  private bindInterfaceMethods(): void {
    const c = this.c;
    const mod = c.mod;
    const children = new Map<string, string[]>();
    for (const cls of c.classes.values()) if (cls.base) push(children, cls.base, cls.name);
    const subtree = (name: string): string[] => {
      const out: string[] = [];
      const stack = [name];
      while (stack.length) {
        const next = stack.pop()!;
        out.push(next);
        for (const child of children.get(next) ?? []) stack.push(child);
      }
      return out;
    };
    const calls = c.getCallFacts();
    const exported = new Set(mod.exportedFunctions ?? []);
    const dynamicFields = dynamicallyStoredFamilies(
      mod,
      this.slots,
      c.getDynamicStores(),
      c.nodes,
      this.exposed,
    );
    const constructed = new Set<string>();
    const callSites = new Map<string, { caller: IrFunction; args: IrExpr[]; offset: number }[]>();
    const fieldWrites = new Map<string, { fn: IrFunction; value: IrExpr }[]>();
    const globalWrites = new Map<string, { fn: IrFunction; value: IrExpr }[]>();
    const recordFieldWrites = new Map<string, { fn: IrFunction; value: IrExpr }[]>();
    const openRecordShapes = new Set<string>();
    const arrayWrites = new Map<string, { fn: IrFunction; value: IrExpr }[]>();
    const openArrays = new Set<string>();
    const localWrites = new Map<string, { fn: IrFunction; kind: "expr"; value: IrExpr }[]>();
    const localForOf = new Map<string, { fn: IrFunction; iterable: IrExpr }[]>();
    const openLocals = new Set<string>();
    const globalsById = new Map((mod.globals ?? []).map((g) => [g.id, g]));
    const fnParamIndex = new Map<string, Map<string, number>>();
    for (const fn of mod.functions) {
      const idx = new Map<string, number>();
      fn.params.forEach((p, i) => idx.set(p.localId, i));
      fnParamIndex.set(fn.name, idx);
    }
    const bindingKey = (fn: IrFunction, id: string): string =>
      fn.locals.some((l) => l.id === id) ? `${fn.name}\0${id}` : `\0${id}`;
    const ifaceScan = c.nodes.scan(BIND_INTERFACE_METHOD_KINDS);
    for (const fn of mod.functions) {
      for (const l of fn.locals) if (l.boxed) openLocals.add(`${fn.name}\0${l.id}`);
      for (const cap of fn.captures ?? []) openLocals.add(`${fn.name}\0${cap.localId}`);
      if (c.nodes.lacksKinds(fn, ifaceScan)) continue;
      const localMap = new Map(fn.locals.map((l) => [l.id, l]));
      const keyOf = (id: string): string => (localMap.has(id) ? `${fn.name}\0${id}` : `\0${id}`);
      const markFnArrayOpen = (expr: IrExpr): void => {
        if (expr.kind === "varRef") openArrays.add(keyOf(expr.localId));
      };
      eachTypedNodeOfKinds(
        fn,
        ifaceScan,
        (e) => {
          if (e.kind === "assignExpr") {
            if (localMap.has(e.localId))
              push(localWrites, `${fn.name}\0${e.localId}`, { fn, kind: "expr", value: e.value });
            else push(globalWrites, e.localId, { fn, value: e.value });
          } else if (e.kind === "new") {
            constructed.add(e.className);
            push(callSites, `%${e.className}.constructor`, {
              caller: fn,
              args: e.args,
              offset: 1,
            });
          } else if (e.kind === "call") {
            push(callSites, e.callee, { caller: fn, args: e.args, offset: 0 });
          } else if (e.kind === "virtualCall") {
            for (const impl of c.dispatchTargets(e.className, e.method))
              push(callSites, impl, { caller: fn, args: e.args, offset: 0 });
          } else if (e.kind === "recordLit" && e.type.kind === "record") {
            for (const f of e.fields)
              push(recordFieldWrites, `${e.type.shapeId}\0${f.name}`, { fn, value: f.value });
          } else if (e.kind === "dynFrom") {
            if (e.value.type.kind === "record") openRecordShapes.add(e.value.type.shapeId);
            if (e.value.type.kind === "array") markFnArrayOpen(e.value);
          } else if (e.kind === "arrIntrinsic") {
            if (e.method === "push" || e.method === "unshift") {
              if (e.receiver.kind === "varRef") {
                const key = keyOf(e.receiver.localId);
                for (const arg of e.args) push(arrayWrites, key, { fn, value: arg });
              }
            } else if (
              e.method !== "length" &&
              e.method !== "slice" &&
              e.method !== "indexOf" &&
              e.method !== "includes"
            ) {
              markFnArrayOpen(e.receiver);
            }
          } else if (e.kind === "libCall") {
            for (const arg of e.args) if (arg.type.kind === "array") markFnArrayOpen(arg);
          }
        },
        (s) => {
          if (s.kind === "varDecl" && s.init) {
            if (localMap.has(s.localId))
              push(localWrites, `${fn.name}\0${s.localId}`, { fn, kind: "expr", value: s.init });
            else push(globalWrites, s.localId, { fn, value: s.init });
          } else if (s.kind === "assign") {
            if (localMap.has(s.localId))
              push(localWrites, `${fn.name}\0${s.localId}`, { fn, kind: "expr", value: s.value });
            else push(globalWrites, s.localId, { fn, value: s.value });
          } else if (s.kind === "forOf") {
            push(localForOf, keyOf(s.localId), { fn, iterable: s.iterable });
          } else if (s.kind === "tryCatch" && s.catchLocalId !== null) {
            openLocals.add(keyOf(s.catchLocalId));
          } else if (s.kind === "fieldSet") {
            const family = this.slots.family(s.className, s.field);
            if (family !== null) push(fieldWrites, family, { fn, value: s.value });
          } else if (s.kind === "recordSet") {
            push(recordFieldWrites, `${s.shapeId}\0${s.field}`, { fn, value: s.value });
          } else if (s.kind === "arraySet") {
            if (s.arr.kind === "varRef")
              push(arrayWrites, keyOf(s.arr.localId), { fn, value: s.value });
          }
        },
      );
    }

    const checkMethodReturn = (fnName: string, note: ContractNote): boolean => {
      const fn = c.functions.get(fnName);
      if (!fn) {
        this.refuse(
          note,
          `'${c.displayName(fnName)}' is not a compiled function`,
          "implement the interface with closed compiled classes, or remove Int32",
        );
        return false;
      }
      if (fn.async === true || fn.generator !== undefined) {
        this.refuse(
          note,
          "async functions and generators return promises or iterators",
          "annotate the awaited value where it is stored instead",
        );
        return false;
      }
      if (fn.returnType.kind !== "f64") {
        this.refuse(
          note,
          "the result is not a plain number",
          "write Int32 only on a number result",
        );
        return false;
      }
      if (!this.returns.has(fn.name)) this.returns.set(fn.name, note);
      return true;
    };

    const parseDispatchArms = (dispatchFn: IrFunction): Map<string, readonly string[] | null> => {
      const arms = new Map<string, readonly string[] | null>();
      for (const stmt of dispatchFn.body) {
        if (stmt.kind !== "if" || stmt.else_ !== null) continue;
        const cond = stmt.cond;
        if (
          cond.kind !== "libCall" ||
          cond.fn !== "dyn.typedRefKeyIs" ||
          cond.args.length !== 2 ||
          cond.args[0]!.kind !== "varRef" ||
          cond.args[0]!.localId !== "p.0" ||
          cond.args[1]!.kind !== "strLit" ||
          !cond.args[1]!.value.startsWith("object:")
        )
          continue;
        const clsName = cond.args[1]!.value.slice("object:".length);
        const retStmt = stmt.then.length === 1 ? stmt.then[0] : undefined;
        if (retStmt?.kind !== "return" || !retStmt.value) {
          arms.set(clsName, null);
          continue;
        }
        const val = retStmt.value;
        if (val.kind === "call") arms.set(clsName, [val.callee]);
        else if (val.kind === "virtualCall")
          arms.set(clsName, c.virtualTargetsOf(val.className, val.method));
        else arms.set(clsName, null);
      }
      return arms;
    };

    type ClosedResult = { closed: true; classes: Set<string> } | { closed: false; why: string };
    const resolveReceiver = (rootFn: IrFunction, rootExpr: IrExpr): ClosedResult => {
      const classes = new Set<string>();
      const visited = new Set<string>();
      const traceArray = (fn: IrFunction, arr: IrExpr): string | null => {
        if (arr.kind === "arrayLit") {
          const spreadSet = new Set(arr.spreads ?? []);
          for (let i = 0; i < arr.elems.length; i++) {
            const err = spreadSet.has(i)
              ? traceArray(fn, arr.elems[i]!)
              : traceExpr(fn, arr.elems[i]!);
            if (err !== null) return err;
          }
          return null;
        }
        if (arr.kind === "ternary") {
          return traceArray(fn, arr.then) ?? traceArray(fn, arr.else_);
        }
        if (arr.kind === "seqExpr") return traceArray(fn, arr.result);
        if (arr.kind === "varRef") {
          const key = bindingKey(fn, arr.localId);
          const visitKey = `arr:${key}`;
          if (visited.has(visitKey)) return null;
          visited.add(visitKey);
          if (openArrays.has(key) || openLocals.has(key))
            return "an array holding interface receivers may be modified by code scriptc does not see";
          for (const w of arrayWrites.get(key) ?? []) {
            const err = traceExpr(w.fn, w.value);
            if (err !== null) return err;
          }
          const isLocal = fn.locals.some((l) => l.id === arr.localId);
          if (!isLocal) {
            const g = globalsById.get(arr.localId);
            if (!g) return "an interface receiver array comes from an unknown global";
            const writes = globalWrites.get(arr.localId) ?? [];
            if (writes.length === 0)
              return "an interface receiver array global has no visible initializer";
            for (const w of writes) {
              const err = traceArray(w.fn, w.value);
              if (err !== null) return err;
            }
            return null;
          }
          const paramIdx = fnParamIndex.get(fn.name)?.get(arr.localId);
          if (paramIdx !== undefined) {
            const paramErr = traceParam(fn, paramIdx, true);
            if (paramErr !== null) return paramErr;
          }
          for (const w of localWrites.get(key) ?? []) {
            const err = traceArray(w.fn, w.value);
            if (err !== null) return err;
          }
          return null;
        }
        return "an interface receiver array comes from code whose elements scriptc does not see";
      };

      const traceParam = (fn: IrFunction, paramIdx: number, asArray: boolean): string | null => {
        if (exported.has(fn.name))
          return `'${c.displayName(fn.name)}' is exported, so callers outside the build can pass implementers scriptc does not see`;
        if (calls.valueEscaped.has(fn.name))
          return `'${c.displayName(fn.name)}' is used as a value (callback, class value or export), so its callers are not all visible`;
        if (calls.runtimeVirtual(fn.name))
          return `the runtime calls '${c.displayName(fn.name)}', so its callers are not all visible`;
        const sites = callSites.get(fn.name) ?? [];
        for (const site of sites) {
          if (paramIdx < site.offset) continue;
          const arg = site.args[paramIdx - site.offset];
          if (arg === undefined)
            return `a call to '${c.displayName(fn.name)}' passes no receiver argument`;
          const err = asArray ? traceArray(site.caller, arg) : traceExpr(site.caller, arg);
          if (err !== null) return err;
        }
        return null;
      };

      const addClassSubtree = (className: string): string | null => {
        for (const clsName of subtree(className)) {
          const def = c.classes.get(clsName);
          if (!def || def.runtime)
            return `'${clsName}' is a runtime-provided or unknown class, so its implementation cannot be checked`;
          classes.add(clsName);
        }
        return null;
      };

      const traceExpr = (fn: IrFunction, expr: IrExpr, unionFilterTag?: number): string | null => {
        if (expr.kind === "dynFrom") {
          const valType = expr.value.type;
          if (valType.kind === "object") return addClassSubtree(valType.className);
          if (valType.kind === "dyn") return traceExpr(fn, expr.value);
          // `undefined` and `null` (from constructor field zero-init or dense-array
          // hole checks) always throw TypeError on member call and never return.
          if (valType.kind === "undefinedT" || valType.kind === "nullT") return null;
          if (valType.kind === "union") {
            const def = mod.unions?.find((u) => u.id === valType.unionId);
            if (!def) return "the interface receiver comes from an unknown union";
            for (const arm of def.arms) {
              if (arm.kind === "undefinedT" || arm.kind === "nullT") continue;
              if (arm.kind !== "object")
                return "a non-class value can reach the interface receiver";
              const err = addClassSubtree(arm.className);
              if (err !== null) return err;
            }
            return null;
          }
          return "a non-class value (such as an object literal) can reach the interface receiver";
        }
        if (expr.kind === "unionNarrow") {
          return traceExpr(fn, expr.value, expr.tag);
        }
        if (expr.kind === "unionWrap") {
          if (unionFilterTag !== undefined && expr.tag !== unionFilterTag) return null;
          return traceExpr(fn, expr.value);
        }
        if (expr.kind === "ternary") {
          return (
            traceExpr(fn, expr.then, unionFilterTag) ?? traceExpr(fn, expr.else_, unionFilterTag)
          );
        }
        if (expr.kind === "seqExpr") return traceExpr(fn, expr.result, unionFilterTag);
        if (expr.kind === "varRef") {
          const key = bindingKey(fn, expr.localId);
          const visitKey = `var:${key}:${unionFilterTag ?? ""}`;
          if (visited.has(visitKey)) return null;
          visited.add(visitKey);
          if (openLocals.has(key))
            return "the interface receiver is stored in a captured or catch binding whose writes are not all visible";
          const isLocal = fn.locals.some((l) => l.id === expr.localId);
          if (!isLocal) {
            const g = globalsById.get(expr.localId);
            if (!g) return "the interface receiver comes from an unknown global";
            const writes = globalWrites.get(expr.localId) ?? [];
            if (writes.length === 0)
              return "the interface receiver global has no visible initializer";
            for (const w of writes) {
              const err = traceExpr(w.fn, w.value, unionFilterTag);
              if (err !== null) return err;
            }
            return null;
          }
          const paramIdx = fnParamIndex.get(fn.name)?.get(expr.localId);
          if (paramIdx !== undefined) {
            const paramErr = traceParam(fn, paramIdx, false);
            if (paramErr !== null) return paramErr;
          }
          for (const w of localWrites.get(key) ?? []) {
            const err = traceExpr(w.fn, w.value, unionFilterTag);
            if (err !== null) return err;
          }
          for (const fo of localForOf.get(key) ?? []) {
            const err = traceArray(fo.fn, fo.iterable);
            if (err !== null) return err;
          }
          return null;
        }
        if (expr.kind === "fieldGet") {
          const family = this.slots.family(expr.className, expr.field);
          if (family === null || dynamicFields.has(family))
            return `field '${expr.field}' may be written from dynamic code whose implementers scriptc does not see`;
          const owner = family.slice(0, family.indexOf("\0"));
          for (
            let cls = c.classes.get(owner);
            cls;
            cls = cls.base ? c.classes.get(cls.base) : undefined
          ) {
            if (
              cls.runtime ||
              cls.genericOf !== undefined ||
              (cls.base && !c.classes.has(cls.base))
            )
              return `field '${expr.field}' belongs to a generic or runtime class`;
          }
          const visitKey = `field:${family}:${unionFilterTag ?? ""}`;
          if (visited.has(visitKey)) return null;
          visited.add(visitKey);
          const writes = fieldWrites.get(family) ?? [];
          if (writes.length === 0)
            return `field '${expr.field}' has no visible class-instance store`;
          for (const w of writes) {
            const err = traceExpr(w.fn, w.value, unionFilterTag);
            if (err !== null) return err;
          }
          return null;
        }
        if (expr.kind === "recordGet") {
          if (openRecordShapes.has(expr.shapeId))
            return `record property '${expr.field}' escapes to dynamic code`;
          const key = `${expr.shapeId}\0${expr.field}`;
          const visitKey = `rec:${key}:${unionFilterTag ?? ""}`;
          if (visited.has(visitKey)) return null;
          visited.add(visitKey);
          const writes = recordFieldWrites.get(key) ?? [];
          if (writes.length === 0)
            return `record property '${expr.field}' has no visible class-instance store`;
          for (const w of writes) {
            const err = traceExpr(w.fn, w.value, unionFilterTag);
            if (err !== null) return err;
          }
          return null;
        }
        if (expr.kind === "arrayGet") return traceArray(fn, expr.arr);
        if (expr.kind === "call") {
          const callee = c.functions.get(expr.callee);
          if (!callee) return `'${c.displayName(expr.callee)}' is not a compiled function`;
          const visitKey = `ret:${callee.name}:${unionFilterTag ?? ""}`;
          if (visited.has(visitKey)) return null;
          visited.add(visitKey);
          let err: string | null = null;
          walk(callee.body, {
            stmt: (s) => {
              if (err !== null || s.kind !== "return") return;
              if (!s.value) err = `'${c.displayName(callee.name)}' can return undefined`;
              else err = traceExpr(callee, s.value, unionFilterTag);
            },
          });
          return err;
        }
        if (expr.kind === "virtualCall") {
          const targets = c.virtualTargetsOf(expr.className, expr.method);
          if (!targets || targets.length === 0)
            return `virtual call '${expr.className}.${expr.method}' cannot be resolved to closed targets`;
          for (const target of targets) {
            const callee = c.functions.get(target);
            if (!callee) return `'${c.displayName(target)}' is not a compiled function`;
            const visitKey = `ret:${callee.name}:${unionFilterTag ?? ""}`;
            if (visited.has(visitKey)) continue;
            visited.add(visitKey);
            let err: string | null = null;
            walk(callee.body, {
              stmt: (s) => {
                if (err !== null || s.kind !== "return") return;
                if (!s.value) err = `'${c.displayName(callee.name)}' can return undefined`;
                else err = traceExpr(callee, s.value, unionFilterTag);
              },
            });
            if (err !== null) return err;
          }
          return null;
        }
        return "the interface receiver can come from dynamic or external code whose implementers scriptc does not see";
      };

      const err = traceExpr(rootFn, rootExpr);
      return err === null ? { closed: true, classes } : { closed: false, why: err };
    };

    for (const im of c.notes.interfaceMethods) {
      for (const classKey of im.classKeys) {
        for (const cls of c.classesAt(classKey)) {
          const targets = c.virtualTargetsOf(cls.name, im.method);
          if (targets === null) {
            this.refuse(
              im.note,
              `'${cls.jsName ?? cls.name}.${im.method}' dispatches through a runtime-provided or unknown class`,
              "implement the interface with closed compiled classes, or remove Int32",
            );
          } else if (targets.length === 0) {
            if (cls.fields.some((f) => f.name === im.method)) {
              this.refuse(
                im.note,
                `'${cls.jsName ?? cls.name}.${im.method}' is a property rather than a method, so its return value is not checked`,
                `declare '${im.method}' as a class method, or remove Int32`,
              );
            }
          } else {
            for (const target of targets) checkMethodReturn(target, im.note);
          }
        }
      }
      if (im.hasOpenUse) {
        this.refuse(
          im.note,
          `not every implementer of '${im.note.name}' is a closed class method`,
          "implement the interface with compiled classes rather than object literals or dynamic values, or remove Int32",
        );
      }
      for (const dispatchName of im.dispatches) {
        const dispatchFn = c.functions.get(dispatchName);
        if (!dispatchFn) continue;
        if (dispatchFn.returnType.kind !== "f64") {
          this.refuse(
            im.note,
            "the result is not a plain number",
            "write Int32 only on a number result",
          );
          continue;
        }
        const armTargets = parseDispatchArms(dispatchFn);
        const sites = callSites.get(dispatchName) ?? [];
        const reachableClasses = new Set<string>();
        let dispatchOk = true;
        for (const site of sites) {
          const recv = site.args[0];
          if (!recv) {
            this.refuse(
              im.note,
              "the interface call has no receiver argument",
              "pass an instance of a compiled class implementing the interface, or remove Int32",
            );
            dispatchOk = false;
            break;
          }
          const resolved = resolveReceiver(site.caller, recv);
          if (!resolved.closed) {
            this.refuse(
              im.note,
              resolved.why,
              "pass instances of closed compiled classes implementing the interface, or remove Int32",
            );
            dispatchOk = false;
            break;
          }
          for (const clsName of resolved.classes) reachableClasses.add(clsName);
        }
        if (!dispatchOk) continue;
        if (reachableClasses.size === 0) {
          this.refuse(
            im.note,
            `no concrete class implementer is visible for '${im.note.name}'`,
            "instantiate a compiled class implementing the interface, or remove Int32",
          );
          continue;
        }
        let verifiedArms = 0;
        for (const clsName of reachableClasses) {
          const arm = armTargets.get(clsName);
          if (arm === undefined) {
            if (!constructed.has(clsName)) continue;
            this.refuse(
              im.note,
              `'${c.classes.get(clsName)?.jsName ?? clsName}.${im.method}' does not dispatch as a native class method`,
              `implement '${im.method}' as an ordinary class method matching the interface signature, or remove Int32`,
            );
            dispatchOk = false;
            break;
          }
          if (arm === null || arm.length === 0) {
            this.refuse(
              im.note,
              `'${c.classes.get(clsName)?.jsName ?? clsName}.${im.method}' dispatches through a runtime-provided or unknown class`,
              "implement the interface with closed compiled classes, or remove Int32",
            );
            dispatchOk = false;
            break;
          }
          for (const target of arm) {
            if (!checkMethodReturn(target, im.note)) dispatchOk = false;
            verifiedArms++;
          }
        }
        if (dispatchOk && verifiedArms === 0) {
          this.refuse(
            im.note,
            `no concrete class implementer is visible for '${im.note.name}'`,
            "instantiate a compiled class implementing the interface, or remove Int32",
          );
          dispatchOk = false;
        }
        if (dispatchOk) {
          this.returns.set(dispatchName, im.note);
          this.verifiedProtocolDispatches.add(dispatchName);
        }
      }
    }
  }

  private propagateCaptures(): void {
    if (this.locals.size === 0) return;
    const c = this.c;
    const pairs: [string, string][] = [];
    const scan = c.nodes.scan(CLOSURE_KINDS);
    for (const fn of c.mod.functions)
      eachExprOfKinds(fn, scan, (e) => {
        if (e.kind !== "closure") return;
        const lifted = c.functions.get(e.fnName);
        if (!lifted?.captures) return;
        e.captures.forEach((id, i) => {
          const inner = lifted.captures?.[i];
          if (!inner) return;
          pairs.push([`${fn.name}\0${id}`, `${lifted.name}\0${inner.localId}`]);
        });
      });
    if (pairs.length === 0) return;
    for (let changed = true; changed;) {
      changed = false;
      for (const [outerKey, innerKey] of pairs) {
        const outer = this.locals.get(outerKey);
        const innerNote = this.locals.get(innerKey);
        if (outer && !innerNote) {
          this.recordLocalKey(innerKey, outer);
          changed = true;
        } else if (innerNote && !outer) {
          this.recordLocalKey(outerKey, innerNote);
          changed = true;
        }
      }
    }
  }

  /** Slots whose writes the IR does not show. */
  private structural(): void {
    const c = this.c;
    const mod = c.mod;
    if (this.fields.size > 0) {
      for (const [family, note] of this.fields) {
        const owner = family.slice(0, family.indexOf("\0"));
        let generic = false;
        for (
          let cls = c.classes.get(owner);
          cls;
          cls = cls.base ? c.classes.get(cls.base) : undefined
        )
          if (
            cls.runtime === true ||
            cls.genericOf !== undefined ||
            (cls.base && !c.classes.has(cls.base))
          )
            generic = true;
        for (const cls of c.classes.values())
          if (cls.genericOf !== undefined && (cls.genericOf === owner || cls.name === owner))
            generic = true;
        if (generic)
          this.refuse(
            note,
            "the class is generic or extends a runtime-provided class",
            "move the field to a non-generic class",
          );
      }
    }
    if (this.params.size + this.defaulted.size > 0) {
      const calls = c.getCallFacts();
      const exported = new Set(mod.exportedFunctions ?? []);
      for (const [key, note] of [...this.params, ...this.defaulted]) {
        const fnName = key.slice(0, key.indexOf("\0"));
        if (calls.valueEscaped.has(fnName) && !exported.has(fnName))
          this.refuse(
            note,
            `'${c.displayName(fnName)}' is used as a value (callback, class value or export), so its callers are not all visible`,
            "wrap it in a function that takes a number and passes `x | 0`",
          );
        else if (calls.runtimeVirtual(fnName))
          this.refuse(
            note,
            "the runtime calls this method",
            "remove Int32 from runtime-dispatched methods",
          );
      }
    }
  }

  private int32Facts(fnName: string): IntegerSlotFacts {
    const params = this.paramsByFn.get(fnName) ?? EMPTY_PARAM_RANGES;
    return {
      params,
      field: (className, field) => {
        const family = this.slots.family(className, field);
        return family !== null && this.fields.has(family) ? INT32_RANGE : null;
      },
      call: (callee) => (this.returns.has(callee) ? INT32_RANGE : null),
      dispatchTargets: (className, method) => this.c.virtualTargetsOf(className, method),
      boxed: (localId) => (this.locals.has(`${fnName}\0${localId}`) ? INT32_RANGE : null),
      locals: (localId) =>
        this.locals.has(`${fnName}\0${localId}`) || this.locals.has(`\0${localId}`)
          ? INT32_RANGE
          : null,
      elements: (arr) => this.elements.readsInt32(fnName, arr),
    };
  }

  private writes(): void {
    const c = this.c;
    let bindings: ReadonlyMap<string, IrGlobal[]> | null = null;
    const bindingsFor = (fn: IrFunction): readonly IrGlobal[] => {
      if (fn.async || fn.generator || fn.body[0]?.kind !== "if" || fn.body[1]?.kind !== "assign")
        return [];
      bindings ??= findInitializerBindings(c.mod, c.nodes);
      return bindings.get(fn.name) ?? [];
    };
    const fail = (note: ContractNote, value: IrExpr | null, at: SrcLoc, what: string): void => {
      const shown = value ? c.text(value.loc) : "";
      c.report(
        "SC7002",
        at,
        `${what} '${note.name}' (Int32) is not provably an int32${shown ? `: '${shown}'` : ""}`,
        shown
          ? `make the int32 conversion explicit, for example '${int32Rewrite(shown)}', so Node computes the same value`
          : "make the int32 conversion explicit with '| 0', so Node computes the same value",
      );
    };
    const elementFunctions = this.elements.functionsWithWrites();
    const elementRanges = new Map<string, IntegerRanges>();
    // Stores a runtime view commits into the native slots. A store whose
    // value the contract's own range facts prove an int32 is exact; any
    // other store leaves the field's slot at a value the i32 store cannot
    // hold, so the contract cannot be checked.
    const dynamicWrites = new Map<string, DynamicStoreWrite[]>();
    if (this.fields.size > 0)
      for (const write of dynamicStoreWrites(
        c.mod,
        this.slots,
        c.getDynamicStores(),
        c.nodes,
        this.exposed,
        c.getCallFacts(),
      ))
        push(dynamicWrites, write.family, write);
    const dynamicWritesByFn = new Map<
      string,
      {
        note: ContractNote;
        write: DynamicStoreWrite;
        values: { fn: string; value: IrExpr }[] | null;
      }[]
    >();
    if (dynamicWrites.size > 0) {
      for (const [family, note] of this.fields) {
        for (const write of dynamicWrites.get(family) ?? []) {
          if (write.values === null) {
            push(dynamicWritesByFn, write.fn, { note, write, values: null });
          } else {
            const byFn = new Map<string, { fn: string; value: IrExpr }[]>();
            for (const v of write.values) push(byFn, v.fn, v);
            for (const [targetFn, values] of byFn)
              push(dynamicWritesByFn, targetFn, { note, write, values });
          }
        }
      }
    }
    const int32WriteScan = c.nodes.scan(INT32_WRITE_KINDS);
    const strIntrinsicScan = c.nodes.scan(STR_INTRINSIC_KINDS);
    const emptyCharCodeReads = new Map<IrExpr, IntegerRange>();
    const fnTouchesInt32Write = (fn: IrFunction): boolean => {
      if (
        elementFunctions.has(fn.name) ||
        dynamicWritesByFn.has(fn.name) ||
        this.localsByFn.has(fn.name) ||
        (this.returns.has(fn.name) && !this.verifiedProtocolDispatches.has(fn.name))
      ) {
        return true;
      }
      if (!this.hasGlobalLocals && this.fields.size === 0 && this.paramCallees.size === 0) {
        return false;
      }
      let touched = false;
      eachTypedNodeOfKinds(
        fn,
        int32WriteScan,
        (node) => {
          switch (node.kind) {
            case "assignExpr":
            case "incDec":
              if (this.hasGlobalLocals && this.locals.has(`\0${node.localId}`)) {
                touched = true;
                return false;
              }
              break;
            case "fieldIncDec":
              if (this.fields.size > 0) {
                const fam = this.slots.family(node.className, node.field);
                if (fam !== null && this.fields.has(fam)) {
                  touched = true;
                  return false;
                }
              }
              break;
            case "call":
              if (this.paramCallees.has(node.callee)) {
                touched = true;
                return false;
              }
              break;
            case "new":
              if (this.paramCallees.has(`%${node.className}.constructor`)) {
                touched = true;
                return false;
              }
              break;
            case "virtualCall":
              if (this.paramCallees.size > 0) {
                for (const impl of c.dispatchTargets(node.className, node.method)) {
                  if (this.paramCallees.has(impl)) {
                    touched = true;
                    return false;
                  }
                }
              }
              break;
          }
          return true;
        },
        (node) => {
          switch (node.kind) {
            case "varDecl":
            case "assign":
            case "forOf":
              if (this.hasGlobalLocals && this.locals.has(`\0${node.localId}`)) {
                touched = true;
                return false;
              }
              break;
            case "tryCatch":
              if (
                this.hasGlobalLocals &&
                node.catchLocalId !== null &&
                this.locals.has(`\0${node.catchLocalId}`)
              ) {
                touched = true;
                return false;
              }
              break;
            case "fieldSet":
              if (this.fields.size > 0) {
                const fam = this.slots.family(node.className, node.field);
                if (fam !== null && this.fields.has(fam)) {
                  touched = true;
                  return false;
                }
              }
              break;
          }
          return true;
        },
      );
      return touched;
    };
    const pendingDynamicRefusals: {
      note: ContractNote;
      write: DynamicStoreWrite;
      hint: string;
    }[] = [];
    const contractCache =
      c.cacheDir !== undefined && c.cacheDir !== "" ? getResidentContractCache(c.cacheDir) : null;
    const verifyContractCache =
      contractCache !== null &&
      (contractCache.verify || process.env["SCRIPTC_EMIT_VERIFY"] === "1");
    let unionsById: Map<string, readonly IrType[]> | null = null;
    const getUnionArms = (unionId: string): readonly IrType[] | undefined => {
      if (unionsById === null) {
        unionsById = new Map();
        for (const u of c.mod.unions ?? []) unionsById.set(u.id, u.arms);
      }
      return unionsById.get(unionId);
    };
    const writeCalleeSignature = (w: Int32ContractCache["hashWriter"], callee: string): void => {
      w.bool(this.returns.has(callee));
      const target = c.functions.get(callee);
      if (target === undefined) {
        w.u8(0);
      } else {
        w.u8(1);
        w.u32(target.params.length);
        for (let pi = 0; pi < target.params.length; pi++) {
          const pKey = `${callee}\0${target.params[pi]!.localId}`;
          w.u8((this.params.has(pKey) ? 1 : 0) | (this.defaulted.has(pKey) ? 2 : 0));
        }
      }
    };
    const computeContextDigest = (
      fn: IrFunction,
      refs: Int32ContractRefs,
      provenDigest: string,
    ): string => {
      const w = contractCache!.hashWriter;
      w.reset();
      w.str(provenDigest);
      const initBindings = bindingsFor(fn);
      w.u32(initBindings.length);
      for (let i = 0; i < initBindings.length; i++) {
        const g = initBindings[i]!;
        w.str(g.id);
        w.str(typeKey(g.type));
        w.bool(g.mutable);
        w.bool(g.tdz === true);
        w.str(g.initFlag ?? "");
      }
      w.u32(fn.locals.length);
      for (let i = 0; i < fn.locals.length; i++) {
        w.bool(this.locals.has(`${fn.name}\0${fn.locals[i]!.id}`));
      }
      w.u32(fn.params.length);
      for (let i = 0; i < fn.params.length; i++) {
        const pKey = `${fn.name}\0${fn.params[i]!.localId}`;
        w.u8((this.params.has(pKey) ? 1 : 0) | (this.defaulted.has(pKey) ? 2 : 0));
      }
      w.bool(this.returns.has(fn.name));
      w.bool(this.verifiedProtocolDispatches.has(fn.name));
      w.bool(this.elements.int32Slots.size > 0);
      // External globals
      w.u32(refs.globals.length);
      for (let i = 0; i < refs.globals.length; i++) {
        w.bool(this.locals.has(`\0${refs.globals[i]!}`));
      }
      // External fields
      w.u32(refs.fields.length);
      for (let i = 0; i < refs.fields.length; i++) {
        const k = refs.fields[i]!;
        const cut = k.indexOf("\0");
        const fam = this.slots.family(k.slice(0, cut), k.slice(cut + 1));
        w.bool(fam !== null && this.fields.has(fam));
      }
      // External callees
      w.u32(refs.callees.length);
      for (let i = 0; i < refs.callees.length; i++) {
        writeCalleeSignature(w, refs.callees[i]!);
      }
      // External virtuals
      w.u32(refs.virtuals.length);
      for (let i = 0; i < refs.virtuals.length; i++) {
        const k = refs.virtuals[i]!;
        const cut = k.indexOf("\0");
        const cls = k.slice(0, cut);
        const method = k.slice(cut + 1);
        const dTargets = c.dispatchTargets(cls, method);
        const sortedD = dTargets.length > 1 ? [...dTargets].sort() : dTargets;
        w.u32(sortedD.length);
        for (let j = 0; j < sortedD.length; j++) {
          const impl = sortedD[j]!;
          w.str(impl);
          writeCalleeSignature(w, impl);
        }
        const vTargets = c.virtualTargetsOf(cls, method);
        if (vTargets === null) {
          w.u8(0);
        } else {
          w.u8(1);
          const sortedV = vTargets.length > 1 ? [...vTargets].sort() : vTargets;
          w.u32(sortedV.length);
          for (let j = 0; j < sortedV.length; j++) {
            const impl = sortedV[j]!;
            w.str(impl);
            w.bool(this.returns.has(impl));
          }
        }
      }
      // External unions (for defaultedArgument)
      w.u32(refs.unions.length);
      for (let i = 0; i < refs.unions.length; i++) {
        const arms = getUnionArms(refs.unions[i]!);
        if (arms === undefined) {
          w.u8(0);
        } else {
          w.u8(1);
          w.u32(arms.length);
          for (let j = 0; j < arms.length; j++) w.str(arms[j]!.kind);
        }
      }
      // External element slots
      w.u32(refs.elements.length);
      for (let i = 0; i < refs.elements.length; i++) {
        const ek = refs.elements[i]!;
        if (ek.startsWith("fg:")) {
          const cut = ek.indexOf("\0");
          const fam = this.slots.family(ek.slice(3, cut), ek.slice(cut + 1));
          w.bool(fam !== null && this.elements.int32Slots.has(`f:${fam}`));
        } else {
          w.bool(this.elements.int32Slots.has(ek));
        }
      }
      // Queried unexposed callback-guard roots
      const intactRoots = this.exposed.intactUnexposedRoots;
      const formARoots = this.exposed.intactUnexposedFormARoots ?? intactRoots;
      w.u32(refs.unexposedRoots.length);
      for (let i = 0; i < refs.unexposedRoots.length; i++) {
        const rawCls = refs.unexposedRoots[i]!;
        const root = this.exposed.familyRoot ? this.exposed.familyRoot(rawCls) : rawCls;
        w.u8((intactRoots?.has(root) ? 1 : 0) | (formARoots?.has(root) ? 2 : 0));
      }
      return w.digestHex();
    };
    const setToSorted = (set: Set<string>): readonly string[] => {
      if (set.size === 0) return [];
      const arr: string[] = [];
      for (const s of set) arr.push(s);
      if (arr.length > 1) arr.sort();
      return arr;
    };
    try {
      for (const fn of c.mod.functions) {
        if (!fnTouchesInt32Write(fn)) continue;
        if (
          isClassDispatchHelper(fn.name) &&
          !isReachableDispatchHelper(fn, c.classes, this.exposed)
        )
          continue;
        const plainReceiver = this.exposed.plainReceiverHelpers?.has(fn.name) === true;
        const filterBranches =
          (!this.exposed.all || plainReceiver) && isClassDispatchHelper(fn.name);
        const intactUnexposed = this.exposed.intactUnexposedRoots;
        const filterGuards =
          !filterBranches && intactUnexposed !== undefined && intactUnexposed.size > 0;
        const numeric = withInitializerBindings(fn, bindingsFor(fn));
        const fnFacts = c.factsIndex?.functionFor(fn) ?? null;
        const provenGets =
          c.factsIndex !== null
            ? c.factsIndex.provenBytesGetsFor(
                numeric,
                (c.mod.workerThreads ?? c.mod.workers === true) !== true &&
                  fnFacts?.checkFree === true,
                undefined,
                fnFacts,
              )
            : {};
        const provenDigest = provenBytesFactsDigest(numeric, provenGets);
        const cacheEligible =
          contractCache !== null &&
          !elementFunctions.has(fn.name) &&
          !dynamicWritesByFn.has(fn.name) &&
          !filterBranches;
        let ownDigest: string | null = null;
        let verifyHit = false;
        if (cacheEligible) {
          ownDigest = functionDigestCached(fn);
          const cached = contractCache.get(ownDigest);
          if (cached !== null) {
            const ctxDigest = computeContextDigest(fn, cached.refs, provenDigest);
            if (ctxDigest === cached.contextDigest) {
              if (!verifyContractCache) continue;
              verifyHit = true;
            }
          }
        }
        const trackRefs = cacheEligible && !verifyHit;
        const refGlobals = trackRefs ? new Set<string>() : null;
        const refFields = trackRefs ? new Set<string>() : null;
        const refCallees = trackRefs ? new Set<string>() : null;
        const refVirtuals = trackRefs ? new Set<string>() : null;
        const refUnions = trackRefs ? new Set<string>() : null;
        const refElements = trackRefs ? new Set<string>() : null;
        const refUnexposedRoots = trackRefs ? new Set<string>() : null;
        let fnLocalIds: Set<string> | null = null;
        const isOwnLocal = (id: string): boolean => {
          if (fnLocalIds === null) {
            fnLocalIds = new Set<string>();
            for (let li = 0; li < fn.locals.length; li++) fnLocalIds.add(fn.locals[li]!.id);
          }
          return fnLocalIds.has(id);
        };
        // A `charCodeAt` whose index is proven inside the string reads a code unit, not NaN (string-index-bounds.ts).
        const reads = c.nodes.lacksKinds(fn, strIntrinsicScan)
          ? emptyCharCodeReads
          : provenCharCodeReads(fn);
        const baseFacts = this.int32Facts(fn.name);
        const facts: IntegerSlotFacts = trackRefs
          ? {
              ...(baseFacts.params !== undefined ? { params: baseFacts.params } : {}),
              field: (cls, fld) => {
                refFields!.add(`${cls}\0${fld}`);
                return baseFacts.field!(cls, fld);
              },
              call: (callee) => {
                refCallees!.add(callee);
                return baseFacts.call!(callee);
              },
              dispatchTargets: (cls, method) => {
                refVirtuals!.add(`${cls}\0${method}`);
                return baseFacts.dispatchTargets!(cls, method);
              },
              boxed: baseFacts.boxed!,
              locals: (localId) => {
                if (!isOwnLocal(localId)) refGlobals!.add(localId);
                return baseFacts.locals!(localId);
              },
              elements: (arr) => {
                const ek = elementFactCacheKey(fn.name, arr);
                if (ek !== null) refElements!.add(ek);
                return baseFacts.elements!(arr);
              },
            }
          : baseFacts;
        const mergedExprRanges =
          reads.size === 0
            ? provenGets.exprRanges
            : provenGets.exprRanges === undefined
              ? reads
              : new Map([...provenGets.exprRanges, ...reads]);
        const ranges = analyzeIntegerRanges(numeric, {
          ...facts,
          ...provenGets,
          ...(mergedExprRanges !== undefined ? { exprRanges: mergedExprRanges } : {}),
        });
        if (elementFunctions.has(fn.name)) elementRanges.set(fn.name, ranges);
        const fnDynWrites = dynamicWritesByFn.get(fn.name);
        if (fnDynWrites !== undefined)
          for (const { note, write, values } of fnDynWrites) {
            let hint: string;
            if (values === null) {
              hint = "keep instances of this class out of any-typed values, or remove Int32";
            } else {
              if (
                values.every(
                  (v) =>
                    withinInt32(ranges.get(v.value)) ||
                    (v.value.kind === "numLit" && int32Literal(v.value.value)),
                )
              )
                continue;
              const shown = c.text(write.loc);
              hint = `make the int32 conversion explicit, for example '${int32Rewrite(shown)}', so Node computes the same value`;
            }
            pendingDynamicRefusals.push({ note, write, hint });
          }
        // Scalar Int32 slots accept exactly what the backend's int32 storage
        // proves (int32-slots.ts stores pinned slots from proven writes).
        const int32 = (e: IrExpr): boolean => e.type.kind === "f64" && withinInt32(ranges.get(e));
        let hadViolation = false;
        const reportFnFail = (
          note: ContractNote,
          value: IrExpr | null,
          at: SrcLoc,
          what: string,
        ): void => {
          hadViolation = true;
          fail(note, value, at, what);
        };
        const reportFnDiag = (
          code: DiagnosticCode,
          loc: SrcLoc,
          message: string,
          hint: string,
        ): void => {
          hadViolation = true;
          c.report(code, loc, message, hint);
        };
        const localNote = (id: string): ContractNote | undefined => {
          if (refGlobals !== null && !isOwnLocal(id)) refGlobals.add(id);
          return this.locals.get(`${fn.name}\0${id}`) ?? this.locals.get(`\0${id}`);
        };
        const checkArgs = (callee: string, args: IrExpr[], offset: number, at: SrcLoc): void => {
          if (refCallees !== null) refCallees.add(callee);
          const target = c.functions.get(callee);
          if (!target) return;
          const syntheticDyn = isClassDispatchHelper(fn.name);
          target.params.forEach((param, i) => {
            const key = `${callee}\0${param.localId}`;
            const slotNote = this.defaulted.get(key);
            const note = this.params.get(key) ?? slotNote;
            if (!note) return;
            const arg = args[i - offset];
            if (i < offset) return;
            if (syntheticDyn) {
              const invalid = slotNote
                ? arg !== undefined && !defaultedArgument(arg)
                : arg === undefined || !int32(arg);
              if (!invalid) return;
              reportFnDiag(
                "SC7002",
                note.loc,
                arg === undefined
                  ? `dynamic dispatch (via '${c.displayName(fn.name)}') can omit the argument for '${note.name}' (Int32)`
                  : `dynamic dispatch (via '${c.displayName(fn.name)}') passes an unchecked argument for '${note.name}' (Int32)`,
                "keep this class out of dynamic/any dispatch, or remove Int32 from the parameter",
              );
              return;
            }
            if (slotNote) {
              // A missing argument and an undefined one both select the default, which is checked where it is stored.
              if (arg !== undefined && !defaultedArgument(arg))
                reportFnFail(note, arg, arg.loc, "the argument for");
            } else if (arg === undefined)
              reportFnFail(note, null, at, "a call passes no argument for");
            else if (!int32(arg)) reportFnFail(note, arg, arg.loc, "the argument for");
          });
        };
        // `x: Int32 = e`: the prologue stores `slot is undefined ? e : narrow(slot)`; the narrowed arm is the
        // caller's argument, checked at the call, so only the default `e` is proven here.
        const defaultOf = (id: string, value: IrExpr): IrExpr | null => {
          const slot = defaultedSlot(fn, id);
          return slot !== null &&
            this.defaulted.has(`${fn.name}\0${slot}`) &&
            value.kind === "ternary"
            ? value.then
            : null;
        };
        // An argument for a defaulted slot: the undefined arm, or an int32 in the number arm.
        const defaultedArgument = (arg: IrExpr): boolean => {
          if (arg.kind !== "unionWrap") return false;
          if (refUnions !== null) refUnions.add(arg.unionId);
          const arm = getUnionArms(arg.unionId)?.[arg.tag];
          return arm?.kind === "undefinedT" || (arm?.kind === "f64" && int32(arg.value));
        };
        const incDecStored = (e: IrExpr, prefix: boolean, op: "+" | "-"): boolean => {
          const result = ranges.get(e);
          if (!result) return false;
          if (prefix) return withinInt32(result);
          return withinInt32(integerArithmeticRange(op, result, { min: 1, max: 1 }));
        };
        const onStmt = (s: IrStmt): void => {
          if (s.kind === "varDecl" || s.kind === "assign") {
            const note = localNote(s.localId);
            const value = s.kind === "varDecl" ? s.init : s.value;
            const dflt = s.kind === "varDecl" && value ? defaultOf(s.localId, value) : null;
            if (note && dflt) {
              if (!int32(dflt)) reportFnFail(note, dflt, dflt.loc, "the default stored into");
            } else if (note && value && !int32(value))
              reportFnFail(note, value, value.loc, "the value stored into");
          } else if (s.kind === "forOf" || (s.kind === "tryCatch" && s.catchLocalId !== null)) {
            const id = s.kind === "forOf" ? s.localId : s.catchLocalId!;
            const note = localNote(id);
            if (note)
              reportFnFail(
                note,
                null,
                s.loc,
                s.kind === "forOf"
                  ? "a for-of loop element stored into"
                  : "a caught value stored into",
              );
          } else if (s.kind === "fieldSet") {
            if (refFields !== null) refFields.add(`${s.className}\0${s.field}`);
            const family = this.slots.family(s.className, s.field);
            const note = family !== null ? this.fields.get(family) : undefined;
            // A checked-dynamic value is judged by the store check below,
            // which every value the store can receive must pass.
            if (note && !int32(s.value) && s.value.kind !== "dynCheck")
              reportFnFail(note, s.value, s.value.loc, "the value stored into");
          } else if (s.kind === "return") {
            const note = this.returns.get(fn.name);
            if (
              note &&
              !this.verifiedProtocolDispatches.has(fn.name) &&
              (!s.value || !int32(s.value))
            )
              reportFnFail(note, s.value, s.value?.loc ?? s.loc, "the value returned from");
          }
        };
        const onExpr = (e: IrExpr): void => {
          if (e.kind === "assignExpr") {
            const note = localNote(e.localId);
            if (note && !int32(e.value))
              reportFnFail(note, e.value, e.value.loc, "the value stored into");
          } else if (e.kind === "incDec") {
            const note = localNote(e.localId);
            if (note && !incDecStored(e, e.prefix, e.op))
              reportFnDiag(
                "SC7002",
                e.loc,
                `'${c.text(e.loc)}' can step '${note.name}' (Int32) outside the int32 range`,
                `bound the value by an Int32 comparison in the loop condition, or write '${note.name} = (${note.name} ${e.op} 1) | 0'`,
              );
          } else if (e.kind === "fieldIncDec") {
            if (refFields !== null) refFields.add(`${e.className}\0${e.field}`);
            const family = this.slots.family(e.className, e.field);
            const note = family !== null ? this.fields.get(family) : undefined;
            if (note) {
              const target = c.text(e.obj.loc);
              const field = `${target}.${e.field}`;
              reportFnDiag(
                "SC7002",
                e.loc,
                `'${c.text(e.loc)}' can step the Int32 field '${note.name}' outside the int32 range`,
                `write '${field} = (${field} ${e.op} 1) | 0'`,
              );
            }
          } else if (e.kind === "call") checkArgs(e.callee, e.args, 0, e.loc);
          else if (e.kind === "new") checkArgs(`%${e.className}.constructor`, e.args, 1, e.loc);
          else if (e.kind === "virtualCall") {
            if (refVirtuals !== null) refVirtuals.add(`${e.className}\0${e.method}`);
            for (const impl of c.dispatchTargets(e.className, e.method))
              checkArgs(impl, e.args, 0, e.loc);
          }
        };
        const onRootQuery =
          refUnexposedRoots !== null
            ? (rawCls: string) => refUnexposedRoots.add(rawCls)
            : undefined;
        if (!filterBranches && !filterGuards && refUnexposedRoots === null) {
          walk(fn.body, { stmt: onStmt, expr: onExpr });
        } else {
          let visitExpr: (e: IrExpr) => boolean = alwaysTrueExpr;
          let visitStmt: (s: IrStmt) => boolean = alwaysTrueStmt;
          visitExpr = (e: IrExpr): boolean => {
            if (filterGuards || onRootQuery !== undefined) {
              const guarded = matchUnexposedCallbackSeq(e, this.exposed, onRootQuery);
              if (filterGuards && guarded !== null) {
                for (let i = 0; i < guarded.fastStmts.length; i++) visitStmt(guarded.fastStmts[i]!);
                for (let i = 0; i < guarded.fastExprs.length; i++) visitExpr(guarded.fastExprs[i]!);
                return true;
              }
            }
            onExpr(e);
            everyExprChild(e, visitExpr, visitStmt);
            return true;
          };
          visitStmt = (s: IrStmt): boolean => {
            if (filterBranches && s.kind === "if") {
              const deadPlain = plainReceiver && isPlainObjectImpossibleGuard(s.cond, "p.0");
              const branchCls =
                !deadPlain && !this.exposed.all ? typedRefBranchClass(s.cond, c.classes) : null;
              if (deadPlain || (branchCls !== null && !this.exposed.classes.has(branchCls))) {
                visitExpr(s.cond);
                if (s.else_) for (let i = 0; i < s.else_.length; i++) visitStmt(s.else_[i]!);
                return true;
              }
            }
            if (filterBranches && s.kind === "switch") {
              const deadPlainSwitch = plainReceiver && isPlainObjectImpossibleClassCase(s, "p.0");
              const caseMap =
                !deadPlainSwitch && !this.exposed.all ? classCaseSwitchClasses(s, c.classes) : null;
              if (deadPlainSwitch || caseMap !== null) {
                onStmt(s);
                visitExpr(s.disc);
                for (let i = 0; i < s.cases.length; i++) {
                  const cs = s.cases[i]!;
                  if (cs.test !== null) visitExpr(cs.test);
                  if (
                    deadPlainSwitch &&
                    cs.test !== null &&
                    cs.test.kind === "numLit" &&
                    cs.test.value !== 0
                  )
                    continue;
                  if (caseMap !== null && cs.test?.kind === "numLit") {
                    const caseClasses = caseMap.get(cs.test.value);
                    if (
                      caseClasses !== undefined &&
                      caseClasses !== null &&
                      caseClasses.every((cls) => !this.exposed.classes.has(cls))
                    )
                      continue;
                  }
                  for (let j = 0; j < cs.body.length; j++) visitStmt(cs.body[j]!);
                }
                return true;
              }
            }
            onStmt(s);
            everyStmtChild(s, visitExpr, visitStmt);
            return true;
          };
          try {
            for (let i = 0; i < fn.body.length; i++) visitStmt(fn.body[i]!);
          } finally {
            visitExpr = alwaysTrueExpr;
            visitStmt = alwaysTrueStmt;
          }
        }
        if (verifyHit && hadViolation) {
          throw new InternalCompilerError(
            `contract-int32 cache verify mismatch: cached pass failed in ${fn.name}`,
          );
        }
        if (trackRefs && !hadViolation && ownDigest !== null) {
          const refs: Int32ContractRefs = {
            globals: setToSorted(refGlobals!),
            fields: setToSorted(refFields!),
            callees: setToSorted(refCallees!),
            virtuals: setToSorted(refVirtuals!),
            unions: setToSorted(refUnions!),
            elements: setToSorted(refElements!),
            unexposedRoots: setToSorted(refUnexposedRoots!),
          };
          contractCache!.set(ownDigest, {
            refs,
            contextDigest: computeContextDigest(fn, refs, provenDigest),
          });
        }
      }
    } finally {
      contractCache?.flush();
    }
    if (pendingDynamicRefusals.length > 0) {
      type DynCascadeGroup = {
        readonly ownerClass: string;
        readonly notes: ContractNote[];
        readonly seenNotes: Set<string>;
        readonly write: DynamicStoreWrite;
        readonly firstHint: string;
      };
      const groups = new Map<string, DynCascadeGroup>();
      for (const item of pendingDynamicRefusals) {
        const dot = item.note.name.indexOf(".");
        const ownerClass = dot >= 0 ? item.note.name.slice(0, dot) : item.note.name;
        const exp = item.write.exposure;
        const expKey =
          exp !== undefined
            ? `${contractLocKey(exp.rootExprLoc)}\0${exp.boundaryKind}\0${exp.fieldPath.join("->")}`
            : "";
        const groupKey = `${ownerClass}\0${expKey}\0${contractLocKey(item.write.loc)}\0${item.write.op}\0${item.write.values === null ? "all" : "val"}`;
        let grp = groups.get(groupKey);
        if (grp === undefined) {
          grp = {
            ownerClass,
            notes: [item.note],
            seenNotes: new Set([item.note.name]),
            write: item.write,
            firstHint: item.hint,
          };
          groups.set(groupKey, grp);
        } else if (!grp.seenNotes.has(item.note.name)) {
          grp.seenNotes.add(item.note.name);
          grp.notes.push(item.note);
        }
      }
      for (const grp of groups.values()) {
        const primary = grp.notes[0]!;
        const extraCount = grp.notes.length - 1;
        const exp = grp.write.exposure;
        const causes: ScrDiagnosticCause[] = [
          {
            role: "contract",
            loc: primary.loc,
            symbol: primary.name,
            detail:
              extraCount > 0
                ? `Int32 contract on '${primary.name}' (+${extraCount} other Int32 ${extraCount === 1 ? "field" : "fields"} on '${grp.ownerClass}')`
                : `Int32 contract on '${primary.name}'`,
          },
        ];
        if (exp !== undefined) {
          const chainSuffix = exp.fieldPath.length > 0 ? ` -> ${exp.fieldPath.join(" -> ")}` : "";
          causes.push({
            role: "dynamic-exposure",
            loc: exp.rootExprLoc,
            symbol: c.displayName(exp.rootFn),
            detail: `${exp.boundaryKind} in '${c.displayName(exp.rootFn)}' exposes ${exp.rootType}${chainSuffix}`,
          });
          for (const edge of exp.edges) {
            causes.push({
              role: "field-edge",
              loc: edge.loc ?? exp.rootExprLoc,
              symbol: `${edge.owner}.${edge.field}`,
              detail: `${edge.owner}.${edge.field} -> ${edge.target}`,
            });
          }
        }
        const storeFnName = c.displayName(grp.write.callerFn ?? grp.write.fn);
        causes.push({
          role: "dynamic-store",
          loc: grp.write.loc,
          symbol: storeFnName,
          detail: `${grp.write.op} in '${storeFnName}'`,
        });

        if (grp.write.values !== null && extraCount === 0) {
          this.refuse(
            primary,
            "a store to the field through a dynamic value is not checked: its value is not provably an int32",
            grp.firstHint,
            grp.write.loc,
            causes,
          );
          continue;
        }

        const cascadePrefix =
          extraCount > 0
            ? `(+${extraCount} other Int32 ${extraCount === 1 ? "field" : "fields"} on '${grp.ownerClass}') `
            : "";
        const chainText =
          exp !== undefined
            ? ` (exposed at ${c.where(exp.rootExprLoc)} in '${c.displayName(exp.rootFn)}' via ${exp.boundaryKind}: ${exp.rootType}${exp.fieldPath.length > 0 ? " -> " + exp.fieldPath.join(" -> ") : ""}; dynamic store ${grp.write.op} at ${c.where(grp.write.loc)} in '${storeFnName}')`
            : ` (dynamic store ${grp.write.op} at ${c.where(grp.write.loc)} in '${storeFnName}')`;
        let actionableHint = grp.firstHint;
        if (grp.write.values === null && exp !== undefined) {
          if (exp.boundaryKind === "recordLit:mixed-dyn-field") {
            actionableHint = `pass the typed value outside the object literal at ${c.where(exp.rootExprLoc)} that mixes it with dynamic/open-bag peer fields, or narrow the peer fields`;
          } else if (
            exp.boundaryKind === "dynObjLit" ||
            exp.boundaryKind === "libCall:dyn.assign"
          ) {
            actionableHint = `replace the dynamic object literal or conditional spread at ${c.where(exp.rootExprLoc)} with static property initialization, or keep '${grp.ownerClass}' outside it`;
          } else if (
            exp.edges.some((edge) => edge.field === "Map.value" || edge.field === "Map.key")
          ) {
            actionableHint = `keep 'Map' instances holding '${grp.ownerClass}' out of dynamic boundaries at ${c.where(exp.rootExprLoc)}, or replace Map with a statically typed container`;
          } else {
            actionableHint = `keep '${grp.ownerClass}' out of the dynamic '${exp.boundaryKind}' boundary at ${c.where(exp.rootExprLoc)}, or narrow the dynamic store (${grp.write.op}) at ${c.where(grp.write.loc)}`;
          }
        }
        this.refuse(
          primary,
          `${cascadePrefix}a store to the field through a dynamic value is not checked: its value is not provably an int32${chainText}`,
          actionableHint,
          exp?.rootExprLoc ?? grp.write.loc,
          causes,
        );
      }
    }
    this.elements.checkWrites((fn, value) => {
      const proven = (e: IrExpr): boolean =>
        e.type.kind === "f64" && withinInt32(elementRanges.get(fn.name)?.get(e));
      return proven(value) || this.elements.provenElement(fn, value, proven);
    });
  }
}

/* ─────────────────────────────── UInt64 ────────────────────────────── */

class UInt64Contracts {
  private readonly params = new Map<string, ContractNote>();
  private readonly returns = new Map<string, ContractNote>();
  private readonly locals = new Map<string, ContractNote>();

  constructor(private readonly c: ContractChecker) {}

  run(): void {
    const c = this.c;
    for (const [key, list] of c.notes.functions) {
      for (const note of list) {
        if (note.marker !== "UInt64") continue;
        for (const fn of c.functionsAt(key)) {
          if (fn.async === true || fn.generator !== undefined) {
            this.refuse(
              note,
              "async functions and generators return promises or iterators",
              "annotate the awaited value where it is stored instead",
            );
            continue;
          }
          if (fn.returnType.kind !== "bigint") {
            this.refuse(
              note,
              "the result is not a plain bigint",
              "write UInt64 only on a bigint result",
            );
            continue;
          }
          this.returns.set(fn.name, note);
        }
      }
    }
    for (const [key, note] of c.notes.bindings) {
      if (note.marker !== "UInt64") continue;
      for (const b of c.bindingsOf(key)) {
        const type = b.fn
          ? b.fn.locals.find((l) => l.id === b.id)?.type
          : c.mod.globals?.find((g) => g.id === b.id)?.type;
        if (type?.kind !== "bigint") {
          this.refuse(
            note,
            "the binding is not a plain bigint (optional and union types are not uint64 slots)",
            "declare it as a required UInt64",
          );
          continue;
        }
        if (b.fn === null) {
          this.locals.set(`\0${b.id}`, note);
          continue;
        }
        this.locals.set(`${b.fn.name}\0${b.id}`, note);
        if (b.fn.params.some((p) => p.localId === b.id))
          this.params.set(`${b.fn.name}\0${b.id}`, note);
      }
    }
    for (const [, note] of c.notes.fields) {
      if (note.marker !== "UInt64") continue;
      this.refuse(
        note,
        "UInt64 is checked on parameters, variables, function results and members of object types",
        "return the value in an object type ({ value: UInt64 }) or keep it in a UInt64 variable",
      );
    }
    const fields = this.recordFields();
    c.record("uint64Params", [...this.params.keys()]);
    c.record("uint64Returns", [...this.returns.keys()]);
    c.record("uint64Locals", [...this.locals.keys()]);
    c.record("uint64Fields", [...fields.keys()]);
  }

  /** The UInt64 members of object types, by `${shapeId}\0${field}`. A heap
   * record keeps a BigInt in the field; the contract lets a record returned
   * in registers hold the 64 bits instead. So every value written into the
   * field must be a UInt64 (ir/uint64-trees.ts): by an object literal, an
   * assignment (a compound one assigns the operator's result) or a spread's
   * override. A read of the field is not one here: the object may be a
   * value the program did not build (`input as Row`), whose field is any
   * bigint, so a member copied from another object is narrowed with
   * `BigInt.asUintN`, which costs nothing when that object is in registers. */
  private recordFields(): Map<string, ContractNote> {
    const c = this.c;
    const fields = new Map<string, ContractNote>();
    for (const { note, unit, field, optional } of c.notes.recordFields) {
      const shapeId = unit?.startsWith("record:") === true ? unit.slice("record:".length) : null;
      const shape = c.mod.records?.find((r) => r.id === shapeId);
      const def = shape?.fields.find((f) => f.name === field);
      // A type the program never builds has no shape: only what its
      // declaration says can be refused.
      const required =
        !optional && (unit === null || (def?.optional !== true && def?.type.kind === "bigint"));
      if (!required || shape?.indexValue !== undefined) {
        this.refuse(
          note,
          "the member is not a required plain bigint of a record type",
          "declare it as a required UInt64 member of an object type",
        );
        continue;
      }
      if (shapeId !== null) fields.set(`${shapeId}\0${field}`, note);
    }
    if (fields.size === 0) return fields;
    for (const fn of c.mod.functions) {
      const leaf = (e: IrExpr): UInt64Mode | null =>
        (
          e.kind === "varRef"
            ? this.locals.has(`${fn.name}\0${e.localId}`)
            : e.kind === "call" && this.returns.has(e.callee)
        )
          ? "exact"
          : null;
      const written = (shapeId: string, field: string, value: IrExpr, at: SrcLoc): void => {
        const note = fields.get(`${shapeId}\0${field}`);
        if (note === undefined || isUInt64Value(value, leaf)) return;
        c.report(
          "SC7003",
          at,
          `the UInt64 contract on '${note.name}' cannot be checked: a value stored into it here is not a UInt64`,
          "store a UInt64 variable, parameter or result, an unsigned 64-bit literal, or narrow the value with BigInt.asUintN(64, value)",
        );
      };
      everyStmtList(fn.body, {
        stmt: (s) => {
          if (s.kind === "recordSet") written(s.shapeId, s.field, s.value, s.loc);
          return true;
        },
        expr: (e) => {
          if (e.type.kind !== "record") return true;
          if (e.kind === "recordLit")
            for (const f of e.fields) written(e.type.shapeId, f.name, f.value, e.loc);
          if (e.kind === "recordClone")
            for (const f of e.overrides) written(e.type.shapeId, f.name, f.value, e.loc);
          return true;
        },
      });
    }
    return fields;
  }

  private refuse(note: ContractNote, why: string, hint: string): void {
    this.c.report(
      "SC7003",
      note.loc,
      `the UInt64 contract on '${note.name}' cannot be checked: ${why}`,
      hint,
    );
  }
}

/* ───────────────────────────── Immutable ───────────────────────────── */

/** Read-only and searching array intrinsics: the receiver is not written,
 * and arguments are compared or copied out, never stored. */
const ARR_READS = new Set([
  "length",
  "getNumber",
  "indexEq",
  "indexOf",
  "includes",
  "nextPresent",
  "join",
  "slice",
  "flatCopy",
  "flatOne",
  "toReversed",
  "toSpliced",
  "toSortedPrimitive",
  "concatSpread",
]);
const MAP_READS = new Set([
  "get",
  "has",
  "size",
  "iterCount",
  "iterStart",
  "iterLive",
  "iterKey",
  "iterValue",
  "iterEnter",
  "iterExit",
  "clone",
  "keySet",
  "valueSet",
]);
const SET_READS = new Set([
  "has",
  "size",
  "iterCount",
  "iterStart",
  "iterLive",
  "iterKey",
  "iterEnter",
  "iterExit",
  "clone",
]);
/** Element reads whose result can be part of the receiver's graph. */
const MAP_ELEMENT_READS = new Set(["get", "iterKey", "iterValue"]);
const SET_ELEMENT_READS = new Set(["iterKey"]);
/** Copies: a fresh container holding the receiver's elements. */
const ARR_COPIES = new Set([
  "slice",
  "flatCopy",
  "flatOne",
  "toReversed",
  "toSpliced",
  "concatSpread",
  "toSortedPrimitive",
]);
/** Array intrinsics that move their evaluated arguments into the receiver's
 * element storage: appends, splice insertions and a fill value. Each stored
 * value becomes part of the receiver, so it must itself be fresh for the
 * receiver to stay fresh. */
const ARR_STORES: ReadonlySet<string> = new Set([
  "push",
  "unshift",
  "pushSpread",
  "unshiftSpread",
  "spliceInsert",
  "fill",
]);
const COLLECTION_COPIES = new Set(["clone", "keySet", "valueSet"]);
/** Expression kinds whose result is the same value as their child. */
const PASS_THROUGH = new Set<IrExpr["kind"]>([
  "upcast",
  "downcast",
  "unionWrap",
  "unionRetype",
  "unionNarrow",
  "ternary",
  "logical",
  "nullish",
  "orDefault",
  "seqExpr",
  "chainRecv",
  "optChain",
  "assignExpr",
]);
/** Observations: the value is inspected, never stored or written. */
const OBSERVE = new Set<IrExpr["kind"]>([
  "toBool",
  "strEq",
  "unionEq",
  "unionFuncEq",
  "unionIsTag",
  "unionDisc",
  "instanceOf",
  "instanceOfValue",
  "dynScalarEq",
  "fieldAbsent",
  "recordHas",
  "recordOvfHas",
  "recordNullProto",
  "arrayHas",
  "arrayState",
  "jsonStringify",
  "toString",
  "strConcat",
  "bin",
  "unary",
  "unionKeyGet",
  "recordKeyGet",
  "recordOvfKeys",
]);
/** Library calls that only read their arguments (console output). */
const LIB_READS = /^(console\.|inspect\.|json\.stringify)/;
/** Typed-array methods that write their receiver's bytes. */
const BYTES_WRITES: ReadonlySet<string> = new Set([
  "copyWithin",
  "sortNumeric",
  "sortCompare",
  "setFrom",
  "setFromDyn",
  "writeNum",
  "writeNumVar",
  "fill",
  "fillNum",
  "fillStr",
  "fillElem",
  "swap16",
  "swap32",
  "swap64",
  "writeStr",
  "dvSetUint8",
  "dvSetInt8",
  "dvSetUint16",
  "dvSetInt16",
  "dvSetUint32",
  "dvSetInt32",
  "dvSetFloat16",
  "dvSetFloat32",
  "dvSetFloat64",
]);
/** Typed-array methods whose result shares the receiver's bytes: its buffer,
 * a view over them, or the receiver itself. */
const BYTES_ALIASES: ReadonlySet<string> = new Set([
  "buffer",
  "subarray",
  "dataViewNew",
  "copyWithin",
  "sortNumeric",
  "sortCompare",
  "fill",
  "fillNum",
  "fillStr",
  "fillElem",
  "swap16",
  "swap32",
  "swap64",
]);
/** `new DataView(buffer, …)` and the typed-array views over a buffer: the
 * result shares the buffer's bytes. */
const isBufferView = (fn: string): boolean => fn.startsWith("arrayBuffer.view");

const EMPTY_STR_SET: ReadonlySet<string> = new Set();

class ImmutableContracts {
  /** Annotated slots: storing into them requires a fresh or immutable value. */
  private readonly annotated = new Map<string, ContractNote>();
  /** Slots that may hold an immutable value (annotated plus inferred). */
  private readonly mayHold = new Set<string>();
  /** The first store that made an inferred slot hold an immutable value. */
  private readonly via = new Map<string, string>();
  /** Functions whose results are fresh (factory functions). */
  private readonly freshFns = new Set<string>();
  private readonly slots: Int32Slots;
  /** freshLocalsOf results, valid once the factory set is final. */
  private readonly freshLocalsCache = new Map<string, ReadonlySet<string>>();
  /** Integer range proofs cached per function so fixpoint rounds never recompute them. */
  private readonly rangesCache = new Map<string, IntegerRanges>();
  /** Memoized constructorKeepsThis per className. */
  private readonly ctorKeepsThisCache = new Map<string, boolean>();
  private factoriesFinal = false;
  /** With a seed: the writes and unchecked escapes the final pass met, in
   * place of diagnostics. */
  private readonly hits: string[] | null;

  /** `seed`: check the one slot instead of the annotations, and record what
   * reaches it instead of reporting it (checkImmutableParams). */
  constructor(
    private readonly c: ContractChecker,
    private readonly seed: string | null = null,
  ) {
    this.slots = new Int32Slots(c.classes);
    this.hits = seed === null ? null : [];
  }

  /** With a seed, after run(): whether no write and no unchecked escape
   * reaches a value that may come from it. */
  reachesNoWrite(): boolean {
    return this.hits !== null && this.hits.length === 0;
  }

  private refuse(note: ContractNote, why: string, hint: string): void {
    this.c.report(
      "SC7005",
      note.loc,
      `the Immutable contract on '${note.name}' cannot be checked: ${why}`,
      hint,
    );
  }

  run(): void {
    if (this.seed === null) this.bind();
    else this.mayHold.add(this.seed);
    if (this.annotated.size === 0 && this.seed === null) return;
    for (const key of this.annotated.keys()) this.mayHold.add(key);

    if (this.seed !== null) {
      // Seeded check (`checkImmutableParams`): start from the single seeded
      // function and follow only functions that read a newly-tainted slot.
      // `annotated` is empty here, so fresh-function factories are never
      // needed and reporting only visits functions that read a tainted slot.
      const worklist: IrFunction[] = [];
      const queued = new Set<IrFunction>();
      const taintedFns = new Set<IrFunction>();
      const enqueue = (fn: IrFunction | undefined): void => {
        if (fn === undefined) return;
        taintedFns.add(fn);
        if (queued.has(fn)) return;
        queued.add(fn);
        worklist.push(fn);
      };
      const enqueueReaders = (slot: string): void => {
        if (slot.startsWith("l:")) {
          const cut = slot.indexOf("\0");
          if (cut > 2) enqueue(this.c.functions.get(slot.slice(2, cut)));
          return;
        }
        const readers = this.c.getImmutableCrossSlotReaders().get(slot);
        if (readers !== undefined) for (const reader of readers) enqueue(reader);
      };
      enqueueReaders(this.seed);
      const hasSlot = (slot: string): boolean => this.mayHold.has(slot);
      for (let head = 0; head < worklist.length; head++) {
        const fn = worklist[head]!;
        queued.delete(fn);
        this.visitFn(fn, false, hasSlot, enqueueReaders);
      }
      for (const fn of taintedFns) this.visitFn(fn, true, hasSlot, () => {});
      return;
    }

    // Annotated `Immutable` check: propagate `mayHold` via worklist over
    // `getImmutableCrossSlotReaders()`, then run reporting only on tainted
    // functions plus CSR writers to annotated slots (preserving module order).
    const worklist: IrFunction[] = [];
    const queued = new Set<IrFunction>();
    const taintedFns = new Set<IrFunction>();
    const enqueue = (fn: IrFunction | undefined): void => {
      if (fn === undefined) return;
      taintedFns.add(fn);
      if (queued.has(fn)) return;
      queued.add(fn);
      worklist.push(fn);
    };
    const enqueueReaders = (slot: string): void => {
      if (slot.startsWith("l:")) {
        const cut = slot.indexOf("\0");
        if (cut > 2) enqueue(this.c.functions.get(slot.slice(2, cut)));
        return;
      }
      const readers = this.c.getImmutableCrossSlotReaders().get(slot);
      if (readers !== undefined) for (const reader of readers) enqueue(reader);
    };
    for (const key of this.annotated.keys()) enqueueReaders(key);
    const hasSlot = (slot: string): boolean => this.mayHold.has(slot);
    for (let head = 0; head < worklist.length; head++) {
      const fn = worklist[head]!;
      queued.delete(fn);
      this.visitFn(fn, false, hasSlot, enqueueReaders);
    }
    // Collect functions that directly write an annotated slot (the only
    // non-tainted functions that can trigger freshness diagnostics).
    const reportFns = new Set<IrFunction>(taintedFns);
    const annotatedParamCallees = new Set<string>();
    const annotatedGlobals = new Set<string>();
    const annotatedFields = new Set<string>();
    for (const key of this.annotated.keys()) {
      if (key.startsWith("l:")) {
        const cut = key.indexOf("\0");
        if (cut > 2) {
          const fnName = key.slice(2, cut);
          const localId = key.slice(cut + 1);
          const owner = this.c.functions.get(fnName);
          if (owner !== undefined) {
            reportFns.add(owner);
            for (let i = 0; i < owner.params.length; i++) {
              if (owner.params[i]!.localId === localId) {
                annotatedParamCallees.add(fnName);
                break;
              }
            }
          }
        }
      } else if (key.startsWith("r:")) {
        const owner = this.c.functions.get(key.slice(2));
        if (owner !== undefined) reportFns.add(owner);
      } else if (key.startsWith("g:")) {
        annotatedGlobals.add(key.slice(2));
      } else if (key.startsWith("f:")) {
        annotatedFields.add(key.slice(2));
      }
    }
    if (annotatedParamCallees.size > 0) {
      const callScan = this.c.nodes.scan(PARAM_CALL_KINDS);
      for (const fn of this.c.mod.functions) {
        if (reportFns.has(fn)) continue;
        let writesParam = false;
        eachExprOfKinds(fn, callScan, (e) => {
          if (e.kind === "call") {
            if (annotatedParamCallees.has(e.callee)) {
              writesParam = true;
              return false;
            }
          } else if (e.kind === "new") {
            if (annotatedParamCallees.has(`%${e.className}.constructor`)) {
              writesParam = true;
              return false;
            }
          } else if (e.kind === "virtualCall") {
            for (const impl of this.c.dispatchTargets(e.className, e.method)) {
              if (annotatedParamCallees.has(impl)) {
                writesParam = true;
                return false;
              }
            }
          }
          return true;
        });
        if (writesParam) reportFns.add(fn);
      }
    }
    if (annotatedGlobals.size > 0) {
      const globalWriteScan = this.c.nodes.scan(GLOBAL_WRITE_KINDS);
      for (const fn of this.c.mod.functions) {
        if (reportFns.has(fn)) continue;
        let writesGlobal = false;
        eachTypedNodeOfKinds(
          fn,
          globalWriteScan,
          (e) => {
            if (e.kind === "assignExpr" && annotatedGlobals.has(e.localId)) {
              writesGlobal = true;
              return false;
            }
            return true;
          },
          (s) => {
            if (
              (s.kind === "varDecl" && s.init !== null && annotatedGlobals.has(s.localId)) ||
              (s.kind === "assign" && annotatedGlobals.has(s.localId))
            ) {
              writesGlobal = true;
              return false;
            }
            return true;
          },
        );
        if (writesGlobal) reportFns.add(fn);
      }
    }
    if (annotatedFields.size > 0) {
      const fieldSetScan = this.c.nodes.scan(FIELD_SET_KINDS);
      for (const fn of this.c.mod.functions) {
        if (reportFns.has(fn)) continue;
        let writesField = false;
        eachStmtOfKinds(fn, fieldSetScan, (s) => {
          if (s.kind === "fieldSet") {
            const fam = this.slots.family(s.className, s.field);
            if (fam !== null && annotatedFields.has(fam)) {
              writesField = true;
              return false;
            }
          }
          return true;
        });
        if (writesField) reportFns.add(fn);
      }
    }
    // Fresh factory functions are only consulted during reporting / immortal
    // global checks when explicit Immutable annotations exist.
    this.ensureFreshFunctions();
    for (const fn of this.c.mod.functions) {
      if (reportFns.has(fn)) this.visitFn(fn, true, hasSlot, () => {});
    }
    this.immortalGlobals();
  }

  private bind(): void {
    const c = this.c;
    for (const [key, note] of c.notes.bindings) {
      if (note.marker !== "Immutable") continue;
      for (const b of c.bindingsOf(key))
        this.annotated.set(b.fn ? `l:${b.fn.name}\0${b.id}` : `g:${b.id}`, note);
    }
    for (const [key, list] of c.notes.functions)
      for (const note of list)
        if (note.marker === "Immutable")
          for (const fn of c.functionsAt(key)) this.annotated.set(`r:${fn.name}`, note);
    for (const [key, note] of c.notes.fields) {
      if (note.marker !== "Immutable") continue;
      const cut = key.lastIndexOf("\0");
      const field = key.slice(cut + 1);
      for (const cls of c.classesAt(key.slice(0, cut))) {
        const family = this.slots.family(cls.name, field);
        if (family === null)
          this.refuse(
            note,
            `the compiled class has no field '${field}'`,
            "annotate an ordinary instance field",
          );
        else this.annotated.set(`f:${family}`, note);
      }
    }
  }

  private localSlot(fn: IrFunction, id: string): string {
    return id.startsWith("%g.") ? `g:${id}` : `l:${fn.name}\0${id}`;
  }
  private fieldSlot(className: string, field: string): string | null {
    const family = this.slots.family(className, field);
    return family === null ? null : `f:${family}`;
  }

  private ensureFreshFunctions(): void {
    if (this.factoriesFinal) return;
    this.computeFreshFunctions();
  }

  /** A factory: every return is fresh, built from literals, its own fresh
   * locals, and values the program already declared Immutable (which no
   * write can reach, so passing one in cannot make the result shared). */
  private computeFreshFunctions(): void {
    const c = this.c;
    const eligible: IrFunction[] = [];
    const callersByCallee = new Map<string, IrFunction[]>();
    const callScan = c.nodes.scan(CALL_KINDS);
    for (const fn of c.mod.functions) {
      if (fn.async || fn.generator || fn.captures?.length) continue;
      if (!isRefCounted(fn.returnType) || fn.returnType.kind === "string") continue;
      eligible.push(fn);
      let seenCallees: Set<string> | null = null;
      eachExprOfKinds(fn, callScan, (e) => {
        if (e.kind !== "call") return;
        if (seenCallees === null) seenCallees = new Set();
        if (seenCallees.has(e.callee)) return;
        seenCallees.add(e.callee);
        push(callersByCallee, e.callee, fn);
      });
    }
    const checkOne = (fn: IrFunction): boolean => {
      if (this.freshFns.has(fn.name)) return false;
      const freshLocals = this.freshLocalsOf(fn);
      const declared = (e: IrExpr): boolean => this.declaredImmutable(fn, e);
      let returns = 0;
      let ok = true;
      walk(fn.body, {
        stmt: (s) => {
          if (s.kind !== "return") return;
          returns++;
          if (!s.value || !this.fresh(s.value, freshLocals, declared)) ok = false;
        },
      });
      if (ok && returns > 0) {
        this.freshFns.add(fn.name);
        return true;
      }
      return false;
    };
    const queue: IrFunction[] = [];
    const queued = new Set<string>();
    const enqueueCallers = (calleeName: string): void => {
      for (const caller of callersByCallee.get(calleeName) ?? []) {
        if (this.freshFns.has(caller.name) || queued.has(caller.name)) continue;
        queued.add(caller.name);
        queue.push(caller);
      }
    };
    for (const fn of eligible) {
      if (checkOne(fn)) enqueueCallers(fn.name);
    }
    for (let head = 0; head < queue.length; head++) {
      const fn = queue[head]!;
      queued.delete(fn.name);
      if (checkOne(fn)) enqueueCallers(fn.name);
    }
    this.factoriesFinal = true;
  }

  /** Whether `e` names an annotation the program wrote as Immutable: a
   * parameter, variable, module constant or instance field. */
  private declaredImmutable(fn: IrFunction, e: IrExpr): boolean {
    if (e.kind === "varRef") return this.annotated.has(this.localSlot(fn, e.localId));
    if (e.kind === "fieldGet") {
      const slot = this.fieldSlot(e.className, e.field);
      return slot !== null && this.annotated.has(slot);
    }
    return false;
  }

  /** Locals of `fn` that only ever hold fresh values and are used only as
   * intrinsic receivers, field-write targets, element writes and returns:
   * the value leaves the function only by `return`. */
  private freshLocalsOf(fn: IrFunction): ReadonlySet<string> {
    const cached = this.factoriesFinal ? this.freshLocalsCache.get(fn.name) : undefined;
    if (cached !== undefined) return cached;
    const result = this.computeFreshLocals(fn);
    if (this.factoriesFinal) this.freshLocalsCache.set(fn.name, result);
    return result;
  }

  private computeFreshLocals(fn: IrFunction): ReadonlySet<string> {
    const candidates = new Set<string>();
    for (const l of fn.locals) {
      if (!l.boxed && isRefCounted(l.type)) candidates.add(l.id);
    }
    for (const p of fn.params) candidates.delete(p.localId);
    if (candidates.size === 0) return EMPTY_STR_SET;
    const allowed = new Set<IrExpr>();
    let ranges: IntegerRanges | undefined = this.rangesCache.get(fn.name);
    // An element write at a negative, fractional or too-large index adds an
    // ordinary property instead, and publication refuses arrays that carry
    // properties: only writes at provable array indexes keep a value fresh.
    // Writing at the array's own `length` appends, and typed-array writes
    // never add properties.
    const appendsTo = (arr: IrExpr, index: IrExpr): boolean =>
      index.kind === "arrIntrinsic" &&
      index.method === "length" &&
      index.args.length === 0 &&
      samePlace(arr, index.receiver);
    const arrayIndex = (arr: IrExpr, index: IrExpr): boolean => {
      if (appendsTo(arr, index)) return true;
      if (ranges === undefined) {
        const fnFacts = this.c.factsIndex?.functionFor(fn) ?? null;
        const provenGets =
          this.c.factsIndex !== null
            ? this.c.factsIndex.provenBytesGetsFor(
                fn,
                (this.c.mod.workerThreads ?? this.c.mod.workers === true) !== true &&
                  fnFacts?.checkFree === true,
                undefined,
                fnFacts,
              )
            : {};
        ranges = analyzeIntegerRanges(fn, provenGets);
        this.rangesCache.set(fn.name, ranges);
      }
      const range = ranges.get(index);
      return (
        range !== null && range !== undefined && range.min >= 0 && range.max <= MAX_ARRAY_INDEX
      );
    };
    // Every write that puts a value into a container: element writes,
    // field writes, appends and insertions, and Map/Set entries. The values
    // become part of the container, so a local that receives one only stays
    // fresh when the value is fresh too. `spread` marks a store that copies
    // a source container's elements instead (`push(...xs)`): only the
    // element values join the receiver, so a primitive element type needs
    // nothing of the source, while object elements stay shared and the
    // source must be fresh.
    const stores: { target: IrExpr; values: readonly IrExpr[]; spread?: boolean }[] = [];
    const uses = new Map<string, IrExpr[]>();
    const inits = new Map<string, IrExpr>();
    const temporaries = new Set(fn.locals.filter((l) => l.source === undefined).map((l) => l.id));
    walk(fn.body, {
      stmt: (s) => {
        if (s.kind === "varDecl" && s.init !== undefined && s.init !== null)
          inits.set(s.localId, s.init);
        if (s.kind === "arraySet") stores.push({ target: s.arr, values: [s.value] });
        if (s.kind === "fieldSet" || s.kind === "recordSet")
          stores.push({ target: s.obj, values: [s.value] });
      },
      expr: (e) => {
        if (e.kind === "varRef") {
          const list = uses.get(e.localId);
          if (list === undefined) uses.set(e.localId, [e]);
          else list.push(e);
          return;
        }
        if (e.kind === "arrIntrinsic" && ARR_STORES.has(e.method))
          stores.push({
            target: e.receiver,
            values: e.args,
            ...(e.method === "pushSpread" || e.method === "unshiftSpread" ? { spread: true } : {}),
          });
        else if (e.kind === "mapIntrinsic" && e.method === "set")
          stores.push({ target: e.receiver, values: e.args.slice(0, 2) });
        else if (e.kind === "setIntrinsic" && e.method === "add")
          stores.push({ target: e.receiver, values: e.args.slice(0, 1) });
      },
    });
    // A store target is a local the store reaches directly or through its
    // own storage (`box.items`, `rows[0]`), or through a compiler temporary
    // (`%pushTarget.0 = out`, then a push on the temporary). Resolve the
    // chain back to the local the value becomes part of.
    const aliases = new Map<string, string>();
    const candidateOf = (target: IrExpr): string | null => {
      let targetExpr: IrExpr = target;
      for (let steps = 0; steps < 12; steps++) {
        if (
          targetExpr.kind === "fieldGet" ||
          targetExpr.kind === "recordGet" ||
          targetExpr.kind === "arrayGet"
        ) {
          targetExpr = targetExpr.kind === "arrayGet" ? targetExpr.arr : targetExpr.obj;
          continue;
        }
        if (targetExpr.kind !== "varRef") return null;
        const init = inits.get(targetExpr.localId);
        if (temporaries.has(targetExpr.localId) && init !== undefined) {
          targetExpr = init;
          continue;
        }
        let id = targetExpr.localId;
        for (let hops = 0; hops < 8; hops++) {
          const alias = aliases.get(id);
          if (alias === undefined) break;
          id = alias;
        }
        return candidates.has(id) ? id : null;
      }
      return null;
    };
    for (let changed = true; changed;) {
      changed = false;
      // The positions in which a local does not escape: reads through its
      // own array, map or set, writes into its own storage, and returns.
      // Rebuilt every round because the stored-value rule below depends on
      // which locals are still candidates.
      allowed.clear();
      aliases.clear();
      walk(fn.body, {
        stmt: (s) => {
          if (s.kind === "return" && s.value?.kind === "varRef") allowed.add(s.value);
          if ((s.kind === "fieldSet" || s.kind === "recordSet") && s.obj.kind === "varRef")
            allowed.add(s.obj);
          if (s.kind === "bytesSet" && s.arr.kind === "varRef") allowed.add(s.arr);
          if (
            (s.kind === "arraySet" || s.kind === "arraySetUndefined") &&
            s.arr.kind === "varRef" &&
            (candidates.has(s.arr.localId) || temporaries.has(s.arr.localId)) &&
            arrayIndex(s.arr, s.index)
          )
            allowed.add(s.arr);
        },
        expr: (e) => {
          if (
            (e.kind === "arrIntrinsic" || e.kind === "mapIntrinsic" || e.kind === "setIntrinsic") &&
            e.receiver.kind === "varRef"
          )
            allowed.add(e.receiver);
          if ((e.kind === "arrayGet" || e.kind === "arrayHas") && e.arr.kind === "varRef")
            allowed.add(e.arr);
          if ((e.kind === "fieldGet" || e.kind === "recordGet") && e.obj.kind === "varRef")
            allowed.add(e.obj);
        },
      });
      // `out.push(v)` reaches the array through a compiler temporary
      // (`%pushTarget.0 = out`) that is the write target. A temporary whose
      // every use is one of the allowed positions is the array itself, so
      // naming it is not an escape. A value stored into a candidate is now
      // part of that candidate, so a read that structurally builds the value
      // is not an escape either — but the arguments of a call inside the
      // value are handed to code that may keep them, so they stay escapes.
      // Both add to `allowed`, so they reach a fixpoint.
      for (let grew = true; grew;) {
        grew = false;
        for (const id of temporaries) {
          if (aliases.has(id)) continue;
          const init = inits.get(id);
          if (init === undefined || init.kind !== "varRef") continue;
          if (!(uses.get(id) ?? []).every((use) => allowed.has(use))) continue;
          aliases.set(id, init.localId);
          if (!allowed.has(init)) {
            allowed.add(init);
            grew = true;
          }
        }
        for (const store of stores) {
          if (candidateOf(store.target) === null) continue;
          for (const value of store.values)
            storedReads(value, (ref) => {
              if (allowed.has(ref)) return;
              allowed.add(ref);
              grew = true;
            });
        }
      }
      walk(fn.body, {
        stmt: (s) => {
          const value = s.kind === "varDecl" ? s.init : s.kind === "assign" ? s.value : undefined;
          const target = s.kind === "varDecl" || s.kind === "assign" ? s.localId : "";
          if (value && candidates.has(target) && !this.fresh(value, candidates)) {
            candidates.delete(target);
            changed = true;
          }
          if (s.kind === "forOf" && candidates.delete(s.localId)) changed = true;
        },
        expr: (e) => {
          if (e.kind === "varRef" && candidates.has(e.localId) && !allowed.has(e)) {
            candidates.delete(e.localId);
            changed = true;
          }
          if ((e.kind === "assignExpr" || e.kind === "incDec") && candidates.delete(e.localId))
            changed = true;
        },
      });
      // A stored value that is not a primitive, a fresh construction or a
      // value the program declared Immutable leaves the receiver reachable
      // from the value's other references, so the receiver stops being
      // fresh: `shared[0]!` pushed into a new array is a shared object.
      const declared = (e: IrExpr): boolean => this.declaredImmutable(fn, e);
      for (const store of stores) {
        const id = candidateOf(store.target);
        if (id === null) continue;
        const elem = arrayElement(store.target.type);
        if (store.spread && elem !== undefined && cannotAlias(elem)) continue;
        if (store.values.every((value) => this.fresh(value, candidates, declared))) continue;
        candidates.delete(id);
        changed = true;
      }
    }
    return candidates;
  }

  /** A value nothing else references: a literal, a fresh construction or
   * factory result, a primitive, or a value that is already immutable. */
  private fresh(
    e: IrExpr,
    freshLocals: ReadonlySet<string>,
    derived?: (e: IrExpr) => boolean,
  ): boolean {
    if (!isRefCounted(e.type) || e.type.kind === "string") return true;
    if (derived?.(e)) return true;
    switch (e.kind) {
      case "strLit":
      case "unitLit":
        return true;
      case "varRef":
        return freshLocals.has(e.localId);
      case "arrayLit": {
        // A spread copies the source's elements: primitive elements cannot
        // alias anything, while object elements stay shared with the source.
        const spreads = new Set(e.spreads ?? []);
        return e.elems.every((x, i) =>
          spreads.has(i)
            ? this.copyOfFresh(x, freshLocals, derived)
            : this.fresh(x, freshLocals, derived),
        );
      }
      case "recordLit":
        return e.fields.every((f) => this.fresh(f.value, freshLocals, derived));
      case "mapNew":
        return (e.seed ?? []).every(
          (p) =>
            this.fresh(p.key, freshLocals, derived) && this.fresh(p.value, freshLocals, derived),
        );
      case "setNew":
        return e.seed === undefined || this.fresh(e.seed, freshLocals, derived);
      case "new":
        return (
          this.constructorKeepsThis(e.className) &&
          e.args.every((a) => this.fresh(a, freshLocals, derived))
        );
      case "call": {
        if (!this.freshFns.has(e.callee)) return false;
        // A factory result of primitive elements keeps no mutable reference
        // to its arguments: only element values are copied into it.
        const elem = arrayElement(e.type);
        if (elem !== undefined && cannotAlias(elem)) return true;
        return e.args.every((a) => this.fresh(a, freshLocals, derived));
      }
      case "arrIntrinsic":
        return this.intrinsicFresh(e, freshLocals, derived);
      case "upcast":
      case "downcast":
      case "unionWrap":
      case "unionRetype":
      case "unionNarrow":
        return this.fresh(e.value, freshLocals, derived);
      case "ternary":
        return (
          this.fresh(e.then, freshLocals, derived) && this.fresh(e.else_, freshLocals, derived)
        );
      default:
        return false;
    }
  }

  /** A copy of `source`'s elements (a spread, `Array.from`, `slice`,
   * `concat`) puts element values in a new container. Primitive elements
   * cannot alias anything, so the copy is fresh whatever `source` is.
   * Object elements stay shared with the source, so the source must itself
   * be fresh. */
  private copyOfFresh(
    source: IrExpr,
    freshLocals: ReadonlySet<string>,
    derived?: (e: IrExpr) => boolean,
  ): boolean {
    if (source.type.kind === "string") return true;
    const elem = arrayElement(source.type);
    if (elem !== undefined && cannotAlias(elem)) return true;
    return this.fresh(source, freshLocals, derived);
  }

  /** An array intrinsic that yields a container: the copying methods build
   * a new array whose element values come from the receiver and arguments,
   * and `reverse` returns the receiver it sorted in place. The flattening
   * copies return the result array they are handed, so even for primitive
   * elements it must be fresh. */
  private intrinsicFresh(
    e: Extract<IrExpr, { kind: "arrIntrinsic" }>,
    freshLocals: ReadonlySet<string>,
    derived?: (e: IrExpr) => boolean,
  ): boolean {
    if (e.method === "reverse") return this.fresh(e.receiver, freshLocals, derived);
    if (!ARR_COPIES.has(e.method)) return false;
    if (
      (e.method === "flatCopy" || e.method === "flatOne") &&
      !this.fresh(e.receiver, freshLocals, derived)
    )
      return false;
    const elem = arrayElement(e.type);
    if (elem !== undefined && cannotAlias(elem)) return true;
    return (
      this.fresh(e.receiver, freshLocals, derived) &&
      e.args.every((a) => this.fresh(a, freshLocals, derived))
    );
  }

  /** The constructor chain uses `this` only to read and write its own
   * fields: the new object is referenced from nowhere else. */
  private constructorKeepsThis(className: string): boolean {
    const cached = this.ctorKeepsThisCache.get(className);
    if (cached !== undefined) return cached;
    const res = this.computeConstructorKeepsThis(className);
    this.ctorKeepsThisCache.set(className, res);
    return res;
  }

  private computeConstructorKeepsThis(className: string): boolean {
    const c = this.c;
    for (
      let cls = c.classes.get(className);
      cls;
      cls = cls.base ? c.classes.get(cls.base) : undefined
    ) {
      if (cls.runtime === true) return false;
      const ctor = c.functions.get(`%${cls.name}.constructor`);
      if (!ctor) continue;
      const self = ctor.params[0]?.localId;
      if (self === undefined) return false;
      const allowed = new Set<IrExpr>();
      walk(ctor.body, {
        stmt: (s) => {
          if (s.kind === "fieldSet" && s.obj.kind === "varRef") allowed.add(s.obj);
        },
        expr: (e) => {
          if (e.kind === "fieldGet" && e.obj.kind === "varRef") allowed.add(e.obj);
          if (
            e.kind === "call" &&
            e.callee === `%${cls.base}.constructor` &&
            e.args[0]?.kind === "varRef"
          )
            allowed.add(e.args[0]);
        },
      });
      let ok = true;
      walk(ctor.body, {
        expr: (e) => {
          if (e.kind === "varRef" && e.localId === self && !allowed.has(e)) ok = false;
          if (e.kind === "closure" && e.captures.includes(self)) ok = false;
        },
      });
      if (!ok) return false;
    }
    return true;
  }

  /** Visit one function: derived values, stores, escapes and mutations. With
   * `report`, violations become diagnostics. */
  private visitFn(
    fn: IrFunction,
    report: boolean,
    hasSlot: (slot: string) => boolean,
    onAdded: (slot: string) => void,
  ): void {
    const c = this.c;
    const derivedMemo = new Map<IrExpr, boolean>();
    let freshLocals: ReadonlySet<string> | null = null;
    const getFreshLocals = (): ReadonlySet<string> => (freshLocals ??= this.freshLocalsOf(fn));
    const derived = (e: IrExpr): boolean => {
      if (!isRefCounted(e.type) || e.type.kind === "string") return false;
      const memo = derivedMemo.get(e);
      if (memo !== undefined) return memo;
      derivedMemo.set(e, false);
      const result = this.derivedExpr(fn, e, derived, notDerived, hasSlot);
      derivedMemo.set(e, result);
      return result;
    };
    const notDerived = (child: IrExpr): boolean => !derived(child);
    const hold = (
      slot: string | null,
      value: IrExpr,
      howKind?: "param" | "return",
      howName?: string,
      howLoc?: SrcLoc,
    ): void => {
      if (slot === null || this.mayHold.has(slot) || !derived(value)) return;
      this.mayHold.add(slot);
      let at: string;
      if (howKind === "param") {
        at = `passed to '${c.displayName(howName!)}' at ${c.where(howLoc!)}`;
      } else if (howKind === "return") {
        at = `returned from '${c.displayName(howName!)}' at ${c.where(howLoc!)}`;
      } else {
        at = `stored at ${c.where(value.loc)}`;
      }
      this.via.set(slot, at);
      onAdded(slot);
    };
    const store = (
      slot: string | null,
      value: IrExpr,
      howKind?: "param" | "return",
      howName?: string,
      howLoc?: SrcLoc,
    ): void => {
      if (slot === null) return;
      if (report) {
        const note = this.annotated.get(slot);
        if (note && !this.fresh(value, getFreshLocals(), derived)) {
          c.report(
            "SC7004",
            value.loc,
            `the value stored into '${note.name}' (Immutable) may be referenced elsewhere: '${c.text(value.loc)}' is not a fresh literal, construction or factory result`,
            "build the value in place (a literal, `new`, or a function that returns what it builds), so no mutable reference to it remains",
          );
        }
      }
      hold(slot, value, howKind, howName, howLoc);
    };
    const mutate = (target: IrExpr, at: SrcLoc): void => {
      if (!report || !derived(target)) return;
      const what = `'${c.text(at)}'`;
      if (this.hits !== null) {
        this.hits.push(`${what} at ${c.where(at)}`);
        return;
      }
      const shown = c.text(target.loc);
      const origin = this.originOf(fn, target);
      const subject = origin === "" && shown !== "" && shown !== c.text(at) ? ` ('${shown}')` : "";
      c.report(
        "SC7004",
        at,
        `${what} writes to a value that may be Immutable${subject}${origin}`,
        "Immutable values cannot be written through any reference; copy the value before changing it",
      );
    };
    const escape = (value: IrExpr, at: SrcLoc, what: string, callee?: string): void => {
      if (!report || !derived(value)) return;
      const sink = callee !== undefined ? `a call to '${c.displayName(callee)}'` : what;
      if (this.hits !== null) {
        this.hits.push(`${sink} at ${c.where(at)}`);
        return;
      }
      c.report(
        "SC7005",
        at,
        `a value that may be Immutable escapes to ${sink}, where writes are not checked: '${c.text(value.loc)}'${this.originOf(fn, value)}`,
        "keep Immutable values in typed code, or copy the value before handing it out",
      );
    };
    const args = (callee: string, list: IrExpr[], offset: number, at: SrcLoc): void => {
      const target = c.functions.get(callee);
      for (let i = 0; i < list.length; i++) {
        const arg = list[i]!;
        const param = target?.params[i + offset];
        if (!target || !param) {
          if (report) escape(arg, arg.loc, "", callee);
          continue;
        }
        store(`l:${callee}\0${param.localId}`, arg, "param", callee, at);
      }
    };
    let escapeSinkParent: IrExpr | null = null;
    const escapeDerivedChild = (child: IrExpr): boolean => {
      if (escapeSinkParent !== null && derived(child))
        escape(child, child.loc, describeSink(escapeSinkParent));
      return true;
    };
    walk(fn.body, {
      stmt: (s) => {
        switch (s.kind) {
          case "varDecl":
            if (s.init) store(this.localSlot(fn, s.localId), s.init);
            break;
          case "assign":
            store(this.localSlot(fn, s.localId), s.value);
            break;
          case "return":
            if (s.value) store(`r:${fn.name}`, s.value, "return", fn.name, s.loc);
            break;
          case "fieldSet":
            if (report) mutate(s.obj, s.loc);
            store(this.fieldSlot(s.className, s.field), s.value);
            break;
          case "recordSet":
            if (report) mutate(s.obj, s.loc);
            store(`s:${s.shapeId}\0${s.field}`, s.value);
            break;
          case "recordKeySet":
            if (report) {
              mutate(s.obj, s.loc);
              escape(s.value, s.loc, "a dynamically keyed property");
            }
            break;
          case "recordKeyDelete":
            if (report) mutate(s.obj, s.loc);
            break;
          case "arraySet":
            if (report) mutate(s.arr, s.loc);
            store(`e:${typeKey(s.arr.type)}`, s.value);
            break;
          case "arraySetLength":
          case "arraySetUndefined":
          case "arrayDelete":
          case "bytesSet":
            if (report) mutate(s.arr, s.loc);
            break;
          case "forOf": {
            const slot = this.localSlot(fn, s.localId);
            if (!this.mayHold.has(slot)) {
              const tk = typeKey(s.iterable.type);
              const elems = hasSlot(`e:${tk}`) || hasSlot(`se:${tk}`);
              if (elems || derived(s.iterable)) {
                this.mayHold.add(slot);
                this.via.set(slot, `iterated at ${c.where(s.loc)}`);
                onAdded(slot);
              }
            }
            break;
          }
          case "throw":
            if (report) escape(s.value, s.loc, "a throw");
            break;
        }
      },
      expr: (e) => {
        switch (e.kind) {
          case "assignExpr":
            store(this.localSlot(fn, e.localId), e.value);
            return;
          case "call":
            return args(e.callee, e.args, 0, e.loc);
          case "new":
            return args(`%${e.className}.constructor`, e.args, 1, e.loc);
          case "virtualCall":
            for (const impl of c.dispatchTargets(e.className, e.method))
              args(impl, e.args, 0, e.loc);
            return;
          case "fieldIncDec":
            if (report) mutate(e.obj, e.loc);
            return;
          case "arrIntrinsic":
            if (ARR_COPIES.has(e.method))
              this.copyElements(e.receiver, e.type, derived(e.receiver), e.loc, hasSlot, onAdded);
            if (report && !ARR_READS.has(e.method)) mutate(e.receiver, e.loc);
            for (const a of e.args) {
              if (e.method === "indexOf" || e.method === "includes" || e.method === "indexEq")
                continue;
              store(`e:${typeKey(e.receiver.type)}`, a);
            }
            return;
          case "mapIntrinsic":
            if (COLLECTION_COPIES.has(e.method))
              this.copyElements(e.receiver, e.type, derived(e.receiver), e.loc, hasSlot, onAdded);
            if (report && !MAP_READS.has(e.method)) mutate(e.receiver, e.loc);
            if (e.method === "set") {
              if (e.args[0]) store(`mk:${typeKey(e.receiver.type)}`, e.args[0]);
              if (e.args[1]) store(`mv:${typeKey(e.receiver.type)}`, e.args[1]);
            }
            return;
          case "setIntrinsic":
            if (COLLECTION_COPIES.has(e.method))
              this.copyElements(e.receiver, e.type, derived(e.receiver), e.loc, hasSlot, onAdded);
            if (report && !SET_READS.has(e.method)) mutate(e.receiver, e.loc);
            if (e.method === "add" && e.args[0]) store(`se:${typeKey(e.receiver.type)}`, e.args[0]);
            return;
          case "arrayLit":
            for (const x of e.elems) store(`e:${typeKey(e.type)}`, x);
            return;
          case "recordLit":
            if (e.type.kind === "record")
              for (const f of e.fields) store(`s:${e.type.shapeId}\0${f.name}`, f.value);
            return;
          case "mapNew":
            for (const p of e.seed ?? []) {
              store(`mk:${typeKey(e.type)}`, p.key);
              store(`mv:${typeKey(e.type)}`, p.value);
            }
            return;
          case "closure": {
            const lifted = c.functions.get(e.fnName);
            e.captures.forEach((id, i) => {
              const inner = lifted?.captures?.[i];
              const outer = this.localSlot(fn, id);
              if (!inner) return;
              const innerSlot = `l:${lifted!.name}\0${inner.localId}`;
              if (!this.mayHold.has(innerSlot) && hasSlot(outer)) {
                this.mayHold.add(innerSlot);
                this.via.set(innerSlot, `captured at ${c.where(e.loc)}`);
                onAdded(innerSlot);
              }
            });
            return;
          }
          // A typed array's own operations read it, write it, or make a
          // view of it (derivedExpr); none hands it to unchecked code.
          case "bytesIntrinsic":
            if (!report) return;
            if (BYTES_WRITES.has(e.method)) mutate(e.receiver, e.loc);
            // `source.copy(target, …)` writes its target.
            if (e.method === "copy" && e.args[0] !== undefined) mutate(e.args[0], e.loc);
            return;
          case "bytesNew":
            return;
          case "libCall":
            if (!report || isBufferView(e.fn)) return;
            if (!LIB_READS.test(e.fn) && !ALWAYS_THROW_LIB_FNS.has(e.fn))
              for (const a of e.args) escape(a, a.loc, `the library call ${e.fn}`);
            return;
          case "callValue":
            if (!report) return;
            for (const a of e.args) escape(a, a.loc, "a call through a function value");
            if (e.receiver) escape(e.receiver, e.receiver.loc, "a call through a function value");
            return;
        }
        if (!report) return;
        if (PASS_THROUGH.has(e.kind) || OBSERVE.has(e.kind)) return;
        if (e.kind === "fieldGet" || e.kind === "recordGet" || e.kind === "arrayGet") return;
        // Any other parent: a derived child goes somewhere this pass does
        // not follow (dynamic conversions, runtime helpers).
        const prevSinkParent = escapeSinkParent;
        escapeSinkParent = e;
        try {
          everyExprChild(e, escapeDerivedChild, alwaysTrueStmt);
        } finally {
          escapeSinkParent = prevSinkParent;
        }
      },
    });
  }

  /** A copy of a container whose elements may be immutable: the copy's
   * element slots may hold them too (the copy itself is fresh). */
  private copyElements(
    receiver: IrExpr,
    result: IrType,
    receiverDerived: boolean,
    loc: SrcLoc,
    hasSlot: (slot: string) => boolean,
    onAdded: (slot: string) => void,
  ): void {
    const rk = typeKey(receiver.type);
    const sources = [`e:${rk}`, `mk:${rk}`, `mv:${rk}`, `se:${rk}`];
    if (!receiverDerived && !sources.some((slot) => hasSlot(slot))) return;
    const key = typeKey(result);
    let at: string | null = null;
    for (const slot of [`e:${key}`, `se:${key}`, `mk:${key}`, `mv:${key}`])
      if (!this.mayHold.has(slot)) {
        this.mayHold.add(slot);
        at ??= `copied at ${this.c.where(loc)}`;
        this.via.set(slot, at);
        onAdded(slot);
      }
  }

  private originOf(fn: IrFunction, e: IrExpr): string {
    let root = e;
    for (let steps = 0; steps < 16; steps++) {
      if (root.kind === "fieldGet" || root.kind === "recordGet") root = root.obj;
      else if (root.kind === "arrayGet") root = root.arr;
      else if (root.kind === "seqExpr") root = root.result;
      // A receiver that is the element when it is present and otherwise
      // throws (`xs[i]!.push(v)`) is that element read.
      else if (
        root.kind === "ternary" &&
        root.else_.kind === "libCall" &&
        root.else_.fn === "error.nodeThrow"
      )
        root = root.then;
      else if (
        root.kind === "upcast" ||
        root.kind === "downcast" ||
        root.kind === "unionWrap" ||
        root.kind === "unionRetype" ||
        root.kind === "unionNarrow" ||
        root.kind === "assignExpr"
      )
        root = root.value;
      else if (root.kind === "varRef") {
        // Compiler temporaries (no source binding): follow their initializer.
        const id = root.localId;
        const local = fn.locals.find((l) => l.id === id);
        if (local === undefined || local.source !== undefined) break;
        let init: IrExpr | null = null;
        walk(fn.body, {
          stmt: (s) => {
            if (s.kind === "varDecl" && s.localId === id && s.init) init ??= s.init;
          },
        });
        if (init === null) break;
        root = init;
      } else break;
    }
    if (root.kind === "varRef") {
      const slot = this.localSlot(fn, root.localId);
      const note = this.annotated.get(slot);
      if (note) return ` (from '${note.name}')`;
      const via = this.via.get(slot);
      if (via) {
        const local = fn.locals.find((l) => l.id === root.localId);
        return ` ('${local?.name ?? root.localId}' may be an Immutable value ${via})`;
      }
    }
    return "";
  }

  /** Whether `e` may evaluate to (part of) an Immutable value. */
  private derivedExpr(
    fn: IrFunction,
    e: IrExpr,
    derived: (e: IrExpr) => boolean,
    notDerived: (e: IrExpr) => boolean,
    hasSlot: (slot: string) => boolean,
  ): boolean {
    switch (e.kind) {
      case "varRef":
        return hasSlot(this.localSlot(fn, e.localId));
      case "fieldGet": {
        const slot = this.fieldSlot(e.className, e.field);
        return (slot !== null && hasSlot(slot)) || derived(e.obj);
      }
      case "recordGet":
        return (
          hasSlot(`s:${e.obj.type.kind === "record" ? e.obj.type.shapeId : ""}\0${e.field}`) ||
          derived(e.obj)
        );
      case "arrayGet":
        return hasSlot(`e:${typeKey(e.arr.type)}`) || immutableElement(e.arr.type, derived(e.arr));
      case "mapIntrinsic":
        return (
          MAP_ELEMENT_READS.has(e.method) &&
          (hasSlot(`mv:${typeKey(e.receiver.type)}`) ||
            hasSlot(`mk:${typeKey(e.receiver.type)}`) ||
            derived(e.receiver))
        );
      case "setIntrinsic":
        return (
          SET_ELEMENT_READS.has(e.method) &&
          (hasSlot(`se:${typeKey(e.receiver.type)}`) || derived(e.receiver))
        );
      case "call": {
        // The checked element read `%arr.idxOr.<elem>` is one helper shared by
        // every `a[i]` of its element type, so its result slot holds the union
        // of all call sites. Read it as the element read it is: derived exactly
        // when the array passed here may hold Immutable elements.
        const arg = e.args[0];
        if (arg !== undefined && e.callee.startsWith("%arr.idxOr."))
          return hasSlot(`e:${typeKey(arg.type)}`) || immutableElement(arg.type, derived(arg));
        return hasSlot(`r:${e.callee}`);
      }
      case "virtualCall":
        return this.c.dispatchTargets(e.className, e.method).some((impl) => hasSlot(`r:${impl}`));
      case "ternary":
        return derived(e.then) || derived(e.else_);
      case "logical":
      case "nullish":
        return derived(e.left) || derived(e.right);
      case "seqExpr":
        return derived(e.result);
      case "bytesIntrinsic":
        return BYTES_ALIASES.has(e.method) && derived(e.receiver);
      case "bytesNew":
        return e.source !== null && derived(e.source);
      case "libCall":
        return isBufferView(e.fn) && e.args[0] !== undefined && derived(e.args[0]);
      case "assignExpr":
        return derived(e.value);
      case "upcast":
      case "downcast":
      case "unionWrap":
      case "unionRetype":
      case "unionNarrow":
        return derived(e.value);
      default: {
        if (!PASS_THROUGH.has(e.kind)) return false;
        return !everyExprChild(e, notDerived, alwaysTrueStmt);
      }
    }
  }

  /** Module constants with an Immutable annotation, written once from a
   * fresh value of a publishable type: the backend makes them immortal. */
  private immortalGlobals(): void {
    const c = this.c;
    if (c.mod.lib !== undefined || c.diagnostics.length > 0) return;
    const candidates = new Map<string, { writes: number; fresh: boolean }>();
    for (const g of c.mod.globals ?? []) {
      if (
        g.mutable ||
        g.tdz === true ||
        g.initFlag !== undefined ||
        !this.annotated.has(`g:${g.id}`)
      )
        continue;
      if (!this.publishable(g.type, new Set())) continue;
      candidates.set(g.id, { writes: 0, fresh: true });
    }
    if (candidates.size === 0) {
      c.record("immortalGlobals", []);
      return;
    }
    for (const fn of c.mod.functions) {
      let freshLocals: ReadonlySet<string> | null = null;
      walk(fn.body, {
        stmt: (s) => {
          if (s.kind !== "assign" && s.kind !== "varDecl") return;
          const entry = candidates.get(s.localId);
          if (entry === undefined) return;
          entry.writes++;
          if (!entry.fresh) return;
          const value = s.kind === "assign" ? s.value : s.init;
          freshLocals ??= this.freshLocalsOf(fn);
          if (!value || !this.fresh(value, freshLocals)) entry.fresh = false;
        },
        expr: (e) => {
          if (e.kind !== "assignExpr") return;
          const entry = candidates.get(e.localId);
          if (entry !== undefined) entry.writes++;
        },
      });
    }
    const out: string[] = [];
    for (const [id, entry] of candidates) {
      if (entry.writes === 1 && entry.fresh) out.push(id);
    }
    c.record("immortalGlobals", out);
  }

  /** Static types the publication walkers handle without a refusal. */
  private publishable(t: IrType, seen: Set<string>): boolean {
    const c = this.c;
    switch (t.kind) {
      case "f64":
      case "bool":
      case "string":
      case "undefinedT":
      case "nullT":
        return true;
      case "array":
      case "set":
        return this.publishable(t.elem, seen);
      case "map":
        return this.publishable(t.key, seen) && this.publishable(t.value, seen);
      case "record": {
        const key = `r:${t.shapeId}`;
        if (seen.has(key)) return true;
        seen.add(key);
        const shape = c.mod.records?.find((r) => r.id === t.shapeId);
        return (
          !!shape && !shape.indexValue && shape.fields.every((f) => this.publishable(f.type, seen))
        );
      }
      case "union": {
        const key = `u:${t.unionId}`;
        if (seen.has(key)) return true;
        seen.add(key);
        const def = c.mod.unions?.find((u) => u.id === t.unionId);
        return !!def && def.arms.every((arm) => this.publishable(arm, seen));
      }
      case "object": {
        const key = `o:${t.className}`;
        if (seen.has(key)) return true;
        seen.add(key);
        // Subclasses can stand behind a base-typed reference.
        for (const cls of c.classes.values()) {
          let under = false;
          for (
            let x: IrClassDef | undefined = cls;
            x;
            x = x.base ? c.classes.get(x.base) : undefined
          )
            if (x.name === t.className) under = true;
          if (!under) continue;
          for (
            let x: IrClassDef | undefined = cls;
            x;
            x = x.base ? c.classes.get(x.base) : undefined
          )
            if (x.runtime === true || x.localCaptures !== undefined) return false;
          if (!cls.fields.every((f) => f.name.startsWith("%") || this.publishable(f.type, seen)))
            return false;
        }
        return true;
      }
      default:
        return false;
    }
  }
}

function describeSink(e: IrExpr): string {
  switch (e.kind) {
    case "dynFrom":
    case "dynObjLit":
    case "dynArrLit":
      return "dynamic (any or unknown) code";
    case "intrinsic":
      return `the runtime (${e.name})`;
    default:
      return `an operation scriptc does not follow (${e.kind})`;
  }
}
