import { expect, test } from "vitest";
import type { Program, SourceFile } from "../ts7/adapter.js";
import { Lowerer } from "./lowerer.js";
import {
  applyRecord,
  checkedTable,
  contentDigest,
  decodeRecordFunction,
  encodeUnitFunction,
  flagScalar,
  functionTable,
  irDataTable,
  lowerWaveRecorded,
  mapOfSetsTable,
  mapTable,
  recordUnit,
  setTable,
  waveStats,
  type JournalTable,
  type UnitRecord,
  type WaveHost,
  type WaveReuse,
} from "./unit-journal.js";
import type { IrFunction } from "../../ir/ir.js";

const lowerer = (): Lowerer =>
  new Lowerer(
    { getTypeChecker: () => ({}), isSourceFileDefaultLibrary: () => false } as unknown as Program,
    { fileName: "/island/entry.ts" } as SourceFile,
    [],
  );

const isCollection = (value: unknown): boolean =>
  value instanceof Map || value instanceof Set || Array.isArray(value);

/** The registries whose collections their journalSizes and journalTable
 * cover, or that are memos of them, with those collections. */
const sized: Record<string, readonly string[]> = {
  shapes: [
    "keyedNameKeys",
    "byKey",
    "byId",
    "declaredOrderPriority",
    "declaredOrderCandidates",
    "derivedDeclaredOrderFinalizers",
    "shapes",
    "recIds",
    "pendingRec",
    "finalizedRec",
    "retiredRec",
    "extendedNames",
    "journalLog",
    "journalBorn",
    "journalChanges",
    "shapeVersions",
    "shapeContentVersions",
    "publicParamWidenings",
  ],
  unions: [
    "keyedNameKeys",
    "byKey",
    "byId",
    "armTags",
    "unions",
    "recIds",
    "pendingRec",
    "finalizedRec",
    "retiredRec",
    "failedRecursive",
    "unionVersions",
    "unionContentVersions",
  ],
  keyOrder: [
    "literals",
    "copies",
    "methodResults",
    "merges",
    "widths",
    "sourceProbes",
    "clones",
    "observed",
    "changed",
    "keptSourceShapes",
    "warnings",
    "journalLog",
    "journalWhy",
    "pendingAttach",
  ],
};

/** Scratch of the registries' own mapping (it unwinds before mapType returns). */
const scratch = new Set([
  "shapes.inProgress",
  "shapes.currentDeclaredOrderPriority",
  "unions.inProgress",
  "unions.pendingCollectionKeys",
]);

/** Owned objects whose collections are listed one by one. */
const owned = new Set(["coercions", "narrowing", "runtimeOptionalLocals", "positions"]);

test("every collection of the lowerer is journaled, checked or left out by name", () => {
  const subject = lowerer();
  const named = new Set([
    ...subject.journalTables().map((table) => table.name),
    ...Lowerer.unjournaled,
  ]);
  const missing: string[] = [];
  const fields = subject as unknown as Record<string, unknown>;
  for (const field of Object.keys(fields)) {
    const value = fields[field];
    if (isCollection(value)) {
      if (!named.has(field)) missing.push(field);
      continue;
    }
    if (value === null || typeof value !== "object") continue;
    const inner = value as Record<string, unknown>;
    const covered = sized[field];
    if (covered === undefined && !owned.has(field)) continue;
    for (const key of Object.keys(inner)) {
      const path = `${field}.${key}`;
      if (!isCollection(inner[key]) || scratch.has(path)) continue;
      if (covered !== undefined ? !covered.includes(key) : !named.has(path)) missing.push(path);
    }
  }
  expect(missing).toEqual([]);
});

test("every scalar field of the lowerer is journaled or left out by name", () => {
  const subject = lowerer();
  const named = new Set([
    ...subject.journalScalars().map((scalar) => scalar.name),
    ...Lowerer.unjournaled,
  ]);
  const fields = subject as unknown as Record<string, unknown>;
  const missing = Object.keys(fields).filter((field) => {
    const value = fields[field];
    if (isCollection(value) || typeof value === "function") return false;
    const scalar = value === null || value === undefined || typeof value !== "object";
    return scalar && !named.has(field);
  });
  expect(missing).toEqual([]);
});

