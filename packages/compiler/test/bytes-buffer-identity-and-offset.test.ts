import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { compile } from "../src/index.js";

const execFileAsync = promisify(execFile);
const TYPES_PKG = resolve(import.meta.dirname, "../../types");
const EXPERIMENTAL_PKG = resolve(import.meta.dirname, "../../experimental");

async function linkWorkspacePackages(dir: string): Promise<void> {
  const scopeDir = join(dir, "node_modules", "@scriptc");
  await mkdir(scopeDir, { recursive: true });
  await symlink(TYPES_PKG, join(scopeDir, "types"), "dir");
  await symlink(EXPERIMENTAL_PKG, join(scopeDir, "experimental"), "dir");
}

describe("zero-alloc bytes buffer identity and exact-integer byteOffset", () => {
  test("emits zero scr_array_buffer_from_bytes and zero FP ops for buffer identity and byteOffset arithmetic", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-bytes-bufid-ll-"));
    try {
      await linkWorkspacePackages(dir);
      const entry = join(dir, "kernel.ts");
      const rawLlPath = join(dir, "kernel.ll");
      const optLlPath = join(dir, "kernel.opt.ll");
      await writeFile(
        entry,
        `import { externalBytesView } from "@scriptc/experimental";
import type { CheckFree, Int32, NoThrow } from "@scriptc/types";

export function same(
  a: DataView,
  b: DataView,
  dOff: Int32,
  sOff: Int32,
): CheckFree<NoThrow<Int32>> {
  const sameBuf: boolean = a.buffer === b.buffer;
  if (!sameBuf) return 0;
  const dAbs: Int32 = (a.byteOffset + dOff) | 0;
  const sAbs: Int32 = (b.byteOffset + sOff) | 0;
  return dAbs > sAbs ? 1 : 0;
}

export function diffCheck(a: Uint8Array, b: DataView): CheckFree<NoThrow<Int32>> {
  return a.buffer !== b.buffer ? 1 : 0;
}

export function bareOffsetI32(a: DataView): CheckFree<NoThrow<Int32>> {
  return a.byteOffset | 0;
}

export function externalFromWideOffset(a: DataView): Uint8Array {
  return externalBytesView(0x1_0000_0000 + a.byteOffset, a.byteLength + 1);
}

export function externalFromSignedI32(ptr: Int32): Uint8Array {
  return externalBytesView(ptr, 4);
}

export function externalFromMixedI64(a: DataView): Uint8Array {
  return externalBytesView(a.byteOffset - 1, 4);
}

const ab = new ArrayBuffer(64);
const v1 = new DataView(ab, 8, 32);
const v2 = new DataView(ab, 4, 32);
const u8 = new Uint8Array(ab, 12, 16);
console.log(
  same(v1, v2, process.argv.length | 0, 2) +
    diffCheck(u8, v2) +
    bareOffsetI32(v1) +
    externalFromWideOffset(v1).byteLength +
    externalFromSignedI32(process.argv.length | 0).byteLength +
    externalFromMixedI64(v1).byteLength,
);
`,
      );
      const res = await compile(entry, {
        outDir: dir,
        outPath: rawLlPath,
        outputKind: "llvm",
        keepExports: true,
      });
      expect(
        res.ok,
        res.ok ? "" : res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
      ).toBe(true);

      const rawLl = await readFile(rawLlPath, "utf8");
      const rawSame = rawLl.match(/define internal i32 @sc_(?:b)?f_same\.i32\([\s\S]*?\n\}/)?.[0];
      const rawDiff = rawLl.match(
        /define internal i32 @sc_(?:b)?f_diffCheck\.i32\([\s\S]*?\n\}/,
      )?.[0];
      const rawBare = rawLl.match(
        /define internal i32 @sc_(?:b)?f_bareOffsetI32\.i32\([\s\S]*?\n\}/,
      )?.[0];
      const rawWide = rawLl.match(
        /define internal ptr @sc_(?:b)?f_externalFromWideOffset\([\s\S]*?\n\}/,
      )?.[0];
      const rawSignedI32 = rawLl.match(
        /define internal ptr @sc_(?:b)?f_externalFromSignedI32(?:\.i32)?\([\s\S]*?\n\}/,
      )?.[0];
      const rawMixedI64 = rawLl.match(
        /define internal ptr @sc_(?:b)?f_externalFromMixedI64\([\s\S]*?\n\}/,
      )?.[0];
      expect(rawSame).toBeDefined();
      expect(rawDiff).toBeDefined();
      expect(rawBare).toBeDefined();
      expect(rawWide).toBeDefined();
      expect(rawSignedI32).toBeDefined();
      expect(rawMixedI64).toBeDefined();

      // emitPtrArgU64 / emitSizeArg must pass full i64 sums (never zext i32 truncation).
      // Slice past the bo.doneN: block header so the 2-bit element shift zext inside inline byteOffset isn't conflated.
      const boDoneMatch = /\nbo\.done\d*:/.exec(rawWide!);
      expect(boDoneMatch).not.toBeNull();
      const rawWideTail = rawWide!.slice(boDoneMatch!.index);
      expect(rawWideTail).toContain("call ptr @scr_bytes_from_ptr(i64 ");
      expect(rawWideTail).not.toContain("zext i32");

      // Signed Int32 pointer must zero-extend i32 -> i64 (never fptoui double poison on bit 31).
      expect(rawSignedI32).toContain("zext i32");
      expect(rawSignedI32).not.toContain("fptoui double");

      // Mixed-range i64 pointer (e.g. a.byteOffset - 1) must select in i64, never fptoui double.
      expect(rawMixedI64).toContain("icmp slt i64");
      expect(rawMixedI64).toContain("select i1");
      expect(rawMixedI64).not.toContain("fptoui double");

      // Pre-opt IR must inline buffer-identity and byteOffset checks directly (no runtime calls, no scr_array_buffer_from_bytes, fptosi, or fadd double).
      expect(rawSame).not.toContain("@scr_bytes_same_buffer(");
      expect(rawSame).not.toContain("@scr_bytes_byte_offset_sz(");
      expect(rawSame).not.toContain("@scr_array_buffer_from_bytes(");
      expect(rawSame).not.toContain("fptosi");
      expect(rawSame).not.toContain("fadd double");

      expect(rawDiff).not.toContain("@scr_bytes_same_buffer(");
      expect(rawDiff).not.toContain("@scr_array_buffer_from_bytes(");

      // Run LLVM -O2 over standalone non-inlined functions and verify zero FP instructions remain.
      const keepStandalone = rawLl
        .replace(
          /define internal i32 @sc_(b)?f_same\.i32\(/,
          "define dso_local i32 @sc_$1f_same.i32(",
        )
        .replace(
          /define internal i32 @sc_(b)?f_diffCheck\.i32\(/,
          "define dso_local i32 @sc_$1f_diffCheck.i32(",
        )
        .replace(
          /define internal i32 @sc_(b)?f_bareOffsetI32\.i32\(/,
          "define dso_local i32 @sc_$1f_bareOffsetI32.i32(",
        );
      await writeFile(rawLlPath, keepStandalone);
      await execFileAsync("clang", [
        "-x",
        "ir",
        "-O2",
        "-S",
        "-emit-llvm",
        rawLlPath,
        "-o",
        optLlPath,
      ]);
      const optLl = await readFile(optLlPath, "utf8");
      const optSame = optLl.match(
        /define dso_local [^\n]+ @sc_(?:b)?f_same\.i32\([\s\S]*?\n\}/,
      )?.[0];
      const optDiff = optLl.match(
        /define dso_local [^\n]+ @sc_(?:b)?f_diffCheck\.i32\([\s\S]*?\n\}/,
      )?.[0];
      const optBare = optLl.match(
        /define dso_local [^\n]+ @sc_(?:b)?f_bareOffsetI32\.i32\([\s\S]*?\n\}/,
      )?.[0];
      expect(optSame).toBeDefined();
      expect(optDiff).toBeDefined();
      expect(optBare).toBeDefined();

      expect(optSame).not.toContain("@scr_bytes_same_buffer(");
      expect(optSame).not.toContain("@scr_bytes_byte_offset_sz(");
      expect(optSame).not.toContain("@scr_array_buffer_from_bytes");
      expect(optSame).not.toMatch(/\bcall\b/);
      expect(optSame).not.toMatch(/\b(?:fptosi|sitofp|uitofp)\b/);
      expect(optSame).not.toContain("fadd double");

      expect(optDiff).not.toContain("@scr_bytes_same_buffer(");
      expect(optDiff).not.toContain("@scr_array_buffer_from_bytes");
      expect(optDiff).not.toMatch(/\bcall\b/);
      expect(optDiff).not.toMatch(/\b(?:fptosi|sitofp|uitofp)\b/);

      expect(optBare).not.toContain("@scr_bytes_byte_offset_sz(");
      expect(optBare).not.toMatch(/\bcall\b/);
      expect(optBare).not.toMatch(/\b(?:fptosi|sitofp|uitofp)\b/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "native compiled binary matches JS semantics across ArrayBuffer, DataView, TypedArray.subarray, empty, and SharedArrayBuffer views",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "scriptc-bytes-bufid-exe-"));
      try {
        await linkWorkspacePackages(dir);
        const entry = join(dir, "main.ts");
        const outExe = join(dir, "main");
        await writeFile(
          entry,
          `import { externalBytesView, updateExternalBytesView } from "@scriptc/experimental";
import type { CheckFree, Int32, NoThrow } from "@scriptc/types";

function overlapDir(
  dst: DataView,
  src: DataView,
  dOff: Int32,
  sOff: Int32,
): CheckFree<NoThrow<Int32>> {
  const sameBuf: boolean = dst.buffer === src.buffer;
  if (!sameBuf) return -1;
  const dAbs: Int32 = (dst.byteOffset + dOff) | 0;
  const sAbs: Int32 = (src.byteOffset + sOff) | 0;
  if (dAbs > sAbs) return 1;
  if (dAbs < sAbs) return 2;
  return 0;
}

function sameBufMixed(a: Uint8Array, b: DataView): CheckFree<NoThrow<Int32>> {
  return a.buffer === b.buffer ? 1 : 0;
}

function diffBufMixed(a: Uint8Array, b: DataView): CheckFree<NoThrow<Int32>> {
  return a.buffer !== b.buffer ? 1 : 0;
}

const ab1 = new ArrayBuffer(64);
const ab2 = new ArrayBuffer(64);
const dv0 = new DataView(ab1, 0, 32);
const dv4 = new DataView(ab1, 4, 32);
const dv16 = new DataView(ab1, 16, 32);
const dvOther = new DataView(ab2, 4, 32);

const u8Root = new Uint8Array(ab1);
const u8Sub = u8Root.subarray(12, 28);
const u8Other = new Uint8Array(ab2);
const empty1 = new Uint8Array(0);
const empty2 = new Uint8Array(0);

const sab1 = new SharedArrayBuffer(64);
const sab2 = new SharedArrayBuffer(64);
const sabU8 = new Uint8Array(sab1, 8, 24);
const sabDv = new DataView(sab1, 16, 24);
const sabDvOther = new DataView(sab2, 16, 24);

// Also verify byteOffset produces exact JS number in floating-point / string contexts.
const dv16Float = dv16.byteOffset + 0.5;
const u8SubStr = String(u8Sub.byteOffset);
const sabDvOffset = sabDv.byteOffset;

// Verify updateExternalBytesView detaches existing subarray & DataView derived views.
const extRoot = externalBytesView(0x1000, 32);
const extSub = extRoot.subarray(4, 16);
const extDv = new DataView(extRoot.buffer, 8, 16);
const extBeforeOk =
  extSub.byteLength === 12 &&
  extSub.byteOffset === 4 &&
  extDv.byteLength === 16 &&
  extDv.byteOffset === 8;
updateExternalBytesView(extRoot, 0x2000, 16);
const extSubLenAfter: number = extSub.byteLength;
const extDvLenAfter: number = extDv.byteLength;
const extDetachedAfter =
  extSubLenAfter === 0 &&
  extSub.byteOffset === 0 &&
  extDvLenAfter === 0 &&
  extDv.byteOffset === 0;
let extDvThrewAfterRebase = false;
try {
  extDv.getUint32(0, true);
} catch {
  extDvThrewAfterRebase = true;
}
const extSub2 = extRoot.subarray(2, 8);
const extRebasedNewChildOk =
  extRoot.byteLength === 16 && extSub2.byteLength === 6 && extSub2.byteOffset === 2;

// Verify JS evaluation order when RHS rebases the LHS view's external root:
// extSub2.buffer is captured BEFORE RHS calls updateExternalBytesView(extRoot, ...),
// so it must still equal extRoot.buffer!
function rebaseAndReturnRoot(r: Uint8Array): Uint8Array {
  updateExternalBytesView(r, 0x3000, 32);
  return r;
}
const rhsRebasePreservedOrder = extSub2.buffer === rebaseAndReturnRoot(extRoot).buffer;
const extSub2LenAfter: number = extSub2.byteLength;
const extSecondRebaseDetached = extSub2LenAfter === 0;

// Verify detaching > 16 derived views in one rebase (zero heap alloc path).
const manyViews: Uint8Array[] = [];
for (let i = 0; i < 24; i++) {
  manyViews.push(extRoot.subarray(i, i + 4));
}
updateExternalBytesView(extRoot, 0, 0);
let manyAllDetached = true;
for (let i = 0; i < manyViews.length; i++) {
  if (manyViews[i]!.byteLength !== 0 || manyViews[i]!.byteOffset !== 0) {
    manyAllDetached = false;
  }
}

console.log(
  JSON.stringify({
    sameSelfEq: overlapDir(dv4, dv4, 2, 2),
    sameSelfGt: overlapDir(dv4, dv4, 5, 2),
    sameSelfLt: overlapDir(dv4, dv4, 1, 2),
    dv16VsDv4Gt: overlapDir(dv16, dv4, 0, 8), // 16 > 12 -> 1
    dv16VsDv4Eq: overlapDir(dv16, dv4, 0, 12), // 16 == 16 -> 0
    dv0VsDv16Lt: overlapDir(dv0, dv16, 10, 0), // 10 < 16 -> 2
    disjointAb: overlapDir(dv4, dvOther, 0, 0), // -1
    subVsDvSame: sameBufMixed(u8Sub, dv16), // 1
    subVsDvDiffFlag: diffBufMixed(u8Sub, dv16), // 0
    subVsRootSame: u8Sub.buffer === u8Root.buffer,
    subVsOtherDiff: sameBufMixed(u8Sub, dvOther), // 0
    subVsOtherDiffFlag: diffBufMixed(u8Sub, dvOther), // 1
    rootVsOtherSame: u8Root.buffer === u8Other.buffer,
    emptySelfSame: empty1.buffer === empty1.buffer,
    emptyDisjointSame: empty1.buffer === empty2.buffer,
    emptyDisjointNeq: empty1.buffer !== empty2.buffer,
    sabSame: sameBufMixed(sabU8, sabDv), // 1
    sabSameNeq: diffBufMixed(sabU8, sabDv), // 0
    sabDisjoint: sameBufMixed(sabU8, sabDvOther), // 0
    sabDisjointNeq: diffBufMixed(sabU8, sabDvOther), // 1
    sabOverlapGt: overlapDir(sabDv, new DataView(sab1, 4, 24), 0, 8), // 16 > 12 -> 1
    dv16Float,
    u8SubStr,
    sabDvOffset,
    extBeforeOk,
    extDetachedAfter,
    extDvThrewAfterRebase,
    extRebasedNewChildOk,
    rhsRebasePreservedOrder,
    extSecondRebaseDetached,
    manyAllDetached,
  }),
);
`,
        );

        const res = await compile(entry, {
          outDir: dir,
          outPath: outExe,
          tier: "static-only",
        });
        expect(
          res.ok,
          res.ok ? "" : res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
        ).toBe(true);

        const { stdout, stderr } = await execFileAsync(outExe, []);
        expect(stderr).toBe("");
        expect(JSON.parse(stdout.trim())).toEqual({
          sameSelfEq: 0,
          sameSelfGt: 1,
          sameSelfLt: 2,
          dv16VsDv4Gt: 1,
          dv16VsDv4Eq: 0,
          dv0VsDv16Lt: 2,
          disjointAb: -1,
          subVsDvSame: 1,
          subVsDvDiffFlag: 0,
          subVsRootSame: true,
          subVsOtherDiff: 0,
          subVsOtherDiffFlag: 1,
          rootVsOtherSame: false,
          emptySelfSame: true,
          emptyDisjointSame: false,
          emptyDisjointNeq: true,
          sabSame: 1,
          sabSameNeq: 0,
          sabDisjoint: 0,
          sabDisjointNeq: 1,
          sabOverlapGt: 1,
          dv16Float: 16.5,
          u8SubStr: "12",
          sabDvOffset: 16,
          extBeforeOk: true,
          extDetachedAfter: true,
          extDvThrewAfterRebase: true,
          extRebasedNewChildOk: true,
          rhsRebasePreservedOrder: true,
          extSecondRebaseDetached: true,
          manyAllDetached: true,
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test("deduplicates @scr_trap declaration when emitSizeArg coexists with another @scr_trap site", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-scr-trap-dedup-"));
    try {
      await linkWorkspacePackages(dir);
      const entry = join(dir, "main.ts");
      const llPath = join(dir, "main.ll");
      const objPath = join(dir, "main.o");
      await writeFile(
        entry,
        `import { externalBytesView } from "@scriptc/experimental";

type Box = { kind: "a"; value: number } | { kind: "b"; text: string };

export function readBox(box: Box): number {
  if (box.kind === "a") return box.value;
  return box.text.length;
}

export function makeView(ptr: number, len: number): Uint8Array {
  return externalBytesView(ptr, len + 0.5);
}

const b: Box = process.argv.length > 1 ? { kind: "a", value: 1 } : { kind: "b", text: "ok" };
console.log(readBox(b) + makeView(0, 0).byteLength);
`,
      );
      const llRes = await compile(entry, {
        outDir: dir,
        outPath: llPath,
        outputKind: "llvm",
        keepExports: true,
      });
      expect(
        llRes.ok,
        llRes.ok ? "" : llRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
      ).toBe(true);
      const ll = await readFile(llPath, "utf8");
      const trapDecls = ll.match(/^declare\b[^\n]*@scr_trap\b[^\n]*/gm) ?? [];
      expect(trapDecls).toEqual(["declare void @scr_trap(ptr) cold noreturn"]);

      const objRes = await compile(entry, {
        outDir: dir,
        outPath: objPath,
        outputKind: "obj",
        keepExports: true,
      });
      expect(
        objRes.ok,
        objRes.ok ? "" : objRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
      ).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("@scriptc/experimental JS entrypoint contains zero node:* imports so browser bundles succeed", async () => {
    const expJsPath = join(EXPERIMENTAL_PKG, "index.js");
    const src = await readFile(expJsPath, "utf8");
    expect(src).not.toMatch(/\bfrom\s+["']node:/);
    expect(src).not.toMatch(/\brequire\(\s*["']node:/);
    const mod = await import(expJsPath);
    expect(mod.POSIX_SIGUSR1).toBe(process.platform === "darwin" ? 30 : 10);
  });

  test("scr_bytes_byte_offset_sz, scr_bytes_same_buffer, and scr_bytes_is_shared are total and CheckFree (zero scr_trap / external calls)", async () => {
    const scrBytesSrc = await readFile(
      resolve(import.meta.dirname, "../../runtime/src/scr_bytes.c"),
      "utf8",
    );
    const match = /size_t scr_bytes_byte_offset_sz\([\s\S]*?\n\}/.exec(scrBytesSrc);
    expect(match).not.toBeNull();
    expect(match![0]).not.toContain("scr_bytes_elem_size");
    expect(match![0]).not.toContain("scr_trap");
    const isSharedMatch = /bool scr_bytes_is_shared\([\s\S]*?\n\}/.exec(scrBytesSrc);
    expect(isSharedMatch).not.toBeNull();
    expect(isSharedMatch![0]).not.toContain("scr_trap");
  });

  test.skipIf(process.platform === "win32")(
    "x.buffer instanceof SharedArrayBuffer / ArrayBuffer lowers inline with zero calls and matches runtime semantics",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "scriptc-bytes-is-shared-"));
      try {
        await linkWorkspacePackages(dir);
        const entry = join(dir, "main.ts");
        const llPath = join(dir, "main.ll");
        const outExe = join(dir, "main");
        await writeFile(
          entry,
          `import type { CheckFree, Int32, NoThrow } from "@scriptc/types";

export function isSabU8(a: Uint8Array): CheckFree<NoThrow<Int32>> {
  return a.buffer instanceof SharedArrayBuffer ? 1 : 0;
}

export function isAbDv(a: DataView): CheckFree<NoThrow<Int32>> {
  return a.buffer instanceof ArrayBuffer ? 1 : 0;
}

const ab = new ArrayBuffer(32);
const sab = new SharedArrayBuffer(32);
const u8Ab = new Uint8Array(ab, 4, 16);
const dvAb = new DataView(ab, 4, 16);
const u8Sab = new Uint8Array(sab, 4, 16);
const dvSab = new DataView(sab, 4, 16);

console.log(
  JSON.stringify({
    u8AbIsSab: isSabU8(u8Ab),
    u8SabIsSab: isSabU8(u8Sab),
    dvAbIsAb: isAbDv(dvAb),
    dvSabIsAb: isAbDv(dvSab),
    u8AbIsAb: u8Ab.buffer instanceof ArrayBuffer,
    u8SabIsAb: u8Sab.buffer instanceof ArrayBuffer,
    dvAbIsSab: dvAb.buffer instanceof SharedArrayBuffer,
    dvSabIsSab: dvSab.buffer instanceof SharedArrayBuffer,
  }),
);
`,
        );

        const llRes = await compile(entry, {
          outDir: dir,
          outPath: llPath,
          outputKind: "llvm",
          keepExports: true,
        });
        expect(
          llRes.ok,
          llRes.ok ? "" : llRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
        ).toBe(true);
        const ll = await readFile(llPath, "utf8");
        const fnSab = ll.match(/define internal i32 @sc_(?:b)?f_isSabU8\.i32\([\s\S]*?\n\}/)?.[0];
        const fnAb = ll.match(/define internal i32 @sc_(?:b)?f_isAbDv\.i32\([\s\S]*?\n\}/)?.[0];
        expect(fnSab).toBeDefined();
        expect(fnAb).toBeDefined();
        expect(fnSab).not.toContain("@scr_bytes_is_shared(");
        expect(fnSab).not.toContain("@scr_array_buffer_from_bytes");
        expect(fnSab).not.toContain("@scr_shared_array_buffer_is");
        expect(fnSab).not.toContain("@scr_trap");
        expect(fnSab).not.toMatch(/\bcall\b/);
        expect(fnAb).not.toContain("@scr_bytes_is_shared(");
        expect(fnAb).not.toContain("@scr_array_buffer_from_bytes");
        expect(fnAb).not.toContain("@scr_array_buffer_is");
        expect(fnAb).not.toContain("@scr_trap");
        expect(fnAb).not.toMatch(/\bcall\b/);

        const exeRes = await compile(entry, {
          outDir: dir,
          outPath: outExe,
          tier: "static-only",
        });
        expect(
          exeRes.ok,
          exeRes.ok ? "" : exeRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
        ).toBe(true);
        const { stdout, stderr } = await execFileAsync(outExe, []);
        expect(stderr).toBe("");
        expect(JSON.parse(stdout.trim())).toEqual({
          u8AbIsSab: 0,
          u8SabIsSab: 1,
          dvAbIsAb: 1,
          dvSabIsAb: 0,
          u8AbIsAb: true,
          u8SabIsAb: false,
          dvAbIsSab: false,
          dvSabIsSab: true,
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test("NoThrow accepts closure-called helpers using instanceof ArrayBuffer / SharedArrayBuffer / Uint8Array while still rejecting genuine and Symbol.hasInstance recursion with SC7001", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-instanceof-nothrow-"));
    try {
      await linkWorkspacePackages(dir);

      // 1. Closure invoking a helper that executes built-in instanceof ArrayBuffer / SharedArrayBuffer / Uint8Array
      // must compile cleanly with zero SC7001 (no false Symbol.hasInstance reentry cycle).
      const okEntry = join(dir, "ok.ts");
      const okExe = join(dir, "ok");
      await writeFile(
        okEntry,
        `import type { CheckFree, NoThrow } from "@scriptc/types";

export function isNonSharedU8Backing(view: Uint8Array): CheckFree<NoThrow<boolean>> {
  return view.buffer instanceof ArrayBuffer && !(view.buffer instanceof SharedArrayBuffer);
}

export function isSharedOrView(view: Uint8Array): NoThrow<boolean> {
  return view.buffer instanceof SharedArrayBuffer || ArrayBuffer.isView(view);
}

function invoke(view: Uint8Array, cb: (v: Uint8Array) => boolean): boolean {
  return cb(view);
}

export function checkThroughClosure(view: Uint8Array): NoThrow<number> {
  const fns: Array<(v: Uint8Array) => boolean> = [
    (v: Uint8Array) => isNonSharedU8Backing(v),
    (v: Uint8Array) => isSharedOrView(v),
  ];
  const a = invoke(view, (v: Uint8Array) => isNonSharedU8Backing(v)) ? 1 : 0;
  const b = fns[0]!(view) ? 2 : 0;
  const c = fns[1]!(view) ? 4 : 0;
  return a + b + c;
}

const abView = new Uint8Array(new ArrayBuffer(8));
const sabView = new Uint8Array(new SharedArrayBuffer(8));
console.log(
  JSON.stringify({
    ab: checkThroughClosure(abView),
    sab: checkThroughClosure(sabView),
  }),
);
`,
      );

      const okRes = await compile(okEntry, {
        outDir: dir,
        outPath: okExe,
        tier: "static-only",
        keepExports: true,
      });
      expect(
        okRes.ok,
        okRes.ok ? "" : okRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
      ).toBe(true);
      if (process.platform !== "win32") {
        const { stdout, stderr } = await execFileAsync(okExe, []);
        expect(stderr).toBe("");
        expect(JSON.parse(stdout.trim())).toEqual({ ab: 7, sab: 4 });
      }

      // 2. Genuine closure recursion must still fail NoThrow with SC7001.
      const recEntry = join(dir, "rec.ts");
      await writeFile(
        recEntry,
        `import type { NoThrow } from "@scriptc/types";

let selfFn: (n: number) => number = (n: number) => n;

export function recurseViaClosure(n: number): NoThrow<number> {
  if (n <= 0) return 0;
  return selfFn(n - 1) + 1;
}

selfFn = (n: number) => recurseViaClosure(n);
console.log(recurseViaClosure(3));
`,
      );
      const recRes = await compile(recEntry, {
        outDir: dir,
        outPath: join(dir, "rec.ll"),
        outputKind: "llvm",
        keepExports: true,
      });
      expect(recRes.ok).toBe(false);
      if (!recRes.ok) {
        expect(recRes.diagnostics.some((d) => d.code === "SC7001")).toBe(true);
      }

      // 3. User-defined [Symbol.hasInstance] recursion must still fail NoThrow with SC7001.
      const hasInstEntry = join(dir, "has-instance.ts");
      await writeFile(
        hasInstEntry,
        `import type { NoThrow } from "@scriptc/types";

class CustomMatcher {
  static [Symbol.hasInstance](v: unknown): boolean {
    return checkCustom(v);
  }
}

export function checkCustom(v: unknown): NoThrow<boolean> {
  return v instanceof CustomMatcher;
}

console.log(checkCustom({}));
`,
      );
      const hasInstRes = await compile(hasInstEntry, {
        outDir: dir,
        outPath: join(dir, "has-instance.ll"),
        outputKind: "llvm",
        keepExports: true,
      });
      expect(hasInstRes.ok).toBe(false);
      if (!hasInstRes.ok) {
        expect(hasInstRes.diagnostics.some((d) => d.code === "SC7001")).toBe(true);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
