// @scriptc/experimental — the Node.js implementation.
//
// scriptc builds lower these exports to compiler intrinsics. Under Node.js
// a LifetimeRegion is an ordinary object: run() calls its callback and
// release() does nothing, since the garbage collector reclaims what the
// program no longer references. An InternTable is a Map per name and
// thread: Node.js threads share no objects, so every thread has its own
// tables, and stored values are published (deep-frozen) as in scriptc.
// ThreadSlots is a WeakMap per name and thread: module state is per thread
// under Node.js, so each thread sees only the values it set. InlineArray and
// SingleOwner are types (`import type`), with no value here: under Node.js
// the field holds the array its constructor stored, and a single-owner class
// is an ordinary class. The parallel loops are the loops the scriptc build
// compiles: every chunk runs on the calling thread, in chunk order, so a
// program prints the same either way.

import { publish } from "@scriptc/threads";

export function comptimeHoleU32(tagLo, tagHi) {
  return (((tagHi & 0xffff) << 16) | (tagLo & 0xffff)) >>> 0;
}

export function popcnt32(x) {
  let v = x | 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) | 0;
}

export function ctz32(x) {
  const v = x | 0;
  return v === 0 ? 32 : (31 - Math.clz32(v & -v)) | 0;
}

export function popcnt64(x) {
  const u = BigInt.asUintN(64, x);
  const lo = Number(u & 0xffffffffn) | 0;
  const hi = Number(u >> 32n) | 0;
  return (popcnt32(lo) + popcnt32(hi)) | 0;
}

export function ctz64(x) {
  const u = BigInt.asUintN(64, x);
  if (u === 0n) return 64;
  const lo = Number(u & 0xffffffffn) | 0;
  if (lo !== 0) return ctz32(lo);
  return (32 + ctz32(Number(u >> 32n) | 0)) | 0;
}

export function probeEnabled(_provider, _name) {
  return 0;
}

export function probeFire(_provider, _name, ..._args) {}

function noDescriptorWatch() {
  throw new Error(
    "descriptorWatch needs a scriptc build: this runtime has no descriptor registration",
  );
}

export function descriptorWatchOpen(_ready) {
  return noDescriptorWatch();
}

export function descriptorWatchOpenWrite(_ready) {
  return noDescriptorWatch();
}

export function descriptorWatchArm(_watch, _fd) {
  return noDescriptorWatch();
}

export function descriptorWatchDisarm(_watch) {
  return noDescriptorWatch();
}

export function descriptorWatchClose(_watch) {
  return noDescriptorWatch();
}

export const FLOCK_SH = 1;
export const FLOCK_EX = 2;
export const FLOCK_NB = 4;
export const FLOCK_UN = 8;
export const FLOCK_OK = 0;
export const FLOCK_WOULDBLOCK = 1;

export { copyFdRange } from "./copy-fd-range.js";

export { preadSync } from "./pread-sync.js";

export function flockSync(_fd, _op) {
  throw new Error("flockSync needs a scriptc build: this runtime has no built-in flock(2)");
}

export function pointerSize() {
  return 8;
}

export function wasmMemorySize() {
  return 0;
}

export function wasmMemoryGrow(_deltaPages) {
  return -1;
}

export function wasmLinearMemoryView() {
  return new Uint8Array(0);
}

export function externalBytesView(_ptr, _byteLength) {
  throw new Error("externalBytesView needs a scriptc build: raw memory addresses are unavailable");
}

export function updateExternalBytesView(_view, _ptr, _byteLength) {
  throw new Error(
    "updateExternalBytesView needs a scriptc build: raw memory addresses are unavailable",
  );
}

export const POSIX_O_RDONLY = 0;
export const POSIX_O_WRONLY = 1;
export const POSIX_O_RDWR = 2;
export const POSIX_O_ACCMODE = 3;
export const POSIX_O_CREAT = 4;
export const POSIX_O_EXCL = 8;
export const POSIX_O_TRUNC = 16;
export const POSIX_O_APPEND = 32;
export const POSIX_O_CLOEXEC = 64;
export const POSIX_O_NONBLOCK = 128;
export const POSIX_O_NOFOLLOW = 256;
export const POSIX_O_DIRECTORY = 512;
export const POSIX_AT_REMOVEDIR = 1;

export const POSIX_SHUT_RD = 0;
export const POSIX_SHUT_WR = 1;
export const POSIX_SHUT_RDWR = 2;

