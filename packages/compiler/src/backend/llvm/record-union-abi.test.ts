import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { compile, compileC, deserializeModule } from "../../index.js";
import { validateModule } from "../../ir/validate.js";
import { emitLlvmModule, type LlvmTargetOptions } from "./emitter.js";

const repoRoot = join(import.meta.dirname, "../../../../..");

async function llvmFor(
  source: string,
  options?: LlvmTargetOptions & { withTypes?: boolean },
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-record-union-abi-"));
  try {
    if (options?.withTypes) {
      const scopeDir = join(dir, "node_modules", "@scriptc");
      await mkdir(scopeDir, { recursive: true });
      await symlink(join(repoRoot, "packages", "types"), join(scopeDir, "types"), "dir");
    }
    const entry = join(dir, "main.ts");
    const output = join(dir, "main.ir.json");
    await writeFile(entry, source);
    const result = await compile(entry, {
      outDir: dir,
      outPath: output,
      outputKind: "ir",
      ...(options?.keepExports ? { keepExports: true } : {}),
    });
    if (!result.ok) {
      throw new Error(result.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    }
    const mod = deserializeModule(await readFile(output, "utf8"));
    expect(validateModule(mod)).toEqual([]);
    return emitLlvmModule(mod, options);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function findFn(llvm: string, pattern: RegExp): string {
  const m = pattern.exec(llvm);
  if (!m) throw new Error(`missing LLVM function matching ${pattern}`);
  return m[0];
}

test("parseDecimal discriminated union returns flat register struct with zero heap/arena allocs", async () => {
  const src = `
type ParseOk = { readonly ok: true; readonly value: number; readonly next: number };
type ParseErr = { readonly ok: false; readonly code: number; readonly offset: number };
type ParseResult = ParseOk | ParseErr;

function parseDecimal(buf: Uint8Array, start: number, end: number): ParseResult {
  if (start >= end) return { ok: false, code: 1, offset: start };
  let value = 0;
  for (let i = start; i < end; i++) {
    const b = buf[i]!;
    if (b < 48 || b > 57) return { ok: false, code: 2, offset: i };
    value = value * 10 + (b - 48);
    if (value > 9007199254740991) return { ok: false, code: 3, offset: i };
  }
  return { ok: true, value, next: end };
}

export function run(buf: Uint8Array, iters: number): number {
  let sum = 0;
  for (let k = 0; k < iters; k++) {
    const r = parseDecimal(buf, 0, buf.length);
    if (r.ok) sum += r.value + r.next;
    else sum -= r.code + r.offset;
  }
  return sum;
}

console.log(run(new Uint8Array([49, 50, 51]), 10));
`;
  const llvm = await llvmFor(src);
  const pd = findFn(
    llvm,
    /^define internal \{ i32, i32, i64, i64 \} @sc_bf_parseDecimal\.i32\([^\n]*\{[^]*?^}/m,
  );
  const run = findFn(llvm, /^define internal double @sc_bf_run\.i32\([^\n]*\{[^]*?^}/m);
  const wrapper = findFn(llvm, /^define internal ptr @sc_bf_parseDecimal\([^\n]*\{[^]*?^}/m);

  expect(pd).not.toMatch(/@sc_rnew_/);
  expect(pd).not.toMatch(/@scr_alloc/);
  expect(run).toContain("call { i32, i32, i64, i64 } @sc_bf_parseDecimal.i32(");
  expect(run).not.toMatch(/@sc_rnew_/);
  expect(run).not.toMatch(/@scr_alloc/);
  expect(run).not.toMatch(/@scr_arena_/);
  expect(run).not.toMatch(/@sc_stag\./);
  expect(run).not.toMatch(/@sc_srelease\./);
  // Boxed wrapper still exists and materializes heap records for ordinary ABI callers.
  expect(wrapper).toContain("call { i32, i32, i64, i64 } @sc_bf_parseDecimal.i32(");
  expect(wrapper).toMatch(/@sc_rnew_/);

  // Toggling unboxRecordUnions: false restores boxed record allocation.
  const boxed = await llvmFor(src, { unboxRecordUnions: false });
  expect(boxed).not.toContain("define internal { i32, i32, i64, i64 } @sc_bf_parseDecimal.i32");
  expect(boxed).toMatch(/@sc_rnew_/);
});

test("forwarded unboxed producer chain eliminates allocations across multiple helpers", async () => {
  const llvm = await llvmFor(`
type Res = { ok: true; value: number; next: number } | { ok: false; code: number; offset: number };

function inner(x: number): Res {
  if (x < 0) return { ok: false, code: 1, offset: x };
  return { ok: true, value: x * 10, next: x + 1 };
}

function outer(x: number): Res {
  const r = inner(x);
  if (!r.ok) return r;
  return { ok: true, value: r.value + 1, next: r.next };
}

export function sumAll(n: number): number {
  let acc = 0;
  for (let i = -2; i < n; i++) {
    const r = outer(i);
    if (r.ok) acc += r.value + r.next;
    else acc -= r.code + r.offset;
  }
  return acc;
}
console.log(sumAll(5));
`);
  const inner = findFn(
    llvm,
    /^define internal \{ i32, i32, i64, i64 \} @sc_f_inner\.i32\([^\n]*\{[^]*?^}/m,
  );
  const outer = findFn(
    llvm,
    /^define internal \{ i32, i32, i64, i64 \} @sc_f_outer\.i32\([^\n]*\{[^]*?^}/m,
  );
  const sumAll = findFn(llvm, /^define internal double @sc_f_sumAll\.i32\([^\n]*\{[^]*?^}/m);
  expect(inner).not.toMatch(/@sc_rnew_|@scr_alloc/);
  expect(outer).not.toMatch(/@sc_rnew_|@scr_alloc/);
  expect(sumAll).not.toMatch(/@sc_rnew_|@scr_alloc|@scr_arena_|@sc_stag\.|@sc_srelease\./);
});

test("escaping call site boxes while non-escaping call site stays unboxed, and non-fresh passthrough stays boxed", async () => {
  const llvm = await llvmFor(`
type Res = { ok: true; value: number } | { ok: false; code: number };

function make(x: number): Res {
  if (x < 0) return { ok: false, code: -x };
  return { ok: true, value: x };
}

function identity(r: Res): Res {
  return r;
}

const kept: Res[] = [];
export function fast(n: number): number {
  let s = 0;
  for (let i = 0; i < n; i++) {
    const r = make(i);
    s += r.ok ? r.value : r.code;
  }
  return s;
}

export function escaping(x: number): boolean {
  const r = make(x);
  kept.push(r);
  const same = identity(r);
  return same === kept[kept.length - 1];
}

console.log(fast(5), escaping(7));
`);
  const fast = findFn(llvm, /^define internal double @sc_f_fast\.i32\([^\n]*\{[^]*?^}/m);
  const escaping = findFn(llvm, /^define internal i1 @sc_f_escaping\.i32\([^\n]*\{[^]*?^}/m);
  // Fast loop: zero record allocation.
  expect(fast).not.toMatch(/@sc_rnew_|@scr_alloc|@scr_arena_/);
  // Escaping site: boxes the result into a fresh heap record.
  expect(escaping).toMatch(/@sc_rnew_/);
  // Non-fresh passthrough `identity` must NOT unbox its return (preserves object identity).
  expect(llvm).not.toMatch(/^define internal \{[^}]+\} @sc_b?f_identity\.i32\(/m);
});

test("keepExports preserves boxed ptr ABI on exported boundary while internal callers unbox", async () => {
  const llvm = await llvmFor(
    `
type Res = { ok: true; value: number; next: number } | { ok: false; code: number };

export function parseOne(x: number): Res {
  if (x < 0) return { ok: false, code: 1 };
  return { ok: true, value: x, next: x + 1 };
}

export function driver(n: number): number {
  let s = 0;
  for (let i = 0; i < n; i++) {
    const r = parseOne(i);
    if (r.ok) s += r.value + r.next;
    else s -= r.code;
  }
  return s;
}
console.log(driver(4));
`,
    { keepExports: true },
  );
  // Exported C/external symbol returns boxed `ptr`, forwarding to the boxing wrapper.
  const ext = findFn(llvm, /^define ptr @parseOne\([^\n]*\{[^]*?^}/m);
  expect(ext).toContain("call ptr @sc_f_parseOne(");
  // Internal caller calls `.i32` unboxed struct entry with zero allocation.
  const driver = findFn(llvm, /^define internal double @sc_f_driver(?:\.i32)?\([^\n]*\{[^]*?^}/m);
  expect(driver).toContain("call { i32, i32, i64, i64 } @sc_f_parseOne.i32(");
  expect(driver).not.toMatch(/@sc_rnew_|@scr_alloc/);
});

test("debug builds keep boxed records for debugger inspection", async () => {
  const src = `
type Res = { ok: true; value: number } | { ok: false; code: number };
function make(x: number): Res { return x > 0 ? { ok: true, value: x } : { ok: false, code: 1 }; }
const r = make(3);
console.log(r.ok ? r.value : r.code);
`;
  const llvm = await llvmFor(src, { debugSources: new Map([["main.ts", src]]) });
  expect(llvm).not.toContain("@sc_f_make.i32");
});

test("unboxed record-unions normalize omitted optional fields on reads while preserving absence when boxed", async () => {
  const src = `
type Box = { readonly x: number };
type Match = { readonly tag: "a"; readonly opt?: Box } | null;

function matchOpt(mode: number): Match {
  if (mode === 0) return null;
  if (mode === 1) return { tag: "a" };
  return { tag: "a", opt: { x: mode * 10 } };
}

function readBorrowed(mode: number): number {
  const r = matchOpt(mode);
  if (r !== null && r.opt !== undefined) return r.opt.x;
  return -1;
}

function readOwnedReassigned(a: number, b: number): number {
  let r = matchOpt(a);
  r = matchOpt(b);
  if (r === null) return -2;
  const o = r.opt;
  return o !== undefined ? o.x : -1;
}

type TaggedArm =
  | { readonly kind: "left"; readonly leftId: number; readonly val?: number | string }
  | { readonly kind: "right"; readonly rightFlag: boolean; readonly val?: number | string };

function makeTagged(mode: number): TaggedArm {
  if (mode === 0) return { kind: "left", leftId: 1 };
  if (mode === 1) return { kind: "left", leftId: 2, val: 42 };
  if (mode === 2) return { kind: "right", rightFlag: true };
  return { kind: "right", rightFlag: false, val: "ok" };
}

function readTaggedSlot(mode: number): string {
  const r = makeTagged(mode);
  const v = r.val;
  if (v === undefined) return "none";
  return typeof v === "number" ? "n:" + String(v) : "s:" + v;
}

function readTaggedDirect(mode: number): string {
  const v = makeTagged(mode).val;
  if (v === undefined) return "none";
  return typeof v === "number" ? "n:" + String(v) : "s:" + v;
}

type NullableDirect =
  | { readonly kind: "a"; readonly aNum: number; readonly opt?: Box }
  | { readonly kind: "b"; readonly bFlag: boolean; readonly opt?: Box };

function makeNullableDirect(mode: number): NullableDirect {
  if (mode === 0) return { kind: "a", aNum: 1 };
  if (mode === 1) return { kind: "a", aNum: 2, opt: { x: 7 } };
  if (mode === 2) return { kind: "b", bFlag: true };
  return { kind: "b", bFlag: false, opt: { x: 9 } };
}

function readNullableDirect(mode: number): number {
  const o = makeNullableDirect(mode).opt;
  return o !== undefined ? o.x : -1;
}

function inspectEscaped(mode: number): string {
  const r = matchOpt(mode);
  if (r === null) return "null";
  const has = "opt" in r;
  const keys = Object.keys(r).join(",");
  return String(has) + ":" + keys;
}

function forwardOpt(mode: number): Match {
  const r = matchOpt(mode);
  const c = r;
  return c;
}

function readForwardedCopy(mode: number): number {
  const r = forwardOpt(mode);
  const c = r;
  if (c !== null && c.opt !== undefined) return c.opt.x;
  return -1;
}

function rebuildExplicit(mode: number): string {
  const r = matchOpt(mode);
  if (r === null) return "null";
  const rebuilt: { readonly tag: "a"; readonly opt?: Box } = { tag: "a", opt: r.opt };
  const has = "opt" in rebuilt;
  const val = rebuilt.opt !== undefined ? String(rebuilt.opt.x) : "undef";
  return String(has) + ":" + val;
}

console.log(
  readBorrowed(0),
  readBorrowed(1),
  readBorrowed(3),
  readOwnedReassigned(3, 1),
  readOwnedReassigned(1, 4),
  readTaggedSlot(0),
  readTaggedSlot(1),
  readTaggedSlot(2),
  readTaggedSlot(3),
  readTaggedDirect(0),
  readTaggedDirect(1),
  readTaggedDirect(2),
  readTaggedDirect(3),
  readNullableDirect(0),
  readNullableDirect(1),
  readNullableDirect(2),
  readNullableDirect(3),
  inspectEscaped(0),
  inspectEscaped(1),
  inspectEscaped(2),
  readForwardedCopy(1),
  readForwardedCopy(3),
  rebuildExplicit(1),
  rebuildExplicit(2),
);
`;

  // Verify the producers actually use the unboxed record-union ABI.
  const llvm = await llvmFor(src);
  expect(llvm).toMatch(/^define internal \{[^}]+\} @sc_f_matchOpt\.i32\(/m);
  expect(llvm).toMatch(/^define internal \{[^}]+\} @sc_f_forwardOpt\.i32\(/m);
  expect(llvm).toMatch(/^define internal \{[^}]+\} @sc_f_makeTagged\.i32\(/m);
  expect(llvm).toMatch(/^define internal \{[^}]+\} @sc_f_makeNullableDirect\.i32\(/m);

  // Compile to a native executable and assert exact runtime parity with Node.
  const dir = await mkdtemp(join(tmpdir(), "scriptc-record-union-absent-"));
  try {
    const entry = join(dir, "main.ts");
    const outBin = join(dir, "main");
    await writeFile(entry, src);
    const res = await compile(entry, {
      outDir: dir,
      outPath: outBin,
      outputKind: "exe",
    });
    expect(res.ok, res.ok ? "" : res.diagnostics.map((d) => d.message).join("\n")).toBe(true);
    const out = execFileSync(outBin, { encoding: "utf8" }).trim();
    expect(out).toBe(
      "-1 -1 30 -1 40 none n:42 none s:ok none n:42 none s:ok -1 7 -1 9 null false:tag true:tag,opt -1 30 true:undef true:20",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scalar-only discriminated union parameters pass unboxed in registers across internal calls", async () => {
  const src = `
type Iv = { readonly $: "Top" } | { readonly $: "Range"; readonly lo: number; readonly hi: number };

function mkRange(lo: number, hi: number): Iv {
  if (lo <= hi) return { $: "Range", lo, hi };
  return { $: "Top" };
}

function ivContains(iv: Iv, x: number): boolean {
  if (iv.$ === "Top") return true;
  return iv.lo <= x && x <= iv.hi;
}

function ivJoin(a: Iv, b: Iv): Iv {
  if (a.$ === "Top" || b.$ === "Top") return { $: "Top" };
  const lo = a.lo < b.lo ? a.lo : b.lo;
  const hi = a.hi > b.hi ? a.hi : b.hi;
  return { $: "Range", lo, hi };
}

export function runIv(n: number): number {
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const a = mkRange(i, i + 10);
    const b = mkRange(i + 5, i + 20);
    const j = ivJoin(a, b);
    if (ivContains(j, i + 15)) acc += 1;
  }
  return acc;
}

console.log(runIv(100));
`;
  const llvm = await llvmFor(src);
  const ivContains = findFn(llvm, /^define internal i1 @sc_b?f_ivContains\.i32\([^\n]*\{[^]*?^}/m);
  const ivJoin = findFn(
    llvm,
    /^define internal \{ i32, i64, i64 \} @sc_b?f_ivJoin\.i32\([^\n]*\{[^]*?^}/m,
  );
  const runIv = findFn(llvm, /^define internal double @sc_b?f_runIv\.i32\([^\n]*\{[^]*?^}/m);

  // Parameters receive the flat register struct directly instead of boxed ptr.
  expect(ivContains).toContain("({ i32, i64, i64 } %p_");
  expect(ivJoin).toContain("({ i32, i64, i64 } %p_");
  expect(ivContains).not.toMatch(/@sc_rnew_|@scr_alloc|@sc_srelease\.|@sc_stag\./);
  expect(ivJoin).not.toMatch(/@sc_rnew_|@scr_alloc|@sc_srelease\.|@sc_stag\./);
  expect(runIv).not.toMatch(/@sc_rnew_|@scr_alloc|@scr_arena_|@sc_srelease\.|@sc_stag\./);
});

test("evicted producer revokes fresh-return passthrough so JS === object identity holds", async () => {
  const src = `
    type Iv = { readonly $: "Top" } | { readonly $: "Range"; readonly lo: number; readonly hi: number };
    const GLOBAL_IV: Iv = { $: "Range", lo: 1, hi: 9 };
    function getGlobal(): Iv {
      return GLOBAL_IV;
    }
    function pick(cond: boolean, a: Iv, b: Iv): Iv {
      if (cond) return a;
      return b;
    }
    const res = pick(true, getGlobal(), { $: "Top" });
    console.log(res === GLOBAL_IV ? "same" : "diff");
  `;
  const llvm = await llvmFor(src);
  // getGlobal returns a shared global, so pick(true, getGlobal(), ...) MUST NOT
  // unbox its parameter and return a fresh re-boxed copy.
  expect(llvm).not.toMatch(/define internal \{ i32, i64, i64 \} @sc_b?f_pick\.i32/);
  expect(llvm).toMatch(/define internal ptr @sc_b?f_pick\(/);
});

test("sourceOrigins and requireProofs attach !dbg before trailing brace on unboxed struct-param defines", async () => {
  const src = `
type Iv = { readonly $: "Top" } | { readonly $: "Range"; readonly lo: number; readonly hi: number };

function mkRange(lo: number, hi: number): Iv {
  if (lo <= hi) return { $: "Range", lo, hi };
  return { $: "Top" };
}

function ivLabel(prefix: string, iv: Iv): string {
  if (iv.$ === "Top") return prefix + ":top";
  return prefix + ":" + String(iv.lo) + ".." + String(iv.hi);
}

export function runLabel(n: number): string {
  const a = mkRange(n, n + 5);
  return ivLabel("iv", a);
}

console.log(runLabel(3));
`;

  const dir = await mkdtemp(join(tmpdir(), "scriptc-record-union-origins-"));
  try {
    const entry = join(dir, "main.ts");
    const irOut = join(dir, "main.ir.json");
    const binOut = join(dir, "main");
    await writeFile(entry, src);

    const irRes = await compile(entry, {
      outDir: dir,
      outPath: irOut,
      outputKind: "ir",
      requireProofs: true,
    });
    expect(irRes.ok, irRes.ok ? "" : irRes.diagnostics.map((d) => d.message).join("\n")).toBe(true);
    const mod = deserializeModule(await readFile(irOut, "utf8"));
    expect(validateModule(mod)).toEqual([]);

    const llvm = emitLlvmModule(mod, {
      sourceOrigins: true,
      requireProofs: true,
      artifactOrigins: "linked",
      positionSources: new Map([[entry, src]]),
    });

    // Confirm ivLabel.i32 takes an unboxed struct parameter after a leading ptr parameter.
    const unboxedHeader = llvm
      .split("\n")
      .find((line) => /^define internal ptr @sc_b?f_ivLabel\.i32\(/.test(line));
    expect(unboxedHeader).toBeDefined();
    expect(unboxedHeader).toContain(", { i32, i64, i64 } %p_");
    expect(unboxedHeader).toMatch(/\)[^\n]* !dbg !\d+ \{/);

    // Confirm the boxed adapter wrapper emitted beside it gets its own !dbg before the trailing `{`.
    const wrapperHeader = llvm
      .split("\n")
      .find((line) => /^define internal ptr @sc_b?f_ivLabel\(/.test(line));
    expect(wrapperHeader).toBeDefined();
    expect(wrapperHeader).toMatch(/\)[^\n]* !dbg !\d+ \{/);

    // No `define` header anywhere may have `!dbg` spliced inside its parameter list `(...)`.
    for (const line of llvm.split("\n")) {
      if (!line.startsWith("define ")) continue;
      const open = line.indexOf("(", line.indexOf("@"));
      expect(open).toBeGreaterThan(0);
      let depth = 0;
      let close = -1;
      for (let i = open; i < line.length; i++) {
        if (line[i] === "(") depth++;
        else if (line[i] === ")" && --depth === 0) {
          close = i;
          break;
        }
      }
      expect(close).toBeGreaterThan(open);
      expect(line.slice(open, close + 1)).not.toContain("!dbg");
    }

    // End-to-end native compile with requireProofs exercises LLVM parsing and codegen on the emitted IR.
    const exeRes = await compile(entry, {
      outDir: dir,
      outPath: binOut,
      outputKind: "exe",
      requireProofs: true,
    });
    expect(exeRes.ok, exeRes.ok ? "" : exeRes.diagnostics.map((d) => d.message).join("\n")).toBe(
      true,
    );
    expect(execFileSync(binOut, { encoding: "utf8" }).trim()).toBe("iv:3..8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("caller-less keepExports closed Ok|Err union emits unboxed .i32 and $scr_into with zero heap allocs", async () => {
  const src = `import type { CheckFree, Int32, NoThrow } from "@scriptc/types";

export type RegResult =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: number };

export function checkPlain(x: number): RegResult {
  if (x < 0) return { ok: false, error: -x };
  return { ok: true, value: x * 2 };
}

export function checkInt32(x: Int32): CheckFree<NoThrow<RegResult>> {
  if (x < 0) return { ok: false, error: 22 };
  return { ok: true, value: x + 1 };
}
`;
  const llvm = await llvmFor(src, { keepExports: true, withTypes: true });

  // Plain number param: caller-less export still unboxes .i32 and $scr_into.
  const plainI32 = findFn(
    llvm,
    /^define internal \{ i32, i32, i64 \} @sc_f_checkPlain\.i32\([^\n]*\{[^]*?^}/m,
  );
  expect(plainI32).not.toMatch(/@sc_rnew_|@calloc|@scr_alloc/);
  const plainInto = findFn(
    llvm,
    /^define void @"checkPlain\$scr_into"\(double %a0, ptr %dst\)[^\n]*\{[^]*?^}/m,
  );
  expect(plainInto).toContain("call { i32, i32, i64 } @sc_f_checkPlain.i32(");
  expect(plainInto).not.toMatch(/@sc_rnew_|@calloc|@scr_alloc/);
  const plainExt = findFn(llvm, /^define ptr @checkPlain\(double %a0\)[^\n]*\{[^]*?^}/m);
  expect(plainExt).toContain("call ptr @sc_f_checkPlain(");

  // Int32 param + CheckFree<NoThrow<RegResult>>: caller-less export unboxes too.
  const i32Entry = findFn(
    llvm,
    /^define internal \{ i32, i32, i64 \} @sc_f_checkInt32\.i32\([^\n]*\{[^]*?^}/m,
  );
  expect(i32Entry).not.toMatch(/@sc_rnew_|@calloc|@scr_alloc/);
  const i32Into = findFn(
    llvm,
    /^define void @"checkInt32\$scr_into"\(i32 %a0, ptr %dst\)[^\n]*\{[^]*?^}/m,
  );
  expect(i32Into).toContain("call { i32, i32, i64 } @sc_f_checkInt32.i32(");
  expect(i32Into).not.toMatch(/@sc_rnew_|@calloc|@scr_alloc/);
  const i32Ext = findFn(llvm, /^define ptr @checkInt32\(i32 %a0\)[^\n]*\{[^]*?^}/m);
  expect(i32Ext).toContain("call ptr @sc_f_checkInt32(");
});

test("keepExports closed Ok|Err union with internal caller and union param emits unboxed .i32 and $scr_into", async () => {
  const src = `
export type RegResult =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: number };

export function checkOne(x: number): RegResult {
  if (x < 0) return { ok: false, error: -x };
  return { ok: true, value: x + 10 };
}

export function chain(prev: RegResult, delta: number): RegResult {
  if (!prev.ok) return { ok: false, error: prev.error };
  return { ok: true, value: prev.value + delta };
}

export function driver(n: number): number {
  let acc = 0;
  for (let i = -1; i < n; i++) {
    const r = checkOne(i);
    const c = chain(r, 1);
    if (c.ok) acc += c.value;
    else acc -= c.error;
  }
  return acc;
}
`;
  const llvm = await llvmFor(src, { keepExports: true });

  const checkI32 = findFn(
    llvm,
    /^define internal \{ i32, i32, i64 \} @sc_f_checkOne\.i32\([^\n]*\{[^]*?^}/m,
  );
  expect(checkI32).not.toMatch(/@sc_rnew_|@calloc|@scr_alloc/);
  const checkInto = findFn(
    llvm,
    /^define void @"checkOne\$scr_into"\(double %a0, ptr %dst\)[^\n]*\{[^]*?^}/m,
  );
  expect(checkInto).toContain("call { i32, i32, i64 } @sc_f_checkOne.i32(");
  expect(checkInto).not.toMatch(/@sc_rnew_|@calloc|@scr_alloc/);

  const chainInto = findFn(
    llvm,
    /^define void @"chain\$scr_into"\(ptr %a0, double %a1, ptr %dst\)[^\n]*\{[^]*?^}/m,
  );
  expect(chainInto).toMatch(/call \{ i32, i32, i64 \} @sc_b?f_chain\.i32\(\{ i32, i32, i64 \} /);
  expect(chainInto).not.toMatch(/@sc_rnew_|@calloc|@scr_alloc|@sc_release_|@sc_retain_/);

  const driver = findFn(llvm, /^define internal double @sc_f_driver(?:\.i32)?\([^\n]*\{[^]*?^}/m);
  expect(driver).toContain("call { i32, i32, i64 } @sc_f_checkOne.i32(");
  expect(driver).not.toMatch(/@sc_rnew_|@calloc|@scr_alloc/);
});

test("pointer-bearing closed Ok|Err union unboxes .i32 without caller and withholds $scr_into without facts.exportInto", async () => {
  const src = `
export type MsgResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: number };

export function parseMsg(x: number): MsgResult {
  if (x < 0) return { ok: false, error: -x };
  return { ok: true, value: "ok" };
}
`;
  const withoutFacts = await llvmFor(src, { keepExports: true });
  const msgI32 = findFn(
    withoutFacts,
    /^define internal \{ i32, i32, i64, ptr \} @sc_f_parseMsg\.i32\([^\n]*\{[^]*?^}/m,
  );
  expect(msgI32).not.toMatch(/@sc_rnew_|@calloc|@scr_alloc/);
  expect(withoutFacts).not.toContain('define void @"parseMsg$scr_into"(');
});

test("compiled record-union <name>$scr_into writes exact register-struct layout with zero heap allocs", async () => {
  const src = `
export type RegResult =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: number };

export function check(x: number): RegResult {
  if (x < 0) return { ok: false, error: -x };
  return { ok: true, value: x * 3 + 1 };
}
`;
  const dir = await mkdtemp(join(tmpdir(), "scriptc-record-union-into-native-"));
  try {
    const entry = join(dir, "main.ts");
    const objOut = join(dir, "mod.o");
    const cPath = join(dir, "harness.c");
    const binOut = join(dir, "harness");
    await writeFile(entry, src);
    const res = await compile(entry, {
      outDir: dir,
      outPath: objOut,
      outputKind: "obj",
      keepExports: true,
    });
    expect(res.ok, res.ok ? "" : res.diagnostics.map((d) => d.message).join("\n")).toBe(true);
    const cSrc = `
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#define STR1(x) #x
#define STR(x) STR1(x)
#define LABEL(p, n) STR(p) n
typedef struct { int32_t tag; int32_t bools; uint64_t payload; } RegResult;
extern void check_into(double x, RegResult *dst) __asm__(LABEL(__USER_LABEL_PREFIX__, "check$scr_into"));
static double bits_to_f64(uint64_t bits) { double d; memcpy(&d, &bits, sizeof(d)); return d; }
int main(void) {
  RegResult ok = {99, 99, 99};
  RegResult err = {99, 99, 99};
  check_into(4.0, &ok);
  check_into(-7.0, &err);
  if (ok.tag != 0 || (ok.bools & 1) != 1 || bits_to_f64(ok.payload) != 13.0) {
    fprintf(stderr, "bad ok: tag=%d bools=%d val=%f\\n", ok.tag, ok.bools, bits_to_f64(ok.payload));
    return 1;
  }
  if (err.tag != 1 || (err.bools & 1) != 0 || bits_to_f64(err.payload) != 7.0) {
    fprintf(stderr, "bad err: tag=%d bools=%d err=%f\\n", err.tag, err.bools, bits_to_f64(err.payload));
    return 2;
  }
  puts("ok");
  return 0;
}
`;
    await writeFile(cPath, cSrc);
    await compileC({ cPath, outPath: binOut, linkInputs: [objOut] });
    expect(execFileSync(binOut, { encoding: "utf8" }).trim()).toBe("ok");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Int32 lane inside a closed record union remains rejected with SC7006", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-record-union-int32-sc7006-"));
  try {
    const scopeDir = join(dir, "node_modules", "@scriptc");
    await mkdir(scopeDir, { recursive: true });
    await symlink(join(repoRoot, "packages", "types"), join(scopeDir, "types"), "dir");
    const entry = join(dir, "main.ts");
    await writeFile(
      entry,
      `import type { Int32 } from "@scriptc/types";
export type Bad = { readonly ok: true; readonly value: Int32 } | { readonly ok: false; readonly error: Int32 };
export function check(x: Int32): Bad { return { ok: true, value: x }; }
`,
    );
    const res = await compile(entry, {
      outDir: dir,
      outPath: join(dir, "main.ll"),
      outputKind: "llvm",
      keepExports: true,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.diagnostics.map((d) => d.code)).toContain("SC7006");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
