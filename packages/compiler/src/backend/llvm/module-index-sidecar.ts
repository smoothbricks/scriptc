/* Structured Binary Module Index Sidecar (`SCMF01`).
 *
 * Emits a compact, deterministic, 4-byte-aligned columnar binary index alongside
 * the final emitted LLVM IR stream (`lastLlvmParts` / `emitLlvmModuleParts`),
 * capturing:
 * - exact UTF-8 `[byteStart, byteEnd)` spans for every defined function,
 *   declaration, global, attribute group, metadata node/named-metadata entry,
 *   and named struct type definition;
 * - deduplicated source file table and per-function/per-global owning file
 *   indices already known to `LlEmitter`;
 * - per-function semantic flags (`INIT_BODY`, `EXPORTED`, `INTERNAL`, `ASYNC`,
 *   `HAS_PARKING`, `GENERATOR`, `MAY_THROW`, `UNWIND_ABI`, `NO_ALLOC_CANDIDATE`,
 *   `COMPILER_HELPER`) and direct callee CSR edges from `IrFunction` /
 *   `IrNodeIndex` / `scannedFnMentions`;
 * - module-level `totalLlvmBytes`, `maxMD`, and `moduleFlags`.
 *
 * Readers decode in O(1) via fixed header + section directory + flat columnar
 * arrays with zero JSON parsing and zero LLVM IR text re-scanning. */
import { eachNodeOfKinds, type IrNodeKind } from "../../ir/node-index.js";
import { textOfPart, type TextPart } from "../../text-parts.js";
import {
  mangleAsyncAdoptCall,
  mangleAsyncAwaitCall,
  mangleAsyncDirectSpawn,
  mangleAsyncInlineAwaitCall,
  mangleAsyncSpawn,
  mangleBorrowedFunction,
  mangleBorrowingWrapper,
  mangleFnClosure,
  mangleFunction,
  mangleGenDrop,
  mangleGenSourceClose,
  mangleGenSpawn,
  mangleGlobal,
  mangleTrampoline,
  mangleWrapper,
} from "../mangle.js";
import type { LlEmitter } from "./emitter.js";
import { exportInitSymbol, initBodySymbols } from "./emit-module.js";
import { INT32_ABI_SUFFIX } from "./int32-abi.js";
import { INIT_BODIES_NODE } from "./shapes.js";

/** Binary magic `"SCMF01\0\0"`. */
export const SCMF_MAGIC = [0x53, 0x43, 0x4d, 0x46, 0x30, 0x31, 0x00, 0x00] as const;
export const SCMF_VERSION = 1;
export const SCMF_HEADER_SIZE = 64;
export const SCMF_SECTION_DIR_SIZE = 48;
export const SCMF_FN_STRIDE = 32;
export const SCMF_DECL_STRIDE = 16;
export const SCMF_GLOBAL_STRIDE = 20;
export const SCMF_ATTR_STRIDE = 12;
export const SCMF_META_STRIDE = 16;
export const SCMF_TYPEDEF_STRIDE = 12;

export const NO_FILE_IDX = 0xffffffff;
export const NO_STRING_IDX = 0xffffffff;
export const NO_MD_ID = 0xffffffff;

/** Module-level flags stored in header offset 12 (`u32`). */
export const MOD_FLAG_KEEP_EXPORTS = 1 << 0;
export const MOD_FLAG_OMIT_MAIN = 1 << 1;
export const MOD_FLAG_LTO_EXPORTS = 1 << 2;
export const MOD_FLAG_SUPPORT_CLOSURE = 1 << 3;
export const MOD_FLAG_THREAD_INSTANCES = 1 << 4;
export const MOD_FLAG_WORKERS = 1 << 5;
export const MOD_FLAG_WASI = 1 << 6;
export const MOD_FLAG_WASM_FREESTANDING = 1 << 7;
export const MOD_FLAG_UNWIND_ABI = 1 << 8;
export const MOD_FLAG_HAS_DEBUG_INFO = 1 << 9;
export const MOD_FLAG_HAS_SOURCE_ORIGINS = 1 << 10;
export const MOD_FLAG_HAS_ARTIFACT_ORIGINS = 1 << 11;
export const MOD_FLAG_HAS_RUNTIME_DECLS = 1 << 12;
export const MOD_FLAG_HAS_PROBE_SEMAPHORES = 1 << 13;

/** Per-function flags stored in the defined functions table. */
export const FN_FLAG_INIT_BODY = 1 << 0;
export const FN_FLAG_EXPORTED = 1 << 1;
export const FN_FLAG_INTERNAL = 1 << 2;
export const FN_FLAG_ASYNC = 1 << 3;
export const FN_FLAG_HAS_PARKING = 1 << 4;
export const FN_FLAG_GENERATOR = 1 << 5;
export const FN_FLAG_MAY_THROW = 1 << 6;
export const FN_FLAG_UNWIND_ABI = 1 << 7;
export const FN_FLAG_NO_ALLOC_CANDIDATE = 1 << 8;
export const FN_FLAG_COMPILER_HELPER = 1 << 9;

/** Per-declaration flags stored in the declarations table. */
export const DECL_FLAG_RUNTIME = 1 << 0;
export const DECL_FLAG_INTRINSIC = 1 << 1;
export const DECL_FLAG_COLD = 1 << 2;

/** Per-global flags stored in the globals table. */
export const GLOBAL_FLAG_INTERNAL = 1 << 0;
export const GLOBAL_FLAG_PRIVATE = 1 << 1;
export const GLOBAL_FLAG_EXTERNAL = 1 << 2;
export const GLOBAL_FLAG_CONSTANT = 1 << 3;
export const GLOBAL_FLAG_THREAD_LOCAL = 1 << 4;
export const GLOBAL_FLAG_PROBE_SEMA = 1 << 5;
export const GLOBAL_FLAG_IC_SITE = 1 << 6;
export const GLOBAL_FLAG_MODULE_GLOBAL = 1 << 7;

export interface ModuleIndexFunction {
  readonly name: string;
  readonly irName: string | null;
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly sourceFileIdx: number;
  readonly flags: number;
  readonly callees: readonly string[];
}

export interface ModuleIndexDecl {
  readonly name: string;
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly flags: number;
}

export interface ModuleIndexGlobal {
  readonly name: string;
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly sourceFileIdx: number;
  readonly flags: number;
}

export interface ModuleIndexAttr {
  readonly attrId: number;
  readonly byteStart: number;
  readonly byteEnd: number;
}

export interface ModuleIndexMeta {
  readonly name: string | null;
  readonly mdId: number;
  readonly byteStart: number;
  readonly byteEnd: number;
}

export interface ModuleIndexTypeDef {
  readonly name: string;
  readonly byteStart: number;
  readonly byteEnd: number;
}

export interface DecodedModuleIndex {
  readonly version: number;
  readonly moduleFlags: number;
  readonly totalLlvmBytes: number;
  readonly maxMD: number;
  readonly files: readonly string[];
  readonly functions: readonly ModuleIndexFunction[];
  readonly decls: readonly ModuleIndexDecl[];
  readonly globals: readonly ModuleIndexGlobal[];
  readonly attrs: readonly ModuleIndexAttr[];
  readonly metas: readonly ModuleIndexMeta[];
  readonly typeDefs: readonly ModuleIndexTypeDef[];
}

interface FnSemanticInfo {
  readonly irName: string | null;
  readonly sourceFileIdx: number;
  readonly flags: number;
  readonly rawCallees: readonly string[];
  /** Explicit already-mangled LLVM callee symbols (e.g. export wrappers -> body). */
  readonly directLlvmCallees?: readonly string[];
}

interface ScannedFn {
  readonly name: string;
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly isInternal: boolean;
}

interface ScannedDecl {
  readonly name: string;
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly flags: number;
}

interface ScannedGlobal {
  readonly name: string;
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly flags: number;
}

interface ScannedAttr {
  readonly attrId: number;
  readonly byteStart: number;
  readonly byteEnd: number;
}

interface ScannedMeta {
  readonly name: string | null;
  readonly mdId: number;
  readonly byteStart: number;
  readonly byteEnd: number;
}