test("every name the lists hold is a field of the lowerer", () => {
  const subject = lowerer();
  const fields = subject as unknown as Record<string, unknown>;
  const names = [
    ...subject.journalTables().map((table) => table.name),
    ...subject.journalScalars().map((scalar) => scalar.name),
    ...Lowerer.unjournaled,
  ];
  const missing = names.filter((name) => {
    const [head, key] = name.split(".");
    if (!(head! in fields)) return true;
    if (key === undefined) return false;
    const inner = fields[head!];
    return inner === null || typeof inner !== "object" || !(key in inner);
  });
  expect(missing).toEqual([]);
});

const fn = (name: string, ret: "f64" | "string" = "f64"): IrFunction =>
  ({
    name,
    params: [],
    returnType: { kind: ret },
    locals: [],
    body: [],
    loc: { file: "a.ts", start: 0, end: 0 },
  }) as unknown as IrFunction;

test("a map table hands over the entries added after a size", () => {
  const map = new Map<string, string>([["a", "%h.1"]]);
  const table = mapTable("helpers", map);
  map.set("b", "%h.2");
  map.set("c", "%h.3");
  const entries = table.entries!(1)!;
  expect(entries.length).toBe(2);
  const parent = new Map<string, string>([
    ["a", "%h.1"],
    ["c", "%h.3"],
  ]);
  mapTable("helpers", parent).apply!(entries);
  expect([...parent]).toEqual([
    ["a", "%h.1"],
    ["c", "%h.3"],
    ["b", "%h.2"],
  ]);
  table.truncate!(1);
  expect([...map]).toEqual([["a", "%h.1"]]);
});

test("a table's content snapshot notices changed, reordered and removed entries", () => {
  const map = new Map<string, string>([["a", "%h.1"]]);
  const held = mapTable("helpers", map).contents!();
  map.set("b", "%h.2");
  expect(held.changed()).toBeNull();
  map.set("a", "%h.9");
  expect(held.changed()).toBe("a");
  // A unit names the helper it got, not the key it was looked up by.
  expect(held.changedAmong(new Set(["%h.1"]))).toBe("a");
  expect(held.changedAmong(new Set(["%h.2"]))).toBeNull();
  held.refresh(new Set(["%h.1"]));
  expect(held.changed()).toBeNull();
  const set = new Set(["x", "y"]);
  const heldSet = setTable("names", set).contents!();
  set.delete("x");
  set.add("x");
  expect(heldSet.changed()).toBe("x");
  set.delete("x");
  expect(heldSet.changedAmong(new Set(["x"]))).toBe("x");
  heldSet.refresh(new Set(["x"]));
  expect(heldSet.changed()).toBeNull();
});

test("a function table keeps the function an earlier unit made", () => {
  const worker = [fn("%a")];
  const table = functionTable("lifted", worker, () => false);
  worker.push(fn("%b"), fn("%c"));
  const entries = table.entries!(1)!;
  const parent = [fn("%c", "string")];
  const target = functionTable("lifted", parent, (name) =>
    parent.some((other) => other.name === name),
  );
  target.apply!(entries);
  expect(parent.map((f) => [f.name, f.returnType.kind])).toEqual([
    ["%c", "string"],
    ["%b", "f64"],
  ]);
});

test("a set table adds what the parent lacks", () => {
  const set = new Set(["x"]);
  const table = setTable("names", set);
  set.add("y");
  const parent = new Set<string>();
  setTable("names", parent).apply!(table.entries!(1)!);
  expect([...parent]).toEqual(["y"]);
});

/** A wave host over one helper map, one checked list and one flag, whose
 * units are lowered by `lower`. */
