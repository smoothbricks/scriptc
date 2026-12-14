import { execFile } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import {
  copyFdRange,
  preadSync,
  FLOCK_EX,
  FLOCK_NB,
  FLOCK_OK,
  FLOCK_SH,
  FLOCK_UN,
  FLOCK_WOULDBLOCK,
} from "../../experimental/index.js";
import { compile } from "../src/index.js";

const execFileAsync = promisify(execFile);
const EXPERIMENTAL_PKG = resolve(import.meta.dirname, "../../experimental");
const TYPES_PKG = resolve(import.meta.dirname, "../../types");

async function linkWorkspacePackages(dir: string): Promise<void> {
  const scopeDir = join(dir, "node_modules", "@scriptc");
  await mkdir(scopeDir, { recursive: true });
  await symlink(EXPERIMENTAL_PKG, join(scopeDir, "experimental"), "dir");
  await symlink(TYPES_PKG, join(scopeDir, "types"), "dir");
}

describe("experimental kernel-DMA copyFdRange, flockSync, and COPYFILE_FICLONE", () => {
  test("Node.js fallback copyFdRange transfers positioned slices without mutating inFd offset", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-copyfdrange-node-"));
    try {
      const srcPath = join(dir, "src.bin");
      const dstPath = join(dir, "dst.bin");
      const payload = Buffer.alloc(150_000);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
      writeFileSync(srcPath, payload);

      const inFd = openSync(srcPath, "r");
      const outFd = openSync(dstPath, "w");
      try {
        expect(copyFdRange(inFd, 1024, outFd, 90_000)).toBe(90_000);
        expect(copyFdRange(inFd, 149_990, outFd, 100)).toBe(10);
        expect(copyFdRange(inFd, 0, outFd, 0)).toBe(0);
      } finally {
        closeSync(inFd);
        closeSync(outFd);
      }

      const written = readFileSync(dstPath);
      expect(written.length).toBe(90_010);
      expect(written.subarray(0, 90_000).equals(payload.subarray(1024, 91_024))).toBe(true);
      expect(written.subarray(90_000).equals(payload.subarray(149_990, 150_000))).toBe(true);
      expect([FLOCK_SH, FLOCK_EX, FLOCK_NB, FLOCK_UN, FLOCK_OK, FLOCK_WOULDBLOCK]).toEqual([
        1, 2, 4, 8, 0, 1,
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Node.js fallback preadSync performs positioned reads without mutating fd offset", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-preadsync-node-"));
    try {
      const srcPath = join(dir, "src.bin");
      const payload = new Uint8Array(4096);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 29 + 11) & 0xff;
      writeFileSync(srcPath, payload);

      const fd = openSync(srcPath, "r");
      try {
        // Advance sequential offset by 8 bytes first so we can prove preadSync preserves it.
        const seqHead = Buffer.alloc(8);
        expect(readSync(fd, seqHead, 0, 8, null)).toBe(8);
        expect(seqHead.equals(Buffer.from(payload.subarray(0, 8)))).toBe(true);
        const buf = new Uint8Array(64);
        buf.fill(0xaa);
        // Arbitrary offset + non-zero buffer offset
        expect(preadSync(fd, buf, 10, 32, 1234)).toBe(32);
        expect(buf[9]).toBe(0xaa);
        expect(buf[42]).toBe(0xaa);
        expect(
          Buffer.from(buf.subarray(10, 42)).equals(Buffer.from(payload.subarray(1234, 1266))),
        ).toBe(true);
        // Partial EOF read
        const tail = new Uint8Array(32);
        expect(preadSync(fd, tail, 4, 20, 4086)).toBe(10);
        expect(
          Buffer.from(tail.subarray(4, 14)).equals(Buffer.from(payload.subarray(4086, 4096))),
        ).toBe(true);
        // Read past EOF returns 0
        expect(preadSync(fd, tail, 0, 16, 8192)).toBe(0);
        // Zero-length read (including at buffer end and empty buffer)
        expect(preadSync(fd, tail, 32, 0, 100)).toBe(0);
        expect(preadSync(fd, new Uint8Array(0), 0, 0, 0)).toBe(0);
        // Negative position and out-of-bounds reject with RangeError
        expect(() => preadSync(fd, tail, 0, 4, -1)).toThrow(RangeError);
        expect(() => preadSync(fd, tail, 30, 4, 0)).toThrow(RangeError);
        // Sequential fd offset stayed at byte 8
        const seqNext = Buffer.alloc(8);
        expect(readSync(fd, seqNext, 0, 8, null)).toBe(8);
        expect(seqNext.equals(Buffer.from(payload.subarray(8, 16)))).toBe(true);
      } finally {
        closeSync(fd);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("compiled executable runs kernel copyFdRange (file + stdout), flockSync (in-process + cross-process), and COPYFILE_FICLONE", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-fs-dma-exe-"));
    try {
      await linkWorkspacePackages(dir);
      const entry = join(dir, "main.ts");
      const outExe = join(dir, "main");
      await writeFile(
        entry,
        `import {
  closeSync,
  constants,
  copyFileSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import {
  copyFdRange,
  flockSync,
  preadSync,
  FLOCK_EX,
  FLOCK_NB,
  FLOCK_OK,
  FLOCK_SH,
  FLOCK_UN,
  FLOCK_WOULDBLOCK,
} from "@scriptc/experimental";
import type { Int32 } from "@scriptc/types";

const mode = process.argv[2] ?? "all";
const workDir = process.argv[3]!;

if (mode === "child-try-lock") {
  const fd = openSync(workDir + "/lease.lock", "r+");
  const rc: Int32 = flockSync(fd, FLOCK_EX | FLOCK_NB);
  closeSync(fd);
  process.stdout.write("child_rc=" + rc + "\\n");
  process.exit(0);
}

if (mode === "child-hold-and-exit") {
  const fd = openSync(workDir + "/crash.lock", "w+");
  const rc: Int32 = flockSync(fd, FLOCK_EX | FLOCK_NB);
  process.stdout.write("held_rc=" + rc + "\\n");
  // Intentionally exit without calling FLOCK_UN; kernel must release lock on exit.
  process.exit(0);
}

// 1. copyFdRange: regular file -> regular file AND regular file -> stdout (FD 1)
const srcPath = workDir + "/pack.cas";
const dstPath = workDir + "/slice.bin";
const bytes = new Uint8Array(131072);
for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 17 + 3) & 0xff;
const marker = "STDOUT_DMA_SLICE_OK";
for (let i = 0; i < marker.length; i++) bytes[4096 + i] = marker.charCodeAt(i);
writeFileSync(srcPath, bytes);

const inFd = openSync(srcPath, "r");
const outFd = openSync(dstPath, "w");
const n1 = copyFdRange(inFd, 1000, outFd, 70000);
const n2 = copyFdRange(inFd, 131060, outFd, 100);
const n3 = copyFdRange(inFd, 0, outFd, 0);
// Verify inFd sequential cursor remained at 0 after positioned copyFdRange calls
const head = new Uint8Array(4);
readSync(inFd, head, 0, 4, null);
// Replay marker slice directly from pack.cas to stdout (FD 1) via kernel sendfile
const nStdout = copyFdRange(inFd, 4096, 1, marker.length);
closeSync(inFd);
closeSync(outFd);

const slice = readFileSync(dstPath);
let sliceOk = slice.length === 70012;
for (let i = 0; i < 70000 && sliceOk; i++) {
  if (slice[i] !== bytes[1000 + i]) sliceOk = false;
}
for (let i = 0; i < 12 && sliceOk; i++) {
  if (slice[70000 + i] !== bytes[131060 + i]) sliceOk = false;
}
const cursorOk =
  head[0] === bytes[0] && head[1] === bytes[1] && head[2] === bytes[2] && head[3] === bytes[3];

// 2. flockSync: exclusive, shared, non-blocking contention, unlock, cross-process & exit release
const lockPath = workDir + "/lease.lock";
writeFileSync(lockPath, "lease");
const fd1 = openSync(lockPath, "r+");
const fd2 = openSync(lockPath, "r+");
const ex1: Int32 = flockSync(fd1, FLOCK_EX | FLOCK_NB);
const ex2Contend: Int32 = flockSync(fd2, FLOCK_EX | FLOCK_NB);
const sh2Contend: Int32 = flockSync(fd2, FLOCK_SH | FLOCK_NB);

// Cross-process contention while fd1 holds FLOCK_EX
const childWhileLocked = spawnSync(process.execPath, ["child-try-lock", workDir], {
  encoding: "utf8",
});

const un1: Int32 = flockSync(fd1, FLOCK_UN);
const sh1: Int32 = flockSync(fd1, FLOCK_SH | FLOCK_NB);
const sh2: Int32 = flockSync(fd2, FLOCK_SH | FLOCK_NB);
const exContendShared: Int32 = flockSync(fd2, FLOCK_EX | FLOCK_NB);
flockSync(fd1, FLOCK_UN);
flockSync(fd2, FLOCK_UN);

const childAfterUnlock = spawnSync(process.execPath, ["child-try-lock", workDir], {
  encoding: "utf8",
});
closeSync(fd1);
closeSync(fd2);

// Kernel auto-release when lock holder exits without unlocking
const childHoldExit = spawnSync(process.execPath, ["child-hold-and-exit", workDir], {
  encoding: "utf8",
});
const crashFd = openSync(workDir + "/crash.lock", "r+");
const afterExitRc: Int32 = flockSync(crashFd, FLOCK_EX | FLOCK_NB);
flockSync(crashFd, FLOCK_UN);
closeSync(crashFd);

// Invalid op throws EINVAL
let einvalCode = "";
try {
  const errFd = openSync(lockPath, "r");
  try {
    flockSync(errFd, FLOCK_SH | FLOCK_EX);
  } finally {
    closeSync(errFd);
  }
} catch (err) {
  einvalCode = (err as { code?: string }).code ?? "";
}

// 3. copyFileSync with COPYFILE_FICLONE and COPYFILE_EXCL
const cloneDst = workDir + "/cloned.bin";
copyFileSync(srcPath, cloneDst, constants.COPYFILE_FICLONE);
let exclCode = "";
try {
  copyFileSync(srcPath, cloneDst, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
} catch (err) {
  exclCode = (err as { code?: string }).code ?? "";
}
const cloned = readFileSync(cloneDst);
const cloneOk = cloned.length === bytes.length && cloned[4096] === bytes[4096];

// 4. preadSync: arbitrary offset, non-zero buffer offset, subarray view, partial EOF, 0-length, unchanged fd cursor
const preadFd = openSync(srcPath, "r");
const preadSeq1 = new Uint8Array(4);
readSync(preadFd, preadSeq1, 0, 4, null);
const preadBuf = new Uint8Array(64);
preadBuf.fill(0xee);
const preadMid = preadSync(preadFd, preadBuf, 8, 32, 5000);
let preadMidOk = preadBuf[7] === 0xee && preadBuf[40] === 0xee;
for (let i = 0; i < 32 && preadMidOk; i++) {
  if (preadBuf[8 + i] !== bytes[5000 + i]) preadMidOk = false;
}
const preadSub = preadBuf.subarray(44, 60);
const preadSubN = preadSync(preadFd, preadSub, 2, 10, 12345);
let preadSubOk = preadSub[1] === 0xee && preadSub[12] === 0xee;
for (let i = 0; i < 10 && preadSubOk; i++) {
  if (preadSub[2 + i] !== bytes[12345 + i]) preadSubOk = false;
}
const preadEofBuf = new Uint8Array(32);
const preadPartial = preadSync(preadFd, preadEofBuf, 4, 24, bytes.length - 10);
let preadPartialOk = true;
for (let i = 0; i < 10 && preadPartialOk; i++) {
  if (preadEofBuf[4 + i] !== bytes[bytes.length - 10 + i]) preadPartialOk = false;
}
const preadPastEof = preadSync(preadFd, preadEofBuf, 0, 16, bytes.length + 100);
const preadZero = preadSync(preadFd, preadEofBuf, 32, 0, 0);
const preadEmptyZero = preadSync(preadFd, new Uint8Array(0), 0, 0, 128);
let preadNegPosCode = "";
try {
  preadSync(preadFd, preadEofBuf, 0, 4, -1);
} catch (err) {
  preadNegPosCode = (err as { code?: string }).code ?? "";
}
let preadOobCode = "";
try {
  preadSync(preadFd, preadEofBuf, 28, 8, 0);
} catch (err) {
  preadOobCode = (err as { code?: string }).code ?? "";
}
// Verify sequential cursor stayed at byte 4 (right after preadSeq1)
const preadSeq2 = new Uint8Array(4);
readSync(preadFd, preadSeq2, 0, 4, null);
const preadCursorOk =
  preadSeq2[0] === bytes[4] &&
  preadSeq2[1] === bytes[5] &&
  preadSeq2[2] === bytes[6] &&
  preadSeq2[3] === bytes[7];
closeSync(preadFd);

console.log(
  "\\n" +
    JSON.stringify({
      n1,
      n2,
      n3,
      nStdout,
      sliceOk,
      cursorOk,
      ex1,
      ex2Contend,
      sh2Contend,
      un1,
      sh1,
      sh2,
      exContendShared,
      childWhileLocked: childWhileLocked.stdout.trim(),
      childAfterUnlock: childAfterUnlock.stdout.trim(),
      childHoldExit: childHoldExit.stdout.trim(),
      afterExitRc,
      einvalCode,
      exclCode,
      cloneOk,
      consts: [FLOCK_SH, FLOCK_EX, FLOCK_NB, FLOCK_UN, FLOCK_OK, FLOCK_WOULDBLOCK],
      preadMid,
      preadMidOk,
      preadSubN,
      preadSubOk,
      preadPartial,
      preadPartialOk,
      preadPastEof,
      preadZero,
      preadEmptyZero,
      preadNegPosCode,
      preadOobCode,
      preadCursorOk,
    }),
);
`,
      );

      const built = await compile(entry, {
        outDir: dir,
        outPath: outExe,
        outputKind: "exe",
        sanitize: true,
      });
      expect(built.ok, built.ok ? "" : JSON.stringify(built.diagnostics, null, 2)).toBe(true);

      const workDir = join(dir, "work");
      await mkdir(workDir, { recursive: true });
      const { stdout } = await execFileAsync(outExe, ["all", workDir]);
      const lines = stdout.trim().split("\n");
      expect(lines[0]).toBe("STDOUT_DMA_SLICE_OK");
      const report = JSON.parse(lines[1]!);
      expect(report).toEqual({
        n1: 70000,
        n2: 12,
        n3: 0,
        nStdout: 19,
        sliceOk: true,
        cursorOk: true,
        ex1: 0,
        ex2Contend: 1,
        sh2Contend: 1,
        un1: 0,
        sh1: 0,
        sh2: 0,
        exContendShared: 1,
        childWhileLocked: "child_rc=1",
        childAfterUnlock: "child_rc=0",
        childHoldExit: "held_rc=0",
        afterExitRc: 0,
        einvalCode: "EINVAL",
        exclCode: "EEXIST",
        cloneOk: true,
        consts: [1, 2, 4, 8, 0, 1],
        preadMid: 32,
        preadMidOk: true,
        preadSubN: 10,
        preadSubOk: true,
        preadPartial: 10,
        preadPartialOk: true,
        preadPastEof: 0,
        preadZero: 0,
        preadEmptyZero: 0,
        preadNegPosCode: "ERR_OUT_OF_RANGE",
        preadOobCode: "ERR_OUT_OF_RANGE",
        preadCursorOk: true,
      });
      // Confirm cloned file exists and matches
      expect((await readFile(join(workDir, "cloned.bin"))).length).toBe(131072);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
