import { expect, test } from "vitest";
import {
  BOOL,
  F64,
  STRING,
  VOID,
  type IrFunction,
  type IrModule,
  type IrType,
} from "../../ir/ir.js";
import { LlEmitter } from "./emitter.js";
import {
  type ChunkResult,
  decodeChunkResult,
  encodeChunkResult,
  hasOpArgSchema,
  registeredReplayOps,
} from "./emit-journal.js";
import { textOfPart } from "../../text-parts.js";
import {
  buildModuleIndexSidecar,
  decodeModuleIndexSidecar,
  GLOBAL_FLAG_CONSTANT,
} from "./module-index-sidecar.js";

const loc = { file: "large-metadata.ts", start: 0, end: 0 };

/** A program whose entry does nothing. */
function emptyModule(): IrModule {
  return {
    irVersion: 17,
    sourceFile: loc.file,
    entry: "main",
    functions: [{ name: "main", params: [], returnType: VOID, locals: [], body: [], loc }],
  };
}

/** A handler that boxes a captured message of `type` (a refcounted local)
 * for a lifted closure to capture. */
function capturingHandler(name: string, type: IrType, inner: string): IrFunction {
  const done: IrType = { kind: "func", params: [], ret: VOID };
  return {
    name,
    params: [{ localId: "v", name: "v", type }],
    returnType: VOID,
    captures: [],
    locals: [
      { id: "v", name: "v", type, mutable: true, boxed: true },
      { id: "f", name: "f", type: done, mutable: false },
    ],
    body: [
      {
        kind: "varDecl",
        localId: "f",
        init: { kind: "closure", fnName: inner, captures: ["v"], type: done, loc },
        loc,
      },
    ],
    loc,
  };
}

/** The closure that captures `type`: its environment-value table names the
 * type's trace stub. */
function captureFunction(name: string, type: IrType): IrFunction {
  return {
    name,
    params: [],
    returnType: VOID,
    captures: [{ localId: "v", name: "v", type }],
    locals: [],
    body: [],
    loc,
  };
}

test("a control character in input text cannot end a comment or add an instruction", () => {
  const module = emptyModule();
  module.sourceFile =
    'evil.ll\nmodule asm ".incbin \\"/etc/passwd\\""\n@evil_source = global i32 1\r@evil_cr = global i32 2';
  module.functions[0]!.name = "main\n@evil_fn = global i32 1";
  module.globals = [
    {
      id: "%g.e.x",
      name: "x\u0000@evil_global = global i32 1\u2028@evil_line = global i32 2",
      type: STRING,
      mutable: true,
    },
  ];
  const text = new LlEmitter(module, {}).emitParts().map(textOfPart).join("\n");
  const lines = text.split("\n");
  for (const injected of [
    "module asm",
    "@evil_source",
    "@evil_cr",
    "@evil_fn",
    "@evil_global",
    "@evil_line",
  ])
    expect(
      lines.some((line) => line.trimStart().startsWith(injected)),
      injected,
    ).toBe(false);
  // The comment text is still there, escaped on the original line.
  expect(text).toContain("\\u000amodule asm");
  expect(text).toContain("\\u000a@evil_source");
  expect(text).toContain("\\u000d@evil_cr");
  expect(text).toContain("\\u0000@evil_global");
  expect(text).toContain("\\u2028@evil_line");
});

test("a field-alias metadata table larger than the host's argument limit is emitted", () => {
  const emitter = new LlEmitter(emptyModule(), {});
  expectLargeFieldAliasTable(emitter);
});

test("the library module emits the same large field-alias table", () => {
  const emitter = new LlEmitter(
    {
      ...emptyModule(),
      lib: {
        profileName: "large-metadata",
        prefix: "sc_large",
        initSymbol: "sc_large_init",
        sinkRegisterSymbol: "sc_large_sink",
        collectSymbol: null,
        resultResetSymbol: null,
        exports: [],
        trapOverlays: [],
      },
    },
    {},
  );
  expectLargeFieldAliasTable(emitter);
});

