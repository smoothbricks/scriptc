/** Minimal zero-dependency static-tier VO1 kernel for `embed_lower_vo1.gen.ts`.
 *
 * Implements the exact static read/verify/write primitives required by the
 * generated `@axe.sc/vo` static codec (`EmbedLowerRequest` / `EmbedLowerMeta`),
 * keeping `_fork/scriptc` self-contained and 100% self-hostable under `scriptc`. */
import type { Int32, NoThrow } from "@scriptc/types";

export type { Int32, NoThrow };

const STATIC_GERMAN_SLOT: Int32 = 16;
const STATIC_INLINE_MAX: Int32 = 12;
const STATIC_TAG_VAR: Int32 = 1;
const STATIC_TAG_CAS: Int32 = 2;
const STATIC_TAG_MSG: Int32 = 3;

export type Utf8Validator = (bytes: Uint8Array) => boolean;

/** Kept for generated static codec re-export compatibility. */
export function useNativeUtf8Validation(_valid: Utf8Validator): void {}

/** Population count of a 32-bit integer (SWAR). */
export function popcount32(v: Int32): NoThrow<Int32> {
  let x: Int32 = v | 0;
  x = (x - ((x >>> 1) & 0x55555555)) | 0;
  x = ((x & 0x33333333) + ((x >>> 2) & 0x33333333)) | 0;
  return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) | 0;
}

/** Signed 32-bit little-endian load in pure Int32. */
export function staticI32At(vo: Uint8Array, at: Int32): NoThrow<Int32> {
  if (at < 0 || ((at + 3) | 0) >= (vo.length | 0)) return 0;
  return (
    (vo[at]! |
      (vo[(at + 1) | 0]! << 8) |
      (vo[(at + 2) | 0]! << 16) |
      (vo[(at + 3) | 0]! << 24)) |
    0
  );
}

/** Signed 32-bit little-endian load. */
export function i32At(vo: Uint8Array, at: number): NoThrow<Int32> {
  return staticI32At(vo, at | 0);
}

/** Unsigned 32-bit little-endian load. */
export function u32At(vo: Uint8Array, at: number): NoThrow<number> {
  return staticI32At(vo, at | 0) >>> 0;
}

/** Unsigned 64-bit little-endian load. */
export function u64At(vo: Uint8Array, at: number): bigint {
  const a: Int32 = at | 0;
  return BigInt(u32At(vo, a)) | (BigInt(u32At(vo, (a + 4) | 0)) << 32n);
}

/** Byte offset of a verified German slot's payload in `vo`. */
export function staticSlotBody(vo: Uint8Array, slot: Int32, origin: Int32): NoThrow<Int32> {
  const len: Int32 = staticI32At(vo, slot);
  return len <= STATIC_INLINE_MAX
    ? (slot + 4) | 0
    : (origin + staticI32At(vo, (slot + 8) | 0)) | 0;
}

/** Borrows a German slot's payload bytes out of `vo`. */
export function slotBytes(vo: Uint8Array, slot: number, origin: number): Uint8Array {
  const s: Int32 = slot | 0;
  const o: Int32 = origin | 0;
  const len = u32At(vo, s);
  const start =
    len <= STATIC_INLINE_MAX
      ? (s + 4) | 0
      : u32At(vo, (s + 12) | 0) === STATIC_TAG_MSG
        ? u32At(vo, (20 + Math.imul(staticI32At(vo, (s + 8) | 0), 8)) | 0)
        : (o + staticI32At(vo, (s + 8) | 0)) | 0;
  return vo.subarray(start, start + len);
}

/** Materializes a verified UTF-8 German slot as a JS string. */
export function slotStr(vo: Uint8Array, slot: number, origin: number): string {
  const s: Int32 = slot | 0;
  const o: Int32 = origin | 0;
  const len = u32At(vo, s);
  if (len === 0) return "";
  const start =
    len <= STATIC_INLINE_MAX
      ? (s + 4) | 0
      : u32At(vo, (s + 12) | 0) === STATIC_TAG_MSG
        ? u32At(vo, (20 + Math.imul(staticI32At(vo, (s + 8) | 0), 8)) | 0)
        : (o + staticI32At(vo, (s + 8) | 0)) | 0;
  return Buffer.from(vo.buffer, vo.byteOffset + start, len).toString("utf8");
}

