/** End-to-end tests for zero-copy VO1 `EmbedLowerRequest` / `EmbedLowerMeta`
 * wiring in `borrowed-lower.ts`, plus `"VO1R"` binary `getSourceFile` requests
 * and immediate `vo1Active = true` on borrowed TS 7.1 sessions. */
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, expect, test } from "vitest";
import {
  scriptcEmbedCopyIrAt,
  scriptcEmbedCopyIrIndexAt,
  scriptcEmbedCopyLlvmAt,
  scriptcEmbedCopyMeta,
  scriptcEmbedEmitIr,
  scriptcEmbedIrIndexLen,
  scriptcEmbedIrTotalLen,
  scriptcEmbedLlvmTotalLen,
  scriptcEmbedLowerBorrowed,
  scriptcEmbedLowerIrBorrowed,
  scriptcEmbedMetaLen,
} from "../src/embed/borrowed-lower.js";
import {
  decodeEmbedLowerMetaFrame,
  encodeEmbedLowerRequestFrame,
  verifyEmbedLowerMetaFrameStatic,
  type EmbedCompilerOptions as Vo1EmbedCompilerOptions,
  type EmbedKeyValue as Vo1EmbedKeyValue,
  type EmbedLowerMeta as Vo1EmbedLowerMeta,
  type EmbedLowerRequest as Vo1EmbedLowerRequest,
} from "../src/embed/embed_lower_vo1.gen.js";
import { SCMF_MAGIC, decodeModuleIndexSidecar } from "../src/backend/llvm/module-index-sidecar.js";
import { IR_CODEC_LAYOUT } from "../src/ir/codec.generated.js";
import { IR_VERSION } from "../src/ir/serialize.js";
import { Ts7Session } from "../src/frontend/ts7/session.js";
import { encodeVo1GetSourceFileRequest } from "../src/frontend/ts7/semantic-vo1.js";
import { EmbedTestHost, type EmbedTestOptions } from "./embed-host.js";

const require = createRequire(import.meta.url);
const repoRoot = join(import.meta.dirname, "../../..");
const declRoot = dirname(require.resolve("@scriptc/compiler/scriptc.d.ts"));

const scratchDirs: string[] = [];
const hosts: EmbedTestHost[] = [];

afterAll(() => {
  for (const h of hosts) h.dispose();
  for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
});

function makeWorkspace(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-embed-vo1-"));
  scratchDirs.push(dir);
  symlinkSync(join(repoRoot, "node_modules"), join(dir, "node_modules"));
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text, "utf8");
  }
  return dir;
}

interface JsonWireRequest {
  entryPath: string;
  snapshotId: number;
  project: {
    id: string;
    handle?: number;
    configFileName: string;
    rootFiles: string[];
    compilerOptions: Record<string, unknown>;
  };
  keepExports: boolean;
  ltoExports: boolean;
  exportInit: string;
  supportClosure?: boolean;
  threadInstances?: boolean;
  target?: string;
  wasmFreestanding?: boolean;
  artifactOrigins: boolean;
  ffiProfilePath: string;
  declarationRoot?: string;
  define?: Record<string, string>;
  emitWorkers?: number;
  unitStore?: { directory?: string; host?: boolean };
  skipGlobalDiagnostics?: boolean;
  skipSemanticDiagnostics?: boolean;
  fileDigests?: Record<string, string>;
}

function recordToKeyValues(rec: Readonly<Record<string, string>> | undefined): Vo1EmbedKeyValue[] {
  if (rec === undefined) return [];
  return Object.entries(rec).map(([key, value]) => ({ key, value }));
}

