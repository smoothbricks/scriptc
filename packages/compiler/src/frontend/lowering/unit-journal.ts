/* Per-unit records of reachable-emit lowering (Lowerer.emitReachable).
 *
 * A unit's record is what another process needs to reach the state the
 * unit's lowering reached: the unit's IR, the entries it added to the
 * tables that collect lowering results (Lowerer.journalTables), and the
 * calls it made into reachability, generic demand and statement counting
 * (JournalEvent). Records hold only the function's bytes (or its JSON),
 * strings, numbers and names, so they can be written to a file and read by
 * another process or another build.
 *
 * A unit has no record when its lowering changed state that no record
 * carries: a table that is not appendable grew, a field changed, an entry
 * held before the unit was replaced, or a diagnostic was emitted. Such a
 * unit lowers again wherever its record would have been applied.
 *
 * SCRIPTC_LOWER_JOURNAL=serial records every unit while it lowers, and
 * replaces the unit's results with the ones its record carries: the
 * function decoded from the record and the table entries added again from
 * it. The build's output is then the output of applying the records, which
 * tests compare with ordinary lowering. SCRIPTC_LOWER_JOURNAL_DUMP=<dir>
 * turns the serial mode on and appends each unit's record to
 * <dir>/records.jsonl, one JSON line per unit in lowering order; a unit
 * without a record has a line with its name and reasons. */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { InternalCompilerError } from "../../errors.js";
import { decodeFunctionBinary, encodeFunctionStrings, functionDigest } from "../../ir/codec.js";
import type { IrFunction } from "../../ir/ir.js";
import { deserializeFunction, encodeFunction } from "../../ir/serialize.js";
import { markFunctionUnshared } from "../../ir/unshare.js";
import { invalidateTrackedPath } from "../input-tracker.js";

const BINARY_UNIT_FN_PREFIX = "B\0";

/** Encodes `fn` as a table entry (binary `IrWriter` base64 when canonical,
 * falling back to JSON when key order differs), together with its extracted
 * string table and referenced file paths when binary-encoded. */
function encodeUnitFunctionFull(fn: IrFunction): {
  readonly text: string;
  readonly strings: readonly string[] | null;
  readonly files: readonly string[] | null;
} | null {
  try {
    const binary = encodeFunctionStrings(fn);
    if (binary !== null) {
      return {
        text: `${BINARY_UNIT_FN_PREFIX}${fn.name}\0${binary.bytes.toString("base64")}`,
        strings: binary.strings,
        files: binary.files,
      };
    }
  } catch {
    // Non-canonical or synthetic IR falls back to JSON below.
  }
  const text = encodeFunction(fn) ?? null;
  return text === null ? null : { text, strings: null, files: null };
}

/** A function as table entries hold it, or null when it does not encode.
 * Every function an entry holds goes through this pair. */
export function encodeUnitFunction(fn: IrFunction): string | null {
  const encoded = encodeUnitFunctionFull(fn);
  return encoded === null ? null : encoded.text;
}

/** A function from its entry encoding (encodeUnitFunction). */
export function decodeUnitFunction(text: string): IrFunction {
  if (text.startsWith(BINARY_UNIT_FN_PREFIX)) {
    const sep = text.indexOf("\0", BINARY_UNIT_FN_PREFIX.length);
    if (sep >= BINARY_UNIT_FN_PREFIX.length) {
      const fn = decodeFunctionBinary(Buffer.from(text.slice(sep + 1), "base64"));
      markFunctionUnshared(fn);
      return fn;
    }
  }
  const fn = deserializeFunction(text);
  markFunctionUnshared(fn);
  return fn;
}

/** Fast prefix extraction of `fn.name` from an `encodeUnitFunction` entry
 * (either binary `"B\0<name>\0<base64>"` or JSON `{"name":"...",...}`)
 * without deserializing the full IR body. Returns null if the prefix is not
 * a plain name field (caller falls back to `decodeUnitFunction`). */
function extractUnitFunctionName(text: string): string | null {
  if (text.startsWith(BINARY_UNIT_FN_PREFIX)) {
    const sep = text.indexOf("\0", BINARY_UNIT_FN_PREFIX.length);
    return sep >= BINARY_UNIT_FN_PREFIX.length
      ? text.slice(BINARY_UNIT_FN_PREFIX.length, sep)
      : null;
  }
  if (!text.startsWith('{"name":"')) return null;
  const start = 9;
  for (let i = start; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 0x5c /* \\ */) return null;
    if (ch === 0x22 /* " */) return text.slice(start, i);
  }
  return null;
}

/** A unit's function as its record holds it: the binary IR encoding, or
 * JSON (encodeUnitFunction) when an object in it would not read back with
 * its own key order, which frontend passes and the IR's text depend on. */
export type RecordFunction = string | Uint8Array;

/** `fn` as a record holds it, or null when it does not encode. A binary
 * encoding comes with its strings and the files its fields named `file`
 * hold (encodeFunctionStrings). */
export function encodeRecordFunction(fn: IrFunction): {
  readonly fn: RecordFunction;
  readonly strings: readonly string[] | null;
  readonly files: readonly string[] | null;
} | null {
  const binary = encodeFunctionStrings(fn);
  if (binary !== null) return { fn: binary.bytes, strings: binary.strings, files: binary.files };
  const text = encodeUnitFunction(fn);
  return text === null ? null : { fn: text, strings: null, files: null };
}

/** A function from its record encoding (encodeRecordFunction). */
export function decodeRecordFunction(fn: RecordFunction): IrFunction {
  if (typeof fn === "string") return decodeUnitFunction(fn);
  const decoded = decodeFunctionBinary(Buffer.from(fn.buffer, fn.byteOffset, fn.byteLength));
  markFunctionUnshared(decoded);
  return decoded;
}

/** `record` as a JSON line, with a binary function in base64, marked when
 * it was `applied` from an earlier build's store. */
export function recordLine(record: UnitRecord, applied = false): string {
  const fn =
    record.fn === null || typeof record.fn === "string"
      ? record.fn
      : Buffer.from(record.fn.buffer, record.fn.byteOffset, record.fn.byteLength).toString(
          "base64",
        );
  return JSON.stringify(applied ? { ...record, fn, applied: true } : { ...record, fn });
}

/** A call a unit made while it lowered, which applying its record makes
 * again. */
export interface JournalEvent {
  readonly kind:
    | "edge"
    | "superConstructorEdge"
    | "virtualEdge"
    | "functionDemand"
    | "classDemand"
    | "statement"
    | "failedStatement"
    | "flag";
  /** The edge's body name, the class of a virtual edge or class demand, the
   * generic instance's name, a counted statement's source file, or the
   * flag's field. */
  readonly name: string;
  /** The virtual edge's method, or the file a statement counts toward. */
  readonly detail: string | null;
  /** A counted statement's node index in its source file. */
  readonly index: number;
}

/** One unit's record. */
export interface UnitRecord {
  readonly name: string;
  /** The unit's function (encodeRecordFunction), or null when the unit
   * lowered to nothing. */
  readonly fn: RecordFunction | null;
  /** True when the unit's lowering ended in a poison: its diagnostics and
   * the edges it fired before poisoning stay, and it has no function. */
  readonly poisoned: boolean;
  readonly events: readonly JournalEvent[];
  /** The encoded entries the unit added, by table name, for the tables it
   * grew. */
  readonly tables: Readonly<Record<string, readonly string[]>>;
  /** The entries the unit's IR and new entries name that its tables held
   * before it, by table name, each with a digest of its content. Applying
   * the record needs each to be held with the same content. */
  readonly reads: Readonly<Record<string, readonly (readonly [string, string])[]>>;
}

/** A table a unit's lowering can grow. An appendable table only adds
 * entries at the end (Map and Set insertion order, array pushes), so a
 * unit's additions are the entries past the size the table had when the
 * unit started. A checked table has only `size`: when it grows, the unit
 * has no record. */
