import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { compile, deserializeModule } from "../index.js";

test("prose mentions of @checkfree in JSDoc comments do not mark a function CheckFree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-checkfree-jsdoc-"));
  try {
    const entry = join(dir, "main.ts");
    const outIr = join(dir, "main.ir.json");
    await writeFile(
      entry,
      `
/** Reads a byte. Unlike readFast, this is NOT @checkfree: it validates i. */
export function proseMention(a: Uint8Array, i: number): number | undefined {
  return a[i];
}

/**
 * Reads a byte.
 * Unlike readFast, this is NOT @checkfree either.
 */
export function multilineProseMention(a: Uint8Array, i: number): number | undefined {
  return a[i];
}

/** @checkfree-safe */
export function hyphenatedTag(a: Uint8Array, i: number): number | undefined {
  return a[i];
}

/** @CheckFree */
export function wrongCaseTag(a: Uint8Array, i: number): number | undefined {
  return a[i];
}

/** @checkfree */
export function exactTag(a: Uint8Array, i: number): number | undefined {
  return a[i];
}

/**
 * Multi-line comment with a real tag.
 * @checkfree
 */
export function multilineExactTag(a: Uint8Array, i: number): number | undefined {
  return a[i];
}
`,
    );
    const res = await compile(entry, {
      outDir: dir,
      outPath: outIr,
      outputKind: "ir",
      keepExports: true,
    });
    expect(res.ok, res.ok ? "" : res.diagnostics.map((d) => d.message).join("\n")).toBe(true);
    const mod = deserializeModule(await readFile(outIr, "utf8"));
    expect(mod.contracts?.checkFree ?? []).toEqual(["exactTag", "multilineExactTag"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CheckFree is refused with SC7005 when typed-array view headers can mutate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-checkfree-mutable-"));
  try {
    await symlink(resolve(process.cwd(), "node_modules"), join(dir, "node_modules"));
    const entry = join(dir, "main.ts");
    const outIr = join(dir, "main.ir.json");
    await writeFile(
      entry,
      `
import { updateExternalBytesView } from "@scriptc/experimental";

function mutate(v: Uint8Array): void {
  updateExternalBytesView(v, 0, 0);
}

/** @checkfree */
export function badFill(v: Uint8Array): void {
  const n = v.length;
  for (let i = 0; i < n; i++) {
    if (i === 1) mutate(v);
    v[i] = 0;
  }
}
`,
    );
    const res = await compile(entry, {
      outDir: dir,
      outPath: outIr,
      outputKind: "ir",
      keepExports: true,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics.some((d) => d.code === "SC7005")).toBe(true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("intersection members with string __* names such as __typename are preserved as real fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-dunder-intersection-"));
  try {
    const entry = join(dir, "main.ts");
    const outIr = join(dir, "main.ir.json");
    await writeFile(
      entry,
      `
type Base = { id: number };
type User = Base & { __typename: "User" };
export function getTypename(): string {
  const u: User = { id: 1, __typename: "User" };
  return u.__typename;
}
`,
    );
    const res = await compile(entry, {
      outDir: dir,
      outPath: outIr,
      outputKind: "ir",
      keepExports: true,
    });
    expect(res.ok, res.ok ? "" : res.diagnostics.map((d) => d.message).join("\n")).toBe(true);
    const mod = deserializeModule(await readFile(outIr, "utf8"));
    const shape = mod.records?.find((s) => s.fields.some((f) => f.name === "__typename"));
    expect(shape).toBeDefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("object-type brand casts succeed at runtime while real __typename intersections keep their values", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-brand-casts-"));
  try {
    const entry = join(dir, "main.ts");
    const outBin = join(dir, "brand-casts");
    await writeFile(
      entry,
      `
declare const opaqueSym: unique symbol;
type Brand<T, B extends string> = T & { __brand: B };
type Tagged = { x: number } & { readonly __tag: "T" };
type Opaque = { id: number } & { readonly [opaqueSym]: true };
type User = { id: number } & { __typename: "User" };

function asUser(r: { name: string }): Brand<{ name: string }, "User"> {
  return r as Brand<{ name: string }, "User">;
}

function asTagged(r: { x: number }): Tagged {
  return r as Tagged;
}

function asOpaque(r: { id: number }): Opaque {
  return r as Opaque;
}

const b = asUser({ name: "Ada" });
const t = asTagged({ x: 5 });
const o = asOpaque({ id: 7 });
const u: User = { id: 1, __typename: "User" };
console.log(b.name.length, t.x, o.id, u.id, u.__typename);
`,
    );
    const res = await compile(entry, {
      outDir: dir,
      outPath: outBin,
      outputKind: "exe",
    });
    expect(res.ok, res.ok ? "" : res.diagnostics.map((d) => d.message).join("\n")).toBe(true);
    const out = execFileSync(outBin, { encoding: "utf8" }).trim();
    expect(out).toBe("3 5 7 1 User");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("branded values pass through Readonly, Required, Omit, interface extends, inferred spread, and rest patterns", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-brand-derived-"));
  try {
    const entry = join(dir, "main.ts");
    const outBin = join(dir, "brand-derived");
    await writeFile(
      entry,
      `
type Brand<T, B extends string> = T & { __brand: B };
type U = Brand<{ name: string; n: number }, "User">;
interface V extends U {
  extra: number;
}
type Entity = ({ id: number } & { __typename: "User" }) | ({ code: string } & { __typename: "Org" });

function asU(r: { name: string; n: number }): U {
  return r as U;
}
function showReadonly(x: Readonly<U>): string {
  return x.name;
}
function showRequired(x: Required<U>): number {
  return x.n;
}
function showOmit(x: Omit<U, "n">): string {
  return x.name;
}
function showExtended(x: V): string {
  return x.name + ":" + String(x.extra);
}
function describeEntity(e: Entity): string {
  switch (e.__typename) {
    case "User":
      return "U" + String(e.id);
    case "Org":
      return "O" + e.code;
  }
}

const u = asU({ name: "ann", n: 4 });
const copy = { ...u, name: "zed" };
const { name, ...rest } = u;
const ext: V = { ...u, extra: 2 };
const mapped = [u].map((x) => ({ ...x }));
const ent: Entity = { id: 9, __typename: "User" };
console.log(
  showReadonly(u),
  showRequired(u),
  showOmit(u),
  showExtended(ext),
  copy.name,
  name,
  rest.n,
  mapped[0]!.name,
  describeEntity(ent),
);
`,
    );
    const res = await compile(entry, {
      outDir: dir,
      outPath: outBin,
      outputKind: "exe",
    });
    expect(res.ok, res.ok ? "" : res.diagnostics.map((d) => d.message).join("\n")).toBe(true);
    const out = execFileSync(outBin, { encoding: "utf8" }).trim();
    expect(out).toBe("ann 4 ann ann:2 zed ann 4 ann U9");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bytes bounds prover eliminates checks for multi-index sums and bitmasked offsets under NoThrow", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-bytes-bounds-sums-"));
  try {
    await symlink(resolve(process.cwd(), "node_modules"), join(dir, "node_modules"));
    const entry = join(dir, "main.ts");
    const outLl = join(dir, "main.ll");
    await writeFile(
      entry,
      `
import type { NoThrow } from "@scriptc/types";

export function rd(v: DataView, i: number, j: number): NoThrow<number> {
  const ii = i | 0;
  const jj = j | 0;
  if (v.byteLength < 16) return 0;
  if (ii < 0 || ii > 7) return 0;
  if (jj < 0 || jj > 4) return 0;
  return v.getUint32(ii + jj, true);
}

export function wr(v: DataView, x: number, y: number, val: number): NoThrow<void> {
  if (v.byteLength !== 64) return;
  const slot = x & 7;
  const lane = y & 3;
  v.setUint32(slot + lane, val, true);
}

export function sum2(b: Uint8Array, i: number, j: number): number {
  const ii = i | 0;
  const jj = j | 0;
  if (b.length < 16) return 0;
  if (ii < 0 || ii > 7) return 0;
  if (jj < 0 || jj > 4) return 0;
  return b[ii + jj]!;
}

export function sum3(b: Uint8Array, i: number, j: number, k: number): number {
  const ii = i | 0;
  const jj = j | 0;
  const kk = k | 0;
  if (b.length < 16) return 0;
  if (ii < 0 || ii > 4) return 0;
  if (jj < 0 || jj > 4) return 0;
  if (kk < 0 || kk > 4) return 0;
  return b[ii + jj + kk]!;
}

export function sumU32(b: Uint8Array, x: number, y: number): number {
  if (b.length < 16) return 0;
  const ii = (x & 7) >>> 0;
  const jj = (y & 3) >>> 0;
  return b[ii + jj]!;
}
`,
    );
    const res = await compile(entry, {
      outDir: dir,
      outPath: outLl,
      outputKind: "llvm",
      keepExports: true,
    });
    expect(res.ok, res.ok ? "" : res.diagnostics.map((d) => d.message).join("\n")).toBe(true);
    const ll = await readFile(outLl, "utf8");
    expect(ll).not.toContain("bytes.index.valid");
    expect(ll).not.toContain("@scr_throw_range");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bytes bounds proof stays complete past 32 unrelated single-variable guards", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-bytes-bounds-guards-"));
  try {
    const entry = join(dir, "main.ts");
    const outLl = join(dir, "main.ll");
    const guards = Array.from(
      { length: 40 },
      (_, k) => `  if (i > ${1000000 + k}) return ${k};`,
    ).join("\n");
    await writeFile(
      entry,
      `
export function readTail(b: Uint8Array, n: number, i: number): number {
  const nn = n | 0;
  const ii = i | 0;
  if (nn < 0) return -1;
  if (8 * nn > b.length) return -1;
  if (ii < 0) return -1;
  if (ii + 4 > nn) return -1;
${guards.replaceAll("i >", "ii >")}
  return b[8 * ii + 31]!;
}
`,
    );
    const res = await compile(entry, {
      outDir: dir,
      outPath: outLl,
      outputKind: "llvm",
      keepExports: true,
    });
    expect(res.ok, res.ok ? "" : res.diagnostics.map((d) => d.message).join("\n")).toBe(true);
    const ll = await readFile(outLl, "utf8");
    expect(ll).not.toContain("bytes.index.valid");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ambient unique symbol phantom brands unwrap concrete and generic mapped payloads while runtime symbols and string fields stay real", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-symbol-brands-"));
  try {
    const entry = join(dir, "main.ts");
    const outIr = join(dir, "main.ir.json");
    const outBin = join(dir, "main");
    await writeFile(
      entry,
      `
declare const BRAND: unique symbol;
type TagBrand<T> = T & { readonly [BRAND]: Record<"TagA", true> };
type OptBrand<T> = T & { readonly [BRAND]?: Record<"Validated", true> };
type FixedLen<T, N extends number> = T & { readonly [BRAND]: Record<\`Fixed(\${N})\`, true> };
type ReadonlyFixedLen<T, N extends number> = T & { readonly [BRAND]: Readonly<Record<\`Fixed(\${N})\`, true>> };

export function readTag(v: TagBrand<Uint8Array>): number {
  return v[0] ?? 0;
}
export function readOpt(v: OptBrand<Uint8Array>): number {
  return v[0] ?? 0;
}
export function readFixed32(v: FixedLen<Uint8Array, 32>): number {
  return v[0] ?? 0;
}
export function boxAndArrayGeneric<N extends number>(src: Uint8Array, n: N): number {
  const v = src.subarray(0, n) as FixedLen<Uint8Array, N>;
  const box: { v: FixedLen<Uint8Array, N> } = { v };
  const arr: FixedLen<Uint8Array, N>[] = [v];
  const r = src.subarray(0, n) as ReadonlyFixedLen<Uint8Array, N>;
  const rbox: { v: ReadonlyFixedLen<Uint8Array, N> } = { v: r };
  return box.v.length + arr[0]!.length + rbox.v.length;
}
export function copyGeneric<N extends number>(
  src: Uint8Array,
  n: N,
): FixedLen<Uint8Array, N> | undefined {
  if (src.length < n) return undefined;
  return src.subarray(0, n) as FixedLen<Uint8Array, N>;
}
export function copyWidened(src: Uint8Array, n: number): FixedLen<Uint8Array, number> | undefined {
  return copyGeneric(src, n);
}

// String-named double-underscore fields are real runtime data properties, never erased.
type RealTagField = { id: number } & { readonly __tags: Record<"TagA", true> };
type RealStringIndex = { id: number } & { readonly __meta: Record<string, true> };
export function readRealTag(v: RealTagField): boolean {
  return v.__tags.TagA;
}
export function readRealIndex(v: RealStringIndex): boolean {
  return v.__meta["a"] === true;
}

const bytes = new Uint8Array([11, 22, 33, 44]);
const g = copyWidened(bytes, 2);
console.log(
  readTag(bytes as TagBrand<Uint8Array>),
  readOpt(bytes as OptBrand<Uint8Array>),
  readFixed32(bytes as FixedLen<Uint8Array, 32>),
  boxAndArrayGeneric(bytes, 2),
  g ? g.length : -1,
  readRealTag({ id: 1, __tags: { TagA: true } }),
  readRealIndex({ id: 2, __meta: { a: true } }),
);
`,
    );
    const irRes = await compile(entry, {
      outDir: dir,
      outPath: outIr,
      outputKind: "ir",
      keepExports: true,
    });
    expect(irRes.ok, irRes.ok ? "" : irRes.diagnostics.map((d) => d.message).join("\n")).toBe(true);
    const mod = deserializeModule(await readFile(outIr, "utf8"));
    for (const fnName of ["readTag", "readOpt", "readFixed32"]) {
      const fn = mod.functions.find((f) => f.name === fnName);
      expect(fn?.params[0]?.type.kind, fnName).toBe("bytes");
    }
    const copyWidened = mod.functions.find((f) => f.name === "copyWidened");
    const retType = copyWidened?.returnType;
    expect(retType?.kind).toBe("union");
    if (retType?.kind === "union") {
      const def = mod.unions?.find((u) => u.id === retType.unionId);
      expect(def?.arms.some((a) => a.kind === "bytes")).toBe(true);
    }
    for (const fnName of ["readRealTag", "readRealIndex"]) {
      const fn = mod.functions.find((f) => f.name === fnName);
      expect(fn?.params[0]?.type.kind, fnName).toBe("record");
      if (fn?.params[0]?.type.kind === "record") {
        const shapeId = fn.params[0].type.shapeId;
        const shape = mod.records?.find((s) => s.id === shapeId);
        expect(
          shape?.fields.some((f) => f.name === "__tags" || f.name === "__meta"),
          fnName,
        ).toBe(true);
      }
    }

    const exeRes = await compile(entry, {
      outDir: dir,
      outPath: outBin,
      outputKind: "exe",
    });
    expect(exeRes.ok, exeRes.ok ? "" : exeRes.diagnostics.map((d) => d.message).join("\n")).toBe(
      true,
    );
    expect(execFileSync(outBin, { encoding: "utf8" }).trim()).toBe("11 11 11 6 2 true true");

    // Separate negative checks: a runtime-initialized Symbol("x") brand refuses
    // with SC2022 independently for both Uint8Array and record intersections.
    const runtimeBytesEntry = join(dir, "runtime-bytes.ts");
    await writeFile(
      runtimeBytesEntry,
      `
const REAL = Symbol("x");
type RuntimeBytes = Uint8Array & { readonly [REAL]: true };
export function readRuntimeBytes(v: RuntimeBytes): number {
  return v[0] ?? 0;
}
console.log(readRuntimeBytes(new Uint8Array([1]) as RuntimeBytes));
`,
    );
    const runtimeBytesRes = await compile(runtimeBytesEntry, {
      outDir: dir,
      outPath: join(dir, "runtime-bytes.ir.json"),
      outputKind: "ir",
      keepExports: true,
    });
    expect(runtimeBytesRes.ok).toBe(false);
    if (!runtimeBytesRes.ok) {
      expect(
        runtimeBytesRes.diagnostics.some((d) => d.code === "SC2022" && d.message.includes("REAL")),
      ).toBe(true);
    }

    const runtimeRecordEntry = join(dir, "runtime-record.ts");
    await writeFile(
      runtimeRecordEntry,
      `
const REAL = Symbol("x");
type RuntimeRecord = { readonly id: number } & { readonly [REAL]: true };
export function makeRuntimeRecord(id: number): RuntimeRecord {
  return { id, [REAL]: true };
}
console.log(makeRuntimeRecord(1).id);
`,
    );
    const runtimeRecordRes = await compile(runtimeRecordEntry, {
      outDir: dir,
      outPath: join(dir, "runtime-record.ir.json"),
      outputKind: "ir",
      keepExports: true,
    });
    expect(runtimeRecordRes.ok).toBe(false);
    if (!runtimeRecordRes.ok) {
      expect(
        runtimeRecordRes.diagnostics.some((d) => d.code === "SC2022" && d.message.includes("REAL")),
      ).toBe(true);
    }

    // Separate negative check: an `export declare const K: unique symbol` in a
    // `.d.ts` declaration file describes a JS-backed runtime symbol and must
    // NEVER be erased as phantom — compiled output preserves `o[K]` matching Node.
    const dtsDir = join(dir, "dts-sym");
    await writeFile(
      join(dir, "lib.js"),
      `export const K = Symbol("k");
export function make() {
  return { a: 1, [K]: true };
}
`,
    );
    await writeFile(
      join(dir, "lib.d.ts"),
      `export declare const K: unique symbol;
export type Box = { a: number } & { readonly [K]: true };
export declare function make(): Box;
`,
    );
    const dtsEntry = join(dir, "dts-main.ts");
    const dtsBin = join(dir, "dts-main");
    await writeFile(
      dtsEntry,
      `import { K, make } from "./lib.js";
const o = make();
console.log(o.a, K in o, o[K], o[K] === true);
`,
    );
    const dtsRes = await compile(dtsEntry, {
      outDir: dtsDir,
      outPath: dtsBin,
      outputKind: "exe",
    });
    expect(dtsRes.ok, dtsRes.ok ? "" : dtsRes.diagnostics.map((d) => d.message).join("\n")).toBe(
      true,
    );
    expect(execFileSync(dtsBin, { encoding: "utf8" }).trim()).toBe("1 true true true");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("shared unwind cleanup chains define every referenced exc.cleanup label and run cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-unwind-cleanup-"));
  try {
    const entry = join(dir, "main.ts");
    const outLl = join(dir, "main.ll");
    const outBin = join(dir, "main");
    await writeFile(
      entry,
      `
function maybeThrow(step: number, failAt: number): string {
  if (step === failAt) throw new Error("boom:" + String(step));
  return "s" + String(step);
}

export function runChain(failAt: number): string {
  const a = maybeThrow(1, failAt);
  {
    const b = maybeThrow(2, failAt);
    const c = maybeThrow(3, failAt);
    if (failAt === 4) {
      const d = maybeThrow(4, failAt);
      return a + b + c + d;
    }
    const e = maybeThrow(5, failAt);
    return a + b + c + e;
  }
}

const out: string[] = [];
for (const k of [0, 2, 3, 4, 5]) {
  try {
    out.push(runChain(k));
  } catch (err) {
    out.push((err as Error).message);
  }
}
console.log(out.join("|"));
`,
    );
    const llRes = await compile(entry, {
      outDir: dir,
      outPath: outLl,
      outputKind: "llvm",
    });
    expect(llRes.ok, llRes.ok ? "" : llRes.diagnostics.map((d) => d.message).join("\n")).toBe(true);
    const ll = await readFile(outLl, "utf8");
    const fnMatch = /^define [^\n]*@sc_f_runChain\b[^\n]*\{[^]*?^\}/m.exec(ll);
    expect(fnMatch).not.toBeNull();
    const body = fnMatch![0];
    const refs = new Set([...body.matchAll(/label %(exc\.cleanup\d+)\b/g)].map((m) => m[1]!));
    const defs = new Set([...body.matchAll(/^(exc\.cleanup\d+):/gm)].map((m) => m[1]!));
    for (const label of refs) {
      expect(defs.has(label), `missing cleanup label definition ${label}`).toBe(true);
    }

    const exeRes = await compile(entry, {
      outDir: dir,
      outPath: outBin,
      outputKind: "exe",
    });
    expect(exeRes.ok, exeRes.ok ? "" : exeRes.diagnostics.map((d) => d.message).join("\n")).toBe(
      true,
    );
    expect(execFileSync(outBin, { encoding: "utf8" }).trim()).toBe(
      "s1s2s3s5|boom:2|boom:3|boom:4|boom:5",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("declaration-file [ASPECT_BRAND] phantom brands and nested transparent aspect wrappers compile to native bytes and unboxed i32", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-dts-aspect-brand-"));
  try {
    const typesDir = join(dir, "src", "@scriptc", "types");
    const libDir = join(dir, "src", "lib");
    const appDir = join(dir, "src", "app");
    await mkdir(typesDir, { recursive: true });
    await mkdir(libDir, { recursive: true });
    await mkdir(appDir, { recursive: true });

    // 1. Hand-written @scriptc/types/index.d.ts with NO trailing `export {};`
    await writeFile(
      join(typesDir, "index.d.ts"),
      `export type Int32 = number;
export type NoThrow<T> = T;
export type CheckFree<T> = T;
declare const ASPECT_BRAND: unique symbol;
export type WithAspect<T, A extends string> = T & { readonly [ASPECT_BRAND]: { readonly [K in A]: true } };
export type NonNegative<T = Int32> = WithAspect<T, "NonNegative">;
export type NonZero<T = Int32> = WithAspect<T, "NonZero">;
export type Sorted<T = Int32Array> = WithAspect<T, "Sorted">;
`,
    );

    // 2. JS-backed .d.ts with an unexported `declare const LOCAL_BRAND: unique symbol` (no `export {};`)
    // and a type-only exported `TYPE_ONLY_BRAND`.
    await writeFile(join(libDir, "brands.js"), `export function runtimeSeed() { return 7; }\n`);
    await writeFile(
      join(libDir, "brands.d.ts"),
      `export declare function runtimeSeed(): number;
declare const LOCAL_BRAND: unique symbol;
declare const TYPE_ONLY_BRAND: unique symbol;
export type { TYPE_ONLY_BRAND };
export type JsModulePhantom<T> = T & {
  readonly [LOCAL_BRAND]: { readonly Sorted: true };
  readonly [TYPE_ONLY_BRAND]?: true;
};
`,
    );

    const entry = join(appDir, "kernels.ts");
    const outLl = join(dir, "kernels.ll");
    await writeFile(
      entry,
      `import type { CheckFree, Int32, NonNegative, NonZero, NoThrow, Sorted, WithAspect } from "../@scriptc/types/index.d.ts";
import { runtimeSeed, type JsModulePhantom } from "../lib/brands.js";

type DenseSortedI32 = Sorted<Int32Array>;

function isDenseSorted(arr: Int32Array): arr is DenseSortedI32 {
  const n: Int32 = arr.length | 0;
  return n < 2 || (arr[0] | 0) <= (arr[(n - 1) | 0] | 0);
}

function isNonNeg(x: Int32): x is NonNegative<Int32> {
  return x >= 0;
}

function readSortedHead(csrHead: DenseSortedI32, idx: NonNegative<Int32>): CheckFree<NoThrow<Int32>> {
  return csrHead[idx] | 0;
}

function readPhantomBytes(buf: JsModulePhantom<Uint8Array>): NoThrow<Int32> {
  return buf[0] | 0;
}

function sumNonNegArr(xs: readonly NonNegative<Int32>[]): NoThrow<Int32> {
  let acc: Int32 = 0;
  for (let i: Int32 = 0; i < (xs.length | 0); i = (i + 1) | 0) {
    acc = (acc + (xs[i] ?? 0)) | 0;
  }
  return acc;
}

export function stepKernel(
  raw: Int32Array,
  bytes: Uint8Array,
  i: NonNegative<Int32>,
  delta: WithAspect<Int32, "NonZero">,
): NoThrow<NonNegative<Int32>> {
  let total: Int32 = (readPhantomBytes(bytes as JsModulePhantom<Uint8Array>) + (runtimeSeed() | 0)) | 0;
  if (isDenseSorted(raw) && raw.length > i) {
    total = (total + readSortedHead(raw, i)) | 0;
  }
  const arr: NonNegative<Int32>[] = [i];
  const res: Int32 = (total + sumNonNegArr(arr) + delta) | 0;
  return isNonNeg(res) ? res : (0 as never);
}
`,
    );

    const llRes = await compile(entry, {
      outDir: dir,
      outPath: outLl,
      outputKind: "llvm",
      keepExports: true,
    });
    expect(
      llRes.ok,
      llRes.ok ? "" : llRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
    ).toBe(true);
    const ll = await readFile(outLl, "utf8");
    expect(ll).toContain("define i32 @stepKernel(ptr %a0, ptr %a1, i32 %a2, i32 %a3)");

    // Negative 1: float written into NonNegative<Int32> is still caught by SC7002.
    const badFloatEntry = join(appDir, "bad-float.ts");
    await writeFile(
      badFloatEntry,
      `import type { Int32, NonNegative } from "../@scriptc/types/index.d.ts";
export function badFloat(): NonNegative<Int32> {
  const x: NonNegative<Int32> = 1.5 as any;
  return x;
}
`,
    );
    const badFloatRes = await compile(badFloatEntry, {
      outDir: dir,
      outPath: join(dir, "bad-float.ir.json"),
      outputKind: "ir",
      keepExports: true,
    });
    expect(badFloatRes.ok).toBe(false);
    if (!badFloatRes.ok) {
      expect(badFloatRes.diagnostics.some((d) => d.code === "SC7002")).toBe(true);
    }

    // Negative 2: JS-backed `export declare const REAL: unique symbol` refuses static TypedArray branding with SC2022.
    await writeFile(join(libDir, "real-sym.js"), `export const REAL_SYM = Symbol("real");\n`);
    await writeFile(
      join(libDir, "real-sym.d.ts"),
      `export declare const REAL_SYM: unique symbol;
export type RuntimeTagged<T = Int32Array> = T & { readonly [REAL_SYM]: { readonly Tag: true } };
`,
    );
    const badSymEntry = join(appDir, "bad-sym.ts");
    await writeFile(
      badSymEntry,
      `import type { RuntimeTagged } from "../lib/real-sym.js";
type LocalTagged = RuntimeTagged<Int32Array>;
function isTagged(a: Int32Array): a is LocalTagged { return a.length >= 0; }
function inner(a: LocalTagged): number { return a[0] ?? 0; }
export function outer(a: Int32Array): number { return isTagged(a) ? inner(a) : 0; }
`,
    );
    const badSymRes = await compile(badSymEntry, {
      outDir: dir,
      outPath: join(dir, "bad-sym.ir.json"),
      outputKind: "ir",
      keepExports: true,
      tier: "static-only",
    });
    expect(badSymRes.ok).toBe(false);
    if (!badSymRes.ok) {
      expect(
        badSymRes.diagnostics.some((d) => d.code === "SC2022" && d.message.includes("REAL_SYM")),
      ).toBe(true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concrete and branded value-contract type aliases (Utf8ByteCount, NonNegSlabLen, overloaded brand constructors) unbox to i32 and enforce SC7002/SC7006", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-contract-type-aliases-"));
  try {
    const typesDir = join(dir, "src", "@scriptc", "types");
    const codecDir = join(dir, "src", "codec");
    const appDir = join(dir, "src", "app");
    await mkdir(typesDir, { recursive: true });
    await mkdir(codecDir, { recursive: true });
    await mkdir(appDir, { recursive: true });

    await writeFile(
      join(typesDir, "index.d.ts"),
      `export type Int32 = number;
export type UInt64 = bigint;
export type NoThrow<T> = T;
export type CheckFree<T> = T;
export type Immutable<T> = Readonly<T>;
declare const ASPECT_BRAND: unique symbol;
export type WithAspect<T, A extends string> = T & { readonly [ASPECT_BRAND]: { readonly [K in A]: true } };
export type NonNegative<T = Int32> = WithAspect<T, "NonNegative">;
export type NonZero<T = Int32> = WithAspect<T, "NonZero">;
`,
    );

    // Module A exports branded Int32 aliases + single-overload brand constructor
    await writeFile(
      join(codecDir, "utf8.ts"),
      `import type { CheckFree, Int32, NonNegative, NoThrow } from "../@scriptc/types/index.d.ts";

export type Utf8ByteCount = Int32 & { readonly __brand: "Utf8ByteCount" };
export type NonNegSlabLen = NonNegative<Int32>;
export type SlabCounts = readonly NonNegSlabLen[];

function asUtf8ByteCount(n: Int32): Utf8ByteCount;
function asUtf8ByteCount(n: Int32): number {
  return n;
}

export function utf8ByteLen(text: string): CheckFree<NoThrow<Utf8ByteCount>> {
  const n: Int32 = text.length | 0;
  return asUtf8ByteCount(n);
}

function asNonNegSlabLen(n: Int32): NonNegSlabLen;
function asNonNegSlabLen(n: Int32): number {
  return n;
}

export { asUtf8ByteCount };

export function clampSlabLen(raw: Int32): NoThrow<NonNegSlabLen> {
  const c: Int32 = raw < 0 ? 0 : raw;
  return asNonNegSlabLen(c);
}
`,
    );

    // Module B does NOT import @scriptc/types directly — only imports aliases from codec/utf8.ts
    const entry = join(appDir, "consumer.ts");
    const outLl = join(dir, "consumer.ll");
    await writeFile(
      entry,
      `import {
  asUtf8ByteCount,
  clampSlabLen,
  utf8ByteLen,
  type NonNegSlabLen,
  type SlabCounts,
  type Utf8ByteCount,
} from "../codec/utf8.js";

type PosByteCount = Utf8ByteCount & { readonly __pos: true };

function isPosByteCount(n: Utf8ByteCount): n is PosByteCount {
  return n > 0;
}

interface SizedItem {
  byteSize(): Utf8ByteCount;
}

class AsciiAtom implements SizedItem {
  readonly bytes: Utf8ByteCount;
  constructor(s: string) {
    this.bytes = utf8ByteLen(s);
  }
  byteSize(): Utf8ByteCount {
    return this.bytes;
  }
}

function sumSlabCounts(counts: SlabCounts): Utf8ByteCount {
  let acc: Utf8ByteCount = asUtf8ByteCount(0);
  for (let i = 0; i < counts.length; i = (i + 1) | 0) {
    acc = asUtf8ByteCount((acc + (counts[i] ?? 0)) | 0);
  }
  return acc;
}

export function totalSlabBytes(
  a: string,
  extra: NonNegSlabLen,
): Utf8ByteCount {
  const atom: SizedItem = new AsciiAtom(a);
  const rawAtomBytes: Utf8ByteCount = atom.byteSize();
  const pos: Utf8ByteCount = isPosByteCount(rawAtomBytes) ? rawAtomBytes : asUtf8ByteCount(0);
  const arr: NonNegSlabLen[] = [extra];
  return asUtf8ByteCount((pos + sumSlabCounts(arr)) | 0);
}

export function runSample(s: string): number {
  const len = clampSlabLen(s.length | 0);
  return totalSlabBytes(s, len);
}
`,
    );

    const llRes = await compile(entry, {
      outDir: dir,
      outPath: outLl,
      outputKind: "llvm",
      keepExports: true,
    });
    expect(
      llRes.ok,
      llRes.ok ? "" : llRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
    ).toBe(true);
    const ll = await readFile(outLl, "utf8");
    expect(ll).toContain("define i32 @totalSlabBytes(ptr %a0, i32 %a1)");

    // Negative 1: float stored into Utf8ByteCount in cross-module consumer (without direct @scriptc/types import) fails SC7002.
    const badFloatConsumer = join(appDir, "bad-consumer.ts");
    await writeFile(
      badFloatConsumer,
      `import type { Utf8ByteCount } from "../codec/utf8.js";
export function badCount(): Utf8ByteCount {
  const c: Utf8ByteCount = 1.5 as any;
  return c;
}
`,
    );
    const badRes1 = await compile(badFloatConsumer, {
      outDir: dir,
      outPath: join(dir, "bad1.ir.json"),
      outputKind: "ir",
      keepExports: true,
    });
    expect(badRes1.ok).toBe(false);
    if (!badRes1.ok) {
      expect(badRes1.diagnostics.some((d) => d.code === "SC7002")).toBe(true);
    }

    // Negative 2: lying single-overload brand constructor taking unnarrowed number fails SC7002.
    const badOverload = join(appDir, "bad-overload.ts");
    await writeFile(
      badOverload,
      `import type { Utf8ByteCount } from "../codec/utf8.js";
function forgeCount(n: number): Utf8ByteCount;
function forgeCount(n: number): number {
  return n;
}
export function leak(x: number): Utf8ByteCount {
  return forgeCount(x);
}
`,
    );
    const badRes2 = await compile(badOverload, {
      outDir: dir,
      outPath: join(dir, "bad2.ir.json"),
      outputKind: "ir",
      keepExports: true,
    });
    expect(badRes2.ok).toBe(false);
    if (!badRes2.ok) {
      expect(badRes2.diagnostics.some((d) => d.code === "SC7002")).toBe(true);
    }

    // Negative 3: 2D array over an Int32[] alias (`SlabCounts[]`) and generic type-parameter intersection (`T & Int32`) still fail SC7006.
    const badPositions = join(appDir, "bad-positions.ts");
    await writeFile(
      badPositions,
      `import type { Int32 } from "../@scriptc/types/index.d.ts";
import type { SlabCounts } from "../codec/utf8.js";
import type { Utf8ByteCount } from "../codec/utf8.js";
type Sneaky<T> = T & Int32;
export function bad2d(xs: SlabCounts[], y: Sneaky<number>, raw: number): number {
  const forged = raw as Utf8ByteCount;
  return xs.length + y + forged;
}
`,
    );
    const badRes3 = await compile(badPositions, {
      outDir: dir,
      outPath: join(dir, "bad3.ir.json"),
      outputKind: "ir",
      keepExports: true,
    });
    expect(badRes3.ok).toBe(false);
    if (!badRes3.ok) {
      expect(badRes3.diagnostics.filter((d) => d.code === "SC7006").length).toBeGreaterThanOrEqual(
        3,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("multi-overload Int32 signatures and optional-overload defaulted Int32 parameters propagate soundly and enforce SC7002", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-overload-int32-"));
  try {
    const typesDir = join(dir, "src", "@scriptc", "types");
    await mkdir(typesDir, { recursive: true });
    await writeFile(
      join(typesDir, "index.d.ts"),
      `export type Int32 = number;
declare const ASPECT_BRAND: unique symbol;
export type WithAspect<T, A extends string> = T & { readonly [ASPECT_BRAND]: { readonly [K in A]: true } };
export type NonNegative<T = Int32> = WithAspect<T, "NonNegative">;
`,
    );

    const entry = join(dir, "src", "multi.ts");
    const outLl = join(dir, "multi.ll");
    await writeFile(
      entry,
      `import type { Int32, NonNegative } from "./@scriptc/types/index.d.ts";

export function slotBits(chunks: Int32, first: NonNegative<number>, last: NonNegative<number>): Int32;
export function slotBits(chunks: Int32, first: Int32, last: Int32): Int32;
export function slotBits(chunks: Int32, first: Int32, last: Int32): Int32 {
  return chunks <= 64 || last - first === chunks - 1 ? 0 : (chunks << 1) | 0;
}

export function fmtFlags(label: string, flags?: Int32): string;
export function fmtFlags(label: string, flags: Int32 = 0): string {
  return label + String(flags);
}

export function runValid(u32: Uint32Array): Int32 {
  const fk = (u32[0] ?? 0) >>> 16;
  const lk = (u32[1] ?? 0) >>> 16;
  const s = fmtFlags("ok") + fmtFlags(" explicit", 3);
  return (slotBits(128, fk as NonNegative<number>, lk as NonNegative<number>) + s.length) | 0;
}
`,
    );
    const res = await compile(entry, {
      outDir: dir,
      outPath: outLl,
      outputKind: "llvm",
      keepExports: true,
    });
    expect(
      res.ok,
      res.ok ? "" : res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
    ).toBe(true);
    const ll = await readFile(outLl, "utf8");
    expect(ll).toContain("define i32 @slotBits(i32 %a0, i32 %a1, i32 %a2)");

    // Negative: passing non-Int32 float via multi-overload fails SC7002
    const bad = join(dir, "src", "bad.ts");
    await writeFile(
      bad,
      `import { slotBits } from "./multi.js";
import type { NonNegative } from "./@scriptc/types/index.d.ts";
export function badCall(): number {
  return slotBits(128, 1.5 as NonNegative<number>, 2.5 as NonNegative<number>);
}
`,
    );
    const badRes = await compile(bad, {
      outDir: dir,
      outPath: join(dir, "bad.ir.json"),
      outputKind: "ir",
      keepExports: true,
    });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.diagnostics.some((d) => d.code === "SC7002")).toBe(true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
