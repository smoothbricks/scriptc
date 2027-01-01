/* Persistent per-function local-fact cache (`<emitCacheDir>/emit-local-facts-v5.bin`).
 *
 * Caches purely function-local summaries used by `prepareModule`, `LlEmitter`'s
 * constructor, `ContractChecker`, and `emit-cache` (`captureFreeFunctions`,
 * `ReferenceEffects`, `findWalkBorrows` syntactic pre-check,
 * `findReboundParameters`, `StaticFunctionRefs`, `stackCheckGraph` raw edges,
 * `findBytesHeaderMutators` per-fn facts, `findLoopCallees` per-fn shapes,
 * `computeConstructionFacts` ctor-use facts, `dynamicFieldStores` candidate
 * libCall flag, `analyzeInt32Slots` per-fn census, `prepareModule`
 * function-local `rewriteEligibilityMask`, `moduleRuntimeFeatures` +
 * `boxedUnionIds` per-fn facts, `observesStacks` per-fn facts,
 * `analyzeFinalFields` per-fn field writes, `globalWriters` + global/field
 * refs, `dynamicallyExposedClasses` per-fn facts, `functionCallFacts` per-fn
 * facts, `getImmutableCrossSlotReaders` per-fn slot reads,
 * `AmbientReceiverReaders` / `writtenLocals` per-fn facts,
 * `ReferenceWrites` per-fn local write-effect summaries, and
 * `retargetedElements` per-fn arrayRetype summaries) keyed by
 * `functionDigestCached(fn)`. Backed by a bounded resident in-memory POD map
 * shared across `ContractChecker` and `LlEmitter` and across builds; flushed
 * atomically to disk only when dirty. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IrReader, IrWriter } from "../../ir/codec.js";

const EMIT_LOCAL_FACTS_MAGIC = [0x53, 0x43, 0x4c, 0x46, 5] as const; // "SCLF" v5
const RESIDENT_LOCAL_FACTS_MAX_DIRS = 8;
const RESIDENT_LOCAL_FACTS_MAX_ENTRIES = 65536;

export interface CachedCaptureFreeFact {
  readonly fnNoThrow: boolean;
  readonly ok: boolean;
  readonly hasPublishedWrite: boolean;
  readonly globalRefs: readonly string[];
  readonly calls: readonly string[];
}

export interface CachedRefEffectsFact {
  readonly safe: boolean;
  readonly callees: readonly string[];
  readonly virtuals: readonly string[];
}

export interface CachedStaticRefsFact {
  readonly callees: readonly string[];
  readonly classes: readonly string[];
  readonly records: readonly string[];
  readonly unions: readonly string[];
  readonly virtuals: readonly string[];
  readonly sourceFiles: readonly string[];
  readonly assignIds: readonly string[];
  readonly varRefIds: readonly string[];
  readonly hasJsonStringify: boolean;
  readonly hasLoop: boolean;
  readonly hasNew: boolean;
  readonly hasEmptyArrayLit: boolean;
  readonly hasLargeArrayLit: boolean;
}

export interface CachedStackCheckFact {
  readonly reenters: boolean;
  readonly directCalls: readonly string[];
  readonly virtualCalls: readonly string[];
  readonly closures: readonly string[];
}

export interface CachedBytesHeaderFact {
  readonly seeded: boolean;
  readonly calls: readonly string[];
  readonly ctors: readonly string[];
  readonly virtualCalls: readonly string[];
}

export interface CachedLoopShapeFact {
  readonly bounded: boolean;
  readonly leaf: boolean;
  readonly directCalls: boolean;
  readonly nodes: number;
  readonly callNames: readonly string[];
  readonly callCounts: readonly number[];
}

export interface CachedCtorUseFact {
  /** Non-super-this constructor targets (`call` or `closure` naming `%*.constructor`). */
  readonly reusedTargets: readonly string[];
  /** Target of a `super(this, ...)`-shaped call (`%<cls>.constructor` whose arg 0 is this-ref), if any. */
  readonly superThisTargets: readonly string[];
}

export interface CachedRewriteMask {
  known: number;
  changed: number;
}

/** Purely function-local census summary used by `analyzeInt32Slots` so warm
 * builds skip re-scanning unchanged function bodies in the census pass. */
export interface CachedInt32CensusFact {
  /** Deduplicated direct `(callee, argCount)` pairs. */
  readonly callNames: readonly string[];
  readonly callArities: readonly number[];
  /** Deduplicated direct `new` `(className, argCount)` pairs. */
  readonly newClasses: readonly string[];
  readonly newArities: readonly number[];
  /** Unique `varRef` localIds that are either boxed in `fn` or not a local of
   * `fn` (so potentially a module global). */
  readonly varRefs: readonly string[];
  /** Unique `fieldGet` `${className}\0${field}` keys. */
  readonly fieldGets: readonly string[];
  /** Unique `fieldIncDec` `${className}\0${field}` keys. */
  readonly fieldIncDecs: readonly string[];
  /** `closure` `${fnName}\0${capture0}\0${capture1}...` entries. */
  readonly closures: readonly string[];
  /** Unique `classRef` capture localIds. */
  readonly classRefCaptures: readonly string[];
  /** Unique `incDec`, `forOf`, `tryCatch` localIds (unstable boxes / globals). */
  readonly unstableIds: readonly string[];
}

