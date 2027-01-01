/** Embeddable C-ABI entrypoint for running scriptc's borrowed-program frontend,
 * IR lowering, contract verification, and LLVM IR emission inside a host
 * process (Go, Rust, C, or STS) without spawning Node.js or tsc-ts.
 *
 * One call runs the whole pipeline (`scriptcEmbedLowerBorrowed`). A host that
 * runs its own passes over the IR calls the two phases instead: the lowering
 * phase answers a lowered IR (`scriptcEmbedLowerIrBorrowed`), and the emission
 * phase takes one back (`scriptcEmbedEmitIr`). The whole pipeline is those
 * two phases with nothing between them.
 *
 * Metadata is returned as compact UTF-8 JSON (`scriptcEmbedCopyMeta`), and
 * emitted LLVM IR parts are streamed directly into caller-owned memory
 * (`scriptcEmbedCopyLlvmAt`) with zero intermediate concatenation copies. */
import { isAbsolute, join } from "node:path";
import { isMainThread, SHARE_ENV } from "node:worker_threads";
import { externalBytesView } from "@scriptc/experimental";
import type { Int32 } from "@scriptc/types";
import { borrowTs7Program } from "../frontend/ts7/program-host.js";
import {
  borrowFrontend,
  runFrontend,
  type Frontend,
  type ProgramLoader,
} from "../frontend/pipeline.js";
import { borrowModuleResolution, type BorrowedModuleResolver } from "../frontend/program.js";
import {
  clearNpmStaticCaches,
  setNpmStaticPackages,
  setProgramDefines,
} from "../frontend/npm-static.js";
import { setStdlibModuleRedirects } from "../frontend/builtin-modules.js";
import {
  clearResolveCaches,
  setProjectPathMappings,
  setProjectRealm,
} from "../frontend/resolve.js";
import { clearShapeInferenceCaches, resetShapeOverlay } from "../frontend/shape-inference/index.js";
import { clearShapeAnalyzeCaches } from "../frontend/shape-inference/analyze.js";
import { clearBundledCjsCaches } from "../frontend/npm-static-bundled-cjs.js";
import { clearTscCodeCaches } from "../frontend/tsc-codes.js";
import { clearProvenanceRegistry } from "../frontend/provenance-registry.js";
import { clearWorkspaceRegistryCaches } from "../frontend/workspace-registry.js";
import { clearPackageShimCaches, configurePackageShims } from "../frontend/package-shims.js";
import { clearTypeMapperCaches } from "../frontend/type-mapper.js";
import { resetLoweringBudget } from "../frontend/lowering/lower-exprs.js";
import { clearProjectConfigCache } from "../project-config.js";
import { Ts7ResidentAstCache } from "../frontend/ts7/session.js";
import { clearTypePatchesLayer, configureTypePatches } from "../frontend/type-patches/layer.js";
import { resetDeclBoundaryOrigins } from "../frontend/decl-projection.js";
import { resetDeclOriginVersions } from "../frontend/lowering/decl-origin.js";
import { resetIslandSubclasses } from "../node-islands/boundary.js";
import { resetTypedRetryFirstAttempts } from "../frontend/lowering/lower-functions.js";
import { resetVoidInitializerCasts } from "../frontend/js-void-initializers.js";
import { clearLibDiagnosticsCaches } from "../frontend/ts7/lib-diagnostics.js";
import { clearScriptcConditionCache } from "../frontend/scriptc-condition.js";
import { markFrontendInputsUnstable } from "../frontend/input-tracker.js";
import { frontendDisposed, setFrontendDisposedHook } from "../frontend/dispose-hook.js";
import { FrontendServices } from "../frontend/services.js";
import { clearBackendWeakMaps, lowRegionTarget } from "../backend/llvm/emitter.js";
import {
  finishLoweredContracts,
  lowerToValidatedIr,
  type LowerToValidatedIrResult,
  type LoweredUnits,
  type LoweringUnits,
} from "../phases/lower.js";
import { emitLoweredIrTextParts, readLoweredIr } from "../phases/emit.js";
import { isFileTextPart, readPartBytes, releaseTextParts, type TextPart } from "../text-parts.js";
import {
  contractsDigest,
  encodeLoweredIr,
  type LoweredIrDiagnostic,
  type LoweringIdentity,
} from "../phases/lowered-ir.js";
import {
  stdlibOverrideLibSymbols,
  stdlibOverridesCacheKey,
  type StdlibOverrides,
} from "../stdlib-overrides.js";
import { directoryUnitEntries, type UnitEntries } from "../frontend/lowering/unit-reuse.js";
import { IR_VERSION } from "../ir/serialize.js";
import { IR_CODEC_LAYOUT } from "../ir/codec.generated.js";
import { initBodySymbols } from "../backend/llvm/emit-module.js";
import { clearDtsPathCaches, setDeclarationRoot } from "../frontend/dts-paths.js";
import { clearNodeIndexCaches, invalidateNodeIndex } from "../ir/node-index.js";
import { clearCjsExportCaches, clearStrictPrologueCache } from "../frontend/program.js";
import { clearArgumentsUsageCache } from "../frontend/arguments-usage.js";
import { clearBindingSourceCaches } from "../frontend/lowering/binding-sources.js";
import { clearBuiltinMemberReaderCaches } from "../frontend/lowering/builtin-member-readers.js";
import { clearValueExportBindingCaches } from "../frontend/lowering/lower-stmts.js";
import { clearWidthCopyCaches } from "../frontend/lowering/width-copies.js";
import { clearUnitJournalWeakMaps } from "../frontend/lowering/unit-journal.js";
import { clearLowerModulesWeakMaps } from "../frontend/lowering/lower-modules.js";
import { loadFfiProfile, type FfiFunction } from "../ffi/ffi-manifest.js";
import { NATIVE_TARGETS, selectNativeTarget, type NativeTargetSpec } from "../backend/targets.js";
import { LIB_RUNTIME_SOURCES } from "../backend/native/runtime-sources.js";
import { blake3, blake3Hex } from "../blake3.js";
import { declaresRuntimeSymbol } from "../executable/prepare.js";
import { moduleLibAsyncSurface } from "../library/ir-policy.js";
import { SourceLocations } from "../backend/source-locations.js";
import {
  libAsyncSurfaceDiag,
  type ScrDiagnostic,
  type ScrDiagnosticCauseRole,
} from "../diagnostics/diagnostic.js";
import type { IrModule, IrWrittenSource, SrcLoc } from "../ir/ir.js";
import type { LowerOptions } from "../frontend/lowering/lowerer.js";
import { moduleRuntimeFeatures, type RuntimeFeatures } from "../ir/runtime-features.js";
import type {
  AccessSite,
  ByteSearchFact,
  EntryFact,
  EntryRequirements,
  FactsRefusal,
  FunctionFacts,
  FunctionSite,
  LoopSite,
  ModuleFacts,
  Placement,
  ProvenFacts,
  SourceBytes,
} from "../contracts/facts.js";
import type { Ts7ProjectCompilerOptions, Ts7ReportedProjectData } from "../frontend/ts7/session.js";
import {
  decodeVerifiedEmbedLowerRequestAt,
  encodeEmbedLowerMetaFrame,
  verifyEmbedLowerRequestFrameAt,
  type EmbedCompilerOptions as Vo1EmbedCompilerOptions,
  type EmbedKeyValue as Vo1EmbedKeyValue,
  type EmbedLowerDiag as Vo1EmbedLowerDiag,
  type EmbedLowerDiagCause as Vo1EmbedLowerDiagCause,
  type EmbedLowerMeta as Vo1EmbedLowerMeta,
  type EmbedLowerRequest as Vo1EmbedLowerRequest,
} from "./embed_lower_vo1.gen.js";

declare function scriptcEmbedQueryLen(method: string, payload: Uint8Array, len: number): number;
declare function scriptcEmbedQueryCopy(dst: Uint8Array, len: number): number;
declare function scriptcEmbedQueryViewPtr(): bigint;
declare function scriptcEmbedResolveModule(
  from: string,
  spec: string,
  kind: string,
  dst: Uint8Array,
  cap: number,
): number;
declare function scriptcEmbedReadPackageJson(path: string, dst: Uint8Array, cap: number): number;
declare function scriptcEmbedFactsModuleLen(
  file: string,
  digest: Uint8Array,
  digestLen: number,
): number;
declare function scriptcEmbedFactsModuleCopy(dst: Uint8Array, len: number): number;
declare function scriptcEmbedRuntimeDigestCopy(dst: Uint8Array, cap: number): number;
declare function scriptcEmbedCompilerDigestCopy(dst: Uint8Array, cap: number): number;
declare function scriptcEmbedUnitLen(name: string): number;
declare function scriptcEmbedUnitCopy(dst: Uint8Array, len: number): number;
declare function scriptcEmbedUnitPut(name: string, bytes: Uint8Array, len: number): number;
declare function scriptcEmbedCollectCycles(): void;

let embedDisposedHookInstalled = false;
function ensureEmbedDisposedHook(): void {
  if (embedDisposedHookInstalled) return;
  embedDisposedHookInstalled = true;
  setFrontendDisposedHook(() => {
    resetEmbedFrontendCaches();
  });
}

/** Bounded resident AstFile cache shared across borrowed embed builds. Holds
 * only immutable AstFile instances (zero references to Ts7Session,
 * CheckerFacade, or Lowerer) keyed by (canonicalPath, parseOptionsKey) and
 * validated against host-supplied fileDigests + Protocol-10 sourceFileId. */
const residentAstCache = new Ts7ResidentAstCache();

/** Compact materialized child AST nodes only when the resident cache nears its
 * wire-byte budget (75% of the 256 MiB cap), instead of discarding all parsed
 * ASTs between back-to-back builds. */
const RESIDENT_AST_COMPACT_WATERMARK_BYTES = 192 * 1024 * 1024;