/** Converts an `EmbedTestHost` JSON request into an equivalent VO1 `EmbedLowerRequest` frame. */
function buildVo1RequestFromHost(
  host: EmbedTestHost,
  options: EmbedTestOptions & {
    readonly skipSemanticDiagnostics?: boolean;
    readonly fileDigests?: Readonly<Record<string, string>>;
    readonly emitWorkers?: number;
  } = {},
): Uint8Array {
  const jsonBytes = host.request(options);
  const parsed = JSON.parse(Buffer.from(jsonBytes).toString("utf8")) as JsonWireRequest;
  const co = parsed.project.compilerOptions;
  const extraOpts: Record<string, unknown> = {};
  const knownKeys = new Set([
    "target",
    "module",
    "moduleResolution",
    "moduleDetection",
    "jsx",
    "strict",
    "allowJs",
    "checkJs",
    "noImplicitAny",
    "strictNullChecks",
    "exactOptionalPropertyTypes",
    "noUncheckedIndexedAccess",
    "useDefineForClassFields",
    "experimentalDecorators",
    "emitDecoratorMetadata",
    "allowSyntheticDefaultImports",
    "esModuleInterop",
    "verbatimModuleSyntax",
    "isolatedModules",
    "erasableSyntaxOnly",
    "skipLibCheck",
    "noLib",
    "lib",
    "types",
    "typeRoots",
    "customConditions",
  ]);
  for (const [k, v] of Object.entries(co)) {
    if (v === undefined) continue;
    if (!knownKeys.has(k) || v === false || v === 0 || (Array.isArray(v) && v.length === 0)) {
      extraOpts[k] = v;
    }
  }
  const voCo: Vo1EmbedCompilerOptions = {
    scriptTarget: typeof co["target"] === "number" ? co["target"] : 0,
    module: typeof co["module"] === "number" ? co["module"] : 0,
    moduleResolution: typeof co["moduleResolution"] === "number" ? co["moduleResolution"] : 0,
    moduleDetection: typeof co["moduleDetection"] === "number" ? co["moduleDetection"] : 0,
    jsx: typeof co["jsx"] === "number" ? co["jsx"] : 0,
    strict: co["strict"] === true,
    allowJs: co["allowJs"] === true,
    checkJs: co["checkJs"] === true,
    noImplicitAny: co["noImplicitAny"] === true,
    strictNullChecks: co["strictNullChecks"] === true,
    exactOptionalPropertyTypes: co["exactOptionalPropertyTypes"] === true,
    noUncheckedIndexedAccess: co["noUncheckedIndexedAccess"] === true,
    useDefineForClassFields: co["useDefineForClassFields"] === true,
    experimentalDecorators: co["experimentalDecorators"] === true,
    emitDecoratorMetadata: co["emitDecoratorMetadata"] === true,
    allowSyntheticDefaultImports: co["allowSyntheticDefaultImports"] === true,
    esModuleInterop: co["esModuleInterop"] === true,
    verbatimModuleSyntax: co["verbatimModuleSyntax"] === true,
    isolatedModules: co["isolatedModules"] === true,
    erasableSyntaxOnly: co["erasableSyntaxOnly"] === true,
    skipLibCheck: co["skipLibCheck"] === true,
    noLib: co["noLib"] === true,
    lib: Array.isArray(co["lib"]) ? (co["lib"] as string[]) : [],
    types: Array.isArray(co["types"]) ? (co["types"] as string[]) : [],
    typeRoots: Array.isArray(co["typeRoots"]) ? (co["typeRoots"] as string[]) : [],
    customConditions: Array.isArray(co["customConditions"])
      ? (co["customConditions"] as string[])
      : [],
    rawOptionsJson: Object.keys(extraOpts).length > 0 ? JSON.stringify(extraOpts) : "",
  };
  const voReq: Vo1EmbedLowerRequest = {
    entryPath: parsed.entryPath,
    snapshotId: BigInt(parsed.snapshotId),
    projectId: parsed.project.id,
    projectHandle: BigInt(parsed.project.handle ?? 0),
    configFileName: parsed.project.configFileName,
    rootFiles: parsed.project.rootFiles,
    compilerOptions: voCo,
    keepExports: parsed.keepExports,
    ltoExports: parsed.ltoExports,
    exportInit: parsed.exportInit,
    supportClosure: parsed.supportClosure === true,
    threadInstances: parsed.threadInstances === true,
    target: parsed.target ?? "",
    wasmFreestanding: parsed.wasmFreestanding === true,
    artifactOrigins: parsed.artifactOrigins,
    ffiProfilePath: parsed.ffiProfilePath,
    declarationRoot: parsed.declarationRoot ?? declRoot,
    defines: recordToKeyValues(parsed.define),
    emitWorkers: options.emitWorkers ?? parsed.emitWorkers ?? 1,
    unitStoreDirectory: parsed.unitStore?.directory ?? "",
    unitStoreHost: parsed.unitStore?.host === true,
    skipGlobalDiagnostics: parsed.skipGlobalDiagnostics === true,
    skipSemanticDiagnostics: options.skipSemanticDiagnostics === true,
    fileDigests: recordToKeyValues(options.fileDigests ?? parsed.fileDigests),
    stdlibOverrides: [],
  };
  return encodeEmbedLowerRequestFrame(voReq);
}

