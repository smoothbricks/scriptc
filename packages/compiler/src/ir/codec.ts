/* The IR's binary encoding: the fields of every node and record, by name in
 * the order ir.ts declares them (codec.generated.ts), written without field
 * names or JSON structure.
 *
 * - A length, a union's member or arm index and a string reference are
 *   unsigned varints (7 bits per byte, low bits first).
 * - A number is one byte, 0 for an integer in the int32 range other than
 *   -0, followed by its zigzag varint, or 1 followed by its IEEE 754 bytes
 *   (little-endian), which keep NaN, the infinities and -0.
 * - A string is a varint: 0 for a new string, which also gives it the next
 *   index in the string table, otherwise one more than the index of a
 *   string the encoding already has. A new string's bytes follow, after a
 *   varint of twice their count: plus one when they are UTF-16LE code units
 *   (a string with a lone surrogate, which UTF-8 cannot spell), else UTF-8.
 * - A boolean is one byte.
 * - A field that can be absent or null starts with a byte: 0 absent, then 1
 *   for null and 2 for a value when both are possible, otherwise 1 for a
 *   value.
 *
 * An encoding starts with MAGIC and IR_CODEC_LAYOUT, a digest of the
 * generated coders, so a reader refuses bytes that other coders wrote. Decoded objects carry their fields in
 * declaration order, with absent optional fields left out; an object read
 * back has the key order of the object written when IrWriter.inOrder held. */
import type { IrFunction, IrModule } from "./ir.js";
import {
  IR_CODEC_LAYOUT,
  decodeIrFunction,
  decodeIrModule,
  encodeIrFunction,
  encodeIrModule,
} from "./codec.generated.js";

/** The first bytes of an encoding: "SCIR". */
const MAGIC = [0x53, 0x43, 0x49, 0x52];

/** Whether `value` has a surrogate code unit without its pair. */
function loneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
    if (unit > 0xdbff || next < 0xdc00 || next > 0xdfff) return true;
    index++;
  }
  return false;
}

/** A source-path prefix and the spelling it is written as. */
export interface IrFileRoot {
  from: string;
  to: string;
}

function relocateFile(value: string, roots: readonly IrFileRoot[]): string {
  for (const { from, to } of roots)
    if (value.startsWith(from)) return to + value.slice(from.length);
  return value;
}

export class IrWriter {
  private bytes = Buffer.allocUnsafe(1 << 16);
  private size = 0;
  private readonly strings = new Map<string, number>();
  private nextStringId = 0;
  /** Maximum string length (UTF-16 units) interned in `this.strings`.
   * Defaults to unlimited so `written()` reports every string written;
   * binary cache writers that never call `written()` set this to `0` or
   * `256` to avoid hashing multi-kilobyte LLVM IR definitions twice. */
  maxInternLength = 0x7fffffff;
  /** The values of the string fields named `file` written so far. */
  readonly files = new Set<string>();
  private readonly scratch = Buffer.allocUnsafe(8);
  /** How source-path fields are respelled as they are written, so a file
   * does not embed the directory the writer's compiler was installed in. */
  private readonly fileRoots: readonly IrFileRoot[];

  constructor(fileRoots: readonly IrFileRoot[] = []) {
    this.fileRoots = fileRoots;
  }
  /** Whether every object written so far reads back with its own key order
   * (`keys`). False once one held a key its type does not declare, or its
   * keys in another order than the declaration's. */
  inOrder = true;
  /** True during content digesting (`functionDigest`), where bytes are hashed
   * directly into (hA, hB) without buffer writes, string-table interning, or
   * file-set tracking. */
  digestOnly = false;
  private hA = 0x811c9dc5 | 0;
  private hB = 0x050c5d1f | 0;
  private hLen = 0;
  private lastFileRaw: string | null = null;
  private lastFileA = 0;
  private lastFileB = 0;
  private lastFileLen = 0;

  private mixByte(b: number): void {
    const v = b & 0xff;
    this.hA = Math.imul(this.hA ^ v, 0x01000193);
    this.hB = Math.imul(this.hB ^ v, 0x5bd1e995);
    this.hLen++;
  }