/** Compacts unpinned AstFiles held in the embed resident AST cache (for idle
 * memory trimming outside the hot build loop). */
export function compactResidentAstCache(): void {
  residentAstCache.compactAll();
}

/** Evicts and disposes every AstFile held in the embed resident AST cache. */
export function clearResidentAstCache(): void {
  residentAstCache.clear();
}

/** Where a request keeps lowered units between calls: a directory, by its
 * absolute path, or the host's own storage behind the unit callbacks.
 * Exactly one is named. */
interface EmbedUnitStoreRequest {
  readonly directory?: string;
  readonly host?: boolean;
}

interface EmbedLowerRequest {
  readonly entryPath: string;
  readonly snapshotId: number;
  readonly project: Ts7ReportedProjectData;
  readonly keepExports: boolean;
  readonly ltoExports: boolean;
  readonly exportInit: string;
  readonly supportClosure?: boolean;
  readonly threadInstances?: boolean;
  readonly target?: string;
  readonly wasmFreestanding?: boolean;
  readonly artifactOrigins: boolean;
  readonly ffiProfilePath: string;
  readonly declarationRoot?: string;
  readonly define?: Readonly<Record<string, string>>;
  readonly stdlibOverrides?: StdlibOverrides;
  readonly emitWorkers?: number;
  /** Reuse lowered units across calls (frontend/lowering/unit-reuse.ts).
   * Absent: every unit is lowered and none is kept. The request is the only
   * input that selects a store; no environment variable does. */
  readonly unitStore?: EmbedUnitStoreRequest | null;
  /** Skip TypeScript `getGlobalDiagnostics` RPC calls during preflight when the
   * caller already validated the program or passed `--no-check`. Default false
   * preserves all existing CLI/test contracts. */
  readonly skipGlobalDiagnostics?: boolean;
  /** Skip TypeScript `getSemanticDiagnostics` RPC calls during preflight when the
   * caller already validated the program or passed `--no-check`. Default false
   * preserves all existing CLI/test contracts. */
  readonly skipSemanticDiagnostics?: boolean;
  /** Optional precomputed content digests (fileName -> digest hex) supplied by
   * the host so incremental unit reuse hashes declaration files without
   * issuing `getSourceFile` RPCs for every `.d.ts` file. */
  readonly fileDigests?: Readonly<Record<string, string>>;
}

export interface EmbedLowerDiagCause {
  readonly role: ScrDiagnosticCauseRole;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly endLine?: number;
  readonly endColumn?: number;
  readonly symbol?: string;
  readonly detail: string;
}

export interface EmbedLowerDiag {
  readonly code: string;
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly endLine?: number;
  readonly endColumn?: number;
  readonly hint?: string;
  readonly causes?: readonly EmbedLowerDiagCause[];
}

interface EmbedLowerTimings {
  readonly frontendMs: number;
  readonly lowerMs: number;
  readonly validateMs: number;
  readonly contractsMs: number;
  readonly emitLlvmMs: number;
  readonly supportMs: number;
  /** scriptcEmbedLowerIrBorrowed only: encoding the lowered IR. */
  readonly irCodecMs?: number;
}

interface EmbedLowerMeta {
  readonly ok: boolean;
  readonly initBodies: readonly string[];
  readonly llvmTriple: string;
  readonly jsObjectModel?: boolean;
  readonly supportSources: readonly string[];
  readonly supportFlags: readonly string[];
  readonly runtimeDigest: string;
  readonly diagnostics: readonly EmbedLowerDiag[];
  readonly error: string;
  readonly timings?: EmbedLowerTimings;
  /** scriptcEmbedLowerIrBorrowed only: the IR version and codec layout of
   * the lowered IR, which only the same compiler release reads. */
  readonly ir?: { readonly version: number; readonly layout: string };
  /** With the request's `unitStore`: how many units applied a stored record,
   * how many the call lowered, and the emitted-function names of those. */
  readonly units?: LoweredUnits;
}

let cachedRuntimeSrcDigest: string | null = null;
function getRuntimeSrcDigest(): string {
  if (cachedRuntimeSrcDigest !== null) return cachedRuntimeSrcDigest;
  const buf = new Uint8Array(128);
  const n = scriptcEmbedRuntimeDigestCopy(buf, buf.length);
  cachedRuntimeSrcDigest = n > 0 ? Buffer.from(buf.buffer, buf.byteOffset, n).toString("utf8") : "";
  return cachedRuntimeSrcDigest;
}

// Mirrors libraryRuntimeBuild unit order and flags 1-for-1.
function collectSupportClosurePlan(
  features: RuntimeFeatures,
  platform: string,
  isMusl: boolean,
  runtimeCompileDefines: readonly string[],
  threadInstances: boolean,
): { readonly sources: string[]; readonly flags: string[] } {
  const seen = new Set<string>();
  const sources: string[] = [];
  const add = (name: string): void => {
    if (!seen.has(name)) {
      seen.add(name);
      sources.push(name);
    }
  };
  for (let i = 0; i < LIB_RUNTIME_SOURCES.length; i += 1) {
    add(LIB_RUNTIME_SOURCES[i]!);
  }
  if (platform === "win32") add("scr_win.c");
  if (isMusl) add("scr_musl.c");
  if (features.assert || features.symbol) add("scr_assert.c");
  if (features.inspect || features.assertIfErrorDyn) {
    add("scr_inspect.c");
    add("scr_console_native.c");
    add("scr_util_style.c");
  }
  if (features.symbol) add("scr_symbol.c");
  if (features.assert && features.bigint) add("scr_bigint_assert.c");
  if (features.emitter) {
    add("scr_events_emitter.c");
    add("scr_dyn_handle.c");
  }
  if (features.dynInvoke) add("scr_dyn_invoke.c");
  if (features.dynInvoke && features.dynBuffer) add("scr_bytes_dyn.c");
  if (features.dynTier) {
    add("scr_js_value.c");
    add("scr_js_object.c");
  }
  if (features.hostAbsentGlobals) add("scr_global_host_absent.c");
  if (features.mutableBuffers) add("scr_js_buffers.c");
  if (features.x509) add("scr_x509.c");
  if (features.copying) add("scr_copying.c");
  if (features.recordSourceGet) add("scr_record_source_get.c");
  if (features.arrJoinStr) add("scr_arr_join_str.c");
  if (features.declAdopt) add("scr_decl_adopt.c");
  if (features.classTestPrototype) add("scr_dyn_class_test.c");

  const flags: string[] = [
    "-std=c11",
    ...runtimeCompileDefines.map((define) => "-D" + define),
    "-O2",
    ...(platform === "linux" ? ["-ffunction-sections", "-fdata-sections"] : []),
    "-fno-math-errno",
    "-fno-strict-aliasing",
    "-Wno-deprecated-declarations",
    "-DSCR_LIB",
    ...(threadInstances ? ["-DSCR_THREAD_INSTANCES"] : []),
  ];
  if (features.legacyTextDecoder) flags.push("-DSCR_TEXT_DECODER_LEGACY");
  if (features.bigintBytes || features.mutableBuffers) flags.push("-DSCR_JS_OBJECT_MODEL");
  if (features.fnMemberProps) flags.push("-DSCR_FN_MEMBER_PROPS");
  if (features.assertIfErrorDyn) flags.push("-DSCR_ASSERT_INSPECT_OPS");
  if (features.hostAbsentGlobals) flags.push("-DSCR_GLOBAL_HOST_ABSENT");
  return { sources, flags };
}

interface BorrowSpan {
  readonly startByte: number;
  readonly endByte: number;
  readonly line: number;
  readonly col: number;
}

interface BorrowAccess {
  readonly span: BorrowSpan;
  readonly kind: string;
  readonly receiver: string;
  readonly width: number;
}

interface BorrowByteSearch {
  readonly span: BorrowSpan;
  readonly accessKind: string;
  readonly receiver: string;
  readonly base: string;
  readonly end: string;
  readonly needle: string;
  readonly width: number;
  readonly tail: number;
}

interface BorrowExprRange {
  readonly span: BorrowSpan;
  readonly min: number;
  readonly max: number;
}

type ExtendedFunctionFacts = FunctionFacts & {
  readonly exprRange?: (
    site: SourceBytes,
  ) => { readonly min: number; readonly max: number } | undefined;
};

interface BorrowFunctionEntry {
  readonly name: string;
  readonly span: BorrowSpan;
  readonly facts: ExtendedFunctionFacts;
}

function sameSpan(a: SourceBytes, b: SourceBytes): boolean {
  return a.startByte === b.startByte && a.endByte === b.endByte;
}

class FactsReader {
  pos = 0;
  readonly buf: Uint8Array;
  constructor(buf: Uint8Array) {
    this.buf = buf;
  }
  u8(): number {
    const v = this.buf[this.pos] ?? 0;
    this.pos += 1;
    return v;
  }
  u32(): number {
    const b0 = this.buf[this.pos] ?? 0;
    const b1 = this.buf[this.pos + 1] ?? 0;
    const b2 = this.buf[this.pos + 2] ?? 0;
    const b3 = this.buf[this.pos + 3] ?? 0;
    this.pos += 4;
    return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  }
  str(): string {
    const len = this.u32();
    const out = Buffer.from(this.buf.buffer, this.buf.byteOffset + this.pos, len).toString("utf8");
    this.pos += len;
    return out;
  }
  span(): BorrowSpan {
    return { startByte: this.u32(), endByte: this.u32(), line: this.u32(), col: this.u32() };
  }
}

