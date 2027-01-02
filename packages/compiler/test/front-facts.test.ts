import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { compile } from "../src/index.js";
import { loadProgram } from "../src/frontend/program-node.js";
import { checkPreflight } from "../src/frontend/program.js";
import { Lowerer, lowerToIr } from "../src/frontend/lowering/lowerer.js";
import type { UnitStore } from "../src/frontend/lowering/unit-reuse.js";
import { splitFiles } from "../src/frontend/lowering/lower-modules.js";
import {
  decodeFrontFacts,
  encodeFrontFacts,
  type FrontFactsSnapshot,
  type FrontFactsStats,
} from "../src/frontend/lowering/front-facts.js";
import { BOOL, F64, STRING, UNDEFINED_T } from "../src/ir/ir.js";

const ENV_VARS = [
  "SCRIPTC_CACHE_DIR",
  "SCRIPTC_INCR_LOWERING",
  "SCRIPTC_INCR_VERIFY",
  "SCRIPTC_FRONT_FACTS_DUMP",
  "SCRIPTC_UNIT_CHANGED_DUMP",
];

afterEach(() => {
  for (const name of ENV_VARS) delete process.env[name];
});

class FrontFactsWorkspace {
  private builds = 0;
  lastStats: FrontFactsStats | null = null;
  lastVerifyStats: FrontFactsStats | null = null;

  constructor(readonly dir: string) {}

  static async create(files: Record<string, string>): Promise<FrontFactsWorkspace> {
    const ws = new FrontFactsWorkspace(await mkdtemp(join(tmpdir(), "scriptc-front-facts-")));
    for (const [name, text] of Object.entries(files)) await ws.write(name, text);
    return ws;
  }

  write(name: string, text: string): Promise<void> {
    return writeFile(join(this.dir, name), text);
  }

  remove(name: string): Promise<void> {
    return unlink(join(this.dir, name));
  }

  async edit(name: string, from: string, to: string): Promise<void> {
    const text = await readFile(join(this.dir, name), "utf8");
    expect(text, `${name} contains ${from}`).toContain(from);
    await this.write(name, text.replace(from, to));
  }

  private async runCompile(
    label: string,
    reuse: boolean,
    verify = false,
  ): Promise<{ ir: string; stats: FrontFactsStats | null }> {
    for (const name of ENV_VARS) delete process.env[name];
    const dumpPath = join(this.dir, `${label}.front-facts.json`);
    if (reuse) {
      process.env["SCRIPTC_CACHE_DIR"] = join(this.dir, "cache");
      process.env["SCRIPTC_INCR_LOWERING"] = "1";
      process.env["SCRIPTC_FRONT_FACTS_DUMP"] = dumpPath;
      if (verify) process.env["SCRIPTC_INCR_VERIFY"] = "1";
    } else {
      process.env["SCRIPTC_INCR_LOWERING"] = "0";
    }
    const outPath = join(this.dir, `${label}.ir.json`);
    const result = await compile(join(this.dir, "main.ts"), {
      outDir: join(this.dir, "out"),
      outPath,
      outputKind: "ir",
    });
    if (!result.ok) {
      throw new Error(result.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    }
    let stats: FrontFactsStats | null = null;
    if (reuse) {
      try {
        stats = JSON.parse(await readFile(dumpPath, "utf8")) as FrontFactsStats;
      } catch {
        stats = null;
      }
    }
    return { ir: await readFile(outPath, "utf8"), stats };
  }

  /** Builds with reuse, compares IR bit-for-bit against a plain build
   * (`SCRIPTC_INCR_LOWERING=0`), and runs a `SCRIPTC_INCR_VERIFY=1` build
   * asserting exact parity of both front-facts and lowered units. */
  async buildAndVerify(): Promise<{ stats: FrontFactsStats | null; verifyStats: FrontFactsStats | null }> {
    const label = `b${this.builds++}`;
    const reused = await this.runCompile(label, true, false);
    const plain = await this.runCompile(`${label}-plain`, false, false);
    expect(reused.ir).toBe(plain.ir);
    const verified = await this.runCompile(`${label}-verify`, true, true);
    expect(verified.ir).toBe(reused.ir);
    this.lastStats = reused.stats;
    this.lastVerifyStats = verified.stats;
    return { stats: reused.stats, verifyStats: verified.stats };
  }

  /** Runs a single reuse build (used to warm up non-eager cache without
   * rewriting the snapshot via verify before inspecting the next edit). */
  async buildReuseOnly(verify = false): Promise<FrontFactsStats | null> {
    const label = `r${this.builds++}`;
    const res = await this.runCompile(label, true, verify);
    this.lastStats = res.stats;
    return res.stats;
  }

  async checkPlainParity(reusedIr: string, label: string): Promise<void> {
    const plain = await this.runCompile(`${label}-plain`, false, false);
    expect(reusedIr).toBe(plain.ir);
  }

  async buildInspectAndVerify(): Promise<{
    stats: FrontFactsStats;
    verifyStats: FrontFactsStats;
  }> {
    const label = `iv${this.builds++}`;
    // Run verify FIRST on the pre-edit snapshot? No: run verify on a fresh
    // check? Actually, if we run verify FIRST, verify runs scoped-dirty against
    // the pre-edit snapshot AND checks parity against full scans! Then run
    // the normal reuse build against the cache? Wait: verify overwrites the
    // snapshot with the new textDigest, so the normal build would see 0 dirty
    // files. Instead, test normal reuse build (asserting scoped stats + plain
    // IR parity), and test verify in its own edit step or before overwriting!
    const reused = await this.runCompile(label, true, false);
    const plain = await this.runCompile(`${label}-plain`, false, false);
    expect(reused.ir).toBe(plain.ir);
    expect(reused.stats).not.toBeNull();
    const verified = await this.runCompile(`${label}-verify`, true, true);
    expect(verified.ir).toBe(reused.ir);
    expect(verified.stats).not.toBeNull();
    return { stats: reused.stats!, verifyStats: verified.stats! };
  }

  dispose(): Promise<void> {
    return rm(this.dir, { recursive: true, force: true });
  }
}

test("front-facts-v1 binary codec round-trips every section faithfully", () => {
  const sample: FrontFactsSnapshot = {
    preHeaderDigest: "a".repeat(64),
    postHeaderDigest: "b".repeat(64),
    nodeIslandsKey: "islands:none",
    hasUnitRecords: true,
    internedUnions: [
      {
        id: "u_test_1",
        arms: [F64, UNDEFINED_T],
        discriminant: {
          field: "kind",
          cases: [
            { tag: 0, values: ["num", 1, true] },
            { tag: 1, values: ["none", false] },
          ],
        },
      },
    ],
    internedShapes: [
      {
        id: "r_test_1",
        fields: [
          { name: "a", type: F64 },
          { name: "b", type: STRING, optional: true },
        ],
        indexValue: BOOL,
        declaredOrder: ["b", "a"],
        accessorOrder: ["b", "a"],
      },
    ],
    shapeExtensions: [
      {
        shapeId: "r_test_1",
        fields: [{ name: "tag", type: { kind: "union", unionId: "u_test_1" } }],
        files: ["/app/a.ts"],
      },
    ],
    fnSigDeltas: [
      {
        name: "%a.foo",
        file: "/app/a.ts",
        params: [{ index: 0, type: { kind: "union", unionId: "u_test_1" } }],
        returnType: { kind: "union", unionId: "u_test_1" },
      },
    ],
    methodSigDeltas: [
      {
        className: "Box",
        file: "/app/b.ts",
        isStatic: false,
        methodName: "get",
        params: [],
        ret: { kind: "union", unionId: "u_test_1" },
      },
    ],
    staticFieldDeltas: [
      {
        className: "Box",
        file: "/app/b.ts",
        fieldName: "last",
        globalId: "%g.Box.last",
        type: { kind: "union", unionId: "u_test_1" },
        runtimeOptional: true,
      },
    ],
    globalDeltas: [
      {
        id: "%g.x",
        file: "/app/a.ts",
        type: { kind: "union", unionId: "u_test_1" },
        isRuntimeOptional: true,
        tdzCleared: true,
      },
    ],
    witnesses: {
      runtimeOptionalGlobalBindings: [
        { declKey: "g:%g.x", file: "/app/a.ts", type: { kind: "union", unionId: "u_test_1" } },
      ],
      runtimeOptionalAssignedGlobals: [{ declKey: "g:%g.x", file: "/app/a.ts" }],
      runtimeOptionalGenericReturnKeys: [{ declKey: "gfn:%a.id", file: "/app/a.ts" }],
      runtimeOptionalRecordsKeptKeys: [{ declKey: "g:%g.r", file: "/app/a.ts" }],
      dateJsonGlobalKeys: [{ declKey: "g:%g.d", file: "/app/a.ts" }],
      runtimeOptionalFuncReturnKeys: [
        { declKey: "vinit:%g.f", file: "/app/a.ts", type: F64 },
      ],
      earlyReadGlobalKeys: [{ declKey: "g:%g.e", file: "/app/a.ts" }],
      storedBeforeReadGlobalKeys: [{ declKey: "g:%g.s", file: "/app/a.ts" }],
      forwardStoredGlobalKeys: [{ declKey: "g:%g.fw", file: "/app/a.ts" }],
      optionalReturnFnKeys: [{ declKey: "fn:%a.foo", file: "/app/a.ts" }],
      arithmeticReturnFnKeys: [{ declKey: "fn:%a.add", file: "/app/a.ts", type: F64 }],
      returnFieldFnKeys: [{ declKey: "fn:%a.mk", file: "/app/a.ts", fields: ["x"] }],
      optionalParamFnKeys: [{ declKey: "fn:%a.foo", file: "/app/a.ts", indices: [0, 2] }],
      optionalFieldGlobalKeys: [{ declKey: "g:%g.rec", file: "/app/a.ts", fields: ["k"] }],
      dynamicObjectEntryGlobalKeys: [{ declKey: "g:%g.row", file: "/app/a.ts" }],
      reassignedModuleKeys: [{ declKey: "g:%g.x", file: "/app/a.ts" }],
    },
    elementStates: {
      undefinedKeys: ["f64"],
      holeyKeys: ["string"],
      anyUndefined: false,
      anyHoley: false,
      viewHoles: false,
      viewValues: false,
      viewKeys: ["f64", "string"],
      factOwners: [{ fact: "u:f64", files: ["/app/a.ts"] }],
      crossFileParamTargetFiles: ["/app/b.ts"],
      crossFileParamCaptureKeys: ["fn:%b.take#p0"],
      unindexedParamCrossFiles: [],
      unindexedParamCrossPeers: [],
    },
    optionalElementKeys: ["f64"],
    foreignElementKeys: [],
    genericBuilderDeclKeys: ["gfn:%a.copy"],
    nanCodedCrossFiles: [],
    recordFlowCrossFiles: [],
    ownedPrivateFieldFiles: [],
    hasAnyOwnedPrivateField: false,
    crossRiskPeers: [["/app/a.ts", ["/app/b.ts"]]],
    enumObjects: {
      allNonConstEnumNames: ["Color"],
      used: [
        {
          file: "/app/a.ts",
          firstStart: 10,
          firstEnd: 40,
          lastStart: 10,
          lastEnd: 40,
          name: "Color",
          entries: [{ key: "Red", value: 0 }, { key: "0", value: "Red" }],
        },
      ],
    },
    cycleEarlyBindings: {
      exactCycleFiles: ["/app/a.ts", "/app/b.ts"],
      singleRoot: true,
      bindings: [
        {
          moduleFile: "/app/a.ts",
          kind: "lexical",
          nameStart: 6,
          nameEnd: 7,
          refFile: "/app/b.ts",
          refStart: 20,
          refEnd: 21,
          foldedFile: "",
          foldedStart: 0,
          foldedEnd: 0,
          settledFiles: ["/app/b.ts"],
          localNames: [["/app/b.ts", "x"]],
        },
      ],
    },
    memberCallReceivers: {
      any: true,
      all: false,
      names: ["run"],
      keyed: false,
    },
    classProtocols: {
      implemented: [{ file: "/app/a.ts", start: 10, end: 15, mode: "sym" }],
      runtimeViews: [],
      indexedViewSymbols: [],
      errorInterfaces: [],
      dictionaryViews: [{ file: "/app/a.ts", start: 20, end: 30, unionIdx: -1 }],
      closedProtocols: [
        {
          symbol: { file: "/app/a.ts", start: 10, end: 15, mode: "sym" },
          classes: [{ file: "/app/b.ts", start: 20, end: 50 }],
        },
      ],
      methods: [{ name: "run", classes: [{ file: "/app/b.ts", start: 20, end: 50 }] }],
    },
    files: [
      {
        path: "/app/a.ts",
        textDigest: "1".repeat(64),
        surfaceDigest: "2".repeat(64),
        classProtocolsDigest: "4".repeat(64),
        ownershipExposureDigest: "",
        regexCaptureExportDigest: "",
        outboundCrossFileDigest: "",
        ownPostScanDigest: "3".repeat(64),
        wholeProgramFacts: {
          builtinWrittenMemberKeys: ["Array.prototype push"],
          globalWriteNames: ["foo"],
          globalWriteComputed: false,
          globalWriteUnknownNames: true,
          readsExitCode: true,
          patchesStdio: false,
          consoleOptionsFact: false,
          thenablesMayBeDefined: true,
          holdsConstructorValue: false,
          usesCompressionStreams: false,
          usesTypedWebStreams: false,
          deletedPropAny: false,
          deletedPropNames: ["tmp"],
          hasMockTrackerCall: false,
          hasReceiverReaderFn: false,
          hasNpmOrIslandImport: false,
          touchesInspectTables: true,
          hasNewProxy: false,
        },
        moduleEarlyBindings: [
          {
            kind: "lexical",
            nameStart: 6,
            nameEnd: 7,
            refStart: 30,
            refEnd: 31,
            foldedStart: 0,
            foldedEnd: 0,
          },
        ],
        collect: null,
      },
    ],
  };

  const encoded = encodeFrontFacts(sample);
  const decoded = decodeFrontFacts(encoded);
  expect(decoded).toEqual(sample);
  // Corrupt / wrong magic returns null cleanly
  expect(decodeFrontFacts(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]))).toBeNull();
  expect(decodeFrontFacts(null)).toBeNull();
});