  private mixU32(v: number): void {
    const u = v | 0;
    let a = this.hA;
    let b = this.hB;
    const b0 = u & 0xff;
    a = Math.imul(a ^ b0, 0x01000193);
    b = Math.imul(b ^ b0, 0x5bd1e995);
    const b1 = (u >>> 8) & 0xff;
    a = Math.imul(a ^ b1, 0x01000193);
    b = Math.imul(b ^ b1, 0x5bd1e995);
    const b2 = (u >>> 16) & 0xff;
    a = Math.imul(a ^ b2, 0x01000193);
    b = Math.imul(b ^ b2, 0x5bd1e995);
    const b3 = (u >>> 24) & 0xff;
    a = Math.imul(a ^ b3, 0x01000193);
    b = Math.imul(b ^ b3, 0x5bd1e995);
    this.hA = a;
    this.hB = b;
    this.hLen += 4;
  }

  /** Notes an object's own keys against its type's declared fields. The
   * decoder builds an object with its fields in declaration order, so an
   * object whose keys come in another order, or include one the type does
   * not declare, does not read back as it was. */
  keys(own: readonly string[], declared: readonly string[]): void {
    if (!this.inOrder) return;
    let at = 0;
    for (const key of own) {
      while (at < declared.length && declared[at] !== key) at++;
      if (at === declared.length) {
        this.inOrder = false;
        return;
      }
      at++;
    }
  }

  private reserve(count: number): void {
    if (this.size + count <= this.bytes.length) return;
    let capacity = this.bytes.length * 2;
    while (capacity < this.size + count) capacity *= 2;
    const grown = Buffer.allocUnsafe(capacity);
    this.bytes.copy(grown, 0, 0, this.size);
    this.bytes = grown;
  }

  byte(value: number): void {
    if (this.digestOnly) {
      this.mixByte(value);
      return;
    }
    this.reserve(1);
    this.bytes[this.size++] = value;
  }

  /** A non-negative integer below 2^53. */
  length(value: number): void {
    if (this.digestOnly) {
      if (value < 0x80) {
        this.mixByte(value);
        return;
      }
      if (value <= 0xffffffff) {
        let v = value >>> 0;
        let a = this.hA;
        let b = this.hB;
        let n = this.hLen;
        while (v >= 0x80) {
          const byte = (v & 0x7f) | 0x80;
          a = Math.imul(a ^ byte, 0x01000193);
          b = Math.imul(b ^ byte, 0x5bd1e995);
          n++;
          v >>>= 7;
        }
        a = Math.imul(a ^ v, 0x01000193);
        b = Math.imul(b ^ v, 0x5bd1e995);
        this.hA = a;
        this.hB = b;
        this.hLen = n + 1;
        return;
      }
      while (value >= 0x80) {
        const next = Math.floor(value / 0x80);
        this.mixByte(value - next * 0x80 + 0x80);
        value = next;
      }
      this.mixByte(value);
      return;
    }
    this.reserve(8);
    if (value <= 0xffffffff) {
      let v = value >>> 0;
      while (v >= 0x80) {
        this.bytes[this.size++] = (v & 0x7f) | 0x80;
        v >>>= 7;
      }
      this.bytes[this.size++] = v;
      return;
    }
    while (value >= 0x80) {
      const next = Math.floor(value / 0x80);
      this.bytes[this.size++] = value - next * 0x80 + 0x80;
      value = next;
    }
    this.bytes[this.size++] = value;
  }

  bool(value: boolean): void {
    this.byte(value ? 1 : 0);
  }