function utf8EqAtSlow(vo: Uint8Array, at: Int32, len: Int32, literal: string): boolean {
  let i: Int32 = at;
  const end: Int32 = (at + len) | 0;
  const slen: Int32 = literal.length | 0;
  if (at < 0 || len < 0 || end > (vo.length | 0)) return false;
  for (let c: Int32 = 0; c < slen; c = (c + 1) | 0) {
    let cp: Int32 = literal.charCodeAt(c) | 0;
    if (cp >= 0xd800 && cp <= 0xdbff && ((c + 1) | 0) < slen) {
      const low: Int32 = literal.charCodeAt((c + 1) | 0) | 0;
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = (0x10000 + (((cp - 0xd800) | 0) << 10) + ((low - 0xdc00) | 0)) | 0;
        c = (c + 1) | 0;
      }
    }
    if (cp < 0x80) {
      if (i >= end || (vo[i]! | 0) !== cp) return false;
      i = (i + 1) | 0;
    } else if (cp < 0x800) {
      if (((i + 1) | 0) >= end) return false;
      if ((vo[i]! | 0) !== (0xc0 | (cp >> 6)) || (vo[(i + 1) | 0]! | 0) !== (0x80 | (cp & 0x3f))) {
        return false;
      }
      i = (i + 2) | 0;
    } else if (cp < 0x10000) {
      if (((i + 2) | 0) >= end) return false;
      if (
        (vo[i]! | 0) !== (0xe0 | (cp >> 12)) ||
        (vo[(i + 1) | 0]! | 0) !== (0x80 | ((cp >> 6) & 0x3f)) ||
        (vo[(i + 2) | 0]! | 0) !== (0x80 | (cp & 0x3f))
      ) {
        return false;
      }
      i = (i + 3) | 0;
    } else {
      if (((i + 3) | 0) >= end) return false;
      if (
        (vo[i]! | 0) !== (0xf0 | (cp >> 18)) ||
        (vo[(i + 1) | 0]! | 0) !== (0x80 | ((cp >> 12) & 0x3f)) ||
        (vo[(i + 2) | 0]! | 0) !== (0x80 | ((cp >> 6) & 0x3f)) ||
        (vo[(i + 3) | 0]! | 0) !== (0x80 | (cp & 0x3f))
      ) {
        return false;
      }
      i = (i + 4) | 0;
    }
  }
  return i === end;
}

/** Compares a German UTF-8 slot against `literal` without allocating a string. */
export function slotEq(
  vo: Uint8Array,
  slotArg: number,
  originArg: number,
  literal: string,
): boolean {
  const slot: Int32 = slotArg | 0;
  const origin: Int32 = originArg | 0;
  const slen: Int32 = literal.length | 0;
  const vlen: Int32 = vo.length | 0;
  if (slot < 0 || ((slot + STATIC_GERMAN_SLOT) | 0) > vlen) return false;
  const len: Int32 = staticI32At(vo, slot);
  if (len === slen) {
    if (len === 0) return true;
    let start: Int32;
    let i: Int32 = 0;
    if (len <= STATIC_INLINE_MAX) {
      start = (slot + 4) | 0;
    } else {
      const c0: Int32 = literal.charCodeAt(0) | 0;
      const c1: Int32 = literal.charCodeAt(1) | 0;
      const c2: Int32 = literal.charCodeAt(2) | 0;
      const c3: Int32 = literal.charCodeAt(3) | 0;
      if (((c0 | c1 | c2 | c3) & ~0x7f) !== 0) return false;
      if (
        (vo[(slot + 4) | 0]! | 0) !== c0 ||
        (vo[(slot + 5) | 0]! | 0) !== c1 ||
        (vo[(slot + 6) | 0]! | 0) !== c2 ||
        (vo[(slot + 7) | 0]! | 0) !== c3
      ) {
        return false;
      }
      const off: Int32 = staticI32At(vo, (slot + 8) | 0);
      const tag: Int32 = staticI32At(vo, (slot + 12) | 0);
      if (tag === STATIC_TAG_MSG) {
        const eAt: Int32 = (20 + (off << 3)) | 0;
        if (off < 0 || eAt < 20 || ((eAt + 4) | 0) > vlen) return false;
        start = staticI32At(vo, eAt);
      } else {
        start = (origin + off) | 0;
      }
      i = 4;
    }
    if (start < 0 || len > ((vlen - start) | 0)) return false;
    for (; i < len; i = (i + 1) | 0) {
      const c: Int32 = literal.charCodeAt(i) | 0;
      if (c >= 0x80 || (vo[(start + i) | 0]! | 0) !== c) return false;
    }
    return true;
  }
  if (len < slen || len < 0 || len > Math.imul(slen, 3)) return false;
  if (len <= STATIC_INLINE_MAX) return utf8EqAtSlow(vo, (slot + 4) | 0, len, literal);
  const off: Int32 = staticI32At(vo, (slot + 8) | 0);
  const tag: Int32 = staticI32At(vo, (slot + 12) | 0);
  const resolvedStart: Int32 =
    tag === STATIC_TAG_MSG ? staticI32At(vo, (20 + (off << 3)) | 0) : (origin + off) | 0;
  return utf8EqAtSlow(vo, resolvedStart, len, literal);
}