function readVo1EmbedResult(): {
  readonly metaBytes: Uint8Array;
  readonly meta: Vo1EmbedLowerMeta;
  readonly llvm: string;
  readonly irIndex: Uint8Array;
} {
  const metaBytes = new Uint8Array(scriptcEmbedMetaLen());
  expect(scriptcEmbedCopyMeta(metaBytes, metaBytes.length)).toBe(metaBytes.length);
  // Must be VO1 binary frame (starts with 'v','o','1',1), NOT JSON '{'
  expect(metaBytes[0]).toBe(0x76);
  expect(metaBytes[1]).toBe(0x6f);
  expect(metaBytes[2]).toBe(0x31);
  expect(metaBytes[3]).toBe(0x01);
  expect(verifyEmbedLowerMetaFrameStatic(metaBytes, metaBytes.length)).toBeGreaterThan(0);
  const decoded = decodeEmbedLowerMetaFrame(metaBytes, metaBytes.length);
  expect(decoded.ok).toBe(true);
  if (!decoded.ok) throw new Error("VO1 EmbedLowerMeta decode failed");

  const llvmLen = scriptcEmbedLlvmTotalLen();
  const llvmBytes = new Uint8Array(llvmLen);
  expect(scriptcEmbedCopyLlvmAt(llvmBytes, 0, llvmLen)).toBe(llvmLen);

  const idxLen = scriptcEmbedIrIndexLen();
  const irIndex = new Uint8Array(idxLen);
  expect(scriptcEmbedCopyIrIndexAt(irIndex, 0, idxLen)).toBe(idxLen);

  return {
    metaBytes,
    meta: decoded.value,
    llvm: Buffer.from(llvmBytes).toString("utf8"),
    irIndex,
  };
}

