import type { CheckFree, Int32, NoThrow, UInt64 } from "@scriptc/types";

/** An allocation context for ProgramLifetime instances (@scriptc/types).
 * In scriptc builds, instances created while `run` executes belong to the
 * region and are freed together once the region is released and nothing
 * outside it refers to them. Under Node.js, `run` calls its callback and
 * `release` does nothing. */
export declare class LifetimeRegion {
  constructor();
  /** Calls `fn` with this region as the current region and returns its
   * result. ProgramLifetime instances created during the call, outside
   * nested `run` calls of other regions, belong to this region, and so do
   * those that async functions called during it create after an `await`. */
  run<T>(fn: () => T): T;
  /** Requests that the region be freed. Its instances are freed once
   * nothing outside the region refers to any of them and the async work
   * started inside it has finished; until then the region stays allocated.
   * Later `run` calls allocate outside the region. Never observable except
   * through memory use. */
  release(): void;
}

/** A named, append-only table of published values (@scriptc/threads).
 * Every construction with one name opens the same table: in scriptc builds
 * all threads of the process share it, and under Node.js each thread has
 * its own. A key's value never changes once stored, and storing a value
 * publishes it, so stored values and everything they reach are immutable.
 * scriptc requires the name to be a string literal and every construction
 * of one name to use the same type arguments. */
export declare class InternTable<
  K extends string | number | readonly number[] | readonly string[],
  V,
> {
  /** Opens the table called `name`. */
  constructor(name: string);
  /** The number of entries. */
  readonly size: number;
  /** The value stored under `key`, or undefined. String and number keys
   * compare like Map keys: strings by content, numbers by SameValueZero.
   * Array keys compare by their elements in the same way; a hole and an
   * undefined element are equal. Every method throws a TypeError for an
   * array key of more than 65536 elements. */
  get(key: K): V | undefined;
  /** Whether `key` has a value. */
  has(key: K): boolean;
  /** Returns the value stored under `key`. When there is none, publishes
   * `value`, stores it and returns it. Throws publish's TypeError, storing
   * nothing, when `value` cannot be published. */
  getOrInsert(key: K, value: V): V;
  /** Returns the value stored under `key`. When there is none, calls
   * `callback(key)`, publishes its result and stores it, unless a value was
   * stored under `key` meanwhile (by the callback, or in scriptc builds by
   * another thread). Returns the stored value. No lock is held while the
   * callback runs: threads that miss one key at the same time may each
   * call it. */
  getOrInsertComputed(key: K, callback: (key: K) => V): V;
}

/** A named family of per-thread values keyed by objects, like a WeakMap
 * that each thread has its own copy of. Every construction with one name
 * opens the same family. A value set on one thread is visible only to that
 * thread, including for keys that every thread shares (published objects,
 * @scriptc/threads), and setting one never writes the key. scriptc requires
 * the name to be a string literal, every construction of one name to use
 * the same type arguments, the key type to be a class, and the slots to be
 * called through a module-level const initialized with `new ThreadSlots`. */
export declare class ThreadSlots<K extends object, V extends object> {
  /** Opens the family called `name`. */
  constructor(name: string);
  /** This thread's value for `key`, or undefined. */
  get(key: K): V | undefined;
  /** Whether this thread has a value for `key`. */
  has(key: K): boolean;
  /** Sets this thread's value for `key`. Returns the slots. */
  set(key: K, value: V): this;
  /** Removes this thread's value for `key`. Returns whether there was one. */
  delete(key: K): boolean;
}

/** An array field whose elements scriptc keeps in the instance itself
 * (@scriptc/types ProgramLifetime classes): `readonly f: InlineArray<C>`,
 * where C is a ProgramLifetime class. The class's constructor writes the
 * field once, from one of its parameters, and nothing else writes it.
 * The constructor is passed an array nothing else keeps, and the arrays
 * fields hold are never written. Reading the field gives an array of its
 * elements, frozen in scriptc builds; two reads need not give the same
 * array. Under Node.js it is the array the constructor stored. */
export type InlineArray<T> = readonly T[];

/** A class each of whose instances has one owner: the field or variable
 * that holds it. Write it as `class C implements SingleOwner`. Other code
 * may read an instance through its owner, pass it to a function for the
 * length of a call, and move it to a new owner by returning it or storing
 * it at its last use. scriptc proves that no instance is ever held in two
 * places, or reports the class and the rule the program breaks. Its
 * instances then carry no reference count and are freed, with everything
 * they own, when their owner lets go of them. Under Node.js it is a type
 * and is erased, so the program behaves the same either way. */
export type SingleOwner<T extends object = SingleOwnerObject> = T;

/** What `implements SingleOwner` names. */
export interface SingleOwnerObject {}

/** The typed arrays whose elements are numbers. */
export type NumberArray =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array;

export interface ParallelOptions {
  /** How many indices one chunk covers: a positive integer. The default is
   * `Math.max(1, Math.ceil(count / 256))`. The chunks are a function of the
   * count and the grain only, so a program computes the same result on
   * every machine. */
  readonly grain?: number;
}

export interface ParallelIntoOptions extends ParallelOptions {
  /** How many elements of the target one index covers, for example the row
   * length of a matrix: a positive integer that divides `target.length`.
   * The default is 1. */
  readonly stride?: number;
}

/** Fills `target` chunk by chunk. The indices `0 .. target.length / stride`
 * are split into chunks `[start, end)`, and `body(part, start, end)` is
 * called once per chunk, in order, where `part` is
 * `target.subarray(start * stride, end * stride)`.
 *
 * In scriptc builds the calls run on several threads at once when the body
 * writes only to `part` and to values it creates, and does nothing that is
 * bound to one thread (see the package README). Otherwise they run one
 * after another as under Node.js, and scriptc reports why (SC6106). The
 * program's results are the same either way.
 *
 * The chunk boundaries depend on the count and the grain only, so a sum of
 * floating-point values computed over the chunks has one value on every
 * machine and under both runtimes. */
export declare function parallelInto<A extends NumberArray>(
  target: A,
  body: (part: A, start: number, end: number) => void,
  options?: ParallelIntoOptions,
): void;

/** Emits an ARM64 `movz`/`movk` 32-bit immediate hole (`tagLo` in bits 0..15,
 * `tagHi` in bits 16..31) that copy-and-patch JIT engines can patch in place
 * with zero relocations. On non-ARM64 targets and under Node.js, returns the
 * unsigned 32-bit integer `(((tagHi & 0xffff) << 16) | (tagLo & 0xffff)) >>> 0`. */
export declare function comptimeHoleU32(tagLo: number, tagHi: number): number;

/** Hardware 32-bit population count (number of set bits in `x | 0`, 0..32).
 * Lowers to `@llvm.ctpop.i32` (ARM64 `cnt`) in scriptc builds. */
export declare function popcnt32(x: number): number;

/** Hardware 32-bit count trailing zeros of `x | 0` (0..32, returns 32 for 0).
 * Lowers to `@llvm.cttz.i32(x, false)` (ARM64 `rbit`+`clz`) in scriptc builds. */
export declare function ctz32(x: number): number;

/** Hardware 64-bit population count (number of set bits in unsigned 64-bit `x`, 0..64).
 * Lowers to `@llvm.ctpop.i64` in scriptc builds without BigInt boxing. */
export declare function popcnt64(x: bigint): number;