/** Purely function-local runtime-features and collection-union summary used by
 * `moduleRuntimeFeatures` and `NullableUnions.boxedUnionIds` so warm builds
 * skip all 6 AST walks and never trigger `nodes.types`. */
export interface CachedRuntimeFeaturesFact {
  /** Packed 32-bit words of direct (table-independent) `RUNTIME_FEATURE_NAMES` bits. */
  readonly directWords: readonly number[];
  /** Packed bitmask of per-fn scan/initial flags. */
  readonly scanFlags: number;
  /** Deduplicated `"r:<id>" | "u:<id>" | "o:<cls>"` refs appearing inside `dynFrom.value.type`. */
  readonly dynFromRefs: readonly string[];
  /** Deduplicated `"r:<id>" | "u:<id>" | "o:<cls>"` refs appearing inside `dynCheck.type`. */
  readonly dynCheckRefs: readonly string[];
  /** Deduplicated record shapeIds of `dynCheck` with `partialView === true`. */
  readonly partialViewRecords: readonly string[];
  /** Deduplicated record shapeIds of `promiseWithResolvers`. */
  readonly withResolversRecords: readonly string[];
  /** Deduplicated union IDs appearing as `map.key` or `set.elem` anywhere in `fn`. */
  readonly collectionUnionIds: readonly string[];
}

/** Purely function-local stack-observation flags used by `observesStacks`. */
export interface CachedStackObsFact {
  /** Bitmask: 1=spellsStack, 2=materializesConsole, 4=readsStackUncond, 8=readsTraceLit, 16=hasComputedDynKeyGet. */
  readonly flags: number;
}

/** Purely function-local class-field write summary used by `analyzeFinalFields`. */
export interface CachedFinalFieldWritesFact {
  /** Deduplicated `${className}\0${field}` written outside constructor `this` (or via `fieldIncDec`). */
  readonly nonSelfWrites: readonly string[];
  /** Deduplicated `${className}\0${field}` written through constructor `this` (only when `constructing === true`). */
  readonly selfWrites: readonly string[];
}

/** Purely function-local global & class-field reference summary used by
 * `computeGlobalWritersMap`, `foldConstantGlobals`, `dropUnusedConstantGlobals`,
 * `dropUnusedModuleInitializers`, `deferClosedInitializers`, and `dropUnusedClassFields`. */
export interface CachedGlobalFieldRefsFact {
  readonly writtenGlobals: readonly string[];
  readonly readGlobals: readonly string[];
  /** Deduplicated `${className}\0${field}` referenced by `fieldGet`/`fieldSet`/`fieldIncDec`/`fieldAbsent`. */
  readonly classFields: readonly string[];
}

/** Purely function-local summary for `dynamicallyExposedClasses`. */
export interface CachedExposedClassesFact {
  readonly flags: number;
  readonly exposedClasses: readonly string[];
  readonly classRefNames: readonly string[];
  readonly ctorCalls: readonly string[];
}

/** Purely function-local summary for `functionCallFacts`. */
export interface CachedFunctionCallFacts {
  readonly flags: number;
  readonly callees: readonly string[];
  readonly virtuals: readonly string[];
  readonly closures: readonly string[];
  readonly newClasses: readonly string[];
}

/** Purely function-local summary for `AmbientReceiverReaders`, `writtenLocals`,
 * and `CaptureFlow`. */
export interface CachedReceiverReadFact {
  /** Bitmask: 1=readsReceiverDirect, 2=noClosuresAndNoBoxedLocals, 4=hasCallValue. */
  readonly flags: number;
  /** Direct callees/virtuals that may propagate ambient receiver reads. */
  readonly callees: readonly string[];
  /** Local IDs rebound in `fn`. */
  readonly writtenLocalIds: readonly string[];
}

/** Purely function-local write-effect summary used by `ReferenceWrites` so warm
 * builds skip re-walking 22K ASTs during `walkBorrows`. */
export interface CachedRefWritesLocalFact {
  /** Bitmask: 1=allHeap, 2=foreignFnValue, 4=hasConstructorNonSuperCall, 8=allHeapExt. */
  readonly flags: number;
  /** Deduplicated symbolic write keys (`"f:<cls>\0<field>"`, `"r:<field>"`, `"r:*"`, `"a"`, `"m"`, `"bx"`, `"g:<id>"`). */
  readonly writeKeys: readonly string[];
  /** Subset of `writeKeys` for constructor `#ext` view (excludes `this.field` writes). Empty when not a constructor. */
  readonly extWriteKeys: readonly string[];
  /** Direct callee edges (prefixed with `"f:"` for fresh/new calls, `"c:"` for normal calls, `"v:<cls>\0<method>"` for virtuals, `"*"` for ANY_FUNCTION). */
  readonly callEdges: readonly string[];
  /** Closure target function names created inside `fn`. */
  readonly closures: readonly string[];
}