export const POSIX_POLLIN = 1;
export const POSIX_POLLOUT = 2;
export const POSIX_POLLERR = 4;
export const POSIX_POLLHUP = 8;
export const POSIX_POLLNVAL = 16;

export const POSIX_SIG_LATCH_HUP = 1;
export const POSIX_MFD_CLOEXEC = 1;
export const POSIX_MFD_ALLOW_SEALING = 2;
export const POSIX_F_SEAL_SEAL = 1;
export const POSIX_F_SEAL_SHRINK = 2;
export const POSIX_F_SEAL_GROW = 4;
export const POSIX_F_SEAL_WRITE = 8;
export const POSIX_RLIMIT_CORE = 4;
export const POSIX_RLIMIT_NOFILE = 7;
export const POSIX_RLIMIT_MEMLOCK = 8;
export const POSIX_SIG_LATCH_INT = 2;
export const POSIX_SIG_LATCH_TERM = 4;

export const POSIX_STDIO_INHERIT = 0;
export const POSIX_STDIO_NULL = 1;
export const POSIX_STDIO_PIPE = 2;

export const POSIX_SIGHUP = 1;
export const POSIX_SIGINT = 2;
export const POSIX_SIGQUIT = 3;
export const POSIX_SIGKILL = 9;
export const POSIX_SIGPIPE = 13;
export const POSIX_SIGALRM = 14;
export const POSIX_SIGTERM = 15;
export const POSIX_SIGUSR1 =
  typeof process !== "undefined" && process.platform === "darwin" ? 30 : 10;

export const POSIX_STDIN_FD = 0;
export const POSIX_STDOUT_FD = 1;
export const POSIX_STDERR_FD = 2;

export function posixIsOk(result) {
  return result >= 0;
}
export function posixIsErr(result) {
  return result < 0;
}
export function posixAbsPath(path) {
  if (
    typeof path !== "string" ||
    path.length === 0 ||
    path.charCodeAt(0) !== 47 ||
    path.includes("\0")
  ) {
    return undefined;
  }
  return path;
}

function noPosixIntrinsic(name) {
  throw new Error(`${name} needs a scriptc build: raw POSIX syscalls are unavailable`);
}

export function posixVerifyFd(_rawFd) {
  return noPosixIntrinsic("posixVerifyFd");
}
export function posixVerifyUnixSocketFd(_rawFd) {
  return noPosixIntrinsic("posixVerifyUnixSocketFd");
}
export function posixVerifyUnixListenerFd(_rawFd) {
  return noPosixIntrinsic("posixVerifyUnixListenerFd");
}
export function posixVerifyUnixDgramFd(_rawFd) {
  return noPosixIntrinsic("posixVerifyUnixDgramFd");
}
export function posixVerifySharedMemFd(_rawFd) {
  return noPosixIntrinsic("posixVerifySharedMemFd");
}
export function posixVerifyLockFd(_rawFd) {
  return noPosixIntrinsic("posixVerifyLockFd");
}
export function posixVerifyTcpListenerFd(_rawFd) {
  return noPosixIntrinsic("posixVerifyTcpListenerFd");
}
export function posixAdoptChildPid(_rawPid) {
  return noPosixIntrinsic("posixAdoptChildPid");
}

