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
  POSIX_POLLNVAL,
  POSIX_POLLOUT,
  POSIX_SHUT_RD,
  POSIX_SHUT_RDWR,
  POSIX_SHUT_WR,
  POSIX_SIG_LATCH_HUP,
  POSIX_SIG_LATCH_INT,
  POSIX_SIG_LATCH_TERM,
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
  posixAdoptChildPid,
  posixArgvRaw,
  posixBindTcpListener,
  posixClose,
  posixDup2,
  posixEventfdCreate,
  posixFchmodRaw,
  posixFtruncate,
  posixGetenv,
  posixGetsocknameTcp,
  posixGetsocknameUnix,
  posixGetpid,
  posixHostAvailableMemoryBytes,
  posixIsErr,
  posixIsOk,
  posixLinkatRaw,
  posixPidfdOpen,
  posixPollFds,
  posixActionTreeSnapshot,
  posixProcTreeCpuNs,
  posixProcTreeMetrics,
  posixProcTreeRssBytes,
  posixProcessTableRaw,
  posixReaddirFdRaw,
  posixSendtoUnixDgram,
  posixSignalLatchInstall,
  posixSignalLatchPoll,
  posixSocketpairUnixDgram,
  posixVerifyFd,
  posixVerifyTcpListenerFd,
  posixVerifyUnixDgramFd,
  posixWaitFdOrPidExit,
  posixWaitPidRusage,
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
    expect([POSIX_POLLIN, POSIX_POLLOUT, POSIX_POLLERR, POSIX_POLLHUP, POSIX_POLLNVAL]).toEqual([
      1, 2, 4, 8, 16,
    ]);
    expect([POSIX_SIG_LATCH_HUP, POSIX_SIG_LATCH_INT, POSIX_SIG_LATCH_TERM]).toEqual([1, 2, 4]);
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
    expect(() => posixDup2(POSIX_STDIN_FD, 3)).toThrow(/scriptc build/);
    expect(() => posixBindTcpListener("127.0.0.1", 0, 16)).toThrow(/scriptc build/);
    expect(() => posixVerifyTcpListenerFd(3)).toThrow(/scriptc build/);
    expect(() => posixVerifyUnixDgramFd(3)).toThrow(/scriptc build/);
    expect(() => posixAdoptChildPid(1)).toThrow(/scriptc build/);
    expect(() =>
      posixGetsocknameTcp(POSIX_STDIN_FD as never, new Uint8Array(64), new Int32Array(1)),
    ).toThrow(/scriptc build/);
    expect(() => posixGetsocknameUnix(POSIX_STDIN_FD as never, new Uint8Array(64))).toThrow(
      /scriptc build/,
    );
    expect(() => posixEventfdCreate()).toThrow(/scriptc build/);
    expect(() => posixPidfdOpen(1 as never)).toThrow(/scriptc build/);
    expect(() => posixSocketpairUnixDgram(new Int32Array(2))).toThrow(/scriptc build/);
    expect(() => posixSendtoUnixDgram("/tmp/x", new Uint8Array(1), 0, 1)).toThrow(/scriptc build/);
    expect(() => posixArgvRaw(new Uint8Array(0), new Int32Array(1))).toThrow(/scriptc build/);
    expect(() => posixGetenv("PATH", new Uint8Array(0))).toThrow(/scriptc build/);
    expect(() => posixFtruncate(POSIX_STDIN_FD, 0)).toThrow(/scriptc build/);
    expect(() => posixFchmodRaw(3, 0o444)).toThrow(/scriptc build/);
    expect(() => posixLinkatRaw(3, "a", 3, "b", 0)).toThrow(/scriptc build/);
    expect(() => posixReaddirFdRaw(3, new Uint8Array(0))).toThrow(/scriptc build/);
    expect(() =>
      posixPollFds(new Int32Array(1), new Int32Array(1), new Int32Array(1), 1, 0),
    ).toThrow(/scriptc build/);
    expect(() => posixWaitFdOrPidExit(POSIX_STDIN_FD, 1 as never, 0)).toThrow(/scriptc build/);
    expect(() => posixSignalLatchInstall()).toThrow(/scriptc build/);
    expect(() => posixSignalLatchPoll(0)).toThrow(/scriptc build/);
    expect(() => posixHostAvailableMemoryBytes()).toThrow(/scriptc build/);
    expect(() => posixProcTreeRssBytes(1)).toThrow(/scriptc build/);
    expect(() => posixProcessTableRaw(new Uint8Array(0))).toThrow(/scriptc build/);
    expect(() => posixProcTreeCpuNs(1)).toThrow(/scriptc build/);
    expect(() => posixProcTreeMetrics(1, new Float64Array(3))).toThrow(/scriptc build/);
    expect(() =>
      posixActionTreeSnapshot(1, new Int32Array(6), new Float64Array(1), new Uint8Array(0)),
    ).toThrow(/scriptc build/);
    expect(() => posixWaitPidRusage(1 as never, 0, new Int32Array(2), new Float64Array(5))).toThrow(
      /scriptc build/,
    );
    expect(() => posixGetpid()).toThrow(/scriptc build/);
  });

  test("enforces sound phantom aspect branding, narrowing, and subtyping with zero DYN fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-posix-types-"));
    try {
      await linkWorkspacePackages(dir);
      const entry = join(dir, "typecheck.ts");
      await writeFile(
        entry,
        `import {
  FLOCK_EX,
  FLOCK_NB,
  FLOCK_UN,
  POSIX_O_RDONLY,
  POSIX_POLLIN,
  POSIX_POLLNVAL,
  POSIX_SIG_LATCH_HUP,
  POSIX_SIG_LATCH_INT,
  POSIX_SIG_LATCH_TERM,
  POSIX_SIGTERM,
  flockSync,
  posixAbsPath,
  posixAcceptUnix,
  posixAdoptChildPid,
  posixArgvRaw,
  posixBindTcpListener,
  posixClose,
  posixDup2,
  posixEventfdCreate,
  posixFtruncate,
  posixGetenv,
  posixGetsocknameTcp,
  posixGetsocknameUnix,
  posixHostAvailableMemoryBytes,
  posixIsErr,
  posixIsOk,
  posixKill,
  posixMmapShared,
  posixMunmapShared,
  posixOpenFile,
  posixPidfdOpen,
  posixPollFd,
  posixPollFds,
  posixProcTreeRssBytes,
  posixRead,
  posixSendmsgUnix,
  posixSendtoUnixDgram,
  posixShmCreateAnon,
  posixSignalLatchInstall,
  posixSignalLatchPoll,
  posixSocketpairUnixDgram,
  posixVerifyFd,
  posixVerifyLockFd,
  posixVerifyTcpListenerFd,
  posixVerifyUnixDgramFd,
  posixVerifyUnixListenerFd,
  posixVerifyUnixSocketFd,
  posixWaitFdOrPidExit,
  posixWaitPidRusage,
  posixWaitpidNonblock,
  posixWrite,
  type ChildPid,
  type EventFd,
  type LockFd,
  type MmapSharedView,
  type PidFd,
  type PosixFd,
  type TcpListenerFd,
  type UnixDgramFd,
  type UnixListenerFd,
  type UnixSocketFd,
} from "@scriptc/experimental";

export function validSubtyping(
  sock: UnixSocketFd,
  listener: UnixListenerFd,
  tcpListener: TcpListenerFd,
  eventFd: EventFd,
  dgramFd: UnixDgramFd,
  pidFd: PidFd,
  lockFd: LockFd,
  view: MmapSharedView,
): number {
  const genericFd: PosixFd = sock;
  const tcpAsFd: PosixFd = tcpListener;
  const eventAsFd: PosixFd = eventFd;
  const dgramAsFd: PosixFd = dgramFd;
  const pidAsFd: PosixFd = pidFd;
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
  const sub = view.subarray(0, 4);
  const addrBuf = new Uint8Array(64);
  const port1 = new Int32Array(1);
  const rc1 = posixPollFd(genericFd, POSIX_POLLIN, 0);
  const rc2 = posixClose(sock);
  const rc3 = posixClose(listener);
  const rc4 = posixMunmapShared(view);
  const rc5 = posixGetsocknameTcp(tcpListener, addrBuf, port1);
  const rc6 = posixPollFd(eventFd, POSIX_POLLIN, 0);
  const rc7 = posixWrite(eventFd, addrBuf, 0, 8);
  const rc8 = posixRead(dgramFd, addrBuf, 0, 8);
  const rc9 = posixPollFd(pidFd, POSIX_POLLIN, 0);
  const rc10 = posixFtruncate(genericFd, 0) + posixFtruncate(lockFd, 0);
  const rc11 = flockSync(genericFd, FLOCK_EX | FLOCK_NB) + flockSync(lockFd, FLOCK_UN);
  const rc12 =
    posixPollFds(port1, port1, port1, 0, 0) +
    posixSignalLatchInstall() +
    posixSignalLatchPoll(0) +
    posixGetsocknameUnix(listener, addrBuf) +
    posixGetsocknameUnix(sock, addrBuf) +
    posixGetsocknameUnix(dgramFd, addrBuf) +
    posixDup2(genericFd, 10) +
    POSIX_POLLNVAL +
    POSIX_SIG_LATCH_HUP +
    POSIX_SIG_LATCH_INT +
    POSIX_SIG_LATCH_TERM;
  const rc13 = posixClose(tcpAsFd) + posixClose(eventAsFd) + posixClose(dgramAsFd) + posixClose(pidAsFd);
  return (
    dv.byteLength +
    sub.length +
    rc1 +
    rc2 +
    rc3 +
    rc4 +
    rc5 +
    rc6 +
    rc7 +
    rc8 +
    rc9 +
    rc10 +
    rc11 +
    rc12 +
    rc13
  );
}

export function rejectedBrands(
  fd: PosixFd,
  listener: UnixListenerFd,
  sock: UnixSocketFd,
  tcpListener: TcpListenerFd,
  eventFd: EventFd,
  dgramFd: UnixDgramFd,
  pidFd: PidFd,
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
  const maybeTcp = posixVerifyTcpListenerFd(rawNum);
  const maybeDgram = posixVerifyUnixDgramFd(rawNum);
  const maybeBoundTcp = posixBindTcpListener("127.0.0.1", 0, 16);
  const maybeEvent = posixEventfdCreate();
  const maybePidFd = posixPidfdOpen(child);
  const maybeLock = posixVerifyLockFd(rawNum);
  const maybeAdoptedChild = posixAdoptChildPid(rawNum);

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
  // @ts-expect-error raw number is not TcpListenerFd
  posixGetsocknameTcp(rawNum, rawBuf, emptyI32);
  // @ts-expect-error PosixFd is not TcpListenerFd
  posixGetsocknameTcp(fd, rawBuf, emptyI32);
  // @ts-expect-error UnixListenerFd is not TcpListenerFd
  posixGetsocknameTcp(listener, rawBuf, emptyI32);
  // @ts-expect-error unnarrowed TcpListenerFd | PosixErrno is not TcpListenerFd
  posixGetsocknameTcp(maybeTcp, rawBuf, emptyI32);
  // @ts-expect-error unnarrowed TcpListenerFd | PosixErrno is not PosixFd
  posixClose(maybeBoundTcp);
  // @ts-expect-error unnarrowed EventFd | PosixErrno is not PosixFd
  posixClose(maybeEvent);
  // @ts-expect-error unnarrowed PidFd | PosixErrno is not PosixFd
  posixClose(maybePidFd);
  // @ts-expect-error unnarrowed UnixDgramFd | PosixErrno is not PosixFd
  posixClose(maybeDgram);
  // @ts-expect-error raw number is not ChildPid
  posixPidfdOpen(rawNum);
  // @ts-expect-error unnarrowed ChildPid | PosixErrno is not ChildPid
  posixKill(maybeAdoptedChild, POSIX_SIGTERM);
  // @ts-expect-error unnarrowed ChildPid | PosixErrno is not ChildPid
  posixPidfdOpen(maybeAdoptedChild);
  // @ts-expect-error PidFd is not ChildPid
  posixPidfdOpen(pidFd);
  // @ts-expect-error TcpListenerFd is not UnixListenerFd
  posixAcceptUnix(tcpListener, emptyU32);
  // @ts-expect-error EventFd is not TcpListenerFd
  posixGetsocknameTcp(eventFd, rawBuf, emptyI32);
  // @ts-expect-error UnixDgramFd is not UnixSocketFd
  posixSendmsgUnix(dgramFd, rawBuf, 0, 1, emptyI32, 0);
  // @ts-expect-error raw number is not PosixFd
  posixFtruncate(rawNum, 0);
  // @ts-expect-error raw number is not UnixListenerFd | UnixSocketFd | UnixDgramFd
  posixGetsocknameUnix(rawNum, rawBuf);
  // @ts-expect-error generic PosixFd is not a Unix socket descriptor
  posixGetsocknameUnix(fd, rawBuf);
  // @ts-expect-error TcpListenerFd is not a Unix socket descriptor
  posixGetsocknameUnix(tcpListener, rawBuf);
  // @ts-expect-error EventFd is not a Unix socket descriptor
  posixGetsocknameUnix(eventFd, rawBuf);
  // @ts-expect-error unnarrowed UnixListenerFd | PosixErrno is not UnixListenerFd
  posixGetsocknameUnix(maybeListener, rawBuf);
  // @ts-expect-error raw number is not PosixFd
  posixDup2(rawNum, 5);
  // @ts-expect-error unnarrowed PosixFd | PosixErrno is not PosixFd
  posixDup2(maybeFd, 5);
  const maybeDup2 = posixDup2(fd, 5);
  // @ts-expect-error unnarrowed PosixFd | PosixErrno return from posixDup2 is not PosixFd
  posixClose(maybeDup2);
  if (posixIsOk(maybeDup2)) posixClose(maybeDup2);
  // @ts-expect-error raw number is not PosixFd
  posixWaitFdOrPidExit(rawNum, child, 0);
  // @ts-expect-error raw number is not ChildPid
  posixWaitFdOrPidExit(fd, rawNum, 0);
  // @ts-expect-error unnarrowed ChildPid | PosixErrno is not ChildPid
  posixWaitFdOrPidExit(fd, maybeAdoptedChild, 0);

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
  if (posixIsOk(maybeTcp)) {
    posixGetsocknameTcp(maybeTcp, rawBuf, emptyI32);
    posixClose(maybeTcp);
  }
  if (posixIsOk(maybeBoundTcp)) {
    posixGetsocknameTcp(maybeBoundTcp, rawBuf, emptyI32);
    posixClose(maybeBoundTcp);
  }
  if (posixIsOk(maybeEvent)) {
    posixClose(maybeEvent);
  }
  if (posixIsOk(maybePidFd)) {
    posixClose(maybePidFd);
  }
  if (posixIsOk(maybeAdoptedChild)) {
    const adoptedChild: ChildPid = maybeAdoptedChild;
    posixKill(adoptedChild, POSIX_SIGTERM);
    posixWaitpidNonblock(adoptedChild, emptyI32);
    posixWaitFdOrPidExit(fd, adoptedChild, 0);
  }
  if (posixIsOk(maybeDgram)) {
    const admittedDgram: UnixDgramFd = maybeDgram;
    posixClose(admittedDgram);
  }
  if (posixIsOk(maybeLock)) {
    flockSync(maybeLock, FLOCK_EX | FLOCK_NB);
    posixFtruncate(maybeLock, 0);
    posixClose(maybeLock);
  }
  posixSocketpairUnixDgram(emptyI32);
  posixSendtoUnixDgram("/tmp/x", rawBuf, 0, 1);
  posixArgvRaw(rawBuf, emptyI32);
  posixGetenv("PATH", rawBuf);
  const availMem = posixHostAvailableMemoryBytes();
  const procRss = posixProcTreeRssBytes(rawNum);
  const ru5 = new Float64Array(5);
  // @ts-expect-error raw number is not ChildPid
  posixWaitPidRusage(rawNum, 0, emptyI32, ru5);
  // @ts-expect-error Int32Array is not Float64Array
  posixWaitPidRusage(child, 0, emptyI32, emptyI32);
  posixWaitPidRusage(child, 0, emptyI32, ru5);
  void (availMem + procRss);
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
  posixBindTcpListener,
  posixClose,
  posixEventfdCreate,
  posixGetsocknameTcp,
  posixIsOk,
  posixMmapShared,
  posixMunmapShared,
  posixPollFd,
  posixShmCreateAnon,
  posixVerifyUnixDgramFd,
  posixVerifyUnixSocketFd,
  type EventFd,
  type MmapSharedView,
  type PosixFd,
  type TcpListenerFd,
  type UnixDgramFd,
  type UnixSocketFd,
} from "@scriptc/experimental";

export function inspectView(
  view: MmapSharedView,
  sock: UnixSocketFd,
  tcp: TcpListenerFd,
  efd: EventFd,
  dgram: UnixDgramFd,
): number {
  const genericFd: PosixFd = sock;
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
  const sub = view.subarray(0, 4);
  const addr = new Uint8Array(64);
  const port1 = new Int32Array(1);
  const a = posixPollFd(genericFd, POSIX_POLLIN, 0);
  const b = posixMunmapShared(view);
  const c = posixClose(sock);
  const d = posixGetsocknameTcp(tcp, addr, port1) + posixClose(tcp);
  const e = posixPollFd(efd, POSIX_POLLIN, 0) + posixClose(efd);
  const f = posixClose(dgram);
  return (view[0] ?? 0) + view.byteLength + dv.byteLength + sub.length + a + b + c + d + e + f;
}
const shm = posixShmCreateAnon(4096);
const sock = posixVerifyUnixSocketFd(99);
const tcp = posixBindTcpListener("127.0.0.1", 0, 16);
const efd = posixEventfdCreate();
const dgram = posixVerifyUnixDgramFd(99);
if (posixIsOk(shm) && posixIsOk(sock) && posixIsOk(tcp) && posixIsOk(efd) && posixIsOk(dgram)) {
  const v = posixMmapShared(shm, 4096);
  console.log(inspectView(v, sock, tcp, efd, dgram));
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
        expect(fn!.params[2]!.type).toEqual({ kind: "f64" });
        expect(fn!.params[3]!.type).toEqual({ kind: "f64" });
        expect(fn!.params[4]!.type).toEqual({ kind: "f64" });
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

if (mode === "child-peer-closed-sock") {
  const rawSock = Number(process.argv[3]!) | 0;
  const sockRes = posixVerifyUnixSocketFd(rawSock);
  let recvRc = -999;
  if (posixIsOk(sockRes)) {
    const rxBuf = new Uint8Array(16);
    const ancFds = new Int32Array(4);
    const ancCnt = new Int32Array(1);
    recvRc = posixRecvmsgUnix(sockRes, rxBuf, 0, 16, ancFds, 4, ancCnt);
    posixClose(sockRes);
  } else {
    const fdRes = posixVerifyFd(rawSock);
    if (posixIsOk(fdRes)) posixClose(fdRes);
  }
  // Also exercise an in-process socketpair whose peer closes before posixVerifyUnixSocketFd.
  const localPair = new Int32Array(2);
  let localVerifyOk = false;
  let localRecvRc = -999;
  if (posixSocketpairUnix(localPair) === 0) {
    const p1 = posixVerifyFd(localPair[1]!);
    if (posixIsOk(p1)) posixClose(p1);
    const p0 = posixVerifyUnixSocketFd(localPair[0]!);
    localVerifyOk = posixIsOk(p0);
    if (posixIsOk(p0)) {
      const rxBuf = new Uint8Array(16);
      const ancFds = new Int32Array(4);
      const ancCnt = new Int32Array(1);
      localRecvRc = posixRecvmsgUnix(p0, rxBuf, 0, 16, ancFds, 4, ancCnt);
      posixClose(p0);
    } else {
      const f0 = posixVerifyFd(localPair[0]!);
      if (posixIsOk(f0)) posixClose(f0);
    }
  }
  console.log(
    JSON.stringify({
      inheritedVerifyOk: posixIsOk(sockRes),
      inheritedRecvRc: recvRc,
      localVerifyOk,
      localRecvRc,
    }),
  );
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

        // Also verify posixVerifyUnixSocketFd rejects a non-listening, unconnected AF_UNIX SOCK_STREAM socket
        // with -ENOTCONN, while admitting a peer-closed AF_UNIX socketpair() fd so recvmsg observes 0 EOF.
        const helperC = join(dir, "unconnected_sock.c");
        const helperBin = join(dir, "unconnected_sock");
        await writeFile(
          helperC,
          `#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc < 3) return 2;
  int fd = -1;
  if (strcmp(argv[2], "child-peer-closed-sock") == 0) {
    int sp[2] = { -1, -1 };
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sp) != 0) return 5;
    close(sp[1]);
    fd = sp[0];
  } else {
    fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return 3;
  }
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

        const peerClosed = await execFileAsync(helperBin, [outExe, "child-peer-closed-sock"]);
        expect(peerClosed.stderr).toBe("");
        expect(JSON.parse(peerClosed.stdout.trim())).toEqual({
          inheritedVerifyOk: true,
          inheritedRecvRc: 0,
          localVerifyOk: true,
          localRecvRc: 0,
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(process.platform === "win32")(
    "compiled native binary exercises Wave 3B TCP listener, eventfd, pidfd, unix dgram, sendto, argvRaw, getenv, and ftruncate+flockSync intrinsics",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "scriptc-posix-w3b-"));
      try {
        await linkWorkspacePackages(dir);
        const entry = join(dir, "w3b.ts");
        const outExe = join(dir, "w3b");
        await writeFile(
          entry,
          `import {
  FLOCK_EX,
  FLOCK_NB,
  FLOCK_OK,
  FLOCK_UN,
  POSIX_O_CLOEXEC,
  POSIX_O_CREAT,
  POSIX_O_RDWR,
  POSIX_O_TRUNC,
  POSIX_POLLIN,
  POSIX_POLLNVAL,
  POSIX_POLLOUT,
  POSIX_SIG_LATCH_HUP,
  POSIX_SIG_LATCH_INT,
  POSIX_SIG_LATCH_TERM,
  POSIX_SIGTERM,
  POSIX_STDIO_NULL,
  POSIX_STDOUT_FD,
  flockSync,
  posixAbsPath,
  posixAdoptChildPid,
  posixArgvRaw,
  posixBindTcpListener,
  posixBindUnixListener,
  posixClose,
  posixDup,
  posixDup2,
  posixEventfdCreate,
  posixExecReplace,
  posixFtruncate,
  posixGetCloexec,
  posixGetenv,
  posixGetpid,
  posixGetsocknameTcp,
  posixGetsocknameUnix,
  posixIsOk,
  posixKill,
  posixMmapShared,
  posixMunmapShared,
  posixOpenFile,
  posixPidfdOpen,
  posixPollFd,
  posixPollFds,
  posixPipeCloexec,
  posixRead,
  posixSendtoUnixDgram,
  posixSetCloexec,
  posixShmCreateAnon,
  posixSignalLatchInstall,
  posixSignalLatchPoll,
  posixSocketpairUnix,
  posixSocketpairUnixDgram,
  posixSpawnInheriting,
  posixUnlink,
  posixVerifyFd,
  posixVerifyLockFd,
  posixVerifyTcpListenerFd,
  posixVerifyUnixDgramFd,
  posixVerifyUnixSocketFd,
  posixWaitFdOrPidExit,
  posixWaitPidExit,
  posixWaitpidNonblock,
  posixWrite,
  type ChildPid,
  type UnixDgramFd,
} from "@scriptc/experimental";

function packNul(items: string[]): Uint8Array {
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
    const c = chunks[i]!;
    out.set(c, pos);
    pos += c.length;
    out[pos++] = 0;
  }
  return out;
}

function splitNul(buf: Uint8Array, byteLen: number): string[] {
  const dec = new TextDecoder();
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < byteLen; i++) {
    if (buf[i] === 0) {
      parts.push(dec.decode(buf.subarray(start, i)));
      start = i + 1;
    }
  }
  return parts;
}

const mode = process.argv[2] ?? "";

if (mode === "child-wait-eof") {
  const rawPipeR = parseInt(process.argv[3] ?? "-1", 10);
  const pipeR = posixVerifyFd(rawPipeR);
  if (!posixIsOk(pipeR)) process.exit(11);
  posixPollFd(pipeR, POSIX_POLLIN, 5000);
  const tmp = new Uint8Array(4);
  posixRead(pipeR, tmp, 0, tmp.length);
  posixClose(pipeR);
  process.exit(0);
}

if (mode === "child-exit-code") {
  const code = parseInt(process.argv[3] ?? "0", 10);
  process.exit(code);
}

if (mode === "child-unlisted-tcp") {
  const rawTcp = parseInt(process.argv[3] ?? "-1", 10);
  const rc = posixVerifyTcpListenerFd(rawTcp);
  console.log(JSON.stringify({ unlistedTcpRc: rc }));
  process.exit(0);
}

if (mode === "child-dgram-send") {
  const fsTarget = process.argv[3] ?? "";
  const absTarget = process.argv[4] ?? "";
  const payload = new TextEncoder().encode("XXREADY=1YY");
  const fsSent = posixSendtoUnixDgram(fsTarget, payload, 2, 7);
  const absSent = absTarget.length > 0 ? posixSendtoUnixDgram(absTarget, payload, 2, 7) : 0;
  console.log(JSON.stringify({ fsSent, absSent }));
  process.exit(0);
}

if (mode === "child-raw-argv") {
  const forkArgc1 = new Int32Array(1);
  const forkNeed = posixArgvRaw(new Uint8Array(0), forkArgc1);
  const forkBuf = new Uint8Array(forkNeed > 0 ? forkNeed : 1);
  const forkWritten = posixArgvRaw(forkBuf, forkArgc1);
  console.log(
    JSON.stringify({
      processArgvTail: process.argv.slice(2),
      rawArgc: forkArgc1[0],
      rawTail: splitNul(forkBuf, forkWritten).slice(1),
    }),
  );
  process.exit(0);
}

if (mode === "child-adopt-parentage") {
  const leaderPid = parseInt(process.argv[3] ?? "-1", 10);
  const workerTid = parseInt(process.argv[4] ?? "-1", 10);
  const grandchildPid = parseInt(process.argv[5] ?? "-1", 10);
  const tracedGrandchild = parseInt(process.argv[6] ?? "0", 10);
  const tracedTid = parseInt(process.argv[7] ?? "0", 10);
  const adoptLeaderRes = posixAdoptChildPid(leaderPid);
  const adoptTidRes = posixAdoptChildPid(workerTid);
  const adoptGrandchildRes = posixAdoptChildPid(grandchildPid);
  console.log(
    JSON.stringify({
      adoptLeaderOk: adoptLeaderRes === leaderPid,
      adoptTidRc: adoptTidRes,
      adoptGrandchildRc: adoptGrandchildRes,
      tracedGrandchild,
      tracedTid,
    }),
  );
  process.exit(0);
}

if (mode === "child-signal-latch") {
  const installRc = posixSignalLatchInstall();
  const initialPoll = posixSignalLatchPoll(0);
  const selfPid = posixGetpid();
  process.kill(selfPid, "SIGTERM");
  process.kill(selfPid, "SIGHUP");
  const maskPeek = posixSignalLatchPoll(0);
  const maskClear = posixSignalLatchPoll(1);
  const maskAfterClear = posixSignalLatchPoll(0);
  process.kill(selfPid, "SIGINT");
  const intMask = posixSignalLatchPoll(1);
  const intAfterClear = posixSignalLatchPoll(0);

  console.log(
    JSON.stringify({
      installRc,
      initialPoll,
      maskPeek,
      maskClear,
      maskAfterClear,
      intMask,
      intAfterClear,
    }),
  );
  process.exit(0);
}

if (mode === "child-dup2-exec") {
  const selfExecPath = posixAbsPath(process.execPath);
  if (!selfExecPath) process.exit(31);
  const p = new Int32Array(2);
  if (posixPipeCloexec(p) !== 0) process.exit(32);
  const rfd = posixVerifyFd(p[0]!);
  const wfd = posixVerifyFd(p[1]!);
  if (!posixIsOk(rfd) || !posixIsOk(wfd)) process.exit(33);
  const payload = new TextEncoder().encode("DUP2_OK");
  if (posixWrite(wfd, payload, 0, payload.length) !== payload.length) process.exit(34);
  posixClose(wfd);
  const slot = 49;
  const dupTarget = posixDup2(rfd, slot);
  if (!posixIsOk(dupTarget) || dupTarget !== slot) process.exit(35);
  posixClose(rfd);
  // Set FD_CLOEXEC back on slot, then prove oldFd === targetFd clears FD_CLOEXEC too!
  if (posixSetCloexec(dupTarget, 1) !== 0) process.exit(36);
  if (posixGetCloexec(dupTarget) !== 1) process.exit(37);
  const dupSame = posixDup2(dupTarget, slot);
  if (!posixIsOk(dupSame) || dupSame !== slot) process.exit(38);
  if (posixGetCloexec(dupSame) !== 0) process.exit(39);
  const nextArgv = packNul([process.execPath, "child-dup2-read", String(slot)]);
  const rc = posixExecReplace(selfExecPath, nextArgv, 3, new Int32Array(0), 0);
  console.error("execReplace failed: " + rc);
  process.exit(40);
}

if (mode === "child-dup2-read") {
  const slot = parseInt(process.argv[3] ?? "-1", 10);
  const inherited = posixVerifyFd(slot);
  if (!posixIsOk(inherited)) process.exit(41);
  const cloexecAfterExec = posixGetCloexec(inherited);
  const rx = new Uint8Array(16);
  const n = posixRead(inherited, rx, 0, rx.length);
  posixClose(inherited);
  const text = n > 0 ? new TextDecoder().decode(rx.subarray(0, n)) : "";
  console.log(JSON.stringify({ slot, cloexecAfterExec, text }));
  process.exit(0);
}

if (mode === "child-getsockname-abs") {
  const rawFd = parseInt(process.argv[3] ?? "-1", 10);
  const dgram = posixVerifyUnixDgramFd(rawFd);
  if (!posixIsOk(dgram)) process.exit(45);
  const smallRc = posixGetsocknameUnix(dgram, new Uint8Array(4));
  const buf = new Uint8Array(64);
  const len = posixGetsocknameUnix(dgram, buf);
  const bytes: number[] = [];
  for (let i = 0; i < len; i++) bytes.push(buf[i]!);
  posixClose(dgram);
  console.log(JSON.stringify({ smallRc, len, bytes }));
  process.exit(0);
}

if (mode === "child-getsockname-108") {
  const rawFd = parseInt(process.argv[3] ?? "-1", 10);
  const dgram = posixVerifyUnixDgramFd(rawFd);
  if (!posixIsOk(dgram)) process.exit(46);
  const short107Rc = posixGetsocknameUnix(dgram, new Uint8Array(107));
  const buf = new Uint8Array(128);
  const len = posixGetsocknameUnix(dgram, buf);
  const path = len > 0 ? new TextDecoder().decode(buf.subarray(0, len)) : "";
  posixClose(dgram);
  console.log(JSON.stringify({ short107Rc, len, path }));
  process.exit(0);
}

if (mode === "child-dup2-stdout") {
  const p = new Int32Array(2);
  if (posixPipeCloexec(p) !== 0) process.exit(51);
  const rfd = posixVerifyFd(p[0]!);
  const wfd = posixVerifyFd(p[1]!);
  if (!posixIsOk(rfd) || !posixIsOk(wfd)) process.exit(52);
  const savedOut = posixDup(POSIX_STDOUT_FD);
  if (!posixIsOk(savedOut)) process.exit(53);
  // Write to buffered stdout before redirecting fd 1 -> pipe write end.
  process.stdout.write("BEFORE_DUP2\\n");
  const dupRc = posixDup2(wfd, 1);
  if (!posixIsOk(dupRc)) process.exit(54);
  posixClose(wfd);
  // Write after dup2 -> must land in the pipe and settle before restoring fd 1.
  process.stdout.write("AFTER_DUP2\\n");
  const restoreRc = posixDup2(savedOut, 1);
  if (!posixIsOk(restoreRc)) process.exit(55);
  posixClose(savedOut);
  const rx = new Uint8Array(64);
  let total = 0;
  while (total < rx.length) {
    const n = posixRead(rfd, rx, total, rx.length - total);
    if (n <= 0) break;
    total += n;
  }
  posixClose(rfd);
  const pipeText = new TextDecoder().decode(rx.subarray(0, total));
  console.log(JSON.stringify({ dupRc, restoreRc, pipeText }));
  process.exit(0);
}

const workDir = process.argv[3] ?? "";
const dec = new TextDecoder();
const enc = new TextEncoder();

// 1. posixBindTcpListener + posixVerifyTcpListenerFd + posixGetsocknameTcp (IPv4 + IPv6 + errors)
const tcpV4 = posixBindTcpListener("127.0.0.1", 0, 16);
if (!posixIsOk(tcpV4)) throw new Error("bind IPv4 failed: " + tcpV4);
const tcpV4Cloexec = posixGetCloexec(tcpV4);
const tcpV4Verified = posixVerifyTcpListenerFd(tcpV4);
const addrBuf = new Uint8Array(64);
const port1 = new Int32Array(1);
const v4AddrLen = posixGetsocknameTcp(tcpV4, addrBuf, port1);
const v4Addr = v4AddrLen > 0 ? dec.decode(addrBuf.subarray(0, v4AddrLen)) : "";
const v4Port = port1[0]!;
const getsockSmallAddrRc = posixGetsocknameTcp(tcpV4, new Uint8Array(3), port1);
const getsockSmallPortRc = posixGetsocknameTcp(tcpV4, addrBuf, new Int32Array(0));
posixClose(tcpV4);
const closedTcpVerifyRc = posixVerifyTcpListenerFd(tcpV4);
const closedGetsockRc = posixGetsocknameTcp(tcpV4, addrBuf, port1);

const tcpV6 = posixBindTcpListener("::1", 0, 16);
let v6BoundOk = false;
let v6Addr = "";
let v6Port = 0;
let v6VerifiedOk = false;
if (posixIsOk(tcpV6)) {
  v6BoundOk = true;
  v6VerifiedOk = posixVerifyTcpListenerFd(tcpV6) === tcpV6;
  const v6Port1 = new Int32Array(1);
  const v6Len = posixGetsocknameTcp(tcpV6, addrBuf, v6Port1);
  if (v6Len > 0) {
    v6Addr = dec.decode(addrBuf.subarray(0, v6Len));
    v6Port = v6Port1[0]!;
  }
  posixClose(tcpV6);
}

const bindBadIpRc = posixBindTcpListener("not-a-literal-ip", 0, 16);
const bindEmptyIpRc = posixBindTcpListener("", 0, 16);
const bindNegPortRc = posixBindTcpListener("127.0.0.1", -1, 16);
const bindHiPortRc = posixBindTcpListener("127.0.0.1", 65536, 16);
const bindBadBacklogRc = posixBindTcpListener("127.0.0.1", 0, 0);
const verifyNegFdRc = posixVerifyTcpListenerFd(-1);

// Verify Unix listener is rejected by posixVerifyTcpListenerFd with -EINVAL
const unixSockPath = posixAbsPath(workDir + "/unix-not-tcp.sock");
if (!unixSockPath) throw new Error("unixSockPath invalid");
const unixListener = posixBindUnixListener(unixSockPath, 0o600, 8);
if (!posixIsOk(unixListener)) throw new Error("bind unix failed: " + unixListener);
const unixAsTcpVerifyRc = posixVerifyTcpListenerFd(unixListener);
posixClose(unixListener);
posixUnlink(unixSockPath);

// 2. posixFtruncate + flockSync (on both PosixFd and LockFd without casts)
const truncPath = posixAbsPath(workDir + "/trunc.lock");
if (!truncPath) throw new Error("truncPath invalid");
const regFd = posixOpenFile(
  truncPath,
  POSIX_O_RDWR | POSIX_O_CREAT | POSIX_O_TRUNC | POSIX_O_CLOEXEC,
  0o600,
);
if (!posixIsOk(regFd)) throw new Error("open trunc.lock failed: " + regFd);
const regAsTcpVerifyRc = posixVerifyTcpListenerFd(regFd);
const initialBytes = enc.encode("0123456789");
posixWrite(regFd, initialBytes, 0, initialBytes.length);
const flockPosixEx = flockSync(regFd, FLOCK_EX | FLOCK_NB);
const flockPosixUn = flockSync(regFd, FLOCK_UN);
const truncShrinkRc = posixFtruncate(regFd, 4);
const lockFd = posixVerifyLockFd(regFd);
if (!posixIsOk(lockFd)) throw new Error("verifyLockFd failed: " + lockFd);
const flockLockEx = flockSync(lockFd, FLOCK_EX | FLOCK_NB);
const truncExtendRc = posixFtruncate(lockFd, 8);
const truncNegLenRc = posixFtruncate(lockFd, -1);
const flockLockUn = flockSync(lockFd, FLOCK_UN);
posixClose(lockFd);
const truncClosedRc = posixFtruncate(lockFd, 0);

// Re-open and read back truncated/extended bytes
const readBackFd = posixOpenFile(truncPath, POSIX_O_RDWR | POSIX_O_CLOEXEC, 0);
if (!posixIsOk(readBackFd)) throw new Error("reopen failed");
const readBackBuf = new Uint8Array(16);
const readBackLen = posixRead(readBackFd, readBackBuf, 0, readBackBuf.length);
posixClose(readBackFd);
posixUnlink(truncPath);
const readBackExact =
  readBackLen === 8 &&
  dec.decode(readBackBuf.subarray(0, 4)) === "0123" &&
  readBackBuf[4] === 0 &&
  readBackBuf[5] === 0 &&
  readBackBuf[6] === 0 &&
  readBackBuf[7] === 0;

// 3. posixEventfdCreate (8-byte counter signal + drain on Linux; -ENOSYS on Darwin)
const efd = posixEventfdCreate();
let efdLinuxOk = false;
let efdUnsupportedRc = 0;
if (posixIsOk(efd)) {
  const efdCloexec = posixGetCloexec(efd);
  const efdBuf = new Uint8Array(8);
  const efdDv = new DataView(efdBuf.buffer, efdBuf.byteOffset, efdBuf.byteLength);
  const emptyReadRc = posixRead(efd, efdBuf, 0, 8);
  const emptyPoll = posixPollFd(efd, POSIX_POLLIN, 0);
  efdDv.setBigUint64(0, 3n, true);
  const w1 = posixWrite(efd, efdBuf, 0, 8);
  efdDv.setBigUint64(0, 4n, true);
  const w2 = posixWrite(efd, efdBuf, 0, 8);
  const readyPoll = posixPollFd(efd, POSIX_POLLIN, 100);
  efdDv.setBigUint64(0, 0n, true);
  const r1 = posixRead(efd, efdBuf, 0, 8);
  const counterVal = efdDv.getBigUint64(0, true);
  const r2AfterDrain = posixRead(efd, efdBuf, 0, 8);
  const closeEfdRc = posixClose(efd);
  efdLinuxOk =
    efdCloexec === 1 &&
    emptyReadRc < 0 &&
    emptyPoll === 0 &&
    w1 === 8 &&
    w2 === 8 &&
    (readyPoll & POSIX_POLLIN) !== 0 &&
    r1 === 8 &&
    counterVal === 7n &&
    r2AfterDrain < 0 &&
    closeEfdRc === 0;
} else {
  efdUnsupportedRc = efd;
}

// 4. posixPidfdOpen on live child + poll for exit + reaped child error
const selfPath = posixAbsPath(process.execPath);
if (!selfPath) throw new Error("selfPath invalid");
const syncPipe = new Int32Array(2);
if (posixPipeCloexec(syncPipe) !== 0) throw new Error("pipe failed");
const childArgv = packNul([process.execPath, "child-wait-eof", String(syncPipe[0]!)]);
const emptyU8 = new Uint8Array(0);
const childInherit = new Int32Array([syncPipe[0]!]);
const childStdio = new Int32Array(3);
const childPid = posixSpawnInheriting(
  selfPath,
  childArgv,
  3,
  emptyU8,
  -1,
  childInherit,
  1,
  POSIX_STDIO_NULL,
  childStdio,
);
if (!posixIsOk(childPid)) throw new Error("spawn child failed: " + childPid);
const syncR = posixVerifyFd(syncPipe[0]!);
const syncW = posixVerifyFd(syncPipe[1]!);
if (posixIsOk(syncR)) posixClose(syncR);
if (!posixIsOk(syncW)) throw new Error("syncW invalid");

const pfd = posixPidfdOpen(childPid);
let pidfdLinuxOk = false;
let pidfdUnsupportedRc = 0;
let pidfdAfterReapRc = 0;
const childStatus = new Int32Array(2);
if (posixIsOk(pfd)) {
  const pfdCloexec = posixGetCloexec(pfd);
  const pollBeforeExit = posixPollFd(pfd, POSIX_POLLIN, 0);
  posixClose(syncW);
  const pollAfterExit = posixPollFd(pfd, POSIX_POLLIN, 5000);
  const waitRc = posixWaitPidExit(childPid, 5000, childStatus);
  const closePfdRc = posixClose(pfd);
  pidfdAfterReapRc = posixPidfdOpen(childPid);
  pidfdLinuxOk =
    pfdCloexec === 1 &&
    pollBeforeExit === 0 &&
    (pollAfterExit & POSIX_POLLIN) !== 0 &&
    waitRc === 1 &&
    childStatus[0] === 0 &&
    closePfdRc === 0;
} else {
  pidfdUnsupportedRc = pfd;
  posixClose(syncW);
  posixWaitPidExit(childPid, 5000, childStatus);
}

// 5. posixSocketpairUnixDgram + posixVerifyUnixDgramFd ping-pong + error rejections
const dgFds = new Int32Array(2);
const dgPairRc = posixSocketpairUnixDgram(dgFds);
const dgBadBufRc = posixSocketpairUnixDgram(new Int32Array(1));
const dg0Res = posixVerifyUnixDgramFd(dgFds[0]!);
const dg1Res = posixVerifyUnixDgramFd(dgFds[1]!);
if (!posixIsOk(dg0Res) || !posixIsOk(dg1Res)) throw new Error("dgram pair verify failed");
const dg0: UnixDgramFd = dg0Res;
const dg1: UnixDgramFd = dg1Res;
const dg0Cloexec = posixGetCloexec(dg0);
const dg1Cloexec = posixGetCloexec(dg1);
const dgBuf = new Uint8Array(32);
const dgEmptyReadRc = posixRead(dg1, dgBuf, 0, dgBuf.length);
const pingBytes = enc.encode("PING_DGRAM");
const dgW0 = posixWrite(dg0, pingBytes, 0, pingBytes.length);
posixPollFd(dg1, POSIX_POLLIN, 1000);
const dgR1 = posixRead(dg1, dgBuf, 0, dgBuf.length);
const dgMsg1 = dgR1 > 0 ? dec.decode(dgBuf.subarray(0, dgR1)) : "";
const pongBytes = enc.encode("PONG_DGRAM");
const dgW1 = posixWrite(dg1, pongBytes, 0, pongBytes.length);
posixPollFd(dg0, POSIX_POLLIN, 1000);
const dgR0 = posixRead(dg0, dgBuf, 0, dgBuf.length);
const dgMsg0 = dgR0 > 0 ? dec.decode(dgBuf.subarray(0, dgR0)) : "";
posixClose(dg0);
posixClose(dg1);
const dgVerifyClosedRc = posixVerifyUnixDgramFd(dg0);
const dgVerifyNegRc = posixVerifyUnixDgramFd(-1);

const streamFds = new Int32Array(2);
if (posixSocketpairUnix(streamFds) !== 0) throw new Error("stream socketpair failed");
const dgVerifyStreamRc = posixVerifyUnixDgramFd(streamFds[0]!);
const s0 = posixVerifyFd(streamFds[0]!);
const s1 = posixVerifyFd(streamFds[1]!);
if (posixIsOk(s0)) posixClose(s0);
if (posixIsOk(s1)) posixClose(s1);

const checkPipe = new Int32Array(2);
if (posixPipeCloexec(checkPipe) !== 0) throw new Error("check pipe failed");
const dgVerifyPipeRc = posixVerifyUnixDgramFd(checkPipe[0]!);
const cp0 = posixVerifyFd(checkPipe[0]!);
const cp1 = posixVerifyFd(checkPipe[1]!);
if (posixIsOk(cp0)) posixClose(cp0);
if (posixIsOk(cp1)) posixClose(cp1);

// 6. posixSendtoUnixDgram error contracts
const dummyPayload = enc.encode("READY=1");
const sendtoEmptyTargetRc = posixSendtoUnixDgram("", dummyPayload, 0, dummyPayload.length);
const sendtoNulTargetRc = posixSendtoUnixDgram("/tmp/a\\0b", dummyPayload, 0, dummyPayload.length);
const sendtoNegOffRc = posixSendtoUnixDgram("/tmp/x", dummyPayload, -1, 1);
const sendtoOobLenRc = posixSendtoUnixDgram("/tmp/x", dummyPayload, 2, 10);
const sendtoMissingPathRc = posixSendtoUnixDgram(
  workDir + "/no-such-dgram.sock",
  dummyPayload,
  0,
  dummyPayload.length,
);
const sendtoBareAbstractRc = posixSendtoUnixDgram("@", dummyPayload, 0, dummyPayload.length);

// 7. posixArgvRaw probe + ERANGE + exact read
const argc1 = new Int32Array(1);
const argvNeed = posixArgvRaw(new Uint8Array(0), argc1);
const argvProbeCount = argc1[0]!;
const argvSmallRc = posixArgvRaw(new Uint8Array(argvNeed > 1 ? argvNeed - 1 : 0), argc1);
const argvBadArgcBufRc = posixArgvRaw(new Uint8Array(64), new Int32Array(0));
const argvFullBuf = new Uint8Array(argvNeed > 0 ? argvNeed : 1);
const argvWritten = posixArgvRaw(argvFullBuf, argc1);
const argvParts = splitNul(argvFullBuf, argvWritten);

// 8. posixGetenv set / empty / unset / invalid / probe / ERANGE
const envUnsetRc = posixGetenv("W3B_ENV_DEFINITELY_UNSET", new Uint8Array(16));
const envEmptyNameRc = posixGetenv("", new Uint8Array(16));
const envNulNameRc = posixGetenv("A\\0B", new Uint8Array(16));
const envEmptyValProbe = posixGetenv("W3B_ENV_EMPTY", new Uint8Array(0));
const envEmptyValRead = posixGetenv("W3B_ENV_EMPTY", new Uint8Array(8));
const envProbeLen = posixGetenv("W3B_ENV_TEST", new Uint8Array(0));
const envSmallRc = posixGetenv("W3B_ENV_TEST", new Uint8Array(5));
const envBuf = new Uint8Array(envProbeLen > 0 ? envProbeLen : 1);
const envReadLen = posixGetenv("W3B_ENV_TEST", envBuf);
const envValue = envReadLen > 0 ? dec.decode(envBuf.subarray(0, envReadLen)) : "";

// 9. posixAdoptChildPid: running child, exited zombie child (WNOWAIT), and invalid/non-child rejections
const adoptRunPipe = new Int32Array(2);
if (posixPipeCloexec(adoptRunPipe) !== 0) throw new Error("adoptRunPipe failed");
const adoptRunArgv = packNul([process.execPath, "child-wait-eof", String(adoptRunPipe[0]!)]);
const adoptRunInherit = new Int32Array([adoptRunPipe[0]!]);
const adoptRunStdio = new Int32Array(3);
const adoptRunRawChild = posixSpawnInheriting(
  selfPath,
  adoptRunArgv,
  3,
  emptyU8,
  -1,
  adoptRunInherit,
  1,
  POSIX_STDIO_NULL,
  adoptRunStdio,
);
if (!posixIsOk(adoptRunRawChild)) throw new Error("spawn adopt-run failed: " + adoptRunRawChild);
const adoptRunR = posixVerifyFd(adoptRunPipe[0]!);
const adoptRunW = posixVerifyFd(adoptRunPipe[1]!);
if (posixIsOk(adoptRunR)) posixClose(adoptRunR);
if (!posixIsOk(adoptRunW)) throw new Error("adoptRunW invalid");

const adoptedRunningRes = posixAdoptChildPid(adoptRunRawChild);
let adoptRunningOk = false;
if (posixIsOk(adoptedRunningRes)) {
  const adoptedRunning: ChildPid = adoptedRunningRes;
  const runWaitSt = new Int32Array(2);
  const stillRunningRc = posixWaitpidNonblock(adoptedRunning, runWaitSt);
  const killAdoptedRc = posixKill(adoptedRunning, POSIX_SIGTERM);
  const reapedRunningRc = posixWaitPidExit(adoptedRunning, 5000, runWaitSt);
  adoptRunningOk =
    adoptedRunning === adoptRunRawChild &&
    stillRunningRc === 0 &&
    killAdoptedRc === 0 &&
    reapedRunningRc === 2 &&
    runWaitSt[1] === POSIX_SIGTERM;
} else {
  posixKill(adoptRunRawChild, POSIX_SIGTERM);
  posixWaitPidExit(adoptRunRawChild, 5000, new Int32Array(2));
}
posixClose(adoptRunW);

// Spawn a short-lived child with an inherited write pipe so parent can detect its exit without reaping.
const zombieExitPipe = new Int32Array(2);
if (posixPipeCloexec(zombieExitPipe) !== 0) throw new Error("zombieExitPipe failed");
const zombieArgv = packNul([process.execPath, "child-exit-code", "37"]);
const zombieInherit = new Int32Array([zombieExitPipe[1]!]);
const zombieStdio = new Int32Array(3);
const zombieRawChild = posixSpawnInheriting(
  selfPath,
  zombieArgv,
  3,
  emptyU8,
  -1,
  zombieInherit,
  1,
  POSIX_STDIO_NULL,
  zombieStdio,
);
if (!posixIsOk(zombieRawChild)) throw new Error("spawn zombie child failed: " + zombieRawChild);
const zombieW = posixVerifyFd(zombieExitPipe[1]!);
const zombieR = posixVerifyFd(zombieExitPipe[0]!);
if (posixIsOk(zombieW)) posixClose(zombieW);
if (!posixIsOk(zombieR)) throw new Error("zombieR invalid");
// Wait until the child closes its inherited write end upon exit (becomes an unreaped zombie).
posixPollFd(zombieR, POSIX_POLLIN, 5000);
posixClose(zombieR);
const adoptedZombieRes = posixAdoptChildPid(zombieRawChild);
let adoptZombieOk = false;
let adoptReapedRc = 0;
if (posixIsOk(adoptedZombieRes)) {
  const adoptedZombie: ChildPid = adoptedZombieRes;
  const zombieSt = new Int32Array(2);
  // Child must still be waitable because waitid used WNOWAIT.
  const zombieReapRc = posixWaitPidExit(adoptedZombie, 5000, zombieSt);
  adoptZombieOk =
    adoptedZombie === zombieRawChild &&
    zombieReapRc === 1 &&
    zombieSt[0] === 37 &&
    zombieSt[1] === 0;
  adoptReapedRc = posixAdoptChildPid(zombieRawChild);
} else {
  posixWaitPidExit(zombieRawChild, 5000, new Int32Array(2));
}

const adoptZeroRc = posixAdoptChildPid(0);
const adoptNegRc = posixAdoptChildPid(-1);
const adoptSelfRc = posixAdoptChildPid(posixGetpid());
const adoptInitRc = posixAdoptChildPid(1);

// 9. posixPollFds (multi-fd poll: idle/one/both/-1 slot/POLLNVAL/validation)
const pfPipe1 = new Int32Array(2);
const pfPipe2 = new Int32Array(2);
if (posixPipeCloexec(pfPipe1) !== 0 || posixPipeCloexec(pfPipe2) !== 0)
  throw new Error("pollFds pipes failed");
const pfR1 = posixVerifyFd(pfPipe1[0]!);
const pfW1 = posixVerifyFd(pfPipe1[1]!);
const pfR2 = posixVerifyFd(pfPipe2[0]!);
const pfW2 = posixVerifyFd(pfPipe2[1]!);
if (!posixIsOk(pfR1) || !posixIsOk(pfW1) || !posixIsOk(pfR2) || !posixIsOk(pfW2))
  throw new Error("pollFds verify failed");

const pfFds = new Int32Array([pfR1, pfR2]);
const pfEvs = new Int32Array([POSIX_POLLIN, POSIX_POLLIN]);
const pfOut = new Int32Array([99, 99]);
const pollNoneRc = posixPollFds(pfFds, pfEvs, pfOut, 2, 0);
const pollNoneOut = [pfOut[0]!, pfOut[1]!];

posixWrite(pfW1, new Uint8Array([0x41]), 0, 1);
pfOut[0] = 77;
pfOut[1] = 77;
const pollOneRc = posixPollFds(pfFds, pfEvs, pfOut, 2, 0);
const pollOneOut = [pfOut[0]!, pfOut[1]!];

posixWrite(pfW2, new Uint8Array([0x42]), 0, 1);
const pollBothRc = posixPollFds(pfFds, pfEvs, pfOut, 2, 0);
const pollBothOut = [pfOut[0]!, pfOut[1]!];

// Negative fd slot (-1) is ignored; closed fd reports POSIX_POLLNVAL.
posixClose(pfR2);
posixClose(pfW2);
const pfMixedFds = new Int32Array([-1, pfR2, pfW1]);
const pfMixedEvs = new Int32Array([POSIX_POLLIN, POSIX_POLLIN, POSIX_POLLOUT]);
const pfMixedOut = new Int32Array([55, 55, 55]);
const pollMixedRc = posixPollFds(pfMixedFds, pfMixedEvs, pfMixedOut, 3, 0);
const pollMixedOut = [pfMixedOut[0]!, pfMixedOut[1]!, pfMixedOut[2]!];

// Closed fd with events=0 must report POSIX_POLLNVAL immediately without blocking (including macOS).
const pfZeroEvClosedOut = new Int32Array([44]);
const pollZeroEvClosedRc = posixPollFds(
  new Int32Array([pfR2]),
  new Int32Array([0]),
  pfZeroEvClosedOut,
  1,
  5000,
);
const pollZeroEvClosedOut = pfZeroEvClosedOut[0]!;

const pollNegCountRc = posixPollFds(pfFds, pfEvs, pfOut, -1, 0);
const pollHugeCountRc = posixPollFds(pfFds, pfEvs, pfOut, 1025, 0);
const pollShortBufRc = posixPollFds(pfFds, pfEvs, new Int32Array(1), 2, 0);
const pollBadEvRc = posixPollFds(pfFds, new Int32Array([0x100, 0]), pfOut, 2, 0);
const pollZeroCountRc = posixPollFds(new Int32Array(0), new Int32Array(0), new Int32Array(0), 0, 0);
posixClose(pfR1);
posixClose(pfW1);

// 10. posixWaitFdOrPidExit (fd ready, idle timeout=0, child exit while fd stays open, zombie 2 & 3, post-reap ECHILD)
const wCtrlPipe = new Int32Array(2);
const wDataPipe = new Int32Array(2);
if (posixPipeCloexec(wCtrlPipe) !== 0 || posixPipeCloexec(wDataPipe) !== 0)
  throw new Error("waitFdOrPid pipes failed");
const wChildArgv = packNul([process.execPath, "child-wait-eof", String(wCtrlPipe[0]!)]);
const wInherit = new Int32Array([wCtrlPipe[0]!]);
const wStdio = new Int32Array(3);
const wChild = posixSpawnInheriting(
  selfPath,
  wChildArgv,
  3,
  emptyU8,
  -1,
  wInherit,
  1,
  POSIX_STDIO_NULL,
  wStdio,
);
if (!posixIsOk(wChild)) throw new Error("waitFdOrPid spawn failed: " + wChild);
const wCtrlR = posixVerifyFd(wCtrlPipe[0]!);
const wCtrlW = posixVerifyFd(wCtrlPipe[1]!);
const wDataR = posixVerifyFd(wDataPipe[0]!);
const wDataW = posixVerifyFd(wDataPipe[1]!);
if (posixIsOk(wCtrlR)) posixClose(wCtrlR);
if (!posixIsOk(wCtrlW) || !posixIsOk(wDataR) || !posixIsOk(wDataW))
  throw new Error("waitFdOrPid verify failed");

// Neither ready at timeout 0 -> 0.
const waitIdleZeroRc = posixWaitFdOrPidExit(wDataR, wChild, 0);

// Write to wDataW -> fd ready wakes immediately with bit 1 while child stays running.
posixWrite(wDataW, new Uint8Array([0x5a]), 0, 1);
const waitFdReadyRc = posixWaitFdOrPidExit(wDataR, wChild, 5000);
posixRead(wDataR, new Uint8Array(4), 0, 4);

// Close wCtrlW so child exits while parent keeps wDataW open (so wDataR stays idle!) -> bit 2 immediately.
posixClose(wCtrlW);
const waitChildExitRc = posixWaitFdOrPidExit(wDataR, wChild, 5000);

// Child is now an unreaped zombie (not reaped by posixWaitFdOrPidExit): idle fd -> 2, ready fd -> 3.
const waitZombieIdleRc = posixWaitFdOrPidExit(wDataR, wChild, 5000);
posixWrite(wDataW, new Uint8Array([0x5b]), 0, 1);
const waitZombieBothRc = posixWaitFdOrPidExit(wDataR, wChild, 5000);

// Reap child to prove posixWaitFdOrPidExit did not reap it.
const wReapSt = new Int32Array(2);
const wReapRc = posixWaitPidExit(wChild, 5000, wReapSt);
const waitAfterReapRc = posixWaitFdOrPidExit(wDataR, wChild, 0);
posixClose(wDataR);
posixClose(wDataW);

// 11. posixGetsocknameUnix + posixDup2 (filesystem path, unnamed socketpair, ERANGE, non-Unix EINVAL, EBADF, dup2 CLOEXEC)
const uNamePathStr = workDir + "/gsn-unix.sock";
const uNamePath = posixAbsPath(uNamePathStr);
if (!uNamePath) throw new Error("uNamePath invalid");
const uNameListener = posixBindUnixListener(uNamePath, 0o600, 8);
if (!posixIsOk(uNameListener)) throw new Error("bind gsn-unix failed: " + uNameListener);
const uPathBuf = new Uint8Array(256);
const uBoundLen = posixGetsocknameUnix(uNameListener, uPathBuf);
const uBoundPath = uBoundLen > 0 ? dec.decode(uPathBuf.subarray(0, uBoundLen)) : "";
const uSmallBufRc = posixGetsocknameUnix(uNameListener, new Uint8Array(3));

// Nonzero-offset subarray output view: must write into view slice without touching surrounding sentinel bytes.
const uSubBacking = new Uint8Array(300).fill(0xaa);
const uSubView = uSubBacking.subarray(17, 17 + 256);
const uSubLen = posixGetsocknameUnix(uNameListener, uSubView);
const uSubPathOk =
  uSubLen === uBoundLen &&
  dec.decode(uSubView.subarray(0, uSubLen)) === uNamePathStr &&
  uSubBacking[16] === 0xaa &&
  uSubBacking[17 + uSubLen] === 0xaa;

// Detached ArrayBuffer view (via posixMunmapShared): named socket fails with -ERANGE, unnamed socket returns 0 safely.
const uDetachedShmFd = posixShmCreateAnon(4096);
if (!posixIsOk(uDetachedShmFd)) throw new Error("uDetachedShmFd failed: " + uDetachedShmFd);
const uDetachedRoot = posixMmapShared(uDetachedShmFd, 4096);
const uDetachedView = new Uint8Array(uDetachedRoot.buffer, 0, 256);
if (posixMunmapShared(uDetachedRoot) !== 0) throw new Error("uDetachedRoot munmap failed");
posixClose(uDetachedShmFd);
const uDetachedNamedRc = posixGetsocknameUnix(uNameListener, uDetachedView);

const uUnnamedStream = new Int32Array(2);
if (posixSocketpairUnix(uUnnamedStream) !== 0) throw new Error("unnamed stream pair failed");
const uS0 = posixVerifyUnixSocketFd(uUnnamedStream[0]!);
const uS1 = posixVerifyUnixSocketFd(uUnnamedStream[1]!);
if (!posixIsOk(uS0) || !posixIsOk(uS1)) throw new Error("verify unnamed stream failed");
const uUnnamedStreamLen = posixGetsocknameUnix(uS0, uPathBuf);
const uDetachedUnnamedRc = posixGetsocknameUnix(uS0, uDetachedView);
posixClose(uS0);
posixClose(uS1);

const uUnnamedDgram = new Int32Array(2);
if (posixSocketpairUnixDgram(uUnnamedDgram) !== 0) throw new Error("unnamed dgram pair failed");
const uD0 = posixVerifyUnixDgramFd(uUnnamedDgram[0]!);
const uD1 = posixVerifyUnixDgramFd(uUnnamedDgram[1]!);
if (!posixIsOk(uD0) || !posixIsOk(uD1)) throw new Error("verify unnamed dgram failed");
const uUnnamedDgramLen = posixGetsocknameUnix(uD0, new Uint8Array(0));
posixClose(uD0);
posixClose(uD1);

// Replace uNameListener slot with a TCP listener via posixDup2 to test non-AF_UNIX (-EINVAL) and closed (-EBADF) with zero casts.
const tmpTcp = posixBindTcpListener("127.0.0.1", 0, 8);
if (!posixIsOk(tmpTcp)) throw new Error("tmpTcp bind failed: " + tmpTcp);
const dup2TcpOverUnix = posixDup2(tmpTcp, uNameListener);
posixClose(tmpTcp);
const uNonUnixRc = posixGetsocknameUnix(uNameListener, uPathBuf);
posixClose(uNameListener);
posixUnlink(uNamePath);
const uClosedRc = posixGetsocknameUnix(uNameListener, uPathBuf);

// posixDup2: oldFd != targetFd, oldFd === targetFd (clears FD_CLOEXEC!), invalid oldFd, negative targetFd.
const d2Pipe = new Int32Array(2);
if (posixPipeCloexec(d2Pipe) !== 0) throw new Error("d2Pipe failed");
const d2R = posixVerifyFd(d2Pipe[0]!);
const d2W = posixVerifyFd(d2Pipe[1]!);
if (!posixIsOk(d2R) || !posixIsOk(d2W)) throw new Error("d2Pipe verify failed");
const d2OrigCloexec = posixGetCloexec(d2R);
const d2Slot = 47;
const d2Res = posixDup2(d2R, d2Slot);
let d2DiffOk = false;
let d2SameClearsCloexec = false;
let d2NegTargetRc = 0;
let d2ClosedOldDiffRc = 0;
let d2ClosedOldSameRc = 0;
if (posixIsOk(d2Res)) {
  const cloexecAfterDiff = posixGetCloexec(d2Res);
  posixWrite(d2W, enc.encode("HI"), 0, 2);
  const b2 = new Uint8Array(4);
  const n2 = posixRead(d2Res, b2, 0, 4);
  d2DiffOk = d2Res === d2Slot && cloexecAfterDiff === 0 && n2 === 2 && dec.decode(b2.subarray(0, 2)) === "HI";
  posixSetCloexec(d2Res, 1);
  const cloexecSet = posixGetCloexec(d2Res);
  const d2SameRes = posixDup2(d2Res, d2Res);
  const cloexecAfterSame = posixIsOk(d2SameRes) ? posixGetCloexec(d2SameRes) : -1;
  d2SameClearsCloexec = cloexecSet === 1 && d2SameRes === d2Slot && cloexecAfterSame === 0;
  d2NegTargetRc = posixDup2(d2Res, -1);
  posixClose(d2Res);
  d2ClosedOldDiffRc = posixDup2(d2Res, 48);
  d2ClosedOldSameRc = posixDup2(d2Res, d2Res);
}
posixClose(d2R);
posixClose(d2W);

console.log(
  JSON.stringify({
    tcp: {
      tcpV4Cloexec,
      v4VerifiedOk: tcpV4Verified === tcpV4,
      v4Addr,
      v4PortValid: v4Port > 0 && v4Port <= 65535,
      getsockSmallAddrRc,
      getsockSmallPortRc,
      closedTcpVerifyRc,
      closedGetsockRc,
      v6BoundOk,
      v6VerifiedOk,
      v6Addr,
      v6PortValid: v6Port > 0 && v6Port <= 65535,
      bindBadIpRc,
      bindEmptyIpRc,
      bindNegPortRc,
      bindHiPortRc,
      bindBadBacklogRc,
      verifyNegFdRc,
      unixAsTcpVerifyRc,
      regAsTcpVerifyRc,
    },
    ftruncateFlock: {
      flockPosixEx,
      flockPosixUn,
      truncShrinkRc,
      flockLockEx,
      truncExtendRc,
      truncNegLenRc,
      flockLockUn,
      truncClosedRc,
      readBackExact,
      flockOkConst: FLOCK_OK,
    },
    eventfd: {
      efdLinuxOk,
      efdUnsupportedRc,
    },
    pidfd: {
      pidfdLinuxOk,
      pidfdUnsupportedRc,
      pidfdAfterReapRc,
    },
    dgramPair: {
      dgPairRc,
      dgBadBufRc,
      dg0Cloexec,
      dg1Cloexec,
      dgEmptyReadNeg: dgEmptyReadRc < 0,
      dgW0,
      dgMsg1,
      dgW1,
      dgMsg0,
      dgVerifyClosedRc,
      dgVerifyNegRc,
      dgVerifyStreamRc,
      dgVerifyPipeRc,
    },
    sendtoErrors: {
      sendtoEmptyTargetRc,
      sendtoNulTargetRc,
      sendtoNegOffRc,
      sendtoOobLenRc,
      sendtoMissingPathRc,
      sendtoBareAbstractRc,
    },
    argvRaw: {
      argvNeed,
      argvProbeCount,
      argvSmallRc,
      argvBadArgcBufRc,
      argvWritten,
      argvArgsTail: argvParts.slice(1),
    },
    getenv: {
      envUnsetRc,
      envEmptyNameRc,
      envNulNameRc,
      envEmptyValProbe,
      envEmptyValRead,
      envProbeLen,
      envSmallRc,
      envReadLen,
      envValue,
    },
    adoptChildPid: {
      adoptRunningOk,
      adoptZombieOk,
      adoptReapedRc,
      adoptZeroRc,
      adoptNegRc,
      adoptSelfRc,
      adoptInitRc,
    },
    pollFds: {
      pollNoneRc,
      pollNoneOut,
      pollOneRc,
      pollOneOut,
      pollBothRc,
      pollBothOut,
      pollMixedRc,
      pollMixedOut,
      pollZeroEvClosedRc,
      pollZeroEvClosedOut,
      pollNegCountRc,
      pollHugeCountRc,
      pollShortBufRc,
      pollBadEvRc,
      pollZeroCountRc,
    },
    waitFdOrPid: {
      waitIdleZeroRc,
      waitFdReadyRc,
      waitChildExitRc,
      waitZombieIdleRc,
      waitZombieBothRc,
      wReapOk: wReapRc === 1 && wReapSt[0] === 0 && wReapSt[1] === 0,
      waitAfterReapRc,
    },
    getsocknameUnixDup2: {
      uBoundLen,
      uBoundPathMatches: uBoundPath === uNamePathStr,
      uSmallBufRc,
      uSubPathOk,
      uDetachedNamedRc,
      uDetachedUnnamedRc,
      uUnnamedStreamLen,
      uUnnamedDgramLen,
      dup2TcpOverUnixOk: dup2TcpOverUnix === uNameListener,
      uNonUnixRc,
      uClosedRc,
      d2OrigCloexec,
      d2DiffOk,
      d2SameClearsCloexec,
      d2NegTargetRc,
      d2ClosedOldDiffRc,
      d2ClosedOldSameRc,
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

        const env = { ...process.env, W3B_ENV_TEST: "alpha=beta", W3B_ENV_EMPTY: "" };
        delete env.W3B_ENV_DEFINITELY_UNSET;
        const { stdout, stderr } = await execFileAsync(
          outExe,
          ["w3b-main", dir, "hello world", "", "utf8-\u2713"],
          { env },
        );
        expect(stderr).toBe("");
        const parsed = JSON.parse(stdout.trim());

        const E = osConstants.errno;
        const isLinux = process.platform === "linux";

        expect(parsed.tcp).toEqual({
          tcpV4Cloexec: 1,
          v4VerifiedOk: true,
          v4Addr: "127.0.0.1",
          v4PortValid: true,
          getsockSmallAddrRc: -E.ERANGE,
          getsockSmallPortRc: -E.ERANGE,
          closedTcpVerifyRc: -E.EBADF,
          closedGetsockRc: -E.EBADF,
          v6BoundOk: true,
          v6VerifiedOk: true,
          v6Addr: "::1",
          v6PortValid: true,
          bindBadIpRc: -E.EINVAL,
          bindEmptyIpRc: -E.EINVAL,
          bindNegPortRc: -E.EINVAL,
          bindHiPortRc: -E.EINVAL,
          bindBadBacklogRc: -E.EINVAL,
          verifyNegFdRc: -E.EBADF,
          unixAsTcpVerifyRc: -E.EINVAL,
          regAsTcpVerifyRc: -E.ENOTSOCK,
        });

        expect(parsed.ftruncateFlock).toEqual({
          flockPosixEx: 0,
          flockPosixUn: 0,
          truncShrinkRc: 0,
          flockLockEx: 0,
          truncExtendRc: 0,
          truncNegLenRc: -E.EINVAL,
          flockLockUn: 0,
          truncClosedRc: -E.EBADF,
          readBackExact: true,
          flockOkConst: 0,
        });

        if (isLinux) {
          expect(parsed.eventfd).toEqual({ efdLinuxOk: true, efdUnsupportedRc: 0 });
          expect(parsed.pidfd).toEqual({
            pidfdLinuxOk: true,
            pidfdUnsupportedRc: 0,
            pidfdAfterReapRc: -E.ESRCH,
          });
        } else {
          expect(parsed.eventfd).toEqual({ efdLinuxOk: false, efdUnsupportedRc: -E.ENOSYS });
          expect(parsed.pidfd).toEqual({
            pidfdLinuxOk: false,
            pidfdUnsupportedRc: -E.ENOSYS,
            pidfdAfterReapRc: 0,
          });
        }

        expect(parsed.dgramPair).toEqual({
          dgPairRc: 0,
          dgBadBufRc: -E.EINVAL,
          dg0Cloexec: 1,
          dg1Cloexec: 1,
          dgEmptyReadNeg: true,
          dgW0: 10,
          dgMsg1: "PING_DGRAM",
          dgW1: 10,
          dgMsg0: "PONG_DGRAM",
          dgVerifyClosedRc: -E.EBADF,
          dgVerifyNegRc: -E.EBADF,
          dgVerifyStreamRc: -E.EINVAL,
          dgVerifyPipeRc: -E.ENOTSOCK,
        });

        expect(parsed.sendtoErrors).toEqual({
          sendtoEmptyTargetRc: -E.EINVAL,
          sendtoNulTargetRc: -E.EINVAL,
          sendtoNegOffRc: -E.EINVAL,
          sendtoOobLenRc: -E.EINVAL,
          sendtoMissingPathRc: -E.ENOENT,
          sendtoBareAbstractRc: isLinux ? -E.EINVAL : -(E.ENOTSUP ?? E.EINVAL),
        });

        expect(parsed.argvRaw.argvNeed).toBeGreaterThan(0);
        expect(parsed.argvRaw.argvProbeCount).toBe(6);
        expect(parsed.argvRaw.argvSmallRc).toBe(-E.ERANGE);
        expect(parsed.argvRaw.argvBadArgcBufRc).toBe(-E.EINVAL);
        expect(parsed.argvRaw.argvWritten).toBe(parsed.argvRaw.argvNeed);
        expect(parsed.argvRaw.argvArgsTail).toEqual([
          "w3b-main",
          dir,
          "hello world",
          "",
          "utf8-\u2713",
        ]);

        expect(parsed.getenv).toEqual({
          envUnsetRc: -E.ENOENT,
          envEmptyNameRc: -E.EINVAL,
          envNulNameRc: -E.EINVAL,
          envEmptyValProbe: 0,
          envEmptyValRead: 0,
          envProbeLen: 10,
          envSmallRc: -E.ERANGE,
          envReadLen: 10,
          envValue: "alpha=beta",
        });

        expect(parsed.adoptChildPid).toEqual({
          adoptRunningOk: true,
          adoptZombieOk: true,
          adoptReapedRc: -E.ECHILD,
          adoptZeroRc: -E.EINVAL,
          adoptNegRc: -E.EINVAL,
          adoptSelfRc: -E.ECHILD,
          adoptInitRc: -E.ECHILD,
        });

        // Verify posixVerifyTcpListenerFd rejects a bound-but-not-listening AF_INET SOCK_STREAM socket with -EINVAL.
        const unlistedC = join(dir, "unlisted_tcp.c");
        const unlistedBin = join(dir, "unlisted_tcp");
        await writeFile(
          unlistedC,
          `#include <arpa/inet.h>
#include <netinet/in.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc < 3) return 2;
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return 3;
  struct sockaddr_in sin;
  memset(&sin, 0, sizeof sin);
  sin.sin_family = AF_INET;
  sin.sin_port = 0;
  inet_pton(AF_INET, "127.0.0.1", &sin.sin_addr);
  if (bind(fd, (struct sockaddr *)&sin, sizeof sin) != 0) return 4;
  char fd_str[32];
  snprintf(fd_str, sizeof fd_str, "%d", fd);
  char *next_argv[] = { argv[1], argv[2], fd_str, NULL };
  execv(argv[1], next_argv);
  return 5;
}
`,
        );
        await execFileAsync("clang", [unlistedC, "-o", unlistedBin]);
        const unlistedRes = await execFileAsync(unlistedBin, [outExe, "child-unlisted-tcp"]);
        expect(unlistedRes.stderr).toBe("");
        expect(JSON.parse(unlistedRes.stdout.trim())).toEqual({
          unlistedTcpRc: -E.EINVAL,
        });

        // Verify posixSendtoUnixDgram real delivery to both filesystem and Linux @abstract SOCK_DGRAM sockets.
        const dgramSrvC = join(dir, "dgram_srv.c");
        const dgramSrvBin = join(dir, "dgram_srv");
        await writeFile(
          dgramSrvC,
          `#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc < 4) return 2;
  const char *exe = argv[1];
  const char *fs_path = argv[2];
  const char *abs_name = argv[3];

  int fs_fd = socket(AF_UNIX, SOCK_DGRAM, 0);
  if (fs_fd < 0) return 3;
  struct sockaddr_un fs_addr;
  memset(&fs_addr, 0, sizeof fs_addr);
  fs_addr.sun_family = AF_UNIX;
  strncpy(fs_addr.sun_path, fs_path, sizeof fs_addr.sun_path - 1);
  unlink(fs_path);
  if (bind(fs_fd, (struct sockaddr *)&fs_addr,
           (socklen_t)(offsetof(struct sockaddr_un, sun_path) + strlen(fs_path) + 1)) != 0)
    return 4;

  int abs_fd = -1;
#if defined(__linux__)
  abs_fd = socket(AF_UNIX, SOCK_DGRAM, 0);
  if (abs_fd < 0) return 5;
  struct sockaddr_un abs_addr;
  memset(&abs_addr, 0, sizeof abs_addr);
  abs_addr.sun_family = AF_UNIX;
  abs_addr.sun_path[0] = '\\0';
  size_t nlen = strlen(abs_name);
  memcpy(abs_addr.sun_path + 1, abs_name + 1, nlen - 1);
  if (bind(abs_fd, (struct sockaddr *)&abs_addr,
           (socklen_t)(offsetof(struct sockaddr_un, sun_path) + nlen)) != 0)
    return 6;
#else
  (void)abs_name;
#endif

  pid_t pid = fork();
  if (pid < 0) return 7;
  if (pid == 0) {
    char *child_argv[] = {
      (char *)exe,
      (char *)"child-dgram-send",
      (char *)fs_path,
      (char *)(abs_fd >= 0 ? abs_name : ""),
      NULL
    };
    execv(exe, child_argv);
    _exit(127);
  }
  int st = 0;
  if (waitpid(pid, &st, 0) < 0 || !WIFEXITED(st) || WEXITSTATUS(st) != 0) return 8;

  char fs_buf[32];
  ssize_t fs_n = recv(fs_fd, fs_buf, sizeof fs_buf - 1, MSG_DONTWAIT);
  if (fs_n < 0) return 9;
  fs_buf[fs_n] = '\\0';

  char abs_buf[32];
  abs_buf[0] = '\\0';
  if (abs_fd >= 0) {
    ssize_t abs_n = recv(abs_fd, abs_buf, sizeof abs_buf - 1, MSG_DONTWAIT);
    if (abs_n < 0) return 10;
    abs_buf[abs_n] = '\\0';
    close(abs_fd);
  }
  close(fs_fd);
  unlink(fs_path);
  printf("{\\"fsRecv\\":\\"%s\\",\\"absRecv\\":\\"%s\\"}\\n", fs_buf, abs_buf);
  return 0;
}
`,
        );
        await execFileAsync("clang", [dgramSrvC, "-o", dgramSrvBin]);
        const fsDgramPath = join(dir, "notify.dgram");
        const absDgramName = `@scriptc-w3b-notify-${process.pid}`;
        const dgramRes = await execFileAsync(dgramSrvBin, [outExe, fsDgramPath, absDgramName]);
        expect(dgramRes.stderr).toBe("");
        const lines = dgramRes.stdout.trim().split("\n");
        expect(JSON.parse(lines[0]!)).toEqual({ fsSent: 7, absSent: isLinux ? 7 : 0 });
        expect(JSON.parse(lines[1]!)).toEqual({
          fsRecv: "READY=1",
          absRecv: isLinux ? "READY=1" : "",
        });

        // Verify posixArgvRaw returns unmodified raw OS argv even when --scriptc-fork=... is filtered from process.argv.
        const forkArgvRes = await execFileAsync(outExe, [
          "--scriptc-fork=1,2,3",
          "child-raw-argv",
          "keep-me",
        ]);
        expect(forkArgvRes.stderr).toBe("");
        expect(JSON.parse(forkArgvRes.stdout.trim())).toEqual({
          processArgvTail: ["child-raw-argv", "keep-me"],
          rawArgc: 4,
          rawTail: ["--scriptc-fork=1,2,3", "child-raw-argv", "keep-me"],
        });

        // On Linux, verify posixAdoptChildPid rejects non-leader thread TIDs and ptrace-traced non-child processes
        // even when waitid(P_PID, ..., WEXITED | WNOHANG | WNOWAIT) succeeds on them.
        if (isLinux) {
          const adoptHarnessC = join(dir, "adopt_parentage.c");
          const adoptHarnessBin = join(dir, "adopt_parentage");
          await writeFile(
            adoptHarnessC,
            `#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ptrace.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

typedef struct {
  int ctrl_r;
  int tid_w;
} WorkerArgs;

static void *worker_main(void *arg) {
  WorkerArgs *a = (WorkerArgs *)arg;
  pid_t tid = (pid_t)syscall(SYS_gettid);
  if (write(a->tid_w, &tid, sizeof tid) != (ssize_t)sizeof tid) _exit(91);
  char b = 0;
  while (read(a->ctrl_r, &b, 1) < 0 && errno == EINTR) {}
  return NULL;
}

static int try_ptrace_and_verify_waitid(pid_t target, int wait_flags) {
  if (ptrace(PTRACE_ATTACH, target, NULL, NULL) != 0) return 0;
  int st = 0;
  while (waitpid(target, &st, wait_flags) < 0 && errno == EINTR) {}
  if (ptrace(PTRACE_CONT, target, NULL, NULL) != 0) return 0;
  siginfo_t si;
  int rc;
  do {
    memset(&si, 0, sizeof si);
    rc = waitid(P_PID, (id_t)target, &si, WEXITED | WNOHANG | WNOWAIT);
  } while (rc < 0 && errno == EINTR);
  return rc == 0 ? 1 : -1;
}

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  const char *exe = argv[1];
  int done_pipe[2];
  if (pipe(done_pipe) != 0) return 3;

  pid_t runner = fork();
  if (runner < 0) return 4;
  if (runner == 0) {
    close(done_pipe[0]);
    int ctrl_pipe[2];
    int info_pipe[2];
    if (pipe(ctrl_pipe) != 0 || pipe(info_pipe) != 0) _exit(5);

    pid_t child = fork();
    if (child < 0) _exit(6);
    if (child == 0) {
      close(ctrl_pipe[1]);
      close(info_pipe[0]);

      pid_t grandchild = fork();
      if (grandchild < 0) _exit(7);
      if (grandchild == 0) {
        close(info_pipe[1]);
        char b = 0;
        while (read(ctrl_pipe[0], &b, 1) < 0 && errno == EINTR) {}
        _exit(0);
      }

      int tid_pipe[2];
      if (pipe(tid_pipe) != 0) _exit(8);
      WorkerArgs wargs = { .ctrl_r = ctrl_pipe[0], .tid_w = tid_pipe[1] };
      pthread_t thr;
      if (pthread_create(&thr, NULL, worker_main, &wargs) != 0) _exit(9);
      pid_t worker_tid = -1;
      if (read(tid_pipe[0], &worker_tid, sizeof worker_tid) != (ssize_t)sizeof worker_tid)
        _exit(10);
      close(tid_pipe[0]);
      close(tid_pipe[1]);

      pid_t pair[2] = { worker_tid, grandchild };
      if (write(info_pipe[1], pair, sizeof pair) != (ssize_t)sizeof pair) _exit(11);
      close(info_pipe[1]);

      char b = 0;
      while (read(ctrl_pipe[0], &b, 1) < 0 && errno == EINTR) {}
      pthread_join(thr, NULL);
      int gst = 0;
      while (waitpid(grandchild, &gst, 0) < 0 && errno == EINTR) {}
      _exit(0);
    }

    close(done_pipe[1]);
    close(ctrl_pipe[0]);
    close(info_pipe[1]);
    pid_t pair[2] = { -1, -1 };
    if (read(info_pipe[0], pair, sizeof pair) != (ssize_t)sizeof pair) _exit(12);
    close(info_pipe[0]);

    int traced_gc = try_ptrace_and_verify_waitid(pair[1], 0);
    int traced_tid = try_ptrace_and_verify_waitid(pair[0], __WALL);
    if (traced_gc < 0 || traced_tid < 0) _exit(13);

    char child_s[32], tid_s[32], gc_s[32], tgc_s[16], ttid_s[16];
    snprintf(child_s, sizeof child_s, "%d", (int)child);
    snprintf(tid_s, sizeof tid_s, "%d", (int)pair[0]);
    snprintf(gc_s, sizeof gc_s, "%d", (int)pair[1]);
    snprintf(tgc_s, sizeof tgc_s, "%d", traced_gc);
    snprintf(ttid_s, sizeof ttid_s, "%d", traced_tid);
    char *next_argv[] = {
      (char *)exe,
      (char *)"child-adopt-parentage",
      child_s,
      tid_s,
      gc_s,
      tgc_s,
      ttid_s,
      NULL
    };
    execv(exe, next_argv);
    _exit(14);
  }

  close(done_pipe[1]);
  int rst = 0;
  while (waitpid(runner, &rst, 0) < 0 && errno == EINTR) {}
  char drain = 0;
  while (read(done_pipe[0], &drain, 1) < 0 && errno == EINTR) {}
  close(done_pipe[0]);
  if (!WIFEXITED(rst) || WEXITSTATUS(rst) != 0) return 15;
  return 0;
}
`,
          );
          await execFileAsync("clang", [adoptHarnessC, "-pthread", "-o", adoptHarnessBin]);
          const adoptRes = await execFileAsync(adoptHarnessBin, [outExe]);
          expect(adoptRes.stderr).toBe("");
          const adoptParsed = JSON.parse(adoptRes.stdout.trim());
          expect(adoptParsed.adoptLeaderOk).toBe(true);
          expect(adoptParsed.adoptTidRc).toBe(-E.ECHILD);
          expect(adoptParsed.adoptGrandchildRc).toBe(-E.ECHILD);
          // On standard Linux (ptrace_scope <= 1), ptrace attached and waitid succeeded on both targets,
          // proving /proc/<pid>/status independently blocked both bypasses.
          expect(adoptParsed.tracedGrandchild).toBe(1);
          expect(adoptParsed.tracedTid).toBe(1);
        }

        expect(parsed.pollFds).toEqual({
          pollNoneRc: 0,
          pollNoneOut: [0, 0],
          pollOneRc: 1,
          pollOneOut: [POSIX_POLLIN, 0],
          pollBothRc: 2,
          pollBothOut: [POSIX_POLLIN, POSIX_POLLIN],
          pollMixedRc: 2,
          pollMixedOut: [0, POSIX_POLLNVAL, POSIX_POLLOUT],
          pollZeroEvClosedRc: 1,
          pollZeroEvClosedOut: POSIX_POLLNVAL,
          pollNegCountRc: -E.EINVAL,
          pollHugeCountRc: -E.EINVAL,
          pollShortBufRc: -E.EINVAL,
          pollBadEvRc: -E.EINVAL,
          pollZeroCountRc: 0,
        });

        expect(parsed.waitFdOrPid).toEqual({
          waitIdleZeroRc: 0,
          waitFdReadyRc: 1,
          waitChildExitRc: 2,
          waitZombieIdleRc: 2,
          waitZombieBothRc: 3,
          wReapOk: true,
          waitAfterReapRc: -E.ECHILD,
        });

        // Verify posixSignalLatchInstall + posixSignalLatchPoll in an isolated child process.
        const sigLatchRes = await execFileAsync(outExe, ["child-signal-latch"]);
        expect(sigLatchRes.stderr).toBe("");
        expect(JSON.parse(sigLatchRes.stdout.trim())).toEqual({
          installRc: 0,
          initialPoll: 0,
          maskPeek: POSIX_SIG_LATCH_TERM | POSIX_SIG_LATCH_HUP,
          maskClear: POSIX_SIG_LATCH_TERM | POSIX_SIG_LATCH_HUP,
          maskAfterClear: 0,
          intMask: POSIX_SIG_LATCH_INT,
          intAfterClear: 0,
        });

        expect(parsed.getsocknameUnixDup2).toEqual({
          uBoundLen: Buffer.byteLength(join(dir, "gsn-unix.sock"), "utf8"),
          uBoundPathMatches: true,
          uSmallBufRc: -E.ERANGE,
          uSubPathOk: true,
          uDetachedNamedRc: -E.ERANGE,
          uDetachedUnnamedRc: 0,
          uUnnamedStreamLen: 0,
          uUnnamedDgramLen: 0,
          dup2TcpOverUnixOk: true,
          uNonUnixRc: -E.EINVAL,
          uClosedRc: -E.EBADF,
          d2OrigCloexec: 1,
          d2DiffOk: true,
          d2SameClearsCloexec: true,
          d2NegTargetRc: -E.EBADF,
          d2ClosedOldDiffRc: -E.EBADF,
          d2ClosedOldSameRc: -E.EBADF,
        });

        // Verify posixDup2 flushes buffered stdout before redirecting fd 1 (and again before restoring).
        const dup2StdoutRes = await execFileAsync(outExe, ["child-dup2-stdout"]);
        expect(dup2StdoutRes.stderr).toBe("");
        const dup2StdoutLines = dup2StdoutRes.stdout.trim().split("\n");
        expect(dup2StdoutLines).toHaveLength(2);
        expect(dup2StdoutLines[0]).toBe("BEFORE_DUP2");
        expect(JSON.parse(dup2StdoutLines[1]!)).toEqual({
          dupRc: 1,
          restoreRc: 1,
          pipeText: "AFTER_DUP2\n",
        });

        // Verify posixDup2 (including oldFd === targetFd clearing FD_CLOEXEC) survives execv!
        const dup2ExecRes = await execFileAsync(outExe, ["child-dup2-exec"]);
        expect(dup2ExecRes.stderr).toBe("");
        expect(JSON.parse(dup2ExecRes.stdout.trim())).toEqual({
          slot: 49,
          cloexecAfterExec: 0,
          text: "DUP2_OK",
        });

        // On Linux, verify posixGetsocknameUnix preserves exact length & embedded NULs for abstract sockets.
        if (isLinux) {
          const absSockC = join(dir, "abs_unix_sock.c");
          const absSockBin = join(dir, "abs_unix_sock");
          await writeFile(
            absSockC,
            `#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc < 2) return 2;
  int fd = socket(AF_UNIX, SOCK_DGRAM, 0);
  if (fd < 0) return 3;
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof addr);
  addr.sun_family = AF_UNIX;
  char name[32];
  int nlen = snprintf(name + 1, sizeof name - 1, "w3b-%d", (int)getpid());
  if (nlen <= 0 || nlen + 5 >= (int)sizeof name) return 4;
  name[0] = '\\0';
  name[1 + nlen] = '\\0';
  memcpy(name + 2 + nlen, "abs", 3);
  size_t total = (size_t)(1 + nlen + 1 + 3);
  memcpy(addr.sun_path, name, total);
  if (bind(fd, (struct sockaddr *)&addr,
           (socklen_t)(offsetof(struct sockaddr_un, sun_path) + total)) != 0)
    return 5;
  char fd_str[32];
  snprintf(fd_str, sizeof fd_str, "%d", fd);
  char *next_argv[] = { argv[1], (char *)"child-getsockname-abs", fd_str, NULL };
  execv(argv[1], next_argv);
  return 6;
}
`,
          );
          await execFileAsync("clang", [absSockC, "-o", absSockBin]);
          const absRes = await execFileAsync(absSockBin, [outExe]);
          expect(absRes.stderr).toBe("");
          const absParsed = JSON.parse(absRes.stdout.trim());
          expect(absParsed.smallRc).toBe(-E.ERANGE);
          expect(absParsed.len).toBeGreaterThan(6);
          expect(absParsed.bytes[0]).toBe(0);
          // Embedded NUL before trailing "abs" must be preserved verbatim!
          expect(absParsed.bytes.slice(-4)).toEqual([0, 97, 98, 115]);
          expect(absParsed.bytes.length).toBe(absParsed.len);

          // Also verify full 108-byte non-NUL-terminated Linux pathname (getsockname salen == sizeof(sockaddr_un) + 1).
          const full108C = join(dir, "full108_unix_sock.c");
          const full108Bin = join(dir, "full108_unix_sock");
          await writeFile(
            full108C,
            `#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc < 3) return 2;
  if (chdir(argv[2]) != 0) return 3;
  int fd = socket(AF_UNIX, SOCK_DGRAM, 0);
  if (fd < 0) return 4;
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof addr);
  addr.sun_family = AF_UNIX;
  memset(addr.sun_path, 'x', sizeof addr.sun_path);
  if (bind(fd, (struct sockaddr *)&addr, (socklen_t)sizeof addr) != 0) return 5;
  char fd_str[32];
  snprintf(fd_str, sizeof fd_str, "%d", fd);
  char *next_argv[] = { argv[1], (char *)"child-getsockname-108", fd_str, NULL };
  execv(argv[1], next_argv);
  return 6;
}
`,
          );
          await execFileAsync("clang", [full108C, "-o", full108Bin]);
          const full108Res = await execFileAsync(full108Bin, [outExe, dir]);
          expect(full108Res.stderr).toBe("");
          expect(JSON.parse(full108Res.stdout.trim())).toEqual({
            short107Rc: -E.ERANGE,
            len: 108,
            path: "x".repeat(108),
          });
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test("compiles and exercises posixHostAvailableMemoryBytes, posixProcTreeRssBytes, and posixWaitPidRusage in a native binary", async () => {
    if (process.platform === "win32") return;
    const dir = await mkdtemp(join(tmpdir(), "scriptc-posix-mem-rusage-"));
    try {
      await linkWorkspacePackages(dir);
      const entry = join(dir, "main.ts");
      const outExe = join(dir, "mem_rusage_probe");
      await writeFile(
        entry,
        `import * as os from "node:os";