interface EmitLocalFactRecord {
  reboundRaw: readonly string[] | null;
  walkNoCandidate: boolean | null;
  captureFree: CachedCaptureFreeFact | null;
  refEffects: CachedRefEffectsFact | null;
  staticRefs: CachedStaticRefsFact | null;
  stackCheck: CachedStackCheckFact | null;
  bytesHeader: CachedBytesHeaderFact | null;
  loopShape: CachedLoopShapeFact | null;
  ctorUse: CachedCtorUseFact | null;
  rewriteMask: CachedRewriteMask | null;
  hasCandidateDynLibCall: boolean | null;
  int32Census: CachedInt32CensusFact | null;
  runtimeFeatures: CachedRuntimeFeaturesFact | null;
  stackObs: CachedStackObsFact | null;
  finalFieldWrites: CachedFinalFieldWritesFact | null;
  globalFieldRefs: CachedGlobalFieldRefsFact | null;
  exposedClasses: CachedExposedClassesFact | null;
  callFacts: CachedFunctionCallFacts | null;
  immutableCrossReaders: readonly string[] | null;
  receiverReadLocal: CachedReceiverReadFact | null;
  refWritesLocal: CachedRefWritesLocalFact | null;
  /** Deduplicated `${elemTypeKey}\0${unionId}\0${tag}` entries from `arrayRetype` nodes in `fn`. */
  retargetedElements: readonly string[] | null;
}

const EMPTY_STR_LIST: readonly string[] = [];
const EMPTY_NUM_LIST: readonly number[] = [];
const EMPTY_CTOR_USE: CachedCtorUseFact = {
  reusedTargets: EMPTY_STR_LIST,
  superThisTargets: EMPTY_STR_LIST,
};
const EMPTY_FINAL_FIELD_WRITES: CachedFinalFieldWritesFact = {
  nonSelfWrites: EMPTY_STR_LIST,
  selfWrites: EMPTY_STR_LIST,
};

function emptyRecord(): EmitLocalFactRecord {
  return {
    reboundRaw: null,
    walkNoCandidate: null,
    captureFree: null,
    refEffects: null,
    staticRefs: null,
    stackCheck: null,
    bytesHeader: null,
    loopShape: null,
    ctorUse: null,
    rewriteMask: null,
    hasCandidateDynLibCall: null,
    int32Census: null,
    runtimeFeatures: null,
    stackObs: null,
    finalFieldWrites: null,
    globalFieldRefs: null,
    exposedClasses: null,
    callFacts: null,
    immutableCrossReaders: null,
    receiverReadLocal: null,
    refWritesLocal: null,
    retargetedElements: null,
  };
}

function readStrList(r: IrReader): readonly string[] {
  const len = r.length();
  if (len === 0) return EMPTY_STR_LIST;
  const out: string[] = new Array<string>(len);
  for (let i = 0; i < len; i++) out[i] = r.str();
  return out;
}

function writeStrList(w: IrWriter, list: readonly string[]): void {
  w.length(list.length);
  for (let i = 0; i < list.length; i++) w.str(list[i]!);
}

function readNumList(r: IrReader): readonly number[] {
  const len = r.length();
  if (len === 0) return EMPTY_NUM_LIST;
  const out: number[] = new Array<number>(len);
  for (let i = 0; i < len; i++) out[i] = r.length();
  return out;
}

function writeNumList(w: IrWriter, list: readonly number[]): void {
  w.length(list.length);
  for (let i = 0; i < list.length; i++) w.length(list[i]!);
}

interface ResidentLocalFactsDir {
  readonly entries: Map<string, EmitLocalFactRecord>;
  dirty: boolean;
}

/** Bounded resident POD cache shared across `ContractChecker`, `LlEmitter`,
 * and consecutive builds in the same process. Holds only plain digest-keyed
 * strings/numbers/booleans (zero AST/IR references) and is intentionally NOT
 * cleared by `clearBackendWeakMaps()`. */
const residentLocalFactsByDir = new Map<string, ResidentLocalFactsDir>();

export function clearResidentEmitLocalFacts(emitCacheDir?: string): void {
  if (emitCacheDir === undefined) {
    residentLocalFactsByDir.clear();
  } else {
    residentLocalFactsByDir.delete(emitCacheDir);
  }
}

function getOrLoadResidentLocalFacts(
  emitCacheDir: string,
  cachePath: string,
): ResidentLocalFactsDir {
  const existing = residentLocalFactsByDir.get(emitCacheDir);
  if (existing !== undefined) return existing;
  const loaded = readEmitLocalFacts(cachePath);
  if (residentLocalFactsByDir.size >= RESIDENT_LOCAL_FACTS_MAX_DIRS) {
    const oldest = residentLocalFactsByDir.keys().next();
    if (!oldest.done) residentLocalFactsByDir.delete(oldest.value);
  }
  const dirEntry: ResidentLocalFactsDir = { entries: loaded, dirty: false };
  residentLocalFactsByDir.set(emitCacheDir, dirEntry);
  return dirEntry;
}

export class EmitLocalFactsCache {
  private readonly path: string;
  private readonly dir: string;
  private readonly resident: ResidentLocalFactsDir;
  readonly verify: boolean;

  constructor(emitCacheDir: string) {
    this.dir = emitCacheDir;
    this.path = join(emitCacheDir, "emit-local-facts-v5.bin");
    this.resident = getOrLoadResidentLocalFacts(emitCacheDir, this.path);
    this.verify = process.env["SCRIPTC_EMIT_VERIFY"] === "1";
  }

  private liveEntry(digest: string): EmitLocalFactRecord {
    const entries = this.resident.entries;
    let rec = entries.get(digest);
    if (rec === undefined) {
      if (entries.size >= RESIDENT_LOCAL_FACTS_MAX_ENTRIES) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      rec = emptyRecord();
      entries.set(digest, rec);
    }
    return rec;
  }