/** Strict RFC 3629 canonical UTF-8 validation over `vo[at..at+len)`. */
export function validUtf8Scan(vo: Uint8Array, at: number, len: number): boolean {
  const a: Int32 = at | 0;
  const n: Int32 = len | 0;
  const vlen: Int32 = vo.length | 0;
  if (a < 0 || n < 0 || a > vlen || n > ((vlen - a) | 0)) return false;
  if (n === 0) return true;
  let i: Int32 = a;
  const end: Int32 = (a + n) | 0;
  while (((i + 8) | 0) <= end) {
    if (
      ((vo[i]! |
        vo[(i + 1) | 0]! |
        vo[(i + 2) | 0]! |
        vo[(i + 3) | 0]! |
        vo[(i + 4) | 0]! |
        vo[(i + 5) | 0]! |
        vo[(i + 6) | 0]! |
        vo[(i + 7) | 0]!) &
        0x80) !==
      0
    ) {
      break;
    }
    i = (i + 8) | 0;
  }
  while (i < end) {
    const b0: Int32 = vo[i]! | 0;
    if (b0 < 0x80) {
      i = (i + 1) | 0;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (((i + 1) | 0) >= end) return false;
      const b1: Int32 = vo[(i + 1) | 0]! | 0;
      if ((b1 & 0xc0) !== 0x80) return false;
      i = (i + 2) | 0;
      continue;
    }
    if (b0 >= 0xe0 && b0 <= 0xef) {
      if (((i + 2) | 0) >= end) return false;
      const b1: Int32 = vo[(i + 1) | 0]! | 0;
      const b2: Int32 = vo[(i + 2) | 0]! | 0;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return false;
      if (b0 === 0xe0 && b1 < 0xa0) return false;
      if (b0 === 0xed && b1 >= 0xa0) return false;
      i = (i + 3) | 0;
      continue;
    }
    if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (((i + 3) | 0) >= end) return false;
      const b1: Int32 = vo[(i + 1) | 0]! | 0;
      const b2: Int32 = vo[(i + 2) | 0]! | 0;
      const b3: Int32 = vo[(i + 3) | 0]! | 0;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return false;
      if (b0 === 0xf0 && b1 < 0x90) return false;
      if (b0 === 0xf4 && b1 >= 0x90) return false;
      i = (i + 4) | 0;
      continue;
    }
    return false;
  }
  return true;
}

/** Whether every byte in `vo[from..to)` is zero. */
export function staticZeroSpan(vo: Uint8Array, from: Int32, to: Int32): boolean {
  if (from < 0 || to < from || to > (vo.length | 0)) return false;
  let i: Int32 = from;
  while (((i + 4) | 0) <= to) {
    if ((vo[i]! | vo[(i + 1) | 0]! | vo[(i + 2) | 0]! | vo[(i + 3) | 0]!) !== 0) return false;
    i = (i + 4) | 0;
  }
  while (i < to) {
    if ((vo[i]! | 0) !== 0) return false;
    i = (i + 1) | 0;
  }
  return true;
}