interface ScannedTypeDef {
  readonly name: string;
  readonly byteStart: number;
  readonly byteEnd: number;
}

interface ActiveDefine {
  readonly name: string;
  readonly byteStart: number;
  readonly isInternal: boolean;
}

interface ActiveGlobal {
  readonly name: string;
  readonly byteStart: number;
  readonly flags: number;
  depth: number;
}

const CALLEE_KINDS: readonly IrNodeKind[] = ["call", "new", "closure", "varRef"];

const ALLOC_KINDS: readonly IrNodeKind[] = [
  "new",
  "newValue",
  "newPromise",
  "promiseWithResolvers",
  "arrayLit",
  "arrayNewLen",
  "bytesNew",
  "mapNew",
  "setNew",
  "recordLit",
  "closure",
  "strConcat",
  "toString",
  "dynArrLit",
  "dynObjLit",
  "dynCheck",
  "jsonStringify",
  "unionWrap",
  "libCall",
];

const IS_SYM_CHAR = new Uint8Array(128);
for (let c = 48; c <= 57; c++) IS_SYM_CHAR[c] = 1; // 0-9
for (let c = 65; c <= 90; c++) IS_SYM_CHAR[c] = 1; // A-Z
for (let c = 97; c <= 122; c++) IS_SYM_CHAR[c] = 1; // a-z
IS_SYM_CHAR[45] = 1; // -
IS_SYM_CHAR[36] = 1; // $
IS_SYM_CHAR[46] = 1; // .
IS_SYM_CHAR[95] = 1; // _

function align4(n: number): number {
  return (n + 3) & ~3;
}

function readSymbolToken(text: string, start: number, limit: number): number {
  if (start >= limit) return start;
  if (text.charCodeAt(start) === 34 /* " */) {
    let i = start + 1;
    while (i < limit) {
      const c = text.charCodeAt(i);
      if (c === 92 /* \ */) {
        i += 2;
        continue;
      }
      i++;
      if (c === 34) return i;
    }
    return limit;
  }
  let i = start;
  while (i < limit) {
    const c = text.charCodeAt(i);
    if (c >= 128 || IS_SYM_CHAR[c] === 0) break;
    i++;
  }
  return i;
}

function unquoteSymbol(sym: string): string {
  return sym.length >= 2 && sym.charCodeAt(0) === 34 && sym.charCodeAt(sym.length - 1) === 34
    ? sym.slice(1, -1)
    : sym;
}

function lineBracketDepth(text: string, start: number, end: number): number {
  let depth = 0;
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 59 /* ; */) break;
    if (c === 34 /* " */) {
      i++;
      while (i < end) {
        const q = text.charCodeAt(i);
        if (q === 92 /* \ */) {
          i += 2;
          continue;
        }
        if (q === 34) break;
        i++;
      }
      continue;
    }
    if (c === 123 || c === 91 || c === 40) depth++;
    else if (c === 125 || c === 93 || c === 41) depth--;
  }
  return depth;
}

function findEquals(text: string, start: number, end: number): number {
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 59 /* ; */) return -1;
    if (c === 34 /* " */) {
      i++;
      while (i < end) {
        const q = text.charCodeAt(i);
        if (q === 92 /* \ */) {
          i += 2;
          continue;
        }
        if (q === 34) break;
        i++;
      }
      continue;
    }
    if (c === 61 /* = */) return i;
  }
  return -1;
}

function indexOfCharInRange(text: string, start: number, end: number, code: number): number {
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) === code) return i;
  }
  return -1;
}

function indexOfWordInRange(text: string, start: number, end: number, word: string): number {
  const wLen = word.length;
  if (wLen === 0) return start;
  const last = end - wLen;
  if (last < start) return -1;
  const first = word.charCodeAt(0);
  for (let i = start; i <= last; i++) {
    if (text.charCodeAt(i) !== first) continue;
    let match = true;
    for (let j = 1; j < wLen; j++) {
      if (text.charCodeAt(i + j) !== word.charCodeAt(j)) {
        match = false;
        break;
      }
    }
    if (match) return i;
  }
  return -1;
}

function hasKeywordInHeader(text: string, start: number, end: number, word: string): boolean {
  const wLen = word.length;
  let pos = indexOfWordInRange(text, start, end, word);
  while (pos >= 0 && pos + wLen <= end) {
    const beforeOk = pos === start || text.charCodeAt(pos - 1) === 32 || text.charCodeAt(pos - 1) === 9;
    const afterPos = pos + wLen;
    const afterCode = afterPos < end ? text.charCodeAt(afterPos) : 32;
    const afterOk = afterCode === 32 || afterCode === 9 || afterCode === 40 || afterCode === 123;
    if (beforeOk && afterOk) return true;
    pos = indexOfWordInRange(text, pos + 1, end, word);
  }
  return false;
}

function parseGlobalHeaderFlags(text: string, eqPos: number, lineEnd: number): number {
  // Inspect qualifiers after `=` up to the first initializer brace/bracket/string/comment.
  let stop = lineEnd;
  for (let i = eqPos + 1; i < lineEnd; i++) {
    const c = text.charCodeAt(i);
    if (c === 123 || c === 91 || c === 34 || c === 59) {
      stop = i;
      break;
    }
  }
  let flags = 0;
  if (hasKeywordInHeader(text, eqPos + 1, stop, "internal")) flags |= GLOBAL_FLAG_INTERNAL;
  if (hasKeywordInHeader(text, eqPos + 1, stop, "private")) flags |= GLOBAL_FLAG_PRIVATE;
  if (hasKeywordInHeader(text, eqPos + 1, stop, "external")) flags |= GLOBAL_FLAG_EXTERNAL;
  if (hasKeywordInHeader(text, eqPos + 1, stop, "constant")) flags |= GLOBAL_FLAG_CONSTANT;
  if (
    hasKeywordInHeader(text, eqPos + 1, stop, "thread_local") ||
    indexOfWordInRange(text, eqPos + 1, stop, "thread_local(") >= 0
  ) {
    flags |= GLOBAL_FLAG_THREAD_LOCAL;
  }
  return flags;
}

function parseUnsignedInt(text: string, start: number, end: number): number {
  if (start >= end) return -1;
  let value = 0;
  let count = 0;
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c < 48 || c > 57) break;
    value = value * 10 + (c - 48);
    count++;
  }
  return count === 0 ? -1 : value;
}

function computeSemanticMaxMD(emitter: LlEmitter): number {
  let maxMD = 0;
  for (const tag of emitter.fieldAliasTags.values()) {
    if (tag > maxMD) maxMD = tag;
  }
  const mask = emitter.loopUnrollMask;
  if ((mask & 1) !== 0 && 1_000_002 > maxMD) maxMD = 1_000_002;
  if ((mask & 2) !== 0 && 1_000_004 > maxMD) maxMD = 1_000_004;
  if ((mask & 4) !== 0 && 1_000_008 > maxMD) maxMD = 1_000_008;
  if (emitter.omitMain && emitter.exportInit !== null && INIT_BODIES_NODE > maxMD) {
    maxMD = INIT_BODIES_NODE;
  }
  if (emitter.locations !== null) {
    const debugMax = emitter.locations.maxNodeId();
    if (debugMax > maxMD) maxMD = debugMax;
  }
  return maxMD;
}