  getCaptureFree(digest: string): CachedCaptureFreeFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.captureFree === null) return null;
    return rec.captureFree;
  }

  setCaptureFree(digest: string, fact: CachedCaptureFreeFact): void {
    const rec = this.liveEntry(digest);
    rec.captureFree = fact;
    this.resident.dirty = true;
  }

  getRefEffects(digest: string): CachedRefEffectsFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.refEffects === null) return null;
    return rec.refEffects;
  }

  setRefEffects(digest: string, fact: CachedRefEffectsFact): void {
    const rec = this.liveEntry(digest);
    rec.refEffects = fact;
    this.resident.dirty = true;
  }

  getWalkNoCandidate(digest: string): boolean | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.walkNoCandidate === null) return null;
    return rec.walkNoCandidate;
  }

  setWalkNoCandidate(digest: string, noCandidate: boolean): void {
    const rec = this.liveEntry(digest);
    rec.walkNoCandidate = noCandidate;
    this.resident.dirty = true;
  }

  getReboundRaw(digest: string): readonly string[] | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.reboundRaw === null) return null;
    return rec.reboundRaw;
  }

  setReboundRaw(digest: string, reboundRaw: readonly string[]): void {
    const rec = this.liveEntry(digest);
    rec.reboundRaw = reboundRaw;
    this.resident.dirty = true;
  }

  getStaticRefs(digest: string): CachedStaticRefsFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.staticRefs === null) return null;
    return rec.staticRefs;
  }

  setStaticRefs(digest: string, fact: CachedStaticRefsFact): void {
    const rec = this.liveEntry(digest);
    rec.staticRefs = fact;
    this.resident.dirty = true;
  }

  getStackCheck(digest: string): CachedStackCheckFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.stackCheck === null) return null;
    return rec.stackCheck;
  }

  setStackCheck(digest: string, fact: CachedStackCheckFact): void {
    const rec = this.liveEntry(digest);
    rec.stackCheck = fact;
    this.resident.dirty = true;
  }

  getBytesHeader(digest: string): CachedBytesHeaderFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.bytesHeader === null) return null;
    return rec.bytesHeader;
  }

  setBytesHeader(digest: string, fact: CachedBytesHeaderFact): void {
    const rec = this.liveEntry(digest);
    rec.bytesHeader = fact;
    this.resident.dirty = true;
  }

  getLoopShape(digest: string): CachedLoopShapeFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.loopShape === null) return null;
    return rec.loopShape;
  }

  setLoopShape(digest: string, fact: CachedLoopShapeFact): void {
    const rec = this.liveEntry(digest);
    rec.loopShape = fact;
    this.resident.dirty = true;
  }

  getCtorUse(digest: string): CachedCtorUseFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.ctorUse === null) return null;
    return rec.ctorUse;
  }

  setCtorUse(digest: string, fact: CachedCtorUseFact): void {
    const rec = this.liveEntry(digest);
    rec.ctorUse = fact;
    this.resident.dirty = true;
  }

  getRewriteMask(digest: string): Readonly<CachedRewriteMask> | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.rewriteMask === null) return null;
    return rec.rewriteMask;
  }

  setRewriteMaskBit(digest: string, bit: number, changed: boolean): void {
    const rec = this.liveEntry(digest);
    const cur = rec.rewriteMask;
    if (cur === null) {
      rec.rewriteMask = { known: bit, changed: changed ? bit : 0 };
      this.resident.dirty = true;
      return;
    }
    const nextKnown = cur.known | bit;
    const nextChanged = changed ? cur.changed | bit : cur.changed & ~bit;
    if (nextKnown !== cur.known || nextChanged !== cur.changed) {
      cur.known = nextKnown;
      cur.changed = nextChanged;
      this.resident.dirty = true;
    }
  }

  getHasCandidateDynLibCall(digest: string): boolean | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.hasCandidateDynLibCall === null) return null;
    return rec.hasCandidateDynLibCall;
  }

  setHasCandidateDynLibCall(digest: string, value: boolean): void {
    const rec = this.liveEntry(digest);
    if (rec.hasCandidateDynLibCall !== value) {
      rec.hasCandidateDynLibCall = value;
      this.resident.dirty = true;
    }
  }

  getInt32Census(digest: string): CachedInt32CensusFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.int32Census === null) return null;
    return rec.int32Census;
  }

  setInt32Census(digest: string, fact: CachedInt32CensusFact): void {
    const rec = this.liveEntry(digest);
    rec.int32Census = fact;
    this.resident.dirty = true;
  }

  getRuntimeFeatures(digest: string): CachedRuntimeFeaturesFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.runtimeFeatures === null) return null;
    return rec.runtimeFeatures;
  }

  setRuntimeFeatures(digest: string, fact: CachedRuntimeFeaturesFact): void {
    const rec = this.liveEntry(digest);
    rec.runtimeFeatures = fact;
    this.resident.dirty = true;
  }

  getStackObs(digest: string): CachedStackObsFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.stackObs === null) return null;
    return rec.stackObs;
  }

  setStackObs(digest: string, fact: CachedStackObsFact): void {
    const rec = this.liveEntry(digest);
    rec.stackObs = fact;
    this.resident.dirty = true;
  }

  getFinalFieldWrites(digest: string): CachedFinalFieldWritesFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.finalFieldWrites === null) return null;
    return rec.finalFieldWrites;
  }

  setFinalFieldWrites(digest: string, fact: CachedFinalFieldWritesFact): void {
    const rec = this.liveEntry(digest);
    rec.finalFieldWrites = fact;
    this.resident.dirty = true;
  }

  getGlobalFieldRefs(digest: string): CachedGlobalFieldRefsFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.globalFieldRefs === null) return null;
    return rec.globalFieldRefs;
  }

  setGlobalFieldRefs(digest: string, fact: CachedGlobalFieldRefsFact): void {
    const rec = this.liveEntry(digest);
    rec.globalFieldRefs = fact;
    this.resident.dirty = true;
  }

  getExposedClasses(digest: string): CachedExposedClassesFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.exposedClasses === null) return null;
    return rec.exposedClasses;
  }

  setExposedClasses(digest: string, fact: CachedExposedClassesFact): void {
    const rec = this.liveEntry(digest);
    rec.exposedClasses = fact;
    this.resident.dirty = true;
  }

  getCallFacts(digest: string): CachedFunctionCallFacts | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.callFacts === null) return null;
    return rec.callFacts;
  }

  setCallFacts(digest: string, fact: CachedFunctionCallFacts): void {
    const rec = this.liveEntry(digest);
    rec.callFacts = fact;
    this.resident.dirty = true;
  }

  getImmutableCrossReaders(digest: string): readonly string[] | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.immutableCrossReaders === null) return null;
    return rec.immutableCrossReaders;
  }

  setImmutableCrossReaders(digest: string, slots: readonly string[]): void {
    const rec = this.liveEntry(digest);
    rec.immutableCrossReaders = slots;
    this.resident.dirty = true;
  }

  getReceiverReadLocal(digest: string): CachedReceiverReadFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.receiverReadLocal === null) return null;
    return rec.receiverReadLocal;
  }

  setReceiverReadLocal(digest: string, fact: CachedReceiverReadFact): void {
    const rec = this.liveEntry(digest);
    rec.receiverReadLocal = fact;
    this.resident.dirty = true;
  }

  getRefWritesLocal(digest: string): CachedRefWritesLocalFact | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.refWritesLocal === null) return null;
    return rec.refWritesLocal;
  }

  setRefWritesLocal(digest: string, fact: CachedRefWritesLocalFact): void {
    const rec = this.liveEntry(digest);
    rec.refWritesLocal = fact;
    this.resident.dirty = true;
  }

  getRetargetedElements(digest: string): readonly string[] | null {
    const rec = this.resident.entries.get(digest);
    if (rec === undefined || rec.retargetedElements === null) return null;
    return rec.retargetedElements;
  }

  setRetargetedElements(digest: string, list: readonly string[]): void {
    const rec = this.liveEntry(digest);
    rec.retargetedElements = list.length === 0 ? EMPTY_STR_LIST : list;
    this.resident.dirty = true;
  }

  flush(): void {
    if (!this.resident.dirty || this.resident.entries.size === 0) return;
    writeEmitLocalFacts(this.path, this.dir, this.resident.entries);
    this.resident.dirty = false;
  }
}