test("1-file body edit hits front-facts-v1 scoped path, skips unchanged files, and passes SCRIPTC_INCR_VERIFY=1", async () => {
  const ws = await FrontFactsWorkspace.create({
    "math.ts": [
      "export function square(n: number): number {",
      "  return n * n;",
      "}",
      "export function sumArray(xs: number[]): number {",
      "  let total = 0;",
      "  for (const x of xs) total += x;",
      "  return total;",
      "}",
      "",
    ].join("\n"),
    "fmt.ts": [
      "export function tag(label: string, n: number): string {",
      "  return `${label}=${n}`;",
      "}",
      "",
    ].join("\n"),
    "util.ts": [
      "export function firstOrZero(xs: number[]): number {",
      "  const v = xs[0];",
      "  return v !== undefined ? v : 0;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { square, sumArray } from "./math.js";',
      'import { tag } from "./fmt.js";',
      'import { firstOrZero } from "./util.js";',
      "function run(): string {",
      "  const a = square(4);",
      "  const b = sumArray([1, 2, 3]);",
      "  const c = firstOrZero([10, 20]);",
      '  return tag("res", a + b + c);',
      "}",
      "console.log(run());",
      "",
    ].join("\n"),
  });
  try {
    // Non-eager CLI store: build 0 writes declaration tables, build 1 records units.
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // 0-file warm rebuild hits noop mode (0 files prefetched, 0 files scanned).
    const noopStats = await ws.buildReuseOnly();
    expect(noopStats?.mode).toBe("noop");
    expect(noopStats?.prefetchedSymbolFiles).toBe(0);
    expect(noopStats?.scannedFiles).toBe(0);

    // 1-file body edit in main.ts (leaf file): skips prefetch & scans on 3 unchanged files!
    await ws.edit("main.ts", "const a = square(4);", "const a = square(5);");
    const editRes = await ws.buildInspectAndVerify();
    expect(editRes.stats.mode).toBe("scoped");
    expect(editRes.stats.dirtyFiles).toBe(1);
    expect(editRes.stats.prefetchedSymbolFiles).toBe(1);
    expect(editRes.stats.scannedFiles).toBe(1);
    expect(editRes.stats.lazyScannedFiles).toBe(0);

    // Now test SCRIPTC_INCR_VERIFY=1 directly ON a dirty 1-file edit (exercises the oracle!).
    await ws.edit("main.ts", "const a = square(5);", "const a = square(6);");
    const verifyOnDirty = await ws.buildReuseOnly(true);
    expect(verifyOnDirty?.mode).toBe("scoped");
    expect(verifyOnDirty?.verified).toBe(true);
    expect(verifyOnDirty?.dirtyFiles).toBe(1);
  } finally {
    await ws.dispose();
  }
});