/** Hardware 64-bit count trailing zeros of unsigned 64-bit `x` (0..64, returns 64 for 0n).
 * Lowers to `@llvm.cttz.i64(x, false)` (ARM64 `rbit`+`clz`) in scriptc builds without BigInt boxing. */
export declare function ctz64(x: bigint): number;

/** Returns non-zero when a native USDT tracer (macOS dtrace / Linux bpftrace)
 * is attached to `provider:name`, or 0 otherwise. Both `provider` and `name`
 * must be string literals. Always returns 0 on WASM32 and under Node.js/Bun. */
export declare function probeEnabled(provider: string, name: string): number;

/** Fires a zero-cost native USDT probe `provider:name` with up to 6
 * arguments. `provider` and `name` must be string literals. A bare `name`
 * takes unboxed `Int32` (`number`, wire `int`) and `UInt64` (`bigint`, wire
 * `uint64_t`) arguments. A D prototype `name(type, ...)` names each
 * argument's exact wire type: `uint8_t` and `uint32_t` take a number,
 * `uint64_t` a number or a bigint, and `char*` a string literal or a
 * `Uint8Array` variable holding NUL-terminated bytes. Patched to a single
 * `nop` + Mach-O `__dof` by Apple `ld` on macOS and `.note.stapsdt` on Linux;
 * erased on WASM32 and no-op under Node.js/Bun. */
export declare function probeFire(
  provider: string,
  name: string,
  ...args: (number | bigint | string | Uint8Array)[]
): void;

/** Opens a watch that calls `ready` while a file descriptor the program
 * owns reads ready. Returns the watch, a positive integer, or 0 when none
 * could be made. The watch starts disarmed and is reused: arm, disarm and
 * arm it again as often as needed, then close it.
 *
 * scriptc registers the descriptor with the event loop's own poller (kqueue,
 * epoll) and never reads, writes or closes it: an eventfd, a pidfd, a
 * kqueue, a socket. `ready` runs on the loop's thread, once per loop turn
 * while the descriptor still reads ready, so it must drain the descriptor
 * (or disarm) to stop being called. It may arm, disarm and close any watch,
 * its own included. Under Node.js and Bun every descriptorWatch function
 * throws: they have no such registration. */
export declare function descriptorWatchOpen(ready: () => void): number;

/** Same as `descriptorWatchOpen`, except armed descriptors register writable
 * readiness (`EVFILT_WRITE` / `EPOLLOUT`) on the event loop's poller. Reuse
 * `descriptorWatchArm`, `descriptorWatchDisarm`, and `descriptorWatchClose`. */
export declare function descriptorWatchOpenWrite(ready: () => void): number;

/** Arms `watch` on `fd`; an armed watch keeps the program running. Arming a
 * watch armed on the same descriptor changes nothing; on another descriptor
 * it moves the watch. Returns false when `watch` is not an open watch, `fd`
 * is not a descriptor number, or the poller refuses the registration. */
export declare function descriptorWatchArm(watch: number, fd: number): boolean;

/** Disarms `watch`: no call of `ready` follows for that descriptor,
 * including for readiness already collected. Call it before closing the
 * descriptor. Nothing happens when the watch is disarmed or not open. */
export declare function descriptorWatchDisarm(watch: number): void;

/** Disarms `watch` and releases it and its callback. Nothing happens when
 * the watch is not open. */
export declare function descriptorWatchClose(watch: number): void;

/** Copies up to `length` bytes from `inFd` starting at byte offset `inOffset`
 * directly to `outFd` at its current offset without mutating `inFd`'s file
 * offset. Returns the number of bytes transferred (fewer than `length` only on
 * EOF of `inFd`).
 *
 * In scriptc builds on Linux, uses positioned `sendfile(2)` (with
 * `copy_file_range(2)` and `pread`/`write` fallback) for zero-copy kernel DMA
 * to files, pipes, sockets, and stdout/stderr. Under Node.js, falls back to
 * `fs.readSync`/`fs.writeSync` over a 64 KiB buffer. */
export declare function copyFdRange(
  inFd: number,
  inOffset: number,
  outFd: number,
  length: number,
): number;

/**
 * Performs a positioned read of up to `length` bytes from open descriptor `fd`
 * starting at byte offset `position` into `buffer` starting at byte offset
 * `offset`, without mutating `fd`'s file offset. Returns the number of bytes
 * read (`0` on EOF or when `length === 0`).
 *
 * In scriptc builds, lowers directly to an unboxed `pread(2)` runtime call
 * (`ReadFile` with `OVERLAPPED` + position restore on Windows) with zero
 * JavaScript wrapper allocation. Under Node.js, delegates to `fs.readSync`.
 */
export declare function preadSync(
  fd: number,
  buffer: Uint8Array,
  offset: number,
  length: number,
  position: number,
): number;

/** Portable `flock(2)` operation bitmask: shared lock (`LOCK_SH`). */
export declare const FLOCK_SH: 1;
/** Portable `flock(2)` operation bitmask: exclusive lock (`LOCK_EX`). */
export declare const FLOCK_EX: 2;
/** Portable `flock(2)` operation bitmask: non-blocking (`LOCK_NB`). */
export declare const FLOCK_NB: 4;
/** Portable `flock(2)` operation bitmask: unlock (`LOCK_UN`). */
export declare const FLOCK_UN: 8;

/** `flockSync` return status: lock acquired or released (`0`). */
export declare const FLOCK_OK: 0;
/** `flockSync` return status: `FLOCK_NB` lock is held by another holder (`1`). */
export declare const FLOCK_WOULDBLOCK: 1;

/** Applies or removes a kernel-enforced advisory lock on open descriptor `fd`
 * (`flock(2)` on POSIX, `LockFileEx`/`UnlockFileEx` on Windows). Pass one of
 * `FLOCK_SH`, `FLOCK_EX`, or `FLOCK_UN`, optionally ORed with `FLOCK_NB`.
 *
 * Returns `FLOCK_OK` (`0`) on success, or `FLOCK_WOULDBLOCK` (`1`) when
 * `FLOCK_NB` is set and another holder owns a conflicting lock. Throws a
 * standard fs error on invalid arguments or OS errors (`EBADF`, `EINVAL`,
 * `ENOSYS` on WASI). Under Node.js, throws because Node has no built-in
 * `flock(2)`. */
export declare function flockSync(fd: number, op: number): 0 | 1;
/** Computes one value per chunk of the indices `0 .. count` and folds the
 * values from left to right in chunk order:
 * `combine(... combine(combine(initial, part(c0)), part(c1)) ..., part(cn))`.
 * `combine` need not be associative or commutative.
 *
 * In scriptc builds the `part` calls run on several threads at once when
 * `part` writes only to values it creates and `combine` reads and writes
 * only its arguments; the fold always runs on the calling thread. scriptc
 * compiles calls whose `initial` value and results are numbers. */
export declare function parallelReduce<T>(
  count: number,
  initial: T,
  part: (start: number, end: number) => T,
  combine: (left: T, right: T) => T,
  options?: ParallelOptions,
): T;

/** Calls `body(start, end)` once per chunk of the indices `0 .. count`, in
 * order. In scriptc builds the calls run on several threads at once when
 * scriptc can show that no call writes an element another call reads or
 * writes; scriptc builds run the chunks one after another until that proof
 * exists for the general form, which is the same result. */
export declare function parallelFor(
  count: number,
  body: (start: number, end: number) => void,
  options?: ParallelOptions,
): void;

