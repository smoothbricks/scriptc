/* The unit store of the embed entry points, against lowering without one.
 *
 * A request names where lowered units are kept between calls. Whatever a
 * call applies from there, the lowered IR it answers is the one a call
 * without a store answers for the same program, byte for byte: after no
 * change, after an edit to one function, and under another request. The
 * metadata counts what was applied and what was lowered, so each case also
 * states which units the edit reached. */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, test } from "vitest";
import {
  scriptcEmbedCopyIrAt,
  scriptcEmbedIrTotalLen,
  scriptcEmbedLowerBorrowed,
  scriptcEmbedLowerIrBorrowed,
} from "../src/embed/borrowed-lower.js";
import { EmbedTestHost, type EmbedTestOptions } from "./embed-host.js";

const SOURCES: Readonly<Record<string, string>> = {
  "main.ts": [
    'import { area, perimeter } from "./shapes.js";',
    'import { label, shout } from "./text.js";',
    'import { clamp, mean } from "./numbers.js";',
    "",
    "function report(width: number, height: number): string {",
    '  return label("area", area(width, height)) + " " + label("edge", perimeter(width, height));',
    "}",
    "",
    "function average(values: number[]): string {",
    '  return label("mean", mean(values));',
    "}",
    "",
    "console.log(report(3, 4));",
    'console.log(shout("done"), clamp(12, 0, 10), average([1, 2, 3]));',
    "",
  ].join("\n"),
  "shapes.ts": [
    "export function area(width: number, height: number): number {",
    "  return width * height;",
    "}",
    "",
    "export function perimeter(width: number, height: number): number {",
    "  return 2 * (width + height);",
    "}",
    "",
  ].join("\n"),
  "text.ts": [
    "export function label(name: string, value: number): string {",
    '  return name + "=" + String(value);',
    "}",
    "",
    "export function shout(text: string): string {",
    '  return text.toUpperCase() + "!";',
    "}",
    "",
  ].join("\n"),
  "numbers.ts": [
    "export function clamp(value: number, low: number, high: number): number {",
    "  return value < low ? low : value > high ? high : value;",
    "}",
    "",
    "export function mean(values: number[]): number {",
    "  let sum = 0;",
    "  for (const value of values) sum += value;",
    "  return values.length === 0 ? 0 : sum / values.length;",
    "}",
    "",
  ].join("\n"),
};

/** `mean` with another body: its signature, and every other declaration,
 * is as it was. */
const EDITED_MEAN = SOURCES["numbers.ts"]!.replace(
  "return values.length === 0 ? 0 : sum / values.length;",
  "return values.length > 0 ? sum / values.length : 0;",
);

const scratch: string[] = [];
const hosts: EmbedTestHost[] = [];

afterEach(() => {
  delete process.env["SCRIPTC_UNIT_STORE_DIR"];
});