function decodeBorrowedModuleFacts(r: FactsReader): ModuleFacts {
  const fnCount = r.u32();
  const functions: BorrowFunctionEntry[] = [];
  for (let i = 0; i < fnCount; i += 1) {
    const name = r.str();
    const span = r.span();
    const flags = r.u8();
    const checkFree = (flags & 1) !== 0;
    const exportInto = (flags & 2) !== 0;
    let requirements: EntryRequirements | null = null;
    if ((flags & 4) !== 0) {
      const established = r.u8() !== 0;
      const factCount = r.u32();
      const entryFacts: EntryFact[] = [];
      let valid = true;
      for (let j = 0; j < factCount; j += 1) {
        const kind = r.u8();
        const paramIndex = r.u32();
        if (kind === 1) {
          entryFacts.push({ kind: "nonNeg", paramIndex });
        } else if (kind === 2) {
          const offset = r.u32();
          const shift = r.u8();
          const bytesParamIndex = r.u32();
          const byteLength = r.u8() !== 0;
          entryFacts.push({
            kind: "leBytesLength",
            paramIndex,
            offset,
            shift,
            bytesParamIndex,
            byteLength,
          });
        } else if (kind === 3) {
          entryFacts.push({ kind: "asciiString", paramIndex });
        } else if (kind === 4) {
          const length = r.u32();
          const byteLength = r.u8() !== 0;
          entryFacts.push({ kind: "exactLength", paramIndex, length, byteLength });
        } else if (kind === 5) {
          const length = r.u32();
          const byteLength = r.u8() !== 0;
          entryFacts.push({ kind: "minLength", paramIndex, length, byteLength });
        } else {
          valid = false;
        }
      }
      requirements = valid ? { established, facts: entryFacts } : { established: false, facts: [] };
    }
    const disjointCount = r.u32();
    const disjointParams: (readonly [number, number])[] = [];
    for (let j = 0; j < disjointCount; j += 1) {
      disjointParams.push([r.u32(), r.u32()] as const);
    }
    const accessCount = r.u32();
    const accesses: BorrowAccess[] = [];
    for (let j = 0; j < accessCount; j += 1) {
      accesses.push({ span: r.span(), kind: r.str(), receiver: r.str(), width: r.u32() });
    }
    const divisorCount = r.u32();
    const divisors: BorrowSpan[] = [];
    for (let j = 0; j < divisorCount; j += 1) divisors.push(r.span());
    const stepLocalCount = r.u32();
    const stepLocals: BorrowSpan[] = [];
    for (let j = 0; j < stepLocalCount; j += 1) stepLocals.push(r.span());
    const searchCount = r.u32();
    const searches: BorrowByteSearch[] = [];
    for (let j = 0; j < searchCount; j += 1) {
      searches.push({
        span: r.span(),
        accessKind: r.str(),
        receiver: r.str(),
        base: r.str(),
        end: r.str(),
        needle: r.str(),
        width: r.u32(),
        tail: r.u8(),
      });
    }
    const exprRangeCount = r.u32();
    const exprRanges: BorrowExprRange[] = [];
    for (let j = 0; j < exprRangeCount; j += 1) {
      exprRanges.push({
        span: r.span(),
        min: Number(r.str()),
        max: Number(r.str()),
      });
    }
    const accessByStart = new Map<number, BorrowAccess[]>();
    for (let j = 0; j < accesses.length; j += 1) {
      const a = accesses[j]!;
      let list = accessByStart.get(a.span.startByte);
      if (list === undefined) {
        list = [];
        accessByStart.set(a.span.startByte, list);
      }
      list.push(a);
    }
    const divisorByStart = new Map<number, number[]>();
    for (let j = 0; j < divisors.length; j += 1) {
      const d = divisors[j]!;
      let list = divisorByStart.get(d.startByte);
      if (list === undefined) {
        list = [];
        divisorByStart.set(d.startByte, list);
      }
      list.push(d.endByte);
    }
    const stepLocalByStart = new Map<number, number[]>();
    for (let j = 0; j < stepLocals.length; j += 1) {
      const s = stepLocals[j]!;
      let list = stepLocalByStart.get(s.startByte);
      if (list === undefined) {
        list = [];
        stepLocalByStart.set(s.startByte, list);
      }
      list.push(s.endByte);
    }
    const searchByStart = new Map<number, BorrowByteSearch[]>();
    for (let j = 0; j < searches.length; j += 1) {
      const s = searches[j]!;
      let list = searchByStart.get(s.span.startByte);
      if (list === undefined) {
        list = [];
        searchByStart.set(s.span.startByte, list);
      }
      list.push(s);
    }
    const exprRangeByStart = new Map<number, BorrowExprRange[]>();
    for (let j = 0; j < exprRanges.length; j += 1) {
      const er = exprRanges[j]!;
      let list = exprRangeByStart.get(er.span.startByte);
      if (list === undefined) {
        list = [];
        exprRangeByStart.set(er.span.startByte, list);
      }
      list.push(er);
    }
    const facts: ExtendedFunctionFacts = {
      checkFree,
      ...(exportInto ? { exportInto: true } : {}),
      requirements,
      disjointParams,
      inBounds(site: AccessSite): boolean {
        const list = accessByStart.get(site.startByte);
        if (list === undefined) return false;
        let matched = false;
        for (let j = 0; j < list.length; j += 1) {
          const access = list[j]!;
          if (
            access.kind !== site.kind ||
            access.width !== site.width ||
            !site.receiver.includes(access.receiver)
          ) {
            continue;
          }
          const covers =
            access.span.endByte === site.endByte ||
            (site.statement && access.span.endByte <= site.endByte);
          if (!covers) continue;
          if (matched) return false;
          matched = true;
        }
        return matched;
      },
      nonZero(site: SourceBytes): boolean {
        const list = divisorByStart.get(site.startByte);
        if (list === undefined) return false;
        for (let j = 0; j < list.length; j += 1) {
          if (list[j] === site.endByte) return true;
        }
        return false;
      },
      stepLocal(site: SourceBytes): boolean {
        const list = stepLocalByStart.get(site.startByte);
        if (list === undefined) return false;
        for (let j = 0; j < list.length; j += 1) {
          if (list[j] === site.endByte) return true;
        }
        return false;
      },
      byteSearch(site: LoopSite): ByteSearchFact | undefined {
        const list = searchByStart.get(site.startByte);
        if (list === undefined) return undefined;
        let fact: ByteSearchFact | undefined;
        for (let j = 0; j < list.length; j += 1) {
          const search = list[j]!;
          if (
            search.span.endByte !== site.endByte ||
            search.accessKind !== site.kind ||
            search.receiver !== site.receiver ||
            search.base !== site.base ||
            search.end !== site.end ||
            search.needle !== site.needle
          ) {
            continue;
          }
          if (fact !== undefined) return undefined;
          const width = search.width === 4 || search.width === 16 ? search.width : undefined;
          const tail = search.tail === 1 ? "proven" : search.tail === 2 ? "selector" : undefined;
          if (width === undefined || tail === undefined) return undefined;
          fact = { width, tail };
        }
        return fact;
      },
      exprRange(site: SourceBytes): { readonly min: number; readonly max: number } | undefined {
        const list = exprRangeByStart.get(site.startByte);
        if (list === undefined) return undefined;
        let found: { readonly min: number; readonly max: number } | undefined;
        for (let j = 0; j < list.length; j += 1) {
          const er = list[j]!;
          if (er.span.endByte !== site.endByte) continue;
          if (found !== undefined) return undefined;
          if (!Number.isSafeInteger(er.min) || !Number.isSafeInteger(er.max) || er.min > er.max)
            return undefined;
          found = { min: er.min, max: er.max };
        }
        return found;
      },
    };
    functions.push({ name, span, facts });
  }
  // The placements follow the functions, so facts encoded without them end
  // here and read as none: a function index, then the allocation's span.
  const placementCount = r.u32();
  for (let i = 0; i < placementCount; i += 1) {
    const index = r.u32();
    const site = r.span();
    const fn = functions[index];
    if (fn === undefined) continue;
    const others = fn.facts.placement;
    functions[index] = {
      name: fn.name,
      span: fn.span,
      facts: {
        ...fn.facts,
        placement(asked: SourceBytes): Placement | undefined {
          return sameSpan(site, asked) ? "heap" : others?.(asked);
        },
      },
    };
  }
  return {
    function(site: FunctionSite): FunctionFacts | undefined {
      const pick = (
        candidates: readonly BorrowFunctionEntry[],
      ): BorrowFunctionEntry | undefined => {
        if (candidates.length <= 1) return candidates[0];
        const named = candidates.filter((fn) => site.names.includes(fn.name));
        return named.length === 1 ? named[0] : undefined;
      };
      const exact = pick(functions.filter((fn) => sameSpan(fn.span, site)));
      if (exact !== undefined || site.method) return exact?.facts;
      return pick(functions.filter((fn) => fn.span.line === site.line && fn.span.col === site.col))
        ?.facts;
    },
  };
}

function hexNibble(ch: number): number {
  if (ch >= 48 && ch <= 57) return ch - 48;
  if (ch >= 97 && ch <= 102) return ch - 87;
  if (ch >= 65 && ch <= 70) return ch - 55;
  return -1;
}

function parseHex32(hex: string): Uint8Array | null {
  if (hex.length !== 64) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    const hi = hexNibble(hex.charCodeAt(i * 2));
    const lo = hexNibble(hex.charCodeAt(i * 2 + 1));
    if (hi < 0 || lo < 0) return null;
    out[i] = (hi << 4) | lo;
  }
  return out;
}