function readEmitLocalFacts(cachePath: string): Map<string, EmitLocalFactRecord> {
  const out = new Map<string, EmitLocalFactRecord>();
  try {
    const buf = readFileSync(cachePath);
    if (buf.length < EMIT_LOCAL_FACTS_MAGIC.length) return out;
    for (let i = 0; i < EMIT_LOCAL_FACTS_MAGIC.length; i++) {
      if (buf[i] !== EMIT_LOCAL_FACTS_MAGIC[i]) return out;
    }
    const r = new IrReader(buf);
    for (let i = 0; i < EMIT_LOCAL_FACTS_MAGIC.length; i++) r.byte();
    const count = r.length();
    for (let i = 0; i < count; i++) {
      const digest = r.str();
      const mask = r.byte();
      const mask2 = r.byte();
      const mask3 = r.byte();
      const mask4 = r.byte();
      const reboundRaw = (mask & 1) !== 0 ? readStrList(r) : null;
      const walkNoCandidate = (mask & 2) !== 0 ? (mask & 4) !== 0 : null;
      let captureFree: CachedCaptureFreeFact | null = null;
      if ((mask & 8) !== 0) {
        const cfFlags = r.byte();
        const globalRefs = readStrList(r);
        const calls = readStrList(r);
        captureFree = {
          fnNoThrow: (cfFlags & 1) !== 0,
          ok: (cfFlags & 2) !== 0,
          hasPublishedWrite: (cfFlags & 4) !== 0,
          globalRefs,
          calls,
        };
      }
      let refEffects: CachedRefEffectsFact | null = null;
      if ((mask & 16) !== 0) {
        const safe = r.byte() !== 0;
        const callees = safe ? readStrList(r) : EMPTY_STR_LIST;
        const virtuals = safe ? readStrList(r) : EMPTY_STR_LIST;
        refEffects = { safe, callees, virtuals };
      }
      let staticRefs: CachedStaticRefsFact | null = null;
      if ((mask & 32) !== 0) {
        const srFlags = r.byte();
        const callees = readStrList(r);
        const classes = readStrList(r);
        const records = readStrList(r);
        const unions = readStrList(r);
        const virtuals = readStrList(r);
        const sourceFiles = readStrList(r);
        const assignIds = readStrList(r);
        const varRefIds = readStrList(r);
        staticRefs = {
          callees,
          classes,
          records,
          unions,
          virtuals,
          sourceFiles,
          assignIds,
          varRefIds,
          hasJsonStringify: (srFlags & 1) !== 0,
          hasLoop: (srFlags & 2) !== 0,
          hasNew: (srFlags & 4) !== 0,
          hasEmptyArrayLit: (srFlags & 8) !== 0,
          hasLargeArrayLit: (srFlags & 16) !== 0,
        };
      }
      let stackCheck: CachedStackCheckFact | null = null;
      if ((mask & 64) !== 0) {
        const reenters = r.byte() !== 0;
        const directCalls = readStrList(r);
        const virtualCalls = readStrList(r);
        const closures = readStrList(r);
        stackCheck = { reenters, directCalls, virtualCalls, closures };
      }
      let bytesHeader: CachedBytesHeaderFact | null = null;
      if ((mask & 128) !== 0) {
        const seeded = r.byte() !== 0;
        const calls = seeded ? EMPTY_STR_LIST : readStrList(r);
        const ctors = seeded ? EMPTY_STR_LIST : readStrList(r);
        const virtualCalls = seeded ? EMPTY_STR_LIST : readStrList(r);
        bytesHeader = { seeded, calls, ctors, virtualCalls };
      }
      let loopShape: CachedLoopShapeFact | null = null;
      if ((mask2 & 1) !== 0) {
        const lsFlags = r.byte();
        const bounded = (lsFlags & 1) !== 0;
        const leaf = (lsFlags & 2) !== 0;
        const directCalls = (lsFlags & 4) !== 0;
        const nodes = r.length();
        const callNames = bounded && directCalls && !leaf ? readStrList(r) : EMPTY_STR_LIST;
        const callCounts = bounded && directCalls && !leaf ? readNumList(r) : EMPTY_NUM_LIST;
        loopShape = { bounded, leaf, directCalls, nodes, callNames, callCounts };
      }
      let ctorUse: CachedCtorUseFact | null = null;
      if ((mask2 & 2) !== 0) {
        if ((mask2 & 4) !== 0) {
          ctorUse = EMPTY_CTOR_USE;
        } else {
          const reusedTargets = readStrList(r);
          const superThisTargets = readStrList(r);
          ctorUse = { reusedTargets, superThisTargets };
        }
      }
      let rewriteMask: CachedRewriteMask | null = null;
      if ((mask2 & 8) !== 0) {
        const known = r.length();
        const changed = r.length();
        rewriteMask = { known, changed };
      }
      const hasCandidateDynLibCall = (mask2 & 16) !== 0 ? (mask2 & 32) !== 0 : null;
      let int32Census: CachedInt32CensusFact | null = null;
      if ((mask2 & 64) !== 0) {
        const callNames = readStrList(r);
        const callArities = readNumList(r);
        const newClasses = readStrList(r);
        const newArities = readNumList(r);
        const varRefs = readStrList(r);
        const fieldGets = readStrList(r);
        const fieldIncDecs = readStrList(r);
        const closures = readStrList(r);
        const classRefCaptures = readStrList(r);
        const unstableIds = readStrList(r);
        int32Census = {
          callNames,
          callArities,
          newClasses,
          newArities,
          varRefs,
          fieldGets,
          fieldIncDecs,
          closures,
          classRefCaptures,
          unstableIds,
        };
      }
      let runtimeFeatures: CachedRuntimeFeaturesFact | null = null;
      if ((mask3 & 1) !== 0) {
        const directWords = readNumList(r);
        const scanFlags = r.length();
        const dynFromRefs = readStrList(r);
        const dynCheckRefs = readStrList(r);
        const partialViewRecords = readStrList(r);
        const withResolversRecords = readStrList(r);
        const collectionUnionIds = readStrList(r);
        runtimeFeatures = {
          directWords,
          scanFlags,
          dynFromRefs,
          dynCheckRefs,
          partialViewRecords,
          withResolversRecords,
          collectionUnionIds,
        };
      }
      let stackObs: CachedStackObsFact | null = null;
      if ((mask3 & 2) !== 0) {
        stackObs = { flags: r.length() };
      }
      let finalFieldWrites: CachedFinalFieldWritesFact | null = null;
      if ((mask3 & 4) !== 0) {
        if ((mask3 & 8) !== 0) {
          finalFieldWrites = EMPTY_FINAL_FIELD_WRITES;
        } else {
          const nonSelfWrites = readStrList(r);
          const selfWrites = readStrList(r);
          finalFieldWrites = { nonSelfWrites, selfWrites };
        }
      }
      let globalFieldRefs: CachedGlobalFieldRefsFact | null = null;
      if ((mask3 & 16) !== 0) {
        const writtenGlobals = readStrList(r);
        const readGlobals = readStrList(r);
        const classFields = readStrList(r);
        globalFieldRefs = { writtenGlobals, readGlobals, classFields };
      }
      let exposedClasses: CachedExposedClassesFact | null = null;
      if ((mask3 & 32) !== 0) {
        const flags = r.length();
        const exposed = readStrList(r);
        const classRefNames = readStrList(r);
        const ctorCalls = readStrList(r);
        exposedClasses = { flags, exposedClasses: exposed, classRefNames, ctorCalls };
      }
      let callFacts: CachedFunctionCallFacts | null = null;
      if ((mask3 & 64) !== 0) {
        const flags = r.length();
        const callees = readStrList(r);
        const virtuals = readStrList(r);
        const closures = readStrList(r);
        const newClasses = readStrList(r);
        callFacts = { flags, callees, virtuals, closures, newClasses };
      }
      const immutableCrossReaders = (mask3 & 128) !== 0 ? readStrList(r) : null;
      let receiverReadLocal: CachedReceiverReadFact | null = null;
      if ((mask4 & 1) !== 0) {
        const flags = r.length();
        const callees = readStrList(r);
        const writtenLocalIds = readStrList(r);
        receiverReadLocal = { flags, callees, writtenLocalIds };
      }
      let refWritesLocal: CachedRefWritesLocalFact | null = null;
      if ((mask4 & 2) !== 0) {
        const flags = r.length();
        const writeKeys = readStrList(r);
        const extWriteKeys = readStrList(r);
        const callEdges = readStrList(r);
        const closures = readStrList(r);
        refWritesLocal = { flags, writeKeys, extWriteKeys, callEdges, closures };
      }
      let retargetedElements: readonly string[] | null = null;
      if ((mask4 & 4) !== 0) {
        retargetedElements = (mask4 & 8) !== 0 ? EMPTY_STR_LIST : readStrList(r);
      }
      if (out.size < RESIDENT_LOCAL_FACTS_MAX_ENTRIES) {
        out.set(digest, {
          reboundRaw,
          walkNoCandidate,
          captureFree,
          refEffects,
          staticRefs,
          stackCheck,
          bytesHeader,
          loopShape,
          ctorUse,
          rewriteMask,
          hasCandidateDynLibCall,
          int32Census,
          runtimeFeatures,
          stackObs,
          finalFieldWrites,
          globalFieldRefs,
          exposedClasses,
          callFacts,
          immutableCrossReaders,
          receiverReadLocal,
          refWritesLocal,
          retargetedElements,
        });
      }
    }
    return r.done() ? out : new Map();
  } catch {
    return new Map();
  }
}

