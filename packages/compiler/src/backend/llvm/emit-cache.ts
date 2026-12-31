/* Per-file / per-function LLVM emit cache (`emit-units-v1`).
 *
 * Reuses the existing `EmitJournal` + `encodeChunkResult` / `decodeChunkResult`
 * + `LlEmitter.mergeChunk` + `renameChunk` machinery to skip re-emitting
 * unchanged IR functions across incremental builds while guaranteeing
 * byte-for-byte identical LLVM IR output.
 *
 * Storage is grouped per source file (`<emitCacheDir>/files/<fileDigest>.bin`,
 * mirroring `embed-units-v1` so a 732-file project stores ~732 files rather
 * than ~18,661). Each file entry holds:
 * - `fns`: per-function `(emitKeyHex, defText, chunkBytes)` so editing 1
 *   function in a file still hits every other unchanged function in that file;
 * - `runs`: combined contiguous-run `(combinedKeyHex, defs[], chunkBytes)` for
 *   contiguous runs of >= 2 functions from the same file in `mod.functions`
 *   order, so untouched files replay in 1 `mergeChunk` call per run.
 *
 * Soundness rests on a conservative 3-layer per-function key:
 * - Layer 1 (`globalEmitBasisHash`): compiler digest + format version + target/
 *   ABI/mode options + module-wide scalar flags/sets on `LlEmitter`.
 * - Layer 2 (own IR + origin): `functionDigest(fn)` + source origin + frame
 *   names/captures + proof facts identity + line-start text digest for every
 *   referenced source file when `stackPositions` or `locations` are active.
 * - Layer 3 (projected analysis slice): every `LlEmitter` analysis fact for
 *   `fn`, node-ordinal sets within `fn`, and memoized hashes of all direct
 *   callees' ABIs/flags, referenced virtual methods, referenced globals, and
 *   transitively referenced classes, record shapes, and unions.
 *
 * `SCRIPTC_EMIT_VERIFY=1` re-emits every cache hit fresh and asserts exact
 * byte-for-byte parity of both the emitted LLVM definition and `ChunkResult`. */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { blake3Hex } from "../../blake3.js";
import { InternalCompilerError } from "../../errors.js";
import { IrReader, IrWriter, functionDigest } from "../../ir/codec.js";
import { IR_CODEC_LAYOUT } from "../../ir/codec.generated.js";
import type { IrExpr, IrFunction, IrStmt, IrType } from "../../ir/ir.js";
import { typeKey } from "../../ir/ir.js";
import { IR_VERSION } from "../../ir/serialize.js";
import { everyExpr, everyStmt, everyStmtList } from "../../ir/traverse.js";
import { relieveHeapPressure } from "../../heap-pressure.js";
import { LlEmitter, type SharedEmitContext } from "./emitter.js";
import { decodeChunkResult, encodeChunkResult } from "./emit-journal.js";
import { parallelWorkersAvailable, runWorkerBytes } from "./parallel-workers.js";
import type { Int32Abi } from "./int32-abi.js";
import type { RecordUnionLayout } from "./record-union-abi.js";
import { resultEntryName } from "./record-results.js";

const EMIT_CACHE_VERSION = "emit-units-v1";
const EMIT_CACHE_MAGIC = [0x53, 0x43, 0x45, 0x43, 1] as const;

interface CachedFnEntry {
  readonly keyHex: string;
  readonly defText: string;
  readonly chunkBytes: Uint8Array;
}

interface CachedRunEntry {
  readonly combinedKeyHex: string;
  readonly defs: readonly string[];
  readonly chunkBytes: Uint8Array;
}

interface CachedFileData {
  readonly fns: Map<string, CachedFnEntry>;
  readonly runs: Map<string, CachedRunEntry>;
}

interface ContiguousRun {
  readonly fileKey: string;
  readonly start: number;
  readonly end: number;
  readonly cacheable: boolean;
  readonly combinedKeyHex: string;
}

function sortedStrings(set: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const s of set) out.push(s);
  out.sort();
  return out;
}

function sortedNumbers(set: ReadonlySet<number>): number[] {
  const out: number[] = [];
  for (const n of set) out.push(n);
  out.sort((a, b) => a - b);
  return out;
}

function sortedStringMapEntries(map: ReadonlyMap<string, string>): readonly (readonly [string, string])[] {
  const keys: string[] = [];
  for (const k of map.keys()) keys.push(k);
  keys.sort();
  const out: (readonly [string, string])[] = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    out.push([k, map.get(k)!]);
  }
  return out;
}

function recordUnionLayoutKey(layout: RecordUnionLayout | null | undefined): string {
  if (layout === undefined || layout === null) return "";
  return `${layout.llType}|${layout.hasPtrs ? 1 : 0}|${layout.arms.length}|${layout.unionId}`;
}

function int32AbiKey(abi: Int32Abi | undefined): string {
  if (abi === undefined) return "";
  const params = abi.params.map((b) => (b ? "1" : "0")).join("");
  const u64Params =
    abi.uint64Params === undefined ? "" : abi.uint64Params.map((b) => (b ? "1" : "0")).join("");
  const ruParams =
    abi.recordUnionParams === undefined
      ? ""
      : abi.recordUnionParams.map((l) => recordUnionLayoutKey(l)).join(",");
  return `${params}|${abi.result ? 1 : 0}|${abi.union ? 1 : 0}|${u64Params}|${
    abi.uint64Result === true ? 1 : 0
  }|${recordUnionLayoutKey(abi.recordUnion)}|${ruParams}`;
}

function fileCachePath(cacheDir: string, fileKey: string): string {
  const name = fileKey === "" ? "__synthetic__" : fileKey;
  return join(cacheDir, "files", `${blake3Hex(name)}.bin`);
}

function encodeCachedFile(data: CachedFileData): Uint8Array {
  const w = new IrWriter();
  for (let i = 0; i < EMIT_CACHE_MAGIC.length; i++) w.byte(EMIT_CACHE_MAGIC[i]!);
  w.length(data.fns.size);
  for (const [fnName, entry] of data.fns) {
    w.str(fnName);
    w.str(entry.keyHex);
    w.str(entry.defText);
    w.blob(entry.chunkBytes);
  }
  w.length(data.runs.size);
  for (const entry of data.runs.values()) {
    w.str(entry.combinedKeyHex);
    w.length(entry.defs.length);
    for (let i = 0; i < entry.defs.length; i++) w.str(entry.defs[i]!);
    w.blob(entry.chunkBytes);
  }
  return w.finish();
}