/** Run a host operation declared in a host-loop library profile. Under
 * Node.js, invokes the handler registered with setHostOperationHandler and
 * wraps its answer in a promise (so await always yields a microtask). In a
 * scriptc host-loop build the embedder's dispatch receives the call and
 * settles it through the profile's op symbols. */
export declare function hostOperation(name: string, payload?: Uint8Array): Promise<Uint8Array>;

/** Register the Node.js implementation of a host operation. Refused inside
 * compiled scriptc code; Node-only test/dev harness hook. */
export declare function setHostOperationHandler(
  name: string,
  handler: ((payload: Uint8Array) => Promise<Uint8Array> | Uint8Array) | null,
): void;

/** Returns the target's pointer width in bytes: `4` on 32-bit targets (such as
 * `wasm32` and `wasm32-wasi`) and `8` on 64-bit native targets. Lowers to a
 * compile-time constant in scriptc builds. */
export declare function pointerSize(): number;

/** Returns the current WebAssembly linear memory size in 64 KiB pages
 * (`memory.size 0`). Lowers directly to `@llvm.wasm.memory.size.i32` on
 * WebAssembly targets; returns `0` on native targets and under Node.js. */
export declare function wasmMemorySize(): number;

/** Grows WebAssembly linear memory by `deltaPages` 64 KiB pages
 * (`memory.grow 0`). Returns the previous size in pages, or `-1` if growth
 * failed. Lowers directly to `@llvm.wasm.memory.grow.i32` on WebAssembly
 * targets; returns `-1` on native targets and under Node.js. */
export declare function wasmMemoryGrow(deltaPages: number): number;

/** Returns a zero-copy `Uint8Array` viewing the full WebAssembly linear memory
 * `[0 .. wasmMemorySize() * 65536)`. Releasing the returned view never frees
 * linear memory. Returns an empty `Uint8Array` on native targets and under
 * Node.js. */
export declare function wasmLinearMemoryView(): Uint8Array;

/** Returns a zero-copy `Uint8Array` viewing `[ptr .. ptr + byteLength)` in
 * external/linear memory without copying. Accepts a `number` (byte offset /
 * 32-bit pointer) or `bigint` (exact 64-bit pointer). Releasing the view never
 * frees the underlying memory. Under Node.js, throws because raw addresses are
 * unavailable. */
export declare function externalBytesView(ptr: number | bigint, byteLength: number): Uint8Array;

/** Updates an external `Uint8Array` created by `externalBytesView` or
 * `wasmLinearMemoryView` to point at `[ptr .. ptr + byteLength)` in place with
 * zero allocation. Traps if `view` is not an unborrowed external root view.
 * Under Node.js, throws because raw addresses are unavailable. */
export declare function updateExternalBytesView(
  view: Uint8Array,
  ptr: number | bigint,
  byteLength: number,
): void;

/** Structural phantom brand shared across packages for aspect-typed POSIX
 * OS handles and paths. Erased at compile time to zero runtime overhead. */
export interface PosixBrand<Tags extends string> {
  readonly __hts_posix_brand: { readonly [K in Tags]: true };
}

/** Branded negative POSIX `-errno` error code (`Int32 < 0` at runtime). */
export type PosixErrno = Int32 & PosixBrand<"PosixErrno">;
/** Branded open POSIX file descriptor (`Int32` at runtime). */
export type PosixFd = Int32 & PosixBrand<"PosixFd">;
/** Branded connected Unix domain stream socket descriptor. */
export type UnixSocketFd = Int32 & PosixBrand<"PosixFd" | "UnixSocketFd">;
/** Branded bound/listening Unix domain socket descriptor. */
export type UnixListenerFd = Int32 & PosixBrand<"PosixFd" | "UnixListenerFd">;
/** Branded Unix domain datagram socket descriptor (`AF_UNIX` `SOCK_DGRAM`). */
export type UnixDgramFd = Int32 & PosixBrand<"PosixFd" | "UnixDgramFd">;
/** Branded bound/listening TCP socket descriptor (`AF_INET` or `AF_INET6` `SOCK_STREAM`). */
export type TcpListenerFd = Int32 & PosixBrand<"PosixFd" | "TcpListenerFd">;
/** Branded Linux `eventfd(2)` counter descriptor. */
export type EventFd = Int32 & PosixBrand<"PosixFd" | "EventFd">;
/** Branded mappable regular/memfd shared-memory file descriptor with non-zero backing extent. */
export type SharedMemFd = Int32 & PosixBrand<"PosixFd" | "SharedMemFd">;
/** Branded advisory-lock file descriptor. */
export type LockFd = Int32 & PosixBrand<"PosixFd" | "LockFd">;
/** Branded Linux pidfd descriptor. */
export type PidFd = Int32 & PosixBrand<"PosixFd" | "PidFd">;
/** Branded spawned child process ID. */
export type ChildPid = Int32 & PosixBrand<"ChildPid">;
/** Branded POSIX signal number. */
export type PosixSignal = Int32 & PosixBrand<"PosixSignal">;
/** Branded absolute NUL-free POSIX filesystem path. */
export type PosixAbsPath = string & PosixBrand<"AbsPath" | "NoNul">;
/** Branded `MAP_SHARED` `Uint8Array` view created by `posixMmapShared`. */
export type MmapSharedView = Uint8Array & PosixBrand<"MmapShared">;

/** Portable `posixOpenFile` / `posixFcntlGetfl` access mode: read-only (`O_RDONLY`). */
export declare const POSIX_O_RDONLY: 0;
/** Portable `posixOpenFile` / `posixFcntlGetfl` access mode: write-only (`O_WRONLY`). */
export declare const POSIX_O_WRONLY: 1;
/** Portable `posixOpenFile` / `posixFcntlGetfl` access mode: read-write (`O_RDWR`). */
export declare const POSIX_O_RDWR: 2;
/** Portable `posixFcntlGetfl` access mode mask (`O_ACCMODE`, bits `0..1`). */
export declare const POSIX_O_ACCMODE: 3;
/** Portable `posixOpenFile` flag: create file if missing (`O_CREAT`). */
export declare const POSIX_O_CREAT: 4;
/** Portable `posixOpenFile` flag: fail if file exists with `POSIX_O_CREAT` (`O_EXCL`). */
export declare const POSIX_O_EXCL: 8;
/** Portable `posixOpenFile` flag: truncate existing file (`O_TRUNC`). */
export declare const POSIX_O_TRUNC: 16;
/** Portable `posixOpenFile` flag: append writes (`O_APPEND`). */
export declare const POSIX_O_APPEND: 32;
/** Portable `posixOpenFile` flag: close on exec (`O_CLOEXEC`). */
export declare const POSIX_O_CLOEXEC: 64;
/** Portable `posixOpenFile` flag: non-blocking I/O (`O_NONBLOCK`). */
export declare const POSIX_O_NONBLOCK: 128;
/** Portable `posixOpenatRaw` flags: `O_NOFOLLOW`, `O_DIRECTORY`; `posixUnlinkatRaw` flag: `AT_REMOVEDIR`. */
export declare const POSIX_O_NOFOLLOW: 256;
export declare const POSIX_O_DIRECTORY: 512;
export declare const POSIX_AT_REMOVEDIR: 1;

