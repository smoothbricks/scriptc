/* Per-file / per-function LLVM emit cache (`emit-units-v2`).
 *
 * Reuses the existing `EmitJournal` + `encodeChunkResult` / `decodeChunkResult`
 * + `LlEmitter.mergeChunk` + `renameChunk` machinery to skip re-emitting
 * unchanged IR functions across incremental builds while guaranteeing
 * byte-for-byte identical LLVM IR output.
 *
 * Storage layout under `<emitCacheDir>`:
 * - `files/<fileDigest>.bin`: TOC-indexed per-source-file cache (`emit-units-v2`).
 *   The compact TOC at the front records byte offsets/lengths of both `runs`
 *   (contiguous runs of >= 2 functions from one file) and `fns` (per-function
 *   entries). On a run hit, ONLY that run's raw payload slice is decoded (zero
 *   individual `fns` decoded!). On a partial edit write, untouched entries copy
 *   their raw payload slices straight through without re-encoding.
 * - `super-runs/<combinedKeyHex>.bin`: chunked super-runs grouping consecutive
 *   fragmented length-1 cacheable runs (up to `SUPER_RUN_MAX` functions) so
 *   interleaved/synthetic helpers replay in ~60-120 `mergeChunk` calls instead
 *   of thousands of individual merges.
 * - `stackless/<coroKeyHex>.bin`: cached stackless coroutine bodies for
 *   qualifying async functions (`selectStacklessAsync`), keyed by the function's
 *   emit key plus each callee's `(inlineAwaitable, stacklessAsync)` bits.
 *
 * `SCRIPTC_EMIT_VERIFY=1` re-emits every cache hit fresh and asserts exact
 * byte-for-byte parity of both the emitted LLVM definition and `ChunkResult`. */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fastDigest128Hex } from "../../blake3.js";
import { InternalCompilerError } from "../../errors.js";
import { IrReader, IrWriter, functionDigestCached } from "../../ir/codec.js";
import { IR_CODEC_LAYOUT } from "../../ir/codec.generated.js";
import type { IrExpr, IrFunction, IrStmt, IrType } from "../../ir/ir.js";
import { typeKey } from "../../ir/ir.js";
import { IR_VERSION } from "../../ir/serialize.js";
import { everyStmtList } from "../../ir/traverse.js";
import { relieveHeapPressure } from "../../heap-pressure.js";
import { bytesOfText, textOfPart, type TextPart } from "../../text-parts.js";
import { LlEmitter, type SharedEmitContext } from "./emitter.js";
import { decodeChunkForReplay, encodeChunkResult, type DecodedChunk } from "./emit-journal.js";
import { parallelWorkersAvailable, runWorkerBytes } from "./parallel-workers.js";
import type { Int32Abi } from "./int32-abi.js";
import type { RecordUnionLayout } from "./record-union-abi.js";
import { resultEntryName } from "./record-results.js";
import {
  liveBagClassOpsEligible,
  liveClassOpsEligible,
  runtimeStreamViewAlone,
} from "./expr-stream-bridges.js";

const EMIT_CACHE_VERSION = "emit-units-v4";
const EMIT_CACHE_MAGIC = [0x53, 0x43, 0x45, 0x43, 4] as const; // "SCEC" v4 (zero-dup file runs)
const SUPER_RUN_MAGIC = [0x53, 0x43, 0x53, 0x52, 8] as const; // "SCSR" v8 (slot-keyed in-place mega-runs)
const STACKLESS_CACHE_MAGIC = [0x53, 0x43, 0x53, 0x41, 3] as const; // "SCSA" v3 (slot-keyed in-place stackless)
/** Cache of subdirectories already created via `mkdirSync` so cold builds
 * do not issue thousands of redundant `mkdirSync` syscalls. */