test("VO1 EmbedLowerRequest -> scriptcEmbedLowerBorrowed -> VO1 EmbedLowerMeta produces byte-identical LLVM IR, units, timings, and SCMF01 sidecar", () => {
  const dir = makeWorkspace({
    "dep.ts": [
      "export function scale(x: number, k: number): number {",
      "  return x * k + 1;",
      "}",
      "",
    ].join("\n"),
    "entry.ts": [
      'import { scale } from "./dep.js";',
      "",
      "export function entryMix(a: number, b: number): number {",
      "  return scale(a, 3) + scale(b, 5);",
      "}",
      "",
    ].join("\n"),
  });
  const entryPath = join(dir, "entry.ts");
  const host = new EmbedTestHost(entryPath);
  hosts.push(host);

  const opts: EmbedTestOptions = {
    keepExports: true,
    exportInit: "vo1_test_init",
    artifactOrigins: true,
    threadInstances: true,
    unitStore: { host: true },
  };
  const noFacts = new Uint8Array(0);

  // 1. JSON baseline (cold fill into unit store)
  const jsonReq = host.request(opts);
  expect(scriptcEmbedLowerBorrowed(jsonReq, jsonReq.length, noFacts, 0)).toBe(0);
  const jsonRes = host.result();
  const jsonMeta = jsonRes.meta as {
    ok: boolean;
    initBodies: string[];
    llvmTriple: string;
    jsObjectModel?: boolean;
    supportSources: string[];
    supportFlags: string[];
    runtimeDigest: string;
    timings?: Record<string, number>;
    units?: { applied: number; lowered: number; changed: string[] };
  };
  expect(jsonMeta.ok).toBe(true);
  expect(jsonMeta.units).toBeDefined();
  expect(jsonMeta.units!.lowered).toBeGreaterThan(0);

  const jsonIdxLen = scriptcEmbedIrIndexLen();
  const jsonIrIndex = new Uint8Array(jsonIdxLen);
  expect(scriptcEmbedCopyIrIndexAt(jsonIrIndex, 0, jsonIdxLen)).toBe(jsonIdxLen);

  // 2. VO1 request (warm unit-store reuse against the same host unit entries)
  const vo1Req = buildVo1RequestFromHost(host, opts);
  expect(vo1Req[0]).toBe(0x76); // 'v' (VO1 frame, not JSON '{')
  expect(scriptcEmbedLowerBorrowed(vo1Req, vo1Req.length, noFacts, 0)).toBe(0);
  const vo1Res = readVo1EmbedResult();

  // Byte-for-byte identical LLVM IR and SCMF01 sidecar!
  expect(vo1Res.llvm).toBe(jsonRes.llvm);
  expect(Buffer.from(vo1Res.irIndex).equals(Buffer.from(jsonIrIndex))).toBe(true);
  expect(vo1Res.irIndex.length).toBeGreaterThan(8);
  expect(Array.from(vo1Res.irIndex.subarray(0, 8))).toEqual(Array.from(SCMF_MAGIC));
  const decodedSidecar = decodeModuleIndexSidecar(vo1Res.irIndex);
  expect(decodedSidecar.totalLlvmBytes).toBe(Buffer.byteLength(vo1Res.llvm, "utf8"));
  expect(decodedSidecar.functions.some((f) => f.name.includes("entryMix"))).toBe(true);

  // Every metadata field matches identically
  expect(vo1Res.meta.ok).toBe(true);
  expect(vo1Res.meta.error).toBe("");
  expect(vo1Res.meta.diagnostics).toEqual([]);
  expect(vo1Res.meta.initBodies).toEqual(jsonMeta.initBodies);
  expect(vo1Res.meta.llvmTriple).toBe(jsonMeta.llvmTriple);
  expect(vo1Res.meta.jsObjectModel).toBe(jsonMeta.jsObjectModel === true);
  expect(vo1Res.meta.supportSources).toEqual(jsonMeta.supportSources);
  expect(vo1Res.meta.supportFlags).toEqual(jsonMeta.supportFlags);
  expect(vo1Res.meta.runtimeDigest).toBe(jsonMeta.runtimeDigest);
  expect(vo1Res.meta.timings).toBeDefined();
  expect(vo1Res.meta.timings!.frontendMs).toBeGreaterThanOrEqual(0);
  expect(vo1Res.meta.timings!.emitLlvmMs).toBeGreaterThanOrEqual(0);
  expect(vo1Res.meta.units).toBeDefined();
  expect(vo1Res.meta.units!.applied).toBe(jsonMeta.units!.lowered);
  expect(vo1Res.meta.units!.lowered).toBe(0);
  expect(vo1Res.meta.units!.changed).toEqual([]);

  // 3. Pure zero-JSON VO1 (rawOptionsJson === "") cold -> warm unit-store reuse
  const pureVo1Host = new EmbedTestHost(entryPath);
  hosts.push(pureVo1Host);
  const pureVo1ReqParsed = JSON.parse(
    Buffer.from(pureVo1Host.request(opts)).toString("utf8"),
  ) as JsonWireRequest;
  const pureVo1Co = pureVo1ReqParsed.project.compilerOptions;
  const pureVo1Bytes = encodeEmbedLowerRequestFrame({
    entryPath: pureVo1ReqParsed.entryPath,
    snapshotId: BigInt(pureVo1ReqParsed.snapshotId),
    projectId: pureVo1ReqParsed.project.id,
    projectHandle: BigInt(pureVo1ReqParsed.project.handle ?? 0),
    configFileName: pureVo1ReqParsed.project.configFileName,
    rootFiles: pureVo1ReqParsed.project.rootFiles,
    compilerOptions: {
      scriptTarget: typeof pureVo1Co["target"] === "number" ? pureVo1Co["target"] : 0,
      module: typeof pureVo1Co["module"] === "number" ? pureVo1Co["module"] : 0,
      moduleResolution:
        typeof pureVo1Co["moduleResolution"] === "number" ? pureVo1Co["moduleResolution"] : 0,
      moduleDetection:
        typeof pureVo1Co["moduleDetection"] === "number" ? pureVo1Co["moduleDetection"] : 0,
      jsx: typeof pureVo1Co["jsx"] === "number" ? pureVo1Co["jsx"] : 0,
      strict: pureVo1Co["strict"] === true,
      allowJs: pureVo1Co["allowJs"] === true,
      checkJs: pureVo1Co["checkJs"] === true,
      noImplicitAny: pureVo1Co["noImplicitAny"] === true,
      strictNullChecks: pureVo1Co["strictNullChecks"] === true,
      exactOptionalPropertyTypes: pureVo1Co["exactOptionalPropertyTypes"] === true,
      noUncheckedIndexedAccess: pureVo1Co["noUncheckedIndexedAccess"] === true,
      useDefineForClassFields: pureVo1Co["useDefineForClassFields"] === true,
      experimentalDecorators: pureVo1Co["experimentalDecorators"] === true,
      emitDecoratorMetadata: pureVo1Co["emitDecoratorMetadata"] === true,
      allowSyntheticDefaultImports: pureVo1Co["allowSyntheticDefaultImports"] === true,
      esModuleInterop: pureVo1Co["esModuleInterop"] === true,
      verbatimModuleSyntax: pureVo1Co["verbatimModuleSyntax"] === true,
      isolatedModules: pureVo1Co["isolatedModules"] === true,
      erasableSyntaxOnly: pureVo1Co["erasableSyntaxOnly"] === true,
      skipLibCheck: pureVo1Co["skipLibCheck"] === true,
      noLib: pureVo1Co["noLib"] === true,
      lib: Array.isArray(pureVo1Co["lib"]) ? (pureVo1Co["lib"] as string[]) : [],
      types: Array.isArray(pureVo1Co["types"]) ? (pureVo1Co["types"] as string[]) : [],
      typeRoots: Array.isArray(pureVo1Co["typeRoots"]) ? (pureVo1Co["typeRoots"] as string[]) : [],
      customConditions: Array.isArray(pureVo1Co["customConditions"])
        ? (pureVo1Co["customConditions"] as string[])
        : [],
      rawOptionsJson: "",
    },
    keepExports: true,
    ltoExports: false,
    exportInit: "vo1_test_init",
    supportClosure: false,
    threadInstances: true,
    target: "",
    wasmFreestanding: false,
    artifactOrigins: true,
    ffiProfilePath: "",
    declarationRoot: declRoot,
    defines: [],
    emitWorkers: 1,
    unitStoreDirectory: "",
    unitStoreHost: true,
    skipGlobalDiagnostics: false,
    skipSemanticDiagnostics: false,
    fileDigests: [],
    stdlibOverrides: [],
  });
  expect(scriptcEmbedLowerBorrowed(pureVo1Bytes, pureVo1Bytes.length, noFacts, 0)).toBe(0);
  const pureCold = readVo1EmbedResult();
  expect(pureCold.meta.ok).toBe(true);
  expect(pureCold.llvm).toBe(jsonRes.llvm);
  expect(pureCold.meta.units!.applied).toBe(0);
  expect(pureCold.meta.units!.lowered).toBeGreaterThan(0);

  expect(scriptcEmbedLowerBorrowed(pureVo1Bytes, pureVo1Bytes.length, noFacts, 0)).toBe(0);
  const pureWarm = readVo1EmbedResult();
  expect(pureWarm.meta.ok).toBe(true);
  expect(pureWarm.llvm).toBe(jsonRes.llvm);
  expect(pureWarm.meta.units!.applied).toBe(pureCold.meta.units!.lowered);
  expect(pureWarm.meta.units!.lowered).toBe(0);
  expect(pureWarm.meta.units!.changed).toEqual([]);

  // 4. Two-phase VO1 (`scriptcEmbedLowerIrBorrowed` + `scriptcEmbedEmitIr`)
  host.install();
  expect(scriptcEmbedLowerIrBorrowed(vo1Req, vo1Req.length, noFacts, 0)).toBe(0);
  const lowerIrRes = readVo1EmbedResult();
  expect(lowerIrRes.meta.ok).toBe(true);
  expect(lowerIrRes.meta.irVersion).toBe(IR_VERSION);
  expect(lowerIrRes.meta.irLayout).toBe(IR_CODEC_LAYOUT);
  expect(lowerIrRes.llvm).toBe("");
  const irBytes = new Uint8Array(scriptcEmbedIrTotalLen());
  expect(scriptcEmbedCopyIrAt(irBytes, 0, irBytes.length)).toBe(irBytes.length);

  expect(scriptcEmbedEmitIr(vo1Req, vo1Req.length, irBytes, irBytes.length, noFacts, 0)).toBe(0);
  const emitRes = readVo1EmbedResult();
  expect(emitRes.meta.ok).toBe(true);
  expect(emitRes.llvm).toBe(jsonRes.llvm);
});