  num(value: number): void {
    if ((value | 0) === value && (value !== 0 || 1 / value > 0)) {
      this.byte(0);
      this.length(value < 0 ? -value * 2 - 1 : value * 2);
      return;
    }
    this.byte(1);
    this.scratch.writeDoubleLE(value, 0);
    if (this.digestOnly) {
      let a = this.hA;
      let b = this.hB;
      const s = this.scratch;
      for (let i = 0; i < 8; i++) {
        const byte = s[i]!;
        a = Math.imul(a ^ byte, 0x01000193);
        b = Math.imul(b ^ byte, 0x5bd1e995);
      }
      this.hA = a;
      this.hB = b;
      this.hLen += 8;
      return;
    }
    this.reserve(8);
    this.scratch.copy(this.bytes, this.size, 0, 8);
    this.size += 8;
  }

  str(value: string): void {
    if (this.digestOnly) {
      const len = value.length;
      this.mixU32(len);
      if (len === 0) return;
      let a = this.hA;
      let b = this.hB;
      for (let i = 0; i < len; i++) {
        const c = value.charCodeAt(i);
        const lo = c & 0xff;
        a = Math.imul(a ^ lo, 0x01000193);
        b = Math.imul(b ^ lo, 0x5bd1e995);
        if (c > 0xff) {
          const hi = (c >>> 8) & 0xff;
          a = Math.imul(a ^ hi, 0x01000193);
          b = Math.imul(b ^ hi, 0x5bd1e995);
        }
      }
      this.hA = a;
      this.hB = b;
      this.hLen += len;
      return;
    }
    const len = value.length;
    if (len <= this.maxInternLength) {
      const known = this.strings.get(value);
      if (known !== undefined) {
        this.length(known + 1);
        return;
      }
      this.strings.set(value, this.nextStringId++);
    } else {
      this.nextStringId++;
    }
    this.length(0);
    if (len === 0) {
      this.length(0);
      return;
    }
    if (len >= 32) {
      const utf8 = Buffer.byteLength(value, "utf8");
      if (utf8 === len) {
        // Pure ASCII: zero-loop bulk memcpy in both native scriptc and Node.
        this.length(len * 2);
        this.reserve(len);
        this.bytes.write(value, this.size, len, "utf8");
        this.size += len;
        return;
      }
      // UTF-8 cannot spell a lone surrogate, so a string with one is written
      // as its UTF-16 code units.
      const units = loneSurrogate(value);
      const count = units ? len * 2 : utf8;
      this.length(count * 2 + (units ? 1 : 0));
      this.reserve(count);
      if (units) this.bytes.write(value, this.size, count, "utf16le");
      else this.bytes.write(value, this.size, count, "utf8");
      this.size += count;
      return;
    }
    const savedSize = this.size;
    this.length(len * 2);
    this.reserve(len);
    const buf = this.bytes;
    let off = this.size;
    let i = 0;
    for (; i < len; i++) {
      const c = value.charCodeAt(i);
      if (c >= 0x80) break;
      buf[off++] = c;
    }
    if (i === len) {
      this.size = off;
      return;
    }
    this.size = savedSize;
    const utf8 = Buffer.byteLength(value, "utf8");
    // UTF-8 cannot spell a lone surrogate, so a string with one is written
    // as its UTF-16 code units.
    const units = utf8 !== len && loneSurrogate(value);
    const count = units ? len * 2 : utf8;
    this.length(count * 2 + (units ? 1 : 0));
    this.reserve(count);
    if (units) this.bytes.write(value, this.size, count, "utf16le");
    else this.bytes.write(value, this.size, count, "utf8");
    this.size += count;
  }

  /** What the encoding could not write, such as a node whose kind its
   * union does not declare, or null. Such an encoding does not decode. */
  refused: string | null = null;

  /** Notes that `what` could not be written (`refused`). */
  refuse(what: string): void {
    this.inOrder = false;
    this.refused ??= what;
  }