export function posixClose(_fd) {
  return noPosixIntrinsic("posixClose");
}
export function posixDup(_fd) {
  return noPosixIntrinsic("posixDup");
}
export function posixDup2(_oldFd, _targetFd) {
  return noPosixIntrinsic("posixDup2");
}
export function posixSetCloexec(_fd, _cloexec) {
  return noPosixIntrinsic("posixSetCloexec");
}
export function posixGetCloexec(_fd) {
  return noPosixIntrinsic("posixGetCloexec");
}
export function posixSetNonblock(_fd, _nonblock) {
  return noPosixIntrinsic("posixSetNonblock");
}
export function posixRead(_fd, _dst, _offset, _length) {
  return noPosixIntrinsic("posixRead");
}
export function posixWrite(_fd, _src, _offset, _length) {
  return noPosixIntrinsic("posixWrite");
}
export function posixPipeCloexec(_outFds2) {
  return noPosixIntrinsic("posixPipeCloexec");
}
export function posixOpenFile(_path, _flags, _mode) {
  return noPosixIntrinsic("posixOpenFile");
}
export function posixUnlink(_path) {
  return noPosixIntrinsic("posixUnlink");
}
export function posixChmod(_path, _mode) {
  return noPosixIntrinsic("posixChmod");
}
export function posixFtruncate(_fd, _length) {
  return noPosixIntrinsic("posixFtruncate");
}
export function posixGeteuid() {
  return noPosixIntrinsic("posixGeteuid");
}
export function posixGetegid() {
  return noPosixIntrinsic("posixGetegid");
}
export function posixGetpid() {
  return noPosixIntrinsic("posixGetpid");
}
export function posixSocketpairUnix(_outFds2) {
  return noPosixIntrinsic("posixSocketpairUnix");
}
export function posixSocketpairUnixDgram(_outFds2) {
  return noPosixIntrinsic("posixSocketpairUnixDgram");
}
export function posixSendtoUnixDgram(_target, _payload, _offset, _length) {
  return noPosixIntrinsic("posixSendtoUnixDgram");
}
export function posixBindTcpListener(_host, _port, _backlog) {
  return noPosixIntrinsic("posixBindTcpListener");
}
export function posixGetsocknameTcp(_fd, _outAddrBuf, _outPort1) {
  return noPosixIntrinsic("posixGetsocknameTcp");
}
export function posixGetsocknameUnix(_fd, _outPath) {
  return noPosixIntrinsic("posixGetsocknameUnix");
}
export function posixEventfdCreate() {
  return noPosixIntrinsic("posixEventfdCreate");
}
export function posixPidfdOpen(_pid) {
  return noPosixIntrinsic("posixPidfdOpen");
}
export function posixBindUnixListener(_path, _modeOctal, _backlog) {
  return noPosixIntrinsic("posixBindUnixListener");
}
export function posixConnectUnix(_path, _nonblock) {
  return noPosixIntrinsic("posixConnectUnix");
}
export function posixAcceptUnix(_listener, _outPeerUidPid2) {
  return noPosixIntrinsic("posixAcceptUnix");
}
export function posixPeerCredUnix(_fd, _outUidPid2) {
  return noPosixIntrinsic("posixPeerCredUnix");
}
export function posixSendmsgUnix(_fd, _buf, _offset, _length, _ancFds, _ancCount) {
  return noPosixIntrinsic("posixSendmsgUnix");
}
export function posixRecvmsgUnix(
  _fd,
  _dst,
  _offset,
  _maxLen,
  _outAncFds,
  _maxAncFds,
  _outAncCount1,
) {
  return noPosixIntrinsic("posixRecvmsgUnix");
}
export function posixPeekUnix(_fd) {
  return noPosixIntrinsic("posixPeekUnix");
}
export function posixShutdownUnix(_fd, _how) {
  return noPosixIntrinsic("posixShutdownUnix");
}
export function posixPollFd(_fd, _eventsMask, _timeoutMs) {
  return noPosixIntrinsic("posixPollFd");
}
export function posixPollFds(_fds, _events, _outRevents, _count, _timeoutMs) {
  return noPosixIntrinsic("posixPollFds");
}
export function posixShmCreateAnon(_byteLength) {
  return noPosixIntrinsic("posixShmCreateAnon");
}
export function posixMmapShared(_fd, _byteLength) {
  return noPosixIntrinsic("posixMmapShared");
}
export function posixMunmapShared(_view) {
  return noPosixIntrinsic("posixMunmapShared");
}
export function posixSpawnInheriting(
  _program,
  _argvNul,
  _argvCount,
  _envNul,
  _envCount,
  _inheritFds,
  _inheritCount,
  _stdioMode,
  _outPidInOutErr4,
) {
  return noPosixIntrinsic("posixSpawnInheriting");
}
export function posixWaitpidNonblock(_pid, _outStatus2) {
  return noPosixIntrinsic("posixWaitpidNonblock");
}
export function posixWaitPidExit(_pid, _timeoutMs, _outStatus2) {
  return noPosixIntrinsic("posixWaitPidExit");
}
export function posixWaitPidRusage(_pid, _timeoutMs, _outStatus2, _outRusage5) {
  return noPosixIntrinsic("posixWaitPidRusage");
}
export function posixHostAvailableMemoryBytes() {
  return noPosixIntrinsic("posixHostAvailableMemoryBytes");
}
export function posixProcTreeRssBytes(_rootPid) {
  return noPosixIntrinsic("posixProcTreeRssBytes");
}
export function posixProcessTableRaw(_dst) {
  return noPosixIntrinsic("posixProcessTableRaw");
}
export function posixProcTreeCpuNs(_rootPid) {
  return noPosixIntrinsic("posixProcTreeCpuNs");
}
export function posixActionTreeSnapshot(_rootPid, _outMetaI32, _outCpuNsF64, _outCommU8) {
  return noPosixIntrinsic("posixActionTreeSnapshot");
}
export function posixProcTreeMetrics(_rootPid, _out3F64) {
  return noPosixIntrinsic("posixProcTreeMetrics");
}
export function posixWaitFdOrPidExit(_fd, _pid, _timeoutMs) {
  return noPosixIntrinsic("posixWaitFdOrPidExit");
}
export function posixSignalLatchInstall() {
  return noPosixIntrinsic("posixSignalLatchInstall");
}
export function posixSignalLatchPoll(_clear) {
  return noPosixIntrinsic("posixSignalLatchPoll");
}
export function posixSignalLatchOpen() {
  return noPosixIntrinsic("posixSignalLatchOpen");
}
export function posixSignalLatchFd(_handle) {
  return noPosixIntrinsic("posixSignalLatchFd");
}
export function posixSignalLatchDrain(_handle) {
  return noPosixIntrinsic("posixSignalLatchDrain");
}
export function posixSignalLatchClose(_handle) {
  return noPosixIntrinsic("posixSignalLatchClose");
}
export function posixKill(_pid, _sig) {
  return noPosixIntrinsic("posixKill");
}
export function posixExecReplace(_program, _argvNul, _argvCount, _inheritFds, _inheritCount) {
  return noPosixIntrinsic("posixExecReplace");
}
export function posixArgvRaw(_dst, _outArgc1) {
  return noPosixIntrinsic("posixArgvRaw");
}
export function posixGetenv(_name, _dst) {
  return noPosixIntrinsic("posixGetenv");
}
export function posixFcntlGetfl(_fd) {
  return noPosixIntrinsic("posixFcntlGetfl");
}
export function posixMemfdCreate(_name, _flags) {
  return noPosixIntrinsic("posixMemfdCreate");
}
export function posixFcntlAddSeals(_fd, _seals) {
  return noPosixIntrinsic("posixFcntlAddSeals");
}
export function posixFcntlGetSeals(_fd) {
  return noPosixIntrinsic("posixFcntlGetSeals");
}
export function posixSetDumpable(_dumpable) {
  return noPosixIntrinsic("posixSetDumpable");
}
export function posixSetrlimit(_resource, _cur, _max) {
  return noPosixIntrinsic("posixSetrlimit");
}
export function posixGetrlimit(_resource, _out2) {
  return noPosixIntrinsic("posixGetrlimit");
}
export function posixMlockRaw(_buf) {
  return noPosixIntrinsic("posixMlockRaw");
}
export function posixMunlockRaw(_buf) {
  return noPosixIntrinsic("posixMunlockRaw");
}
export function posixMadviseDontDumpRaw(_buf) {
  return noPosixIntrinsic("posixMadviseDontDumpRaw");
}
export function posixExplicitBzero(_buf, _offset, _length) {
  return noPosixIntrinsic("posixExplicitBzero");
}
export function posixGetentropyRaw(_dst, _offset, _length) {
  return noPosixIntrinsic("posixGetentropyRaw");
}
export function posixMonotonicNs() {
  return noPosixIntrinsic("posixMonotonicNs");
}
export function pwriteSync(_fd, _src, _offset, _length, _position) {
  return noPosixIntrinsic("pwriteSync");
}
export function posixFsyncRaw(_fd, _fullSync) {
  return noPosixIntrinsic("posixFsyncRaw");
}
export function posixRenameNoReplaceRaw(_oldPath, _newPath) {
  return noPosixIntrinsic("posixRenameNoReplaceRaw");
}
export function posixCloneFileRaw(_srcPath, _dstPath) {
  return noPosixIntrinsic("posixCloneFileRaw");
}
export function posixOpenatRaw(_dirFd, _relPath, _flags, _mode) {
  return noPosixIntrinsic("posixOpenatRaw");
}
export function posixUnlinkatRaw(_dirFd, _relPath, _flags) {
  return noPosixIntrinsic("posixUnlinkatRaw");
}
export function posixMkdiratRaw(_dirFd, _relPath, _mode) {
  return noPosixIntrinsic("posixMkdiratRaw");
}
export function posixRenameRaw(_oldPath, _newPath) {
  return noPosixIntrinsic("posixRenameRaw");
}
export function posixFstatIsFifoRaw(_fd) {
  return noPosixIntrinsic("posixFstatIsFifoRaw");
}
export function posixLstatModeUidRaw(_path, _outModeUid2) {
  return noPosixIntrinsic("posixLstatModeUidRaw");
}
export function posixPipeCloexecRaw() {
  return noPosixIntrinsic("posixPipeCloexecRaw");
}
export function posixWritev2Raw(_fd, _a, _aOff, _aLen, _b, _bOff, _bLen) {
  return noPosixIntrinsic("posixWritev2Raw");
}
export function posixSetsockoptTimevalMsRaw(_fd, _kind, _timeoutMs) {
  return noPosixIntrinsic("posixSetsockoptTimevalMsRaw");
}
export function posixStatfsRaw(_fd, _out4F64) {
  return noPosixIntrinsic("posixStatfsRaw");
}
export function posixFstatatRaw(_dirFd, _relPath, _out3F64) {
  return noPosixIntrinsic("posixFstatatRaw");
}
export function posixFchmodatRaw(_dirFd, _relPath, _mode) {
  return noPosixIntrinsic("posixFchmodatRaw");
}
export function posixFchmodRaw(_fd, _mode) {
  return noPosixIntrinsic("posixFchmodRaw");
}
export function posixLinkatRaw(_oldDirFd, _oldRel, _newDirFd, _newRel, _flags) {
  return noPosixIntrinsic("posixLinkatRaw");
}
export function posixReaddirFdRaw(_dirFd, _dst) {
  return noPosixIntrinsic("posixReaddirFdRaw");
}
export function posixRenameatRaw(_oldDirFd, _oldRel, _newDirFd, _newRel) {
  return noPosixIntrinsic("posixRenameatRaw");
}
export function posixSpawnDup2Raw(
  _program,
  _argvNul,
  _argvCount,
  _envNul,
  _envCount,
  _dupPairs,
  _pairCount,
) {
  return noPosixIntrinsic("posixSpawnDup2Raw");
}
export function posixOpenptRaw() {
  return noPosixIntrinsic("posixOpenptRaw");
}

