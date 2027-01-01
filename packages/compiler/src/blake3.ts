/* Pure-TS BLAKE3-256: the digest of a source file named in artifact origins. */

const BLAKE3_IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const MSG_PERM = new Uint8Array([2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8]);

const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;
const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function g(
  s: Uint32Array,
  a: number,
  b: number,
  c: number,
  d: number,
  mx: number,
  my: number,
): void {
  s[a] = (s[a]! + s[b]! + mx) | 0;
  s[d] = rotr32(s[d]! ^ s[a]!, 16);
  s[c] = (s[c]! + s[d]!) | 0;
  s[b] = rotr32(s[b]! ^ s[c]!, 12);
  s[a] = (s[a]! + s[b]! + my) | 0;
  s[d] = rotr32(s[d]! ^ s[a]!, 8);
  s[c] = (s[c]! + s[d]!) | 0;
  s[b] = rotr32(s[b]! ^ s[c]!, 7);
}

function round(s: Uint32Array, m: Uint32Array): void {
  g(s, 0, 4, 8, 12, m[0]!, m[1]!);
  g(s, 1, 5, 9, 13, m[2]!, m[3]!);
  g(s, 2, 6, 10, 14, m[4]!, m[5]!);
  g(s, 3, 7, 11, 15, m[6]!, m[7]!);
  g(s, 0, 5, 10, 15, m[8]!, m[9]!);
  g(s, 1, 6, 11, 12, m[10]!, m[11]!);
  g(s, 2, 7, 8, 13, m[12]!, m[13]!);
  g(s, 3, 4, 9, 14, m[14]!, m[15]!);
}

function compressInto(
  cv: Uint32Array,
  blockWords: Uint32Array,
  counter: number,
  blockLen: number,
  flags: number,
  s: Uint32Array,
  m: Uint32Array,
  nextM: Uint32Array,
): void {
  s.set(cv, 0);
  s[8] = BLAKE3_IV[0]!;
  s[9] = BLAKE3_IV[1]!;
  s[10] = BLAKE3_IV[2]!;
  s[11] = BLAKE3_IV[3]!;
  s[12] = counter >>> 0;
  s[13] = Math.floor(counter / 0x100000000) >>> 0;
  s[14] = blockLen >>> 0;
  s[15] = flags >>> 0;

  m.set(blockWords);
  for (let r = 0; r < 7; r++) {
    round(s, m);
    if (r < 6) {
      for (let i = 0; i < 16; i++) nextM[i] = m[MSG_PERM[i]!]!;
      m.set(nextM);
    }
  }
  for (let i = 0; i < 8; i++) {
    s[i] = (s[i]! ^ s[i + 8]!) >>> 0;
    s[i + 8] = (s[i + 8]! ^ cv[i]!) >>> 0;
  }
}

function readBlockWordsInto(
  input: Uint8Array,
  offset: number,
  len: number,
  block: Uint8Array,
  words: Uint32Array,
): void {
  if (len === BLOCK_LEN) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      words[i] =
        (input[j]! | (input[j + 1]! << 8) | (input[j + 2]! << 16) | (input[j + 3]! << 24)) >>> 0;
    }
    return;
  }
  block.fill(0);
  if (len > 0) block.set(input.subarray(offset, offset + len), 0);
  for (let i = 0; i < 16; i++) {
    const j = i * 4;
    words[i] =
      (block[j]! | (block[j + 1]! << 8) | (block[j + 2]! << 16) | (block[j + 3]! << 24)) >>> 0;
  }
}

function parentCvInto(
  left: Uint32Array,
  right: Uint32Array,
  flags: number,
  words: Uint32Array,
  s: Uint32Array,
  m: Uint32Array,
  nextM: Uint32Array,
): Uint32Array {
  words.set(left, 0);
  words.set(right, 8);
  compressInto(BLAKE3_IV, words, 0, BLOCK_LEN, PARENT | flags, s, m, nextM);
  const res = new Uint32Array(8);
  res.set(s.subarray(0, 8));
  return res;
}