import {
  POSIX_POLLIN,
  POSIX_STDIO_PIPE,
  POSIX_STDIN_FD,
  POSIX_STDOUT_FD,
  posixAbsPath,
  posixClose,
  posixGetpid,
  posixHostAvailableMemoryBytes,
  posixIsOk,
  posixPollFd,
  posixActionTreeSnapshot,
  posixProcTreeCpuNs,
  posixProcTreeMetrics,
  posixProcTreeRssBytes,
  posixProcessTableRaw,
  posixRead,
  posixSpawnInheriting,
  posixVerifyFd,
  posixWaitPidRusage,
  posixWrite,
} from "@scriptc/experimental";

function encNul(items: readonly string[]): Uint8Array {
  const enc = new TextEncoder();
  const parts = items.map((s) => enc.encode(s));
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i]!.length + 1;
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i]!, off);
    off += parts[i]!.length + 1;
  }
  return out;
}

const mode = process.argv[2] ?? "parent";

if (mode === "child-hold") {
  // Touch 4 MiB so live RSS & kernel ru_maxrss are clearly positive, signal parent on stdout, then wait for stdin EOF.
  const slab = new Uint8Array(4 * 1024 * 1024);
  for (let i = 0; i < slab.length; i += 4096) slab[i] = (i & 255);
  const ready = new Uint8Array(1);
  ready[0] = 82; // 'R'
  posixWrite(POSIX_STDOUT_FD, ready, 0, 1);
  const rx = new Uint8Array(16);
  for (;;) {
    const pr = posixPollFd(POSIX_STDIN_FD, POSIX_POLLIN, 5000);
    if (pr <= 0) break;
    const n = posixRead(POSIX_STDIN_FD, rx, 0, 16);
    if (n <= 0) break;
  }
  process.exit(slab[0] === 0 ? 0 : 1);
}