function host(lower: (name: string, state: HostState) => IrFunction | null): {
  host: WaveHost;
  state: HostState;
} {
  const state: HostState = { helpers: new Map(), checked: [], flag: false, stored: new Map() };
  return {
    state,
    host: {
      tables: [
        mapTable("helpers", state.helpers),
        checkedTable("checked", () => state.checked.length),
      ],
      scalars: [
        flagScalar(
          "flag",
          () => state.flag,
          () => (state.flag = true),
        ),
      ],
      lowerRecorded: (name, events) => {
        events.record("edge", `%callee.${name}`);
        return { fn: lower(name, state), poisoned: false };
      },
      store: (name, unitFn) => {
        if (unitFn !== null) state.stored.set(name, unitFn);
      },
      statementCounts: () => ({ total: 0, failed: 0, other: 0 }),
      resolves: () => true,
      keep: () => {},
    },
  };
}

interface HostState {
  helpers: Map<string, string>;
  checked: string[];
  flag: boolean;
  stored: Map<string, IrFunction>;
}

test("a recorded wave keeps what the records carry, in wave order", () => {
  const made = new Map<string, IrFunction>();
  const { host: subject, state } = host((name, held) => {
    held.helpers.set(`key.${name}`, `%h.${name}`);
    if (name === "b") held.flag = true;
    if (name === "c") held.checked.push(name);
    const unitFn = fn(`%${name}`);
    made.set(name, unitFn);
    return unitFn;
  });
  const stats = waveStats();
  lowerWaveRecorded(subject, ["a", "b", "c"], stats);
  expect([...state.helpers.keys()]).toEqual(["key.a", "key.b", "key.c"]);
  expect(stats).toMatchObject({
    waves: 1,
    units: 3,
    recorded: 2,
    unrecorded: 1,
    reasons: { checked: 1 },
  });
  // Recorded units keep the function decoded from their record; the unit
  // without one keeps the function lowering made.
  expect(state.stored.get("a")).not.toBe(made.get("a"));
  expect(state.stored.get("a")).toEqual(made.get("a"));
  expect(state.stored.get("c")).toBe(made.get("c"));
});

test("a unit's record lists its events, flags and added entries", () => {
  const { host: subject } = host((name, held) => {
    held.helpers.set(`key.${name}`, `%h.${name}`);
    held.flag = true;
    return fn(`%${name}`);
  });
  const { record } = recordUnit(subject, "a");
  expect(record).not.toBeNull();
  expect(record!.events.map((event) => [event.kind, event.name])).toEqual([
    ["edge", "%callee.a"],
    ["flag", "flag"],
  ]);
  expect(record!.tables).toEqual({ helpers: [`"key.a"\n"%h.a"`] });
  // The function is in the binary encoding, and the rest is JSON data.
  const { fn: bytes, ...rest } = record!;
  expect(bytes).toBeInstanceOf(Uint8Array);
  expect(JSON.parse(JSON.stringify(rest))).toEqual(rest);
});

test("a unit that changes an entry it did not add has no record", () => {
  const { host: subject, state } = host((name, held) => {
    held.helpers.set("shared", `%h.${name}`);
    return null;
  });
  state.helpers.set("shared", "%h.first");
  const unit = recordUnit(subject, "a");
  expect(unit.record).toBeNull();
  expect(unit.reasons).toEqual(["helpers:changed"]);
});

test("a recorded wave throws when a unit changes a held function in place", () => {
  const functions = [fn("%shared")];
  const subject: WaveHost = {
    tables: [functionTable("lifted", functions, (name) => functions.some((f) => f.name === name))],
    scalars: [],
    lowerRecorded: (name) => {
      if (name === "b")
        functions[0]!.locals.push({ id: "x.0", name: "x", type: { kind: "f64" } } as never);
      return { fn: fn(`%${name}`), poisoned: false };
    },
    store: () => {},
    statementCounts: () => ({ total: 0, failed: 0, other: 0 }),
    resolves: () => true,
    keep: () => {},
  };
  lowerWaveRecorded(subject, ["a"], waveStats());
  expect(() => lowerWaveRecorded(subject, ["a", "b"], waveStats())).toThrow(
    "a unit changed lifted entry %shared in place without naming it",
  );
});