test("1-file edit in an imported module lazily scans the unchanged importer that misses unit-reuse", async () => {
  const ws = await FrontFactsWorkspace.create({
    "leaf.ts": [
      "export function compute(x: number): number {",
      "  return x + 1;",
      "}",
      "",
    ].join("\n"),
    "consumer.ts": [
      'import { compute } from "./leaf.js";',
      "export function sumComputed(xs: number[]): number {",
      "  let acc = 0;",
      "  for (const x of xs) acc += compute(x);",
      "  const mapped = xs.map((v) => compute(v));",
      "  for (const m of mapped) acc += m;",
      "  return acc;",
      "}",
      "",
    ].join("\n"),
    "unrelated.ts": [
      "export function untouched(s: string): string {",
      "  return s.toUpperCase();",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { sumComputed } from "./consumer.js";',
      'import { untouched } from "./unrelated.js";',
      'console.log(sumComputed([1, 2, 3]), untouched("ok"));',
      "",
    ].join("\n"),
  });
  try {
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // Edit leaf.ts body: consumer.ts imports compute, so consumer.ts misses unit-reuse
    // and MUST be lazily scanned so its for-of/map present-element proofs match full scans!
    await ws.edit("leaf.ts", "return x + 1;", "return x + 2;");
    const res = await ws.buildInspectAndVerify();
    expect(res.stats.mode).toBe("scoped");
    expect(res.stats.dirtyFiles).toBe(1);
    expect(res.stats.lazyScannedFiles).toBeGreaterThanOrEqual(1);
    // unrelated.ts was NOT scanned!
    expect(res.stats.scannedFiles).toBeLessThan(res.stats.totalFiles);

    // Also run verify oracle directly on a dirty edit of leaf.ts.
    await ws.edit("leaf.ts", "return x + 2;", "return x + 3;");
    const v = await ws.buildReuseOnly(true);
    expect(v?.mode).toBe("scoped");
    expect(v?.verified).toBe(true);
  } finally {
    await ws.dispose();
  }
});

test("introducing cross-file runtimeOptional, holey array, dateJson, assertion-members, guardedRecordRead, and nanCoded taints invalidates cleanly with exact parity", async () => {
  const ws = await FrontFactsWorkspace.create({
    "types.ts": [
      "export interface Route { path: string; }",
      "",
    ].join("\n"),
    "lib.ts": [
      'import type { Route } from "./types.js";',
      "export function acceptNum(n: number): number {",
      "  return n + 10;",
      "}",
      "export function makeRoute(p: string): Route {",
      "  return { path: p };",
      "}",
      "export function sumNums(xs: number[]): number {",
      "  let s = 0;",
      "  for (const x of xs) s += x;",
      "  return s;",
      "}",
      "export function genericWrap<T>(v: T): T {",
      "  return v;",
      "}",
      "",
    ].join("\n"),
    "taint.ts": [
      'import { acceptNum, makeRoute, sumNums } from "./lib.js";',
      'import type { Route } from "./types.js";',
      "export let sharedDate = \"2026-01-01\";",
      "export function produce(xs: number[]): number {",
      "  return 42;",
      "}",
      "export function runTaint(xs: number[], buf: Uint8Array): number {",
      "  const r: Route = makeRoute(\"/home\");",
      "  return acceptNum(1) + sumNums(xs) + r.path.length + buf.length;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { produce, runTaint, sharedDate } from "./taint.js";',
      'import { genericWrap } from "./lib.js";',
      "function entry(): number {",
      "  const nums = [1, 2, 3];",
      "  const buf = new Uint8Array([4, 5, 6]);",
      "  return produce(nums) + runTaint(nums, buf) + sharedDate.length + genericWrap(7);",
      "}",
      "console.log(entry());",
      "",
    ].join("\n"),
  });
  try {
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // 1. Exported function in taint.ts starts returning runtime-optional xs[0]
    await ws.edit("taint.ts", "return 42;", "return xs[0];");
    const r1 = await ws.buildInspectAndVerify();
    expect(r1.stats.mode).toBe("fallback");

    // 2. Cross-file optional parameter call acceptNum(xs[0])
    await ws.edit("taint.ts", "acceptNum(1)", "acceptNum(xs[0])");
    const r2 = await ws.buildInspectAndVerify();
    expect(r2.stats.mode).toBe("fallback");

    // 3. New holey number[] array introduced in taint.ts (affects sumNums in lib.ts!)
    await ws.edit(
      "taint.ts",
      "return xs[0];",
      "const h = new Array<number>(3); return h[0] + xs[0];",
    );
    const r3 = await ws.buildInspectAndVerify();
    expect(r3.stats.mode).toBe("fallback");

    // 4. New assertion-members shape extension `r as Route & { order: number }`
    await ws.edit(
      "taint.ts",
      'const r: Route = makeRoute("/home");',
      'const r: Route = makeRoute("/home"); const ext = r as Route & { order: number }; ext.order = 9;',
    );
    const r4 = await ws.buildInspectAndVerify();
    expect(r4.stats.mode).toBe("fallback");

    // 5. New Date.toJSON() taint on exported binding
    await ws.edit(
      "taint.ts",
      "ext.order = 9;",
      "ext.order = 9; sharedDate = new Date(0).toJSON();",
    );
    const r5 = await ws.buildInspectAndVerify();
    expect(r5.stats.mode).toBe("fallback");

    // 6. New NaN-coded typed-array read flowing into cross-file acceptNum(buf[0])
    await ws.edit("taint.ts", "acceptNum(xs[0])", "acceptNum(buf[0])");
    const r6 = await ws.buildInspectAndVerify();
    expect(r6.stats.mode).toBe("fallback");

    // 7. New generic instance demanded in unchanged lib.ts from dirty main.ts
    await ws.edit(
      "main.ts",
      "genericWrap(7);",
      'genericWrap(7) + genericWrap("hello").length;',
    );
    await ws.buildInspectAndVerify();

    // 8. Removing previously-contributed cross-file taints (holey array + shape extension + optional param)
    //    must also fall back and un-widen cleanly back to plain-build parity!
    await ws.edit(
      "taint.ts",
      "const h = new Array<number>(3); return h[0] + xs[0];",
      "return 42;",
    );
    const r8 = await ws.buildInspectAndVerify();
    expect(r8.stats.mode).toBe("fallback");

    await ws.edit(
      "taint.ts",
      'const r: Route = makeRoute("/home"); const ext = r as Route & { order: number }; ext.order = 9; sharedDate = new Date(0).toJSON();',
      'const r: Route = makeRoute("/home");',
    );
    const r9 = await ws.buildInspectAndVerify();
    expect(r9.stats.mode).toBe("fallback");

    await ws.edit("taint.ts", "acceptNum(buf[0])", "acceptNum(1)");
    const r10 = await ws.buildInspectAndVerify();
    expect(r10.stats.mode).toBe("fallback");
  } finally {
    await ws.dispose();
  }
});

test("guardedRecordRead global and openEnum edits invalidate cleanly with exact parity", async () => {
  const ws = await FrontFactsWorkspace.create({
    "dict.ts": [
      "export const table: Record<string, number> = { a: 1, b: 2 };",
      "let cached = table[\"a\"];",
      "if (cached === undefined) cached = 0;",
      "export function readCached(): number {",
      "  return cached;",
      "}",
      "",
    ].join("\n"),
    "open.ts": [
      "export function countOpen(extra: Record<string, string>): number {",
      "  const merged = { ...extra, count: 1 };",
      "  let n = 0;",
      "  for (const [, v] of Object.entries(merged)) {",
      '    if (typeof v === "number") n += v;',
      "  }",
      "  return n;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { readCached } from "./dict.js";',
      'import { countOpen } from "./open.js";',
      "function run(): number {",
      '  return readCached() + countOpen({ k: "v" });',
      "}",
      "console.log(run());",
      "",
    ].join("\n"),
  });
  try {
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // Body-only edit in main.ts hits scoped mode while dict.ts & open.ts replay cleanly!
    await ws.edit("main.ts", 'countOpen({ k: "v" })', 'countOpen({ k: "w" })');
    const r1 = await ws.buildInspectAndVerify();
    expect(r1.stats.mode).toBe("scoped");
    expect(r1.stats.dirtyFiles).toBe(1);
    expect(r1.stats.prefetchedSymbolFiles).toBe(1);
    expect(r1.stats.scannedFiles).toBe(1);

    // Direct SCRIPTC_INCR_VERIFY=1 on dirty edit exercises front-facts oracle on guardedRecordRead + openEnum
    await ws.edit("main.ts", 'countOpen({ k: "w" })', 'countOpen({ k: "z" })');
    const v1 = await ws.buildReuseOnly(true);
    expect(v1?.mode).toBe("scoped");
    expect(v1?.verified).toBe(true);

    // Editing open.ts body (openEnum) still preserves exact parity
    await ws.edit("open.ts", "if (typeof v === \"number\") n += v;", "if (typeof v === \"number\") n += v + 1;");
    await ws.buildInspectAndVerify();

    // Editing top-level guardedRecordRead global in dict.ts invalidates via surface-miss
    await ws.edit("dict.ts", 'let cached = table["a"];', 'let cached = table["b"];');
    const r2 = await ws.buildInspectAndVerify();
    expect(r2.stats.mode).toBe("surface-miss");
  } finally {
    await ws.dispose();
  }
});