if (mode === "child-quick") {
  const slab = new Uint8Array(6 * 1024 * 1024);
  let sum = 0;
  for (let i = 0; i < slab.length; i += 4096) {
    slab[i] = ((i >>> 12) & 255) | 1;
    sum += slab[i]!;
  }
  process.exit(sum > 0 ? 0 : 1);
}

const selfPath = posixAbsPath(process.execPath);
if (selfPath === undefined) process.exit(90);

const hostAvail = posixHostAvailableMemoryBytes();
const osFree = os.freemem();
const selfRss = posixProcTreeRssBytes(posixGetpid());
const zeroPidRss = posixProcTreeRssBytes(0);
const negPidRss = posixProcTreeRssBytes(-5);
const missingPidRss = posixProcTreeRssBytes(99999999);

const emptyI32 = new Int32Array(0);
const emptyU8 = new Uint8Array(0);
const stdio1 = new Int32Array(3);
const child1 = posixSpawnInheriting(
  selfPath,
  encNul([process.execPath, "child-hold"]),
  2,
  emptyU8,
  -1,
  emptyI32,
  0,
  POSIX_STDIO_PIPE,
  stdio1,
);
if (!posixIsOk(child1)) process.exit(91);

const inFd = posixVerifyFd(stdio1[0]!);
const outFd = posixVerifyFd(stdio1[1]!);
const errFd = posixVerifyFd(stdio1[2]!);
if (!posixIsOk(inFd) || !posixIsOk(outFd) || !posixIsOk(errFd)) process.exit(93);

