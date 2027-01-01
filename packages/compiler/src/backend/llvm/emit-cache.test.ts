import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  DYN,
  F64,
  STRING,
  VOID,
  type IrClassDef,
  type IrFunction,
  type IrModule,
  type IrRecordShape,
  type IrType,
} from "../../ir/ir.js";
import {
  clearBackendWeakMaps,
  emitLlvmModule,
  emitLlvmModuleParts,
  emitLlvmModuleTextParts,
  LlEmitter,
} from "./emitter.js";
import { emitFunctionsWithCache, type EmitCacheStats } from "./emit-cache.js";
import { clearResidentEmitLocalFacts, EmitLocalFactsCache } from "./emit-local-facts.js";
import { Int32RangeTransferCache } from "../../ir/int32-range-cache.js";
import { analyzeInt32Slots } from "../../ir/int32-slots.js";
import { functionDigestCached, seedFunctionDigest } from "../../ir/codec.js";
import { deserializeModule } from "../../ir/serialize.js";
import { renameChunk } from "./emit-journal.js";
import { textOfPart } from "../../text-parts.js";
import { compile } from "../../index.js";

const PREV_EMIT_VERIFY = process.env["SCRIPTC_EMIT_VERIFY"];

afterEach(() => {
  if (PREV_EMIT_VERIFY === undefined) delete process.env["SCRIPTC_EMIT_VERIFY"];
  else process.env["SCRIPTC_EMIT_VERIFY"] = PREV_EMIT_VERIFY;
});

function makeMultiFileModule(opts?: {
  editBetaBody?: boolean;
  helperMayThrow?: boolean;
  extraClassField?: boolean;
  changeHelperReturnToString?: boolean;
}): IrModule {
  const fileA = "/virtual/alpha.ts";
  const fileB = "/virtual/beta.ts";
  const fileC = "/virtual/gamma.ts";
  const locA = { file: fileA, start: 0, end: 10 };
  const locB = { file: fileB, start: 0, end: 10 };
  const locC = { file: fileC, start: 0, end: 10 };

  const helperRet = opts?.changeHelperReturnToString ? STRING : F64;
  const helperBody: IrFunction["body"] = opts?.helperMayThrow
    ? [
        {
          kind: "throw",
          value: { kind: "strLit", value: "boom", type: STRING, loc: locA },
          loc: locA,
        },
      ]
    : [
        {
          kind: "return",
          value: opts?.changeHelperReturnToString
            ? { kind: "strLit", value: "ok", type: STRING, loc: locA }
            : {
                kind: "bin",
                op: "+",
                left: { kind: "varRef", localId: "x", type: F64, loc: locA },
                right: { kind: "numLit", value: 1, type: F64, loc: locA },
                type: F64,
                loc: locA,
              },
          loc: locA,
        },
      ];

  const alphaHelper: IrFunction = {
    name: "%m0.helper",
    params: [{ localId: "x", name: "x", type: F64 }],
    returnType: helperRet,
    locals: [{ id: "x", name: "x", type: F64, mutable: false }],
    body: helperBody,
    loc: locA,
  };

  const alphaSecond: IrFunction = {
    name: "%m0.double",
    params: [{ localId: "x", name: "x", type: F64 }],
    returnType: F64,
    locals: [{ id: "x", name: "x", type: F64, mutable: false }],
    body: [
      {
        kind: "return",
        value: {
          kind: "bin",
          op: "*",
          left: { kind: "varRef", localId: "x", type: F64, loc: locA },
          right: { kind: "numLit", value: 2, type: F64, loc: locA },
          type: F64,
          loc: locA,
        },
        loc: locA,
      },
    ],
    loc: locA,
  };

  const betaCaller: IrFunction = {
    name: "%m1.caller",
    params: [{ localId: "n", name: "n", type: F64 }],
    returnType: F64,
    locals: [{ id: "n", name: "n", type: F64, mutable: false }],
    body: opts?.changeHelperReturnToString
      ? [
          {
            kind: "exprStmt",
            expr: {
              kind: "call",
              callee: "%m0.helper",
              args: [{ kind: "varRef", localId: "n", type: F64, loc: locB }],
              type: STRING,
              loc: locB,
            },
            loc: locB,
          },
          {
            kind: "return",
            value: { kind: "numLit", value: 42, type: F64, loc: locB },
            loc: locB,
          },
        ]
      : [
          {
            kind: "return",
            value: {
              kind: "bin",
              op: "+",
              left: {
                kind: "call",
                callee: "%m0.helper",
                args: [{ kind: "varRef", localId: "n", type: F64, loc: locB }],
                type: F64,
                loc: locB,
              },
              right: {
                kind: "numLit",
                value: opts?.editBetaBody ? 99 : 10,
                type: F64,
                loc: locB,
              },
              type: F64,
              loc: locB,
            },
            loc: locB,
          },
        ],
    loc: locB,
  };

  const betaPeer: IrFunction = {
    name: "%m1.peer",
    params: [{ localId: "v", name: "v", type: F64 }],
    returnType: F64,
    locals: [{ id: "v", name: "v", type: F64, mutable: false }],
    body: [
      {
        kind: "return",
        value: {
          kind: "bin",
          op: "+",
          left: { kind: "varRef", localId: "v", type: F64, loc: locB },
          right: { kind: "numLit", value: 7, type: F64, loc: locB },
          type: F64,
          loc: locB,
        },
        loc: locB,
      },
    ],
    loc: locB,
  };

  const boxFields: IrClassDef["fields"] = [
    { name: "val", type: F64 },
    ...(opts?.extraClassField ? [{ name: "tag", type: STRING }] : []),
  ];
  const boxClass: IrClassDef = {
    name: "Box",
    fields: boxFields,
    methods: [],
    loc: locC,
  };
  const boxCtor: IrFunction = {
    name: "%Box.constructor",
    params: [
      { localId: "this", name: "this", type: { kind: "object", className: "Box" } },
      { localId: "v", name: "v", type: F64 },
    ],
    returnType: VOID,
    locals: [
      { id: "this", name: "this", type: { kind: "object", className: "Box" }, mutable: false },
      { id: "v", name: "v", type: F64, mutable: false },
    ],
    body: [
      {
        kind: "fieldSet",
        obj: {
          kind: "varRef",
          localId: "this",
          type: { kind: "object", className: "Box" },
          loc: locC,
        },
        className: "Box",
        field: "val",
        value: { kind: "varRef", localId: "v", type: F64, loc: locC },
        loc: locC,
      },
    ],
    loc: locC,
  };
  const gammaReadBox: IrFunction = {
    name: "%m2.readBox",
    params: [{ localId: "b", name: "b", type: { kind: "object", className: "Box" } }],
    returnType: F64,
    locals: [{ id: "b", name: "b", type: { kind: "object", className: "Box" }, mutable: false }],
    body: [
      {
        kind: "return",
        value: {
          kind: "fieldGet",
          obj: {
            kind: "varRef",
            localId: "b",
            type: { kind: "object", className: "Box" },
            loc: locC,
          },
          className: "Box",
          field: "val",
          type: F64,
          loc: locC,
        },
        loc: locC,
      },
    ],
    loc: locC,
  };

  const mainFn: IrFunction = {
    name: "%main",
    params: [],
    returnType: VOID,
    locals: [{ id: "b", name: "b", type: { kind: "object", className: "Box" }, mutable: false }],
    body: [
      {
        kind: "varDecl",
        localId: "b",
        init: {
          kind: "new",
          className: "Box",
          args: [{ kind: "numLit", value: 3, type: F64, loc: locC }],
          type: { kind: "object", className: "Box" },
          loc: locC,
        },
        loc: locC,
      },
      {
        kind: "exprStmt",
        expr: {
          kind: "call",
          callee: "%m1.caller",
          args: [
            {
              kind: "call",
              callee: "%m2.readBox",
              args: [
                {
                  kind: "varRef",
                  localId: "b",
                  type: { kind: "object", className: "Box" },
                  loc: locC,
                },
              ],
              type: F64,
              loc: locC,
            },
          ],
          type: F64,
          loc: locC,
        },
        loc: locC,
      },
      {
        kind: "exprStmt",
        expr: {
          kind: "call",
          callee: "%m0.double",
          args: [
            {
              kind: "call",
              callee: "%m1.peer",
              args: [{ kind: "numLit", value: 5, type: F64, loc: locC }],
              type: F64,
              loc: locC,
            },
          ],
          type: F64,
          loc: locC,
        },
        loc: locC,
      },
    ],
    loc: locC,
  };

  return {
    irVersion: 17,
    sourceFile: fileC,
    entry: "%main",
    classes: [boxClass],
    functions: [alphaHelper, alphaSecond, betaCaller, betaPeer, boxCtor, gammaReadBox, mainFn],
  };
}