function resolveCalleeSymbol(
  emitter: LlEmitter,
  calleeIrName: string,
  definedFnNames: ReadonlySet<string>,
  symbolRenames: ReadonlyMap<string, string> | undefined,
): string {
  const remap = (sym: string): string => {
    if (symbolRenames === undefined) return sym;
    const renamed = symbolRenames.get(`@${sym}`);
    return renamed !== undefined && renamed.charCodeAt(0) === 64 ? renamed.slice(1) : sym;
  };
  const fn = emitter.fnByName.get(calleeIrName);
  if (fn === undefined) return remap(mangleFunction(calleeIrName));
  if (fn.generator !== undefined) {
    const gs = remap(mangleGenSpawn(calleeIrName));
    if (definedFnNames.has(gs)) return gs;
    return remap(mangleFunction(calleeIrName));
  }
  if (fn.async === true) {
    const as = remap(mangleAsyncSpawn(calleeIrName));
    if (definedFnNames.has(as)) return as;
    return remap(mangleFunction(calleeIrName));
  }
  const hasInt32 = emitter.int32Abis.has(calleeIrName);
  const isBorrowed = emitter.callLifetimes.borrowed.has(calleeIrName);
  if (isBorrowed) {
    const bf = mangleBorrowedFunction(calleeIrName);
    if (hasInt32) {
      const bfi = remap(bf + INT32_ABI_SUFFIX);
      if (definedFnNames.has(bfi)) return bfi;
    }
    const bfr = remap(bf);
    if (definedFnNames.has(bfr)) return bfr;
  }
  const mf = mangleFunction(calleeIrName);
  if (hasInt32) {
    const mfi = remap(mf + INT32_ABI_SUFFIX);
    if (definedFnNames.has(mfi)) return mfi;
  }
  return remap(mf);
}

/** Builds the `SCMF01` binary module index sidecar directly from `emitter` and
 * the final emitted LLVM `parts` (whose elements concatenate with `"\n"`
 * separators into the exact emitted `.ll` UTF-8 byte stream). */