export interface JournalTable {
  readonly name: string;
  size(): number;
  /** The encoded entries from position `from` on, or null when one of
   * them does not encode. */
  readonly entries?: (from: number) => string[] | null;
  /** Optional direct string-table and file-path extraction for binary-encoded
   * entries (avoids JSON `quotedStrings` scanning and preserves cross-file
   * source-location dependencies for binary `functionTable` entries). */
  readonly entryRefs?: (from: number) => {
    readonly strings: readonly string[];
    readonly files: readonly string[];
    readonly fallbackTexts: readonly string[];
  } | null;
  /** Adds the encoded entries whose keys this process's table lacks. */
  readonly apply?: (entries: readonly string[]) => void;
  /** Whether every encoded entry whose key this process's table holds
   * holds the same value there. */
  readonly agrees?: (entries: readonly string[]) => boolean;
  /** Whether this process's table holds an entry under the encoded entry's
   * key. */
  readonly holds?: (entry: string) => boolean;
  /** A digest of the content of the entry under `key`, when the table
   * holds one before position `before`; null otherwise. */
  readonly digest?: (key: string, before: number) => string | null;
  /** Removes the entries from position `from` on. */
  readonly truncate?: (from: number) => void;
  /** The content of the entries the table holds now, for tables whose
   * values are objects a unit could change in place. */
  readonly contents?: () => HeldContents;
  /** Why the entries from position `from` on cannot be applied, when the
   * entries cannot be applied at all (a note on a node of no function the
   * record names), or null when they can. */
  readonly blocked?: (from: number) => string | null;
  /** Attaches the entries apply added to the functions this build keeps, for
   * a table whose entries name nodes of them. Called once the unit's
   * function is kept. */
  readonly attach?: () => void;
  /** True when `apply(entries)` only appends new entries and never mutates
   * the digest of already-existing keys, so cached non-null digests remain
   * valid across `apply` without wiping the table's digest cache. */
  readonly appendOnlyDigest?: boolean;
  /** Optional hook that returns extra idempotent entries required for
   * out-of-order replay of `events` (for example, generic class instantiations
   * demanded via `classDemand` that an earlier unit already created). */
  readonly supplement?: (
    events: readonly JournalEvent[],
    existing: readonly string[] | undefined,
  ) => string[] | null;
}

/** The content of a table's entries at one point (JournalTable.contents). */
export interface HeldContents {
  /** Adds the content of the entries past the ones this holds. */
  extend(): void;
  /** The key of an entry this holds whose content has changed, or null. */
  changed(): string | null;
  /** The key of an entry among `keys` whose content has changed, or null. */
  changedAmong(keys: ReadonlySet<string>): string | null;
  /** Takes the current content of the entries among `keys`. */
  refresh(keys: ReadonlySet<string>): void;
}

/** A digest of `text`: its length and two 32-bit FNV-1a hashes. */
export function contentDigest(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x01000193) ^ (b >>> 13);
  }
  return `${text.length}:${(a >>> 0).toString(16)}${(b >>> 0).toString(16)}`;
}

/** The id spelling of an interned union (`u`) or record shape (`r`): the
 * prefix and 12 hex digits (stable-names.ts keyHash). */
function isInternedId(text: string, prefix: number): boolean {
  if (text.charCodeAt(0) !== prefix || text.length !== 13) return false;
  for (let at = 1; at < text.length; at++) {
    const char = text.charCodeAt(at);
    if (!((char >= 48 && char <= 57) || (char >= 97 && char <= 102))) return false;
  }
  return true;
}

/** Adds to `out` the names among `strings`: the strings that start with `%`
 * (helper, lifted and IR data names) and union and shape ids (`u`/`r` and 12
 * hex digits), which the tables a unit reads and changes are keyed by. */
export function namedStrings(strings: Iterable<string>, out: Set<string>): void {
  for (const text of strings) {
    const first = text.charCodeAt(0);
    if (first === 37 /* % */) out.add(text);
    else if (isInternedId(text, 117 /* u */) || isInternedId(text, 114 /* r */)) out.add(text);
  }
}

/** Extracts every `%`-prefixed name and `u`/`r` interned shape/union id
 * appearing as a string value anywhere inside `value`, without serializing. */
function collectNamedStrings(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    if (value.length === 0) return;
    const first = value.charCodeAt(0);
    if (
      first === 37 /* % */ ||
      isInternedId(value, 117 /* u */) ||
      isInternedId(value, 114 /* r */)
    )
      out.add(value);
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) collectNamedStrings(value[i], out);
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key in obj) {
    if (key === "loc") continue;
    collectNamedStrings(obj[key], out);
  }
}

/** The names (namedStrings) quoted in JSON `texts`, unescaped only as far
 * as their delimiting quotes. */
export function quotedStrings(texts: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const text of texts) {
    let start = -1;
    for (let index = 0; index < text.length; index++) {
      const char = text.charCodeAt(index);
      if (char === 92 /* \\ */) index++;
      else if (char === 34 /* " */) {
        if (start < 0) start = index + 1;
        else {
          const name = text.slice(start, index);
          if (
            name.charCodeAt(0) === 37 /* % */ ||
            isInternedId(name, 117) ||
            isInternedId(name, 114)
          )
            out.add(name);
          start = -1;
        }
      }
    }
  }
  return out;
}

/** A field a unit's lowering must leave as it found it (fixedScalar), or a
 * flag it may set, which applying its record sets too (flagScalar). */
export interface JournalScalar {
  readonly name: string;
  /** Takes the field's value; the result answers how the field changed. */
  mark(): ScalarMark;
  readonly set?: () => void;
}

/** A field's value when a unit started. */
export interface ScalarMark {
  /** Not at all, set (a flag that went from false to true), or otherwise. */
  change(): "same" | "set" | "changed";
}

/** A field a unit's lowering must leave as it found it. */
export function fixedScalar<T>(name: string, get: () => T): JournalScalar {
  return {
    name,
    mark: () => {
      const start = get();
      return { change: () => (get() === start ? "same" : "changed") };
    },
  };
}

/** A flag a unit's lowering may set. */
export function flagScalar(name: string, get: () => boolean, set: () => void): JournalScalar {
  return {
    name,
    mark: () => {
      const start = get();
      return {
        change: () => {
          const now = get();
          return now === start ? "same" : now && !start ? "set" : "changed";
        },
      };
    },
    set,
  };
}

/** The events of the unit being recorded (Lowerer.unitEvents). */
export class UnitEvents {
  readonly events: JournalEvent[] = [];
  /** Entries the unit changes in place, which its IR cannot show: a table
   * only grows by addition, so a write to an entry another unit added is not
   * in the unit's function. recordUnit merges these into the names it reads
   * from the unit's IR, so the unit is counted as changing what it wrote and
   * the held content follows (HeldTables). */
  readonly touched = new Set<string>();
  /** Calls into reachability nest (an edge can fire virtual edges). Only
   * the outermost call is recorded, because making it again makes the
   * nested ones. */
  depth = 0;

  record(kind: JournalEvent["kind"], name: string, detail: string | null = null, index = 0): void {
    if (this.depth === 0) this.events.push({ kind, name, detail, index });
  }

  /** Notes that the unit writes `name`, an entry it did not add. */
  touch(name: string): void {
    this.touched.add(name);
  }
}

/** The lowerer's side of a recorded wave (Lowerer.emitReachable). */
export interface WaveHost {
  readonly tables: readonly JournalTable[];
  readonly scalars: readonly JournalScalar[];
  /** Lowers `name` as reachable emit does, with `events` recording: the
   * function, or null, and whether the unit poisoned. Throws what lowering
   * throws other than a poison. */
  lowerRecorded(name: string, events: UnitEvents): { fn: IrFunction | null; poisoned: boolean };
  /** Keeps a unit's function. */
  store(name: string, fn: IrFunction | null): void;
  /** Statement totals, and the count of diagnostics and skipped functions. */
  statementCounts(): { total: number; failed: number; other: number };
  /** Whether `event` names something this process holds (or `record` is
   * about to add). */
  resolves(event: JournalEvent, record?: UnitRecord): boolean;
  /** When set, `applyTransactions` is only consulted (and table sizes
   * snapshotted) for records whose `record.tables` contains this table name. */
  readonly transactionTable?: string;
  /** Optional transactional hook run after `record.tables` have been applied
   * and before `keep`: resolves and applies any transitive cached generic
   * instance records demanded by `record`. Returning non-empty reasons
   * rolls back all tables to `before` and falls back to lowering the unit. */
  readonly applyTransactions?: (
    record: UnitRecord,
    before: readonly number[],
    tables: readonly JournalTable[],
    digestCache?: DigestCache,
  ) => string[];
  /** Keeps a unit's function from its record and makes the record's events
   * again, under the unit's generic demand owner and declared-order
   * priority. */
  keep(name: string, fn: IrFunction | null, events: readonly JournalEvent[]): void;
}

