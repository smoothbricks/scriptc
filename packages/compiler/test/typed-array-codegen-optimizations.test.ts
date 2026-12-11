import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { compile, deserializeModule, emitLlvmModule } from "../src/index.js";

const REPO_ROOT = join(import.meta.dirname, "../../..");

async function linkScriptcTypes(dir: string): Promise<void> {
  const scope = join(dir, "node_modules", "@scriptc");
  await mkdir(scope, { recursive: true });
  await symlink(join(REPO_ROOT, "packages", "types"), join(scope, "types"), "dir");
}

function extractInternalFn(ll: string, name: string): string {
  const re = new RegExp(`^define internal [^\\n]*@sc_b?f_${name}(?:\\.i32)?\\([^]*?^\\}`, "m");
  const m = re.exec(ll);
  if (!m) throw new Error(`missing internal function ${name}`);
  return m[0];
}

test("non-ASan builds omit sanitize_address while sanitized builds preserve it, and typed-array codegen eliminates redundant extensions, FP guards, and provably-safe bounds checks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-ta-codegen-opt-"));
  try {
    await linkScriptcTypes(dir);
    const entry = join(dir, "main.ts");
    const source = `import type { Int32 } from "@scriptc/types";

export function hashSliceSafe(buf: Uint8Array, off: Int32, len: Int32): Int32 {
  const bufLen: Int32 = buf.length | 0;
  const end: Int32 = (off + len) | 0;
  if (off < 0 || len < 0 || end > bufLen || end < off) return -1;
  let h: Int32 = 0;
  for (let i: Int32 = off; i < end; i = (i + 1) | 0) {
    h = (((h * 31) | 0) + (buf[i] ?? 0)) | 0;
  }
  return h;
}

export function hashSliceNegativeOff(buf: Uint8Array, off: Int32, len: Int32): Int32 {
  const bufLen: Int32 = buf.length | 0;
  const end: Int32 = (off + len) | 0;
  // Negative control: missing \`off < 0\` check, so \`i\` can be negative and MUST keep bounds checks.
  if (len < 0 || end > bufLen || end < off) return -1;
  let h: Int32 = 0;
  for (let i: Int32 = off; i < end; i = (i + 1) | 0) {
    h = (((h * 31) | 0) + (buf[i] ?? 0)) | 0;
  }
  return h;
}

export function hashSliceOffByOne(buf: Uint8Array, off: Int32, len: Int32): Int32 {
  const bufLen: Int32 = buf.length | 0;
  const end: Int32 = (off + len) | 0;
  // Negative control: \`i + 1\` can reach \`bufLen\`, so MUST keep bounds checks.
  if (off < 0 || len < 0 || end > bufLen || end < off) return -1;
  let h: Int32 = 0;
  for (let i: Int32 = off; i < end; i = (i + 1) | 0) {
    h = (((h * 31) | 0) + (buf[(i + 1) | 0] ?? 0)) | 0;
  }
  return h;
}

export function scanFramedRecords(buf: Uint8Array, start: Int32, limit: Int32): Int32 {
  const len: Int32 = buf.length | 0;
  let pos: Int32 = start;
  const end: Int32 = limit < len ? limit : len;
  let acc: Int32 = 0;
  while (pos < end) {
    const entryEnd: Int32 = (pos + 4) | 0;
    if (entryEnd < pos || entryEnd > end) break;
    const b0: Int32 = (buf[pos] ?? 0) | 0;
    const b1: Int32 = (buf[(pos + 1) | 0] ?? 0) | 0;
    const bodyLen: Int32 = (b0 | (b1 << 8)) | 0;
    const bodyEnd: Int32 = (entryEnd + bodyLen) | 0;
    const nextAt: Int32 = (bodyEnd + 2) | 0;
    if (bodyEnd < entryEnd || nextAt < bodyEnd || nextAt > end) break;
    let i: Int32 = entryEnd;
    while (i < bodyEnd) {
      acc = (acc + (buf[i] ?? 0)) | 0;
      i = (i + 1) | 0;
    }
    pos = nextAt;
  }
  return acc;
}

export function readOnlyLookup(buf: Uint8Array, idx: Int32): Int32 {
  return (buf[idx] ?? -1) | 0;
}

export function copyIntoBuffer(dst: Uint8Array, src: Uint8Array, count: Int32): Int32 {
  const n: Int32 = count < (src.length | 0) ? count : (src.length | 0);
  const limit: Int32 = n < (dst.length | 0) ? n : (dst.length | 0);
  let sum: Int32 = 0;
  for (let i: Int32 = 0; i < limit; i = (i + 1) | 0) {
    const v: Int32 = (src[i] ?? 0) | 0;
    dst[i] = v;
    sum = (sum + v) | 0;
  }
  return sum;
}

export function byteRangeEquals(
  a: Uint8Array,
  aOff: Int32,
  b: Uint8Array,
  bOff: Int32,
  count: Int32,
): Int32 {
  const lenA: Int32 = a.length | 0;
  const lenB: Int32 = b.length | 0;
  const endA: Int32 = (aOff + count) | 0;
  const endB: Int32 = (bOff + count) | 0;
  if (aOff < 0 || bOff < 0 || count < 0 || endA > lenA || endA < aOff || endB > lenB || endB < bOff) {
    return 0;
  }
  for (let i: Int32 = 0; i < count; i = (i + 1) | 0) {
    if (((a[(aOff + i) | 0] ?? 0) | 0) !== ((b[(bOff + i) | 0] ?? 0) | 0)) return 0;
  }
  return 1;
}

export function unsignedCompare(x: number, y: number): Int32 {
  return (x >>> 0) < (y >>> 0) ? 1 : 0;
}

// Edge-case verification: empty, single-byte, wrapped Int32 overflow, aliased/overlapping buffers, framed records.
const empty = new Uint8Array(0);
const one = new Uint8Array([42]);
const data = new Uint8Array([3, 0, 0, 0, 10, 20, 30, 0, 0, 2, 0, 0, 0, 5, 7, 0, 0]);
const alias = data.subarray(4, 10);
const scratch = new Uint8Array(16);
for (let i = 0; i < 8; i++) scratch[i] = i + 1;
const overlappingDst = scratch.subarray(2, 10);
const overlappingSrc = scratch.subarray(0, 8);
const copySum = copyIntoBuffer(overlappingDst, overlappingSrc, 6);

const lines = [
  hashSliceSafe(empty, 0, 0),
  hashSliceSafe(empty, 0, 1),
  hashSliceSafe(one, 0, 1),
  hashSliceSafe(data, 4, 3),
  hashSliceSafe(data, -1, 2),
  hashSliceSafe(data, 0, -1),
  hashSliceSafe(data, 2147483640, 16),
  hashSliceSafe(data, 2147483647, 1),
  hashSliceNegativeOff(data, -2, 5),
  hashSliceOffByOne(data, 0, data.length | 0),
  scanFramedRecords(empty, 0, 0),
  scanFramedRecords(data, 0, data.length | 0),
  scanFramedRecords(data, 0, 5),
  scanFramedRecords(data, -2, data.length | 0),
  readOnlyLookup(empty, 0),
  readOnlyLookup(one, 0),
  readOnlyLookup(one, -1),
  readOnlyLookup(one, 1),
  copySum,
  scratch[2] ?? -1,
  scratch[7] ?? -1,
  byteRangeEquals(data, 4, alias, 0, 3),
  byteRangeEquals(data, 4, alias, 1, 3),
  byteRangeEquals(data, 2147483640, alias, 0, 16),
  unsignedCompare(1, 2),
  unsignedCompare(-1, 1),
];
console.log(lines.join(","));
`;
    await writeFile(entry, source);

    // 1. Direct emitLlvmModule (default non-ASan vs explicit sanitizeAttributes: true)
    const irPath = join(dir, "main.ir.json");
    const irRes = await compile(entry, {
      outDir: dir,
      outPath: irPath,
      outputKind: "ir",
      keepExports: true,
    });
    if (!irRes.ok) {
      throw new Error(irRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    }
    const mod = deserializeModule(await readFile(irPath, "utf8"));
    const directPlain = emitLlvmModule(mod, { keepExports: true, omitMain: true });
    expect(directPlain).not.toContain("sanitize_address");
    const directSan = emitLlvmModule(mod, {
      keepExports: true,
      omitMain: true,
      sanitizeAttributes: true,
    });
    expect(directSan).toMatch(/^attributes #0 = \{ sanitize_address /m);

    // 2. compile(..., outputKind: "llvm") non-ASan vs ASan
    const llPath = join(dir, "main.ll");
    const llRes = await compile(entry, {
      outDir: dir,
      outPath: llPath,
      outputKind: "llvm",
      keepExports: true,
      optimization: "speed",
    });
    if (!llRes.ok) {
      throw new Error(llRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    }
    const ll = await readFile(llPath, "utf8");
    expect(ll).not.toContain("sanitize_address");

    const sanLlPath = join(dir, "main.san.ll");
    const sanRes = await compile(entry, {
      outDir: dir,
      outPath: sanLlPath,
      outputKind: "llvm",
      keepExports: true,
      sanitize: true,
    });
    if (!sanRes.ok) {
      throw new Error(sanRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    }
    const sanLl = await readFile(sanLlPath, "utf8");
    expect(sanLl).toMatch(/^attributes #0 = \{ sanitize_address /m);

    // 3. hashSliceSafe: proven in-bounds via buf.length | 0 + difference-chain + wrapped-sum wrap check
    const hashSafe = extractInternalFn(ll, "hashSliceSafe");
    expect(hashSafe).toMatch(/^define internal i32 @sc_bf_hashSliceSafe\.i32\(ptr readonly %/m);
    expect(hashSafe).not.toContain("bytes.index.invalid");
    expect(hashSafe).not.toContain("bytes.version.done");
    expect(hashSafe).toMatch(/icmp sgt i32 /);

    // 4. Negative controls: missing lower bound (off < 0) and off-by-one (i + 1) MUST keep bounds checks
    const hashNegOff = extractInternalFn(ll, "hashSliceNegativeOff");
    expect(hashNegOff).toMatch(
      /^define internal i32 @sc_bf_hashSliceNegativeOff\.i32\(ptr readonly %/m,
    );
    expect(hashNegOff).toContain("bytes.index.invalid");

    const hashOffByOne = extractInternalFn(ll, "hashSliceOffByOne");
    expect(hashOffByOne).toMatch(
      /^define internal i32 @sc_bf_hashSliceOffByOne\.i32\(ptr readonly %/m,
    );
    expect(hashOffByOne).toContain("bytes.index.invalid");

    // 5. scanFramedRecords: integer loop-version guards (zero fcmp ole double), 32-bit comparisons, readonly param
    const scanFn = extractInternalFn(ll, "scanFramedRecords");
    expect(scanFn).toMatch(/^define internal i32 @sc_bf_scanFramedRecords\.i32\(ptr readonly %/m);
    expect(scanFn).not.toContain("fcmp ole double");
    expect(scanFn).toMatch(/icmp slt i32 /);

    // 6. readOnlyLookup: header hoisted at entry for %bytes.idxOr.* and parameter marked readonly
    const lookupFn = extractInternalFn(ll, "readOnlyLookup");
    expect(lookupFn).toMatch(/^define internal i32 @sc_bf_readOnlyLookup\.i32\(ptr readonly %/m);
    const lookupEntry = lookupFn.split("bytes.index.valid")[0]!;
    // Both length (field 1) and data pointer (field 3) hoisted before bounds branch.
    expect(lookupEntry).toContain("getelementptr inbounds %ScrBytes, ptr");
    expect(lookupEntry).toContain(", i64 0, i32 1");
    expect(lookupEntry).toContain(", i64 0, i32 3");

    // 7. copyIntoBuffer: src is readonly, dst is NOT readonly
    const copyFn = extractInternalFn(ll, "copyIntoBuffer");
    expect(copyFn).toMatch(
      /^define internal i32 @sc_bf_copyIntoBuffer\.i32\(ptr %p_[^,]+, ptr readonly %p_[^,]+, i32 %p_/m,
    );

    // 8. byteRangeEquals: both buffers readonly, no trunc+add i32+sext inside fast loop
    const eqFn = extractInternalFn(ll, "byteRangeEquals");
    expect(eqFn).toMatch(
      /^define internal i32 @sc_bf_byteRangeEquals\.i32\(ptr readonly %p_[^,]+, i32 %p_[^,]+, ptr readonly %p_[^,]+, i32 %p_[^,]+, i32 %p_/m,
    );

    // 9. unsignedCompare: 32-bit unsigned icmp ult i32 directly
    const ucmpFn = extractInternalFn(ll, "unsignedCompare");
    expect(ucmpFn).toMatch(/icmp ult i32 /);

    // 10. End-to-end differential execution against Node
    const binPath = join(dir, "main-bin");
    const binRes = await compile(entry, {
      outDir: dir,
      outPath: binPath,
      outputKind: "exe",
      optimization: "speed",
    });
    if (!binRes.ok) {
      throw new Error(binRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    }
    const nodeOut = execFileSync(process.execPath, [entry], { encoding: "utf8" });
    const nativeOut = execFileSync(binPath, [], { encoding: "utf8" });
    expect(nativeOut).toBe(nodeOut);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
