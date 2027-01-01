/* Persistent per-function Int32 contract pass cache
 * (`<emitCacheDir>/contract-int32-v1.bin`).
 *
 * Caches ONLY passing functions (zero diagnostics emitted for `fn`) in
 * `Int32Contracts.writes()`, outside rare special cases (`elementFunctions`,
 * `dynamicWritesByFn`, `filterBranches`, `filterGuards`, or external
 * `factsIndex`). Keyed by `ownDigest = functionDigestCached(fn)`.
 *
 * Each entry stores the exact external Int32 globals, fields, callees,
 * virtuals, unions, and element slots referenced while checking `fn` (collected
 * once on cache miss during the existing walk so cache hits do ZERO AST
 * walking), plus the BLAKE3 `contextDigest` of `fn`'s own Int32 bindings and
 * those referenced external contract facts.
 *
 * Under `SCRIPTC_EMIT_VERIFY=1`, every cache hit re-runs the full check and
 * throws if any diagnostic fires. Never retained in memory across builds. */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IrReader, IrWriter } from "../ir/codec.js";

const CONTRACT_INT32_MAGIC = [0x53, 0x43, 0x43, 0x33, 2] as const; // "SCC3" v2
const EMPTY_STR_LIST: readonly string[] = [];

export interface Int32ContractRefs {
  readonly globals: readonly string[];
  /** `${className}\0${field}` pairs so class-hierarchy changes re-resolve family. */
  readonly fields: readonly string[];
  readonly callees: readonly string[];
  /** `${className}\0${method}` pairs. */
  readonly virtuals: readonly string[];
  /** Union IDs inspected by `defaultedArgument`. */
  readonly unions: readonly string[];
  /** `int32ElementSlot` keys queried by `elements(arr)` (`fg:<cls>\0<fld>` for fieldGet). */
  readonly elements: readonly string[];
  /** Class names queried against `intactUnexposedRoots` in `matchUnexposedCallbackSeq`. */
  readonly unexposedRoots: readonly string[];
}

export interface Int32ContractCacheEntry {
  readonly refs: Int32ContractRefs;
  readonly contextDigest: string;
}

/** Compact binary buffer for BLAKE3 hashing of Int32 contract context. */
export class ContractHashWriter {
  private buf = new Uint8Array(2048);
  private pos = 0;

  reset(): void {
    this.pos = 0;
  }

  private ensure(extra: number): void {
    const need = this.pos + extra;
    if (need <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < need) cap *= 2;
    const grown = new Uint8Array(cap);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  bool(v: boolean): void {
    this.ensure(1);
    this.buf[this.pos++] = v ? 1 : 0;
  }

  u32(v: number): void {
    this.ensure(4);
    const u = v >>> 0;
    const b = this.buf;
    const p = this.pos;
    b[p] = u & 0xff;
    b[p + 1] = (u >>> 8) & 0xff;
    b[p + 2] = (u >>> 16) & 0xff;
    b[p + 3] = (u >>> 24) & 0xff;
    this.pos = p + 4;
  }

  str(s: string): void {
    const len = s.length;
    if (len === 0) {
      this.u32(0);
      return;
    }
    this.ensure(4 + len * 3);
    const pLen = this.pos;
    let p = pLen + 4;
    const b = this.buf;
    let ascii = true;
    for (let i = 0; i < len; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0x80) {
        ascii = false;
        break;
      }
      b[p++] = c;
    }
    if (ascii) {
      const byteLen = p - (pLen + 4);
      b[pLen] = byteLen & 0xff;
      b[pLen + 1] = (byteLen >>> 8) & 0xff;
      b[pLen + 2] = (byteLen >>> 16) & 0xff;
      b[pLen + 3] = (byteLen >>> 24) & 0xff;
      this.pos = p;
      return;
    }
    const utf8 = Buffer.from(s, "utf8");
    const byteLen = utf8.length;
    this.ensure(4 + byteLen);
    const b2 = this.buf;
    b2[pLen] = byteLen & 0xff;
    b2[pLen + 1] = (byteLen >>> 8) & 0xff;
    b2[pLen + 2] = (byteLen >>> 16) & 0xff;
    b2[pLen + 3] = (byteLen >>> 24) & 0xff;
    b2.set(utf8, pLen + 4);
    this.pos = pLen + 4 + byteLen;
  }