/** Compute the exact 32-byte BLAKE3-256 digest of `input`. */
export function blake3(input: Uint8Array | string): Uint8Array {
  const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  const totalLen = bytes.length;
  const totalChunks = totalLen === 0 ? 1 : Math.ceil(totalLen / CHUNK_LEN);
  const stack: Uint32Array[] = [];

  // Pre-allocated scratch buffers reused across every block/chunk (zero per-block allocs).
  const block = new Uint8Array(BLOCK_LEN);
  const words = new Uint32Array(16);
  const s = new Uint32Array(16);
  const m = new Uint32Array(16);
  const nextM = new Uint32Array(16);
  const cv = new Uint32Array(8);
  let finalOutputWords: Uint32Array | null = null;

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
    const chunkStart = chunkIndex * CHUNK_LEN;
    const chunkLen = Math.min(CHUNK_LEN, totalLen - chunkStart);
    const isLastChunk = chunkIndex === totalChunks - 1;
    const singleChunk = totalChunks === 1;

    cv.set(BLAKE3_IV);
    const blockCount = chunkLen === 0 ? 1 : Math.ceil(chunkLen / BLOCK_LEN);
    for (let blockIdx = 0; blockIdx < blockCount; blockIdx++) {
      const bStart = chunkStart + blockIdx * BLOCK_LEN;
      const bLen = Math.min(BLOCK_LEN, chunkStart + chunkLen - bStart);
      let flags = 0;
      if (blockIdx === 0) flags |= CHUNK_START;
      if (blockIdx === blockCount - 1) flags |= CHUNK_END;
      if (singleChunk && blockIdx === blockCount - 1) flags |= ROOT;
      readBlockWordsInto(bytes, bStart, bLen, block, words);
      compressInto(cv, words, chunkIndex, bLen, flags, s, m, nextM);
      cv.set(s.subarray(0, 8));
    }

    if (singleChunk) {
      finalOutputWords = cv;
      break;
    }

    if (!isLastChunk) {
      let newCv: Uint32Array = new Uint32Array(cv);
      let completed = chunkIndex + 1;
      while ((completed & 1) === 0) {
        const left = stack.pop()!;
        newCv = parentCvInto(left, newCv, 0, words, s, m, nextM);
        completed >>>= 1;
      }
      stack.push(newCv);
    } else {
      let right: Uint32Array = cv;
      while (stack.length > 0) {
        const left = stack.pop()!;
        const isRoot = stack.length === 0;
        right = parentCvInto(left, right, isRoot ? ROOT : 0, words, s, m, nextM);
      }
      finalOutputWords = right;
    }
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    const w = finalOutputWords![i]!;
    out[i * 4] = w & 0xff;
    out[i * 4 + 1] = (w >>> 8) & 0xff;
    out[i * 4 + 2] = (w >>> 16) & 0xff;
    out[i * 4 + 3] = (w >>> 24) & 0xff;
  }
  return out;
}

const HEX_LUT: readonly string[] = [
  "00", "01", "02", "03", "04", "05", "06", "07", "08", "09", "0a", "0b", "0c", "0d", "0e", "0f",
  "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "1a", "1b", "1c", "1d", "1e", "1f",
  "20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "2a", "2b", "2c", "2d", "2e", "2f",
  "30", "31", "32", "33", "34", "35", "36", "37", "38", "39", "3a", "3b", "3c", "3d", "3e", "3f",
  "40", "41", "42", "43", "44", "45", "46", "47", "48", "49", "4a", "4b", "4c", "4d", "4e", "4f",
  "50", "51", "52", "53", "54", "55", "56", "57", "58", "59", "5a", "5b", "5c", "5d", "5e", "5f",
  "60", "61", "62", "63", "64", "65", "66", "67", "68", "69", "6a", "6b", "6c", "6d", "6e", "6f",
  "70", "71", "72", "73", "74", "75", "76", "77", "78", "79", "7a", "7b", "7c", "7d", "7e", "7f",
  "80", "81", "82", "83", "84", "85", "86", "87", "88", "89", "8a", "8b", "8c", "8d", "8e", "8f",
  "90", "91", "92", "93", "94", "95", "96", "97", "98", "99", "9a", "9b", "9c", "9d", "9e", "9f",
  "a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9", "aa", "ab", "ac", "ad", "ae", "af",
  "b0", "b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8", "b9", "ba", "bb", "bc", "bd", "be", "bf",
  "c0", "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "ca", "cb", "cc", "cd", "ce", "cf",
  "d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9", "da", "db", "dc", "dd", "de", "df",
  "e0", "e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8", "e9", "ea", "eb", "ec", "ed", "ee", "ef",
  "f0", "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "fa", "fb", "fc", "fd", "fe", "ff",
];

function byteHex(b: number): string {
  const s = HEX_LUT[b & 0xff];
  return s !== undefined ? s : "00";
}