/** Whether reachable emit records its units (SCRIPTC_LOWER_JOURNAL=serial,
 * or a SCRIPTC_LOWER_JOURNAL_DUMP directory). */
export function journalMode(): "serial" | "off" {
  return process.env["SCRIPTC_LOWER_JOURNAL"] === "serial" || journalDump() !== null
    ? "serial"
    : "off";
}

/** The directory recorded waves write their records to
 * (SCRIPTC_LOWER_JOURNAL_DUMP), or null. */
export function journalDump(): string | null {
  const dir = process.env["SCRIPTC_LOWER_JOURNAL_DUMP"];
  return dir === undefined || dir === "" ? null : dir;
}

/** Appends `lines` to `dir`/records.jsonl. */
export function writeRecords(dir: string, lines: readonly string[]): void {
  if (lines.length === 0) return;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "records.jsonl");
  appendFileSync(path, `${lines.join("\n")}\n`);
  invalidateTrackedPath(path);
}

/** What a build's recorded waves did (SCRIPTC_TIMING). */
export interface WaveStats {
  waves: number;
  units: number;
  /** Units whose record stands for them. */
  recorded: number;
  /** Units without a record. */
  unrecorded: number;
  /** Per table, field or check, the units it left without a record. */
  reasons: Record<string, number>;
  /** Units whose stored record applied in place of lowering them
   * (unit-reuse.ts). */
  applied: number;
  /** Time taking and checking the tables' contents, finding stored records,
   * applying them, and lowering and recording units, in milliseconds. */
  holdMs: number;
  storedMs: number;
  applyMs: number;
  recordMs: number;
  /** Of recordMs, the time the units' lowering took, and the time a
   * recorded unit's results took to be replaced by its record's. */
  lowerMs: number;
  replaceMs: number;
}

export function waveStats(): WaveStats {
  return {
    waves: 0,
    units: 0,
    recorded: 0,
    unrecorded: 0,
    reasons: {},
    applied: 0,
    holdMs: 0,
    storedMs: 0,
    applyMs: 0,
    recordMs: 0,
    lowerMs: 0,
    replaceMs: 0,
  };
}

/** A wave's use of the records an earlier build stored (unit-reuse.ts). */
/** A record an earlier build stored, with its function, which the store
 * can keep apart from the record (`record.fn` is null then). */
export interface StoredRecord {
  readonly record: UnitRecord;
  fn(): IrFunction | null;
}

export interface WaveReuse {
  /** The stored record of `name`, when the unit can apply it. */
  stored(name: string): StoredRecord | null;
  /** Whether units with a stored record lower and are checked against it
   * instead (SCRIPTC_INCR_VERIFY=1). */
  readonly verify: boolean;
  /** Checks the record a unit lowered to against its stored one, whose
   * entries the tables did not hold yet at the unit's turn are `pending`. */
  check(
    name: string,
    stored: StoredRecord,
    pending: Readonly<Record<string, readonly string[]>>,
    unit: RecordedUnit,
  ): void;
  /** Optional hook run right before lowering a unit that missed reuse (used by
   * front-facts-v1 to lazily scan an unchanged file before `recordUnit` runs). */
  beforeLower?(name: string): boolean;
  /** Notes the record a unit lowered to, with the files its binary
   * function names (RecordedUnit.files), or the stored record it applied
   * (`files` null). */
  note(
    name: string,
    record: UnitRecord | null,
    applied: boolean,
    files: readonly string[] | null,
    fnDigest?: string | null,
  ): void;
}

/** What lowering one unit with its events recording produced. */
export interface RecordedUnit {
  /** The unit's record, or null when the unit has none. */
  readonly record: UnitRecord | null;
  /** Why the unit has no record. */
  readonly reasons: readonly string[];
  /** The function lowering made. */
  readonly fn: IrFunction | null;
  /** Each table's size before the unit. */
  readonly before: readonly number[];
  /** The time the unit's lowering took. */
  readonly lowerMs: number;
  /** The files the fields named `file` in the record's function hold, when
   * the function is binary. */
  readonly files: readonly string[] | null;
  /** Pre-computed content digest of `fn` when recorded, for pre-seeding
   * `functionDigestCached` on unit-reuse hits. */
  readonly fnDigest: string | null;
}

/** Per-wave cache of non-null `table.digest(key, size)` answers across
 * consecutive `applyRecord` hits, keyed by `JournalTable` and guarded by
 * `table.size()`. Append-only tables preserve cached non-null digests across
 * `apply`; `shapes` invalidates only mutated shape IDs; other tables wipe
 * per-table on `apply`; lowering a unit (`recordUnit`) or `beforeLower`
 * clears the whole cache. */
export type DigestCache = Map<JournalTable, { size: number; entries: Map<string, string> }>;

/** Extracts the shape ID mutated by a `shapes` journal entry, returning `null`
 * for pure `"intern"` appends (which never change existing shapes' digests) or
 * `undefined` if the entry format is unrecognized (triggering full-table invalidation). */
function extractShapeMutatedId(entry: string): string | null | undefined {
  if (entry.startsWith('{"k":"intern",')) return null;
  const idIdx = entry.indexOf('"id":"');
  if (idIdx < 0) return undefined;
  const start = idIdx + 6;
  for (let i = start; i < entry.length; i++) {
    const ch = entry.charCodeAt(i);
    if (ch === 0x5c /* \\ */) return undefined;
    if (ch === 0x22 /* " */) return entry.slice(start, i);
  }
  return undefined;
}

/** Cached lookup structures over a `WaveHost`'s `tables` array, avoiding
 * repeated O(tables.length) scans and plain-object dynamic key lookups on
 * every recorded/applied unit. */
interface TableIndex {
  readonly byName: ReadonlyMap<string, JournalTable>;
  readonly indexByName: ReadonlyMap<string, number>;
  readonly withAttach: readonly JournalTable[];
  readonly withSupplement: readonly JournalTable[];
  readonly withDigest: readonly {
    readonly index: number;
    readonly table: JournalTable;
    readonly keyFilter: "shapes" | "unions" | "recordLinks" | "any";
  }[];
  readonly withContents: readonly number[];
}

let tableIndexCache = new WeakMap<readonly JournalTable[], TableIndex>();

/** Releases cached `WaveHost.tables` index entries between embed sessions
 * (table closures hold `Lowerer`, so clearing the WeakMap drops them immediately). */
export function clearUnitJournalWeakMaps(): void {
  tableIndexCache = new WeakMap<readonly JournalTable[], TableIndex>();
}

function tableIndexOf(tables: readonly JournalTable[]): TableIndex {
  let cached = tableIndexCache.get(tables);
  if (cached !== undefined) return cached;
  const byName = new Map<string, JournalTable>();
  const indexByName = new Map<string, number>();
  const withAttach: JournalTable[] = [];
  const withSupplement: JournalTable[] = [];
  const withDigest: {
    readonly index: number;
    readonly table: JournalTable;
    readonly keyFilter: "shapes" | "unions" | "recordLinks" | "any";
  }[] = [];
  const withContents: number[] = [];
  for (let i = 0; i < tables.length; i++) {
    const table = tables[i]!;
    byName.set(table.name, table);
    indexByName.set(table.name, i);
    if (table.attach !== undefined) withAttach.push(table);
    if (table.supplement !== undefined) withSupplement.push(table);
    if (table.digest !== undefined) {
      const keyFilter =
        table.name === "shapes"
          ? "shapes"
          : table.name === "unions"
            ? "unions"
            : table.name === "recordLinks"
              ? "recordLinks"
              : "any";
      withDigest.push({ index: i, table, keyFilter });
    }
    if (table.contents !== undefined) withContents.push(i);
  }
  cached = { byName, indexByName, withAttach, withSupplement, withDigest, withContents };
  tableIndexCache.set(tables, cached);
  return cached;
}