// Wait event-driven via poll for child-hold readiness byte on stdout pipe (zero sleeps/spins!).
const readyBuf = new Uint8Array(1);
let gotReady = 0;
if (posixPollFd(outFd, POSIX_POLLIN, 5000) > 0) {
  const n = posixRead(outFd, readyBuf, 0, 1);
  if (n === 1 && readyBuf[0] === 82) gotReady = 1;
}

const childLiveRss = posixProcTreeRssBytes(child1);
const selfPlusChildRss = posixProcTreeRssBytes(posixGetpid());
const treeCpuNs = posixProcTreeCpuNs(posixGetpid());
const treeMetricsBuf = new Float64Array(3);
const treeMetricsCount = posixProcTreeMetrics(posixGetpid(), treeMetricsBuf);
const badTreeMetricsRc = posixProcTreeMetrics(posixGetpid(), new Float64Array(2));
const badTreeSnapRc = posixActionTreeSnapshot(0, new Int32Array(6), new Float64Array(1), new Uint8Array(0));
const treeMeta = new Int32Array(6 * 16);
const treeCpu = new Float64Array(16);
const treeComm = new Uint8Array(1024);
const treeCount = posixActionTreeSnapshot(posixGetpid(), treeMeta, treeCpu, treeComm);
let treeFoundSelf = false;
let treeFoundChild = false;
let treeSelfCommLen = 0;
const treeRowsToScan = treeCount > 16 ? 16 : treeCount;
for (let i = 0; i < treeRowsToScan; i += 1) {
  const pid = treeMeta[i * 6]!;
  if (pid === posixGetpid()) {
    treeFoundSelf = true;
    treeSelfCommLen = treeMeta[i * 6 + 5]!;
  }
  if (pid === child1) treeFoundChild = true;
}
const treeNoCommMeta = new Int32Array(6 * 16);
const treeNoCommCpu = new Float64Array(16);
const treeNoCommCount = posixActionTreeSnapshot(posixGetpid(), treeNoCommMeta, treeNoCommCpu, new Uint8Array(0));
const treeNoCommLen0 = treeNoCommCount > 0 ? treeNoCommMeta[5]! : -1;
const ptabProbe = posixProcessTableRaw(new Uint8Array(0));
const ptabTiny = posixProcessTableRaw(new Uint8Array(1));
const ptabCap = ptabProbe > 0 ? ptabProbe + 4096 : 65536;
const ptabBuf = new Uint8Array(ptabCap);
const ptabBytes = posixProcessTableRaw(ptabBuf);
const ptabText = ptabBytes > 0 ? new TextDecoder().decode(ptabBuf.subarray(0, ptabBytes)) : "";
const myPid = posixGetpid();
const ptabLines = ptabText.split("\\n");
let ptabFoundSelf = false;
let ptabFoundChild = false;
for (let i = 0; i < ptabLines.length; i += 1) {
  const cols = ptabLines[i]!.split("\\t");
  if (cols.length >= 6) {
    const pid = Number.parseInt(cols[0]!, 10);
    if (pid === myPid) ptabFoundSelf = true;
    if (pid === child1) ptabFoundChild = true;
  }
}
const st1 = new Int32Array(2);
const shortRu = new Float64Array(4);
const badBufRc = posixWaitPidRusage(child1, 0, st1, shortRu);
const ru1 = new Float64Array(5);
const runningPollRc = posixWaitPidRusage(child1, 0, st1, ru1);