function emitPlain(mod: IrModule): string {
  return emitLlvmModuleParts(mod, { noBodyFold: true }).join("");
}

function emitCached(mod: IrModule, emitCacheDir: string): string {
  return emitLlvmModuleParts(mod, {
    noBodyFold: true,
    emitCacheDir,
    emitCacheCompilerDigest: "test-compiler-v1",
  }).join("");
}

test("cold write -> warm 100% hit produces byte-for-byte identical LLVM IR to uncached emission", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-emit-cache-warm-"));
  const cacheDir = join(dir, "emit-units-v1");
  try {
    const mod = makeMultiFileModule();
    const uncached = emitPlain(mod);
    const cold = emitCached(mod, cacheDir);
    expect(cold).toBe(uncached);

    // Entries are grouped per source file (3 files, NOT 7 per-function files).
    const filesDir = join(cacheDir, "files");
    expect(readdirSync(filesDir).length).toBe(3);

    // Measure stats directly on a warm emitter: 100% hit via combined runs, 0 misses.
    let stats: EmitCacheStats | undefined;
    const warmEmitter = new LlEmitter(mod, {
      noBodyFold: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "test-compiler-v1",
    });
    const warmDefs = emitFunctionsWithCache(warmEmitter, 2000, (s) => {
      stats = s;
    });
    expect(warmDefs).not.toBeNull();
    expect(stats).toBeDefined();
    expect(stats!.misses).toBe(0);
    expect(stats!.uncacheable).toBe(0);
    expect(stats!.runHits + stats!.fnHits).toBe(mod.functions.length);
    // All 3 files have >= 2 contiguous functions -> all hit as combined runs!
    expect(stats!.runHits).toBe(mod.functions.length);

    // Full warm module emission is byte-for-byte identical to uncached.
    process.env["SCRIPTC_EMIT_VERIFY"] = "1";
    const warm = emitCached(mod, cacheDir);
    expect(warm).toBe(uncached);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("1-function body edit hits all unchanged functions, re-emits only edited function, and matches uncached byte-for-byte", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-emit-cache-edit-"));
  const cacheDir = join(dir, "emit-units-v1");
  try {
    const base = makeMultiFileModule();
    expect(emitCached(base, cacheDir)).toBe(emitPlain(base));

    const edited = makeMultiFileModule({ editBetaBody: true });
    const expected = emitPlain(edited);
    expect(expected).not.toBe(emitPlain(base));

    let stats: EmitCacheStats | undefined;
    const emitter = new LlEmitter(edited, {
      noBodyFold: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "test-compiler-v1",
    });
    emitFunctionsWithCache(emitter, 2000, (s) => {
      stats = s;
    });
    expect(stats).toBeDefined();
    // Only %m1.caller changed: its sibling %m1.peer hits as fnHit, while
    // alpha.ts (2 fns) and gamma.ts (3 fns) hit as combined runs!
    expect(stats!.misses).toBe(1);
    expect(stats!.fnHits).toBe(1);
    expect(stats!.runHits).toBe(5);

    process.env["SCRIPTC_EMIT_VERIFY"] = "1";
    expect(emitCached(edited, cacheDir)).toBe(expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("callee mayThrow, signature, and class-layout changes invalidate callers and match uncached byte-for-byte", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-emit-cache-inval-"));
  const cacheDir = join(dir, "emit-units-v1");
  try {
    process.env["SCRIPTC_EMIT_VERIFY"] = "1";

    const base = makeMultiFileModule();
    expect(emitCached(base, cacheDir)).toBe(emitPlain(base));

    // 1. Callee %m0.helper switches from never-throw to may-throw:
    //    caller %m1.caller must invalidate and emit pending-exception checks!
    const throwing = makeMultiFileModule({ helperMayThrow: true });
    let statsThrow: EmitCacheStats | undefined;
    emitFunctionsWithCache(
      new LlEmitter(throwing, {
        noBodyFold: true,
        emitCacheDir: cacheDir,
        emitCacheCompilerDigest: "test-compiler-v1",
      }),
      2000,
      (s) => {
        statsThrow = s;
      },
    );
    expect(statsThrow!.misses).toBeGreaterThanOrEqual(2);
    expect(emitCached(throwing, cacheDir)).toBe(emitPlain(throwing));

    // 2. Callee %m0.helper changes return signature (f64 -> string):
    const sigChanged = makeMultiFileModule({ changeHelperReturnToString: true });
    expect(emitCached(sigChanged, cacheDir)).toBe(emitPlain(sigChanged));

    // 3. Class Box layout adds a reference field (changing layout/traced/constructor):
    const layoutChanged = makeMultiFileModule({ extraClassField: true });
    expect(emitCached(layoutChanged, cacheDir)).toBe(emitPlain(layoutChanged));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SCRIPTC_EMIT_VERIFY=1 passes on multi-file async/generic/class/record programs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-emit-cache-e2e-"));
  const cacheDir = join(dir, "emit-units-v1");
  try {
    process.env["SCRIPTC_EMIT_VERIFY"] = "1";
    writeFileSync(
      join(dir, "models.ts"),
      [
        "export interface Item<T> {",
        "  readonly id: number;",
        "  readonly payload: T;",
        "}",
        "export class Counter {",
        "  private count = 0;",
        "  constructor(readonly label: string) {}",
        "  inc(delta: number): number {",
        "    this.count += delta;",
        "    return this.count;",
        "  }",
        "  summary(): string {",
        "    return `${this.label}:${this.count}`;",
        "  }",
        "}",
        "export function wrapItem<T>(id: number, payload: T): Item<T> {",
        "  return { id, payload };",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "async-work.ts"),
      [
        'import { Counter, wrapItem } from "./models.js";',
        "export async function runAsync(n: number): Promise<string> {",
        "  const c = new Counter('async');",
        "  const v = await Promise.resolve(c.inc(n));",
        "  const item = wrapItem(v, c.summary());",
        "  return `${item.id}=${item.payload}`;",
        "}",
        "export function formatSync(x: number, tag: string): string {",
        "  return `sync:${x * 3}:${tag.length}`;",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "main.ts"),
      [
        'import { formatSync, runAsync } from "./async-work.js";',
        "async function main(): Promise<void> {",
        "  const out = await runAsync(5);",
        "  console.log(out, formatSync(4, 'ok'));",
        "}",
        "void main();",
        "",
      ].join("\n"),
    );

    const compileToModule = async (): Promise<IrModule> => {
      const irPath = join(dir, "prog.ir.json");
      const res = await compile(join(dir, "main.ts"), {
        outDir: join(dir, "out"),
        outPath: irPath,
        outputKind: "ir",
      });
      if (!res.ok) {
        throw new Error(res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
      }
      const { deserializeModule } = await import("../../ir/serialize.js");
      const { readFileSync } = await import("node:fs");
      return deserializeModule(readFileSync(irPath, "utf8"));
    };

    const mod1 = await compileToModule();
    const uncached1 = emitLlvmModuleParts(mod1, { sourceOrigins: true }).map(textOfPart).join("");
    const cold1 = emitLlvmModuleParts(mod1, {
      sourceOrigins: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "e2e-v1",
    })
      .map(textOfPart)
      .join("");
    expect(cold1).toBe(uncached1);

    // Warm 100% hit with SCRIPTC_EMIT_VERIFY=1
    const warm1 = emitLlvmModuleParts(mod1, {
      sourceOrigins: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "e2e-v1",
    })
      .map(textOfPart)
      .join("");
    expect(warm1).toBe(uncached1);

    // Persistent analysis caches and stackless coroutine cache were populated.
    expect(readdirSync(cacheDir)).toContain("call-lifetimes-v1.bin");
    expect(readdirSync(cacheDir)).toContain("string-lending-v1.bin");
    expect(readdirSync(cacheDir)).toContain("may-throw-v4.bin");
    expect(readdirSync(cacheDir)).toContain("emit-local-facts-v6.bin");
    expect(readdirSync(cacheDir)).toContain("int32-ranges-v3.bin");
    expect(readdirSync(join(cacheDir, "stackless")).length).toBeGreaterThan(0);

    // Edit one function in async-work.ts and verify partial hit + byte-identical output
    writeFileSync(
      join(dir, "async-work.ts"),
      [
        'import { Counter, wrapItem } from "./models.js";',
        "export async function runAsync(n: number): Promise<string> {",
        "  const c = new Counter('async');",
        "  const v = await Promise.resolve(c.inc(n));",
        "  const item = wrapItem(v, c.summary());",
        "  return `${item.id}=${item.payload}`;",
        "}",
        "export function formatSync(x: number, tag: string): string {",
        "  return `sync:${x * 7}:${tag.length}`;",
        "}",
        "",
      ].join("\n"),
    );
    const mod2 = await compileToModule();
    const uncached2 = emitLlvmModuleParts(mod2, { sourceOrigins: true }).map(textOfPart).join("");
    const warm2 = emitLlvmModuleParts(mod2, {
      sourceOrigins: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "e2e-v1",
    })
      .map(textOfPart)
      .join("");
    expect(warm2).toBe(uncached2);
    expect(warm2).not.toBe(uncached1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

test("fragmented length-1 runs group into super-runs and replay bit-for-bit identical IR", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-emit-cache-super-"));
  const cacheDir = join(dir, "emit-units-v2");
  try {
    const makeFragmented = (editIndex: number): IrModule => {
      const files = ["/virtual/f0.ts", "/virtual/f1.ts", "/virtual/f2.ts"];
      const fns: IrFunction[] = [];
      for (let i = 0; i < 10; i++) {
        const file = files[i % files.length]!;
        const loc = { file, start: i * 10, end: i * 10 + 5 };
        fns.push({
          name: `%frag.fn${i}`,
          params: [{ localId: "x", name: "x", type: F64 }],
          returnType: F64,
          locals: [{ id: "x", name: "x", type: F64, mutable: false }],
          body: [
            {
              kind: "return",
              value: {
                kind: "bin",
                op: "+",
                left: { kind: "varRef", localId: "x", type: F64, loc },
                right: { kind: "numLit", value: i === editIndex ? 999 : i + 1, type: F64, loc },
                type: F64,
                loc,
              },
              loc,
            },
          ],
          loc,
        });
      }
      const mainLoc = { file: "/virtual/main.ts", start: 0, end: 5 };
      fns.push({
        name: "%main",
        params: [],
        returnType: VOID,
        locals: [],
        body: [
          {
            kind: "exprStmt",
            expr: {
              kind: "call",
              callee: "%frag.fn0",
              args: [{ kind: "numLit", value: 1, type: F64, loc: mainLoc }],
              type: F64,
              loc: mainLoc,
            },
            loc: mainLoc,
          },
        ],
        loc: mainLoc,
      });
      return {
        irVersion: 17,
        sourceFile: "/virtual/main.ts",
        entry: "%main",
        functions: fns,
      };
    };

    const base = makeFragmented(-1);
    const uncachedBase = emitPlain(base);
    expect(emitCached(base, cacheDir)).toBe(uncachedBase);

    // Super-run file was persisted for the 11 consecutive length-1 runs.
    expect(readdirSync(join(cacheDir, "super-runs")).length).toBe(1);

    // Warm build hits the super-run in 1 merge with 0 fnHits and 0 misses.
    process.env["SCRIPTC_EMIT_VERIFY"] = "1";
    let warmStats: EmitCacheStats | undefined;
    const warmEmitter = new LlEmitter(base, {
      noBodyFold: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "test-compiler-v1",
    });
    emitFunctionsWithCache(warmEmitter, 2000, (s) => {
      warmStats = s;
    });
    expect(warmStats!.misses).toBe(0);
    expect(warmStats!.fnHits).toBe(0);
    expect(warmStats!.runHits).toBe(base.functions.length);
    expect(emitCached(base, cacheDir)).toBe(uncachedBase);

    // Editing 1 function in the middle invalidates the super-run, reuses all
    // 10 unchanged functions via per-file TOC fnHits, emits only 1 miss, and
    // persists a new super-run matching uncached bit-for-bit.
    const edited = makeFragmented(5);
    const uncachedEdited = emitPlain(edited);
    let editStats: EmitCacheStats | undefined;
    const editEmitter = new LlEmitter(edited, {
      noBodyFold: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "test-compiler-v1",
    });
    emitFunctionsWithCache(editEmitter, 2000, (s) => {
      editStats = s;
    });
    expect(editStats!.misses).toBe(1);
    expect(editStats!.fnHits).toBe(base.functions.length - 1);
    expect(editStats!.runHits).toBe(0);
    expect(emitCached(edited, cacheDir)).toBe(uncachedEdited);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("composeRunEntry preserves publish.walker definitions across cached runs and super-runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-emit-cache-pub-"));
  const cacheDir = join(dir, "emit-units-v3");
  try {
    process.env["SCRIPTC_EMIT_VERIFY"] = "1";
    const pubLoc = { file: "/virtual/pub.ts", start: 0, end: 5 };
    const otherLoc = { file: "/virtual/other.ts", start: 0, end: 5 };
    const nodeTy = { kind: "object" as const, className: "PubNode" };
    const makePubMod = (bumpVal: number): IrModule => ({
      irVersion: 17,
      sourceFile: "/virtual/pub.ts",
      entry: "%pub.main",
      functions: [
        {
          name: "%pub.helper",
          params: [{ localId: "root", name: "root", type: nodeTy }],
          returnType: VOID,
          locals: [{ id: "root", name: "root", type: nodeTy, mutable: false }],
          body: [
            {
              kind: "exprStmt",
              expr: {
                kind: "intrinsic",
                name: "threads.publish",
                args: [{ kind: "varRef", localId: "root", type: nodeTy, loc: pubLoc }],
                type: nodeTy,
                loc: pubLoc,
              },
              loc: pubLoc,
            },
          ],
          loc: pubLoc,
        },
        {
          name: "%other.bump",
          params: [{ localId: "x", name: "x", type: F64 }],
          returnType: F64,
          locals: [{ id: "x", name: "x", type: F64, mutable: false }],
          body: [
            {
              kind: "return",
              value: {
                kind: "bin",
                op: "+",
                left: { kind: "varRef", localId: "x", type: F64, loc: otherLoc },
                right: { kind: "numLit", value: bumpVal, type: F64, loc: otherLoc },
                type: F64,
                loc: otherLoc,
              },
              loc: otherLoc,
            },
          ],
          loc: otherLoc,
        },
        {
          name: "%pub.main",
          params: [{ localId: "root", name: "root", type: nodeTy }],
          returnType: F64,
          locals: [{ id: "root", name: "root", type: nodeTy, mutable: false }],
          body: [
            {
              kind: "exprStmt",
              expr: {
                kind: "call",
                callee: "%pub.helper",
                args: [{ kind: "varRef", localId: "root", type: nodeTy, loc: pubLoc }],
                type: VOID,
                loc: pubLoc,
              },
              loc: pubLoc,
            },
            {
              kind: "return",
              value: {
                kind: "call",
                callee: "%other.bump",
                args: [{ kind: "numLit", value: 1, type: F64, loc: pubLoc }],
                type: F64,
                loc: pubLoc,
              },
              loc: pubLoc,
            },
          ],
          loc: pubLoc,
        },
      ],
      classes: [
        {
          name: "PubNode",
          fields: [
            { name: "name", type: STRING },
            { name: "weight", type: F64 },
          ],
          methods: [],
          loc: pubLoc,
        },
      ],
    });

    const mod1 = makePubMod(1);
    const uncached1 = emitPlain(mod1);
    expect(uncached1).toContain("define internal void @sc_pub_");
    expect(emitCached(mod1, cacheDir)).toBe(uncached1);

    // Edit %other.bump so %pub.helper hits single-fn cache and gets re-composed
    // into a new run/super-run via composeRunEntry().
    const mod2 = makePubMod(2);
    const uncached2 = emitPlain(mod2);
    const edited2 = emitCached(mod2, cacheDir);
    expect(edited2).toBe(uncached2);
    expect(edited2).toContain("define internal void @sc_pub_");

    // Warm hit of the newly composed run/super-run must STILL define @sc_pub_*.
    const warm2 = emitCached(mod2, cacheDir);
    expect(warm2).toBe(uncached2);
    expect(warm2).toContain("define internal void @sc_pub_");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("renameChunk skips scanning when debugIds are all identity and rewrites only changed entries", () => {
  const sample = "define void @f() !dbg !10 {\n  %x = add i32 1, 2, !dbg !11\n  ret void\n}\n";
  const allIdentity = renameChunk(
    new Map([["sc_lit_0", "sc_lit_0"]]),
    new Map([[1, 1]]),
    new Map([
      ["!10", "!10"],
      ["!11", "!11"],
    ]),
  );
  expect(allIdentity(sample)).toBe(sample);

  const mixed = renameChunk(
    new Map(),
    new Map(),
    new Map([
      ["!10", "!10"],
      ["!11", "!42"],
    ]),
  );
  expect(mixed(sample)).toBe(
    "define void @f() !dbg !10 {\n  %x = add i32 1, 2, !dbg !42\n  ret void\n}\n",
  );
});

test("analyzeBorrowedReturns preserves lazy ReferenceWrites and clearBackendWeakMaps/seedFunctionDigest work", () => {
  const mod = makeMultiFileModule();
  const emitter = new LlEmitter(mod, {});
  expect(emitter.referenceWritesEnabled).toBe(true);
  // Private field check via Reflect confirms ReferenceWrites stayed unmaterialized.
  expect(Reflect.get(emitter, "referenceWritesValue")).toBeUndefined();
  // Calling dispose() clears transient references cleanly.
  emitter.dispose();
  expect(emitter.journal).toBeNull();
  expect(emitter.publishWalkersCache).toBeNull();
  expect(emitter.fnByName.size).toBe(0);

  // seedFunctionDigest pre-seeds functionDigestCached and clearBackendWeakMaps resets it.
  const fn0 = mod.functions[0]!;
  seedFunctionDigest(fn0, "seeded-test-digest");
  expect(functionDigestCached(fn0)).toBe("seeded-test-digest");
  clearBackendWeakMaps();
  expect(functionDigestCached(fn0)).not.toBe("seeded-test-digest");
});

test("emit-local-facts-v2 persists staticRefs/stackCheck/loopShape/ctorUse/rewriteMask and emits timing detail", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-local-facts-v2-"));
  const prevTiming = process.env["SCRIPTC_TIMING"];
  const logged: string[] = [];
  const origError = console.error;
  try {
    const mod = makeMultiFileModule();
    process.env["SCRIPTC_EMIT_VERIFY"] = "1";
    process.env["SCRIPTC_TIMING"] = "1";
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };

    const uncached = emitLlvmModuleParts(mod, { noBodyFold: true }).join("");
    const cold = emitLlvmModuleParts(mod, {
      noBodyFold: true,
      emitCacheDir: dir,
      emitCacheCompilerDigest: "v2-test",
    }).join("");
    expect(cold).toBe(uncached);

    // Reload emit-local-facts-v3.bin from disk and verify v3 sections were persisted.
    const reloaded = new EmitLocalFactsCache(dir);
    const fnDigest = functionDigestCached(mod.functions[0]!);
    expect(reloaded.getStaticRefs(fnDigest)).not.toBeNull();
    expect(reloaded.getLoopShape(fnDigest)).not.toBeNull();
    expect(reloaded.getRewriteMask(fnDigest)).not.toBeNull();
    expect(reloaded.getInt32Census(fnDigest)).not.toBeNull();

    // Warm run with SCRIPTC_EMIT_VERIFY=1 cross-checks all cached v3 local facts + v6 mega-runs.
    const warm = emitLlvmModuleParts(mod, {
      noBodyFold: true,
      emitCacheDir: dir,
      emitCacheCompilerDigest: "v2-test",
    }).join("");
    expect(warm).toBe(uncached);

    expect(logged.some((line) => line.startsWith("scriptc emit-rewrites-detail "))).toBe(true);
    expect(logged.some((line) => line.startsWith("scriptc emit-analyses-detail "))).toBe(true);
    expect(logged.some((line) => line.startsWith("scriptc emit-int32-detail "))).toBe(true);
  } finally {
    console.error = origError;
    if (prevTiming === undefined) delete process.env["SCRIPTC_TIMING"];
    else process.env["SCRIPTC_TIMING"] = prevTiming;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("large single-file runs sub-chunk at 64 functions, use zero-split mega-runs, and honor sourceDigests", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-subchunk-64-"));
  const cacheDir = join(dir, "cache");
  try {
    process.env["SCRIPTC_EMIT_VERIFY"] = "1";
    process.env["SCRIPTC_INT32_VERIFY"] = "1";
    const bigFile = "/virtual/giant.ts";
    const makeBigMod = (editIdx: number): IrModule => {
      const fns: IrFunction[] = [];
      for (let i = 0; i < 130; i++) {
        const l = { file: bigFile, start: i * 10, end: i * 10 + 5 };
        fns.push({
          name: `%g.f${i}`,
          params: [{ localId: "x", name: "x", type: F64 }],
          returnType: F64,
          locals: [{ id: "x", name: "x", type: F64, mutable: false }],
          body: [
            {
              kind: "return",
              value: {
                kind: "bin",
                op: "+",
                left: { kind: "varRef", localId: "x", type: F64, loc: l },
                right: { kind: "numLit", value: i === editIdx ? 999 : i, type: F64, loc: l },
                type: F64,
                loc: l,
              },
              loc: l,
            },
          ],
          loc: l,
        });
      }
      const mainLoc = { file: "/virtual/main.ts", start: 0, end: 5 };
      fns.push({
        name: "%main",
        params: [],
        returnType: VOID,
        locals: [],
        body: [
          {
            kind: "exprStmt",
            expr: {
              kind: "call",
              callee: "%g.f0",
              args: [{ kind: "numLit", value: 1, type: F64, loc: mainLoc }],
              type: F64,
              loc: mainLoc,
            },
            loc: mainLoc,
          },
        ],
        loc: mainLoc,
      });
      return {
        irVersion: 17,
        sourceFile: "/virtual/main.ts",
        entry: "%main",
        functions: fns,
      };
    };

    const base = makeBigMod(-1);
    const sourceDigests = new Map<string, string>([
      [bigFile, "precomputed-giant-digest"],
      ["/virtual/main.ts", "precomputed-main-digest"],
    ]);
    const uncachedBase = emitPlain(base);
    const coldBase = emitLlvmModuleParts(base, {
      noBodyFold: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "subchunk-v1",
      sourceDigests,
    }).join("");
    expect(coldBase).toBe(uncachedBase);

    // Warm build hits 100% via zero-split mega-run.
    const warmEmitter = new LlEmitter(base, {
      noBodyFold: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "subchunk-v1",
      sourceDigests,
    });
    let warmStats: EmitCacheStats | undefined;
    emitFunctionsWithCache(warmEmitter, 2000, (s) => {
      warmStats = s;
    });
    expect(warmStats!.misses).toBe(0);
    expect(warmStats!.runHits).toBe(base.functions.length);
    expect(warmEmitter.joinedSpanEnd).not.toBeNull();
    expect(warmEmitter.joinedSpanOwner).not.toBeNull();

    // Edit 1 function in the first 64-fn chunk: the other two chunks (64 + 2 = 66 fns)
    // still hit as combined runs instead of busting all 129 untouched functions to fnHits!
    const edited = makeBigMod(5);
    const editEmitter = new LlEmitter(edited, {
      noBodyFold: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "subchunk-v1",
      sourceDigests,
    });
    let editStats: EmitCacheStats | undefined;
    emitFunctionsWithCache(editEmitter, 2000, (s) => {
      editStats = s;
    });
    expect(editStats!.misses).toBe(1);
    expect(editStats!.fnHits).toBe(64); // 63 siblings in chunk 0 + %main (len-1 run)
    expect(editStats!.runHits).toBe(66); // chunk 1 (64) + chunk 2 (2) hit as combined runs!

    const warmEdited = emitLlvmModuleParts(edited, {
      noBodyFold: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "subchunk-v1",
      sourceDigests,
    }).join("");
    expect(warmEdited).toBe(emitPlain(edited));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("emitLlvmModuleTextParts preserves zero-decode Uint8Array parts and matches emitLlvmModuleParts", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-text-parts-"));
  try {
    const cacheDir = join(dir, "cache");
    const file = "/virtual/same-file-mega.ts";
    const loc = { file, start: 0, end: 10 };
    const fns: IrFunction[] = [];
    // 70 same-file functions produce a 64+6 single-span mega-run (`spanCounts = [70]`).
    for (let i = 0; i < 70; i++) {
      fns.push({
        name: `%m.f${i}`,
        params: [{ localId: "x", name: "x", type: F64 }],
        returnType: F64,
        locals: [{ id: "x", name: "x", type: F64, mutable: false }],
        body: [
          {
            kind: "return",
            value: {
              kind: "bin",
              op: "+",
              left: { kind: "varRef", localId: "x", type: F64, loc },
              right: { kind: "numLit", value: i, type: F64, loc },
              type: F64,
              loc,
            },
            loc,
          },
        ],
        loc,
      });
    }
    const entryLoc = { file: "/virtual/entry.ts", start: 0, end: 10 };
    fns.push(
      {
        name: "%entry.helper",
        params: [{ localId: "y", name: "y", type: F64 }],
        returnType: F64,
        locals: [{ id: "y", name: "y", type: F64, mutable: false }],
        body: [
          {
            kind: "return",
            value: {
              kind: "call",
              callee: "%m.f0",
              args: [{ kind: "varRef", localId: "y", type: F64, loc: entryLoc }],
              type: F64,
              loc: entryLoc,
            },
            loc: entryLoc,
          },
        ],
        loc: entryLoc,
      },
      {
        name: "%main",
        params: [],
        returnType: VOID,
        locals: [],
        body: [
          {
            kind: "exprStmt",
            expr: {
              kind: "call",
              callee: "%entry.helper",
              args: [{ kind: "numLit", value: 1, type: F64, loc: entryLoc }],
              type: F64,
              loc: entryLoc,
            },
            loc: entryLoc,
          },
        ],
        loc: entryLoc,
      },
    );
    const mod: IrModule = {
      irVersion: 17,
      sourceFile: "/virtual/entry.ts",
      entry: "%main",
      functions: fns,
    };
    const uncached = emitLlvmModuleParts(mod, { noBodyFold: true }).join("");
    const coldParts = emitLlvmModuleParts(mod, {
      noBodyFold: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "text-parts-v1",
    });
    expect(coldParts.join("")).toBe(uncached);
    const warmTextParts = emitLlvmModuleTextParts(mod, {
      noBodyFold: true,
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "text-parts-v1",
    });
    expect(warmTextParts.some((p) => p instanceof Uint8Array)).toBe(true);
    expect(warmTextParts.map(textOfPart).join("")).toBe(uncached);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resident EmitLocalFactsCache shares in-memory map across opens and survives clearBackendWeakMaps", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-resident-local-facts-"));
  try {
    const c1 = new EmitLocalFactsCache(dir);
    c1.setRewriteMaskBit("digest-a", 16384, false);
    c1.setRetargetedElements("digest-a", []);
    // Second open adopts the exact same resident map BEFORE flush().
    const c2 = new EmitLocalFactsCache(dir);
    expect(c2.getRewriteMask("digest-a")).toEqual({ known: 16384, changed: 0 });
    expect(c2.getRetargetedElements("digest-a")).toEqual([]);
    c2.flush();
    expect(readdirSync(dir)).toContain("emit-local-facts-v6.bin");

    // clearBackendWeakMaps() MUST NOT wipe resident POD local facts.
    clearBackendWeakMaps();
    const c3 = new EmitLocalFactsCache(dir);
    expect(c3.getRewriteMask("digest-a")).toEqual({ known: 16384, changed: 0 });

    // Disk reload after clearing resident map restores v5 entries intact.
    clearResidentEmitLocalFacts(dir);
    const c4 = new EmitLocalFactsCache(dir);
    expect(c4.getRewriteMask("digest-a")).toEqual({ known: 16384, changed: 0 });
    expect(c4.getRetargetedElements("digest-a")).toEqual([]);
  } finally {
    clearResidentEmitLocalFacts(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Int32RangeTransferCache v3 caches proven-facts functions and invalidates when proven facts change", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-int32-proven-cache-"));
  const prevVerify = process.env["SCRIPTC_INT32_VERIFY"];
  try {
    process.env["SCRIPTC_INT32_VERIFY"] = "1";
    const loc = { file: "/virtual/proven.ts", start: 0, end: 10 };
    const xRef = { kind: "varRef" as const, localId: "x", type: F64, loc };
    const fn: IrFunction = {
      name: "%m0.provenAdd",
      params: [{ localId: "x", name: "x", type: F64 }],
      returnType: F64,
      locals: [{ id: "x", name: "x", type: F64, mutable: false }],
      body: [
        {
          kind: "return",
          value: {
            kind: "bin",
            op: "+",
            left: xRef,
            right: { kind: "numLit", value: 1, type: F64, loc },
            type: F64,
            loc,
          },
          loc,
        },
      ],
      loc,
    };
    const mod: IrModule = {
      irVersion: 17,
      sourceFile: "/virtual/proven.ts",
      entry: "%m0.provenAdd",
      functions: [fn],
    };

    const cache1 = new Int32RangeTransferCache(dir);
    // 1. Proven range x in [0, 100]: return is provably int32!
    const slotsProven = analyzeInt32Slots(mod, {
      rangeCache: cache1,
      provenBytesGets: (f) =>
        f === fn ? { exprRanges: new Map([[xRef, { min: 0, max: 100 }]]) } : {},
    });
    cache1.flush();
    expect(slotsProven.hasReturn("%m0.provenAdd")).toBe(true);
    expect(readdirSync(dir)).toContain("int32-ranges-v3.bin");

    // 2. Warm resident hit with identical proven range (verified by SCRIPTC_INT32_VERIFY=1).
    const cache2 = new Int32RangeTransferCache(dir);
    const slotsWarm = analyzeInt32Slots(mod, {
      rangeCache: cache2,
      provenBytesGets: (f) =>
        f === fn ? { exprRanges: new Map([[xRef, { min: 0, max: 100 }]]) } : {},
    });
    expect(slotsWarm.hasReturn("%m0.provenAdd")).toBe(true);

    // 3. Change proven range to exceed int32 ([0, 1e12]): MUST miss and drop return!
    const slotsWide = analyzeInt32Slots(mod, {
      rangeCache: cache2,
      provenBytesGets: (f) =>
        f === fn ? { exprRanges: new Map([[xRef, { min: 0, max: 1e12 }]]) } : {},
    });
    expect(slotsWide.hasReturn("%m0.provenAdd")).toBe(false);
  } finally {
    if (prevVerify === undefined) delete process.env["SCRIPTC_INT32_VERIFY"];
    else process.env["SCRIPTC_INT32_VERIFY"] = prevVerify;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ReferenceWrites emit-local-facts replay preserves per-function l: local write conflict (no UAF on const cur = pending; pending = [])", async () => {
  // Exercise production non-verify replayFact path even when suite runs with SCRIPTC_EMIT_VERIFY=1.
  delete process.env["SCRIPTC_EMIT_VERIFY"];
  const dir = mkdtempSync(join(tmpdir(), "scriptc-rw-local-uaf-"));
  const cacheDir = join(dir, "emit-units-v1");
  try {
    const entry = join(dir, "repro.ts");
    const irPath = join(dir, "repro.ir.json");
    writeFileSync(
      entry,
      `
function useArr(a: readonly string[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]!.length;
  return s;
}
function run(tokens: string[]): number {
  let idx = 0;
  let total = 0;
  let pending: string[] = [];
  while (idx < tokens.length) {
    const t = tokens[idx]!;
    if (t === "doc") {
      pending.push(t);
      idx += 1;
      continue;
    }
    if (t === ";") {
      pending = [];
      idx += 1;
      continue;
    }
    const cur = pending;
    pending = [];
    if (t === "skip") {
      idx += 1;
      continue;
    }
    total += useArr(cur);
    idx += 1;
  }
  return total;
}
console.log(run(["doc", "x", "doc", ";", "x"]));
`,
    );
    const res = await compile(entry, { outputKind: "ir", outDir: dir, outPath: irPath });
    if (!res.ok) throw new Error(JSON.stringify(res.diagnostics));
    const mod = deserializeModule(readFileSync(irPath, "utf8"));

    // 0. Uncached baseline (no emit-local-facts)
    const uncachedLl = emitLlvmModule(mod);
    // 1. Cold cached emission (populates emit-local-facts cache + replays fact)
    const coldLl = emitLlvmModule(mod, {
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "rw-local-test-v1",
    });
    // 2. Warm cached emission with a DIFFERENT emitCacheCompilerDigest so the function
    //    body re-emits from scratch while emit-local-facts hits its cached ReferenceWrites
    //    local facts.
    const warmLl = emitLlvmModule(mod, {
      emitCacheDir: cacheDir,
      emitCacheCompilerDigest: "rw-local-test-v2",
    });

    const extractRun = (ll: string): string => {
      const start = ll.indexOf("define internal double @sc_bf_run(");
      const end = ll.indexOf("\n}\n", start);
      return start >= 0 && end >= 0 ? ll.slice(start, end + 3) : "";
    };
    const uncachedRun = extractRun(uncachedLl);
    const coldRun = extractRun(coldLl);
    const warmRun = extractRun(warmLl);
    expect(uncachedRun.length).toBeGreaterThan(0);
    expect(coldRun).toBe(uncachedRun);
    expect(warmRun).toBe(uncachedRun);
    // `const cur = pending` MUST retain `pending` before `pending = []` releases it!
    expect(warmRun).toContain("call ptr @scr_arr_retain_v(");
    const retainBeforeRelease =
      /@scr_arr_retain_v\(ptr %t\d+\)\n\s+store ptr %t\d+, ptr %sc_l_cur_0\n\s+%t\d+ = call ptr @scr_arr_new_small\(i32 2\)\n\s+%t\d+ = load ptr, ptr %sc_l_pending_0\n\s+call void @scr_arr_release\(ptr %t\d+\)/;
    expect(warmRun).toMatch(retainBeforeRelease);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("incremental emit-cache invalidates live class/record ops when class prototype helpers, tracksOwnFields, or record declaredOrder change", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-emit-cache-cops-"));
  const cacheDir = join(dir, "emit-units-v4");
  try {
    delete process.env["SCRIPTC_EMIT_VERIFY"];
    const locA = { file: "/virtual/a.ts", start: 0, end: 10 };
    const locB = { file: "/virtual/b.ts", start: 0, end: 10 };
    const widgetTy: IrType = { kind: "object", className: "Widget" };
    const recTy: IrType = { kind: "record", shapeId: "r0" };

    const makeMod = (opts: {
      prototypeDataHelper?: string;
      instancePrototypeHelper?: string;
      tracksOwnFields?: boolean;
      withDynProperties?: boolean;
      declaredOrder?: string[];
      bump?: number;
    }): IrModule => {
      const protoFns: IrFunction[] = [];
      if (opts.prototypeDataHelper !== undefined) {
        protoFns.push({
          name: opts.prototypeDataHelper,
          params: [],
          returnType: DYN,
          locals: [],
          body: [
            {
              kind: "return",
              value: { kind: "dynObjLit", fields: [], type: DYN, loc: locB },
              loc: locB,
            },
          ],
          loc: locB,
        });
      }
      if (opts.instancePrototypeHelper !== undefined) {
        protoFns.push({
          name: opts.instancePrototypeHelper,
          params: [{ localId: "self", name: "self", type: widgetTy }],
          returnType: DYN,
          locals: [{ id: "self", name: "self", type: widgetTy, mutable: false }],
          body: [
            {
              kind: "return",
              value: { kind: "dynObjLit", fields: [], type: DYN, loc: locB },
              loc: locB,
            },
          ],
          loc: locB,
        });
      }
      const cls: IrClassDef = {
        name: "Widget",
        fields: [
          { name: "x", type: F64 },
          ...(opts.withDynProperties ? [{ name: "%dynProperties", type: DYN }] : []),
        ],
        methods: [],
        prototypeNames: ["ping"],
        ...(opts.prototypeDataHelper !== undefined
          ? { prototypeDataHelper: opts.prototypeDataHelper }
          : {}),
        ...(opts.instancePrototypeHelper !== undefined
          ? { instancePrototypeHelper: opts.instancePrototypeHelper }
          : {}),
        ...(opts.tracksOwnFields !== undefined ? { tracksOwnFields: opts.tracksOwnFields } : {}),
        loc: locA,
      };
      const shape: IrRecordShape = {
        id: "r0",
        fields: [
          { name: "k", type: STRING },
          { name: "v", type: STRING },
        ],
        ...(opts.declaredOrder !== undefined ? { declaredOrder: opts.declaredOrder } : {}),
      };
      const boxWidget: IrFunction = {
        name: "%a.boxWidget",
        params: [{ localId: "w", name: "w", type: widgetTy }],
        returnType: DYN,
        locals: [{ id: "w", name: "w", type: widgetTy, mutable: false }],
        body: [
          {
            kind: "return",
            value: {
              kind: "dynFrom",
              value: { kind: "varRef", localId: "w", type: widgetTy, loc: locA },
              liveRef: true,
              type: DYN,
              loc: locA,
            },
            loc: locA,
          },
        ],
        loc: locA,
      };
      const boxRec: IrFunction = {
        name: "%a.boxRec",
        params: [{ localId: "r", name: "r", type: recTy }],
        returnType: DYN,
        locals: [{ id: "r", name: "r", type: recTy, mutable: false }],
        body: [
          {
            kind: "return",
            value: {
              kind: "dynFrom",
              value: { kind: "varRef", localId: "r", type: recTy, loc: locA },
              liveRef: true,
              type: DYN,
              loc: locA,
            },
            loc: locA,
          },
        ],
        loc: locA,
      };
      const peer: IrFunction = {
        name: "%b.peer",
        params: [],
        returnType: F64,
        locals: [],
        body: [
          {
            kind: "return",
            value: { kind: "numLit", value: opts.bump ?? 1, type: F64, loc: locB },
            loc: locB,
          },
        ],
        loc: locB,
      };
      const mainFn: IrFunction = {
        name: "%main",
        params: [],
        returnType: VOID,
        locals: [],
        body: [
          {
            kind: "exprStmt",
            expr: { kind: "call", callee: "%b.peer", args: [], type: F64, loc: locB },
            loc: locB,
          },
        ],
        loc: locB,
      };
      return {
        irVersion: 17,
        sourceFile: locB.file,
        entry: "%main",
        classes: [cls],
        records: [shape],
        functions: [boxWidget, boxRec, ...protoFns, peer, mainFn],
      };
    };

    const assertEveryBoundOpsDefined = (llvm: string): void => {
      for (const m of llvm.matchAll(
        /call void @scr_dyn_typed_ref_bind_(?:class|bag_class|record|array)\([^,]+,\s*ptr (@\S+)\)/g,
      )) {
        const sym = m[1]!;
        expect(llvm, `bound ops symbol ${sym} must be defined`).toMatch(
          new RegExp(`^${sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} = `, "m"),
        );
      }
    };

    // 1. Cold + warm build with liveClassOpsEligible(Widget) === true and declaredOrder ["k", "v"].
    const mod1 = makeMod({ declaredOrder: ["k", "v"] });
    const uncached1 = emitPlain(mod1);
    expect(uncached1).toMatch(/call void @scr_dyn_typed_ref_bind_class\(/);
    expect(uncached1).toMatch(/call void @scr_dyn_typed_ref_bind_record\(/);
    const cold1 = emitCached(mod1, cacheDir);
    expect(cold1).toBe(uncached1);
    assertEveryBoundOpsDefined(cold1);
    // Warm resident super-run hit.
    expect(emitCached(mod1, cacheDir)).toBe(uncached1);

    // 2. Incremental edit attaches prototypeDataHelper to Widget (turning liveClassOpsEligible false)
    //    and reorders declaredOrder on r0, without editing %a.boxWidget or %a.boxRec!
    const mod2 = makeMod({
      prototypeDataHelper: "%proto.Widget",
      declaredOrder: ["v", "k"],
      bump: 2,
    });
    const uncached2 = emitPlain(mod2);
    expect(uncached2).not.toMatch(/call void @scr_dyn_typed_ref_bind_class\(/);
    const cached2 = emitCached(mod2, cacheDir);
    assertEveryBoundOpsDefined(cached2);
    expect(cached2).toBe(uncached2);

    // 3. Incremental edit enables bagClassOps (tracksOwnFields + %dynProperties + instancePrototypeHelper),
    //    then disables tracksOwnFields — neither transition may leave an undefined @_bops reference.
    const mod3 = makeMod({
      instancePrototypeHelper: "%instProto.Widget",
      tracksOwnFields: true,
      withDynProperties: true,
      bump: 3,
    });
    const uncached3 = emitPlain(mod3);
    expect(uncached3).toMatch(/call void @scr_dyn_typed_ref_bind_bag_class\(/);
    const cached3 = emitCached(mod3, cacheDir);
    assertEveryBoundOpsDefined(cached3);
    expect(cached3).toBe(uncached3);

    const mod4 = makeMod({
      instancePrototypeHelper: "%instProto.Widget",
      tracksOwnFields: false,
      withDynProperties: true,
      bump: 4,
    });
    const uncached4 = emitPlain(mod4);
    expect(uncached4).not.toMatch(/call void @scr_dyn_typed_ref_bind_bag_class\(/);
    const cached4 = emitCached(mod4, cacheDir);
    assertEveryBoundOpsDefined(cached4);
    expect(cached4).toBe(uncached4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-chunk composed run and mega-run replay preserves @sc_ldr_*_materialize_cops across union + direct class adapters", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-emit-cache-cops-compose-"));
  const cacheDir = join(dir, "emit-units-v4");
  try {
    process.env["SCRIPTC_EMIT_VERIFY"] = "1";
    const locA = { file: "/virtual/hier.ts", start: 0, end: 10 };
    const locB = { file: "/virtual/driver.ts", start: 0, end: 10 };
    const baseTy: IrType = { kind: "object", className: "Base" };
    const subTy: IrType = { kind: "object", className: "Derived" };
    const unionTy: IrType = { kind: "union", unionId: "u0" };

    const makeMod = (bump: number): IrModule => ({
      irVersion: 17,
      sourceFile: locB.file,
      entry: "%main",
      classes: [
        { name: "Base", fields: [{ name: "a", type: STRING }], prototypeNames: ["m"], loc: locA },
        {
          name: "Derived",
          base: "Base",
          fields: [
            { name: "a", type: STRING },
            { name: "b", type: F64 },
          ],
          prototypeNames: ["n"],
          loc: locA,
        },
      ],
      unions: [{ id: "u0", arms: [baseTy, STRING] }],
      functions: [
        // Function 1 invokes liveDynUnionRefAdapter (allocates Base + Derived while open.length > 0).
        {
          name: "%hier.boxUnion",
          params: [{ localId: "u", name: "u", type: unionTy }],
          returnType: DYN,
          locals: [{ id: "u", name: "u", type: unionTy, mutable: false }],
          body: [
            {
              kind: "return",
              value: {
                kind: "dynFrom",
                value: { kind: "varRef", localId: "u", type: unionTy, loc: locA },
                liveRef: true,
                type: DYN,
                loc: locA,
              },
              loc: locA,
            },
          ],
          loc: locA,
        },
        // Function 2 directly calls liveDynRefAdapter(Derived) and emits scr_dyn_typed_ref_bind_class.
        {
          name: "%hier.boxDerived",
          params: [{ localId: "d", name: "d", type: subTy }],
          returnType: DYN,
          locals: [{ id: "d", name: "d", type: subTy, mutable: false }],
          body: [
            {
              kind: "return",
              value: {
                kind: "dynFrom",
                value: { kind: "varRef", localId: "d", type: subTy, loc: locA },
                liveRef: true,
                type: DYN,
                loc: locA,
              },
              loc: locA,
            },
          ],
          loc: locA,
        },
        // Function 3 in same file gets edited to force single-fn cache hits + composeRunEntry + composeMegaRunEntry.
        {
          name: "%hier.bump",
          params: [],
          returnType: F64,
          locals: [],
          body: [
            {
              kind: "return",
              value: { kind: "numLit", value: bump, type: F64, loc: locA },
              loc: locA,
            },
          ],
          loc: locA,
        },
        {
          name: "%main",
          params: [],
          returnType: VOID,
          locals: [],
          body: [
            {
              kind: "exprStmt",
              expr: { kind: "call", callee: "%hier.bump", args: [], type: F64, loc: locB },
              loc: locB,
            },
          ],
          loc: locB,
        },
      ],
    });

    const mod1 = makeMod(1);
    const uncached1 = emitPlain(mod1);
    expect(uncached1).toMatch(/call void @scr_dyn_typed_ref_bind_class\(/);
    expect(emitCached(mod1, cacheDir)).toBe(uncached1);

    // Edit %hier.bump: %hier.boxUnion and %hier.boxDerived hit single-fn cache and compose into a new run/mega-run.
    const mod2 = makeMod(2);
    const uncached2 = emitPlain(mod2);
    const cached2 = emitCached(mod2, cacheDir);
    expect(cached2).toBe(uncached2);
    for (const m of cached2.matchAll(
      /call void @scr_dyn_typed_ref_bind_class\([^,]+,\s*ptr (@\S+)\)/g,
    )) {
      const sym = m[1]!;
      expect(cached2).toMatch(new RegExp(`^${sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} = `, "m"));
    }

    // Warm hit of composed mega-run.
    expect(emitCached(mod2, cacheDir)).toBe(uncached2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