/** Portable `posixShutdownUnix` mode: shut down reads (`SHUT_RD`). */
export declare const POSIX_SHUT_RD: 0;
/** Portable `posixShutdownUnix` mode: shut down writes (`SHUT_WR`). */
export declare const POSIX_SHUT_WR: 1;
/** Portable `posixShutdownUnix` mode: shut down reads and writes (`SHUT_RDWR`). */
export declare const POSIX_SHUT_RDWR: 2;

/** Portable `posixPollFd` event bit: readable (`POLLIN`). */
export declare const POSIX_POLLIN: 1;
/** Portable `posixPollFd` event bit: writable (`POLLOUT`). */
export declare const POSIX_POLLOUT: 2;
/** Portable `posixPollFd` event bit: error condition (`POLLERR`). */
export declare const POSIX_POLLERR: 4;
/** Portable `posixPollFd`/`posixPollFds` event bit: hangup (`POLLHUP`). */
export declare const POSIX_POLLHUP: 8;
/** Portable `posixPollFds` revent bit: invalid descriptor (`POLLNVAL`). */
export declare const POSIX_POLLNVAL: 16;

/** Portable `posixSignalLatchPoll` bit: `SIGHUP` received (`1`). */
export declare const POSIX_SIG_LATCH_HUP: 1;
/** Portable `posixMemfdCreate` flag: `MFD_CLOEXEC`. */
export declare const POSIX_MFD_CLOEXEC: 1;
/** Portable `posixMemfdCreate` flag: `MFD_ALLOW_SEALING`. */
export declare const POSIX_MFD_ALLOW_SEALING: 2;
/** Portable `posixFcntlAddSeals` bit: `F_SEAL_SEAL`. */
export declare const POSIX_F_SEAL_SEAL: 1;
/** Portable `posixFcntlAddSeals` bit: `F_SEAL_SHRINK`. */
export declare const POSIX_F_SEAL_SHRINK: 2;
/** Portable `posixFcntlAddSeals` bit: `F_SEAL_GROW`. */
export declare const POSIX_F_SEAL_GROW: 4;
/** Portable `posixFcntlAddSeals` bit: `F_SEAL_WRITE`. */
export declare const POSIX_F_SEAL_WRITE: 8;
/** Portable `posixSetrlimit`/`posixGetrlimit` resource: `RLIMIT_CORE`. */
export declare const POSIX_RLIMIT_CORE: 4;
/** Portable `posixSetrlimit`/`posixGetrlimit` resource: `RLIMIT_NOFILE`. */
export declare const POSIX_RLIMIT_NOFILE: 7;
/** Portable `posixSetrlimit`/`posixGetrlimit` resource: `RLIMIT_MEMLOCK`. */
export declare const POSIX_RLIMIT_MEMLOCK: 8;
/** Portable `posixSignalLatchPoll` bit: `SIGINT` received (`2`). */
export declare const POSIX_SIG_LATCH_INT: 2;
/** Portable `posixSignalLatchPoll` bit: `SIGTERM` received (`4`). */
export declare const POSIX_SIG_LATCH_TERM: 4;

/** `posixSpawnInheriting` stdio mode: inherit parent stdio descriptors (`0`). */
export declare const POSIX_STDIO_INHERIT: 0;
/** `posixSpawnInheriting` stdio mode: redirect stdin/stdout/stderr to `/dev/null` (`1`). */
export declare const POSIX_STDIO_NULL: 1;
/** `posixSpawnInheriting` stdio mode: connect stdin/stdout/stderr to non-blocking CLOEXEC pipes (`2`). */
export declare const POSIX_STDIO_PIPE: 2;

/** POSIX `SIGHUP` signal (`1`). */
export declare const POSIX_SIGHUP: PosixSignal;
/** POSIX `SIGINT` signal (`2`). */
export declare const POSIX_SIGINT: PosixSignal;
/** POSIX `SIGQUIT` signal (`3`). */
export declare const POSIX_SIGQUIT: PosixSignal;
/** POSIX `SIGKILL` signal (`9`). */
export declare const POSIX_SIGKILL: PosixSignal;
/** POSIX `SIGPIPE` signal (`13`). */
export declare const POSIX_SIGPIPE: PosixSignal;
/** POSIX `SIGALRM` signal (`14`). */
export declare const POSIX_SIGALRM: PosixSignal;
/** POSIX `SIGTERM` signal (`15`). */
export declare const POSIX_SIGTERM: PosixSignal;
/** Target OS `SIGUSR1` signal (`10` on Linux, `30` on Darwin). */
export declare const POSIX_SIGUSR1: PosixSignal;

/** Standard input file descriptor (`0`). */
export declare const POSIX_STDIN_FD: PosixFd;
/** Standard output file descriptor (`1`). */
export declare const POSIX_STDOUT_FD: PosixFd;
/** Standard error file descriptor (`2`). */
export declare const POSIX_STDERR_FD: PosixFd;

/** Zero-cost type guard narrowing `H | PosixErrno` to `H` when `result >= 0`. */
export declare function posixIsOk<H extends PosixFd | ChildPid>(
  result: H | PosixErrno,
): result is H;
/** Zero-cost type guard narrowing `H | PosixErrno` to `PosixErrno` when `result < 0`. */
export declare function posixIsErr<H extends PosixFd | ChildPid>(
  result: H | PosixErrno,
): result is PosixErrno;

/** Validates that `path` is a non-empty absolute path starting with `/` with no interior NUL bytes. Returns `undefined` if invalid. */
export declare function posixAbsPath(path: string): PosixAbsPath | undefined;

/** Kernel-verified admission for an open descriptor (`fcntl(F_GETFD)`). Returns `PosixFd` or `-EBADF`. */
export declare function posixVerifyFd(rawFd: Int32): NoThrow<PosixFd | PosixErrno>;
/** Kernel-verified admission for a connected `AF_UNIX` `SOCK_STREAM` socket descriptor (`getpeername` `AF_UNIX`, `SO_TYPE === SOCK_STREAM`, `SO_ACCEPTCONN === 0`). Returns `UnixSocketFd` or `-ENOTSOCK`/`-ENOTCONN`/`-EINVAL`/`-EBADF`. */
export declare function posixVerifyUnixSocketFd(rawFd: Int32): NoThrow<UnixSocketFd | PosixErrno>;
/** Kernel-verified admission for a listening `AF_UNIX` `SOCK_STREAM` socket descriptor (`SO_ACCEPTCONN !== 0`). Returns `UnixListenerFd` or `-ENOTSOCK`/`-EINVAL`/`-EBADF`. */
export declare function posixVerifyUnixListenerFd(
  rawFd: Int32,
): NoThrow<UnixListenerFd | PosixErrno>;
/** Kernel-verified admission for an `AF_UNIX` `SOCK_DGRAM` socket descriptor (`getsockname` `AF_UNIX`, `SO_TYPE === SOCK_DGRAM`, `SO_ACCEPTCONN === 0`). Returns `UnixDgramFd` or `-EBADF`/`-ENOTSOCK`/`-EINVAL`. */
export declare function posixVerifyUnixDgramFd(rawFd: Int32): NoThrow<UnixDgramFd | PosixErrno>;
/** Kernel-verified admission for a writable, mappable regular/memfd shared-memory descriptor with non-zero backing extent (`S_ISREG`, `st_size > 0`, `O_RDWR`). Returns `SharedMemFd` or `-EACCES`/`-EINVAL`/`-EBADF`. */
export declare function posixVerifySharedMemFd(rawFd: Int32): NoThrow<SharedMemFd | PosixErrno>;
/** Kernel-verified admission for a regular advisory-lock file descriptor (`S_ISREG`). Returns `LockFd` or `-EINVAL`/`-EBADF`. */
export declare function posixVerifyLockFd(rawFd: Int32): NoThrow<LockFd | PosixErrno>;
/** Kernel-verified admission for a listening TCP socket descriptor (`getsockname` `AF_INET`/`AF_INET6`, `SO_TYPE === SOCK_STREAM`, `SO_ACCEPTCONN !== 0`). Returns `TcpListenerFd` or `-EBADF`/`-ENOTSOCK`/`-EINVAL`. */
export declare function posixVerifyTcpListenerFd(rawFd: Int32): NoThrow<TcpListenerFd | PosixErrno>;
/** Kernel-verified admission for a live or unreaped direct child process leader ID via `waitid(P_PID, rawPid, &si, WEXITED | WNOHANG | WNOWAIT)` plus independent direct-parentage and thread-group leadership verification (`/proc/<pid>/status` on Linux, `sysctl(KERN_PROC_PID)` on macOS). Returns `ChildPid` without reaping the child, `-EINVAL` if `rawPid <= 0`, or `-ECHILD`/`-errno`. */
export declare function posixAdoptChildPid(rawPid: Int32): NoThrow<ChildPid | PosixErrno>;