export class LifetimeRegion {
  /** Calls `fn` and returns its result. */
  run(fn) {
    return fn();
  }

  /** Does nothing under Node.js. */
  release() {}
}

/** This thread's tables, by name. */
const tables = new Map();

/** The Map key of a table key: strings and numbers as they are, arrays as a
 * string that encodes each element (numbers by SameValueZero, strings by
 * content, holes and undefined elements alike). Arrays of more than 65536
 * elements are refused, as in scriptc builds. */
function keyOf(key) {
  if (!Array.isArray(key)) return key;
  if (key.length > 65536)
    throw new TypeError("InternTable array keys can have at most 65536 elements");
  let text = "";
  for (let i = 0; i < key.length; i++) {
    const element = key[i];
    if (typeof element === "number") text += `n${Object.is(element, -0) ? 0 : element};`;
    else if (typeof element === "string") text += `s${element.length}:${element}`;
    else text += "u;";
  }
  return text;
}

export class InternTable {
  #entries;

  /** Opens the table called `name`. */
  constructor(name) {
    if (typeof name !== "string") throw new TypeError("The table name must be a string");
    let entries = tables.get(name);
    if (entries === undefined) tables.set(name, (entries = new Map()));
    this.#entries = entries;
  }

  /** The number of entries. */
  get size() {
    return this.#entries.size;
  }