test("adding and removing files invalidates front-facts-v1 and prunes stale entries", async () => {
  const ws = await FrontFactsWorkspace.create({
    "a.ts": [
      "export function alpha(n: number): number {",
      "  return n * 2;",
      "}",
      "",
    ].join("\n"),
    "b.ts": [
      "export function beta(n: number): number {",
      "  return n + 3;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { alpha } from "./a.js";',
      'import { beta } from "./b.js";',
      "console.log(alpha(2) + beta(3));",
      "",
    ].join("\n"),
  });
  try {
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // Add c.ts and import it from main.ts
    await ws.write(
      "c.ts",
      ["export function gamma(n: number): number {", "  return n + 7;", "}", ""].join("\n"),
    );
    await ws.write(
      "main.ts",
      [
        'import { alpha } from "./a.js";',
        'import { beta } from "./b.js";',
        'import { gamma } from "./c.js";',
        "console.log(alpha(2) + beta(3) + gamma(4));",
        "",
      ].join("\n"),
    );
    const added = await ws.buildInspectAndVerify();
    expect(added.stats.mode).toBe("header-miss");
    expect(added.stats.totalFiles).toBe(4);

    // Body-only edit in c.ts now hits scoped mode on the 4-file graph!
    await ws.edit("c.ts", "return n + 7;", "return n + 8;");
    const scopedAfterAdd = await ws.buildInspectAndVerify();
    expect(scopedAfterAdd.stats.mode).toBe("scoped");
    expect(scopedAfterAdd.stats.totalFiles).toBe(4);
    expect(scopedAfterAdd.stats.dirtyFiles).toBe(1);

    // Remove c.ts and drop import from main.ts
    await ws.remove("c.ts");
    await ws.write(
      "main.ts",
      [
        'import { alpha } from "./a.js";',
        'import { beta } from "./b.js";',
        "console.log(alpha(2) + beta(3));",
        "",
      ].join("\n"),
    );
    const removed = await ws.buildInspectAndVerify();
    expect(removed.stats.mode).toBe("header-miss");
    expect(removed.stats.totalFiles).toBe(3);
  } finally {
    await ws.dispose();
  }
});

test("zero-export leaf entry file top-level edits stay scoped with byte-identical IR", async () => {
  const ws = await FrontFactsWorkspace.create({
    "lib.ts": [
      "export function compute(x: number): number {",
      "  return x * 3 + 1;",
      "}",
      "export function greet(name: string): string {",
      '  return "hi " + name;',
      "}",
      "",
    ].join("\n"),
    "helper.ts": [
      'import { compute } from "./lib.js";',
      "export function runHelper(n: number): number {",
      "  let acc = 0;",
      "  for (let i = 0; i < n; i++) acc += compute(i);",
      "  return acc;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { greet } from "./lib.js";',
      'import { runHelper } from "./helper.js";',
      "function localBanner(tag: string) {",
      '  return "[" + tag + "] " + greet("world");',
      "}",
      'const label = localBanner("v1");',
      "console.log(label, runHelper(4));",
      "",
    ].join("\n"),
  });
  try {
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // Edit top-level statements AND unannotated local function in zero-export leaf main.ts:
    // previously hit surface-miss; must stay mode="scoped" scanning only 1 file with byte-identical IR!
    await ws.edit(
      "main.ts",
      'const label = localBanner("v1");\nconsole.log(label, runHelper(4));',
      'const label = localBanner("v2");\nconst extra = runHelper(5) + 10;\nconsole.log(label, extra);',
    );
    const leafEdit = await ws.buildInspectAndVerify();
    expect(leafEdit.stats.mode).toBe("scoped");
    expect(leafEdit.stats.dirtyFiles).toBe(1);
    expect(leafEdit.stats.scannedFiles).toBe(1);
    expect(leafEdit.verifyStats.mode).toBe("scoped");
    expect(leafEdit.verifyStats.verified).toBe(true);

    // Second edit to leaf file still stays scoped and byte-identical.
    await ws.edit("main.ts", 'return "[" + tag + "] " + greet("world");', 'return "<" + tag + "> " + greet("leaf");');
    const leafEdit2 = await ws.buildInspectAndVerify();
    expect(leafEdit2.stats.mode).toBe("scoped");
    expect(leafEdit2.stats.dirtyFiles).toBe(1);
    expect(leafEdit2.stats.scannedFiles).toBe(1);

    // Adding an export turns main.ts into a non-leaf module -> must fall back via surface-miss.
    await ws.edit("main.ts", "const extra = runHelper(5) + 10;", "export const extra = runHelper(5) + 10;");
    const exportedEdit = await ws.buildInspectAndVerify();
    expect(exportedEdit.stats.mode).toBe("surface-miss");
  } finally {
    await ws.dispose();
  }
});

test("zero-export leaf calling imported helper with regex capture and closed record stays scoped, and falls back when adding new capture-tainted call", async () => {
  const ws = await FrontFactsWorkspace.create({
    "helper.ts": [
      "export interface Config { label: string; count: number }",
      "export function inspectCapture(parts: string[]): string {",
      '  return (parts[1] ?? "none") + ":" + parts.length;',
      "}",
      "export function inspectOther(parts: string[]): string {",
      '  return (parts[1] ?? "fallback") + "!";',
      "}",
      "export function formatConfig(cfg: Config): string {",
      '  return cfg.label + "#" + cfg.count;',
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { formatConfig, inspectCapture, inspectOther } from "./helper.js";',
      "function run(): string {",
      '  const m = /(foo)(bar)?/.exec("foo");',
      '  const cap = m !== null ? inspectCapture(m) : "miss";',
      '  const plain = inspectOther(["a", "b"]);',
      '  const fmt = formatConfig({ label: "v1", count: 1 });',
      '  return cap + "|" + plain + "|" + fmt;',
      "}",
      "console.log(run());",
      "",
    ].join("\n"),
  });
  try {
    // Warm up front-facts + unit records.
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // 1. Edit leaf main.ts (still passes regex capture to inspectCapture and closed
    //    object literal to formatConfig): must stay mode="scoped" scanning 1 file!
    await ws.edit(
      "main.ts",
      'const fmt = formatConfig({ label: "v1", count: 1 });',
      'const fmt = formatConfig({ label: "v2", count: 2 });',
    );
    const scoped = await ws.buildInspectAndVerify();
    expect(scoped.stats.mode).toBe("scoped");
    expect(scoped.stats.dirtyFiles).toBe(1);
    expect(scoped.stats.scannedFiles).toBe(1);
    expect(scoped.stats.lazyScannedFiles).toBe(0);

    // 2. Run SCRIPTC_INCR_VERIFY=1 directly on another dirty leaf edit to prove
    //    exact oracle parity against full scans!
    await ws.edit(
      "main.ts",
      'const fmt = formatConfig({ label: "v2", count: 2 });',
      'const fmt = formatConfig({ label: "v3", count: 3 });',
    );
    const verified = await ws.buildReuseOnly(true);
    expect(verified?.mode).toBe("scoped");
    expect(verified?.verified).toBe(true);
    expect(verified?.dirtyFiles).toBe(1);

    // 3. Adding a NEW capture-tainted call to a different imported param (inspectOther)
    //    MUST change main.ts's outboundCrossFileDigest and fall back soundly!
    await ws.edit(
      "main.ts",
      'const plain = inspectOther(["a", "b"]);',
      'const plain = m !== null ? inspectOther(m) : "miss";',
    );
    const newCapture = await ws.buildInspectAndVerify();
    expect(newCapture.stats.mode).toBe("fallback");
    expect(newCapture.stats.reason).toContain("outbound-changed:");
  } finally {
    await ws.dispose();
  }
});