function buildBorrowedProvenFacts(
  identity: Uint8Array,
  fileDigests?: Readonly<Record<string, string>>,
): ProvenFacts {
  const rawByFile = new Map<string, { readonly text: string; readonly bytes: Uint8Array | null }>();
  const lookupRaw = (file: string, text: string): Uint8Array | null => {
    const cached = rawByFile.get(file);
    if (cached !== undefined && cached.text === text) return cached.bytes;
    const preHex = fileDigests !== undefined ? fileDigests[file] : undefined;
    const preBytes = preHex !== undefined ? parseHex32(preHex) : null;
    const digest = preBytes ?? blake3(text);
    const n = scriptcEmbedFactsModuleLen(file, digest, digest.length);
    if (n <= 0) {
      if (n < 0) throw new Error("borrowed proven facts lookup failed for: " + file);
      rawByFile.set(file, { text, bytes: null });
      return null;
    }
    const buf = new Uint8Array(n);
    const copied = scriptcEmbedFactsModuleCopy(buf, n);
    if (copied < 0) throw new Error("borrowed proven facts copy failed for: " + file);
    rawByFile.set(file, { text, bytes: buf });
    return buf;
  };
  return {
    identity,
    fileIdentity(file: string, text: string): string | null {
      const buf = lookupRaw(file, text);
      return buf === null ? null : blake3Hex(buf);
    },
    module(file: string, text: string): ModuleFacts | FactsRefusal | undefined {
      const buf = lookupRaw(file, text);
      if (buf === null) return undefined;
      const r = new FactsReader(buf);
      const tag = r.u8();
      if (tag === 1) return { refused: r.str() };
      if (tag === 2) return decodeBorrowedModuleFacts(r);
      return undefined;
    },
  };
}

const EMPTY_STRS: readonly string[] = [];
const EMPTY_DIAGS: readonly EmbedLowerDiag[] = [];
const EMPTY_VO1_DIAGS: readonly Vo1EmbedLowerDiag[] = [];
const EMPTY_VO1_CAUSES: readonly Vo1EmbedLowerDiagCause[] = [];
const EMPTY_BYTES = new Uint8Array(0);

let lastResponseVo1 = false;
let lastMetaBytes: Uint8Array = EMPTY_BYTES;
let lastLlvmParts: readonly TextPart[] = EMPTY_STRS;
let lastLlvmTotalBytes: Int32 = 0;
/** The `SCMF01` structured binary module index sidecar for `lastLlvmParts`. */
let lastIrIndexBytes: Uint8Array = EMPTY_BYTES;
/** The lowered IR of the most recent scriptcEmbedLowerIrBorrowed call: the
 * encoder's own buffer, copied once, into the caller's memory. */
let lastIrBytes: Uint8Array = EMPTY_BYTES;

function isVo1EmbedRequest(reqBytes: Uint8Array, reqLen: Int32): boolean {
  return (
    reqLen >= 4 &&
    reqBytes[0] === 0x76 &&
    reqBytes[1] === 0x6f &&
    reqBytes[2] === 0x31 &&
    reqBytes[3] === 0x01
  );
}

function vo1KeyValuesToRecord(entries: readonly Vo1EmbedKeyValue[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i]!;
    out[item.key] = item.value;
  }
  return out;
}

function vo1CompilerOptionsToTs7(co: Vo1EmbedCompilerOptions): Ts7ProjectCompilerOptions {
  const opts: Ts7ProjectCompilerOptions =
    co.rawOptionsJson !== "" ? (JSON.parse(co.rawOptionsJson) as Ts7ProjectCompilerOptions) : {};
  if (co.scriptTarget !== 0) opts.target = co.scriptTarget;
  if (co.module !== 0) opts.module = co.module;
  if (co.moduleResolution !== 0) opts.moduleResolution = co.moduleResolution;
  if (co.moduleDetection !== 0) opts.moduleDetection = co.moduleDetection;
  if (co.jsx !== 0) opts.jsx = co.jsx;
  if (co.strict) opts.strict = true;
  if (co.allowJs) opts.allowJs = true;
  if (co.checkJs) opts.checkJs = true;
  if (co.noImplicitAny) opts.noImplicitAny = true;
  if (co.strictNullChecks) opts.strictNullChecks = true;
  if (co.exactOptionalPropertyTypes) opts.exactOptionalPropertyTypes = true;
  if (co.noUncheckedIndexedAccess) opts.noUncheckedIndexedAccess = true;
  if (co.useDefineForClassFields) opts.useDefineForClassFields = true;
  if (co.experimentalDecorators) opts.experimentalDecorators = true;
  if (co.emitDecoratorMetadata) opts.emitDecoratorMetadata = true;
  if (co.allowSyntheticDefaultImports) opts.allowSyntheticDefaultImports = true;
  if (co.esModuleInterop) opts.esModuleInterop = true;
  if (co.verbatimModuleSyntax) opts.verbatimModuleSyntax = true;
  if (co.isolatedModules) opts.isolatedModules = true;
  if (co.erasableSyntaxOnly) opts.erasableSyntaxOnly = true;
  if (co.skipLibCheck) opts.skipLibCheck = true;
  if (co.noLib) opts.noLib = true;
  if (co.lib.length > 0) opts.lib = [...co.lib];
  if (co.types.length > 0) opts.types = [...co.types];
  if (co.typeRoots.length > 0) opts.typeRoots = [...co.typeRoots];
  if (co.customConditions.length > 0) opts.customConditions = [...co.customConditions];
  return opts;
}

function vo1RequestToEmbedLowerRequest(vo: Vo1EmbedLowerRequest): EmbedLowerRequest {
  const rootFiles: string[] = [];
  for (let i = 0; i < vo.rootFiles.length; i += 1) {
    rootFiles.push(vo.rootFiles[i]!);
  }
  const project: Ts7ReportedProjectData = {
    id: vo.projectId,
    ...(vo.projectHandle !== 0n ? { handle: Number(vo.projectHandle) } : {}),
    configFileName: vo.configFileName,
    compilerOptions: vo1CompilerOptionsToTs7(vo.compilerOptions),
    rootFiles,
  };
  let unitStore: EmbedUnitStoreRequest | undefined;
  if (vo.unitStoreDirectory !== "" && vo.unitStoreHost) {
    unitStore = { directory: vo.unitStoreDirectory, host: true };
  } else if (vo.unitStoreDirectory !== "") {
    unitStore = { directory: vo.unitStoreDirectory };
  } else if (vo.unitStoreHost) {
    unitStore = { host: true };
  }
  const define = vo.defines.length > 0 ? vo1KeyValuesToRecord(vo.defines) : undefined;
  const fileDigests = vo.fileDigests.length > 0 ? vo1KeyValuesToRecord(vo.fileDigests) : undefined;
  const stdlibOverrides: StdlibOverrides | undefined =
    vo.stdlibOverrides.length > 0
      ? { modules: vo1KeyValuesToRecord(vo.stdlibOverrides) }
      : undefined;
  return {
    entryPath: vo.entryPath,
    snapshotId: Number(vo.snapshotId),
    project,
    keepExports: vo.keepExports,
    ltoExports: vo.ltoExports,
    exportInit: vo.exportInit,
    supportClosure: vo.supportClosure,
    threadInstances: vo.threadInstances,
    ...(vo.target !== "" ? { target: vo.target } : {}),
    ...(vo.wasmFreestanding ? { wasmFreestanding: true } : {}),
    artifactOrigins: vo.artifactOrigins,
    ffiProfilePath: vo.ffiProfilePath,
    ...(vo.declarationRoot !== "" ? { declarationRoot: vo.declarationRoot } : {}),
    ...(define !== undefined ? { define } : {}),
    ...(stdlibOverrides !== undefined ? { stdlibOverrides } : {}),
    ...(vo.emitWorkers > 0 ? { emitWorkers: vo.emitWorkers } : {}),
    ...(unitStore !== undefined ? { unitStore } : {}),
    skipGlobalDiagnostics: vo.skipGlobalDiagnostics,
    skipSemanticDiagnostics: vo.skipSemanticDiagnostics,
    ...(fileDigests !== undefined ? { fileDigests } : {}),
  };
}

function embedLowerMetaToVo1(meta: EmbedLowerMeta): Vo1EmbedLowerMeta {
  let diagnostics: readonly Vo1EmbedLowerDiag[];
  if (meta.diagnostics.length === 0) {
    diagnostics = EMPTY_VO1_DIAGS;
  } else {
    const out: Vo1EmbedLowerDiag[] = [];
    for (let i = 0; i < meta.diagnostics.length; i += 1) {
      const d = meta.diagnostics[i]!;
      let causes: readonly Vo1EmbedLowerDiagCause[];
      if (d.causes === undefined || d.causes.length === 0) {
        causes = EMPTY_VO1_CAUSES;
      } else {
        const outCauses: Vo1EmbedLowerDiagCause[] = [];
        for (let j = 0; j < d.causes.length; j += 1) {
          const c = d.causes[j]!;
          outCauses.push({
            role: c.role,
            file: c.file ?? "",
            line: (c.line ?? 0) >>> 0,
            column: (c.column ?? 0) >>> 0,
            endLine: (c.endLine ?? 0) >>> 0,
            endColumn: (c.endColumn ?? 0) >>> 0,
            symbol: c.symbol ?? "",
            detail: c.detail,
          });
        }
        causes = outCauses;
      }
      out.push({
        code: d.code,
        message: d.message,
        file: d.file ?? "",
        line: (d.line ?? 0) >>> 0,
        column: (d.column ?? 0) >>> 0,
        endLine: (d.endLine ?? 0) >>> 0,
        endColumn: (d.endColumn ?? 0) >>> 0,
        hint: d.hint ?? "",
        causes,
      });
    }
    diagnostics = out;
  }
  return {
    ok: meta.ok,
    initBodies: meta.initBodies,
    llvmTriple: meta.llvmTriple,
    jsObjectModel: meta.jsObjectModel === true,
    supportSources: meta.supportSources,
    supportFlags: meta.supportFlags,
    runtimeDigest: meta.runtimeDigest,
    diagnostics,
    error: meta.error,
    ...(meta.timings !== undefined
      ? {
          timings: {
            frontendMs: meta.timings.frontendMs >>> 0,
            lowerMs: meta.timings.lowerMs >>> 0,
            validateMs: meta.timings.validateMs >>> 0,
            contractsMs: meta.timings.contractsMs >>> 0,
            emitLlvmMs: meta.timings.emitLlvmMs >>> 0,
            supportMs: meta.timings.supportMs >>> 0,
            irCodecMs: (meta.timings.irCodecMs ?? 0) >>> 0,
          },
        }
      : {}),
    ...(meta.units !== undefined
      ? {
          units: {
            applied: meta.units.applied >>> 0,
            lowered: meta.units.lowered >>> 0,
            changed: meta.units.changed,
          },
        }
      : {}),
    irVersion: (meta.ir?.version ?? 0) >>> 0,
    irLayout: meta.ir?.layout ?? "",
  };
}

