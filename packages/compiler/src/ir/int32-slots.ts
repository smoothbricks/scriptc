import type {
  IrClassDef,
  IrExpr,
  IrFunction,
  IrGlobal,
  IrModule,
  IrStmt,
  IrType,
  SrcLoc,
} from "./ir.js";
import type { IrLibFn } from "./builtin-signatures.js";
import {
  analyzeIntegerRanges,
  INT32_RANGE,
  NON_NEGATIVE_INT32_RANGE,
  withinInt32,
  type IntegerRange,
  type IntegerRanges,
  type IntegerSlotFacts,
} from "./integer-ranges.js";
import {
  exprFunctionReference,
  FUNCTION_REFERENCE_KINDS,
  moduleFunctionReferences,
} from "./function-references.js";
import {
  eachTypedNodeOfKinds,
  hasMatchingExpr,
  type IrKindScan,
  type IrNodeIndex,
  type IrNodeKind,
} from "./node-index.js";
import { findInitializerBindings, withInitializerBindings } from "./initializer-bindings.js";
import {
  checkableInt32Allocations,
  int32ArrayGroups,
  int32ArrayKey,
  int32ArraySlot,
  int32ArrayStores,
} from "./int32-arrays.js";
import { functionDigestCached } from "./codec.js";
import {
  elementFactCacheKey,
  provenBytesFactsDigest,
  type CachedBoxGlobalEffect,
  type CachedCallArgEffect,
  type CachedFieldSetEffect,
  type Int32RangeTransferCache,
  type RangeTransferKeys,
  type RangeWorklistEffects,
} from "./int32-range-cache.js";
import { everyExprChild, everyStmtChild, everyStmtList } from "./traverse.js";
import { VirtualTargets } from "./virtual-targets.js";

/** Structural interface for optional per-function disk caching of
 * `dynamicFieldStores` candidate libCall flags (`EmitLocalFactsCache`). */
export interface DynamicFieldStoresLocalFactsCache {
  readonly verify: boolean;
  getHasCandidateDynLibCall(digest: string): boolean | null;
  setHasCandidateDynLibCall(digest: string, value: boolean): void;
}

/** Structural interface for optional per-function disk caching of
 * `analyzeInt32Slots` census summaries (`EmitLocalFactsCache`). */
export interface Int32CensusFact {
  readonly callNames: readonly string[];
  readonly callArities: readonly number[];
  readonly newClasses: readonly string[];
  readonly newArities: readonly number[];
  readonly varRefs: readonly string[];
  readonly fieldGets: readonly string[];
  readonly fieldIncDecs: readonly string[];
  readonly closures: readonly string[];
  readonly classRefCaptures: readonly string[];
  readonly unstableIds: readonly string[];
}

export interface CachedExposedClassesFactLike {
  readonly flags: number;
  readonly exposedClasses: readonly string[];
  readonly classRefNames: readonly string[];
  readonly ctorCalls: readonly string[];
}

export interface CachedFunctionCallFactsLike {
  readonly flags: number;
  readonly callees: readonly string[];
  readonly virtuals: readonly string[];
  readonly closures: readonly string[];
  readonly newClasses: readonly string[];
}

export interface Int32CensusLocalFactsCache {
  readonly verify: boolean;
  getInt32Census(digest: string): Int32CensusFact | null;
  setInt32Census(digest: string, fact: Int32CensusFact): void;
  getExposedClasses?(digest: string): CachedExposedClassesFactLike | null;
  setExposedClasses?(digest: string, fact: CachedExposedClassesFactLike): void;
  getCallFacts?(digest: string): CachedFunctionCallFactsLike | null;
  setCallFacts?(digest: string, fact: CachedFunctionCallFactsLike): void;
}

const EMPTY_STR_ARRAY_SLOTS: readonly string[] = [];
const EMPTY_NUM_ARRAY_SLOTS: readonly number[] = [];
const EMPTY_INT_RANGES: IntegerRanges = new Map();

/** Strictly function-local conservative check: whether `type` could possibly
 * contain a dynamic value (`dyn`, `jsval`, `caught`, or any `record`/`union`
 * that might transitively contain one) without consulting module tables. */
function mayBeDynishLocal(type: IrType): boolean {
  switch (type.kind) {
    case "dyn":
    case "jsval":
    case "caught":
    case "record":
    case "union":
      return true;
    case "array":
    case "set":
      return mayBeDynishLocal(type.elem);
    case "map":
      return mayBeDynishLocal(type.key) || mayBeDynishLocal(type.value);
    case "func": {
      if (mayBeDynishLocal(type.ret)) return true;
      for (let i = 0; i < type.params.length; i++) {
        if (mayBeDynishLocal(type.params[i]!)) return true;
      }
      return false;
    }
    case "promise":
      return mayBeDynishLocal(type.inner);
    case "generator":
      return (
        mayBeDynishLocal(type.yieldT) || mayBeDynishLocal(type.retT) || mayBeDynishLocal(type.nextT)
      );
    default:
      return false;
  }
}

/** Whether `value` is a literal the i32 field slot holds exactly: a signed
 * 32-bit value that is not -0. Shared by the storage analysis and the Int32
 * contract check, so both accept the same literals. */
export function int32Literal(value: number): boolean {
  return (
    Number.isInteger(value) &&
    value >= INT32_RANGE.min &&
    value <= INT32_RANGE.max &&
    !Object.is(value, -0)
  );
}

/** The storage slot an array-valued expression reads, as an
 * IrContracts.int32Elements key: a local or parameter
 * (`l:${function}\0${localId}`), a module global (`g:${globalId}`), a class
 * field family (`f:${family}`), a record field of every record of its shape
 * (`s:${shapeId}\0${field}`) or a direct call's result (`r:${callee}`),
 * looking through retypings of the same value. Null for anything else. */
export function int32ElementSlot(
  fnName: string,
  e: IrExpr,
  family: (className: string, field: string) => string | null,
): string | null {
  for (;;) {
    switch (e.kind) {
      case "upcast":
      case "downcast":
      case "unionNarrow":
      case "unionRetype":
        e = e.value;
        continue;
      case "varRef":
        return e.localId.startsWith("%g.") ? `g:${e.localId}` : `l:${fnName}\0${e.localId}`;
      case "fieldGet": {
        const key = family(e.className, e.field);
        return key === null ? null : `f:${key}`;
      }
      case "recordGet":
        return `s:${e.shapeId}\0${e.field}`;
      case "call":
        return `r:${e.callee}`;
      default:
        return null;
    }
  }
}

/** Whole-program int32 specialization of numeric storage.
 *
 * A class field typed `number` whose every write provably stores an int32
 * (never -0, never NaN, never a fraction or an out-of-range integer) can be
 * stored as an i32: reading it back as a double is exact, so every program
 * observation is unchanged. The same proof seeds parameters of functions
 * that are only ever called directly (every call site passes an int32) and
 * results of functions whose every return is an int32. The LLVM backend
 * passes those parameters and results as i32 on direct calls
 * (backend/llvm/int32-abi.ts); every other entry keeps the double ABI.
 *
 * The analysis is optimistic: every candidate slot starts as int32, each
 * function is analyzed by analyzeIntegerRanges under the current facts, and
 * any write the analysis cannot prove disqualifies its slot. Functions that
 * read a disqualified slot are analyzed again, until no write fails. At the
 * fixpoint every assumption was proven against every write.
 *
 * Writes the IR does not show disqualify a slot up front. Instances that
 * reach checked-dynamic code get live views whose runtime stores commit
 * back into the fields; a field of such a class stays a double when any
 * dynamic store in the program can name it (literal-keyed stores name one
 * property, every other store any property). Classes
 * with runtime-provided ancestors, fields under `++`/`--`, and parameters
 * of functions that escape as values, are constructed through class values,
 * or are virtual-dispatch targets are excluded as well. A generic
 * instantiation keeps the fields it declares as its own family, so its
 * number fields qualify like any class's. Library builds keep ordinary
 * storage: their instances cross a native boundary. Worker builds do not:
 * instances reach another thread only through postMessage/workerData, whose
 * dyn views read (and commit) fields like every other dynamic reader. Reads
 * are never
 * restricted: every reader (static code, dyn views, JSON, inspect) widens
 * the i32 exactly. */
/** Each analysis's per-class field-name sets, beside the instance rather
 * than on it: the sets are a lookup cache the analysis's transfer encoding
 * does not need, so they stay out of the encoded and compared state. The
 * IR's class defs hold every inherited field, so a chain of N classes
 * repeats O(N^2) field names; the sets let a family lookup test membership
 * in constant time instead of scanning the flattened list at every step. */
let fieldNameSets = new WeakMap<Int32Slots, Map<string, ReadonlySet<string>>>();

/** Releases all entries in `int32-slots.ts` WeakMaps so GC can reclaim dead
 * `Int32Slots` instances across embed sessions. */
export function clearInt32SlotsWeakMaps(): void {
  fieldNameSets = new WeakMap<Int32Slots, Map<string, ReadonlySet<string>>>();
}

export class Int32Slots {
  /** Field families (topmost declaring class and field) stored as i32. */
  private fields = new Set<string>();
  private readonly familyOf = new Map<string, string | null>();
  private paramFacts = new Map<string, Map<string, IntegerRange>>();
  private returns = new Set<string>();
  /** Results narrowed below their level (narrowSlotRanges). */
  private returnRanges = new Map<string, IntegerRange>();
  /** Captured-binding groups (one shared box) that hold an int32, and the
   * group of each `function\0local` member. */
  private boxes = new Set<string>();
  private boxGroupOf = new Map<string, string>();
  /** Field write values proven int32 by the final analysis. */
  provenWrites = new Set<IrExpr>();
  /** Owning function names of `provenWrites` (for O(1) emit-cache ordinal skipping). */
  provenWriteFunctions = new Set<string>();
  /** Functions some IR `call` or `new` reaches directly. */
  called = new Set<string>();
  /** Disqualified candidates and the first reason, for tests. */
  reasons = new Map<string, string>();
  /** Slots an Int32 contract pins (`field:`, `param:`, `ret:`, `box:` keys):
   * the contract check proved every write, so they are never dropped. */
  private pinned = new Set<string>();
  /** Int32 contract locals (`function\0localId`) and globals (`\0id`). */
  private int32Locals = new Set<string>();
  /** Module globals of type number whose every write the fixpoint proved
   * an int32 (`global:` keys). */
  private globals = new Set<string>();
  /** Number-array slots whose arrays hold only int32 elements (Int32[]
   * contracts, IrContracts.int32Elements keys). */
  private int32Elements = new Set<string>();
  /** Drops the analysis attempted on pinned slots. The contract check and
   * this analysis use the same range proofs, so this stays empty. */
  pinViolations: string[] = [];
  /** Parameter, return and box candidates (`param:`, `ret:`, `box:` keys)
   * still assumed to hold only non-negative int32s. The optimistic fixpoint
   * starts every unpinned candidate here and demotes it to int32 when a
   * write is an int32 that may be negative: `(x * 31 + n) % m` only proves
   * a result when x and n are known not to be negative. */
  private nonNegative = new Set<string>();

  /** The module functions each virtual call can run. */
  private dispatch: VirtualTargets;

  constructor(private readonly classes: ReadonlyMap<string, IrClassDef> = new Map()) {
    this.dispatch = new VirtualTargets([...classes.values()]);
  }

  /** Lightweight worker clone sharing all read-only sets/maps by pointer,
   * with fresh per-worker `familyOf` and `dispatch` caches. */
  cloneForWorker(): Int32Slots {
    const copy = new Int32Slots(this.classes);
    copy.fields = this.fields;
    copy.paramFacts = this.paramFacts;
    copy.returns = this.returns;
    copy.returnRanges = this.returnRanges;
    copy.boxes = this.boxes;
    copy.boxGroupOf = this.boxGroupOf;
    copy.provenWrites = this.provenWrites;
    copy.provenWriteFunctions = this.provenWriteFunctions;
    copy.called = this.called;
    copy.reasons = this.reasons;
    copy.pinned = this.pinned;
    copy.int32Locals = this.int32Locals;
    copy.globals = this.globals;
    copy.int32Elements = this.int32Elements;
    copy.pinViolations = this.pinViolations;
    copy.nonNegative = this.nonNegative;
    copy.int32Arrays = this.int32Arrays;
    copy.checkedInt32Arrays = this.checkedInt32Arrays;
    copy.dispatch = this.dispatch.cloneForWorker();
    return copy;
  }

  /** The names of every field the class def holds (own and inherited). */
  private fieldNames(className: string): ReadonlySet<string> {
    let cache = fieldNameSets.get(this);
    if (cache === undefined) fieldNameSets.set(this, (cache = new Map()));
    let names = cache.get(className);
    if (names === undefined) {
      const cls = this.classes.get(className);
      names = new Set(cls?.fields.map((f) => f.name) ?? []);
      cache.set(className, names);
    }
    return names;
  }

  /** The family key of a class field: the topmost class in the base chain
   * that declares a field of that name (all subclasses share its slot). */
  family(className: string, field: string): string | null {
    const cached = this.familyOf.get(`${className}\0${field}`);
    if (cached !== undefined) return cached;
    const first = this.classes.get(className);
    if (first === undefined || !this.fieldNames(className).has(field)) {
      this.familyOf.set(`${className}\0${field}`, null);
      return null;
    }
    // Walk up while each base still holds the field, recording the path:
    // every class on the path answers this same family, and its answer is
    // memoized once instead of walking the chain again for every field of
    // every subclass (the IR's class defs hold every inherited field).
    const path = [className];
    let owner = first;
    let result: string | null = null;
    for (;;) {
      const base = owner.base ? this.classes.get(owner.base) : undefined;
      if (base === undefined || !this.fieldNames(base.name).has(field)) {
        result = `${owner.name}\0${field}`;
        break;
      }
      const known = this.familyOf.get(`${base.name}\0${field}`);
      if (known !== undefined) {
        result = known;
        break;
      }
      path.push(base.name);
      owner = base;
    }
    for (const name of path) this.familyOf.set(`${name}\0${field}`, result);
    return result;
  }

  isField(className: string, field: string): boolean {
    if (this.fields.size === 0) return false;
    const family = this.family(className, field);
    return family !== null && this.fields.has(family);
  }

  /** The facts analyzeIntegerRanges may assume inside one function. */
  facts(fnName: string): IntegerSlotFacts {
    if (
      this.fields.size === 0 &&
      this.returns.size === 0 &&
      this.paramFacts.size === 0 &&
      this.boxes.size === 0 &&
      this.int32Locals.size === 0 &&
      this.globals.size === 0 &&
      this.int32Elements.size === 0
    )
      return {};
    const level = (key: string): IntegerRange =>
      this.nonNegative.has(key) ? NON_NEGATIVE_INT32_RANGE : INT32_RANGE;
    const result: IntegerSlotFacts = {
      field: (className, field) => (this.isField(className, field) ? INT32_RANGE : null),
      call: (callee) =>
        this.returns.has(callee) ? (this.returnRanges.get(callee) ?? level(`ret:${callee}`)) : null,
      dispatchTargets: (className, method) => this.dispatch.targets(className, method),
      boxed: (localId) => {
        const group = this.boxGroup(fnName, localId);
        return group !== null && this.boxes.has(group) ? level(`box:${group}`) : null;
      },
    };
    if (this.int32Locals.size > 0 || this.globals.size > 0)
      result.locals = (localId) =>
        this.int32Locals.has(`${fnName}\0${localId}`) || this.int32Locals.has(`\0${localId}`)
          ? INT32_RANGE
          : this.globals.has(localId)
            ? level(`global:${localId}`)
            : null;
    if (this.int32Elements.size > 0) {
      result.elements = (arr) => this.hasInt32Elements(fnName, arr);
      if (this.narrowedReads) result.narrowedReads = true;
    }
    const params = this.paramFacts.get(fnName);
    if (params)
      result.params =
        this.nonNegative.size === 0
          ? params
          : new Map(
              [...params].map(([id, range]) => {
                const key = `param:${fnName}\0${id}`;
                return [id, this.nonNegative.has(key) ? NON_NEGATIVE_INT32_RANGE : range];
              }),
            );
    return result;
  }

  /** Assume an unpinned candidate holds only non-negative int32s. */
  assumeNonNegative(key: string): void {
    if (!this.pinned.has(key)) this.nonNegative.add(key);
  }
  isNonNegative(key: string): boolean {
    return this.nonNegative.has(key);
  }
  /** Widen a non-negative candidate to int32; whether it was one. */
  demote(key: string): boolean {
    return this.nonNegative.delete(key);
  }
  isPinned(key: string): boolean {
    return this.pinned.has(key);
  }
  /** Zero-alloc check for whether module global `globalId` is proven int32
   * (either via an `Int32` contract or the whole-module int32 fixpoint). */
  isInt32Global(globalId: string): boolean {
    return this.int32Locals.has(`\0${globalId}`) || this.globals.has(globalId);
  }
  /** Zero-alloc access to the parameter map of `fnName` (use `paramRange` to
   * read the effective range including `nonNegative` narrowing). */
  paramEntries(fnName: string): ReadonlyMap<string, IntegerRange> | undefined {
    return this.paramFacts.get(fnName);
  }
  /** The range a parameter fact currently asserts, if it has one. */
  paramRange(fnName: string, localId: string): IntegerRange | null {
    const params = this.paramFacts.get(fnName);
    if (params === undefined) return null;
    const range = params.get(localId);
    if (range === undefined) return null;
    return this.nonNegative.size > 0 && this.nonNegative.has(`param:${fnName}\0${localId}`)
      ? NON_NEGATIVE_INT32_RANGE
      : range;
  }
  /** The range a result fact currently asserts, if it has one. */
  returnRange(fnName: string): IntegerRange | null {
    if (!this.returns.has(fnName)) return null;
    return (
      this.returnRanges.get(fnName) ??
      (this.nonNegative.has(`ret:${fnName}`) ? NON_NEGATIVE_INT32_RANGE : INT32_RANGE)
    );
  }
  /** Replace a parameter fact with a narrower proven range. */
  narrowParam(fnName: string, localId: string, range: IntegerRange): void {
    this.nonNegative.delete(`param:${fnName}\0${localId}`);
    this.addParam(fnName, localId, range);
  }
  /** Replace a result fact with a narrower proven range. */
  narrowReturn(fnName: string, range: IntegerRange): void {
    this.returnRanges.set(fnName, range);
  }

  boxGroup(fnName: string, localId: string): string | null {
    return this.boxGroupOf.get(`${fnName}\0${localId}`) ?? null;
  }

  /* ── construction (analyzeInt32Slots only) ── */

  pin(key: string): void {
    this.pinned.add(key);
  }
  isPinnedField(family: string): boolean {
    return this.pinned.has(`field:${family}`);
  }
  addInt32Local(key: string): void {
    this.int32Locals.add(key);
  }
  addGlobal(id: string): void {
    this.globals.add(id);
  }
  hasGlobal(id: string): boolean {
    return this.globals.has(id);
  }
  dropGlobal(id: string): boolean {
    this.nonNegative.delete(`global:${id}`);
    return this.globals.delete(id);
  }
  addInt32Elements(key: string): void {
    this.int32Elements.add(key);
  }
  dropInt32Elements(key: string): boolean {
    return this.int32Elements.delete(key);
  }
  hasInt32ElementSlot(key: string): boolean {
    return this.int32Elements.has(key);
  }
  /** Whether the module has int32 array candidates (the narrowedReads
   * range fact). */
  narrowedReads = false;
  /** Number arrays stored as int32 slots (int32ArrayKey keys: locals and
   * parameters as `function\0local`, globals as `\0global`): the module's
   * int32 array candidates whose every stored element, through every
   * binding that can hold the same array, the fixpoint proved an int32. */
  int32Arrays = new Set<string>();
  /** Local number arrays that may hold int32 slots with checked stores: the
   * candidates whose element stores the fixpoint proved exact integers but
   * not int32s, allocated only by fills that may be long. A fill of at least
   * CHECKED_INT32_MIN_LENGTH elements creates one with int32 slots and a
   * shorter one with doubles. Their elements give no int32 facts; compiled
   * accesses test the array's kind (once per innermost loop where they can,
   * backend/llvm/int32-kind-loops.ts), and a store that is not an int32
   * widens it first (scr_arr_widen_i32). */
  checkedInt32Arrays = new Set<string>();
  /** Whether every present element of the number array `arr` evaluates to
   * (read inside `fnName`) is an int32. */
  hasInt32Elements(fnName: string, arr: IrExpr): boolean {
    if (this.int32Elements.size === 0) return false;
    const key = int32ElementSlot(fnName, arr, (cls, field) => this.family(cls, field));
    return key !== null && this.int32Elements.has(key);
  }
  private refusePinned(key: string): boolean {
    if (!this.pinned.has(key)) return false;
    this.pinViolations.push(key);
    return true;
  }

  addBox(group: string, members: readonly string[]): void {
    this.boxes.add(group);
    for (const member of members) this.boxGroupOf.set(member, group);
  }
  dropBox(group: string): boolean {
    if (this.refusePinned(`box:${group}`)) return false;
    this.nonNegative.delete(`box:${group}`);
    return this.boxes.delete(group);
  }
  hasBox(group: string | null): boolean {
    return group !== null && this.boxes.has(group);
  }

  addField(family: string): void {
    this.fields.add(family);
  }
  dropField(family: string): boolean {
    if (this.refusePinned(`field:${family}`)) return false;
    return this.fields.delete(family);
  }
  hasFamily(family: string): boolean {
    return this.fields.has(family);
  }
  addParam(fnName: string, localId: string, range: IntegerRange = INT32_RANGE): void {
    let params = this.paramFacts.get(fnName);
    if (!params) this.paramFacts.set(fnName, (params = new Map()));
    params.set(localId, range);
  }
  dropParam(fnName: string, localId: string): boolean {
    if (this.refusePinned(`param:${fnName}\0${localId}`)) return false;
    this.nonNegative.delete(`param:${fnName}\0${localId}`);
    const params = this.paramFacts.get(fnName);
    if (!params?.delete(localId)) return false;
    if (params.size === 0) this.paramFacts.delete(fnName);
    return true;
  }
  hasParam(fnName: string, localId: string): boolean {
    return this.paramFacts.get(fnName)?.has(localId) ?? false;
  }
  addReturn(fnName: string): void {
    this.returns.add(fnName);
  }
  dropReturn(fnName: string): boolean {
    if (this.refusePinned(`ret:${fnName}`)) return false;
    this.nonNegative.delete(`ret:${fnName}`);
    this.returnRanges.delete(fnName);
    return this.returns.delete(fnName);
  }
  hasReturn(fnName: string): boolean {
    return this.returns.has(fnName);
  }
  get fieldCount(): number {
    return this.fields.size;
  }
  get returnCount(): number {
    return this.returns.size;
  }
  get paramCount(): number {
    let count = 0;
    for (const params of this.paramFacts.values()) count += params.size;
    return count;
  }

  /** The analysis as JSON, for a process that shares this module and its
   * node index (a forked one). Proven writes are numbered by their position
   * in `nodes`. Null when a proven write is not in the index. */
  encode(nodes: IrNodeIndex): string | null {
    const proven = nodes.expressionPositions(this.provenWrites);
    if (proven === null) return null;
    const data: Int32SlotsData = {
      fields: [...this.fields],
      familyOf: [...this.familyOf],
      paramFacts: [...this.paramFacts].map(([fn, params]) => [fn, [...params]]),
      returns: [...this.returns],
      returnRanges: [...this.returnRanges],
      boxes: [...this.boxes],
      boxGroupOf: [...this.boxGroupOf],
      provenWrites: proven,
      provenWriteFunctions: [...this.provenWriteFunctions],
      called: [...this.called],
      reasons: [...this.reasons],
      pinned: [...this.pinned],
      int32Locals: [...this.int32Locals],
      globals: [...this.globals],
      int32Elements: [...this.int32Elements],
      pinViolations: this.pinViolations,
      nonNegative: [...this.nonNegative],
      narrowedReads: this.narrowedReads,
      int32Arrays: [...this.int32Arrays],
      checkedInt32Arrays: [...this.checkedInt32Arrays],
    };
    return JSON.stringify(data);
  }

  /** The analysis `encode` wrote for `mod`, whose node index is `nodes`. */
  static decode(text: string, mod: IrModule, nodes: IrNodeIndex): Int32Slots {
    const data = JSON.parse(text) as Int32SlotsData;
    const slots = new Int32Slots(new Map((mod.classes ?? []).map((c) => [c.name, c])));
    for (const family of data.fields) slots.fields.add(family);
    for (const [key, family] of data.familyOf) slots.familyOf.set(key, family);
    for (const [fn, params] of data.paramFacts) slots.paramFacts.set(fn, new Map(params));
    for (const fn of data.returns) slots.returns.add(fn);
    for (const [fn, range] of data.returnRanges) slots.returnRanges.set(fn, range);
    for (const group of data.boxes) slots.boxes.add(group);
    for (const [member, group] of data.boxGroupOf) slots.boxGroupOf.set(member, group);
    for (const node of nodes.expressionsAt(data.provenWrites)) slots.provenWrites.add(node);
    if (data.provenWriteFunctions !== undefined) {
      for (const fn of data.provenWriteFunctions) slots.provenWriteFunctions.add(fn);
    } else if (slots.provenWrites.size > 0) {
      for (const fn of mod.functions) slots.provenWriteFunctions.add(fn.name);
    }
    for (const fn of data.called) slots.called.add(fn);
    for (const [key, why] of data.reasons) slots.reasons.set(key, why);
    for (const key of data.pinned) slots.pinned.add(key);
    for (const key of data.int32Locals) slots.int32Locals.add(key);
    for (const id of data.globals) slots.globals.add(id);
    for (const key of data.int32Elements) slots.int32Elements.add(key);
    slots.pinViolations.push(...data.pinViolations);
    for (const key of data.nonNegative) slots.nonNegative.add(key);
    slots.narrowedReads = data.narrowedReads;
    for (const key of data.int32Arrays) slots.int32Arrays.add(key);
    for (const key of data.checkedInt32Arrays) slots.checkedInt32Arrays.add(key);
    return slots;
  }

  /** Every fact, in a canonical order, with each proven write as its
   * position in `mod` (function index, then walk order): two analyses of
   * equal modules hold the same facts when their summaries are equal. */
  summary(mod: IrModule): string {
    const sorted = (values: readonly string[] | Set<string>): string =>
      (values instanceof Set ? Array.from(values) : values.slice()).sort().join(",");
    const lines = [
      `fields ${sorted(this.fields)}`,
      `params ${sorted([...this.paramFacts].flatMap(([fn, params]) => [...params].map(([id, r]) => `${fn}\0${id}=${r.min}:${r.max}`)))}`,
      `returns ${sorted(this.returns)}`,
      `returnRanges ${sorted([...this.returnRanges].map(([fn, r]) => `${fn}=${r.min}:${r.max}`))}`,
      `boxes ${sorted(this.boxes)}`,
      `boxGroups ${sorted([...this.boxGroupOf].map(([member, group]) => `${member}=${group}`))}`,
      `called ${sorted(this.called)}`,
      `pinned ${sorted(this.pinned)}`,
      `int32Locals ${sorted(this.int32Locals)}`,
      `globals ${sorted(this.globals)}`,
      `int32Elements ${sorted(this.int32Elements)}`,
      `nonNegative ${sorted(this.nonNegative)}`,
      `pinViolations ${sorted(this.pinViolations)}`,
      `narrowedReads ${this.narrowedReads}`,
      `int32Arrays ${sorted(this.int32Arrays)}`,
      `checkedInt32Arrays ${sorted(this.checkedInt32Arrays)}`,
    ];
    const positions: string[] = [];
    mod.functions.forEach((fn, f) => {
      let at = 0;
      everyStmtList(fn.body, {
        expr: (e) => {
          if (this.provenWrites.has(e)) positions.push(`${f}:${at}`);
          at++;
          return true;
        },
        stmt: () => {
          at++;
          return true;
        },
      });
    });
    lines.push(`provenWrites ${this.provenWrites.size} ${positions.join(",")}`);
    return lines.join("\n");
  }
}

/** Int32Slots as plain data (Int32Slots.encode). */
interface Int32SlotsData {
  fields: string[];
  familyOf: [string, string | null][];
  paramFacts: [string, [string, IntegerRange][]][];
  returns: string[];
  returnRanges: [string, IntegerRange][];
  boxes: string[];
  boxGroupOf: [string, string][];
  provenWrites: number[];
  provenWriteFunctions?: string[];
  called: string[];
  reasons: [string, string][];
  pinned: string[];
  int32Locals: string[];
  globals: string[];
  int32Elements: string[];
  pinViolations: string[];
  nonNegative: string[];
  narrowedReads: boolean;
  int32Arrays: string[];
  checkedInt32Arrays: string[];
}

const DYN_KINDS = new Set<IrType["kind"]>(["dyn", "jsval", "caught"]);
/** Expressions that hand their operands (or produce results) to runtime
 * helpers, reflection, promises or other code the IR does not show. */
const BOUNDARY_KINDS = new Set<IrExpr["kind"]>([
  "libCall",
  "intrinsic",
  "jsonStringify",
  "ffiCall",
  "dynCall",
  "dynInvoke",
  "dynFrom",
  "dynCheck",
  "dynObjLit",
  "dynArrLit",
  "caughtToDyn",
  "caughtNarrow",
  "caughtCheck",
]);
/** Runtime helpers that receive dynamic values but never store a property
 * into a live class capsule (verified against the runtime's call graph:
 * none of them reaches scr_dyn_typed_ref_commit with a caller-supplied
 * target). Any other helper that receives a dynamic value may store any
 * property, except literal-keyed `dyn.keySet`/`dyn.keyDelete`. */