/** Closes `fd`. Returns `0` on success or `-errno` on failure. */
export declare function posixClose(fd: PosixFd): NoThrow<Int32>;
/** Duplicates `fd` with `FD_CLOEXEC` (`fcntl(F_DUPFD_CLOEXEC)`). Returns the new `PosixFd` or `-errno`. */
export declare function posixDup(fd: PosixFd): NoThrow<PosixFd | PosixErrno>;
/** Duplicates `oldFd` onto `targetFd` (`dup2(2)`) with `FD_CLOEXEC` cleared so `targetFd` is inheritable across `execve`. When `oldFd === targetFd`, verifies `targetFd` is open and explicitly clears `FD_CLOEXEC`. Returns `targetFd` (`PosixFd`) or `-errno`. */
export declare function posixDup2(oldFd: PosixFd, targetFd: Int32): NoThrow<PosixFd | PosixErrno>;
/** Sets (`cloexec !== 0`) or clears (`cloexec === 0`) `FD_CLOEXEC` on `fd`. Returns `0` or `-errno`. */
export declare function posixSetCloexec(fd: PosixFd, cloexec: Int32): NoThrow<Int32>;
/** Returns `1` if `FD_CLOEXEC` is set on `fd`, `0` if clear, or `-errno`. */
export declare function posixGetCloexec(fd: PosixFd): NoThrow<Int32>;
/** Sets (`nonblock !== 0`) or clears (`nonblock === 0`) `O_NONBLOCK` on `fd`. Returns `0` or `-errno`. */
export declare function posixSetNonblock(fd: PosixFd, nonblock: Int32): NoThrow<Int32>;
/** Reads open file status flags via `fcntl(F_GETFL)`, mapped to portable `POSIX_O_*` bits (`POSIX_O_ACCMODE`, `POSIX_O_APPEND`, `POSIX_O_NONBLOCK`). Returns flags `>= 0` or `-errno`. */
export declare function posixFcntlGetfl(fd: PosixFd): NoThrow<Int32>;
/** `memfd_create(2)` with portable `POSIX_MFD_*` flags. Returns the new `PosixFd` or `-errno` (`-ENOSYS` off Linux). */
export declare function posixMemfdCreate(name: string, flags: Int32): NoThrow<PosixFd | PosixErrno>;
/** `fcntl(F_ADD_SEALS)` with portable `POSIX_F_SEAL_*` bits. Returns `0` or `-errno` (`-ENOSYS` off Linux). */
export declare function posixFcntlAddSeals(fd: PosixFd, seals: Int32): NoThrow<Int32>;
/** `fcntl(F_GET_SEALS)` mapped to portable `POSIX_F_SEAL_*` bits. Returns seals `>= 0` or `-errno` (`-ENOSYS` off Linux). */
export declare function posixFcntlGetSeals(fd: PosixFd): NoThrow<Int32>;
/** `prctl(PR_SET_DUMPABLE, dumpable)` (`0` or `1`). Returns `0` or `-errno` (`-ENOSYS` off Linux). */
export declare function posixSetDumpable(dumpable: Int32): NoThrow<Int32>;
/** `setrlimit(2)` for a portable `POSIX_RLIMIT_*` resource; a limit of `-1` means `RLIM_INFINITY`. Returns `0` or `-errno`. */
export declare function posixSetrlimit(resource: Int32, cur: number, max: number): NoThrow<Int32>;
/** `getrlimit(2)` for a portable `POSIX_RLIMIT_*` resource into `out2 = [cur, max]` (`-1` = `RLIM_INFINITY`). Returns `0` or `-errno`. */
export declare function posixGetrlimit(resource: Int32, out2: Float64Array): NoThrow<Int32>;
/** Reads up to `length` bytes from `fd` into `dst[offset..offset+length)`. Returns bytes read, `0` on EOF, or `-errno`. */
export declare function posixRead(
  fd: PosixFd,
  dst: Uint8Array,
  offset: Int32,
  length: Int32,
): NoThrow<Int32>;
/** Writes up to `length` bytes from `src[offset..offset+length)` to `fd`. Returns bytes written or `-errno`. */
export declare function posixWrite(
  fd: PosixFd,
  src: Uint8Array,
  offset: Int32,
  length: Int32,
): NoThrow<Int32>;
/** Creates an `O_CLOEXEC | O_NONBLOCK` pipe pair, writing `[readFd, writeFd]` into `outFds2`. Returns `0` or `-errno`. */
export declare function posixPipeCloexec(outFds2: Int32Array): NoThrow<Int32>;
/** Opens `path` using portable `POSIX_O_*` `flags` and `mode`. Returns the new `PosixFd` or `-errno`. */
export declare function posixOpenFile(
  path: PosixAbsPath,
  flags: Int32,
  mode: Int32,
): NoThrow<PosixFd | PosixErrno>;
/** Unlinks `path`. Returns `0` or `-errno`. */
export declare function posixUnlink(path: PosixAbsPath): NoThrow<Int32>;
/** Changes permissions of `path` to `mode`. Returns `0` or `-errno`. */
export declare function posixChmod(path: PosixAbsPath, mode: Int32): NoThrow<Int32>;
/** Truncates or extends the file referenced by `fd` to `length` bytes (`ftruncate(2)`). Rejects negative `length` with `-EINVAL`. Returns `0` or `-errno`. */
export declare function posixFtruncate(fd: PosixFd, length: Int32): NoThrow<Int32>;
/** Returns effective user ID (`geteuid(2)` as unsigned uint32 `0..0xffffffff`), or `-ENOSYS` on non-POSIX targets. */
export declare function posixGeteuid(): NoThrow<number>;
/** Returns effective group ID (`getegid(2)` as unsigned uint32 `0..0xffffffff`), or `-ENOSYS` on non-POSIX targets. */
export declare function posixGetegid(): NoThrow<number>;
/** Returns current process ID (`getpid(2)`), or `-ENOSYS` on non-POSIX targets. */
export declare function posixGetpid(): NoThrow<Int32>;