test("a recorded wave holds the entries an applied record adds after its first lowering unit", () => {
  // `first` lowers, which takes the wave's content; `a` applies a stored
  // record that adds `%added`; `b` changes `%added` in place without naming
  // it, which the end of the wave must see.
  const functions: IrFunction[] = [];
  const subject: WaveHost = {
    tables: [functionTable("lifted", functions, (name) => functions.some((f) => f.name === name))],
    scalars: [],
    lowerRecorded: (name) => {
      if (name === "b")
        functions
          .find((f) => f.name === "%added")!
          .locals.push({ id: "x.0", name: "x", type: { kind: "f64" } } as never);
      return { fn: fn(`%${name}`), poisoned: false };
    },
    store: () => {},
    statementCounts: () => ({ total: 0, failed: 0, other: 0 }),
    resolves: () => true,
    keep: () => {},
  };
  const stored: UnitRecord = {
    name: "a",
    fn: null,
    poisoned: false,
    events: [],
    tables: { lifted: [encodeUnitFunction(fn("%added"))!] },
    reads: {},
  };
  const reuse: WaveReuse = {
    stored: (name) => (name === "a" ? { record: stored, fn: () => null } : null),
    verify: false,
    check: () => {},
    note: () => {},
  };
  const stats = waveStats();
  expect(() => lowerWaveRecorded(subject, ["first", "a", "b"], stats, null, reuse)).toThrow(
    "a unit changed lifted entry %added in place without naming it",
  );
  expect(stats.applied).toBe(1);
});

/** A wave host over one function table holding `%shared` and one checked
 * list, whose units change `%shared` in place and name it in their IR. */
function sharedHost(grows: (name: string) => boolean): { host: WaveHost; checked: string[] } {
  const functions = [fn("%shared")];
  const checked: string[] = [];
  return {
    checked,
    host: {
      tables: [
        functionTable("lifted", functions, (name) => functions.some((f) => f.name === name)),
        checkedTable("checked", () => checked.length),
      ],
      scalars: [],
      lowerRecorded: (name) => {
        functions[0]!.body = [{ kind: "exprStmt", note: name } as never];
        if (grows(name)) checked.push(name);
        return {
          fn: { ...fn(`%${name}`), body: [{ kind: "call", callee: "%shared" } as never] },
          poisoned: false,
        };
      },
      store: () => {},
      statementCounts: () => ({ total: 0, failed: 0, other: 0 }),
      resolves: () => true,
      keep: () => {},
    },
  };
}

test("units without a record may change a function they name in place", () => {
  const { host: subject } = sharedHost(() => true);
  const stats = waveStats();
  lowerWaveRecorded(subject, ["a", "b"], stats);
  expect(stats).toMatchObject({ recorded: 0, unrecorded: 2, reasons: { checked: 2 } });
});

test("a unit that changes a function it names in place has no record", () => {
  const { host: subject } = sharedHost(() => false);
  const stats = waveStats();
  lowerWaveRecorded(subject, ["a"], stats);
  expect(stats).toMatchObject({ recorded: 0, unrecorded: 1, reasons: { "lifted:changed": 1 } });
});

test("a record's binary function names the held functions its strings name", () => {
  const functions = [fn("%shared")];
  const loc = { file: "b.ts", start: 0, end: 0 };
  const subject: WaveHost = {
    tables: [functionTable("lifted", functions, (name) => functions.some((f) => f.name === name))],
    scalars: [],
    lowerRecorded: () => ({
      fn: {
        ...fn("%a"),
        body: [
          {
            kind: "exprStmt",
            expr: { kind: "call", callee: "%shared", args: [], type: { kind: "f64" }, loc },
            loc,
          },
        ] as never,
      },
      poisoned: false,
    }),
    store: () => {},
    statementCounts: () => ({ total: 0, failed: 0, other: 0 }),
    resolves: () => true,
    keep: () => {},
  };
  const unit = recordUnit(subject, "a");
  expect(unit.record!.fn).toBeInstanceOf(Uint8Array);
  expect(unit.record!.reads).toEqual({
    lifted: [["%shared", contentDigest(encodeUnitFunction(functions[0]!)!)]],
  });
  // The files of the function's source positions, for reuse to check.
  expect([...unit.files!].sort()).toEqual(["a.ts", "b.ts"]);
  expect(decodeRecordFunction(unit.record!.fn!)).toEqual(unit.fn);
});