test("VO1 EmbedLowerMeta faithfully encodes multi-cause diagnostics and VO1 error refusals", () => {
  const dir = makeWorkspace({
    "diag.ts": `import type { Int32 } from "@scriptc/types";

class InnerInt32 {
  root: Int32 = 0;
  wordCount: Int32 = 1;
}

class RadixTable {
  arena: InnerInt32 = new InnerInt32();
}

interface OuterRecord {
  table: RadixTable;
  label: string;
}

function mutateDynamicBag(bag: any, key: string, val: unknown): void {
  bag[key] = val;
}

function exposeViaConditionalSpread(outer: OuterRecord, includeExtra: boolean): unknown {
  return {
    ...(includeExtra ? { extra: 1 } : {}),
    outer,
  };
}

const item: OuterRecord = { table: new RadixTable(), label: "root" };
const bag: Record<string, unknown> = { a: 1 };
mutateDynamicBag(bag, "k", "v");
console.log(exposeViaConditionalSpread(item, true));
`,
  });
  const entryPath = join(dir, "diag.ts");
  const host = new EmbedTestHost(entryPath);
  hosts.push(host);
  const noFacts = new Uint8Array(0);

  // Compare JSON diagnostics vs VO1 diagnostics field-by-field
  const jsonReq = host.request();
  expect(scriptcEmbedLowerBorrowed(jsonReq, jsonReq.length, noFacts, 0)).toBe(0);
  const jsonMeta = host.result().meta as {
    ok: boolean;
    error: string;
    diagnostics: Array<{
      code: string;
      message: string;
      file?: string;
      line?: number;
      column?: number;
      endLine?: number;
      endColumn?: number;
      hint?: string;
      causes?: Array<{
        role: string;
        file?: string;
        line?: number;
        column?: number;
        endLine?: number;
        endColumn?: number;
        symbol?: string;
        detail: string;
      }>;
    }>;
  };
  expect(jsonMeta.ok).toBe(false);
  expect(jsonMeta.diagnostics.length).toBeGreaterThan(0);

  const vo1Req = buildVo1RequestFromHost(host);
  expect(scriptcEmbedLowerBorrowed(vo1Req, vo1Req.length, noFacts, 0)).toBe(0);
  const vo1Res = readVo1EmbedResult();
  expect(vo1Res.meta.ok).toBe(false);
  expect(vo1Res.meta.error).toBe("");
  expect(vo1Res.llvm).toBe("");
  expect(vo1Res.meta.diagnostics.length).toBe(jsonMeta.diagnostics.length);

  const sc7003Json = jsonMeta.diagnostics.find((d) => d.code === "SC7003")!;
  const sc7003Vo1 = vo1Res.meta.diagnostics.find((d) => d.code === "SC7003")!;
  expect(sc7003Json).toBeDefined();
  expect(sc7003Vo1).toBeDefined();
  expect(sc7003Vo1.message).toBe(sc7003Json.message);
  expect(sc7003Vo1.file).toBe(sc7003Json.file ?? "");
  expect(sc7003Vo1.line).toBe(sc7003Json.line ?? 0);
  expect(sc7003Vo1.column).toBe(sc7003Json.column ?? 0);
  expect(sc7003Vo1.endLine).toBe(sc7003Json.endLine ?? 0);
  expect(sc7003Vo1.endColumn).toBe(sc7003Json.endColumn ?? 0);
  expect(sc7003Vo1.hint).toBe(sc7003Json.hint ?? "");
  expect(sc7003Vo1.causes.length).toBeGreaterThanOrEqual(3);
  expect(sc7003Vo1.causes.length).toBe(sc7003Json.causes?.length ?? 0);
  for (let i = 0; i < sc7003Vo1.causes.length; i += 1) {
    const vc = sc7003Vo1.causes[i]!;
    const jc = sc7003Json.causes![i]!;
    expect(vc.role).toBe(jc.role);
    expect(vc.file).toBe(jc.file ?? "");
    expect(vc.line).toBe(jc.line ?? 0);
    expect(vc.column).toBe(jc.column ?? 0);
    expect(vc.endLine).toBe(jc.endLine ?? 0);
    expect(vc.endColumn).toBe(jc.endColumn ?? 0);
    expect(vc.symbol).toBe(jc.symbol ?? "");
    expect(vc.detail).toBe(jc.detail);
  }

  // Malformed VO1 request returns a valid VO1 EmbedLowerMeta error frame
  const badVo1 = new Uint8Array([0x76, 0x6f, 0x31, 0x01, 0x00, 0x00, 0x00, 0x00]);
  expect(scriptcEmbedLowerBorrowed(badVo1, badVo1.length, noFacts, 0)).toBe(0);
  const badRes = readVo1EmbedResult();
  expect(badRes.meta.ok).toBe(false);
  expect(badRes.meta.error).toContain("invalid VO1 EmbedLowerRequest frame");

  // Unsupported target over VO1 returns a valid VO1 EmbedLowerMeta error frame
  const badTargetReq = buildVo1RequestFromHost(host, { target: "no-such-target-triple" });
  expect(scriptcEmbedLowerBorrowed(badTargetReq, badTargetReq.length, noFacts, 0)).toBe(0);
  const badTargetRes = readVo1EmbedResult();
  expect(badTargetRes.meta.ok).toBe(false);
  expect(badTargetRes.meta.error).toBe("unsupported native target");
});