/** Verifies one German slot at `slotAt` relative to `origin`. */
export function staticCheckSlot(
  vo: Uint8Array,
  slotAt: Int32,
  origin: Int32,
  cursor: Int32,
  limit: Int32,
  isUtf8: boolean,
  cas: Int32,
  msg: boolean,
  residentSlots: boolean,
): Int32 {
  const len: Int32 = staticI32At(vo, slotAt);
  if (len >= 0 && len <= STATIC_INLINE_MAX) {
    const tailEnd: Int32 = (slotAt + STATIC_GERMAN_SLOT) | 0;
    for (let i: Int32 = (slotAt + 4 + len) | 0; i < tailEnd; i = (i + 1) | 0) {
      if (i < 0 || i >= (vo.length | 0)) return -1;
      if ((vo[i]! | 0) !== 0) return -1;
    }
    if (isUtf8 && !validUtf8Scan(vo, (slotAt + 4) | 0, len)) return -1;
    return cursor;
  }
  const tag: Int32 = staticI32At(vo, (slotAt + 12) | 0);
  if (tag === STATIC_TAG_CAS) {
    if (cas === 0 || (len >= 0 && len <= cas) || residentSlots) return -1;
    return cursor;
  }
  if (tag === STATIC_TAG_MSG) {
    if (!msg || residentSlots) return -1;
    return cursor;
  }
  if (tag !== STATIC_TAG_VAR) return -1;
  if (len < 0) return -1;
  if (cas > 0 && len > cas) return -1;
  const claimed: Int32 = staticI32At(vo, (slotAt + 8) | 0);
  if (claimed !== ((cursor - origin) | 0)) return -1;
  if (len > ((limit - cursor) | 0)) return -1;
  if (staticI32At(vo, (slotAt + 4) | 0) !== staticI32At(vo, cursor)) return -1;
  if (isUtf8 && !validUtf8Scan(vo, cursor, len)) return -1;
  return (cursor + len) | 0;
}

/** Verifies a dense `array<utf8>` or `array<bytes>` region at `start`. */
export function staticCheckSlotArray(
  vo: Uint8Array,
  origin: Int32,
  start: Int32,
  limit: Int32,
  isUtf8: boolean,
  cas: Int32,
  msg: boolean,
  residentSlots: boolean,
): Int32 {
  if (start < 0 || ((limit - start) | 0) < 8 || ((start + 8) | 0) > (vo.length | 0)) return -1;
  const count: Int32 = staticI32At(vo, start);
  const avail: Int32 = (limit - start - 8) | 0;
  if (count < 0 || count > avail >> 4) return -1;
  if (staticI32At(vo, (start + 4) | 0) !== 0) return -1;
  let slotAt: Int32 = (start + 8) | 0;
  let cursor: Int32 = (slotAt + ((count << 4) | 0)) | 0;
  for (let i: Int32 = 0; i < count; i = (i + 1) | 0) {
    cursor = staticCheckSlot(vo, slotAt, origin, cursor, limit, isUtf8, cas, msg, residentSlots);
    if (cursor < 0) return -1;
    slotAt = (slotAt + STATIC_GERMAN_SLOT) | 0;
  }
  return cursor;
}

/** Verifies a dense fixed-stride scalar or offset array at `start`. */
export function staticCheckScalarArray(
  vo: Uint8Array,
  start: Int32,
  limit: Int32,
  elemsAt: Int32,
  stride: Int32,
): Int32 {
  if (start < 0 || ((limit - start) | 0) < elemsAt) return -1;
  const count: Int32 = staticI32At(vo, start);
  const avail: Int32 = (limit - start - elemsAt) | 0;
  if (count < 0 || count * stride > avail) return -1;
  if (elemsAt > 4) {
    const padEnd: Int32 = (start + elemsAt) | 0;
    for (let i: Int32 = (start + 4) | 0; i < padEnd; i = (i + 1) | 0) {
      if (i < 0 || i >= (vo.length | 0)) return -1;
      if ((vo[i]! | 0) !== 0) return -1;
    }
  }
  return (start + elemsAt + Math.imul(count, stride)) | 0;
}

/** UTF-8 byte length of `text` with an ASCII fast path, or negated lone surrogate code unit. */
export function staticMeasureStr(text: string): Int32 {
  const len: Int32 = text.length | 0;
  let i: Int32 = 0;
  while (((i + 4) | 0) <= len) {
    const c0: Int32 = text.charCodeAt(i) | 0;
    const c1: Int32 = text.charCodeAt((i + 1) | 0) | 0;
    const c2: Int32 = text.charCodeAt((i + 2) | 0) | 0;
    const c3: Int32 = text.charCodeAt((i + 3) | 0) | 0;
    if (((c0 | c1 | c2 | c3) & ~0x7f) !== 0) break;
    i = (i + 4) | 0;
  }
  while (i < len) {
    const c: Int32 = text.charCodeAt(i) | 0;
    if (c >= 0x80) break;
    i = (i + 1) | 0;
  }
  if (i === len) return len;
  let total: Int32 = i;
  for (; i < len; i = (i + 1) | 0) {
    const first: Int32 = text.charCodeAt(i) | 0;
    if (first < 0x80) {
      total = (total + 1) | 0;
      continue;
    }
    let code: Int32 = first;
    if (first >= 0xd800 && first <= 0xdbff) {
      if (((i + 1) | 0) < len) {
        const second: Int32 = text.charCodeAt((i + 1) | 0) | 0;
        if (second >= 0xdc00 && second <= 0xdfff) {
          code = (0x10000 + (((first - 0xd800) | 0) << 10) + ((second - 0xdc00) | 0)) | 0;
          i = (i + 1) | 0;
        }
      }
    }
    if (code >= 0xd800 && code <= 0xdfff) return -code | 0;
    total = (total + (code < 0x800 ? 2 : code < 0x10000 ? 3 : 4)) | 0;
  }
  return total;
}

