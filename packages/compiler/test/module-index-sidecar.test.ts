import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { compile } from "../src/index.js";
import { deserializeModule } from "../src/ir/serialize.js";
import type { IrModule } from "../src/ir/ir.js";
import { emitLlvmModuleParts } from "../src/backend/llvm/emitter.js";
import {
  FN_FLAG_ASYNC,
  FN_FLAG_COMPILER_HELPER,
  FN_FLAG_EXPORTED,
  FN_FLAG_INIT_BODY,
  FN_FLAG_INTERNAL,
  FN_FLAG_NO_ALLOC_CANDIDATE,
  GLOBAL_FLAG_MODULE_GLOBAL,
  MOD_FLAG_KEEP_EXPORTS,
  MOD_FLAG_OMIT_MAIN,
  ModuleIndexView,
  NO_FILE_IDX,
  NO_MD_ID,
  SCMF_MAGIC,
  SCMF_VERSION,
  decodeModuleIndexSidecar,
  type DecodedModuleIndex,
} from "../src/backend/llvm/module-index-sidecar.js";
import {
  scriptcEmbedCopyIrIndexAt,
  scriptcEmbedCopyLlvmAt,
  scriptcEmbedIrIndexLen,
  scriptcEmbedLlvmTotalLen,
  scriptcEmbedLowerBorrowed,
  scriptcEmbedLowerIrBorrowed,
  scriptcEmbedResetResult,
} from "../src/embed/borrowed-lower.js";
import { EmbedTestHost } from "./embed-host.js";

/** Concatenates `emitLlvmModuleParts` output into the exact UTF-8 byte stream
 * written by `scriptcEmbedCopyLlvmAt`. */
function concatPartsUtf8(parts: readonly string[]): Buffer {
  const chunks = new Array<Buffer>(parts.length);
  for (let i = 0; i < parts.length; i++) {
    chunks[i] = Buffer.from(parts[i]!, "utf8");
  }
  return Buffer.concat(chunks);
}

/** Verifies every structural and byte-span invariant of an `SCMF01` sidecar
 * against the exact emitted UTF-8 `.ll` buffer. */