const DYN_READ_ONLY = new Set<IrLibFn>([
  // enterWith keeps the store's value in a new context table and drops the
  // table it replaces.
  "als.enterWith",
  "arrayBuffer.is",
  "arrayBuffer.isView",
  "arrayBuffer.new",
  "arrayBuffer.viewF16",
  "arrayBuffer.viewF32",
  "arrayBuffer.viewF64",
  "arrayBuffer.viewI16",
  "arrayBuffer.viewI32",
  "arrayBuffer.viewI8",
  "arrayBuffer.viewU16",
  "arrayBuffer.viewU32",
  "arrayBuffer.viewU8",
  "arrayBuffer.viewU8C",
  // A DataView over a buffer: the buffer is checked, the offset and the
  // length are converted with dyn.toNumberCoerce's helper.
  "arrayBuffer.viewDV",
  "date.nativeNew",
  "date.nativeNewFields",
  "date.nativeNewValue",
  "date.argumentsTime",
  // `await` of a checked value (scr_await_dyn_value and its coroutine and
  // WASI forms): a promise is awaited and its payload read; any other value
  // takes one microtask turn and comes back as it is. No `then` is looked
  // up and nothing is stored.
  "async.awaitDyn",
  // The dynamic operators run the ToPrimitive and coercion helpers of
  // dyn.compare, dyn.numberConstructor and dyn.toStringCoerce, then build a
  // fresh number, string or bigint. dyn.increment steps dyn.toNumeric's result.
  "dyn.add",
  "dyn.arithmetic",
  "dyn.arrAt",
  "dyn.arrLen",
  "dyn.bagGet",
  "dyn.bitwise",
  "dyn.classCase",
  "dyn.classHash",
  "dyn.classValueHash",
  "dyn.compare",
  // Adoption reads the native value it was built into and turns shared
  // source nodes into capsules of it; it stores no property into a capsule.
  "dyn.declAdopt",
  "dyn.adoptShared",
  "dyn.adoptable",
  "dyn.forInKeyStrings",
  "dyn.forInKeys",
  "dyn.forInStable",
  // A property's descriptor is a fresh object built from a lookup: of an
  // instance's view, of a function's table, of an object's entry, or the
  // answer of a proxy's trap.
  "dyn.getOwnPropertyDescriptor",
  "dyn.getOwnPropertyNames",
  "dyn.getPrototype",
  "dyn.classTestPrototype",
  "dyn.hasKey",
  // The computed forms convert the key with dyn.toStringCoerce's helpers
  // and then run dyn.in or dyn.hasOwn; a symbol key is looked up in the
  // value's view or asked of its island.
  "dyn.hasKeyComputed",
  "dyn.hasOwn",
  "dyn.hasOwnComputed",
  "dyn.in",
  "dyn.inheritsErrorPrototype",
  // Object.isFrozen reads the integrity flags of a value, of an instance's
  // view or of a handle's property table.
  "dyn.isFrozen",
  "dyn.increment",
  "dyn.negate",
  // TextEncoder.encode's USVString conversion (scr_text_encode_input):
  // undefined reads as "", every other value through ToString; it builds a
  // new string and stores nothing.
  "text.encodeInput",
  "dyn.iterator",
  "dyn.iteratorCanStep",
  "dyn.iteratorResult",
  "dyn.iteratorStep",
  "dyn.iteratorStepDone",
  "dyn.arrayIterFast",
  "dyn.arrayIterResume",
  "dyn.arrayIterAt",
  "dyn.arrayIterDone",
  "dyn.collectionIteratorIndex",
  "dyn.mapSeedEntries",
  "dyn.mapSeedEntry",
  "dyn.nameClassPrototype",
  "dyn.numberConstructor",
  "dyn.objCreate",
  "dyn.objEntries",
  "dyn.objEntryPairs",
  "dyn.objKeyStrings",
  "dyn.objKeys",
  "dyn.objValues",
  // Object.values consumed as a native list: a record's or a data-only
  // object's values are read in place, anything else through dyn.objValues.
  "dyn.objValueList",
  // `instanceof` a built-in error class: a lookup of the value among the
  // error views and a comparison of two class ranges.
  "dyn.errInstanceof",
  "dyn.objectTag",
  "dyn.ownKeys",
  "dyn.packPush",
  "dyn.packPushSpread",
  // Object.is: a comparison of two numbers, or dyn.compare's strict
  // equality.
  "dyn.sameValue",
  // The plain ToString of a value proven not to be an Error runs the same
  // runtime function as dyn.stringConstructor.
  "string.constructor",
  "dyn.stringConstructor",
  "dyn.this",
  "dyn.toNumberCoerce",
  "dyn.toNumeric",
  "dyn.toString",
  "dyn.toStringCoerce",
  "dyn.typedRefIs",
  "dyn.typedRefBrandIs",
  "dyn.typedRefKeyIs",
  "dyn.typeof",
  // error.ctorOptions runs scr_error_init_options, the initializer
  // error.newOptions also runs: it stamps the receiver's runtime-owned
  // error prefix and reads `options.cause`.
  "error.ctorOptions",
  "error.new",
  "error.newOptions",
  // AbortController / AbortSignal handle accessors and status predicates
  // verified against scr_fetch.c: never mutate a typed-ref capsule or reach
  // scr_dyn_typed_ref_commit. (Abort listeners are compiled module functions
  // already scanned independently by dynamicFieldStores.)
  "abort.controllerAbort",
  "abort.controllerSignal",
  "abort.signalAborted",
  "abort.signalIs",
  "abort.signalOnAbort",
  "abort.signalReason",
  "abort.signalThrowIfAborted",
  // Fetch handle reads, RequestInit/HeadersInit builders, body collectors,
  // and type predicates verified against scr_fetch.c: none mutates a
  // caller-supplied typed-ref capsule or reaches scr_dyn_typed_ref_commit.
  "fetch.headersBuilderAdd",
  "fetch.headersBuilderNew",
  "fetch.requestInit",
  "fetch.responseArrayBuffer",
  "fetch.responseBlob",
  "fetch.responseBody",
  "fetch.responseBodyUsed",
  "fetch.responseBytes",
  "fetch.responseHeaders",
  "fetch.responseJson",
  "fetch.responseOk",
  "fetch.responseRedirected",
  "fetch.responseStatus",
  "fetch.responseStatusText",
  "fetch.responseText",
  "fetch.responseType",
  "fetch.responseUrl",
  "fetch.start",
  "fetch.streamIs",
  "fetch.webIs",
  // Verified read-only URL helpers (scr_url.c: scr_url_checked_to_path only
  // reads URL handle or string; scr_url_create_object_url only reads Blob/File
  // handle; zero property lookups or caller mutations).
  "url.createObjectURL",
  "url.fileURLToPathChecked",
  "fs.utimesSync",
  // Pure OS fs calls verified free of JS execution (no scr_dyn_call,
  // scr_dyn_obj_read_receiver, or scr_dyn_string_coerce_js_held on non-error
  // paths; verified against scr_bytes_io.c, scr_builtin_values.c, scr_lib.c).
  // Excluded:
  // - fs.cpSync (options.filter via scr_dyn_call)
  // - fs.readFileSync{Dyn,StrOpts,BytesOpts} (options.buffer via scr_dyn_call)
  // - fs.readlinkSync{,Str,Buffer} (options getter; handled conditionally in
  //   isReadOnlyFsCall when path is string|Buffer and options is primitive)
  // - fs.statfsSync, fs.{,l,f}statSyncDyn (options getter via scr_fs_cb_option)
  // - fs.realpathValue, fs.symlinkSync (scr_dyn_string_coerce_js_held)
  // - fs.existsSyncValue (warning listener via scr_dyn_call)
  "fs.linkSync",
  "fs.statsFromDyn",
  "fs.statsFromDynOpt",
  "fs.fchmodSyncDyn",
  "fs.futimesSync",
  "fs.lutimesSync",
  "fs.openNumericDynSync",
  "fs.openDynSync",
  "fs.openModeDynSync",
  "fs.openNativeDynSync",
  "fs.ftruncateSyncDyn",
  "fs.closeSyncDyn",
  "fs.fsyncSyncDyn",
  "fs.fdatasyncSyncDyn",
  "fs.fchownSyncDyn",
  // Buffer.prototype members read as values: a lookup by key.
  "buffer.prototypeMember",
  "buffer.prototypeObject",
  // Buffer.from(value, offset[, length]) over checked values: an
  // ArrayBuffer's view after Node's offset and length conversions, or a copy
  // of a string, array-like or typed array's values.
  "buffer.poolFromDynOffset",
  "buffer.poolFromDynRange",
  "insp.dyn",
  "insp.dynS",
  // util.format and util.inspect over checked values: the inspect walk and
  // the format conversions read them; insp.registerCustom keeps a class's
  // custom inspect thunk in the runtime's registry.
  "insp.customIsSelf",
  "insp.customResult",
  "insp.format",
  "insp.formatList",
  "insp.formatPrimitives",
  "insp.formatSpecifiesDyn",
  "insp.formatWithOptions",
  "insp.inspect",
  "insp.inspectValue",
  "insp.registerCustom",
  "insp.dynFormatS",
  "insp.dynHidden",
  // The dynamic-tier operators run their dyn twins (scr_js_value.c); the
  // conversions move a value between dyn and jsval, and js.toF64 is
  // dynCheck's number check.
  "dyn.toNumberOrNaN",
  "js.toNumberOrNaN",
  "js.add",
  "js.arithmetic",
  "js.bitwise",
  "js.compare",
  "js.fromDyn",
  "js.increment",
  "js.negate",
  "js.toDyn",
  "js.toF64",
  "js.toNumberCoerce",
  "js.toNumeric",
  "js.typeof",
  "json.stringifyReplacer",
  "json.stringifyValue",
  "num.toStringRadix",
  // Process event listeners (signals, uncaughtException, unhandledRejection,
  // rejectionHandled, warning): the runtime keeps the callback and calls it
  // with fresh event values; off compares callbacks by identity.
  "process.offRejectionHandled",
  "process.offSignal",
  "process.offUncaughtException",
  "process.offUnhandledRejection",
  "process.offWarning",
  "process.offWorker",
  "process.onRejectionHandled",
  "process.onSignal",
  "process.onUncaughtException",
  "process.onUnhandledRejection",
  "process.onWarning",
  "process.onWorker",
  // A record link keeps and answers native records (record-links.ts).
  "record.link",
  "record.linkIs",
  "record.linkSource",
  "record.sourceShare",
  // String replace with a replacement value: a function is called with
  // fresh strings, numbers and a fresh groups object, and its result is
  // converted with dyn.toStringCoerce's helpers; any other value is
  // converted the same way and used as the template.
  "regex.replaceCallback",
  "sharedArrayBuffer.is",
  "sharedArrayBuffer.new",
  "text.decodeStream",
  // TextEncoder.encode's input conversion: "" for undefined, else ToString
  // through the same coercion dyn.toString lowers to; it stores no property.
  "text.encodeInput",
  // A weak collection's constructor reads its seed with the helpers of
  // dyn.mapSeedEntries, dyn.mapSeedEntry and dyn.arrAt, and keeps the
  // identity of each key in its table: it stores no property into a key or
  // a value.
  "weakMap.new",
  "weakSet.new",
  // A WeakRef keeps its target and answers it from deref: the target gets a
  // reference count, but no property.
  "weakRef.new",
  "weakRef.is",
  "worker.new",
]);
/** Runtime helpers that do nothing with their dynamic arguments but call
 * one of them, at the argument position given, with the others: the call is
 * a store only if the callee stores. A callee that is a function of this
 * module is walked like every other function, so its stores are counted
 * where they are written. */
const DYN_CALLS_ARGUMENT = new Map<IrLibFn, number>([
  // AsyncLocalStorage's run and exit: the store's value is kept in a
  // context table for the duration of the call.
  ["als.run", 2],
  ["als.exitRun", 1],
]);

/** The path a `provenArrayValue` proof is following, plus the answers it has
 * already established. fieldStores/localDefs are fixed before the proof runs,
 * and dynamicallyWritten does not change during it, so a completed local's or
 * field's answer is reused on every other path that reaches it: a field-store
 * DAG whose layers share the preceding field is checked once per field instead
 * of once per path. The two `seen` sets stop a cyclic store or definition graph
 * from recursing forever, and stay separate (as do the two answer maps) because
 * a local id and a field name are different namespaces. `cuts` counts the
 * visits that hit the in-progress path (a cyclic store graph); an answer that
 * depended on such a visit is path-specific and is not memoized. */
interface ProvenArrayProof {
  readonly seenLocals: Set<string>;
  readonly seenFields: Set<string>;
  readonly completedLocals: Map<string, boolean>;
  readonly completedFields: Map<string, boolean>;
  cuts: number;
}
/** A fresh proof state for one array-length receiver. */
function newProvenArrayProof(): ProvenArrayProof {
  return {
    seenLocals: new Set(),
    seenFields: new Set(),
    completedLocals: new Map(),
    completedFields: new Map(),
    cuts: 0,
  };
}
/** Whether a checked-dynamic expression is proven, from the store sites the module shows, to hold a
 * real array at run time: a fresh array literal, a local assigned once from such a value, or a
 * class field every static and dynamic store to which is such a value. A declared or asserted
 * array type is not evidence of a runtime array — such a value can hold a class instance that
 * arrived through `any`, whose `.length` write is an ordinary property write and so needs the
 * class's property bag. */
function provenArrayValue(
  expr: IrExpr,
  fieldStores: ReadonlyMap<string, readonly IrExpr[]>,
  localDefs: ReadonlyMap<string, readonly IrExpr[]>,
  dynamicallyWritten: ReadonlySet<string> | null,
  proof: ProvenArrayProof,
): boolean {
  switch (expr.kind) {
    case "dynArrLit":
    case "arrayLit":
      return true;
    case "dynFrom":
      // A conversion alone does not prove the value is an array: follow the converted
      // expression to a construction site.
      return provenArrayValue(expr.value, fieldStores, localDefs, dynamicallyWritten, proof);
    case "downcast":
    case "unionNarrow":
      // These keep the value's identity; whether that value is an array is decided below.
      return provenArrayValue(expr.value, fieldStores, localDefs, dynamicallyWritten, proof);
    case "varRef": {
      const completed = proof.completedLocals.get(expr.localId);
      if (completed !== undefined) return completed;
      // A parameter has no definition in the body, and a local written twice could
      // hold the other value at the store.
      const defs = localDefs.get(expr.localId);
      if (defs === undefined || defs.length !== 1) {
        proof.completedLocals.set(expr.localId, false);
        return false;
      }
      // A local already on the path closes a definition cycle, which proves nothing.
      if (proof.seenLocals.has(expr.localId)) {
        proof.cuts++;
        return false;
      }
      const cutsBefore = proof.cuts;
      proof.seenLocals.add(expr.localId);
      const proven = provenArrayValue(defs[0]!, fieldStores, localDefs, dynamicallyWritten, proof);
      proof.seenLocals.delete(expr.localId);
      // A proof that consulted the in-progress path is path-specific (the
      // local or field is assumed non-array only while it is being visited);
      // one that never did is fixed by the module's store sites.
      if (proof.cuts === cutsBefore) proof.completedLocals.set(expr.localId, proven);
      return proven;
    }
    case "fieldGet": {
      // A completed field is answered from the memo: its stores do not change
      // during a proof, and a repeated subtree would otherwise be rechecked on
      // every path that reaches it.
      const completed = proof.completedFields.get(expr.field);
      if (completed !== undefined) return completed;
      // A dynamic store can replace the field regardless of its declared type, and a
      // store naming that field from any class reaches the same member through a base
      // or subclass view: merge the stores of the name across the module.
      if (dynamicallyWritten === null || dynamicallyWritten.has(expr.field)) {
        proof.completedFields.set(expr.field, false);
        return false;
      }
      const stores = fieldStores.get(expr.field);
      if (stores === undefined || stores.length === 0) {
        proof.completedFields.set(expr.field, false);
        return false;
      }
      // A field already on the path closes a store cycle, which proves nothing.
      if (proof.seenFields.has(expr.field)) {
        proof.cuts++;
        return false;
      }
      const cutsBefore = proof.cuts;
      proof.seenFields.add(expr.field);
      const proven = stores.every((value) =>
        provenArrayValue(value, fieldStores, localDefs, dynamicallyWritten, proof),
      );
      proof.seenFields.delete(expr.field);
      if (proof.cuts === cutsBefore) proof.completedFields.set(expr.field, proven);
      return proven;
    }
    default:
      return false;
  }
}

/** Whether a callee handed to a runtime helper is a function of this module
 * boxed where it is written. An adapter closure holds a boxed function of
 * unknown origin, and any other expression can hold a built-in or a
 * function of an island. */
const compiledCallee = (callee: IrExpr | undefined): boolean =>
  callee?.kind === "dynFrom" && callee.value.kind === "closure" && callee.value.adapts !== true;
/** The node kinds each walk below reads. */
const LIB_CALL_KINDS: readonly IrNodeKind[] = ["libCall"];
const CALL_FACT_KINDS: readonly IrNodeKind[] = [
  ...FUNCTION_REFERENCE_KINDS,
  "virtualCall",
  "instanceOfValue",
  "varRef",
  "assignExpr",
  "incDec",
  "classRef",
  "varDecl",
  "assign",
  "forOf",
];
const CENSUS_KINDS: readonly IrNodeKind[] = [
  "call",
  "new",
  "varRef",
  "fieldGet",
  "fieldIncDec",
  "closure",
  "classRef",
  "incDec",
  "forOf",
  "tryCatch",
];
const CENSUS_KINDS_NO_VARREF: readonly IrNodeKind[] = [
  "call",
  "new",
  "fieldGet",
  "fieldIncDec",
  "closure",
  "classRef",
  "incDec",
  "forOf",
  "tryCatch",
];
const DECLARATION_KINDS: readonly IrNodeKind[] = ["varDecl"];
const CANDIDATE_WRITE_KINDS: readonly IrNodeKind[] = [
  "assign",
  "varDecl",
  "fieldSet",
  "return",
  "call",
  "new",
  "assignExpr",
];
const CALL_KINDS: readonly IrNodeKind[] = ["call", "new"];
const CALL_ONLY_KINDS: readonly IrNodeKind[] = ["call"];
const DYNAMIC_FIELD_DEF_KINDS: readonly IrNodeKind[] = [
  "fieldSet",
  "varDecl",
  "assign",
  "assignExpr",
];
const SLOT_WRITE_KINDS: readonly IrNodeKind[] = ["return", "call", "new"];
const NARROW_WRITE_KINDS: readonly IrNodeKind[] = ["assign", "varDecl", "fieldSet", "assignExpr"];
const FIELD_SET_KINDS: readonly IrNodeKind[] = ["fieldSet"];
const WRITTEN_LOCAL_KINDS: readonly IrNodeKind[] = [
  "assign",
  "forOf",
  "tryCatch",
  "assignExpr",
  "incDec",
];
const SINGLE_DEF_KINDS: readonly IrNodeKind[] = [
  "varDecl",
  "assign",
  "forOf",
  "tryCatch",
  "assignExpr",
  "incDec",
];

/** Visits the nodes of `fn` in walk order; with `scan`, only those of its
 * kinds, read from the module's node index (the visitors must ignore the
 * other kinds). */
function alwaysTrueExpr(_e: IrExpr): boolean {
  return true;
}

function alwaysTrueStmt(_s: IrStmt): boolean {
  return true;
}