afterAll(() => {
  for (const host of hosts) host.dispose();
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** A directory holding the program, with `edits` over its sources. */
function workspace(edits: Readonly<Record<string, string>> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-embed-units-"));
  scratch.push(dir);
  for (const [name, text] of Object.entries({ ...SOURCES, ...edits }))
    writeFileSync(join(dir, name), text);
  return dir;
}

/** A checked load of the program in `dir`. Every load of one directory
 * names the same files, as two builds of one checkout do. */
function load(dir: string, entries: Map<string, Uint8Array>): EmbedTestHost {
  const host = new EmbedTestHost(join(dir, "main.ts"));
  host.unitEntries = entries;
  hosts.push(host);
  return host;
}

interface Lowered {
  readonly ir: Buffer;
  readonly units: { applied: number; lowered: number; changed: string[] } | undefined;
}

const NO_FACTS = new Uint8Array(0);

/** A member of a metadata object. */
function member(value: unknown, name: string): unknown {
  return value !== null && typeof value === "object" ? Reflect.get(value, name) : undefined;
}

/** The `units` of a call's metadata, as the entry points write them. */
function unitsOf(meta: unknown): Lowered["units"] {
  const units = member(meta, "units");
  if (units === undefined) return undefined;
  const applied = member(units, "applied");
  const lowered = member(units, "lowered");
  const changed = member(units, "changed");
  if (typeof applied !== "number" || typeof lowered !== "number" || !Array.isArray(changed))
    throw new Error(`the metadata's units are malformed: ${JSON.stringify(units)}`);
  return { applied, lowered, changed: changed.map((name: unknown) => String(name)) };
}

/** The lowering phase's answer for `host`'s program. */
function lower(
  host: EmbedTestHost,
  options: EmbedTestOptions,
  factsIdentity: Uint8Array = NO_FACTS,
): Lowered {
  host.install();
  const request = host.request(options);
  expect(
    scriptcEmbedLowerIrBorrowed(request, request.length, factsIdentity, factsIdentity.length),
  ).toBe(0);
  const meta = host.result().meta;
  expect(meta).toMatchObject({ ok: true, error: "" });
  const ir = Buffer.alloc(scriptcEmbedIrTotalLen());
  expect(scriptcEmbedCopyIrAt(ir, 0, ir.length)).toBe(ir.length);
  return { ir, units: unitsOf(meta) };
}

const HOST_STORE: EmbedTestOptions = { unitStore: { host: true } };

test("a call without a unit store keeps nothing, whatever the environment names", () => {
  const dir = workspace();
  const stray = join(dir, "stray-units");
  process.env["SCRIPTC_UNIT_STORE_DIR"] = stray;
  const entries = new Map<string, Uint8Array>();
  const lowered = lower(load(dir, entries), {});
  expect(lowered.units).toBeUndefined();
  expect(entries.size).toBe(0);
  expect(readdirSync(dir)).not.toContain("stray-units");
});

test("a filled store answers the IR a cold lowering answers, and lowers only what an edit reaches", () => {
  const dir = workspace();
  const entries = new Map<string, Uint8Array>();
  const first = load(dir, entries);
  const cold = lower(first, {});

  // Into an empty store: every unit is lowered and kept.
  const filling = lower(first, HOST_STORE);
  expect(filling.ir.equals(cold.ir)).toBe(true);
  expect(filling.units?.applied).toBe(0);
  const all = filling.units!.changed;
  expect(filling.units?.lowered).toBe(all.length);
  expect(
    all
      .filter((name) => !name.startsWith("%init."))
      .map((name) => name.replace(/^%m\d+\./, ""))
      .sort(),
  ).toEqual(
    ["area", "average", "clamp", "label", "mean", "perimeter", "report", "shout"].sort(),
  );
  expect([...entries.keys()].filter((name) => name.startsWith("program/"))).toHaveLength(1);
  expect([...entries.keys()].filter((name) => name.startsWith("files/"))).toHaveLength(4);
  for (const name of entries.keys())
    expect(name).toMatch(/^(program|files|front-facts-v1)\/[0-9a-f]{64}$/);

  // Nothing changed: every unit is applied.
  const unchanged = lower(first, HOST_STORE);
  expect(unchanged.ir.equals(cold.ir)).toBe(true);
  expect(unchanged.units).toEqual({ applied: all.length, lowered: 0, changed: [] });

  // One function's body changes. A file's units are stored together and
  // apply while the file's text is the stored one, so the edited file's two
  // units are lowered. So is the one unit of another file that spells the
  // edited function's name, its caller. Every other unit is applied.
  writeFileSync(join(dir, "numbers.ts"), EDITED_MEAN);
  const edited = load(dir, entries);
  const editedCold = lower(edited, {});
  expect(editedCold.ir.equals(cold.ir)).toBe(false);
  const warm = lower(edited, HOST_STORE);
  expect(warm.ir.equals(editedCold.ir)).toBe(true);
  const reached = warm.units!.changed;
  expect(
    reached
      .filter((name) => !name.startsWith("%init."))
      .map((name) => name.replace(/^%m\d+\./, ""))
      .sort(),
  ).toEqual(["average", "clamp", "mean"]);
  expect(warm.units).toMatchObject({ applied: all.length - reached.length, lowered: reached.length });

  // The whole pipeline reads the same store, and answers the LLVM text a
  // call without one answers.
  const request = edited.request({});
  expect(scriptcEmbedLowerBorrowed(request, request.length, NO_FACTS, 0)).toBe(0);
  const plain = edited.result();
  const stored = edited.request(HOST_STORE);
  expect(scriptcEmbedLowerBorrowed(stored, stored.length, NO_FACTS, 0)).toBe(0);
  const reusing = edited.result();
  expect(reusing.llvm).toBe(plain.llvm);
  expect(reusing.meta).toMatchObject({ ok: true, units: { lowered: 0 } });
});

test("units stored under another request or by another compiler are not applied", () => {
  const dir = workspace();
  const entries = new Map<string, Uint8Array>();
  const host = load(dir, entries);
  const filled = lower(host, HOST_STORE);
  const count = filled.units!.lowered;
  expect(lower(host, HOST_STORE).units).toMatchObject({ applied: count, lowered: 0 });

  // Options that reach lowering.
  const kept: EmbedTestOptions = { keepExports: true, exportInit: "unit_init" };
  const keptCold = lower(host, kept);
  const keptStored = lower(host, { ...kept, ...HOST_STORE });
  expect(keptStored.units?.applied).toBe(0);
  expect(keptStored.ir.equals(keptCold.ir)).toBe(true);

  const defined: EmbedTestOptions = { define: { "process.env.MODE": "test" } };
  const definedCold = lower(host, defined);
  const definedStored = lower(host, { ...defined, ...HOST_STORE });
  expect(definedStored.units?.applied).toBe(0);
  expect(definedStored.ir.equals(definedCold.ir)).toBe(true);

  // Another build of the compiler.
  host.compilerDigest = "d".repeat(64);
  expect(lower(host, HOST_STORE).units).toMatchObject({ applied: 0, lowered: count });
  // A build that names none keeps no store at all.
  host.compilerDigest = "";
  const request = host.request(HOST_STORE);
  expect(scriptcEmbedLowerIrBorrowed(request, request.length, NO_FACTS, 0)).toBe(0);
  expect(host.result().meta).toMatchObject({ ok: false, error: /compiler digest/ });
  host.compilerDigest = "c".repeat(64);

  // Each kept its own entry: the first request's units still apply.
  expect(lower(host, HOST_STORE).units).toMatchObject({ applied: count, lowered: 0 });
});

test("the caller's facts select no unit, and the lowered IR is the one a cold lowering under them answers", () => {
  const dir = workspace();
  const entries = new Map<string, Uint8Array>();
  const host = load(dir, entries);
  const one = Buffer.from("facts-one", "utf8");
  const two = Buffer.from("facts-two", "utf8");
  const filled = lower(host, HOST_STORE, one);
  const count = filled.units!.lowered;
  // Lowering reads no fact, so the units of one set of facts are those of
  // another. The contract check and the lowering identity do read them.
  const coldTwo = lower(host, {}, two);
  expect(coldTwo.ir.equals(filled.ir)).toBe(false);
  const storedTwo = lower(host, HOST_STORE, two);
  expect(storedTwo.units).toMatchObject({ applied: count, lowered: 0 });
  expect(storedTwo.ir.equals(coldTwo.ir)).toBe(true);
});

test("a directory holds the same entries, and a request that names its store wrongly is refused", () => {
  const dir = workspace();
  const directory = join(dir, "units");
  const host = load(dir, new Map());
  const cold = lower(host, {});
  const filled = lower(host, { unitStore: { directory } });
  expect(filled.ir.equals(cold.ir)).toBe(true);
  expect(readdirSync(directory).sort()).toEqual(["files", "front-facts-v1", "program"]);
  expect(readdirSync(join(directory, "program"))).toHaveLength(1);
  expect(readdirSync(join(directory, "files"))).toHaveLength(4);
  const again = lower(host, { unitStore: { directory } });
  expect(again.ir.equals(cold.ir)).toBe(true);
  expect(again.units).toMatchObject({ applied: filled.units!.lowered, lowered: 0 });
  expect(host.unitEntries.size).toBe(0);

  for (const [unitStore, message] of [
    [{ directory: "units" }, /not an absolute path/],
    [{ directory, host: true }, /either a directory or the host/],
    [{}, /either a directory or the host/],
  ] as const) {
    const request = host.request({ unitStore });
    expect(scriptcEmbedLowerIrBorrowed(request, request.length, NO_FACTS, 0)).toBe(0);
    expect(host.result().meta).toMatchObject({ ok: false, error: message });
  }
});

test("units with local layout-preserving consts record, replay byte-identically, and skipGlobalDiagnostics omits global diag queries", () => {
  const dir = workspace({
    "layout.ts": [
      "interface Base { id: number; name: string }",
      "interface Rich extends Base { owned?: boolean; tag?: string }",
      "export function inspectBase(items: Rich[], item: Rich): number {",
      "  const view: Base[] = items;",
      "  const first: Base = item;",
      "  return view.length + first.id;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { inspectBase } from "./layout.js";',
      'import { area } from "./shapes.js";',
      "const sample = { id: 1, name: 'a', owned: true };",
      "console.log(inspectBase([sample], sample), area(2, 3));",
      "",
    ].join("\n"),
  });
  const entries = new Map<string, Uint8Array>();
  const host = load(dir, entries);
  const cold = lower(host, {});
  const filled = lower(host, HOST_STORE);
  expect(filled.ir.equals(cold.ir)).toBe(true);
  // Every unit — including inspectBase with local layout-preserving consts —
  // must record and apply on the unchanged rebuild with lowered === 0.
  const again = lower(host, HOST_STORE);
  expect(again.ir.equals(cold.ir)).toBe(true);
  expect(again.units).toMatchObject({ applied: filled.units!.lowered, lowered: 0, changed: [] });

  // skipGlobalDiagnostics produces byte-identical IR without querying getGlobalDiagnostics.
  const origQueryLen = (globalThis as Record<string, unknown>)["scriptcEmbedQueryLen"] as (
    method: string,
    payload: Uint8Array,
    length: number,
  ) => number;
  const methods: string[] = [];
  (globalThis as Record<string, unknown>)["scriptcEmbedQueryLen"] = (
    method: string,
    payload: Uint8Array,
    length: number,
  ) => {
    methods.push(method);
    return origQueryLen(method, payload, length);
  };
  try {
    const request = host.request({ skipGlobalDiagnostics: true });
    expect(scriptcEmbedLowerIrBorrowed(request, request.length, NO_FACTS, 0)).toBe(0);
    expect(host.result().meta).toMatchObject({ ok: true, error: "" });
    const ir = Buffer.alloc(scriptcEmbedIrTotalLen());
    expect(scriptcEmbedCopyIrAt(ir, 0, ir.length)).toBe(ir.length);
    expect(ir.equals(cold.ir)).toBe(true);
    expect(methods).not.toContain("getGlobalDiagnostics");
  } finally {
    (globalThis as Record<string, unknown>)["scriptcEmbedQueryLen"] = origQueryLen;
  }
});