function assertAllSpansExact(
  fullBuf: Buffer,
  sidecarBytes: Uint8Array,
): DecodedModuleIndex {
  const decoded = decodeModuleIndexSidecar(sidecarBytes);
  const view = new ModuleIndexView(sidecarBytes);

  expect(decoded.version).toBe(SCMF_VERSION);
  expect(decoded.totalLlvmBytes).toBe(fullBuf.length);
  expect(view.totalLlvmBytes).toBe(fullBuf.length);
  expect(view.fnCount).toBe(decoded.functions.length);
  expect(view.declCount).toBe(decoded.decls.length);
  expect(view.globalCount).toBe(decoded.globals.length);
  expect(view.attrCount).toBe(decoded.attrs.length);
  expect(view.metaCount).toBe(decoded.metas.length);
  expect(view.typeDefCount).toBe(decoded.typeDefs.length);

  // Verify every defined function span.
  expect(decoded.functions.length).toBeGreaterThan(0);
  let prevFnEnd = 0;
  for (let i = 0; i < decoded.functions.length; i++) {
    const fn = decoded.functions[i]!;
    expect(fn.byteStart).toBeGreaterThanOrEqual(prevFnEnd);
    expect(fn.byteEnd).toBeGreaterThan(fn.byteStart);
    expect(fn.byteEnd).toBeLessThanOrEqual(fullBuf.length);
    prevFnEnd = fn.byteEnd;

    // Cross-check O(1) zero-copy view accessors.
    expect(view.fnByteStart(i)).toBe(fn.byteStart);
    expect(view.fnByteEnd(i)).toBe(fn.byteEnd);
    expect(view.fnFlags(i)).toBe(fn.flags);
    expect(view.fnSourceFileIdx(i)).toBe(fn.sourceFileIdx);

    const slice = fullBuf.subarray(fn.byteStart, fn.byteEnd).toString("utf8");
    expect(slice.startsWith("define ")).toBe(true);
    expect(slice.endsWith("}")).toBe(true);
    const firstNl = slice.indexOf("\n");
    const header = firstNl < 0 ? slice : slice.slice(0, firstNl);
    expect(header.includes(`@${fn.name}(`)).toBe(true);

    // Linkage flag matches header text.
    const headerBeforeAt = header.slice(0, header.indexOf("@"));
    const headerInternal =
      headerBeforeAt.includes("internal ") || headerBeforeAt.includes("private ");
    if (headerInternal) {
      expect((fn.flags & FN_FLAG_INTERNAL) !== 0).toBe(true);
    } else {
      expect((fn.flags & FN_FLAG_EXPORTED) !== 0).toBe(true);
    }

    if (fn.sourceFileIdx !== NO_FILE_IDX) {
      expect(fn.sourceFileIdx).toBeLessThan(decoded.files.length);
    }
  }

  // Verify every declaration span.
  for (const decl of decoded.decls) {
    expect(decl.byteEnd).toBeGreaterThan(decl.byteStart);
    expect(decl.byteEnd).toBeLessThanOrEqual(fullBuf.length);
    const slice = fullBuf.subarray(decl.byteStart, decl.byteEnd).toString("utf8");
    expect(slice.startsWith("declare ")).toBe(true);
    expect(slice.includes(`@${decl.name}(`)).toBe(true);
  }

  // Verify every global span.
  for (const glob of decoded.globals) {
    expect(glob.byteEnd).toBeGreaterThan(glob.byteStart);
    expect(glob.byteEnd).toBeLessThanOrEqual(fullBuf.length);
    const slice = fullBuf.subarray(glob.byteStart, glob.byteEnd).toString("utf8");
    expect(slice.startsWith(`@${glob.name}`)).toBe(true);
    expect(slice.includes("=")).toBe(true);
    if (glob.sourceFileIdx !== NO_FILE_IDX) {
      expect(glob.sourceFileIdx).toBeLessThan(decoded.files.length);
    }
  }

  // Verify every attribute group span.
  expect(decoded.attrs.length).toBeGreaterThan(0);
  for (const attr of decoded.attrs) {
    expect(attr.byteEnd).toBeGreaterThan(attr.byteStart);
    expect(attr.byteEnd).toBeLessThanOrEqual(fullBuf.length);
    const slice = fullBuf.subarray(attr.byteStart, attr.byteEnd).toString("utf8");
    expect(slice.startsWith(`attributes #${attr.attrId} = {`)).toBe(true);
    expect(slice.endsWith("}")).toBe(true);
  }

  // Verify every metadata span and maxMD.
  let observedMaxMD = 0;
  for (const meta of decoded.metas) {
    expect(meta.byteEnd).toBeGreaterThan(meta.byteStart);
    expect(meta.byteEnd).toBeLessThanOrEqual(fullBuf.length);
    const slice = fullBuf.subarray(meta.byteStart, meta.byteEnd).toString("utf8");
    if (meta.mdId !== NO_MD_ID) {
      expect(slice.startsWith(`!${meta.mdId} = `)).toBe(true);
      if (meta.mdId > observedMaxMD) observedMaxMD = meta.mdId;
    } else {
      expect(meta.name).not.toBeNull();
      expect(slice.startsWith(`!${meta.name!} = `)).toBe(true);
    }
  }
  expect(decoded.maxMD).toBe(observedMaxMD);

  // Verify every named type definition span.
  expect(decoded.typeDefs.length).toBeGreaterThan(0);
  for (const td of decoded.typeDefs) {
    expect(td.byteEnd).toBeGreaterThan(td.byteStart);
    expect(td.byteEnd).toBeLessThanOrEqual(fullBuf.length);
    const slice = fullBuf.subarray(td.byteStart, td.byteEnd).toString("utf8");
    expect(slice.startsWith(`%${td.name} = type `)).toBe(true);
  }

  // Count check against full text to ensure NO top-level `define ` was missed.
  const fullText = fullBuf.toString("utf8");
  const actualDefines = fullText.match(/^define /gm)?.length ?? 0;
  expect(decoded.functions.length).toBe(actualDefines);
  const actualDeclares = fullText.match(/^declare /gm)?.length ?? 0;
  expect(decoded.decls.length).toBe(actualDeclares);
  const actualAttrs = fullText.match(/^attributes #\d+ = \{/gm)?.length ?? 0;
  expect(decoded.attrs.length).toBe(actualAttrs);

  return decoded;
}

async function compileTsToIr(entryFile: string, outDir: string, keepExports = false): Promise<IrModule> {
  const irPath = join(outDir, "prog.ir.json");
  const res = await compile(entryFile, {
    outDir,
    outPath: irPath,
    outputKind: "ir",
    ...(keepExports ? { keepExports: true } : {}),
  });
  if (!res.ok) {
    throw new Error(res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
  }
  return deserializeModule(readFileSync(irPath, "utf8"));
}

test("multi-file UTF-8 module: exact UTF-8 byte spans, semantic metadata, callees, and flags", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-scmf01-utf8-"));
  try {
    // Include multi-byte UTF-8 directory & filenames (CJK, accented Latin, emoji)
    // so emitted LLVM IR comments & debug/origin strings diverge in UTF-8 bytes
    // vs UTF-16 code units!
    const unicodeSubdir = join(dir, "モジュール_café_🚀");
    mkdirSync(unicodeSubdir, { recursive: true });
    const mathPath = join(unicodeSubdir, "計算_math.ts");
    const workPath = join(dir, "worker_é.ts");
    const entryPath = join(dir, "entry_日本語.ts");

    writeFileSync(
      mathPath,
      [
        "export let globalScale = 3;",
        "export function bumpScale(delta: number): void {",
        "  globalScale = globalScale + delta;",
        "}",
        "export function pureAdd(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "export function scaledSum(a: number, b: number): number {",
        "  return pureAdd(a, b) * globalScale;",
        "}",
        "",
      ].join("\n"),
    );

    writeFileSync(
      workPath,
      [
        'import { scaledSum } from "./モジュール_café_🚀/計算_math.js";',
        "export class BoxedLabel {",
        "  constructor(public readonly label: string, public readonly value: number) {}",
        "  describe(): string {",
        '    return `${this.label}: café 日本語 🚀 = ${this.value}`;',
        "  }",
        "}",
        "export async function runAsyncJob(x: number): Promise<string> {",
        "  const total = await Promise.resolve(scaledSum(x, 7));",
        '  const box = new BoxedLabel("結果_🎯", total);',
        "  return box.describe();",
        "}",
        "",
      ].join("\n"),
    );

    writeFileSync(
      entryPath,
      [
        'import { bumpScale, pureAdd, scaledSum } from "./モジュール_café_🚀/計算_math.js";',
        'import { runAsyncJob } from "./worker_é.js";',
        "export function exportedCompute(n: number): number {",
        "  bumpScale(n > 10 ? 1 : 0);",
        "  return scaledSum(n, pureAdd(n, 1));",
        "}",
        "export async function exportedEntry(n: number): Promise<string> {",
        "  return await runAsyncJob(exportedCompute(n));",
        "}",
        "void exportedEntry(5);",
        "",
      ].join("\n"),
    );

    const mod = await compileTsToIr(entryPath, join(dir, "out-ir"), true);
    const indexOut: { bytes?: Uint8Array } = {};
    const parts = emitLlvmModuleParts(mod, {
      sourceOrigins: true,
      keepExports: true,
      omitMain: true,
      exportInit: "test_mod_init",
      supportClosure: true,
      moduleIndexOut: indexOut,
    });

    expect(indexOut.bytes).toBeDefined();
    const sidecarBytes = indexOut.bytes!;
    const fullBuf = concatPartsUtf8(parts);
    const fullText = fullBuf.toString("utf8");

    // Stress-test assertion: UTF-8 byte length MUST strictly exceed UTF-16 length
    // because of non-ASCII Unicode file paths / comments in the emitted `.ll`.
    expect(fullBuf.length).toBeGreaterThan(fullText.length);

    const decoded = assertAllSpansExact(fullBuf, sidecarBytes);

    // Module flags reflect keepExports + omitMain.
    expect((decoded.moduleFlags & MOD_FLAG_KEEP_EXPORTS) !== 0).toBe(true);
    expect((decoded.moduleFlags & MOD_FLAG_OMIT_MAIN) !== 0).toBe(true);

    // All three multi-byte UTF-8 source files appear deduplicated in files[].
    expect(decoded.files.some((f) => f.endsWith("計算_math.ts"))).toBe(true);
    expect(decoded.files.some((f) => f.endsWith("worker_é.ts"))).toBe(true);
    expect(decoded.files.some((f) => f.endsWith("entry_日本語.ts"))).toBe(true);

    // Check init-body flags on exportInit and module initializers.
    const initFn = decoded.functions.find((f) => f.name === "test_mod_init");
    expect(initFn).toBeDefined();
    expect((initFn!.flags & FN_FLAG_INIT_BODY) !== 0).toBe(true);
    expect((initFn!.flags & FN_FLAG_EXPORTED) !== 0).toBe(true);
    expect(initFn!.callees.length).toBeGreaterThan(0);

    // Check pure leaf function flags, owning file, and no-alloc candidate.
    const pureAddFn = decoded.functions.find((f) => f.irName?.endsWith(".pureAdd") === true || f.irName === "pureAdd");
    expect(pureAddFn).toBeDefined();
    expect(pureAddFn!.sourceFileIdx).not.toBe(NO_FILE_IDX);
    expect(decoded.files[pureAddFn!.sourceFileIdx]!.endsWith("計算_math.ts")).toBe(true);
    expect((pureAddFn!.flags & FN_FLAG_NO_ALLOC_CANDIDATE) !== 0).toBe(true);
    expect((pureAddFn!.flags & FN_FLAG_COMPILER_HELPER) === 0).toBe(true);

    // Check caller -> direct callee edge (scaledSum -> pureAdd).
    const scaledSumFn = decoded.functions.find(
      (f) =>
        (f.irName?.endsWith(".scaledSum") === true || f.irName === "scaledSum") &&
        (f.flags & FN_FLAG_INTERNAL) !== 0,
    );
    expect(scaledSumFn).toBeDefined();
    expect(scaledSumFn!.callees.some((c) => c.includes("pureAdd"))).toBe(true);

    // Check async function flag.
    const asyncJobFn = decoded.functions.find(
      (f) => f.irName?.endsWith(".runAsyncJob") === true || f.irName === "runAsyncJob",
    );
    expect(asyncJobFn).toBeDefined();
    expect((asyncJobFn!.flags & FN_FLAG_ASYNC) !== 0).toBe(true);

    // Check exported kept-export wrapper (`exportedCompute`).
    const exportedWrapper = decoded.functions.find((f) => f.name === "exportedCompute");
    expect(exportedWrapper).toBeDefined();
    expect((exportedWrapper!.flags & FN_FLAG_EXPORTED) !== 0).toBe(true);
    expect(exportedWrapper!.sourceFileIdx).not.toBe(NO_FILE_IDX);
    expect(decoded.files[exportedWrapper!.sourceFileIdx]!.endsWith("entry_日本語.ts")).toBe(true);

    // Check module global has MODULE_GLOBAL flag and owning file.
    const scaleGlobal = decoded.globals.find((g) => g.name.includes("globalScale"));
    expect(scaleGlobal).toBeDefined();
    expect((scaleGlobal!.flags & GLOBAL_FLAG_MODULE_GLOBAL) !== 0).toBe(true);
    expect(scaleGlobal!.sourceFileIdx).not.toBe(NO_FILE_IDX);
    expect(decoded.files[scaleGlobal!.sourceFileIdx]!.endsWith("計算_math.ts")).toBe(true);
    // Also verify noBodyFold: true (multi-part line-by-line defines like main/init).
    const noFoldOut: { bytes?: Uint8Array } = {};
    const noFoldParts = emitLlvmModuleParts(mod, {
      noBodyFold: true,
      sourceOrigins: true,
      moduleIndexOut: noFoldOut,
    });
    expect(noFoldOut.bytes).toBeDefined();
    assertAllSpansExact(concatPartsUtf8(noFoldParts), noFoldOut.bytes!);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

test("cold emit and emit-units-v1 warm cache hit produce byte-for-byte identical SCMF01 sidecars", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-scmf01-cache-"));
  const cacheDir = join(dir, "emit-units-v1");
  try {
    writeFileSync(
      join(dir, "lib.ts"),
      [
        "export function helperA(x: number): number {",
        "  return x * 3 + 1;",
        "}",
        "export function helperB(x: number): string {",
        '  return `val=héllo_世界_${helperA(x)}`;',
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "main.ts"),
      [
        'import { helperA, helperB } from "./lib.js";',
        "function run(n: number): void {",
        "  console.log(helperA(n), helperB(n));",
        "}",
        "run(12);",
        "",
      ].join("\n"),
    );

    const mod = await compileTsToIr(join(dir, "main.ts"), join(dir, "out-ir"));

    const uncachedOut: { bytes?: Uint8Array } = {};
    const uncachedParts = emitLlvmModuleParts(mod, {
      sourceOrigins: true,
      moduleIndexOut: uncachedOut,
    });
    const uncachedBuf = concatPartsUtf8(uncachedParts);
    expect(uncachedOut.bytes).toBeDefined();

    // Cold cache populate.
    const coldOut: { bytes?: Uint8Array } = {};
    const coldParts = emitLlvmModuleParts(mod, {
      sourceOrigins: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "scmf01-test-v1",
      moduleIndexOut: coldOut,
    });
    const coldBuf = concatPartsUtf8(coldParts);
    expect(coldBuf.equals(uncachedBuf)).toBe(true);
    expect(Buffer.from(coldOut.bytes!).equals(Buffer.from(uncachedOut.bytes!))).toBe(true);

    // Warm cache 100% hit.
    const warmOut: { bytes?: Uint8Array } = {};
    const warmParts = emitLlvmModuleParts(mod, {
      sourceOrigins: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "scmf01-test-v1",
      moduleIndexOut: warmOut,
    });
    const warmBuf = concatPartsUtf8(warmParts);
    expect(warmBuf.equals(uncachedBuf)).toBe(true);
    expect(Buffer.from(warmOut.bytes!).equals(Buffer.from(uncachedOut.bytes!))).toBe(true);

    assertAllSpansExact(warmBuf, warmOut.bytes!);
    // Also verify noBodyFold: true (multi-part line-by-line defines like main/init).
    const noFoldOut: { bytes?: Uint8Array } = {};
    const noFoldParts = emitLlvmModuleParts(mod, {
      noBodyFold: true,
      sourceOrigins: true,
      moduleIndexOut: noFoldOut,
    });
    expect(noFoldOut.bytes).toBeDefined();
    assertAllSpansExact(concatPartsUtf8(noFoldParts), noFoldOut.bytes!);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

test("embed C-ABI exposes scriptcEmbedIrIndexLen / scriptcEmbedCopyIrIndexAt matching emitted LLVM stream", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-scmf01-embed-"));
  try {
    const helperPath = join(dir, "helper_café.ts");
    const entryPath = join(dir, "entry.ts");
    writeFileSync(
      helperPath,
      [
        "export function doubleVal(x: number): number {",
        "  return x + x;",
        "}",
        "export function greet(name: string): string {",
        '  return `こんにちは ${name} 🌟`;',
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      entryPath,
      [
        'import { doubleVal, greet } from "./helper_café.js";',
        "export function apiEntry(n: number): number {",
        '  const s = greet("world");',
        "  return doubleVal(n) + s.length;",
        "}",
        "if (apiEntry(0) < 0) throw new Error('unreachable');",
        "",
      ].join("\n"),
    );

    const host = new EmbedTestHost(entryPath);
    try {
      const req = host.request({
        keepExports: true,
        exportInit: "embed_unit_init",
        supportClosure: true,
        artifactOrigins: true,
      });
      const emptyFacts = new Uint8Array(0);

      // Lowering-only call emits no LLVM and no IR index.
      expect(scriptcEmbedLowerIrBorrowed(req, req.length, emptyFacts, 0)).toBe(0);
      expect(scriptcEmbedLlvmTotalLen()).toBe(0);
      expect(scriptcEmbedIrIndexLen()).toBe(0);

      // Full borrowed lower + emit populates both LLVM stream and SCMF01 sidecar.
      expect(scriptcEmbedLowerBorrowed(req, req.length, emptyFacts, 0)).toBe(0);
      const llvmLen = scriptcEmbedLlvmTotalLen();
      const indexLen = scriptcEmbedIrIndexLen();
      expect(llvmLen).toBeGreaterThan(0);
      expect(indexLen).toBeGreaterThan(112);

      // Capacity / offset error checks matching scriptcEmbedCopyLlvmAt.
      const tooSmall = new Uint8Array(16);
      expect(scriptcEmbedCopyIrIndexAt(tooSmall, 0, tooSmall.length)).toBe(-2);
      expect(scriptcEmbedCopyIrIndexAt(new Uint8Array(indexLen), -1, indexLen)).toBe(-2);

      // Copy at non-zero offset to verify offset handling.
      const padded = new Uint8Array(indexLen + 16);
      expect(scriptcEmbedCopyIrIndexAt(padded, 8, indexLen)).toBe(indexLen);
      const sidecarSlice = padded.subarray(8, 8 + indexLen);

      // Copy LLVM bytes via scriptcEmbedCopyLlvmAt.
      const llvmBuf = Buffer.alloc(llvmLen);
      expect(scriptcEmbedCopyLlvmAt(llvmBuf, 0, llvmBuf.length)).toBe(llvmLen);

      const decoded = assertAllSpansExact(llvmBuf, sidecarSlice);

      // Verify quoted exception helper symbols emitted by supportClosure + throwing init.
      const excPending = decoded.functions.find((f) => f.name === '"embed_unit_init.exc_pending"');
      const excClear = decoded.functions.find((f) => f.name === '"embed_unit_init.exc_clear"');
      expect(excPending).toBeDefined();
      expect(excClear).toBeDefined();

      // Reset clears both lengths to 0.
      scriptcEmbedResetResult();
      expect(scriptcEmbedLlvmTotalLen()).toBe(0);
      expect(scriptcEmbedIrIndexLen()).toBe(0);
    } finally {
      host.dispose();
    }
  } finally {
    scriptcEmbedResetResult();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

test("decodeModuleIndexSidecar rejects malformed magic, unsupported version, and truncated buffers", () => {
  expect(() => decodeModuleIndexSidecar(new Uint8Array(10))).toThrow(/too small/i);

  const badMagic = new Uint8Array(128);
  expect(() => decodeModuleIndexSidecar(badMagic)).toThrow(/invalid magic/i);

  const badVersion = new Uint8Array(128);
  for (let i = 0; i < 8; i++) badVersion[i] = SCMF_MAGIC[i]!;
  new DataView(badVersion.buffer).setUint32(8, 99, true);
  expect(() => decodeModuleIndexSidecar(badVersion)).toThrow(/unsupported version/i);
});