test("CaptureReturns per-query budget and negative caching keep 0-importer leaf edit scoped with zero outbound-changed fallback", async () => {
  const helperFns: string[] = [];
  helperFns.push("export function leafStr(x: string): string[] { return [x, x]; }");
  for (let i = 0; i < 25; i++) {
    const prev = i === 0 ? "leafStr(x)" : `chain${i - 1}(x)`;
    helperFns.push(`export function chain${i}(x: string): string[] { return ${prev}; }`);
  }
  const ws = await FrontFactsWorkspace.create({
    "chains.ts": helperFns.join("\n") + "\n",
    "sink.ts": [
      "export function consume(xs: string[]): number {",
      "  return xs.length + (xs[0] ? xs[0].length : 0);",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { chain24 } from "./chains.js";',
      'import { consume } from "./sink.js";',
      "const items = chain24('hello');",
      "console.log(consume(items));",
      "",
    ].join("\n"),
  });
  try {
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // Appending a new top-level statement in 0-importer leaf main.ts must stay
    // mode="scoped" with 0 fallback and SCRIPTC_INCR_VERIFY=1 parity.
    await ws.edit(
      "main.ts",
      "console.log(consume(items));",
      'const __tag = "new-literal";\nvoid __tag;\nconsole.log(consume(items));',
    );
    const scoped = await ws.buildInspectAndVerify();
    expect(scoped.stats.mode).toBe("scoped");
    expect(scoped.stats.dirtyFiles).toBe(1);
    expect(scoped.stats.scannedFiles).toBe(1);
    expect(scoped.stats.lazyScannedFiles).toBe(0);

    await ws.edit("main.ts", 'const __tag = "new-literal";', 'const __tag = "second-literal";');
    const verified = await ws.buildReuseOnly(true);
    expect(verified?.mode).toBe("scoped");
    expect(verified?.verified).toBe(true);
  } finally {
    await ws.dispose();
  }
});

test("dirtyFiles=0 build with unrecorded unit in crossFileParamTargetFile scans only that file, not unrelated files", async () => {
  const ws = await FrontFactsWorkspace.create({
    "unrelated1.ts": "export function u1(n: number): number { return n + 1; }\n",
    "unrelated2.ts": "export function u2(n: number): number { return n + 2; }\n",
    "unrelated3.ts": "export function u3(n: number): number { return n + 3; }\n",
    "receiver.ts": [
      "export function consumeCapture(parts: string[]): string {",
      "  class LocalWrap {",
      "    constructor(readonly text: string) {}",
      "  }",
      '  const val = parts[1] ?? "absent";',
      "  return new LocalWrap(val).text;",
      "}",
      "",
    ].join("\n"),
    "caller.ts": [
      'import { consumeCapture } from "./receiver.js";',
      "export function runCaller(input: string): string {",
      "  const m = /(foo)(bar)?/.exec(input);",
      '  return m !== null ? consumeCapture(m) : "none";',
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { u1 } from "./unrelated1.js";',
      'import { u2 } from "./unrelated2.js";',
      'import { u3 } from "./unrelated3.js";',
      'import { runCaller } from "./caller.js";',
      'console.log(runCaller("foo"), u1(1) + u2(2) + u3(3));',
      "",
    ].join("\n"),
  });
  try {
    // Warm up front-facts + unit records (receiver.ts has cross-file param capture
    // AND its consumeCapture unit is unrecorded due to LocalWrap).
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // No-op (dirtyFiles=0) build: consumeCapture misses unit-reuse and triggers
    // lazy scan of receiver.ts. Because crossFileParamCaptureKeys is seeded,
    // lazyScannedFiles must scan ONLY receiver.ts (1 file), NOT all 6 files!
    const noop = await ws.buildInspectAndVerify();
    expect(noop.stats.mode).toBe("noop");
    expect(noop.stats.dirtyFiles).toBe(0);
    expect(noop.stats.lazyScannedFiles).toBe(1);
    expect(noop.stats.totalFiles).toBe(6);
  } finally {
    await ws.dispose();
  }
});

test("per-file collect cache replays unchanged classes, functions, and globals with exact IR and wholeProgramFacts parity", async () => {
  const ws = await FrontFactsWorkspace.create({
    "base.ts": [
      "export interface Point { x: number; y: number; }",
      "export type Shape = { kind: 'circle'; r: number } | { kind: 'square'; side: number };",
      "export class Base {",
      "  static readonly tag: string = 'base';",
      "  static count: number = 0;",
      "  constructor(public readonly id: number) {",
      "    Base.count = Base.count + 1;",
      "  }",
      "  describe(): string {",
      "    return `${Base.tag}:${this.id}`;",
      "  }",
      "}",
      "export const ORIGIN: Point = { x: 0, y: 0 };",
      "",
    ].join("\n"),
    "derived.ts": [
      'import { Base, type Point, type Shape } from "./base.js";',
      "export class Derived extends Base {",
      "  label: string;",
      "  constructor(id: number, label: string) {",
      "    super(id);",
      "    this.label = label;",
      "  }",
      "  static make(id: number, label: string): Derived {",
      "    return new Derived(id, label);",
      "  }",
      "  override describe(): string {",
      "    return `${super.describe()}/${this.label}`;",
      "  }",
      "}",
      "export function area(s: Shape): number {",
      "  return s.kind === 'circle' ? 3 * s.r * s.r : s.side * s.side;",
      "}",
      "export function identity<T>(x: T): T {",
      "  return x;",
      "}",
      "export function dist(a: Point, b: Point): number {",
      "  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);",
      "}",
      "export const DEFAULT_SHAPE: Shape = { kind: 'square', side: 4 };",
      "",
    ].join("\n"),
    "main.ts": [
      'import { ORIGIN } from "./base.js";',
      'import { Derived, DEFAULT_SHAPE, area, dist, identity } from "./derived.js";',
      "const d = Derived.make(1, 'ok');",
      "const p = identity({ x: 3, y: 4 });",
      "console.log(d.describe(), area(DEFAULT_SHAPE), dist(ORIGIN, p));",
      "",
    ].join("\n"),
  });
  try {
    // Build 1 (cold) + Build 2 (populates unit records + front-facts-v4 collect cache)
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // Edit main.ts body: base.ts and derived.ts must replay from per-file collect cache!
    await ws.edit("main.ts", "Derived.make(1, 'ok')", "Derived.make(2, 'updated')");
    const scoped = await ws.buildInspectAndVerify();
    expect(scoped.stats.mode).toBe("scoped");
    expect(scoped.stats.dirtyFiles).toBe(1);
    expect(scoped.stats.collectReplayedFiles).toBe(2);
    expect(scoped.stats.scannedFiles).toBe(1);
    expect(scoped.stats.lazyScannedFiles).toBe(0);

    // Edit main.ts to read process.exitCode: wholeProgramFacts must update with SCRIPTC_INCR_VERIFY=1!
    await ws.edit(
      "main.ts",
      "console.log(d.describe(), area(DEFAULT_SHAPE), dist(ORIGIN, p));",
      "console.log(d.describe(), area(DEFAULT_SHAPE), dist(ORIGIN, p), process.exitCode ?? 0);",
    );
    const verified = await ws.buildReuseOnly(true);
    expect(verified?.mode).toBe("scoped");
    expect(verified?.collectReplayedFiles).toBe(2);
    expect(verified?.verified).toBe(true);
  } finally {
    await ws.dispose();
  }
});

test("replaying %init unit with runtime-optional fs.constants global preserves mutated IrGlobal.type without SC9001", async () => {
  const ws = await FrontFactsWorkspace.create({
    "wal.ts": [
      'import { constants as fsConstants } from "node:fs";',
      'const O_CLOEXEC_FLAG =',
      '  "O_CLOEXEC" in fsConstants && typeof fsConstants.O_CLOEXEC === "number"',
      "    ? fsConstants.O_CLOEXEC",
      "    : 0;",
      "export function fsyncParentDir(): number {",
      "  return O_CLOEXEC_FLAG | 1;",
      "}",
      "export class PlacedFileWal {",
      "  ensureReadFd(): number {",
      "    return O_CLOEXEC_FLAG + 2;",
      "  }",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { PlacedFileWal, fsyncParentDir } from "./wal.js";',
      "const wal = new PlacedFileWal();",
      'console.log("v1", fsyncParentDir(), wal.ensureReadFd());',
      "",
    ].join("\n"),
  });
  try {
    // Build 1 (cold) + Build 2 (populates unit records including %init for wal.ts)
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // Edit main.ts so wal.ts replays its cached %init and method units:
    // globalTypeUpdates + runtimeOptionalGlobals must restore O_CLOEXEC_FLAG's union type!
    await ws.edit("main.ts", '"v1"', '"v2"');
    const scoped = await ws.buildInspectAndVerify();
    expect(scoped.stats.mode).toBe("scoped");
    expect(scoped.stats.dirtyFiles).toBe(1);
    expect(scoped.stats.lazyScannedFiles).toBe(0);
    expect(scoped.verifyStats.verified).toBe(true);
  } finally {
    await ws.dispose();
  }
});