/** Lowers `name` with its events recording, and makes its record. The unit
 * has a record when every table that grew is appendable and holds the
 * entries it held before, every field is as it was or a flag that was set,
 * statement totals grew by the recorded statements alone, no diagnostic was
 * emitted, every event resolves and the function encodes. */
export function recordUnit(
  host: WaveHost,
  name: string,
  contents: readonly (HeldContents | null)[] | null = null,
): RecordedUnit {
  const tables = host.tables;
  const tableIdx = tableIndexOf(tables);
  const tableCount = tables.length;
  const before: number[] = new Array<number>(tableCount);
  for (let i = 0; i < tableCount; i++) before[i] = tables[i]!.size();
  // Outside a recorded wave, the unit's own snapshot of the tables' content.
  let own: (HeldContents | null)[] | null = null;
  if (contents === null) {
    own = new Array<HeldContents | null>(tableCount).fill(null);
    for (const i of tableIdx.withContents) own[i] = tables[i]!.contents!();
  }
  const scalars = host.scalars;
  const scalarCount = scalars.length;
  const marks: ScalarMark[] = new Array<ScalarMark>(scalarCount);
  for (let i = 0; i < scalarCount; i++) marks[i] = scalars[i]!.mark();
  const counts = host.statementCounts();
  const recorder = new UnitEvents();
  const lowering = performance.now();
  const { fn, poisoned } = host.lowerRecorded(name, recorder);
  const lowerMs = performance.now() - lowering;
  const reasons: string[] = [];
  const grown: number[] = [];
  const sizeChanged: number[] = [];
  for (let index = 0; index < tableCount; index++) {
    const table = tables[index]!;
    if (table.size() === before[index]) continue;
    sizeChanged.push(index);
    const blocked = table.blocked?.(before[index]!) ?? null;
    if (blocked !== null) reasons.push(`${table.name}:${blocked}`);
    else if (table.entries === undefined) reasons.push(table.name);
    else grown.push(index);
  }
  const events = [...recorder.events];
  for (let index = 0; index < scalarCount; index++) {
    const change = marks[index]!.change();
    if (change === "set")
      events.push({ kind: "flag", name: scalars[index]!.name, detail: null, index: 0 });
    else if (change === "changed") reasons.push(scalars[index]!.name);
  }
  let statements = 0;
  let failed = 0;
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (event.kind === "statement") statements++;
    else if (event.kind === "failedStatement") failed++;
    if (!host.resolves(event)) reasons.push(`event:${event.kind}`);
  }
  const now = host.statementCounts();
  if (now.total - counts.total !== statements || now.failed - counts.failed !== failed)
    reasons.push("statements");
  if (now.other !== counts.other) reasons.push("diagnostics");
  // When the unit already has refusal reasons, it will not be stored: skip
  // encoding `fn` and `table.entries!()`, doing only the minimal `%`-name
  // extraction needed to refresh shared held-table contents.
  if (reasons.length > 0) {
    if (own === null && contents !== null) {
      if (tableIdx.withContents.length > 0) {
        const names = new Set<string>(recorder.touched);
        if (fn !== null) collectNamedStrings(fn, names);
        for (const index of tableIdx.withContents) contents[index]?.refresh(names);
      }
      for (let s = 0; s < sizeChanged.length; s++) contents[sizeChanged[s]!]?.extend();
    }
    return { record: null, reasons, fn, before, lowerMs, files: null, fnDigest: null };
  }
  const encoded = fn === null ? null : encodeRecordFunction(fn);
  if (fn !== null && encoded === null) reasons.push("encoding");
  const added: Record<string, readonly string[]> = {};
  const supplementedExtras: string[] = [];
  if (reasons.length === 0) {
    const grownSet = tableIdx.withSupplement.length > 0 ? new Set<number>(grown) : null;
    if (grownSet === null) {
      for (const index of grown) {
        const table = tables[index];
        const beforeSize = before[index];
        if (table === undefined || beforeSize === undefined || table.entries === undefined)
          continue;
        const entries = table.entries(beforeSize);
        if (entries === null) reasons.push(`${table.name}:encoding`);
        else added[table.name] = entries;
      }
    } else {
      for (let index = 0; index < tableCount; index++) {
        const table = tables[index];
        if (table === undefined) continue;
        let base: string[] | undefined;
        if (grownSet.has(index)) {
          const beforeSize = before[index];
          if (beforeSize !== undefined && table.entries !== undefined) {
            const entries = table.entries(beforeSize);
            if (entries === null) {
              reasons.push(`${table.name}:encoding`);
              continue;
            }
            base = entries;
          }
        }
        if (table.supplement !== undefined) {
          const extra = table.supplement(events, base);
          if (extra !== null && extra.length > 0) {
            base = base === undefined ? extra : [...base, ...extra];
            for (const entry of extra) supplementedExtras.push(entry);
          }
        }
        if (base !== undefined) added[table.name] = base;
      }
    }
  }
  // A unit uses the entries its IR and new entries name: it reads them, and
  // a unit that changes one in place changes one it names.
  const texts: string[] = [];
  const binaryStrings: string[] = [];
  let extraFiles: string[] | null = null;
  if (typeof encoded?.fn === "string") texts.push(encoded.fn);
  for (let g = 0; g < grown.length; g++) {
    const index = grown[g]!;
    const table = tables[index]!;
    if (table.entryRefs !== undefined) {
      const refs = table.entryRefs(before[index]!);
      if (refs !== null) {
        for (let i = 0; i < refs.strings.length; i++) binaryStrings.push(refs.strings[i]!);
        for (let i = 0; i < refs.fallbackTexts.length; i++) texts.push(refs.fallbackTexts[i]!);
        if (refs.files.length > 0) {
          if (extraFiles === null) extraFiles = [];
          for (let i = 0; i < refs.files.length; i++) extraFiles.push(refs.files[i]!);
        }
        continue;
      }
    }
    const entries = added[table.name] ?? table.entries!(before[index]!);
    if (entries !== null) for (const entry of entries) texts.push(entry);
  }
  for (const extraText of supplementedExtras) texts.push(extraText);
  // A unit names every entry it writes: the ones its function shows, and the
  // ones it changed in place (UnitEvents.touch), which a function cannot.
  const names = quotedStrings(texts);
  if (encoded?.strings != null) namedStrings(encoded.strings, names);
  if (binaryStrings.length > 0) namedStrings(binaryStrings, names);
  for (const touched of recorder.touched) names.add(touched);
  if (own !== null) {
    if (reasons.length === 0)
      for (const index of tableIdx.withContents) {
        if (own[index]?.changed() != null) reasons.push(`${tables[index]!.name}:changed`);
      }
  } else if (contents !== null) {
    // A unit with a record must leave the entries it names as they were; a
    // unit without one keeps its changes.
    if (reasons.length === 0)
      for (const index of tableIdx.withContents) {
        if (contents[index]?.changedAmong(names) != null)
          reasons.push(`${tables[index]!.name}:changed`);
      }
    if (reasons.length > 0)
      for (const index of tableIdx.withContents) contents[index]?.refresh(names);
    for (let s = 0; s < sizeChanged.length; s++) contents[sizeChanged[s]!]?.extend();
  }
  const reads: Record<string, (readonly [string, string])[]> = {};
  if (reasons.length === 0 && names.size > 0)
    for (const { index, table, keyFilter } of tableIdx.withDigest) {
      const read: (readonly [string, string])[] = [];
      const limit = before[index]!;
      for (const key of names) {
        if (keyFilter === "shapes") {
          if (key.charCodeAt(0) !== 114 /* r */ || key.length !== 13) continue;
        } else if (keyFilter === "unions") {
          if (key.charCodeAt(0) !== 117 /* u */ || key.length !== 13) continue;
        } else if (keyFilter === "recordLinks") {
          if (key.charCodeAt(0) !== 37 /* % */ || !key.startsWith("%rec.compose.")) continue;
        }
        const digest = table.digest!(key, limit);
        if (digest !== null) read.push([key, digest]);
      }
      if (read.length > 0) reads[table.name] = read;
    }
  if (reasons.length > 0)
    return { record: null, reasons, fn, before, lowerMs, files: null, fnDigest: null };
  const fnDigest = fn === null || encoded === null ? null : functionDigest(fn);
  const recordedFiles =
    extraFiles === null
      ? (encoded?.files ?? null)
      : encoded?.files != null
        ? [...encoded.files, ...extraFiles]
        : extraFiles;
  return {
    record: { name, fn: encoded?.fn ?? null, poisoned, events, tables: added, reads },
    reasons,
    fn,
    before,
    lowerMs,
    files: recordedFiles,
    fnDigest,
  };
}

