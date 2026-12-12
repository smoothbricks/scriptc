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
import { readSync, writeSync } from "node:fs";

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

export function copyFdRange(inFd, inOffset, outFd, length) {
  if (!Number.isInteger(inFd) || inFd < 0 || inFd > 2147483647)
    throw new RangeError(`The value of "fd" is out of range. Received ${inFd}`);
  if (!Number.isInteger(inOffset) || inOffset < 0 || inOffset > 9007199254740991)
    throw new RangeError(`The value of "inOffset" is out of range. Received ${inOffset}`);
  if (!Number.isInteger(outFd) || outFd < 0 || outFd > 2147483647)
    throw new RangeError(`The value of "fd" is out of range. Received ${outFd}`);
  if (!Number.isInteger(length) || length < 0 || length > 9007199254740991)
    throw new RangeError(`The value of "length" is out of range. Received ${length}`);
  if (length === 0) return 0;
  const buf = new Uint8Array(Math.min(length, 65536));
  let pos = inOffset;
  let remaining = length;
  let total = 0;
  while (remaining > 0) {
    const want = Math.min(remaining, buf.length);
    const got = readSync(inFd, buf, 0, want, pos);
    if (got === 0) break;
    let at = 0;
    while (at < got) {
      at += writeSync(outFd, buf, at, got - at);
    }
    pos += got;
    total += got;
    remaining -= got;
  }
  return total;
}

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