test("an async entry with a large refcounted-global set emits its pending exits", () => {
  // The pending-exit epilogue carries a release pair per refcounted global
  // (topPendingExitLines). Spreading that array into the entry's push()
  // overflows the engine's argument limit on a large program; every global
  // must still be released there.
  const tags = 80_000;
  const module = emptyModule();
  module.globals = Array.from({ length: tags }, (_, i) => ({
    id: `%g.n${i}`,
    name: `n${i}`,
    type: STRING,
    mutable: true,
  }));
  const entry = module.functions[0]!;
  entry.async = true;
  const lines = new LlEmitter(module, {}).emitParts().map(textOfPart).join("\n").split("\n");
  const pendingLoads = lines.filter((line) => /^ {2}%gp\d+ = load ptr/.test(line));
  expect(pendingLoads).toHaveLength(tags);
  expect(lines.some((line) => line.includes(`; n${tags - 1}`))).toBe(true);
});

test("a chunked module defines the http trace stubs its environment tables name", () => {
  // The environment-value table (an internal constant) names a per-module
  // trace stub, and helperDefs defines the stubs of the kinds it recorded.
  // A range emitter records the kind where its bodies trace the capture; the
  // merging emitter defines it, so the range's result must carry the set.
  const httpReq: IrType = { kind: "httpReq" };
  const httpRes: IrType = { kind: "httpRes" };
  const module: IrModule = {
    ...emptyModule(),
    functions: [
      ...emptyModule().functions,
      capturingHandler("handler", httpReq, "innerReq"),
      capturingHandler("responder", httpRes, "innerRes"),
      captureFunction("innerReq", httpReq),
      captureFunction("innerRes", httpRes),
    ],
  };
  for (const chunks of [1, 2, 4]) {
    const llvm = new LlEmitter(module, { functionChunks: chunks })
      .emitParts()
      .map(textOfPart)
      .join("\n");
    expect(llvm).toContain("@__sc_trace_http_req");
    expect(llvm).toContain("@__sc_trace_http_res");
    expect(llvm).toContain("define internal void @__sc_trace_http_req(");
    expect(llvm).toContain("define internal void @__sc_trace_http_res(");
  }
});

test("a worker range's http trace stubs are defined by the merging emitter", () => {
  // #4986: a range emitted by a worker process records the trace stubs its
  // bodies name in its journal result, and the merging emitter defines them.
  // Without the set on ChunkResult, the environment-value table names a
  // stub the module never defines (scriptc 0.5.1's invalid IR).
  const httpRes: IrType = { kind: "httpRes" };
  const module: IrModule = {
    ...emptyModule(),
    functions: [
      ...emptyModule().functions,
      capturingHandler("responder", httpRes, "innerRes"),
      captureFunction("innerRes", httpRes),
    ],
  };
  const parent = new LlEmitter(module, {});
  const range = parent.chunkEmitter();
  for (const fn of module.functions) range.emitFunction(fn);
  // A worker hands its result over via the binary chunk codec (emit-module.ts).
  parent.mergeChunk(decodeChunkResult(encodeChunkResult(range.chunkResult())));
  expect(parent.traceStubs.has("httpRes")).toBe(true);
  expect(parent.helperDefs().join("\n")).toContain("define internal void @__sc_trace_http_res(");
});

test("every registered replay op has a binary ChunkResult arg schema", () => {
  const ops = [...registeredReplayOps()];
  expect(ops.length).toBeGreaterThan(30);
  const missing = ops.filter((op) => !hasOpArgSchema(op));
  expect(missing).toEqual([]);
});