function walkFunction(
  fn: IrFunction,
  scan: IrKindScan | undefined,
  visit: { expr?: (e: IrExpr) => void; stmt?: (s: IrStmt) => void },
): void {
  if (scan !== undefined) {
    if (scan.index.lacksKinds(fn, scan)) return;
    const onExpr = visit.expr;
    const onStmt = visit.stmt;
    let ok: boolean;
    if (onExpr !== undefined && onStmt !== undefined) {
      ok = scan.index.visitTyped(fn, scan, onExpr, onStmt);
    } else if (onExpr !== undefined) {
      ok = scan.index.visitExprs(fn, scan, onExpr);
    } else if (onStmt !== undefined) {
      ok = scan.index.visitStmts(fn, scan, onStmt);
    } else {
      return;
    }
    if (ok) return;
  }
  const onExpr = visit.expr;
  const onStmt = visit.stmt;
  everyStmtList(fn.body, {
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

/** One store a runtime view commits back into an instance's native field
 * slots. */
export interface DynamicStoreSite {
  /** The function whose body holds the store. */
  fn: string;
  /** The store call, for diagnostics. */
  loc: SrcLoc;
  /** The IR operation or runtime helper performing the dynamic store. */
  op: string;
  /** The field names the store can write, or null for any field (a key the
   * program does not spell). */
  names: ReadonlySet<string> | null;
  /** The value the store writes when the call carries it as one argument
   * (`dyn.keySet`, `dyn.keySetComputed`, `dyn.arrayLengthSet`); null when
   * the IR does not name it (a delete, a helper that stores into an
   * argument), which no int32 proof can cover. */
  value: IrExpr | null;
}

/** The class field names that runtime stores through live dynamic views
 * (typed-ref capsules) can write: every name when `all` (a dynamic store
 * whose key is not a literal), otherwise the
 * literal keys of `dyn.keySet`/`dyn.keyDelete`. A view commits a store back
 * into the instance's native field slots, which the IR does not show. */
export interface DynamicFieldStores {
  all: boolean;
  names: Set<string>;
  /** Every store, with the value it writes where the IR names one. */
  sites: DynamicStoreSite[];
}

/** Computes DynamicFieldStores with one walk of every function. Analyses of
 * the same module accept the result so the emitter walks the module once. */
export function dynamicFieldStores(
  mod: IrModule,
  records = new Map((mod.records ?? []).map((r) => [r.id, r])),
  unions = new Map((mod.unions ?? []).map((u) => [u.id, u])),
  nodes?: IrNodeIndex,
  localFactsCache?: DynamicFieldStoresLocalFactsCache,
): DynamicFieldStores {
  const dynTypes = new Map<IrType, boolean>();
  const dynNamed = new Map<string, boolean>();
  const dynish = (type: IrType): boolean => {
    switch (type.kind) {
      case "dyn":
      case "jsval":
      case "caught":
        return true;
      case "array":
      case "set":
      case "map":
      case "func":
      case "promise":
      case "generator":
      case "record":
      case "union":
        break;
      default:
        return false;
    }
    const cached = dynTypes.get(type);
    if (cached !== undefined) return cached;
    let result = false;
    if (type.kind === "record" || type.kind === "union") {
      const named = type.kind === "record" ? `r:${type.shapeId}` : `u:${type.unionId}`;
      const known = dynNamed.get(named);
      if (known !== undefined) return known;
      dynNamed.set(named, false);
      if (type.kind === "record") {
        const rec = records.get(type.shapeId);
        if (rec !== undefined) {
          for (let i = 0; i < rec.fields.length; i++) {
            if (dynish(rec.fields[i]!.type)) {
              result = true;
              break;
            }
          }
          if (!result && rec.indexValue !== undefined) result = dynish(rec.indexValue);
        }
      } else {
        const arms = unions.get(type.unionId)?.arms;
        if (arms !== undefined) {
          for (let i = 0; i < arms.length; i++) {
            if (dynish(arms[i]!)) {
              result = true;
              break;
            }
          }
        }
      }
      dynNamed.set(named, result);
    } else {
      switch (type.kind) {
        case "array":
        case "set":
          result = dynish(type.elem);
          break;
        case "map":
          result = dynish(type.key) || dynish(type.value);
          break;
        case "func": {
          result = dynish(type.ret);
          if (!result) {
            for (let i = 0; i < type.params.length; i++) {
              if (dynish(type.params[i]!)) {
                result = true;
                break;
              }
            }
          }
          break;
        }
        case "promise":
          result = dynish(type.inner);
          break;
        case "generator":
          result = dynish(type.yieldT) || dynish(type.retT) || dynish(type.nextT);
          break;
      }
    }
    dynTypes.set(type, result);
    return result;
  };
  const dynWritten = new Set<string>();
  const arrayLengthStores: {
    fn: string;
    loc: SrcLoc;
    receiver: IrExpr;
    value: IrExpr | null;
  }[] = [];
  const sites: DynamicStoreSite[] = [];
  let dynWritesAll = false;
  // An all-name store whose value no proof can name keeps every field from
  // the i32 store: later stores add nothing, so the walk stops there.
  let unprovableAll = false;
  let singleDefLookup: ReturnType<typeof createSingleDefLookup> | null = null;
  let plainDispatchCache: ReturnType<typeof plainDynObjectDispatch> | null = null;
  const getSingleDefIn = (): ReturnType<typeof createSingleDefLookup> =>
    (singleDefLookup ??= createSingleDefLookup(nodes));
  const getPlainDispatch = (): ReturnType<typeof plainDynObjectDispatch> =>
    (plainDispatchCache ??= plainDynObjectDispatch(mod, getSingleDefIn(), nodes));
  const singleDefIn = (fn: IrFunction, id: string): IrExpr | undefined => getSingleDefIn()(fn, id);
  const isFreshPlainDynObject = (expr: IrExpr | undefined, fn: IrFunction): boolean =>
    getPlainDispatch().isFreshPlainDynObject(expr, fn);
  // Primitive null/undefined cannot hold a live class capsule (scr_fs_* rejects
  // them with TypeError before inspecting any object properties).
  const isNullishType = (t: IrType): boolean => t.kind === "undefinedT" || t.kind === "nullT";
  const isStringOrNullishType = (t: IrType): boolean =>
    t.kind === "string" || t.kind === "undefinedT" || t.kind === "nullT";
  const isStringOrBytesU8OrNullishType = (t: IrType): boolean =>
    t.kind === "string" ||
    (t.kind === "bytes" && t.elem === "u8") ||
    t.kind === "undefinedT" ||
    t.kind === "nullT";
  const isPrimitiveFsOptionType = (t: IrType): boolean =>
    t.kind === "string" || t.kind === "undefinedT" || t.kind === "nullT";
  const isPrimitivePropertyKeyType = (t: IrType): boolean =>
    t.kind === "string" ||
    t.kind === "f64" ||
    t.kind === "bool" ||
    t.kind === "undefinedT" ||
    t.kind === "nullT";
  const typeMatches = (
    type: IrType,
    leaf: (t: IrType) => boolean,
    seen = new Set<string>(),
  ): boolean => {
    if (leaf(type)) return true;
    if (type.kind === "union") {
      if (seen.has(type.unionId)) return false;
      seen.add(type.unionId);
      const arms = unions.get(type.unionId)?.arms;
      return (
        arms !== undefined && arms.length > 0 && arms.every((arm) => typeMatches(arm, leaf, seen))
      );
    }
    return false;
  };
  const exprMatchesType = (
    expr: IrExpr | undefined,
    fn: IrFunction,
    leaf: (t: IrType) => boolean,
    depth = 0,
  ): boolean => {
    if (expr === undefined) return false;
    if (typeMatches(expr.type, leaf)) return true;
    if (depth >= 8) return false;
    switch (expr.kind) {
      case "dynFrom":
      case "upcast":
      case "downcast":
      case "unionNarrow":
      case "unionRetype":
      case "unionWrap":
      case "assignExpr":
        return exprMatchesType(expr.value, fn, leaf, depth + 1);
      case "seqExpr":
        return exprMatchesType(expr.result, fn, leaf, depth + 1);
      case "optChain":
        return exprMatchesType(expr.body, fn, leaf, depth + 1);
      case "ternary":
        return (
          exprMatchesType(expr.then, fn, leaf, depth + 1) &&
          exprMatchesType(expr.else_, fn, leaf, depth + 1)
        );
      case "logical":
      case "nullish":
      case "orDefault":
        return (
          exprMatchesType(expr.left, fn, leaf, depth + 1) &&
          exprMatchesType(expr.right, fn, leaf, depth + 1)
        );
      case "libCall":
        if (expr.fn === "dyn.undef") return leaf({ kind: "undefinedT" });
        if (expr.fn === "dyn.null") return leaf({ kind: "nullT" });
        return (
          (expr.fn === "js.toDyn" || expr.fn === "js.fromDyn") &&
          exprMatchesType(expr.args[0], fn, leaf, depth + 1)
        );
      case "varRef": {
        const def = singleDefIn(fn, expr.localId);
        return def !== undefined && exprMatchesType(def, fn, leaf, depth + 1);
      }
      default:
        return false;
    }
  };
  const mutatesOnlyFreshPlainDynObject = (
    expr: IrExpr & { kind: "libCall" },
    fn: IrFunction,
  ): boolean => {
    if (expr.fn === "dyn.copyDataProperties") return true;
    if (
      expr.fn === "dyn.assign" ||
      expr.fn === "dyn.defineProperty" ||
      expr.fn === "dyn.setPrototype" ||
      expr.fn === "dyn.keySet" ||
      expr.fn === "dyn.keyDelete"
    ) {
      return isFreshPlainDynObject(expr.args[0], fn);
    }
    if (expr.fn === "dyn.keySetComputed" || expr.fn === "dyn.keyDeleteComputed") {
      return (
        isFreshPlainDynObject(expr.args[0], fn) &&
        exprMatchesType(expr.args[1], fn, isPrimitivePropertyKeyType)
      );
    }
    return false;
  };
  const isReadOnlyFsCall = (expr: IrExpr & { kind: "libCall" }, fn: IrFunction): boolean => {
    if (
      expr.fn === "fs.readlinkSync" ||
      expr.fn === "fs.readlinkSyncStr" ||
      expr.fn === "fs.readlinkSyncBuffer"
    ) {
      return (
        exprMatchesType(expr.args[0], fn, isStringOrBytesU8OrNullishType) &&
        (expr.args[1] === undefined || exprMatchesType(expr.args[1], fn, isPrimitiveFsOptionType))
      );
    }
    if (expr.fn === "fs.symlinkSync") {
      return (
        exprMatchesType(expr.args[0], fn, isStringOrNullishType) &&
        exprMatchesType(expr.args[1], fn, isStringOrNullishType) &&
        (expr.args[2] === undefined || exprMatchesType(expr.args[2], fn, isPrimitiveFsOptionType))
      );
    }
    if (expr.fn === "fs.realpathValue") {
      return (
        exprMatchesType(expr.args[0], fn, isStringOrNullishType) &&
        (expr.args[1] === undefined || exprMatchesType(expr.args[1], fn, isPrimitiveFsOptionType))
      );
    }
    return false;
  };
  // Verified against scr_url.c (url_options_windows / url_checked_file_input):
  // when `options` is undefined/null, no property reads or JS getters run, and
  // the path/url argument is only accepted as a string or native URL handle.
  const isReadOnlyUrlCall = (expr: IrExpr & { kind: "libCall" }, fn: IrFunction): boolean => {
    if (
      expr.fn === "url.fileURLToPathOptions" ||
      expr.fn === "url.fileURLToPathBuffer" ||
      expr.fn === "url.pathToFileURLChecked"
    ) {
      return expr.args[1] === undefined || exprMatchesType(expr.args[1], fn, isNullishType);
    }
    return false;
  };
  // Verified against scr_zlib.c / scr_zlib_stream.c: when `opts` is undefined/null,
  // scr_zlib_options_parse_held returns default options without reading or writing
  // any object properties (even for SCR_Z_DEFLATERAW).
  const isReadOnlyZlibCall = (expr: IrExpr & { kind: "libCall" }, fn: IrFunction): boolean => {
    if (expr.fn === "zlib.syncOpts" || expr.fn === "zlib.infoSync") {
      return expr.args[2] === undefined || exprMatchesType(expr.args[2], fn, isNullishType);
    }
    if (expr.fn === "zlib.syncOptsDyn" || expr.fn === "zlib.infoSyncDyn") {
      return (
        exprMatchesType(expr.args[1], fn, isStringOrBytesU8OrNullishType) &&
        (expr.args[2] === undefined || exprMatchesType(expr.args[2], fn, isNullishType))
      );
    }
    if (expr.fn === "zlib.streamNew") {
      return expr.args[1] === undefined || exprMatchesType(expr.args[1], fn, isNullishType);
    }
    return false;
  };
  const scan = nodes?.scan(LIB_CALL_KINDS);
  for (const fn of mod.functions) {
    if (unprovableAll) break;
    if (scan !== undefined && scan.index.lacksKinds(fn, scan)) continue;
    let fnDigest: string | null = null;
    let cachedHasCand: boolean | null = null;
    if (localFactsCache !== undefined) {
      fnDigest = functionDigestCached(fn);
      cachedHasCand = localFactsCache.getHasCandidateDynLibCall(fnDigest);
      if (cachedHasCand === false && !localFactsCache.verify) continue;
    }
    let foundLocalCand = false;
    const checkLocalCand =
      localFactsCache !== undefined && (cachedHasCand === null || localFactsCache.verify);
    // Lazily materialize `plainDispatch` only for functions that might actually
    // contain a candidate dyn libCall.
    const dispatch = getPlainDispatch();
    if (dispatch.deadKeyHelpers.has(fn.name)) {
      if (checkLocalCand && fnDigest !== null) {
        let localCand = false;
        walkFunction(fn, scan, {
          expr: (e) => {
            if (
              !localCand &&
              e.kind === "libCall" &&
              !DYN_READ_ONLY.has(e.fn) &&
              e.args.some((a) => mayBeDynishLocal(a.type))
            ) {
              localCand = true;
            }
          },
        });
        if (localFactsCache!.verify && cachedHasCand === false && localCand) {
          throw new Error(`emit-local-facts hasCandidateDynLibCall verify mismatch in ${fn.name}`);
        }
        if (cachedHasCand === null) localFactsCache!.setHasCandidateDynLibCall(fnDigest, localCand);
      }
      continue;
    }
    const visitExpr = (e: IrExpr): void => {
      if (e.kind !== "libCall") return;
      if (
        checkLocalCand &&
        !foundLocalCand &&
        !DYN_READ_ONLY.has(e.fn) &&
        e.args.some((a) => mayBeDynishLocal(a.type))
      ) {
        foundLocalCand = true;
      }
      if (unprovableAll) return;
      if (
        !DYN_READ_ONLY.has(e.fn) &&
        !isReadOnlyFsCall(e, fn) &&
        !isReadOnlyUrlCall(e, fn) &&
        !isReadOnlyZlibCall(e, fn) &&
        !mutatesOnlyFreshPlainDynObject(e, fn) &&
        !compiledCallee(e.args[DYN_CALLS_ARGUMENT.get(e.fn) ?? -1]) &&
        e.args.some((a) => dynish(a.type))
      ) {
        if (e.fn === "dyn.arrayLengthSet") {
          // Decided once every dynamic store is known (a field it reads may be
          arrayLengthStores.push({
            fn: fn.name,
            loc: e.loc,
            receiver: e.args[0]!,
            value: e.args[2] ?? null,
          });
          return;
        }
        const key = e.args[1];
        if ((e.fn === "dyn.keySet" || e.fn === "dyn.keyDelete") && key?.kind === "strLit") {
          dynWritten.add(key.value);
          sites.push({
            fn: fn.name,
            loc: e.loc,
            op: e.fn,
            names: new Set([key.value]),
            value: e.fn === "dyn.keySet" ? (e.args[2] ?? null) : null,
          });
        } else {
          dynWritesAll = true;
          const value = e.fn === "dyn.keySetComputed" ? (e.args[2] ?? null) : null;
          const named = value !== null && value.kind === "dynFrom";
          sites.push({
            fn: fn.name,
            loc: e.loc,
            op: e.fn,
            names: null,
            value: named ? value : null,
          });
          if (!named) unprovableAll = true;
        }
      }
    };
    const isPlainHelper = dispatch.plainReceiverHelpers.has(fn.name);
    if (isPlainHelper) {
      walkWithoutPlainDeadBranches(fn, { expr: visitExpr });
    } else {
      walkFunction(fn, scan, { expr: visitExpr });
    }
    if (checkLocalCand && fnDigest !== null && !isPlainHelper) {
      if (localFactsCache!.verify && cachedHasCand === false && foundLocalCand) {
        throw new Error(`emit-local-facts hasCandidateDynLibCall verify mismatch in ${fn.name}`);
      }
      if (cachedHasCand === null) {
        localFactsCache!.setHasCandidateDynLibCall(fnDigest, foundLocalCand);
      }
    }
  }
  // The store is array-only where the receiver is proven a real array; for any other
  // receiver it writes the instance's own `length` property, the same as `dyn.keySet`.
  // Every such store is recorded even when another store names every field: the
  // int32 proof judges each store's own value, so one proven all-name store must not
  // hide a fractional length store.
  // Defer the whole-module `fieldStores`/`localDefs` scan until an actual
  // `dyn.arrayLengthSet` store exists.
  if (arrayLengthStores.length > 0) {
    const fieldStores = new Map<string, IrExpr[]>();
    const localDefs = new Map<string, IrExpr[]>();
    const addDef = (localId: string, value: IrExpr): void => {
      const defs = localDefs.get(localId);
      if (defs === undefined) localDefs.set(localId, [value]);
      else defs.push(value);
    };
    const defScan = nodes?.scan(DYNAMIC_FIELD_DEF_KINDS);
    for (const fn of mod.functions)
      walkFunction(fn, defScan, {
        stmt: (s) => {
          if (s.kind === "fieldSet") {
            const stores = fieldStores.get(s.field);
            if (stores === undefined) fieldStores.set(s.field, [s.value]);
            else stores.push(s.value);
          } else if (s.kind === "varDecl" && s.init !== null) addDef(s.localId, s.init);
          else if (s.kind === "assign") addDef(s.localId, s.value);
          return true;
        },
        expr: (e) => {
          if (e.kind === "assignExpr") addDef(e.localId, e.value);
        },
      });
    for (const { fn, loc, receiver, value } of arrayLengthStores)
      // One proof state per receiver: the proof may add "length" to dynWritten
      // when it fails, so the set is not fixed across receivers.
      if (!provenArrayValue(receiver, fieldStores, localDefs, dynWritten, newProvenArrayProof())) {
        dynWritten.add("length");
        sites.push({ fn, loc, op: "dyn.arrayLengthSet", names: new Set(["length"]), value });
      }
  }
  return { all: dynWritesAll, names: dynWritten, sites };
}

/** The f64 class field families a runtime store through a live dynamic view
 * can write, with the stores that can write each: the class reaches
 * checked-dynamic code (directly or through another exposed type), and some
 * dynamic store in the program can name the field. */
export function dynamicallyStoredFamilySites(
  mod: IrModule,
  slots: Int32Slots,
  stores?: DynamicFieldStores,
  familyWitnessOut?: Map<string, DynamicExposureWitness>,
  precomputedExposed?: DynamicallyExposedClasses,
  nodes?: IrNodeIndex,
): Map<string, DynamicStoreSite[]> {
  const records = new Map((mod.records ?? []).map((r) => [r.id, r]));
  const unions = new Map((mod.unions ?? []).map((u) => [u.id, u]));
  // A live dyn view (typed-ref capsule) of an instance writes back into
  // its fields only after a runtime store into the capsule; the commit then
  // writes every field from the view, which holds the exact snapshot value
  // of any property no store named. So reaching dynamic code disqualifies
  // exactly the field names some dynamic store in the program can name.
  const { sites } = stores ?? dynamicFieldStores(mod, records, unions, nodes);
  const storable = (field: { name: string; type: IrType }): boolean =>
    field.type.kind === "f64" &&
    !field.name.startsWith("%") &&
    sites.some((site) => site.names === null || site.names.has(field.name));
  const families = new Map<string, DynamicStoreSite[]>();
  // Without a field some store can name, no class is worth exposing.
  if (!(mod.classes ?? []).some((cls) => cls.fields.some(storable))) return families;
  const exposed = precomputedExposed ?? dynamicallyExposedClasses(mod, records, unions, nodes);
  for (const cls of mod.classes ?? []) {
    if (!exposed.all && !exposed.classes.has(cls.name)) continue;
    const witness = exposed.witnesses.get(cls.name) ?? exposed.moduleNsWitness;
    for (const field of cls.fields) {
      if (!storable(field)) continue;
      const family = slots.family(cls.name, field.name)!;
      if (familyWitnessOut !== undefined && witness !== undefined) {
        const prev = familyWitnessOut.get(family);
        if (prev === undefined || witness.fieldPath.length < prev.fieldPath.length) {
          familyWitnessOut.set(family, witness);
        }
      }
      const writing = sites.filter((site) => site.names === null || site.names.has(field.name));
      const list = families.get(family);
      if (list === undefined) families.set(family, [...writing]);
      else list.push(...writing);
    }
  }
  return families;
}

/** The f64 class field families a runtime store through a live dynamic view
 * can write, ignoring whether any proof covers the stored values. */
export function dynamicallyStoredFamilies(
  mod: IrModule,
  slots: Int32Slots,
  stores?: DynamicFieldStores,
  nodes?: IrNodeIndex,
  precomputedExposed?: DynamicallyExposedClasses,
): Set<string> {
  return new Set(
    dynamicallyStoredFamilySites(mod, slots, stores, undefined, precomputedExposed, nodes).keys(),
  );
}

/** One value a dynamic store writes, in the function that computes it. */
export interface DynamicStoreValue {
  fn: string;
  value: IrExpr;
}

/** A dynamic store's effect on one field family, with the values its value
 * argument comes from: the boxed expression itself, and, where the store
 * writes a parameter of a shared helper, the argument of every direct call
 * of that helper. `values` is null when a store's value path leaves the
 * code the module shows (a delete, a helper that stores an argument the IR
 * does not name, a function called other than directly). */
export interface DynamicStoreWrite {
  fn: string;
  family: string;
  loc: SrcLoc;
  op: string;
  values: DynamicStoreValue[] | null;
  exposure?: DynamicExposureWitness;
  callerFn?: string;
}

/** The most parameter expansions one module's dynamic stores may ask the
 * resolver for. A program that needs more keeps every dynamically stored field
 * a double, so the verdict never depends on the order stores are resolved in. */
const DYNAMIC_STORE_WORK_BUDGET = 20_000;

/** The dynamic stores that write each class field family, with the values
 * they store: the stores a live view commits, and typed stores whose value
 * is a checked-dynamic conversion (`dynCheck`, a dispatch helper's store of
 * a value it received as `dyn`). Every value is an f64 expression the
 * integer range analysis judges where it is computed: a store whose every
 * value is a proven int32 (and never -0) leaves the field's native slot
 * exact. */
export function dynamicStoreWrites(
  mod: IrModule,
  slots: Int32Slots,
  stores?: DynamicFieldStores,
  nodes?: IrNodeIndex,
  precomputedExposed?: DynamicallyExposedClasses,
  precomputedCalls?: ReturnType<typeof functionCallFacts>,
): DynamicStoreWrite[] {
  type RawWrite = {
    fn: string;
    family: string;
    loc: SrcLoc;
    op: string;
    value: IrExpr | null;
    exposure?: DynamicExposureWitness;
  };
  const raw: RawWrite[] = [];
  const familyWitnesses = new Map<string, DynamicExposureWitness>();
  const exposed = precomputedExposed ?? dynamicallyExposedClasses(mod, undefined, undefined, nodes);
  for (const [family, sites] of dynamicallyStoredFamilySites(
    mod,
    slots,
    stores,
    familyWitnesses,
    exposed,
    nodes,
  )) {
    const exposure = familyWitnesses.get(family);
    for (const site of sites) {
      raw.push({
        fn: site.fn,
        family,
        loc: site.loc,
        op: site.op,
        value: site.value,
        ...(exposure !== undefined ? { exposure } : {}),
      });
    }
  }
  // A field store whose value is a checked-dynamic conversion: the value is
  // whatever the dyn expression holds, exactly as a view's commit sees it.
  // Stores inside compiler-generated class dispatch helpers for a class that
  // never reaches dynamic code, or inside helpers unreachable because every
  // caller passes a fresh plain `dynObjLit`, are dead branches and cannot execute.
  const fieldSetScan = nodes?.scan(FIELD_SET_KINDS);
  for (const fn of mod.functions) {
    if (exposed.deadDispatchHelpers?.has(fn.name)) continue;
    const visitStmt = (s: IrStmt): void => {
      if (s.kind !== "fieldSet" || s.value.kind !== "dynCheck") return;
      if (isClassDispatchHelper(fn.name) && !exposed.all && !exposed.classes.has(s.className))
        return;
      const family = slots.family(s.className, s.field);
      if (family !== null) {
        const exposure =
          familyWitnesses.get(family) ??
          exposed.witnesses.get(s.className) ??
          exposed.moduleNsWitness;
        raw.push({
          fn: fn.name,
          family,
          loc: s.loc,
          op: "dynCheck",
          value: s.value.value,
          ...(exposure !== undefined ? { exposure } : {}),
        });
      }
    };
    if (exposed.plainReceiverHelpers?.has(fn.name)) {
      walkWithoutPlainDeadBranches(fn, { stmt: visitStmt });
    } else {
      walkFunction(fn, fieldSetScan, { stmt: visitStmt });
    }
  }
  if (raw.length === 0) return [];
  const functions = new Map(mod.functions.map((fn) => [fn.name, fn]));
  // Every caller: a direct call (a `super()` call passes the instance first,
  // like any constructor call) and a `new`, whose arguments follow the
  // instance parameter.
  type CallSite = { caller: string; args: IrExpr[]; offset: number };
  const calls = new Map<string, CallSite[]>();
  const callScan = nodes?.scan(CALL_KINDS);
  for (const fn of mod.functions)
    walkFunction(fn, callScan, {
      expr: (e) => {
        let callee: string;
        let site: CallSite;
        if (e.kind === "call") {
          callee = e.callee;
          site = { caller: fn.name, args: e.args, offset: 0 };
        } else if (e.kind === "new") {
          callee = `%${e.className}.constructor`;
          site = { caller: fn.name, args: e.args, offset: 1 };
        } else return;
        const list = calls.get(callee);
        if (list === undefined) calls.set(callee, [site]);
        else list.push(site);
      },
    });
  // A function reached other than through the calls above may be called with
  // values the module does not show: it escapes as a value, the runtime calls
  // it, or a virtual call reaches it through a subclass.
  let facts: ReturnType<typeof functionCallFacts>;
  if (precomputedCalls !== undefined) {
    facts = precomputedCalls;
  } else {
    const classes = new Map((mod.classes ?? []).map((c) => [c.name, c]));
    const children = new Map<string, string[]>();
    for (const cls of classes.values())
      if (cls.base) {
        const list = children.get(cls.base);
        if (list) list.push(cls.name);
        else children.set(cls.base, [cls.name]);
      }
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
    facts = functionCallFacts(mod, classes, subtree, nodes, exposed);
  }
  const hidden = (name: string): boolean =>
    facts.valueEscaped.has(name) || facts.virtualTargets.has(name) || facts.runtimeVirtual(name);
  const MAX_DEPTH = 64;
  // Every local the function writes. A parameter keeps the value its caller
  // passed only when the function never writes it; a captured parameter is
  // boxed, so a closure can write it too.
  const writtenLocals = new Map<string, ReadonlySet<string>>();
  const writtenScan = nodes?.scan(WRITTEN_LOCAL_KINDS);
  const writtenIn = (name: string): ReadonlySet<string> => {
    const cached = writtenLocals.get(name);
    if (cached !== undefined) return cached;
    const fn = functions.get(name);
    const written = new Set<string>();
    if (fn !== undefined)
      walkFunction(fn, writtenScan, {
        stmt: (s) => {
          if (s.kind === "assign" || s.kind === "forOf") written.add(s.localId);
        },
        expr: (e) => {
          if (e.kind === "assignExpr" || e.kind === "incDec") written.add(e.localId);
        },
      });
    writtenLocals.set(name, written);
    return written;
  };
  const parameterMayHold = (fn: IrFunction, localId: string): boolean => {
    if (writtenIn(fn.name).has(localId)) return false;
    const local = fn.locals.find((l) => l.id === localId);
    return local?.boxed !== true;
  };
  // Each (function, parameter) is resolved once: the caller graph can branch
  // and share callees, and walking every path through it costs exponential
  // time. A parameter's values are the union over its call sites, deduplicated
  // by expression; a cycle, a function reached other than directly, or a
  // parameter the function writes fails closed.
  const paramValues = new Map<string, DynamicStoreValue[] | null>();
  const resolving = new Set<string>();
  let budget = DYNAMIC_STORE_WORK_BUDGET;
  let exhausted = false;
  const resolveParam = (
    fnName: string,
    localId: string,
    depth: number,
  ): DynamicStoreValue[] | null => {
    const key = `${fnName}\0${localId}`;
    const memoized = paramValues.get(key);
    if (memoized !== undefined) return memoized;
    if (resolving.has(key) || depth > MAX_DEPTH) return null;
    const fn = functions.get(fnName);
    const index = fn === undefined ? -1 : fn.params.findIndex((p) => p.localId === localId);
    if (fn === undefined || index < 0 || hidden(fnName) || !parameterMayHold(fn, localId)) {
      paramValues.set(key, null);
      return null;
    }
    // The budget bounds the work one module's stores can ask for; exceeding it
    // keeps every dynamically stored field a double, whatever order the stores
    // are resolved in.
    if (budget-- <= 0) {
      exhausted = true;
      return null;
    }
    const sites = calls.get(fnName) ?? [];
    if (sites.length === 0) {
      paramValues.set(key, null);
      return null;
    }
    resolving.add(key);
    const values = new Map<IrExpr, DynamicStoreValue>();
    let ok = true;
    for (const site of sites) {
      const arg = site.args[index - site.offset];
      const resolved = arg === undefined ? null : resolveValue(site.caller, arg, depth + 1);
      if (resolved === null) {
        ok = false;
        break;
      }
      for (const value of resolved) values.set(value.value, value);
    }
    resolving.delete(key);
    const result = ok ? [...values.values()] : null;
    paramValues.set(key, result);
    return result;
  };
  function resolveValue(fnName: string, expr: IrExpr, depth: number): DynamicStoreValue[] | null {
    if (depth > MAX_DEPTH) return null;
    switch (expr.kind) {
      case "dynFrom":
        return expr.value.type.kind === "f64" ? [{ fn: fnName, value: expr.value }] : null;
      case "numLit":
        return expr.type.kind === "f64" ? [{ fn: fnName, value: expr }] : null;
      case "upcast":
      case "downcast":
      case "unionNarrow":
      case "unionRetype":
      case "dynCheck":
        return resolveValue(fnName, expr.value, depth + 1);
      case "varRef": {
        const fn = functions.get(fnName);
        if (fn === undefined || !fn.params.some((p) => p.localId === expr.localId)) return null;
        return resolveParam(fnName, expr.localId, depth + 1);
      }
      default:
        return null;
    }
  }
  const syntheticCaller = (fnName: string): string | undefined => {
    if (!isClassDispatchHelper(fnName)) return undefined;
    for (const site of calls.get(fnName) ?? []) {
      if (!isClassDispatchHelper(site.caller)) return site.caller;
    }
    return undefined;
  };
  const writes: DynamicStoreWrite[] = [];
  for (const { fn, family, loc, op, value, exposure } of raw) {
    const values = value === null ? null : resolveValue(fn, value, 0);
    writes.push({
      fn,
      family,
      loc,
      op,
      values: exhausted || values === null || values.length === 0 ? null : values,
      ...(exposure !== undefined ? { exposure } : {}),
      ...(syntheticCaller(fn) !== undefined ? { callerFn: syntheticCaller(fn)! } : {}),
    });
  }
  return writes;
}

/** One ownership hop on the shortest path from a dynamic boundary root to an
 * exposed class. */
export interface DynamicExposureEdge {
  readonly owner: string;
  readonly field: string;
  readonly target: string;
  readonly loc?: SrcLoc;
}

/** Shortest-path BFS provenance showing which expression exposed a root type
 * to checked-dynamic code and which field/container chain reached the class. */
export interface DynamicExposureWitness {
  readonly rootExprLoc: SrcLoc;
  readonly rootFn: string;
  readonly boundaryKind: string;
  readonly rootType: string;
  readonly fieldPath: readonly string[];
  readonly edges: readonly DynamicExposureEdge[];
}

/** Compiler-synthesized helpers that implement dynamic class/prototype/method
 * dispatch. They can only be invoked on an instance of class `C` if `C` was
 * already exposed to dynamic code (or the helper was explicitly referenced from
 * non-dispatch code). */
export function isClassDispatchHelper(fnName: string): boolean {
  return (
    fnName.startsWith("%dyn.") ||
    fnName.startsWith("%class.branchProperties") ||
    fnName.startsWith("%class.properties:") ||
    fnName.startsWith("%class.readProperties:") ||
    fnName.startsWith("%class.bagPrototype:") ||
    fnName.startsWith("%class.view:") ||
    fnName.startsWith("%class.stringTag:") ||
    fnName.startsWith("%class.instancePrototype:") ||
    fnName.startsWith("%class.methodsIntact:") ||
    fnName.startsWith("%prototype.data.") ||
    fnName === "%prototype.instance" ||
    fnName.startsWith("%method.value:") ||
    fnName.startsWith("%method.receiver:") ||
    fnName.startsWith("%method.receiverless:")
  );
}

/** The single class that owns a compiler-synthesized class dispatch helper, or
 * null for polymorphic multi-class helpers (`%dyn.class.computed.*`, etc.). */
export function classDispatchHelperOwner(
  fn: IrFunction,
  classes: ReadonlyMap<string, IrClassDef>,
): string | null {
  const name = fn.name;
  if (
    name.startsWith("%class.branchProperties") ||
    name.startsWith("%class.properties:") ||
    name.startsWith("%class.readProperties:") ||
    name.startsWith("%class.bagPrototype:") ||
    name.startsWith("%class.stringTag:") ||
    name.startsWith("%class.instancePrototype:") ||
    name.startsWith("%class.methodsIntact:")
  ) {
    const colon = name.indexOf(":");
    const cand = colon >= 0 ? name.slice(colon + 1) : "";
    return classes.has(cand) ? cand : null;
  }
  if (name.startsWith("%class.view:")) {
    const first = fn.params[0]?.type;
    if (first?.kind === "object" && classes.has(first.className)) return first.className;
    const rest = name.slice("%class.view:".length);
    const second = rest.indexOf(":");
    if (second > 0) {
      const cand = rest.slice(0, second);
      if (classes.has(cand)) return cand;
    }
    return null;
  }
  if (name.startsWith("%prototype.data.")) {
    const cand = name.slice("%prototype.data.".length);
    return classes.has(cand) ? cand : null;
  }
  if (
    name.startsWith("%method.value:") ||
    name.startsWith("%method.receiver:") ||
    name.startsWith("%method.receiverless:")
  ) {
    const afterColon = name.slice(name.indexOf(":") + 1);
    const raw = afterColon.startsWith("%") ? afterColon.slice(1) : afterColon;
    if (classes.has(raw)) return raw;
    for (let dot = raw.lastIndexOf("."); dot > 0; dot = raw.lastIndexOf(".", dot - 1)) {
      const cand = raw.slice(0, dot);
      if (classes.has(cand)) return cand;
    }
    return null;
  }
  if (name.startsWith("%dyn.class.cast:")) {
    const cand = name.slice("%dyn.class.cast:".length);
    return classes.has(cand) ? cand : null;
  }
  if (name.startsWith("%dyn.class.keys.")) {
    const objParam = fn.params.find(
      (p) => p.type.kind === "object" && classes.has(p.type.className),
    );
    if (objParam?.type.kind === "object") return objParam.type.className;
    return null;
  }
  return null;
}

/** Memoized lookup of unboxed single-definition local initializers inside a
 * function (`undefined` for parameters, globals, boxed locals, or any local
 * written more than once). */
function createSingleDefLookup(
  nodes?: IrNodeIndex,
): (fn: IrFunction, localId: string) => IrExpr | undefined {
  const fnSingleDefs = new Map<IrFunction, Map<string, IrExpr | null>>();
  const singleDefScan = nodes?.scan(SINGLE_DEF_KINDS);
  return (fn: IrFunction, localId: string): IrExpr | undefined => {
    if (localId.startsWith("%g.")) return undefined;
    let map = fnSingleDefs.get(fn);
    if (map === undefined) {
      map = new Map<string, IrExpr | null>();
      for (const p of fn.params) map.set(p.localId, null);
      for (const l of fn.locals) if (l.boxed) map.set(l.id, null);
      const record = (id: string, init: IrExpr | null): void => {
        if (init === null || map!.has(id)) map!.set(id, null);
        else map!.set(id, init);
      };
      walkFunction(fn, singleDefScan, {
        stmt: (s) => {
          if (s.kind === "varDecl") record(s.localId, s.init);
          else if (s.kind === "assign" || s.kind === "forOf") map!.set(s.localId, null);
          else if (s.kind === "tryCatch" && s.catchLocalId !== null) map!.set(s.catchLocalId, null);
        },
        expr: (ex) => {
          if (ex.kind === "assignExpr" || ex.kind === "incDec") map!.set(ex.localId, null);
        },
      });
      fnSingleDefs.set(fn, map);
    }
    const def = map.get(localId);
    return def === undefined || def === null ? undefined : def;
  };
}

/** Whether `cond` tests that `receiverLocal` is a typed-ref class instance or
 * class value (always false for a fresh plain `dynObjLit`). */
export function isPlainObjectImpossibleGuard(cond: IrExpr, receiverLocal: string): boolean {
  if (cond.kind === "ternary" && cond.else_.kind === "boolLit" && cond.else_.value === false)
    return isPlainObjectImpossibleGuard(cond.cond, receiverLocal);
  if (cond.kind === "logical" && cond.op === "&&")
    return (
      isPlainObjectImpossibleGuard(cond.left, receiverLocal) ||
      isPlainObjectImpossibleGuard(cond.right, receiverLocal)
    );
  if (
    cond.kind === "libCall" &&
    (cond.fn === "dyn.typedRefIs" ||
      cond.fn === "dyn.classIs" ||
      cond.fn === "dyn.typedRefKeyIs") &&
    cond.args.length === 2
  ) {
    const target = cond.args[0];
    const key = cond.args[1];
    return (
      target?.kind === "varRef" &&
      target.localId === receiverLocal &&
      key?.kind === "strLit" &&
      (key.value.startsWith("object:") || key.value.startsWith("classval:"))
    );
  }
  return false;
}

/** Whether `stmt` is a `switch (dyn.classCase(receiverLocal, table))` where
 * every non-zero case selects a class instance/value (a plain `dynObjLit`
 * always evaluates `dyn.classCase` to 0). */
export function isPlainObjectImpossibleClassCase(stmt: IrStmt, receiverLocal: string): boolean {
  if (
    stmt.kind !== "switch" ||
    stmt.disc.kind !== "libCall" ||
    stmt.disc.fn !== "dyn.classCase" ||
    stmt.disc.args.length !== 2
  )
    return false;
  const target = stmt.disc.args[0];
  return target?.kind === "varRef" && target.localId === receiverLocal;
}

/** Walks `fn` skipping branches that can never execute when `p.0` is a fresh
 * plain `dynObjLit` (`dyn.typedRefIs`/`dyn.classIs` guards and non-zero
 * `dyn.classCase(p.0, ...)` cases). */
function walkWithoutPlainDeadBranches(
  fn: IrFunction,
  visit: { expr?: (e: IrExpr) => void; stmt?: (s: IrStmt) => void },
): void {
  const onExpr = visit.expr;
  const onStmt = visit.stmt;
  let exprCb: (e: IrExpr) => boolean = alwaysTrueExpr;
  let stmtCb: (s: IrStmt) => boolean = alwaysTrueStmt;
  exprCb = (e: IrExpr): boolean => {
    if (onExpr !== undefined) onExpr(e);
    return everyExprChild(e, exprCb, stmtCb);
  };
  stmtCb = (s: IrStmt): boolean => {
    if (s.kind === "if" && isPlainObjectImpossibleGuard(s.cond, "p.0")) {
      if (onStmt !== undefined) onStmt(s);
      exprCb(s.cond);
      if (s.else_) for (let i = 0; i < s.else_.length; i++) stmtCb(s.else_[i]!);
      return true;
    }
    if (s.kind === "switch" && isPlainObjectImpossibleClassCase(s, "p.0")) {
      if (onStmt !== undefined) onStmt(s);
      exprCb(s.disc);
      for (let i = 0; i < s.cases.length; i++) {
        const c = s.cases[i]!;
        if (c.test !== null) exprCb(c.test);
        if (c.test !== null && c.test.kind === "numLit" && c.test.value !== 0) continue;
        for (let j = 0; j < c.body.length; j++) stmtCb(c.body[j]!);
      }
      return true;
    }
    if (onStmt !== undefined) onStmt(s);
    return everyStmtChild(s, exprCb, stmtCb);
  };
  try {
    for (let i = 0; i < fn.body.length; i++) stmtCb(fn.body[i]!);
  } finally {
    exprCb = alwaysTrueExpr;
    stmtCb = alwaysTrueStmt;
  }
}

/** Identifies `%dyn.class.computed.*` / `%dyn.class.property.*` helpers whose
 * receiver `p.0` is proven at every direct call site to be a fresh plain
 * `dynObjLit`, plus `%dyn.class.keys.*` helpers that become unreachable as a
 * result (only called from dead class-dispatch branches of those helpers). */
function plainDynObjectDispatch(
  mod: IrModule,
  singleDefIn: (fn: IrFunction, localId: string) => IrExpr | undefined,
  nodes?: IrNodeIndex,
): {
  readonly plainReceiverHelpers: Set<string>;
  readonly deadKeyHelpers: Set<string>;
  readonly isFreshPlainDynObject: (
    expr: IrExpr | undefined,
    fn: IrFunction,
    depth?: number,
  ) => boolean;
} {
  const plainReceiverHelpers = new Set<string>();
  const deadKeyHelpers = new Set<string>();
  const isLocalFreshPlain = (
    expr: IrExpr | undefined,
    fn: IrFunction,
    allowParamP0: boolean,
    depth = 0,
  ): boolean => {
    if (expr === undefined || depth >= 8) return false;
    if (expr.kind === "dynObjLit") return true;
    if (expr.kind === "varRef") {
      if (allowParamP0 && expr.localId === "p.0" && plainReceiverHelpers.has(fn.name)) return true;
      const def = singleDefIn(fn, expr.localId);
      return def !== undefined && isLocalFreshPlain(def, fn, allowParamP0, depth + 1);
    }
    switch (expr.kind) {
      case "dynFrom":
      case "upcast":
      case "downcast":
      case "unionNarrow":
      case "unionRetype":
      case "unionWrap":
      case "assignExpr":
        return isLocalFreshPlain(expr.value, fn, allowParamP0, depth + 1);
      case "seqExpr":
        return isLocalFreshPlain(expr.result, fn, allowParamP0, depth + 1);
      case "ternary":
        return (
          isLocalFreshPlain(expr.then, fn, allowParamP0, depth + 1) &&
          isLocalFreshPlain(expr.else_, fn, allowParamP0, depth + 1)
        );
      case "call":
        return (
          (expr.callee === "%dyn.class.properties" ||
            expr.callee === "%dyn.class.readProperties") &&
          isLocalFreshPlain(expr.args[0], fn, allowParamP0, depth + 1)
        );
      case "libCall":
        return (
          (expr.fn === "dyn.copyDataProperties" ||
            expr.fn === "dyn.assign" ||
            expr.fn === "dyn.defineProperty" ||
            expr.fn === "dyn.setPrototype" ||
            expr.fn === "js.toDyn" ||
            expr.fn === "js.fromDyn") &&
          isLocalFreshPlain(expr.args[0], fn, allowParamP0, depth + 1)
        );
      default:
        return false;
    }
  };
  const isFreshPlainDynObject = (expr: IrExpr | undefined, fn: IrFunction, depth = 0): boolean =>
    isLocalFreshPlain(expr, fn, true, depth);

  const candidateComputed = new Map<string, IrFunction>();
  const keyHelpers = new Map<string, IrFunction>();
  for (const fn of mod.functions) {
    if (fn.name.startsWith("%dyn.class.computed.") || fn.name.startsWith("%dyn.class.property.")) {
      candidateComputed.set(fn.name, fn);
    } else if (fn.name.startsWith("%dyn.class.keys.")) {
      keyHelpers.set(fn.name, fn);
    }
  }
  if (candidateComputed.size === 0) {
    return { plainReceiverHelpers, deadKeyHelpers, isFreshPlainDynObject };
  }

  const escaped = new Set(moduleFunctionReferences(mod));
  escaped.add(mod.entry);
  for (const entry of mod.lib?.exports ?? []) escaped.add(entry.fnName);

  const callOnlyScan = nodes?.scan(CALL_ONLY_KINDS);
  const computedCalls = new Map<string, { caller: IrFunction; arg0: IrExpr | undefined }[]>();
  for (const fn of mod.functions) {
    walkFunction(fn, callOnlyScan, {
      expr: (e) => {
        if (e.kind === "call" && candidateComputed.has(e.callee)) {
          const list = computedCalls.get(e.callee);
          const item = { caller: fn, arg0: e.args[0] };
          if (list !== undefined) list.push(item);
          else computedCalls.set(e.callee, [item]);
        }
      },
    });
  }
  const writtenScan = nodes?.scan(WRITTEN_LOCAL_KINDS);
  const paramP0Unmodified = (fn: IrFunction): boolean => {
    if (fn.params[0]?.localId !== "p.0") return false;
    const local = fn.locals.find((l) => l.id === "p.0");
    if (local?.boxed === true) return false;
    let written = false;
    walkFunction(fn, writtenScan, {
      stmt: (s) => {
        if ((s.kind === "assign" || s.kind === "forOf") && s.localId === "p.0") written = true;
        else if (s.kind === "tryCatch" && s.catchLocalId === "p.0") written = true;
      },
      expr: (e) => {
        if ((e.kind === "assignExpr" || e.kind === "incDec") && e.localId === "p.0") written = true;
      },
    });
    return !written;
  };
  for (const [name, fn] of candidateComputed) {
    if (escaped.has(name)) continue;
    const sites = computedCalls.get(name);
    if (sites === undefined || sites.length === 0) continue;
    if (!paramP0Unmodified(fn)) continue;
    if (sites.every((site) => isLocalFreshPlain(site.arg0, site.caller, false))) {
      plainReceiverHelpers.add(name);
    }
  }
  if (plainReceiverHelpers.size > 0 && keyHelpers.size > 0) {
    const seenKeyCallers = new Set<string>();
    const reachableKeyHelpers = new Set<string>();
    for (const name of keyHelpers.keys()) {
      if (escaped.has(name)) reachableKeyHelpers.add(name);
    }
    const recordAllKeyCalls = (fn: IrFunction): void => {
      walkFunction(fn, callOnlyScan, {
        expr: (e) => {
          if (e.kind === "call" && keyHelpers.has(e.callee)) seenKeyCallers.add(e.callee);
        },
      });
    };
    const keyDelegations = new Map<string, Set<string>>();
    for (const fn of mod.functions) {
      if (keyHelpers.has(fn.name)) {
        const targets = new Set<string>();
        walkFunction(fn, callOnlyScan, {
          expr: (e) => {
            if (e.kind === "call" && keyHelpers.has(e.callee)) {
              seenKeyCallers.add(e.callee);
              targets.add(e.callee);
            }
          },
        });
        if (targets.size > 0) keyDelegations.set(fn.name, targets);
        continue;
      }
      if (plainReceiverHelpers.has(fn.name)) {
        recordAllKeyCalls(fn);
        walkWithoutPlainDeadBranches(fn, {
          expr: (e) => {
            if (e.kind === "call" && keyHelpers.has(e.callee)) reachableKeyHelpers.add(e.callee);
          },
        });
      } else {
        walkFunction(fn, callOnlyScan, {
          expr: (e) => {
            if (e.kind === "call" && keyHelpers.has(e.callee)) {
              seenKeyCallers.add(e.callee);
              reachableKeyHelpers.add(e.callee);
            }
          },
        });
      }
    }
    const worklist = [...reachableKeyHelpers];
    while (worklist.length > 0) {
      const cur = worklist.pop()!;
      for (const next of keyDelegations.get(cur) ?? []) {
        if (!reachableKeyHelpers.has(next)) {
          reachableKeyHelpers.add(next);
          worklist.push(next);
        }
      }
    }
    for (const name of keyHelpers.keys()) {
      if (seenKeyCallers.has(name) && !reachableKeyHelpers.has(name)) {
        deadKeyHelpers.add(name);
      }
    }
  }
  return { plainReceiverHelpers, deadKeyHelpers, isFreshPlainDynObject };
}

/** Class name guarded by a `dyn.typedRefIs(v, "object:<C>")` /
 * `dyn.classIs(v, "classval:<C>")` branch test in a polymorphic dispatch helper. */
export function typedRefBranchClass(
  cond: IrExpr,
  classes: ReadonlyMap<string, IrClassDef>,
): string | null {
  if (cond.kind === "ternary" && cond.else_.kind === "boolLit" && cond.else_.value === false)
    return typedRefBranchClass(cond.cond, classes);
  if (cond.kind === "logical" && cond.op === "&&")
    return typedRefBranchClass(cond.left, classes) ?? typedRefBranchClass(cond.right, classes);
  if (
    cond.kind === "libCall" &&
    (cond.fn === "dyn.typedRefIs" ||
      cond.fn === "dyn.classIs" ||
      cond.fn === "dyn.typedRefKeyIs") &&
    cond.args.length === 2
  ) {
    const key = cond.args[1];
    if (key?.kind !== "strLit") return null;
    const cand = key.value.startsWith("object:")
      ? key.value.slice(7)
      : key.value.startsWith("classval:")
        ? key.value.slice(9)
        : null;
    return cand !== null && classes.has(cand) ? cand : null;
  }
  return null;
}

/** For a compiler-synthesized `switch (dyn.classCase(receiver, table))`, maps
 * each numeric case number in `table` to the program class names it guards
 * (`null` when a case includes a runtime/unknown class key, so callers fail
 * closed on that case). Returns null for any other statement. */
export function classCaseSwitchClasses(
  stmt: IrStmt,
  classes: ReadonlyMap<string, IrClassDef>,
): Map<number, string[] | null> | null {
  if (
    stmt.kind !== "switch" ||
    stmt.disc.kind !== "libCall" ||
    stmt.disc.fn !== "dyn.classCase" ||
    stmt.disc.args.length !== 2
  )
    return null;
  const table = stmt.disc.args[1];
  if (table?.kind !== "strLit") return null;
  const map = new Map<number, string[] | null>();
  for (const line of table.value.split("\n")) {
    if (line.length === 0) continue;
    const space = line.indexOf(" ");
    if (space <= 0) return null;
    const num = Number(line.slice(0, space));
    if (!Number.isInteger(num)) return null;
    const key = line.slice(space + 1);
    const cand = key.startsWith("object:")
      ? key.slice(7)
      : key.startsWith("classval:")
        ? key.slice(9)
        : null;
    if (cand === null || !classes.has(cand)) {
      map.set(num, null);
      continue;
    }
    const existing = map.get(num);
    if (existing === null) continue;
    if (existing !== undefined) existing.push(cand);
    else map.set(num, [cand]);
  }
  return map.size > 0 ? map : null;
}

/** Structural match for `classCallbackCall`'s guarded `seqExpr` (both the
 * 4-statement `%callbackUnreplaced` form and the 3-statement `dyn.sameValue`
 * form used for non-varRef receivers and generic instantiations). While no
 * class in `rootClass`'s family escapes to `dyn` or has its prototype or
 * `%dynProperties` touched elsewhere, the fast path always runs and the
 * slow-path `else_` arms are unreachable. */
export interface CallbackUnreplacedSeq {
  readonly rootClass: string;
  readonly fastStmts: readonly IrStmt[];
  readonly fastExprs: readonly IrExpr[];
  readonly slowExprs: readonly IrExpr[];
  readonly fastResult: IrExpr;
}

export function matchCallbackUnreplacedSeq(
  expr: IrExpr,
  intactRoots: ReadonlySet<string>,
  familyRoot?: (className: string) => string,
  formAIntactRoots: ReadonlySet<string> = intactRoots,
  onQueriedRoot?: (rawClassName: string) => void,
): CallbackUnreplacedSeq | null {
  if (
    expr.kind !== "seqExpr" ||
    (onQueriedRoot === undefined && intactRoots.size === 0 && formAIntactRoots.size === 0)
  )
    return null;
  // Form A: 4-statement seqExpr with `%callbackUnreplaced` + `%class.methodsIntact:<root>`.
  if (expr.stmts.length === 4) {
    const s0 = expr.stmts[0];
    const s1 = expr.stmts[1];
    if (
      s0?.kind !== "varDecl" ||
      !s0.localId.startsWith("%callbackUnreplaced") ||
      s0.init?.kind !== "logical" ||
      s0.init.op !== "&&" ||
      s0.init.left.kind !== "dynTest" ||
      s0.init.left.test !== "undefined" ||
      s0.init.left.value.kind !== "fieldGet" ||
      s0.init.left.value.field !== "%dynProperties" ||
      s0.init.right.kind !== "call" ||
      !s0.init.right.callee.startsWith("%class.methodsIntact:")
    )
      return null;
    const rawRoot = s0.init.right.callee.slice("%class.methodsIntact:".length);
    if (onQueriedRoot !== undefined) onQueriedRoot(rawRoot);
    const rootClass = familyRoot ? familyRoot(rawRoot) : rawRoot;
    if (!formAIntactRoots.has(rootClass)) return null;
    if (
      s1?.kind !== "varDecl" ||
      !s1.localId.startsWith("%callbackBag") ||
      s1.init?.kind !== "ternary" ||
      s1.init.cond.kind !== "varRef" ||
      s1.init.cond.localId !== s0.localId
    )
      return null;
    if (expr.result.kind !== "ternary") return null;
    const cond = expr.result.cond;
    const guarded =
      (cond.kind === "varRef" && cond.localId === s0.localId) ||
      (cond.kind === "logical" &&
        cond.op === "||" &&
        cond.left.kind === "varRef" &&
        cond.left.localId === s0.localId);
    if (!guarded) return null;
    return {
      rootClass,
      fastStmts: [s0, expr.stmts[2]!, expr.stmts[3]!],
      fastExprs: [s1.init.cond, s1.init.then, expr.result.cond, expr.result.then],
      slowExprs: [s1.init.else_, expr.result.else_],
      fastResult: expr.result.then,
    };
  }
  // Form B & C: 3-statement seqExpr (`%callbackBag`, `%callbackPresent`,
  // `%callback`) used for non-varRef receivers and generic instantiations.
  if (expr.stmts.length === 3) {
    const s0 = expr.stmts[0];
    const s1 = expr.stmts[1];
    const s2 = expr.stmts[2];
    if (
      s0?.kind !== "varDecl" ||
      !s0.localId.startsWith("%callbackBag") ||
      s0.init?.kind !== "call" ||
      s1?.kind !== "varDecl" ||
      !s1.localId.startsWith("%callbackPresent") ||
      s2?.kind !== "varDecl" ||
      !s2.localId.startsWith("%callback")
    )
      return null;
    let clsName: string | null = null;
    let receiverExpr: IrExpr | null = null;
    if (
      s0.init.callee.startsWith("%class.readProperties:") &&
      s0.init.args.length === 1 &&
      s0.init.args[0] !== undefined
    ) {
      clsName = s0.init.callee.slice("%class.readProperties:".length);
      receiverExpr = s0.init.args[0];
    } else if (
      s0.init.callee === "%dyn.class.readProperties" &&
      s0.init.args[0]?.kind === "dynFrom" &&
      s0.init.args[0].value.type.kind === "object"
    ) {
      clsName = s0.init.args[0].value.type.className;
      receiverExpr = s0.init.args[0].value;
    }
    if (clsName === null || receiverExpr === null) return null;
    if (onQueriedRoot !== undefined) onQueriedRoot(clsName);
    const rootClass = familyRoot ? familyRoot(clsName) : clsName;
    if (!intactRoots.has(rootClass)) return null;

    // Form B (`observed === true`): `dyn.sameValue(%callback, %orig) ? fast : slow`.
    if (
      s1.init?.kind === "boolLit" &&
      s1.init.value === true &&
      expr.result.kind === "ternary" &&
      expr.result.cond.kind === "libCall" &&
      expr.result.cond.fn === "dyn.sameValue" &&
      expr.result.cond.args[0]?.kind === "varRef" &&
      expr.result.cond.args[0].localId === s2.localId
    ) {
      return {
        rootClass,
        fastStmts: [s1, s2],
        fastExprs: [receiverExpr, expr.result.cond, expr.result.then],
        slowExprs: [s0.init, expr.result.else_],
        fastResult: expr.result.then,
      };
    }

    // Form C (`observed === false`, e.g. generic instantiations):
    // `%callbackPresent = dynTest("undefined", %callbackBag) ? false : dyn.hasKey(...)`
    // and result is `[dynCheck(] %callbackPresent ? slowDynCall : [dynFrom(]fallback[)] [)]`.
    const innerResult = expr.result.kind === "dynCheck" ? expr.result.value : expr.result;
    if (
      s1.init?.kind === "ternary" &&
      s1.init.cond.kind === "dynTest" &&
      s1.init.cond.test === "undefined" &&
      s1.init.then.kind === "boolLit" &&
      s1.init.then.value === false &&
      innerResult.kind === "ternary" &&
      innerResult.cond.kind === "varRef" &&
      innerResult.cond.localId === s1.localId
    ) {
      const fastArm =
        expr.result.kind === "dynCheck" && innerResult.else_.kind === "dynFrom"
          ? innerResult.else_.value
          : innerResult.else_;
      return {
        rootClass,
        fastStmts: [s1, s2],
        fastExprs: [receiverExpr, innerResult.cond, fastArm],
        slowExprs: [s0.init, innerResult.then],
        fastResult: fastArm,
      };
    }
  }
  return null;
}

/** Whether `fn` is reachable given dynamic class exposure. Single-owner class
 * dispatch helpers whose owner class never reaches dynamic code (and that are
 * not referenced from non-dispatch code) are dead code. */
export function isReachableDispatchHelper(
  fn: IrFunction,
  classes: ReadonlyMap<string, IrClassDef>,
  exposed: DynamicallyExposedClasses,
): boolean {
  if (!isClassDispatchHelper(fn.name)) return true;
  if (exposed.deadDispatchHelpers?.has(fn.name)) return false;
  if (exposed.all) return true;
  if (exposed.userReferencedHelpers?.has(fn.name)) return true;
  const owner = classDispatchHelperOwner(fn, classes);
  if (owner === null) return true;
  return exposed.classes.has(owner);
}

/** Expressions whose result type may be `dyn` (e.g. reading a `DYN` field,
 * record slot, array element, or calling a compiled function that returns
 * `unknown`) without boxing their non-`dyn` receiver or arguments into live
 * dynamic capsules. */
const NON_BOXING_DYN_RESULT = new Set<IrExpr["kind"]>([
  "fieldGet",
  "recordGet",
  "recordKeyGet",
  "arrayGet",
  "arrIntrinsic",
  "mapIntrinsic",
  "setIntrinsic",
  "unionKeyGet",
  "call",
  "virtualCall",
  "seqExpr",
  "optChain",
  "chainRecv",
]);

/** Non-boundary expressions that take a `dyn` child without exposing their
 * statically-typed result class to dynamic code. (`recordLit` is deliberately
 * excluded so `recordLit:mixed-dyn-field` stays tracked.) */
const NON_EXPOSING_DYN_CHILD = new Set<IrExpr["kind"]>([
  "call",
  "new",
  "virtualCall",
  "seqExpr",
  "optChain",
  "chainRecv",
]);

/** The classes whose instances can reach checked-dynamic code, where a live
 * dyn view (typed-ref capsule) of the instance can be stored into: the
 * operands and results of boundary expressions, conversions into dynamic
 * values, thrown values, and everything reachable from those through fields,
 * subclasses, records, unions and containers. `all` when a module namespace
 * is exposed. An instance of any other class never has a view, so no runtime
 * store reaches its fields. */
export interface DynamicallyExposedClasses {
  all: boolean;
  classes: Set<string>;
  witnesses: Map<string, DynamicExposureWitness>;
  moduleNsWitness?: DynamicExposureWitness;
  /** Hierarchy family roots whose methods stay unreplaced throughout the
   * program because no class in the family (inheritance + generic siblings)
   * is exposed or has its prototype or property bag touched outside guarded
   * `classCallbackCall` slow paths. */
  intactUnexposedRoots?: ReadonlySet<string>;
  /** Subset of `intactUnexposedRoots` whose `%class.methodsIntact:<root>`
   * helper returns `!%g.%prototype.created.<root>` (required for 4-stmt Form A
   * `%callbackUnreplaced` guards, whereas 3-stmt Form B/C guards only depend
   * on `intactUnexposedRoots`). */
  intactUnexposedFormARoots?: ReadonlySet<string>;
  /** Maps any class name to its canonical family root key used in
   * `intactUnexposedRoots` and `intactUnexposedFormARoots`. */
  familyRoot?: (className: string) => string;
  /** Class dispatch helpers (e.g. `%method.value:*`) explicitly referenced
   * outside compiler-synthesized class dispatch helpers. */
  userReferencedHelpers?: ReadonlySet<string>;
  /** `%dyn.class.computed.*` / `%dyn.class.property.*` helpers whose receiver
   * `p.0` is proven at every direct call site to be a fresh plain `dynObjLit`. */
  plainReceiverHelpers?: ReadonlySet<string>;
  /** `%dyn.class.keys.*` helpers with no reachable call sites (only reached
   * from dead branches of `plainReceiverHelpers`). */
  deadDispatchHelpers?: ReadonlySet<string>;
}

export function dynamicallyExposedClasses(
  mod: IrModule,
  records = new Map((mod.records ?? []).map((r) => [r.id, r])),
  unions = new Map((mod.unions ?? []).map((u) => [u.id, u])),
  nodes?: IrNodeIndex,
  localFactsCache?: Int32CensusLocalFactsCache,
): DynamicallyExposedClasses {
  const classes = new Map((mod.classes ?? []).map((c) => [c.name, c]));
  const children = new Map<string, string[]>();
  for (const cls of classes.values())
    if (cls.base) {
      const list = children.get(cls.base);
      if (list) list.push(cls.name);
      else children.set(cls.base, [cls.name]);
    }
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
  // Union-find over inheritance (`base`) and generic instantiations (`genericOf`)
  // so exposing or mutating any class in a family activates the entire family.
  const ufParent = new Map<string, string>();
  const findRoot = (name: string): string => {
    let cur = name;
    while (ufParent.has(cur) && ufParent.get(cur) !== cur) cur = ufParent.get(cur)!;
    let p = name;
    while (ufParent.has(p) && ufParent.get(p) !== cur) {
      const next = ufParent.get(p)!;
      ufParent.set(p, cur);
      p = next;
    }
    return cur;
  };
  const unionFamily = (a: string, b: string): void => {
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra !== rb) ufParent.set(ra, rb);
  };
  for (const cls of classes.values()) {
    ufParent.set(cls.name, cls.name);
  }
  for (const cls of classes.values()) {
    if (cls.base && classes.has(cls.base)) unionFamily(cls.name, cls.base);
    if (cls.genericOf) {
      if (!ufParent.has(cls.genericOf)) ufParent.set(cls.genericOf, cls.genericOf);
      unionFamily(cls.name, cls.genericOf);
    }
  }
  const rootOf = (name: string): string => findRoot(name);
  const runtimeRooted = (name: string): boolean => {
    for (let c = classes.get(name); c; c = c.base ? classes.get(c.base) : undefined)
      if (c.runtime === true || (c.base !== undefined && !classes.has(c.base))) return true;
    return false;
  };
  // Every non-runtime-rooted class family is initially a candidate for intact
  // unreplaced methods; any real exposure or direct prototype/bag touch
  // activates its family root.
  const familyMembers = new Map<string, string[]>();
  for (const cls of classes.values()) {
    const r = rootOf(cls.name);
    const list = familyMembers.get(r);
    if (list) list.push(cls.name);
    else familyMembers.set(r, [cls.name]);
  }
  const intactRoots = new Set<string>();
  for (const [r, members] of familyMembers) {
    if (members.every((c) => !runtimeRooted(c))) intactRoots.add(r);
  }
  // If a `%class.methodsIntact:<root>` function exists with a body other than
  // `return !%g.%prototype.created.<root>` (i.e. `return false`), Form A's
  // `%callbackUnreplaced` is always false, while Form B (`dyn.sameValue`) still
  // holds until the family's prototype is actually mutated.
  const formAIntactRoots = new Set<string>();
  for (const fn of mod.functions) {
    if (!fn.name.startsWith("%class.methodsIntact:")) continue;
    const rawRoot = fn.name.slice("%class.methodsIntact:".length);
    if (!classes.has(rawRoot) || fn.body.length !== 1) continue;
    const ret = fn.body[0];
    if (
      ret?.kind === "return" &&
      ret.value?.kind === "unary" &&
      ret.value.op === "!" &&
      ret.value.operand.kind === "varRef" &&
      ret.value.operand.localId === `%g.%prototype.created.${rawRoot}`
    ) {
      const r = rootOf(rawRoot);
      if (intactRoots.has(r)) formAIntactRoots.add(r);
    }
  }
  const matchGuard = (e: IrExpr): CallbackUnreplacedSeq | null =>
    matchCallbackUnreplacedSeq(e, intactRoots, rootOf, formAIntactRoots);
  const classLabel = (name: string): string => {
    const cls = classes.get(name);
    return cls?.jsName && cls.jsName.length > 0 ? cls.jsName : name.replace(/^%(m\d+\.)?/, "");
  };
  const typeLabel = (type: IrType, depth = 0): string => {
    if (depth > 3) return type.kind;
    switch (type.kind) {
      case "f64":
        return "number";
      case "bool":
        return "boolean";
      case "object":
      case "classval":
        return classLabel(type.className);
      case "record": {
        const shape = records.get(type.shapeId);
        if (!shape) return type.shapeId;
        if (shape.tuple) {
          return `[${shape.fields.map((f) => typeLabel(f.type, depth + 1)).join(", ")}]`;
        }
        const parts = shape.fields.slice(0, 4).map((f) => f.name);
        if (shape.fields.length > 4) parts.push("...");
        if (shape.indexValue) parts.push(`[string]: ${typeLabel(shape.indexValue, depth + 1)}`);
        return `{ ${parts.join(", ")} }`;
      }
      case "array":
        return `${typeLabel(type.elem, depth + 1)}[]`;
      case "map":
        return `Map<${typeLabel(type.key, depth + 1)}, ${typeLabel(type.value, depth + 1)}>`;
      case "set":
        return `Set<${typeLabel(type.elem, depth + 1)}>`;
      case "union": {
        const u = unions.get(type.unionId);
        return u
          ? u.arms
              .slice(0, 3)
              .map((a) => typeLabel(a, depth + 1))
              .join(" | ")
          : type.unionId;
      }
      default:
        return type.kind;
    }
  };

  type BfsItem = {
    readonly type: IrType;
    readonly ownerLabel: string;
    readonly rootExprLoc: SrcLoc;
    readonly rootFn: string;
    readonly boundaryKind: string;
    readonly rootType: string;
    readonly fieldPath: readonly string[];
    readonly edges: readonly DynamicExposureEdge[];
  };

  const makeItem = (
    type: IrType,
    rootExprLoc: SrcLoc,
    rootFn: string,
    boundaryKind: string,
  ): BfsItem => {
    const label = typeLabel(type);
    return {
      type,
      ownerLabel: label,
      rootExprLoc,
      rootFn,
      boundaryKind,
      rootType: label,
      fieldPath: [],
      edges: [],
    };
  };

  const queue: BfsItem[] = [];
  const syntheticSeeds: BfsItem[] = [];
  // Seeds produced inside class-specific dispatch helpers or typedRef-guarded
  // branches: only activated once the owning class enters `exposedClasses`.
  const helperSeedsByClass = new Map<string, BfsItem[]>();
  // Seeds produced inside `%callbackUnreplaced`-guarded slow paths: only
  // activated once any class in the root hierarchy is exposed or touched.
  const guardedSlowPathSeedsByRoot = new Map<string, BfsItem[]>();
  const userReferencedHelpers = new Set<string>();
  const directlyActivatedRoots = new Set<string>();
  const pushMap = (map: Map<string, BfsItem[]>, key: string, item: BfsItem): void => {
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  };
  const helperOwnerByName = new Map<string, string>();
  for (const fn of mod.functions) {
    if (!isClassDispatchHelper(fn.name)) continue;
    const owner = classDispatchHelperOwner(fn, classes);
    if (owner !== null) helperOwnerByName.set(fn.name, owner);
  }

  type SeedTarget =
    | { readonly kind: "root" }
    | { readonly kind: "synthetic" }
    | { readonly kind: "classHelper"; readonly className: string }
    | { readonly kind: "guardedRoot"; readonly rootClass: string };

  let guardedSeedCount = 0;
  const emitSeed = (
    target: SeedTarget,
    type: IrType,
    rootExprLoc: SrcLoc,
    rootFn: string,
    boundaryKind: string,
  ): void => {
    if (DYN_KINDS.has(type.kind)) return;
    const item = makeItem(type, rootExprLoc, rootFn, boundaryKind);
    switch (target.kind) {
      case "root":
        queue.push(item);
        break;
      case "synthetic":
        syntheticSeeds.push(item);
        break;
      case "classHelper":
        pushMap(helperSeedsByClass, target.className, item);
        break;
      case "guardedRoot":
        guardedSeedCount++;
        pushMap(guardedSlowPathSeedsByRoot, target.rootClass, item);
        break;
    }
  };

  let pass1SawGuardOrHelper = false;
  const seededDynFrom = new Set<IrExpr>();
  const dynKinds = DYN_KINDS;
  const boundaryKinds = BOUNDARY_KINDS;
  const nonBoxingDynResult = NON_BOXING_DYN_RESULT;
  const nonExposingDynChild = NON_EXPOSING_DYN_CHILD;

  const singleDefIn = createSingleDefLookup(nodes);
  const { plainReceiverHelpers, deadKeyHelpers } = plainDynObjectDispatch(mod, singleDefIn, nodes);

  // Reusable traversal state + hoisted callbacks (zero per-node closures,
  // zero surviving RC cycles — cleared in `finally` after pass 1 & pass 2).
  let curFn: IrFunction | null = null;
  let curTarget: SeedTarget = { kind: "root" };
  let curInDispatchHelper = false;
  let curParentExpr: IrExpr | null = null;
  let curBoundary = false;
  let curBoxesNonDyn = false;
  let curBaseKind = "";
  let curDynChild = false;

  const seedHelperSafe = (type: IrType, loc: SrcLoc, kind: string): void => {
    const fn = curFn;
    if (fn === null) return;
    // A method value closure stored into a class prototype or dispatch
    // table (`dynFrom(closure)`) is invoked from dynamic code: its return
    // type can produce newly exposed instances (covariant), whereas its
    // parameter types only check already-dynamic arguments (contravariant).
    if (curInDispatchHelper && type.kind === "func") {
      emitSeed(curTarget, type.ret, loc, fn.name, kind);
      return;
    }
    emitSeed(curTarget, type, loc, fn.name, kind);
  };

  const inspectExprChild = (child: IrExpr): boolean => {
    const parent = curParentExpr;
    if (parent === null) return true;
    const isTernaryCond = parent.kind === "ternary" && child === parent.cond;
    const dyn = dynKinds.has(child.type.kind);
    if (!isTernaryCond) curDynChild ||= dyn;
    if (curBoxesNonDyn && (curBoundary || !dyn) && !isTernaryCond) {
      const loc = parent.loc.file !== "" ? parent.loc : child.loc;
      seedHelperSafe(child.type, loc, curBaseKind);
    }
    return true;
  };

  let scanExprCb: (e: IrExpr) => boolean = alwaysTrueExpr;
  let scanStmtCb: (s: IrStmt) => boolean = alwaysTrueStmt;

  scanExprCb = (e: IrExpr): boolean => {
    const fn = curFn;
    if (fn === null) return true;
    const target = curTarget;
    const inDispatchHelper = curInDispatchHelper;
    // Inside non-dispatch code, a `%callbackUnreplaced`-guarded slow path only
    // executes if the hierarchy's prototype or an instance's `%dynProperties`
    // is touched elsewhere. Walk its fast path under `target` and defer its
    // slow-path `else_` arms under `guardedRoot`.
    if (!inDispatchHelper && target.kind === "root") {
      if (e.kind === "seqExpr") {
        const guarded = matchGuard(e);
        if (guarded !== null) {
          pass1SawGuardOrHelper = true;
          const slowTarget: SeedTarget = { kind: "guardedRoot", rootClass: guarded.rootClass };
          for (let i = 0; i < guarded.fastStmts.length; i++) scanStmtCb(guarded.fastStmts[i]!);
          for (let i = 0; i < guarded.fastExprs.length; i++) scanExprCb(guarded.fastExprs[i]!);
          curTarget = slowTarget;
          for (let i = 0; i < guarded.slowExprs.length; i++) scanExprCb(guarded.slowExprs[i]!);
          curTarget = target;
          return true;
        }
      }
    }

    if (!inDispatchHelper && target.kind === "root") {
      const ref = exprFunctionReference(e);
      if (ref !== undefined && isClassDispatchHelper(ref)) {
        pass1SawGuardOrHelper = true;
        const owner = helperOwnerByName.get(ref);
        if (owner !== undefined) {
          userReferencedHelpers.add(ref);
          directlyActivatedRoots.add(rootOf(owner));
          emitSeed(target, { kind: "object", className: owner }, e.loc, fn.name, "helperRef");
        }
      }
      if (
        e.kind === "call" &&
        isClassDispatchHelper(e.callee) &&
        !e.callee.startsWith("%class.methodsIntact:")
      ) {
        pass1SawGuardOrHelper = true;
        const owner = helperOwnerByName.get(e.callee);
        if (owner !== undefined) {
          userReferencedHelpers.add(e.callee);
          directlyActivatedRoots.add(rootOf(owner));
          emitSeed(target, { kind: "object", className: owner }, e.loc, fn.name, "helperCall");
        }
      }
    }

    if (!(e.kind === "dynFrom" && seededDynFrom.has(e))) {
      if (e.kind === "dynObjLit") {
        const fields = e.fields;
        if (fields !== undefined) {
          for (let i = 0; i < fields.length; i++) {
            const field = fields[i]!;
            if (field.value.kind === "dynFrom") {
              seededDynFrom.add(field.value);
              const loc = field.value.loc.file !== "" ? field.value.loc : e.loc;
              emitSeed(target, field.value.value.type, loc, fn.name, "dynObjLit");
            }
          }
        }
      }
      const dynResult = dynKinds.has(e.type.kind);
      const boundary = boundaryKinds.has(e.kind);
      // Inside compiler-synthesized class dispatch helpers, `dynCheck` unboxes
      // an already-dynamic value into a parameter/receiver type (contravariant:
      // it can only succeed if an instance of that class already escaped to
      // `dyn` elsewhere) and never exposes a new class.
      const skipContravariantUnbox = inDispatchHelper && e.kind === "dynCheck";
      if (!skipContravariantUnbox) {
        const baseKind =
          e.kind === "libCall"
            ? `libCall:${e.fn}`
            : boundary
              ? e.kind
              : dynResult
                ? `toDyn:${e.kind}`
                : e.kind === "recordLit"
                  ? "recordLit:mixed-dyn-field"
                  : `fromDyn:${e.kind}`;
        const boxesNonDynChildren = boundary || (dynResult && !nonBoxingDynResult.has(e.kind));
        curParentExpr = e;
        curBoundary = boundary;
        curBoxesNonDyn = boxesNonDynChildren;
        curBaseKind = baseKind;
        curDynChild = false;
        everyExprChild(e, inspectExprChild, alwaysTrueStmt);
        const dynChild = curDynChild;
        curParentExpr = null;
        // Error helpers construct runtime errors or always throw: their
        // class-typed result is an Error instance or an unreachable dummy.
        const errorHelper = e.kind === "libCall" && e.fn.startsWith("error.");
        if (
          (boundary && !errorHelper) ||
          (dynChild && !dynResult && !nonExposingDynChild.has(e.kind))
        ) {
          const resultKind =
            !boundary && !dynResult && e.kind === "recordLit"
              ? "recordLit:mixed-dyn-field"
              : baseKind;
          seedHelperSafe(e.type, e.loc, resultKind);
        }
      }
    }

    return everyExprChild(e, scanExprCb, scanStmtCb);
  };

  scanStmtCb = (s: IrStmt): boolean => {
    const fn = curFn;
    if (fn === null) return true;
    const target = curTarget;
    const inDispatchHelper = curInDispatchHelper;
    if (s.kind === "throw") emitSeed(target, s.value.type, s.loc, fn.name, "throw");
    if (
      !inDispatchHelper &&
      target.kind === "root" &&
      s.kind === "fieldSet" &&
      s.field === "%dynProperties"
    ) {
      directlyActivatedRoots.add(rootOf(s.className));
      emitSeed(
        target,
        { kind: "object", className: s.className },
        s.loc,
        fn.name,
        "fieldSet:%dynProperties",
      );
    }
    if (inDispatchHelper && s.kind === "if") {
      if (plainReceiverHelpers.has(fn.name) && isPlainObjectImpossibleGuard(s.cond, "p.0")) {
        scanExprCb(s.cond);
        if (s.else_) for (let i = 0; i < s.else_.length; i++) scanStmtCb(s.else_[i]!);
        return true;
      }
      const branchCls = typedRefBranchClass(s.cond, classes);
      if (branchCls !== null) {
        scanExprCb(s.cond);
        const branchTarget: SeedTarget = { kind: "classHelper", className: branchCls };
        curTarget = branchTarget;
        for (let i = 0; i < s.then.length; i++) scanStmtCb(s.then[i]!);
        curTarget = target;
        if (s.else_) for (let i = 0; i < s.else_.length; i++) scanStmtCb(s.else_[i]!);
        return true;
      }
    }
    if (inDispatchHelper && s.kind === "switch") {
      if (plainReceiverHelpers.has(fn.name) && isPlainObjectImpossibleClassCase(s, "p.0")) {
        scanExprCb(s.disc);
        for (let i = 0; i < s.cases.length; i++) {
          const c = s.cases[i]!;
          if (c.test !== null) scanExprCb(c.test);
          if (c.test !== null && c.test.kind === "numLit" && c.test.value !== 0) continue;
          for (let j = 0; j < c.body.length; j++) scanStmtCb(c.body[j]!);
        }
        return true;
      }
      const caseMap = classCaseSwitchClasses(s, classes);
      if (caseMap !== null) {
        scanExprCb(s.disc);
        for (let i = 0; i < s.cases.length; i++) {
          const c = s.cases[i]!;
          if (c.test !== null) scanExprCb(c.test);
          const caseClasses = c.test?.kind === "numLit" ? caseMap.get(c.test.value) : undefined;
          if (caseClasses !== undefined && caseClasses !== null) {
            for (let k = 0; k < caseClasses.length; k++) {
              curTarget = { kind: "classHelper", className: caseClasses[k]! };
              for (let j = 0; j < c.body.length; j++) scanStmtCb(c.body[j]!);
            }
            curTarget = target;
          } else {
            for (let j = 0; j < c.body.length; j++) scanStmtCb(c.body[j]!);
          }
        }
        return true;
      }
    }
    return everyStmtChild(s, scanExprCb, scanStmtCb);
  };

  // Pass 1: non-dispatch functions first so `userReferencedHelpers` is known
  // before scanning class dispatch helpers.
  const exposedCacheGet = localFactsCache?.getExposedClasses;
  const exposedCacheSet = localFactsCache?.setExposedClasses;
  const exposedVerify = localFactsCache !== undefined && localFactsCache.verify;
  const rootTarget: SeedTarget = { kind: "root" };
  try {
    for (const fn of mod.functions) {
      if (isClassDispatchHelper(fn.name)) continue;
      let fnDigest: string | null = null;
      let cachedClean = false;
      if (
        localFactsCache !== undefined &&
        exposedCacheGet !== undefined &&
        exposedCacheSet !== undefined
      ) {
        fnDigest = functionDigestCached(fn);
        const hit = localFactsCache.getExposedClasses?.(fnDigest) ?? null;
        if (hit !== null && (hit.flags & 1) !== 0) {
          if (!exposedVerify) continue;
          cachedClean = true;
        }
      }
      const qBefore = queue.length;
      const gBefore = guardedSeedCount;
      const hBefore = userReferencedHelpers.size;
      const rBefore = directlyActivatedRoots.size;
      pass1SawGuardOrHelper = false;
      curFn = fn;
      curTarget = rootTarget;
      curInDispatchHelper = false;
      for (let i = 0; i < fn.body.length; i++) scanStmtCb(fn.body[i]!);
      const producedAny =
        queue.length !== qBefore ||
        guardedSeedCount !== gBefore ||
        userReferencedHelpers.size !== hBefore ||
        directlyActivatedRoots.size !== rBefore;
      if (cachedClean && producedAny) {
        throw new Error(`emit-local-facts exposedClasses verify mismatch in ${fn.name}`);
      }
      if (
        localFactsCache !== undefined &&
        exposedCacheGet !== undefined &&
        exposedCacheSet !== undefined &&
        fnDigest !== null &&
        !cachedClean
      ) {
        const isClean = !producedAny && !pass1SawGuardOrHelper;
        localFactsCache.setExposedClasses?.(fnDigest, {
          flags: isClean ? 1 : 0,
          exposedClasses: EMPTY_STR_ARRAY_SLOTS,
          classRefNames: EMPTY_STR_ARRAY_SLOTS,
          ctorCalls: EMPTY_STR_ARRAY_SLOTS,
        });
      }
    }
    // Pass 2: class dispatch helpers.
    for (const fn of mod.functions) {
      if (!isClassDispatchHelper(fn.name)) continue;
      if (deadKeyHelpers.has(fn.name)) continue;
      const owner = classDispatchHelperOwner(fn, classes);
      let target: SeedTarget;
      if (userReferencedHelpers.has(fn.name)) {
        target = { kind: "root" };
      } else if (owner !== null) {
        target = { kind: "classHelper", className: owner };
      } else if (fn.name.startsWith("%dyn.class.") || fn.name === "%prototype.instance") {
        // Polymorphic `%dyn.class.*` top-level dispatch code only handles values
        // already exposed to `dyn`; per-class branches switch to `classHelper`.
        target = { kind: "classHelper", className: "__polymorphic_unused__" };
      } else {
        target = { kind: "synthetic" };
      }
      curFn = fn;
      curTarget = target;
      curInDispatchHelper = true;
      for (let i = 0; i < fn.body.length; i++) scanStmtCb(fn.body[i]!);
    }
  } finally {
    curFn = null;
    curParentExpr = null;
    scanExprCb = alwaysTrueExpr;
    scanStmtCb = alwaysTrueStmt;
  }

  const exposedClasses = new Set<string>();
  const witnesses = new Map<string, DynamicExposureWitness>();
  const seenNamed = new Set<string>();
  const drainedHelperClasses = new Set<string>();
  const activatedRoots = new Set<string>();
  const pendingHelperSeeds: BfsItem[] = [];
  let exposeAll = false;
  let moduleNsWitness: DynamicExposureWitness | undefined;

  const activateRoot = (root: string): void => {
    if (activatedRoots.has(root)) return;
    activatedRoots.add(root);
    const deferred = guardedSlowPathSeedsByRoot.get(root);
    if (deferred !== undefined) {
      for (const item of deferred) queue.push(item);
    }
  };
  for (const root of directlyActivatedRoots) activateRoot(root);

  const expandClass = (className: string, cur: BfsItem): void => {
    // A live dyn view of an instance materializes its fields as live
    // views in turn: everything reachable from an exposed class is exposed.
    for (const name of subtree(className)) {
      if (exposedClasses.has(name)) continue;
      exposedClasses.add(name);
      const owner = classLabel(name);
      const cls = classes.get(name);
      const witness: DynamicExposureWitness =
        name === className
          ? {
              rootExprLoc: cur.rootExprLoc,
              rootFn: cur.rootFn,
              boundaryKind: cur.boundaryKind,
              rootType: cur.rootType,
              fieldPath: cur.fieldPath,
              edges: cur.edges,
            }
          : {
              rootExprLoc: cur.rootExprLoc,
              rootFn: cur.rootFn,
              boundaryKind: cur.boundaryKind,
              rootType: cur.rootType,
              fieldPath: [...cur.fieldPath, `<subclass>: ${owner}`],
              edges: [
                ...cur.edges,
                {
                  owner: classLabel(className),
                  field: "<subclass>",
                  target: owner,
                  ...(cls?.loc !== undefined ? { loc: cls.loc } : {}),
                },
              ],
            };
      witnesses.set(name, witness);
      activateRoot(rootOf(name));
      for (const field of cls?.fields ?? []) {
        if (DYN_KINDS.has(field.type.kind)) continue;
        const target = typeLabel(field.type);
        const step = `${owner}.${field.name}: ${target}`;
        const edge: DynamicExposureEdge = {
          owner,
          field: field.name,
          target,
          ...(cls?.loc !== undefined ? { loc: cls.loc } : {}),
        };
        queue.push({
          type: field.type,
          ownerLabel: target,
          rootExprLoc: witness.rootExprLoc,
          rootFn: witness.rootFn,
          boundaryKind: witness.boundaryKind,
          rootType: witness.rootType,
          fieldPath: [...witness.fieldPath, step],
          edges: [...witness.edges, edge],
        });
      }
      // Queue seeds boxed inside this class's dispatch helpers (e.g. getters
      // exposed through `%class.view:<C>:*` or `%dyn.class.property.*`) AFTER
      // direct field BFS, preserving the owner's user-facing exposure witness.
      if (!drainedHelperClasses.has(name)) {
        drainedHelperClasses.add(name);
        const helperItems = helperSeedsByClass.get(name);
        if (helperItems !== undefined) {
          for (const item of helperItems) {
            const target = typeLabel(item.type);
            pendingHelperSeeds.push({
              type: item.type,
              ownerLabel: target,
              rootExprLoc: witness.rootExprLoc,
              rootFn: witness.rootFn,
              boundaryKind: witness.boundaryKind,
              rootType: witness.rootType,
              fieldPath: [...witness.fieldPath, `<dispatch>: ${target}`],
              edges: [...witness.edges, { owner, field: "<dispatch>", target }],
            });
          }
        }
      }
    }
  };

  const drainQueue = (): void => {
    for (let head = 0; head < queue.length; head += 1) {
      const cur = queue[head]!;
      const t = cur.type;
      switch (t.kind) {
        case "object":
        case "classval":
          expandClass(t.className, cur);
          break;
        case "moduleNs":
          exposeAll = true;
          moduleNsWitness ??= {
            rootExprLoc: cur.rootExprLoc,
            rootFn: cur.rootFn,
            boundaryKind: cur.boundaryKind,
            rootType: cur.rootType,
            fieldPath: cur.fieldPath,
            edges: cur.edges,
          };
          break;
        case "record": {
          const key = `r:${t.shapeId}`;
          if (seenNamed.has(key)) break;
          seenNamed.add(key);
          const shape = records.get(t.shapeId);
          const owner = cur.ownerLabel || typeLabel(t);
          for (const field of shape?.fields ?? []) {
            if (DYN_KINDS.has(field.type.kind)) continue;
            const target = typeLabel(field.type);
            queue.push({
              ...cur,
              type: field.type,
              ownerLabel: target,
              fieldPath: [...cur.fieldPath, `${field.name}: ${target}`],
              edges: [...cur.edges, { owner, field: field.name, target }],
            });
          }
          if (shape?.indexValue && !DYN_KINDS.has(shape.indexValue.kind)) {
            const target = typeLabel(shape.indexValue);
            queue.push({
              ...cur,
              type: shape.indexValue,
              ownerLabel: target,
              fieldPath: [...cur.fieldPath, `[index]: ${target}`],
              edges: [...cur.edges, { owner, field: "[index]", target }],
            });
          }
          break;
        }
        case "union": {
          const key = `u:${t.unionId}`;
          if (seenNamed.has(key)) break;
          seenNamed.add(key);
          for (const arm of unions.get(t.unionId)?.arms ?? []) {
            if (!DYN_KINDS.has(arm.kind)) {
              queue.push({ ...cur, type: arm, ownerLabel: typeLabel(arm) });
            }
          }
          break;
        }
        case "array": {
          const target = typeLabel(t.elem);
          queue.push({
            ...cur,
            type: t.elem,
            ownerLabel: target,
            fieldPath: [...cur.fieldPath, `[]: ${target}`],
            edges: [...cur.edges, { owner: cur.ownerLabel || typeLabel(t), field: "[]", target }],
          });
          break;
        }
        case "map": {
          const owner = cur.ownerLabel || typeLabel(t);
          if (!DYN_KINDS.has(t.key.kind)) {
            const keyTarget = typeLabel(t.key);
            queue.push({
              ...cur,
              type: t.key,
              ownerLabel: keyTarget,
              fieldPath: [...cur.fieldPath, `Map.key: ${keyTarget}`],
              edges: [...cur.edges, { owner, field: "Map.key", target: keyTarget }],
            });
          }
          if (!DYN_KINDS.has(t.value.kind)) {
            const valTarget = typeLabel(t.value);
            queue.push({
              ...cur,
              type: t.value,
              ownerLabel: valTarget,
              fieldPath: [...cur.fieldPath, `Map.value: ${valTarget}`],
              edges: [...cur.edges, { owner, field: "Map.value", target: valTarget }],
            });
          }
          break;
        }
        case "set": {
          if (!DYN_KINDS.has(t.elem.kind)) {
            const elemTarget = typeLabel(t.elem);
            queue.push({
              ...cur,
              type: t.elem,
              ownerLabel: elemTarget,
              fieldPath: [...cur.fieldPath, `Set.elem: ${elemTarget}`],
              edges: [
                ...cur.edges,
                { owner: cur.ownerLabel || typeLabel(t), field: "Set.elem", target: elemTarget },
              ],
            });
          }
          break;
        }
        case "func": {
          for (let i = 0; i < t.params.length; i++) {
            const p = t.params[i]!;
            if (!DYN_KINDS.has(p.kind)) {
              queue.push({ ...cur, type: p, ownerLabel: typeLabel(p) });
            }
          }
          if (!DYN_KINDS.has(t.ret.kind)) {
            queue.push({ ...cur, type: t.ret, ownerLabel: typeLabel(t.ret) });
          }
          break;
        }
        case "promise":
          if (!DYN_KINDS.has(t.inner.kind)) {
            queue.push({ ...cur, type: t.inner, ownerLabel: typeLabel(t.inner) });
          }
          break;
        case "generator":
          if (!DYN_KINDS.has(t.yieldT.kind)) {
            queue.push({ ...cur, type: t.yieldT, ownerLabel: typeLabel(t.yieldT) });
          }
          if (!DYN_KINDS.has(t.retT.kind)) {
            queue.push({ ...cur, type: t.retT, ownerLabel: typeLabel(t.retT) });
          }
          if (!DYN_KINDS.has(t.nextT.kind)) {
            queue.push({ ...cur, type: t.nextT, ownerLabel: typeLabel(t.nextT) });
          }
          break;
        default:
          break;
      }
    }
  };
  drainQueue();
  while (pendingHelperSeeds.length > 0) {
    queue.length = 0;
    for (const item of pendingHelperSeeds) queue.push(item);
    pendingHelperSeeds.length = 0;
    drainQueue();
  }
  if (syntheticSeeds.length > 0) {
    queue.length = 0;
    for (const item of syntheticSeeds) queue.push(item);
    drainQueue();
    while (pendingHelperSeeds.length > 0) {
      queue.length = 0;
      for (const item of pendingHelperSeeds) queue.push(item);
      pendingHelperSeeds.length = 0;
      drainQueue();
    }
  }
  const intactUnexposedRoots = new Set<string>();
  const intactUnexposedFormARoots = new Set<string>();
  if (!exposeAll) {
    for (const [root, members] of familyMembers) {
      if (
        intactRoots.has(root) &&
        !activatedRoots.has(root) &&
        members.every((c) => !exposedClasses.has(c))
      ) {
        intactUnexposedRoots.add(root);
        if (formAIntactRoots.has(root)) intactUnexposedFormARoots.add(root);
      }
    }
  }
  return {
    all: exposeAll,
    classes: exposedClasses,
    witnesses,
    ...(moduleNsWitness !== undefined ? { moduleNsWitness } : {}),
    intactUnexposedRoots,
    intactUnexposedFormARoots,
    familyRoot: rootOf,
    userReferencedHelpers,
    plainReceiverHelpers,
    deadDispatchHelpers: deadKeyHelpers,
  };
}

/** Matches a guarded `classCallbackCall` seqExpr whose slow path is proven
 * unreachable using `exposed`: 4-stmt Form A requires `intactUnexposedFormARoots`
 * while 3-stmt Form B/C requires `intactUnexposedRoots`. */
export function matchUnexposedCallbackSeq(
  expr: IrExpr,
  exposed: DynamicallyExposedClasses | null | undefined,
  onQueriedRoot?: (rawClassName: string) => void,
): CallbackUnreplacedSeq | null {
  const intact = exposed?.intactUnexposedRoots;
  if (onQueriedRoot === undefined && (intact === undefined || intact.size === 0)) return null;
  const emptySet: ReadonlySet<string> = EMPTY_STR_SET_SLOTS;
  return matchCallbackUnreplacedSeq(
    expr,
    intact ?? emptySet,
    exposed?.familyRoot,
    exposed?.intactUnexposedFormARoots ?? intact ?? emptySet,
    onQueriedRoot,
  );
}

const EMPTY_STR_SET_SLOTS: ReadonlySet<string> = new Set();

/** How functions can be reached besides direct calls: as values (closures,
 * the entry, constructors behind class values: `valueEscaped`), through
 * virtual dispatch (`virtualTargets`), or as vtable entries the runtime
 * calls (`runtimeVirtual`: methods of runtime-rooted hierarchies). */
export function functionCallFacts(
  mod: IrModule,
  classes: ReadonlyMap<string, IrClassDef>,
  subtree: (className: string) => string[],
  nodes?: IrNodeIndex,
  exposed?: DynamicallyExposedClasses,
  localFactsCache?: Int32CensusLocalFactsCache,
): {
  valueEscaped: Set<string>;
  virtualTargets: Set<string>;
  runtimeVirtual: (name: string) => boolean;
} {
  const escaped = new Set<string>();
  if (exposed !== undefined && !exposed.all) {
    escaped.add(mod.entry);
    for (const entry of mod.lib?.exports ?? []) escaped.add(entry.fnName);
    for (const name of mod.exportedFunctions ?? []) escaped.add(name);
    for (const fn of mod.functions) if (fn.jsEntry !== undefined) escaped.add(fn.jsEntry);
    for (const cls of mod.classes ?? []) {
      const clsExposed = exposed.classes.has(cls.name);
      if (
        cls.prototypeDataHelper !== undefined &&
        (clsExposed || exposed.userReferencedHelpers?.has(cls.prototypeDataHelper))
      )
        escaped.add(cls.prototypeDataHelper);
      if (
        cls.instancePrototypeHelper !== undefined &&
        (clsExposed || exposed.userReferencedHelpers?.has(cls.instancePrototypeHelper))
      )
        escaped.add(cls.instancePrototypeHelper);
      if (cls.arrayFields !== undefined) escaped.add(cls.arrayFields);
      if (cls.arraySpecies !== undefined) escaped.add(cls.arraySpecies);
      if (
        cls.stringTagHelper !== undefined &&
        (clsExposed || exposed.userReferencedHelpers?.has(cls.stringTagHelper))
      )
        escaped.add(cls.stringTagHelper);
      if (clsExposed) {
        for (const accessor of cls.viewAccessors ?? []) escaped.add(accessor.helper);
      } else {
        for (const accessor of cls.viewAccessors ?? [])
          if (exposed.userReferencedHelpers?.has(accessor.helper)) escaped.add(accessor.helper);
      }
    }
    for (const link of mod.recordLinks ?? []) escaped.add(link.compose);
  } else {
    for (const name of moduleFunctionReferences(mod)) escaped.add(name);
  }
  const virtualTargets = new Set<string>();
  // Virtual dispatch: a `virtualCall` can reach the method's implementation
  // in any class of the receiver's subtree or the one it inherits. Classes
  // under a runtime-provided root keep every method escaped: the runtime
  // calls their vtable entries directly.
  const runtimeRooted = (name: string): boolean => {
    for (let c = classes.get(name); c; c = c.base ? classes.get(c.base) : undefined)
      if (c.runtime || (c.base && !classes.has(c.base))) return true;
    return false;
  };
  const runtimePrefixes: string[] = [];
  for (const cls of classes.values())
    if (runtimeRooted(cls.name)) runtimePrefixes.push(`%${cls.name}.`);
  // A class value can reach `new` through its construct thunk; one that
  // only feeds an instanceof interval check cannot. Class references are
  // checked once every function has contributed its tested-only ones.
  const testedOnly = new Set<IrExpr>();
  const classRefs: (IrExpr & { kind: "classRef" })[] = [];
  const intactUnexposed = exposed?.intactUnexposedRoots;
  const callFactScan = nodes?.scan(CALL_FACT_KINDS);
  const seqExprScan = nodes?.scan(["seqExpr"]);
  const canCacheCallFacts =
    localFactsCache !== undefined &&
    localFactsCache.getCallFacts !== undefined &&
    localFactsCache.setCallFacts !== undefined;
  const callFactsVerify = localFactsCache !== undefined && localFactsCache.verify;
  const filterGuardsGlobal = intactUnexposed !== undefined && intactUnexposed.size > 0;
  const hasUnexposedGuard = (e: IrExpr): boolean => matchUnexposedCallbackSeq(e, exposed) !== null;
  // Reusable per-function state + hoisted callbacks for tree-walk branch/guard
  // filtering (zero per-node closures, zero per-function RC cycles).
  const bound = new Map<string, IrExpr>();
  const reads = new Map<string, number>();
  const tests = new Map<string, number>();
  const writes = new Map<string, number>();
  let curFnEscapedRefs: Set<string> | null = null;
  let curFnVirtualPairs: Set<string> | null = null;
  const fnClassRefs: (IrExpr & { kind: "classRef" })[] = [];
  let curCanUseFnCache = false;
  let curFilterBranches = false;
  let curFilterGuards = false;
  let curPlainReceiver = false;

  const count = (map: Map<string, number>, id: string): void => {
    map.set(id, (map.get(id) ?? 0) + 1);
  };
  const onExpr = (e: IrExpr): void => {
    const referenced = exprFunctionReference(e);
    if (referenced !== undefined) {
      escaped.add(referenced);
      if (curFnEscapedRefs !== null) curFnEscapedRefs.add(referenced);
    }
    if (e.kind === "virtualCall") {
      if (curFnVirtualPairs !== null) curFnVirtualPairs.add(`${e.className}\0${e.method}`);
      for (const name of subtree(e.className)) virtualTargets.add(`%${name}.${e.method}`);
      for (let c = classes.get(e.className); c; c = c.base ? classes.get(c.base) : undefined)
        virtualTargets.add(`%${c.name}.${e.method}`);
    } else if (e.kind === "instanceOfValue") {
      if (e.classValue.kind === "classRef") testedOnly.add(e.classValue);
      else if (e.classValue.kind === "varRef") count(tests, e.classValue.localId);
    } else if (e.kind === "varRef") count(reads, e.localId);
    else if (e.kind === "assignExpr" || e.kind === "incDec") count(writes, e.localId);
    else if (e.kind === "classRef") {
      classRefs.push(e);
      if (curCanUseFnCache) fnClassRefs.push(e);
    }
  };
  const onStmt = (s: IrStmt): void => {
    if (s.kind === "varDecl" && s.init?.kind === "classRef") bound.set(s.localId, s.init);
    if (s.kind === "assign" || s.kind === "forOf" || s.kind === "varDecl") count(writes, s.localId);
  };
  const csrVisit = { expr: onExpr, stmt: onStmt };

  let visitExprCb: (e: IrExpr) => boolean = alwaysTrueExpr;
  let visitStmtCb: (s: IrStmt) => boolean = alwaysTrueStmt;
  visitExprCb = (e: IrExpr): boolean => {
    if (curFilterGuards && !curFilterBranches) {
      const guarded = matchUnexposedCallbackSeq(e, exposed);
      if (guarded !== null) {
        for (let i = 0; i < guarded.fastStmts.length; i++) visitStmtCb(guarded.fastStmts[i]!);
        for (let i = 0; i < guarded.fastExprs.length; i++) visitExprCb(guarded.fastExprs[i]!);
        return true;
      }
    }
    onExpr(e);
    return everyExprChild(e, visitExprCb, visitStmtCb);
  };
  visitStmtCb = (s: IrStmt): boolean => {
    if (curFilterBranches && s.kind === "if") {
      const deadPlain = curPlainReceiver && isPlainObjectImpossibleGuard(s.cond, "p.0");
      const branchCls =
        !deadPlain && exposed !== undefined && !exposed.all
          ? typedRefBranchClass(s.cond, classes)
          : null;
      if (
        deadPlain ||
        (branchCls !== null && exposed !== undefined && !exposed.classes.has(branchCls))
      ) {
        visitExprCb(s.cond);
        if (s.else_) for (let i = 0; i < s.else_.length; i++) visitStmtCb(s.else_[i]!);
        return true;
      }
    }
    if (curFilterBranches && s.kind === "switch") {
      const deadPlainSwitch = curPlainReceiver && isPlainObjectImpossibleClassCase(s, "p.0");
      const caseMap =
        !deadPlainSwitch && exposed !== undefined && !exposed.all
          ? classCaseSwitchClasses(s, classes)
          : null;
      if (deadPlainSwitch || caseMap !== null) {
        onStmt(s);
        visitExprCb(s.disc);
        for (let i = 0; i < s.cases.length; i++) {
          const c = s.cases[i]!;
          if (c.test !== null) visitExprCb(c.test);
          if (deadPlainSwitch && c.test !== null && c.test.kind === "numLit" && c.test.value !== 0)
            continue;
          if (caseMap !== null && c.test?.kind === "numLit" && exposed !== undefined) {
            const caseClasses = caseMap.get(c.test.value);
            if (
              caseClasses !== undefined &&
              caseClasses !== null &&
              caseClasses.every((cls) => !exposed.classes.has(cls))
            )
              continue;
          }
          for (let j = 0; j < c.body.length; j++) visitStmtCb(c.body[j]!);
        }
        return true;
      }
    }
    onStmt(s);
    return everyStmtChild(s, visitExprCb, visitStmtCb);
  };

  try {
    for (const fn of mod.functions) {
      if (exposed !== undefined && !isReachableDispatchHelper(fn, classes, exposed)) continue;
      const plainReceiver = exposed?.plainReceiverHelpers?.has(fn.name) === true;
      const filterBranches =
        exposed !== undefined && (!exposed.all || plainReceiver) && isClassDispatchHelper(fn.name);
      const fnHasSeqExpr =
        nodes !== undefined && seqExprScan !== undefined
          ? !nodes.lacksKinds(fn, seqExprScan)
          : true;
      const canUseFnCache =
        canCacheCallFacts && !filterBranches && !(filterGuardsGlobal && fnHasSeqExpr);
      let fnDigest: string | null = null;
      if (canUseFnCache && localFactsCache !== undefined && !callFactsVerify) {
        fnDigest = functionDigestCached(fn);
        const cached = localFactsCache.getCallFacts?.(fnDigest) ?? null;
        if (cached !== null && (!filterGuardsGlobal || (cached.flags & 1) === 0)) {
          for (let i = 0; i < cached.closures.length; i++) escaped.add(cached.closures[i]!);
          for (let i = 0; i < cached.virtuals.length; i++) {
            const vk = cached.virtuals[i]!;
            const cut = vk.indexOf("\0");
            const cls = vk.slice(0, cut);
            const method = vk.slice(cut + 1);
            for (const name of subtree(cls)) virtualTargets.add(`%${name}.${method}`);
            for (let c = classes.get(cls); c; c = c.base ? classes.get(c.base) : undefined)
              virtualTargets.add(`%${c.name}.${method}`);
          }
          for (let i = 0; i < cached.newClasses.length; i++) {
            escaped.add(`%${cached.newClasses[i]!}.constructor`);
          }
          continue;
        }
      }
      // Direct operands, and unboxed locals bound once to a class reference
      // and read only as instanceof operands (the lowering's temporary).
      bound.clear();
      reads.clear();
      tests.clear();
      writes.clear();
      fnClassRefs.length = 0;
      const fnEscapedRefs = canUseFnCache ? new Set<string>() : null;
      const fnVirtualPairs = canUseFnCache ? new Set<string>() : null;
      curFnEscapedRefs = fnEscapedRefs;
      curFnVirtualPairs = fnVirtualPairs;
      curCanUseFnCache = canUseFnCache;
      curFilterBranches = filterBranches;
      curPlainReceiver = plainReceiver;
      // Only leave the fast CSR `walkFunction` path when `fn` actually has a
      // matching unexposed callback `seqExpr` (most `seqExpr` nodes are ordinary
      // comma/lowering temps, not `%callbackUnreplaced` guards).
      const filterGuards =
        filterGuardsGlobal &&
        fnHasSeqExpr &&
        !filterBranches &&
        (nodes === undefined ||
          seqExprScan === undefined ||
          hasMatchingExpr(fn, seqExprScan, hasUnexposedGuard));
      curFilterGuards = filterGuards;
      if (!filterBranches && !filterGuards) {
        walkFunction(fn, callFactScan, csrVisit);
      } else {
        for (let i = 0; i < fn.body.length; i++) visitStmtCb(fn.body[i]!);
      }
      const boxed = new Set(fn.locals.filter((l) => l.boxed).map((l) => l.id));
      for (const [id, ref] of bound)
        if (!boxed.has(id) && writes.get(id) === 1 && reads.get(id) === tests.get(id))
          testedOnly.add(ref);
      if (canUseFnCache) {
        const digest = fnDigest ?? functionDigestCached(fn);
        const escapingClasses = new Set<string>();
        for (let ci = 0; ci < fnClassRefs.length; ci++) {
          const cr = fnClassRefs[ci]!;
          if (!testedOnly.has(cr)) escapingClasses.add(cr.className);
        }
        const setToArr = (s: Set<string> | null): readonly string[] => {
          if (s === null || s.size === 0) return EMPTY_STR_ARRAY_SLOTS;
          const arr: string[] = [];
          for (const v of s) arr.push(v);
          if (arr.length > 1) arr.sort();
          return arr;
        };
        const freshFact: CachedFunctionCallFactsLike = {
          flags: fnHasSeqExpr ? 1 : 0,
          callees: EMPTY_STR_ARRAY_SLOTS,
          virtuals: setToArr(fnVirtualPairs),
          closures: setToArr(fnEscapedRefs),
          newClasses: setToArr(escapingClasses),
        };
        if (localFactsCache !== undefined) {
          if (callFactsVerify) {
            const prev = localFactsCache.getCallFacts?.(digest) ?? null;
            if (
              prev !== null &&
              (prev.closures.length !== freshFact.closures.length ||
                prev.virtuals.length !== freshFact.virtuals.length ||
                prev.newClasses.length !== freshFact.newClasses.length)
            ) {
              throw new Error(`emit-local-facts callFacts verify mismatch in ${fn.name}`);
            }
          }
          localFactsCache.setCallFacts?.(digest, freshFact);
        }
      }
    }
  } finally {
    curFnEscapedRefs = null;
    curFnVirtualPairs = null;
    fnClassRefs.length = 0;
    visitExprCb = alwaysTrueExpr;
    visitStmtCb = alwaysTrueStmt;
  }
  for (const e of classRefs) if (!testedOnly.has(e)) escaped.add(`%${e.className}.constructor`);
  const runtimeVirtual = (name: string): boolean =>
    runtimePrefixes.some((prefix) => name.startsWith(prefix));
  return { valueEscaped: escaped, virtualTargets, runtimeVirtual };
}

/** Facts about the same module that a caller has already computed. */
export interface Int32SlotInputs {
  dynamicStores?: DynamicFieldStores;
  /** Precomputed dynamically-exposed classes for `mod`, shared with downstream
   * analyses (e.g. `analyzeFinalFields`) to avoid redundant full-module walks. */
  exposed?: DynamicallyExposedClasses;
  initializerBindings?: ReadonlyMap<string, IrGlobal[]>;
  /** The module's node index, read instead of walking the bodies. */
  nodes?: IrNodeIndex;
  /** Proven in-bounds TypedArray reads for each function, supplied by the
   * caller's proven facts (`FactsIndex.provenBytesGetsFor`). */
  provenBytesGets?: (
    fn: IrFunction,
  ) => Pick<IntegerSlotFacts, "provenBytesGets" | "provenBytesGetsCheckFree" | "exprRanges">;
  /** Revises a function of a module marked for int32 array candidates when
   * candidates drop (int32-arrays.ts Int32ArrayRevision): the function
   * marked without the `dropped` candidates. With it, a candidate that drops
   * (and keeps no checked stores) takes its sites back to the element-reader
   * calls the marking inlined, and the fixpoint goes on over the revised
   * functions, so its result is the analysis of the module marked for the
   * candidates it keeps. A revision that changes more of a function than
   * those sites throws Int32RevisionConflict. */
  revise?: (fnName: string, dropped: ReadonlySet<string>) => IrFunction;
  /** Optional per-function local-facts disk cache (`EmitLocalFactsCache`) for
   * skipping unchanged census walks. */
  localFactsCache?: Int32CensusLocalFactsCache;
  /** Optional per-function `analyzeIntegerRanges` transfer cache
   * (`Int32RangeTransferCache`). */
  rangeCache?: Int32RangeTransferCache;
}

/** A revision (Int32SlotInputs.revise) changed a function in a way the
 * fixpoint cannot follow: a call of a function no other call reaches, or
 * any change besides element-reader calls taking the place of their
 * inlined reads. The module needs an analysis of its own. */
export class Int32RevisionConflict extends Error {}

/** What the analysis's setup reads from a function body, besides direct
 * calls: a revision must leave all of it unchanged. */
function revisionStructure(fn: IrFunction): {
  calls: { callee: string; args: number }[];
  rest: string;
} {
  const calls: { callee: string; args: number }[] = [];
  const rest: string[] = [];
  const boxed = new Set(fn.locals.filter((local) => local.boxed).map((local) => local.id));
  everyStmtList(fn.body, {
    expr: (e: IrExpr): boolean => {
      const referenced = exprFunctionReference(e);
      if (referenced !== undefined) rest.push(`ref:${referenced}`);
      switch (e.kind) {
        case "call":
          calls.push({ callee: e.callee, args: e.args.length });
          break;
        case "new":
          rest.push(`new:${e.className}:${e.args.length}`);
          break;
        case "varRef":
          if (boxed.has(e.localId)) rest.push(`read:${e.localId}`);
          break;
        case "assignExpr":
        case "incDec":
          rest.push(`${e.kind}:${e.localId}`);
          break;
        case "fieldGet":
        case "fieldIncDec":
          rest.push(`${e.kind}:${e.className}\0${e.field}`);
          break;
        case "closure":
          rest.push(`closure:${e.fnName}:${e.captures.join(",")}`);
          break;
        case "classRef":
          rest.push(`classRef:${e.className}:${(e.captures ?? []).join(",")}`);
          break;
        case "virtualCall":
          rest.push(`virtualCall:${e.className}.${e.method}`);
          break;
        case "instanceOfValue":
          rest.push(`instanceOf:${e.classValue.kind}`);
          break;
      }
      if (BOUNDARY_KINDS.has(e.kind)) rest.push(`boundary:${e.kind}`);
      return true;
    },
    stmt: (s: IrStmt): boolean => {
      switch (s.kind) {
        case "forOf":
          rest.push(`forOf:${s.localId}`);
          break;
        case "tryCatch":
          if (s.catchLocalId) rest.push(`catch:${s.catchLocalId}`);
          break;
        case "assign":
        case "varDecl":
          if (boxed.has(s.localId)) rest.push(`${s.kind}:${s.localId}`);
          break;
        case "throw":
          rest.push("throw");
          break;
      }
      return true;
    },
  });
  rest.sort();
  for (const local of fn.locals)
    if (local.boxed || local.tdz)
      rest.push(`local:${local.id}:${local.boxed === true}:${local.tdz === true}`);
  for (const capture of fn.captures ?? []) rest.push(`capture:${capture.localId}`);
  for (const capture of fn.classCaptures ?? []) rest.push(`classCapture:${capture.localId}`);
  return { calls, rest: rest.join("\n") };
}

export function analyzeInt32Slots(mod: IrModule, inputs: Int32SlotInputs = {}): Int32Slots {
  const nodes = inputs.nodes;
  const classes = new Map((mod.classes ?? []).map((c) => [c.name, c]));
  const slots = new Int32Slots(classes);
  if (mod.lib) return slots;
  const reason = (key: string, why: string): void => {
    if (!slots.reasons.has(key)) slots.reasons.set(key, why);
  };
  // Int32 contracts (ir/contract-check.ts proved every write): pinned
  // candidates the fixpoint below never drops, plus local facts.
  const contracts = mod.contracts;
  for (const family of contracts?.int32Fields ?? []) {
    slots.pin(`field:${family}`);
    slots.addField(family);
  }
  for (const key of contracts?.int32Params ?? []) {
    const cut = key.indexOf("\0");
    slots.pin(`param:${key}`);
    slots.addParam(key.slice(0, cut), key.slice(cut + 1));
  }
  for (const fnName of contracts?.int32Returns ?? []) {
    slots.pin(`ret:${fnName}`);
    slots.addReturn(fnName);
  }
  for (const key of contracts?.int32Locals ?? []) slots.addInt32Local(key);
  for (const key of contracts?.int32Elements ?? []) slots.addInt32Elements(key);
  // Int32 array candidates (ir/int32-arrays.ts): assumed to hold int32
  // elements until a store the fixpoint cannot prove drops one, with every
  // candidate the same array can reach (its group).
  const arrayCandidates = new Map<string, Set<string>>();
  const globalArrays = new Set<string>();
  const arrayKeys = new Set(mod.int32ArrayCandidates ?? []);
  slots.narrowedReads = arrayKeys.size > 0;
  for (const key of arrayKeys) {
    const cut = key.indexOf("\0");
    if (cut === 0) globalArrays.add(key.slice(1));
    else {
      const fnName = key.slice(0, cut);
      const set = arrayCandidates.get(fnName) ?? new Set<string>();
      set.add(key.slice(cut + 1));
      arrayCandidates.set(fnName, set);
    }
    slots.addInt32Elements(int32ArraySlot(key));
  }
  const arrayGroups = arrayKeys.size > 0 ? int32ArrayGroups(mod, arrayKeys, nodes) : null;
  // Functions that read or write a candidate global.
  const globalArrayFunctions = new Set<string>();
  if (arrayGroups)
    for (const names of arrayGroups.globalReaders.values())
      for (const name of names) globalArrayFunctions.add(name);

  /* ── candidate fields ── */
  const children = new Map<string, string[]>();
  for (const cls of classes.values())
    if (cls.base) {
      const list = children.get(cls.base);
      if (list) list.push(cls.name);
      else children.set(cls.base, [cls.name]);
    }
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
  /** A class whose field storage the program's own writes decide: no
   * runtime-provided ancestor, and every ancestor declared here. A generic
   * instantiation is a class of its own: it declares the fields the erased
   * family does not, and the fields the erased family declares are one
   * family shared by every instantiation, whose writes the fixpoint checks
   * across all of them. */
  const plainClassMemo = new Map<string, boolean>();
  const plainClass = (cls: IrClassDef): boolean => {
    const memo = plainClassMemo.get(cls.name);
    if (memo !== undefined) return memo;
    let plain = true;
    for (let c: IrClassDef | undefined = cls; c; c = c.base ? classes.get(c.base) : undefined) {
      if (c.runtime || (c.base && !classes.has(c.base))) {
        plain = false;
        break;
      }
    }
    plainClassMemo.set(cls.name, plain);
    return plain;
  };
  const dropFamily = (family: string, why: string): void => {
    reason(`field:${family}`, why);
    slots.dropField(family);
  };
  for (const cls of classes.values())
    for (const field of cls.fields) {
      if (field.type.kind !== "f64" || field.name.startsWith("%")) continue;
      const family = slots.family(cls.name, field.name)!;
      if (plainClass(cls)) {
        if (!slots.reasons.has(`field:${family}`)) slots.addField(family);
      } else dropFamily(family, "runtime-provided class");
    }

  /* ── functions: escapes, parameter and return candidates ── */
  const functions = new Map(mod.functions.map((fn) => [fn.name, fn]));
  const calls = functionCallFacts(
    mod,
    classes,
    subtree,
    nodes,
    inputs.exposed,
    inputs.localFactsCache,
  );
  const escaped = new Set([...calls.valueEscaped, ...calls.virtualTargets]);
  const virtual = calls.runtimeVirtual;

  /* ── dynamic, reflective and runtime exposure ── */
  // A store through a live dynamic view commits the value it wrote into the
  // native slot. The field stays i32 when every such store writes a proven
  // int32 (the commit's checked int store converts it exactly); the fixpoint
  // below drops the family of any store whose value it cannot prove.
  const dynamicStores =
    inputs.dynamicStores ?? dynamicFieldStores(mod, undefined, undefined, nodes);
  // The families a dynamic store can write, judged where each stored value
  // is computed: an unresolvable store is judged in the helper that writes.
  type DynamicWrite = { family: string; values: DynamicStoreValue[] | null };
  const dynamicFamiliesByFunction = new Map<string, DynamicWrite[]>();
  const addDynamicWrite = (
    fn: string,
    family: string,
    values: DynamicStoreValue[] | null,
  ): void => {
    const list = dynamicFamiliesByFunction.get(fn);
    if (list === undefined) dynamicFamiliesByFunction.set(fn, [{ family, values }]);
    else list.push({ family, values });
  };
  for (const write of dynamicStoreWrites(mod, slots, dynamicStores, nodes, inputs.exposed, calls)) {
    if (write.values === null) addDynamicWrite(write.fn, write.family, null);
    else for (const value of write.values) addDynamicWrite(value.fn, write.family, [value]);
  }

  const paramKey = (fnName: string, localId: string): string => `param:${fnName}\0${localId}`;
  const dropParam = (fnName: string, localId: string, why: string): boolean => {
    reason(paramKey(fnName, localId), why);
    return slots.dropParam(fnName, localId);
  };
  const dropAllParams = (fn: IrFunction, why: string): void => {
    for (const param of fn.params) dropParam(fn.name, param.localId, why);
  };
  // One walk of every function collects what the steps below need: the
  // functions IR calls reach directly, calls whose arity differs from their
  // callee's, the captured bindings' boxes, and which functions read which
  // slot facts. Facts that depend on earlier steps are applied in walk order
  // where those steps complete.
  const called = slots.called;
  const arityMismatches: IrFunction[] = [];
  const arityChecked = (fn: IrFunction | undefined, args: number, offset: number): void => {
    if (fn && fn.params.length !== args + offset) arityMismatches.push(fn);
  };
  // A captured local lives in one box shared by its declaring function and
  // every closure that captures it (closure.captures[i] is the lifted
  // function's captures[i]). The box holds an int32 when every write to it
  // anywhere is proven and it starts from a proven parameter or an
  // initialized declaration. Class-captured bindings stay unknown.
  const boxParent = new Map<string, string>();
  const boxRoot = (key: string): string => {
    let root = key;
    while (boxParent.has(root)) root = boxParent.get(root)!;
    if (root !== key) boxParent.set(key, root);
    return root;
  };
  const boxKey = (fnName: string, localId: string): string => `${fnName}\0${localId}`;
  const boxMembers = new Set<string>();
  const unstableBoxes = new Set<string>();
  // Readers: which functions depend on which slot facts. Reads of a boxed
  // local resolve to its box once the boxes are known.
  const readers = new Map<string, Set<string>>();
  const reads = (slot: string, fnName: string): void => {
    const set = readers.get(slot);
    if (set) set.add(fnName);
    else readers.set(slot, new Set([fnName]));
  };
  const boxedReads: [IrFunction, Set<string>][] = [];
  const incrementedFamilies: string[] = [];
  // Bindings written by `++`/`--` or bound by for-of and catch: a module
  // global among them is no candidate.
  const unstableGlobals = new Set<string>();
  const numericGlobalIds = new Set<string>();
  for (const g of mod.globals ?? []) {
    if (g.type.kind === "f64" && !g.tdz && g.initFlag === undefined) numericGlobalIds.add(g.id);
  }
  const censusScan = nodes?.scan(CENSUS_KINDS);
  const censusNoVarRefScan = nodes?.scan(CENSUS_KINDS_NO_VARREF);
  const readBox: { set: Set<string> | null } = { set: null };
  const takeRead = (): Set<string> | null => readBox.set;
  const censusCache = inputs.localFactsCache;
  const verifyCensus =
    censusCache !== undefined &&
    (censusCache.verify || process.env["SCRIPTC_INT32_VERIFY"] === "1");
  const byRefCallees = new Set<string>();
  for (const f of mod.functions) {
    for (let pi = 0; pi < f.params.length; pi++) {
      if (f.params[pi]!.byRef !== undefined) {
        byRefCallees.add(f.name);
        break;
      }
    }
  }
  const computeLocalCensus = (fn: IrFunction): Int32CensusFact => {
    const plainLocals = new Set<string>();
    for (let i = 0; i < fn.locals.length; i++) {
      const l = fn.locals[i]!;
      if (!l.boxed) plainLocals.add(l.id);
    }
    const callSeen = new Set<string>();
    const callNames: string[] = [];
    const callArities: number[] = [];
    const newSeen = new Set<string>();
    const newClasses: string[] = [];
    const newArities: number[] = [];
    const varRefSet = new Set<string>();
    const fieldGetSet = new Set<string>();
    const fieldIncDecSet = new Set<string>();
    const closures: string[] = [];
    const classRefSet = new Set<string>();
    const unstableSet = new Set<string>();
    walkFunction(fn, censusScan, {
      expr: (e) => {
        if (e.kind === "call") {
          const ck = `${e.callee}\0${e.args.length}`;
          if (!callSeen.has(ck)) {
            callSeen.add(ck);
            callNames.push(e.callee);
            callArities.push(e.args.length);
          }
        } else if (e.kind === "new") {
          const nk = `${e.className}\0${e.args.length}`;
          if (!newSeen.has(nk)) {
            newSeen.add(nk);
            newClasses.push(e.className);
            newArities.push(e.args.length);
          }
        } else if (e.kind === "varRef") {
          if (!plainLocals.has(e.localId)) varRefSet.add(e.localId);
        } else if (e.kind === "fieldGet") {
          fieldGetSet.add(`${e.className}\0${e.field}`);
        } else if (e.kind === "fieldIncDec") {
          fieldIncDecSet.add(`${e.className}\0${e.field}`);
        } else if (e.kind === "closure") {
          closures.push(
            e.captures.length === 0 ? e.fnName : `${e.fnName}\0${e.captures.join("\0")}`,
          );
        } else if (e.kind === "classRef") {
          for (const id of e.captures ?? []) classRefSet.add(id);
        } else if (e.kind === "incDec") {
          unstableSet.add(e.localId);
        }
      },
      stmt: (s) => {
        if (s.kind === "forOf") unstableSet.add(s.localId);
        else if (s.kind === "tryCatch" && s.catchLocalId) unstableSet.add(s.catchLocalId);
      },
    });
    const toList = (set: Set<string>): readonly string[] => {
      if (set.size === 0) return EMPTY_STR_ARRAY_SLOTS;
      const out: string[] = [];
      for (const s of set) out.push(s);
      return out;
    };
    return {
      callNames: callNames.length === 0 ? EMPTY_STR_ARRAY_SLOTS : callNames,
      callArities: callArities.length === 0 ? EMPTY_NUM_ARRAY_SLOTS : callArities,
      newClasses: newClasses.length === 0 ? EMPTY_STR_ARRAY_SLOTS : newClasses,
      newArities: newArities.length === 0 ? EMPTY_NUM_ARRAY_SLOTS : newArities,
      varRefs: toList(varRefSet),
      fieldGets: toList(fieldGetSet),
      fieldIncDecs: toList(fieldIncDecSet),
      closures: closures.length === 0 ? EMPTY_STR_ARRAY_SLOTS : closures,
      classRefCaptures: toList(classRefSet),
      unstableIds: toList(unstableSet),
    };
  };
  const censusEqual = (a: Int32CensusFact, b: Int32CensusFact): boolean => {
    const eqS = (x: readonly string[], y: readonly string[]): boolean => {
      if (x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
      return true;
    };
    const eqN = (x: readonly number[], y: readonly number[]): boolean => {
      if (x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
      return true;
    };
    return (
      eqS(a.callNames, b.callNames) &&
      eqN(a.callArities, b.callArities) &&
      eqS(a.newClasses, b.newClasses) &&
      eqN(a.newArities, b.newArities) &&
      eqS(a.varRefs, b.varRefs) &&
      eqS(a.fieldGets, b.fieldGets) &&
      eqS(a.fieldIncDecs, b.fieldIncDecs) &&
      eqS(a.closures, b.closures) &&
      eqS(a.classRefCaptures, b.classRefCaptures) &&
      eqS(a.unstableIds, b.unstableIds)
    );
  };
  for (const fn of mod.functions) {
    let fnBoxedIds: Set<string> | null = null;
    for (const local of fn.locals)
      if (local.boxed) {
        const key = boxKey(fn.name, local.id);
        boxMembers.add(key);
        if (local.type.kind !== "f64" || local.tdz) unstableBoxes.add(key);
        else {
          if (fnBoxedIds === null) fnBoxedIds = new Set<string>();
          fnBoxedIds.add(local.id);
        }
      }
    for (const capture of fn.captures ?? []) {
      if (capture.type.kind === "f64") {
        if (fnBoxedIds === null) fnBoxedIds = new Set<string>();
        fnBoxedIds.add(capture.localId);
      }
    }
    for (const capture of fn.classCaptures ?? [])
      unstableBoxes.add(boxKey(fn.name, capture.localId));
    readBox.set = null;
    let usedCachedCensus = false;
    if (censusCache !== undefined) {
      const digest = functionDigestCached(fn);
      let cached = censusCache.getInt32Census(digest);
      if (cached === null) {
        cached = computeLocalCensus(fn);
        censusCache.setInt32Census(digest, cached);
      } else if (verifyCensus) {
        const fresh = computeLocalCensus(fn);
        if (!censusEqual(cached, fresh)) {
          throw new Error(`emit-local-facts int32Census verify mismatch in ${fn.name}`);
        }
      }
      let callsByRef = false;
      if (byRefCallees.size > 0) {
        for (let i = 0; i < cached.callNames.length; i++) {
          if (byRefCallees.has(cached.callNames[i]!)) {
            callsByRef = true;
            break;
          }
        }
      }
      if (!callsByRef) {
        usedCachedCensus = true;
        for (let i = 0; i < cached.callNames.length; i++) {
          const callee = cached.callNames[i]!;
          called.add(callee);
          arityChecked(functions.get(callee), cached.callArities[i]!, 0);
          reads(`ret:${callee}`, fn.name);
        }
        for (let i = 0; i < cached.newClasses.length; i++) {
          const constructor = `%${cached.newClasses[i]!}.constructor`;
          called.add(constructor);
          arityChecked(functions.get(constructor), cached.newArities[i]!, 1);
          reads(`ret:${constructor}`, fn.name);
        }
        for (let i = 0; i < cached.varRefs.length; i++) {
          const localId = cached.varRefs[i]!;
          if (numericGlobalIds.has(localId) || (fnBoxedIds !== null && fnBoxedIds.has(localId))) {
            if (readBox.set === null) readBox.set = new Set<string>();
            readBox.set.add(localId);
          }
        }
        for (let i = 0; i < cached.fieldGets.length; i++) {
          const k = cached.fieldGets[i]!;
          const cut = k.indexOf("\0");
          const family = slots.family(k.slice(0, cut), k.slice(cut + 1));
          if (family) reads(`field:${family}`, fn.name);
        }
        for (let i = 0; i < cached.fieldIncDecs.length; i++) {
          const k = cached.fieldIncDecs[i]!;
          const cut = k.indexOf("\0");
          const family = slots.family(k.slice(0, cut), k.slice(cut + 1));
          if (family) incrementedFamilies.push(family);
        }
        for (let i = 0; i < cached.closures.length; i++) {
          const entry = cached.closures[i]!;
          const first = entry.indexOf("\0");
          if (first < 0) continue;
          const liftedName = entry.slice(0, first);
          const lifted = functions.get(liftedName);
          const capIds = entry.slice(first + 1).split("\0");
          for (let ci = 0; ci < capIds.length; ci++) {
            const id = capIds[ci]!;
            const inner = lifted?.captures?.[ci];
            const outer = boxKey(fn.name, id);
            if (!inner) unstableBoxes.add(outer);
            else {
              const a = boxRoot(outer);
              const b = boxRoot(boxKey(lifted!.name, inner.localId));
              if (a !== b) boxParent.set(a, b);
            }
          }
        }
        for (let i = 0; i < cached.classRefCaptures.length; i++) {
          unstableBoxes.add(boxKey(fn.name, cached.classRefCaptures[i]!));
        }
        for (let i = 0; i < cached.unstableIds.length; i++) {
          const id = cached.unstableIds[i]!;
          unstableBoxes.add(boxKey(fn.name, id));
          unstableGlobals.add(id);
        }
      }
    }
    if (!usedCachedCensus) {
      const fnCensusScan =
        numericGlobalIds.size === 0 && fnBoxedIds === null ? censusNoVarRefScan : censusScan;
      walkFunction(fn, fnCensusScan, {
        expr: (e) => {
          if (e.kind === "call") {
            called.add(e.callee);
            const calleeFn = functions.get(e.callee);
            arityChecked(calleeFn, e.args.length, 0);
            reads(`ret:${e.callee}`, fn.name);
            if (calleeFn) {
              e.args.forEach((arg, i) => {
                const p = calleeFn.params[i];
                if (!p || p.byRef === undefined) return;
                const innerKey = boxKey(calleeFn.name, p.localId);
                if (arg.kind !== "varRef") {
                  unstableBoxes.add(innerKey);
                } else {
                  const a = boxRoot(boxKey(fn.name, arg.localId));
                  const b = boxRoot(innerKey);
                  if (a !== b) boxParent.set(a, b);
                }
              });
            }
          } else if (e.kind === "new") {
            const constructor = `%${e.className}.constructor`;
            called.add(constructor);
            arityChecked(functions.get(constructor), e.args.length, 1);
            // Constructors return nothing: this only records their callers.
            reads(`ret:${constructor}`, fn.name);
          } else if (e.kind === "varRef") {
            if (
              numericGlobalIds.has(e.localId) ||
              (fnBoxedIds !== null && fnBoxedIds.has(e.localId))
            ) {
              if (readBox.set === null) readBox.set = new Set<string>();
              readBox.set.add(e.localId);
            }
          } else if (e.kind === "fieldGet") {
            const family = slots.family(e.className, e.field);
            if (family) reads(`field:${family}`, fn.name);
          } else if (e.kind === "fieldIncDec") {
            const family = slots.family(e.className, e.field);
            if (family) incrementedFamilies.push(family);
          } else if (e.kind === "closure") {
            const lifted = functions.get(e.fnName);
            e.captures.forEach((id, i) => {
              const inner = lifted?.captures?.[i];
              const outer = boxKey(fn.name, id);
              if (!inner) unstableBoxes.add(outer);
              else {
                const a = boxRoot(outer),
                  b = boxRoot(boxKey(lifted!.name, inner.localId));
                if (a !== b) boxParent.set(a, b);
              }
            });
          } else if (e.kind === "classRef")
            for (const id of e.captures ?? []) unstableBoxes.add(boxKey(fn.name, id));
          else if (e.kind === "incDec") {
            unstableBoxes.add(boxKey(fn.name, e.localId));
            unstableGlobals.add(e.localId);
          }
        },
        stmt: (s) => {
          if (s.kind === "forOf") {
            unstableBoxes.add(boxKey(fn.name, s.localId));
            unstableGlobals.add(s.localId);
          }
          if (s.kind === "tryCatch" && s.catchLocalId) {
            unstableBoxes.add(boxKey(fn.name, s.catchLocalId));
            unstableGlobals.add(s.catchLocalId);
          }
        },
      });
    }
    const read = takeRead();
    if (read !== null && read.size > 0) boxedReads.push([fn, read]);
  }

  // Only functions some IR call reaches directly get parameter facts: one
  // the backend invokes by convention has no call site to prove against.
  for (const fn of mod.functions) {
    if (fn.returnType.kind === "f64" && !fn.async && !fn.generator) {
      slots.addReturn(fn.name);
      slots.assumeNonNegative(`ret:${fn.name}`);
    }
    if (
      fn.async ||
      fn.generator ||
      !called.has(fn.name) ||
      escaped.has(fn.name) ||
      virtual(fn.name)
    )
      continue;
    for (const param of fn.params)
      if (
        param.type.kind === "f64" &&
        param.byRef === undefined &&
        !slots.isPinned(paramKey(fn.name, param.localId))
      ) {
        slots.addParam(fn.name, param.localId);
        slots.assumeNonNegative(paramKey(fn.name, param.localId));
      }
  }
  for (const fn of arityMismatches) dropAllParams(fn, "call arity differs");

  // Candidates the fixpoint may drop; rangedParameters retries some.
  const candidates = new Map<string, string[]>();
  const retry = new Set<string>();
  for (const fn of mod.functions) {
    const ids = fn.params.filter((p) => slots.hasParam(fn.name, p.localId)).map((p) => p.localId);
    if (ids.length > 0) candidates.set(fn.name, ids);
  }

  /* ── captured bindings ── */
  const groups = new Map<string, string[]>();
  for (const key of boxMembers) {
    const root = boxRoot(key);
    const list = groups.get(root);
    if (list) list.push(key);
    else groups.set(root, [key]);
  }
  const boxOrigin = new Map<string, string>();
  // Per function, computed on first use: its capture ids and the locals an
  // initialized declaration binds (one body walk each, not one per box).
  const captureIds = new Map<string, Set<string>>();
  const capturedIn = (fnName: string, localId: string): boolean => {
    let ids = captureIds.get(fnName);
    if (ids === undefined) {
      const target = functions.get(fnName);
      ids = new Set([
        ...(target?.captures ?? []).map((c) => c.localId),
        ...(target?.params ?? []).filter((p) => p.byRef !== undefined).map((p) => p.localId),
      ]);
      captureIds.set(fnName, ids);
    }
    return ids.has(localId);
  };
  const initializedDeclarations = new Map<string, Set<string>>();
  const declScan = nodes?.scan(DECLARATION_KINDS);
  const initializedIn = (fn: IrFunction, localId: string): boolean => {
    let ids = initializedDeclarations.get(fn.name);
    if (ids === undefined) {
      const found = new Set<string>();
      walkFunction(fn, declScan, {
        stmt: (s) => {
          if (s.kind === "varDecl" && s.init) found.add(s.localId);
        },
      });
      initializedDeclarations.set(fn.name, (ids = found));
    }
    return ids.has(localId);
  };
  for (const [group, members] of groups) {
    if (members.some((key) => unstableBoxes.has(key))) continue;
    // The origin is the one member that is not a capture of its function.
    const origins = members.filter((key) => {
      const [fnName, localId] = key.split("\0") as [string, string];
      return !capturedIn(fnName, localId);
    });
    if (origins.length !== 1) continue;
    const [fnName, localId] = origins[0]!.split("\0") as [string, string];
    const origin = functions.get(fnName)!;
    if (origin.params.some((p) => p.localId === localId)) {
      if (!slots.hasParam(fnName, localId)) continue;
    } else if (!initializedIn(origin, localId)) continue;
    boxOrigin.set(`param:${fnName}\0${localId}`, group);
    slots.addBox(group, members);
    // A box starts from its origin parameter's value: it can only be
    // non-negative while that parameter is.
    if (
      !origin.params.some((p) => p.localId === localId) ||
      slots.isNonNegative(paramKey(fnName, localId))
    )
      slots.assumeNonNegative(`box:${group}`);
  }
  const dropBox = (group: string | null, why: string): boolean => {
    if (group === null) return false;
    reason(`box:${group}`, why);
    return slots.dropBox(group);
  };

  for (const [fn, read] of boxedReads)
    for (const localId of read) {
      const group = slots.boxGroup(fn.name, localId);
      if (group !== null) reads(`box:${group}`, fn.name);
    }

  /* ── module globals ── */
  // A module global of type number is a candidate when its module's
  // initializer assigns it at its top level or in an unlabeled block there
  // (the declaration's initializer, which runs before any read that does
  // not throw) and no other write is outside the assignments the fixpoint
  // checks. Globals with a TDZ sentinel or a cycle's initialization flag,
  // and globals an Int32 contract already covers, keep their ordinary facts.
  const initialized = new Set<string>();
  const initializers = (body: readonly IrStmt[]): void => {
    for (const s of body) {
      if (s.kind === "assign") initialized.add(s.localId);
      else if (s.kind === "block" && !s.labels?.length) initializers(s.body);
    }
  };
  for (const fn of mod.functions) if (fn.name.startsWith("%init")) initializers(fn.body);
  for (const global of mod.globals ?? []) {
    if (
      global.type.kind !== "f64" ||
      global.tdz ||
      global.initFlag !== undefined ||
      !initialized.has(global.id) ||
      unstableGlobals.has(global.id) ||
      contracts?.int32Locals?.includes(`\0${global.id}`)
    )
      continue;
    slots.addGlobal(global.id);
    slots.assumeNonNegative(`global:${global.id}`);
  }
  const dropGlobal = (id: string, why: string): boolean => {
    reason(`global:${id}`, why);
    return slots.dropGlobal(id);
  };
  for (const [fn, read] of boxedReads)
    for (const localId of read) if (slots.hasGlobal(localId)) reads(`global:${localId}`, fn.name);
  for (const family of incrementedFamilies) dropFamily(family, "++/-- on the field");

  /* ── the optimistic fixpoint ── */
  const bindings = inputs.initializerBindings ?? findInitializerBindings(mod);
  const numeric = (fn: IrFunction): IrFunction =>
    withInitializerBindings(fn, bindings.get(fn.name) ?? []);
  const candidateArgs = (callee: IrFunction | undefined, args: number, offset: number): boolean => {
    if (!callee) return false;
    for (let i = 0; i < args; i++) {
      const param = callee.params[i + offset];
      if (param && slots.hasParam(callee.name, param.localId)) return true;
    }
    return false;
  };
  const candidateWrites = nodes?.scan(CANDIDATE_WRITE_KINDS);
  const slotWriteScan = nodes?.scan(SLOT_WRITE_KINDS);
  const hasCandidateWrite = (fn: IrFunction): boolean => {
    if (arrayCandidates.has(fn.name)) return true;
    if (globalArrayFunctions.has(fn.name)) return true;
    if ((dynamicFamiliesByFunction.get(fn.name)?.length ?? 0) > 0) return true;
    const box = (localId: string): boolean => slots.hasBox(slots.boxGroup(fn.name, localId));
    const returns = slots.hasReturn(fn.name);
    let found = false;
    eachTypedNodeOfKinds(
      fn,
      candidateWrites,
      (e) => {
        switch (e.kind) {
          case "call":
            found = candidateArgs(functions.get(e.callee), e.args.length, 0);
            break;
          case "new":
            found = candidateArgs(functions.get(`%${e.className}.constructor`), e.args.length, 1);
            break;
          case "assignExpr":
            found = box(e.localId) || slots.hasGlobal(e.localId);
            break;
        }
        return !found;
      },
      (s) => {
        switch (s.kind) {
          case "assign":
            found = box(s.localId) || slots.hasGlobal(s.localId);
            break;
          case "varDecl":
            found = s.init !== null && box(s.localId);
            break;
          case "fieldSet": {
            const family = slots.family(s.className, s.field);
            found = !!family && slots.hasFamily(family);
            break;
          }
          case "return":
            found = returns;
            break;
        }
        return !found;
      },
    );
    return found;
  };
  // Pre-filter to functions that actually hold at least one candidate write:
  // slots are only ever dropped during the fixpoint, so candidate-free
  // functions can never gain a candidate write or trigger any drop.
  const queue: string[] = [];
  const queued = new Set<string>();
  const hasInitialCandidate = new Set<string>();
  for (let i = 0; i < mod.functions.length; i++) {
    const fn = mod.functions[i]!;
    if (hasCandidateWrite(fn)) {
      queue.push(fn.name);
      queued.add(fn.name);
      hasInitialCandidate.add(fn.name);
    }
  }
  const invalidate = (slot: string): void => {
    const dependents = readers.get(slot);
    if (dependents)
      for (const fnName of dependents)
        if (hasInitialCandidate.has(fnName) && !queued.has(fnName)) {
          queued.add(fnName);
          queue.push(fnName);
        }
  };
  // Candidates dropped without checked stores, and the revision of the
  // functions that hold them (Int32SlotInputs.revise).
  const dropped = new Set<string>();
  const revise = (names: ReadonlySet<string>): void => {
    for (const name of names) {
      const previous = functions.get(name)!;
      const next = inputs.revise!(name, dropped);
      if (next === previous) continue;
      const before = revisionStructure(previous);
      const after = revisionStructure(next);
      if (before.rest !== after.rest) throw new Int32RevisionConflict(name);
      // The revision adds the element-reader calls back: each must be of a
      // function other calls already reach, with its arity.
      const counts = new Map<string, number>();
      for (const { callee } of before.calls) counts.set(callee, (counts.get(callee) ?? 0) + 1);
      for (const { callee, args } of after.calls) {
        const left = counts.get(callee) ?? 0;
        if (left > 0) {
          counts.set(callee, left - 1);
          continue;
        }
        const target = functions.get(callee);
        if (!called.has(callee) || target === undefined || target.params.length !== args)
          throw new Int32RevisionConflict(name);
        reads(`ret:${callee}`, name);
      }
      for (const left of counts.values()) if (left > 0) throw new Int32RevisionConflict(name);
      functions.set(name, next);
    }
  };
  const provenByFunction = new Map<string, IrExpr[]>();
  // Each function's parameter and result writes under its latest analysis:
  // at the fixpoint, the ranges of every write under the final facts.
  const lastWrites = new Map<string, Map<string, IntegerRange | null>>();
  const rangeCache = inputs.rangeCache;
  const writeSitesCache = new Map<IrFunction, readonly IrExpr[]>();
  const getWriteSites = (fn: IrFunction): readonly IrExpr[] => {
    let sites = writeSitesCache.get(fn);
    if (sites !== undefined) return sites;
    const exprSites: IrExpr[] = [];
    const stmtSites: IrExpr[] = [];
    walkFunction(fn, candidateWrites, {
      expr: (e) => {
        if (e.kind === "call" || e.kind === "new") {
          for (let i = 0; i < e.args.length; i++) exprSites.push(e.args[i]!);
        } else if (e.kind === "assignExpr") {
          exprSites.push(e.value);
        }
      },
      stmt: (s) => {
        if (s.kind === "assign" || s.kind === "fieldSet") stmtSites.push(s.value);
        else if (s.kind === "varDecl" && s.init !== null) stmtSites.push(s.init);
        else if (s.kind === "return" && s.value !== null) stmtSites.push(s.value);
      },
    });
    sites = [...exprSites, ...stmtSites];
    writeSitesCache.set(fn, sites);
    return sites;
  };
  const hasElemSlot = (key: string): boolean => slots.hasInt32ElementSlot(key);
  const familyOf = (cls: string, fld: string): string | null => slots.family(cls, fld);
  type ProvenBytesResult = Pick<
    IntegerSlotFacts,
    "provenBytesGets" | "provenBytesGetsCheckFree" | "exprRanges"
  >;
  const EMPTY_PROVEN_ENTRY: { readonly proven: ProvenBytesResult; readonly digest: string } = {
    proven: {},
    digest: "",
  };
  const provenByFn = new Map<
    IrFunction,
    { readonly proven: ProvenBytesResult; readonly digest: string }
  >();
  const getProvenForFn = (
    fn: IrFunction,
  ): { readonly proven: ProvenBytesResult; readonly digest: string } => {
    if (inputs.provenBytesGets === undefined) return EMPTY_PROVEN_ENTRY;
    let entry = provenByFn.get(fn);
    if (entry === undefined) {
      const proven = inputs.provenBytesGets(fn);
      const digest = provenBytesFactsDigest(fn, proven);
      entry = digest === "" ? EMPTY_PROVEN_ENTRY : { proven, digest };
      provenByFn.set(fn, entry);
    }
    return entry;
  };
  const computeWorklistEffects = (fn: IrFunction, ranges: IntegerRanges): RangeWorklistEffects => {
    const callArgMap = new Map<
      string,
      { callee: string; paramIdx: number; range: IntegerRange | null }
    >();
    const boxGlobalMap = new Map<
      string,
      {
        localId: string;
        isVarDecl: boolean;
        range: IntegerRange | null;
        globalRange: IntegerRange | null;
      }
    >();
    const fieldSetMap = new Map<
      string,
      { className: string; field: string; allOk: boolean; provenOrdinals: number[] }
    >();
    let hasReturn = false;
    let retRange: IntegerRange | null = null;
    const recordCallArg = (callee: string, paramIdx: number, arg: IrExpr): void => {
      const r = ranges.get(arg) ?? null;
      const k = `${callee}\0${paramIdx}`;
      const prev = callArgMap.get(k);
      if (prev === undefined) {
        callArgMap.set(k, { callee, paramIdx, range: r });
      } else {
        prev.range = joinRanges(prev.range, r);
      }
    };
    const recordBoxGlobal = (localId: string, isVarDecl: boolean, value: IrExpr): void => {
      const r = ranges.get(value) ?? null;
      const gr = isVarDecl
        ? null
        : (r ??
          (value.kind === "numLit" &&
          Number.isSafeInteger(value.value) &&
          !Object.is(value.value, -0)
            ? { min: value.value, max: value.value }
            : null));
      const k = `${isVarDecl ? "v" : "a"}\0${localId}`;
      const prev = boxGlobalMap.get(k);
      if (prev === undefined) {
        boxGlobalMap.set(k, { localId, isVarDecl, range: r, globalRange: gr });
      } else {
        prev.range = joinRanges(prev.range, r);
        if (!isVarDecl) prev.globalRange = joinRanges(prev.globalRange, gr);
      }
    };
    // Track exact write-site ordinals matching `getWriteSites(fn)` (`[...exprSites, ...stmtSites]`).
    let exprSiteCount = 0;
    const pendingFieldSets: {
      className: string;
      field: string;
      ok: boolean;
      stmtOrd: number;
    }[] = [];
    let stmtSiteOrd = 0;
    walkFunction(fn, candidateWrites, {
      expr: (e) => {
        if (e.kind === "call") {
          for (let i = 0; i < e.args.length; i++) {
            recordCallArg(e.callee, i, e.args[i]!);
            exprSiteCount++;
          }
        } else if (e.kind === "new") {
          const ctor = `%${e.className}.constructor`;
          for (let i = 0; i < e.args.length; i++) {
            recordCallArg(ctor, i + 1, e.args[i]!);
            exprSiteCount++;
          }
        } else if (e.kind === "assignExpr") {
          recordBoxGlobal(e.localId, false, e.value);
          exprSiteCount++;
        }
      },
      stmt: (s) => {
        if (s.kind === "assign") {
          recordBoxGlobal(s.localId, false, s.value);
          stmtSiteOrd++;
        } else if (s.kind === "varDecl" && s.init !== null) {
          recordBoxGlobal(s.localId, true, s.init);
          stmtSiteOrd++;
        } else if (s.kind === "fieldSet") {
          const ok = withinInt32(ranges.get(s.value)) || s.value.kind === "dynCheck";
          pendingFieldSets.push({
            className: s.className,
            field: s.field,
            ok,
            stmtOrd: stmtSiteOrd,
          });
          stmtSiteOrd++;
        } else if (s.kind === "return") {
          const r = s.value !== null ? (ranges.get(s.value) ?? null) : null;
          retRange = hasReturn ? joinRanges(retRange, r) : r;
          hasReturn = true;
          if (s.value !== null) stmtSiteOrd++;
        }
      },
    });
    for (let i = 0; i < pendingFieldSets.length; i++) {
      const pf = pendingFieldSets[i]!;
      const k = `${pf.className}\0${pf.field}`;
      let entry = fieldSetMap.get(k);
      if (entry === undefined) {
        entry = { className: pf.className, field: pf.field, allOk: true, provenOrdinals: [] };
        fieldSetMap.set(k, entry);
      }
      if (pf.ok) entry.provenOrdinals.push(exprSiteCount + pf.stmtOrd);
      else entry.allOk = false;
    }
    const callArgs: CachedCallArgEffect[] = [];
    for (const v of callArgMap.values()) callArgs.push(v);
    const boxGlobalWrites: CachedBoxGlobalEffect[] = [];
    for (const v of boxGlobalMap.values()) boxGlobalWrites.push(v);
    const fieldSets: CachedFieldSetEffect[] = [];
    for (const v of fieldSetMap.values()) fieldSets.push(v);
    return { callArgs, boxGlobalWrites, fieldSets, hasReturn, retRange };
  };
  const analyzeRangesCached = (
    fn: IrFunction,
    facts: IntegerSlotFacts,
    allowCache: boolean,
    wantEffects = false,
  ): {
    readonly ranges: IntegerRanges;
    readonly nonEmpty: boolean;
    readonly effects: RangeWorklistEffects | null;
  } => {
    if (!allowCache || rangeCache === undefined || (bindings.get(fn.name)?.length ?? 0) > 0) {
      const numericFn = numeric(fn);
      const r = analyzeIntegerRanges(numericFn, {
        ...facts,
        ...inputs.provenBytesGets?.(numericFn),
      });
      return { ranges: r, nonEmpty: r.size > 0, effects: null };
    }
    const { proven, digest: provenDigest } = getProvenForFn(fn);
    const digest = functionDigestCached(fn);
    const hit = rangeCache.lookup(digest, fn, facts, hasElemSlot, familyOf, provenDigest);
    if (hit !== null) {
      // Fast worklist hit: when `wantEffects` is true and cached `effects` exist
      // (and not verifying), return immediately with ZERO AST walks and ZERO
      // `reconstructed` Map allocations!
      if (wantEffects && hit.effects !== null && !rangeCache.verify) {
        return { ranges: EMPTY_INT_RANGES, nonEmpty: hit.rangesNonEmpty, effects: hit.effects };
      }
      const writeSites = getWriteSites(fn);
      if (hit.writeRanges.length === writeSites.length) {
        if (rangeCache.verify) {
          const fresh = analyzeIntegerRanges(
            fn,
            provenDigest === "" ? facts : { ...facts, ...proven },
          );
          if (fresh.size > 0 !== hit.rangesNonEmpty) {
            throw new Error(
              `int32-ranges cache verify mismatch (nonEmpty) in ${fn.name}: cached=${hit.rangesNonEmpty} fresh=${fresh.size > 0}`,
            );
          }
          for (let i = 0; i < writeSites.length; i++) {
            const e = writeSites[i]!;
            const got = hit.writeRanges[i] ?? null;
            const want = fresh.get(e) ?? null;
            if (
              (got === null) !== (want === null) ||
              (got !== null && want !== null && (got.min !== want.min || got.max !== want.max))
            ) {
              throw new Error(
                `int32-ranges cache verify mismatch in ${fn.name} at site ${i}: cached=${JSON.stringify(got)} fresh=${JSON.stringify(want)}`,
              );
            }
          }
        }
        const reconstructed = new Map<IrExpr, IntegerRange | null>();
        for (let i = 0; i < writeSites.length; i++) {
          const r = hit.writeRanges[i];
          if (r !== null && r !== undefined) reconstructed.set(writeSites[i]!, r);
        }
        return { ranges: reconstructed, nonEmpty: hit.rangesNonEmpty, effects: hit.effects };
      }
    }
    const writeSites = getWriteSites(fn);
    const usedFields = new Set<string>();
    const usedCalls = new Set<string>();
    const usedVirtuals = new Set<string>();
    const usedBoxed = new Set<string>();
    const usedLocals = new Set<string>();
    const usedElements = new Set<string>();
    const baseField = facts.field;
    const baseCall = facts.call;
    const baseDispatch = facts.dispatchTargets;
    const baseBoxed = facts.boxed;
    const baseLocals = facts.locals;
    const baseElements = facts.elements;
    const wrapped: IntegerSlotFacts = {
      ...(facts.params !== undefined ? { params: facts.params } : {}),
      ...(facts.narrowedReads !== undefined ? { narrowedReads: facts.narrowedReads } : {}),
      ...(baseField !== undefined
        ? {
            field: (cls: string, fld: string): IntegerRange | null => {
              usedFields.add(`${cls}\0${fld}`);
              return baseField(cls, fld);
            },
          }
        : {}),
      ...(baseCall !== undefined
        ? {
            call: (callee: string): IntegerRange | null => {
              usedCalls.add(callee);
              return baseCall(callee);
            },
          }
        : {}),
      ...(baseDispatch !== undefined
        ? {
            dispatchTargets: (cls: string, method: string): readonly string[] | null => {
              usedVirtuals.add(`${cls}\0${method}`);
              return baseDispatch(cls, method);
            },
          }
        : {}),
      ...(baseBoxed !== undefined
        ? {
            boxed: (localId: string): IntegerRange | null => {
              usedBoxed.add(localId);
              return baseBoxed(localId);
            },
          }
        : {}),
      ...(baseLocals !== undefined
        ? {
            locals: (localId: string): IntegerRange | null => {
              usedLocals.add(localId);
              return baseLocals(localId);
            },
          }
        : {}),
      ...(baseElements !== undefined
        ? {
            elements: (arr: IrExpr): boolean => {
              const ek = elementFactCacheKey(fn.name, arr);
              if (ek !== null) usedElements.add(ek);
              return baseElements(arr);
            },
          }
        : {}),
    };
    const ranges = analyzeIntegerRanges(
      fn,
      provenDigest === "" ? wrapped : { ...wrapped, ...proven },
    );
    const toSorted = (set: Set<string>): readonly string[] => {
      if (set.size === 0) return EMPTY_STR_ARRAY_SLOTS;
      const arr: string[] = [];
      for (const s of set) arr.push(s);
      if (arr.length > 1) arr.sort();
      return arr;
    };
    const usedKeys: RangeTransferKeys = {
      fields: toSorted(usedFields),
      calls: toSorted(usedCalls),
      virtuals: toSorted(usedVirtuals),
      boxed: toSorted(usedBoxed),
      locals: toSorted(usedLocals),
      elements: toSorted(usedElements),
    };
    const writeRanges: (IntegerRange | null)[] = new Array<IntegerRange | null>(writeSites.length);
    for (let i = 0; i < writeSites.length; i++) {
      writeRanges[i] = ranges.get(writeSites[i]!) ?? null;
    }
    const effects = wantEffects ? computeWorklistEffects(fn, ranges) : null;
    rangeCache.record(
      digest,
      fn,
      usedKeys,
      facts,
      hasElemSlot,
      familyOf,
      ranges.size > 0,
      writeRanges,
      effects,
      provenDigest,
    );
    return { ranges, nonEmpty: ranges.size > 0, effects };
  };
  const provenOrdinalsByFunction = new Map<string, readonly number[]>();
  // First in, first out: a function whose slots change while others wait
  // goes after them, so a caller of many callees is analyzed again once
  // for all of their changes, not once for each.
  for (let head = 0; head < queue.length; head++) {
    const fn = functions.get(queue[head]!)!;
    queued.delete(fn.name);
    for (let i = 0; i < fn.params.length; i++) {
      const id = fn.params[i]!.localId;
      if (slots.hasParam(fn.name, id)) reads(`param:${fn.name}\0${id}`, fn.name);
    }
    // Range facts are consulted only at writes into candidate slots; slots
    // are only ever dropped, so a body without such a write needs none.
    const candidate = hasCandidateWrite(fn);
    const hasArrays =
      arrayGroups !== null && (arrayCandidates.has(fn.name) || globalArrayFunctions.has(fn.name));
    const hasDynWrites = dynamicFamiliesByFunction.get(fn.name) !== undefined;
    let ranges: IntegerRanges;
    let rangesNonEmpty: boolean;
    let cachedEffects: RangeWorklistEffects | null = null;
    if (candidate) {
      const allowFastWorklist = !hasArrays && !hasDynWrites;
      const analyzed = analyzeRangesCached(
        fn,
        slots.facts(fn.name),
        allowFastWorklist,
        allowFastWorklist,
      );
      ranges = analyzed.ranges;
      rangesNonEmpty = analyzed.nonEmpty;
      if (allowFastWorklist && analyzed.effects !== null && ranges === EMPTY_INT_RANGES) {
        cachedEffects = analyzed.effects;
      }
    } else {
      ranges = EMPTY_INT_RANGES;
      rangesNonEmpty = false;
    }
    if (cachedEffects !== null) {
      // Zero-AST-walk worklist fast path from cached `RangeWorklistEffects`!
      if (rangesNonEmpty) {
        const lw = new Map<string, IntegerRange | null>();
        if (cachedEffects.hasReturn) lw.set(`ret:${fn.name}`, cachedEffects.retRange);
        const cArgs = cachedEffects.callArgs;
        for (let i = 0; i < cArgs.length; i++) {
          const ca = cArgs[i]!;
          const callee = functions.get(ca.callee);
          if (callee === undefined) continue;
          const param = callee.params[ca.paramIdx];
          if (param === undefined) continue;
          const key = `param:${callee.name}\0${param.localId}`;
          const prev = lw.get(key);
          lw.set(key, prev === undefined ? ca.range : joinRanges(prev, ca.range));
        }
        lastWrites.set(fn.name, lw);
      } else {
        lastWrites.delete(fn.name);
      }
      const settleRange = (slot: string, range: IntegerRange | null): void => {
        if (!slots.isNonNegative(slot) || (range?.min ?? -1) >= 0) return;
        slots.demote(slot);
        invalidate(slot);
        const group = boxOrigin.get(slot);
        if (group !== undefined && slots.demote(`box:${group}`)) invalidate(`box:${group}`);
      };
      const cArgs = cachedEffects.callArgs;
      for (let i = 0; i < cArgs.length; i++) {
        const ca = cArgs[i]!;
        const callee = functions.get(ca.callee);
        if (callee === undefined) continue;
        const param = callee.params[ca.paramIdx];
        if (param === undefined || !slots.hasParam(callee.name, param.localId)) continue;
        const slot = `param:${callee.name}\0${param.localId}`;
        if (withinInt32(ca.range)) {
          settleRange(slot, ca.range);
        } else {
          if (dropParam(callee.name, param.localId, `argument in ${fn.name} is not int32`)) {
            invalidate(slot);
            if (candidates.has(fn.name)) retry.add(`${callee.name}\0${param.localId}`);
          }
          const group = boxOrigin.get(slot) ?? null;
          if (dropBox(group, `parameter ${param.localId} is not int32`)) invalidate(`box:${group}`);
        }
      }
      const bgWrites = cachedEffects.boxGlobalWrites;
      for (let i = 0; i < bgWrites.length; i++) {
        const bg = bgWrites[i]!;
        const group = slots.boxGroup(fn.name, bg.localId);
        if (slots.hasBox(group)) {
          if (withinInt32(bg.range)) settleRange(`box:${group}`, bg.range);
          else if (dropBox(group, `write in ${fn.name} is not int32`)) invalidate(`box:${group}`);
        }
        if (!bg.isVarDecl && slots.hasGlobal(bg.localId)) {
          const gKey = `global:${bg.localId}`;
          const gRange = bg.globalRange;
          if (!withinInt32(gRange)) {
            if (dropGlobal(bg.localId, `write in ${fn.name} is not int32`)) invalidate(gKey);
          } else if (
            gRange !== undefined &&
            gRange !== null &&
            gRange.min < 0 &&
            slots.demote(gKey)
          ) {
            invalidate(gKey);
          }
        }
      }
      const fSets = cachedEffects.fieldSets;
      let fnProvenOrds: number[] | null = null;
      for (let i = 0; i < fSets.length; i++) {
        const fs = fSets[i]!;
        const family = slots.family(fs.className, fs.field);
        if (!family || !slots.hasFamily(family)) continue;
        if (fs.provenOrdinals.length > 0) {
          if (fnProvenOrds === null) fnProvenOrds = [];
          for (let oi = 0; oi < fs.provenOrdinals.length; oi++) {
            fnProvenOrds.push(fs.provenOrdinals[oi]!);
          }
        }
        if (!fs.allOk) {
          dropFamily(family, `write in ${fn.name} is not int32`);
          invalidate(`field:${family}`);
        }
      }
      if (cachedEffects.hasReturn && slots.hasReturn(fn.name)) {
        if (withinInt32(cachedEffects.retRange)) {
          settleRange(`ret:${fn.name}`, cachedEffects.retRange);
        } else if (
          !(fn.name.startsWith("%dyn.class.protocol.") && slots.isPinned(`ret:${fn.name}`))
        ) {
          reason(`ret:${fn.name}`, "return is not int32");
          slots.dropReturn(fn.name);
          invalidate(`ret:${fn.name}`);
        }
      }
      provenByFunction.delete(fn.name);
      if (fnProvenOrds !== null) provenOrdinalsByFunction.set(fn.name, fnProvenOrds);
      else provenOrdinalsByFunction.delete(fn.name);
      continue;
    }
    provenOrdinalsByFunction.delete(fn.name);
    if (rangesNonEmpty) lastWrites.set(fn.name, slotWrites(fn, ranges, functions, slotWriteScan));
    else lastWrites.delete(fn.name);
    const proven: IrExpr[] = [];
    // The walk below acts only at writes into candidate slots.
    if (!candidate) {
      provenByFunction.set(fn.name, proven);
      continue;
    }
    const int32 = (e: IrExpr): boolean => withinInt32(ranges.get(e));
    // A dynamic store's value: the view holds the boxed expression, so a
    // proven int32 (or a literal) is the exact int32 the field stores. Any
    // other value keeps its field a double: the native slot has no room for
    // it, and the commit may only store what the value is.
    const int32Stored = (value: IrExpr): boolean =>
      int32(value) || (value.kind === "numLit" && int32Literal(value.value));
    const dynWrites = dynamicFamiliesByFunction.get(fn.name);
    if (dynWrites !== undefined)
      for (const { family, values } of dynWrites) {
        if (!slots.hasFamily(family)) continue;
        if (values !== null && values.every((v) => int32Stored(v.value))) continue;
        dropFamily(family, `a dynamic store in ${fn.name} is not int32`);
        invalidate(`field:${family}`);
      }
    // The range of an exact integer that may also be NaN: an element read
    // of a candidate through `getNumber` (`a[k]!` in arithmetic, NaN for a
    // missing element), and `+`, `-` and `*` over such values and integers.
    // A checked store widens the array at a NaN like at any value that is
    // not an int32.
    const integerOrNaN = (e: IrExpr): IntegerRange | null => {
      const range = ranges.get(e);
      if (range) return range;
      if (e.kind === "numLit")
        return Number.isInteger(e.value) ? { min: e.value, max: e.value } : null;
      if (e.kind === "arrIntrinsic" && e.method === "getNumber" && e.receiver.kind === "varRef")
        return slots.hasInt32ElementSlot(int32ArraySlot(int32ArrayKey(fn.name, e.receiver.localId)))
          ? INT32_RANGE
          : null;
      if (e.kind !== "bin" || (e.op !== "+" && e.op !== "-" && e.op !== "*")) return null;
      const left = integerOrNaN(e.left);
      const right = left && integerOrNaN(e.right);
      if (!left || !right) return null;
      const bounds =
        e.op === "+"
          ? [left.min + right.min, left.max + right.max]
          : e.op === "-"
            ? [left.min - right.max, left.max - right.min]
            : [
                left.min * right.min,
                left.min * right.max,
                left.max * right.min,
                left.max * right.max,
              ];
      const min = Math.min(...bounds);
      const max = Math.max(...bounds);
      return Math.abs(min) < 2 ** 53 && Math.abs(max) < 2 ** 53 ? { min, max } : null;
    };
    // Every element stored into an int32 array candidate must be an int32
    // under the facts that assume the candidates' own elements are; a
    // failing store drops its array's element facts, and the function is
    // analyzed again without them. When every failing store is still an
    // exact integer under those facts (a counter, `a[i]! + 1`) and the array
    // is only ever allocated by a fill that may be long
    // (checkableInt32Allocations), it keeps int32 slots with checked stores
    // (checkedInt32Arrays), which widen it to doubles in place at the first
    // store that is not an int32.
    const locals = arrayCandidates.get(fn.name);
    let arrays = locals;
    if (globalArrayFunctions.has(fn.name)) {
      const both = new Set<string>();
      if (locals) for (const id of locals) both.add(id);
      for (const id of globalArrays) both.add(id);
      arrays = both;
    }
    // Functions whose candidates this visit drops, revised after it.
    const revised = new Set<string>();
    if (arrays && arrayGroups) {
      const requeue = (name: string): void => {
        if (queued.has(name)) return;
        queued.add(name);
        queue.push(name);
      };
      const params = new Set(fn.params.map((param) => param.localId));
      for (const [id, values] of int32ArrayStores(fn, arrays)) {
        const key = int32ArrayKey(fn.name, id);
        if (!slots.hasInt32ElementSlot(int32ArraySlot(key)) || values.every(int32)) continue;
        // Checked stores serve a lone local: its allocations are the only
        // arrays it holds. Its stores are judged under the element facts
        // the ranges were computed with.
        const checkable = values.every((value) => int32(value) || integerOrNaN(value) !== null);
        // The array's group drops together: every function reading a
        // member is analyzed again without its facts.
        const group = arrayGroups.group.get(key) ?? [key];
        for (const member of group) {
          slots.dropInt32Elements(int32ArraySlot(member));
          if (member.startsWith("\0")) {
            const names = arrayGroups.globalReaders.get(member);
            if (names) for (const name of names) requeue(name);
          } else requeue(member.slice(0, member.indexOf("\0")));
        }
        if (
          group.length === 1 &&
          !key.startsWith("\0") &&
          !params.has(id) &&
          checkable &&
          checkableInt32Allocations(fn, id)
        )
          slots.checkedInt32Arrays.add(key);
        else {
          for (const member of group) reason(`array:${member}`, "an element store is not int32");
          if (inputs.revise !== undefined) {
            // The revised module no longer marks the group: its functions
            // leave the candidate sets the visits below consult.
            for (const member of group) {
              dropped.add(member);
              if (member.startsWith("\0")) {
                globalArrays.delete(member.slice(1));
                const names = arrayGroups.globalReaders.get(member);
                if (names) for (const name of names) revised.add(name);
              } else {
                const cut = member.indexOf("\0");
                const owner = member.slice(0, cut);
                const ids = arrayCandidates.get(owner);
                ids?.delete(member.slice(cut + 1));
                if (ids?.size === 0) arrayCandidates.delete(owner);
                revised.add(owner);
              }
            }
            globalArrayFunctions.clear();
            for (const [member, names] of arrayGroups.globalReaders)
              if (!dropped.has(member)) for (const name of names) globalArrayFunctions.add(name);
          }
        }
      }
    }
    if (revised.size > 0) {
      revise(revised);
      // A revised body is analyzed again (it was queued with its readers);
      // the writes of the body it replaces no longer count.
      if (functions.get(fn.name) !== fn) continue;
    }
    // An int32 written into a slot still assumed non-negative: widen the
    // assumption when the value may be negative, and reanalyze its readers.
    const settle = (slot: string, e: IrExpr): void => {
      if (!slots.isNonNegative(slot) || (ranges.get(e)?.min ?? -1) >= 0) return;
      slots.demote(slot);
      invalidate(slot);
      const group = boxOrigin.get(slot);
      if (group !== undefined && slots.demote(`box:${group}`)) invalidate(`box:${group}`);
    };
    const args = (callee: IrFunction | undefined, list: IrExpr[], offset: number): void => {
      if (!callee) return;
      list.forEach((arg, i) => {
        const param = callee.params[i + offset];
        if (!param || !slots.hasParam(callee.name, param.localId)) return;
        const slot = `param:${callee.name}\0${param.localId}`;
        if (int32(arg)) {
          settle(slot, arg);
          return;
        }
        if (dropParam(callee.name, param.localId, `argument in ${fn.name} is not int32`)) {
          invalidate(slot);
          // An argument computed where the caller's own parameters were
          // (or are no longer) assumed int32: ranges from the call sites
          // may still prove it (rangedParameters).
          if (candidates.has(fn.name)) retry.add(`${callee.name}\0${param.localId}`);
        }
        const group = boxOrigin.get(slot) ?? null;
        if (dropBox(group, `parameter ${param.localId} is not int32`)) invalidate(`box:${group}`);
      });
    };
    const boxWrite = (localId: string, value: IrExpr): void => {
      const group = slots.boxGroup(fn.name, localId);
      if (!slots.hasBox(group)) return;
      if (int32(value)) settle(`box:${group}`, value);
      else if (dropBox(group, `write in ${fn.name} is not int32`)) invalidate(`box:${group}`);
    };
    // An integer literal is its own range, also where the analysis proves
    // nothing (an async module initializer).
    const globalWrite = (localId: string, value: IrExpr): void => {
      if (!slots.hasGlobal(localId)) return;
      const key = `global:${localId}`;
      const range =
        ranges.get(value) ??
        (value.kind === "numLit" && Number.isSafeInteger(value.value) && !Object.is(value.value, -0)
          ? { min: value.value, max: value.value }
          : null);
      if (!withinInt32(range)) {
        if (dropGlobal(localId, `write in ${fn.name} is not int32`)) invalidate(key);
      } else if (range!.min < 0 && slots.demote(key)) invalidate(key);
    };
    walkFunction(fn, candidateWrites, {
      stmt: (s) => {
        if (s.kind === "assign") {
          boxWrite(s.localId, s.value);
          globalWrite(s.localId, s.value);
        } else if (s.kind === "varDecl" && s.init) boxWrite(s.localId, s.init);
        if (s.kind === "fieldSet") {
          const family = slots.family(s.className, s.field);
          if (!family || !slots.hasFamily(family)) return;
          // A checked-dynamic value: the dynamicStoreWrites check above
          // judges every value the store can receive, and drops the family
          // when one is not a proven int32.
          if (int32(s.value) || s.value.kind === "dynCheck") proven.push(s.value);
          else {
            dropFamily(family, `write in ${fn.name} is not int32`);
            invalidate(`field:${family}`);
          }
        } else if (s.kind === "return" && slots.hasReturn(fn.name)) {
          if (s.value && int32(s.value)) {
            settle(`ret:${fn.name}`, s.value);
            return;
          }
          if (fn.name.startsWith("%dyn.class.protocol.") && slots.isPinned(`ret:${fn.name}`))
            return;
          reason(`ret:${fn.name}`, "return is not int32");
          slots.dropReturn(fn.name);
          invalidate(`ret:${fn.name}`);
        }
      },
      expr: (e) => {
        if (e.kind === "call") args(functions.get(e.callee), e.args, 0);
        else if (e.kind === "new") args(functions.get(`%${e.className}.constructor`), e.args, 1);
        else if (e.kind === "assignExpr") {
          boxWrite(e.localId, e.value);
          globalWrite(e.localId, e.value);
        }
      },
    });
    provenByFunction.set(fn.name, proven);
  }
  for (const [fnName, proven] of provenByFunction) {
    if (proven.length > 0) {
      slots.provenWriteFunctions.add(fnName);
      for (const value of proven) slots.provenWrites.add(value);
    }
  }
  for (const [fnName, ordinals] of provenOrdinalsByFunction) {
    if (ordinals.length === 0) continue;
    const fn = functions.get(fnName);
    if (fn === undefined) continue;
    const writeSites = getWriteSites(fn);
    slots.provenWriteFunctions.add(fnName);
    for (let i = 0; i < ordinals.length; i++) {
      const site = writeSites[ordinals[i]!];
      if (site !== undefined) slots.provenWrites.add(site);
    }
  }
  for (const key of arrayKeys)
    if (slots.hasInt32ElementSlot(int32ArraySlot(key))) slots.int32Arrays.add(key);
  const ranged = rangedParameters(
    slots,
    functions,
    retry,
    (fn, facts) => analyzeRangesCached(fn, facts, true).ranges,
    (callee) => readers.get(`ret:${callee}`),
    nodes,
  );
  narrowSlotRanges(
    slots,
    functions,
    (fn, facts) => analyzeRangesCached(fn, facts, true).ranges,
    lastWrites,
    ranged,
    (slot) => readers.get(slot),
    nodes,
  );
  return slots;
}

/** Bounds a widened parameter range jumps to: the int32 limits, and the
 * small values recursion usually counts down to. */
const WIDEN_MIN = [1, 0, -1, INT32_RANGE.min];
const WIDEN_MAX = [-1, 0, 1, INT32_RANGE.max];
const widenMin = (min: number): number => WIDEN_MIN.find((bound) => bound <= min) ?? -Infinity;
const widenMax = (max: number): number => WIDEN_MAX.find((bound) => bound >= max) ?? Infinity;

/** Retries the parameters the INT32 assumption could not prove with
 * ranges inferred from their call sites. Recursion that counts down, as in
 * `f(n - 1)` under `n !== 0` or `n > 0`, leaves int32 only when `n` may be
 * the smallest int32; the call sites show it never is. Only parameters
 * dropped for an argument computed in a function that had int32 parameter
 * candidates itself are retried (`retry`).
 *
 * An ascending fixpoint: a parameter's range is the union of its argument
 * ranges at every call site, each analyzed under the ranges its own
 * function's parameters have so far. A function is analyzed once every
 * retried parameter of it has a range, so its body sees only values some
 * caller passes. A range that grows again widens to the bounds above, so
 * the iteration ends; an argument without an int32 range fails its
 * parameter for good (no fact, which only weakens later analyses). When
 * nothing is left to analyze, functions still waiting (reached only from
 * other waiting functions) fail their parameters and are analyzed too, so
 * every call site is checked under the final ranges. The facts the main
 * fixpoint proved are fixed here: these ranges only add precision. */
function rangedParameters(
  slots: Int32Slots,
  functions: ReadonlyMap<string, IrFunction>,
  retry: ReadonlySet<string>,
  analyzeRanges: (fn: IrFunction, facts: IntegerSlotFacts) => IntegerRanges,
  callersOf: (callee: string) => ReadonlySet<string> | undefined,
  nodes: IrNodeIndex | undefined,
): Set<string> {
  const changed = new Set<string>();
  if (retry.size === 0) return changed;
  // Per function: retried parameter → its range so far (absent: no call
  // site analyzed yet; null: failed).
  const retried = new Map<string, Map<string, IntegerRange | null>>();
  for (const key of retry) retried.set(key.slice(0, key.indexOf("\0")), new Map());
  const isRetried = (fnName: string, localId: string): boolean =>
    retry.has(`${fnName}\0${localId}`);
  // Callers: functions whose bodies pass arguments to retried parameters.
  const callerNames = new Set<string>();
  for (const callee of retried.keys()) {
    const names = callersOf(callee);
    if (names) for (const name of names) callerNames.add(name);
  }
  const callers = [...callerNames].map((name) => functions.get(name)!);
  const ready = (fn: IrFunction): boolean => {
    const ranges = retried.get(fn.name);
    if (!ranges) return true;
    return fn.params.every((p) => !isRetried(fn.name, p.localId) || ranges.has(p.localId));
  };
  const queue: IrFunction[] = [];
  const queued = new Set<string>();
  const enqueue = (fn: IrFunction): void => {
    if (callerNames.has(fn.name) && !queued.has(fn.name) && ready(fn)) {
      queued.add(fn.name);
      queue.push(fn);
    }
  };
  const factsOf = (fn: IrFunction): IntegerSlotFacts => {
    const base = slots.facts(fn.name);
    const ranges = retried.get(fn.name);
    if (!ranges) return base;
    const params = new Map(base.params ?? []);
    for (const [id, range] of ranges) if (range) params.set(id, range);
    return { ...base, params };
  };
  const contribute = (callee: IrFunction, localId: string, range: IntegerRange | null): void => {
    const ranges = retried.get(callee.name)!;
    const previous = ranges.get(localId);
    if (previous === null) return;
    let next: IntegerRange | null;
    if (!withinInt32(range)) next = null;
    else if (previous === undefined) next = range;
    else if (range!.min >= previous.min && range!.max <= previous.max) return;
    else {
      next = {
        min: range!.min < previous.min ? widenMin(range!.min) : previous.min,
        max: range!.max > previous.max ? widenMax(range!.max) : previous.max,
      };
      if (!withinInt32(next)) next = null;
    }
    ranges.set(localId, next);
    // The callee's body now sees other values: analyze it (again).
    queued.delete(callee.name);
    const index = queue.indexOf(callee);
    if (index >= 0) queue.splice(index, 1);
    enqueue(callee);
  };
  const callScan = nodes?.scan(CALL_KINDS);
  const analyze = (fn: IrFunction): void => {
    const ranges = analyzeRanges(fn, factsOf(fn));
    const args = (callee: IrFunction | undefined, list: IrExpr[], offset: number): void => {
      if (!callee || !retried.has(callee.name)) return;
      list.forEach((arg, i) => {
        const param = callee.params[i + offset];
        if (param && isRetried(callee.name, param.localId))
          contribute(callee, param.localId, ranges.get(arg) ?? null);
      });
    };
    walkFunction(fn, callScan, {
      expr: (e) => {
        if (e.kind === "call") args(functions.get(e.callee), e.args, 0);
        else if (e.kind === "new") args(functions.get(`%${e.className}.constructor`), e.args, 1);
      },
    });
  };
  for (const fn of callers) enqueue(fn);
  for (;;) {
    while (queue.length) {
      const fn = queue.shift()!;
      queued.delete(fn.name);
      analyze(fn);
    }
    // Functions only waiting callers reach: fail their missing ranges.
    const waiting = callers.filter((fn) => !ready(fn));
    if (waiting.length === 0) break;
    for (const fn of waiting) {
      const ranges = retried.get(fn.name)!;
      for (const p of fn.params)
        if (isRetried(fn.name, p.localId) && !ranges.has(p.localId)) ranges.set(p.localId, null);
      enqueue(fn);
    }
  }
  for (const [fnName, ranges] of retried)
    for (const [id, range] of ranges)
      if (range) {
        slots.addParam(fnName, id, range);
        changed.add(fnName);
      }
  return changed;
}

const joinRanges = (a: IntegerRange | null, b: IntegerRange | null): IntegerRange | null =>
  a && b ? { min: Math.min(a.min, b.min), max: Math.max(a.max, b.max) } : null;
const rangeWithin = (inner: IntegerRange | null, outer: IntegerRange): boolean =>
  inner !== null && inner.min >= outer.min && inner.max <= outer.max;
const sameRange = (a: IntegerRange, b: IntegerRange): boolean => a.min === b.min && a.max === b.max;

/** The values one analysis of a function writes into parameter slots of
 * its direct callees and into its own result slot (`param:` and `ret:`
 * keys), joined per slot; null when some write has no proven range. */
function slotWrites(
  fn: IrFunction,
  ranges: IntegerRanges,
  functions: ReadonlyMap<string, IrFunction>,
  slotWriteScan: IrKindScan | undefined,
): Map<string, IntegerRange | null> {
  const writes = new Map<string, IntegerRange | null>();
  const write = (key: string, value: IrExpr | null): void => {
    const range = value ? (ranges.get(value) ?? null) : null;
    const previous = writes.get(key);
    writes.set(key, previous === undefined ? range : joinRanges(previous, range));
  };
  const args = (callee: IrFunction | undefined, list: IrExpr[], offset: number): void => {
    if (!callee) return;
    list.forEach((arg, i) => {
      const param = callee.params[i + offset];
      if (param) write(`param:${callee.name}\0${param.localId}`, arg);
    });
  };
  walkFunction(fn, slotWriteScan, {
    stmt: (s) => {
      if (s.kind === "return") write(`ret:${fn.name}`, s.value);
    },
    expr: (e) => {
      if (e.kind === "call") args(functions.get(e.callee), e.args, 0);
      else if (e.kind === "new") args(functions.get(`%${e.className}.constructor`), e.args, 1);
    },
  });
  return writes;
}

/** Rounds after which narrowSlotRanges keeps its last verified ranges. */
const NARROW_ROUNDS = 6;

/** Narrows parameter and result facts from their proven level (int32 or
 * non-negative int32, or a call-site range) to the values actually written
 * into them, and revives results the level could not prove. `(x * 31 + n)
 * % m` proves its result only under a positive divisor, and keeps i32
 * arithmetic only when `x` is known to be small; the levels know neither,
 * the values passed and returned do.
 *
 * A descending iteration from the fixpoint's facts: each round assumes a
 * range for every slot, reanalyzes the functions that read a slot whose
 * assumption changed, and joins the ranges of every write into each slot.
 * The assumptions are verified (inductive) when every slot's writes land
 * inside its assumed range: then, by induction over the execution, every
 * slot holds only values in its range. A verified round adopts the joined
 * writes as the next assumptions (each bound moves at most once, so the
 * iteration ends), and a reanalyzed function whose every return is now an
 * int32 joins with that range as a result candidate. A slot whose writes
 * leave its assumption falls back to its last verified range (a revived
 * result to none). Only verified assumptions are kept, and a reanalyzed
 * function must still prove every write into a field or box slot (whose
 * facts do not change here), or the narrowing is abandoned. Pinned
 * (contract) slots keep their contract range. */
function narrowSlotRanges(
  slots: Int32Slots,
  functions: ReadonlyMap<string, IrFunction>,
  analyzeRanges: (fn: IrFunction, facts: IntegerSlotFacts) => IntegerRanges,
  lastWrites: ReadonlyMap<string, ReadonlyMap<string, IntegerRange | null>>,
  changed: ReadonlySet<string>,
  readersOf: (slot: string) => ReadonlySet<string> | undefined,
  nodes: IrNodeIndex | undefined,
): void {
  // Every parameter and result slot with a fact, and that fact.
  const proven = new Map<string, IntegerRange>();
  const fixed = new Set<string>();
  // Results the fixpoint dropped (a return was not an int32 at the level).
  const revivable = new Set<string>();
  for (const fn of functions.values()) {
    const result = slots.hasReturn(fn.name) ? slots.returnRange(fn.name) : null;
    if (result) proven.set(`ret:${fn.name}`, result);
    else if (fn.returnType.kind === "f64" && !fn.async && !fn.generator)
      revivable.add(`ret:${fn.name}`);
    for (const param of fn.params) {
      const range = slots.hasParam(fn.name, param.localId)
        ? slots.paramRange(fn.name, param.localId)
        : null;
      if (range) proven.set(`param:${fn.name}\0${param.localId}`, range);
    }
  }
  for (const key of proven.keys()) if (slots.isPinned(key)) fixed.add(key);
  if (proven.size === fixed.size) return;
  // The readers of a slot: a parameter's function, a result's callers.
  const readersOfKey = (key: string): string[] => {
    if (key.startsWith("param:")) return [key.slice(6, key.indexOf("\0"))];
    const readers = readersOf(key);
    return readers ? [...readers] : [];
  };
  const factsUnder = (
    fn: IrFunction,
    assumed: ReadonlyMap<string, IntegerRange>,
  ): IntegerSlotFacts => {
    const base = slots.facts(fn.name);
    const params = new Map(base.params ?? []);
    for (const param of fn.params) {
      const range = assumed.get(`param:${fn.name}\0${param.localId}`);
      if (range) params.set(param.localId, range);
    }
    const call = base.call;
    return {
      ...base,
      params,
      call: (callee) => assumed.get(`ret:${callee}`) ?? (call ? call(callee) : null),
    };
  };
  const narrowWriteScan = nodes?.scan(NARROW_WRITE_KINDS);
  const slotWriteScan = nodes?.scan(SLOT_WRITE_KINDS);
  // Reanalyze one function: its slot writes, and whether it still proves
  // every write into field and box slots.
  const observe = (
    fn: IrFunction,
    assumed: ReadonlyMap<string, IntegerRange>,
  ): { writes: Map<string, IntegerRange | null>; sound: boolean } => {
    const ranges = analyzeRanges(fn, factsUnder(fn, assumed));
    let sound = true;
    const box = (localId: string, value: IrExpr): void => {
      const group = slots.boxGroup(fn.name, localId);
      if (!slots.hasBox(group)) return;
      const range = ranges.get(value) ?? null;
      const level = slots.isNonNegative(`box:${group}`) ? NON_NEGATIVE_INT32_RANGE : INT32_RANGE;
      if (!rangeWithin(range, level)) sound = false;
    };
    walkFunction(fn, narrowWriteScan, {
      stmt: (s) => {
        if (s.kind === "assign") box(s.localId, s.value);
        else if (s.kind === "varDecl" && s.init) box(s.localId, s.init);
        else if (s.kind === "fieldSet" && slots.isField(s.className, s.field))
          if (!withinInt32(ranges.get(s.value))) sound = false;
      },
      expr: (e) => {
        if (e.kind === "assignExpr") box(e.localId, e.value);
      },
    });
    return { writes: slotWrites(fn, ranges, functions, slotWriteScan), sound };
  };
  const writesByFunction = new Map<string, ReadonlyMap<string, IntegerRange | null>>(lastWrites);
  // Inverted slot -> writer-functions index and incrementally maintained
  // joined ranges so each round only re-joins slots whose writers changed.
  const writersOfSlot = new Map<string, Set<string>>();
  const joined = new Map<string, IntegerRange | null>();
  for (const [fnName, writes] of writesByFunction) {
    for (const [key, range] of writes) {
      if (!proven.has(key) && !revivable.has(key)) continue;
      let writers = writersOfSlot.get(key);
      if (writers === undefined) {
        writers = new Set<string>();
        writersOfSlot.set(key, writers);
      }
      writers.add(fnName);
      const previous = joined.get(key);
      joined.set(key, previous === undefined ? range : joinRanges(previous, range));
    }
  }
  const rejoinSlots = (touched: ReadonlySet<string>): void => {
    for (const key of touched) {
      const writers = writersOfSlot.get(key);
      if (writers === undefined || writers.size === 0) {
        joined.delete(key);
        continue;
      }
      let acc: IntegerRange | null | undefined = undefined;
      for (const writerName of writers) {
        const range = writesByFunction.get(writerName)?.get(key);
        if (range === undefined) continue;
        acc = acc === undefined ? range : joinRanges(acc, range);
        if (acc === null) break;
      }
      if (acc === undefined) joined.delete(key);
      else joined.set(key, acc);
    }
  };
  // The ranges every function was last analyzed under.
  let analyzed: Map<string, IntegerRange> = new Map(proven);
  let verified: Map<string, IntegerRange> = new Map(proven);
  // Functions whose recorded writes predate their current facts: those
  // whose parameters rangedParameters proved, and their callers, which
  // wrote nothing into those parameters while they had no fact.
  const dirty = new Set(changed);
  for (const name of changed) {
    const callers = readersOf(`ret:${name}`);
    if (callers) for (const caller of callers) dirty.add(caller);
  }
  // The narrowing operator: a bound moves at most once from its proven
  // value (a revived result's from int32), so recursion that shifts its
  // argument (`f(d - 1)`) cannot walk a bound down one step per round.
  const narrowed = (
    currentJoined: ReadonlyMap<string, IntegerRange | null>,
  ): Map<string, IntegerRange> => {
    const next = new Map(verified);
    for (const [key, range] of currentJoined) {
      const current = verified.get(key);
      if (!current || fixed.has(key) || !range || !rangeWithin(range, current)) continue;
      const original = proven.get(key) ?? INT32_RANGE;
      next.set(key, {
        min: current.min === original.min ? range.min : current.min,
        max: current.max === original.max ? range.max : current.max,
      });
    }
    return next;
  };
  let assumed = dirty.size > 0 ? new Map(proven) : narrowed(joined);
  for (let round = 0; round < NARROW_ROUNDS; round++) {
    for (const [key, range] of assumed) {
      const before = analyzed.get(key);
      if (!before || !sameRange(range, before))
        for (const name of readersOfKey(key)) dirty.add(name);
    }
    for (const key of analyzed.keys())
      if (!assumed.has(key)) for (const name of readersOfKey(key)) dirty.add(name);
    const observedNow = new Set<string>();
    const touchedSlots = new Set<string>();
    for (const name of dirty) {
      const fn = functions.get(name);
      if (!fn) continue;
      const observed = observe(fn, assumed);
      if (!observed.sound) return;
      const prevWrites = writesByFunction.get(name);
      if (prevWrites !== undefined) {
        for (const key of prevWrites.keys()) {
          if (!proven.has(key) && !revivable.has(key)) continue;
          writersOfSlot.get(key)?.delete(name);
          touchedSlots.add(key);
        }
      }
      writesByFunction.set(name, observed.writes);
      for (const key of observed.writes.keys()) {
        if (!proven.has(key) && !revivable.has(key)) continue;
        let writers = writersOfSlot.get(key);
        if (writers === undefined) {
          writers = new Set<string>();
          writersOfSlot.set(key, writers);
        }
        writers.add(name);
        touchedSlots.add(key);
      }
      observedNow.add(name);
    }
    dirty.clear();
    analyzed = assumed;
    if (touchedSlots.size > 0) rejoinSlots(touchedSlots);
    let inductive = true;
    const next = new Map(assumed);
    for (const [key, range] of assumed) {
      const written = joined.get(key);
      if (written === undefined || rangeWithin(written, range)) continue;
      inductive = false;
      const fallback = verified.get(key);
      if (fallback) next.set(key, fallback);
      else next.delete(key);
    }
    if (inductive) {
      verified = assumed;
      const tighter = narrowed(joined);
      // Results that reanalysis under the narrowed facts proves now.
      for (const key of revivable) {
        const range = joined.get(key);
        if (!tighter.has(key) && observedNow.has(key.slice(4)) && withinInt32(range))
          tighter.set(key, range!);
      }
      if (
        tighter.size === assumed.size &&
        [...tighter].every(([key, range]) => sameRange(range, assumed.get(key)!))
      )
        break;
      assumed = tighter;
    } else if (
      next.size !== assumed.size ||
      [...next].some(([key, range]) => !sameRange(range, assumed.get(key)!))
    ) {
      assumed = next;
    } else break; // narrowing other slots broke a verified one: keep `verified`
  }
  for (const [key, range] of verified) {
    if (fixed.has(key)) continue;
    const original = proven.get(key);
    if (original && sameRange(range, original)) continue;
    if (key.startsWith("ret:")) {
      const fnName = key.slice(4);
      if (!original) {
        slots.addReturn(fnName);
        slots.reasons.delete(key);
      }
      slots.narrowReturn(fnName, range);
    } else {
      const cut = key.indexOf("\0");
      slots.narrowParam(key.slice(6, cut), key.slice(cut + 1), range);
    }
  }
}