test("collect-cache replays non-generic fns, generic class methods, and static blocks with 100% hit rate", async () => {
  const ws = await FrontFactsWorkspace.create({
    "repo.ts": [
      "export function addOne(n: number): number {",
      "  return n + 1;",
      "}",
      "export function greet(name: string): string {",
      '  return "hi:" + name;',
      "}",
      "export class Repo {",
      "  static ready = false;",
      "  static {",
      "    Repo.ready = true;",
      "  }",
      "  wrap<T>(x: T): T {",
      "    return x;",
      "  }",
      "  static pair<A, B>(a: A, b: B): [A, B] {",
      "    return [a, b];",
      "  }",
      "}",
      "",
    ].join("\n"),
    "util.ts": [
      'import { addOne, greet } from "./repo.js";',
      "export function formatItem(n: number): string {",
      '  return greet(String(addOne(n)));',
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { Repo } from "./repo.js";',
      'import { formatItem } from "./util.js";',
      "const r = new Repo();",
      "const p = Repo.pair(r.wrap(10), formatItem(4));",
      'console.log("b1", Repo.ready, p[0], p[1]);',
      "",
    ].join("\n"),
  });
  try {
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    await ws.edit("main.ts", '"b1"', '"b2"');
    const scoped = await ws.buildInspectAndVerify();
    expect(scoped.stats.mode).toBe("scoped");
    expect(scoped.stats.dirtyFiles).toBe(1);
    expect(scoped.stats.classesHits).toBe(2);
    expect(scoped.stats.fnsHits).toBe(2);
    expect(scoped.stats.globalsHits).toBe(2);
    expect(scoped.stats.bailReasons).toBeUndefined();
    expect(scoped.stats.prefetchedSymbolFiles).toBe(1);
    expect(scoped.verifyStats.verified).toBe(true);
  } finally {
    await ws.dispose();
  }
});

test("ClassProtocols snapshot exports dictionaryViews and hits on leaf cli-style body edits", async () => {
  const ws = await FrontFactsWorkspace.create({
    "proto.ts": [
      "export interface Runner {",
      "  run(args: string[]): number;",
      "}",
      "export class BasicRunner implements Runner {",
      "  constructor(private readonly bias: number) {}",
      "  run(args: string[]): number {",
      "    return args.length + this.bias;",
      "  }",
      "}",
      "const registry: Record<string, Runner> = {};",
      "export function registerRunner(name: string, r: Runner): void {",
      "  registry[name] = r;",
      "}",
      'registerRunner("default", new BasicRunner(0));',
      "export function runByName(name: string, args: string[]): Promise<number> {",
      "  const found = registry[name];",
      "  return Promise.resolve(found !== undefined ? found.run(args) : 1);",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { runByName } from "./proto.js";',
      "const argv =",
      '  typeof process !== "undefined" && Array.isArray(process.argv) ? process.argv.slice(2) : [];',
      'runByName("default", argv).then(',
      "  (code) => {",
      "    if (code !== 0) process.exit(code);",
      "  },",
      "  (err: unknown) => {",
      "    console.error(err instanceof Error ? err.message : String(err));",
      "    process.exit(1);",
      "  },",
      ");",
      "",
    ].join("\n"),
  });
  try {
    // Build 1 (cold) + Build 2 (exports ClassProtocolsSnapshot with dictionaryViews)
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // Edit 1: add a new statement at top level of leaf main.ts (matches kilnx/src/cli.ts edit!)
    await ws.edit(
      "main.ts",
      "  },\n);\n",
      '  },\n);\nif (argv.length === 99999) console.error("bench-editA");\n',
    );
    const edit1 = await ws.buildInspectAndVerify();
    expect(edit1.stats.mode).toBe("scoped");
    expect(edit1.stats.classProtocolsHit).toBe(true);
    expect(edit1.verifyStats.verified).toBe(true);

    // Edit 2: change the string literal only -> still hits ClassProtocolsSnapshot!
    await ws.edit("main.ts", '"bench-editA"', '"bench-editB"');
    const edit2 = await ws.buildInspectAndVerify();
    expect(edit2.stats.mode).toBe("scoped");
    expect(edit2.stats.classProtocolsHit).toBe(true);
    expect(edit2.verifyStats.verified).toBe(true);
  } finally {
    await ws.dispose();
  }
});

test("function-scoped generic bindings and generic class classDemand units record and replay cleanly with zero lazy scans", async () => {
  const ws = await FrontFactsWorkspace.create({
    "engine.ts": [
      "export class Box<T> {",
      "  constructor(readonly value: T) {}",
      "  get(): T {",
      "    return this.value;",
      "  }",
      "}",
      "export function computeWithLocals(seed: number): string {",
      "  const id = <T>(x: T): T => x;",
      '  const prefix = "k";',
      "  const tag = <T>(x: T): [string, T] => [prefix, x];",
      "  const boxed = new Box<number>(id(seed));",
      "  const pair = tag(boxed.get());",
      '  return pair[0] + ":" + String(pair[1]);',
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { computeWithLocals } from "./engine.js";',
      'console.log("run1", computeWithLocals(7));',
      "",
    ].join("\n"),
  });
  try {
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    await ws.edit("main.ts", '"run1"', '"run2"');
    const scoped = await ws.buildInspectAndVerify();
    expect(scoped.stats.mode).toBe("scoped");
    expect(scoped.stats.dirtyFiles).toBe(1);
    expect(scoped.stats.lazyScannedFiles).toBe(0);
    expect(scoped.verifyStats.verified).toBe(true);
  } finally {
    await ws.dispose();
  }
});

test("top-level generic class instantiation in collect:globals and scans preserves scoped mode and zero lazy scans", async () => {
  const ws = await FrontFactsWorkspace.create({
    "cache.ts": [
      "export class GenericCache<T> {",
      "  private readonly items: T[] = [];",
      "  add(v: T): void {",
      "    this.items.push(v);",
      "  }",
      "  read(i: number): T | undefined {",
      "    return this.items[i];",
      "  }",
      "}",
      "",
    ].join("\n"),
    "holder.ts": [
      'import { GenericCache } from "./cache.js";',
      "interface Entry {",
      "  readonly value: number;",
      "}",
      "const manifestCache = new GenericCache<Entry>();",
      "export function probe(n: number): number {",
      "  manifestCache.add({ value: n });",
      "  const found = manifestCache.read(0);",
      "  return found !== undefined ? found.value : -1;",
      "}",
      "export function probeExtra(n: number): number {",
      "  const local = new GenericCache<{ tag: string; n: number }>();",
      '  local.add({ tag: "k", n });',
      "  const found = local.read(0);",
      "  return found !== undefined ? found.n : 0;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { probe, probeExtra } from "./holder.js";',
      'console.log("run-a", probe(42), probeExtra(7));',
      "",
    ].join("\n"),
  });
  try {
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    await ws.edit("main.ts", '"run-a"', '"run-b"');
    const scoped = await ws.buildInspectAndVerify();
    expect(scoped.stats.mode).toBe("scoped");
    expect(scoped.stats.dirtyFiles).toBe(1);
    expect(scoped.stats.scannedFiles).toBe(1);
    expect(scoped.stats.lazyScannedFiles).toBe(0);
    expect(scoped.stats.classProtocolsHit).toBe(true);
    expect(scoped.verifyStats.verified).toBe(true);
  } finally {
    await ws.dispose();
  }
});