test("borrowed TS 7.1 session sends VO1R bytes for getSourceFile and starts semantic queries with vo1Active=true", () => {
  const seen: { method: string; payload: Uint8Array }[] = [];

  // Mock borrowed TS 7.1 transport that speaks VO1R for getSourceFile and semantic methods
  const session = new Ts7Session(
    (method: string, payload: Uint8Array): Uint8Array => {
      seen.push({ method, payload: payload.slice() });
      if (method === "initialize") {
        return Buffer.from(
          JSON.stringify({ currentDirectory: "/ws", caseSensitivity: 1 }),
          "utf8",
        );
      }
      if (method === "getSourceFile") {
        // Return empty bytes (missing file) to assert exact VO1R wire request without needing full AST binary
        return new Uint8Array(0);
      }
      if (method === "getTypeAtLocation") {
        // Reply with a minimal valid VO1S single-type null frame: "VO1S" + kind=1 + tag=0 (null)
        return new Uint8Array([0x56, 0x4f, 0x31, 0x53, 1, 0]);
      }
      return Buffer.from("null", "utf8");
    },
    { borrowed: true },
  );

  try {
    const snap = session.borrowSnapshot(1, {
      id: "borrowed",
      handle: 1,
      configFileName: "/ws/tsconfig.json",
      compilerOptions: {},
      rootFiles: ["/ws/entry.ts"],
    });
    const proj = snap.getProject("/ws/tsconfig.json")!;
    expect(proj).toBeDefined();

    // 1. getSourceFile sends exact "VO1R" frame (NOT JSON!)
    const targetFile = "/ws/entry.ts";
    expect(proj.program.getSourceFile(targetFile)).toBeUndefined();
    const sfCall = seen.find((c) => c.method === "getSourceFile");
    expect(sfCall).toBeDefined();
    expect(sfCall!.payload[0]).toBe(0x56); // 'V'
    expect(sfCall!.payload[1]).toBe(0x4f); // 'O'
    expect(sfCall!.payload[2]).toBe(0x31); // '1'
    expect(sfCall!.payload[3]).toBe(0x52); // 'R'
    expect(Buffer.from(sfCall!.payload).equals(Buffer.from(encodeVo1GetSourceFileRequest(targetFile)))).toBe(true);

    // Verify exact layout: mask = 1 << 7 (0x80), u32 byteLen, UTF-8 filename
    const dv = new DataView(
      sfCall!.payload.buffer,
      sfCall!.payload.byteOffset,
      sfCall!.payload.byteLength,
    );
    expect(dv.getUint32(4, true)).toBe(1 << 7);
    const nameLen = dv.getUint32(8, true);
    expect(nameLen).toBe(Buffer.byteLength(targetFile, "utf8"));
    expect(Buffer.from(sfCall!.payload.subarray(12, 12 + nameLen)).toString("utf8")).toBe(targetFile);

    // 2. Very first semantic query immediately sends "VO1R" (no initial JSON round-trip!)
    const firstType = proj.checker.project.requestType("getTypeAtLocation", {
      location: "node-1",
    });
    expect(firstType).toBeUndefined();
    const typeCall = seen.find((c) => c.method === "getTypeAtLocation");
    expect(typeCall).toBeDefined();
    expect(typeCall!.payload[0]).toBe(0x56); // 'V'
    expect(typeCall!.payload[1]).toBe(0x4f); // 'O'
    expect(typeCall!.payload[2]).toBe(0x31); // '1'
    expect(typeCall!.payload[3]).toBe(0x52); // 'R'
  } finally {
    session.close();
  }
});