  digestHex(): string {
    return createHash("sha256").update(this.buf.subarray(0, this.pos)).digest("hex");
  }
}

function readStrList(r: IrReader): readonly string[] {
  const len = r.length();
  if (len === 0) return EMPTY_STR_LIST;
  const out: string[] = new Array<string>(len);
  for (let i = 0; i < len; i++) out[i] = r.str();
  return out;
}

function writeStrList(w: IrWriter, list: readonly string[]): void {
  w.length(list.length);
  for (let i = 0; i < list.length; i++) w.str(list[i]!);
}

export class Int32ContractCache {
  private readonly path: string;
  private readonly dir: string;
  private readonly prev: Map<string, Int32ContractCacheEntry>;
  private readonly live = new Map<string, Int32ContractCacheEntry>();
  private dirty = false;
  readonly verify: boolean;
  readonly hashWriter = new ContractHashWriter();

  constructor(emitCacheDir: string) {
    this.dir = emitCacheDir;
    this.path = join(emitCacheDir, "contract-int32-v2.bin");
    this.prev = readContractCache(this.path);
    this.verify = process.env["SCRIPTC_EMIT_VERIFY"] === "1";
  }

  get(digest: string): Int32ContractCacheEntry | null {
    const liveHit = this.live.get(digest);
    if (liveHit !== undefined) return liveHit;
    const prior = this.prev.get(digest);
    if (prior === undefined) return null;
    this.live.set(digest, prior);
    return prior;
  }

  set(digest: string, entry: Int32ContractCacheEntry): void {
    this.live.set(digest, entry);
    this.dirty = true;
  }

  flush(): void {
    if (!this.dirty || this.live.size === 0) return;
    writeContractCache(this.path, this.dir, this.live);
    this.dirty = false;
  }
}

function readContractCache(cachePath: string): Map<string, Int32ContractCacheEntry> {
  const out = new Map<string, Int32ContractCacheEntry>();
  try {
    const buf = readFileSync(cachePath);
    if (buf.length < CONTRACT_INT32_MAGIC.length) return out;
    for (let i = 0; i < CONTRACT_INT32_MAGIC.length; i++) {
      if (buf[i] !== CONTRACT_INT32_MAGIC[i]) return out;
    }
    const r = new IrReader(buf);
    for (let i = 0; i < CONTRACT_INT32_MAGIC.length; i++) r.byte();
    const count = r.length();
    for (let i = 0; i < count; i++) {
      const digest = r.str();
      const contextDigest = r.str();
      const globals = readStrList(r);
      const fields = readStrList(r);
      const callees = readStrList(r);
      const virtuals = readStrList(r);
      const unions = readStrList(r);
      const elements = readStrList(r);
      const unexposedRoots = readStrList(r);
      out.set(digest, {
        contextDigest,
        refs: { globals, fields, callees, virtuals, unions, elements, unexposedRoots },
      });
    }
    return r.done() ? out : new Map();
  } catch {
    return new Map();
  }
}

function writeContractCache(
  cachePath: string,
  cacheDir: string,
  entries: ReadonlyMap<string, Int32ContractCacheEntry>,
): void {
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const w = new IrWriter();
    for (let i = 0; i < CONTRACT_INT32_MAGIC.length; i++) w.byte(CONTRACT_INT32_MAGIC[i]!);
    w.length(entries.size);
    for (const [digest, entry] of entries) {
      w.str(digest);
      w.str(entry.contextDigest);
      writeStrList(w, entry.refs.globals);
      writeStrList(w, entry.refs.fields);
      writeStrList(w, entry.refs.callees);
      writeStrList(w, entry.refs.virtuals);
      writeStrList(w, entry.refs.unions);
      writeStrList(w, entry.refs.elements);
      writeStrList(w, entry.refs.unexposedRoots);
    }
    const stage = `${cachePath}.${process.pid}.tmp`;
    writeFileSync(stage, w.finish());
    renameSync(stage, cachePath);
  } catch {
    // Non-fatal.
  }
}