/** Lowers `wave` with every unit recorded. Without `reuse`, a unit with a
 * record keeps the results its record carries: the entries it added are
 * taken out of their tables and added again from the record, and its
 * function is the one decoded from the record. Otherwise, and for a unit
 * without a record, a unit keeps what lowering made.
 * Throws an InternalCompilerError when a unit changed the content of an
 * entry a table held when the unit started (JournalTable.contents), which
 * no record carries.
 * `lines`, when given, receives each unit's record as a JSON line. A unit
 * whose stored record `reuse` gives applies it, and lowers when it does not
 * apply. With `held`, the wave continues the content the waves before it
 * left (HeldTables), and the check waits for HeldTables.check. */
export function lowerWaveRecorded(
  host: WaveHost,
  wave: readonly string[],
  stats: WaveStats,
  lines: string[] | null = null,
  reuse: WaveReuse | null = null,
  held: HeldTables | null = null,
  prefetchedStored: ReadonlyMap<string, StoredRecord | null> | null = null,
): void {
  stats.waves++;
  const tables = host.tables;
  const contents = held ?? new HeldTables(tables, stats);
  const digestCache: DigestCache = new Map();
  let started = 0;
  for (const name of wave) {
    started = performance.now();
    let stored =
      prefetchedStored !== null && prefetchedStored.has(name)
        ? (prefetchedStored.get(name) ?? null)
        : (reuse?.stored(name) ?? null);
    stats.storedMs += performance.now() - started;
    let pending: Readonly<Record<string, readonly string[]>> = {};
    if (stored !== null && reuse!.verify) {
      // Verify mode lowers the units whose stored record would apply and
      // checks the record they lower to.
      if (recordApplies(host, stored.record, digestCache).length === 0)
        pending = pendingEntries(host, stored.record);
      else stored = null;
    } else if (stored !== null) {
      started = performance.now();
      const reasons = applyRecord(host, stored.record, stored.fn, digestCache);
      stats.applyMs += performance.now() - started;
      if (reasons.length === 0) {
        stats.units++;
        stats.recorded++;
        stats.applied++;
        contents.extendTaken();
        lines?.push(recordLine(stored.record, true));
        reuse!.note(name, stored.record, true, null);
        continue;
      }
      for (const reason of reasons)
        stats.reasons[`stored:${reason}`] = (stats.reasons[`stored:${reason}`] ?? 0) + 1;
    }
    if (reuse?.beforeLower?.(name) === true) {
      contents.extendTaken();
      digestCache.clear();
    }
    digestCache.clear();
    started = performance.now();
    const unit = recordUnit(host, name, contents.take());
    stats.recordMs += performance.now() - started;
    stats.lowerMs += unit.lowerMs;
    stats.units++;
    const record = unit.record;
    if (record === null) {
      lines?.push(JSON.stringify({ name, reasons: unit.reasons }));
      stats.unrecorded++;
      for (const reason of unit.reasons) stats.reasons[reason] = (stats.reasons[reason] ?? 0) + 1;
      host.store(name, unit.fn);
      if (stored !== null && reuse!.verify) reuse!.check(name, stored, pending, unit);
      reuse?.note(name, null, false, null);
      continue;
    }
    lines?.push(recordLine(record));
    stats.recorded++;
    // The serial mode replaces a unit's results by its record's, so that the
    // build's output is what applying the records gives. Reuse keeps what
    // lowering made: its records apply in later builds, which verify mode
    // and the edit-sequence tests check.
    let fn = unit.fn;
    const tableIdx = tableIndexOf(tables);
    if (reuse === null) {
      const replacing = performance.now();
      for (const [tableName, entries] of Object.entries(record.tables)) {
        const index = tableIdx.indexByName.get(tableName);
        if (index === undefined) continue;
        const table = tables[index]!;
        table.truncate!(unit.before[index]!);
        table.apply!(entries);
      }
      fn = record.fn === null ? null : decodeRecordFunction(record.fn);
      stats.replaceMs += performance.now() - replacing;
    }
    host.store(name, fn);
    // The record's function replaced what lowering made; a table whose
    // entries name its nodes attaches them to it (JournalTable.attach).
    if (reuse === null) {
      for (const table of tableIdx.withAttach) {
        if (record.tables[table.name] !== undefined) table.attach!();
      }
    }
    if (stored !== null && reuse!.verify) reuse!.check(name, stored, pending, unit);
    reuse?.note(name, record, false, unit.files, unit.fnDigest);
  }
  if (held === null) contents.check();
}

/** The content of the tables' entries that recorded units start from
 * (JournalTable.contents): units keep the content of the entries the
 * tables held when they started, since a record carries a unit's new
 * entries, not changes to others. Applying a stored record only adds
 * entries, so the content is taken when the first unit lowers, and not at
 * all when none does. Consecutive waves with nothing but checker prefetches
 * between them share one: the content a wave leaves, as the check finds it,
 * is the content the next one starts with. */
export class HeldTables {
  private contents: (HeldContents | null)[] | null = null;
  /** True when stored records applied since the last `take()` may have
   * appended new entries; flushed lazily before the next lowering unit
   * instead of rescanning every table after every applied record. */
  private stale = false;

  constructor(
    private readonly tables: readonly JournalTable[],
    private readonly stats: WaveStats,
  ) {}

  /** The held content, taken now when it was not yet. */
  take(): (HeldContents | null)[] {
    if (this.contents === null) {
      const taken = performance.now();
      this.contents = this.tables.map((table) =>
        table.contents === undefined ? null : table.contents(),
      );
      this.stale = false;
      this.stats.holdMs += performance.now() - taken;
    } else if (this.stale) {
      const taken = performance.now();
      this.stale = false;
      const idx = tableIndexOf(this.tables);
      for (const i of idx.withContents) this.contents[i]?.extend();
      this.stats.holdMs += performance.now() - taken;
    }
    return this.contents;
  }

  /** Marks that applied records may have added entries past the held ones,
   * to be extended before the next lowering unit takes the snapshot. */
  extendTaken(): void {
    if (this.contents !== null) this.stale = true;
  }

  /** Throws an InternalCompilerError when an entry a table held changed in
   * place since the content was taken, other than by the units that keep
   * their changes (HeldContents.refresh). */
  check(): void {
    const contents = this.contents;
    if (contents === null) return;
    const started = performance.now();
    const idx = tableIndexOf(this.tables);
    for (const index of idx.withContents) {
      const key = contents[index]?.changed() ?? null;
      if (key !== null)
        throw new InternalCompilerError(
          `a unit changed ${this.tables[index]!.name} entry ${key} in place without naming it, which no unit record carries`,
        );
    }
    this.stats.holdMs += performance.now() - started;
  }
}

/** Applies `record` in place of lowering its unit, at the unit's turn, or
 * returns why the unit has to lower instead. A record applies when every
 * entry it adds agrees with what the tables hold, it names only known
 * tables, every event resolves and every entry it reads is held with the
 * same content. Applying adds its entries, keeps its function (`stored`'s,
 * when the store keeps it apart from the record) and makes its events
 * again. */
/** Updates `digestCache` after `table.apply(entries)` without wiping unrelated
 * table buckets. */
