import { execFile } from "node:child_process";
import { constants as osConstants } from "node:os";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import {
  POSIX_O_APPEND,
  POSIX_O_CLOEXEC,
  POSIX_O_CREAT,
  POSIX_O_EXCL,
  POSIX_O_NONBLOCK,
  POSIX_O_RDONLY,
  POSIX_O_RDWR,
  POSIX_O_TRUNC,
  POSIX_O_WRONLY,
  POSIX_POLLERR,
  POSIX_POLLHUP,
  POSIX_POLLIN,
  POSIX_POLLOUT,
  POSIX_SHUT_RD,
  POSIX_SHUT_RDWR,
  POSIX_SHUT_WR,
  POSIX_SIGALRM,
  POSIX_SIGHUP,
  POSIX_SIGINT,
  POSIX_SIGKILL,
  POSIX_SIGPIPE,
  POSIX_SIGQUIT,
  POSIX_SIGTERM,
  POSIX_SIGUSR1,
  POSIX_STDERR_FD,
  POSIX_STDIN_FD,
  POSIX_STDIO_INHERIT,
  POSIX_STDIO_NULL,
  POSIX_STDIO_PIPE,
  POSIX_STDOUT_FD,
  posixAbsPath,
  posixClose,
  posixIsErr,
  posixIsOk,
  posixVerifyFd,
} from "../../experimental/index.js";
import { compile } from "../src/index.js";

const execFileAsync = promisify(execFile);
const EXPERIMENTAL_PKG = resolve(import.meta.dirname, "../../experimental");
const TYPES_PKG = resolve(import.meta.dirname, "../../types");
const REPO_ROOT = resolve(import.meta.dirname, "../../..");

async function linkWorkspacePackages(dir: string): Promise<void> {
  const scopeDir = join(dir, "node_modules", "@scriptc");
  await mkdir(scopeDir, { recursive: true });
  await symlink(EXPERIMENTAL_PKG, join(scopeDir, "experimental"), "dir");
  await symlink(TYPES_PKG, join(scopeDir, "types"), "dir");
}