test("a record lists the held functions it names, with their digests", () => {
  const functions = [fn("%shared"), fn("%unused")];
  const subject: WaveHost = {
    tables: [functionTable("lifted", functions, (name) => functions.some((f) => f.name === name))],
    scalars: [],
    lowerRecorded: () => {
      functions.push(fn("%own"));
      return {
        fn: {
          ...fn("%a"),
          body: [
            { kind: "call", callee: "%shared" },
            { kind: "call", callee: "%own" },
          ] as never,
        },
        poisoned: false,
      };
    },
    store: () => {},
    statementCounts: () => ({ total: 0, failed: 0, other: 0 }),
    resolves: () => true,
    keep: () => {},
  };
  const { record } = recordUnit(subject, "a");
  // The function the unit added is in its entries, not its reads.
  expect(record!.reads).toEqual({
    lifted: [["%shared", contentDigest(encodeUnitFunction(functions[0]!)!)]],
  });
  expect(Object.keys(record!.tables)).toEqual(["lifted"]);
});

/** A wave host over one keyed IR-data table (like builtinCheckedValues) that
 * `a` adds `%k` to and `b` changes in place, naming it through
 * UnitEvents.touch when `touch` says so. */
function rewriteHost(touch: boolean): WaveHost {
  const values = new Map<string, { loc: number }>();
  return {
    tables: [irDataTable("checkedValues", values)],
    scalars: [],
    lowerRecorded: (name, events) => {
      if (name === "a") values.set("%k", { loc: 1 });
      if (name === "b") {
        values.set("%k", { loc: 2 });
        if (touch) events.touch("%k");
      }
      return { fn: fn(`%${name}`), poisoned: false };
    },
    store: () => {},
    statementCounts: () => ({ total: 0, failed: 0, other: 0 }),
    resolves: () => true,
    keep: () => {},
  };
}

test("a unit that touches the entry it changes in place keeps the held content", () => {
  // builtinCheckedValues is written at its location, so a second unit
  // overwrites the first one's entry; its IR cannot show that write. Touching
  // the name makes the change the unit's own, which HeldTables.check accepts.
  const stats = waveStats();
  expect(() => lowerWaveRecorded(rewriteHost(true), ["a", "b"], stats)).not.toThrow();
  expect(stats.reasons).toEqual({ "checkedValues:changed": 1 });
});

test("a unit that changes an entry in place without touching it fails the wave", () => {
  expect(() => lowerWaveRecorded(rewriteHost(false), ["a", "b"], waveStats())).toThrow(
    "a unit changed checkedValues entry %k in place without naming it",
  );
});

test("mapOfSetsTable appends, applies, truncates, and detects in-place changes", () => {
  const map = new Map<string, Set<string>>([["k1", new Set(["a"])]]);
  const table = mapOfSetsTable("dispatches", map);
  expect(table.size()).toBe(1);
  map.get("k1")!.add("b");
  map.set("k2", new Set(["c"]));
  expect(table.size()).toBe(3);
  const added = table.entries!(1)!;
  expect(added.length).toBe(2);
  const target = new Map<string, Set<string>>([["k1", new Set(["a"])]]);
  const targetTable = mapOfSetsTable("dispatches", target);
  targetTable.apply!(added);
  expect([...target.get("k1")!]).toEqual(["a", "b"]);
  expect([...target.get("k2")!]).toEqual(["c"]);
  targetTable.truncate!(1);
  expect([...target.get("k1")!]).toEqual(["a"]);
  expect(target.has("k2")).toBe(false);
});

test("applyRecord rolls back all tables when applyTransactions returns reasons", () => {
  const helpers = new Map<string, string>([["existing", "%h.0"]]);
  const kept: string[] = [];
  const subject: WaveHost = {
    tables: [mapTable("helpers", helpers)],
    scalars: [],
    lowerRecorded: () => ({ fn: fn("%u"), poisoned: false }),
    store: () => {},
    statementCounts: () => ({ total: 0, failed: 0, other: 0 }),
    resolves: () => true,
    applyTransactions: () => ["genericInstance:%g%abc"],
    keep: (name) => {
      kept.push(name);
    },
  };
  const record: UnitRecord = {
    name: "%u",
    fn: encodeUnitFunction(fn("%u")),
    poisoned: false,
    events: [],
    tables: { helpers: ['"newKey"\n"%h.1"'] },
    reads: {},
  };
  const reasons = applyRecord(subject, record);
  expect(reasons).toEqual(["genericInstance:%g%abc"]);
  expect([...helpers]).toEqual([["existing", "%h.0"]]);
  expect(kept).toEqual([]);
});