  /** A string field named `file`: a source file the encoding names. */
  file(value: string): void {
    if (this.digestOnly) {
      if (value !== this.lastFileRaw) {
        const mapped = this.fileRoots.length === 0 ? value : relocateFile(value, this.fileRoots);
        const len = mapped.length;
        let fa = 0x811c9dc5 | 0;
        let fb = 0x050c5d1f | 0;
        for (let i = 0; i < len; i++) {
          const c = mapped.charCodeAt(i);
          const lo = c & 0xff;
          fa = Math.imul(fa ^ lo, 0x01000193);
          fb = Math.imul(fb ^ lo, 0x5bd1e995);
          if (c > 0xff) {
            const hi = (c >>> 8) & 0xff;
            fa = Math.imul(fa ^ hi, 0x01000193);
            fb = Math.imul(fb ^ hi, 0x5bd1e995);
          }
        }
        this.lastFileRaw = value;
        this.lastFileA = fa;
        this.lastFileB = fb;
        this.lastFileLen = len;
      }
      this.mixU32(this.lastFileLen);
      this.mixU32(this.lastFileA);
      this.mixU32(this.lastFileB);
      return;
    }
    const mapped = this.fileRoots.length === 0 ? value : relocateFile(value, this.fileRoots);
    this.files.add(mapped);
    this.str(mapped);
  }

  /** Raw bytes, after their count. */
  blob(bytes: Uint8Array): void {
    if (this.digestOnly) {
      const len = bytes.length;
      this.mixU32(len);
      let a = this.hA;
      let b = this.hB;
      for (let i = 0; i < len; i++) {
        const byte = bytes[i]!;
        a = Math.imul(a ^ byte, 0x01000193);
        b = Math.imul(b ^ byte, 0x5bd1e995);
      }
      this.hA = a;
      this.hB = b;
      this.hLen += len;
      return;
    }
    this.length(bytes.length);
    this.reserve(bytes.length);
    this.bytes.set(bytes, this.size);
    this.size += bytes.length;
  }

  /** The strings written so far, each once, in the order first written. */
  written(): IterableIterator<string> {
    return this.strings.keys();
  }

  /** Starts a new encoding in the same buffer. */
  reset(): void {
    this.size = 0;
    if (this.strings.size > 0) this.strings.clear();
    this.nextStringId = 0;
    this.maxInternLength = 0x7fffffff;
    if (this.files.size > 0) this.files.clear();
    this.inOrder = true;
    this.digestOnly = false;
    this.refused = null;
    this.hA = 0x811c9dc5 | 0;
    this.hB = 0x050c5d1f | 0;
    this.hLen = 0;
  }

  /** Formats the streaming digest accumulated in `digestOnly` mode. */
  finishDigest(): string {
    if (this.refused !== null) throw new Error(`IR codec: cannot encode a ${this.refused}`);
    const hexA = (this.hA >>> 0).toString(16).padStart(8, "0");
    const hexB = (this.hB >>> 0).toString(16).padStart(8, "0");
    return `${this.hLen}:${hexA}${hexB}`;
  }

  /** The bytes written so far. Throws when the encoding refused a value. */
  finish(): Buffer {
    if (this.refused !== null) throw new Error(`IR codec: cannot encode a ${this.refused}`);
    return this.bytes.subarray(0, this.size);
  }
}

export class IrReader {
  private offset = 0;
  private readonly strings: string[] = [];
  /** The last presence byte `tag` read. */
  lastTag = 0;

  constructor(private readonly bytes: Buffer) {}

  private fail(what: string): never {
    throw new Error(`IR codec: ${what} at byte ${this.offset}`);
  }

  byte(): number {
    if (this.offset >= this.bytes.length) this.fail("unexpected end");
    return this.bytes[this.offset++]!;
  }

  length(): number {
    let value = 0;
    let scale = 1;
    for (;;) {
      const byte = this.byte();
      value += (byte % 0x80) * scale;
      if (byte < 0x80) return value;
      scale *= 0x80;
      if (scale > 2 ** 56) this.fail("varint too long");
    }
  }

  bool(): boolean {
    return this.byte() !== 0;
  }

  num(): number {
    const tag = this.byte();
    if (tag === 0) {
      const zigzag = this.length();
      return zigzag % 2 === 0 ? zigzag / 2 : -(zigzag + 1) / 2;
    }
    if (tag !== 1) this.fail("invalid number tag");
    if (this.offset + 8 > this.bytes.length) this.fail("unexpected end");
    const value = this.bytes.readDoubleLE(this.offset);
    this.offset += 8;
    return value;
  }