/** Writes well-formed UTF-8 bytes of `text` at `out[at..]` and returns bytes written. */
export function staticWriteStr(out: Uint8Array, at: Int32, text: string): Int32 {
  const len: Int32 = text.length | 0;
  let cursor: Int32 = at;
  let i: Int32 = 0;
  while (((i + 4) | 0) <= len) {
    const c0: Int32 = text.charCodeAt(i) | 0;
    const c1: Int32 = text.charCodeAt((i + 1) | 0) | 0;
    const c2: Int32 = text.charCodeAt((i + 2) | 0) | 0;
    const c3: Int32 = text.charCodeAt((i + 3) | 0) | 0;
    if (((c0 | c1 | c2 | c3) & ~0x7f) !== 0) break;
    out[cursor] = c0;
    out[(cursor + 1) | 0] = c1;
    out[(cursor + 2) | 0] = c2;
    out[(cursor + 3) | 0] = c3;
    cursor = (cursor + 4) | 0;
    i = (i + 4) | 0;
  }
  while (i < len) {
    const c: Int32 = text.charCodeAt(i) | 0;
    if (c >= 0x80) break;
    out[cursor] = c;
    cursor = (cursor + 1) | 0;
    i = (i + 1) | 0;
  }
  for (; i < len; i = (i + 1) | 0) {
    const first: Int32 = text.charCodeAt(i) | 0;
    if (first < 0x80) {
      out[cursor] = first;
      cursor = (cursor + 1) | 0;
      continue;
    }
    let code: Int32 = first;
    if (first >= 0xd800 && first <= 0xdbff) {
      const second: Int32 = text.charCodeAt((i + 1) | 0) | 0;
      code = (0x10000 + (((first - 0xd800) | 0) << 10) + ((second - 0xdc00) | 0)) | 0;
      i = (i + 1) | 0;
    }
    if (code < 0x800) {
      out[cursor] = 0xc0 | (code >> 6);
      out[(cursor + 1) | 0] = 0x80 | (code & 0x3f);
      cursor = (cursor + 2) | 0;
    } else if (code < 0x10000) {
      out[cursor] = 0xe0 | (code >> 12);
      out[(cursor + 1) | 0] = 0x80 | ((code >> 6) & 0x3f);
      out[(cursor + 2) | 0] = 0x80 | (code & 0x3f);
      cursor = (cursor + 3) | 0;
    } else {
      out[cursor] = 0xf0 | (code >> 18);
      out[(cursor + 1) | 0] = 0x80 | ((code >> 12) & 0x3f);
      out[(cursor + 2) | 0] = 0x80 | ((code >> 6) & 0x3f);
      out[(cursor + 3) | 0] = 0x80 | (code & 0x3f);
      cursor = (cursor + 4) | 0;
    }
  }
  return (cursor - at) | 0;
}

/** Pure-Int32 32-bit little-endian store where the caller hoisted the bounds check. */
export function staticPutU32Unchecked(out: Uint8Array, at: Int32, v: Int32): NoThrow<void> {
  out[at] = v & 0xff;
  out[(at + 1) | 0] = (v >> 8) & 0xff;
  out[(at + 2) | 0] = (v >> 16) & 0xff;
  out[(at + 3) | 0] = (v >> 24) & 0xff;
}

/** 32-bit little-endian store for a JS `number` field (`i32` / `u32`). */
export function staticPutU32Num(out: Uint8Array, at: Int32, value: number): NoThrow<void> {
  const v: Int32 = value | 0;
  out[at] = v & 0xff;
  out[(at + 1) | 0] = (v >> 8) & 0xff;
  out[(at + 2) | 0] = (v >> 16) & 0xff;
  out[(at + 3) | 0] = (v >> 24) & 0xff;
}

