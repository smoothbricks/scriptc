/* Persistent per-function `analyzeIntegerRanges` transfer & worklist-effect
 * cache (`<emitCacheDir>/int32-ranges-v3.bin`).
 *
 * Memoizes the exact per-function integer-range transfer step AND pre-aggregated
 * worklist slot-write effects (`callArgs`, `boxGlobalWrites`, `fieldSets`,
 * `retRange`) inside `analyzeInt32Slots` (main fixpoint, `rangedParameters`,
 * and `narrowSlotRanges`), preserving 100% bit-for-bit greatest-fixpoint
 * parity while eliminating AST walks and `reconstructed` Map allocations on
 * warm worklist cache hits.
 *
 * Backed by a bounded resident in-memory POD map across builds (flushed
 * atomically to disk only when dirty) and folds per-function proven facts
 * (`provenBytesGets` / `exprRanges`) into `factsHash` so proven functions cache
 * and hit safely. Verified bit-for-bit under `SCRIPTC_INT32_VERIFY=1` or
 * `SCRIPTC_EMIT_VERIFY=1`. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fastDigest128Hex } from "../blake3.js";
import { IrReader, IrWriter } from "./codec.js";
import {
  INT32_RANGE,
  NON_NEGATIVE_INT32_RANGE,
  type IntegerRange,
  type IntegerSlotFacts,
} from "./integer-ranges.js";
import type { IrExpr, IrFunction, IrStmt } from "./ir.js";
import { everyStmtList } from "./traverse.js";

const INT32_RANGE_CACHE_MAGIC = [0x53, 0x43, 0x49, 0x52, 3] as const; // "SCIR" v3
const MAX_RESULTS_PER_FN = 4;
const RESIDENT_RANGE_CACHE_MAX_DIRS = 8;
const RESIDENT_RANGE_CACHE_MAX_ENTRIES = 65536;
const EMPTY_STR_LIST: readonly string[] = [];
const EMPTY_NUM_LIST: readonly number[] = [];

interface ResidentRangeCacheDir {
  readonly entries: Map<string, RangeTransferRecord>;
  dirty: boolean;
}

/** Bounded resident POD cache for `Int32RangeTransferCache` across builds.
 * Holds only plain digest-keyed numbers/strings/ranges (zero AST/IR refs) and
 * is intentionally NOT cleared by `clearBackendWeakMaps()`. */
const residentRangeCacheByDir = new Map<string, ResidentRangeCacheDir>();

export function clearResidentRangeCache(emitCacheDir?: string): void {
  if (emitCacheDir === undefined) {
    residentRangeCacheByDir.clear();
  } else {
    residentRangeCacheByDir.delete(emitCacheDir);
  }
}

function getOrLoadResidentRangeCache(
  emitCacheDir: string,
  cachePath: string,
): ResidentRangeCacheDir {
  const existing = residentRangeCacheByDir.get(emitCacheDir);
  if (existing !== undefined) return existing;
  const loaded = readRangeCache(cachePath);
  if (residentRangeCacheByDir.size >= RESIDENT_RANGE_CACHE_MAX_DIRS) {
    const oldest = residentRangeCacheByDir.keys().next();
    if (!oldest.done) residentRangeCacheByDir.delete(oldest.value);
  }
  const dirEntry: ResidentRangeCacheDir = { entries: loaded, dirty: false };
  residentRangeCacheByDir.set(emitCacheDir, dirEntry);
  return dirEntry;
}

export interface RangeTransferKeys {
  readonly fields: readonly string[];
  readonly calls: readonly string[];
  readonly virtuals: readonly string[];
  readonly boxed: readonly string[];
  readonly locals: readonly string[];
  readonly elements: readonly string[];
}

export interface CachedCallArgEffect {
  readonly callee: string;
  readonly paramIdx: number;
  readonly range: IntegerRange | null;
}