test("ChunkResult binary codec round-trips every entry table, op arg schema, debug request, and flag", () => {
  const fnType: IrType = { kind: "func", params: [F64, STRING], ret: BOOL };
  const recType: IrType = { kind: "record", shapeId: "r0123456789ab" };
  const unionType: IrType = { kind: "union", unionId: "u0123456789ab" };
  const sampleLoc = { file: "/src/sample.ts", start: 10, end: 42 };
  const chunk: ChunkResult = {
    entries: [
      { kind: "entry", table: "decl", key: "declare void @foo()", value: null },
      { kind: "entry", table: "literal", key: "hello", value: { sym: "sc_lit_1", len: 5 } },
      { kind: "entry", table: "literalEquality", key: "5", value: "@sc_streq_5" },
      { kind: "entry", table: "bigint", key: "ff", value: { sym: "sc_bigint_1", value: "255" } },
      { kind: "entry", table: "cstr", key: "abc", value: { sym: "sc_cs_1", len: 3 } },
      {
        kind: "entry",
        table: "arrayConst",
        key: "double:f:0:1",
        value: { sym: "sc_arr_const_1", type: "double", values: ["0x7FF8000000000000", "-0.0"] },
      },
      { kind: "entry", table: "imageData", key: 'constant [2 x i8] c"ab"', value: "sc_data_1" },
      { kind: "entry", table: "mapOps", key: "ptr @a, ptr @b", value: "sc_map_ops_1" },
      { kind: "entry", table: "methodIdSlot", key: "toString", value: "sc_mid_1" },
      {
        kind: "entry",
        table: "classObj",
        key: "Widget",
        value: { nameSym: "@sc_lit_w", baseNameSym: null },
      },
      {
        kind: "entry",
        table: "classObj",
        key: "SubWidget",
        value: { nameSym: "@sc_lit_sw", baseNameSym: "@sc_lit_w" },
      },
      { kind: "entry", table: "retainWrapper", key: "u1", value: "@sc_ret_1" },
      { kind: "entry", table: "releaseWrapper", key: "u1", value: "@sc_rel_1" },
      { kind: "entry", table: "unit", key: "u1:0", value: "sc_unit_1" },
      { kind: "entry", table: "absent", key: "u1", value: "sc_absent_1" },
      { kind: "entry", table: "retype", key: "u1", value: "sc_retype_guard_1" },
      { kind: "entry", table: "slots", key: "s1", value: "@sc_slots_1" },
      {
        kind: "entry",
        table: "regex",
        key: "g/ab+",
        value: { sym: "sc_re_1", src: "@sc_lit_p", fl: "@sc_lit_f", pattern: "ab+", flags: "g" },
      },
      {
        kind: "entry",
        table: "regexReplacer",
        key: "g/ab+\0x",
        value: { sym: "sc_rr_1", pattern: "ab+", flags: "g", replacement: "x" },
      },
      {
        kind: "entry",
        table: "templateStrings",
        key: "ts:1",
        value: { sym: "sc_tsa_1", slots: ["@sc_lit_a", "@sc_lit_b"] },
      },
      { kind: "entry", table: "tag", key: "field:x", value: 42 },
      { kind: "op", name: "sc_ic_1", op: "jsIcSite", args: [], file: "/src/a.ts" },
      { kind: "op", name: "sc_dc_1", op: "dyn.toDynHelper", args: [recType] },
      { kind: "op", name: "sc_ra_1", op: "raceAdapterFor", args: [recType, unionType] },
      { kind: "op", name: "sc_dm_1", op: "dyn.dynMatchHelper", args: [recType, true] },
      { kind: "op", name: "sc_jw_1", op: "walkers.jsonWriteHelper", args: [recType] },
      { kind: "op", name: "sc_jw_2", op: "walkers.jsonWriteHelper", args: [recType, true] },
      { kind: "op", name: "sc_dc_2", op: "dyn.dynCheckHelper", args: [recType, false] },
      { kind: "op", name: "sc_dc_3", op: "dyn.dynCheckHelper", args: [recType, true, true] },
      {
        kind: "op",
        name: "sc_dc_4",
        op: "dyn.dynCheckAdoptingHelper",
        args: [recType, true, false, true],
      },
      { kind: "op", name: "sc_eo_1", op: "emitterOnceAdapter", args: [fnType, "data"] },
      {
        kind: "op",
        name: "sc_zb_1",
        op: "zlibBytesThunkFor",
        args: [fnType, true, "gzip", "buffer"],
      },
      { kind: "op", name: "sc_rn_1", op: "dyn.recordNameTable", args: ["r0123456789ab"] },
      { kind: "op", name: "sc_pr_1", op: "publish.refusal", args: ["bad", "at.path"] },
      { kind: "op", name: "sc_at_1", op: "allTupleAdapterFor", args: ["builder", recType] },
      { kind: "op", name: "sc_gk_1", op: "jsGroupKeys", args: [["a", "b", "c"]] },
      { kind: "op", name: "sc_je_1", op: "dyn.jsEntryThunk", args: ["fn", [F64, STRING], BOOL] },
      {
        kind: "op",
        name: "sc_pw_1",
        op: "publish.walker",
        args: [recType, "the published value", sampleLoc],
      },
      { kind: "op", name: "sc_dl_1", op: "lookupAdapter", args: [{ name: "%cb", type: fnType }] },
      {
        kind: "op",
        name: "sc_ca_1",
        op: "connectAdapter",
        args: [{ name: "%cb", type: fnType }, true],
      },
    ],
    debugRequests: [
      { op: "function", fn: "main", result: "!10" },
      { op: "function", fn: "helper", symbol: "sc_f_helper", result: "!11" },
      {
        op: "local",
        local: {
          id: "x.0",
          name: "x",
          type: F64,
          mutable: true,
          boxed: true,
          source: { loc: sampleLoc, scope: sampleLoc },
        },
        fn: "!10",
        arg: 1,
        captured: false,
        result: { variable: "!12", location: "!13" },
      },
      { op: "location", loc: null, fn: "!10", result: "!14" },
      { op: "location", loc: sampleLoc, fn: "!10", result: "!15" },
    ],
    flags: {
      usesCoroutines: true,
      usesTimers: false,
      usesPromises: true,
      usesGenSlots: false,
      needsUnionNone: true,
      needsNullableAbsent: false,
      needsDynAbsent: true,
      needsOom: false,
      needsBadTag: true,
      needsBadKey: false,
      needsRetainBox: true,
      loopUnrollMask: 5,
    },
    traceStubs: ["httpReq", "httpRes"],
    publishedNamesSym: "@sc_pub_names",
    rcHelpers: ["retain:r1"],
    immortalValues: ["@sc_lit_1"],
    fnValues: ["sc_f_main"],
    arraySearchKinds: ["f64"],
    recordCloneShapes: ["r0123456789ab"],
    elfProbeSemaphores: ["probe_a"],
    awaitCallees: ["asyncA"],
    adoptCallees: ["adoptA"],
    directAwaitCallees: ["directA"],
    inlineAwaitCallees: ["inlineA"],
    fnHasSite: ["sc_f_main"],
  };
  const encoded = encodeChunkResult(chunk);
  const decoded = decodeChunkResult(encoded);
  expect(decoded).toEqual(chunk);
});