  str(): string {
    const reference = this.length();
    if (reference > 0) {
      const known = this.strings[reference - 1];
      if (known === undefined) this.fail("invalid string reference");
      return known;
    }
    const spelled = this.length();
    const count = Math.floor(spelled / 2);
    if (this.offset + count > this.bytes.length) this.fail("unexpected end");
    const value =
      spelled % 2 === 0
        ? this.bytes.toString("utf8", this.offset, this.offset + count)
        : this.bytes.toString("utf16le", this.offset, this.offset + count);
    this.offset += count;
    this.strings.push(value);
    return value;
  }

  /** Raw bytes blob wrote, as a view of the bytes read. */
  blob(): Buffer {
    const count = this.length();
    if (this.offset + count > this.bytes.length) this.fail("unexpected end");
    const out = this.bytes.subarray(this.offset, this.offset + count);
    this.offset += count;
    return out;
  }

  /** A presence byte below `limit`, kept in lastTag. */
  tag(limit: number, where: string): number {
    const tag = this.byte();
    if (tag >= limit) this.fail(`invalid presence byte for ${where}`);
    this.lastTag = tag;
    return tag;
  }

  /** Whether every byte was read. */
  done(): boolean {
    return this.offset === this.bytes.length;
  }
}

function header(w: IrWriter): void {
  for (const byte of MAGIC) w.byte(byte);
  w.str(IR_CODEC_LAYOUT);
}

function readHeader(r: IrReader): void {
  for (const byte of MAGIC) if (r.byte() !== byte) throw new Error("IR codec: not an IR encoding");
  const layout = r.str();
  if (layout !== IR_CODEC_LAYOUT)
    throw new Error(
      `IR codec: the encoding has layout ${layout}, this compiler reads ${IR_CODEC_LAYOUT}`,
    );
}

/** Whether `bytes` start like an encoding this module writes. */
export function isIrEncoding(bytes: Uint8Array): boolean {
  return MAGIC.every((byte, index) => bytes[index] === byte);
}

export function encodeModuleBinary(mod: IrModule): Buffer {
  const w = new IrWriter();
  header(w);
  encodeIrModule(w, mod);
  return w.finish();
}

export function decodeModuleBinary(bytes: Buffer): IrModule {
  const r = new IrReader(bytes);
  readHeader(r);
  const mod = decodeIrModule(r);
  if (!r.done()) throw new Error("IR codec: bytes after the module");
  return mod;
}

export function encodeFunctionBinary(fn: IrFunction): Buffer {
  const w = new IrWriter();
  header(w);
  encodeIrFunction(w, fn);
  return w.finish();
}

/** The writer encodeFunctionInOrder reuses: its result is a copy. */
const inOrderWriter = new IrWriter();

/** `fn`'s encoding when it reads back as `fn` is, every object with its
 * own key order (IrWriter.inOrder), or null. */
export function encodeFunctionInOrder(fn: IrFunction): Buffer | null {
  return encodeFunctionStrings(fn)?.bytes ?? null;
}

/** encodeFunctionInOrder's encoding of `fn`, with the strings it holds,
 * each once, and the files its fields named `file` hold (IrWriter.file), or
 * null. */
export function encodeFunctionStrings(fn: IrFunction): {
  readonly bytes: Buffer;
  readonly strings: readonly string[];
  readonly files: readonly string[];
} | null {
  const w = inOrderWriter;
  w.reset();
  header(w);
  encodeIrFunction(w, fn);
  // An encoding that refused a value is not in order either.
  return w.inOrder
    ? { bytes: Buffer.from(w.finish()), strings: [...w.written()], files: [...w.files] }
    : null;
}

/** A 64-bit digest of `fn`'s content, the same for functions whose fields
 * hold the same values in any key order, with the byte count of the
 * content it covers. It covers the binary encoding, or the JSON text when
 * the encoder refuses a value (IrWriter.refuse). */