  /** The value stored under `key`, or undefined. */
  get(key) {
    return this.#entries.get(keyOf(key));
  }

  /** Whether `key` has a value. */
  has(key) {
    return this.#entries.has(keyOf(key));
  }

  /** The value stored under `key`; when there is none, publishes `value`,
   * stores it and returns it. */
  getOrInsert(key, value) {
    const entries = this.#entries;
    const k = keyOf(key);
    if (entries.has(k)) return entries.get(k);
    publish(value);
    entries.set(k, value);
    return value;
  }

  /** The value stored under `key`; when there is none, publishes
   * `callback(key)` and stores it, unless the callback stored a value under
   * `key` itself. Returns the stored value. */
  getOrInsertComputed(key, callback) {
    const entries = this.#entries;
    const k = keyOf(key);
    if (entries.has(k)) return entries.get(k);
    const value = publish(callback(key));
    if (entries.has(k)) return entries.get(k);
    entries.set(k, value);
    return value;
  }
}

/** This thread's slot families, by name. */
const families = new Map();

/** The chunk count check of the parallel functions: `count` must be a
 * non-negative integer, as a typed array's length always is. */
function checkedCount(count) {
  if (!Number.isInteger(count) || count < 0)
    throw new RangeError("count must be a non-negative integer");
  return count;
}