describe("experimental aspect-branded POSIX OS intrinsics", () => {
  test("Node.js module exports portable constants, validated path/guard helpers, and throwing stubs", () => {
    expect([
      POSIX_O_RDONLY,
      POSIX_O_WRONLY,
      POSIX_O_RDWR,
      POSIX_O_CREAT,
      POSIX_O_EXCL,
      POSIX_O_TRUNC,
      POSIX_O_APPEND,
      POSIX_O_CLOEXEC,
      POSIX_O_NONBLOCK,
    ]).toEqual([0, 1, 2, 4, 8, 16, 32, 64, 128]);
    expect([POSIX_SHUT_RD, POSIX_SHUT_WR, POSIX_SHUT_RDWR]).toEqual([0, 1, 2]);
    expect([POSIX_POLLIN, POSIX_POLLOUT, POSIX_POLLERR, POSIX_POLLHUP]).toEqual([1, 2, 4, 8]);
    expect([POSIX_STDIO_INHERIT, POSIX_STDIO_NULL, POSIX_STDIO_PIPE]).toEqual([0, 1, 2]);
    expect([
      POSIX_SIGHUP,
      POSIX_SIGINT,
      POSIX_SIGQUIT,
      POSIX_SIGKILL,
      POSIX_SIGPIPE,
      POSIX_SIGALRM,
      POSIX_SIGTERM,
    ]).toEqual([1, 2, 3, 9, 13, 14, 15]);
    expect(POSIX_SIGUSR1).toBe(osConstants.signals.SIGUSR1 ?? 10);
    expect([POSIX_STDIN_FD, POSIX_STDOUT_FD, POSIX_STDERR_FD]).toEqual([0, 1, 2]);

    expect(posixIsOk(POSIX_STDIN_FD)).toBe(true);
    expect(posixIsErr(POSIX_STDIN_FD)).toBe(false);
    expect(posixAbsPath("/tmp/x")).toBe("/tmp/x");
    expect(posixAbsPath("")).toBeUndefined();
    expect(posixAbsPath("rel/path")).toBeUndefined();
    expect(posixAbsPath("/a\0b")).toBeUndefined();
    expect(() => posixVerifyFd(3)).toThrow(/scriptc build/);
    expect(() => posixClose(POSIX_STDIN_FD)).toThrow(/scriptc build/);
  });

  test("enforces sound phantom aspect branding, narrowing, and subtyping with zero DYN fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-posix-types-"));
    try {
      await linkWorkspacePackages(dir);
      const entry = join(dir, "typecheck.ts");
      await writeFile(
        entry,
        `import {
  POSIX_O_RDONLY,
  POSIX_POLLIN,
  POSIX_SIGTERM,
  posixAbsPath,
  posixAcceptUnix,
  posixClose,
  posixIsErr,
  posixIsOk,
  posixKill,
  posixMmapShared,
  posixMunmapShared,
  posixOpenFile,
  posixPollFd,
  posixSendmsgUnix,
  posixShmCreateAnon,
  posixVerifyFd,
  posixVerifyUnixListenerFd,
  posixVerifyUnixSocketFd,
  type ChildPid,
  type MmapSharedView,
  type PosixFd,
  type UnixListenerFd,
  type UnixSocketFd,
} from "@scriptc/experimental";

export function validSubtyping(
  sock: UnixSocketFd,
  listener: UnixListenerFd,
  view: MmapSharedView,
): number {
  const genericFd: PosixFd = sock;
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
  const sub = view.subarray(0, 4);
  const rc1 = posixPollFd(genericFd, POSIX_POLLIN, 0);
  const rc2 = posixClose(sock);
  const rc3 = posixClose(listener);
  const rc4 = posixMunmapShared(view);
  return dv.byteLength + sub.length + rc1 + rc2 + rc3 + rc4;
}

export function rejectedBrands(
  fd: PosixFd,
  listener: UnixListenerFd,
  sock: UnixSocketFd,
  child: ChildPid,
): void {
  const rawNum = 3;
  const rawStr = "/tmp/foo";
  const rawBuf = new Uint8Array(16);
  const emptyI32 = new Int32Array(4);
  const emptyU32 = new Uint32Array(2);
  const maybePath = posixAbsPath(rawStr);
  const maybeFd = posixVerifyFd(rawNum);
  const maybeSock = posixVerifyUnixSocketFd(rawNum);
  const maybeListener = posixVerifyUnixListenerFd(rawNum);

  // @ts-expect-error raw number is not PosixFd
  posixClose(rawNum);
  // @ts-expect-error unnarrowed PosixFd | PosixErrno is not PosixFd
  posixClose(maybeFd);
  // @ts-expect-error UnixListenerFd is not UnixSocketFd
  posixSendmsgUnix(listener, rawBuf, 0, 1, emptyI32, 0);
  // @ts-expect-error PosixFd is not UnixListenerFd
  posixAcceptUnix(fd, emptyU32);
  // @ts-expect-error UnixSocketFd is not UnixListenerFd
  posixAcceptUnix(sock, emptyU32);
  // @ts-expect-error Int32Array is not Uint32Array for unsigned peer credentials
  posixAcceptUnix(listener, emptyI32);
  // @ts-expect-error raw string is not PosixAbsPath
  posixOpenFile(rawStr, POSIX_O_RDONLY, 0);
  // @ts-expect-error unnarrowed PosixAbsPath | undefined is not PosixAbsPath
  posixOpenFile(maybePath, POSIX_O_RDONLY, 0);
  // @ts-expect-error raw Uint8Array is not MmapSharedView
  posixMunmapShared(rawBuf);
  // @ts-expect-error raw number is not ChildPid
  posixKill(rawNum, POSIX_SIGTERM);
  // @ts-expect-error raw number is not PosixSignal
  posixKill(child, rawNum);
  // @ts-expect-error PosixFd is not SharedMemFd
  posixMmapShared(fd, 4096);

  // Valid calls after narrowing
  if (maybePath !== undefined) {
    const opened = posixOpenFile(maybePath, POSIX_O_RDONLY, 0);
    if (posixIsOk(opened)) posixClose(opened);
  }
  if (!posixIsErr(maybeSock)) {
    posixSendmsgUnix(maybeSock, rawBuf, 0, 1, emptyI32, 0);
  }
  if (posixIsOk(maybeListener)) {
    const accepted = posixAcceptUnix(maybeListener, emptyU32);
    if (posixIsOk(accepted)) posixClose(accepted);
  }
  const shm = posixShmCreateAnon(4096);
  if (posixIsOk(shm)) {
    const v = posixMmapShared(shm, 4096);
    posixMunmapShared(v);
    posixClose(shm);
  }
}
`,
      );
      // 1. Verify TypeScript typechecker agrees with every @ts-expect-error.
      const tscBin = join(REPO_ROOT, "node_modules", ".bin", "tsc");
      const { stdout, stderr } = await execFileAsync(tscBin, [
        "--noEmit",
        "--strict",
        "--target",
        "ES2022",
        "--module",
        "NodeNext",
        "--moduleResolution",
        "NodeNext",
        entry,
      ]);
      expect(stdout + stderr).toBe("");

      // 2. Verify validSubtyping compiles in static-only mode to native bytes/f64 (zero DYN).
      const validEntry = join(dir, "valid.ts");
      const irPath = join(dir, "valid.ir.json");
      await writeFile(
        validEntry,
        `import {
  POSIX_POLLIN,
  posixClose,
  posixIsOk,
  posixMmapShared,
  posixMunmapShared,
  posixPollFd,
  posixShmCreateAnon,
  posixVerifyUnixSocketFd,
  type MmapSharedView,
  type PosixFd,
  type UnixSocketFd,
} from "@scriptc/experimental";

export function inspectView(view: MmapSharedView, sock: UnixSocketFd): number {
  const genericFd: PosixFd = sock;
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
  const sub = view.subarray(0, 4);
  const a = posixPollFd(genericFd, POSIX_POLLIN, 0);
  const b = posixMunmapShared(view);
  const c = posixClose(sock);
  return (view[0] ?? 0) + view.byteLength + dv.byteLength + sub.length + a + b + c;
}
const shm = posixShmCreateAnon(4096);
const sock = posixVerifyUnixSocketFd(99);
if (posixIsOk(shm) && posixIsOk(sock)) {
  const v = posixMmapShared(shm, 4096);
  console.log(inspectView(v, sock));
}
`,
      );
      const res = await compile(validEntry, {
        outDir: dir,
        outPath: irPath,
        outputKind: "ir",
        tier: "static-only",
        keepExports: true,
      });
      expect(
        res.ok,
        res.ok ? "" : res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
      ).toBe(true);
      if (res.ok) {
        const ir = JSON.parse(await readFile(irPath, "utf8")) as {
          functions: Array<{
            name: string;
            params: Array<{ type: { kind: string; elem?: string } }>;
          }>;
        };
        const fn = ir.functions.find((f) => f.name.endsWith("inspectView"));
        expect(fn).toBeDefined();
        expect(fn!.params[0]!.type).toEqual({ kind: "bytes", elem: "u8" });
        expect(fn!.params[1]!.type).toEqual({ kind: "f64" });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "compiled native binary exercises sound admission, failure contracts, mmap derived-view detachment, SCM_RIGHTS, spawn, wait, kill, and execReplace",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "scriptc-posix-exe-"));
      try {
        await linkWorkspacePackages(dir);
        const entry = join(dir, "main.ts");
        const outExe = join(dir, "main");
        await writeFile(
          entry,
          `import {
  POSIX_O_CLOEXEC,
  POSIX_O_CREAT,
  POSIX_O_EXCL,
  POSIX_O_RDONLY,
  POSIX_O_RDWR,
  POSIX_O_TRUNC,
  POSIX_O_WRONLY,
  POSIX_POLLIN,
  POSIX_POLLOUT,
  POSIX_SHUT_WR,
  POSIX_SIGUSR1,
  POSIX_STDIO_INHERIT,
  POSIX_STDIO_NULL,
  POSIX_STDIO_PIPE,
  posixAbsPath,
  posixAcceptUnix,
  posixBindUnixListener,
  posixChmod,
  posixClose,
  posixConnectUnix,
  posixDup,
  posixExecReplace,
  posixGetCloexec,
  posixGetegid,
  posixGeteuid,
  posixGetpid,
  posixIsOk,
  posixKill,
  posixMmapShared,
  posixMunmapShared,
  posixOpenFile,
  posixPeekUnix,
  posixPeerCredUnix,
  posixPipeCloexec,
  posixPollFd,
  posixRead,
  posixRecvmsgUnix,
  posixSendmsgUnix,
  posixSetCloexec,
  posixSetNonblock,
  posixShmCreateAnon,
  posixShutdownUnix,
  posixSocketpairUnix,
  posixSpawnInheriting,
  posixUnlink,
  posixVerifyFd,
  posixVerifyLockFd,
  posixVerifySharedMemFd,
  posixVerifyUnixListenerFd,
  posixVerifyUnixSocketFd,
  posixWaitPidExit,
  posixWaitpidNonblock,
  posixWrite,
} from "@scriptc/experimental";

function mustAbs(p: string) {
  const abs = posixAbsPath(p);
  if (abs === undefined) throw new Error("invalid abs path: " + p);
  return abs;
}

function packNul(items: readonly string[]): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (let i = 0; i < items.length; i++) {
    const b = enc.encode(items[i]!);
    chunks.push(b);
    total += b.length + 1;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i]!, pos);
    pos += chunks[i]!.length;
    out[pos++] = 0;
  }
  return out;
}

const mode = process.argv[2] ?? "parent";

if (mode === "child-shm-scm") {
  const sockRes = posixVerifyUnixSocketFd(Number(process.argv[3]!) | 0);
  if (!posixIsOk(sockRes)) process.exit(9);
  const pollRc = posixPollFd(sockRes, POSIX_POLLIN, 5000);
  if ((pollRc & POSIX_POLLIN) === 0) process.exit(10);

  const rxBuf = new Uint8Array(16);
  const rxFds = new Int32Array(4);
  const rxCnt = new Int32Array(1);
  const n = posixRecvmsgUnix(sockRes, rxBuf, 0, rxBuf.length, rxFds, 4, rxCnt);
  if (n !== 4 || rxCnt[0] !== 1) process.exit(11);
  if (rxBuf[0] !== 0x50 || rxBuf[1] !== 0x49 || rxBuf[2] !== 0x4e || rxBuf[3] !== 0x47)
    process.exit(12);

  const shmFd = posixVerifySharedMemFd(rxFds[0]!);
  if (!posixIsOk(shmFd)) process.exit(13);
  // Received SCM_RIGHTS fd must have CLOEXEC set!
  if (posixGetCloexec(shmFd) !== 1) process.exit(14);

  const view = posixMmapShared(shmFd, 4096);
  if (view.byteLength !== 4096) process.exit(15);
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
  const parentMagic = dv.getUint32(0, true);
  if (parentMagic !== 0x12345678) process.exit(16);

  // Write response payload into MAP_SHARED region (both DataView + subarray + indexing).
  dv.setUint32(4, 0xdeadbeef, true);
  const slice = view.subarray(8, 12);
  slice[0] = 0x4f;
  slice[1] = 0x4b;
  slice[2] = 0x21;
  slice[3] = 0x00;

  const unmapRc = posixMunmapShared(view);
  if (unmapRc !== 0) process.exit(17);
  // Derived views must be detached immediately on unmap (no UAF).
  const viewLenAfter: number = view.byteLength;
  const sliceLenAfter: number = slice.byteLength;
  const dvLenAfter: number = dv.byteLength;
  if (viewLenAfter !== 0 || sliceLenAfter !== 0 || dvLenAfter !== 0) process.exit(18);
  if (slice[0] !== undefined) process.exit(19);
  let dvThrew = false;
  try {
    dv.getUint32(0, true);
  } catch {
    dvThrew = true;
  }
  if (!dvThrew) process.exit(20);
  // Idempotent double-unmap must succeed and not crash.
  if (posixMunmapShared(view) !== 0) process.exit(21);

  posixClose(shmFd);
  const ack = new Uint8Array([0x50, 0x4f, 0x4e, 0x47]);
  const emptyFds = new Int32Array(0);
  const sent = posixSendmsgUnix(sockRes, ack, 0, 4, emptyFds, 0);
  if (sent !== 4) process.exit(22);
  posixClose(sockRes);
  process.exit(42);
}

if (mode === "child-wait-signal") {
  const readyFd = posixVerifyFd(Number(process.argv[3]!) | 0);
  if (!posixIsOk(readyFd)) process.exit(80);
  const b = new Uint8Array([0x52]);
  posixWrite(readyFd, b, 0, 1);
  posixClose(readyFd);
  // Block on a pipe read until signaled (zero spin loop).
  const p = new Int32Array(2);
  posixPipeCloexec(p);
  const rfd = posixVerifyFd(p[0]!);
  if (posixIsOk(rfd)) posixPollFd(rfd, POSIX_POLLIN, 10000);
  process.exit(99);
}

if (mode === "child-exec-pre") {
  const rawPipeW = Number(process.argv[3]!) | 0;
  const selfPath = mustAbs(process.execPath);
  const argvBytes = packNul([process.execPath, "child-exec-post", String(rawPipeW)]);
  const inherit = new Int32Array([rawPipeW]);
  const rc = posixExecReplace(selfPath, argvBytes, 3, inherit, 1);
  process.exit(rc < 0 ? 77 : 78);
}

if (mode === "child-exec-post") {
  const pipeWriteFd = posixVerifyFd(Number(process.argv[3]!) | 0);
  if (!posixIsOk(pipeWriteFd)) process.exit(81);
  const msg = new TextEncoder().encode("EXEC_REPLACED_OK:" + posixGetpid());
  posixWrite(pipeWriteFd, msg, 0, msg.length);
  posixClose(pipeWriteFd);
  process.exit(0);
}

if (mode === "child-stdio-pipe") {
  const envVal = process.env.POSIX_TEST_KEY ?? "MISSING";
  process.stdout.write("STDOUT:" + envVal);
  process.stderr.write("STDERR:OK");
  process.exit(0);
}

if (mode === "child-unconnected-sock") {
  const rawSock = Number(process.argv[3]!) | 0;
  const sockRes = posixVerifyUnixSocketFd(rawSock);
  const fdRes = posixVerifyFd(rawSock);
  if (posixIsOk(fdRes)) posixClose(fdRes);
  console.log(JSON.stringify({ unconnectedSockRc: sockRes }));
  process.exit(0);
}

// ── Parent test driver ────────────────────────────────────────────────
const workDir = process.argv[3]!;
const selfPath = mustAbs(process.execPath);

// 0. Path validation & failure contracts
const absEmptyUndef = posixAbsPath("") === undefined;
const absRelUndef = posixAbsPath("rel/path") === undefined;
const absNulUndef = posixAbsPath("/a\0b") === undefined;
const absValidOk = posixAbsPath("/tmp/ok") === "/tmp/ok";
const badVerifyFdNeg = !posixIsOk(posixVerifyFd(999999));

// 1. FD control, file ops, pipe, poll, process identity
const filePath = mustAbs(workDir + "/file.bin");
const fFd = posixOpenFile(
  filePath,
  POSIX_O_RDWR | POSIX_O_CREAT | POSIX_O_EXCL | POSIX_O_CLOEXEC,
  0o600,
);
if (!posixIsOk(fFd)) throw new Error("openFile failed: " + fFd);
const cloexecInitial = posixGetCloexec(fFd);
// Verify file FD admission: LockFd succeeds, 0-byte file rejects SharedMemFd, UnixSocketFd & UnixListenerFd reject!
const fileAsLockOk = posixIsOk(posixVerifyLockFd(fFd));
const zeroByteFileAsShmNeg = !posixIsOk(posixVerifySharedMemFd(fFd));
const fileAsSockNeg = !posixIsOk(posixVerifyUnixSocketFd(fFd));
const fileAsListenerNeg = !posixIsOk(posixVerifyUnixListenerFd(fFd));

const dupFd = posixDup(fFd);
if (!posixIsOk(dupFd)) throw new Error("dup failed: " + dupFd);
const dupCloexec = posixGetCloexec(dupFd);
const setClearRc = posixSetCloexec(dupFd, 0);
const cloexecCleared = posixGetCloexec(dupFd);
const setRestoreRc = posixSetCloexec(dupFd, 1);
const cloexecRestored = posixGetCloexec(dupFd);
const nonblockRc = posixSetNonblock(dupFd, 1);
const payload = new TextEncoder().encode("HELLO_POSIX_WORLD");
const wrote = posixWrite(fFd, payload, 0, payload.length);
const nonEmptyFileAsShmOk = posixIsOk(posixVerifySharedMemFd(fFd));

// posixExecReplace failure with duplicate FDs [dupFd, dupFd] must return -ENOENT AND rollback FD_CLOEXEC to 1!
const missingBin = mustAbs("/nonexistent/scriptc-posix-missing-bin");
const badExecInherit = new Int32Array([dupFd, dupFd]);
const badExecRc = posixExecReplace(missingBin, packNul(["missing"]), 1, badExecInherit, 2);
const cloexecAfterFailedExec = posixGetCloexec(dupFd);

posixClose(dupFd);
posixClose(fFd);

const chmodRc = posixChmod(filePath, 0o640);
const rFd = posixOpenFile(filePath, POSIX_O_RDONLY | POSIX_O_CLOEXEC, 0);
if (!posixIsOk(rFd)) throw new Error("reopen failed: " + rFd);
const rdonlyFileAsShmRc = posixVerifySharedMemFd(rFd);
const readBuf = new Uint8Array(32);
const readN = posixRead(rFd, readBuf, 4, payload.length);
const readText = new TextDecoder().decode(readBuf.subarray(4, 4 + readN));
const badReadBoundsRc = posixRead(rFd, readBuf, 30, 10);
posixClose(rFd);

const exclAgainRc = posixOpenFile(
  filePath,
  POSIX_O_WRONLY | POSIX_O_CREAT | POSIX_O_EXCL | POSIX_O_TRUNC,
  0o600,
);
const unlinkRc = posixUnlink(filePath);

const pipeFds = new Int32Array(2);
const pipeRc = posixPipeCloexec(pipeFds);
const pipeR = posixVerifyFd(pipeFds[0]!);
const pipeW = posixVerifyFd(pipeFds[1]!);
if (!posixIsOk(pipeR) || !posixIsOk(pipeW)) throw new Error("verify pipe fds failed");
const pipePollOut = posixPollFd(pipeW, POSIX_POLLOUT, 100);
const pipeMsg = new Uint8Array([1, 2, 3, 4]);
posixWrite(pipeW, pipeMsg, 0, 4);
const pipePollIn = posixPollFd(pipeR, POSIX_POLLIN, 100);
const pipeOut = new Uint8Array(4);
const pipeReadN = posixRead(pipeR, pipeOut, 0, 4);
posixClose(pipeR);
posixClose(pipeW);

const uid = posixGeteuid();
const gid = posixGetegid();
const pid = posixGetpid();

// 2. socketpair + shmCreateAnon + mmapShared + derived view detachment + SCM_RIGHTS + spawnInheriting
const spFds = new Int32Array(2);
const spRc = posixSocketpairUnix(spFds);
if (spRc !== 0) throw new Error("socketpair failed: " + spRc);
const parentSock = posixVerifyUnixSocketFd(spFds[0]!);
const childSock = posixVerifyUnixSocketFd(spFds[1]!);
if (!posixIsOk(parentSock) || !posixIsOk(childSock)) throw new Error("verify socketpair failed");
// A connected stream socket must NOT pass UnixListenerFd or SharedMemFd verification!
const streamAsListenerNeg = !posixIsOk(posixVerifyUnixListenerFd(parentSock));
const streamAsShmNeg = !posixIsOk(posixVerifySharedMemFd(parentSock));

const shmFd = posixShmCreateAnon(4096);
if (!posixIsOk(shmFd)) throw new Error("shmCreateAnon failed: " + shmFd);
// Requesting a mapping larger than backing st_size must fail safely with a 0-length view (never SIGBUS).
const oversizeView = posixMmapShared(shmFd, 8192);
const oversizeMmapZeroLen = oversizeView.byteLength === 0;
const shmView = posixMmapShared(shmFd, 4096);
const shmDv = new DataView(shmView.buffer, shmView.byteOffset, shmView.byteLength);
const shmSub = shmView.subarray(8, 12);
shmDv.setUint32(0, 0x12345678, true);

// Nonexistent binary spawn must return -ENOENT cleanly, and closed inheritFd must fail fast with -EBADF
const badSpawnStdio = new Int32Array(3);
const emptyBytes = new Uint8Array(0);
const emptyI32 = new Int32Array(0);
const badSpawnRc = posixSpawnInheriting(
  missingBin,
  packNul(["missing"]),
  1,
  emptyBytes,
  -1,
  emptyI32,
  0,
  POSIX_STDIO_NULL,
  badSpawnStdio,
);
const tempClosedDup = posixDup(shmFd);
if (!posixIsOk(tempClosedDup)) throw new Error("dup for closed test failed: " + tempClosedDup);
const closedFdNum: number = tempClosedDup;
posixClose(tempClosedDup);
const closedInheritSpawnRc = posixSpawnInheriting(
  selfPath,
  packNul([process.execPath, "child-stdio-pipe"]),
  2,
  emptyBytes,
  -1,
  new Int32Array([closedFdNum]),
  1,
  POSIX_STDIO_NULL,
  badSpawnStdio,
);

const spawnStdio = new Int32Array(3);
const childArgv = packNul([process.execPath, "child-shm-scm", String(childSock)]);
const inheritList = new Int32Array([childSock]);
const shmChild = posixSpawnInheriting(
  selfPath,
  childArgv,
  3,
  emptyBytes,
  -1,
  inheritList,
  1,
  POSIX_STDIO_INHERIT,
  spawnStdio,
);
if (!posixIsOk(shmChild)) throw new Error("spawn shm child failed: " + shmChild);
posixClose(childSock);

const ping = new Uint8Array([0x50, 0x49, 0x4e, 0x47]);
const ancSend = new Int32Array([shmFd]);
const sentN = posixSendmsgUnix(parentSock, ping, 0, 4, ancSend, 1);
if (sentN !== 4) throw new Error("sendmsg failed: " + sentN);

const ackPoll = posixPollFd(parentSock, POSIX_POLLIN, 5000);
const ackBuf = new Uint8Array(8);
const ackFds = new Int32Array(2);
const ackCnt = new Int32Array(1);
const ackN = posixRecvmsgUnix(parentSock, ackBuf, 0, 8, ackFds, 2, ackCnt);
const ackText = new TextDecoder().decode(ackBuf.subarray(0, ackN));

const shmWaitStatus = new Int32Array(2);
const shmWaitRc = posixWaitPidExit(shmChild, 5000, shmWaitStatus);
const childMagic = shmDv.getUint32(4, true);
const childTag = new TextDecoder().decode(shmSub.subarray(0, 3));
const parentUnmapRc = posixMunmapShared(shmView);
const parentViewsDetached =
  shmView.byteLength === 0 && shmSub.byteLength === 0 && shmDv.byteLength === 0;
let parentDvThrewAfterUnmap = false;
try {
  shmDv.getUint32(4, true);
} catch {
  parentDvThrewAfterUnmap = true;
}
posixClose(shmFd);
posixClose(parentSock);

// 3. Unix listener + connect + accept (direct UnixSocketFd + peerUid/peerPid) + peerCred + peek + shutdown
const sockPath = mustAbs(workDir + "/srv.sock");
const listener = posixBindUnixListener(sockPath, 0o600, 16);
if (!posixIsOk(listener)) throw new Error("bindUnixListener failed: " + listener);
// Listener passes UnixListenerFd verification and rejects UnixSocketFd verification!
const listenerVerifyOk = posixIsOk(posixVerifyUnixListenerFd(listener));
const listenerAsSockNeg = !posixIsOk(posixVerifyUnixSocketFd(listener));

const client = posixConnectUnix(sockPath, 1);
if (!posixIsOk(client)) throw new Error("connectUnix failed: " + client);

const acceptPoll = posixPollFd(listener, POSIX_POLLIN, 5000);
const peerMeta = new Uint32Array(2);
const accepted = posixAcceptUnix(listener, peerMeta);
if (!posixIsOk(accepted)) throw new Error("acceptUnix failed: " + accepted);
const acceptUidOk = peerMeta[0] === uid;
const acceptPidOk = peerMeta[1] === pid;

const cred = new Uint32Array(2);
const credRc = posixPeerCredUnix(client, cred);
const credUidOk = credRc === 0 && cred[0] === uid;
const credPidOk = credRc === 0 && cred[1] === pid;

const peekIdle = posixPeekUnix(accepted);
const oneByte = new Uint8Array([0x7a]);
posixWrite(client, oneByte, 0, 1);
posixPollFd(accepted, POSIX_POLLIN, 5000);
const peekReady = posixPeekUnix(accepted);
const drained = new Uint8Array(1);
posixRead(accepted, drained, 0, 1);
const shutRc = posixShutdownUnix(client, POSIX_SHUT_WR);
posixPollFd(accepted, POSIX_POLLIN, 5000);
const peekEof = posixPeekUnix(accepted);

posixClose(accepted);
posixClose(client);
posixClose(listener);
posixUnlink(sockPath);

// 4. Signal delivery + posixWaitpidNonblock + posixWaitPidExit + posixKill(POSIX_SIGUSR1)
const readyPipe = new Int32Array(2);
posixPipeCloexec(readyPipe);
const sigStdio = new Int32Array(3);
const sigArgv = packNul([process.execPath, "child-wait-signal", String(readyPipe[1]!)]);
const sigInherit = new Int32Array([readyPipe[1]!]);
const sigChild = posixSpawnInheriting(
  selfPath,
  sigArgv,
  3,
  emptyBytes,
  -1,
  sigInherit,
  1,
  POSIX_STDIO_NULL,
  sigStdio,
);
if (!posixIsOk(sigChild)) throw new Error("spawn sig child failed: " + sigChild);
const readyW = posixVerifyFd(readyPipe[1]!);
if (posixIsOk(readyW)) posixClose(readyW);
const readyR = posixVerifyFd(readyPipe[0]!);
if (!posixIsOk(readyR)) throw new Error("verify readyR failed");
posixPollFd(readyR, POSIX_POLLIN, 5000);
const readyByte = new Uint8Array(1);
posixRead(readyR, readyByte, 0, 1);
posixClose(readyR);

const sigStatus = new Int32Array(2);
const nonblockRunning = posixWaitpidNonblock(sigChild, sigStatus);
const killRc = posixKill(sigChild, POSIX_SIGUSR1);
const sigWaitRc = posixWaitPidExit(sigChild, 5000, sigStatus);
const sigMatched = sigWaitRc === 2 && sigStatus[0] === -1 && sigStatus[1] === POSIX_SIGUSR1;

// 5. posixExecReplace in a spawned child with inherited FD
const execPipe = new Int32Array(2);
posixPipeCloexec(execPipe);
const execStdio = new Int32Array(3);
const execArgv = packNul([process.execPath, "child-exec-pre", String(execPipe[1]!)]);
const execInherit = new Int32Array([execPipe[1]!]);
const execChild = posixSpawnInheriting(
  selfPath,
  execArgv,
  3,
  emptyBytes,
  -1,
  execInherit,
  1,
  POSIX_STDIO_NULL,
  execStdio,
);
if (!posixIsOk(execChild)) throw new Error("spawn exec child failed: " + execChild);
const execW = posixVerifyFd(execPipe[1]!);
if (posixIsOk(execW)) posixClose(execW);
const execR = posixVerifyFd(execPipe[0]!);
if (!posixIsOk(execR)) throw new Error("verify execR failed");
posixPollFd(execR, POSIX_POLLIN, 5000);
const execBuf = new Uint8Array(64);
const execN = posixRead(execR, execBuf, 0, execBuf.length);
posixClose(execR);
const execStatus = new Int32Array(2);
const execWaitRc = posixWaitPidExit(execChild, 5000, execStatus);
const execMsg = new TextDecoder().decode(execBuf.subarray(0, execN));
const execPidMatch = execMsg === "EXEC_REPLACED_OK:" + execChild;

// 6. POSIX_STDIO_PIPE + custom envNul
const pipeStdio = new Int32Array(3);
const pipeStdioArgv = packNul([process.execPath, "child-stdio-pipe"]);
const pipeStdioEnv = packNul(["POSIX_TEST_KEY=CUSTOM_ENV_OK"]);
const stdioChild = posixSpawnInheriting(
  selfPath,
  pipeStdioArgv,
  2,
  pipeStdioEnv,
  1,
  emptyI32,
  0,
  POSIX_STDIO_PIPE,
  pipeStdio,
);
if (!posixIsOk(stdioChild)) throw new Error("spawn stdio pipe failed: " + stdioChild);
const childInW = posixVerifyFd(pipeStdio[0]!);
const childOutR = posixVerifyFd(pipeStdio[1]!);
const childErrR = posixVerifyFd(pipeStdio[2]!);
if (!posixIsOk(childInW) || !posixIsOk(childOutR) || !posixIsOk(childErrR))
  throw new Error("verify stdio pipes failed");
posixClose(childInW);
const stdioStatus = new Int32Array(2);
const stdioWaitRc = posixWaitPidExit(stdioChild, 5000, stdioStatus);
const outChunk = new Uint8Array(64);
const errChunk = new Uint8Array(64);
posixPollFd(childOutR, POSIX_POLLIN, 5000);
const outLen = posixRead(childOutR, outChunk, 0, outChunk.length);
posixPollFd(childErrR, POSIX_POLLIN, 5000);
const errLen = posixRead(childErrR, errChunk, 0, errChunk.length);
posixClose(childOutR);
posixClose(childErrR);
const childStdout = new TextDecoder().decode(outChunk.subarray(0, outLen));
const childStderr = new TextDecoder().decode(errChunk.subarray(0, errLen));

console.log(
  JSON.stringify({
    validation: {
      absEmptyUndef,
      absRelUndef,
      absNulUndef,
      absValidOk,
      badVerifyFdNeg,
      fileAsLockOk,
      zeroByteFileAsShmNeg,
      nonEmptyFileAsShmOk,
      rdonlyFileAsShmRc,
      fileAsSockNeg,
      fileAsListenerNeg,
      streamAsListenerNeg,
      streamAsShmNeg,
      oversizeMmapZeroLen,
      listenerVerifyOk,
      listenerAsSockNeg,
      badSpawnNeg: !posixIsOk(badSpawnRc),
      closedInheritSpawnRc,
      badExecNeg: badExecRc < 0,
      cloexecAfterFailedExec,
    },
    fdOps: {
      cloexecInitial,
      dupCloexec,
      setClearRc,
      cloexecCleared,
      setRestoreRc,
      cloexecRestored,
      nonblockRc,
      wrote,
      chmodRc,
      readText,
      badReadBoundsNeg: badReadBoundsRc < 0,
      exclAgainNeg: !posixIsOk(exclAgainRc),
      unlinkRc,
      pipeRc,
      pipePollOutHasOut: (pipePollOut & POSIX_POLLOUT) !== 0,
      pipePollInHasIn: (pipePollIn & POSIX_POLLIN) !== 0,
      pipeReadOk: pipeReadN === 4 && pipeOut[0] === 1 && pipeOut[3] === 4,
      idOk: uid >= 0 && gid >= 0 && pid > 0,
    },
    shmScm: {
      ackPollHasIn: (ackPoll & POSIX_POLLIN) !== 0,
      ackText,
      ackCnt0: ackCnt[0],
      shmWaitRc,
      shmExitCode: shmWaitStatus[0],
      childMagicHex: childMagic.toString(16),
      childTag,
      parentUnmapRc,
      parentViewsDetached,
      parentDvThrewAfterUnmap,
    },
    unixSrv: {
      acceptPollHasIn: (acceptPoll & POSIX_POLLIN) !== 0,
      acceptUidOk,
      acceptPidOk,
      credUidOk,
      credPidOk,
      peekIdleNeg: peekIdle < 0,
      peekReady,
      drainedByte: drained[0],
      shutRc,
      peekEof,
    },
    signalWait: {
      nonblockRunning,
      killRc,
      sigMatched,
    },
    execReplace: {
      execWaitRc,
      execExitCode: execStatus[0],
      execPidMatch,
    },
    stdioPipe: {
      stdioWaitRc,
      stdioExitCode: stdioStatus[0],
      childStdout,
      childStderr,
    },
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

        const { stdout, stderr } = await execFileAsync(outExe, ["parent", dir]);
        expect(stderr).toBe("");
        const parsed = JSON.parse(stdout.trim());
        expect(parsed).toEqual({
          validation: {
            absEmptyUndef: true,
            absRelUndef: true,
            absNulUndef: true,
            absValidOk: true,
            badVerifyFdNeg: true,
            fileAsLockOk: true,
            zeroByteFileAsShmNeg: true,
            nonEmptyFileAsShmOk: true,
            rdonlyFileAsShmRc: -osConstants.errno.EACCES,
            fileAsSockNeg: true,
            fileAsListenerNeg: true,
            streamAsListenerNeg: true,
            streamAsShmNeg: true,
            oversizeMmapZeroLen: true,
            listenerVerifyOk: true,
            listenerAsSockNeg: true,
            badSpawnNeg: true,
            closedInheritSpawnRc: -osConstants.errno.EBADF,
            badExecNeg: true,
            cloexecAfterFailedExec: 1,
          },
          fdOps: {
            cloexecInitial: 1,
            dupCloexec: 1,
            setClearRc: 0,
            cloexecCleared: 0,
            setRestoreRc: 0,
            cloexecRestored: 1,
            nonblockRc: 0,
            wrote: 17,
            chmodRc: 0,
            readText: "HELLO_POSIX_WORLD",
            badReadBoundsNeg: true,
            exclAgainNeg: true,
            unlinkRc: 0,
            pipeRc: 0,
            pipePollOutHasOut: true,
            pipePollInHasIn: true,
            pipeReadOk: true,
            idOk: true,
          },
          shmScm: {
            ackPollHasIn: true,
            ackText: "PONG",
            ackCnt0: 0,
            shmWaitRc: 1,
            shmExitCode: 42,
            childMagicHex: "deadbeef",
            childTag: "OK!",
            parentUnmapRc: 0,
            parentViewsDetached: true,
            parentDvThrewAfterUnmap: true,
          },
          unixSrv: {
            acceptPollHasIn: true,
            acceptUidOk: true,
            acceptPidOk: true,
            credUidOk: true,
            credPidOk: true,
            peekIdleNeg: true,
            peekReady: 1,
            drainedByte: 0x7a,
            shutRc: 0,
            peekEof: 0,
          },
          signalWait: {
            nonblockRunning: 0,
            killRc: 0,
            sigMatched: true,
          },
          execReplace: {
            execWaitRc: 1,
            execExitCode: 0,
            execPidMatch: true,
          },
          stdioPipe: {
            stdioWaitRc: 1,
            stdioExitCode: 0,
            childStdout: "STDOUT:CUSTOM_ENV_OK",
            childStderr: "STDERR:OK",
          },
        });

        // Also verify posixVerifyUnixSocketFd rejects a non-listening, unconnected AF_UNIX SOCK_STREAM socket with -ENOTCONN.
        const helperC = join(dir, "unconnected_sock.c");
        const helperBin = join(dir, "unconnected_sock");
        await writeFile(
          helperC,
          `#include <stdio.h>
#include <sys/socket.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc < 3) return 2;
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return 3;
  char fd_str[32];
  snprintf(fd_str, sizeof fd_str, "%d", fd);
  char *next_argv[] = { argv[1], argv[2], fd_str, NULL };
  execv(argv[1], next_argv);
  return 4;
}
`,
        );
        await execFileAsync("clang", [helperC, "-o", helperBin]);
        const unconn = await execFileAsync(helperBin, [outExe, "child-unconnected-sock"]);
        expect(unconn.stderr).toBe("");
        expect(JSON.parse(unconn.stdout.trim())).toEqual({
          unconnectedSockRc: -osConstants.errno.ENOTCONN,
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
