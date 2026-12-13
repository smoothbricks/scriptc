import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { compile, deserializeModule, validateModule } from "../src/index.js";

const execFileAsync = promisify(execFile);

const PREAMBLE = `
export interface KilnxOk<T> {
  readonly ok: true;
  readonly value: T;
}
export interface KilnxErr {
  readonly ok: false;
  readonly code: string;
}
export type KilnxResult<T> = KilnxOk<T> | KilnxErr;
export interface Action {
  readonly id: string;
}
class Span {
  ok<T>(value: T): KilnxOk<T> {
    return { ok: true, value };
  }
  err(code: string): KilnxErr {
    return { ok: false, code };
  }
}
class Ctx {
  spanSync<R>(_name: string, fn: (span: Span) => R): R {
    return fn(new Span());
  }
  async span<R>(_name: string, fn: (span: Span) => Promise<R>): Promise<R> {
    return await fn(new Span());
  }
}
`;

async function compileIr(source: string) {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-generic-never-arr-"));
  try {
    const entry = join(dir, "main.ts");
    const outPath = join(dir, "main.ir.json");
    await writeFile(entry, source);
    const res = await compile(entry, { outDir: dir, outPath, outputKind: "ir" });
    if (!res.ok) {
      return { ok: false as const, text: "", diagnostics: res.diagnostics.map((d) => d.code) };
    }
    const text = await readFile(outPath, "utf8");
    expect(validateModule(deserializeModule(text) as never)).toEqual([]);
    return { ok: true as const, text, diagnostics: [] as string[] };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("generic empty array calls flowing into discriminated union destinations", () => {
  test("span.ok([]) inside spanSync, async span, direct return, and unannotated const lifts cleanly with zero traps", async () => {
    const source = `${PREAMBLE}
function schedSpanSync(ctx: Ctx, flag: number, bursted: Action[]): KilnxResult<readonly Action[]> {
  return ctx.spanSync("sched", (span) => {
    if (flag === 0) return span.ok([]);
    if (flag === 1) return span.ok([]);
    if (flag === 2) return span.err("E");
    return span.ok(bursted);
  });
}

function schedDirect(span: Span, flag: number, bursted: Action[]): KilnxResult<readonly Action[]> {
  if (flag === 0) return span.ok([]);
  if (flag === 2) return span.err("E");
  return span.ok(bursted);
}

function schedLocal(ctx: Ctx, flag: number, bursted: Action[]): KilnxResult<readonly Action[]> {
  const res = ctx.spanSync("sched", (span) => {
    if (flag === 0) return span.ok([]);
    if (flag === 2) return span.err("E");
    return span.ok(bursted);
  });
  return res;
}

async function schedAsync(ctx: Ctx, flag: number, bursted: Action[]): Promise<KilnxResult<readonly Action[]>> {
  return ctx.span("async_sched", async (span) => {
    if (flag === 0) return span.ok([]);
    if (flag === 2) return span.err("E");
    return span.ok(bursted);
  });
}

async function main() {
  const ctx = new Ctx();
  const span = new Span();
  const one: Action[] = [{ id: "a" }];
  const a0 = schedSpanSync(ctx, 0, one);
  const a1 = schedSpanSync(ctx, 1, one);
  const a2 = schedSpanSync(ctx, 2, one);
  const a3 = schedSpanSync(ctx, 3, one);
  const b0 = schedDirect(span, 0, one);
  const c0 = schedLocal(ctx, 0, one);
  const d0 = await schedAsync(ctx, 0, one);
  const d3 = await schedAsync(ctx, 3, one);
  console.log(
    JSON.stringify([
      a0.ok ? a0.value.length : a0.code,
      a1.ok ? a1.value.length : a1.code,
      a2.ok ? a2.value.length : a2.code,
      a3.ok ? a3.value.length : a3.code,
      b0.ok ? b0.value.length : b0.code,
      c0.ok ? c0.value.length : c0.code,
      d0.ok ? d0.value.length : d0.code,
      d3.ok ? d3.value.length : d3.code,
    ]),
  );
}
void main();
`;

    const ir = await compileIr(source);
    expect(ir.ok, ir.diagnostics.join(", ")).toBe(true);
    expect(ir.text).not.toContain("not representable in the target union");
    expect(ir.text).not.toContain("%union.strand");

    // Compile and execute a real native binary to verify runtime parity.
    const dir = await mkdtemp(join(tmpdir(), "scriptc-generic-never-arr-exe-"));
    try {
      const entry = join(dir, "main.ts");
      const outExe = join(dir, "main");
      await writeFile(entry, source);
      const built = await compile(entry, {
        outDir: dir,
        outPath: outExe,
        outputKind: "exe",
        sanitize: true,
      });
      expect(built.ok, built.ok ? "" : JSON.stringify(built.diagnostics, null, 2)).toBe(true);
      const { stdout } = await execFileAsync(outExe);
      expect(stdout.trim()).toBe('[0,0,"E",1,0,0,0,1]');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("uncontextualized KilnxOk<never[]> local refuses with SC2015 instead of silently emitting a runtime trap", async () => {
    const ir = await compileIr(`${PREAMBLE}
function schedule(span: Span, flag: number, bursted: Action[]): KilnxResult<readonly Action[]> {
  if (flag === 0) {
    const empty = span.ok([]);
    return empty;
  }
  if (flag === 2) return span.err("E");
  return span.ok(bursted);
}
const r = schedule(new Span(), 0, [{ id: "a" }]);
console.log(r.ok ? r.value.length : r.code);
`);
    expect(ir.ok).toBe(false);
    expect(ir.diagnostics).toContain("SC2015");
    expect(ir.text).not.toContain("not representable in the target union");
  });
});
