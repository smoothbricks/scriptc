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
  POSIX_SIGHUP,
  POSIX_SIGINT,
  POSIX_SIGKILL,
  POSIX_SIGTERM,
  POSIX_SIGUSR1,
  POSIX_STDERR_FD,
  POSIX_STDIN_FD,
  POSIX_STDIO_INHERIT,
  POSIX_STDIO_NULL,
  POSIX_STDIO_PIPE,
  POSIX_STDOUT_FD,
  childPid,
  lockFd,
  pidFd,
  posixAbsPath,
  posixClose,
  posixFd,
  posixSignal,
  sharedMemFd,
  unixListenerFd,
  unixSocketFd,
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
  test("Node.js module exports portable constants, identity brand helpers, and throwing stubs", () => {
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
    expect([POSIX_SIGHUP, POSIX_SIGINT, POSIX_SIGKILL, POSIX_SIGTERM]).toEqual([1, 2, 9, 15]);
    expect(POSIX_SIGUSR1).toBe(osConstants.signals.SIGUSR1 ?? 10);
    expect([POSIX_STDIN_FD, POSIX_STDOUT_FD, POSIX_STDERR_FD]).toEqual([0, 1, 2]);

    expect(posixFd(3)).toBe(3);
    expect(unixSocketFd(4)).toBe(4);
    expect(unixListenerFd(5)).toBe(5);
    expect(sharedMemFd(6)).toBe(6);
    expect(lockFd(7)).toBe(7);
    expect(pidFd(8)).toBe(8);
    expect(childPid(9)).toBe(9);
    expect(posixSignal(15)).toBe(15);
    expect(posixAbsPath("/tmp/x")).toBe("/tmp/x");
    expect(() => posixClose(posixFd(3))).toThrow(/scriptc build/);
  });

  test("enforces phantom aspect branding and subtyping at type-check time with zero DYN fallback", async () => {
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
  childPid,
  posixAbsPath,
  posixAcceptUnix,
  posixClose,
  posixFd,
  posixKill,
  posixMmapShared,
  posixMunmapShared,
  posixOpenFile,
  posixPollFd,
  posixSendmsgUnix,
  sharedMemFd,
  unixListenerFd,
  unixSocketFd,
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

export function rejectedBrands(): void {
  const rawNum = 3;
  const rawStr = "/tmp/foo";
  const rawBuf = new Uint8Array(16);
  const emptyI32 = new Int32Array(4);
  const fd = posixFd(3);
  const listener = unixListenerFd(4);
  const sock = unixSocketFd(5);

  // @ts-expect-error raw number is not PosixFd
  posixClose(rawNum);
  // @ts-expect-error UnixListenerFd is not UnixSocketFd
  posixSendmsgUnix(listener, rawBuf, 0, 1, emptyI32, 0);
  // @ts-expect-error PosixFd is not UnixListenerFd
  posixAcceptUnix(fd, emptyI32);
  // @ts-expect-error UnixSocketFd is not UnixListenerFd
  posixAcceptUnix(sock, emptyI32);
  // @ts-expect-error raw string is not PosixAbsPath
  posixOpenFile(rawStr, POSIX_O_RDONLY, 0);
  // @ts-expect-error raw Uint8Array is not MmapSharedView
  posixMunmapShared(rawBuf);
  // @ts-expect-error raw number is not ChildPid
  posixKill(rawNum, POSIX_SIGTERM);
  // @ts-expect-error raw number is not PosixSignal
  posixKill(childPid(1), rawNum);
  // @ts-expect-error PosixFd is not SharedMemFd
  posixMmapShared(fd, 4096);

  // Valid calls with admitted brands
  posixOpenFile(posixAbsPath(rawStr), POSIX_O_RDONLY, 0);
  const v = posixMmapShared(sharedMemFd(6), 4096);
  posixMunmapShared(v);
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
  posixMmapShared,
  posixMunmapShared,
  posixPollFd,
  sharedMemFd,
  unixSocketFd,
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
const v = posixMmapShared(sharedMemFd(99), 4096);
console.log(inspectView(v, unixSocketFd(99)));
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
    "compiled native binary exercises FD control, Unix sockets + SCM_RIGHTS + MAP_SHARED, spawn, event-driven wait, kill, and execReplace",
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
  childPid,
  posixAbsPath,
  posixAcceptUnix,
  posixBindUnixListener,
  posixChmod,
  posixClose,
  posixConnectUnix,
  posixDup,
  posixExecReplace,
  posixFd,
  posixGetCloexec,
  posixGetegid,
  posixGeteuid,
  posixGetpid,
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
  posixWaitPidExit,
  posixWaitpidNonblock,
  posixWrite,
  sharedMemFd,
  unixListenerFd,
  unixSocketFd,
} from "@scriptc/experimental";
import type { Int32 } from "@scriptc/types";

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
  const sock = unixSocketFd(Number(process.argv[3]!) | 0);
  const pollRc = posixPollFd(sock, POSIX_POLLIN, 5000);
  if ((pollRc & POSIX_POLLIN) === 0) process.exit(10);

  const rxBuf = new Uint8Array(16);
  const rxFds = new Int32Array(4);
  const rxCnt = new Int32Array(1);
  const n = posixRecvmsgUnix(sock, rxBuf, 0, rxBuf.length, rxFds, 4, rxCnt);
  if (n !== 4 || rxCnt[0] !== 1) process.exit(11);
  if (rxBuf[0] !== 0x50 || rxBuf[1] !== 0x49 || rxBuf[2] !== 0x4e || rxBuf[3] !== 0x47)
    process.exit(12);

  const shmFd = sharedMemFd(rxFds[0]!);
  // Received SCM_RIGHTS fd must have CLOEXEC set!
  if (posixGetCloexec(shmFd) !== 1) process.exit(13);

  const view = posixMmapShared(shmFd, 4096);
  if (view.byteLength !== 4096) process.exit(14);
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
  const parentMagic = dv.getUint32(0, true);
  if (parentMagic !== 0x12345678) process.exit(15);

  // Write response payload into MAP_SHARED region (both DataView + subarray + indexing).
  dv.setUint32(4, 0xdeadbeef, true);
  const slice = view.subarray(8, 12);
  slice[0] = 0x4f;
  slice[1] = 0x4b;
  slice[2] = 0x21;
  slice[3] = 0x00;

  const unmapRc = posixMunmapShared(view);
  if (unmapRc !== 0) process.exit(16);
  // Idempotent double-unmap must succeed and not crash.
  if (posixMunmapShared(view) !== 0) process.exit(17);

  posixClose(shmFd);
  const ack = new Uint8Array([0x50, 0x4f, 0x4e, 0x47]);
  const emptyFds = new Int32Array(0);
  const sent = posixSendmsgUnix(sock, ack, 0, 4, emptyFds, 0);
  if (sent !== 4) process.exit(18);
  posixClose(sock);
  process.exit(42);
}

if (mode === "child-wait-signal") {
  const readyFd = posixFd(Number(process.argv[3]!) | 0);
  const b = new Uint8Array([0x52]);
  posixWrite(readyFd, b, 0, 1);
  posixClose(readyFd);
  // Block on a pipe read until signaled (zero spin loop).
  const p = new Int32Array(2);
  posixPipeCloexec(p);
  const rfd = posixFd(p[0]!);
  posixPollFd(rfd, POSIX_POLLIN, 10000);
  process.exit(99);
}

if (mode === "child-exec-pre") {
  const pipeWriteFd = posixFd(Number(process.argv[3]!) | 0);
  const selfPath = posixAbsPath(process.execPath);
  const argvBytes = packNul([process.execPath, "child-exec-post", String(pipeWriteFd)]);
  const inherit = new Int32Array([pipeWriteFd]);
  const rc = posixExecReplace(selfPath, argvBytes, 3, inherit, 1);
  // Only reached if execv failed.
  process.exit(rc < 0 ? 77 : 78);
}

if (mode === "child-exec-post") {
  const pipeWriteFd = posixFd(Number(process.argv[3]!) | 0);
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

// ── Parent test driver ────────────────────────────────────────────────
const workDir = process.argv[3]!;
const selfPath = posixAbsPath(process.execPath);

// 1. FD control, file ops, pipe, poll, process identity
const filePath = posixAbsPath(workDir + "/file.bin");
const fFdNum: Int32 = posixOpenFile(
  filePath,
  POSIX_O_RDWR | POSIX_O_CREAT | POSIX_O_EXCL | POSIX_O_CLOEXEC,
  0o600,
);
if (fFdNum < 0) throw new Error("openFile failed: " + fFdNum);
const fFd = posixFd(fFdNum);
const cloexecInitial = posixGetCloexec(fFd);
const dupNum = posixDup(fFd);
if (dupNum < 0) throw new Error("dup failed: " + dupNum);
const dupFd = posixFd(dupNum);
const dupCloexec = posixGetCloexec(dupFd);
const setClearRc = posixSetCloexec(dupFd, 0);
const cloexecCleared = posixGetCloexec(dupFd);
const setRestoreRc = posixSetCloexec(dupFd, 1);
const cloexecRestored = posixGetCloexec(dupFd);
const nonblockRc = posixSetNonblock(dupFd, 1);
const payload = new TextEncoder().encode("HELLO_POSIX_WORLD");
const wrote = posixWrite(fFd, payload, 0, payload.length);
posixClose(dupFd);
posixClose(fFd);

const chmodRc = posixChmod(filePath, 0o640);
const rFdNum = posixOpenFile(filePath, POSIX_O_RDONLY | POSIX_O_CLOEXEC, 0);
const rFd = posixFd(rFdNum);
const readBuf = new Uint8Array(32);
const readN = posixRead(rFd, readBuf, 4, payload.length);
const readText = new TextDecoder().decode(readBuf.subarray(4, 4 + readN));
posixClose(rFd);

// Negative error checks (must return < 0 without throwing)
const badCloseRc = posixClose(posixFd(999999));
const badReadBoundsRc = posixRead(posixFd(0), readBuf, 30, 10);
const exclAgainRc = posixOpenFile(
  filePath,
  POSIX_O_WRONLY | POSIX_O_CREAT | POSIX_O_EXCL | POSIX_O_TRUNC,
  0o600,
);
const unlinkRc = posixUnlink(filePath);

const pipeFds = new Int32Array(2);
const pipeRc = posixPipeCloexec(pipeFds);
const pipeR = posixFd(pipeFds[0]!);
const pipeW = posixFd(pipeFds[1]!);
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

// 2. socketpair + shmCreateAnon + mmapShared + SCM_RIGHTS + spawnInheriting + waitPidExit
const spFds = new Int32Array(2);
const spRc = posixSocketpairUnix(spFds);
if (spRc !== 0) throw new Error("socketpair failed: " + spRc);
const parentSock = unixSocketFd(spFds[0]!);
const childSock = unixSocketFd(spFds[1]!);

const shmFdNum = posixShmCreateAnon(4096);
if (shmFdNum < 0) throw new Error("shmCreateAnon failed: " + shmFdNum);
const shmFd = sharedMemFd(shmFdNum);
const shmView = posixMmapShared(shmFd, 4096);
const shmDv = new DataView(shmView.buffer, shmView.byteOffset, shmView.byteLength);
shmDv.setUint32(0, 0x12345678, true);

const spawnOut = new Int32Array(4);
const childArgv = packNul([process.execPath, "child-shm-scm", String(childSock)]);
const emptyBytes = new Uint8Array(0);
const inheritList = new Int32Array([childSock]);
const spawnRc = posixSpawnInheriting(
  selfPath,
  childArgv,
  3,
  emptyBytes,
  -1,
  inheritList,
  1,
  POSIX_STDIO_INHERIT,
  spawnOut,
);
if (spawnRc !== 0) throw new Error("spawn shm child failed: " + spawnRc);
posixClose(childSock);
const shmChild = childPid(spawnOut[0]!);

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
const childTag = new TextDecoder().decode(shmView.subarray(8, 11));
const parentUnmapRc = posixMunmapShared(shmView);
posixClose(shmFd);
posixClose(parentSock);

// 3. Unix listener + connect + accept (peerUid/peerPid) + peerCred + peek + shutdown
const sockPath = posixAbsPath(workDir + "/srv.sock");
const listenerNum = posixBindUnixListener(sockPath, 0o600, 16);
if (listenerNum < 0) throw new Error("bindUnixListener failed: " + listenerNum);
const listener = unixListenerFd(listenerNum);
const clientNum = posixConnectUnix(sockPath, 1);
if (clientNum < 0) throw new Error("connectUnix failed: " + clientNum);
const client = unixSocketFd(clientNum);

const acceptPoll = posixPollFd(listener, POSIX_POLLIN, 5000);
const meta = new Int32Array(3);
const acceptRc = posixAcceptUnix(listener, meta);
if (acceptRc !== 0) throw new Error("acceptUnix failed: " + acceptRc);
const accepted = unixSocketFd(meta[0]!);
const acceptUidOk = meta[1] === uid;
const acceptPidOk = meta[2] === pid;

const cred = new Int32Array(2);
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
const sigOut = new Int32Array(4);
const sigArgv = packNul([process.execPath, "child-wait-signal", String(readyPipe[1]!)]);
const sigInherit = new Int32Array([readyPipe[1]!]);
const sigSpawnRc = posixSpawnInheriting(
  selfPath,
  sigArgv,
  3,
  emptyBytes,
  -1,
  sigInherit,
  1,
  POSIX_STDIO_NULL,
  sigOut,
);
if (sigSpawnRc !== 0) throw new Error("spawn sig child failed: " + sigSpawnRc);
posixClose(posixFd(readyPipe[1]!));
const sigChild = childPid(sigOut[0]!);
const readyR = posixFd(readyPipe[0]!);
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
const execOut = new Int32Array(4);
const execArgv = packNul([process.execPath, "child-exec-pre", String(execPipe[1]!)]);
const execInherit = new Int32Array([execPipe[1]!]);
const execSpawnRc = posixSpawnInheriting(
  selfPath,
  execArgv,
  3,
  emptyBytes,
  -1,
  execInherit,
  1,
  POSIX_STDIO_NULL,
  execOut,
);
if (execSpawnRc !== 0) throw new Error("spawn exec child failed: " + execSpawnRc);
posixClose(posixFd(execPipe[1]!));
const execChild = childPid(execOut[0]!);
const execR = posixFd(execPipe[0]!);
posixPollFd(execR, POSIX_POLLIN, 5000);
const execBuf = new Uint8Array(64);
const execN = posixRead(execR, execBuf, 0, execBuf.length);
posixClose(execR);
const execStatus = new Int32Array(2);
const execWaitRc = posixWaitPidExit(execChild, 5000, execStatus);
const execMsg = new TextDecoder().decode(execBuf.subarray(0, execN));
const execPidMatch = execMsg === "EXEC_REPLACED_OK:" + execOut[0];

// 6. POSIX_STDIO_PIPE + custom envNul
const pipeStdioOut = new Int32Array(4);
const pipeStdioArgv = packNul([process.execPath, "child-stdio-pipe"]);
const pipeStdioEnv = packNul(["POSIX_TEST_KEY=CUSTOM_ENV_OK"]);
const emptyI32 = new Int32Array(0);
const pipeStdioRc = posixSpawnInheriting(
  selfPath,
  pipeStdioArgv,
  2,
  pipeStdioEnv,
  1,
  emptyI32,
  0,
  POSIX_STDIO_PIPE,
  pipeStdioOut,
);
if (pipeStdioRc !== 0) throw new Error("spawn stdio pipe failed: " + pipeStdioRc);
const stdioChild = childPid(pipeStdioOut[0]!);
const childInW = posixFd(pipeStdioOut[1]!);
const childOutR = posixFd(pipeStdioOut[2]!);
const childErrR = posixFd(pipeStdioOut[3]!);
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
      badCloseNeg: badCloseRc < 0,
      badReadBoundsNeg: badReadBoundsRc < 0,
      exclAgainNeg: exclAgainRc < 0,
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
            badCloseNeg: true,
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
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