test("lowerWaveRecorded memoizes table.digest across applied hits and invalidates per-table on apply or lower", () => {
  const entries = new Map<string, string>([["%k", "v1"]]);
  let digestCalls = 0;
  let otherDigestCalls = 0;
  const tableA = {
    name: "tableA",
    size: () => entries.size,
    digest: (key: string) => {
      if (key === "%k") digestCalls++;
      const v = entries.get(key);
      return v === undefined ? null : contentDigest(v);
    },
    agrees: () => true,
    apply: (added: readonly string[]) => {
      for (const item of added) {
        const [k, v] = JSON.parse(item) as [string, string];
        entries.set(k, v);
      }
    },
  };
  const other = new Map<string, string>([["%o", "ov1"]]);
  const tableB = {
    name: "tableB",
    size: () => other.size,
    digest: (key: string) => {
      if (key === "%o") otherDigestCalls++;
      const v = other.get(key);
      return v === undefined ? null : contentDigest(v);
    },
    agrees: () => true,
    apply: (added: readonly string[]) => {
      for (const item of added) {
        const [k, v] = JSON.parse(item) as [string, string];
        other.set(k, v);
      }
    },
  };
  const subject: WaveHost = {
    tables: [tableA, tableB],
    scalars: [],
    lowerRecorded: (name) => {
      if (name === "u4") entries.set("%k", "v2");
      return { fn: fn(`%${name}`), poisoned: false };
    },
    store: () => {},
    statementCounts: () => ({ total: 0, failed: 0, other: 0 }),
    resolves: () => true,
    keep: () => {},
  };
  const d1 = contentDigest("v1");
  const dOther = contentDigest("ov1");
  const mkRec = (name: string, tables: Record<string, readonly string[]> = {}): UnitRecord => ({
    name,
    fn: null,
    poisoned: false,
    events: [],
    tables,
    reads: { tableA: [["%k", d1]], tableB: [["%o", dOther]] },
  });
  const stored = new Map<string, UnitRecord>([
    ["u1", mkRec("u1")],
    ["u2", mkRec("u2")],
    // u3 writes to tableA only, invalidating tableA's digest cache but not tableB's.
    ["u3", mkRec("u3", { tableA: [JSON.stringify(["%added", "x"])] })],
    // u3b reads both after tableA mutated.
    ["u3b", mkRec("u3b")],
    // u5 tries to apply after u4 lowered and mutated %k -> must miss digest check!
    ["u5", mkRec("u5")],
  ]);
  const reuse: WaveReuse = {
    stored: (name) => {
      const rec = stored.get(name);
      return rec === undefined ? null : { record: rec, fn: () => null };
    },
    verify: false,
    check: () => {},
    note: () => {},
  };
  const stats = waveStats();
  lowerWaveRecorded(subject, ["u1", "u2", "u3", "u3b", "u4", "u5"], stats, null, reuse);
  // u1, u2, u3, u3b all applied; u4 lowered and mutated %k -> u5 failed read:tableA and lowered.
  expect(stats.applied).toBe(4);
  expect(stats.reasons["stored:read:tableA"]).toBe(1);
  // tableB was never mutated during u1..u3b, so only 1 digest call for u1..u3b + 1 for u5 after u4 lowered.
  expect(otherDigestCalls).toBeLessThanOrEqual(2);
  // tableA was computed on u1, cached on u2 & u3, invalidated by u3's apply, recomputed on u3b, and recomputed on u5.
  expect(digestCalls).toBe(3);
});