test("a source file keeps its partition group number when a file is added", () => {
  const before = groupLines(["a.ts", "b.ts"], "main.ts");
  const after = groupLines(["a.ts", "b.ts", "c.ts"], "main.ts");
  expect(after.length).toBe(before.length + 1);
  expect(after.slice(0, before.length)).toEqual(before);
});

test("a source file's partition group number is its place in function order", () => {
  // The helper hashes a group's key to choose its partitions, so the number
  // is the placement itself, not a label: it follows the module's function
  // order. Hashing the file name here (#2950) moved whole files to other
  // partitions and cost tsc-ts about 1.5% on trpc c1.
  expect(groupLines(["b.ts", "a.ts"], "main.ts")).toEqual([
    "; scriptc-group 0",
    "; scriptc-group 1",
    "; scriptc-group 2",
  ]);
});

test("a source file's partition group number does not depend on the program's directory", () => {
  expect(groupLines(["/home/one/src/a.ts"], "/home/one/src/main.ts")).toEqual(
    groupLines(["/home/two/build/src/a.ts"], "/home/two/build/src/main.ts"),
  );
});

/** The group lines a module emits for `files`, with `sourceFile` as its
 * entry. */
function groupLines(files: string[], sourceFile: string): string[] {
  const module: IrModule = { ...emptyModule(), sourceFile };
  const main = module.functions[0];
  if (main !== undefined) main.loc = { file: sourceFile, start: 0, end: 0 };
  files.forEach((file, index) =>
    module.functions.push({
      name: `helper${index}`,
      params: [],
      returnType: VOID,
      locals: [],
      body: [],
      loc: { file, start: 0, end: 0 },
    }),
  );
  return new LlEmitter(module, {})
    .emitParts()
    .join("\n")
    .split("\n")
    .filter((line) => /^; scriptc-group \d+$/.test(line));
}