function storeMeta(
  meta: EmbedLowerMeta,
  llvmParts: readonly TextPart[],
  irIndexBytes: Uint8Array = EMPTY_BYTES,
): Int32 {
  if (lastResponseVo1) {
    lastMetaBytes = encodeEmbedLowerMetaFrame(embedLowerMetaToVo1(meta));
  } else {
    const metaJson = JSON.stringify(meta);
    const metaLen = Buffer.byteLength(metaJson, "utf8");
    const metaBuf = new Uint8Array(metaLen);
    Buffer.from(metaBuf.buffer, metaBuf.byteOffset, metaBuf.byteLength).write(metaJson, 0, "utf8");
    lastMetaBytes = metaBuf;
  }
  lastLlvmParts = llvmParts;
  lastIrIndexBytes = irIndexBytes;
  let total = 0;
  for (let i = 0; i < llvmParts.length; i += 1) {
    const part = llvmParts[i];
    if (part === undefined) continue;
    if (typeof part === "string") total += Buffer.byteLength(part, "utf8");
    else if (isFileTextPart(part)) total += part.length;
    else total += part.byteLength;
  }
  lastLlvmTotalBytes = total | 0;
  return 0;
}

function setEmbedError(message: string): Int32 {
  return storeMeta(
    {
      ok: false,
      initBodies: EMPTY_STRS,
      llvmTriple: "",
      supportSources: EMPTY_STRS,
      supportFlags: EMPTY_STRS,
      runtimeDigest: "",
      diagnostics: EMPTY_DIAGS,
      error: message,
    },
    EMPTY_STRS,
  );
}

function resolveEmbedLoc(
  positions: SourceLocations | null,
  loc: SrcLoc,
): {
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly endLine?: number;
  readonly endColumn?: number;
} {
  if (!loc.file) return {};
  if (positions === null) return { file: loc.file };
  const span = positions.span(loc);
  const startPos = positions.position({ file: span.file, start: span.start, end: span.start });
  if (startPos === null) return { file: span.file };
  const endOffset = span.end >= span.start ? span.end : span.start;
  const endPos = positions.position({ file: span.file, start: endOffset, end: endOffset });
  return {
    file: startPos.file,
    line: startPos.line,
    column: startPos.column,
    ...(endPos !== null ? { endLine: endPos.line, endColumn: endPos.column } : {}),
  };
}