/** Creates an `AF_UNIX` `SOCK_STREAM` `CLOEXEC | NONBLOCK` socket pair into `outFds2`. Returns `0` or `-errno`. */
export declare function posixSocketpairUnix(outFds2: Int32Array): NoThrow<Int32>;
/** Creates an `AF_UNIX` `SOCK_DGRAM` `CLOEXEC | NONBLOCK` socket pair into `outFds2`. Returns `0` or `-errno`. */
export declare function posixSocketpairUnixDgram(outFds2: Int32Array): NoThrow<Int32>;
/** Sends a single `AF_UNIX` `SOCK_DGRAM` datagram (`MSG_NOSIGNAL | MSG_DONTWAIT`, `SO_NOSIGPIPE` on Darwin) to `target` (filesystem path or Linux `@abstract` namespace) via a short-lived `CLOEXEC` socket. Returns bytes sent or `-errno`. */
export declare function posixSendtoUnixDgram(
  target: string,
  payload: Uint8Array,
  offset: Int32,
  length: Int32,
): NoThrow<Int32>;
/** Binds and listens on a TCP `SOCK_STREAM` `CLOEXEC | NONBLOCK` socket on literal IPv4 or IPv6 `host` and `port` (`0..65535`) with `SO_REUSEADDR = 1` (and `IPV6_V6ONLY = 1` for `AF_INET6`). Returns `TcpListenerFd` or `-errno`. */
export declare function posixBindTcpListener(
  host: string,
  port: Int32,
  backlog: Int32,
): NoThrow<TcpListenerFd | PosixErrno>;
/** Reads the local bound IP address and host-order port of `fd` via `getsockname(2)`, writing ASCII `inet_ntop` bytes into `outAddrBuf` and port into `outPort1[0]`. Returns address byte length, `-ERANGE` if buffers are too small, or `-errno`. */
export declare function posixGetsocknameTcp(
  fd: TcpListenerFd,
  outAddrBuf: Uint8Array,
  outPort1: Int32Array,
): NoThrow<Int32>;
/** Reads the local bound `AF_UNIX` address of `fd` via `getsockname(2)`, writing pathname bytes (excluding trailing NUL) or exact Linux abstract namespace bytes (preserving leading `\0`) into `outPath`. Returns `0` for unnamed sockets, byte length written on success, `-ERANGE` if `outPath` is too small, or `-errno`. */
export declare function posixGetsocknameUnix(
  fd: UnixListenerFd | UnixSocketFd | UnixDgramFd,
  outPath: Uint8Array,
): NoThrow<Int32>;
/** Creates a Linux `eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK)` descriptor. Returns `EventFd` or `-ENOSYS` on non-Linux targets. */
export declare function posixEventfdCreate(): NoThrow<EventFd | PosixErrno>;
/** Opens a Linux process descriptor via `pidfd_open(pid, 0)`. Returns `PidFd` or `-ENOSYS` on non-Linux targets. */
export declare function posixPidfdOpen(pid: ChildPid): NoThrow<PidFd | PosixErrno>;
/** Binds and listens on an `AF_UNIX` `SOCK_STREAM` `CLOEXEC | NONBLOCK` socket at `path`. If `modeOctal > 0`, applies `chmod`. Returns `UnixListenerFd` or `-errno`. */
export declare function posixBindUnixListener(
  path: PosixAbsPath,
  modeOctal: Int32,
  backlog: Int32,
): NoThrow<UnixListenerFd | PosixErrno>;
/** Connects an `AF_UNIX` `SOCK_STREAM` `CLOEXEC` (and optionally `NONBLOCK`) socket to `path`. Returns `UnixSocketFd` or `-errno`. */
export declare function posixConnectUnix(
  path: PosixAbsPath,
  nonblock: Int32,
): NoThrow<UnixSocketFd | PosixErrno>;
/** Accepts a client from `listener` (`CLOEXEC | NONBLOCK`), populating `outPeerUidPid2` with unsigned `[peerUid, peerPid]`. Returns `UnixSocketFd` or `-errno`. */
export declare function posixAcceptUnix(
  listener: UnixListenerFd,
  outPeerUidPid2: Uint32Array,
): NoThrow<UnixSocketFd | PosixErrno>;
/** Reads unsigned peer credentials `[uid, pid]` for connected Unix socket `fd` into `outUidPid2`. Returns `0` or `-errno`. */
export declare function posixPeerCredUnix(
  fd: UnixSocketFd,
  outUidPid2: Uint32Array,
): NoThrow<Int32>;
/** Sends `buf[offset..offset+length)` with up to 64 `SCM_RIGHTS` FDs from `ancFds[0..ancCount)` over `fd` (`MSG_NOSIGNAL | MSG_DONTWAIT`). Returns bytes sent or `-errno`. */
export declare function posixSendmsgUnix(
  fd: UnixSocketFd,
  buf: Uint8Array,
  offset: Int32,
  length: Int32,
  ancFds: Int32Array,
  ancCount: Int32,
): NoThrow<Int32>;
/** Receives up to `maxLen` bytes into `dst[offset..offset+maxLen)` and up to `maxAncFds` `SCM_RIGHTS` `CLOEXEC` FDs into `outAncFds`, storing received FD count in `outAncCount1[0]`. Returns bytes received or `-errno`. */
export declare function posixRecvmsgUnix(
  fd: UnixSocketFd,
  dst: Uint8Array,
  offset: Int32,
  maxLen: Int32,
  outAncFds: Int32Array,
  maxAncFds: Int32,
  outAncCount1: Int32Array,
): NoThrow<Int32>;
/** Non-blocking 1-byte `MSG_PEEK` on `fd`. Returns `1` if readable, `0` on EOF, `-EAGAIN` if idle, or `-errno`. */
export declare function posixPeekUnix(fd: UnixSocketFd): NoThrow<Int32>;
/** Shuts down `fd` using portable `POSIX_SHUT_*` mode `how`. Returns `0` or `-errno`. */
export declare function posixShutdownUnix(fd: UnixSocketFd, how: Int32): NoThrow<Int32>;
/** Polls `fd` for portable `POSIX_POLL*` `eventsMask` up to `timeoutMs` (retrying `EINTR` with remaining monotonic deadline). Returns portable revents bitmask, `0` on timeout, or `-errno`. */
export declare function posixPollFd(
  fd: PosixFd,
  eventsMask: Int32,
  timeoutMs: Int32,
): NoThrow<Int32>;
/** Polls `count` descriptors in `fds[0..count)` (`0..1024`) for portable `POSIX_POLL*` bitmasks in `events[0..count)`, writing portable `POSIX_POLL*` revents into `outRevents[0..count)` (retrying `EINTR` against remaining monotonic deadline). Returns ready descriptor count (`>= 0`), `0` on timeout, or `-errno`. */
export declare function posixPollFds(
  fds: Int32Array,
  events: Int32Array,
  outRevents: Int32Array,
  count: Int32,
  timeoutMs: Int32,
): NoThrow<Int32>;

/** Creates an anonymous `CLOEXEC` shared-memory object sized to `byteLength` bytes (`memfd_create` on Linux, unlinked temp file on Darwin). Returns `SharedMemFd` or `-errno`. */
export declare function posixShmCreateAnon(byteLength: Int32): NoThrow<SharedMemFd | PosixErrno>;
/** Maps `byteLength` bytes of `fd` with `PROT_READ | PROT_WRITE, MAP_SHARED` as a tracked external `MmapSharedView`. Returns a 0-length view on failure. */
export declare function posixMmapShared(fd: SharedMemFd, byteLength: Int32): MmapSharedView;
/** Detaches `view` and every derived view (`subarray`, `DataView`, TypedArray over `.buffer`), then unmaps the underlying `MAP_SHARED` region. Returns `0` or `-errno`. */
export declare function posixMunmapShared(view: MmapSharedView): NoThrow<Int32>;

