/* Persistent per-function local-fact cache (`<emitCacheDir>/emit-local-facts-v1.bin`).
 *
 * Caches purely function-local summaries used by `LlEmitter`'s constructor
 * (`captureFreeFunctions`, `ReferenceEffects`, `findWalkBorrows` syntactic
 * pre-check, and `findReboundParameters`) keyed by `functionDigestCached(fn)`.
 * Loaded once per `LlEmitter` construction, written atomically if dirty, and
 * never retained in memory across builds. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IrReader, IrWriter } from "../../ir/codec.js";

const EMIT_LOCAL_FACTS_MAGIC = [0x53, 0x43, 0x4c, 0x46, 1] as const; // "SCLF" v1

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

interface EmitLocalFactRecord {
  reboundRaw: readonly string[] | null;
  walkNoCandidate: boolean | null;
  captureFree: CachedCaptureFreeFact | null;
  refEffects: CachedRefEffectsFact | null;
}

const EMPTY_STR_LIST: readonly string[] = [];

function emptyRecord(): EmitLocalFactRecord {
  return {
    reboundRaw: null,
    walkNoCandidate: null,
    captureFree: null,
    refEffects: null,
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

export class EmitLocalFactsCache {
  private readonly path: string;
  private readonly dir: string;
  private readonly prev: Map<string, EmitLocalFactRecord>;
  private readonly live = new Map<string, EmitLocalFactRecord>();
  private dirty = false;
  readonly verify: boolean;

  constructor(emitCacheDir: string) {
    this.dir = emitCacheDir;
    this.path = join(emitCacheDir, "emit-local-facts-v1.bin");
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
      out.set(digest, { reboundRaw, walkNoCandidate, captureFree, refEffects });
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
        (rec.refEffects !== null ? 16 : 0);
      w.byte(mask);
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
    }
    const stage = `${cachePath}.${process.pid}.tmp`;
    writeFileSync(stage, w.finish());
    renameSync(stage, cachePath);
  } catch {
    // Non-fatal.
  }
}