export interface CachedBoxGlobalEffect {
  readonly localId: string;
  readonly isVarDecl: boolean;
  readonly range: IntegerRange | null;
  readonly globalRange: IntegerRange | null;
}

export interface CachedFieldSetEffect {
  readonly className: string;
  readonly field: string;
  readonly allOk: boolean;
  readonly provenOrdinals: readonly number[];
}

/** Pre-aggregated per-function worklist effects so cache hits apply slot
 * drops, demotions, `lastWrites`, and `provenWriteOrdinals` directly with
 * ZERO AST walks and ZERO `reconstructed` Map allocations. */
export interface RangeWorklistEffects {
  readonly callArgs: readonly CachedCallArgEffect[];
  readonly boxGlobalWrites: readonly CachedBoxGlobalEffect[];
  readonly fieldSets: readonly CachedFieldSetEffect[];
  readonly hasReturn: boolean;
  readonly retRange: IntegerRange | null;
}

export interface RangeTransferEntry {
  readonly factsHash: string;
  readonly rangesNonEmpty: boolean;
  readonly writeRanges: readonly (IntegerRange | null)[];
  readonly effects: RangeWorklistEffects | null;
}

export interface RangeTransferRecord {
  keys: RangeTransferKeys;
  results: RangeTransferEntry[];
}

/** Extracts the canonical element-slot key for `arr`, encoding `fieldGet` as
 * `fg:<className>\0<field>` so class-hierarchy changes always re-resolve the
 * declaring family. */
export function elementFactCacheKey(fnName: string, arr: IrExpr): string | null {
  let e = arr;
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
      case "fieldGet":
        return `fg:${e.className}\0${e.field}`;
      case "recordGet":
        return `s:${e.shapeId}\0${e.field}`;
      case "call":
        return `r:${e.callee}`;
      default:
        return null;
    }
  }
}

/** Compact binary buffer for BLAKE3 hashing of restricted slot facts without
 * JSON allocation. */
class FactsHashWriter {
  private buf = new Uint8Array(2048);
  private pos = 0;

  reset(): void {
    this.pos = 0;
  }

  private ensure(extra: number): void {
    const need = this.pos + extra;
    if (need <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < need) cap *= 2;
    const grown = new Uint8Array(cap);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  u32(v: number): void {
    this.ensure(4);
    const u = v >>> 0;
    const b = this.buf;
    const p = this.pos;
    b[p] = u & 0xff;
    b[p + 1] = (u >>> 8) & 0xff;
    b[p + 2] = (u >>> 16) & 0xff;
    b[p + 3] = (u >>> 24) & 0xff;
    this.pos = p + 4;
  }

  f64(v: number): void {
    this.ensure(8);
    const dv = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
    dv.setFloat64(0, v, true);
    this.pos += 8;
  }

  range(r: IntegerRange | null | undefined): void {
    if (r === null || r === undefined) {
      this.u8(0);
      return;
    }
    if (r.min === INT32_RANGE.min && r.max === INT32_RANGE.max) {
      this.u8(1);
      return;
    }
    if (r.min === NON_NEGATIVE_INT32_RANGE.min && r.max === NON_NEGATIVE_INT32_RANGE.max) {
      this.u8(2);
      return;
    }
    this.u8(3);
    this.f64(r.min);
    this.f64(r.max);
  }

  str(s: string): void {
    const len = s.length;
    if (len === 0) {
      this.u32(0);
      return;
    }
    this.ensure(4 + len * 3);
    const pLen = this.pos;
    let p = pLen + 4;
    const b = this.buf;
    let ascii = true;
    for (let i = 0; i < len; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0x80) {
        ascii = false;
        break;
      }
      b[p++] = c;
    }
    if (ascii) {
      const byteLen = p - (pLen + 4);
      b[pLen] = byteLen & 0xff;
      b[pLen + 1] = (byteLen >>> 8) & 0xff;
      b[pLen + 2] = (byteLen >>> 16) & 0xff;
      b[pLen + 3] = (byteLen >>> 24) & 0xff;
      this.pos = p;
      return;
    }
    const utf8 = Buffer.from(s, "utf8");
    const byteLen = utf8.length;
    this.ensure(4 + byteLen);
    const b2 = this.buf;
    b2[pLen] = byteLen & 0xff;
    b2[pLen + 1] = (byteLen >>> 8) & 0xff;
    b2[pLen + 2] = (byteLen >>> 16) & 0xff;
    b2[pLen + 3] = (byteLen >>> 24) & 0xff;
    b2.set(utf8, pLen + 4);
    this.pos = pLen + 4 + byteLen;
  }