export function functionDigest(fn: IrFunction): string {
  const w = inOrderWriter;
  w.reset();
  // functionDigest ignores object key order and needs neither string-table
  // interning nor file-set tracking; disabling both skips Object.keys(v)
  // allocations and per-string Map hashing across every encoded IR node.
  w.inOrder = false;
  w.digestOnly = true;
  encodeIrFunction(w, fn);
  if (w.refused === null) return w.finishDigest();
  return `json:${bytesDigest(Buffer.from(JSON.stringify(fn), "utf8"))}`;
}

const CACHED_FUNCTION_DIGESTS_MAX = 65536;
const cachedFunctionDigests = new Map<IrFunction, string>();

/** Pre-seeds `cachedFunctionDigests` for `fn` (e.g. when decoded from a
 * unit-reuse record whose digest is already known). */
export function seedFunctionDigest(fn: IrFunction, digest: string): void {
  if (cachedFunctionDigests.size >= CACHED_FUNCTION_DIGESTS_MAX) cachedFunctionDigests.clear();
  cachedFunctionDigests.set(fn, digest);
}

/** Returns the pre-seeded or previously cached digest of `fn` without hashing. */
export function peekFunctionDigest(fn: IrFunction): string | undefined {
  return cachedFunctionDigests.get(fn);
}

/** Releases all entries in `codec.ts` caches and resets reusable writer
 * scratch tables so RC/GC can reclaim dead IR functions/strings across embed sessions. */
export function clearCodecWeakMaps(): void {
  cachedFunctionDigests.clear();
  inOrderWriter.reset();
}

/** Memoized `functionDigest(fn)` for immutable post-prepare `IrFunction`s
 * (backend analyses and emit cache). Callers that mutate `fn` in place must
 * continue to call `functionDigest(fn)` directly. */
export function functionDigestCached(fn: IrFunction): string {
  const cached = cachedFunctionDigests.get(fn);
  if (cached !== undefined) return cached;
  const digest = functionDigest(fn);
  if (cachedFunctionDigests.size >= CACHED_FUNCTION_DIGESTS_MAX) cachedFunctionDigests.clear();
  cachedFunctionDigests.set(fn, digest);
  return digest;
}

/** Two 32-bit multiply-xor lanes over `bytes`, FNV-1a's and one with
 * another offset and MurmurHash2's multiplier, and the byte count. */
function bytesDigest(bytes: Uint8Array): string {
  let a = 0x811c9dc5 | 0;
  let b = 0x050c5d1f | 0;
  const len = bytes.length | 0;
  let i = 0;
  const end4 = len - 3;
  for (; i < end4; i += 4) {
    const b0 = bytes[i]!;
    a = Math.imul(a ^ b0, 0x01000193);
    b = Math.imul(b ^ b0, 0x5bd1e995);
    const b1 = bytes[i + 1]!;
    a = Math.imul(a ^ b1, 0x01000193);
    b = Math.imul(b ^ b1, 0x5bd1e995);
    const b2 = bytes[i + 2]!;
    a = Math.imul(a ^ b2, 0x01000193);
    b = Math.imul(b ^ b2, 0x5bd1e995);
    const b3 = bytes[i + 3]!;
    a = Math.imul(a ^ b3, 0x01000193);
    b = Math.imul(b ^ b3, 0x5bd1e995);
  }
  for (; i < len; i++) {
    const byte = bytes[i]!;
    a = Math.imul(a ^ byte, 0x01000193);
    b = Math.imul(b ^ byte, 0x5bd1e995);
  }
  const hex = (lane: number): string => (lane >>> 0).toString(16).padStart(8, "0");
  return `${len}:${hex(a)}${hex(b)}`;
}

export function decodeFunctionBinary(bytes: Buffer): IrFunction {
  const r = new IrReader(bytes);
  readHeader(r);
  const fn = decodeIrFunction(r);
  if (!r.done()) throw new Error("IR codec: bytes after the function");
  return fn;
}