// Close child's stdin -> triggers clean exit(0), then reap with event-driven timeout.
posixClose(inFd);
posixClose(outFd);
posixClose(errFd);
const reap1Rc = posixWaitPidRusage(child1, 5000, st1, ru1);
const reap1AgainRc = posixWaitPidRusage(child1, 0, st1, ru1);

// Spawn a second child and reap with blocking wait4 (timeoutMs = -1).
const stdio2 = new Int32Array(3);
const child2 = posixSpawnInheriting(
  selfPath,
  encNul([process.execPath, "child-quick"]),
  2,
  emptyU8,
  -1,
  emptyI32,
  0,
  POSIX_STDIO_PIPE,
  stdio2,
);
if (!posixIsOk(child2)) process.exit(92);
const in2 = posixVerifyFd(stdio2[0]!);
const out2 = posixVerifyFd(stdio2[1]!);
const err2 = posixVerifyFd(stdio2[2]!);
if (posixIsOk(in2)) posixClose(in2);
if (posixIsOk(out2)) posixClose(out2);
if (posixIsOk(err2)) posixClose(err2);
const st2 = new Int32Array(2);
const ru2 = new Float64Array(5);
const reap2Rc = posixWaitPidRusage(child2, -1, st2, ru2);

console.log(
  JSON.stringify({
    hostAvail,
    osFree,
    selfRss,
    selfPlusChildRss,
    zeroPidRss,
    negPidRss,
    missingPidRss,
    gotReady,
    childLiveRss,
    treeCpuNs,
    treeMetricsCount,
    treeMetricsRss: treeMetricsBuf[0],
    treeMetricsCpuNs: treeMetricsBuf[1],
    badTreeMetricsRc,
    badTreeSnapRc,
    treeCount,
    treeFoundSelf,
    treeFoundChild,
    treeSelfCommLen,
    treeNoCommCount,
    treeNoCommLen0,
    ptabProbe,
    ptabTiny,
    ptabBytes,
    ptabFoundSelf,
    ptabFoundChild,
    badBufRc,
    runningPollRc,
    reap1Rc,
    st1: [st1[0], st1[1]],
    ru1: [ru1[0], ru1[1], ru1[2], ru1[3], ru1[4]],
    reap1AgainRc,
    reap2Rc,
    st2: [st2[0], st2[1]],
    ru2: [ru2[0], ru2[1], ru2[2], ru2[3], ru2[4]],
  }),
);
`,
      );

      const result = await compile(entry, {
        outDir: dir,
        outPath: outExe,
        tier: "static-only",
      });
      expect(
        result.ok,
        result.ok ? "" : result.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
      ).toBe(true);

      const run = await execFileAsync(outExe, []);
      expect(run.stderr).toBe("");
      const data = JSON.parse(run.stdout.trim());

      const E = osConstants.errno;
      // 1. Host reclaimable available memory
      if (process.platform === "darwin") {
        expect(data.hostAvail).toBeGreaterThan(512 * 1024 * 1024);
        expect(data.hostAvail).toBeGreaterThanOrEqual(data.osFree);
      } else {
        expect(data.hostAvail).toBeGreaterThan(0);
      }

      // 2. Live process-tree RSS (self, child, and parent+child tree sum)
      expect(data.selfRss).toBeGreaterThan(1024 * 1024);
      // 2b. Live kernel process-table snapshot (zero subprocesses)
      expect(data.ptabProbe).toBeGreaterThan(0);
      expect(data.ptabTiny).toBe(-E.ERANGE);
      expect(data.ptabBytes).toBeGreaterThan(0);
      expect(data.ptabFoundSelf).toBe(true);
      expect(data.ptabFoundChild).toBe(true);
      // 2c. Root-scoped O(k_tree) scalar CPU sum & binary snapshot (zero TSV/UTF-8 overhead)
      expect(data.treeCpuNs).toBeGreaterThanOrEqual(0);
      expect(data.treeMetricsCount).toBeGreaterThanOrEqual(2);
      expect(data.treeMetricsRss).toBeGreaterThan(1024 * 1024);
      expect(data.treeMetricsCpuNs).toBeGreaterThanOrEqual(0);
      expect(data.badTreeMetricsRc).toBe(-E.EINVAL);
      expect(data.badTreeSnapRc).toBe(-E.EINVAL);
      expect(data.treeCount).toBeGreaterThanOrEqual(2);
      expect(data.treeFoundSelf).toBe(true);
      expect(data.treeFoundChild).toBe(true);
      expect(data.treeSelfCommLen).toBeGreaterThan(0);
      expect(data.treeNoCommCount).toBeGreaterThanOrEqual(2);
      expect(data.treeNoCommLen0).toBe(0);
      expect(data.zeroPidRss).toBe(0);
      expect(data.negPidRss).toBe(0);
      expect(data.missingPidRss).toBe(0);
      expect(data.gotReady).toBe(1);
      expect(data.childLiveRss).toBeGreaterThan(4 * 1024 * 1024);
      expect(data.selfPlusChildRss).toBeGreaterThan(data.selfRss);

      // 3. wait4 kernel rusage reap (both timeout=5000 and blocking timeout=-1)
      expect(data.badBufRc).toBe(-E.EINVAL);
      expect(data.runningPollRc).toBe(0);
      expect(data.reap1Rc).toBe(1);
      expect(data.st1).toEqual([0, 0]);
      expect(data.ru1[0]).toBeGreaterThanOrEqual(4 * 1024 * 1024);
      expect(data.ru1[1]).toBeGreaterThanOrEqual(0);
      expect(data.ru1[2]).toBeGreaterThanOrEqual(0);
      expect(data.ru1[3]).toBeGreaterThanOrEqual(0);
      expect(data.ru1[4]).toBeGreaterThanOrEqual(0);
      expect(data.reap1AgainRc).toBe(-E.ECHILD);

      expect(data.reap2Rc).toBe(1);
      expect(data.st2).toEqual([0, 0]);
      expect(data.ru2[0]).toBeGreaterThanOrEqual(6 * 1024 * 1024);
      expect(data.ru2[1]).toBeGreaterThanOrEqual(0);
      expect(data.ru2[2]).toBeGreaterThanOrEqual(0);
      expect(data.ru2[3]).toBeGreaterThanOrEqual(0);
      expect(data.ru2[4]).toBeGreaterThanOrEqual(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("composes a frozen read-only fd and core-dump refusal in STS from thin syscall intrinsics", async () => {
    if (process.platform === "win32") return;
    const dir = await mkdtemp(join(tmpdir(), "scriptc-posix-freeze-"));
    try {
      await linkWorkspacePackages(dir);
      const entry = join(dir, "main.ts");
      const outExe = join(dir, "freeze_probe");
      await writeFile(
        entry,
        `import * as os from "node:os";