  digestHex(): string {
    return fastDigest128Hex(this.buf, this.pos);
  }
}

const sharedProvenHashWriter = new FactsHashWriter();

/** Computes a deterministic, node-identity-independent BLAKE3 digest of
 * `proven` (`provenBytesGets`, `provenBytesGetsCheckFree`, `exprRanges`) bound
 * to `fn`, using `everyStmtList` preorder ordinals. Returns `""` in O(1) when
 * `proven` carries no facts. */
export function provenBytesFactsDigest(
  fn: IrFunction,
  proven:
    | Pick<IntegerSlotFacts, "provenBytesGets" | "provenBytesGetsCheckFree" | "exprRanges">
    | undefined,
): string {
  if (proven === undefined) return "";
  const gets = proven.provenBytesGets;
  const ranges = proven.exprRanges;
  const checkFree = proven.provenBytesGetsCheckFree === true;
  const hasGets = gets !== undefined && gets.size > 0;
  const hasRanges = ranges !== undefined && ranges.size > 0;
  if (!hasGets && !hasRanges && !checkFree) return "";
  const w = sharedProvenHashWriter;
  w.reset();
  w.u8(checkFree ? 1 : 0);
  if (hasGets || hasRanges) {
    let exprOrd = 0;
    let stmtOrd = 0;
    everyStmtList(fn.body, {
      expr: (e: IrExpr) => {
        const ord = exprOrd++;
        if (hasGets && gets.has(e)) {
          w.u8(1);
          w.u32(ord);
        }
        if (hasRanges) {
          const r = ranges.get(e);
          if (r !== undefined) {
            w.u8(2);
            w.u32(ord);
            w.f64(r.min);
            w.f64(r.max);
          }
        }
        return true;
      },
      stmt: (s: IrStmt) => {
        const ord = stmtOrd++;
        if (hasGets && gets.has(s)) {
          w.u8(3);
          w.u32(ord);
        }
        return true;
      },
    });
  }
  return w.digestHex();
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

function readOneRange(r: IrReader): IntegerRange | null {
  const tag = r.byte();
  if (tag === 0) return null;
  if (tag === 1) return INT32_RANGE;
  if (tag === 2) return NON_NEGATIVE_INT32_RANGE;
  const min = r.num();
  const max = r.num();
  return { min, max };
}

function writeOneRange(w: IrWriter, r: IntegerRange | null | undefined): void {
  if (r === null || r === undefined) {
    w.byte(0);
  } else if (r.min === INT32_RANGE.min && r.max === INT32_RANGE.max) {
    w.byte(1);
  } else if (
    r.min === NON_NEGATIVE_INT32_RANGE.min &&
    r.max === NON_NEGATIVE_INT32_RANGE.max
  ) {
    w.byte(2);
  } else {
    w.byte(3);
    w.num(r.min);
    w.num(r.max);
  }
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

const EMPTY_CALL_ARGS: readonly CachedCallArgEffect[] = [];
const EMPTY_BOX_GLOBALS: readonly CachedBoxGlobalEffect[] = [];
const EMPTY_FIELD_SETS: readonly CachedFieldSetEffect[] = [];

function readEffects(r: IrReader): RangeWorklistEffects | null {
  if (r.byte() === 0) return null;
  const cLen = r.length();
  const callArgs: CachedCallArgEffect[] =
    cLen === 0 ? (EMPTY_CALL_ARGS as CachedCallArgEffect[]) : new Array<CachedCallArgEffect>(cLen);
  for (let i = 0; i < cLen; i++) {
    const callee = r.str();
    const paramIdx = r.length();
    const range = readOneRange(r);
    callArgs[i] = { callee, paramIdx, range };
  }
  const bLen = r.length();
  const boxGlobalWrites: CachedBoxGlobalEffect[] =
    bLen === 0
      ? (EMPTY_BOX_GLOBALS as CachedBoxGlobalEffect[])
      : new Array<CachedBoxGlobalEffect>(bLen);
  for (let i = 0; i < bLen; i++) {
    const localId = r.str();
    const isVarDecl = r.byte() !== 0;
    const range = readOneRange(r);
    const globalRange = isVarDecl ? null : readOneRange(r);
    boxGlobalWrites[i] = { localId, isVarDecl, range, globalRange };
  }
  const fLen = r.length();
  const fieldSets: CachedFieldSetEffect[] =
    fLen === 0
      ? (EMPTY_FIELD_SETS as CachedFieldSetEffect[])
      : new Array<CachedFieldSetEffect>(fLen);
  for (let i = 0; i < fLen; i++) {
    const className = r.str();
    const field = r.str();
    const allOk = r.byte() !== 0;
    const provenOrdinals = readNumList(r);
    fieldSets[i] = { className, field, allOk, provenOrdinals };
  }
  const hasReturn = r.byte() !== 0;
  const retRange = hasReturn ? readOneRange(r) : null;
  return { callArgs, boxGlobalWrites, fieldSets, hasReturn, retRange };
}

function writeEffects(w: IrWriter, effects: RangeWorklistEffects | null): void {
  if (effects === null) {
    w.byte(0);
    return;
  }
  w.byte(1);
  w.length(effects.callArgs.length);
  for (let i = 0; i < effects.callArgs.length; i++) {
    const c = effects.callArgs[i]!;
    w.str(c.callee);
    w.length(c.paramIdx);
    writeOneRange(w, c.range);
  }
  w.length(effects.boxGlobalWrites.length);
  for (let i = 0; i < effects.boxGlobalWrites.length; i++) {
    const b = effects.boxGlobalWrites[i]!;
    w.str(b.localId);
    w.byte(b.isVarDecl ? 1 : 0);
    writeOneRange(w, b.range);
    if (!b.isVarDecl) writeOneRange(w, b.globalRange);
  }
  w.length(effects.fieldSets.length);
  for (let i = 0; i < effects.fieldSets.length; i++) {
    const f = effects.fieldSets[i]!;
    w.str(f.className);
    w.str(f.field);
    w.byte(f.allOk ? 1 : 0);
    writeNumList(w, f.provenOrdinals);
  }
  w.byte(effects.hasReturn ? 1 : 0);
  if (effects.hasReturn) writeOneRange(w, effects.retRange);
}

function readRangeList(r: IrReader): readonly (IntegerRange | null)[] {
  const len = r.length();
  const out: (IntegerRange | null)[] = new Array<IntegerRange | null>(len);
  for (let i = 0; i < len; i++) out[i] = readOneRange(r);
  return out;
}

function writeRangeList(w: IrWriter, list: readonly (IntegerRange | null)[]): void {
  w.length(list.length);
  for (let i = 0; i < list.length; i++) writeOneRange(w, list[i]);
}

function mergeSortedUnique(a: readonly string[], b: readonly string[]): readonly string[] {
  if (b.length === 0) return a;
  if (a.length === 0) return b;
  const set = new Set<string>(a);
  let grew = false;
  for (let i = 0; i < b.length; i++) {
    const item = b[i]!;
    if (!set.has(item)) {
      set.add(item);
      grew = true;
    }
  }
  if (!grew) return a;
  const out: string[] = [];
  for (const s of set) out.push(s);
  if (out.length > 1) out.sort();
  return out;
}

export class Int32RangeTransferCache {
  private readonly path: string;
  private readonly dir: string;
  private readonly resident: ResidentRangeCacheDir;
  private readonly hashWriter = new FactsHashWriter();
  readonly verify: boolean;

  constructor(emitCacheDir: string) {
    this.dir = emitCacheDir;
    this.path = join(emitCacheDir, "int32-ranges-v3.bin");
    this.resident = getOrLoadResidentRangeCache(emitCacheDir, this.path);
    this.verify =
      process.env["SCRIPTC_INT32_VERIFY"] === "1" || process.env["SCRIPTC_EMIT_VERIFY"] === "1";
  }

  /** Computes the restricted BLAKE3 digest of ONLY the external slot facts
   * named in `keys`, plus `fn`'s own parameter facts, `narrowedReads`, and
   * `provenFactsDigest`. */
  computeFactsHash(
    fn: IrFunction,
    keys: RangeTransferKeys,
    facts: IntegerSlotFacts,
    hasElementSlot: (slotKey: string) => boolean,
    familyOf: (className: string, field: string) => string | null,
    provenFactsDigest = "",
  ): string {
    const w = this.hashWriter;
    w.reset();
    w.str(provenFactsDigest);
    w.u8(facts.narrowedReads === true ? 1 : 0);
    // Own parameter ranges
    const params = facts.params;
    w.u32(fn.params.length);
    for (let i = 0; i < fn.params.length; i++) {
      const id = fn.params[i]!.localId;
      w.range(params !== undefined ? params.get(id) : null);
    }
    // Used fields
    const fieldFn = facts.field;
    w.u32(keys.fields.length);
    for (let i = 0; i < keys.fields.length; i++) {
      const k = keys.fields[i]!;
      const cut = k.indexOf("\0");
      w.range(fieldFn !== undefined ? fieldFn(k.slice(0, cut), k.slice(cut + 1)) : null);
    }
    // Used direct calls
    const callFn = facts.call;
    w.u32(keys.calls.length);
    for (let i = 0; i < keys.calls.length; i++) {
      w.range(callFn !== undefined ? callFn(keys.calls[i]!) : null);
    }
    // Used virtual dispatch targets (and each target's return range!)
    const dispatchFn = facts.dispatchTargets;
    w.u32(keys.virtuals.length);
    for (let i = 0; i < keys.virtuals.length; i++) {
      const k = keys.virtuals[i]!;
      const cut = k.indexOf("\0");
      const targets = dispatchFn !== undefined ? dispatchFn(k.slice(0, cut), k.slice(cut + 1)) : null;
      if (targets === null) {
        w.u8(0);
      } else {
        w.u8(1);
        w.u32(targets.length);
        for (let j = 0; j < targets.length; j++) {
          const t = targets[j]!;
          w.str(t);
          w.range(callFn !== undefined ? callFn(t) : null);
        }
      }
    }
    // Used boxed locals
    const boxedFn = facts.boxed;
    w.u32(keys.boxed.length);
    for (let i = 0; i < keys.boxed.length; i++) {
      w.range(boxedFn !== undefined ? boxedFn(keys.boxed[i]!) : null);
    }
    // Used contract locals / module globals
    const localsFn = facts.locals;
    w.u32(keys.locals.length);
    for (let i = 0; i < keys.locals.length; i++) {
      w.range(localsFn !== undefined ? localsFn(keys.locals[i]!) : null);
    }
    // Used element-slot flags
    const hasElements = facts.elements !== undefined;
    w.u8(hasElements ? 1 : 0);
    w.u32(keys.elements.length);
    if (hasElements) {
      for (let i = 0; i < keys.elements.length; i++) {
        const k = keys.elements[i]!;
        if (k.startsWith("fg:")) {
          const cut = k.indexOf("\0");
          const fam = familyOf(k.slice(3, cut), k.slice(cut + 1));
          w.u8(fam !== null && hasElementSlot(`f:${fam}`) ? 1 : 0);
        } else {
          w.u8(hasElementSlot(k) ? 1 : 0);
        }
      }
    }
    return w.digestHex();
  }

  getRecord(digest: string): RangeTransferRecord | null {
    return this.resident.entries.get(digest) ?? null;
  }

  lookup(
    digest: string,
    fn: IrFunction,
    facts: IntegerSlotFacts,
    hasElementSlot: (slotKey: string) => boolean,
    familyOf: (className: string, field: string) => string | null,
    provenFactsDigest = "",
  ): {
    readonly writeRanges: readonly (IntegerRange | null)[];
    readonly rangesNonEmpty: boolean;
    readonly factsHash: string;
    readonly effects: RangeWorklistEffects | null;
  } | null {
    const rec = this.getRecord(digest);
    if (rec === null) return null;
    const factsHash = this.computeFactsHash(
      fn,
      rec.keys,
      facts,
      hasElementSlot,
      familyOf,
      provenFactsDigest,
    );
    for (let i = 0; i < rec.results.length; i++) {
      const entry = rec.results[i];
      if (entry !== undefined && entry.factsHash === factsHash) {
        return {
          writeRanges: entry.writeRanges,
          rangesNonEmpty: entry.rangesNonEmpty,
          factsHash,
          effects: entry.effects,
        };
      }
    }
    return null;
  }

  record(
    digest: string,
    fn: IrFunction,
    usedKeys: RangeTransferKeys,
    facts: IntegerSlotFacts,
    hasElementSlot: (slotKey: string) => boolean,
    familyOf: (className: string, field: string) => string | null,
    rangesNonEmpty: boolean,
    writeRanges: readonly (IntegerRange | null)[],
    effects: RangeWorklistEffects | null = null,
    provenFactsDigest = "",
  ): void {
    const entries = this.resident.entries;
    const existing = entries.get(digest);
    if (existing === undefined) {
      const factsHash = this.computeFactsHash(
        fn,
        usedKeys,
        facts,
        hasElementSlot,
        familyOf,
        provenFactsDigest,
      );
      if (entries.size >= RESIDENT_RANGE_CACHE_MAX_ENTRIES) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      entries.set(digest, {
        keys: usedKeys,
        results: [{ factsHash, rangesNonEmpty, writeRanges, effects }],
      });
      this.resident.dirty = true;
      return;
    }
    const mergedFields = mergeSortedUnique(existing.keys.fields, usedKeys.fields);
    const mergedCalls = mergeSortedUnique(existing.keys.calls, usedKeys.calls);
    const mergedVirtuals = mergeSortedUnique(existing.keys.virtuals, usedKeys.virtuals);
    const mergedBoxed = mergeSortedUnique(existing.keys.boxed, usedKeys.boxed);
    const mergedLocals = mergeSortedUnique(existing.keys.locals, usedKeys.locals);
    const mergedElements = mergeSortedUnique(existing.keys.elements, usedKeys.elements);
    const keysGrew =
      mergedFields !== existing.keys.fields ||
      mergedCalls !== existing.keys.calls ||
      mergedVirtuals !== existing.keys.virtuals ||
      mergedBoxed !== existing.keys.boxed ||
      mergedLocals !== existing.keys.locals ||
      mergedElements !== existing.keys.elements;
    if (keysGrew) {
      existing.keys = {
        fields: mergedFields,
        calls: mergedCalls,
        virtuals: mergedVirtuals,
        boxed: mergedBoxed,
        locals: mergedLocals,
        elements: mergedElements,
      };
      existing.results.length = 0;
    }
    const factsHash = this.computeFactsHash(
      fn,
      existing.keys,
      facts,
      hasElementSlot,
      familyOf,
      provenFactsDigest,
    );
    for (let i = 0; i < existing.results.length; i++) {
      const cur = existing.results[i];
      if (cur !== undefined && cur.factsHash === factsHash) {
        if (cur.effects === null && effects !== null) {
          existing.results[i] = {
            factsHash: cur.factsHash,
            rangesNonEmpty: cur.rangesNonEmpty,
            writeRanges: cur.writeRanges,
            effects,
          };
          this.resident.dirty = true;
        }
        return;
      }
    }
    if (existing.results.length >= MAX_RESULTS_PER_FN) {
      existing.results.shift();
    }
    existing.results.push({ factsHash, rangesNonEmpty, writeRanges, effects });
    this.resident.dirty = true;
  }

  flush(): void {
    if (!this.resident.dirty || this.resident.entries.size === 0) return;
    writeRangeCache(this.path, this.dir, this.resident.entries);
    this.resident.dirty = false;
  }
}

function readRangeCache(cachePath: string): Map<string, RangeTransferRecord> {
  const out = new Map<string, RangeTransferRecord>();
  try {
    const buf = readFileSync(cachePath);
    if (buf.length < INT32_RANGE_CACHE_MAGIC.length) return out;
    for (let i = 0; i < INT32_RANGE_CACHE_MAGIC.length; i++) {
      if (buf[i] !== INT32_RANGE_CACHE_MAGIC[i]) return out;
    }
    const r = new IrReader(buf);
    for (let i = 0; i < INT32_RANGE_CACHE_MAGIC.length; i++) r.byte();
    const count = r.length();
    for (let i = 0; i < count; i++) {
      const digest = r.str();
      const fields = readStrList(r);
      const calls = readStrList(r);
      const virtuals = readStrList(r);
      const boxed = readStrList(r);
      const locals = readStrList(r);
      const elements = readStrList(r);
      const resCount = r.length();
      const results: RangeTransferEntry[] = new Array<RangeTransferEntry>(resCount);
      for (let j = 0; j < resCount; j++) {
        const factsHash = r.str();
        const rangesNonEmpty = r.byte() !== 0;
        const writeRanges = readRangeList(r);
        const effects = readEffects(r);
        results[j] = { factsHash, rangesNonEmpty, writeRanges, effects };
      }
      if (out.size < RESIDENT_RANGE_CACHE_MAX_ENTRIES) {
        out.set(digest, {
          keys: { fields, calls, virtuals, boxed, locals, elements },
          results,
        });
      }
    }
    return r.done() ? out : new Map();
  } catch {
    return new Map();
  }
}

function writeRangeCache(
  cachePath: string,
  cacheDir: string,
  entries: ReadonlyMap<string, RangeTransferRecord>,
): void {
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const w = new IrWriter();
    for (let i = 0; i < INT32_RANGE_CACHE_MAGIC.length; i++) w.byte(INT32_RANGE_CACHE_MAGIC[i]!);
    w.length(entries.size);
    for (const [digest, rec] of entries) {
      w.str(digest);
      writeStrList(w, rec.keys.fields);
      writeStrList(w, rec.keys.calls);
      writeStrList(w, rec.keys.virtuals);
      writeStrList(w, rec.keys.boxed);
      writeStrList(w, rec.keys.locals);
      writeStrList(w, rec.keys.elements);
      w.length(rec.results.length);
      for (let j = 0; j < rec.results.length; j++) {
        const entry = rec.results[j]!;
        w.str(entry.factsHash);
        w.byte(entry.rangesNonEmpty ? 1 : 0);
        writeRangeList(w, entry.writeRanges);
        writeEffects(w, entry.effects);
      }
    }
    const stage = `${cachePath}.${process.pid}.tmp`;
    writeFileSync(stage, w.finish());
    renameSync(stage, cachePath);
  } catch {
    // Non-fatal.
  }
}