export function updateDigestCacheForAppliedEntries(
  digestCache: DigestCache | undefined,
  table: JournalTable,
  entries: readonly string[],
): void {
  if (digestCache === undefined) return;
  const bucket = digestCache.get(table);
  if (bucket === undefined) return;
  if (table.name === "shapes") {
    let invalidateAll = false;
    for (const entry of entries) {
      const mutatedId = extractShapeMutatedId(entry);
      if (mutatedId === undefined) {
        invalidateAll = true;
        break;
      }
      if (mutatedId !== null) bucket.entries.delete(mutatedId);
    }
    if (invalidateAll) digestCache.delete(table);
    else bucket.size = table.size();
  } else if (
    table.appendOnlyDigest === true ||
    table.name === "unions" ||
    table.name === "recordLinks"
  ) {
    bucket.size = table.size();
  } else {
    digestCache.delete(table);
  }
}

export function applyRecord(
  host: WaveHost,
  record: UnitRecord,
  stored?: () => IrFunction | null,
  digestCache?: DigestCache,
): string[] {
  const reasons = recordApplies(host, record, digestCache);
  if (reasons.length > 0) return reasons;
  const idx = tableIndexOf(host.tables);
  const runTransactions =
    host.applyTransactions !== undefined &&
    (host.transactionTable === undefined || record.tables[host.transactionTable] !== undefined);
  const before = runTransactions ? host.tables.map((table) => table.size()) : null;
  for (const name in record.tables) {
    const entries = record.tables[name]!;
    const table = idx.byName.get(name);
    if (table === undefined || table.apply === undefined) continue;
    table.apply(entries);
    updateDigestCacheForAppliedEntries(digestCache, table, entries);
  }
  if (runTransactions && before !== null) {
    let txTracked: { readonly table: JournalTable; readonly size: number }[] | null = null;
    if (digestCache !== undefined && digestCache.size > 0) {
      txTracked = [];
      for (const table of digestCache.keys()) {
        txTracked.push({ table, size: table.size() });
      }
    }
    const txReasons = host.applyTransactions!(record, before, host.tables, digestCache);
    if (txReasons.length > 0) {
      for (let i = host.tables.length - 1; i >= 0; i--) {
        const table = host.tables[i]!;
        if (table.truncate !== undefined && table.size() > before[i]!) {
          table.truncate(before[i]!);
        }
      }
      if (digestCache !== undefined) digestCache.clear();
      return txReasons;
    }
    if (txTracked !== null && digestCache !== undefined) {
      for (const tracked of txTracked) {
        const nowSize = tracked.table.size();
        if (nowSize === tracked.size) continue;
        const bucket = digestCache.get(tracked.table);
        if (bucket === undefined || bucket.size === nowSize) continue;
        if (
          tracked.table.appendOnlyDigest === true ||
          tracked.table.name === "unions" ||
          tracked.table.name === "recordLinks"
        ) {
          bucket.size = nowSize;
        } else {
          digestCache.delete(tracked.table);
        }
      }
    }
  }
  const fn = record.poisoned
    ? null
    : stored !== undefined
      ? stored()
      : record.fn === null
        ? null
        : decodeRecordFunction(record.fn);
  host.keep(record.name, fn, record.events);
  // A table whose entries name nodes of the functions this build keeps
  // attaches them once they are kept (JournalTable.attach).
  for (const table of idx.withAttach) {
    if (record.tables[table.name] !== undefined) table.attach!();
  }
  return [];
}

/** The entries `record` adds that the tables do not hold yet, by table
 * name: what applying it would add at its unit's turn. */
export function pendingEntries(
  host: WaveHost,
  record: UnitRecord,
): Record<string, readonly string[]> {
  const idx = tableIndexOf(host.tables);
  const out: Record<string, readonly string[]> = {};
  for (const name in record.tables) {
    const entries = record.tables[name]!;
    const table = idx.byName.get(name);
    if (table === undefined) continue;
    const supplemented =
      table.supplement !== undefined
        ? new Set<string>(table.supplement(record.events, undefined) ?? [])
        : null;
    const pending = entries.filter(
      (entry) =>
        table.holds?.(entry) !== true || (supplemented !== null && supplemented.has(entry)),
    );
    if (pending.length > 0) out[name] = pending;
  }
  return out;
}

/** Why `record` does not apply at its unit's turn (applyRecord), or no
 * reasons when it does. */
export function recordApplies(
  host: WaveHost,
  record: UnitRecord,
  digestCache?: DigestCache,
): string[] {
  const idx = tableIndexOf(host.tables);
  let unknownTable: string | null = null;
  for (const name in record.tables) {
    const entries = record.tables[name]!;
    const table = idx.byName.get(name);
    if (table === undefined) {
      if (unknownTable === null) unknownTable = name;
      continue;
    }
    if (table.agrees === undefined || table.apply === undefined || !table.agrees(entries))
      return [`disagrees:${name}`];
  }
  if (unknownTable !== null) return [`unknown table:${unknownTable}`];
  for (let i = 0; i < record.events.length; i++) {
    const event = record.events[i]!;
    if (!host.resolves(event, record)) return [`event:${event.kind}`];
  }
  let unknownRead: string | null = null;
  for (const name in record.reads) {
    const reads = record.reads[name]!;
    const table = idx.byName.get(name);
    if (table === undefined) {
      if (unknownRead === null) unknownRead = name;
      continue;
    }
    if (table.digest === undefined) return [`unknown read:${name}`];
    const size = table.size();
    let tableCache: Map<string, string> | undefined;
    if (digestCache !== undefined) {
      let bucket = digestCache.get(table);
      if (bucket === undefined || bucket.size !== size) {
        bucket = { size, entries: new Map() };
        digestCache.set(table, bucket);
      }
      tableCache = bucket.entries;
    }
    for (let i = 0; i < reads.length; i++) {
      const pair = reads[i]!;
      const key = pair[0];
      const digest = pair[1];
      let actual: string | null;
      if (tableCache !== undefined) {
        const cached = tableCache.get(key);
        if (cached !== undefined) {
          actual = cached;
        } else {
          actual = table.digest(key, size);
          if (actual !== null) tableCache.set(key, actual);
        }
      } else {
        actual = table.digest(key, size);
      }
      if (actual !== digest) return [`read:${name}`];
    }
  }
  if (unknownRead !== null) return [`unknown read:${unknownRead}`];
  return [];
}

/** The content of a keyed table's entries (JournalTable.contents): each
 * entry's content (`text`: its encoded value, or the value itself when it
 * is a string or a number), and the order of the keys, since a table only
 * adds entries at the end. An entry is found by its key, or by the name its
 * value holds (`valueName`): a unit names the helper it got, not the key it
 * was looked up by. `text` answers undefined for a key the table does not
 * hold. `visitKeys` stops after the first key its visitor rejects. */
function keyedContents(
  size: () => number,
  visitKeys: (visit: (key: string) => boolean) => void,
  text: (key: string) => string | number | null | undefined,
  valueName: (key: string) => string | null,
): HeldContents {
  const texts = new Map<string, string | number | null>();
  let order: string[] = [];
  const byName = new Map<string, string>();
  const differs = (key: string): boolean => !Object.is(text(key), texts.get(key));
  const keyOf = (name: string): string | undefined => (texts.has(name) ? name : byName.get(name));
  const held: HeldContents = {
    extend: () => {
      if (texts.size >= size()) return;
      let skip = order.length;
      visitKeys((key) => {
        if (skip > 0) {
          skip--;
          if (texts.has(key)) return true;
        }
        if (!texts.has(key)) {
          texts.set(key, text(key) ?? null);
          order.push(key);
          const named = valueName(key);
          if (named !== null) byName.set(named, key);
        }
        return true;
      });
    },
    changed: () => {
      let index = 0;
      visitKeys((key) => {
        if (index >= order.length || key !== order[index]) return false;
        index++;
        return true;
      });
      if (index < order.length) return order[index]!;
      for (const key of order) if (differs(key)) return key;
      return null;
    },
    changedAmong: (names) => {
      for (const name of names) {
        const key = keyOf(name);
        if (key !== undefined && differs(key)) return key;
      }
      return null;
    },
    refresh: (names) => {
      for (const name of names) {
        const key = keyOf(name);
        if (key === undefined) continue;
        const now = text(key);
        if (now !== undefined) texts.set(key, now);
        else {
          texts.delete(key);
          order = order.filter((held) => held !== key);
        }
      }
    },
  };
  held.extend();
  return held;
}