/** Seeds the table the issue's reproduction builds (one tag per field
 * category, two metadata lines each) and checks every line is emitted in the
 * table's order. */
function expectLargeFieldAliasTable(emitter: LlEmitter): void {
  const tags = 100_000;
  for (let i = 0; i < tags; i++) emitter.fieldAliasTags.set(`field:f${i}`, 2 + i * 2);

  // The emitted text's lines: parts are arbitrary chunks (the fold returns one
  // per definition), so join them as the writer does before reading lines.
  const lines = emitter.emitParts().map(textOfPart).join("\n").split("\n");
  expect(lines.join("\n").split('!0 = !{!"scriptc native fields"}').length - 1).toBe(1);
  const first = lines.findIndex((line) => line.includes('!"field:f0"'));
  const middle = lines.findIndex((line) => line.includes(`!"field:f${tags >> 1}"`));
  const last = lines.findIndex((line) => line.includes(`!"field:f${tags - 1}"`));
  expect(first).toBeGreaterThan(-1);
  expect(middle).toBeGreaterThan(first);
  expect(last).toBeGreaterThan(middle);
  expect(lines.filter((line) => line.startsWith("!"))).toHaveLength(1 + tags * 2);
}

test("interned string literals emit as sorted internal constants with GLOBAL_FLAG_CONSTANT in SCMF01", () => {
  const modA = emptyModule();
  const emitterA = new LlEmitter(modA, {});
  // Intern in order alpha, beta, gamma.
  const symAlpha = emitterA.internLiteral("alpha");
  const symBeta = emitterA.internLiteral("beta");
  const symGamma = emitterA.internLiteral("gamma");
  emitterA.cstr("cs_one");
  emitterA.cstr("cs_two");
  const partsA = emitterA.emitParts();
  const textA = partsA.map(textOfPart).join("\n");

  // Intern in reverse order gamma, beta, alpha: emitted globals must appear in
  // the exact same sorted symbol order.
  const modB = emptyModule();
  const emitterB = new LlEmitter(modB, {});
  emitterB.internLiteral("gamma");
  emitterB.internLiteral("beta");
  emitterB.internLiteral("alpha");
  emitterB.cstr("cs_two");
  emitterB.cstr("cs_one");
  const textB = emitterB.emitParts().map(textOfPart).join("\n");

  expect(textA).toContain(`${symAlpha} = internal constant `);
  expect(textA).toContain(`${symBeta} = internal constant `);
  expect(textA).toContain(`${symGamma} = internal constant `);
  expect(textA).not.toMatch(/^@sc_lit_\d+ = internal global /m);

  const litLinesA = textA.split("\n").filter((l) => l.startsWith("@sc_lit_"));
  const litLinesB = textB.split("\n").filter((l) => l.startsWith("@sc_lit_"));
  expect(litLinesA).toEqual(litLinesB);
  expect(litLinesA).toHaveLength(3);

  const csLinesA = textA.split("\n").filter((l) => l.startsWith("@sc_cs_"));
  const csLinesB = textB.split("\n").filter((l) => l.startsWith("@sc_cs_"));
  expect(csLinesA).toEqual(csLinesB);

  const sidecar = decodeModuleIndexSidecar(buildModuleIndexSidecar(emitterA, partsA));
  for (const sym of [symAlpha, symBeta, symGamma]) {
    const name = sym.slice(1);
    const entry = sidecar.globals.find((g) => g.name === name);
    expect(entry, `missing global ${name} in sidecar`).toBeDefined();
    expect(entry!.flags & GLOBAL_FLAG_CONSTANT).toBe(GLOBAL_FLAG_CONSTANT);
  }
});
