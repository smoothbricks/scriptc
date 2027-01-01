import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { compile, deserializeModule } from "../src/index.js";
import { emitLlvmModule, LlEmitter } from "../src/backend/llvm/emitter.js";
import {
  countCalls,
  currentLoopEntryData,
  inlineCosts,
} from "../src/backend/llvm/loop-entry-versions.js";
import { expandedNodes, type InlineCost } from "../src/backend/llvm/inline-budget.js";
import { exprFunctionReference, moduleFunctionReferences } from "../src/ir/function-references.js";
import {
  F64,
  VOID,
  type IrExpr,
  type IrFunction,
  type IrModule,
  type IrStmt,
} from "../src/ir/ir.js";
import { IrNodeIndex } from "../src/ir/node-index.js";
import { everyStmtList } from "../src/ir/traverse.js";

test("while loops test their entry values and run integer remainders in the fast copy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-entry-versions-"));
  try {
    const entry = join(import.meta.dirname, "../../../tests/corpus/while-entry-range-versions.ts");
    const outPath = join(dir, "versions.ir.json");
    const result = await compile(entry, { outPath, outDir: dir, outputKind: "ir" });
    if (!result.ok) throw new Error(result.diagnostics.map((d) => d.message).join("\n"));
    const mod = deserializeModule(await readFile(outPath, "utf8"));
    const ll = emitLlvmModule(mod, { pointerBits: 64 });
    const body = (name: string): string =>
      ll.match(
        new RegExp(`define internal [^\\n]+ @sc_bf_${name}\\([^\\n]*\\{([\\s\\S]*?)\\n\\}`),
      )![1]!;
    for (const name of ["wrap", "ring", "_x25_Cursor_stripes"]) {
      const fn = body(name);
      const fast = fn.slice(fn.indexOf("\nentry.fast"), fn.indexOf("\nentry.slow"));
      const slow = fn.slice(fn.indexOf("\nentry.slow"));
      // The fast copy adds the dividend's integers; the ordinary copy adds
      // doubles and tests the sum before its integer remainder.
      const adds = (text: string): number => text.split("fadd double").length - 1;
      expect(fast, name).toContain("srem i64");
      expect(adds(fast), name).toBeLessThan(adds(slow));
    }
    // `complement` has no other caller: the fast copy's call keeps it inlined.
    const wrap = body("wrap");
    const fast = wrap.slice(wrap.indexOf("\nentry.fast"), wrap.indexOf("\nentry.slow"));
    expect(fast).toMatch(/call i32 @sc_f_complement\.i32\([^)]*\) alwaysinline/);
    expect(wrap.slice(wrap.indexOf("\nentry.slow"))).not.toContain("alwaysinline");
    // Debug builds keep one copy.
    const debug = emitLlvmModule(mod, {
      pointerBits: 64,
      debugSources: new Map([[entry, await readFile(entry, "utf8")]]),
    });
    expect(debug).not.toContain("entry.fast");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("for loops test the positions they advance and step them as integers in the fast copy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-entry-cursors-"));
  try {
    const entry = join(import.meta.dirname, "../../../tests/corpus/for-entry-range-cursors.ts");
    const outPath = join(dir, "cursors.ir.json");
    const result = await compile(entry, { outPath, outDir: dir, outputKind: "ir" });
    if (!result.ok) throw new Error(result.diagnostics.map((d) => d.message).join("\n"));
    const mod = deserializeModule(await readFile(outPath, "utf8"));
    const ll = emitLlvmModule(mod, { pointerBits: 64 });
    const body = (name: string): string =>
      ll.match(
        new RegExp(`define internal [^\\n]+ @sc_bf_${name}\\([^\\n]*\\{([\\s\\S]*?)\\n\\}`),
      )![1]!;
    for (const name of ["lines", "reverse", "find"]) {
      const fn = body(name);
      const fast = fn.slice(fn.indexOf("\nentry.fast"), fn.indexOf("\nentry.slow"));
      const slow = fn.slice(fn.indexOf("\nentry.slow"));
      // The fast copy steps i64 shadows of the positions; the ordinary copy
      // steps their doubles.
      expect(fast, name).toMatch(/= (add|sub) nsw i64 %t\d+, 1\n/);
      expect(fn, name).toMatch(/alloca i64 ; integer [io]\n/);
      expect(slow, name).toMatch(/= f(add|sub) double %t\d+, 0x3FF0000000000000\n/);
    }
    // The initializer writes a position, so the loop has one copy.
    expect(body("restart")).not.toContain("entry.fast");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const MAX_INLINED_NODES = 400;

function referenceCountCalls(mod: IrModule): Map<string, number> {
  const calls = new Map<string, number>();
  const referenced = new Set(moduleFunctionReferences(mod));
  for (const fn of mod.functions) {
    everyStmtList(fn.body, {
      expr: (e) => {
        if (e.kind === "call") calls.set(e.callee, (calls.get(e.callee) ?? 0) + 1);
        const name = exprFunctionReference(e);
        if (name !== undefined) referenced.add(name);
        return true;
      },
      stmt: () => true,
    });
  }
  for (const name of referenced) calls.set(name, -1);
  return calls;
}

function referenceInlineCosts(mod: IrModule): Map<string, InlineCost> {
  const costs = new Map<string, InlineCost>();
  for (const fn of mod.functions) {
    if (fn.async || fn.generator) continue;
    let nodes = 0;
    const calls = new Map<string, number>();
    const visit = (): boolean => ++nodes <= MAX_INLINED_NODES;
    everyStmtList(fn.body, {
      expr: (e) => {
        if (e.kind === "call") calls.set(e.callee, (calls.get(e.callee) ?? 0) + 1);
        return visit();
      },
      stmt: visit,
    });
    costs.set(fn.name, { nodes, calls });
  }
  return costs;
}

function assertCostsEquivalent(
  actual: ReadonlyMap<string, InlineCost>,
  expected: ReadonlyMap<string, InlineCost>,
): void {
  expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
  for (const [name, exp] of expected) {
    const act = actual.get(name)!;
    expect(act.nodes, `${name}.nodes`).toBe(exp.nodes);
    if (exp.nodes <= MAX_INLINED_NODES) {
      expect([...act.calls.entries()].sort(), `${name}.calls`).toEqual(
        [...exp.calls.entries()].sort(),
      );
    } else {
      expect(act.calls.size, `${name} oversized calls skipped`).toBe(0);
    }
    expect(expandedNodes(name, actual, MAX_INLINED_NODES), `${name}.expandedNodes`).toBe(
      expandedNodes(name, expected, MAX_INLINED_NODES),
    );
  }
}

test("countCalls and inlineCosts via IrNodeIndex match reference AST walk identically", async () => {
  const loc = { file: "synthetic.ts", start: 0, end: 1 };
  const numLit = (value: number): IrExpr => ({ kind: "numLit", value, type: F64, loc });
  const callExpr = (callee: string): IrExpr => ({
    kind: "call",
    callee,
    args: [],
    type: F64,
    loc,
  });
  const exprStmt = (expr: IrExpr): IrStmt => ({ kind: "exprStmt", expr, loc });
  const makeFn = (name: string, body: IrStmt[], extra?: Partial<IrFunction>): IrFunction => ({
    name,
    params: [],
    returnType: VOID,
    locals: [],
    body,
    loc,
    ...extra,
  });

  // Synthetic module covering every FUNCTION_REFERENCE_KINDS variant, direct
  // calls, async/generator exclusions, zero-call small functions, and an
  // oversized function (> MAX_INLINED_NODES).
  const bigBody: IrStmt[] = [];
  for (let i = 0; i < 210; i++) bigBody.push(exprStmt(callExpr("leaf")));
  const synthetic: IrModule = {
    irVersion: 17,
    sourceFile: "synthetic.ts",
    entry: "main",
    functions: [
      makeFn("main", [
        exprStmt(callExpr("single")),
        exprStmt(callExpr("multi")),
        exprStmt(callExpr("multi")),
        exprStmt({ kind: "closure", fnName: "closureRef", captures: [], type: F64, loc }),
        exprStmt({
          kind: "orDefault",
          left: numLit(1),
          right: numLit(2),
          retag: "retagRef",
          type: F64,
          loc,
        }),
        exprStmt({ kind: "orDefault", left: numLit(1), right: numLit(2), type: F64, loc }),
        exprStmt({
          kind: "viewOf",
          value: numLit(1),
          adapter: "viewOfRef",
          type: F64,
          loc,
        }),
        exprStmt({ kind: "viewOf", value: numLit(1), adapter: null, type: F64, loc }),
        exprStmt({
          kind: "viewSource",
          value: numLit(1),
          adapter: "viewSourceRef",
          type: F64,
          loc,
        }),
        exprStmt({ kind: "viewSource", value: numLit(1), adapter: null, type: F64, loc }),
        exprStmt(callExpr("oversized")),
        exprStmt(callExpr("asyncFn")),
        exprStmt(callExpr("genFn")),
      ]),
      makeFn("single", [exprStmt(callExpr("leaf"))]),
      makeFn("multi", [exprStmt(numLit(1))]),
      makeFn("leaf", [exprStmt(numLit(42))]),
      makeFn("closureRef", [exprStmt(numLit(0))]),
      makeFn("retagRef", [exprStmt(numLit(0))]),
      makeFn("viewOfRef", [exprStmt(numLit(0))]),
      makeFn("viewSourceRef", [exprStmt(numLit(0))]),
      makeFn("oversized", bigBody),
      makeFn("asyncFn", [exprStmt(callExpr("leaf"))], { async: true }),
      makeFn("genFn", [exprStmt(callExpr("leaf"))], {
        generator: { yieldT: F64, nextT: F64, resultType: F64 },
      }),
    ],
  };

  const synIndex = new IrNodeIndex(synthetic);
  expect(countCalls(synthetic, synIndex)).toEqual(referenceCountCalls(synthetic));
  expect(countCalls(synthetic)).toEqual(referenceCountCalls(synthetic));
  const synCosts = inlineCosts(synthetic, synIndex);
  assertCostsEquivalent(synCosts, referenceInlineCosts(synthetic));
  assertCostsEquivalent(inlineCosts(synthetic), referenceInlineCosts(synthetic));
  // Zero-call and oversized functions share the frozen empty calls map.
  expect(synCosts.get("leaf")!.calls).toBe(synCosts.get("multi")!.calls);
  expect(synCosts.get("oversized")!.calls).toBe(synCosts.get("leaf")!.calls);
  expect(Object.isFrozen(synCosts.get("leaf")!.calls)).toBe(true);

  // Also verify against real compiled IR from corpus tests.
  const dir = await mkdtemp(join(tmpdir(), "scriptc-entry-parity-"));
  try {
    const entry = join(import.meta.dirname, "../../../tests/corpus/while-entry-range-versions.ts");
    const outPath = join(dir, "versions.ir.json");
    const result = await compile(entry, { outPath, outDir: dir, outputKind: "ir" });
    if (!result.ok) throw new Error(result.diagnostics.map((d) => d.message).join("\n"));
    const mod = deserializeModule(await readFile(outPath, "utf8"));
    const idx = new IrNodeIndex(mod);
    expect(countCalls(mod, idx)).toEqual(referenceCountCalls(mod));
    assertCostsEquivalent(inlineCosts(mod, idx), referenceInlineCosts(mod));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("forkForWorker and forkMainThreadChunkHelper reuse prewarmed ENTRY_VERSIONS state across chunk resets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-entry-shared-"));
  try {
    const entry = join(import.meta.dirname, "../../../tests/corpus/while-entry-range-versions.ts");
    const outPath = join(dir, "versions.ir.json");
    const result = await compile(entry, { outPath, outDir: dir, outputKind: "ir" });
    if (!result.ok) throw new Error(result.diagnostics.map((d) => d.message).join("\n"));
    const mod = deserializeModule(await readFile(outPath, "utf8"));

    const parent = new LlEmitter(mod, { pointerBits: 64 });
    try {
      // Before prewarmForWorkers(), lazy single-thread emitter has not computed loopEntry yet.
      expect(parent.loopEntryData).toBeNull();
      expect(currentLoopEntryData(parent)).toBeNull();

      const shared = parent.prewarmForWorkers();
      expect(parent.loopEntryData).toBe(shared.loopEntry);
      expect(shared.loopEntry.calls).toEqual(referenceCountCalls(mod));
      assertCostsEquivalent(shared.loopEntry.costs, referenceInlineCosts(mod));
      for (const fn of mod.functions) {
        expect(shared.loopEntry.syncFnNames.has(fn.name)).toBe(!fn.async && !fn.generator);
      }

      // Two workers forked from `shared` must share the exact prewarmed Maps/Set
      // without recomputing countCalls or inlineCosts.
      const worker1 = LlEmitter.forkForWorker(shared);
      const worker2 = LlEmitter.forkForWorker(shared);
      const helper = parent.forkMainThreadChunkHelper();
      try {
        for (const w of [worker1, worker2, helper]) {
          const data = currentLoopEntryData(w);
          expect(data).not.toBeNull();
          expect(data!.calls).toBe(shared.loopEntry.calls);
          expect(data!.costs).toBe(shared.loopEntry.costs);
          expect(data!.syncFnNames).toBe(shared.loopEntry.syncFnNames);

          // Simulating emit-cache per-function capture resets `moduleStates.length = 0`;
          // ENTRY_VERSIONS must still re-attach the exact same prewarmed shared data.
          w.beginChunkCapture(w.locations);
          const afterReset = currentLoopEntryData(w);
          expect(afterReset).not.toBeNull();
          expect(afterReset!.calls).toBe(shared.loopEntry.calls);
          expect(afterReset!.costs).toBe(shared.loopEntry.costs);
          expect(afterReset!.syncFnNames).toBe(shared.loopEntry.syncFnNames);
        }

        // Emitting `wrap` on a forked worker after chunk reset still inlines `complement`
        // in the fast copy using the shared prewarmed data.
        const wrapFn = mod.functions.find((fn) => fn.name === "wrap");
        expect(wrapFn).toBeDefined();
        const defText = worker1.emitFunction(wrapFn!);
        const fast = defText.slice(
          defText.indexOf("\nentry.fast"),
          defText.indexOf("\nentry.slow"),
        );
        expect(fast).toMatch(/call i32 @sc_f_complement\.i32\([^)]*\) alwaysinline/);
        const afterEmit = currentLoopEntryData(worker1);
        expect(afterEmit!.calls).toBe(shared.loopEntry.calls);
        expect(afterEmit!.costs).toBe(shared.loopEntry.costs);
        expect(afterEmit!.syncFnNames).toBe(shared.loopEntry.syncFnNames);
      } finally {
        worker1.dispose();
        worker2.dispose();
        helper.dispose();
      }
    } finally {
      parent.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
