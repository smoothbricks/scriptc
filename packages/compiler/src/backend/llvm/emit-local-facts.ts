/* Persistent per-function local-fact cache (`<emitCacheDir>/emit-local-facts-v3.bin`).
 *
 * Caches purely function-local summaries used by `prepareModule`, `LlEmitter`'s
 * constructor, `ContractChecker`, and `emit-cache` (`captureFreeFunctions`,
 * `ReferenceEffects`, `findWalkBorrows` syntactic pre-check,
 * `findReboundParameters`, `StaticFunctionRefs`, `stackCheckGraph` raw edges,
 * `findBytesHeaderMutators` per-fn facts, `findLoopCallees` per-fn shapes,
 * `computeConstructionFacts` ctor-use facts, `dynamicFieldStores` candidate
 * libCall flag, `analyzeInt32Slots` per-fn census, and `prepareModule`
 * function-local `rewriteEligibilityMask`) keyed by `functionDigestCached(fn)`.
 * Loaded once per build, written atomically if dirty, and never retained in
 * memory across builds. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IrReader, IrWriter } from "../../ir/codec.js";

const EMIT_LOCAL_FACTS_MAGIC = [0x53, 0x43, 0x4c, 0x46, 3] as const; // "SCLF" v3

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
}

const EMPTY_STR_LIST: readonly string[] = [];
const EMPTY_NUM_LIST: readonly number[] = [];
const EMPTY_CTOR_USE: CachedCtorUseFact = {
  reusedTargets: EMPTY_STR_LIST,
  superThisTargets: EMPTY_STR_LIST,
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

export class EmitLocalFactsCache {
  private readonly path: string;
  private readonly dir: string;
  private readonly prev: Map<string, EmitLocalFactRecord>;
  private readonly live = new Map<string, EmitLocalFactRecord>();
  private dirty = false;
  readonly verify: boolean;

  constructor(emitCacheDir: string) {
    this.dir = emitCacheDir;
    this.path = join(emitCacheDir, "emit-local-facts-v3.bin");
    this.prev = readEmitLocalFacts(this.path);
    this.verify = process.env["SCRIPTC_EMIT_VERIFY"] === "1";
  }

  private liveEntry(digest: string): EmitLocalFactRecord {
    let rec = this.live.get(digest);
    if (rec === undefined) {
      const prior = this.prev.get(digest);
      rec =
        prior !== undefined
          ? {
              reboundRaw: prior.reboundRaw,
              walkNoCandidate: prior.walkNoCandidate,
              captureFree: prior.captureFree,
              refEffects: prior.refEffects,
              staticRefs: prior.staticRefs,
              stackCheck: prior.stackCheck,
              bytesHeader: prior.bytesHeader,
              loopShape: prior.loopShape,
              ctorUse: prior.ctorUse,
              rewriteMask:
                prior.rewriteMask !== null
                  ? { known: prior.rewriteMask.known, changed: prior.rewriteMask.changed }
                  : null,
              hasCandidateDynLibCall: prior.hasCandidateDynLibCall,
              int32Census: prior.int32Census,
            }
          : emptyRecord();
      this.live.set(digest, rec);
    }
    return rec;
  }

  getCaptureFree(digest: string): CachedCaptureFreeFact | null {
    const rec = this.live.get(digest) ?? this.prev.get(digest);
    if (rec === undefined || rec.captureFree === null) return null;
    this.liveEntry(digest);
    return rec.captureFree;
  }

  setCaptureFree(digest: string, fact: CachedCaptureFreeFact): void {
    const rec = this.liveEntry(digest);
    rec.captureFree = fact;
    this.dirty = true;
  }

  getRefEffects(digest: string): CachedRefEffectsFact | null {
    const rec = this.live.get(digest) ?? this.prev.get(digest);
    if (rec === undefined || rec.refEffects === null) return null;
    this.liveEntry(digest);
    return rec.refEffects;
  }

  setRefEffects(digest: string, fact: CachedRefEffectsFact): void {
    const rec = this.liveEntry(digest);
    rec.refEffects = fact;
    this.dirty = true;
  }

  getWalkNoCandidate(digest: string): boolean | null {
    const rec = this.live.get(digest) ?? this.prev.get(digest);
    if (rec === undefined || rec.walkNoCandidate === null) return null;
    this.liveEntry(digest);
    return rec.walkNoCandidate;
  }

  setWalkNoCandidate(digest: string, noCandidate: boolean): void {
    const rec = this.liveEntry(digest);
    rec.walkNoCandidate = noCandidate;
    this.dirty = true;
  }

  getReboundRaw(digest: string): readonly string[] | null {
    const rec = this.live.get(digest) ?? this.prev.get(digest);
    if (rec === undefined || rec.reboundRaw === null) return null;
    this.liveEntry(digest);
    return rec.reboundRaw;
  }

  setReboundRaw(digest: string, reboundRaw: readonly string[]): void {
    const rec = this.liveEntry(digest);
    rec.reboundRaw = reboundRaw;
    this.dirty = true;
  }

  getStaticRefs(digest: string): CachedStaticRefsFact | null {
    const rec = this.live.get(digest) ?? this.prev.get(digest);
    if (rec === undefined || rec.staticRefs === null) return null;
    this.liveEntry(digest);
    return rec.staticRefs;
  }

  setStaticRefs(digest: string, fact: CachedStaticRefsFact): void {
    const rec = this.liveEntry(digest);
    rec.staticRefs = fact;
    this.dirty = true;
  }

  getStackCheck(digest: string): CachedStackCheckFact | null {
    const rec = this.live.get(digest) ?? this.prev.get(digest);
    if (rec === undefined || rec.stackCheck === null) return null;
    this.liveEntry(digest);
    return rec.stackCheck;
  }

  setStackCheck(digest: string, fact: CachedStackCheckFact): void {
    const rec = this.liveEntry(digest);
    rec.stackCheck = fact;
    this.dirty = true;
  }

  getBytesHeader(digest: string): CachedBytesHeaderFact | null {
    const rec = this.live.get(digest) ?? this.prev.get(digest);
    if (rec === undefined || rec.bytesHeader === null) return null;
    this.liveEntry(digest);
    return rec.bytesHeader;
  }

  setBytesHeader(digest: string, fact: CachedBytesHeaderFact): void {
    const rec = this.liveEntry(digest);
    rec.bytesHeader = fact;
    this.dirty = true;
  }

  getLoopShape(digest: string): CachedLoopShapeFact | null {
    const rec = this.live.get(digest) ?? this.prev.get(digest);
    if (rec === undefined || rec.loopShape === null) return null;
    this.liveEntry(digest);
    return rec.loopShape;
  }

  setLoopShape(digest: string, fact: CachedLoopShapeFact): void {
    const rec = this.liveEntry(digest);
    rec.loopShape = fact;
    this.dirty = true;
  }

  getCtorUse(digest: string): CachedCtorUseFact | null {
    const rec = this.live.get(digest) ?? this.prev.get(digest);
    if (rec === undefined || rec.ctorUse === null) return null;
    this.liveEntry(digest);
    return rec.ctorUse;
  }

  setCtorUse(digest: string, fact: CachedCtorUseFact): void {
    const rec = this.liveEntry(digest);
    rec.ctorUse = fact;
    this.dirty = true;
  }

  getRewriteMask(digest: string): Readonly<CachedRewriteMask> | null {
    const rec = this.live.get(digest) ?? this.prev.get(digest);
    if (rec === undefined || rec.rewriteMask === null) return null;
    this.liveEntry(digest);
    return rec.rewriteMask;
  }

  setRewriteMaskBit(digest: string, bit: number, changed: boolean): void {
    const rec = this.liveEntry(digest);
    const cur = rec.rewriteMask;
    if (cur === null) {
      rec.rewriteMask = { known: bit, changed: changed ? bit : 0 };
      this.dirty = true;
      return;
    }
    const nextKnown = cur.known | bit;
    const nextChanged = changed ? cur.changed | bit : cur.changed & ~bit;
    if (nextKnown !== cur.known || nextChanged !== cur.changed) {
      cur.known = nextKnown;
      cur.changed = nextChanged;
      this.dirty = true;
    }
  }

  getHasCandidateDynLibCall(digest: string): boolean | null {
    const rec = this.live.get(digest) ?? this.prev.get(digest);
    if (rec === undefined || rec.hasCandidateDynLibCall === null) return null;
    this.liveEntry(digest);
    return rec.hasCandidateDynLibCall;
  }

  setHasCandidateDynLibCall(digest: string, value: boolean): void {
    const rec = this.liveEntry(digest);
    if (rec.hasCandidateDynLibCall !== value) {
      rec.hasCandidateDynLibCall = value;
      this.dirty = true;
    }
  }

  getInt32Census(digest: string): CachedInt32CensusFact | null {
    const rec = this.live.get(digest) ?? this.prev.get(digest);
    if (rec === undefined || rec.int32Census === null) return null;
    this.liveEntry(digest);
    return rec.int32Census;
  }

  setInt32Census(digest: string, fact: CachedInt32CensusFact): void {
    const rec = this.liveEntry(digest);
    rec.int32Census = fact;
    this.dirty = true;
  }

  flush(): void {
    if (!this.dirty || this.live.size === 0) return;
    writeEmitLocalFacts(this.path, this.dir, this.live);
    this.dirty = false;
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
      });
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
      w.byte(mask);
      w.byte(mask2);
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
    }
    const stage = `${cachePath}.${process.pid}.tmp`;
    writeFileSync(stage, w.finish());
    renameSync(stage, cachePath);
  } catch {
    // Non-fatal.
  }
}
