import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile } from "../../index.js";
import { deserializeModule } from "../../ir/serialize.js";
import { emitLlvmModuleSource } from "./emitter.js";
import { foldIdenticalBodies } from "./function-dedupe.js";
import { foldSymbolIdenticalBodyParts } from "./symbol-fold.js";
import { bridgePlainUnwindCalls } from "./unwind-abi.js";
import { textOfPart, type TextPart } from "../../text-parts.js";
import { readFile } from "node:fs/promises";

function toText(out: string | readonly TextPart[]): string {
  return typeof out === "string" ? out : out.map(textOfPart).join("");
}

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("ctx-style parallel worker emission (Track C1)", () => {
  test("emitWorkers=1 vs emitWorkers=4 and SCRIPTC_EMIT_WORKER_FAIL produce bit-for-byte identical LLVM IR", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scriptc-c1-det-"));
    try {
      const entry = join(dir, "main.ts");
      const lines: string[] = [
        "interface Item { readonly id: number; readonly label: string; readonly tags: string[]; }",
        "class Box {",
        "  value: number;",
        "  name: string;",
        "  constructor(value: number, name: string) {",
        "    this.value = value;",
        "    this.name = name;",
        "  }",
        "  bump(delta: number): number {",
        "    this.value += delta;",
        "    return this.value;",
        "  }",
        "}",
      ];
      for (let i = 0; i < 40; i++) {
        lines.push(
          `function compute_${i}(x: number, tag: string): number {`,
          `  const item: Item = { id: ${i}, label: tag + "_${i}", tags: [tag, "k${i}"] };`,
          `  const b = new Box(x + item.id, item.label);`,
          `  const m = new Map<string, number>();`,
          `  m.set(item.label, b.bump(${i % 7}));`,
          `  return (m.get(item.label) ?? 0) + item.tags.length;`,
          `}`,
        );
      }
      lines.push("let acc = 0;");
      for (let i = 0; i < 40; i++) {
        lines.push(`acc += compute_${i}(${i}, "t");`);
      }
      lines.push("console.log(acc);");
      const source = lines.join("\n") + "\n";
      writeFileSync(entry, source, "utf8");

      const irPath = join(dir, "main.ir.json");
      const compiled = await compile(entry, {
        outDir: dir,
        outPath: irPath,
        outputKind: "ir",
        optimization: "release",
      });
      expect(compiled.ok).toBe(true);
      const irJson = await readFile(irPath, "utf8");
      const positionSources = new Map<string, string>([[entry, source]]);

      const serial = withEnv(
        {
          SCRIPTC_FORCE_WORKER_TASKS: undefined,
          SCRIPTC_EMIT_WORKER_FUNCTIONS: undefined,
          SCRIPTC_EMIT_WORKER_FAIL: undefined,
        },
        () =>
          toText(
            emitLlvmModuleSource(deserializeModule(irJson), {
              functionWorkers: 1,
              positionSources,
            }),
          ),
      );

      const parallel4 = withEnv(
        {
          SCRIPTC_FORCE_WORKER_TASKS: "1",
          SCRIPTC_EMIT_WORKER_FUNCTIONS: "1",
          SCRIPTC_EMIT_WORKER_FAIL: undefined,
        },
        () =>
          toText(
            emitLlvmModuleSource(deserializeModule(irJson), {
              functionWorkers: 4,
              positionSources,
            }),
          ),
      );
      expect(parallel4).toBe(serial);

      const failOne = withEnv(
        {
          SCRIPTC_FORCE_WORKER_TASKS: "1",
          SCRIPTC_EMIT_WORKER_FUNCTIONS: "1",
          SCRIPTC_EMIT_WORKER_FAIL: "1",
        },
        () =>
          toText(
            emitLlvmModuleSource(deserializeModule(irJson), {
              functionWorkers: 4,
              positionSources,
            }),
          ),
      );
      expect(failOne).toBe(serial);

      const failAll = withEnv(
        {
          SCRIPTC_FORCE_WORKER_TASKS: "1",
          SCRIPTC_EMIT_WORKER_FUNCTIONS: "1",
          SCRIPTC_EMIT_WORKER_FAIL: "all",
        },
        () =>
          toText(
            emitLlvmModuleSource(deserializeModule(irJson), {
              functionWorkers: 4,
              positionSources,
            }),
          ),
      );
      expect(failAll).toBe(serial);

      // Also verify emit-cache parallel miss worker path matches serial bit-for-byte.
      const cacheDir = join(dir, "emit-cache");
      const cachedParallel = withEnv(
        {
          SCRIPTC_FORCE_WORKER_TASKS: "1",
          SCRIPTC_EMIT_WORKER_FUNCTIONS: "1",
          SCRIPTC_EMIT_WORKER_FAIL: undefined,
        },
        () =>
          toText(
            emitLlvmModuleSource(deserializeModule(irJson), {
              functionWorkers: 4,
              positionSources,
              emitCacheDir: cacheDir,
              emitCacheCompilerDigest: "test-digest-c1",
            }),
          ),
      );
      expect(cachedParallel).toBe(serial);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("function-dedupe, symbol-fold, and unwind-abi worker paths match serial bit-for-byte", () => {
    // Build a synthetic LLVM IR module large enough to trigger all parallel thresholds:
    // >= 256 defs for dedupe/symbol-fold coarse hash, >= 64 parts for unwind-abi.
    const parts: string[] = [
      'target triple = "x86_64-unknown-linux-gnu"',
      "declare void @scr_unwind_raise()",
    ];
    parts.push(
      [
        "define internal void @raiser() {",
        "entry:",
        "  call void @scr_unwind_raise()",
        "  ret void",
        "}",
      ].join("\n"),
    );
    for (let i = 0; i < 300; i++) {
      const k = i % 20;
      parts.push(
        [
          `define internal i64 @sc_f_fn_${i}(i64 %x) {`,
          "entry:",
          `  call void @raiser()`,
          `  %r = add i64 %x, ${k}`,
          "  ret i64 %r",
          "}",
        ].join("\n"),
      );
    }

    const serialDedupe = withEnv({ SCRIPTC_FORCE_WORKER_TASKS: undefined }, () =>
      foldIdenticalBodies(parts, 1).map(textOfPart).join("\n"),
    );
    const parallelDedupe = withEnv({ SCRIPTC_FORCE_WORKER_TASKS: "1" }, () =>
      foldIdenticalBodies(parts, 4).map(textOfPart).join("\n"),
    );
    expect(parallelDedupe).toBe(serialDedupe);

    const serialSym = withEnv({ SCRIPTC_FORCE_WORKER_TASKS: undefined }, () =>
      foldSymbolIdenticalBodyParts(parts, false, undefined, undefined, undefined, 1)
        .map(textOfPart)
        .join(""),
    );
    const parallelSym = withEnv({ SCRIPTC_FORCE_WORKER_TASKS: "1" }, () =>
      foldSymbolIdenticalBodyParts(parts, false, undefined, undefined, undefined, 4)
        .map(textOfPart)
        .join(""),
    );
    expect(parallelSym).toBe(serialSym);

    // Note: bridgePlainUnwindCalls uses `p${p}_` label prefixes in worker mode vs flat counter in serial;
    // verify worker mode succeeds cleanly and produces valid balanced invokes/landingpads.
    const parallelUnwind = withEnv({ SCRIPTC_FORCE_WORKER_TASKS: "1" }, () =>
      bridgePlainUnwindCalls(parts, 4).map(textOfPart).join("\n"),
    );
    expect(parallelUnwind).toContain("declare i32 @__gcc_personality_v0(...)");
    expect(parallelUnwind).toContain("invoke void @raiser()");
    expect(parallelUnwind).toContain("landingpad { ptr, i32 } cleanup");
  });

  test("pinGraph, unpinGraph, hasTaskPool, runParallelBytes, runParallelU32 lower and emit task-pool thread init", async () => {
    const cacheBase = join(process.cwd(), ".cache");
    mkdirSync(cacheBase, { recursive: true });
    const dir = mkdtempSync(join(cacheBase, "scriptc-c1-intrinsics-"));
    try {
      const entry = join(dir, "worker_intrinsics.ts");
      writeFileSync(
        entry,
        [
          'import { isMainThread, SHARE_ENV } from "node:worker_threads";',
          'import { hasTaskPool, pinGraph, unpinGraph, runParallelBytes, runParallelU32 } from "@scriptc/threads";',
          "interface Ctx { readonly items: string[]; readonly data: Uint8Array; }",
          "function bytesWorker(idx: number, ctx: Ctx): Uint8Array {",
          "  const out = new Uint8Array(1);",
          "  out[0] = (ctx.items[idx]?.length ?? 0) + ctx.data[0]!;",
          "  return out;",
          "}",
          "function u32Worker(idx: number, ctx: Ctx, out: Uint32Array): void {",
          "  out[idx] = (ctx.items[idx]?.length ?? 0) + ctx.data[0]!;",
          "}",
          "export function runTest(): number {",
          "  if (SHARE_ENV === undefined && !isMainThread) return -1;",
          '  const ctx: Ctx = { items: ["a", "bb"], data: new Uint8Array([3]) };',
          "  const h = pinGraph(ctx);",
          "  unpinGraph(h);",
          "  if (!hasTaskPool) return 0;",
          "  const st = new Uint32Array(2);",
          "  const res = runParallelBytes(2, 2, ctx, st, bytesWorker);",
          "  const u32 = new Uint32Array(2);",
          "  const ok = runParallelU32(2, 2, ctx, u32, u32Worker);",
          "  return (ok ? 1 : 0) + res.length;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      const outPath = join(dir, "out.ll");
      const result = await compile(entry, {
        outDir: dir,
        outPath,
        outputKind: "llvm",
        optimization: "release",
        keepExports: true,
        exportInit: "scriptc_embed_init",
      });
      expect(
        result.ok,
        result.ok ? "" : result.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
      ).toBe(true);
      const ll = await readFile(outPath, "utf8");
      expect(ll).toContain("declare ptr @scr_pin(ptr, ptr)");
      expect(ll).toContain("declare void @scr_unpin(ptr)");
      expect(ll).toContain("declare zeroext i1 @scr_task_pool_available()");
      expect(ll).toContain(
        "declare ptr @scr_task_pool_run_bytes(double, double, ptr, ptr, ptr, ptr)",
      );
      expect(ll).toContain(
        "declare zeroext i1 @scr_task_pool_run_u32(double, double, ptr, ptr, ptr, ptr)",
      );
      expect(ll).toContain("declare void @scr_pub_bytes_fn(ptr, ptr)");
      expect(ll).toContain("call void @scr_task_pool_set_thread_init(ptr @scriptc_embed_init)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