test("replayFileGlobals preserves globalsByDeclNode parity even on front-facts fallback (zero spurious changedNames)", async () => {
  const ws = await FrontFactsWorkspace.create({
    "consts.ts": [
      "export const KEY_TIME_DIGITS = 10;",
      "export const KEY_SHA_HEX_CHARS = 40;",
      "export const KEY_LENGTH = KEY_TIME_DIGITS + 1 + KEY_SHA_HEX_CHARS;",
      "export let counter = 1;",
      "export function bump(x: number): number {",
      "  counter += x;",
      "  return counter + KEY_LENGTH;",
      "}",
      "",
    ].join("\n"),
    "trigger.ts": [
      'import { bump } from "./consts.js";',
      "const items: number[] = [10, 20];",
      "export function pick(i: number): number {",
      "  void bump(i);",
      "  return 42;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { pick } from "./trigger.js";',
      'console.log("m1", pick(2));',
      "",
    ].join("\n"),
  });
  try {
    // Warm up cache + unit records.
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // Edit trigger.ts body so pick() starts returning runtime-optional items[i]
    // (same surface digest -> canScopePrefetch=true -> collect-cache replays
    // consts.ts, then post-scan safety triggers fallback -> UnitReuse.open runs
    // WITHOUT fastReuseUnchanged). Before fixing replayFileGlobals's
    // globalsByDeclNode parity, every const/let in consts.ts differed in
    // declarationFacts and invalidated consts.ts's `bump` unit!
    await ws.edit("trigger.ts", "return 42;", "return items[i];");
    const changedPath = join(ws.dir, "fallback.changed.json");
    const dumpPath = join(ws.dir, "fallback.front-facts.json");
    for (const name of ENV_VARS) delete process.env[name];
    process.env["SCRIPTC_CACHE_DIR"] = join(ws.dir, "cache");
    process.env["SCRIPTC_INCR_LOWERING"] = "1";
    process.env["SCRIPTC_FRONT_FACTS_DUMP"] = dumpPath;
    process.env["SCRIPTC_UNIT_CHANGED_DUMP"] = changedPath;
    const outPath = join(ws.dir, "fallback.ir.json");
    const res = await compile(join(ws.dir, "main.ts"), {
      outDir: join(ws.dir, "out"),
      outPath,
      outputKind: "ir",
    });
    expect(res.ok).toBe(true);
    const fbStats = JSON.parse(await readFile(dumpPath, "utf8")) as FrontFactsStats;
    const changedUnits = JSON.parse(await readFile(changedPath, "utf8")) as string[];
    expect(fbStats.mode).toBe("fallback");
    expect(fbStats.globalsHits).toBeGreaterThanOrEqual(2);
    // `bump` in consts.ts must NOT be invalidated by spurious globalsByDeclNode diff!
    expect(changedUnits.some((u) => u.endsWith(".bump"))).toBe(false);
    await ws.checkPlainParity(await readFile(outPath, "utf8"), "fallback-check");

    // Next leaf edit to main.ts returns cleanly to scoped mode with 0 lazy scans.
    await ws.edit("main.ts", '"m1"', '"m2"');
    const scoped = await ws.buildInspectAndVerify();
    expect(scoped.stats.mode).toBe("scoped");
    expect(scoped.stats.dirtyFiles).toBe(1);
    expect(scoped.stats.scannedFiles).toBe(1);
    expect(scoped.stats.lazyScannedFiles).toBe(0);
    expect(scoped.verifyStats.verified).toBe(true);
  } finally {
    await ws.dispose();
  }
});

test("ClassProtocols seeds before collect:classes and same-file class inheritance replays without miss:cls:replayFalse", async () => {
  const ws = await FrontFactsWorkspace.create({
    "hierarchy.ts": [
      "export abstract class BaseLeaf {",
      "  abstract getVal(): number;",
      "}",
      "export class FlatLeaf extends BaseLeaf {",
      "  constructor(private readonly v: number) {",
      "    super();",
      "  }",
      "  getVal(): number {",
      "    return this.v;",
      "  }",
      "}",
      "",
    ].join("\n"),
    "oracle.ts": [
      "export interface Bucket {",
      "  readonly label: string;",
      "  count: number;",
      "}",
      "export class GenericMap<T> {",
      "  private readonly items: T[] = [];",
      "  push(item: T): void {",
      "    this.items.push(item);",
      "  }",
      "  len(): number {",
      "    return this.items.length;",
      "  }",
      "}",
      "export class Oracle {",
      "  private readonly buckets = new GenericMap<Bucket>();",
      "  add(label: string): number {",
      "    this.buckets.push({ label, count: 1 });",
      "    return this.buckets.len();",
      "  }",
      "}",
      "",
    ].join("\n"),
    "proto.ts": [
      "export interface Handler {",
      "  handle(): number;",
      "}",
      "export class ImplHandler implements Handler {",
      "  handle(): number {",
      "    return 7;",
      "  }",
      "}",
      "export function invoke(h: Handler): number {",
      "  return h.handle();",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { FlatLeaf } from "./hierarchy.js";',
      'import { Oracle } from "./oracle.js";',
      'import { ImplHandler, invoke } from "./proto.js";',
      "const leaf = new FlatLeaf(5);",
      "const oracle = new Oracle();",
      'console.log("e1", leaf.getVal(), oracle.add("a"), invoke(new ImplHandler()));',
      "",
    ].join("\n"),
  });
  try {
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    await ws.edit("main.ts", '"e1"', '"e2"');
    const scoped = await ws.buildInspectAndVerify();
    expect(scoped.stats.mode).toBe("scoped");
    expect(scoped.stats.dirtyFiles).toBe(1);
    expect(scoped.stats.scannedFiles).toBe(1);
    expect(scoped.stats.lazyScannedFiles).toBe(0);
    // ClassProtocols must seed BEFORE oracle.ts runs collect:classes (which
    // calls mapRecordType(Bucket) -> classImplementedProtocol).
    expect(scoped.stats.classProtocolsHit).toBe(true);
    // hierarchy.ts (same-file BaseLeaf -> FlatLeaf) must replay cleanly.
    expect(scoped.stats.bailReasons?.["miss:cls:replayFalse"]).toBeUndefined();
    expect(scoped.stats.classesHits).toBeGreaterThanOrEqual(2);
    expect(scoped.verifyStats.verified).toBe(true);
  } finally {
    await ws.dispose();
  }
});

test("wholeProgramFacts seeds touchesInspectTables and hasNewProxy cleanly across scoped edits", async () => {
  const ws = await FrontFactsWorkspace.create({
    "helper.ts": [
      "export function formatVal(n: number): string {",
      '  return "val:" + String(n);',
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { inspect } from "node:util";',
      'import { formatVal } from "./helper.js";',
      "function run(): string {",
      '  const obj = { a: 1, tag: formatVal(1) };',
      "  return inspect(obj);",
      "}",
      "console.log(run());",
      "",
    ].join("\n"),
  });
  try {
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // Edit main.ts to touch inspect.defaultOptions AND create a Proxy:
    // scoped wholeProgramFacts must flip both flags and pass SCRIPTC_INCR_VERIFY=1.
    await ws.edit(
      "main.ts",
      '  const obj = { a: 1, tag: formatVal(1) };\n  return inspect(obj);',
      [
        "  inspect.defaultOptions.depth = 1;",
        "  const target = { a: 2, tag: formatVal(2) };",
        "  const proxied = new Proxy(target, {});",
        "  return inspect(proxied);",
      ].join("\n"),
    );
    const scoped = await ws.buildInspectAndVerify();
    expect(scoped.stats.mode).toBe("scoped");
    expect(scoped.stats.dirtyFiles).toBe(1);
    expect(scoped.verifyStats.verified).toBe(true);

    // Edit main.ts back to neither touching inspect tables nor creating Proxy:
    // both flags must clear cleanly and match full scans under SCRIPTC_INCR_VERIFY=1.
    await ws.edit(
      "main.ts",
      [
        "  inspect.defaultOptions.depth = 1;",
        "  const target = { a: 2, tag: formatVal(2) };",
        "  const proxied = new Proxy(target, {});",
        "  return inspect(proxied);",
      ].join("\n"),
      '  const obj = { a: 3, tag: formatVal(3) };\n  return inspect(obj);',
    );
    const scopedBack = await ws.buildInspectAndVerify();
    expect(scopedBack.stats.mode).toBe("scoped");
    expect(scopedBack.stats.dirtyFiles).toBe(1);
    expect(scopedBack.verifyStats.verified).toBe(true);
  } finally {
    await ws.dispose();
  }
});