function u32ToHex(w: number): string {
  return byteHex(w) + byteHex(w >>> 8) + byteHex(w >>> 16) + byteHex(w >>> 24);
}

function fmix32(h: number): number {
  let x = h | 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

/** Fast zero-allocation 128-bit in-process digest (32 lowercase hex chars) for
 * internal cache sub-hashes (`typeHash`, `classHash`, `recordHash`, `unionHash`,
 * `globalHash`, `calleeHash`). Pure int32 math, 100% thread-safe, zero heap
 * allocations beyond the returned 32-char string. */
export function fastDigest128Hex(bytes: Uint8Array, len: number = bytes.length): string {
  let h0 = 0x243f6a88 | 0;
  let h1 = 0x85a308d3 | 0;
  let h2 = 0x13198a2e | 0;
  let h3 = 0x03707344 | 0;
  let i = 0;
  const end16 = len & ~15;
  while (i < end16) {
    const w0 =
      (bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16) | (bytes[i + 3]! << 24)) | 0;
    const w1 =
      (bytes[i + 4]! | (bytes[i + 5]! << 8) | (bytes[i + 6]! << 16) | (bytes[i + 7]! << 24)) | 0;
    const w2 =
      (bytes[i + 8]! | (bytes[i + 9]! << 8) | (bytes[i + 10]! << 16) | (bytes[i + 11]! << 24)) | 0;
    const w3 =
      (bytes[i + 12]! | (bytes[i + 13]! << 8) | (bytes[i + 14]! << 16) | (bytes[i + 15]! << 24)) |
      0;
    h0 = Math.imul(h0 ^ Math.imul(w0, 0x239b961b), 0x01000193);
    h0 = ((h0 << 15) | (h0 >>> 17)) + h1;
    h1 = Math.imul(h1 ^ Math.imul(w1, 0xab0e9789), 0x5bd1e995);
    h1 = ((h1 << 16) | (h1 >>> 16)) + h2;
    h2 = Math.imul(h2 ^ Math.imul(w2, 0x38b34ae5), 0x27d4eb2d);
    h2 = ((h2 << 17) | (h2 >>> 15)) + h3;
    h3 = Math.imul(h3 ^ Math.imul(w3, 0xa1e38b93), 0x165667b1);
    h3 = ((h3 << 18) | (h3 >>> 14)) + h0;
    i += 16;
  }
  const end4 = len & ~3;
  while (i < end4) {
    const w =
      (bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16) | (bytes[i + 3]! << 24)) | 0;
    h0 = Math.imul(h0 ^ w, 0x01000193);
    h1 = Math.imul(h1 ^ ((w << 13) | (w >>> 19)), 0x5bd1e995);
    h2 = Math.imul(h2 ^ ((w << 7) | (w >>> 25)), 0x27d4eb2d);
    h3 = Math.imul(h3 ^ ((w << 21) | (w >>> 11)), 0x165667b1);
    i += 4;
  }
  let tail = 0;
  let shift = 0;
  while (i < len) {
    tail |= bytes[i]! << shift;
    shift += 8;
    i++;
  }
  if (shift > 0) {
    h0 = Math.imul(h0 ^ tail, 0x01000193);
    h1 = Math.imul(h1 ^ tail, 0x5bd1e995);
    h2 = Math.imul(h2 ^ tail, 0x27d4eb2d);
    h3 = Math.imul(h3 ^ tail, 0x165667b1);
  }
  const n = len | 0;
  h0 ^= n;
  h1 ^= n;
  h2 ^= n;
  h3 ^= n;
  h0 = (h0 + h1 + h2 + h3) | 0;
  h1 = (h1 + h0) | 0;
  h2 = (h2 + h0) | 0;
  h3 = (h3 + h0) | 0;
  h0 = fmix32(h0);
  h1 = fmix32(h1);
  h2 = fmix32(h2);
  h3 = fmix32(h3);
  h0 = (h0 + h1 + h2 + h3) | 0;
  h1 = (h1 + h0) | 0;
  h2 = (h2 + h0) | 0;
  h3 = (h3 + h0) | 0;
  return u32ToHex(h0) + u32ToHex(h1) + u32ToHex(h2) + u32ToHex(h3);
}

/** Compute the exact 64-lowercase-hex BLAKE3-256 digest of `input`. */
export function blake3Hex(input: Uint8Array | string): string {
  const digest = blake3(input);
  let hex = "";
  for (let i = 0; i < digest.length; i++) {
    hex += byteHex(digest[i]!);
  }
  return hex;
}