import {
  type PosixAbsPath,
  type PosixErrno,
  type PosixFd,
  POSIX_F_SEAL_GROW,
  POSIX_F_SEAL_SEAL,
  POSIX_F_SEAL_SHRINK,
  POSIX_F_SEAL_WRITE,
  POSIX_MFD_ALLOW_SEALING,
  POSIX_MFD_CLOEXEC,
  POSIX_O_ACCMODE,
  POSIX_O_APPEND,
  POSIX_O_CLOEXEC,
  POSIX_O_CREAT,
  POSIX_O_EXCL,
  POSIX_O_NONBLOCK,
  POSIX_O_RDONLY,
  POSIX_O_RDWR,
  POSIX_O_WRONLY,
  POSIX_RLIMIT_CORE,
  posixAbsPath,
  posixClose,
  posixFcntlAddSeals,
  posixFcntlGetfl,
  posixFcntlGetSeals,
  posixFtruncate,
  posixGetrlimit,
  posixIsOk,
  posixMemfdCreate,
  posixOpenFile,
  posixPipeCloexec,
  posixRead,
  posixSetDumpable,
  posixSetNonblock,
  posixSetrlimit,
  posixUnlink,
  posixVerifyFd,
  posixWrite,
} from "@scriptc/experimental";

const ALL_SEALS = POSIX_F_SEAL_SEAL | POSIX_F_SEAL_SHRINK | POSIX_F_SEAL_GROW | POSIX_F_SEAL_WRITE;

function writeAll(fd: PosixFd, src: Uint8Array, offset: number, length: number): number {
  let done = 0;
  while (done < length) {
    const n = posixWrite(fd, src, offset + done, length - done);
    if (n < 0) return n;
    if (n === 0) return -5;
    done += n;
  }
  return 0;
}

// Linux: sealed memfd reopened O_RDONLY through /proc; the reopened fd must report every seal,
// which a file that is not this memfd cannot. Elsewhere: unlinked O_EXCL temp file reopened O_RDONLY.
function freezeReadonly(src: Uint8Array, offset: number, length: number, tempDir: PosixAbsPath): PosixFd | PosixErrno {
  if (offset < 0 || length < 0 || offset > src.length || length > src.length - offset) return -22 as PosixErrno;
  if (process.platform === "linux") {
    const mfd = posixMemfdCreate("frozen-artifact", POSIX_MFD_CLOEXEC | POSIX_MFD_ALLOW_SEALING);
    if (!posixIsOk(mfd)) return mfd;
    const w = writeAll(mfd, src, offset, length);
    if (w < 0) { posixClose(mfd); return w as PosixErrno; }
    const s = posixFcntlAddSeals(mfd, ALL_SEALS);
    if (s < 0) { posixClose(mfd); return s as PosixErrno; }
    const procPath = posixAbsPath("/proc/self/fd/" + String(mfd));
    if (procPath === undefined) { posixClose(mfd); return -22 as PosixErrno; }
    const ro = posixOpenFile(procPath, POSIX_O_RDONLY | POSIX_O_CLOEXEC, 0);
    posixClose(mfd);
    if (!posixIsOk(ro)) return ro;
    if (posixFcntlGetSeals(ro) !== ALL_SEALS || (posixFcntlGetfl(ro) & POSIX_O_ACCMODE) !== POSIX_O_RDONLY) {
      posixClose(ro);
      return -5 as PosixErrno;
    }
    return ro;
  }
  const rnd = crypto.getRandomValues(new Uint8Array(16));
  let name = "frozen-";
  for (let i = 0; i < rnd.length; i++) name += (rnd[i]! + 256).toString(16).slice(1);
  const tmpPath = posixAbsPath(String(tempDir) + "/" + name);
  if (tmpPath === undefined) return -22 as PosixErrno;
  const wfd = posixOpenFile(tmpPath, POSIX_O_WRONLY | POSIX_O_CREAT | POSIX_O_EXCL | POSIX_O_CLOEXEC, 384);
  if (!posixIsOk(wfd)) return wfd;
  const w = writeAll(wfd, src, offset, length);
  posixClose(wfd);
  if (w < 0) { posixUnlink(tmpPath); return w as PosixErrno; }
  const ro = posixOpenFile(tmpPath, POSIX_O_RDONLY | POSIX_O_CLOEXEC, 0);
  posixUnlink(tmpPath);
  return ro;
}

// RLIMIT_CORE {0,0}; an already-zero limit counts as refused. Linux also clears PR_SET_DUMPABLE.
function refuseCoreDumps(): number {
  const rc = posixSetrlimit(POSIX_RLIMIT_CORE, 0, 0);
  if (rc < 0) {
    const cur = new Float64Array(2);
    if (posixGetrlimit(POSIX_RLIMIT_CORE, cur) < 0 || cur[0] !== 0 || cur[1] !== 0) return rc;
  }
  if (process.platform === "linux") return posixSetDumpable(0);
  return 0;
}

const tmp = posixAbsPath(os.tmpdir());
if (tmp === undefined) process.exit(90);
const enc = new TextEncoder();
const dec = new TextDecoder();
const payload = enc.encode("xxHELLO-FROZENyy");

const frozen = freezeReadonly(payload, 2, 12, tmp);
if (!posixIsOk(frozen)) process.exit(91);
const frozenFlags = posixFcntlGetfl(frozen);
const rx = new Uint8Array(64);
let got = 0;
for (;;) {
  const n = posixRead(frozen, rx, got, 64 - got);
  if (n <= 0) break;
  got += n;
}
const frozenText = dec.decode(rx.subarray(0, got));
const writeFrozenRc = posixWrite(frozen, payload, 0, 1);
let seals = 0;
let sealWriteRc = 0;
let sealTruncRc = 0;
if (process.platform === "linux") {
  seals = posixFcntlGetSeals(frozen);
  const rwPath = posixAbsPath("/proc/self/fd/" + String(frozen));
  if (rwPath === undefined) process.exit(92);
  const rw = posixOpenFile(rwPath, POSIX_O_RDWR, 0);
  if (posixIsOk(rw)) {
    sealWriteRc = posixWrite(rw, payload, 0, 1);
    sealTruncRc = posixFtruncate(rw, 1);
    posixClose(rw);
  }
}
posixClose(frozen);

const empty = freezeReadonly(payload, 0, 0, tmp);
let emptyRead = -999;
if (posixIsOk(empty)) { emptyRead = posixRead(empty, rx, 0, 8); posixClose(empty); }
const overRc = freezeReadonly(payload, 10, 10, tmp);

const badMemfdFlags = posixMemfdCreate("x", 9);
const emptyNameFd = posixMemfdCreate("", POSIX_MFD_CLOEXEC);
let emptyNameRc = 0;
if (posixIsOk(emptyNameFd)) posixClose(emptyNameFd);
else emptyNameRc = emptyNameFd;
const longNameRc = posixMemfdCreate("n".repeat(250), POSIX_MFD_CLOEXEC);
const badSeals = process.platform === "linux" ? posixFcntlAddSeals(frozen, 99) : -22;

const pfds = new Int32Array(2);
const pipeRc = posixPipeCloexec(pfds);
const pr = posixVerifyFd(pfds[0]!);
const pw = posixVerifyFd(pfds[1]!);
if (pipeRc !== 0 || !posixIsOk(pr) || !posixIsOk(pw)) process.exit(93);
const pipeReadFlags = posixFcntlGetfl(pr);
const pipeWriteFlags = posixFcntlGetfl(pw);
posixSetNonblock(pr, 0);
const pipeReadBlockingFlags = posixFcntlGetfl(pr);
posixClose(pr);
posixClose(pw);
const closedRc = posixFcntlGetfl(pr);
const appendPath = posixAbsPath(String(tmp) + "/scriptc-getfl-" + String(process.pid));
if (appendPath === undefined) process.exit(94);
const af = posixOpenFile(appendPath, POSIX_O_RDWR | POSIX_O_APPEND | POSIX_O_CREAT, 384);
let appendFlags = -999;
if (posixIsOk(af)) { appendFlags = posixFcntlGetfl(af); posixClose(af); }
posixUnlink(appendPath);

const badResource = posixSetrlimit(99, 0, 0);
const core1 = refuseCoreDumps();
const core2 = refuseCoreDumps();
const after = new Float64Array(2);
after[0] = 7;
after[1] = 7;
const getRc = posixGetrlimit(POSIX_RLIMIT_CORE, after);
const shortGetRc = posixGetrlimit(POSIX_RLIMIT_CORE, new Float64Array(1));

console.log(JSON.stringify({
  frozenText, frozenAcc: frozenFlags & POSIX_O_ACCMODE, writeFrozenRc, seals, allSeals: ALL_SEALS,
  sealWriteRc, sealTruncRc, emptyRead, overRc, badMemfdFlags, badSeals, emptyNameRc, longNameRc, shortGetRc,
  pipeReadFlags, pipeWriteFlags, pipeReadBlockingFlags, nonblock: POSIX_O_NONBLOCK, closedRc, appendFlags,
  badResource, core1, core2, getRc, coreAfter: [after[0], after[1]],
}));
`,
      );

      const result = await compile(entry, {
        outDir: dir,
        outPath: outExe,
        tier: "static-only",
      });
      expect(
        result.ok,
        result.ok ? "" : result.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
      ).toBe(true);

      const run = await execFileAsync(outExe, []);
      expect(run.stderr).toBe("");
      const data = JSON.parse(run.stdout.trim());
      const E = osConstants.errno;

      expect(data.frozenText).toBe("HELLO-FROZEN");
      expect(data.frozenAcc).toBe(0);
      expect(data.writeFrozenRc).toBe(-E.EBADF);
      if (process.platform === "linux") {
        expect(data.seals).toBe(data.allSeals);
        expect(data.sealWriteRc).toBe(-E.EPERM);
        expect(data.sealTruncRc).toBe(-E.EPERM);
        expect(data.badMemfdFlags).toBe(-E.EINVAL);
        expect(data.badSeals).toBe(-E.EINVAL);
        expect(data.emptyNameRc).toBe(0);
        expect(data.longNameRc).toBe(-E.EINVAL);
      } else {
        expect(data.badMemfdFlags).toBe(-E.ENOSYS);
      }
      expect(data.emptyRead).toBe(0);
      expect(data.overRc).toBe(-E.EINVAL);
      // FreeBSD pipes are bidirectional (both ends report O_RDWR); Linux and Darwin are unidirectional.
      const pipeAcc = (flags: number) => flags & 3;
      expect([0, 2]).toContain(pipeAcc(data.pipeReadFlags));
      expect([1, 2]).toContain(pipeAcc(data.pipeWriteFlags));
      expect(data.pipeReadFlags & data.nonblock).toBe(data.nonblock);
      expect(data.pipeWriteFlags & data.nonblock).toBe(data.nonblock);
      expect(data.pipeReadBlockingFlags & data.nonblock).toBe(0);
      expect(data.closedRc).toBe(-E.EBADF);
      expect(data.appendFlags).toBe(2 | 32);
      expect(data.badResource).toBe(-E.EINVAL);
      expect(data.core1).toBe(0);
      expect(data.core2).toBe(0);
      expect(data.getRc).toBe(0);
      expect(data.shortGetRc).toBe(-E.EINVAL);
      expect(data.coreAfter).toEqual([0, 0]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("raw derust syscall leaves: mlock, explicitBzero, getentropy, monotonicNs, pwriteSync, fsync, renameNoReplace, cloneFile, *at, openpt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-derust-syscalls-"));
    try {
      const entry = join(dir, "main.ts");
      const outExe = join(dir, "main");
      const outLl = join(dir, "main.ll");
      await linkWorkspacePackages(dir);
      await writeFile(
        entry,
        `import type { UInt64 } from "@scriptc/types";