test("NaN-coded method parameter is not prematurely widened to union before nanCoded filtering (and stays f64 across scoped edits)", async () => {
  const ws = await FrontFactsWorkspace.create({
    "maps.ts": [
      "export class ArtMap {",
      "  last = 0;",
      "  insertString(key: string, valueIn: number): boolean {",
      "    this.last = (valueIn | 0) + key.length;",
      "    return true;",
      "  }",
      "}",
      "",
    ].join("\n"),
    "dirty.ts": ["export function bump(): number {", "  return 1;", "}", ""].join("\n"),
    "caller_a.ts": [
      'import { ArtMap } from "./maps.js";',
      'import { bump } from "./dirty.js";',
      "export function putMixed(m: ArtMap, buf: Uint32Array, arr: number[], idx: number): boolean {",
      "  const v = buf[idx];",
      "  const a = arr[idx];",
      '  return m.insertString("k", v) && m.insertString("k2", a) && bump() > 0;',
      "}",
      "",
    ].join("\n"),
    "caller_b.ts": [
      'import { ArtMap } from "./maps.js";',
      'import { bump } from "./dirty.js";',
      "export function stampDirOnce(m: ArtMap): boolean {",
      '  return m.insertString("dir", 1) && bump() > 0;',
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { ArtMap } from "./maps.js";',
      'import { putMixed } from "./caller_a.js";',
      'import { stampDirOnce } from "./caller_b.js";',
      "const m = new ArtMap();",
      "const b = new Uint32Array(4);",
      "console.log(putMixed(m, b, [10, 20, 30], 0), stampDirOnce(m), m.last);",
      "",
    ].join("\n"),
  });
  try {
    // Build 1 (cold) + Build 2 (populates unit records)
    await ws.buildReuseOnly();
    await ws.buildReuseOnly();

    // Edit dirty.ts body so caller_a.ts and caller_b.ts both miss unit-reuse
    // and trigger lazy scanning + relowering.
    await ws.edit("dirty.ts", "return 1;", "return 2;");
    const scoped = await ws.buildInspectAndVerify();
    expect(scoped.stats.mode).toBe("scoped");
    expect(scoped.stats.dirtyFiles).toBe(1);
    expect(scoped.stats.lazyScannedFiles).toBeGreaterThan(0);
    expect(scoped.verifyStats.verified).toBe(true);

    // ArtMap.insertString's valueIn parameter is NaN-coded (valueIn | 0) and
    // must keep `f64` instead of being prematurely widened to `union(f64|undef)`
    // inside the fixed-point loop before nanCoded parameter filtering.
    const irText = await readFile(join(ws.dir, "iv2.ir.json"), "utf8");
    const ir = JSON.parse(irText) as {
      functions: { name: string; params: { name: string; type: { kind: string } }[] }[];
    };
    const insertFn = ir.functions.find((fn) => fn.name.endsWith(".ArtMap.insertString"));
    expect(insertFn).toBeDefined();
    expect(insertFn!.params[2]!.type.kind).toBe("f64");
  } finally {
    await ws.dispose();
  }
});

test("lazyUnchanged analyzeRuntimeOptionalArrayReads never mutates method, rest, function, or global types", async () => {
  const ws = await FrontFactsWorkspace.create({
    "maps.ts": [
      "export class ArtMap {",
      "  last = 0;",
      "  insertString(key: string, valueIn: number): boolean {",
      "    this.last = valueIn + key.length;",
      "    return true;",
      "  }",
      "  insertMany(key: string, ...vals: number[]): number {",
      "    return key.length + vals.length;",
      "  }",
      "}",
      "export function recordValue(v: number): number {",
      "  return v + 1;",
      "}",
      "",
    ].join("\n"),
    "caller.ts": [
      'import { ArtMap, recordValue } from "./maps.js";',
      "export const [headNum] = [1, 2];",
      "export function feed(m: ArtMap, arr: number[], idx: number): number {",
      '  m.insertString("k", arr[idx]);',
      '  m.insertMany("k", arr[idx]);',
      "  return recordValue(arr[idx]) + headNum;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { ArtMap } from "./maps.js";',
      'import { feed } from "./caller.js";',
      "const m = new ArtMap();",
      "console.log(feed(m, [1, 2, 3], 0), m.last);",
      "",
    ].join("\n"),
  });
  const loaded = loadProgram(join(ws.dir, "main.ts"));
  try {
    expect(checkPreflight(loaded)).toEqual([]);
    const lowerer = new Lowerer(loaded.program, loaded.entry, loaded.moduleOrder);
    const parts = splitFiles(lowerer);
    lowerer.collectProgram(parts);

    const artMapInfo = [...lowerer.classes.values()].find((c) => c.def.name.endsWith(".ArtMap"));
    expect(artMapInfo).toBeDefined();
    const insertSig = artMapInfo!.methods.get("insertString")!;
    const insertManySig = artMapInfo!.methods.get("insertMany")!;
    const recordSig = [...lowerer.fnSigsBySymbol.values()].find((s) =>
      s.name.endsWith(".recordValue"),
    )!;
    const headGlobal = lowerer.globalsList.find((g) => g.id.endsWith(".headNum"))!;
    expect(insertSig.params[1]!.type.kind).toBe("f64");
    expect(insertManySig.params[1]!.type.kind).toBe("array");
    expect((insertManySig.params[1]!.type as { elem: { kind: string } }).elem.kind).toBe("f64");
    expect(recordSig.params[0]!.type.kind).toBe("f64");
    expect(headGlobal.type.kind).toBe("f64");

    const callerPart = parts.find((p) => p.sf.fileName.endsWith("caller.ts"))!;
    lowerer.analyzeRuntimeOptionalArrayReads([callerPart], {
      seed: {
        lazyUnchanged: true,
        assignedGlobals: new Set(),
        optionalReturns: new Set(),
        arithmeticReturns: new Map(),
        returnFields: new Map(),
        optionalParams: new Map(),
        optionalFields: new Map(),
        dynamicObjectEntryRows: new Set(),
        reassigned: new Set(),
        elementStates: {
          undefinedKeys: [],
          holeyKeys: [],
          anyUndefined: false,
          anyHoley: false,
          viewHoles: false,
          viewValues: false,
          viewKeys: null,
          factOwners: [],
          crossFileParamTargetFiles: [],
          crossFileParamCaptureKeys: [],
          unindexedParamCrossFiles: [],
          unindexedParamCrossPeers: [],
        },
        optionalElementKeys: [],
        parameterCaptureSymbols: new Set(),
        genericBuilderNodes: new Set(),
        allParts: parts,
      },
    });

    // Under `lazyUnchanged: true` (mid-lowering lazy scan), global signatures
    // and module globals MUST stay untouched so callers lowered before vs after
    // never disagree!
    expect(insertSig.params[1]!.type.kind).toBe("f64");
    expect(insertManySig.params[1]!.type.kind).toBe("array");
    expect((insertManySig.params[1]!.type as { elem: { kind: string } }).elem.kind).toBe("f64");
    expect(recordSig.params[0]!.type.kind).toBe("f64");
    expect(headGlobal.type.kind).toBe("f64");
  } finally {
    loaded.dispose();
    await ws.dispose();
  }
});

test("unitStore is not poisoned when validateBeforePersist rejects an invalid module", async () => {
  const ws = await FrontFactsWorkspace.create({
    "main.ts": [
      "export function add(a: number, b: number): number {",
      "  return a + b;",
      "}",
      "console.log(add(1, 2));",
      "",
    ].join("\n"),
  });
  const loaded = loadProgram(join(ws.dir, "main.ts"));
  try {
    expect(checkPreflight(loaded)).toEqual([]);
    let wroteProgram = 0;
    let wroteFile = 0;
    let wroteFrontFacts = 0;
    const store: UnitStore = {
      readProgram: () => null,
      writeProgram: () => {
        wroteProgram++;
      },
      readFile: () => null,
      writeFile: () => {
        wroteFile++;
        return "0".repeat(64);
      },
      readFrontFacts: () => null,
      writeFrontFacts: () => {
        wroteFrontFacts++;
      },
      eager: true,
    };
    const rejected = lowerToIr(loaded.program, loaded.entry, loaded.moduleOrder, {
      unitStore: store,
      validateBeforePersist: () => false,
    });
    expect(rejected.module).not.toBeNull();
    expect(wroteProgram).toBe(0);
    expect(wroteFile).toBe(0);
    expect(wroteFrontFacts).toBe(0);

    const accepted = lowerToIr(loaded.program, loaded.entry, loaded.moduleOrder, {
      unitStore: store,
      validateBeforePersist: () => true,
    });
    expect(accepted.module).not.toBeNull();
    expect(wroteProgram).toBe(1);
    expect(wroteFrontFacts).toBe(1);
  } finally {
    loaded.dispose();
    await ws.dispose();
  }
});