/** Whether `value` is in `[0, 2^64 - 1]`. */
export function staticCheckU64(value: bigint): NoThrow<boolean> {
  return value >= 0n && value <= 0xffff_ffff_ffff_ffffn;
}

/** 64-bit little-endian store from `bigint`. */
export function staticPut64(out: Uint8Array, at: Int32, value: bigint): NoThrow<void> {
  const low: Int32 = Number(value & 0xffff_ffffn) | 0;
  const high: Int32 = Number((value >> 32n) & 0xffff_ffffn) | 0;
  out[at] = low & 0xff;
  out[(at + 1) | 0] = (low >> 8) & 0xff;
  out[(at + 2) | 0] = (low >> 16) & 0xff;
  out[(at + 3) | 0] = (low >> 24) & 0xff;
  out[(at + 4) | 0] = high & 0xff;
  out[(at + 5) | 0] = (high >> 8) & 0xff;
  out[(at + 6) | 0] = (high >> 16) & 0xff;
  out[(at + 7) | 0] = (high >> 24) & 0xff;
}

/** Writes one validated `utf8` German slot into zeroed `out` at `slotAt`. */
export function staticWriteStrSlot(
  out: Uint8Array,
  slotAt: Int32,
  cursor: Int32,
  origin: Int32,
  text: string,
): Int32 {
  const strLen: Int32 = text.length | 0;
  if (strLen === 0 || slotAt < 0 || slotAt > (((out.length | 0) - 16) | 0)) return cursor;
  if (strLen <= STATIC_INLINE_MAX) {
    let i: Int32 = 0;
    const body: Int32 = (slotAt + 4) | 0;
    while (i < strLen) {
      const c: Int32 = text.charCodeAt(i) | 0;
      if (c >= 0x80) break;
      out[(body + i) | 0] = c;
      i = (i + 1) | 0;
    }
    if (i === strLen) {
      staticPutU32Unchecked(out, slotAt, strLen);
      return cursor;
    }
    for (let z: Int32 = 0; z < i; z = (z + 1) | 0) out[(body + z) | 0] = 0;
    const byteLen: Int32 = staticMeasureStr(text);
    staticPutU32Unchecked(out, slotAt, byteLen);
    if (byteLen <= STATIC_INLINE_MAX) {
      staticWriteStr(out, body, text);
      return cursor;
    }
    staticWriteStr(out, cursor, text);
    out[(slotAt + 4) | 0] = (out[cursor] ?? 0) | 0;
    out[(slotAt + 5) | 0] = (out[(cursor + 1) | 0] ?? 0) | 0;
    out[(slotAt + 6) | 0] = (out[(cursor + 2) | 0] ?? 0) | 0;
    out[(slotAt + 7) | 0] = (out[(cursor + 3) | 0] ?? 0) | 0;
    staticPutU32Unchecked(out, (slotAt + 8) | 0, (cursor - origin) | 0);
    staticPutU32Unchecked(out, (slotAt + 12) | 0, STATIC_TAG_VAR);
    return (cursor + byteLen) | 0;
  }
  const byteLen: Int32 = staticWriteStr(out, cursor, text);
  staticPutU32Unchecked(out, slotAt, byteLen);
  out[(slotAt + 4) | 0] = (out[cursor] ?? 0) | 0;
  out[(slotAt + 5) | 0] = (out[(cursor + 1) | 0] ?? 0) | 0;
  out[(slotAt + 6) | 0] = (out[(cursor + 2) | 0] ?? 0) | 0;
  out[(slotAt + 7) | 0] = (out[(cursor + 3) | 0] ?? 0) | 0;
  staticPutU32Unchecked(out, (slotAt + 8) | 0, (cursor - origin) | 0);
  staticPutU32Unchecked(out, (slotAt + 12) | 0, STATIC_TAG_VAR);
  return (cursor + byteLen) | 0;
}

/** Throws when a static encoder's size pass refuses an invalid value. */
export function staticEncodeRefused(root: string): never {
  throw new Error(`vo1 encode ${root}: invalid field value or nesting bound exceeded`);
}

/** Zeroes `out[from..to)`. */
export function staticZeroRange(out: Uint8Array, from: Int32, to: Int32): void {
  if (from < 0 || to <= from || to > (out.length | 0)) return;
  for (let i: Int32 = from; i < to; i = (i + 1) | 0) {
    out[i] = 0;
  }
}