import {
  POSIX_AT_REMOVEDIR,
  POSIX_O_CLOEXEC,
  POSIX_O_CREAT,
  POSIX_O_DIRECTORY,
  POSIX_O_NOFOLLOW,
  POSIX_O_RDONLY,
  POSIX_O_RDWR,
  POSIX_O_TRUNC,
  POSIX_O_WRONLY,
  posixClose,
  posixCloneFileRaw,
  posixExplicitBzero,
  posixFsyncRaw,
  posixGetentropyRaw,
  posixMadviseDontDumpRaw,
  posixMkdiratRaw,
  posixMlockRaw,
  posixMmapShared,
  posixMonotonicNs,
  posixMunlockRaw,
  posixMunmapShared,
  posixOpenatRaw,
  posixOpenFile,
  posixOpenptRaw,
  posixRenameNoReplaceRaw,
  posixShmCreateAnon,
  posixUnlink,
  posixUnlinkatRaw,
  posixVerifyFd,
  posixAbsPath,
  posixIsOk,
  preadSync,
  pwriteSync,
} from "@scriptc/experimental";

function unboxedClockDelta(): UInt64 {
  const t0: UInt64 = posixMonotonicNs();
  const t1: UInt64 = posixMonotonicNs();
  return BigInt.asUintN(64, t1 - t0);
}

const base = ${JSON.stringify(dir)};
const mem = new Uint8Array(64);
const empty = new Uint8Array(0);
const mlockEmptyRc = posixMlockRaw(empty);
const mlockRc = posixMlockRaw(mem);
const madvRc = posixMadviseDontDumpRaw(mem);
const madvEmptyRc = posixMadviseDontDumpRaw(empty);
let madvMmapRc = -999;
const shm = posixShmCreateAnon(4096);
if (posixIsOk(shm)) {
  const mapped = posixMmapShared(shm, 4096);
  if (mapped.length === 4096) {
    madvMmapRc = posixMadviseDontDumpRaw(mapped);
    posixMunmapShared(mapped);
  }
  posixClose(shm);
}
const munlockRc = mlockRc === 0 ? posixMunlockRaw(mem) : 0;

const sec = new Uint8Array(12);
sec.fill(0x5a);
posixExplicitBzero(sec, 2, 6);
posixExplicitBzero(sec, -5, 1);
posixExplicitBzero(sec, 100, 10);

const rnd = new Uint8Array(300);
const entRc = posixGetentropyRaw(rnd, 0, 300);
const entZeroRc = posixGetentropyRaw(rnd, 0, 0);
const entBadRc = posixGetentropyRaw(rnd, 290, 20);
let anyNonZero = 0;
for (let i = 0; i < 300; i++) if (rnd[i] !== 0) anyNonZero = 1;

const dt = unboxedClockDelta();
const t0: UInt64 = posixMonotonicNs();

const fileA = posixAbsPath(base + "/a.bin");
const fileB = posixAbsPath(base + "/b.bin");
const fileC = posixAbsPath(base + "/c.bin");
const dirP = posixAbsPath(base);
if (!fileA || !fileB || !fileC || !dirP) process.exit(80);
const fda = posixOpenFile(fileA, POSIX_O_RDWR | POSIX_O_CREAT | POSIX_O_TRUNC | POSIX_O_CLOEXEC, 384);
if (!posixIsOk(fda)) process.exit(81);
const msg = new Uint8Array([1, 2, 3, 4, 5]);
const pwRc = pwriteSync(fda, msg, 0, 5, 16n);
const pwZeroRc = pwriteSync(fda, msg, 0, 0, 0n);
const prBuf = new Uint8Array(5);
const prRc = preadSync(fda, prBuf, 0, 5, 16);
const fs0 = posixFsyncRaw(fda, 0);
const fs1 = posixFsyncRaw(fda, 1);
const fsBad = posixFsyncRaw(-1, 0);
posixClose(fda);

const cloneRc = posixCloneFileRaw(fileA, fileC);
if (cloneRc !== 0) {
  const fc = posixOpenFile(fileC, POSIX_O_WRONLY | POSIX_O_CREAT | POSIX_O_TRUNC | POSIX_O_CLOEXEC, 384);
  if (posixIsOk(fc)) posixClose(fc);
}
const renOk = posixRenameNoReplaceRaw(fileA, fileB);
const renExist = posixRenameNoReplaceRaw(fileB, fileC);
const dfd = posixOpenFile(dirP, POSIX_O_RDONLY | POSIX_O_DIRECTORY | POSIX_O_CLOEXEC, 0);
let mkRc = -999, oaRc = -999, dirFd = -999, unFileRc = -999, unDirRc = -999, nfRc = -999;
if (posixIsOk(dfd)) {
  mkRc = posixMkdiratRaw(dfd, "sub", 448);
  dirFd = posixOpenatRaw(dfd, "sub", POSIX_O_RDONLY | POSIX_O_DIRECTORY | POSIX_O_NOFOLLOW | POSIX_O_CLOEXEC, 0);
  if (dirFd >= 0) {
    const f = posixOpenatRaw(dirFd, "x.txt", POSIX_O_WRONLY | POSIX_O_CREAT | POSIX_O_NOFOLLOW | POSIX_O_CLOEXEC, 384);
    oaRc = f >= 0 ? 0 : f;
    const fv = posixVerifyFd(f);
    if (posixIsOk(fv)) posixClose(fv);
    nfRc = posixOpenatRaw(dirFd, "x.txt", POSIX_O_RDONLY | POSIX_O_DIRECTORY | POSIX_O_CLOEXEC, 0);
    unFileRc = posixUnlinkatRaw(dirFd, "x.txt", 0);
    const dv = posixVerifyFd(dirFd);
    if (posixIsOk(dv)) posixClose(dv);
  }
  unDirRc = posixUnlinkatRaw(dfd, "sub", POSIX_AT_REMOVEDIR);
  posixClose(dfd);
}
posixUnlink(fileB);
posixUnlink(fileC);

const pty: UInt64 = posixOpenptRaw();
const ptyErr = BigInt.asUintN(64, pty >> 63n);
let ptyOk = 0;
if (ptyErr === 0n) {
  const m = Number(BigInt.asUintN(32, pty >> 32n));
  const s = Number(BigInt.asUintN(32, pty));
  const mv = posixVerifyFd(m);
  const sv = posixVerifyFd(s);
  if (posixIsOk(mv) && posixIsOk(sv)) {
    ptyOk = 1;
    posixClose(mv);
    posixClose(sv);
  }
}

console.log(JSON.stringify({
  mlockEmptyRc, mlockRc, madvRc, madvEmptyRc, madvMmapRc, munlockRc,
  sec: Array.from(sec),
  entRc, entZeroRc, entBadRc, anyNonZero,
  clockPos: t0 > 0n ? 1 : 0,
  dtOk: dt >= 0n ? 1 : 0,
  pwRc, pwZeroRc, prRc, prBuf: Array.from(prBuf),
  fs0, fs1, fsBad,
  cloneRc, renOk, renExist,
  mkRc, oaRc, nfRc, unFileRc, unDirRc,
  ptyErr: Number(ptyErr), ptyOk,
}));
`,
      );
      const llRes = await compile(entry, {
        outDir: dir,
        outPath: outLl,
        outputKind: "llvm",
        tier: "static-only",
      });
      expect(
        llRes.ok,
        llRes.ok ? "" : llRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
      ).toBe(true);
      const ll = await readFile(outLl, "utf8");
      const deltaFn = /define [^\n]*@sc_b?f_unboxedClockDelta[^\n]*\{[\s\S]*?^\}/m.exec(ll);
      expect(deltaFn?.[0] ?? "").not.toContain("@scr_bigint_from_mag64");

      const res = await compile(entry, { outDir: dir, outPath: outExe, tier: "static-only" });
      expect(
        res.ok,
        res.ok ? "" : res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
      ).toBe(true);
      const run = await execFileAsync(outExe, []);
      expect(run.stderr).toBe("");
      const data = JSON.parse(run.stdout.trim());
      const E = osConstants.errno;

      expect(data.mlockEmptyRc).toBe(0);
      expect([0, -E.EPERM, -E.ENOMEM]).toContain(data.mlockRc);
      expect(data.madvRc).toBe(0);
      expect(data.madvEmptyRc).toBe(0);
      expect(data.madvMmapRc).toBe(0);
      expect(data.munlockRc).toBe(0);
      expect(data.sec).toEqual([0, 0x5a, 0, 0, 0, 0, 0, 0, 0x5a, 0x5a, 0x5a, 0x5a]);
      expect(data.entRc).toBe(300);
      expect(data.entZeroRc).toBe(0);
      expect(data.entBadRc).toBe(-E.EINVAL);
      expect(data.anyNonZero).toBe(1);
      expect(data.clockPos).toBe(1);
      expect(data.dtOk).toBe(1);
      expect(data.pwRc).toBe(5);
      expect(data.pwZeroRc).toBe(0);
      expect(data.prRc).toBe(5);
      expect(data.prBuf).toEqual([1, 2, 3, 4, 5]);
      expect(data.fs0).toBe(0);
      expect(data.fs1).toBe(0);
      expect(data.fsBad).toBe(-E.EBADF);
      expect([0, -E.EXDEV, -E.EOPNOTSUPP, -E.ENOTSUP, -E.EINVAL]).toContain(data.cloneRc);
      expect(data.renOk).toBe(0);
      expect(data.renExist).toBe(-E.EEXIST);
      expect(data.mkRc).toBe(0);
      expect(data.oaRc).toBe(0);
      expect(data.nfRc).toBe(-E.ENOTDIR);
      expect(data.unFileRc).toBe(0);
      expect(data.unDirRc).toBe(0);
      expect(data.ptyErr).toBe(0);
      expect(data.ptyOk).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test.skipIf(process.platform === "win32")(
    "raw Shed-06 POSIX leaves (rename, fstatIsFifo, lstatModeUid, RLIMIT_MEMLOCK, pipeCloexecRaw, writev2, setsockoptTimevalMs) work natively and stay bounded",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "scriptc-posix-s6-"));
      try {
        await linkWorkspacePackages(dir);
        const entry = join(dir, "main.ts");
        const outLl = join(dir, "main.ll");
        const outExe = join(dir, "main");
        const srcA = join(dir, "a.bin");
        const srcB = join(dir, "b.bin");
        await writeFile(srcA, "A");
        await writeFile(srcB, "B");
        await writeFile(
          entry,
          `import {
  POSIX_O_NONBLOCK,
  POSIX_O_RDONLY,
  POSIX_RLIMIT_MEMLOCK,
  posixClose,
  posixFcntlGetfl,
  posixFstatIsFifoRaw,
  posixGetCloexec,
  posixGeteuid,
  posixGetrlimit,
  posixIsOk,
  posixLstatModeUidRaw,
  posixOpenFile,
  posixAbsPath,
  posixPipeCloexecRaw,
  posixRead,
  posixRenameRaw,
  posixSetsockoptTimevalMsRaw,
  posixSocketpairUnix,
  posixUnlink,
  posixVerifyFd,
  posixWritev2Raw,
} from "@scriptc/experimental";
import type { Int32, NoThrow, UInt64 } from "@scriptc/types";

function packPipe(): UInt64 {
  return posixPipeCloexecRaw();
}
function wrapRename(a: string, b: string): NoThrow<Int32> {
  return posixRenameRaw(a, b) | 0;
}
function wrapFifo(fd: number): NoThrow<Int32> {
  return posixFstatIsFifoRaw(fd | 0) | 0;
}
function wrapLstat(p: string, out2: Uint32Array): NoThrow<Int32> {
  return posixLstatModeUidRaw(p, out2) | 0;
}
function wrapWritev(fd: number, a: Uint8Array, b: Uint8Array): NoThrow<Int32> {
  return posixWritev2Raw(fd | 0, a, 0, a.length, b, 0, b.length) | 0;
}
function wrapSockopt(fd: number, k: number, ms: number): NoThrow<Int32> {
  return posixSetsockoptTimevalMsRaw(fd | 0, k | 0, ms | 0) | 0;
}
const port = { wrapRename, wrapFifo, wrapLstat, wrapWritev, wrapSockopt };

const lim = new Float64Array(2);
const rlimRc = posixGetrlimit(POSIX_RLIMIT_MEMLOCK, lim);

const renRc = port.wrapRename(${JSON.stringify(srcA)}, ${JSON.stringify(srcB)});
const renBad = port.wrapRename("", ${JSON.stringify(srcB)});

const meta = new Uint32Array(2);
const lstatRc = port.wrapLstat(${JSON.stringify(srcB)}, meta);
const lstatMiss = port.wrapLstat(${JSON.stringify(srcA)}, meta);
const euid = posixGeteuid();

const fileAbs = posixAbsPath(${JSON.stringify(srcB)})!;
const fileFd = posixOpenFile(fileAbs, POSIX_O_RDONLY, 0);
const fileFifo = posixIsOk(fileFd) ? port.wrapFifo(fileFd) : -999;
if (posixIsOk(fileFd)) posixClose(fileFd);
const badFifo = port.wrapFifo(-1);

const packed = packPipe();
const pipeErr = BigInt.asUintN(64, packed >> 63n);
const rfd = posixVerifyFd(Number(BigInt.asUintN(32, packed >> 32n)) | 0);
const wfd = posixVerifyFd(Number(BigInt.asUintN(32, packed)) | 0);
const cloR = posixIsOk(rfd) ? posixGetCloexec(rfd) : -1;
const cloW = posixIsOk(wfd) ? posixGetCloexec(wfd) : -1;
const flR = posixIsOk(rfd) ? posixFcntlGetfl(rfd) : -1;
const pipeFifo = posixIsOk(rfd) ? port.wrapFifo(rfd) : -1;
const a = new Uint8Array([1, 2, 3]);
const b = new Uint8Array([4, 5]);
const empty = new Uint8Array(0);
const wvZero = posixIsOk(wfd) ? port.wrapWritev(wfd, empty, empty) : -1;
const wvRc = posixIsOk(wfd) ? port.wrapWritev(wfd, a, b) : -1;
const rx = new Uint8Array(5);
const rdRc = posixIsOk(rfd) ? posixRead(rfd, rx, 0, 5) : -1;
if (posixIsOk(rfd)) posixClose(rfd);
if (posixIsOk(wfd)) posixClose(wfd);

const sp = new Int32Array(2);
const spRc = posixSocketpairUnix(sp);
const sfd = spRc === 0 ? posixVerifyFd(sp[0]!) : posixVerifyFd(-1);
const soR = posixIsOk(sfd) ? port.wrapSockopt(sfd, 1, 25) : -999;
const soS = posixIsOk(sfd) ? port.wrapSockopt(sfd, 2, 0) : -999;
const soBadK = posixIsOk(sfd) ? port.wrapSockopt(sfd, 3, 10) : -999;
const soBadMs = posixIsOk(sfd) ? port.wrapSockopt(sfd, 1, -1) : -999;
const soBadFd = port.wrapSockopt(-1, 1, 10);
if (spRc === 0) {
  const sv0 = posixVerifyFd(sp[0]!);
  const sv1 = posixVerifyFd(sp[1]!);
  if (posixIsOk(sv0)) posixClose(sv0);
  if (posixIsOk(sv1)) posixClose(sv1);
}
posixUnlink(fileAbs);

console.log(JSON.stringify({
  rlimRc, renRc, renBad,
  lstatRc, lstatMiss, isReg: (meta[0]! & 0o170000) === 0o100000 ? 1 : 0, uidMatch: meta[1] === euid ? 1 : 0,
  fileFifo, badFifo,
  pipeErr: Number(pipeErr), cloR, cloW, nonblockOff: (flR & POSIX_O_NONBLOCK) === 0 ? 1 : 0, pipeFifo,
  wvZero, wvRc, rdRc, rx: Array.from(rx),
  soR, soS, soBadK, soBadMs, soBadFd,
}));
`,
        );
        const llRes = await compile(entry, {
          outDir: dir,
          outPath: outLl,
          outputKind: "llvm",
          tier: "static-only",
        });
        expect(
          llRes.ok,
          llRes.ok ? "" : llRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
        ).toBe(true);
        const ll = await readFile(outLl, "utf8");
        const pipeFn = /define [^\n]*@sc_b?f_packPipe[^\n]*\{[\s\S]*?^\}/m.exec(ll);
        expect(pipeFn?.[0] ?? "").not.toContain("@scr_bigint_from_mag64");

        const res = await compile(entry, {
          outDir: dir,
          outPath: outExe,
          tier: "static-only",
          sanitize: true,
        });
        expect(
          res.ok,
          res.ok ? "" : res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
        ).toBe(true);
        const run = await execFileAsync(outExe, []);
        expect(run.stderr).toBe("");
        const data = JSON.parse(run.stdout.trim());
        const E = osConstants.errno;

        expect(data.rlimRc).toBe(0);
        expect(data.renRc).toBe(0);
        expect(data.renBad).toBe(-E.EINVAL);
        expect(data.lstatRc).toBe(0);
        expect(data.lstatMiss).toBe(-E.ENOENT);
        expect(data.isReg).toBe(1);
        expect(data.uidMatch).toBe(1);
        expect(data.fileFifo).toBe(0);
        expect(data.badFifo).toBe(-E.EBADF);
        expect(data.pipeErr).toBe(0);
        expect(data.cloR).toBe(1);
        expect(data.cloW).toBe(1);
        expect(data.nonblockOff).toBe(1);
        expect(data.pipeFifo).toBe(1);
        expect(data.wvZero).toBe(0);
        expect(data.wvRc).toBe(5);
        expect(data.rdRc).toBe(5);
        expect(data.rx).toEqual([1, 2, 3, 4, 5]);
        expect(data.soR).toBe(0);
        expect(data.soS).toBe(0);
        expect(data.soBadK).toBe(-E.EINVAL);
        expect(data.soBadMs).toBe(-E.EINVAL);
        expect(data.soBadFd).toBe(-E.EBADF);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );

  test.skipIf(process.platform === "win32")(
    "raw Shed-08 POSIX leaves: statfs, fstatat, fchmodat, renameat, spawnDup2 cycle/shared",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "scriptc-posix-s8-"));
      try {
        await linkWorkspacePackages(dir);
        const target = join(dir, "target.txt");
        const linkPath = join(dir, "link.txt");
        await writeFile(target, "hello!");
        await writeFile(join(dir, "existing.txt"), "x");
        await symlink(target, linkPath);
        const entry = join(dir, "entry.ts");
        const outExe = join(dir, "prog");
        const src = `
import {
  POSIX_O_CLOEXEC,
  POSIX_O_DIRECTORY,
  POSIX_O_NOFOLLOW,
  POSIX_O_RDONLY,
  posixAbsPath,
  posixAdoptChildPid,
  posixClose,
  posixFchmodatRaw,
  posixFstatatRaw,
  posixGeteuid,
  posixIsOk,
  posixOpenFile,
  posixPipeCloexec,
  posixRead,
  posixRenameatRaw,
  posixSpawnDup2Raw,
  posixStatfsRaw,
  posixVerifyFd,
  posixWaitPidExit,
} from "@scriptc/experimental";
import type { Int32, NoThrow } from "@scriptc/types";

