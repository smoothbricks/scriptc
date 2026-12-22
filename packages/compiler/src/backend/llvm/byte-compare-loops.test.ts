import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { compile } from "../../index.js";

async function compileLlvm(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-bcmp-ll-"));
  try {
    const entry = join(dir, "main.ts");
    const out = join(dir, "main.ll");
    await writeFile(entry, source, "utf8");
    const res = await compile(entry, { outDir: dir, outPath: out, outputKind: "llvm" });
    if (!res.ok) {
      throw new Error(res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    }
    return await readFile(out, "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function compileAndRun(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-bcmp-exe-"));
  try {
    const entry = join(dir, "main.ts");
    const out = join(dir, "main");
    await writeFile(entry, source, "utf8");
    const res = await compile(entry, { outDir: dir, outPath: out });
    if (!res.ok) {
      throw new Error(res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    }
    return execFileSync(out, { encoding: "utf8" }).trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("lowers proven-in-bounds ASCII string and Uint8Array equality loops to @memcmp and preserves exact semantics", async () => {
  const source = `
function matchAsciiSlice(kb: Uint8Array, pOff: number, key: string, kPos: number, len: number): number {
  const po = pOff | 0;
  const kp = kPos | 0;
  const n = len | 0;
  if (n <= 0) return 1;
  if (po < 0 || ((po + n) | 0) > kb.length) return 0;
  if (kp < 0 || ((kp + n) | 0) > key.length) return 0;
  for (let i = 0; i < n; i = (i + 1) | 0) {
    const c = key.charCodeAt((kp + i) | 0) | 0;
    if ((c & ~0x7f) !== 0) return -1;
    if (c !== (kb[(po + i) | 0] | 0)) return 0;
  }
  return 1;
}

function matchBytesSlice(a: Uint8Array, aOff: number, b: Uint8Array, bOff: number, len: number): number {
  const ao = aOff | 0;
  const bo = bOff | 0;
  const n = len | 0;
  if (n <= 0) return 1;
  if (ao < 0 || ((ao + n) | 0) > a.length) return 0;
  if (bo < 0 || ((bo + n) | 0) > b.length) return 0;
  for (let i = 0; i < n; i = (i + 1) | 0) {
    if (a[(ao + i) | 0] !== b[(bo + i) | 0]) return 0;
  }
  return 1;
}

function bytes32Eq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== 32 || b.length !== 32) return false;
  for (let i = 0; i < 32; i = (i + 1) | 0) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function main(): void {
  const kb = new Uint8Array(64);
  const kb2 = new Uint8Array(64);
  const s = "prefix:packages/4-devtools/mod-0/src/file-0.ts:suffix";
  for (let i = 0; i < s.length; i = (i + 1) | 0) {
    kb[i + 3] = s.charCodeAt(i);
    kb2[i + 5] = s.charCodeAt(i);
  }
  const d1 = new Uint8Array(32);
  const d2 = new Uint8Array(32);
  for (let i = 0; i < 32; i = (i + 1) | 0) {
    d1[i] = (i * 7 + 1) & 0xff;
    d2[i] = (i * 7 + 1) & 0xff;
  }
  const rEq = matchAsciiSlice(kb, 10, s, 7, 39);
  const rDiff = matchAsciiSlice(kb, 10, "prefix:packages/4-devtools/mod-0/src/file-9.ts:suffix", 7, 39);
  const rUtf = matchAsciiSlice(kb, 10, "prefix:packages/4-devtools/mod-0/src/file-é.ts:suffix", 7, 39);
  const rZero = matchAsciiSlice(kb, 10, s, 7, 0);
  const rBytesEq = matchBytesSlice(kb, 10, kb2, 12, 39);
  kb2[12 + 38] = 0;
  const rBytesDiff = matchBytesSlice(kb, 10, kb2, 12, 39);
  const r32Eq = bytes32Eq(d1, d2);
  d2[31] = 255;
  const r32Diff = bytes32Eq(d1, d2);
  console.log([rEq, rDiff, rUtf, rZero, rBytesEq, rBytesDiff, r32Eq ? 1 : 0, r32Diff ? 1 : 0].join(","));
}
main();
`;
  const llvm = await compileLlvm(source);
  const fnAscii = llvm.match(/define internal i32 @sc_bf_matchAsciiSlice\.i32[\s\S]*?\n\}/)?.[0] ?? "";
  const fnBytes = llvm.match(/define internal i32 @sc_bf_matchBytesSlice\.i32[\s\S]*?\n\}/)?.[0] ?? "";
  const fn32 = llvm.match(/define internal i1 @sc_bf_bytes32Eq[\s\S]*?\n\}/)?.[0] ?? "";

  expect(fnAscii).toContain("call i32 @memcmp(");
  expect(fnBytes).toContain("call i32 @memcmp(");
  expect(fn32).toContain("call i32 @memcmp(");
  expect(llvm).toContain("!range !{i8 0, i8 128}");

  const output = await compileAndRun(source);
  expect(output).toBe("1,0,-1,1,1,0,1,0");
}, 30_000);

test("does not lower byte-compare loops to @memcmp when a non-ASCII-dead guard or signed view is present", async () => {
  const source = `
function matchLowerOnly(kb: Uint8Array, key: string, n: number): number {
  const len = n | 0;
  if (len <= 0 || len > kb.length || len > key.length) return 0;
  for (let i = 0; i < len; i = (i + 1) | 0) {
    const c = key.charCodeAt(i) | 0;
    if (c >= 65) return -1;
    if (c !== (kb[i] | 0)) return 0;
  }
  return 1;
}

function matchSignedI8(a: Int8Array, b: Int8Array): boolean {
  if (a.length !== 16 || b.length !== 16) return false;
  for (let i = 0; i < 16; i = (i + 1) | 0) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function main(): void {
  const kb = new Uint8Array(4);
  kb[0] = 48; kb[1] = 49; kb[2] = 65; kb[3] = 51;
  const s1 = new Int8Array(16);
  const s2 = new Int8Array(16);
  console.log(matchLowerOnly(kb, "01A3", 4), matchSignedI8(s1, s2));
}
main();
`;
  const llvm = await compileLlvm(source);
  const fnLower = llvm.match(/define internal i32 @sc_bf_matchLowerOnly\.i32[\s\S]*?\n\}/)?.[0] ?? "";
  const fnI8 = llvm.match(/define internal i1 @sc_bf_matchSignedI8[\s\S]*?\n\}/)?.[0] ?? "";

  expect(fnLower).not.toContain("@memcmp(");
  expect(fnI8).not.toContain("@memcmp(");
  expect(fnLower).toContain("!range !{i8 0, i8 128}");

  const output = await compileAndRun(source);
  expect(output).toBe("-1 true");
}, 30_000);