function decodeCachedFile(bytes: Uint8Array): CachedFileData | null {
  if (bytes.length < EMIT_CACHE_MAGIC.length) return null;
  for (let i = 0; i < EMIT_CACHE_MAGIC.length; i++) {
    if (bytes[i] !== EMIT_CACHE_MAGIC[i]) return null;
  }
  try {
    const buf = Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const r = new IrReader(buf);
    for (let i = 0; i < EMIT_CACHE_MAGIC.length; i++) r.byte();
    const fnCount = r.length();
    const fns = new Map<string, CachedFnEntry>();
    for (let i = 0; i < fnCount; i++) {
      const fnName = r.str();
      const keyHex = r.str();
      const defText = r.str();
      const chunkBytes = r.blob();
      fns.set(fnName, { keyHex, defText, chunkBytes });
    }
    const runCount = r.length();
    const runs = new Map<string, CachedRunEntry>();
    for (let i = 0; i < runCount; i++) {
      const combinedKeyHex = r.str();
      const defCount = r.length();
      const defs = new Array<string>(defCount);
      for (let j = 0; j < defCount; j++) defs[j] = r.str();
      const chunkBytes = r.blob();
      runs.set(combinedKeyHex, { combinedKeyHex, defs, chunkBytes });
    }
    return r.done() ? { fns, runs } : null;
  } catch {
    return null;
  }
}

function readCachedFile(cacheDir: string, fileKey: string): CachedFileData | null {
  const path = fileCachePath(cacheDir, fileKey);
  if (!existsSync(path)) return null;
  try {
    return decodeCachedFile(readFileSync(path));
  } catch {
    return null;
  }
}