function packNul(items: string[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (let i = 0; i < items.length; i++) {
    const b = enc.encode(items[i]!);
    parts.push(b);
    total += b.byteLength + 1;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i]!, off);
    off += parts[i]!.byteLength + 1;
  }
  return out;
}

const port = {
  statfs(fd: number, out4: Float64Array): NoThrow<Int32> {
    return posixStatfsRaw(fd | 0, out4);
  },
  fstatat(dfd: number, rel: string, out3: Float64Array): NoThrow<Int32> {
    return posixFstatatRaw(dfd | 0, rel, out3);
  },
  fchmodat(dfd: number, rel: string, mode: number): NoThrow<Int32> {
    return posixFchmodatRaw(dfd | 0, rel, mode | 0);
  },
  renameat(od: number, oldRel: string, nd: number, newRel: string): NoThrow<Int32> {
    return posixRenameatRaw(od | 0, oldRel, nd | 0, newRel);
  },
};

function waitAll(pid: number): number {
  const p = posixAdoptChildPid(pid | 0);
  if (!posixIsOk(p)) return p;
  const st = new Int32Array(2);
  const r = posixWaitPidExit(p, 5000, st);
  if (r === 1) return st[0]!;
  if (r === 2) return -(st[1]!);
  return r === 0 ? -998 : r;
}

const dirAbs = posixAbsPath(${JSON.stringify(dir)});
if (dirAbs === undefined) throw new Error("bad dir");
const dfd = posixOpenFile(dirAbs, POSIX_O_RDONLY | POSIX_O_DIRECTORY | POSIX_O_NOFOLLOW | POSIX_O_CLOEXEC, 0);
if (!posixIsOk(dfd)) throw new Error("open dir failed: " + dfd);

const sf4 = new Float64Array(4);
const sfRc = port.statfs(dfd, sf4);
const sfValid = sf4[0]! > 0 && sf4[1]! > 0 && sf4[2]! >= 0 && sf4[2]! <= sf4[1]! && sf4[3]! >= 0 && sf4[3]! <= sf4[1]! ? 1 : 0;
const sfBadFd = port.statfs(-1, sf4);
const sfShort = port.statfs(dfd, new Float64Array(3));

const st3 = new Float64Array(3);
const stFileRc = port.fstatat(dfd, "target.txt", st3);
const fileIsReg = (st3[0]! & 0o170000) === 0o100000 ? 1 : 0;
const fileSize = st3[1]!;
const fileUidOk = st3[2]! === posixGeteuid() ? 1 : 0;
const stLinkRc = port.fstatat(dfd, "link.txt", st3);
const linkIsSym = (st3[0]! & 0o170000) === 0o120000 ? 1 : 0;
const stMiss = port.fstatat(dfd, "missing.txt", st3);
const stShort = port.fstatat(dfd, "target.txt", new Float64Array(2));

const cmRc = port.fchmodat(dfd, "target.txt", 0o640);
const stAfterCm = new Float64Array(3);
const cmCheckRc = port.fstatat(dfd, "target.txt", stAfterCm);
const cmMode = stAfterCm[0]! & 0o777;
const cmNeg = port.fchmodat(dfd, "target.txt", -1);
const cmBadFd = port.fchmodat(-1, "target.txt", 0o600);

const rnRc = port.renameat(dfd, "target.txt", dfd, "existing.txt");
const rnOldGone = port.fstatat(dfd, "target.txt", st3);
const rnNewExists = port.fstatat(dfd, "existing.txt", st3);
const rnNewSize = st3[1]!;
const rnBadFd = port.renameat(-1, "a", dfd, "b");
posixClose(dfd);

// Cycle swap test: [w1 -> w2, w2 -> w1]
const p1 = new Int32Array(2);
const p2 = new Int32Array(2);
if (posixPipeCloexec(p1) !== 0 || posixPipeCloexec(p2) !== 0) throw new Error("pipe failed");
const r1 = posixVerifyFd(p1[0]!);
const w1 = posixVerifyFd(p1[1]!);
const r2 = posixVerifyFd(p2[0]!);
const w2 = posixVerifyFd(p2[1]!);
if (!posixIsOk(r1) || !posixIsOk(w1) || !posixIsOk(r2) || !posixIsOk(w2)) throw new Error("verify pipe failed");
const empty = new Uint8Array(0);
const swapCmd = "printf A >&" + String(w1) + "; printf B >&" + String(w2);
const swapPairs = new Int32Array([w1, w2, w2, w1]);
const swapPid = posixSpawnDup2Raw("/bin/sh", packNul(["/bin/sh", "-c", swapCmd]), 3, empty, -1, swapPairs, 2);
posixClose(w1);
posixClose(w2);
const swapExit = swapPid > 0 ? waitAll(swapPid) : swapPid;
const b1 = new Uint8Array(8);
const b2 = new Uint8Array(8);
const n1 = posixRead(r1, b1, 0, 8);
const n2 = posixRead(r2, b2, 0, 8);
posixClose(r1);
posixClose(r2);

// Shared source test: [w3 -> 5, w3 -> 6]
const p3 = new Int32Array(2);
if (posixPipeCloexec(p3) !== 0) throw new Error("pipe3 failed");
const r3 = posixVerifyFd(p3[0]!);
const w3 = posixVerifyFd(p3[1]!);
if (!posixIsOk(r3) || !posixIsOk(w3)) throw new Error("verify pipe3 failed");
const sharePairs = new Int32Array([w3, 5, w3, 6]);
const sharePid = posixSpawnDup2Raw("/bin/sh", packNul(["/bin/sh", "-c", "printf X >&5; printf Y >&6"]), 3, empty, -1, sharePairs, 2);
posixClose(w3);
const shareExit = sharePid > 0 ? waitAll(sharePid) : sharePid;
const b3 = new Uint8Array(8);
const n3 = posixRead(r3, b3, 0, 8);
posixClose(r3);

// Validation errors
const dupDstRc = posixSpawnDup2Raw("/bin/sh", packNul(["/bin/sh"]), 1, empty, -1, new Int32Array([1, 5, 2, 5]), 2);
const negSrcRc = posixSpawnDup2Raw("/bin/sh", packNul(["/bin/sh"]), 1, empty, -1, new Int32Array([-1, 5]), 1);
const negDstRc = posixSpawnDup2Raw("/bin/sh", packNul(["/bin/sh"]), 1, empty, -1, new Int32Array([1, -1]), 1);
const tooManyRc = posixSpawnDup2Raw("/bin/sh", packNul(["/bin/sh"]), 1, empty, -1, new Int32Array(514), 257);
const missBinRc = posixSpawnDup2Raw("/no/such/scriptc-bin", packNul(["/no/such/scriptc-bin"]), 1, empty, -1, new Int32Array(0), 0);

console.log(JSON.stringify({
  sfRc, sfValid, sfBadFd, sfShort,
  stFileRc, fileIsReg, fileSize, fileUidOk, stLinkRc, linkIsSym, stMiss, stShort,
  cmRc, cmCheckRc, cmMode, cmNeg, cmBadFd,
  rnRc, rnOldGone, rnNewExists, rnNewSize, rnBadFd,
  swapExit, n1, c1: b1[0], n2, c2: b2[0],
  shareExit, n3, s0: b3[0], s1: b3[1],
  dupDstRc, negSrcRc, negDstRc, tooManyRc, missBinRc,
}));
`;
        await writeFile(entry, src);
        const res = await compile(entry, {
          outDir: dir,
          outPath: outExe,
          tier: "static-only",
          sanitize: true,
        });
        expect(
          res.ok,
          res.ok ? "" : res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
        ).toBe(true);
        const run = await execFileAsync(outExe, []);
        expect(run.stderr).toBe("");
        const data = JSON.parse(run.stdout.trim());
        const E = osConstants.errno;

        expect(data.sfRc).toBe(0);
        expect(data.sfValid).toBe(1);
        expect(data.sfBadFd).toBe(-E.EBADF);
        expect(data.sfShort).toBe(-E.EINVAL);
        expect(data.stFileRc).toBe(0);
        expect(data.fileIsReg).toBe(1);
        expect(data.fileSize).toBe(6);
        expect(data.fileUidOk).toBe(1);
        expect(data.stLinkRc).toBe(0);
        expect(data.linkIsSym).toBe(1);
        expect(data.stMiss).toBe(-E.ENOENT);
        expect(data.stShort).toBe(-E.EINVAL);
        expect(data.cmRc).toBe(0);
        expect(data.cmCheckRc).toBe(0);
        expect(data.cmMode).toBe(0o640);
        expect(data.cmNeg).toBe(-E.EINVAL);
        expect(data.cmBadFd).toBe(-E.EBADF);
        expect(data.rnRc).toBe(0);
        expect(data.rnOldGone).toBe(-E.ENOENT);
        expect(data.rnNewExists).toBe(0);
        expect(data.rnNewSize).toBe(6);
        expect(data.rnBadFd).toBe(-E.EBADF);
        // Swapped: child wrote 'A' to w1 (now pointing to r2) and 'B' to w2 (now pointing to r1)!
        expect(data.swapExit).toBe(0);
        expect(data.n1).toBe(1);
        expect(data.c1).toBe(66);
        expect(data.n2).toBe(1);
        expect(data.c2).toBe(65);
        expect(data.shareExit).toBe(0);
        expect(data.n3).toBe(2);
        expect(data.s0).toBe(88);
        expect(data.s1).toBe(89);
        expect(data.dupDstRc).toBe(-E.EINVAL);
        expect(data.negSrcRc).toBe(-E.EBADF);
        expect(data.negDstRc).toBe(-E.EINVAL);
        expect(data.tooManyRc).toBe(-E.EINVAL);
        expect(data.missBinRc).toBe(-E.ENOENT);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );

  test.skipIf(process.platform === "win32")(
    "supports fd-backed posixSignalLatchOpen/Fd/Drain/Close and descriptorWatchOpenWrite",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "scriptc-watch-primitives-"));
      try {
        await linkWorkspacePackages(dir);
        const entry = join(dir, "main.ts");
        const outExe = join(dir, "main");
        const src = `
import {
  descriptorWatchArm,
  descriptorWatchClose,
  descriptorWatchDisarm,
  descriptorWatchOpenWrite,
  posixClose,
  posixIsOk,
  posixPipeCloexecRaw,
  posixPollFd,
  posixSignalLatchClose,
  posixSignalLatchDrain,
  posixSignalLatchFd,
  posixSignalLatchOpen,
  posixVerifyFd,
} from "@scriptc/experimental";

const h1 = posixSignalLatchOpen();
const busyRc = posixSignalLatchOpen();
const fd1 = posixSignalLatchFd(h1);
const badFdRc = posixSignalLatchFd(h1 + 99);
const emptyDrain = posixSignalLatchDrain(h1);
process.kill(process.pid, "SIGTERM");
const vfd1 = posixVerifyFd(fd1);
const pollRc = posixIsOk(vfd1) ? posixPollFd(vfd1, 1, 1000) : vfd1;
const drained = posixSignalLatchDrain(h1);
const drainedAgain = posixSignalLatchDrain(h1);
const closeRc = posixSignalLatchClose(h1);
const doubleCloseRc = posixSignalLatchClose(h1);
const h2 = posixSignalLatchOpen();
const close2Rc = posixSignalLatchClose(h2);

// Writable pipe readiness via descriptorWatchOpenWrite.
// scr_posix_pipe_cloexec_raw_u64 packs (rfd << 32) | wfd.
const packed = posixPipeCloexecRaw();
const rfd = posixVerifyFd(Number(packed >> 32n) | 0);
const wfd = posixVerifyFd(Number(packed & 0xffffffffn) | 0);
let writeFired = 0;
let watch = 0;
watch = descriptorWatchOpenWrite(() => {
  writeFired = (writeFired + 1) | 0;
  descriptorWatchDisarm(watch);
  descriptorWatchClose(watch);
  if (posixIsOk(rfd)) posixClose(rfd);
  if (posixIsOk(wfd)) posixClose(wfd);
  console.log(JSON.stringify({
    h1, busyRc, fd1, badFdRc, emptyDrain, pollRc, drained, drainedAgain,
    closeRc, doubleCloseRc, h2, close2Rc, writeFired, watch,
  }));
});
const armed = posixIsOk(wfd) ? descriptorWatchArm(watch, wfd) : false;
if (!armed) {
  descriptorWatchClose(watch);
  if (posixIsOk(rfd)) posixClose(rfd);
  if (posixIsOk(wfd)) posixClose(wfd);
  console.log(JSON.stringify({ error: "arm failed", watch }));
}
`;
        await writeFile(entry, src);
        const res = await compile(entry, {
          outDir: dir,
          outPath: outExe,
          tier: "static-only",
          sanitize: true,
        });
        expect(
          res.ok,
          res.ok ? "" : res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
        ).toBe(true);
        const run = await execFileAsync(outExe, []);
        expect(run.stderr).toBe("");
        const data = JSON.parse(run.stdout.trim());
        const E = osConstants.errno;

        expect(data.h1).toBeGreaterThan(0);
        expect(data.busyRc).toBe(-E.EBUSY);
        expect(data.fd1).toBeGreaterThanOrEqual(0);
        expect(data.badFdRc).toBe(-E.EBADF);
        expect(data.emptyDrain).toBe(0);
        expect(data.pollRc).toBeGreaterThan(0);
        expect(data.drained).toBe(4);
        expect(data.drainedAgain).toBe(0);
        expect(data.closeRc).toBe(0);
        expect(data.doubleCloseRc).toBe(-E.EBADF);
        expect(data.h2).toBeGreaterThan(data.h1);
        expect(data.close2Rc).toBe(0);
        expect(data.watch).toBeGreaterThan(0);
        expect(data.writeFired).toBe(1);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );

  test.skipIf(process.platform === "win32")(
    "pinned fd primitives posixFchmodRaw, posixLinkatRaw, and posixReaddirFdRaw work natively under sanitizer",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "scriptc-posix-at-"));
      try {
        await linkWorkspacePackages(dir);
        await writeFile(join(dir, "src.txt"), "payload");
        await mkdir(join(dir, "sub"));
        await symlink(join(dir, "src.txt"), join(dir, "sym.txt"));
        const entry = join(dir, "main.ts");
        const outExe = join(dir, "main");
        const src = `
import {
  POSIX_O_CLOEXEC,
  POSIX_O_DIRECTORY,
  POSIX_O_NOFOLLOW,
  POSIX_O_RDONLY,
  posixAbsPath,
  posixClose,
  posixFchmodRaw,
  posixFstatatRaw,
  posixIsOk,
  posixLinkatRaw,
  posixOpenFile,
  posixOpenatRaw,
  posixReaddirFdRaw,
  posixVerifyFd,
} from "@scriptc/experimental";

const dirAbs = posixAbsPath(${JSON.stringify(dir)});
if (dirAbs === undefined) throw new Error("bad dir");
const dfd = posixOpenFile(
  dirAbs,
  POSIX_O_RDONLY | POSIX_O_DIRECTORY | POSIX_O_NOFOLLOW | POSIX_O_CLOEXEC,
  0,
);
if (!posixIsOk(dfd)) throw new Error("open dir failed: " + dfd);

const rawFileFd = posixOpenatRaw(
  dfd,
  "src.txt",
  POSIX_O_RDONLY | POSIX_O_NOFOLLOW | POSIX_O_CLOEXEC,
  0,
);
if (rawFileFd < 0) throw new Error("openat src.txt failed: " + rawFileFd);
const fcOk = posixFchmodRaw(rawFileFd, 0o440);
const fcBadMode = posixFchmodRaw(rawFileFd, -1);
const fcBadFd = posixFchmodRaw(-1, 0o444);
const rdNotDir = posixReaddirFdRaw(rawFileFd, new Uint8Array(0));
const vFile = posixVerifyFd(rawFileFd);
if (posixIsOk(vFile)) posixClose(vFile);

const st3 = new Float64Array(3);
const stRc = posixFstatatRaw(dfd, "src.txt", st3);
const modeAfterFchmod = st3[0]! & 0o777;

const lnOk = posixLinkatRaw(dfd, "src.txt", dfd, "hard.txt", 0);
const lnExist = posixLinkatRaw(dfd, "src.txt", dfd, "hard.txt", 0);
const lnBadFlags = posixLinkatRaw(dfd, "src.txt", dfd, "hard2.txt", 1);
const lnBadFd = posixLinkatRaw(-1, "src.txt", dfd, "hard3.txt", 0);
const lnBadPath = posixLinkatRaw(dfd, "", dfd, "hard4.txt", 0);

const probeLen = posixReaddirFdRaw(dfd, new Uint8Array(0));
const shortRc = probeLen > 1 ? posixReaddirFdRaw(dfd, new Uint8Array(probeLen - 1)) : -999;
const buf = new Uint8Array(probeLen > 0 ? probeLen : 1);
const readLen = posixReaddirFdRaw(dfd, buf);
const rdBadFd = posixReaddirFdRaw(-1, new Uint8Array(0));

const entries: Array<{ name: string; kind: number }> = [];
const dec = new TextDecoder();
let off = 0;
while (off < readLen) {
  const kind = buf[off]!;
  let nul = off + 1;
  while (nul < readLen && buf[nul] !== 0) nul++;
  entries.push({ name: dec.decode(buf.subarray(off + 1, nul)), kind });
  off = nul + 1;
}
entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

posixClose(dfd);

console.log(JSON.stringify({
  fcOk,
  fcBadMode,
  fcBadFd,
  stRc,
  modeAfterFchmod,
  lnOk,
  lnExist,
  lnBadFlags,
  lnBadFd,
  lnBadPath,
  rdNotDir,
  probeLen,
  shortRc,
  readLen,
  rdBadFd,
  entries,
}));
`;
        await writeFile(entry, src);
        const res = await compile(entry, {
          outDir: dir,
          outPath: outExe,
          tier: "static-only",
          sanitize: true,
        });
        expect(
          res.ok,
          res.ok ? "" : res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
        ).toBe(true);
        const run = await execFileAsync(outExe, []);
        expect(run.stderr).toBe("");
        const data = JSON.parse(run.stdout.trim());
        const E = osConstants.errno;

        expect(data.fcOk).toBe(0);
        expect(data.fcBadMode).toBe(-E.EINVAL);
        expect(data.fcBadFd).toBe(-E.EBADF);
        expect(data.stRc).toBe(0);
        expect(data.modeAfterFchmod).toBe(0o440);
        expect(data.lnOk).toBe(0);
        expect(data.lnExist).toBe(-E.EEXIST);
        expect(data.lnBadFlags).toBe(-E.EINVAL);
        expect(data.lnBadFd).toBe(-E.EBADF);
        expect(data.lnBadPath).toBe(-E.EINVAL);
        expect(data.rdNotDir).toBe(-E.ENOTDIR);
        expect(data.probeLen).toBeGreaterThan(0);
        expect(data.shortRc).toBe(-E.ERANGE);
        expect(data.readLen).toBe(data.probeLen);
        expect(data.rdBadFd).toBe(-E.EBADF);
        const byName = new Map<string, number>(
          (data.entries as Array<{ name: string; kind: number }>).map((e) => [e.name, e.kind]),
        );
        expect(byName.has(".")).toBe(false);
        expect(byName.has("..")).toBe(false);
        expect([0, 1]).toContain(byName.get("src.txt"));
        expect([0, 1]).toContain(byName.get("hard.txt"));
        expect([0, 2]).toContain(byName.get("sub"));
        expect([0, 3]).toContain(byName.get("sym.txt"));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