test("functionTable does not invoke changed on append-only apply, only on truncate", () => {
  const functions = [fn("%a")];
  let changedCalls = 0;
  const table = functionTable(
    "lifted",
    functions,
    (name) => functions.some((f) => f.name === name),
    () => {
      changedCalls++;
    },
  );
  table.apply!([encodeUnitFunction(fn("%b"))!]);
  expect(changedCalls).toBe(0);
  expect(table.digest!("%b", 2)).toBe(contentDigest(encodeUnitFunction(fn("%b"))!));
  table.truncate!(1);
  expect(changedCalls).toBe(1);
  expect(table.digest!("%b", 2)).toBeNull();
});

test("applyRecord preserves digests for append-only tables and selectively invalidates shapes, and skips attach when table absent", () => {
  const shapeData = new Map<string, string>([
    ["r_111111111111", "v1"],
    ["r_222222222222", "v2"],
  ]);
  const unionData = new Map<string, string>([["u_111111111111", "uv1"]]);
  let r1Calls = 0;
  let r2Calls = 0;
  let u1Calls = 0;
  let attachCalls = 0;

  const shapesTable: JournalTable = {
    name: "shapes",
    size: () => shapeData.size,
    digest: (key: string) => {
      if (key === "r_111111111111") r1Calls++;
      if (key === "r_222222222222") r2Calls++;
      const v = shapeData.get(key);
      return v === undefined ? null : contentDigest(v);
    },
    agrees: () => true,
    apply: (entries: readonly string[]) => {
      for (const e of entries) {
        const op = JSON.parse(e) as { k: string; id: string };
        if (op.k === "intern") shapeData.set(op.id, "new");
        else if (op.k === "extend") shapeData.set(op.id, "v2_ext");
      }
    },
  };
  const unionsTable: JournalTable = {
    name: "unions",
    size: () => unionData.size,
    digest: (key: string) => {
      if (key === "u_111111111111") u1Calls++;
      const v = unionData.get(key);
      return v === undefined ? null : contentDigest(v);
    },
    agrees: () => true,
    apply: (entries: readonly string[]) => {
      for (const e of entries) {
        const def = JSON.parse(e) as { id: string };
        unionData.set(def.id, "new_u");
      }
    },
  };
  const keyOrderTable: JournalTable = {
    name: "keyOrder",
    size: () => 0,
    agrees: () => true,
    apply: () => {},
    attach: () => {
      attachCalls++;
    },
  };
  const subject: WaveHost = {
    tables: [shapesTable, unionsTable, keyOrderTable],
    scalars: [],
    lowerRecorded: (name) => ({ fn: fn(`%${name}`), poisoned: false }),
    store: () => {},
    statementCounts: () => ({ total: 0, failed: 0, other: 0 }),
    resolves: () => true,
    keep: () => {},
  };

  const dR1 = contentDigest("v1");
  const dR2 = contentDigest("v2");
  const dR2Ext = contentDigest("v2_ext");
  const dU1 = contentDigest("uv1");

  const stored = new Map<string, UnitRecord>([
    [
      "u1",
      {
        name: "u1",
        fn: null,
        poisoned: false,
        events: [],
        tables: {
          shapes: ['{"k":"intern","id":"r_333333333333"}'],
          unions: ['{"id":"u_222222222222"}'],
        },
        reads: {
          shapes: [
            ["r_111111111111", dR1],
            ["r_222222222222", dR2],
          ],
          unions: [["u_111111111111", dU1]],
        },
      },
    ],
    [
      "u2",
      {
        name: "u2",
        fn: null,
        poisoned: false,
        events: [],
        tables: {
          shapes: ['{"k":"extend","id":"r_222222222222"}'],
          keyOrder: ['{"k":"observe","s":"r_111111111111"}'],
        },
        reads: {
          shapes: [
            ["r_111111111111", dR1],
            ["r_222222222222", dR2],
          ],
          unions: [["u_111111111111", dU1]],
        },
      },
    ],
    [
      "u3",
      {
        name: "u3",
        fn: null,
        poisoned: false,
        events: [],
        tables: {},
        reads: {
          shapes: [
            ["r_111111111111", dR1],
            ["r_222222222222", dR2Ext],
          ],
          unions: [["u_111111111111", dU1]],
        },
      },
    ],
  ]);

  const reuse: WaveReuse = {
    stored: (name) => {
      const rec = stored.get(name);
      return rec === undefined ? null : { record: rec, fn: () => null };
    },
    verify: false,
    check: () => {},
    note: () => {},
  };
  const stats = waveStats();
  lowerWaveRecorded(subject, ["u1", "u2", "u3"], stats, null, reuse);
  expect(stats.applied).toBe(3);
  // r_111111111111 was never mutated: computed once on u1, cached on u2 & u3!
  expect(r1Calls).toBe(1);
  // r_222222222222 was extended in u2: computed on u1, cached on u2, recomputed on u3!
  expect(r2Calls).toBe(2);
  // u_111111111111 (append-only unions): computed once on u1, cached on u2 & u3!
  expect(u1Calls).toBe(1);
  // keyOrder only appeared in u2's record.tables -> attach invoked once, not 3 times!
  expect(attachCalls).toBe(1);
});