export function buildModuleIndexSidecar(
  emitter: LlEmitter,
  parts: readonly TextPart[],
  symbolRenames?: ReadonlyMap<string, string>,
): Uint8Array {
  // 1. Deduplicated source file table.
  const files: string[] = [];
  const fileIndexByPath = new Map<string, number>();
  const internFile = (path: string): number => {
    if (path === "") return NO_FILE_IDX;
    let idx = fileIndexByPath.get(path);
    if (idx === undefined) {
      idx = files.length;
      fileIndexByPath.set(path, idx);
      files.push(path);
    }
    return idx;
  };
  const entryFileIdx = internFile(emitter.mod.sourceFile);

  // 2. Semantic metadata already held in memory by `LlEmitter`.
  const initBodySet = new Set<string>(
    emitter.exportInit !== null ? initBodySymbols(emitter.mod, emitter.exportInit) : [],
  );
  // Always mark `%main` and `%init.*` / `%lazy.at.*` bodies as INIT_BODY even
  // when `--export-init` is not set.
  for (const fn of emitter.mod.functions) {
    if (fn.name === emitter.mod.entry || /^%(?:init|lazy\.at)\.\d+$/.test(fn.name)) {
      initBodySet.add(mangleFunction(fn.name));
      initBodySet.add(mangleBorrowedFunction(fn.name));
      initBodySet.add(mangleAsyncSpawn(fn.name));
    }
  }

  const parkingSet = emitter.cachedParkingFunctions();
  const calleeScan = emitter.nodeIndex.scan(CALLEE_KINDS);
  const allocScan = emitter.nodeIndex.scan(ALLOC_KINDS);

  const fnSemanticBySymbol = new Map<string, FnSemanticInfo>();
  const globalFileBySymbol = new Map<string, number>();
  const globalExtraFlagsBySymbol = new Map<string, number>();

  for (const fn of emitter.mod.functions) {
    const fileIdx = internFile(fn.loc.file);
    const mangled = mangleFunction(fn.name);
    const borrowed = mangleBorrowedFunction(fn.name);
    const isAsync = fn.async === true;
    const isGen = fn.generator !== undefined;
    const isExported = emitter.exportedFunctions.has(fn.name);
    const scanEntry = emitter.scannedFnMentions.get(fn.name);
    const hasParking =
      (parkingSet !== null && parkingSet.has(fn.name)) || scanEntry?.parks === true;

    let hasBoxedLocal = false;
    for (let i = 0; i < fn.locals.length; i++) {
      if (fn.locals[i]!.boxed === true) {
        hasBoxedLocal = true;
        break;
      }
    }
    const noAllocCandidate =
      !isAsync &&
      !isGen &&
      !hasBoxedLocal &&
      (emitter.checkFreeFunctions.has(fn.name) || emitter.nodeIndex.lacksKinds(fn, allocScan));

    let baseFlags = 0;
    if (
      initBodySet.has(mangled) ||
      initBodySet.has(borrowed) ||
      fn.name === emitter.mod.entry ||
      /^%(?:init|lazy\.at)\.\d+$/.test(fn.name)
    ) {
      baseFlags |= FN_FLAG_INIT_BODY;
    }
    if (isExported) baseFlags |= FN_FLAG_EXPORTED;
    if (isAsync) baseFlags |= FN_FLAG_ASYNC;
    if (hasParking) baseFlags |= FN_FLAG_HAS_PARKING;
    if (isGen) baseFlags |= FN_FLAG_GENERATOR;
    if (emitter.mayThrow.has(fn.name)) baseFlags |= FN_FLAG_MAY_THROW;
    if (emitter.unwindAbi.has(fn.name)) baseFlags |= FN_FLAG_UNWIND_ABI;
    if (noAllocCandidate) baseFlags |= FN_FLAG_NO_ALLOC_CANDIDATE;

    // Collect direct IR callees from `IrNodeIndex` (O(call sites), zero text scan).
    const rawCallees: string[] = [];
    const seenCallees = new Set<string>();
    const addCallee = (callee: string): void => {
      if (callee === "" || seenCallees.has(callee)) return;
      seenCallees.add(callee);
      rawCallees.push(callee);
    };
    eachNodeOfKinds(fn, calleeScan, (node) => {
      if (node.kind === "call") {
        addCallee(node.callee);
      } else if (node.kind === "new") {
        const ctor = `%${node.className}.constructor`;
        if (emitter.fnByName.has(ctor)) addCallee(ctor);
      } else if (node.kind === "closure") {
        addCallee(node.fnName);
      } else if (node.kind === "varRef") {
        if (emitter.fnByName.has(node.localId)) addCallee(node.localId);
      }
      return true;
    });
    if (scanEntry !== undefined) {
      for (let i = 0; i < scanEntry.mentions.length; i++) {
        addCallee(scanEntry.mentions[i]!);
      }
    }

    const info: FnSemanticInfo = {
      irName: fn.name,
      sourceFileIdx: fileIdx,
      flags: baseFlags,
      rawCallees,
    };

    // Register primary body symbol and all generated ABI/async/wrapper variants.
    fnSemanticBySymbol.set(mangled, info);
    if (emitter.callLifetimes.borrowed.has(fn.name)) {
      fnSemanticBySymbol.set(borrowed, info);
    }
    if (emitter.int32Abis.has(fn.name)) {
      fnSemanticBySymbol.set(mangled + INT32_ABI_SUFFIX, info);
      if (emitter.callLifetimes.borrowed.has(fn.name)) {
        fnSemanticBySymbol.set(borrowed + INT32_ABI_SUFFIX, info);
      }
    }
    if (isAsync) {
      fnSemanticBySymbol.set(mangleAsyncSpawn(fn.name), info);
      fnSemanticBySymbol.set(mangleAsyncAwaitCall(fn.name), info);
      fnSemanticBySymbol.set(mangleAsyncAdoptCall(fn.name), info);
      fnSemanticBySymbol.set(mangleAsyncInlineAwaitCall(fn.name), info);
      fnSemanticBySymbol.set(mangleAsyncDirectSpawn(fn.name), info);
      fnSemanticBySymbol.set(mangleTrampoline(fn.name), info);
    }
    if (isGen) {
      fnSemanticBySymbol.set(mangleGenSpawn(fn.name), info);
      fnSemanticBySymbol.set(mangleGenDrop(fn.name), info);
      fnSemanticBySymbol.set(mangleGenSourceClose(fn.name), info);
      fnSemanticBySymbol.set(mangleTrampoline(fn.name), info);
    }
    fnSemanticBySymbol.set(mangleWrapper(fn.name), info);
    fnSemanticBySymbol.set(mangleBorrowingWrapper(fn.name), info);

    // Function-value closure global belongs to the function's source file.
    if (fileIdx !== NO_FILE_IDX) {
      globalFileBySymbol.set(mangleFnClosure(fn.name), fileIdx);
    }

    // Kept-export external wrapper (`--keep-exports`).
    if (emitter.keepExports && isExported) {
      const extSym = /^[A-Za-z_][A-Za-z0-9_]*$/.test(fn.name) ? fn.name : `"${fn.name}"`;
      const wrapperInfo: FnSemanticInfo = {
        irName: fn.name,
        sourceFileIdx: fileIdx,
        flags: baseFlags | FN_FLAG_EXPORTED,
        rawCallees: [fn.name],
      };
      fnSemanticBySymbol.set(extSym, wrapperInfo);
      if (extSym !== fn.name) fnSemanticBySymbol.set(fn.name, wrapperInfo);
    }
  }

  // Export-init wrapper & exception helpers (`--export-init`).
  const entryTarget =
    emitter.fnByName.get(emitter.mod.entry)?.async === true
      ? mangleAsyncSpawn(emitter.mod.entry)
      : mangleFunction(emitter.mod.entry);
  if (emitter.exportInit !== null) {
    const initSym = exportInitSymbol(emitter.mod, emitter.exportInit);
    const initInfo: FnSemanticInfo = {
      irName: null,
      sourceFileIdx: entryFileIdx,
      flags: FN_FLAG_INIT_BODY | FN_FLAG_EXPORTED,
      rawCallees: [],
      directLlvmCallees: [entryTarget],
    };
    fnSemanticBySymbol.set(initSym, initInfo);
    const excPending = `"${emitter.exportInit}.exc_pending"`;
    const excClear = `"${emitter.exportInit}.exc_clear"`;
    const excInfo: FnSemanticInfo = {
      irName: null,
      sourceFileIdx: entryFileIdx,
      flags: FN_FLAG_EXPORTED | FN_FLAG_COMPILER_HELPER,
      rawCallees: [],
    };
    fnSemanticBySymbol.set(excPending, excInfo);
    fnSemanticBySymbol.set(excClear, excInfo);
  }

  // Executable entry wrapper (`main` / `sc_context_entry` / `__main_argc_argv`).
  const mainInfo: FnSemanticInfo = {
    irName: null,
    sourceFileIdx: entryFileIdx,
    flags: FN_FLAG_EXPORTED | FN_FLAG_COMPILER_HELPER,
    rawCallees: [],
    directLlvmCallees: [entryTarget],
  };
  fnSemanticBySymbol.set("main", mainInfo);
  fnSemanticBySymbol.set("sc_context_entry", mainInfo);
  fnSemanticBySymbol.set("__main_argc_argv", mainInfo);

  // Library-mode exports (`--lib`).
  if (emitter.mod.lib !== undefined) {
    for (const exp of emitter.mod.lib.exports) {
      const targetFn = emitter.fnByName.get(exp.fnName);
      const expFileIdx = targetFn !== undefined ? internFile(targetFn.loc.file) : entryFileIdx;
      fnSemanticBySymbol.set(exp.symbol, {
        irName: exp.fnName,
        sourceFileIdx: expFileIdx,
        flags: FN_FLAG_EXPORTED | (exp.async === true ? FN_FLAG_ASYNC : 0),
        rawCallees: [exp.fnName],
      });
    }
    fnSemanticBySymbol.set(emitter.mod.lib.initSymbol, {
      irName: null,
      sourceFileIdx: entryFileIdx,
      flags: FN_FLAG_INIT_BODY | FN_FLAG_EXPORTED,
      rawCallees: [],
      directLlvmCallees: [entryTarget],
    });
  }

  // Module globals & probe semaphores & IC file slots.
  for (const g of emitter.mod.globals ?? []) {
    const gSym = mangleGlobal(g.id);
    globalExtraFlagsBySymbol.set(
      gSym,
      (globalExtraFlagsBySymbol.get(gSym) ?? 0) | GLOBAL_FLAG_MODULE_GLOBAL,
    );
    const gFile = g.source?.loc.file ?? "";
    if (gFile !== "") {
      globalFileBySymbol.set(gSym, internFile(gFile));
    }
  }
  for (const sema of emitter.elfProbeSemaphores) {
    globalExtraFlagsBySymbol.set(
      sema,
      (globalExtraFlagsBySymbol.get(sema) ?? 0) | GLOBAL_FLAG_PROBE_SEMA,
    );
  }
  if (emitter.jsIcTableMode) {
    for (const [group] of emitter.icFileSiteCounts) {
      const slot = emitter.icFileSlot(group);
      globalExtraFlagsBySymbol.set(
        slot,
        (globalExtraFlagsBySymbol.get(slot) ?? 0) | GLOBAL_FLAG_IC_SITE,
      );
      if (group !== "") {
        globalFileBySymbol.set(slot, internFile(group));
      }
    }
  }

  // 3. Single-pass exact UTF-8 byte boundary scan over the final `parts` array.
  //    Function bodies are skipped in O(1) via SIMD `indexOf("\n}")`; ASCII
  //    parts use O(1) arithmetic (`partBaseByte + charPos`).
  const scannedFns: ScannedFn[] = [];
  const scannedDecls: ScannedDecl[] = [];
  const scannedGlobals: ScannedGlobal[] = [];
  const scannedAttrs: ScannedAttr[] = [];
  const scannedMetas: ScannedMeta[] = [];
  const scannedTypeDefs: ScannedTypeDef[] = [];

  let streamByteOffset = 0;
  let observedMaxMD = 0;
  let hasRuntimeDecl = false;
  let inDefine: ActiveDefine | null = null;
  let inGlobal: ActiveGlobal | null = null;

  for (let partIdx = 0; partIdx < parts.length; partIdx++) {
    if (partIdx > 0) streamByteOffset += 1; // `"\n"` separator emitted between parts
    const text = textOfPart(parts[partIdx]!);
    const partBaseByte = streamByteOffset;
    const len = text.length;
    if (len === 0) continue;

    const partByteLen = Buffer.byteLength(text, "utf8");
    const isAscii = partByteLen === len;
    let lastChar = 0;
    let lastByte = 0;
    const toByte = (charPos: number): number => {
      if (isAscii) return partBaseByte + charPos;
      if (charPos > lastChar) {
        lastByte += Buffer.byteLength(text.slice(lastChar, charPos), "utf8");
        lastChar = charPos;
      }
      return partBaseByte + lastByte;
    };

    let pos = 0;
    while (pos < len) {
      if (inDefine !== null) {
        if (text.charCodeAt(pos) === 125 /* } */ && (pos + 1 === len || text.charCodeAt(pos + 1) === 10)) {
          scannedFns.push({
            name: inDefine.name,
            byteStart: inDefine.byteStart,
            byteEnd: toByte(pos + 1),
            isInternal: inDefine.isInternal,
          });
          inDefine = null;
          pos = pos + 1 < len ? pos + 2 : len;
          continue;
        }
        let found = text.indexOf("\n}", pos);
        while (found >= 0) {
          const after = found + 2;
          if (after === len || text.charCodeAt(after) === 10) {
            scannedFns.push({
              name: inDefine.name,
              byteStart: inDefine.byteStart,
              byteEnd: toByte(after),
              isInternal: inDefine.isInternal,
            });
            inDefine = null;
            pos = after < len ? after + 1 : len;
            break;
          }
          found = text.indexOf("\n}", after);
        }
        if (inDefine !== null) break;
        continue;
      }

      const nl = text.indexOf("\n", pos);
      const lineEnd = nl < 0 ? len : nl;
      const nextPos = nl < 0 ? len : nl + 1;

      if (inGlobal !== null) {
        inGlobal.depth += lineBracketDepth(text, pos, lineEnd);
        if (inGlobal.depth <= 0) {
          scannedGlobals.push({
            name: inGlobal.name,
            byteStart: inGlobal.byteStart,
            byteEnd: toByte(lineEnd),
            flags: inGlobal.flags,
          });
          inGlobal = null;
        }
        pos = nextPos;
        continue;
      }

      if (pos === lineEnd) {
        pos = nextPos;
        continue;
      }

      const ch = text.charCodeAt(pos);
      if (ch === 59 /* ; */) {
        pos = nextPos;
        continue;
      }

      if (ch === 100 /* d */) {
        if (text.startsWith("define ", pos)) {
          const at = indexOfCharInRange(text, pos + 7, lineEnd, 64 /* @ */);
          if (at >= 0) {
            const symEnd = readSymbolToken(text, at + 1, lineEnd);
            const name = text.slice(at + 1, symEnd);
            const isInternal =
              hasKeywordInHeader(text, pos + 7, at, "internal") ||
              hasKeywordInHeader(text, pos + 7, at, "private");
            const byteStart = toByte(pos);
            // Single-line empty define edge case (e.g. `define void @f() {}`).
            const trimmedEnd = lineEnd > pos && text.charCodeAt(lineEnd - 1) === 125;
            const hasLineComment = indexOfCharInRange(text, pos, lineEnd, 59 /* ; */) >= 0;
            if (trimmedEnd && !hasLineComment) {
              scannedFns.push({
                name,
                byteStart,
                byteEnd: toByte(lineEnd),
                isInternal,
              });
            } else {
              inDefine = { name, byteStart, isInternal };
            }
          }
          pos = nextPos;
          continue;
        }
        if (text.startsWith("declare ", pos)) {
          const at = indexOfCharInRange(text, pos + 8, lineEnd, 64 /* @ */);
          if (at >= 0) {
            const symEnd = readSymbolToken(text, at + 1, lineEnd);
            const name = text.slice(at + 1, symEnd);
            const bare = unquoteSymbol(name);
            let flags = 0;
            if (bare.startsWith("scr_") || bare.startsWith("sc_")) {
              flags |= DECL_FLAG_RUNTIME;
              hasRuntimeDecl = true;
            }
            if (bare.startsWith("llvm.")) flags |= DECL_FLAG_INTRINSIC;
            const declSemi = indexOfCharInRange(text, symEnd, lineEnd, 59 /* ; */);
            const declAttrEnd = declSemi >= 0 ? declSemi : lineEnd;
            if (hasKeywordInHeader(text, symEnd, declAttrEnd, "cold")) flags |= DECL_FLAG_COLD;
            scannedDecls.push({
              name,
              byteStart: toByte(pos),
              byteEnd: toByte(lineEnd),
              flags,
            });
          }
          pos = nextPos;
          continue;
        }
        pos = nextPos;
        continue;
      }

      if (ch === 64 /* @ */) {
        const eq = findEquals(text, pos + 1, lineEnd);
        if (eq > pos + 1) {
          const symEnd = readSymbolToken(text, pos + 1, eq);
          const name = text.slice(pos + 1, symEnd);
          const flags = parseGlobalHeaderFlags(text, eq, lineEnd);
          if (
            (flags & GLOBAL_FLAG_EXTERNAL) !== 0 &&
            (name.startsWith("scr_") || name.startsWith("sc_"))
          ) {
            hasRuntimeDecl = true;
          }
          const depth = lineBracketDepth(text, pos, lineEnd);
          if (depth > 0) {
            inGlobal = { name, byteStart: toByte(pos), flags, depth };
          } else {
            scannedGlobals.push({
              name,
              byteStart: toByte(pos),
              byteEnd: toByte(lineEnd),
              flags,
            });
          }
        }
        pos = nextPos;
        continue;
      }

      if (ch === 97 /* a */ && text.startsWith("attributes #", pos)) {
        const attrId = parseUnsignedInt(text, pos + 12, lineEnd);
        if (attrId >= 0) {
          scannedAttrs.push({
            attrId,
            byteStart: toByte(pos),
            byteEnd: toByte(lineEnd),
          });
        }
        pos = nextPos;
        continue;
      }

      if (ch === 33 /* ! */ && pos + 1 < lineEnd) {
        const eq = findEquals(text, pos + 1, lineEnd);
        if (eq > pos + 1) {
          const nextCh = text.charCodeAt(pos + 1);
          if (nextCh >= 48 && nextCh <= 57) {
            const mdId = parseUnsignedInt(text, pos + 1, eq);
            if (mdId >= 0) {
              if (mdId > observedMaxMD) observedMaxMD = mdId;
              scannedMetas.push({
                name: null,
                mdId,
                byteStart: toByte(pos),
                byteEnd: toByte(lineEnd),
              });
            }
          } else {
            let nameEnd = eq;
            while (nameEnd > pos + 1 && text.charCodeAt(nameEnd - 1) === 32) nameEnd--;
            const name = text.slice(pos + 1, nameEnd);
            scannedMetas.push({
              name,
              mdId: NO_MD_ID,
              byteStart: toByte(pos),
              byteEnd: toByte(lineEnd),
            });
          }
        }
        pos = nextPos;
        continue;
      }

      if (ch === 37 /* % */) {
        const eq = findEquals(text, pos + 1, lineEnd);
        if (eq > pos + 1) {
          let rhs = eq + 1;
          while (rhs < lineEnd && text.charCodeAt(rhs) === 32) rhs++;
          if (text.startsWith("type ", rhs)) {
            const symEnd = readSymbolToken(text, pos + 1, eq);
            const name = text.slice(pos + 1, symEnd);
            scannedTypeDefs.push({
              name,
              byteStart: toByte(pos),
              byteEnd: toByte(lineEnd),
            });
          }
        }
        pos = nextPos;
        continue;
      }

      pos = nextPos;
    }

    streamByteOffset = partBaseByte + partByteLen;
  }

  const totalLlvmBytes = streamByteOffset;
  if (totalLlvmBytes > 0xffffffff) {
    throw new Error(
      `SCMF01 module index: emitted LLVM IR (${totalLlvmBytes} bytes) exceeds 4 GiB u32 span range`,
    );
  }

  const maxMD = Math.max(computeSemanticMaxMD(emitter), observedMaxMD);

  // Build set of surviving defined function names so direct callees resolve
  // to the exact surviving LLVM symbol (accounting for borrowed/int32/symbol-fold).
  const definedFnNames = new Set<string>();
  for (let i = 0; i < scannedFns.length; i++) {
    definedFnNames.add(scannedFns[i]!.name);
  }

  // 4. Intern all strings into a single deduplicated UTF-8 string pool.
  const strings: string[] = [];
  const stringByteLens: number[] = [];
  const stringIdxByText = new Map<string, number>();
  let totalStringBytes = 0;
  const internStr = (value: string): number => {
    let idx = stringIdxByText.get(value);
    if (idx === undefined) {
      idx = strings.length;
      const bLen = Buffer.byteLength(value, "utf8");
      strings.push(value);
      stringByteLens.push(bLen);
      stringIdxByText.set(value, idx);
      totalStringBytes += bLen;
    }
    return idx;
  };

  const fileStrIdxs = new Uint32Array(files.length);
  for (let i = 0; i < files.length; i++) {
    fileStrIdxs[i] = internStr(files[i]!);
  }

  // Prepare function records + flat CSR callee edges.
  const fnCount = scannedFns.length;
  const fnNameIdxs = new Uint32Array(fnCount);
  const fnIrNameIdxs = new Uint32Array(fnCount);
  const fnFileIdxs = new Uint32Array(fnCount);
  const fnFlags = new Uint32Array(fnCount);
  const fnCalleeStarts = new Uint32Array(fnCount);
  const fnCalleeCounts = new Uint32Array(fnCount);
  const calleeEdgeStrIdxs: number[] = [];

  for (let i = 0; i < fnCount; i++) {
    const fn = scannedFns[i]!;
    fnNameIdxs[i] = internStr(fn.name);
    const sem = fnSemanticBySymbol.get(fn.name) ?? fnSemanticBySymbol.get(unquoteSymbol(fn.name));

    let flags = sem !== undefined ? sem.flags : FN_FLAG_COMPILER_HELPER;
    if (fn.isInternal) {
      flags |= FN_FLAG_INTERNAL;
    } else {
      flags |= FN_FLAG_EXPORTED;
    }
    if (initBodySet.has(fn.name)) {
      flags |= FN_FLAG_INIT_BODY;
    }

    fnIrNameIdxs[i] = sem !== undefined && sem.irName !== null ? internStr(sem.irName) : NO_STRING_IDX;
    fnFileIdxs[i] = sem !== undefined ? sem.sourceFileIdx : NO_FILE_IDX;
    fnFlags[i] = flags;

    const calleeStart = calleeEdgeStrIdxs.length;
    if (sem !== undefined) {
      const seenResolved = new Set<string>();
      if (sem.directLlvmCallees !== undefined) {
        for (let k = 0; k < sem.directLlvmCallees.length; k++) {
          const sym = sem.directLlvmCallees[k]!;
          const remapped =
            symbolRenames?.get(`@${sym}`) !== undefined
              ? symbolRenames.get(`@${sym}`)!.slice(1)
              : sym;
          if (!seenResolved.has(remapped)) {
            seenResolved.add(remapped);
            calleeEdgeStrIdxs.push(internStr(remapped));
          }
        }
      }
      for (let k = 0; k < sem.rawCallees.length; k++) {
        const resolved = resolveCalleeSymbol(emitter, sem.rawCallees[k]!, definedFnNames, symbolRenames);
        if (resolved !== fn.name && !seenResolved.has(resolved)) {
          seenResolved.add(resolved);
          calleeEdgeStrIdxs.push(internStr(resolved));
        }
      }
    }
    fnCalleeStarts[i] = calleeStart;
    fnCalleeCounts[i] = calleeEdgeStrIdxs.length - calleeStart;
  }

  // Prepare decls, globals, metas, typeDefs string indices.
  const declCount = scannedDecls.length;
  const declNameIdxs = new Uint32Array(declCount);
  for (let i = 0; i < declCount; i++) {
    declNameIdxs[i] = internStr(scannedDecls[i]!.name);
  }

  const globalCount = scannedGlobals.length;
  const globalNameIdxs = new Uint32Array(globalCount);
  const globalFileIdxs = new Uint32Array(globalCount);
  const globalFinalFlags = new Uint32Array(globalCount);
  for (let i = 0; i < globalCount; i++) {
    const g = scannedGlobals[i]!;
    globalNameIdxs[i] = internStr(g.name);
    let flags = g.flags | (globalExtraFlagsBySymbol.get(g.name) ?? 0);
    let fileIdx = globalFileBySymbol.get(g.name) ?? NO_FILE_IDX;
    // Per-function owner-renamed IC/group/spec-bail globals
    // (`sc_js_ic.<fnSym>.<k>`, `sc_dyn_read_ic.<fnSym>.<k>`,
    // `sc_js_group.<fnSym>.<k>`, `sc_spec_bails.<fnSym>.<k>`) inherit their
    // owning function's source file.
    const isIcSite =
      g.name.startsWith("sc_js_ic_") ||
      g.name.startsWith("sc_js_ic.") ||
      g.name.startsWith("sc_dyn_read_ic_") ||
      g.name.startsWith("sc_dyn_read_ic.") ||
      g.name.startsWith("sc_js_group_") ||
      g.name.startsWith("sc_js_group.");
    if (isIcSite || g.name.startsWith("sc_spec_bails.")) {
      if (isIcSite) flags |= GLOBAL_FLAG_IC_SITE;
      if (fileIdx === NO_FILE_IDX) {
        const dot1 = g.name.indexOf(".");
        const dot2 = dot1 >= 0 ? g.name.lastIndexOf(".") : -1;
        if (dot1 >= 0 && dot2 > dot1) {
          const ownerSym = g.name.slice(dot1 + 1, dot2);
          const ownerSem = fnSemanticBySymbol.get(ownerSym);
          if (ownerSem !== undefined) fileIdx = ownerSem.sourceFileIdx;
        }
      }
    }
    globalFileIdxs[i] = fileIdx;
    globalFinalFlags[i] = flags;
  }

  const attrCount = scannedAttrs.length;
  const metaCount = scannedMetas.length;
  const metaNameIdxs = new Uint32Array(metaCount);
  for (let i = 0; i < metaCount; i++) {
    const m = scannedMetas[i]!;
    metaNameIdxs[i] = m.name !== null ? internStr(m.name) : NO_STRING_IDX;
  }

  const typeDefCount = scannedTypeDefs.length;
  const typeDefNameIdxs = new Uint32Array(typeDefCount);
  for (let i = 0; i < typeDefCount; i++) {
    typeDefNameIdxs[i] = internStr(scannedTypeDefs[i]!.name);
  }

  // 5. Compute moduleFlags.
  let moduleFlags = 0;
  if (emitter.keepExports) moduleFlags |= MOD_FLAG_KEEP_EXPORTS;
  if (emitter.omitMain) moduleFlags |= MOD_FLAG_OMIT_MAIN;
  if (emitter.ltoExports) moduleFlags |= MOD_FLAG_LTO_EXPORTS;
  if (emitter.supportClosure) moduleFlags |= MOD_FLAG_SUPPORT_CLOSURE;
  if (emitter.mod.threadInstances === true) moduleFlags |= MOD_FLAG_THREAD_INSTANCES;
  if (emitter.mod.workers === true) moduleFlags |= MOD_FLAG_WORKERS;
  if (emitter.wasi) moduleFlags |= MOD_FLAG_WASI;
  if (emitter.wasmFreestanding) moduleFlags |= MOD_FLAG_WASM_FREESTANDING;
  if (emitter.unwindAbi.size > 0) moduleFlags |= MOD_FLAG_UNWIND_ABI;
  if (emitter.debug !== null) moduleFlags |= MOD_FLAG_HAS_DEBUG_INFO;
  if (emitter.targetOptions.sourceOrigins === true) moduleFlags |= MOD_FLAG_HAS_SOURCE_ORIGINS;
  if (emitter.targetOptions.artifactOrigins !== undefined && emitter.targetOptions.artifactOrigins !== false) {
    moduleFlags |= MOD_FLAG_HAS_ARTIFACT_ORIGINS;
  }
  if (hasRuntimeDecl) moduleFlags |= MOD_FLAG_HAS_RUNTIME_DECLS;
  if (emitter.elfProbeSemaphores.size > 0) moduleFlags |= MOD_FLAG_HAS_PROBE_SEMAPHORES;

  // 6. Compute exact 4-byte-aligned section offsets and allocate ONE buffer.
  const stringCount = strings.length;
  const fileCount = files.length;
  const calleeEdgeCount = calleeEdgeStrIdxs.length;

  const stringOffsetsOff = SCMF_HEADER_SIZE + SCMF_SECTION_DIR_SIZE; // 112
  const stringDataOff = stringOffsetsOff + (stringCount + 1) * 4;
  const filesOff = align4(stringDataOff + totalStringBytes);
  const fnsOff = filesOff + fileCount * 4;
  const calleeEdgesOff = fnsOff + fnCount * SCMF_FN_STRIDE;
  const declsOff = calleeEdgesOff + calleeEdgeCount * 4;
  const globalsOff = declsOff + declCount * SCMF_DECL_STRIDE;
  const attrsOff = globalsOff + globalCount * SCMF_GLOBAL_STRIDE;
  const metasOff = attrsOff + attrCount * SCMF_ATTR_STRIDE;
  const typeDefsOff = metasOff + metaCount * SCMF_META_STRIDE;
  const totalSidecarBytes = typeDefsOff + typeDefCount * SCMF_TYPEDEF_STRIDE;

  const buf = Buffer.alloc(totalSidecarBytes);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // Header (64 bytes).
  for (let i = 0; i < 8; i++) buf[i] = SCMF_MAGIC[i]!;
  view.setUint32(8, SCMF_VERSION, true);
  view.setUint32(12, moduleFlags >>> 0, true);
  view.setUint32(16, totalLlvmBytes >>> 0, true);
  view.setUint32(20, Math.floor(totalLlvmBytes / 4294967296) >>> 0, true);
  view.setUint32(24, maxMD >>> 0, true);
  view.setUint32(28, stringCount >>> 0, true);
  view.setUint32(32, fileCount >>> 0, true);
  view.setUint32(36, fnCount >>> 0, true);
  view.setUint32(40, declCount >>> 0, true);
  view.setUint32(44, globalCount >>> 0, true);
  view.setUint32(48, attrCount >>> 0, true);
  view.setUint32(52, metaCount >>> 0, true);
  view.setUint32(56, calleeEdgeCount >>> 0, true);
  view.setUint32(60, SCMF_HEADER_SIZE, true);

  // Section Directory (48 bytes).
  view.setUint32(64, stringOffsetsOff >>> 0, true);
  view.setUint32(68, stringDataOff >>> 0, true);
  view.setUint32(72, filesOff >>> 0, true);
  view.setUint32(76, fnsOff >>> 0, true);
  view.setUint32(80, calleeEdgesOff >>> 0, true);
  view.setUint32(84, declsOff >>> 0, true);
  view.setUint32(88, globalsOff >>> 0, true);
  view.setUint32(92, attrsOff >>> 0, true);
  view.setUint32(96, metasOff >>> 0, true);
  view.setUint32(100, typeDefCount >>> 0, true);
  view.setUint32(104, typeDefsOff >>> 0, true);
  view.setUint32(108, 0, true);

  // String pool: offsets + UTF-8 bytes.
  let strCursor = 0;
  for (let i = 0; i < stringCount; i++) {
    view.setUint32(stringOffsetsOff + i * 4, strCursor >>> 0, true);
    const bLen = stringByteLens[i]!;
    if (bLen > 0) {
      buf.write(strings[i]!, stringDataOff + strCursor, bLen, "utf8");
      strCursor += bLen;
    }
  }
  view.setUint32(stringOffsetsOff + stringCount * 4, strCursor >>> 0, true);

  // Source file table.
  for (let i = 0; i < fileCount; i++) {
    view.setUint32(filesOff + i * 4, fileStrIdxs[i]!, true);
  }

  // Defined functions table.
  for (let i = 0; i < fnCount; i++) {
    const fn = scannedFns[i]!;
    const off = fnsOff + i * SCMF_FN_STRIDE;
    view.setUint32(off + 0, fnNameIdxs[i]!, true);
    view.setUint32(off + 4, fn.byteStart >>> 0, true);
    view.setUint32(off + 8, fn.byteEnd >>> 0, true);
    view.setUint32(off + 12, fnFileIdxs[i]!, true);
    view.setUint32(off + 16, fnFlags[i]!, true);
    view.setUint32(off + 20, fnCalleeStarts[i]!, true);
    view.setUint32(off + 24, fnCalleeCounts[i]!, true);
    view.setUint32(off + 28, fnIrNameIdxs[i]!, true);
  }

  // Callee edges CSR array.
  for (let i = 0; i < calleeEdgeCount; i++) {
    view.setUint32(calleeEdgesOff + i * 4, calleeEdgeStrIdxs[i]! >>> 0, true);
  }

  // Declarations table.
  for (let i = 0; i < declCount; i++) {
    const d = scannedDecls[i]!;
    const off = declsOff + i * SCMF_DECL_STRIDE;
    view.setUint32(off + 0, declNameIdxs[i]!, true);
    view.setUint32(off + 4, d.byteStart >>> 0, true);
    view.setUint32(off + 8, d.byteEnd >>> 0, true);
    view.setUint32(off + 12, d.flags >>> 0, true);
  }

  // Globals table.
  for (let i = 0; i < globalCount; i++) {
    const g = scannedGlobals[i]!;
    const off = globalsOff + i * SCMF_GLOBAL_STRIDE;
    view.setUint32(off + 0, globalNameIdxs[i]!, true);
    view.setUint32(off + 4, g.byteStart >>> 0, true);
    view.setUint32(off + 8, g.byteEnd >>> 0, true);
    view.setUint32(off + 12, globalFileIdxs[i]!, true);
    view.setUint32(off + 16, globalFinalFlags[i]!, true);
  }

  // Attributes table.
  for (let i = 0; i < attrCount; i++) {
    const a = scannedAttrs[i]!;
    const off = attrsOff + i * SCMF_ATTR_STRIDE;
    view.setUint32(off + 0, a.attrId >>> 0, true);
    view.setUint32(off + 4, a.byteStart >>> 0, true);
    view.setUint32(off + 8, a.byteEnd >>> 0, true);
  }

  // Metadata table.
  for (let i = 0; i < metaCount; i++) {
    const m = scannedMetas[i]!;
    const off = metasOff + i * SCMF_META_STRIDE;
    view.setUint32(off + 0, metaNameIdxs[i]!, true);
    view.setUint32(off + 4, m.mdId >>> 0, true);
    view.setUint32(off + 8, m.byteStart >>> 0, true);
    view.setUint32(off + 12, m.byteEnd >>> 0, true);
  }

  // Type definitions table.
  for (let i = 0; i < typeDefCount; i++) {
    const t = scannedTypeDefs[i]!;
    const off = typeDefsOff + i * SCMF_TYPEDEF_STRIDE;
    view.setUint32(off + 0, typeDefNameIdxs[i]!, true);
    view.setUint32(off + 4, t.byteStart >>> 0, true);
    view.setUint32(off + 8, t.byteEnd >>> 0, true);
  }

  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Zero-copy O(1) indexed reader over an encoded `SCMF01` sidecar buffer. */
export class ModuleIndexView {
  private readonly bytes: Uint8Array;
  private readonly buf: Buffer;
  private readonly view: DataView;

  readonly version: number;
  readonly moduleFlags: number;
  readonly totalLlvmBytes: number;
  readonly maxMD: number;
  readonly stringCount: number;
  readonly fileCount: number;
  readonly fnCount: number;
  readonly declCount: number;
  readonly globalCount: number;
  readonly attrCount: number;
  readonly metaCount: number;
  readonly calleeEdgeCount: number;
  readonly typeDefCount: number;

  private readonly stringOffsetsOff: number;
  private readonly stringDataOff: number;
  private readonly filesOff: number;
  private readonly fnsOff: number;
  private readonly calleeEdgesOff: number;
  private readonly declsOff: number;
  private readonly globalsOff: number;
  private readonly attrsOff: number;
  private readonly metasOff: number;
  private readonly typeDefsOff: number;

  constructor(bytes: Uint8Array) {
    if (bytes.byteLength < SCMF_HEADER_SIZE + SCMF_SECTION_DIR_SIZE) {
      throw new Error(`SCMF01 decode error: buffer too small (${bytes.byteLength} bytes)`);
    }
    for (let i = 0; i < 8; i++) {
      if (bytes[i] !== SCMF_MAGIC[i]) {
        throw new Error("SCMF01 decode error: invalid magic header");
      }
    }
    this.bytes = bytes;
    this.buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.view = view;

    const version = view.getUint32(8, true);
    if (version !== SCMF_VERSION) {
      throw new Error(`SCMF01 decode error: unsupported version ${version}`);
    }
    this.version = version;
    this.moduleFlags = view.getUint32(12, true);
    const totalLo = view.getUint32(16, true);
    const totalHi = view.getUint32(20, true);
    this.totalLlvmBytes = totalHi * 4294967296 + totalLo;
    this.maxMD = view.getUint32(24, true);
    this.stringCount = view.getUint32(28, true);
    this.fileCount = view.getUint32(32, true);
    this.fnCount = view.getUint32(36, true);
    this.declCount = view.getUint32(40, true);
    this.globalCount = view.getUint32(44, true);
    this.attrCount = view.getUint32(48, true);
    this.metaCount = view.getUint32(52, true);
    this.calleeEdgeCount = view.getUint32(56, true);
    const dirOff = view.getUint32(60, true);
    if (dirOff + SCMF_SECTION_DIR_SIZE > bytes.byteLength) {
      throw new Error("SCMF01 decode error: section directory out of bounds");
    }

    this.stringOffsetsOff = view.getUint32(dirOff + 0, true);
    this.stringDataOff = view.getUint32(dirOff + 4, true);
    this.filesOff = view.getUint32(dirOff + 8, true);
    this.fnsOff = view.getUint32(dirOff + 12, true);
    this.calleeEdgesOff = view.getUint32(dirOff + 16, true);
    this.declsOff = view.getUint32(dirOff + 20, true);
    this.globalsOff = view.getUint32(dirOff + 24, true);
    this.attrsOff = view.getUint32(dirOff + 28, true);
    this.metasOff = view.getUint32(dirOff + 32, true);
    this.typeDefCount = view.getUint32(dirOff + 36, true);
    this.typeDefsOff = view.getUint32(dirOff + 40, true);

    const checkRange = (off: number, byteLen: number, label: string): void => {
      if (off + byteLen > bytes.byteLength) {
        throw new Error(`SCMF01 decode error: ${label} section out of bounds`);
      }
    };
    checkRange(this.stringOffsetsOff, (this.stringCount + 1) * 4, "stringOffsets");
    const totalStrBytes = view.getUint32(this.stringOffsetsOff + this.stringCount * 4, true);
    checkRange(this.stringDataOff, totalStrBytes, "stringData");
    checkRange(this.filesOff, this.fileCount * 4, "files");
    checkRange(this.fnsOff, this.fnCount * SCMF_FN_STRIDE, "functions");
    checkRange(this.calleeEdgesOff, this.calleeEdgeCount * 4, "calleeEdges");
    checkRange(this.declsOff, this.declCount * SCMF_DECL_STRIDE, "decls");
    checkRange(this.globalsOff, this.globalCount * SCMF_GLOBAL_STRIDE, "globals");
    checkRange(this.attrsOff, this.attrCount * SCMF_ATTR_STRIDE, "attrs");
    checkRange(this.metasOff, this.metaCount * SCMF_META_STRIDE, "metas");
    checkRange(this.typeDefsOff, this.typeDefCount * SCMF_TYPEDEF_STRIDE, "typeDefs");
  }

  /** Reads string `idx` from the UTF-8 string pool in O(1). */
  stringAt(idx: number): string {
    if (idx < 0 || idx >= this.stringCount) {
      throw new Error(`SCMF01 decode error: string index ${idx} out of range`);
    }
    const start = this.view.getUint32(this.stringOffsetsOff + idx * 4, true);
    const end = this.view.getUint32(this.stringOffsetsOff + (idx + 1) * 4, true);
    if (end < start || this.stringDataOff + end > this.bytes.byteLength) {
      throw new Error(`SCMF01 decode error: string ${idx} byte range [${start}, ${end}) invalid`);
    }
    return this.buf.toString("utf8", this.stringDataOff + start, this.stringDataOff + end);
  }

  fileAt(idx: number): string {
    const strIdx = this.view.getUint32(this.filesOff + idx * 4, true);
    return this.stringAt(strIdx);
  }

  fnByteStart(idx: number): number {
    return this.view.getUint32(this.fnsOff + idx * SCMF_FN_STRIDE + 4, true);
  }

  fnByteEnd(idx: number): number {
    return this.view.getUint32(this.fnsOff + idx * SCMF_FN_STRIDE + 8, true);
  }

  fnFlags(idx: number): number {
    return this.view.getUint32(this.fnsOff + idx * SCMF_FN_STRIDE + 16, true);
  }

  fnSourceFileIdx(idx: number): number {
    return this.view.getUint32(this.fnsOff + idx * SCMF_FN_STRIDE + 12, true);
  }

  fnAt(idx: number): ModuleIndexFunction {
    const off = this.fnsOff + idx * SCMF_FN_STRIDE;
    const name = this.stringAt(this.view.getUint32(off + 0, true));
    const byteStart = this.view.getUint32(off + 4, true);
    const byteEnd = this.view.getUint32(off + 8, true);
    const sourceFileIdx = this.view.getUint32(off + 12, true);
    const flags = this.view.getUint32(off + 16, true);
    const calleeStart = this.view.getUint32(off + 20, true);
    const calleeCount = this.view.getUint32(off + 24, true);
    if (calleeStart + calleeCount > this.calleeEdgeCount) {
      throw new Error(`SCMF01 decode error: function ${idx} callee slice out of range`);
    }
    const irNameIdx = this.view.getUint32(off + 28, true);
    const irName = irNameIdx === NO_STRING_IDX ? null : this.stringAt(irNameIdx);
    const callees = new Array<string>(calleeCount);
    for (let k = 0; k < calleeCount; k++) {
      const edgeStrIdx = this.view.getUint32(this.calleeEdgesOff + (calleeStart + k) * 4, true);
      callees[k] = this.stringAt(edgeStrIdx);
    }
    return { name, irName, byteStart, byteEnd, sourceFileIdx, flags, callees };
  }

  declAt(idx: number): ModuleIndexDecl {
    const off = this.declsOff + idx * SCMF_DECL_STRIDE;
    return {
      name: this.stringAt(this.view.getUint32(off + 0, true)),
      byteStart: this.view.getUint32(off + 4, true),
      byteEnd: this.view.getUint32(off + 8, true),
      flags: this.view.getUint32(off + 12, true),
    };
  }

  globalAt(idx: number): ModuleIndexGlobal {
    const off = this.globalsOff + idx * SCMF_GLOBAL_STRIDE;
    return {
      name: this.stringAt(this.view.getUint32(off + 0, true)),
      byteStart: this.view.getUint32(off + 4, true),
      byteEnd: this.view.getUint32(off + 8, true),
      sourceFileIdx: this.view.getUint32(off + 12, true),
      flags: this.view.getUint32(off + 16, true),
    };
  }

  attrAt(idx: number): ModuleIndexAttr {
    const off = this.attrsOff + idx * SCMF_ATTR_STRIDE;
    return {
      attrId: this.view.getUint32(off + 0, true),
      byteStart: this.view.getUint32(off + 4, true),
      byteEnd: this.view.getUint32(off + 8, true),
    };
  }

  metaAt(idx: number): ModuleIndexMeta {
    const off = this.metasOff + idx * SCMF_META_STRIDE;
    const nameIdx = this.view.getUint32(off + 0, true);
    return {
      name: nameIdx === NO_STRING_IDX ? null : this.stringAt(nameIdx),
      mdId: this.view.getUint32(off + 4, true),
      byteStart: this.view.getUint32(off + 8, true),
      byteEnd: this.view.getUint32(off + 12, true),
    };
  }

  typeDefAt(idx: number): ModuleIndexTypeDef {
    const off = this.typeDefsOff + idx * SCMF_TYPEDEF_STRIDE;
    return {
      name: this.stringAt(this.view.getUint32(off + 0, true)),
      byteStart: this.view.getUint32(off + 4, true),
      byteEnd: this.view.getUint32(off + 8, true),
    };
  }
}

/** Decodes a complete `SCMF01` binary module index sidecar into strongly typed
 * arrays. Consumers that only need targeted O(1) lookups can instantiate
 * `new ModuleIndexView(bytes)` directly. */
export function decodeModuleIndexSidecar(bytes: Uint8Array): DecodedModuleIndex {
  const idx = new ModuleIndexView(bytes);
  const files = new Array<string>(idx.fileCount);
  for (let i = 0; i < idx.fileCount; i++) files[i] = idx.fileAt(i);
  const functions = new Array<ModuleIndexFunction>(idx.fnCount);
  for (let i = 0; i < idx.fnCount; i++) functions[i] = idx.fnAt(i);
  const decls = new Array<ModuleIndexDecl>(idx.declCount);
  for (let i = 0; i < idx.declCount; i++) decls[i] = idx.declAt(i);
  const globals = new Array<ModuleIndexGlobal>(idx.globalCount);
  for (let i = 0; i < idx.globalCount; i++) globals[i] = idx.globalAt(i);
  const attrs = new Array<ModuleIndexAttr>(idx.attrCount);
  for (let i = 0; i < idx.attrCount; i++) attrs[i] = idx.attrAt(i);
  const metas = new Array<ModuleIndexMeta>(idx.metaCount);
  for (let i = 0; i < idx.metaCount; i++) metas[i] = idx.metaAt(i);
  const typeDefs = new Array<ModuleIndexTypeDef>(idx.typeDefCount);
  for (let i = 0; i < idx.typeDefCount; i++) typeDefs[i] = idx.typeDefAt(i);
  return {
    version: idx.version,
    moduleFlags: idx.moduleFlags,
    totalLlvmBytes: idx.totalLlvmBytes,
    maxMD: idx.maxMD,
    files,
    functions,
    decls,
    globals,
    attrs,
    metas,
    typeDefs,
  };
}