test("borrowed TS 7.1 session cleanly falls back to JSON if a mock/legacy host returns non-VO1S JSON bytes", () => {
  const methods: { method: string; isVo1: boolean }[] = [];

  const session = new Ts7Session(
    (method: string, payload: Uint8Array): Uint8Array => {
      const isVo1 =
        payload.length >= 4 &&
        payload[0] === 0x56 &&
        payload[1] === 0x4f &&
        payload[2] === 0x31 &&
        payload[3] === 0x52;
      methods.push({ method, isVo1 });
      if (method === "initialize") {
        return Buffer.from(
          JSON.stringify({ currentDirectory: "/ws", caseSensitivity: 1 }),
          "utf8",
        );
      }
      // Return JSON (not "VO1S") even if request arrived as "VO1R"
      return Buffer.from("null", "utf8");
    },
    { borrowed: true },
  );

  try {
    const snap = session.borrowSnapshot(1, {
      id: "borrowed",
      handle: 1,
      configFileName: "/ws/tsconfig.json",
      compilerOptions: {},
      rootFiles: ["/ws/entry.ts"],
    });
    const proj = snap.getProject("/ws/tsconfig.json")!;

    // First semantic call tries VO1R, receives JSON "null", decodes cleanly and latches vo1Active=false
    expect(
      proj.checker.project.requestType("getTypeAtLocation", { location: "node-1" }),
    ).toBeUndefined();
    // Second semantic call sends JSON directly
    expect(
      proj.checker.project.requestType("getTypeAtLocation", { location: "node-2" }),
    ).toBeUndefined();

    const typeCalls = methods.filter((m) => m.method === "getTypeAtLocation");
    expect(typeCalls).toEqual([
      { method: "getTypeAtLocation", isVo1: true },
      { method: "getTypeAtLocation", isVo1: false },
    ]);
  } finally {
    session.close();
  }
});