/** One chunk's indices per call: the option when given, else about 256
 * chunks over `count` indices. */
function grainOf(count, options) {
  const grain = options?.grain ?? Math.max(1, Math.ceil(count / 256));
  if (!Number.isInteger(grain) || grain < 1)
    throw new RangeError("grain must be a positive integer");
  return grain;
}

/** Fills `target` chunk by chunk, in order, on the calling thread: the
 * meaning of every scriptc build of the call. */
export function parallelInto(target, body, options) {
  const stride = options?.stride ?? 1;
  if (!Number.isInteger(stride) || stride < 1 || target.length % stride !== 0)
    throw new RangeError("stride must be a positive integer that divides the target's length");
  const count = target.length / stride;
  const grain = grainOf(count, options);
  for (let start = 0; start < count; start += grain) {
    const end = Math.min(start + grain, count);
    body(target.subarray(start * stride, end * stride), start, end);
  }
}

/** Folds one value per chunk of [0, count) from left to right, in chunk
 * order, on the calling thread. */
export function parallelReduce(count, initial, part, combine, options) {
  checkedCount(count);
  const grain = grainOf(count, options);
  let result = initial;
  for (let start = 0; start < count; start += grain) {
    result = combine(result, part(start, Math.min(start + grain, count)));
  }
  return result;
}

/** Calls `body` once per chunk of [0, count), in order, on the calling
 * thread. */
export function parallelFor(count, body, options) {
  checkedCount(count);
  const grain = grainOf(count, options);
  for (let start = 0; start < count; start += grain) body(start, Math.min(start + grain, count));
}

export class ThreadSlots {
  #values;

  /** Opens the family called `name`. */
  constructor(name) {
    if (typeof name !== "string") throw new TypeError("The slots name must be a string");
    let values = families.get(name);
    if (values === undefined) families.set(name, (values = new WeakMap()));
    this.#values = values;
  }

  /** This thread's value for `key`, or undefined. */
  get(key) {
    return this.#values.get(key);
  }

  /** Whether this thread has a value for `key`. */
  has(key) {
    return this.#values.has(key);
  }

  /** Sets this thread's value for `key`. Returns the slots. */
  set(key, value) {
    this.#values.set(key, value);
    return this;
  }

  /** Removes this thread's value for `key`. Returns whether there was one. */
  delete(key) {
    return this.#values.delete(key);
  }
}

/** Node.js host-operation handlers, by name. */
const hostOperationHandlers = new Map();

export function setHostOperationHandler(name, handler) {
  if (handler === null) {
    hostOperationHandlers.delete(name);
    return;
  }
  if (typeof handler !== "function") {
    throw new TypeError("A host operation handler must be a function or null");
  }
  hostOperationHandlers.set(name, handler);
}

export function hostOperation(name, payload) {
  const handler = hostOperationHandlers.get(name);
  if (handler === undefined) {
    return Promise.reject(new Error(`No host operation handler registered for '${name}'`));
  }
  try {
    return Promise.resolve(handler(payload === undefined ? new Uint8Array(0) : payload));
  } catch (error) {
    return Promise.reject(error);
  }
}

export function rawEnvGet(name) {
  return process.env[name];
}

export function rawEnvSet(name, value) {
  process.env[name] = value;
}

export function rawEnvUnset(name) {
  delete process.env[name];
}

export function rawEnvPairs() {
  const out = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) out.push(k, v);
  }
  return out;
}

export function rawJsonParse(text) {
  return JSON.parse(text);
}

export function rawJsonStringify(value, replacer, space) {
  return JSON.stringify(value, replacer, space);
}