function writeCachedFile(cacheDir: string, fileKey: string, data: CachedFileData): void {
  const path = fileCachePath(cacheDir, fileKey);
  try {
    mkdirSync(join(cacheDir, "files"), { recursive: true, mode: 0o700 });
    const stage = `${path}.${process.pid}.tmp`;
    writeFileSync(stage, encodeCachedFile(data));
    renameSync(stage, path);
  } catch {
    // A failed cache write only costs the next build its reuse.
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

interface ProjectedRefs {
  readonly callees: Set<string>;
  readonly classes: Set<string>;
  readonly records: Set<string>;
  readonly unions: Set<string>;
  readonly globals: Set<string>;
  readonly virtuals: Set<string>;
  readonly sourceFiles: Set<string>;
  readonly hasJsonStringify: boolean;
  readonly hasLoop: boolean;
  readonly hasNew: boolean;
  readonly nodeOrdinals: string;
}

class EmitKeyBuilder {
  private readonly globalBasisHash: string;
  private readonly analyses: ReturnType<LlEmitter["emitCacheAnalyses"]>;
  private readonly calleeHashMemo = new Map<string, string>();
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
    const parts: string[] = [];
    const pushVal = (k: string, v: string): void => {
      parts.push(`${k}=${v}`);
    };
    const pushBool = (k: string, v: boolean): void => {
      parts.push(v ? `${k}=1` : `${k}=0`);
    };
    const pushStrs = (k: string, xs: readonly string[]): void => {
      parts.push(`${k}=[${xs.length}:${xs.join(",")}]`);
    };

    pushVal("v", String(EMIT_CACHE_VERSION));
    pushVal("compiler", o.emitCacheCompilerDigest ?? "");
    pushVal("irVersion", String(IR_VERSION));
    pushVal("irLayout", String(IR_CODEC_LAYOUT));
    pushVal("targetTriple", e.targetTriple);
    pushVal("dataLayout", o.dataLayout ?? "");
    pushVal("pointerBits", String(o.pointerBits ?? 64));
    pushBool("wasi", e.wasi);
    pushBool("wasmSimd", e.wasmSimd);
    pushBool("wasmFreestanding", e.wasmFreestanding);
    pushBool("wasmBoundsChecks", e.wasmBoundsChecks);
    pushBool("unwindAbiOpt", o.unwindAbi === true);
    pushBool("rareExceptions", o.rareExceptions === true);
    pushBool("lowRegion", o.lowRegion === true);
    pushVal("targetCpu", e.targetCpu ?? "");
    pushBool("keepExports", e.keepExports);
    pushBool("ltoExports", e.ltoExports);
    pushVal("exportInit", e.exportInit ?? "");
    pushBool("supportClosure", e.supportClosure);
    pushBool("omitMain", e.omitMain);
    pushBool("emitLibraryIdentity", e.emitLibraryIdentity);
    pushBool("runtimeAbiMarker", e.runtimeAbiMarker);
    pushBool("objectAudit", o.objectAudit !== false);
    pushVal("rcMode", a.rcMode ?? "");
    pushBool("rcHelpersNoinline", a.rcHelpersNoinline);
    pushBool("sanitizeAttributes", e.sanitizeAttributes);
    pushBool("detachedExit", e.detachedExit);
    pushBool("stdoutBuffering", e.stdoutBuffering);
    pushBool("profileGuided", o.profileGuided === true);
    pushBool("unboxRecordUnions", o.unboxRecordUnions !== false);
    pushBool("sourceOrigins", o.sourceOrigins === true);
    pushVal("artifactOrigins", String(o.artifactOrigins ?? false));
    pushBool("conversionTrace", e.conversionTrace);
    pushBool("requireProofs", e.requireProofs);
    pushStrs("boxedUnions", o.boxedUnions !== undefined ? sortedStrings(o.boxedUnions) : []);
    if (e.stdlibLibSymbols !== null) {
      const entries = sortedStringMapEntries(e.stdlibLibSymbols);
      const flat: string[] = [];
      for (const [k, v] of entries) flat.push(`${k}=${v}`);
      pushStrs("stdlibLibSymbols", flat);
    }
    if (a.sourcePathMap !== undefined) {
      const flat: string[] = [];
      for (const entry of a.sourcePathMap.filePrefixMap) {
        flat.push(`${entry.folder}->${entry.prefix}`);
      }
      pushStrs("sourcePathMap", flat);
    }
    pushVal("sourceFile", m.sourceFile);
    pushVal("entry", m.entry);
    pushBool("workers", m.workers === true);
    pushBool("workerThreads", m.workerThreads === true);
    pushBool("threadInstances", m.threadInstances === true);
    pushBool("declBoundary", m.declBoundary === true);
    pushBool("bytesHeadersMutable", m.bytesHeadersMutable === true);
    pushBool("untypedIntegrity", e.untypedIntegrity);
    pushBool("nodeIsland", m.nodeIsland !== undefined);
    if (m.lib !== undefined) {
      const lib = m.lib;
      pushVal(
        "lib.profile",
        `${lib.profileName}|${lib.prefix}|${lib.initSymbol}|${lib.sinkRegisterSymbol}|${lib.collectSymbol ?? ""}|${lib.resultResetSymbol ?? ""}|${lib.callbackRegisterSymbol ?? ""}`,
      );
      if (lib.hostOperations !== undefined) pushStrs("lib.hostOps", lib.hostOperations);
      if (lib.hostLoop !== undefined) {
        const hl = lib.hostLoop;
        pushVal(
          "lib.hostLoop",
          `${hl.initSymbol}|${hl.stepSymbol}|${hl.nextDeadlineSymbol}|${hl.pollFdsSymbol}|${hl.waitHandlesSymbol ?? ""}|${hl.shutdownSymbol}|${hl.opResolveSymbol ?? ""}|${hl.opRejectSymbol ?? ""}|${hl.opCancelSymbol ?? ""}`,
        );
      }
      if (lib.identity !== undefined) {
        pushVal(
          "lib.id",
          `${lib.identity.buildIdSymbol}|${lib.identity.abiVersionSymbol}|${lib.identity.buildId}|${lib.identity.abiVersion}`,
        );
      }
      const exps: string[] = [];
      for (const ex of lib.exports) {
        exps.push(
          `${ex.symbol}:${ex.fnName}(${ex.params.join(",")})->${ex.returns}:${ex.async === true ? "1" : "0"}:${ex.inboundBytesTrap ?? ""}:${ex.inboundIntTrap ?? ""}:${ex.inboundCstringTrap ?? ""}`,
        );
      }
      pushStrs("lib.exports", exps);
      const traps: string[] = [];
      for (const tr of lib.trapOverlays)
        traps.push(`${tr.code}:${tr.teaching ?? ""}:${tr.remediation ?? ""}`);
      pushStrs("lib.traps", traps);
      if (lib.callbacks !== undefined) {
        const cbs: string[] = [];
        for (const cb of lib.callbacks) cbs.push(`${cb.name}:${cb.params.join(",")}:${cb.returns}`);
        pushStrs("lib.callbacks", cbs);
      }
    }
    pushVal("runtimeFeatures", JSON.stringify(e.runtimeFeatures));
    pushVal("sizeType", e.sizeType);
    pushBool("ffiExtendNarrowIntegers", e.ffiExtendNarrowIntegers);
    pushBool("inlineTrunc", e.inlineTrunc);
    pushVal("compactRefBase", e.compactRefBase.toString());
    pushBool("compactRegion", e.compactRegion);
    pushBool("windowRefs", e.windowRefs);
    pushBool("executableTls", e.executableTls);
    pushBool("threadLocalCode", e.threadLocalCode);
    pushVal("stackGuardTsd", a.stackGuardTsd ?? "");
    pushBool("stacklessGenerators", a.stacklessGenerators);
    pushBool("stacklessAsyncAllowed", a.stacklessAsyncAllowed);
    pushBool("stackTraces", e.stackTraces);
    pushBool("positionedFrames", e.positionedFrames);
    pushBool("stackPositions", e.stackPositions);
    pushBool("abortFrames", e.abortFrames);
    pushBool("mockTimers", e.mockTimers);
    pushBool("indirectMayThrow", e.indirectMayThrow);
    pushBool("liveViewsReadOnly", e.liveViewsReadOnly);
    pushBool("jsEntries", e.jsEntries);
    pushBool("ffiHasRetainedCallback", e.ffiHasRetainedCallback);
    pushBool("ffiHasForeignCallback", e.ffiHasForeignCallback);
    pushBool("trackParking", this.trackParking);
    pushStrs("sloppyDynWrites", sortedStrings(e.sloppyDynWrites));
    pushStrs("sloppyArrayWrites", sortedStrings(e.sloppyArrayWrites));
    pushStrs("foreignElementKeys", sortedStrings(e.foreignElementKeys));
    const retargeted: string[] = [];
    for (const [key, views] of e.retargetedElements) {
      const vStrs: string[] = [];
      for (const vw of views) vStrs.push(`${vw.unionId}:${vw.tag}`);
      retargeted.push(`${key}=${vStrs.join(";")}`);
    }
    retargeted.sort();
    pushStrs("retargetedElements", retargeted);
    const forcedCyclic = sortedNumbers(e.forcedCyclicArrayKinds).map((n) => String(n));
    pushStrs("forcedCyclicArrayKinds", forcedCyclic);
    pushStrs("prototypeOverrideShapes", sortedStrings(e.prototypeOverrideShapes));
    pushStrs("immortalGlobals", sortedStrings(e.immortalGlobals));
    pushStrs("programLifetime", sortedStrings(e.programLifetime));
    pushStrs("exportedFunctions", sortedStrings(e.exportedFunctions));
    pushStrs("columnLoans", sortedStrings(e.columnLoans));
    pushStrs("exportIntoFunctions", sortedStrings(e.exportIntoFunctions));
    const errIvs: string[] = [];
    for (const iv of e.errorIntervals) errIvs.push(`${iv.kind}:${iv.pre}:${iv.post}:${iv.lib}`);
    pushStrs("errorIntervals", errIvs);
    if (e.emitterInterval !== null) {
      pushVal("emitterInterval", `${e.emitterInterval.pre}:${e.emitterInterval.post}`);
    }
    const strIvs: string[] = [];
    for (const iv of e.streamIntervals) strIvs.push(`${iv.vt}:${iv.pre}:${iv.post}:${iv.lib}`);
    pushStrs("streamIntervals", strIvs);
    pushStrs("mayThrowMethods", sortedStrings(e.mayThrowMethods));
    if (m.recordLinks !== undefined) {
      const rls: string[] = [];
      for (const rl of m.recordLinks) rls.push(`${rl.pair}:${rl.from}->${rl.to}:${rl.compose}`);
      pushStrs("recordLinks", rls);
    }
    if (m.ffiImports !== undefined) {
      const fis: string[] = [];
      for (const fi of m.ffiImports) {
        const retDesc =
          typeof fi.returns === "string"
            ? fi.returns
            : `borrowedBytes:${fi.returns.borrowedBytes}`;
        const pDescs: string[] = [];
        for (const p of fi.params) {
          if (typeof p === "string") pDescs.push(p);
          else if ("context" in p) pDescs.push(`ctx:${p.context}`);
          else if ("release" in p.callback) pDescs.push(`rel:${p.callback.release}`);
          else pDescs.push(`cb:${p.callback.id}:${p.callback.returns}`);
        }
        fis.push(
          `${fi.name}=${fi.symbol}|${fi.wasmModule ?? ""}|${fi.library ?? ""}|${fi.callbackOperation ?? ""}|${fi.callbackTarget ?? ""}|(${pDescs.join(",")})->${retDesc}`,
        );
      }
      pushStrs("ffiImports", fis);
    }
    if (m.writtenSources !== undefined) {
      const wss: string[] = [];
      for (const ws of m.writtenSources) {
        wss.push(`${ws.file}:${blake3Hex(ws.text)}:${ws.edits.join(",")}`);
      }
      pushStrs("writtenSources", wss);
    }
    pushBool("jsonHasSourcedStore", a.jsonSourceTaint.hasSourcedStore);
    if (e.publishedTypes !== null) {
      pushStrs("pubContainers", sortedStrings(e.publishedTypes.containers));
      pushStrs("pubFrozenArrays", sortedStrings(e.publishedTypes.frozenArrays));
    }
    if (e.arenas !== null) {
      pushBool("arenasAllClosed", e.arenas.allClosed);
      pushStrs("arenasShapes", sortedStrings(e.arenas.shapes));
      pushStrs("arenasClasses", sortedStrings(e.arenas.classes));
    }
    pushStrs(
      "lentShapes",
      e.shapeHost.lentShapes !== undefined ? sortedStrings(e.shapeHost.lentShapes) : [],
    );
    pushStrs(
      "lentClasses",
      e.shapeHost.lentClasses !== undefined ? sortedStrings(e.shapeHost.lentClasses) : [],
    );
    pushStrs(
      "recordViewTargets",
      a.recordViewTargets !== null ? sortedStrings(a.recordViewTargets) : [],
    );
    return blake3Hex(parts.join("\0"));
  }

  private functionDigestOf(fn: IrFunction): string | null {
    const cached = this.fnDigestMemo.get(fn.name);
    if (cached !== undefined) return cached;
    let d: string | null;
    try {
      d = functionDigest(fn);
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
    const text = this.emitter.sourceTextFor(file);
    const d = text === undefined ? "" : blake3Hex(text);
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
    if (id === "") id = blake3Hex(facts.identity);
    this.factsIdentityMemo.set(file, id);
    return id;
  }

  private collectTypeRefs(
    t: IrType,
    classes: Set<string>,
    records: Set<string>,
    unions: Set<string>,
  ): void {
    switch (t.kind) {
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
        this.collectTypeRefs(t.elem, classes, records, unions);
        return;
      case "map":
        this.collectTypeRefs(t.key, classes, records, unions);
        this.collectTypeRefs(t.value, classes, records, unions);
        return;
      case "func": {
        const params = t.params;
        for (let i = 0; i < params.length; i++) {
          this.collectTypeRefs(params[i]!, classes, records, unions);
        }
        this.collectTypeRefs(t.ret, classes, records, unions);
        return;
      }
      case "promise":
        this.collectTypeRefs(t.inner, classes, records, unions);
        return;
      case "generator":
        this.collectTypeRefs(t.yieldT, classes, records, unions);
        this.collectTypeRefs(t.retT, classes, records, unions);
        this.collectTypeRefs(t.nextT, classes, records, unions);
        return;
      default:
        return;
    }
  }

  private projectFunctionRefs(fn: IrFunction): ProjectedRefs {
    const callees = new Set<string>();
    const classes = new Set<string>();
    const records = new Set<string>();
    const unions = new Set<string>();
    const globals = new Set<string>();
    const virtuals = new Set<string>();
    const sourceFiles = new Set<string>();
    let hasJsonStringify = false;
    let hasLoop = false;
    let hasNew = false;

    if (fn.loc.file !== "") sourceFiles.add(fn.loc.file);
    this.collectTypeRefs(fn.returnType, classes, records, unions);
    for (let i = 0; i < fn.params.length; i++) {
      this.collectTypeRefs(fn.params[i]!.type, classes, records, unions);
    }
    for (let i = 0; i < fn.locals.length; i++) {
      this.collectTypeRefs(fn.locals[i]!.type, classes, records, unions);
    }
    if (fn.captures !== undefined) {
      for (let i = 0; i < fn.captures.length; i++) {
        this.collectTypeRefs(fn.captures[i]!.type, classes, records, unions);
      }
    }

    const e = this.emitter;
    const a = this.analyses;
    const freshStores = e.freshFieldStores;
    const hasFreshStores = freshStores.size > 0;
    const treeMoves = a.treeMoves;
    const hasTreeMoves = treeMoves !== null && treeMoves.size > 0;
    const provenWrites = e.int32Slots.provenWrites;
    const hasProvenWrites = provenWrites.size > 0;
    const privateStores = e.publishedTypes?.privateStores ?? null;
    const hasPrivateStores = privateStores !== null && privateStores.size > 0;
    const stmtOrdinalParts: string[] = [];
    const exprOrdinalParts: string[] = [];

    const visitStmt = (s: IrStmt, ord: number): void => {
      if (s.loc.file !== "") sourceFiles.add(s.loc.file);
      let flags = 0;
      if (hasFreshStores && freshStores.has(s)) flags |= 1;
      if (hasPrivateStores && privateStores!.has(s)) flags |= 2;
      if (flags !== 0) stmtOrdinalParts.push(`s${ord}:${flags}`);
      if (s.kind === "for" || s.kind === "while" || s.kind === "doWhile") {
        hasLoop = true;
      } else if (s.kind === "assign") {
        if (e.globalById.has(s.localId)) globals.add(s.localId);
      } else if (s.kind === "fieldSet") {
        classes.add(s.className);
      } else if (s.kind === "recordSet") {
        records.add(s.shapeId);
      }
    };

    const visitExpr = (ex: IrExpr, ord: number): void => {
      if (ex.loc.file !== "") sourceFiles.add(ex.loc.file);
      this.collectTypeRefs(ex.type, classes, records, unions);
      let flags = 0;
      if (hasTreeMoves && treeMoves!.has(ex)) flags |= 1;
      if (ex.kind === "arrayLit") {
        if (ex.elems.length === 0 && e.appendedArrayLiterals.has(ex)) flags |= 2;
        if (ex.elems.length >= 17 && e.staticArrayTables.has(ex)) flags |= 4;
      }
      if (hasProvenWrites && provenWrites.has(ex)) flags |= 8;
      if (flags !== 0) exprOrdinalParts.push(`e${ord}:${flags}`);
      switch (ex.kind) {
        case "call":
          callees.add(ex.callee);
          break;
        case "closure":
          callees.add(ex.fnName);
          break;
        case "varRef":
          if (e.globalById.has(ex.localId)) globals.add(ex.localId);
          else if (e.fnByName.has(ex.localId)) callees.add(ex.localId);
          break;
        case "new":
          hasNew = true;
          classes.add(ex.className);
          callees.add(`%${ex.className}.constructor`);
          break;
        case "fieldGet":
          classes.add(ex.className);
          break;
        case "virtualCall":
          classes.add(ex.className);
          virtuals.add(`${ex.className}\0${ex.method}`);
          break;
        case "instanceOf":
          classes.add(ex.className);
          break;
        case "classRef":
          classes.add(ex.className);
          break;
        case "recordGet":
          records.add(ex.shapeId);
          break;
        case "unionWrap":
          unions.add(ex.unionId);
          break;
        case "unionNarrow":
          unions.add(ex.unionId);
          break;
        case "unionIsTag":
          unions.add(ex.unionId);
          break;
        case "unionDisc":
          unions.add(ex.unionId);
          break;
        case "jsonStringify":
          hasJsonStringify = true;
          break;
        case "libCall":
          if (ex.fn === "json.stringify") hasJsonStringify = true;
          break;
        default:
          break;
      }
    };

    if (!e.nodeIndex.forEachTypedNode(fn, visitStmt, visitExpr)) {
      let stmtOrd = 0;
      let exprOrd = 0;
      everyStmtList(fn.body, {
        stmt: (s) => {
          visitStmt(s, stmtOrd++);
          return true;
        },
        expr: (ex) => {
          visitExpr(ex, exprOrd++);
          return true;
        },
      });
    }
    const nodeOrdinals =
      stmtOrdinalParts.length === 0
        ? exprOrdinalParts.join(",")
        : exprOrdinalParts.length === 0
          ? stmtOrdinalParts.join(",")
          : `${stmtOrdinalParts.join(",")},${exprOrdinalParts.join(",")}`;
    return {
      callees,
      classes,
      records,
      unions,
      globals,
      virtuals,
      sourceFiles,
      hasJsonStringify,
      hasLoop,
      hasNew,
      nodeOrdinals,
    };
  }

  private typeHash(t: IrType): string {
    const classes = new Set<string>();
    const records = new Set<string>();
    const unions = new Set<string>();
    this.collectTypeRefs(t, classes, records, unions);
    if (classes.size === 0 && records.size === 0 && unions.size === 0) return typeKey(t);
    const parts: string[] = [typeKey(t)];
    for (const c of sortedStrings(classes)) parts.push(`c:${c}=${this.classHash(c)}`);
    for (const r of sortedStrings(records)) parts.push(`r:${r}=${this.recordHash(r)}`);
    for (const u of sortedStrings(unions)) parts.push(`u:${u}=${this.unionHash(u)}`);
    return blake3Hex(parts.join("\n"));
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
    const fieldHashes: string[] = [];
    for (let i = 0; i < def.fields.length; i++) {
      const f = def.fields[i]!;
      const fInt32 = e.int32Slots.isField(className, f.name) ? 1 : 0;
      const fFinal = e.finalFields.isFinal(className, f.name) ? 1 : 0;
      const fImm = a.immutableFields?.classField(className, f.name) === true ? 1 : 0;
      const fFreshBytes = a.freshBytesFields.has(`${className}\0${f.name}`) ? 1 : 0;
      const fNullable = e.nullableFields.get(className, f.name) !== null ? 1 : 0;
      const fInlineUnion = e.inlineUnions.classField(className, f.name) ? 1 : 0;
      const fCompressed = meta.compressed[i] === true ? 1 : 0;
      fieldHashes.push(
        `${f.name}:${this.typeHash(f.type)}:${fInt32}${fFinal}${fImm}${fFreshBytes}${fNullable}${fInlineUnion}${fCompressed}`,
      );
    }
    const vtableParts: string[] = [];
    const rootSlots = meta.root.slots;
    for (let i = 0; i < rootSlots.length; i++) {
      const slot = rootSlots[i]!;
      const vBorrows = a.virtualBorrows.slot(meta.root.def.name, i);
      const targets = e.virtualTargets.targets(className, slot.method) ?? [];
      const targetParts: string[] = [];
      for (let t = 0; t < targets.length; t++) {
        const impl = targets[t]!;
        targetParts.push(`${impl}:${e.mayThrow.has(impl) ? 1 : 0}`);
      }
      vtableParts.push(
        `${slot.method}=${sortedNumbers(vBorrows).join(",")}|${targetParts.join(",")}`,
      );
    }
    const subtypes = e.shapeHost.classSubtypes(className);
    const holders = e.shapeHost.classHolders(className);
    const inlineTail = e.inlineArrays.classes.get(className);
    const hash = blake3Hex(
      JSON.stringify({
        name: className,
        base: def.base ? this.classHash(def.base) : "",
        runtime: def.runtime === true,
        pre: meta.pre,
        post: meta.post,
        compact: meta.compact,
        tree: meta.tree,
        idInRc: meta.idInRc,
        threadSlot: meta.threadSlot,
        arrayElem: def.arrayElem !== undefined ? this.typeHash(def.arrayElem) : "",
        traced: e.tracedShapes.has(`object:${className}`),
        published: e.publishedTypes?.classGuarded(className) === true,
        subtypes,
        holders,
        inlineTail: inlineTail ?? null,
        localCaptures: def.localCaptures !== undefined,
        fields: fieldHashes,
        vtable: vtableParts,
      }),
    );
    this.activeClasses.delete(className);
    this.classHashMemo.set(className, hash);
    return hash;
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
    const views = e.shapeHost.recordViews;
    const fieldParts: string[] = [];
    for (let i = 0; i < shape.fields.length; i++) {
      const f = shape.fields[i]!;
      const fImm = a.immutableFields?.recordField(shapeId, f.name) === true ? 1 : 0;
      const fInline = e.recordFieldInline(shapeId, f.name) ? 1 : 0;
      const fPartialMissing = views?.partialMissing(shapeId, f.name) === true ? 1 : 0;
      fieldParts.push(
        `${f.name}:${f.optional === true ? 1 : 0}:${this.typeHash(f.type)}:${fImm}${fInline}${fPartialMissing}`,
      );
    }
    const hash = blake3Hex(
      JSON.stringify({
        id: shapeId,
        tuple: shape.tuple === true,
        freezable: shape.freezable === true,
        indexValue: shape.indexValue !== undefined ? this.typeHash(shape.indexValue) : "",
        traced: e.tracedShapes.has(`record:${shapeId}`),
        shapeNumber: e.nullableUnions.shapeNumber(shapeId),
        published: e.publishedTypes?.recordGuarded(shapeId) === true,
        protoOverride: e.prototypeOverrideShapes.has(shapeId),
        viewTarget: a.recordViewTargets?.has(shapeId) === true,
        viewSources: views !== undefined ? views.sources(shapeId) : [],
        partialTarget: views?.partialTargets.has(shapeId) === true,
        partialSource: views?.partialSources.has(shapeId) === true,
        markedView: views?.marked.has(shapeId) === true,
        fields: fieldParts,
      }),
    );
    this.activeRecords.delete(shapeId);
    this.recordHashMemo.set(shapeId, hash);
    return hash;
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
    const arms: string[] = [];
    for (let i = 0; i < def.arms.length; i++) arms.push(this.typeHash(def.arms[i]!));
    const single = e.nullableUnions.single(unionId);
    const hash = blake3Hex(
      JSON.stringify({
        id: unionId,
        arms,
        traced: e.tracedUnions.has(unionId),
        nullable: e.nullableUnions.has(unionId),
        single: single !== null ? typeKey(single.arm) : "",
        boxed: e.boxedUnionsById.has(unionId),
        recordUnion: recordUnionLayoutKey(e.recordUnionLayouts.get(unionId)),
      }),
    );
    this.activeUnions.delete(unionId);
    this.unionHashMemo.set(unionId, hash);
    return hash;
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
    const u64 = e.uint64Globals.get(globalId);
    const constTable = e.constantNumericTables.get(globalId);
    const hash = blake3Hex(
      JSON.stringify({
        id: globalId,
        name: g.name,
        type: this.typeHash(g.type),
        mutable: g.mutable,
        tdz: g.tdz === true,
        initFlag: g.initFlag ?? "",
        stable: e.stableGlobals.has(globalId),
        immortal: e.immortalGlobals.has(globalId),
        u64: u64 === undefined ? "none" : u64 === null ? "dyn" : u64.toString(),
        int32Global: e.int32Slots.facts("").locals?.(globalId) !== null && e.int32Slots.facts("").locals?.(globalId) !== undefined,
        int32Array: e.int32Slots.int32Arrays.has(`\0${globalId}`),
        constTable: constTable !== undefined ? constTable.values.length : -1,
        multiWriter: a.multiWriterGlobals.has(globalId),
        jsonSourced: a.jsonSourceTaint.global.has(globalId),
      }),
    );
    this.globalHashMemo.set(globalId, hash);
    return hash;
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
    const paramParts: string[] = [];
    for (let i = 0; i < fn.params.length; i++) {
      const p = fn.params[i]!;
      paramParts.push(
        `${this.typeHash(p.type)}:${p.byRef ?? ""}:${p.constLength ?? -1}`,
      );
    }
    const captureParts: string[] = [];
    if (fn.captures !== undefined) {
      for (let i = 0; i < fn.captures.length; i++) {
        captureParts.push(this.typeHash(fn.captures[i]!.type));
      }
    }
    const borrowed = e.callLifetimes.borrowed.get(calleeName);
    const projected = e.callLifetimes.parameters.get(calleeName);
    const lentStrings = e.lendingFacts.strings.get(calleeName);
    const valSlots = e.valueCaptures.slots(calleeName);
    const lazyStable = e.lazyCaptures.stableCaptures(calleeName);
    const constCbs = e.constantCallbacks.get(calleeName);
    const resultEntry = e.fnByName.has(resultEntryName(calleeName));
    const calleeInt32Ret = e.int32Slots.facts(calleeName).call?.(calleeName);
    const calleeBodyCalls = this.allLoopInlineBodyCalls.get(calleeName);
    const hash = blake3Hex(
      JSON.stringify({
        name: calleeName,
        params: paramParts,
        ret: this.typeHash(fn.returnType),
        captures: captureParts,
        async: fn.async === true,
        generator: fn.generator !== undefined,
        jsEntry: fn.jsEntry !== undefined,
        tier: fn.tier ?? "",
        mayThrow: e.mayThrow.has(calleeName),
        unwindAbi: e.unwindAbi.has(calleeName),
        borrowedReturn: e.borrowedReturns.has(calleeName),
        bytesHeaderMutator: e.bytesHeaderMutators.has(calleeName),
        int32Abi: int32AbiKey(e.int32Abis.get(calleeName)),
        int32Ret: calleeInt32Ret !== undefined && calleeInt32Ret !== null ? `${calleeInt32Ret.min}..${calleeInt32Ret.max}` : "",
        borrowed: borrowed !== undefined ? sortedNumbers(borrowed) : [],
        projected: projected !== undefined ? sortedNumbers(projected) : [],
        refEffects: e.referenceEffects.functions.has(calleeName),
        loopInlineTarget: this.allLoopInlineTargets.has(calleeName),
        loopInlineBodyCalls: calleeBodyCalls !== undefined ? sortedStrings(calleeBodyCalls) : [],
        inlineHint: e.inlineHintClosures.has(calleeName),
        lentStrings: lentStrings !== undefined ? sortedNumbers(lentStrings) : [],
        valSlots: sortedNumbers(valSlots),
        lazyStable: sortedStrings(lazyStable),
        constCbs: constCbs !== undefined ? sortedStringMapEntries(constCbs) : [],
        integerClone: e.integerClones.members.has(calleeName),
        resultEntry,
        recordUnionProd: recordUnionLayoutKey(e.recordUnionProducers.get(calleeName)),
        checkFree: e.checkFreeFunctions.has(calleeName),
        exported: e.exportedFunctions.has(calleeName),
        columnLoan: e.columnLoans.has(calleeName),
        exportInto: e.exportIntoFunctions.has(calleeName),
        jsonReturns: a.jsonSourceTaint.returns.has(calleeName),
      }),
    );
    this.calleeHashMemo.set(calleeName, hash);
    return hash;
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
    const refs = this.projectFunctionRefs(fn);

    // Layer 2: own IR + origin + frame names + proof facts + line-start tables.
    const origin =
      e.targetOptions.sourceOrigins === true || e.targetOptions.artifactOrigins !== undefined
        ? (e.sourceOriginOf(fn) ?? "")
        : "";
    const frameName = e.stackTraces ? (e.frameNameOf(fn) ?? "") : "";
    const frameFlags = e.frameCaptureFlags(fn.name);
    const factsId = this.factsIdentityOf(fn.loc.file);
    const sourceDigests: string[] = [];
    if (this.needsSourceLineTables) {
      for (const file of sortedStrings(refs.sourceFiles)) {
        sourceDigests.push(`${file}=${this.sourceDigestOf(file)}`);
      }
    }

    // Layer 3: projected analysis slice for `fn` + referenced callees/types/globals.
    const int32Facts = e.int32Slots.facts(fn.name);
    const int32Params: string[] = [];
    if (int32Facts.params !== undefined) {
      for (const [k, range] of int32Facts.params) {
        int32Params.push(`${k}:${range.min}..${range.max}`);
      }
      int32Params.sort();
    }
    const fnInt32Arrays = this.int32ArraysByFn.get(fn.name) ?? [];
    const fnCheckedInt32Arrays = this.checkedInt32ArraysByFn.get(fn.name) ?? [];

    const borrowed = e.callLifetimes.borrowed.get(fn.name);
    const bindings = e.callLifetimes.bindings.get(fn.name);
    const projectedParams = e.callLifetimes.parameters.get(fn.name);
    const projectedLocals = e.callLifetimes.projectedLocals.get(fn.name);
    const stableLocals = e.callLifetimes.locals.get(fn.name);
    const genParams = e.callLifetimes.generatorParameters.get(fn.name);
    const copiedLocals = e.callLifetimes.copiedLocals.get(fn.name);
    const copiedEntries: string[] = [];
    if (copiedLocals !== undefined) {
      for (const [k, v] of copiedLocals) copiedEntries.push(`${k}=${v.join(",")}`);
      copiedEntries.sort();
    }
    const walkBorrows = e.walkBorrowsByFunction.get(fn.name);
    const rebound = e.reboundByFunction.get(fn.name);
    const initBindings = e.initializerBindings.get(fn.name);
    const constCbs = e.constantCallbacks.get(fn.name);
    const treeBorrows = a.treeBorrows?.get(fn.name);
    const frameEscLocals = refs.hasNew ? e.frameEscapes?.locals(fn) : undefined;
    const valSlots = e.valueCaptures.slots(fn.name);
    const valPlain = e.valueCaptures.plain(fn);
    const lazyStable = e.lazyCaptures.stableCaptures(fn.name);
    const lazyParams = e.lazyCaptures.parameters(fn);
    const lentStrs = e.lendingFacts.strings.get(fn.name);
    const ownInt32Ret = int32Facts.call?.(fn.name);
    const ownBodyCalls = this.allLoopInlineBodyCalls.get(fn.name);

    const calleeParts: string[] = [];
    for (const c of sortedStrings(refs.callees)) {
      let entry = `${c}=${this.calleeHash(c)}`;
      if (refs.hasLoop) {
        const calleeFn = e.fnByName.get(c);
        if (calleeFn !== undefined && e.speculationContext().inlinable?.(c) !== undefined) {
          entry += `|inl:${this.functionDigestOf(calleeFn) ?? ""}`;
        }
      }
      calleeParts.push(entry);
    }
    const classParts: string[] = [];
    for (const c of sortedStrings(refs.classes)) classParts.push(`${c}=${this.classHash(c)}`);
    const recordParts: string[] = [];
    for (const r of sortedStrings(refs.records)) recordParts.push(`${r}=${this.recordHash(r)}`);
    const unionParts: string[] = [];
    for (const u of sortedStrings(refs.unions)) unionParts.push(`${u}=${this.unionHash(u)}`);
    const globalParts: string[] = [];
    for (const g of sortedStrings(refs.globals)) globalParts.push(`${g}=${this.globalHash(g)}`);
    const virtualParts: string[] = [];
    for (const v of sortedStrings(refs.virtuals)) {
      const sep = v.indexOf("\0");
      const cls = v.slice(0, sep);
      const method = v.slice(sep + 1);
      const targets = e.virtualTargets.targets(cls, method) ?? [];
      const tHashes: string[] = [];
      for (let i = 0; i < targets.length; i++) tHashes.push(this.calleeHash(targets[i]!));
      virtualParts.push(`${cls}.${method}=${tHashes.join(",")}`);
    }

    const jsonLocal = refs.hasJsonStringify ? a.jsonSourceTaint.local.get(fn.name) : undefined;
    const jsonParams = refs.hasJsonStringify ? a.jsonSourceTaint.params.get(fn.name) : undefined;

    const payload = JSON.stringify({
      g: this.globalBasisHash,
      ir: ownDigest,
      origin,
      frameName,
      frameFlags,
      factsId,
      sourceDigests,
      nodeOrdinals: refs.nodeOrdinals,
      own: {
        mayThrow: e.mayThrow.has(fn.name),
        unwindAbi: e.unwindAbi.has(fn.name),
        stackCheck: e.stackChecks?.has(fn.name) === true,
        workerPoll: e.workerEntryPolls?.has(fn.name) === true,
        unframed: e.unframedFunctions.has(fn.name),
        checkFree: e.checkFreeFunctions.has(fn.name),
        bytesHeaderMutator: e.bytesHeaderMutators.has(fn.name),
        borrowedReturn: e.borrowedReturns.has(fn.name),
        inlineHint: e.inlineHintClosures.has(fn.name),
        ctor: e.constructorFunctions.has(fn.name),
        int32Abi: int32AbiKey(e.int32Abis.get(fn.name)),
        int32Ret: ownInt32Ret !== undefined && ownInt32Ret !== null ? `${ownInt32Ret.min}..${ownInt32Ret.max}` : "",
        int32Params,
        fnInt32Arrays,
        fnCheckedInt32Arrays,
        borrowed: borrowed !== undefined ? sortedNumbers(borrowed) : [],
        bindings: bindings !== undefined ? sortedStrings(bindings) : [],
        projectedParams: projectedParams !== undefined ? sortedNumbers(projectedParams) : [],
        projectedLocals: projectedLocals !== undefined ? sortedStrings(projectedLocals) : [],
        stableLocals: stableLocals !== undefined ? sortedStrings(stableLocals) : [],
        genParams: genParams !== undefined ? sortedStrings(genParams) : [],
        copiedEntries,
        walkBorrows: walkBorrows !== undefined ? sortedStrings(walkBorrows) : [],
        rebound: rebound !== undefined ? sortedStrings(rebound) : [],
        initBindings: initBindings ?? [],
        constCbs: constCbs !== undefined ? sortedStringMapEntries(constCbs) : [],
        treeBorrows: treeBorrows !== undefined ? sortedStrings(treeBorrows) : [],
        frameEscLocals: frameEscLocals !== undefined ? sortedStrings(frameEscLocals) : [],
        valSlots: sortedNumbers(valSlots),
        valPlain: sortedStrings(valPlain),
        lazyStable: sortedStrings(lazyStable),
        lazyParams: sortedStrings(lazyParams),
        lentStrs: lentStrs !== undefined ? sortedNumbers(lentStrs) : [],
        refEffects: e.referenceEffects.functions.has(fn.name),
        loopInlineTarget: this.allLoopInlineTargets.has(fn.name),
        loopInlineBodyCalls: ownBodyCalls !== undefined ? sortedStrings(ownBodyCalls) : [],
        jsonForced: refs.hasJsonStringify ? a.jsonSourceTaint.forced.has(fn.name) : false,
        jsonLocal: jsonLocal !== undefined ? sortedStrings(jsonLocal) : [],
        jsonParams: jsonParams !== undefined ? sortedNumbers(jsonParams) : [],
      },
      callees: calleeParts,
      classes: classParts,
      records: recordParts,
      unions: unionParts,
      globals: globalParts,
      virtuals: virtualParts,
    });
    return blake3Hex(payload);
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
 * using `emitter`'s chunk-capture mode. */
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
  const chunkBytes = encodeChunkResult(emitter.chunkResult());
  return { defText, chunkBytes };
}

/** Composes `entries` (each a self-contained per-function chunk in exact run
 * order) into one combined `CachedRunEntry` without re-emitting LLVM IR. */
function composeRunEntry(
  emitter: LlEmitter,
  combinedKeyHex: string,
  entries: readonly CachedFnEntry[],
  baseLocations: LlEmitter["locations"],
): CachedRunEntry {
  emitter.beginChunkCapture(baseLocations);
  const defs = new Array<string>(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const rename = emitter.mergeChunk(decodeChunkResult(entry.chunkBytes));
    defs[i] = rename(entry.defText);
  }
  const chunkBytes = encodeChunkResult(emitter.chunkResult());
  return { combinedKeyHex, defs, chunkBytes };
}

function encodeWorkerMissPacket(
  indices: readonly number[],
  defs: readonly string[],
  chunks: readonly Uint8Array[],
): Uint8Array {
  const w = new IrWriter();
  w.length(indices.length);
  for (let i = 0; i < indices.length; i++) {
    w.num(indices[i]!);
    w.str(defs[i]!);
    w.blob(chunks[i]!);
  }
  return w.finish();
}

function decodeWorkerMissPacket(
  bytes: Uint8Array,
): readonly { readonly fnIndex: number; readonly defText: string; readonly chunkBytes: Uint8Array }[] {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const r = new IrReader(buf);
  const count = r.length();
  const out: { readonly fnIndex: number; readonly defText: string; readonly chunkBytes: Uint8Array }[] =
    new Array(count);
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
    const captured = captureSingleFunction(worker, functions[fnIdx]!, baseLocations, ctx.trackParking);
    defs[i - start] = captured.defText;
    chunks[i - start] = captured.chunkBytes;
    relieveHeapPressure();
  }
  return encodeWorkerMissPacket(slice, defs, chunks);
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
        results.set(idx, captureSingleFunction(emitter, functions[idx]!, baseLocations, trackParking));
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
): string[] | null {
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
  const keyMs = performance.now() - tKey0;

  // Partition `mod.functions` into maximal contiguous runs sharing one source
  // file and cacheability so every `mergeChunk` replays in exact `mod.functions` order.
  const runs: ContiguousRun[] = [];
  for (let i = 0; i < functions.length; ) {
    const key = fnKeys[i]!;
    const fileKey = functions[i]!.loc.file;
    if (key === null) {
      runs.push({ fileKey, start: i, end: i + 1, cacheable: false, combinedKeyHex: "" });
      i++;
      continue;
    }
    let end = i + 1;
    while (end < functions.length && fnKeys[end] !== null && functions[end]!.loc.file === fileKey) {
      end++;
    }
    const combinedKeyHex =
      end - i >= 2
        ? blake3Hex(
            functions
              .slice(i, end)
              .map((fn, offset) => `${fn.name}\0${fnKeys[i + offset]!}`)
              .join("\n"),
          )
        : "";
    runs.push({ fileKey, start: i, end, cacheable: true, combinedKeyHex });
    i = end;
  }

  // Load each referenced file's cache entry at most once.
  const tRead0 = performance.now();
  const loadedFiles = new Map<string, CachedFileData>();
  const dirtyFiles = new Set<string>();
  for (let r = 0; r < runs.length; r++) {
    const run = runs[r]!;
    if (!run.cacheable || loadedFiles.has(run.fileKey)) continue;
    const loaded = readCachedFile(cacheDir, run.fileKey);
    loadedFiles.set(run.fileKey, loaded ?? { fns: new Map(), runs: new Map() });
  }
  const readMs = performance.now() - tRead0;

  // Classify every run and function as run-hit, fn-hit, or miss.
  const runHits = new Map<number, CachedRunEntry>();
  const fnHits = new Map<number, CachedFnEntry>();
  const missIndices: number[] = [];
  let runHitFnCount = 0;
  let fnHitCount = 0;
  let uncacheableCount = 0;

  for (let r = 0; r < runs.length; r++) {
    const run = runs[r]!;
    if (!run.cacheable) {
      uncacheableCount += run.end - run.start;
      for (let i = run.start; i < run.end; i++) missIndices.push(i);
      continue;
    }
    const fileData = loadedFiles.get(run.fileKey)!;
    if (run.end - run.start >= 2) {
      const hitRun = fileData.runs.get(run.combinedKeyHex);
      if (hitRun !== undefined && hitRun.defs.length === run.end - run.start) {
        runHits.set(r, hitRun);
        runHitFnCount += run.end - run.start;
        continue;
      }
    }
    for (let i = run.start; i < run.end; i++) {
      const fn = functions[i]!;
      const cached = fileData.fns.get(fn.name);
      if (cached !== undefined && cached.keyHex === fnKeys[i]!) {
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
  const freshCaptured = new Map<number, { readonly defText: string; readonly chunkBytes: Uint8Array }>();

  if (missIndices.length > 0) {
    const workers = emitter.targetOptions.functionWorkers ?? 1;
    const workerResults =
      !verify &&
      missIndices.length >= workerMinFns &&
      workers >= 2 &&
      parallelWorkersAvailable()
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
    const run = runs[r]!;
    if (!run.cacheable || runHits.has(r)) continue;
    const fileData = loadedFiles.get(run.fileKey)!;
    const runEntries: CachedFnEntry[] = [];
    for (let i = run.start; i < run.end; i++) {
      const fn = functions[i]!;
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
      fileData.fns.set(fn.name, entry);
      dirtyFiles.add(run.fileKey);
      runEntries.push(entry);
    }
    if (run.end - run.start >= 2) {
      const composed = composeRunEntry(emitter, run.combinedKeyHex, runEntries, baseLocations);
      fileData.runs.set(run.combinedKeyHex, composed);
      runHits.set(r, composed);
      dirtyFiles.add(run.fileKey);
    }
  }

  // SCRIPTC_EMIT_VERIFY=1: re-emit every hit fresh and assert exact byte-for-byte parity.
  if (verify) {
    for (let r = 0; r < runs.length; r++) {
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
  const fnDefs: string[] = new Array<string>(functions.length);
  for (let r = 0; r < runs.length; r++) {
    const run = runs[r]!;
    const hitRun = runHits.get(r);
    if (hitRun !== undefined) {
      const rename = emitter.mergeChunk(decodeChunkResult(hitRun.chunkBytes));
      for (let offset = 0; offset < hitRun.defs.length; offset++) {
        const idx = run.start + offset;
        const def = rename(hitRun.defs[offset]!);
        emitter.fnDefText.set(functions[idx]!.name, def);
        fnDefs[idx] = def;
      }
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
      const rename = emitter.mergeChunk(decodeChunkResult(chunkBytes));
      const def = rename(defText);
      emitter.fnDefText.set(functions[i]!.name, def);
      fnDefs[i] = def;
    }
  }
  const mergeMs = performance.now() - tMerge0;

  // Persist dirty per-file cache entries atomically, pruning stale functions
  // and runs no longer present in the current build so cache files stay bounded.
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
      const liveFns = liveFnsByFile.get(fileKey);
      const liveRuns = liveRunsByFile.get(fileKey);
      const prunedFns = new Map<string, CachedFnEntry>();
      if (liveFns !== undefined) {
        for (const [k, v] of data.fns) if (liveFns.has(k)) prunedFns.set(k, v);
      }
      const prunedRuns = new Map<string, CachedRunEntry>();
      if (liveRuns !== undefined) {
        for (const [k, v] of data.runs) if (liveRuns.has(k)) prunedRuns.set(k, v);
      }
      writeCachedFile(cacheDir, fileKey, { fns: prunedFns, runs: prunedRuns });
    }
  }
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