const ensuredCacheDirs = new Set<string>();
function writeAtomicCacheFile(
  cacheDir: string,
  subdir: string,
  path: string,
  data: Uint8Array,
): void {
  const dir = join(cacheDir, subdir);
  if (!ensuredCacheDirs.has(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    ensuredCacheDirs.add(dir);
  }
  const stage = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(stage, data);
    renameSync(stage, path);
  } catch {
    // Re-create the cache directory once in case it was pruned externally
    // between builds in a long-lived resident compiler process.
    ensuredCacheDirs.delete(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    ensuredCacheDirs.add(dir);
    writeFileSync(stage, data);
    renameSync(stage, path);
  }
}
/** Maximum functions per per-file combined run so a 1-fn edit in a huge file
 * only busts at most 64 functions instead of hundreds/thousands. */
const FILE_RUN_MAX = 64;
const MEGA_RUN_MAX = 256;
/** Must match `MAX_FOLD_CHARS` in `function-dedupe.ts` so zero-split mega-runs
 * never skip body folding on smaller modules where `noBodyFold` is false. */
const MAX_FOLD_CHARS = 256 * 1024 * 1024;
/** Separator between function definitions (or spans in mode 2) inside a joined
 * mega-run blob. Starts and ends with `\n` so line-anchored metadata/quote
 * scanners reset on every boundary, and contains `\0` which never appears in
 * LLVM IR. */
const MEGA_RUN_SEP = "\n\x00\n";

interface CachedFnEntry {
  readonly keyHex: string;
  readonly defText: string;
  readonly chunkBytes: Uint8Array;
}

interface CachedRunEntry {
  readonly combinedKeyHex: string;
  readonly defs: readonly string[];
  /** When set on per-file runs whose entries required no `renameChunk` during
   * composition, `defs` are byte-identical to the per-function entries named
   * here so `encodeRunPayload` stores only `fnNames` + `chunkBytes` (zero
   * duplicate LLVM IR text on disk). */
  readonly fnNames?: readonly string[];
  /** Slot key used to name the on-disk super-run file so incremental rebuilds
   * atomically replace the slot in place instead of leaking orphan files. */
  readonly slotKeyHex?: string;
  /** When set (v6/v7 mega-runs), all `defCount` definitions joined as a string
   * (newly composed in memory) or as raw UTF-8 bytes (loaded zero-copy from
   * disk via `buf.subarray(...)`). */
  readonly joinedDefs?: string;
  readonly joinedDefsBytes?: Uint8Array;
  readonly defCount?: number;
  /** When set (mode 2 non-async mega-runs), `joinedDefs`/`joinedDefsBytes`
   * holds `spanCounts.length` spans separated by `MEGA_RUN_SEP`, and within
   * each span consecutive same-file non-entry non-site definitions are
   * separated by `"\n\n"` so zero-split identity replay passes the raw
   * `Uint8Array` straight to `fnDefs` with zero UTF-8 decode and zero split! */
  readonly spanCounts?: readonly number[];
  readonly chunkBytes: Uint8Array;
  /** Pre-decoded POD `DecodedChunk` for resident super-run entries so warm
   * merges replay directly without re-running `IrReader.str()`. */
  readonly decodedChunk?: DecodedChunk;
}

/** Bounded resident SIEVE cache for decoded super-runs (zero AST/IR refs; NOT
 * cleared by `clearEmitCacheWeakMaps()`). */
const SUPER_RUN_RESIDENT_MAX_BYTES = 192 * 1024 * 1024;
interface ResidentSuperRunSlot {
  readonly entry: CachedRunEntry;
  readonly approxBytes: number;
  visited: boolean;
}
const residentSuperRunMap = new Map<string, ResidentSuperRunSlot>();
const residentSuperRunKeys: string[] = [];
let residentSuperRunHand = 0;
let residentSuperRunBytes = 0;

function estimateSuperRunBytes(entry: CachedRunEntry): number {
  let bytes = entry.chunkBytes.byteLength * 2;
  if (entry.joinedDefsBytes !== undefined) {
    bytes += entry.joinedDefsBytes.byteLength;
  } else if (entry.joinedDefs !== undefined) {
    bytes += entry.joinedDefs.length * 2;
  } else {
    for (let i = 0; i < entry.defs.length; i++) {
      const def = entry.defs[i];
      if (def !== undefined) bytes += def.length * 2;
    }
  }
  return bytes;
}

function getResidentSuperRun(
  cacheDir: string,
  combinedKeyHex: string,
  expectedDefCount: number,
): CachedRunEntry | null {
  const cacheKey = `${cacheDir}\0${combinedKeyHex}`;
  const slot = residentSuperRunMap.get(cacheKey);
  if (slot === undefined) return null;
  const entry = slot.entry;
  const count = entry.defCount !== undefined ? entry.defCount : entry.defs.length;
  if (count !== expectedDefCount) return null;
  slot.visited = true;
  return entry;
}

function putResidentSuperRun(cacheDir: string, entry: CachedRunEntry): void {
  const cacheKey = `${cacheDir}\0${entry.combinedKeyHex}`;
  const existing = residentSuperRunMap.get(cacheKey);
  if (existing !== undefined) {
    existing.visited = true;
    return;
  }
  const approxBytes = estimateSuperRunBytes(entry);
  if (approxBytes > SUPER_RUN_RESIDENT_MAX_BYTES) return;
  // SIEVE eviction until we fit within the byte cap.
  while (
    residentSuperRunBytes + approxBytes > SUPER_RUN_RESIDENT_MAX_BYTES &&
    residentSuperRunKeys.length > 0
  ) {
    if (residentSuperRunHand >= residentSuperRunKeys.length) residentSuperRunHand = 0;
    const victimKey = residentSuperRunKeys[residentSuperRunHand];
    if (victimKey === undefined) break;
    const victim = residentSuperRunMap.get(victimKey);
    if (victim === undefined) {
      residentSuperRunKeys.splice(residentSuperRunHand, 1);
      continue;
    }
    if (victim.visited) {
      victim.visited = false;
      residentSuperRunHand++;
      continue;
    }
    residentSuperRunMap.delete(victimKey);
    residentSuperRunBytes -= victim.approxBytes;
    residentSuperRunKeys.splice(residentSuperRunHand, 1);
  }
  residentSuperRunMap.set(cacheKey, { entry, approxBytes, visited: false });
  residentSuperRunKeys.push(cacheKey);
  residentSuperRunBytes += approxBytes;
}

export function clearResidentEmitCaches(): void {
  residentSuperRunMap.clear();
  residentSuperRunKeys.length = 0;
  residentSuperRunHand = 0;
  residentSuperRunBytes = 0;
  residentStacklessMap.clear();
  residentStacklessKeys.length = 0;
  residentStacklessHand = 0;
  residentStacklessBytes = 0;
  ensuredCacheDirs.clear();
}

interface FnTocEntry {
  readonly keyHex: string;
  readonly off: number;
  readonly len: number;
}

interface RunTocEntry {
  readonly defCount: number;
  readonly off: number;
  readonly len: number;
}

interface CachedFileData {
  readonly rawBuf: Buffer | null;
  readonly payloadBase: number;
  readonly fnToc: Map<string, FnTocEntry>;
  readonly runToc: Map<string, RunTocEntry>;
  readonly decodedFns: Map<string, CachedFnEntry>;
  readonly decodedRuns: Map<string, CachedRunEntry>;
}

interface ContiguousRun {
  readonly fileKey: string;
  readonly start: number;
  readonly end: number;
  readonly cacheable: boolean;
  readonly combinedKeyHex: string;
}

interface SuperRunGroup {
  readonly startRun: number;
  readonly endRun: number;
  readonly startFn: number;
  readonly endFn: number;
  readonly combinedKeyHex: string;
  readonly slotKeyHex: string;
}

function emptyCachedFileData(): CachedFileData {
  return {
    rawBuf: null,
    payloadBase: 0,
    fnToc: new Map(),
    runToc: new Map(),
    decodedFns: new Map(),
    decodedRuns: new Map(),
  };
}

/** Reusable binary key writer feeding `blake3Hex(Uint8Array)` directly with
 * zero `JSON.stringify`, zero temporary object literals, and zero allocations
 * for empty or singleton sets. */
class KeyWriter {
  private buf = new Uint8Array(4096);
  private pos = 0;
  private readonly strScratch: string[] = [];
  private readonly numScratch: number[] = [];

  reset(): void {
    this.pos = 0;
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < needed) cap *= 2;
    const grown = new Uint8Array(cap);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  bool(v: boolean): void {
    this.ensure(1);
    this.buf[this.pos++] = v ? 1 : 0;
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

  i32(v: number): void {
    this.u32(v | 0);
  }

  str(s: string): void {
    const len = s.length;
    if (len === 0) {
      this.u32(0);
      return;
    }
    // Fast ASCII path (99.9% of identifiers, hashes, type keys).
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

  strArray(arr: readonly string[]): void {
    const n = arr.length;
    this.u32(n);
    for (let i = 0; i < n; i++) this.str(arr[i]!);
  }

  sortedStrSet(set: ReadonlySet<string> | undefined): void {
    if (set === undefined || set.size === 0) {
      this.u32(0);
      return;
    }
    if (set.size === 1) {
      this.u32(1);
      for (const s of set) this.str(s);
      return;
    }
    const scratch = this.strScratch;
    scratch.length = 0;
    for (const s of set) scratch.push(s);
    scratch.sort();
    this.u32(scratch.length);
    for (let i = 0; i < scratch.length; i++) this.str(scratch[i]!);
    scratch.length = 0;
  }

  sortedNumSet(set: ReadonlySet<number> | undefined): void {
    if (set === undefined || set.size === 0) {
      this.u32(0);
      return;
    }
    if (set.size === 1) {
      this.u32(1);
      for (const n of set) this.i32(n);
      return;
    }
    const scratch = this.numScratch;
    scratch.length = 0;
    for (const n of set) scratch.push(n);
    scratch.sort((a, b) => a - b);
    this.u32(scratch.length);
    for (let i = 0; i < scratch.length; i++) this.i32(scratch[i]!);
    scratch.length = 0;
  }

  sortedStrMap(map: ReadonlyMap<string, string> | undefined): void {
    if (map === undefined || map.size === 0) {
      this.u32(0);
      return;
    }
    if (map.size === 1) {
      this.u32(1);
      for (const [k, v] of map) {
        this.str(k);
        this.str(v);
      }
      return;
    }
    const scratch = this.strScratch;
    scratch.length = 0;
    for (const k of map.keys()) scratch.push(k);
    scratch.sort();
    this.u32(scratch.length);
    for (let i = 0; i < scratch.length; i++) {
      const k = scratch[i]!;
      this.str(k);
      this.str(map.get(k)!);
    }
    scratch.length = 0;
  }

  digestHex(): string {
    return createHash("sha256").update(this.buf.subarray(0, this.pos)).digest("hex");
  }

  /** Fast zero-allocation 128-bit in-process digest for internal sub-hashes
   * (`typeHash`, `classHash`, `recordHash`, `unionHash`, `globalHash`,
   * `calleeHash`). */
  fastDigestHex(): string {
    return fastDigest128Hex(this.buf, this.pos);
  }
}

const keyWriterPool: KeyWriter[] = [];

function acquireKeyWriter(): KeyWriter {
  const kw = keyWriterPool.pop() ?? new KeyWriter();
  kw.reset();
  return kw;
}

function releaseKeyWriter(kw: KeyWriter): void {
  if (keyWriterPool.length < 16) keyWriterPool.push(kw);
}

function sortedStrings(set: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const s of set) out.push(s);
  if (out.length > 1) out.sort();
  return out;
}

function writeRecordUnionLayout(kw: KeyWriter, layout: RecordUnionLayout | null | undefined): void {
  if (layout === undefined || layout === null) {
    kw.u8(0);
    return;
  }
  kw.u8(1);
  kw.str(layout.llType);
  kw.bool(layout.hasPtrs);
  kw.u32(layout.arms.length);
  kw.str(layout.unionId);
}

function writeInt32Abi(kw: KeyWriter, abi: Int32Abi | undefined): void {
  if (abi === undefined) {
    kw.u8(0);
    return;
  }
  kw.u8(1);
  kw.u32(abi.params.length);
  for (let i = 0; i < abi.params.length; i++) kw.bool(abi.params[i] === true);
  kw.bool(abi.result === true);
  kw.bool(abi.union === true);
  const u64Params = abi.uint64Params;
  if (u64Params === undefined) {
    kw.u32(0);
  } else {
    kw.u32(u64Params.length);
    for (let i = 0; i < u64Params.length; i++) kw.bool(u64Params[i] === true);
  }
  kw.bool(abi.uint64Result === true);
  writeRecordUnionLayout(kw, abi.recordUnion);
  const ruParams = abi.recordUnionParams;
  if (ruParams === undefined) {
    kw.u32(0);
  } else {
    kw.u32(ruParams.length);
    for (let i = 0; i < ruParams.length; i++) writeRecordUnionLayout(kw, ruParams[i]);
  }
}

function sha256HexStr(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function fileCachePath(cacheDir: string, fileKey: string): string {
  const name = fileKey === "" ? "__synthetic__" : fileKey;
  return join(cacheDir, "files", `${sha256HexStr(name)}.bin`);
}

function superRunCachePath(cacheDir: string, slotKeyHex: string): string {
  return join(cacheDir, "super-runs", `${slotKeyHex}.bin`);
}

function stacklessCachePath(cacheDir: string, slotKeyHex: string): string {
  return join(cacheDir, "stackless", `${slotKeyHex}.bin`);
}

function encodeFnPayload(entry: CachedFnEntry): Uint8Array {
  const w = new IrWriter();
  w.maxInternLength = 0;
  w.str(entry.defText);
  w.blob(entry.chunkBytes);
  return w.finish();
}

function decodeFnPayload(keyHex: string, slice: Buffer): CachedFnEntry | null {
  try {
    const r = new IrReader(slice);
    const defText = r.str();
    const chunkBytes = r.blob();
    return r.done() ? { keyHex, defText, chunkBytes } : null;
  } catch {
    return null;
  }
}

function encodeRunPayload(
  entry: CachedRunEntry,
  liveFns: ReadonlySet<string> | undefined,
): Uint8Array {
  const w = new IrWriter();
  w.maxInternLength = 0;
  const fnNames = entry.fnNames;
  let canReferenceFns = fnNames !== undefined && fnNames.length === entry.defs.length && liveFns !== undefined;
  if (canReferenceFns) {
    for (let i = 0; i < fnNames!.length; i++) {
      if (!liveFns!.has(fnNames![i]!)) {
        canReferenceFns = false;
        break;
      }
    }
  }
  if (canReferenceFns) {
    w.byte(1);
    w.length(fnNames!.length);
    for (let i = 0; i < fnNames!.length; i++) w.str(fnNames![i]!);
    w.blob(entry.chunkBytes);
    return w.finish();
  }
  w.byte(0);
  w.length(entry.defs.length);
  for (let i = 0; i < entry.defs.length; i++) w.str(entry.defs[i]!);
  w.blob(entry.chunkBytes);
  return w.finish();
}

function decodeRunPayload(
  combinedKeyHex: string,
  slice: Buffer,
  resolveFnDef: (fnName: string) => string | undefined,
): CachedRunEntry | null {
  try {
    const r = new IrReader(slice);
    const mode = r.byte();
    if (mode === 1) {
      const defCount = r.length();
      const fnNames: string[] = new Array<string>(defCount);
      const defs: string[] = new Array<string>(defCount);
      for (let i = 0; i < defCount; i++) {
        const fnName = r.str();
        fnNames[i] = fnName;
        const def = resolveFnDef(fnName);
        if (def === undefined) return null;
        defs[i] = def;
      }
      const chunkBytes = r.blob();
      return r.done() ? { combinedKeyHex, defs, fnNames, chunkBytes } : null;
    }
    if (mode !== 0) return null;
    const defCount = r.length();
    const defs: string[] = new Array<string>(defCount);
    for (let i = 0; i < defCount; i++) defs[i] = r.str();
    const chunkBytes = r.blob();
    return r.done() ? { combinedKeyHex, defs, chunkBytes } : null;
  } catch {
    return null;
  }
}

function getRunFromFile(
  data: CachedFileData,
  combinedKeyHex: string,
  expectedDefCount: number,
): CachedRunEntry | undefined {
  const decoded = data.decodedRuns.get(combinedKeyHex);
  if (decoded !== undefined) {
    return decoded.defs.length === expectedDefCount ? decoded : undefined;
  }
  const toc = data.runToc.get(combinedKeyHex);
  if (toc === undefined || toc.defCount !== expectedDefCount || data.rawBuf === null) {
    return undefined;
  }
  const start = data.payloadBase + toc.off;
  const end = start + toc.len;
  if (end > data.rawBuf.length) return undefined;
  const resolveFnDef = (fnName: string): string | undefined => {
    const cached = data.decodedFns.get(fnName);
    if (cached !== undefined) return cached.defText;
    const fnToc = data.fnToc.get(fnName);
    if (fnToc === undefined || data.rawBuf === null) return undefined;
    const fStart = data.payloadBase + fnToc.off;
    const fEnd = fStart + fnToc.len;
    if (fEnd > data.rawBuf.length) return undefined;
    const entry = decodeFnPayload(fnToc.keyHex, data.rawBuf.subarray(fStart, fEnd));
    if (entry === null) return undefined;
    data.decodedFns.set(fnName, entry);
    return entry.defText;
  };
  const entry = decodeRunPayload(combinedKeyHex, data.rawBuf.subarray(start, end), resolveFnDef);
  if (entry === null || entry.defs.length !== expectedDefCount) return undefined;
  data.decodedRuns.set(combinedKeyHex, entry);
  return entry;
}

function getFnFromFile(
  data: CachedFileData,
  fnName: string,
  expectedKeyHex: string,
): CachedFnEntry | undefined {
  const decoded = data.decodedFns.get(fnName);
  if (decoded !== undefined) {
    return decoded.keyHex === expectedKeyHex ? decoded : undefined;
  }
  const toc = data.fnToc.get(fnName);
  if (toc === undefined || toc.keyHex !== expectedKeyHex || data.rawBuf === null) {
    return undefined;
  }
  const start = data.payloadBase + toc.off;
  const end = start + toc.len;
  if (end > data.rawBuf.length) return undefined;
  const entry = decodeFnPayload(expectedKeyHex, data.rawBuf.subarray(start, end));
  if (entry === null) return undefined;
  data.decodedFns.set(fnName, entry);
  return entry;
}

function decodeCachedFileToc(bytes: Buffer): CachedFileData | null {
  const headerLen = EMIT_CACHE_MAGIC.length + 4;
  if (bytes.length < headerLen) return null;
  for (let i = 0; i < EMIT_CACHE_MAGIC.length; i++) {
    if (bytes[i] !== EMIT_CACHE_MAGIC[i]) return null;
  }
  const tocLen = bytes.readUInt32LE(EMIT_CACHE_MAGIC.length);
  const payloadBase = headerLen + tocLen;
  if (payloadBase > bytes.length) return null;
  try {
    const r = new IrReader(bytes.subarray(headerLen, payloadBase));
    const runCount = r.length();
    const runToc = new Map<string, RunTocEntry>();
    for (let i = 0; i < runCount; i++) {
      const combinedKeyHex = r.str();
      const defCount = r.length();
      const off = r.length();
      const len = r.length();
      if (payloadBase + off + len > bytes.length) return null;
      runToc.set(combinedKeyHex, { defCount, off, len });
    }
    const fnCount = r.length();
    const fnToc = new Map<string, FnTocEntry>();
    for (let i = 0; i < fnCount; i++) {
      const fnName = r.str();
      const keyHex = r.str();
      const off = r.length();
      const len = r.length();
      if (payloadBase + off + len > bytes.length) return null;
      fnToc.set(fnName, { keyHex, off, len });
    }
    if (!r.done()) return null;
    return {
      rawBuf: bytes,
      payloadBase,
      fnToc,
      runToc,
      decodedFns: new Map(),
      decodedRuns: new Map(),
    };
  } catch {
    return null;
  }
}

function encodeCachedFileV2(
  data: CachedFileData,
  liveFns: ReadonlySet<string> | undefined,
  liveRuns: ReadonlySet<string> | undefined,
): Uint8Array {
  const payloadBlobs: Uint8Array[] = [];
  let payloadSize = 0;

  const runRecords: {
    readonly combinedKeyHex: string;
    readonly defCount: number;
    readonly off: number;
    readonly len: number;
  }[] = [];
  if (liveRuns !== undefined) {
    for (const runKey of liveRuns) {
      const decoded = data.decodedRuns.get(runKey);
      if (decoded !== undefined) {
        const blob = encodeRunPayload(decoded, liveFns);
        runRecords.push({
          combinedKeyHex: runKey,
          defCount: decoded.defs.length,
          off: payloadSize,
          len: blob.length,
        });
        payloadBlobs.push(blob);
        payloadSize += blob.length;
      } else {
        const toc = data.runToc.get(runKey);
        if (toc !== undefined && data.rawBuf !== null) {
          const slice = data.rawBuf.subarray(
            data.payloadBase + toc.off,
            data.payloadBase + toc.off + toc.len,
          );
          runRecords.push({
            combinedKeyHex: runKey,
            defCount: toc.defCount,
            off: payloadSize,
            len: slice.length,
          });
          payloadBlobs.push(slice);
          payloadSize += slice.length;
        }
      }
    }
  }

  const fnRecords: {
    readonly fnName: string;
    readonly keyHex: string;
    readonly off: number;
    readonly len: number;
  }[] = [];
  if (liveFns !== undefined) {
    for (const fnName of liveFns) {
      const decoded = data.decodedFns.get(fnName);
      if (decoded !== undefined) {
        const blob = encodeFnPayload(decoded);
        fnRecords.push({
          fnName,
          keyHex: decoded.keyHex,
          off: payloadSize,
          len: blob.length,
        });
        payloadBlobs.push(blob);
        payloadSize += blob.length;
      } else {
        const toc = data.fnToc.get(fnName);
        if (toc !== undefined && data.rawBuf !== null) {
          const slice = data.rawBuf.subarray(
            data.payloadBase + toc.off,
            data.payloadBase + toc.off + toc.len,
          );
          fnRecords.push({
            fnName,
            keyHex: toc.keyHex,
            off: payloadSize,
            len: slice.length,
          });
          payloadBlobs.push(slice);
          payloadSize += slice.length;
        }
      }
    }
  }

  const tocW = new IrWriter();
  tocW.maxInternLength = 0;
  tocW.length(runRecords.length);
  for (let i = 0; i < runRecords.length; i++) {
    const rec = runRecords[i]!;
    tocW.str(rec.combinedKeyHex);
    tocW.length(rec.defCount);
    tocW.length(rec.off);
    tocW.length(rec.len);
  }
  tocW.length(fnRecords.length);
  for (let i = 0; i < fnRecords.length; i++) {
    const rec = fnRecords[i]!;
    tocW.str(rec.fnName);
    tocW.str(rec.keyHex);
    tocW.length(rec.off);
    tocW.length(rec.len);
  }
  const tocBytes = tocW.finish();
  const headerLen = EMIT_CACHE_MAGIC.length + 4;
  const out = Buffer.allocUnsafe(headerLen + tocBytes.length + payloadSize);
  for (let i = 0; i < EMIT_CACHE_MAGIC.length; i++) out[i] = EMIT_CACHE_MAGIC[i]!;
  out.writeUInt32LE(tocBytes.length, EMIT_CACHE_MAGIC.length);
  out.set(tocBytes, headerLen);
  let cursor = headerLen + tocBytes.length;
  for (let i = 0; i < payloadBlobs.length; i++) {
    const blob = payloadBlobs[i]!;
    out.set(blob, cursor);
    cursor += blob.length;
  }
  return out;
}

function readCachedFile(cacheDir: string, fileKey: string): CachedFileData | null {
  try {
    return decodeCachedFileToc(readFileSync(fileCachePath(cacheDir, fileKey)));
  } catch {
    return null;
  }
}

function writeCachedFile(
  cacheDir: string,
  fileKey: string,
  data: CachedFileData,
  liveFns: ReadonlySet<string> | undefined,
  liveRuns: ReadonlySet<string> | undefined,
): void {
  const path = fileCachePath(cacheDir, fileKey);
  try {
    writeAtomicCacheFile(cacheDir, "files", path, encodeCachedFileV2(data, liveFns, liveRuns));
  } catch {
    // A failed cache write only costs the next build its reuse.
  }
}

function readSuperRun(
  cacheDir: string,
  slotKeyHex: string,
  combinedKeyHex: string,
  expectedDefCount: number,
): CachedRunEntry | null {
  const residentHit = getResidentSuperRun(cacheDir, combinedKeyHex, expectedDefCount);
  if (residentHit !== null) return residentHit;
  try {
    const buf = readFileSync(superRunCachePath(cacheDir, slotKeyHex));
    if (buf.length < SUPER_RUN_MAGIC.length + 1) return null;
    for (let i = 0; i < SUPER_RUN_MAGIC.length; i++) {
      if (buf[i] !== SUPER_RUN_MAGIC[i]) return null;
    }
    const r = new IrReader(buf.subarray(SUPER_RUN_MAGIC.length));
    const storedKeyHex = r.str();
    if (storedKeyHex !== combinedKeyHex) return null;
    const mode = r.byte();
    let loaded: CachedRunEntry | null = null;
    if (mode === 2) {
      const defCount = r.length();
      if (defCount !== expectedDefCount) return null;
      const spanLen = r.length();
      const spanCounts: number[] = new Array<number>(spanLen);
      let sum = 0;
      for (let i = 0; i < spanLen; i++) {
        const c = r.length();
        spanCounts[i] = c;
        sum += c;
      }
      if (sum !== expectedDefCount) return null;
      const joinedDefsBytes = r.blob();
      const chunkBytes = r.blob();
      if (r.done()) {
        loaded = {
          combinedKeyHex,
          defs: EMPTY_STR_ARRAY,
          joinedDefsBytes,
          defCount,
          spanCounts,
          chunkBytes,
          decodedChunk: decodeChunkForReplay(chunkBytes),
        };
      }
    } else if (mode === 1) {
      const defCount = r.length();
      if (defCount !== expectedDefCount) return null;
      const joinedDefsBytes = r.blob();
      const chunkBytes = r.blob();
      if (r.done()) {
        loaded = {
          combinedKeyHex,
          defs: EMPTY_STR_ARRAY,
          joinedDefsBytes,
          defCount,
          chunkBytes,
          decodedChunk: decodeChunkForReplay(chunkBytes),
        };
      }
    } else if (mode === 0) {
      const defCount = r.length();
      if (defCount !== expectedDefCount) return null;
      const defs: string[] = new Array<string>(defCount);
      for (let i = 0; i < defCount; i++) defs[i] = r.str();
      const chunkBytes = r.blob();
      if (r.done()) {
        loaded = {
          combinedKeyHex,
          defs,
          chunkBytes,
          decodedChunk: decodeChunkForReplay(chunkBytes),
        };
      }
    }
    if (loaded !== null) putResidentSuperRun(cacheDir, loaded);
    return loaded;
  } catch {
    return null;
  }
}

function writeSuperRun(cacheDir: string, entry: CachedRunEntry): void {
  const path = superRunCachePath(cacheDir, entry.slotKeyHex ?? entry.combinedKeyHex);
  let residentEntry: CachedRunEntry = entry;
  try {
    const w = new IrWriter();
    w.maxInternLength = 0;
    for (let i = 0; i < SUPER_RUN_MAGIC.length; i++) w.byte(SUPER_RUN_MAGIC[i]!);
    w.str(entry.combinedKeyHex);
    if (
      entry.spanCounts !== undefined &&
      (entry.joinedDefs !== undefined || entry.joinedDefsBytes !== undefined) &&
      entry.defCount !== undefined
    ) {
      const joinedDefsBytes = entry.joinedDefsBytes ?? bytesOfText(entry.joinedDefs ?? "");
      w.byte(2);
      w.length(entry.defCount);
      w.length(entry.spanCounts.length);
      for (let i = 0; i < entry.spanCounts.length; i++) w.length(entry.spanCounts[i]!);
      w.blob(joinedDefsBytes);
      w.blob(entry.chunkBytes);
      residentEntry = {
        combinedKeyHex: entry.combinedKeyHex,
        defs: EMPTY_STR_ARRAY,
        joinedDefsBytes,
        defCount: entry.defCount,
        spanCounts: entry.spanCounts,
        chunkBytes: entry.chunkBytes,
        decodedChunk: entry.decodedChunk ?? decodeChunkForReplay(entry.chunkBytes),
      };
    } else if (
      (entry.joinedDefs !== undefined || entry.joinedDefsBytes !== undefined) &&
      entry.defCount !== undefined
    ) {
      const joinedDefsBytes = entry.joinedDefsBytes ?? bytesOfText(entry.joinedDefs ?? "");
      w.byte(1);
      w.length(entry.defCount);
      w.blob(joinedDefsBytes);
      w.blob(entry.chunkBytes);
      residentEntry = {
        combinedKeyHex: entry.combinedKeyHex,
        defs: EMPTY_STR_ARRAY,
        joinedDefsBytes,
        defCount: entry.defCount,
        chunkBytes: entry.chunkBytes,
        decodedChunk: entry.decodedChunk ?? decodeChunkForReplay(entry.chunkBytes),
      };
    } else {
      let hasNul = false;
      for (let i = 0; i < entry.defs.length; i++) {
        if (entry.defs[i]!.includes("\x00")) {
          hasNul = true;
          break;
        }
      }
      if (!hasNul) {
        const joinedDefsBytes = bytesOfText(entry.defs.join(MEGA_RUN_SEP));
        w.byte(1);
        w.length(entry.defs.length);
        w.blob(joinedDefsBytes);
        w.blob(entry.chunkBytes);
        residentEntry = {
          combinedKeyHex: entry.combinedKeyHex,
          defs: EMPTY_STR_ARRAY,
          joinedDefsBytes,
          defCount: entry.defs.length,
          chunkBytes: entry.chunkBytes,
          decodedChunk: entry.decodedChunk ?? decodeChunkForReplay(entry.chunkBytes),
        };
      } else {
        w.byte(0);
        w.length(entry.defs.length);
        for (let i = 0; i < entry.defs.length; i++) w.str(entry.defs[i]!);
        w.blob(entry.chunkBytes);
        residentEntry = {
          combinedKeyHex: entry.combinedKeyHex,
          defs: entry.defs,
          chunkBytes: entry.chunkBytes,
          decodedChunk: entry.decodedChunk ?? decodeChunkForReplay(entry.chunkBytes),
        };
      }
    }
    writeAtomicCacheFile(cacheDir, "super-runs", path, w.finish());
    putResidentSuperRun(cacheDir, residentEntry);
  } catch {
    // Non-fatal.
  }
}

/** Whether `emitter` is eligible for per-function / per-file emit caching.
 * Conservative bail-outs for dev DWARF debug builds, PGO instrumentation,
 * x86-64-v3 multi-copy dispatch, heap census, lifetime regions, and explicit
 * chunk-test mode. */
export function emitCacheEligible(emitter: LlEmitter): boolean {
  const options = emitter.targetOptions;
  if (options.emitCacheDir === undefined || options.emitCacheDir === "") return false;
  if (options.debugSources !== undefined) return false;
  if (options.profileGenerate === true) return false;
  if (options.cpuDispatch === true || emitter.cpuCopies !== null) return false;
  if (emitter.heapCensus !== null) return false;
  if (emitter.mod.lifetimeRegions === true) return false;
  if (options.functionChunks !== undefined && options.functionChunks > 1) return false;
  if (emitter.mod.functions.length === 0) return false;
  return true;
}

/** Pure AST-only reference summary of an immutable post-prepare `IrFunction`,
 * memoized in a `WeakMap` across cache builds and stackless key computation. */
interface StaticFunctionRefs {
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

const STATIC_REFS_CACHE_MAX = 65536;
const staticRefsCache = new Map<IrFunction, StaticFunctionRefs>();

/** Releases all entries in `emit-cache.ts` caches and scratch pools so RC/GC
 * can reclaim dead IR functions and buffers across embed sessions. */
export function clearEmitCacheWeakMaps(): void {
  staticRefsCache.clear();
  keyWriterPool.length = 0;
  scratchCallees.clear();
  scratchClasses.clear();
  scratchRecords.clear();
  scratchUnions.clear();
  scratchVirtuals.clear();
  scratchSourceFiles.clear();
  scratchAssignIds.clear();
  scratchVarRefIds.clear();
}

function staticRefsEqual(a: StaticFunctionRefs, b: StaticFunctionRefs): boolean {
  if (
    a.hasJsonStringify !== b.hasJsonStringify ||
    a.hasLoop !== b.hasLoop ||
    a.hasNew !== b.hasNew ||
    a.hasEmptyArrayLit !== b.hasEmptyArrayLit ||
    a.hasLargeArrayLit !== b.hasLargeArrayLit ||
    a.callees.length !== b.callees.length ||
    a.classes.length !== b.classes.length ||
    a.records.length !== b.records.length ||
    a.unions.length !== b.unions.length ||
    a.virtuals.length !== b.virtuals.length ||
    a.sourceFiles.length !== b.sourceFiles.length ||
    a.assignIds.length !== b.assignIds.length ||
    a.varRefIds.length !== b.varRefIds.length
  )
    return false;
  const eq = (x: readonly string[], y: readonly string[]): boolean => {
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
    return true;
  };
  return (
    eq(a.callees, b.callees) &&
    eq(a.classes, b.classes) &&
    eq(a.records, b.records) &&
    eq(a.unions, b.unions) &&
    eq(a.virtuals, b.virtuals) &&
    eq(a.sourceFiles, b.sourceFiles) &&
    eq(a.assignIds, b.assignIds) &&
    eq(a.varRefIds, b.varRefIds)
  );
}

// Module-level reusable scratch sets for `computeStaticFunctionRefs` (zero per-fn Set allocs).
const scratchCallees = new Set<string>();
const scratchClasses = new Set<string>();
const scratchRecords = new Set<string>();
const scratchUnions = new Set<string>();
const scratchVirtuals = new Set<string>();
const scratchSourceFiles = new Set<string>();
const scratchAssignIds = new Set<string>();
const scratchVarRefIds = new Set<string>();

function isPrimitiveTypeKind(kind: IrType["kind"]): boolean {
  return (
    kind === "f64" ||
    kind === "string" ||
    kind === "bool" ||
    kind === "void" ||
    kind === "i64" ||
    kind === "u64" ||
    kind === "bigint" ||
    kind === "date" ||
    kind === "bytes" ||
    kind === "dyn" ||
    kind === "regex" ||
    kind === "symbol" ||
    kind === "undefinedT" ||
    kind === "nullT" ||
    kind === "caught"
  );
}

function collectTypeRefsInto(
  t: IrType,
  classes: Set<string>,
  records: Set<string>,
  unions: Set<string>,
): void {
  const kind = t.kind;
  if (isPrimitiveTypeKind(kind)) return;
  switch (kind) {
    case "object":
    case "classval":
      classes.add(t.className);
      return;
    case "record":
      records.add(t.shapeId);
      return;
    case "union":
      unions.add(t.unionId);
      return;
    case "array":
    case "set":
      collectTypeRefsInto(t.elem, classes, records, unions);
      return;
    case "map":
      collectTypeRefsInto(t.key, classes, records, unions);
      collectTypeRefsInto(t.value, classes, records, unions);
      return;
    case "func": {
      const params = t.params;
      for (let i = 0; i < params.length; i++) {
        collectTypeRefsInto(params[i]!, classes, records, unions);
      }
      collectTypeRefsInto(t.ret, classes, records, unions);
      return;
    }
    case "promise":
      collectTypeRefsInto(t.inner, classes, records, unions);
      return;
    case "generator":
      collectTypeRefsInto(t.yieldT, classes, records, unions);
      collectTypeRefsInto(t.retT, classes, records, unions);
      collectTypeRefsInto(t.nextT, classes, records, unions);
      return;
    default:
      return;
  }
}

function setToSortedArray(set: ReadonlySet<string>): readonly string[] {
  if (set.size === 0) return EMPTY_STR_ARRAY;
  const out: string[] = [];
  for (const s of set) out.push(s);
  if (out.length > 1) out.sort();
  return out;
}

function sortedContains(arr: readonly string[], target: string): boolean {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = arr[mid]!;
    if (v === target) return true;
    if (v < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

const EMPTY_STR_ARRAY: readonly string[] = [];

// Reusable mutable flags for static AST scan (zero per-fn closure allocs).
let staticScanHasJsonStringify = false;
let staticScanHasLoop = false;
let staticScanHasNew = false;
let staticScanHasEmptyArrayLit = false;
let staticScanHasLargeArrayLit = false;

function staticVisitStmt(s: IrStmt): void {
  if (s.loc.file !== "") scratchSourceFiles.add(s.loc.file);
  const k = s.kind;
  if (k === "for" || k === "while" || k === "doWhile") {
    staticScanHasLoop = true;
  } else if (k === "assign") {
    scratchAssignIds.add(s.localId);
  } else if (k === "fieldSet") {
    scratchClasses.add(s.className);
  } else if (k === "recordSet") {
    scratchRecords.add(s.shapeId);
  }
}

function staticVisitExpr(ex: IrExpr): void {
  if (ex.loc.file !== "") scratchSourceFiles.add(ex.loc.file);
  if (!isPrimitiveTypeKind(ex.type.kind)) {
    collectTypeRefsInto(ex.type, scratchClasses, scratchRecords, scratchUnions);
  }
  switch (ex.kind) {
    case "call":
      scratchCallees.add(ex.callee);
      break;
    case "closure":
      scratchCallees.add(ex.fnName);
      break;
    case "varRef":
      scratchVarRefIds.add(ex.localId);
      break;
    case "new":
      staticScanHasNew = true;
      scratchClasses.add(ex.className);
      scratchCallees.add(`%${ex.className}.constructor`);
      break;
    case "fieldGet":
    case "instanceOf":
    case "classRef":
      scratchClasses.add(ex.className);
      break;
    case "caughtTest":
      if (ex.className !== undefined) scratchClasses.add(ex.className);
      break;
    case "virtualCall":
      scratchClasses.add(ex.className);
      scratchVirtuals.add(`${ex.className}\0${ex.method}`);
      break;
    case "recordGet":
      scratchRecords.add(ex.shapeId);
      break;
    case "unionWrap":
    case "unionNarrow":
    case "unionIsTag":
    case "unionDisc":
      scratchUnions.add(ex.unionId);
      break;
    case "arrayLit":
      if (ex.elems.length === 0) staticScanHasEmptyArrayLit = true;
      else if (ex.elems.length >= 17) staticScanHasLargeArrayLit = true;
      break;
    case "jsonStringify":
      staticScanHasJsonStringify = true;
      break;
    case "libCall":
      if (ex.fn === "json.stringify") staticScanHasJsonStringify = true;
      break;
    default:
      break;
  }
}

function getStaticFunctionRefs(emitter: LlEmitter, fn: IrFunction): StaticFunctionRefs {
  const cached = staticRefsCache.get(fn);
  if (cached !== undefined) return cached;

  scratchCallees.clear();
  scratchClasses.clear();
  scratchRecords.clear();
  scratchUnions.clear();
  scratchVirtuals.clear();
  scratchSourceFiles.clear();
  scratchAssignIds.clear();
  scratchVarRefIds.clear();
  staticScanHasJsonStringify = false;
  staticScanHasLoop = false;
  staticScanHasNew = false;
  staticScanHasEmptyArrayLit = false;
  staticScanHasLargeArrayLit = false;

  if (fn.loc.file !== "") scratchSourceFiles.add(fn.loc.file);
  collectTypeRefsInto(fn.returnType, scratchClasses, scratchRecords, scratchUnions);
  for (let i = 0; i < fn.params.length; i++) {
    collectTypeRefsInto(fn.params[i]!.type, scratchClasses, scratchRecords, scratchUnions);
  }
  for (let i = 0; i < fn.locals.length; i++) {
    collectTypeRefsInto(fn.locals[i]!.type, scratchClasses, scratchRecords, scratchUnions);
  }
  if (fn.captures !== undefined) {
    for (let i = 0; i < fn.captures.length; i++) {
      collectTypeRefsInto(fn.captures[i]!.type, scratchClasses, scratchRecords, scratchUnions);
    }
  }

  if (!emitter.nodeIndex.forEachTypedNode(fn, staticVisitStmt, staticVisitExpr)) {
    everyStmtList(fn.body, {
      stmt: (s) => {
        staticVisitStmt(s);
        return true;
      },
      expr: (ex) => {
        staticVisitExpr(ex);
        return true;
      },
    });
  }

  const refs: StaticFunctionRefs = {
    callees: setToSortedArray(scratchCallees),
    classes: setToSortedArray(scratchClasses),
    records: setToSortedArray(scratchRecords),
    unions: setToSortedArray(scratchUnions),
    virtuals: setToSortedArray(scratchVirtuals),
    sourceFiles: setToSortedArray(scratchSourceFiles),
    assignIds: setToSortedArray(scratchAssignIds),
    varRefIds: setToSortedArray(scratchVarRefIds),
    hasJsonStringify: staticScanHasJsonStringify,
    hasLoop: staticScanHasLoop,
    hasNew: staticScanHasNew,
    hasEmptyArrayLit: staticScanHasEmptyArrayLit,
    hasLargeArrayLit: staticScanHasLargeArrayLit,
  };
  if (staticRefsCache.size >= STATIC_REFS_CACHE_MAX) staticRefsCache.clear();
  staticRefsCache.set(fn, refs);
  return refs;
}

class EmitKeyBuilder {
  private readonly globalBasisHash: string;
  private readonly analyses: ReturnType<LlEmitter["emitCacheAnalyses"]>;
  private readonly calleeHashMemo = new Map<string, string>();
  private readonly typeHashMemo = new Map<IrType, string>();
  private readonly classHashMemo = new Map<string, string>();
  private readonly recordHashMemo = new Map<string, string>();
  private readonly unionHashMemo = new Map<string, string>();
  private readonly globalHashMemo = new Map<string, string>();
  private readonly sourceDigestMemo = new Map<string, string>();
  private readonly factsIdentityMemo = new Map<string, string>();
  private readonly fnDigestMemo = new Map<string, string | null>();
  private readonly activeClasses = new Set<string>();
  private readonly activeRecords = new Set<string>();
  private readonly activeUnions = new Set<string>();
  private readonly needsSourceLineTables: boolean;
  private readonly trackParking: boolean;
  private readonly allLoopInlineTargets: ReadonlySet<string>;
  private readonly allLoopInlineBodyCalls: ReadonlyMap<string, ReadonlySet<string>>;
  private readonly int32ArraysByFn: Map<string, string[]>;
  private readonly checkedInt32ArraysByFn: Map<string, string[]>;

  // Dynamic node-ordinal flags hoisted once per module.
  private readonly hasFreshStores: boolean;
  private readonly hasTreeMoves: boolean;
  private readonly hasProvenWrites: boolean;
  private readonly hasPrivateStores: boolean;
  private readonly hasAppendedArrayLits: boolean;
  private readonly hasStaticArrayTables: boolean;
  private readonly dynamicOrdinalFns: Set<string>;
  private readonly hasAnyNodeOrdinalFlags: boolean;

  // Reusable buffers for dynamic node-ordinal scans and keyFor scratch.
  private readonly stmtOrdinalParts: string[] = [];
  private readonly exprOrdinalParts: string[] = [];
  private readonly dynCalleesScratch: string[] = [];
  private readonly dynGlobalsScratch: string[] = [];
  private readonly dynGlobalsSet = new Set<string>();
  private readonly onOrdinalStmt: (s: IrStmt, ord: number) => void;
  private readonly onOrdinalExpr: (ex: IrExpr, ord: number) => void;
  private readonly onFusedStmt: (s: IrStmt, ord: number) => void;
  private readonly onFusedExpr: (ex: IrExpr, ord: number) => void;

  constructor(
    private readonly emitter: LlEmitter,
    trackParking: boolean,
  ) {
    this.trackParking = trackParking;
    this.analyses = emitter.emitCacheAnalyses();
    this.needsSourceLineTables = emitter.stackPositions || emitter.locations !== null;
    this.allLoopInlineTargets = emitter.loopInlining.callees;
    this.allLoopInlineBodyCalls = emitter.loopInlining.bodyCalls;
    this.int32ArraysByFn = EmitKeyBuilder.indexFnPrefixedSet(emitter.int32Slots.int32Arrays);
    this.checkedInt32ArraysByFn = EmitKeyBuilder.indexFnPrefixedSet(
      emitter.int32Slots.checkedInt32Arrays,
    );

    const freshStores = emitter.freshFieldStores;
    const treeMoves = this.analyses.treeMoves;
    const provenWrites = emitter.int32Slots.provenWrites;
    const privateStores = emitter.publishedTypes?.privateStores ?? null;
    const appendedArrays = emitter.appendedArrayLiterals;
    const staticArrays = emitter.staticArrayTables;

    this.hasFreshStores = freshStores.size > 0;
    this.hasTreeMoves = treeMoves !== null && treeMoves.size > 0;
    this.hasProvenWrites = provenWrites.size > 0;
    this.hasPrivateStores = privateStores !== null && privateStores.size > 0;
    this.hasAppendedArrayLits = appendedArrays.size > 0;
    this.hasStaticArrayTables = staticArrays.size > 0;
    const dynamicOrdinalFns = new Set<string>();
    if (this.hasFreshStores) {
      for (const name of emitter.freshFieldStoreFunctions) dynamicOrdinalFns.add(name);
    }
    if (this.hasPrivateStores && emitter.publishedTypes !== null) {
      for (const name of emitter.publishedTypes.privateStoreFunctions) dynamicOrdinalFns.add(name);
    }
    if (this.hasTreeMoves && this.analyses.treeMoveFunctions !== null) {
      for (const name of this.analyses.treeMoveFunctions) dynamicOrdinalFns.add(name);
    }
    if (this.hasProvenWrites) {
      for (const name of emitter.int32Slots.provenWriteFunctions) dynamicOrdinalFns.add(name);
    }
    if (this.hasAppendedArrayLits) {
      for (const name of emitter.appendedArrayLiteralFunctions) dynamicOrdinalFns.add(name);
    }
    if (this.hasStaticArrayTables) {
      for (const name of emitter.staticArrayTableFunctions) dynamicOrdinalFns.add(name);
    }
    this.dynamicOrdinalFns = dynamicOrdinalFns;
    this.hasAnyNodeOrdinalFlags =
      this.hasFreshStores ||
      this.hasTreeMoves ||
      this.hasProvenWrites ||
      this.hasPrivateStores ||
      this.hasAppendedArrayLits ||
      this.hasStaticArrayTables;

    const stmtParts = this.stmtOrdinalParts;
    const exprParts = this.exprOrdinalParts;
    const hFresh = this.hasFreshStores;
    const hPriv = this.hasPrivateStores;
    const hTree = this.hasTreeMoves;
    const hProv = this.hasProvenWrites;
    const hApp = this.hasAppendedArrayLits;
    const hStat = this.hasStaticArrayTables;
    const hAnyOrdinal = this.hasAnyNodeOrdinalFlags;

    const onOrdStmt = (s: IrStmt, ord: number): void => {
      let flags = 0;
      if (hFresh && freshStores.has(s)) flags |= 1;
      if (hPriv && privateStores!.has(s)) flags |= 2;
      if (flags !== 0) stmtParts.push(`s${ord}:${flags}`);
    };
    const onOrdExpr = (ex: IrExpr, ord: number): void => {
      let flags = 0;
      if (hTree && treeMoves!.has(ex)) flags |= 1;
      if (ex.kind === "arrayLit") {
        if (hApp && ex.elems.length === 0 && appendedArrays.has(ex)) flags |= 2;
        if (hStat && ex.elems.length >= 17 && staticArrays.has(ex)) flags |= 4;
      }
      if (hProv && provenWrites.has(ex)) flags |= 8;
      if (flags !== 0) exprParts.push(`e${ord}:${flags}`);
    };
    this.onOrdinalStmt = onOrdStmt;
    this.onOrdinalExpr = onOrdExpr;
    this.onFusedStmt = hAnyOrdinal
      ? (s: IrStmt, ord: number): void => {
          staticVisitStmt(s);
          onOrdStmt(s, ord);
        }
      : (s: IrStmt): void => {
          staticVisitStmt(s);
        };
    this.onFusedExpr = hAnyOrdinal
      ? (ex: IrExpr, ord: number): void => {
          staticVisitExpr(ex);
          onOrdExpr(ex, ord);
        }
      : (ex: IrExpr): void => {
          staticVisitExpr(ex);
        };

    this.globalBasisHash = this.computeGlobalBasisHash();
  }

  private static indexFnPrefixedSet(set: ReadonlySet<string>): Map<string, string[]> {
    const byFn = new Map<string, string[]>();
    for (const key of set) {
      const sep = key.indexOf("\0");
      if (sep <= 0) continue;
      const fnName = key.slice(0, sep);
      const local = key.slice(sep + 1);
      let list = byFn.get(fnName);
      if (list === undefined) {
        list = [];
        byFn.set(fnName, list);
      }
      list.push(local);
    }
    for (const list of byFn.values()) list.sort();
    return byFn;
  }

  private computeGlobalBasisHash(): string {
    const e = this.emitter;
    const o = e.targetOptions;
    const m = e.mod;
    const a = this.analyses;
    const kw = acquireKeyWriter();
    try {
      kw.str(EMIT_CACHE_VERSION);
      kw.str(o.emitCacheCompilerDigest ?? "");
      kw.i32(IR_VERSION);
      kw.str(String(IR_CODEC_LAYOUT));
      kw.str(e.targetTriple);
      kw.str(o.dataLayout ?? "");
      kw.i32(o.pointerBits ?? 64);
      kw.bool(e.wasi);
      kw.bool(e.wasmSimd);
      kw.bool(e.wasmFreestanding);
      kw.bool(e.wasmBoundsChecks);
      kw.bool(o.unwindAbi === true);
      kw.bool(o.rareExceptions === true);
      kw.bool(o.lowRegion === true);
      kw.str(e.targetCpu ?? "");
      kw.bool(e.keepExports);
      kw.bool(e.ltoExports);
      kw.str(e.exportInit ?? "");
      kw.bool(e.supportClosure);
      kw.bool(e.omitMain);
      kw.bool(e.emitLibraryIdentity);
      kw.bool(e.runtimeAbiMarker);
      kw.bool(o.objectAudit !== false);
      kw.str(a.rcMode ?? "");
      kw.bool(a.rcHelpersNoinline);
      kw.bool(e.sanitizeAttributes);
      kw.bool(e.detachedExit);
      kw.bool(e.stdoutBuffering);
      kw.bool(o.profileGuided === true);
      kw.bool(o.unboxRecordUnions !== false);
      kw.bool(o.sourceOrigins === true);
      kw.str(String(o.artifactOrigins ?? false));
      kw.bool(e.conversionTrace);
      kw.bool(e.requireProofs);
      kw.sortedStrSet(o.boxedUnions);
      kw.sortedStrMap(e.stdlibLibSymbols ?? undefined);
      if (a.sourcePathMap !== undefined) {
        kw.u32(a.sourcePathMap.filePrefixMap.length);
        for (let i = 0; i < a.sourcePathMap.filePrefixMap.length; i++) {
          const entry = a.sourcePathMap.filePrefixMap[i]!;
          kw.str(entry.folder);
          kw.str(entry.prefix);
        }
      } else {
        kw.u32(0);
      }
      kw.str(m.sourceFile);
      kw.str(m.entry);
      kw.bool(m.workers === true);
      kw.bool(m.workerThreads === true);
      kw.bool(m.threadInstances === true);
      kw.bool(m.declBoundary === true);
      kw.bool(m.bytesHeadersMutable === true);
      kw.bool(e.untypedIntegrity);
      kw.bool(m.nodeIsland !== undefined);
      if (m.lib !== undefined) {
        const lib = m.lib;
        kw.u8(1);
        kw.str(lib.profileName);
        kw.str(lib.prefix);
        kw.str(lib.initSymbol);
        kw.str(lib.sinkRegisterSymbol);
        kw.str(lib.collectSymbol ?? "");
        kw.str(lib.resultResetSymbol ?? "");
        kw.str(lib.callbackRegisterSymbol ?? "");
        kw.strArray(lib.hostOperations ?? EMPTY_STR_ARRAY);
        if (lib.hostLoop !== undefined) {
          const hl = lib.hostLoop;
          kw.u8(1);
          kw.str(hl.initSymbol);
          kw.str(hl.stepSymbol);
          kw.str(hl.nextDeadlineSymbol);
          kw.str(hl.pollFdsSymbol);
          kw.str(hl.waitHandlesSymbol ?? "");
          kw.str(hl.shutdownSymbol);
          kw.str(hl.opResolveSymbol ?? "");
          kw.str(hl.opRejectSymbol ?? "");
          kw.str(hl.opCancelSymbol ?? "");
        } else {
          kw.u8(0);
        }
        if (lib.identity !== undefined) {
          kw.u8(1);
          kw.str(lib.identity.buildIdSymbol);
          kw.str(lib.identity.abiVersionSymbol);
          kw.str(lib.identity.buildId);
          kw.i32(lib.identity.abiVersion);
        } else {
          kw.u8(0);
        }
        kw.u32(lib.exports.length);
        for (let i = 0; i < lib.exports.length; i++) {
          const ex = lib.exports[i]!;
          kw.str(ex.symbol);
          kw.str(ex.fnName);
          kw.strArray(ex.params);
          kw.str(ex.returns);
          kw.bool(ex.async === true);
          kw.str(ex.inboundBytesTrap ?? "");
          kw.str(ex.inboundIntTrap ?? "");
          kw.str(ex.inboundCstringTrap ?? "");
        }
        kw.u32(lib.trapOverlays.length);
        for (let i = 0; i < lib.trapOverlays.length; i++) {
          const tr = lib.trapOverlays[i]!;
          kw.str(tr.code);
          kw.str(tr.teaching ?? "");
          kw.str(tr.remediation ?? "");
        }
        const cbs = lib.callbacks ?? [];
        kw.u32(cbs.length);
        for (let i = 0; i < cbs.length; i++) {
          const cb = cbs[i]!;
          kw.str(cb.name);
          kw.strArray(cb.params);
          kw.str(cb.returns);
        }
      } else {
        kw.u8(0);
      }
      kw.str(JSON.stringify(e.runtimeFeatures));
      kw.str(e.sizeType);
      kw.bool(e.ffiExtendNarrowIntegers);
      kw.bool(e.inlineTrunc);
      kw.str(e.compactRefBase.toString());
      kw.bool(e.compactRegion);
      kw.bool(e.windowRefs);
      kw.bool(e.executableTls);
      kw.bool(e.threadLocalCode);
      kw.str(a.stackGuardTsd ?? "");
      kw.bool(a.stacklessGenerators);
      kw.bool(a.stacklessAsyncAllowed);
      kw.bool(e.stackTraces);
      kw.bool(e.positionedFrames);
      kw.bool(e.stackPositions);
      kw.bool(e.abortFrames);
      kw.bool(e.mockTimers);
      kw.bool(e.indirectMayThrow);
      kw.bool(e.liveViewsReadOnly);
      kw.bool(e.jsEntries);
      kw.bool(e.ffiHasRetainedCallback);
      kw.bool(e.ffiHasForeignCallback);
      kw.bool(this.trackParking);
      kw.sortedStrSet(e.sloppyDynWrites);
      kw.sortedStrSet(e.sloppyArrayWrites);
      kw.sortedStrSet(e.foreignElementKeys);
      const retargeted: string[] = [];
      for (const [key, views] of e.retargetedElements) {
        const vStrs: string[] = [];
        for (const vw of views) vStrs.push(`${vw.unionId}:${vw.tag}`);
        retargeted.push(`${key}=${vStrs.join(";")}`);
      }
      if (retargeted.length > 1) retargeted.sort();
      kw.strArray(retargeted);
      kw.sortedNumSet(e.forcedCyclicArrayKinds);
      kw.sortedStrSet(e.prototypeOverrideShapes);
      kw.sortedStrSet(e.immortalGlobals);
      kw.sortedStrSet(e.programLifetime);
      kw.sortedStrSet(e.exportedFunctions);
      kw.sortedStrSet(e.columnLoans);
      kw.sortedStrSet(e.exportIntoFunctions);
      kw.u32(e.errorIntervals.length);
      for (let i = 0; i < e.errorIntervals.length; i++) {
        const iv = e.errorIntervals[i]!;
        kw.i32(iv.kind);
        kw.i32(iv.pre);
        kw.i32(iv.post);
        kw.str(iv.lib);
      }
      if (e.emitterInterval !== null) {
        kw.u8(1);
        kw.i32(e.emitterInterval.pre);
        kw.i32(e.emitterInterval.post);
      } else {
        kw.u8(0);
      }
      kw.u32(e.streamIntervals.length);
      for (let i = 0; i < e.streamIntervals.length; i++) {
        const iv = e.streamIntervals[i]!;
        kw.str(iv.vt);
        kw.i32(iv.pre);
        kw.i32(iv.post);
        kw.str(iv.lib);
      }
      kw.sortedStrSet(e.mayThrowMethods);
      const rls = m.recordLinks ?? [];
      kw.u32(rls.length);
      for (let i = 0; i < rls.length; i++) {
        const rl = rls[i]!;
        kw.i32(rl.pair);
        kw.str(rl.from);
        kw.str(rl.to);
        kw.str(rl.compose);
      }
      const fis = m.ffiImports ?? [];
      kw.u32(fis.length);
      for (let i = 0; i < fis.length; i++) {
        const fi = fis[i]!;
        kw.str(fi.name);
        kw.str(fi.symbol);
        kw.str(fi.wasmModule ?? "");
        kw.str(fi.library ?? "");
        kw.str(fi.callbackOperation ?? "");
        kw.str(fi.callbackTarget ?? "");
        kw.str(
          typeof fi.returns === "string" ? fi.returns : `borrowedBytes:${fi.returns.borrowedBytes}`,
        );
        kw.u32(fi.params.length);
        for (let j = 0; j < fi.params.length; j++) {
          const p = fi.params[j]!;
          if (typeof p === "string") kw.str(p);
          else if ("context" in p) kw.str(`ctx:${p.context}`);
          else if ("release" in p.callback) kw.str(`rel:${p.callback.release}`);
          else kw.str(`cb:${p.callback.id}:${p.callback.returns}`);
        }
      }
      const wss = m.writtenSources ?? [];
      kw.u32(wss.length);
      for (let i = 0; i < wss.length; i++) {
        const ws = wss[i]!;
        kw.str(ws.file);
        kw.str(sha256HexStr(ws.text));
        kw.u32(ws.edits.length);
        for (let j = 0; j < ws.edits.length; j++) kw.i32(ws.edits[j]!);
      }
      kw.bool(a.jsonSourceTaint.hasSourcedStore);
      if (e.publishedTypes !== null) {
        kw.u8(1);
        kw.sortedStrSet(e.publishedTypes.containers);
        kw.sortedStrSet(e.publishedTypes.frozenArrays);
      } else {
        kw.u8(0);
      }
      if (e.arenas !== null) {
        kw.u8(1);
        kw.bool(e.arenas.allClosed);
        kw.sortedStrSet(e.arenas.shapes);
        kw.sortedStrSet(e.arenas.classes);
      } else {
        kw.u8(0);
      }
      kw.sortedStrSet(e.shapeHost.lentShapes);
      kw.sortedStrSet(e.shapeHost.lentClasses);
      kw.sortedStrSet(a.recordViewTargets ?? undefined);
      return kw.digestHex();
    } finally {
      releaseKeyWriter(kw);
    }
  }

  private functionDigestOf(fn: IrFunction): string | null {
    const cached = this.fnDigestMemo.get(fn.name);
    if (cached !== undefined) return cached;
    let d: string | null;
    try {
      d = functionDigestCached(fn);
    } catch {
      d = null;
    }
    this.fnDigestMemo.set(fn.name, d);
    return d;
  }

  private sourceDigestOf(file: string): string {
    if (file === "") return "";
    const cached = this.sourceDigestMemo.get(file);
    if (cached !== undefined) return cached;
    const precomputed = this.emitter.targetOptions.sourceDigests?.get(file);
    if (precomputed !== undefined) {
      this.sourceDigestMemo.set(file, precomputed);
      return precomputed;
    }
    const text = this.emitter.sourceTextFor(file);
    const d = text === undefined ? "" : sha256HexStr(text);
    this.sourceDigestMemo.set(file, d);
    return d;
  }

  private factsIdentityOf(file: string): string {
    const facts = this.emitter.targetOptions.facts;
    if (facts === undefined) return "";
    const cached = this.factsIdentityMemo.get(file);
    if (cached !== undefined) return cached;
    let id = "";
    if (facts.fileIdentity !== undefined && file !== "") {
      const text = this.emitter.sourceTextFor(file);
      if (text !== undefined) id = facts.fileIdentity(file, text) ?? "";
    }
    if (id === "") id = createHash("sha256").update(facts.identity).digest("hex");
    this.factsIdentityMemo.set(file, id);
    return id;
  }

  private formatNodeOrdinals(): string {
    const stmtParts = this.stmtOrdinalParts;
    const exprParts = this.exprOrdinalParts;
    if (stmtParts.length === 0 && exprParts.length === 0) return "";
    const res =
      stmtParts.length === 0
        ? exprParts.join(",")
        : exprParts.length === 0
          ? stmtParts.join(",")
          : `${stmtParts.join(",")},${exprParts.join(",")}`;
    stmtParts.length = 0;
    exprParts.length = 0;
    return res;
  }

  /** Fuses `getStaticFunctionRefs` and `computeNodeOrdinals` into ONE walk
   * over `fn`'s nodes whenever `staticRefsCache` and `localFactsCache` miss. */
  private getStaticRefsAndOrdinals(
    fn: IrFunction,
    ownDigest: string,
  ): {
    readonly refs: StaticFunctionRefs;
    readonly nodeOrdinals: string;
  } {
    const cached = staticRefsCache.get(fn);
    if (cached !== undefined) {
      return { refs: cached, nodeOrdinals: this.computeNodeOrdinals(fn) };
    }
    const localFacts = this.emitter.localFactsCache;
    if (localFacts !== undefined) {
      const diskHit = localFacts.getStaticRefs(ownDigest);
      if (diskHit !== null) {
        if (localFacts.verify) {
          const fresh = getStaticFunctionRefs(this.emitter, fn);
          if (!staticRefsEqual(diskHit, fresh)) {
            throw new InternalCompilerError(
              `emit-local-facts staticRefs verify mismatch in ${fn.name}`,
            );
          }
        }
        if (staticRefsCache.size >= STATIC_REFS_CACHE_MAX) staticRefsCache.clear();
        staticRefsCache.set(fn, diskHit);
        return { refs: diskHit, nodeOrdinals: this.computeNodeOrdinals(fn) };
      }
    }
    scratchCallees.clear();
    scratchClasses.clear();
    scratchRecords.clear();
    scratchUnions.clear();
    scratchVirtuals.clear();
    scratchSourceFiles.clear();
    scratchAssignIds.clear();
    scratchVarRefIds.clear();
    staticScanHasJsonStringify = false;
    staticScanHasLoop = false;
    staticScanHasNew = false;
    staticScanHasEmptyArrayLit = false;
    staticScanHasLargeArrayLit = false;
    this.stmtOrdinalParts.length = 0;
    this.exprOrdinalParts.length = 0;

    if (fn.loc.file !== "") scratchSourceFiles.add(fn.loc.file);
    collectTypeRefsInto(fn.returnType, scratchClasses, scratchRecords, scratchUnions);
    for (let i = 0; i < fn.params.length; i++) {
      collectTypeRefsInto(fn.params[i]!.type, scratchClasses, scratchRecords, scratchUnions);
    }
    for (let i = 0; i < fn.locals.length; i++) {
      collectTypeRefsInto(fn.locals[i]!.type, scratchClasses, scratchRecords, scratchUnions);
    }
    if (fn.captures !== undefined) {
      for (let i = 0; i < fn.captures.length; i++) {
        collectTypeRefsInto(fn.captures[i]!.type, scratchClasses, scratchRecords, scratchUnions);
      }
    }

    if (!this.emitter.nodeIndex.forEachTypedNode(fn, this.onFusedStmt, this.onFusedExpr)) {
      let stmtOrd = 0;
      let exprOrd = 0;
      everyStmtList(fn.body, {
        stmt: (s) => {
          this.onFusedStmt(s, stmtOrd++);
          return true;
        },
        expr: (ex) => {
          this.onFusedExpr(ex, exprOrd++);
          return true;
        },
      });
    }

    const refs: StaticFunctionRefs = {
      callees: setToSortedArray(scratchCallees),
      classes: setToSortedArray(scratchClasses),
      records: setToSortedArray(scratchRecords),
      unions: setToSortedArray(scratchUnions),
      virtuals: setToSortedArray(scratchVirtuals),
      sourceFiles: setToSortedArray(scratchSourceFiles),
      assignIds: setToSortedArray(scratchAssignIds),
      varRefIds: setToSortedArray(scratchVarRefIds),
      hasJsonStringify: staticScanHasJsonStringify,
      hasLoop: staticScanHasLoop,
      hasNew: staticScanHasNew,
      hasEmptyArrayLit: staticScanHasEmptyArrayLit,
      hasLargeArrayLit: staticScanHasLargeArrayLit,
    };
    if (staticRefsCache.size >= STATIC_REFS_CACHE_MAX) staticRefsCache.clear();
    staticRefsCache.set(fn, refs);
    if (localFacts !== undefined) localFacts.setStaticRefs(ownDigest, refs);
    return { refs, nodeOrdinals: this.formatNodeOrdinals() };
  }

  private computeNodeOrdinals(fn: IrFunction): string {
    if (!this.dynamicOrdinalFns.has(fn.name)) return "";
    this.stmtOrdinalParts.length = 0;
    this.exprOrdinalParts.length = 0;
    if (!this.emitter.nodeIndex.forEachTypedNode(fn, this.onOrdinalStmt, this.onOrdinalExpr)) {
      let stmtOrd = 0;
      let exprOrd = 0;
      everyStmtList(fn.body, {
        stmt: (s) => {
          this.onOrdinalStmt(s, stmtOrd++);
          return true;
        },
        expr: (ex) => {
          this.onOrdinalExpr(ex, exprOrd++);
          return true;
        },
      });
    }
    return this.formatNodeOrdinals();
  }

  private typeHash(t: IrType): string {
    if (isPrimitiveTypeKind(t.kind)) return typeKey(t);
    const memo = this.typeHashMemo.get(t);
    if (memo !== undefined) return memo;
    const classes = new Set<string>();
    const records = new Set<string>();
    const unions = new Set<string>();
    collectTypeRefsInto(t, classes, records, unions);
    if (classes.size === 0 && records.size === 0 && unions.size === 0) {
      const k = typeKey(t);
      this.typeHashMemo.set(t, k);
      return k;
    }
    const kw = acquireKeyWriter();
    try {
      kw.str(typeKey(t));
      const cArr = sortedStrings(classes);
      kw.u32(cArr.length);
      for (let i = 0; i < cArr.length; i++) {
        const c = cArr[i]!;
        kw.str(c);
        kw.str(this.classHash(c));
      }
      const rArr = sortedStrings(records);
      kw.u32(rArr.length);
      for (let i = 0; i < rArr.length; i++) {
        const r = rArr[i]!;
        kw.str(r);
        kw.str(this.recordHash(r));
      }
      const uArr = sortedStrings(unions);
      kw.u32(uArr.length);
      for (let i = 0; i < uArr.length; i++) {
        const u = uArr[i]!;
        kw.str(u);
        kw.str(this.unionHash(u));
      }
      const h = kw.fastDigestHex();
      if (
        this.activeClasses.size === 0 &&
        this.activeRecords.size === 0 &&
        this.activeUnions.size === 0
      ) {
        this.typeHashMemo.set(t, h);
      }
      return h;
    } finally {
      releaseKeyWriter(kw);
    }
  }

  private classHash(className: string): string {
    const cached = this.classHashMemo.get(className);
    if (cached !== undefined) return cached;
    if (this.activeClasses.has(className)) return `cycle:${className}`;
    this.activeClasses.add(className);
    const e = this.emitter;
    const a = this.analyses;
    const meta = e.classMeta.get(className);
    if (meta === undefined) {
      this.activeClasses.delete(className);
      this.classHashMemo.set(className, "missing");
      return "missing";
    }
    const def = meta.def;
    const baseHash = def.base ? this.classHash(def.base) : "";
    const arrayElemHash = def.arrayElem !== undefined ? this.typeHash(def.arrayElem) : "";
    const fieldTypeHashes: string[] = new Array<string>(def.fields.length);
    for (let i = 0; i < def.fields.length; i++) {
      fieldTypeHashes[i] = this.typeHash(def.fields[i]!.type);
    }
    const kw = acquireKeyWriter();
    try {
      kw.str(className);
      kw.str(baseHash);
      kw.bool(def.runtime === true);
      kw.i32(meta.pre);
      kw.i32(meta.post);
      kw.bool(meta.compact);
      kw.bool(meta.tree);
      kw.bool(meta.idInRc);
      kw.bool(meta.threadSlot);
      kw.bool(meta.hierarchy);
      kw.bool(meta.children.length > 0);
      kw.bool(liveClassOpsEligible(meta));
      kw.bool(liveBagClassOpsEligible(meta));
      kw.bool(runtimeStreamViewAlone(e, meta));
      kw.str(def.prototypeDataHelper ?? "");
      kw.str(def.instancePrototypeHelper ?? "");
      kw.str(def.stringTagHelper ?? "");
      kw.str(def.jsName ?? "");
      kw.i32(def.jsLength ?? -1);
      kw.bool(def.ownStaticFields === true);
      kw.bool(def.tracksOwnFields === true);
      kw.str(
        def.errorNameAfter === undefined
          ? ""
          : def.errorNameAfter === null
            ? "\0null"
            : def.errorNameAfter,
      );
      kw.bool(def.errorBagOrder === true);
      kw.str(def.genericOf ?? "");
      kw.i32(def.localBaseCapture ?? -1);
      kw.str(def.baseValueGlobal ?? "");
      kw.str(def.arrayFields ?? "");
      kw.str(def.arraySpecies ?? "");
      kw.strArray(def.prototypeNames ?? EMPTY_STR_ARRAY);
      const viewAccessors = def.viewAccessors ?? [];
      kw.u32(viewAccessors.length);
      for (let i = 0; i < viewAccessors.length; i++) {
        const va = viewAccessors[i]!;
        kw.str(va.member);
        kw.str(va.helper);
      }
      const symbolFields = def.symbolFields ?? [];
      kw.u32(symbolFields.length);
      for (let i = 0; i < symbolFields.length; i++) {
        const sf = symbolFields[i]!;
        kw.str(sf.field);
        if ("globalId" in sf) {
          kw.u8(1);
          kw.str(sf.globalId);
        } else if ("wellKnown" in sf) {
          kw.u8(2);
          kw.str(sf.wellKnown);
        } else {
          kw.u8(3);
          kw.str(sf.registry);
        }
      }
      kw.str(arrayElemHash);
      kw.bool(e.tracedShapes.has(`object:${className}`));
      kw.bool(e.publishedTypes?.classGuarded(className) === true);
      kw.strArray(e.shapeHost.classSubtypes(className));
      kw.strArray(e.shapeHost.classHolders(className));
      const inlineTail = e.inlineArrays.classes.get(className);
      kw.str(inlineTail !== undefined ? JSON.stringify(inlineTail) : "");
      kw.bool(def.localCaptures !== undefined);
      kw.u32(def.fields.length);
      for (let i = 0; i < def.fields.length; i++) {
        const f = def.fields[i]!;
        kw.str(f.name);
        kw.str(fieldTypeHashes[i]!);
        const bits =
          (e.int32Slots.isField(className, f.name) ? 1 : 0) |
          (e.finalFields.isFinal(className, f.name) ? 2 : 0) |
          (a.immutableFields?.classField(className, f.name) === true ? 4 : 0) |
          (a.freshBytesFields.has(`${className}\0${f.name}`) ? 8 : 0) |
          (e.nullableFields.get(className, f.name) !== null ? 16 : 0) |
          (e.inlineUnions.classField(className, f.name) ? 32 : 0) |
          (meta.compressed[i] === true ? 64 : 0);
        kw.u8(bits);
        kw.u32(e.preassignedFieldAliasTags.get(`field:${f.name}`) ?? 0);
      }
      const rootSlots = meta.root.slots;
      kw.u32(rootSlots.length);
      for (let i = 0; i < rootSlots.length; i++) {
        const slot = rootSlots[i]!;
        kw.str(slot.method);
        kw.sortedNumSet(a.virtualBorrows.slot(meta.root.def.name, i));
        const targets = e.virtualTargets.targets(className, slot.method) ?? EMPTY_STR_ARRAY;
        kw.u32(targets.length);
        for (let t = 0; t < targets.length; t++) {
          const impl = targets[t]!;
          kw.str(impl);
          kw.bool(e.mayThrow.has(impl));
        }
      }
      const hash = kw.fastDigestHex();
      this.activeClasses.delete(className);
      this.classHashMemo.set(className, hash);
      return hash;
    } finally {
      releaseKeyWriter(kw);
    }
  }

  private recordHash(shapeId: string): string {
    const cached = this.recordHashMemo.get(shapeId);
    if (cached !== undefined) return cached;
    if (this.activeRecords.has(shapeId)) return `cycle:${shapeId}`;
    this.activeRecords.add(shapeId);
    const e = this.emitter;
    const a = this.analyses;
    const shape = e.recordsById.get(shapeId);
    if (shape === undefined) {
      this.activeRecords.delete(shapeId);
      this.recordHashMemo.set(shapeId, "missing");
      return "missing";
    }
    const indexHash = shape.indexValue !== undefined ? this.typeHash(shape.indexValue) : "";
    const fieldTypeHashes: string[] = new Array<string>(shape.fields.length);
    for (let i = 0; i < shape.fields.length; i++) {
      fieldTypeHashes[i] = this.typeHash(shape.fields[i]!.type);
    }
    const views = e.shapeHost.recordViews;
    const kw = acquireKeyWriter();
    try {
      kw.str(shapeId);
      kw.bool(shape.tuple === true);
      kw.bool(shape.freezable === true);
      kw.str(indexHash);
      kw.bool(e.tracedShapes.has(`record:${shapeId}`));
      kw.i32(e.nullableUnions.shapeNumber(shapeId));
      kw.bool(e.publishedTypes?.recordGuarded(shapeId) === true);
      kw.bool(e.prototypeOverrideShapes.has(shapeId));
      kw.bool(a.recordViewTargets?.has(shapeId) === true);
      kw.strArray(views !== undefined ? views.sources(shapeId) : EMPTY_STR_ARRAY);
      kw.bool(views?.partialTargets.has(shapeId) === true);
      kw.bool(views?.partialSources.has(shapeId) === true);
      kw.bool(views?.marked.has(shapeId) === true);
      kw.strArray(shape.declaredOrder ?? EMPTY_STR_ARRAY);
      kw.strArray(shape.accessorOrder ?? EMPTY_STR_ARRAY);
      const orderVariants = shape.orderVariants ?? [];
      kw.u32(orderVariants.length);
      for (let i = 0; i < orderVariants.length; i++) {
        kw.strArray(orderVariants[i]!);
      }
      kw.u32(shape.fields.length);
      for (let i = 0; i < shape.fields.length; i++) {
        const f = shape.fields[i]!;
        kw.str(f.name);
        kw.str(fieldTypeHashes[i]!);
        const bits =
          (f.optional === true ? 1 : 0) |
          (a.immutableFields?.recordField(shapeId, f.name) === true ? 2 : 0) |
          (e.recordFieldInline(shapeId, f.name) ? 4 : 0) |
          (views?.partialMissing(shapeId, f.name) === true ? 8 : 0);
        kw.u8(bits);
        kw.u32(e.preassignedFieldAliasTags.get(`field:${f.name}`) ?? 0);
      }
      const hash = kw.fastDigestHex();
      this.activeRecords.delete(shapeId);
      this.recordHashMemo.set(shapeId, hash);
      return hash;
    } finally {
      releaseKeyWriter(kw);
    }
  }

  private unionHash(unionId: string): string {
    const cached = this.unionHashMemo.get(unionId);
    if (cached !== undefined) return cached;
    if (this.activeUnions.has(unionId)) return `cycle:${unionId}`;
    this.activeUnions.add(unionId);
    const e = this.emitter;
    const def = e.unionsById.get(unionId);
    if (def === undefined) {
      this.activeUnions.delete(unionId);
      this.unionHashMemo.set(unionId, "missing");
      return "missing";
    }
    const armHashes: string[] = new Array<string>(def.arms.length);
    for (let i = 0; i < def.arms.length; i++) armHashes[i] = this.typeHash(def.arms[i]!);
    const single = e.nullableUnions.single(unionId);
    const kw = acquireKeyWriter();
    try {
      kw.str(unionId);
      kw.strArray(armHashes);
      kw.bool(e.tracedUnions.has(unionId));
      kw.bool(e.nullableUnions.has(unionId));
      kw.str(single !== null ? typeKey(single.arm) : "");
      kw.bool(e.boxedUnionsById.has(unionId));
      writeRecordUnionLayout(kw, e.recordUnionLayouts.get(unionId));
      const hash = kw.fastDigestHex();
      this.activeUnions.delete(unionId);
      this.unionHashMemo.set(unionId, hash);
      return hash;
    } finally {
      releaseKeyWriter(kw);
    }
  }

  private globalHash(globalId: string): string {
    const cached = this.globalHashMemo.get(globalId);
    if (cached !== undefined) return cached;
    const e = this.emitter;
    const a = this.analyses;
    const g = e.globalById.get(globalId);
    if (g === undefined) {
      this.globalHashMemo.set(globalId, "missing");
      return "missing";
    }
    const typeH = this.typeHash(g.type);
    const u64 = e.uint64Globals.get(globalId);
    const constTable = e.constantNumericTables.get(globalId);
    const int32Global = e.int32Slots.isInt32Global(globalId);
    const kw = acquireKeyWriter();
    try {
      kw.str(globalId);
      kw.str(g.name);
      kw.str(typeH);
      const flags =
        (g.mutable ? 1 : 0) |
        (g.tdz === true ? 2 : 0) |
        (e.stableGlobals.has(globalId) ? 4 : 0) |
        (e.immortalGlobals.has(globalId) ? 8 : 0) |
        (int32Global ? 16 : 0) |
        (e.int32Slots.int32Arrays.has(`\0${globalId}`) ? 32 : 0) |
        (a.multiWriterGlobals.has(globalId) ? 64 : 0) |
        (a.jsonSourceTaint.global.has(globalId) ? 128 : 0);
      kw.u8(flags);
      kw.str(g.initFlag ?? "");
      kw.str(u64 === undefined ? "none" : u64 === null ? "dyn" : u64.toString());
      kw.i32(constTable !== undefined ? constTable.values.length : -1);
      kw.u32(e.preassignedFieldAliasTags.get(`global:${globalId}`) ?? 0);
      const hash = kw.fastDigestHex();
      this.globalHashMemo.set(globalId, hash);
      return hash;
    } finally {
      releaseKeyWriter(kw);
    }
  }

  private calleeHash(calleeName: string): string {
    const cached = this.calleeHashMemo.get(calleeName);
    if (cached !== undefined) return cached;
    const e = this.emitter;
    const a = this.analyses;
    const fn = e.fnByName.get(calleeName);
    if (fn === undefined) {
      this.calleeHashMemo.set(calleeName, "external");
      return "external";
    }
    const paramTypeHashes: string[] = new Array<string>(fn.params.length);
    for (let i = 0; i < fn.params.length; i++) {
      paramTypeHashes[i] = this.typeHash(fn.params[i]!.type);
    }
    const retHash = this.typeHash(fn.returnType);
    const captureHashes: string[] =
      fn.captures !== undefined ? new Array<string>(fn.captures.length) : [];
    if (fn.captures !== undefined) {
      for (let i = 0; i < fn.captures.length; i++) {
        captureHashes[i] = this.typeHash(fn.captures[i]!.type);
      }
    }
    const calleeInt32Ret = e.int32Slots.returnRange(calleeName);
    const kw = acquireKeyWriter();
    try {
      kw.str(calleeName);
      kw.u32(fn.params.length);
      for (let i = 0; i < fn.params.length; i++) {
        const p = fn.params[i]!;
        kw.str(paramTypeHashes[i]!);
        kw.str(p.byRef ?? "");
        kw.i32(p.constLength ?? -1);
      }
      kw.str(retHash);
      kw.strArray(captureHashes);
      kw.str(fn.tier ?? "");
      const bits1 =
        (fn.async === true ? 1 : 0) |
        (fn.generator !== undefined ? 2 : 0) |
        (fn.jsEntry !== undefined ? 4 : 0) |
        (e.mayThrow.has(calleeName) ? 8 : 0) |
        (e.unwindAbi.has(calleeName) ? 16 : 0) |
        (e.borrowedReturns.has(calleeName) ? 32 : 0) |
        (e.bytesHeaderMutators.has(calleeName) ? 64 : 0) |
        (e.referenceEffects.functions.has(calleeName) ? 128 : 0);
      kw.u8(bits1);
      const bits2 =
        (this.allLoopInlineTargets.has(calleeName) ? 1 : 0) |
        (e.inlineHintClosures.has(calleeName) ? 2 : 0) |
        (e.integerClones.members.has(calleeName) ? 4 : 0) |
        (e.fnByName.has(resultEntryName(calleeName)) ? 8 : 0) |
        (e.checkFreeFunctions.has(calleeName) ? 16 : 0) |
        (e.exportedFunctions.has(calleeName) ? 32 : 0) |
        (e.columnLoans.has(calleeName) ? 64 : 0) |
        (e.exportIntoFunctions.has(calleeName) ? 128 : 0);
      kw.u8(bits2);
      kw.bool(a.jsonSourceTaint.returns.has(calleeName));
      writeInt32Abi(kw, e.int32Abis.get(calleeName));
      if (calleeInt32Ret !== undefined && calleeInt32Ret !== null) {
        kw.u8(1);
        kw.i32(calleeInt32Ret.min);
        kw.i32(calleeInt32Ret.max);
      } else {
        kw.u8(0);
      }
      kw.sortedNumSet(e.callLifetimes.borrowed.get(calleeName));
      kw.sortedNumSet(e.callLifetimes.parameters.get(calleeName));
      kw.sortedStrSet(this.allLoopInlineBodyCalls.get(calleeName));
      kw.sortedNumSet(e.lendingStrings.get(calleeName));
      kw.sortedNumSet(e.valueCaptures.slots(calleeName));
      kw.sortedStrSet(e.lazyCaptures.stableCaptures(calleeName));
      kw.sortedStrMap(e.constantCallbacks.get(calleeName));
      writeRecordUnionLayout(kw, e.recordUnionProducers.get(calleeName));
      const hash = kw.fastDigestHex();
      this.calleeHashMemo.set(calleeName, hash);
      return hash;
    } finally {
      releaseKeyWriter(kw);
    }
  }

  /** Computes the conservative 3-layer emit key for `fn`, or null when `fn`
   * should not be cached and must emit fresh. */
  keyFor(fn: IrFunction): string | null {
    const e = this.emitter;
    // Conservative bail-outs for rare specialized lowering modes.
    if (e.integerClones.members.has(fn.name)) return null;
    if (e.arenas !== null && (e.arenas.shapes.size > 0 || e.arenas.classes.size > 0)) return null;
    const ownDigest = this.functionDigestOf(fn);
    if (ownDigest === null) return null;

    const a = this.analyses;
    const { refs, nodeOrdinals } = this.getStaticRefsAndOrdinals(fn, ownDigest);

    // Resolve dynamic varRef/assign globals & function-value callees into scratch arrays.
    const extraCallees = this.dynCalleesScratch;
    const globalsList = this.dynGlobalsScratch;
    const globalsSet = this.dynGlobalsSet;
    extraCallees.length = 0;
    globalsList.length = 0;
    globalsSet.clear();
    const assignIds = refs.assignIds;
    for (let i = 0; i < assignIds.length; i++) {
      const id = assignIds[i]!;
      if (e.globalById.has(id)) {
        globalsSet.add(id);
        globalsList.push(id);
      }
    }
    const varRefIds = refs.varRefIds;
    for (let i = 0; i < varRefIds.length; i++) {
      const id = varRefIds[i]!;
      if (e.globalById.has(id)) {
        if (!globalsSet.has(id)) {
          globalsSet.add(id);
          globalsList.push(id);
        }
      } else if (e.fnByName.has(id)) {
        if (!sortedContains(refs.callees, id)) extraCallees.push(id);
      }
    }
    globalsSet.clear();
    if (globalsList.length > 1) globalsList.sort();
    let allCallees: readonly string[];
    if (extraCallees.length === 0) {
      allCallees = refs.callees;
    } else {
      const merged: string[] = [...refs.callees, ...extraCallees];
      merged.sort();
      allCallees = merged;
    }

    // Precompute sub-hashes before acquiring outer KeyWriter (or acquire after).
    const specInlinable = refs.hasLoop ? e.speculationContext().inlinable : undefined;
    const calleeHashes: string[] = new Array<string>(allCallees.length);
    const calleeInlineDigests: string[] | null =
      specInlinable !== undefined ? new Array<string>(allCallees.length) : null;
    for (let i = 0; i < allCallees.length; i++) {
      const c = allCallees[i]!;
      calleeHashes[i] = this.calleeHash(c);
      if (calleeInlineDigests !== null) {
        const calleeFn = e.fnByName.get(c);
        calleeInlineDigests[i] =
          calleeFn !== undefined && specInlinable!(c) !== undefined
            ? (this.functionDigestOf(calleeFn) ?? "")
            : "";
      }
    }
    const classHashes: string[] = new Array<string>(refs.classes.length);
    for (let i = 0; i < refs.classes.length; i++) classHashes[i] = this.classHash(refs.classes[i]!);
    const recordHashes: string[] = new Array<string>(refs.records.length);
    for (let i = 0; i < refs.records.length; i++)
      recordHashes[i] = this.recordHash(refs.records[i]!);
    const unionHashes: string[] = new Array<string>(refs.unions.length);
    for (let i = 0; i < refs.unions.length; i++) unionHashes[i] = this.unionHash(refs.unions[i]!);
    const globalHashes: string[] = new Array<string>(globalsList.length);
    for (let i = 0; i < globalsList.length; i++) globalHashes[i] = this.globalHash(globalsList[i]!);

    const virtualTargetsHashes: (readonly string[])[] = new Array<readonly string[]>(
      refs.virtuals.length,
    );
    for (let i = 0; i < refs.virtuals.length; i++) {
      const v = refs.virtuals[i]!;
      const sep = v.indexOf("\0");
      const cls = v.slice(0, sep);
      const method = v.slice(sep + 1);
      const targets = e.virtualTargets.targets(cls, method) ?? EMPTY_STR_ARRAY;
      if (targets.length === 0) {
        virtualTargetsHashes[i] = EMPTY_STR_ARRAY;
      } else {
        const th: string[] = new Array<string>(targets.length);
        for (let j = 0; j < targets.length; j++) th[j] = this.calleeHash(targets[j]!);
        virtualTargetsHashes[i] = th;
      }
    }

    const kw = acquireKeyWriter();
    try {
      // Layer 1 & 2
      kw.str(this.globalBasisHash);
      kw.str(ownDigest);
      const origin =
        e.targetOptions.sourceOrigins === true || e.targetOptions.artifactOrigins !== undefined
          ? (e.sourceOriginOf(fn) ?? "")
          : "";
      kw.str(origin);
      kw.str(e.stackTraces ? (e.frameNameOf(fn) ?? "") : "");
      kw.u8(e.frameCaptureFlags(fn.name));
      kw.str(this.factsIdentityOf(fn.loc.file));
      if (this.needsSourceLineTables) {
        kw.u32(refs.sourceFiles.length);
        for (let i = 0; i < refs.sourceFiles.length; i++) {
          const file = refs.sourceFiles[i]!;
          kw.str(file);
          kw.str(this.sourceDigestOf(file));
        }
      } else {
        kw.u32(0);
      }
      kw.str(nodeOrdinals);

      // Layer 3: own analysis facts
      const ownBits1 =
        (e.mayThrow.has(fn.name) ? 1 : 0) |
        (e.unwindAbi.has(fn.name) ? 2 : 0) |
        (e.stackChecks?.has(fn.name) === true ? 4 : 0) |
        (e.workerEntryPolls?.has(fn.name) === true ? 8 : 0) |
        (e.unframedFunctions.has(fn.name) ? 16 : 0) |
        (e.checkFreeFunctions.has(fn.name) ? 32 : 0) |
        (e.bytesHeaderMutators.has(fn.name) ? 64 : 0) |
        (e.borrowedReturns.has(fn.name) ? 128 : 0);
      kw.u8(ownBits1);
      const ownBits2 =
        (e.inlineHintClosures.has(fn.name) ? 1 : 0) |
        (e.constructorFunctions.has(fn.name) ? 2 : 0) |
        (e.referenceEffects.functions.has(fn.name) ? 4 : 0) |
        (this.allLoopInlineTargets.has(fn.name) ? 8 : 0) |
        (refs.hasJsonStringify && a.jsonSourceTaint.forced.has(fn.name) ? 16 : 0);
      kw.u8(ownBits2);

      writeInt32Abi(kw, e.int32Abis.get(fn.name));
      const ownInt32Ret = e.int32Slots.returnRange(fn.name);
      if (ownInt32Ret !== null) {
        kw.u8(1);
        kw.i32(ownInt32Ret.min);
        kw.i32(ownInt32Ret.max);
      } else {
        kw.u8(0);
      }
      const paramEntries = e.int32Slots.paramEntries(fn.name);
      if (paramEntries !== undefined && paramEntries.size > 0) {
        const pKeys: string[] = [];
        for (const k of paramEntries.keys()) pKeys.push(k);
        if (pKeys.length > 1) pKeys.sort();
        kw.u32(pKeys.length);
        for (let i = 0; i < pKeys.length; i++) {
          const k = pKeys[i]!;
          const r = e.int32Slots.paramRange(fn.name, k);
          kw.str(k);
          kw.i32(r !== null ? r.min : 0);
          kw.i32(r !== null ? r.max : 0);
        }
      } else {
        kw.u32(0);
      }
      kw.strArray(this.int32ArraysByFn.get(fn.name) ?? EMPTY_STR_ARRAY);
      kw.strArray(this.checkedInt32ArraysByFn.get(fn.name) ?? EMPTY_STR_ARRAY);

      kw.sortedNumSet(e.callLifetimes.borrowed.get(fn.name));
      kw.sortedStrSet(e.callLifetimes.bindings.get(fn.name));
      kw.sortedNumSet(e.callLifetimes.parameters.get(fn.name));
      kw.sortedStrSet(e.callLifetimes.projectedLocals.get(fn.name));
      kw.sortedStrSet(e.callLifetimes.locals.get(fn.name));
      kw.sortedStrSet(e.callLifetimes.generatorParameters.get(fn.name));
      const copiedLocals = e.callLifetimes.copiedLocals.get(fn.name);
      if (copiedLocals !== undefined && copiedLocals.size > 0) {
        const cKeys: string[] = [];
        for (const k of copiedLocals.keys()) cKeys.push(k);
        if (cKeys.length > 1) cKeys.sort();
        kw.u32(cKeys.length);
        for (let i = 0; i < cKeys.length; i++) {
          const k = cKeys[i]!;
          kw.str(k);
          kw.strArray(copiedLocals.get(k)!);
        }
      } else {
        kw.u32(0);
      }
      kw.sortedStrSet(e.walkBorrowsByFunction.get(fn.name));
      kw.sortedStrSet(e.reboundByFunction.get(fn.name));
      const initBindings = e.initializerBindings.get(fn.name);
      if (initBindings !== undefined && initBindings.length > 0) {
        kw.u32(initBindings.length);
        for (let i = 0; i < initBindings.length; i++) {
          const g = initBindings[i]!;
          kw.str(g.id);
          kw.str(g.name);
          kw.str(typeKey(g.type));
          kw.bool(g.mutable);
          kw.bool(g.tdz === true);
          kw.str(g.initFlag ?? "");
        }
      } else {
        kw.u32(0);
      }
      kw.sortedStrMap(e.constantCallbacks.get(fn.name));
      kw.sortedStrSet(a.treeBorrows?.get(fn.name));
      kw.sortedStrSet(refs.hasNew ? e.frameEscapes?.locals(fn) : undefined);
      kw.sortedNumSet(e.valueCaptures.slots(fn.name));
      kw.sortedStrSet(e.valueCaptures.plain(fn));
      kw.sortedStrSet(e.lazyCaptures.stableCaptures(fn.name));
      kw.sortedStrSet(e.lazyCaptures.parameters(fn));
      kw.sortedNumSet(e.lendingStrings.get(fn.name));
      kw.sortedStrSet(this.allLoopInlineBodyCalls.get(fn.name));
      if (refs.hasJsonStringify) {
        kw.sortedStrSet(a.jsonSourceTaint.local.get(fn.name));
        kw.sortedNumSet(a.jsonSourceTaint.params.get(fn.name));
      } else {
        kw.u32(0);
        kw.u32(0);
      }

      // Referenced callees, types, globals, virtuals
      kw.u32(allCallees.length);
      for (let i = 0; i < allCallees.length; i++) {
        kw.str(allCallees[i]!);
        kw.str(calleeHashes[i]!);
        if (calleeInlineDigests !== null) kw.str(calleeInlineDigests[i]!);
      }
      kw.u32(refs.classes.length);
      for (let i = 0; i < refs.classes.length; i++) {
        kw.str(refs.classes[i]!);
        kw.str(classHashes[i]!);
      }
      kw.u32(refs.records.length);
      for (let i = 0; i < refs.records.length; i++) {
        kw.str(refs.records[i]!);
        kw.str(recordHashes[i]!);
      }
      kw.u32(refs.unions.length);
      for (let i = 0; i < refs.unions.length; i++) {
        kw.str(refs.unions[i]!);
        kw.str(unionHashes[i]!);
      }
      kw.u32(globalsList.length);
      for (let i = 0; i < globalsList.length; i++) {
        kw.str(globalsList[i]!);
        kw.str(globalHashes[i]!);
      }
      kw.u32(refs.virtuals.length);
      for (let i = 0; i < refs.virtuals.length; i++) {
        kw.str(refs.virtuals[i]!);
        kw.strArray(virtualTargetsHashes[i]!);
      }

      return kw.digestHex();
    } finally {
      releaseKeyWriter(kw);
    }
  }
}

function assertVerifyParity(
  label: string,
  cachedDef: string,
  cachedChunk: Uint8Array,
  freshDef: string,
  freshChunk: Uint8Array,
): void {
  if (cachedDef !== freshDef) {
    let at = 0;
    while (
      at < cachedDef.length &&
      at < freshDef.length &&
      cachedDef.charCodeAt(at) === freshDef.charCodeAt(at)
    )
      at++;
    const lineStart = freshDef.lastIndexOf("\n", at) + 1;
    throw new InternalCompilerError(
      `emit-cache verify mismatch in ${label} (LLVM def differs at offset ${at}): ` +
        `cached=${JSON.stringify(cachedDef.slice(lineStart, lineStart + 160))} ` +
        `fresh=${JSON.stringify(freshDef.slice(lineStart, lineStart + 160))}`,
    );
  }
  if (cachedChunk.length !== freshChunk.length) {
    throw new InternalCompilerError(
      `emit-cache verify mismatch in ${label} (ChunkResult length ${cachedChunk.length} != ${freshChunk.length})`,
    );
  }
  for (let i = 0; i < cachedChunk.length; i++) {
    if (cachedChunk[i] !== freshChunk[i]) {
      throw new InternalCompilerError(
        `emit-cache verify mismatch in ${label} (ChunkResult byte ${i} differs: ${cachedChunk[i]} != ${freshChunk[i]})`,
      );
    }
  }
}

/** Emits a single function into a self-contained `(defText, chunkBytes)` pair
 * using `emitter`'s chunk-capture mode. Always records owned-entry refs and
 * inline release bursts so cached hits skip post-emit 100 MB text scans. */
function captureSingleFunction(
  emitter: LlEmitter,
  fn: IrFunction,
  baseLocations: LlEmitter["locations"],
  trackParking: boolean,
): { readonly defText: string; readonly chunkBytes: Uint8Array } {
  emitter.beginChunkCapture(baseLocations);
  const defText = emitter.emitFunction(fn);
  if (emitter.journal!.overclosed)
    throw new Error(`llvm emitter bug: journal definition closed twice in ${fn.name}`);
  if (emitter.journal!.unclosed.length > 0)
    throw new Error(
      `llvm emitter bug: unclosed journal definitions after ${fn.name}: ${emitter.journal!.unclosed.join(", ")}`,
    );
  if (trackParking) emitter.recordFunctionParkingScan(fn.name, defText);
  emitter.recordFunctionOwnedRefs(defText);
  emitter.recordFunctionReleaseBurst(fn.name, defText);
  const chunkBytes = encodeChunkResult(emitter.chunkResult());
  return { defText, chunkBytes };
}

/** Composes `entries` (each a self-contained per-function chunk in exact run
 * order) into one combined `CachedRunEntry` without re-emitting LLVM IR. */
function composeRunEntry(
  emitter: LlEmitter,
  combinedKeyHex: string,
  fnNames: readonly string[],
  entries: readonly CachedFnEntry[],
  baseLocations: LlEmitter["locations"],
): CachedRunEntry {
  emitter.beginChunkCapture(baseLocations);
  const defs: string[] = new Array<string>(entries.length);
  let anyRenamed = false;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const rename = emitter.mergeChunkBytes(entry.chunkBytes);
    if (rename !== null) {
      anyRenamed = true;
      defs[i] = rename(entry.defText);
    } else {
      defs[i] = entry.defText;
    }
  }
  const chunkBytes = encodeChunkResult(emitter.chunkResult());
  return anyRenamed
    ? { combinedKeyHex, defs, chunkBytes }
    : { combinedKeyHex, defs, fnNames, chunkBytes };
}

interface MegaRunPiece {
  readonly defs: readonly string[];
  readonly chunkBytes: Uint8Array;
}

/** Composes multiple contiguous file-runs and single-function chunks in exact
 * module order into one mega-run `CachedRunEntry` so warm builds replay in
 * ~5-10× fewer `mergeChunk` calls without duplicate helper/decl/literal replay. */
function composeMegaRunEntry(
  emitter: LlEmitter,
  combinedKeyHex: string,
  slotKeyHex: string,
  pieces: readonly MegaRunPiece[],
  functions: readonly IrFunction[],
  startFn: number,
  totalDefs: number,
  baseLocations: LlEmitter["locations"],
): CachedRunEntry {
  emitter.beginChunkCapture(baseLocations);
  const defs: string[] = new Array<string>(totalDefs);
  let cursor = 0;
  let hasNul = false;
  let hasDoubleNl = false;
  let hasAsyncOrGen = false;
  for (let i = 0; i < totalDefs; i++) {
    const fn = functions[startFn + i]!;
    if (fn.async === true || fn.generator !== undefined) {
      hasAsyncOrGen = true;
      break;
    }
  }
  for (let p = 0; p < pieces.length; p++) {
    const piece = pieces[p]!;
    const rename = emitter.mergeChunkBytes(piece.chunkBytes);
    for (let j = 0; j < piece.defs.length; j++) {
      const raw = piece.defs[j]!;
      const def = rename !== null ? rename(raw) : raw;
      if (!hasNul && def.includes("\x00")) hasNul = true;
      if (!hasDoubleNl && def.includes("\n\n")) hasDoubleNl = true;
      defs[cursor++] = def;
    }
  }
  const chunkRes = emitter.chunkResult();
  const chunkBytes = encodeChunkResult(chunkRes);
  if (!hasNul && !hasDoubleNl && !hasAsyncOrGen) {
    const siteFns =
      chunkRes.fnHasSite !== undefined && chunkRes.fnHasSite.length > 0
        ? new Set<string>(chunkRes.fnHasSite)
        : null;
    const sourceFile = emitter.mod.sourceFile;
    const isIsolated = (idx: number): boolean => {
      const fn = functions[idx]!;
      if (fn.name.startsWith("%init.") && fn.loc.file === sourceFile) return true;
      if (siteFns !== null && siteFns.has(fn.name)) return true;
      return false;
    };
    const spanCounts: number[] = [];
    const spanStrings: string[] = [];
    let i = 0;
    while (i < totalDefs) {
      const fnIdx = startFn + i;
      if (isIsolated(fnIdx)) {
        spanCounts.push(1);
        spanStrings.push(defs[i]!);
        i++;
        continue;
      }
      const file = functions[fnIdx]!.loc.file;
      let j = i + 1;
      while (
        j < totalDefs &&
        !isIsolated(startFn + j) &&
        functions[startFn + j]!.loc.file === file
      ) {
        j++;
      }
      const count = j - i;
      spanCounts.push(count);
      spanStrings.push(count === 1 ? defs[i]! : defs.slice(i, j).join("\n\n"));
      i = j;
    }
    if (spanCounts.length < totalDefs) {
      return {
        combinedKeyHex,
        slotKeyHex,
        defs: EMPTY_STR_ARRAY,
        joinedDefs: spanStrings.length === 1 ? spanStrings[0]! : spanStrings.join(MEGA_RUN_SEP),
        defCount: totalDefs,
        spanCounts,
        chunkBytes,
      };
    }
  }
  if (!hasNul) {
    return {
      combinedKeyHex,
      slotKeyHex,
      defs: EMPTY_STR_ARRAY,
      joinedDefs: defs.join(MEGA_RUN_SEP),
      defCount: totalDefs,
      chunkBytes,
    };
  }
  return { combinedKeyHex, slotKeyHex, defs, chunkBytes };
}

function encodeWorkerMissPacket(
  indices: readonly number[],
  defs: readonly string[],
  chunks: readonly Uint8Array[],
): Uint8Array {
  const w = new IrWriter();
  w.maxInternLength = 0;
  w.length(indices.length);
  for (let i = 0; i < indices.length; i++) {
    w.num(indices[i]!);
    w.str(defs[i]!);
    w.blob(chunks[i]!);
  }
  return w.finish();
}

function decodeWorkerMissPacket(bytes: Uint8Array): readonly {
  readonly fnIndex: number;
  readonly defText: string;
  readonly chunkBytes: Uint8Array;
}[] {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const r = new IrReader(buf);
  const count = r.length();
  const out: {
    readonly fnIndex: number;
    readonly defText: string;
    readonly chunkBytes: Uint8Array;
  }[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const fnIndex = r.num();
    const defText = r.str();
    const chunkBytes = r.blob();
    out[i] = { fnIndex, defText, chunkBytes };
  }
  return out;
}

interface EmitCacheMissCtx {
  readonly shared: SharedEmitContext;
  readonly missIndices: readonly number[];
  readonly starts: readonly number[];
  readonly trackParking: boolean;
}

function emitCacheMissWorkerTask(range: number, ctx: EmitCacheMissCtx): Uint8Array {
  const worker = LlEmitter.forkForWorker(ctx.shared);
  try {
    const baseLocations = worker.locations;
    const functions = ctx.shared.mod.functions;
    const start = ctx.starts[range]!;
    const end = ctx.starts[range + 1]!;
    const slice: number[] = new Array(end - start);
    const defs: string[] = new Array(end - start);
    const chunks: Uint8Array[] = new Array(end - start);
    for (let i = start; i < end; i++) {
      const fnIdx = ctx.missIndices[i]!;
      slice[i - start] = fnIdx;
      const captured = captureSingleFunction(
        worker,
        functions[fnIdx]!,
        baseLocations,
        ctx.trackParking,
      );
      defs[i - start] = captured.defText;
      chunks[i - start] = captured.chunkBytes;
      relieveHeapPressure();
    }
    return encodeWorkerMissPacket(slice, defs, chunks);
  } finally {
    worker.dispose();
  }
}

/** Emits a large batch of missed function indices on persistent worker threads
 * (in-memory packets, zero temp-dir disk I/O). Returns a map from
 * `mod.functions` index to captured `(defText, chunkBytes)`. */
function emitMissedFunctionsOnWorkers(
  emitter: LlEmitter,
  missIndices: readonly number[],
  workers: number,
  baseLocations: LlEmitter["locations"],
  trackParking: boolean,
): Map<number, { readonly defText: string; readonly chunkBytes: Uint8Array }> | null {
  if (!parallelWorkersAvailable() || workers < 2 || missIndices.length === 0) return null;
  const functions = emitter.mod.functions;
  const count = Math.min(workers, missIndices.length);
  const costs = missIndices.map((idx) => (emitter.nodeIndex.nodeCount(functions[idx]!) ?? 0) + 22);
  let totalCost = 0;
  for (let i = 0; i < costs.length; i++) totalCost += costs[i]!;
  const starts: number[] = [0];
  let sum = 0;
  for (let i = 0; i < missIndices.length - 1 && starts.length < count; i++) {
    sum += costs[i]!;
    if (sum >= (totalCost * starts.length) / count) starts.push(i + 1);
  }
  starts.push(missIndices.length);
  const rangeCount = starts.length - 1;
  const shared = emitter.prewarmForWorkers();
  const ctx: EmitCacheMissCtx = { shared, missIndices, starts, trackParking };
  const ran = runWorkerBytes(rangeCount, workers, ctx, emitCacheMissWorkerTask);
  if (ran === null) return null;
  const results = new Map<number, { readonly defText: string; readonly chunkBytes: Uint8Array }>();
  for (let range = 0; range < rangeCount; range++) {
    let ok = false;
    if (ran.status[range] === 0) {
      try {
        const packet = decodeWorkerMissPacket(ran.buffers[range]!);
        for (let i = 0; i < packet.length; i++) {
          const item = packet[i]!;
          results.set(item.fnIndex, { defText: item.defText, chunkBytes: item.chunkBytes });
        }
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      const start = starts[range]!;
      const end = starts[range + 1]!;
      for (let i = start; i < end; i++) {
        const idx = missIndices[i]!;
        results.set(
          idx,
          captureSingleFunction(emitter, functions[idx]!, baseLocations, trackParking),
        );
      }
    }
  }
  return results;
}

export interface EmitCacheStats {
  readonly total: number;
  readonly runHits: number;
  readonly fnHits: number;
  readonly misses: number;
  readonly uncacheable: number;
  readonly keyMs: number;
  readonly readMs: number;
  readonly emitMs: number;
  readonly mergeMs: number;
  readonly writeMs: number;
}

/** Emits all functions of `emitter.mod` through the per-file / per-function
 * LLVM emit cache when `options.emitCacheDir` is set and eligible. Returns
 * `null` when emit caching is disabled or ineligible for this build. */
export function emitFunctionsWithCache(
  emitter: LlEmitter,
  workerMinFns: number,
  onStats?: (stats: EmitCacheStats) => void,
): TextPart[] | null {
  if (!emitCacheEligible(emitter)) return null;
  const cacheDir = emitter.targetOptions.emitCacheDir!;
  const functions = emitter.mod.functions;
  const verify = process.env["SCRIPTC_EMIT_VERIFY"] === "1";
  const trackParking = !emitter.wasi && functions.some((fn) => fn.async === true);
  if (trackParking) emitter.prewarmMangledFunctions();
  emitter.prewarmSourceLocations();

  const tKey0 = performance.now();
  const keyBuilder = new EmitKeyBuilder(emitter, trackParking);
  const fnKeys: (string | null)[] = new Array<string | null>(functions.length);
  for (let i = 0; i < functions.length; i++) {
    fnKeys[i] = keyBuilder.keyFor(functions[i]!);
  }
  emitter.emitCacheFnKeys = fnKeys;
  const keyMs = performance.now() - tKey0;

  // Partition `mod.functions` into maximal contiguous runs sharing one source
  // file and cacheability so every `mergeChunk` replays in exact `mod.functions` order.
  const runs: ContiguousRun[] = [];
  for (let i = 0; i < functions.length;) {
    const key = fnKeys[i];
    const fileKey = functions[i]!.loc.file;
    if (key === null || key === undefined) {
      runs.push({ fileKey, start: i, end: i + 1, cacheable: false, combinedKeyHex: "" });
      i++;
      continue;
    }
    let end = i + 1;
    while (
      end < functions.length &&
      end - i < FILE_RUN_MAX &&
      fnKeys[end] !== null &&
      functions[end]!.loc.file === fileKey
    ) {
      end++;
    }
    let combinedKeyHex = "";
    if (end - i >= 2) {
      const kw = acquireKeyWriter();
      try {
        for (let k = i; k < end; k++) {
          kw.str(functions[k]!.name);
          kw.str(fnKeys[k]!);
        }
        combinedKeyHex = kw.digestHex();
      } finally {
        releaseKeyWriter(kw);
      }
    }
    runs.push({ fileKey, start: i, end, cacheable: true, combinedKeyHex });
    i = end;
  }

  // Coalesce consecutive cacheable runs (of any length, not just length-1) into
  // module-order mega-runs of up to `MEGA_RUN_MAX` functions so warm builds
  // replay in ~5-10× fewer `mergeChunk` calls and file opens.
  const superRuns: SuperRunGroup[] = [];
  const superRunByStartRun = new Map<number, SuperRunGroup>();
  const runCoveredBySuperHit = new Uint8Array(runs.length);
  const superRunHits = new Map<number, CachedRunEntry>();

  for (let r = 0; r < runs.length;) {
    const run = runs[r]!;
    let fnTotal = run.end - run.start;
    if (!run.cacheable || fnTotal >= MEGA_RUN_MAX) {
      r++;
      continue;
    }
    let endR = r + 1;
    let lastFileKey = run.fileKey;
    while (
      endR < runs.length &&
      runs[endR]!.cacheable &&
      fnTotal + (runs[endR]!.end - runs[endR]!.start) <= MEGA_RUN_MAX
    ) {
      const nextRun = runs[endR]!;
      const nextLen = nextRun.end - nextRun.start;
      // Align super-run boundaries on file boundaries once a multi-run group
      // already holds >= FILE_RUN_MAX functions and the next run begins a new
      // multi-function file, so a 1-file edit busts only that file's super-run.
      if (
        nextRun.fileKey !== lastFileKey &&
        endR - r >= 2 &&
        fnTotal >= FILE_RUN_MAX &&
        nextLen >= 2
      ) {
        break;
      }
      fnTotal += nextLen;
      lastFileKey = nextRun.fileKey;
      endR++;
    }
    if (endR - r >= 2) {
      const startFn = runs[r]!.start;
      const endFn = runs[endR - 1]!.end;
      const kw = acquireKeyWriter();
      let combinedKeyHex: string;
      try {
        kw.str("mega-v1");
        for (let k = startFn; k < endFn; k++) {
          kw.str(functions[k]!.name);
          kw.str(fnKeys[k]!);
        }
        combinedKeyHex = kw.digestHex();
      } finally {
        releaseKeyWriter(kw);
      }
      const group: SuperRunGroup = {
        startRun: r,
        endRun: endR,
        startFn,
        endFn,
        combinedKeyHex,
        slotKeyHex: sha256HexStr(
          `${emitter.mod.sourceFile}\0${emitter.targetTriple}\0${runs[r]!.fileKey}\0${functions[startFn]!.name}`,
        ),
      };
      superRuns.push(group);
      superRunByStartRun.set(r, group);
    }
    r = endR;
  }

  // Read super-runs first, then load each remaining referenced file's TOC at most once.
  const tRead0 = performance.now();
  let runHitFnCount = 0;
  for (let s = 0; s < superRuns.length; s++) {
    const group = superRuns[s]!;
    const hit = readSuperRun(
      cacheDir,
      group.slotKeyHex,
      group.combinedKeyHex,
      group.endFn - group.startFn,
    );
    if (hit !== null) {
      superRunHits.set(group.startRun, hit);
      runHitFnCount += group.endFn - group.startFn;
      for (let r = group.startRun; r < group.endRun; r++) runCoveredBySuperHit[r] = 1;
    }
  }

  const loadedFiles = new Map<string, CachedFileData>();
  const dirtyFiles = new Set<string>();
  for (let r = 0; r < runs.length; r++) {
    if (runCoveredBySuperHit[r] === 1) continue;
    const run = runs[r]!;
    if (!run.cacheable || loadedFiles.has(run.fileKey)) continue;
    const loaded = readCachedFile(cacheDir, run.fileKey);
    loadedFiles.set(run.fileKey, loaded ?? emptyCachedFileData());
  }
  const readMs = performance.now() - tRead0;

  // Classify every remaining run and function as run-hit, fn-hit, or miss.
  const runHits = new Map<number, CachedRunEntry>();
  const fnHits = new Map<number, CachedFnEntry>();
  const missIndices: number[] = [];
  let fnHitCount = 0;
  let uncacheableCount = 0;

  for (let r = 0; r < runs.length; r++) {
    if (runCoveredBySuperHit[r] === 1) continue;
    const run = runs[r]!;
    if (!run.cacheable) {
      uncacheableCount += run.end - run.start;
      for (let i = run.start; i < run.end; i++) missIndices.push(i);
      continue;
    }
    const fileData = loadedFiles.get(run.fileKey)!;
    if (run.end - run.start >= 2) {
      const hitRun = getRunFromFile(fileData, run.combinedKeyHex, run.end - run.start);
      if (hitRun !== undefined) {
        runHits.set(r, hitRun);
        runHitFnCount += run.end - run.start;
        continue;
      }
    }
    for (let i = run.start; i < run.end; i++) {
      const fn = functions[i]!;
      const cached = getFnFromFile(fileData, fn.name, fnKeys[i]!);
      if (cached !== undefined) {
        fnHits.set(i, cached);
        fnHitCount++;
      } else {
        missIndices.push(i);
      }
    }
  }

  // Emit missed functions (and verify hits when `SCRIPTC_EMIT_VERIFY=1`)
  // BEFORE merging anything into `emitter`.
  const tEmit0 = performance.now();
  const baseLocations = emitter.locations;
  const freshCaptured = new Map<
    number,
    { readonly defText: string; readonly chunkBytes: Uint8Array }
  >();

  if (missIndices.length > 0) {
    const workers = emitter.targetOptions.functionWorkers ?? 1;
    const workerResults =
      !verify && missIndices.length >= workerMinFns && workers >= 2 && parallelWorkersAvailable()
        ? emitMissedFunctionsOnWorkers(emitter, missIndices, workers, baseLocations, trackParking)
        : null;
    if (workerResults !== null) {
      for (const [idx, res] of workerResults) freshCaptured.set(idx, res);
    } else {
      for (let m = 0; m < missIndices.length; m++) {
        const idx = missIndices[m]!;
        freshCaptured.set(
          idx,
          captureSingleFunction(emitter, functions[idx]!, baseLocations, trackParking),
        );
        relieveHeapPressure();
      }
    }
  }

  // Update per-file cache entries & compose combined run chunks for dirty runs.
  for (let r = 0; r < runs.length; r++) {
    if (runCoveredBySuperHit[r] === 1) continue;
    const run = runs[r]!;
    if (!run.cacheable || runHits.has(r)) continue;
    const fileData = loadedFiles.get(run.fileKey)!;
    const runEntries: CachedFnEntry[] = [];
    const runFnNames: string[] = [];
    for (let i = run.start; i < run.end; i++) {
      const fn = functions[i]!;
      runFnNames.push(fn.name);
      const hit = fnHits.get(i);
      if (hit !== undefined) {
        runEntries.push(hit);
        continue;
      }
      const fresh = freshCaptured.get(i)!;
      const entry: CachedFnEntry = {
        keyHex: fnKeys[i]!,
        defText: fresh.defText,
        chunkBytes: fresh.chunkBytes,
      };
      fileData.decodedFns.set(fn.name, entry);
      dirtyFiles.add(run.fileKey);
      runEntries.push(entry);
    }
    if (run.end - run.start >= 2) {
      const composed = composeRunEntry(
        emitter,
        run.combinedKeyHex,
        runFnNames,
        runEntries,
        baseLocations,
      );
      fileData.decodedRuns.set(run.combinedKeyHex, composed);
      runHits.set(r, composed);
      dirtyFiles.add(run.fileKey);
    }
  }

  // Compose newly-built mega-runs from constituent file-runs & single-fn
  // entries so they replay in 1 merge and persist to disk.
  const dirtySuperRuns: CachedRunEntry[] = [];
  for (let s = 0; s < superRuns.length; s++) {
    const group = superRuns[s]!;
    if (superRunHits.has(group.startRun)) continue;
    const pieces: MegaRunPiece[] = [];
    for (let r = group.startRun; r < group.endRun; r++) {
      const run = runs[r]!;
      const hitRun = runHits.get(r);
      if (hitRun !== undefined) {
        pieces.push(hitRun);
        continue;
      }
      for (let idx = run.start; idx < run.end; idx++) {
        const hit = fnHits.get(idx);
        if (hit !== undefined) {
          pieces.push({ defs: [hit.defText], chunkBytes: hit.chunkBytes });
        } else {
          const fresh = freshCaptured.get(idx)!;
          pieces.push({ defs: [fresh.defText], chunkBytes: fresh.chunkBytes });
        }
      }
    }
    const composed = composeMegaRunEntry(
      emitter,
      group.combinedKeyHex,
      group.slotKeyHex,
      pieces,
      functions,
      group.startFn,
      group.endFn - group.startFn,
      baseLocations,
    );
    superRunHits.set(group.startRun, composed);
    dirtySuperRuns.push(composed);
  }

  // SCRIPTC_EMIT_VERIFY=1: re-emit every hit fresh and assert exact byte-for-byte parity.
  if (verify) {
    for (let s = 0; s < superRuns.length; s++) {
      const group = superRuns[s]!;
      if (runCoveredBySuperHit[group.startRun] !== 1) continue;
      const hitRun = superRunHits.get(group.startRun)!;
      emitter.beginChunkCapture(baseLocations);
      const freshDefs: string[] = [];
      for (let i = group.startFn; i < group.endFn; i++) {
        const fn = functions[i]!;
        const def = emitter.emitFunction(fn);
        if (trackParking) emitter.recordFunctionParkingScan(fn.name, def);
        emitter.recordFunctionOwnedRefs(def);
        emitter.recordFunctionReleaseBurst(fn.name, def);
        freshDefs.push(def);
      }
      const freshChunk = encodeChunkResult(emitter.chunkResult());
      let hitDefs: readonly string[];
      const hitJoinedText =
        hitRun.joinedDefs ??
        (hitRun.joinedDefsBytes !== undefined ? textOfPart(hitRun.joinedDefsBytes) : undefined);
      if (hitRun.spanCounts !== undefined && hitJoinedText !== undefined) {
        const spans =
          hitRun.spanCounts.length === 1 ? [hitJoinedText] : hitJoinedText.split(MEGA_RUN_SEP);
        const expanded: string[] = [];
        for (let si = 0; si < spans.length; si++) {
          const cnt = hitRun.spanCounts[si]!;
          if (cnt === 1) expanded.push(spans[si]!);
          else {
            const parts = spans[si]!.split("\n\n");
            for (let pi = 0; pi < parts.length; pi++) expanded.push(parts[pi]!);
          }
        }
        hitDefs = expanded;
      } else {
        hitDefs = hitJoinedText !== undefined ? hitJoinedText.split(MEGA_RUN_SEP) : hitRun.defs;
      }
      for (let j = 0; j < freshDefs.length; j++) {
        const fn = functions[group.startFn + j]!;
        assertVerifyParity(
          `super-run:${fn.name}`,
          hitDefs[j]!,
          j === 0 ? hitRun.chunkBytes : freshChunk,
          freshDefs[j]!,
          freshChunk,
        );
      }
    }
    for (let r = 0; r < runs.length; r++) {
      if (runCoveredBySuperHit[r] === 1) continue;
      const run = runs[r]!;
      if (!run.cacheable) continue;
      const hitRun = runHits.get(r);
      if (hitRun !== undefined && !dirtyFiles.has(run.fileKey)) {
        emitter.beginChunkCapture(baseLocations);
        const freshDefs: string[] = [];
        for (let i = run.start; i < run.end; i++) {
          const fn = functions[i]!;
          const def = emitter.emitFunction(fn);
          if (trackParking) emitter.recordFunctionParkingScan(fn.name, def);
          emitter.recordFunctionOwnedRefs(def);
          emitter.recordFunctionReleaseBurst(fn.name, def);
          freshDefs.push(def);
        }
        const freshChunk = encodeChunkResult(emitter.chunkResult());
        for (let j = 0; j < freshDefs.length; j++) {
          const fn = functions[run.start + j]!;
          assertVerifyParity(
            `run:${fn.name}`,
            hitRun.defs[j]!,
            j === 0 ? hitRun.chunkBytes : freshChunk,
            freshDefs[j]!,
            freshChunk,
          );
        }
        continue;
      }
      for (let i = run.start; i < run.end; i++) {
        const hit = fnHits.get(i);
        if (hit === undefined) continue;
        const fn = functions[i]!;
        const fresh = captureSingleFunction(emitter, fn, baseLocations, trackParking);
        assertVerifyParity(fn.name, hit.defText, hit.chunkBytes, fresh.defText, fresh.chunkBytes);
      }
    }
  }

  // Restore `emitter` to a clean post-constructor state before ordered merging.
  emitter.endChunkCapture(baseLocations);
  const emitMs = performance.now() - tEmit0;

  // Replay all runs and functions into `emitter` in exact `mod.functions` order.
  const tMerge0 = performance.now();
  const fnDefs: TextPart[] = new Array<TextPart>(functions.length);
  // Estimate total function-definition chars so zero-split mode matches
  // `foldIdenticalBodies`'s `MAX_FOLD_CHARS` gate when `noBodyFold` is false.
  let estimatedFnChars = 0;
  for (const hit of superRunHits.values()) {
    if (hit.joinedDefsBytes !== undefined) estimatedFnChars += hit.joinedDefsBytes.byteLength;
    else if (hit.joinedDefs !== undefined) estimatedFnChars += hit.joinedDefs.length;
    else for (let j = 0; j < hit.defs.length; j++) estimatedFnChars += hit.defs[j]!.length;
  }
  for (const hit of runHits.values()) {
    for (let j = 0; j < hit.defs.length; j++) estimatedFnChars += hit.defs[j]!.length;
  }
  for (const hit of fnHits.values()) estimatedFnChars += hit.defText.length;
  for (const fresh of freshCaptured.values()) estimatedFnChars += fresh.defText.length;
  let hasTestSubDecl = false;
  for (const decl of emitter.decls) {
    if (decl.includes("@scr_test_sub")) {
      hasTestSubDecl = true;
      break;
    }
  }
  const canZeroSplit =
    (emitter.targetOptions.functionLayout === undefined ||
      emitter.targetOptions.functionLayout.size === 0) &&
    !hasTestSubDecl &&
    (emitter.targetOptions.noBodyFold === true || estimatedFnChars > MAX_FOLD_CHARS);
  let joinedSpanEnd: Map<number, number> | null = null;
  let joinedSpanOwner: Int32Array | null = null;
  const recordJoinedSpan = (startIdx: number, count: number): void => {
    if (joinedSpanEnd === null || joinedSpanOwner === null) {
      joinedSpanEnd = new Map<number, number>();
      joinedSpanOwner = new Int32Array(functions.length);
      joinedSpanOwner.fill(-1);
    }
    joinedSpanEnd.set(startIdx, startIdx + count);
    for (let k = 0; k < count; k++) joinedSpanOwner[startIdx + k] = startIdx;
  };
  for (let r = 0; r < runs.length;) {
    const superGroup = superRunByStartRun.get(r);
    if (superGroup !== undefined) {
      const hitSuper = superRunHits.get(r);
      if (hitSuper !== undefined) {
        const rename =
          hitSuper.decodedChunk !== undefined
            ? emitter.mergeDecodedChunk(hitSuper.decodedChunk)
            : emitter.mergeChunkBytes(hitSuper.chunkBytes);
        const hasJoined =
          hitSuper.joinedDefs !== undefined || hitSuper.joinedDefsBytes !== undefined;
        if (hitSuper.spanCounts !== undefined && hasJoined) {
          const spanCounts = hitSuper.spanCounts;
          // Ultra-fast zero-decode, zero-copy, zero-scan path: identity rename
          // on a single-span zero-split mega-run passes the raw UTF-8 Uint8Array
          // straight into `fnDefs[startIdx]` without ever decoding to a JS string!
          if (
            canZeroSplit &&
            rename === null &&
            spanCounts.length === 1 &&
            hitSuper.joinedDefsBytes !== undefined
          ) {
            const count = spanCounts[0]!;
            const startIdx = superGroup.startFn;
            fnDefs[startIdx] = hitSuper.joinedDefsBytes;
            for (let k = 1; k < count; k++) fnDefs[startIdx + k] = "";
            recordJoinedSpan(startIdx, count);
            if (trackParking) {
              for (let k = 0; k < count; k++) {
                emitter.fnDefText.set(functions[startIdx + k]!.name, "");
              }
            }
            r = superGroup.endRun;
            continue;
          }
          const rawText = hitSuper.joinedDefs ?? textOfPart(hitSuper.joinedDefsBytes!);
          const renamed = rename !== null ? rename(rawText) : rawText;
          if (canZeroSplit) {
            if (spanCounts.length === 1) {
              const count = spanCounts[0]!;
              const startIdx = superGroup.startFn;
              fnDefs[startIdx] = renamed;
              for (let k = 1; k < count; k++) fnDefs[startIdx + k] = "";
              recordJoinedSpan(startIdx, count);
              if (trackParking) {
                for (let k = 0; k < count; k++) {
                  emitter.fnDefText.set(functions[startIdx + k]!.name, "");
                }
              }
            } else {
              const spans = renamed.split(MEGA_RUN_SEP);
              let cursor = superGroup.startFn;
              for (let si = 0; si < spanCounts.length; si++) {
                const count = spanCounts[si]!;
                const spanText = spans[si]!;
                if (count === 1) {
                  fnDefs[cursor] = spanText;
                  emitter.fnDefText.set(functions[cursor]!.name, spanText);
                } else {
                  fnDefs[cursor] = spanText;
                  for (let k = 1; k < count; k++) fnDefs[cursor + k] = "";
                  recordJoinedSpan(cursor, count);
                  if (trackParking) {
                    for (let k = 0; k < count; k++) {
                      emitter.fnDefText.set(functions[cursor + k]!.name, "");
                    }
                  }
                }
                cursor += count;
              }
            }
          } else {
            const spans = spanCounts.length === 1 ? [renamed] : renamed.split(MEGA_RUN_SEP);
            let cursor = superGroup.startFn;
            for (let si = 0; si < spanCounts.length; si++) {
              const count = spanCounts[si]!;
              if (count === 1) {
                const def = spans[si]!;
                emitter.fnDefText.set(functions[cursor]!.name, def);
                fnDefs[cursor] = def;
                cursor++;
              } else {
                const splitDefs = spans[si]!.split("\n\n");
                for (let k = 0; k < splitDefs.length; k++) {
                  const def = splitDefs[k]!;
                  emitter.fnDefText.set(functions[cursor]!.name, def);
                  fnDefs[cursor] = def;
                  cursor++;
                }
              }
            }
          }
        } else if (hasJoined) {
          const rawText = hitSuper.joinedDefs ?? textOfPart(hitSuper.joinedDefsBytes!);
          const renamed = rename !== null ? rename(rawText) : rawText;
          const splitDefs = renamed.split(MEGA_RUN_SEP);
          for (let offset = 0; offset < splitDefs.length; offset++) {
            const idx = superGroup.startFn + offset;
            const def = splitDefs[offset]!;
            emitter.fnDefText.set(functions[idx]!.name, def);
            fnDefs[idx] = def;
          }
        } else {
          for (let offset = 0; offset < hitSuper.defs.length; offset++) {
            const idx = superGroup.startFn + offset;
            const raw = hitSuper.defs[offset]!;
            const def = rename !== null ? rename(raw) : raw;
            emitter.fnDefText.set(functions[idx]!.name, def);
            fnDefs[idx] = def;
          }
        }
        r = superGroup.endRun;
        continue;
      }
    }
    const run = runs[r]!;
    const hitRun = runHits.get(r);
    if (hitRun !== undefined) {
      const rename = emitter.mergeChunkBytes(hitRun.chunkBytes);
      for (let offset = 0; offset < hitRun.defs.length; offset++) {
        const idx = run.start + offset;
        const raw = hitRun.defs[offset]!;
        const def = rename !== null ? rename(raw) : raw;
        emitter.fnDefText.set(functions[idx]!.name, def);
        fnDefs[idx] = def;
      }
      r++;
      continue;
    }
    for (let i = run.start; i < run.end; i++) {
      const hit = fnHits.get(i);
      let chunkBytes: Uint8Array;
      let defText: string;
      if (hit !== undefined) {
        chunkBytes = hit.chunkBytes;
        defText = hit.defText;
      } else {
        const fresh = freshCaptured.get(i)!;
        chunkBytes = fresh.chunkBytes;
        defText = fresh.defText;
      }
      const rename = emitter.mergeChunkBytes(chunkBytes);
      const def = rename !== null ? rename(defText) : defText;
      emitter.fnDefText.set(functions[i]!.name, def);
      fnDefs[i] = def;
    }
    r++;
  }
  emitter.joinedSpanEnd = joinedSpanEnd;
  emitter.joinedSpanOwner = joinedSpanOwner;
  const mergeMs = performance.now() - tMerge0;

  // Persist dirty per-file cache entries and newly composed super-runs atomically.
  const tWrite0 = performance.now();
  if (dirtyFiles.size > 0) {
    const liveFnsByFile = new Map<string, Set<string>>();
    const liveRunsByFile = new Map<string, Set<string>>();
    for (let r = 0; r < runs.length; r++) {
      const run = runs[r]!;
      if (!run.cacheable || !dirtyFiles.has(run.fileKey)) continue;
      let fSet = liveFnsByFile.get(run.fileKey);
      if (fSet === undefined) {
        fSet = new Set();
        liveFnsByFile.set(run.fileKey, fSet);
      }
      for (let i = run.start; i < run.end; i++) fSet.add(functions[i]!.name);
      if (run.combinedKeyHex !== "") {
        let rSet = liveRunsByFile.get(run.fileKey);
        if (rSet === undefined) {
          rSet = new Set();
          liveRunsByFile.set(run.fileKey, rSet);
        }
        rSet.add(run.combinedKeyHex);
      }
    }
    for (const fileKey of dirtyFiles) {
      const data = loadedFiles.get(fileKey);
      if (data === undefined) continue;
      writeCachedFile(
        cacheDir,
        fileKey,
        data,
        liveFnsByFile.get(fileKey),
        liveRunsByFile.get(fileKey),
      );
    }
  }
  for (let i = 0; i < dirtySuperRuns.length; i++) {
    writeSuperRun(cacheDir, dirtySuperRuns[i]!);
  }
  emitter.localFactsCache?.flush();
  const writeMs = performance.now() - tWrite0;

  const stats: EmitCacheStats = {
    total: functions.length,
    runHits: runHitFnCount,
    fnHits: fnHitCount,
    misses: missIndices.length - uncacheableCount,
    uncacheable: uncacheableCount,
    keyMs,
    readMs,
    emitMs,
    mergeMs,
    writeMs,
  };
  onStats?.(stats);
  if (process.env["SCRIPTC_TIMING"] === "1") {
    console.error(`scriptc emit-cache ${JSON.stringify(stats)}`);
  }
  return fnDefs;
}

interface CachedStacklessEntry {
  readonly defText: string;
  readonly chunkBytes: Uint8Array;
  readonly decodedChunk?: DecodedChunk;
}

const STACKLESS_RESIDENT_MAX_BYTES = 64 * 1024 * 1024;
interface ResidentStacklessSlot {
  readonly entry: CachedStacklessEntry;
  readonly approxBytes: number;
  visited: boolean;
}
const residentStacklessMap = new Map<string, ResidentStacklessSlot>();
const residentStacklessKeys: string[] = [];
let residentStacklessHand = 0;
let residentStacklessBytes = 0;

function getResidentStackless(cacheDir: string, coroKeyHex: string): CachedStacklessEntry | null {
  const key = `${cacheDir}\0${coroKeyHex}`;
  const slot = residentStacklessMap.get(key);
  if (slot === undefined) return null;
  slot.visited = true;
  return slot.entry;
}

function putResidentStackless(
  cacheDir: string,
  coroKeyHex: string,
  entry: CachedStacklessEntry,
): void {
  const key = `${cacheDir}\0${coroKeyHex}`;
  const existing = residentStacklessMap.get(key);
  if (existing !== undefined) {
    existing.visited = true;
    return;
  }
  const approxBytes = entry.defText.length * 2 + entry.chunkBytes.byteLength * 2;
  if (approxBytes > STACKLESS_RESIDENT_MAX_BYTES) return;
  while (
    residentStacklessBytes + approxBytes > STACKLESS_RESIDENT_MAX_BYTES &&
    residentStacklessKeys.length > 0
  ) {
    if (residentStacklessHand >= residentStacklessKeys.length) residentStacklessHand = 0;
    const victimKey = residentStacklessKeys[residentStacklessHand];
    if (victimKey === undefined) break;
    const victim = residentStacklessMap.get(victimKey);
    if (victim === undefined) {
      residentStacklessKeys.splice(residentStacklessHand, 1);
      continue;
    }
    if (victim.visited) {
      victim.visited = false;
      residentStacklessHand++;
      continue;
    }
    residentStacklessMap.delete(victimKey);
    residentStacklessBytes -= victim.approxBytes;
    residentStacklessKeys.splice(residentStacklessHand, 1);
  }
  residentStacklessMap.set(key, { entry, approxBytes, visited: false });
  residentStacklessKeys.push(key);
  residentStacklessBytes += approxBytes;
}

function readStacklessEntry(
  cacheDir: string,
  slotKeyHex: string,
  coroKeyHex: string,
): CachedStacklessEntry | null {
  const resident = getResidentStackless(cacheDir, coroKeyHex);
  if (resident !== null) return resident;
  try {
    const buf = readFileSync(stacklessCachePath(cacheDir, slotKeyHex));
    if (buf.length < STACKLESS_CACHE_MAGIC.length) return null;
    for (let i = 0; i < STACKLESS_CACHE_MAGIC.length; i++) {
      if (buf[i] !== STACKLESS_CACHE_MAGIC[i]) return null;
    }
    const r = new IrReader(buf.subarray(STACKLESS_CACHE_MAGIC.length));
    const storedKeyHex = r.str();
    if (storedKeyHex !== coroKeyHex) return null;
    const defText = r.str();
    const chunkBytes = r.blob();
    if (!r.done()) return null;
    const loaded: CachedStacklessEntry = {
      defText,
      chunkBytes,
      decodedChunk: decodeChunkForReplay(chunkBytes),
    };
    putResidentStackless(cacheDir, coroKeyHex, loaded);
    return loaded;
  } catch {
    return null;
  }
}

function writeStacklessEntry(
  cacheDir: string,
  slotKeyHex: string,
  coroKeyHex: string,
  entry: CachedStacklessEntry,
): void {
  const path = stacklessCachePath(cacheDir, slotKeyHex);
  try {
    const w = new IrWriter();
    w.maxInternLength = 0;
    for (let i = 0; i < STACKLESS_CACHE_MAGIC.length; i++) w.byte(STACKLESS_CACHE_MAGIC[i]!);
    w.str(coroKeyHex);
    w.str(entry.defText);
    w.blob(entry.chunkBytes);
    writeAtomicCacheFile(cacheDir, "stackless", path, w.finish());
    const withDecoded: CachedStacklessEntry =
      entry.decodedChunk !== undefined
        ? entry
        : {
            defText: entry.defText,
            chunkBytes: entry.chunkBytes,
            decodedChunk: decodeChunkForReplay(entry.chunkBytes),
          };
    putResidentStackless(cacheDir, coroKeyHex, withDecoded);
  } catch {
    // Non-fatal.
  }
}

/** Computes the sound cache key for a stackless coroutine body of `fn`:
 * combines `fn`'s emit key with the `(inlineAwaitable, stacklessAsync)` bits
 * of every callee referenced by `fn`. */
function stacklessCoroKey(
  emitter: LlEmitter,
  fn: IrFunction,
  baseFnKey: string,
  inlineAwaitable: ReadonlySet<string>,
  stacklessAsync: ReadonlySet<string>,
): string {
  const refs = getStaticFunctionRefs(emitter, fn);
  const kw = acquireKeyWriter();
  try {
    kw.str("stackless-v2");
    kw.str(baseFnKey);
    kw.u32(refs.callees.length);
    for (let i = 0; i < refs.callees.length; i++) {
      const callee = refs.callees[i]!;
      kw.str(callee);
      const bits = (inlineAwaitable.has(callee) ? 1 : 0) | (stacklessAsync.has(callee) ? 2 : 0);
      kw.u8(bits);
    }
    return kw.digestHex();
  } finally {
    releaseKeyWriter(kw);
  }
}

/** Lazy session for emitting and caching stackless coroutine bodies during
 * `selectStacklessAsync`. Forking the helper worker emitter is deferred until
 * the first stackless cache miss so 100%-hit incremental builds pay zero setup. */
export class StacklessEmitCacheSession {
  private helper: LlEmitter | null = null;
  private baseLocations: LlEmitter["locations"] = null;
  private readonly verify = process.env["SCRIPTC_EMIT_VERIFY"] === "1";

  constructor(
    private readonly emitter: LlEmitter,
    private readonly cacheDir: string,
    private readonly fnKeys: readonly (string | null)[],
    private readonly inlineAwaitable: ReadonlySet<string>,
  ) {}

  private getHelper(): LlEmitter {
    if (this.helper === null) {
      this.helper = this.emitter.forkMainThreadChunkHelper();
      this.baseLocations = this.helper.locations;
      this.helper.setStacklessState(this.inlineAwaitable, this.emitter.stacklessAsync);
    }
    return this.helper;
  }

  private captureCoro(fn: IrFunction): CachedStacklessEntry {
    const helper = this.getHelper();
    helper.setStacklessState(this.inlineAwaitable, this.emitter.stacklessAsync);
    helper.beginChunkCapture(this.baseLocations);
    const defText = helper.emitFunction(fn);
    helper.recordFunctionOwnedRefs(defText);
    helper.recordFunctionReleaseBurst(fn.name, defText);
    const chunkBytes = encodeChunkResult(helper.chunkResult());
    return { defText, chunkBytes };
  }

  /** Attempts to load or capture+cache the stackless coroutine body for `fn`.
   * Returns `undefined` when `fn` is uncacheable or fails `qualifies` (so the
   * caller falls back to its direct emission path with exact parity). */
  emitOrLoad(
    fn: IrFunction,
    fnIndex: number,
    qualifies: (fn: IrFunction, text: string) => boolean,
  ): string | undefined {
    const baseFnKey = this.fnKeys[fnIndex];
    if (baseFnKey === undefined || baseFnKey === null) return undefined;
    const coroKeyHex = stacklessCoroKey(
      this.emitter,
      fn,
      baseFnKey,
      this.inlineAwaitable,
      this.emitter.stacklessAsync,
    );
    const slotKeyHex = sha256HexStr(
      `${this.emitter.mod.sourceFile}\0${this.emitter.targetTriple}\0${fn.loc.file}\0${fn.name}`,
    );
    const hit = readStacklessEntry(this.cacheDir, slotKeyHex, coroKeyHex);
    if (hit !== null) {
      if (this.verify) {
        const fresh = this.captureCoro(fn);
        assertVerifyParity(
          `stackless:${fn.name}`,
          hit.defText,
          hit.chunkBytes,
          fresh.defText,
          fresh.chunkBytes,
        );
      }
      const rename =
        hit.decodedChunk !== undefined
          ? this.emitter.mergeDecodedChunk(hit.decodedChunk)
          : this.emitter.mergeChunkBytes(hit.chunkBytes);
      return rename !== null ? rename(hit.defText) : hit.defText;
    }
    const fresh = this.captureCoro(fn);
    if (!qualifies(fn, fresh.defText)) return undefined;
    writeStacklessEntry(this.cacheDir, slotKeyHex, coroKeyHex, fresh);
    const rename = this.emitter.mergeChunkBytes(fresh.chunkBytes);
    return rename !== null ? rename(fresh.defText) : fresh.defText;
  }

  /** Disposes the lazily forked helper emitter, breaking its host cycles. */
  dispose(): void {
    if (this.helper !== null) {
      this.helper.dispose();
      this.helper = null;
    }
    this.baseLocations = null;
  }
}