function writeEmitLocalFacts(
  cachePath: string,
  cacheDir: string,
  entries: ReadonlyMap<string, EmitLocalFactRecord>,
): void {
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const w = new IrWriter();
    for (let i = 0; i < EMIT_LOCAL_FACTS_MAGIC.length; i++) w.byte(EMIT_LOCAL_FACTS_MAGIC[i]!);
    w.length(entries.size);
    for (const [digest, rec] of entries) {
      w.str(digest);
      const mask =
        (rec.reboundRaw !== null ? 1 : 0) |
        (rec.walkNoCandidate !== null ? 2 | (rec.walkNoCandidate ? 4 : 0) : 0) |
        (rec.captureFree !== null ? 8 : 0) |
        (rec.refEffects !== null ? 16 : 0) |
        (rec.staticRefs !== null ? 32 : 0) |
        (rec.stackCheck !== null ? 64 : 0) |
        (rec.bytesHeader !== null ? 128 : 0);
      const ctorEmpty =
        rec.ctorUse !== null &&
        rec.ctorUse.reusedTargets.length === 0 &&
        rec.ctorUse.superThisTargets.length === 0;
      const mask2 =
        (rec.loopShape !== null ? 1 : 0) |
        (rec.ctorUse !== null ? 2 | (ctorEmpty ? 4 : 0) : 0) |
        (rec.rewriteMask !== null ? 8 : 0) |
        (rec.hasCandidateDynLibCall !== null ? 16 | (rec.hasCandidateDynLibCall ? 32 : 0) : 0) |
        (rec.int32Census !== null ? 64 : 0);
      const ffwEmpty =
        rec.finalFieldWrites !== null &&
        rec.finalFieldWrites.nonSelfWrites.length === 0 &&
        rec.finalFieldWrites.selfWrites.length === 0;
      const mask3 =
        (rec.runtimeFeatures !== null ? 1 : 0) |
        (rec.stackObs !== null ? 2 : 0) |
        (rec.finalFieldWrites !== null ? 4 | (ffwEmpty ? 8 : 0) : 0) |
        (rec.globalFieldRefs !== null ? 16 : 0) |
        (rec.exposedClasses !== null ? 32 : 0) |
        (rec.callFacts !== null ? 64 : 0) |
        (rec.immutableCrossReaders !== null ? 128 : 0);
      const retargetEmpty =
        rec.retargetedElements !== null && rec.retargetedElements.length === 0;
      const mask4 =
        (rec.receiverReadLocal !== null ? 1 : 0) |
        (rec.refWritesLocal !== null ? 2 : 0) |
        (rec.retargetedElements !== null ? 4 | (retargetEmpty ? 8 : 0) : 0);
      w.byte(mask);
      w.byte(mask2);
      w.byte(mask3);
      w.byte(mask4);
      if (rec.reboundRaw !== null) writeStrList(w, rec.reboundRaw);
      if (rec.captureFree !== null) {
        const cf = rec.captureFree;
        w.byte((cf.fnNoThrow ? 1 : 0) | (cf.ok ? 2 : 0) | (cf.hasPublishedWrite ? 4 : 0));
        writeStrList(w, cf.globalRefs);
        writeStrList(w, cf.calls);
      }
      if (rec.refEffects !== null) {
        const re = rec.refEffects;
        w.byte(re.safe ? 1 : 0);
        if (re.safe) {
          writeStrList(w, re.callees);
          writeStrList(w, re.virtuals);
        }
      }
      if (rec.staticRefs !== null) {
        const sr = rec.staticRefs;
        w.byte(
          (sr.hasJsonStringify ? 1 : 0) |
            (sr.hasLoop ? 2 : 0) |
            (sr.hasNew ? 4 : 0) |
            (sr.hasEmptyArrayLit ? 8 : 0) |
            (sr.hasLargeArrayLit ? 16 : 0),
        );
        writeStrList(w, sr.callees);
        writeStrList(w, sr.classes);
        writeStrList(w, sr.records);
        writeStrList(w, sr.unions);
        writeStrList(w, sr.virtuals);
        writeStrList(w, sr.sourceFiles);
        writeStrList(w, sr.assignIds);
        writeStrList(w, sr.varRefIds);
      }
      if (rec.stackCheck !== null) {
        const sc = rec.stackCheck;
        w.byte(sc.reenters ? 1 : 0);
        writeStrList(w, sc.directCalls);
        writeStrList(w, sc.virtualCalls);
        writeStrList(w, sc.closures);
      }
      if (rec.bytesHeader !== null) {
        const bh = rec.bytesHeader;
        w.byte(bh.seeded ? 1 : 0);
        if (!bh.seeded) {
          writeStrList(w, bh.calls);
          writeStrList(w, bh.ctors);
          writeStrList(w, bh.virtualCalls);
        }
      }
      if (rec.loopShape !== null) {
        const ls = rec.loopShape;
        w.byte((ls.bounded ? 1 : 0) | (ls.leaf ? 2 : 0) | (ls.directCalls ? 4 : 0));
        w.length(ls.nodes);
        if (ls.bounded && ls.directCalls && !ls.leaf) {
          writeStrList(w, ls.callNames);
          writeNumList(w, ls.callCounts);
        }
      }
      if (rec.ctorUse !== null && !ctorEmpty) {
        writeStrList(w, rec.ctorUse.reusedTargets);
        writeStrList(w, rec.ctorUse.superThisTargets);
      }
      if (rec.rewriteMask !== null) {
        w.length(rec.rewriteMask.known);
        w.length(rec.rewriteMask.changed);
      }
      if (rec.int32Census !== null) {
        const ic = rec.int32Census;
        writeStrList(w, ic.callNames);
        writeNumList(w, ic.callArities);
        writeStrList(w, ic.newClasses);
        writeNumList(w, ic.newArities);
        writeStrList(w, ic.varRefs);
        writeStrList(w, ic.fieldGets);
        writeStrList(w, ic.fieldIncDecs);
        writeStrList(w, ic.closures);
        writeStrList(w, ic.classRefCaptures);
        writeStrList(w, ic.unstableIds);
      }
      if (rec.runtimeFeatures !== null) {
        const rf = rec.runtimeFeatures;
        writeNumList(w, rf.directWords);
        w.length(rf.scanFlags);
        writeStrList(w, rf.dynFromRefs);
        writeStrList(w, rf.dynCheckRefs);
        writeStrList(w, rf.partialViewRecords);
        writeStrList(w, rf.withResolversRecords);
        writeStrList(w, rf.collectionUnionIds);
      }
      if (rec.stackObs !== null) {
        w.length(rec.stackObs.flags);
      }
      if (rec.finalFieldWrites !== null && !ffwEmpty) {
        writeStrList(w, rec.finalFieldWrites.nonSelfWrites);
        writeStrList(w, rec.finalFieldWrites.selfWrites);
      }
      if (rec.globalFieldRefs !== null) {
        const gfr = rec.globalFieldRefs;
        writeStrList(w, gfr.writtenGlobals);
        writeStrList(w, gfr.readGlobals);
        writeStrList(w, gfr.classFields);
      }
      if (rec.exposedClasses !== null) {
        const ec = rec.exposedClasses;
        w.length(ec.flags);
        writeStrList(w, ec.exposedClasses);
        writeStrList(w, ec.classRefNames);
        writeStrList(w, ec.ctorCalls);
      }
      if (rec.callFacts !== null) {
        const cf = rec.callFacts;
        w.length(cf.flags);
        writeStrList(w, cf.callees);
        writeStrList(w, cf.virtuals);
        writeStrList(w, cf.closures);
        writeStrList(w, cf.newClasses);
      }
      if (rec.immutableCrossReaders !== null) {
        writeStrList(w, rec.immutableCrossReaders);
      }
      if (rec.receiverReadLocal !== null) {
        const rr = rec.receiverReadLocal;
        w.length(rr.flags);
        writeStrList(w, rr.callees);
        writeStrList(w, rr.writtenLocalIds);
      }
      if (rec.refWritesLocal !== null) {
        const rw = rec.refWritesLocal;
        w.length(rw.flags);
        writeStrList(w, rw.writeKeys);
        writeStrList(w, rw.extWriteKeys);
        writeStrList(w, rw.callEdges);
        writeStrList(w, rw.closures);
      }
      if (rec.retargetedElements !== null && !retargetEmpty) {
        writeStrList(w, rec.retargetedElements);
      }
    }
    const stage = `${cachePath}.${process.pid}.tmp`;
    writeFileSync(stage, w.finish());
    renameSync(stage, cachePath);
  } catch {
    // Non-fatal.
  }
}