function normalizeEmbedCause(cause: EmbedLowerDiagCause): EmbedLowerDiagCause {
  const line = cause.line;
  const col = cause.column;
  const rawEndLine = cause.endLine;
  const rawEndCol = cause.endColumn;
  const endLine =
    line !== undefined && rawEndLine !== undefined ? Math.max(line, rawEndLine) : rawEndLine;
  const endColumn =
    col !== undefined && rawEndCol !== undefined && endLine === line
      ? Math.max(col, rawEndCol)
      : rawEndCol;
  return {
    role: cause.role,
    ...(cause.file !== undefined ? { file: cause.file } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(col !== undefined ? { column: col } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(endColumn !== undefined ? { endColumn } : {}),
    ...(cause.symbol !== undefined ? { symbol: cause.symbol } : {}),
    detail: cause.detail,
  };
}

function normalizeEmbedDiag(diag: EmbedLowerDiag): EmbedLowerDiag {
  const line = diag.line;
  const col = diag.column;
  const rawEndLine = diag.endLine;
  const rawEndCol = diag.endColumn;
  const endLine =
    line !== undefined && rawEndLine !== undefined ? Math.max(line, rawEndLine) : rawEndLine;
  const endColumn =
    col !== undefined && rawEndCol !== undefined && endLine === line
      ? Math.max(col, rawEndCol)
      : rawEndCol;
  const causes =
    diag.causes !== undefined && diag.causes.length > 0
      ? diag.causes.map(normalizeEmbedCause)
      : undefined;
  return {
    code: diag.code,
    message: diag.message,
    ...(diag.file !== undefined ? { file: diag.file } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(col !== undefined ? { column: col } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(endColumn !== undefined ? { endColumn } : {}),
    ...(diag.hint !== undefined ? { hint: diag.hint } : {}),
    ...(causes !== undefined ? { causes } : {}),
  };
}

function setEmbedScrDiagnostics(
  diagnostics: readonly ScrDiagnostic[],
  sources?: ReadonlyMap<string, string>,
  load?: (file: string) => string | undefined,
  written?: readonly IrWrittenSource[],
): Int32 {
  const positions =
    sources !== undefined || load !== undefined
      ? new SourceLocations(sources ?? new Map(), load, written ?? [])
      : null;
  return setEmbedDiagnostics(
    diagnostics.map((d) => {
      const span = resolveEmbedLoc(positions, d.loc);
      const causes =
        d.causes !== undefined && d.causes.length > 0
          ? d.causes.map((cause) =>
              normalizeEmbedCause({
                role: cause.role,
                ...resolveEmbedLoc(positions, cause.loc),
                ...(cause.symbol !== undefined ? { symbol: cause.symbol } : {}),
                detail: cause.detail,
              }),
            )
          : undefined;
      return normalizeEmbedDiag({
        code: d.code,
        message: d.message,
        ...span,
        ...(d.hint !== undefined ? { hint: d.hint } : {}),
        ...(causes !== undefined ? { causes } : {}),
      });
    }),
  );
}

function setEmbedDiagnostics(diagnostics: readonly EmbedLowerDiag[]): Int32 {
  return storeMeta(
    {
      ok: false,
      initBodies: EMPTY_STRS,
      llvmTriple: "",
      supportSources: EMPTY_STRS,
      supportFlags: EMPTY_STRS,
      runtimeDigest: "",
      diagnostics,
      error: "",
    },
    EMPTY_STRS,
  );
}

/** What every phase of one embed call reads of its request. */
interface EmbedBuild {
  readonly req: EmbedLowerRequest;
  readonly target: NativeTargetSpec;
  readonly ffiFuncs: readonly FfiFunction[] | undefined;
  readonly provenFacts: ProvenFacts | undefined;
}

/** The lowering phase's result and how long its steps took. */
interface EmbedLowered {
  readonly module: IrModule;
  readonly sourceTexts: ReadonlyMap<string, string>;
  readonly units: LoweredUnits | undefined;
  readonly frontendMs: number;
  readonly lowerMs: number;
  readonly validateMs: number;
  readonly contractsMs: number;
}

/** Reads a request and resolves what it names. Null: the refusal is the
 * call's stored result. */
function embedBuild(
  reqBytes: Uint8Array,
  reqLen: Int32,
  factsIdentity: Uint8Array,
  factsIdentityLen: Int32,
): EmbedBuild | null {
  let req: EmbedLowerRequest;
  if (isVo1EmbedRequest(reqBytes, reqLen)) {
    lastResponseVo1 = true;
    const rootAt = verifyEmbedLowerRequestFrameAt(reqBytes, 0, reqLen);
    if (rootAt < 0) {
      setEmbedError("invalid VO1 EmbedLowerRequest frame");
      return null;
    }
    req = vo1RequestToEmbedLowerRequest(decodeVerifiedEmbedLowerRequestAt(reqBytes, rootAt));
  } else {
    lastResponseVo1 = false;
    const reqJson = Buffer.from(reqBytes.buffer, reqBytes.byteOffset, reqLen).toString("utf8");
    req = JSON.parse(reqJson) as EmbedLowerRequest;
  }
  setDeclarationRoot(
    req.declarationRoot !== undefined && req.declarationRoot !== ""
      ? req.declarationRoot
      : "/__scriptc_borrowed_decls__",
  );

  const hostName =
    process.platform === "darwin"
      ? process.arch === "arm64"
        ? "macos-arm64"
        : "macos-x64"
      : process.platform === "linux"
        ? process.arch === "arm64"
          ? "linux-arm64-gnu"
          : "linux-x64-gnu"
        : "windows-x64-msvc";
  const hostSpec = NATIVE_TARGETS.find((item) => item.name === hostName) ?? NATIVE_TARGETS[0]!;
  const target = selectNativeTarget(req.target ?? "", hostSpec, hostSpec.platform);
  if (target === null) {
    setEmbedError("unsupported native target");
    return null;
  }

  let ffiFuncs = undefined;
  if (req.ffiProfilePath !== "") {
    const loaded = loadFfiProfile(req.ffiProfilePath);
    if (!loaded.ok) {
      setEmbedScrDiagnostics(loaded.diagnostics);
      return null;
    }
    ffiFuncs = loaded.profile.functions;
  }

  let provenFacts: ProvenFacts | undefined;
  if (factsIdentityLen > 0) {
    const identity = new Uint8Array(factsIdentityLen);
    for (let i = 0; i < factsIdentityLen; i += 1) identity[i] = factsIdentity[i]!;
    provenFacts = buildBorrowedProvenFacts(identity, req.fileDigests);
  }
  return { req, target, ffiFuncs, provenFacts };
}

/** What lowering read of a build's request (phases/lowered-ir.ts): a
 * lowered IR is emitted only by a call whose request answers the same. */
function embedLoweringIdentity(build: EmbedBuild): LoweringIdentity {
  const { req, target, ffiFuncs, provenFacts } = build;
  const define =
    req.define !== undefined && Object.keys(req.define).length > 0 ? req.define : undefined;
  return {
    entry: req.entryPath,
    targetPlatform: target.platform,
    targetArch: target.architecture,
    keepExports: req.keepExports === true,
    threadInstances: req.threadInstances === true,
    ffi: ffiFuncs === undefined ? null : blake3Hex(JSON.stringify(ffiFuncs)),
    define: define === undefined ? null : blake3Hex(JSON.stringify(define)),
    stdlibOverrides: stdlibOverridesCacheKey(req.stdlibOverrides) ?? null,
    facts: provenFacts === undefined ? null : blake3Hex(provenFacts.identity),
  };
}

/** The host's unit storage, behind its callbacks. */
const HOST_UNIT_ENTRIES: UnitEntries = {
  read: (name) => {
    const n = scriptcEmbedUnitLen(name);
    if (n < 0) return null;
    const bytes = new Uint8Array(n);
    return n === 0 || scriptcEmbedUnitCopy(bytes, n) === n ? bytes : null;
  },
  write: (name, bytes) => {
    scriptcEmbedUnitPut(name, bytes, bytes.length);
  },
};

/** The build of the compiler a store's units belong to: the digest of this
 * compiled code, which the archive carries beside it
 * (scripts/build-embed-archive.mjs). Empty when the archive names none. */
function embedCompilerDigest(): string {
  const buf = new Uint8Array(128);
  const n = scriptcEmbedCompilerDigestCopy(buf, buf.length);
  return n > 0 ? Buffer.from(buf.buffer, buf.byteOffset, n).toString("utf8") : "";
}

/** The unit storage a request names, undefined when it names none, or, as
 * text, the refusal of a request that names it wrongly. */
function embedUnits(req: EmbedLowerRequest): LoweringUnits | string | undefined {
  const named = req.unitStore;
  if (named === undefined || named === null) return undefined;
  const directory = typeof named.directory === "string" ? named.directory : "";
  if ((directory !== "") === (named.host === true))
    return "unitStore names either a directory or the host";
  if (directory !== "" && !isAbsolute(directory))
    return "unitStore.directory is not an absolute path: " + directory;
  const compiler = embedCompilerDigest();
  // Units of an unnamed compiler could be applied by any other.
  if (compiler === "") return "unitStore needs a compiler digest, and this build carries none";
  return {
    entries: directory !== "" ? directoryUnitEntries(directory) : HOST_UNIT_ENTRIES,
    compiler,
    entry: req.entryPath,
  };
}

/** Resolves the sibling `emit-units-v1` cache directory and compiler digest
 * when the request configures an absolute directory `unitStore` and this
 * embed archive carries a compiler digest. */
function resolveEmbedEmitCacheDir(
  build: EmbedBuild,
): { readonly emitCacheDir: string; readonly compilerDigest: string } | undefined {
  const { req } = build;
  const unitStoreDir =
    req.unitStore !== undefined &&
    req.unitStore !== null &&
    typeof req.unitStore.directory === "string" &&
    req.unitStore.directory !== "" &&
    isAbsolute(req.unitStore.directory)
      ? req.unitStore.directory
      : null;
  if (unitStoreDir === null) return undefined;
  const compilerDigest = embedCompilerDigest();
  if (compilerDigest === "") return undefined;
  return {
    emitCacheDir: join(unitStoreDir, "..", "emit-units-v1"),
    compilerDigest,
  };
}

type BorrowedFrontendPhaseResult =
  | {
      readonly ok: true;
      readonly validated: Extract<LowerToValidatedIrResult, { readonly ok: true }>;
      readonly tFe0: number;
      readonly tLower0: number;
    }
  | { readonly ok: false; readonly failureCode: number };

/** Runs the TS7 frontend, lowering, and IR validation inside its own stack
 * frame so `fe`, `program`, and `services` are disposed AND their local
 * references released BEFORE `scriptcEmbedCollectCycles()` and
 * `checkContracts()` run. */
function runBorrowedFrontendPhase(
  build: EmbedBuild,
  units: LoweringUnits | undefined,
  emitCacheDir: string | undefined,
): BorrowedFrontendPhaseResult {
  const { req, provenFacts } = build;
  const query = (method: string, payload: Uint8Array): Uint8Array => {
    const n = scriptcEmbedQueryLen(method, payload, payload.length);
    if (n < 0) {
      const errLen = (-n - 1) | 0;
      let errText = "borrowed ts7 query failed: " + method;
      if (errLen > 0) {
        const errBuf = new Uint8Array(errLen);
        const copied = scriptcEmbedQueryCopy(errBuf, errLen);
        if (copied > 0) {
          errText = Buffer.from(errBuf.buffer, errBuf.byteOffset, copied).toString("utf8");
        }
      }
      throw new Error(errText);
    }
    if (n === 0) return new Uint8Array(0);
    const viewPtr = scriptcEmbedQueryViewPtr();
    if (viewPtr !== 0n) {
      return externalBytesView(viewPtr, n);
    }
    const out = new Uint8Array(n);
    const copied = scriptcEmbedQueryCopy(out, n);
    if (copied < 0) throw new Error("borrowed ts7 query copy failed: " + method);
    return out;
  };

  const fileDigests =
    req.fileDigests !== undefined ? new Map(Object.entries(req.fileDigests)) : undefined;
  const program = borrowTs7Program(req.snapshotId, req.project, query, {
    skipGlobalDiagnostics: req.skipGlobalDiagnostics === true,
    skipSemanticDiagnostics: req.skipSemanticDiagnostics === true,
    ...(fileDigests !== undefined ? { fileDigests, residentAstCache } : {}),
  });
  const services = new FrontendServices(() => {
    throw new Error("borrowed lowering does not spawn a ts7 parser");
  });
  const pathBuf = new Uint8Array(65536);
  try {
    const resolveBorrowedModule: BorrowedModuleResolver = (from, spec, kind) => {
      const n = scriptcEmbedResolveModule(from.fileName, spec, kind, pathBuf, pathBuf.length);
      if (n <= 0) return null;
      const resolved = Buffer.from(pathBuf.buffer, pathBuf.byteOffset, n).toString("utf8");
      return program.getSourceFile(resolved) ?? null;
    };
    const hasDefines = req.define !== undefined && Object.keys(req.define).length > 0;
    setStdlibModuleRedirects(req.stdlibOverrides?.modules);
    const tFe0 = Date.now();
    const fe = hasDefines
      ? (() => {
          const entry = program.getSourceFile(req.entryPath);
          if (entry === undefined) {
            throw new Error("entry is not in the supplied TypeScript program: " + req.entryPath);
          }
          markFrontendInputsUnstable("the caller supplied the TypeScript program");
          resetShapeOverlay();
          configurePackageShims(entry.fileName);
          configureTypePatches(entry.fileName, (path, text, kind) =>
            services.parse(path, text, kind),
          );
          resetDeclBoundaryOrigins();
          resetDeclOriginVersions();
          const noPackages: string[] = [];
          setNpmStaticPackages(noPackages);
          setProgramDefines(req.define);
          const release = borrowModuleResolution(program, resolveBorrowedModule);
          const load: ProgramLoader = () => {
            setProjectRealm(entry.fileName);
            setProjectPathMappings(null);
            return {
              program,
              entry,
              moduleOrder: [],
              configDiags: [],
              externalTypes: new Map(),
              externalTypeSpecifiersByFile: new Map(),
              projectWorld: () => program,
              projectCheckJs: program.getCompilerOptions().checkJs ?? false,
              parameterPropertiesFirst: new Set<string>(),
              services,
              dispose: release,
            };
          };
          try {
            return runFrontend(entry.fileName, load, undefined, undefined, noPackages, {
              define: req.define!,
            });
          } catch (error) {
            release();
            throw error;
          }
        })()
      : borrowFrontend(program, services, resolveBorrowedModule, {
          paths: null,
          parameterPropertiesFirst: new Set<string>(),
          readPackageJson: (p: string) => {
            const n = scriptcEmbedReadPackageJson(p, pathBuf, pathBuf.length);
            if (n < 0) return null;
            return Buffer.from(pathBuf.buffer, pathBuf.byteOffset, n).toString("utf8");
          },
        }).create(req.entryPath);
    try {
      const tLower0 = Date.now();
      const validated = lowerToValidatedIr(fe, {
        lowerOptions: (frontend) => embedLowerOptions(build, frontend),
        facts: provenFacts,
        units,
        ...(emitCacheDir !== undefined ? { emitCacheDir } : {}),
      });
      if (!validated.ok) {
        const load = (f: string): string | undefined => program.getSourceFile(f)?.text;
        let failureCode: Int32;
        if (validated.step === "preflight")
          failureCode = setEmbedScrDiagnostics(validated.diagnostics, undefined, load);
        else if (validated.step === "lowering")
          failureCode = setEmbedScrDiagnostics(validated.diagnostics, validated.sourceTexts, load);
        else
          failureCode = setEmbedDiagnostics(
            validated.errors.map((v) => ({ code: "SC9001", message: v.message })),
          );
        return { ok: false, failureCode };
      }
      return { ok: true, validated, tFe0, tLower0 };
    } finally {
      fe.dispose();
    }
  } finally {
    program.dispose();
    services.close();
    frontendDisposed();
  }
}

/** Borrows the caller's program, runs the lowering phase over it, disposes the
 * frontend and reclaims cycles BEFORE running `checkContracts()`, reclaims
 * contract-checker cycles BEFORE running `next`, and answers `next` of its
 * result. A refusal is stored as the call's result instead. */
function withBorrowedLowering(build: EmbedBuild, next: (lowered: EmbedLowered) => number): Int32 {
  ensureEmbedDisposedHook();
  const { req, provenFacts } = build;
  const units = embedUnits(req);
  if (typeof units === "string") return setEmbedError(units);
  const emitCache = resolveEmbedEmitCacheDir(build);
  const emitCacheDir = emitCache?.emitCacheDir;
  const phase = runBorrowedFrontendPhase(build, units, emitCacheDir);
  if (!phase.ok) return phase.failureCode | 0;
  // Frontend, program, services, and all frontend caches have been disposed and
  // popped off the stack frame; reclaim their RC cycles before contract checking
  // allocates its own analysis graphs.
  scriptcEmbedCollectCycles();
  const checked = finishLoweredContracts(phase.validated, {
    facts: provenFacts,
    ...(emitCacheDir !== undefined ? { emitCacheDir } : {}),
  });
  if (!checked.ok) {
    return setEmbedScrDiagnostics(
      checked.diagnostics,
      checked.sourceTexts,
      undefined,
      checked.writtenSources,
    );
  }
  const loweredResult: EmbedLowered = {
    module: checked.module,
    sourceTexts: checked.sourceTexts,
    units: checked.units,
    frontendMs: phase.tLower0 - phase.tFe0,
    lowerMs: checked.times.lowered - phase.tLower0,
    validateMs: checked.times.validated - checked.times.lowered,
    contractsMs: checked.times.checked - checked.times.validated,
  };
  if (checked.ranContracts) {
    scriptcEmbedCollectCycles();
  }
  return next(loweredResult) | 0;
}

/** The options the lowering phase lowers a build's program with. */
function embedLowerOptions(build: EmbedBuild, fe: Frontend): LowerOptions {
  const { req, target, ffiFuncs } = build;
  let initialStreamMode: "general" | "dyn" | undefined;
  for (const text of fe.sourceTexts().values()) {
    if (
      text.includes("node:net") ||
      text.includes("node:tls") ||
      text.includes("node:http") ||
      text.includes("node:https")
    ) {
      initialStreamMode = "dyn";
      break;
    }
    if (
      initialStreamMode === undefined &&
      (text.includes("node:stream") ||
        text.includes("node:readline") ||
        text.includes("node:zlib") ||
        text.includes("createReadStream") ||
        text.includes("createWriteStream"))
    ) {
      initialStreamMode = "general";
    }
  }
  return {
    ...(req.keepExports ? { keepExports: true } : {}),
    ...(req.threadInstances === true ? { threadInstances: true } : {}),
    ...(initialStreamMode !== undefined ? { initialStreamMode } : {}),
    targetPlatform: target.platform,
    targetArch: target.architecture,
    ...(ffiFuncs !== undefined ? { ffiImports: ffiFuncs } : {}),
    ...(req.define !== undefined && Object.keys(req.define).length > 0
      ? { define: req.define }
      : {}),
    ...(req.stdlibOverrides !== undefined ? { stdlibOverrides: req.stdlibOverrides } : {}),
    tierMode: "static-only",
    skipDivergenceScan: true,
  };
}

/** The emission phase of a build: the LLVM text of a lowered module and
 * the result metadata, stored as the call's result. */
function emitEmbedLowered(build: EmbedBuild, lowered: EmbedLowered): Int32 {
  const { req, target, provenFacts } = build;
  const tEmit0 = Date.now();
  const emitWorkers =
    req.emitWorkers !== undefined && Number.isFinite(req.emitWorkers) && req.emitWorkers > 1
      ? Math.floor(req.emitWorkers)
      : 1;
  const isWasm = target.platform === "wasi" || target.platform === "wasm32";
  const wasmFreestanding =
    req.wasmFreestanding === true ||
    (req.wasmFreestanding === undefined && target.platform === "wasm32" && req.keepExports);
  const loweredEntry = lowered.module.entry;
  if (
    wasmFreestanding &&
    lowered.module.functions.some((f) => f.name === loweredEntry && f.async === true)
  ) {
    return setEmbedDiagnostics([
      {
        code: "SC3002",
        message:
          "freestanding wasm32 modules evaluate module initialization synchronously: a module graph with top-level await is not supported",
      },
    ]);
  }
  const runtimeFeaturesOut: { runtimeFeatures?: RuntimeFeatures } = {};
  const moduleIndexOut: { bytes?: Uint8Array } = {};
  const timingOn = process.env["SCRIPTC_TIMING"] === "1";
  let lastTimingMark = timingOn ? Date.now() : 0;
  const emitTiming = timingOn
    ? (phase: string, detail?: Record<string, unknown>) => {
        const now = Date.now();
        const delta = now - lastTimingMark;
        lastTimingMark = now;
        console.error(`scriptc emit ${JSON.stringify({ phase, phase_ms: delta, ...detail })}`);
      }
    : undefined;
  const stdlibLibSymbols = stdlibOverrideLibSymbols(req.stdlibOverrides);
  const emitCache = resolveEmbedEmitCacheDir(build);
  let sourceDigests: Map<string, string> | undefined;
  if (req.fileDigests !== undefined) {
    const entries = Object.entries(req.fileDigests);
    if (entries.length > 0) {
      sourceDigests = new Map<string, string>();
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        sourceDigests.set(entry[0], entry[1]);
      }
    }
  }
  try {
    const parts = emitLoweredIrTextParts(lowered, {
      ...(emitTiming !== undefined ? { timing: emitTiming } : {}),
      ...(stdlibLibSymbols !== undefined ? { stdlibLibSymbols } : {}),
      ...(sourceDigests !== undefined ? { sourceDigests } : {}),
      ...(emitCache !== undefined
        ? {
            emitCacheDir: emitCache.emitCacheDir,
            emitCacheCompilerDigest: emitCache.compilerDigest,
          }
        : {}),
      targetTriple: target.llvmTriple,
      pointerBits: target.pointerBits,
      wasi: isWasm,
      ...(wasmFreestanding ? { wasmFreestanding: true } : {}),
      unwindAbi: target.platform === "linux",
      lowRegion: lowRegionTarget(target.platform, false),
      keepExports: req.keepExports,
      omitMain: req.keepExports,
      ltoExports: req.ltoExports,
      ...(req.exportInit !== "" ? { exportInit: req.exportInit } : {}),
      ...(req.supportClosure === true ? { supportClosure: true } : {}),
      ...(provenFacts !== undefined ? { facts: provenFacts, requireProofs: true } : {}),
      ...(emitWorkers > 1 ? { functionWorkers: emitWorkers } : {}),
      runtimeFeaturesOut,
      moduleIndexOut,
      sourceOrigins: true,
      artifactOrigins: req.artifactOrigins,
    });
    const tSupport0 = Date.now();
    let supportSources: string[] = [];
    let supportFlags: string[] = [];
    if (req.supportClosure === true && declaresRuntimeSymbol(parts)) {
      const asyncSurface = moduleLibAsyncSurface(lowered.module);
      if (asyncSurface !== null) {
        const diag = libAsyncSurfaceDiag(asyncSurface.surface, asyncSurface.loc);
        return setEmbedDiagnostics([{ code: diag.code, message: diag.message }]);
      }
      const features = runtimeFeaturesOut.runtimeFeatures ?? moduleRuntimeFeatures(lowered.module);
      if (features.regex || features.zlib) {
        return setEmbedDiagnostics([
          {
            code: "SC3002",
            message:
              "a kept-export object links its runtime as bitcode, and the vendored regex and zlib engines have none: build a library archive (--lib) for a program that uses them",
          },
        ]);
      }
      const plan = collectSupportClosurePlan(
        features,
        target.platform,
        target.name.includes("musl"),
        target.runtimeCompileDefines,
        req.threadInstances === true,
      );
      supportSources = plan.sources;
      supportFlags = plan.flags;
    }
    const featuresForMeta =
      runtimeFeaturesOut.runtimeFeatures ??
      (wasmFreestanding ? moduleRuntimeFeatures(lowered.module) : undefined);
    const jsObjectModel =
      featuresForMeta !== undefined &&
      (featuresForMeta.bigintBytes || featuresForMeta.mutableBuffers);
    const initBodies = req.exportInit !== "" ? initBodySymbols(lowered.module, req.exportInit) : [];
    const tPack0 = Date.now();
    return storeMeta(
      {
        ok: true,
        initBodies,
        llvmTriple: target.llvmTriple,
        jsObjectModel,
        supportSources,
        supportFlags,
        runtimeDigest: getRuntimeSrcDigest(),
        diagnostics: EMPTY_DIAGS,
        error: "",
        timings: {
          frontendMs: Math.max(0, lowered.frontendMs) >>> 0,
          lowerMs: Math.max(0, lowered.lowerMs) >>> 0,
          validateMs: Math.max(0, lowered.validateMs) >>> 0,
          contractsMs: Math.max(0, lowered.contractsMs) >>> 0,
          emitLlvmMs: Math.max(0, tSupport0 - tEmit0) >>> 0,
          supportMs: Math.max(0, tPack0 - tSupport0) >>> 0,
        },
        ...(lowered.units !== undefined ? { units: lowered.units } : {}),
      },
      parts,
      moduleIndexOut.bytes ?? EMPTY_BYTES,
    );
  } finally {
    invalidateNodeIndex(lowered.module);
  }
}

/** A refusal of a lowered IR that re-entered (phases/lowered-ir.ts), as
 * the call's result. */
function setEmbedLoweredIrDiagnostics(diagnostics: readonly LoweredIrDiagnostic[]): Int32 {
  return setEmbedDiagnostics(
    diagnostics.map((d) =>
      normalizeEmbedDiag({
        code: d.code,
        message: d.message,
        ...(d.loc !== undefined ? resolveEmbedLoc(null, d.loc) : {}),
      }),
    ),
  );
}

export function scriptcEmbedLowerBorrowed(
  reqBytes: Uint8Array,
  reqLen: Int32,
  factsIdentity: Uint8Array,
  factsIdentityLen: Int32,
): Int32 {
  scriptcEmbedResetResult();
  try {
    const build = embedBuild(reqBytes, reqLen, factsIdentity, factsIdentityLen);
    if (build === null) return 0;
    return withBorrowedLowering(build, (lowered) => emitEmbedLowered(build, lowered));
  } catch (err) {
    return setEmbedError(err instanceof Error ? err.message : String(err));
  } finally {
    clearNodeIndexCaches();
    clearBackendWeakMaps();
  }
}

/** The lowering phase alone: the lowered IR of the caller's program
 * (phases/lowered-ir.ts) is the call's result, with the same metadata a
 * whole build answers. The contract check has run; no LLVM is emitted. */
export function scriptcEmbedLowerIrBorrowed(
  reqBytes: Uint8Array,
  reqLen: Int32,
  factsIdentity: Uint8Array,
  factsIdentityLen: Int32,
): Int32 {
  scriptcEmbedResetResult();
  try {
    const build = embedBuild(reqBytes, reqLen, factsIdentity, factsIdentityLen);
    if (build === null) return 0;
    return withBorrowedLowering(build, (lowered) => {
      const tEncode0 = Date.now();
      let bytes: Uint8Array;
      try {
        bytes = encodeLoweredIr({
          module: lowered.module,
          sourceTexts: lowered.sourceTexts,
          lowering: embedLoweringIdentity(build),
          verifiedContracts: contractsDigest(lowered.module.contracts),
        });
      } finally {
        invalidateNodeIndex(lowered.module);
      }
      if (bytes.length > 0x7fffffff)
        return setEmbedError("the lowered IR is larger than the embed interface returns");
      lastIrBytes = bytes;
      return storeMeta(
        {
          ok: true,
          initBodies: EMPTY_STRS,
          llvmTriple: build.target.llvmTriple,
          supportSources: EMPTY_STRS,
          supportFlags: EMPTY_STRS,
          runtimeDigest: getRuntimeSrcDigest(),
          diagnostics: EMPTY_DIAGS,
          error: "",
          timings: {
            frontendMs: Math.max(0, lowered.frontendMs) >>> 0,
            lowerMs: Math.max(0, lowered.lowerMs) >>> 0,
            validateMs: Math.max(0, lowered.validateMs) >>> 0,
            contractsMs: Math.max(0, lowered.contractsMs) >>> 0,
            emitLlvmMs: 0,
            supportMs: 0,
            irCodecMs: Math.max(0, Date.now() - tEncode0) >>> 0,
          },
          ir: { version: IR_VERSION, layout: IR_CODEC_LAYOUT },
          ...(lowered.units !== undefined ? { units: lowered.units } : {}),
        },
        EMPTY_STRS,
      );
    });
  } catch (err) {
    return setEmbedError(err instanceof Error ? err.message : String(err));
  } finally {
    clearNodeIndexCaches();
    clearBackendWeakMaps();
  }
}

/** The emission phase alone, from a lowered IR the caller holds: the bytes
 * scriptcEmbedLowerIrBorrowed answered, or a module rewritten from them. The
 * bytes are decoded and validated first, and bytes that are refused are
 * never emitted. The request is the lowering call's, and so are the facts:
 * emission binds them to the sources the lowered IR carries. */
export function scriptcEmbedEmitIr(
  reqBytes: Uint8Array,
  reqLen: Int32,
  irBytes: Uint8Array,
  irLen: Int32,
  factsIdentity: Uint8Array,
  factsIdentityLen: Int32,
): Int32 {
  scriptcEmbedResetResult();
  try {
    const build = embedBuild(reqBytes, reqLen, factsIdentity, factsIdentityLen);
    if (build === null) return 0;
    if (irLen < 0 || irLen > irBytes.length)
      return setEmbedError("the lowered IR's length is outside its buffer");
    const tRead0 = Date.now();
    const read = readLoweredIr(irBytes.subarray(0, irLen), embedLoweringIdentity(build));
    if (!read.ok) return setEmbedLoweredIrDiagnostics(read.diagnostics);
    return emitEmbedLowered(build, {
      module: read.lowered.module,
      sourceTexts: read.lowered.sourceTexts,
      units: undefined,
      frontendMs: 0,
      lowerMs: 0,
      validateMs: Date.now() - tRead0,
      contractsMs: 0,
    });
  } catch (err) {
    return setEmbedError(err instanceof Error ? err.message : String(err));
  } finally {
    clearNodeIndexCaches();
    clearBackendWeakMaps();
  }
}

export function scriptcEmbedMetaLen(): Int32 {
  return lastMetaBytes.length | 0;
}

export function scriptcEmbedCopyMeta(dst: Uint8Array, cap: Int32): Int32 {
  const bytes = lastMetaBytes;
  if (bytes.length > cap || bytes.length > dst.length) return -2;
  dst.set(bytes);
  return bytes.length | 0;
}

export function scriptcEmbedLlvmTotalLen(): Int32 {
  return lastLlvmTotalBytes | 0;
}

export function scriptcEmbedCopyLlvmAt(dst: Uint8Array, offset: Int32, cap: Int32): Int32 {
  const total = lastLlvmTotalBytes;
  if (offset < 0 || cap < total || offset + total > dst.length) return -2;
  if (total === 0) return 0;
  let dstBuf: Buffer | null = null;
  let written = 0;
  for (let i = 0; i < lastLlvmParts.length; i += 1) {
    const part = lastLlvmParts[i];
    if (part === undefined) continue;
    if (typeof part === "string") {
      if (dstBuf === null) dstBuf = Buffer.from(dst.buffer, dst.byteOffset + offset, total);
      written += dstBuf.write(part, written, "utf8");
    } else if (isFileTextPart(part)) {
      const bytes = readPartBytes(part);
      dst.set(bytes, offset + written);
      written += bytes.byteLength;
    } else {
      dst.set(part, offset + written);
      written += part.byteLength;
    }
  }
  return written | 0;
}

export function scriptcEmbedIrIndexLen(): Int32 {
  return lastIrIndexBytes.length | 0;
}

export function scriptcEmbedCopyIrIndexAt(dst: Uint8Array, offset: Int32, cap: Int32): Int32 {
  const total = lastIrIndexBytes.length;
  if (offset < 0 || cap < total || offset + total > dst.length) return -2;
  if (total === 0) return 0;
  dst.set(lastIrIndexBytes, offset);
  return total | 0;
}

export function scriptcEmbedIrTotalLen(): Int32 {
  return lastIrBytes.length | 0;
}

export function scriptcEmbedCopyIrAt(dst: Uint8Array, offset: Int32, cap: Int32): Int32 {
  const total = lastIrBytes.length;
  if (offset < 0 || cap < total || offset + total > dst.length) return -2;
  dst.set(lastIrBytes, offset);
  return total | 0;
}

/** Clears transient module-level frontend/AST/lowering caches right after the
 * frontend is disposed (Trim 1) and before `emitEmbedLowered` allocates, while
 * keeping IR-level caches (e.g. `node-index`) intact for emission. */
export function resetEmbedFrontendCaches(): void {
  clearTypeMapperCaches();
  resetLoweringBudget();
  setStdlibModuleRedirects(null);
  clearProjectConfigCache();
  clearPackageShimCaches();
  resetIslandSubclasses();
  resetTypedRetryFirstAttempts();
  clearResolveCaches();
  resetVoidInitializerCasts();
  clearNpmStaticCaches();
  clearBundledCjsCaches();
  clearLibDiagnosticsCaches();
  clearScriptcConditionCache();
  clearShapeInferenceCaches();
  clearShapeAnalyzeCaches();
  clearTscCodeCaches();
  clearTypePatchesLayer();
  clearProvenanceRegistry();
  clearWorkspaceRegistryCaches();
  clearDtsPathCaches();
  clearCjsExportCaches();
  clearStrictPrologueCache();
  clearArgumentsUsageCache();
  clearBindingSourceCaches();
  clearBuiltinMemberReaderCaches();
  clearValueExportBindingCaches();
  clearWidthCopyCaches();
  clearUnitJournalWeakMaps();
  clearLowerModulesWeakMaps();
  resetDeclOriginVersions();
  resetDeclBoundaryOrigins();
}

/** Clears transient module-level frontend/lowering/IR caches that would
 * otherwise pin 16 KiB pages across `scriptcEmbedLowerBorrowed` calls. Called
 * before `scriptcEmbedCollectCycles()` so cycle collection and
 * `scr_heap_trim()` can return all freed pages immediately. */
export function resetEmbedSessionCaches(compactAsts = false): void {
  if (compactAsts || residentAstCache.bytes >= RESIDENT_AST_COMPACT_WATERMARK_BYTES) {
    residentAstCache.compactAll();
  }
  resetEmbedFrontendCaches();
  clearNodeIndexCaches();
  clearBackendWeakMaps();
}

export function scriptcEmbedResetResult(): void {
  const hadResult =
    lastMetaBytes.length > 0 ||
    lastLlvmParts.length > 0 ||
    lastIrIndexBytes.length > 0 ||
    lastIrBytes.length > 0;
  const prevParts = lastLlvmParts;
  lastResponseVo1 = false;
  lastMetaBytes = EMPTY_BYTES;
  lastLlvmParts = EMPTY_STRS;
  lastLlvmTotalBytes = 0;
  lastIrIndexBytes = EMPTY_BYTES;
  lastIrBytes = EMPTY_BYTES;
  if (prevParts.length > 0) releaseTextParts(prevParts);
  resetEmbedSessionCaches();
  if (hadResult) {
    scriptcEmbedCollectCycles();
  }
}

/** Ensures the compiled object selects the thread-safe workers runtime ABI
 * (`mod.workers = true && mod.workerThreads = true` -> `threadLocalCode = true`). */
export function scriptcEmbedWorkerRuntimeMarker(): boolean {
  return SHARE_ENV !== undefined && (isMainThread || !isMainThread);
}