/** Fast path for JSON-encoded strings with no backslash escapes (almost all
 * map keys and values in unit-reuse journal tables), avoiding `JSON.parse`
 * and its dynamic boxed allocations in self-hosted builds. */
function parseJsonStringFast(text: string): string {
  if (
    text.length >= 2 &&
    text.charCodeAt(0) === 34 &&
    text.charCodeAt(text.length - 1) === 34 &&
    text.indexOf("\\") < 0 &&
    text.indexOf('"', 1) === text.length - 1
  ) {
    return text.slice(1, -1);
  }
  return JSON.parse(text) as string;
}

/** An appendable table over a Map from strings to strings, such as helper
 * names by key. */
export function mapTable(name: string, map: Map<string, string>): JournalTable {
  return codecTable(
    name,
    map,
    (value) => JSON.stringify(value),
    parseJsonStringFast,
    (value) => value,
    (value) => value,
    (held, encoded) => parseJsonStringFast(encoded) === held,
  );
}

/** An appendable table over a Map from strings to numbers. */
export function countTable(name: string, map: Map<string, number>): JournalTable {
  return codecTable(
    name,
    map,
    (value) => String(value),
    (text) => Number(text),
    null,
    (value) => value,
    (held, encoded) => String(held) === encoded,
  );
}

/** An appendable table over a Map from strings to IR data, encoded as
 * JSON. JSON writes a number that is not finite as null, so a value whose
 * encoding holds a null does not encode. */
export function irDataTable<V>(name: string, map: Map<string, V>): JournalTable {
  return codecTable(
    name,
    map,
    (value) => {
      const text = JSON.stringify(value);
      return /[:,[]null\b/.test(text) ? null : text;
    },
    (text) => JSON.parse(text) as V,
  );
}

/** An appendable table over a Map from strings to values that `encode`
 * writes, or answers null for, and `decode` reads back. An entry is its key
 * as a JSON string, a line break and its value: a JSON string holds no line
 * break. A value that does not encode leaves its unit without a record.
 * `content` is what held contents compare (JournalTable.contents): the
 * encoding, or the value itself for a table of strings or numbers, which
 * only change by being replaced. */
export function codecTable<V>(
  name: string,
  map: Map<string, V>,
  encode: (value: V) => string | null,
  decode: (text: string) => V,
  nameOf: ((value: V) => string) | null = null,
  content: (value: V) => string | number | null = encode,
  agreesValue?: (held: V, encoded: string) => boolean,
): JournalTable {
  let lastEntries: readonly string[] | null = null;
  let lastParsed: { key: string; split: number }[] | null = null;
  return {
    name,
    size: () => map.size,
    entries: (from) => {
      const out: string[] = [];
      let index = 0;
      for (const [key, value] of map) {
        if (index++ < from) continue;
        const text = encode(value);
        if (text === null) return null;
        out.push(`${JSON.stringify(key)}\n${text}`);
      }
      return out;
    },
    agrees: (entries) => {
      const parsed = new Array<{ key: string; split: number }>(entries.length);
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const split = entry.indexOf("\n");
        const key = parseJsonStringFast(entry.slice(0, split));
        parsed[i] = { key, split };
        const held = map.get(key);
        if (held !== undefined) {
          const raw = entry.slice(split + 1);
          const same = agreesValue !== undefined ? agreesValue(held, raw) : encode(held) === raw;
          if (!same) {
            lastEntries = null;
            lastParsed = null;
            return false;
          }
        }
      }
      lastEntries = entries;
      lastParsed = parsed;
      return true;
    },
    holds: (entry) => map.has(parseJsonStringFast(entry.slice(0, entry.indexOf("\n")))),
    apply: (entries) => {
      const cached = entries === lastEntries ? lastParsed : null;
      lastEntries = null;
      lastParsed = null;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const split = cached !== null ? cached[i]!.split : entry.indexOf("\n");
        const key = cached !== null ? cached[i]!.key : parseJsonStringFast(entry.slice(0, split));
        if (!map.has(key)) map.set(key, decode(entry.slice(split + 1)));
      }
    },
    truncate: (from) => {
      const keys: string[] = [];
      let index = 0;
      for (const key of map.keys()) {
        if (index++ >= from) keys.push(key);
      }
      for (const key of keys) map.delete(key);
    },
    contents: () =>
      keyedContents(
        () => map.size,
        (visit) => {
          for (const [key] of map) if (!visit(key)) break;
        },
        (key) => {
          const value = map.get(key);
          return value === undefined ? undefined : content(value);
        },
        (key) => {
          const value = map.get(key);
          return value === undefined || nameOf === null ? null : nameOf(value);
        },
      ),
  };
}

/** An appendable table over a Set of strings. */
export function setTable(name: string, set: Set<string>): JournalTable {
  return {
    name,
    size: () => set.size,
    entries: (from) => {
      const out: string[] = [];
      let index = 0;
      for (const entry of set) {
        if (index++ >= from) out.push(entry);
      }
      return out;
    },
    agrees: () => true,
    holds: (entry) => set.has(entry),
    apply: (entries) => {
      for (const entry of entries) set.add(entry);
    },
    truncate: (from) => {
      const entries: string[] = [];
      let index = 0;
      for (const entry of set) {
        if (index++ >= from) entries.push(entry);
      }
      for (const entry of entries) set.delete(entry);
    },
    contents: () =>
      keyedContents(
        () => set.size,
        (visit) => {
          for (const key of set) if (!visit(key)) break;
        },
        (key) => (set.has(key) ? "" : undefined),
        () => null,
      ),
  };
}

/** An appendable table over a Map from strings to Sets of strings, tracked
 * by flattened `(key, value)` pairs in insertion order. */
export function mapOfSetsTable(name: string, map: Map<string, Set<string>>): JournalTable {
  const pairCount = (): number => {
    let count = 0;
    for (const values of map.values()) count += values.size;
    return count;
  };
  const encodePair = (key: string, value: string): string => JSON.stringify([key, value]);
  const decodePair = (entry: string): [string, string] => JSON.parse(entry) as [string, string];
  return {
    name,
    size: pairCount,
    entries: (from) => {
      const out: string[] = [];
      let index = 0;
      for (const [key, values] of map) {
        for (const value of values) {
          if (index++ >= from) out.push(encodePair(key, value));
        }
      }
      return out;
    },
    agrees: () => true,
    holds: (entry) => {
      const [key, value] = decodePair(entry);
      return map.get(key)?.has(value) === true;
    },
    apply: (entries) => {
      for (const entry of entries) {
        const [key, value] = decodePair(entry);
        let values = map.get(key);
        if (values === undefined) map.set(key, (values = new Set()));
        values.add(value);
      }
    },
    truncate: (from) => {
      const remove: [string, string][] = [];
      let index = 0;
      for (const [key, values] of map) {
        for (const value of values) {
          if (index++ >= from) remove.push([key, value]);
        }
      }
      for (const [key, value] of remove) {
        const values = map.get(key);
        if (values === undefined) continue;
        values.delete(value);
        if (values.size === 0) map.delete(key);
      }
    },
    contents: () =>
      keyedContents(
        pairCount,
        (visit) => {
          for (const [key, values] of map) {
            for (const value of values) {
              if (!visit(encodePair(key, value))) return;
            }
          }
        },
        (entry) => {
          const [key, value] = decodePair(entry);
          return map.get(key)?.has(value) === true ? "" : undefined;
        },
        () => null,
      ),
  };
}

/** An appendable list of functions this process holds one of per name. A
 * function whose name the list already holds is the same function, made by
 * an earlier unit. `changed` runs after the list changes, for indexes over
 * it. */