test("applyRecord preserves digestCache across applyTransactions for unchanged and append-only tables", () => {
  const shapeData = new Map<string, string>([["r_111111111111", "v1"]]);
  const unionData = new Map<string, string>([["u_111111111111", "uv1"]]);
  const instQueue: string[] = [];
  let r1Calls = 0;
  let u1Calls = 0;

  const shapesTable: JournalTable = {
    name: "shapes",
    size: () => shapeData.size,
    digest: (key: string) => {
      if (key === "r_111111111111") r1Calls++;
      const v = shapeData.get(key);
      return v === undefined ? null : contentDigest(v);
    },
    agrees: () => true,
    apply: () => {},
  };
  const unionsTable: JournalTable = {
    name: "unions",
    appendOnlyDigest: true,
    size: () => unionData.size,
    digest: (key: string) => {
      if (key === "u_111111111111") u1Calls++;
      const v = unionData.get(key);
      return v === undefined ? null : contentDigest(v);
    },
    agrees: () => true,
    apply: () => {},
  };
  const instTable: JournalTable = {
    name: "instantiationQueue",
    size: () => instQueue.length,
    agrees: () => true,
    apply: (entries: readonly string[]) => {
      for (const e of entries) instQueue.push(e);
    },
    truncate: (from: number) => {
      instQueue.length = from;
    },
  };
  const subject: WaveHost = {
    tables: [shapesTable, unionsTable, instTable],
    scalars: [],
    lowerRecorded: (name) => ({ fn: fn(`%${name}`), poisoned: false }),
    store: () => {},
    statementCounts: () => ({ total: 0, failed: 0, other: 0 }),
    resolves: () => true,
    transactionTable: "instantiationQueue",
    applyTransactions: () => {
      // Appends a new union during transaction while leaving shapes untouched.
      unionData.set("u_222222222222", "uv2");
      return [];
    },
    keep: () => {},
  };
  const dR1 = contentDigest("v1");
  const dU1 = contentDigest("uv1");
  const stored = new Map<string, UnitRecord>([
    [
      "u1",
      {
        name: "u1",
        fn: null,
        poisoned: false,
        events: [],
        tables: { instantiationQueue: ['{"name":"%g$1"}'] },
        reads: {
          shapes: [["r_111111111111", dR1]],
          unions: [["u_111111111111", dU1]],
        },
      },
    ],
    [
      "u2",
      {
        name: "u2",
        fn: null,
        poisoned: false,
        events: [],
        tables: {},
        reads: {
          shapes: [["r_111111111111", dR1]],
          unions: [["u_111111111111", dU1]],
        },
      },
    ],
  ]);
  const stats = waveStats();
  lowerWaveRecorded(subject, ["u1", "u2"], stats, null, {
    stored: (name) => {
      const rec = stored.get(name);
      return rec === undefined ? null : { record: rec, fn: () => null };
    },
    verify: false,
    note: () => {},
    check: () => {},
  });
  expect(stats.applied).toBe(2);
  // Both shapes (untouched) and unions (appendOnlyDigest) must hit digestCache
  // on u2 with ZERO re-digest after u1's applyTransactions!
  expect(r1Calls).toBe(1);
  expect(u1Calls).toBe(1);
});