/** Spawns `program` with NUL-separated `argvNul`/`envNul` (`envCount < 0` inherits synchronized snapshot of parent `environ`), explicitly clearing `FD_CLOEXEC` only on `inheritFds[0..inheritCount)`, configuring stdio per `POSIX_STDIO_*`, and writing `[stdinWriteFd, stdoutReadFd, stderrReadFd]` (or `[-1, -1, -1]`) into `outStdio3`. Returns `ChildPid` or `-errno`. */
export declare function posixSpawnInheriting(
  program: PosixAbsPath,
  argvNul: Uint8Array,
  argvCount: Int32,
  envNul: Uint8Array,
  envCount: Int32,
  inheritFds: Int32Array,
  inheritCount: Int32,
  stdioMode: Int32,
  outStdio3: Int32Array,
): NoThrow<ChildPid | PosixErrno>;
/** Non-blocking `waitpid(WNOHANG)` on `pid`. Returns `0` if running, `1` if exited (`outStatus2=[code, 0]`), `2` if signaled (`outStatus2=[-1, sig]`), or `-errno`. */
export declare function posixWaitpidNonblock(pid: ChildPid, outStatus2: Int32Array): NoThrow<Int32>;
/** Event-driven wait for `pid` to exit up to `timeoutMs` (`pidfd_open`+`poll` on Linux, `kqueue EVFILT_PROC` on Darwin). Returns `0` on timeout, `1` if exited (`outStatus2=[code, 0]`), `2` if signaled (`outStatus2=[-1, sig]`), or `-errno`. */
export declare function posixWaitPidExit(
  pid: ChildPid,
  timeoutMs: Int32,
  outStatus2: Int32Array,
): NoThrow<Int32>;
/** Event-driven wait for `pid` to exit up to `timeoutMs` (`timeoutMs < 0` blocks indefinitely via `wait4(2)`, `0` polls `WNOHANG`), reaping with kernel `struct rusage`. Returns `0` on timeout/still running, `1` if exited (`outStatus2=[code, 0]`), `2` if signaled (`outStatus2=[-1, sig]`), or `-errno`. On reap (`rc === 1 || rc === 2`), writes 5 `Float64` metrics into `outRusage5`: `[0] maxRssBytes` (canonical bytes on both Darwin and Linux), `[1] userCpuUsec`, `[2] systemCpuUsec`, `[3] inBlock`, `[4] outBlock`. */
export declare function posixWaitPidRusage(
  pid: ChildPid,
  timeoutMs: Int32,
  outStatus2: Int32Array,
  outRusage5: Float64Array,
): NoThrow<Int32>;
/** Returns host reclaimable available memory in bytes via direct kernel queries (`host_statistics64` free+inactive+purgeable on Darwin; `/proc/meminfo` `MemAvailable` capped by cgroup headroom on Linux), or `0` on unsupported platforms. */
export declare function posixHostAvailableMemoryBytes(): NoThrow<number>;
/** Returns total live RSS / physical footprint in bytes for `rootPid` and all descendants (bounded BFS up to 1024 PIDs; `libproc` `proc_listchildpids` + `proc_pid_rusage` on Darwin; `/proc/<pid>/task/<tid>/children` + `/proc/<pid>/status` `VmRSS` on Linux), or `0` if invalid/gone/unsupported. */
export declare function posixProcTreeRssBytes(rootPid: Int32): NoThrow<number>;
/** Snapshots the host process table directly from the kernel (`libproc` on Darwin, `/proc/<pid>/stat` on Linux — zero subprocesses) into `dst` as newline-delimited TSV rows `<pid>\t<ppid>\t<pgid>\t<state>\t<cpu_ns>\t<comm>\n`. When `dst.length === 0`, returns required byte length `>= 0`; returns bytes written on success, `-ERANGE` if `0 < dst.length < required`, or `-errno`. */
export declare function posixProcessTableRaw(dst: Uint8Array): NoThrow<Int32>;
/** Sums CPU time (user + system, nanoseconds) across `rootPid`, its process group, and descendants directly via kernel syscalls (`libproc` on Darwin, `/proc/<pid>/task/<tid>/children`+`/proc/<pid>/stat` on Linux — zero allocations, zero subprocesses). Returns `0` if invalid or exited. */
export declare function posixProcTreeCpuNs(rootPid: Int32): NoThrow<number>;
/** Snapshots `rootPid`, its process group, and descendants directly into caller-owned binary typed arrays (`O(k_tree)` syscalls, zero TSV/UTF-8 overhead). Writes 6 `Int32` fields per row into `outMetaI32` (`[pid, ppid, pgid, stateCharCode, commOffset, commLen]`), nanosecond CPU time into `outCpuNsF64[i]`, and UTF-8 command bytes into `outCommU8` (pass an empty `Uint8Array(0)` to skip copying command names). Returns total matching process count `>= 0` (filling up to `min(floor(outMetaI32.length / 6), outCpuNsF64.length)` rows), or `-errno`. */
export declare function posixActionTreeSnapshot(
  rootPid: Int32,
  outMetaI32: Int32Array,
  outCpuNsF64: Float64Array,
  outCommU8: Uint8Array,
): NoThrow<Int32>;
/** Single-pass `O(k_tree)` kernel sample of `rootPid`, its process group, and descendants: writes `[rssBytes, cpuNs, diskIoBytes]` into `out3F64` (length >= 3) and returns the sampled PID count `>= 0` (or `-errno`). Uses 1 `proc_pid_rusage` syscall per PID on Darwin and `/proc/<pid>/statm`+`stat` on Linux. */
export declare function posixProcTreeMetrics(rootPid: Int32, out3F64: Float64Array): NoThrow<Int32>;
/** Event-driven combined wait until `fd` is readable/HUP/ERR/NVAL, direct child `pid` exits (without reaping), or `timeoutMs` elapses. Returns bitmask (`1` = fd ready, `2` = child exited, `3` = both, `0` = timeout) or `-errno`. */
export declare function posixWaitFdOrPidExit(
  fd: PosixFd,
  pid: ChildPid,
  timeoutMs: Int32,
): NoThrow<Int32>;
/** Installs async-signal-safe `SA_RESTART` atomic latch handlers for `SIGHUP`, `SIGINT`, and `SIGTERM`. Returns `0` or `-errno`. */
export declare function posixSignalLatchInstall(): NoThrow<Int32>;
/** Reads the latched `POSIX_SIG_LATCH_*` signal bitmask (`0..7`), atomically clearing it when `clear !== 0`. Returns bitmask or `-errno`. */
export declare function posixSignalLatchPoll(clear: Int32): NoThrow<Int32>;
/** Opens a self-pipe fd-backed async-signal-safe latch for `SIGHUP`, `SIGINT`, and `SIGTERM`. Returns a positive handle or `-errno` (`-EBUSY` if already open). */
export declare function posixSignalLatchOpen(): NoThrow<Int32>;
/** Returns the non-blocking `O_CLOEXEC` read file descriptor for an open `posixSignalLatchOpen()` handle, or `-EBADF`. */
export declare function posixSignalLatchFd(handle: Int32): NoThrow<Int32>;
/** Drains pending wakeup bytes from an open signal latch fd (`EINTR` capped at 64) and atomically clears and returns the latched `POSIX_SIG_LATCH_*` bitmask (`0..7`), or `-EBADF`. */
export declare function posixSignalLatchDrain(handle: Int32): NoThrow<Int32>;
/** Closes an open signal latch handle, restoring prior signal handlers and waiting for in-flight handlers before closing the pipe fds. Returns `0` or `-EBADF`. */
export declare function posixSignalLatchClose(handle: Int32): NoThrow<Int32>;
/** Sends `sig` to `pid` (`kill(2)`). Returns `0` or `-errno`. */
export declare function posixKill(pid: ChildPid, sig: PosixSignal): NoThrow<Int32>;
/** Clears `FD_CLOEXEC` on `inheritFds[0..inheritCount)` and replaces the current process image via `execv(program, argv)`. Restores original `FD_CLOEXEC` flags and returns `-errno` if `execv` fails. */
export declare function posixExecReplace(
  program: PosixAbsPath,
  argvNul: Uint8Array,
  argvCount: Int32,
  inheritFds: Int32Array,
  inheritCount: Int32,
): NoThrow<Int32>;
/** Writes exact NUL-terminated raw OS `argv` bytes (`argv[0]\0...argv[argc-1]\0`) into `dst` and sets `outArgc1[0] = argc`. When `dst.length === 0`, probes required byte length `>= 0` while still writing `outArgc1[0]`. Returns total bytes written, `-ERANGE` if `0 < dst.length < required`, or `-errno`. */
export declare function posixArgvRaw(dst: Uint8Array, outArgc1: Int32Array): NoThrow<Int32>;
/** Looks up environment variable `name` via `getenv(3)` (rejecting empty or NUL-containing `name` with `-EINVAL`). Returns `-ENOENT` if unset, exact byte length when `dst.length === 0`, `-ERANGE` if `dst.length < valLen`, or copies value bytes into `dst` and returns `valLen`. */
export declare function posixGetenv(name: string, dst: Uint8Array): NoThrow<Int32>;
export declare function posixMlockRaw(buf: Uint8Array): NoThrow<Int32>;
export declare function posixMunlockRaw(buf: Uint8Array): NoThrow<Int32>;
export declare function posixMadviseDontDumpRaw(buf: Uint8Array): NoThrow<Int32>;
export declare function posixExplicitBzero(
  buf: Uint8Array,
  offset: Int32,
  length: Int32,
): CheckFree<NoThrow<void>>;
export declare function posixGetentropyRaw(
  dst: Uint8Array,
  offset: Int32,
  length: Int32,
): NoThrow<Int32>;
export declare function posixMonotonicNs(): CheckFree<NoThrow<UInt64>>;
export declare function pwriteSync(
  fd: Int32,
  src: Uint8Array,
  offset: Int32,
  length: Int32,
  position: UInt64,
): NoThrow<Int32>;
export declare function posixFsyncRaw(fd: Int32, fullSync: Int32): NoThrow<Int32>;
export declare function posixRenameNoReplaceRaw(oldPath: string, newPath: string): NoThrow<Int32>;
export declare function posixCloneFileRaw(srcPath: string, dstPath: string): NoThrow<Int32>;
export declare function posixOpenatRaw(
  dirFd: Int32,
  relPath: string,
  flags: Int32,
  mode: Int32,
): NoThrow<Int32>;
export declare function posixUnlinkatRaw(
  dirFd: Int32,
  relPath: string,
  flags: Int32,
): NoThrow<Int32>;
export declare function posixMkdiratRaw(dirFd: Int32, relPath: string, mode: Int32): NoThrow<Int32>;
export declare function posixRenameRaw(oldPath: string, newPath: string): NoThrow<Int32>;
export declare function posixFstatIsFifoRaw(fd: Int32): NoThrow<Int32>;
export declare function posixLstatModeUidRaw(
  path: string,
  outModeUid2: Uint32Array,
): NoThrow<Int32>;
export declare function posixPipeCloexecRaw(): NoThrow<UInt64>;
export declare function posixWritev2Raw(
  fd: Int32,
  a: Uint8Array,
  aOff: Int32,
  aLen: Int32,
  b: Uint8Array,
  bOff: Int32,
  bLen: Int32,
): NoThrow<Int32>;
export declare function posixSetsockoptTimevalMsRaw(
  fd: Int32,
  kind: Int32,
  timeoutMs: Int32,
): NoThrow<Int32>;
export declare function posixStatfsRaw(fd: Int32, out4F64: Float64Array): NoThrow<Int32>;
export declare function posixFstatatRaw(
  dirFd: Int32,
  relPath: string,
  out3F64: Float64Array,
): NoThrow<Int32>;
export declare function posixFchmodatRaw(
  dirFd: Int32,
  relPath: string,
  mode: Int32,
): NoThrow<Int32>;
export declare function posixFchmodRaw(fd: Int32, mode: Int32): NoThrow<Int32>;
export declare function posixLinkatRaw(
  oldDirFd: Int32,
  oldRel: string,
  newDirFd: Int32,
  newRel: string,
  flags: Int32,
): NoThrow<Int32>;
/** Enumerates entries of pinned directory `dirFd` via `dup` + `fdopendir` + `rewinddir` + `readdir` + single `closedir`, skipping `.` and `..`. Writes `[kindByte, ...nameUtf8, 0]` records (`0=unknown, 1=file, 2=dir, 3=symlink, 4=other`) into `dst`. When `dst.length === 0`, probes required byte length `>= 0`; returns bytes written, `-ERANGE` if `0 < dst.length < required`, or `-errno`. */
export declare function posixReaddirFdRaw(dirFd: Int32, dst: Uint8Array): NoThrow<Int32>;
export declare function posixRenameatRaw(
  oldDirFd: Int32,
  oldRel: string,
  newDirFd: Int32,
  newRel: string,
): NoThrow<Int32>;
export declare function posixSpawnDup2Raw(
  program: string,
  argvNul: Uint8Array,
  argvCount: Int32,
  envNul: Uint8Array,
  envCount: Int32,
  dupPairs: Int32Array,
  pairCount: Int32,
): NoThrow<Int32>;
export declare function posixOpenptRaw(): NoThrow<UInt64>;

/** Direct OS `process.env` primitives that always bypass compile-time
 * `stdlibOverrides.env` hooks. Use inside a custom `process.env` override
 * module (such as a CART-backed provider) to bootstrap from and write through
 * to POSIX/Win32 `environ` without recursion. Under Node.js, delegates
 * directly to `process.env`. */
export declare function rawEnvGet(name: string): string | undefined;
export declare function rawEnvSet(name: string, value: string): void;
export declare function rawEnvUnset(name: string): void;
export declare function rawEnvPairs(): string[];

/** Direct runtime `JSON.parse` / `JSON.stringify` escape hatches that always
 * bypass compile-time `stdlibOverrides` (`libSymbols` / `json` / `hooks`) so
 * a custom JSON override module (such as `@axe.sc/json-sts`) can fall back to
 * the underlying C runtime implementation without recursion. */
export declare function rawJsonParse(text: string): unknown;
export declare function rawJsonStringify(
  value: unknown,
  replacer?: unknown,
  space?: unknown,
): unknown;