export function functionTable(
  name: string,
  functions: IrFunction[],
  has: (name: string) => boolean,
  changed: () => void = () => {},
): JournalTable {
  // The position of each function by name, for the functions indexed so far.
  let indexes = new Map<string, number>();
  let indexed = 0;
  const lookup = (key: string): number | undefined => {
    for (; indexed < functions.length; indexed++) indexes.set(functions[indexed]!.name, indexed);
    const index = indexes.get(key);
    return index !== undefined && functions[index]?.name === key ? index : undefined;
  };
  const indexOf = (key: string): number | undefined => {
    if (indexed > functions.length) {
      indexes = new Map();
      indexed = 0;
    }
    const index = lookup(key);
    if (index !== undefined || !has(key)) return index;
    // A list that was cut and grown again holds other functions at the
    // positions indexed before.
    indexes = new Map();
    indexed = 0;
    return lookup(key);
  };
  let lastEntries: readonly string[] | null = null;
  let lastDecoded: (IrFunction | null)[] | null = null;
  type CachedEncodedFn = {
    readonly text: string;
    readonly strings: readonly string[] | null;
    readonly files: readonly string[] | null;
  };
  const encodedMemo = new Map<IrFunction, CachedEncodedFn | null>();
  const digestMemo = new Map<IrFunction, string | null>();
  const encodeFullCached = (fn: IrFunction): CachedEncodedFn | null => {
    const cached = encodedMemo.get(fn);
    if (cached !== undefined) return cached;
    const enc = encodeUnitFunctionFull(fn);
    encodedMemo.set(fn, enc);
    return enc;
  };
  const encodeCached = (fn: IrFunction): string | null => {
    const enc = encodeFullCached(fn);
    return enc === null ? null : enc.text;
  };
  const digestCached = (fn: IrFunction): string | null => {
    const cached = digestMemo.get(fn);
    if (cached !== undefined) return cached;
    const text = encodeCached(fn);
    const d = text === null ? null : contentDigest(text);
    digestMemo.set(fn, d);
    return d;
  };
  return {
    name,
    appendOnlyDigest: true,
    size: () => functions.length,
    digest: (key, before) => {
      const index = indexOf(key);
      if (index === undefined || index >= before) return null;
      return digestCached(functions[index]!);
    },
    entries: (from) => {
      const out: string[] = [];
      for (let i = from; i < functions.length; i++) {
        const text = encodeCached(functions[i]!);
        if (text === null) return null;
        out.push(text);
      }
      return out;
    },
    entryRefs: (from) => {
      const strings: string[] = [];
      const files: string[] = [];
      const fallbackTexts: string[] = [];
      for (let i = from; i < functions.length; i++) {
        const enc = encodeFullCached(functions[i]!);
        if (enc === null) return null;
        if (enc.strings !== null) {
          for (let j = 0; j < enc.strings.length; j++) strings.push(enc.strings[j]!);
          if (enc.files !== null) {
            for (let j = 0; j < enc.files.length; j++) files.push(enc.files[j]!);
          }
        } else {
          fallbackTexts.push(enc.text);
        }
      }
      return { strings, files, fallbackTexts };
    },
    agrees: (entries) => {
      const decoded = new Array<IrFunction | null>(entries.length);
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const quickName = extractUnitFunctionName(entry);
        if (quickName !== null) {
          const existingIdx = indexOf(quickName);
          if (existingIdx !== undefined) {
            if (encodeCached(functions[existingIdx]!) !== entry) {
              lastEntries = null;
              lastDecoded = null;
              return false;
            }
            decoded[i] = null;
            continue;
          }
          if (has(quickName)) {
            lastEntries = null;
            lastDecoded = null;
            return false;
          }
        }
        const fn = decodeUnitFunction(entry);
        decoded[i] = fn;
        if (has(fn.name)) {
          const index = indexOf(fn.name);
          if (index === undefined || encodeCached(functions[index]!) !== entry) {
            lastEntries = null;
            lastDecoded = null;
            return false;
          }
        }
      }
      lastEntries = entries;
      lastDecoded = decoded;
      return true;
    },
    holds: (entry) => has(extractUnitFunctionName(entry) ?? decodeUnitFunction(entry).name),
    apply: (entries) => {
      const cached = entries === lastEntries ? lastDecoded : null;
      lastEntries = null;
      lastDecoded = null;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const pre = cached !== null ? cached[i] : undefined;
        if (pre === null) {
          const quickName = extractUnitFunctionName(entry);
          if (quickName !== null && (indexOf(quickName) !== undefined || has(quickName))) continue;
        }
        const fn = pre !== undefined && pre !== null ? pre : decodeUnitFunction(entry);
        if (indexOf(fn.name) === undefined && !has(fn.name)) {
          markFunctionUnshared(fn);
          encodedMemo.set(fn, { text: entry, strings: null, files: null });
          const pos = functions.length;
          functions.push(fn);
          if (indexed === pos) {
            indexes.set(fn.name, pos);
            indexed = pos + 1;
          }
        }
      }
    },
    truncate: (from) => {
      const shrank = functions.length > from;
      while (functions.length > from) {
        const popped = functions.pop()!;
        encodedMemo.delete(popped);
        digestMemo.delete(popped);
      }
      if (shrank) changed();
    },
    // Held functions reuse `digestCached(fn)` + O(1) structural header snapshots
    // instead of re-encoding and hashing every lifted/implicit function on every wave.
    contents: () => {
      interface HeldFnSnap {
        fn: IrFunction;
        digest: string | null;
        body: readonly unknown[];
        bodyLen: number;
        localsLen: number;
        paramsLen: number;
        returnType: IrFunction["returnType"];
      }
      const snaps: HeldFnSnap[] = [];
      const indexes = new Map<string, number>();
      const verifyDeep = process.env["SCRIPTC_INCR_VERIFY"] === "1";
      const freshDigest = (fn: IrFunction): string | null => {
        const text = encodeUnitFunction(fn);
        return text === null ? null : contentDigest(text);
      };
      const captureSnap = (fn: IrFunction, forceFresh: boolean): HeldFnSnap => {
        let digest: string | null;
        if (forceFresh) {
          encodedMemo.delete(fn);
          digestMemo.delete(fn);
          digest = digestCached(fn);
        } else if (verifyDeep) {
          digest = freshDigest(fn);
        } else {
          digest = digestCached(fn);
        }
        return {
          fn,
          digest,
          body: fn.body,
          bodyLen: fn.body.length,
          localsLen: fn.locals.length,
          paramsLen: fn.params.length,
          returnType: fn.returnType,
        };
      };
      const differs = (index: number): boolean => {
        if (index >= functions.length) return false;
        const fn = functions[index]!;
        const snap = snaps[index]!;
        if (
          fn !== snap.fn ||
          fn.body !== snap.body ||
          fn.body.length !== snap.bodyLen ||
          fn.locals.length !== snap.localsLen ||
          fn.params.length !== snap.paramsLen ||
          fn.returnType !== snap.returnType
        ) {
          encodedMemo.delete(fn);
          digestMemo.delete(fn);
          return digestCached(fn) !== snap.digest;
        }
        if (verifyDeep) {
          return freshDigest(fn) !== snap.digest;
        }
        return false;
      };
      const held: HeldContents = {
        extend: () => {
          for (let index = snaps.length; index < functions.length; index++) {
            const fn = functions[index]!;
            snaps.push(captureSnap(fn, false));
            indexes.set(fn.name, index);
          }
        },
        changed: () => {
          for (let index = 0; index < snaps.length; index++)
            if (differs(index)) return functions[index]!.name;
          return null;
        },
        changedAmong: (keys) => {
          for (const key of keys) {
            const index = indexes.get(key);
            if (index !== undefined && differs(index)) return key;
          }
          return null;
        },
        refresh: (keys) => {
          for (const key of keys) {
            const index = indexes.get(key);
            if (index !== undefined && index < functions.length) {
              snaps[index] = captureSnap(functions[index]!, true);
            }
          }
        },
      };
      held.extend();
      return held;
    },
  };
}

/** A table whose growth leaves the unit without a record. */
export function checkedTable(name: string, size: () => number): JournalTable {
  return { name, size };
}
