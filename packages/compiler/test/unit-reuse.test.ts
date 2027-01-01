import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { compile } from "../src/index.js";
import { UnitReuse, directoryUnitStore } from "../src/frontend/lowering/unit-reuse.js";
import type * as ts from "../src/frontend/ts7/adapter.js";

const VARIABLES = [
  "SCRIPTC_CACHE_DIR",
  "SCRIPTC_INCR_LOWERING",
  "SCRIPTC_INCR_VERIFY",
  "SCRIPTC_LOWER_JOURNAL_DUMP",
  "SCRIPTC_UNIT_CHANGED_DUMP",
];

afterEach(() => {
  for (const name of VARIABLES) delete process.env[name];
});

/** A program in a scratch directory, built with unit reuse into its own
 * cache and without it. */
class Workspace {
  private builds = 0;
  constructor(readonly dir: string) {}

  static async create(files: Record<string, string>): Promise<Workspace> {
    const workspace = new Workspace(await mkdtemp(join(tmpdir(), "scriptc-unit-reuse-")));
    for (const [name, text] of Object.entries(files)) await workspace.write(name, text);
    return workspace;
  }

  write(name: string, text: string): Promise<void> {
    return writeFile(join(this.dir, name), text);
  }

  async edit(name: string, from: string, to: string): Promise<void> {
    const text = await readFile(join(this.dir, name), "utf8");
    expect(text, `${name} spells ${from}`).toContain(from);
    await this.write(name, text.replace(from, to));
  }

  private async lower(label: string, reuse: boolean, verify = false): Promise<string> {
    for (const name of VARIABLES) delete process.env[name];
    if (reuse) {
      process.env["SCRIPTC_CACHE_DIR"] = join(this.dir, "cache");
      process.env["SCRIPTC_INCR_LOWERING"] = "1";
      process.env["SCRIPTC_LOWER_JOURNAL_DUMP"] = join(this.dir, label);
      process.env["SCRIPTC_UNIT_CHANGED_DUMP"] = join(this.dir, `${label}.changed.json`);
      if (verify) process.env["SCRIPTC_INCR_VERIFY"] = "1";
    } else {
      // The contrast build: no reuse, which is now an explicit choice.
      process.env["SCRIPTC_INCR_LOWERING"] = "0";
    }
    const changedPath = join(this.dir, `${label}.changed.json`);
    this.changedUnits = [];
    const outPath = join(this.dir, `${label}.ir.json`);
    const result = await compile(join(this.dir, "main.ts"), {
      outDir: join(this.dir, "out"),
      outPath,
      outputKind: "ir",
      ...(this.define ? { define: this.define } : {}),
    });
    if (!result.ok)
      throw new Error(result.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    if (reuse) {
      try {
        this.changedUnits = JSON.parse(await readFile(changedPath, "utf8")) as string[];
      } catch {
        this.changedUnits = [];
      }
    }
    return readFile(outPath, "utf8");
  }

  /** The units with a record in the last build, recorded or applied. */
  units: string[] = [];

  /** The units the last reuse build lowered (SCRIPTC_UNIT_CHANGED_DUMP). */
  changedUnits: string[] = [];

  /** The units the reuse build of the last `build()` lowered. */
  buildChanged: string[] = [];

  /** The `--define` values of every build, when the program has them. */
  define: Record<string, string> | undefined;

  /** Builds with reuse, checks the IR against a build without it, and
   * returns the units whose stored records applied. A build in verify mode
   * follows and must give the same IR. */
  async build(): Promise<string[]> {
    const { reused, plain, applied } = await this.both();
    expect(reused).toBe(plain);
    return applied;
  }

  /** Builds with reuse and without it: the IR of each, and the units whose
   * stored records applied. A build in verify mode follows and must give
   * the IR of the build with reuse. */
  async both(): Promise<{ reused: string; plain: string; applied: string[] }> {
    const label = `build-${this.builds++}`;
    const reused = await this.lower(label, true);
    this.buildChanged = this.changedUnits;
    const plain = await this.lower(`${label}-plain`, false);
    const applied: string[] = [];
    this.units = [];
    for (const line of (await readFile(join(this.dir, label, "records.jsonl"), "utf8"))
      .trimEnd()
      .split("\n")) {
      // A unit without a record has a line with its reasons.
      const record = JSON.parse(line) as { name: string; applied?: boolean; reasons?: string[] };
      if (record.reasons !== undefined) continue;
      this.units.push(record.name);
      if (record.applied === true) applied.push(record.name);
    }
    this.units.sort();
    expect(await this.lower(`${label}-verify`, true, true)).toBe(reused);
    return { reused, plain, applied: applied.sort() };
  }

  dispose(): Promise<void> {
    return rm(this.dir, { recursive: true, force: true });
  }
}

const MODULES = {
  "shapes.ts": [
    "export function area(width: number, height: number): number {",
    "  return width * height;",
    "}",
    "export function label(name: string): string {",
    "  return `shape ${name}`;",
    "}",
    "export class Box {",
    "  constructor(readonly width: number) {}",
    "  scaled(by: number): number {",
    "    return this.width * by;",
    "  }",
    "  named(): string {",
    "    return label(`box ${this.width}`);",
    "  }",
    "}",
    "",
  ].join("\n"),
  "report.ts": [
    'import { Box, area } from "./shapes.js";',
    "export function report(sizes: number[]): number {",
    "  let total = 0;",
    "  for (const size of sizes) total += area(size, size);",
    "  return total;",
    "}",
    "export function describe(box: Box): string {",
    "  return `${box.named()} ${box.scaled(2)}`;",
    "}",
    "export function twice(value: number): number {",
    "  return value * 2;",
    "}",
    "",
  ].join("\n"),
  "format.ts": [
    "export function pad(text: string, width: number): string {",
    "  return text.padStart(width);",
    "}",
    "",
  ].join("\n"),
  "main.ts": [
    'import { Box, label } from "./shapes.js";',
    'import { describe, report, twice } from "./report.js";',
    'import { pad } from "./format.js";',
    'console.log(report([1, 2, 3]), describe(new Box(4)), label("main"), twice(3), pad("x", 4));',
    "",
  ].join("\n"),
};

/** Whether `applied` holds a unit named `name`. */
const has = (applied: readonly string[], name: string): boolean =>
  applied.some((unit) => unit.endsWith(`.${name}`) || unit === name);

test("an implicit instance a record added is not lowered again by a later unit", async () => {
  // The program is the corpus case for this: its second build records, and
  // its third applies the records while another unit demands the same
  // implicit instance at its call site. The recorded function is the one the
  // module must hold, and a caller that lowers against it reads its return
  // type. That caller is edited before the last build, so it lowers.
  const root = await mkdtemp(join(tmpdir(), "scriptc-unit-reuse-instance-"));
  const app = join(root, "jose");
  const entry = join(app, "main.mjs");
  const cache = join(root, "cache");
  const caller = join(app, "node_modules/jose/dist/webapi/lib/key_management.js");
  try {
    await cp(
      fileURLToPath(new URL("../../../tests/corpus/jose-jwe-asymmetric", import.meta.url)),
      app,
      { recursive: true },
    );
    for (const name of VARIABLES) delete process.env[name];
    process.env["SCRIPTC_CACHE_DIR"] = cache;
    process.env["SCRIPTC_INCR_LOWERING"] = "1";
    process.env["SCRIPTC_INCR_VERIFY"] = "1";
    const outputs: string[] = [];
    for (const build of [1, 2, 3]) {
      const outPath = join(cache, `build-${build}.ll`);
      const result = await compile(entry, {
        outDir: join(cache, "out"),
        outPath,
        outputKind: "llvm",
      });
      expect(
        result.ok,
        `build ${build}: ${result.ok ? "" : result.diagnostics.map((d) => d.code).join(",")}`,
      ).toBe(true);
      outputs.push(await readFile(outPath, "utf8"));
    }
    expect(outputs[2]).toBe(outputs[0]);
    // A caller of the instance, edited so it lowers against the record.
    const text = await readFile(caller, "utf8");
    expect(text).toContain("  checkUsage(key, usage);");
    await writeFile(
      caller,
      text.replace("  checkUsage(key, usage);", "  void 0;\n  checkUsage(key, usage);"),
    );
    const reusedPath = join(cache, "reused.ll");
    const reused = await compile(entry, {
      outDir: join(cache, "out"),
      outPath: reusedPath,
      outputKind: "llvm",
    });
    expect(reused.ok, reused.ok ? "" : reused.diagnostics.map((d) => d.code).join(",")).toBe(true);
    for (const name of VARIABLES) delete process.env[name];
    const freshPath = join(root, "fresh.ll");
    const fresh = await compile(entry, {
      outDir: join(root, "out"),
      outPath: freshPath,
      outputKind: "llvm",
    });
    expect(fresh.ok, fresh.ok ? "" : fresh.diagnostics.map((d) => d.code).join(",")).toBe(true);
    expect(await readFile(reusedPath, "utf8")).toBe(await readFile(freshPath, "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 300_000);

test("an unchanged rebuild applies every unit's stored record", async () => {
  const workspace = await Workspace.create(MODULES);
  try {
    // The first build into the cache records nothing; build()'s verify build
    // after it finds the tables and records.
    expect(await workspace.build()).toEqual([]);
    const units = workspace.units;
    expect(units.length).toBeGreaterThan(4);
    expect(await workspace.build()).toEqual(units);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("a unit that interns a shape keeps a record, and the next build applies it", async () => {
  // `make` builds a record literal its own lowering interns: the shape table
  // grows under the unit, which a record carries (type-mapper.ts
  // journalTable).
  const workspace = await Workspace.create({
    "main.ts": [
      "type Point = { x: number; y: number };",
      "function make(n: number): Point {",
      "  return { x: n, y: n * 2 };",
      "}",
      "console.log(make(2).x, make(2).y);",
      "",
    ].join("\n"),
  });
  try {
    expect(await workspace.build()).toEqual([]);
    expect(has(workspace.units, "make")).toBe(true);
    expect(has(await workspace.build(), "make")).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("a unit that adds a key-order note keeps a record, and the next build applies it", async () => {
  // `twice` builds a literal of a shape the init already interned: only the
  // key-order notes grow under the unit (key-order-witness.ts journalTable).
  const workspace = await Workspace.create({
    "main.ts": [
      "type Point = { x: number; y: number };",
      "const start: Point = { x: 1, y: 2 };",
      "function twice(p: Point): Point {",
      "  return { x: p.x * 2, y: p.y * 2 };",
      "}",
      "console.log(start.x, twice(start).x);",
      "",
    ].join("\n"),
  });
  try {
    expect(await workspace.build()).toEqual([]);
    expect(has(workspace.units, "twice")).toBe(true);
    expect(has(await workspace.build(), "twice")).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("a body edit lowers the units of its file and the units that spell its name", async () => {
  const workspace = await Workspace.create(MODULES);
  try {
    await workspace.build();
    await workspace.edit("shapes.ts", "return width * height;", "return width * height + 1;");
    const applied = await workspace.build();
    // report() spells area(); twice() and pad() spell nothing whose
    // declaration changed. The units of shapes.ts lower again.
    expect(has(applied, "report")).toBe(false);
    expect(has(applied, "twice")).toBe(true);
    expect(has(applied, "pad")).toBe(true);
    expect(has(applied, "scaled")).toBe(false);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("a signature edit lowers the units whose text spells a name it reaches", async () => {
  const workspace = await Workspace.create(MODULES);
  try {
    await workspace.build();
    await workspace.edit(
      "shapes.ts",
      "  named(): string {",
      '  named(prefix = ""): string {\n    if (prefix !== "") return prefix;',
    );
    const applied = await workspace.build();
    // The member's surface changed, and with it the type of Box: the units
    // that spell named or Box lower again, the others apply.
    expect(has(applied, "named")).toBe(false);
    expect(has(applied, "report")).toBe(true);
    expect(has(applied, "twice")).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("an edit above every declaration of a file keeps the other files' units", async () => {
  const workspace = await Workspace.create(MODULES);
  try {
    await workspace.build();
    await workspace.edit(
      "shapes.ts",
      "export function area",
      "// A comment.\nexport function area",
    );
    const applied = await workspace.build();
    expect(has(applied, "report")).toBe(true);
    expect(has(applied, "twice")).toBe(true);
    expect(has(applied, "scaled")).toBe(false);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("an added declaration keeps the units that do not spell its name", async () => {
  const workspace = await Workspace.create(MODULES);
  try {
    await workspace.build();
    await workspace.edit(
      "report.ts",
      "export function describe",
      "export function unused(): number {\n  return 1;\n}\nexport function describe",
    );
    const applied = await workspace.build();
    expect(has(applied, "scaled")).toBe(true);
    expect(has(applied, "label")).toBe(true);
    expect(has(applied, "pad")).toBe(true);
    expect(has(applied, "twice")).toBe(false);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("units that use a module's namespace object lower again when its exports change", async () => {
  const workspace = await Workspace.create({
    "values.ts": "export let count = 1;\nexport function bump(): void {\n  count += 1;\n}\n",
    "main.ts": [
      'import * as values from "./values.js";',
      "function keys(): string {",
      '  return Object.keys(values).join(",");',
      "}",
      "function current(): number {",
      "  return values.count;",
      "}",
      "values.bump();",
      "console.log(keys(), current());",
      "",
    ].join("\n"),
  });
  try {
    await workspace.build();
    expect(await workspace.build()).toEqual(workspace.units);
    await workspace.write(
      "values.ts",
      "export let count = 1;\nexport function bump(): void {\n  count += 1;\n}\nexport const added = 2;\n",
    );
    // Both units spell the namespace binding, whose object gained a key.
    const applied = await workspace.build();
    expect(has(applied, "keys")).toBe(false);
    expect(has(applied, "current")).toBe(false);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("a unit whose record holds another file's positions lowers again when that file changes", async () => {
  const workspace = await Workspace.create({
    "lib.ts":
      'export function add(a: number, b: number): number {\n  return a + b;\n}\nexport const label = "lib";\n',
    "main.ts": [
      'import * as lib from "./lib.js";',
      "function show(): string {",
      "  const { add: plus, label: name } = lib;",
      "  return `${name} ${plus(1, 2)}`;",
      "}",
      "function other(): number {",
      "  return 42;",
      "}",
      "console.log(show(), other());",
      "",
    ].join("\n"),
  });
  try {
    await workspace.build();
    await workspace.edit("lib.ts", "export function add", "// A comment.\nexport function add");
    // The build compares its IR, positions included, with a clean build's.
    const applied = await workspace.build();
    expect(has(applied, "other")).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("the first build into a cache writes the declaration tables and no unit records", async () => {
  const workspace = await Workspace.create(MODULES);
  try {
    const cache = join(workspace.dir, "cache");
    process.env["SCRIPTC_CACHE_DIR"] = cache;
    process.env["SCRIPTC_INCR_LOWERING"] = "1";
    const build = async (): Promise<void> => {
      const result = await compile(join(workspace.dir, "main.ts"), {
        outDir: join(workspace.dir, "out"),
        outPath: join(workspace.dir, "main.ir.json"),
        outputKind: "ir",
      });
      expect(result.ok).toBe(true);
    };
    const entries = async (family: string): Promise<string[]> =>
      readdir(join(cache, "units-v1", family)).catch(() => []);
    await build();
    expect(await entries("program")).toHaveLength(1);
    expect(await entries("files")).toEqual([]);
    await build();
    expect((await entries("files")).length).toBeGreaterThan(0);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

const ALIASES = {
  "values.ts": [
    "export const limit: number = 3;",
    "export const unit = 2;",
    "export default function scale(value: number): number {",
    "  return value * unit;",
    "}",
    "export { unit as step };",
    "",
  ].join("\n"),
  "main.ts": [
    'import { limit as max, step } from "./values.js";',
    'import grow from "./values.js";',
    "function cap(value: number): string {",
    "  return `${value} of ${max}`;",
    "}",
    "function stepped(value: number): number {",
    "  return value + step;",
    "}",
    "function grown(value: number): number {",
    "  return grow(value);",
    "}",
    "console.log(cap(5), stepped(1), grown(4));",
    "",
  ].join("\n"),
};

test("a renamed import lowers again when its declaration's surface changes", async () => {
  const workspace = await Workspace.create(ALIASES);
  try {
    await workspace.build();
    await workspace.edit(
      "values.ts",
      "export const limit: number = 3;",
      'export const limit = "3";',
    );
    const applied = await workspace.build();
    expect(has(applied, "cap")).toBe(false);
    expect(has(applied, "grown")).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("an import of a renamed export or of a default export lowers again when its declaration changes", async () => {
  const workspace = await Workspace.create(ALIASES);
  try {
    await workspace.build();
    await workspace.edit("values.ts", "export const unit = 2;", "export const unit = 5;");
    let applied = await workspace.build();
    expect(has(applied, "stepped")).toBe(false);
    expect(has(applied, "cap")).toBe(true);
    await workspace.edit(
      "values.ts",
      "export default function scale(value: number): number {",
      "export default function scale(value: number, by = 1): number {",
    );
    applied = await workspace.build();
    expect(has(applied, "grown")).toBe(false);
    expect(has(applied, "cap")).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("an import of an anonymous default export lowers again when its signature changes", async () => {
  const workspace = await Workspace.create({
    "values.ts": [
      "export default function (value: number): number {",
      "  return value * 2;",
      "}",
      "export function other(value: number): number {",
      "  return value + 1;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import grow, { other } from "./values.js";',
      "function grown(value: number): number {",
      "  return grow(value);",
      "}",
      "function next(value: number): number {",
      "  return other(value);",
      "}",
      "console.log(grown(4), next(1));",
      "",
    ].join("\n"),
  });
  try {
    await workspace.build();
    await workspace.edit(
      "values.ts",
      "export default function (value: number): number {",
      "export default function (value: number, by = 1): number {",
    );
    const applied = await workspace.build();
    expect(has(applied, "grown")).toBe(false);
    expect(has(applied, "next")).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("adding a computed environment write invalidates stored units that folded --define conditions", async () => {
  // `mode` spells DEV and nothing of the environment, so a name-based change
  // walk alone would apply its stored record after `setup` gains a write
  // through a computed name. UnitReuse hashes `changesEnvironmentByComputedName`
  // into the program digest when `--define` is active, so both reused and plain
  // builds fold `--define` before the write exists, and adding the write
  // invalidates cached units so `mode` re-lowers with both branches.
  const workspace = await Workspace.create({
    "flags.ts": 'export const DEV = process.env.NODE_ENV !== "production";\n',
    "check.ts": [
      'import { DEV } from "./flags.js";',
      "export function mode(): string {",
      "  if (DEV) {",
      '    return "development branch";',
      "  }",
      '  return "production branch";',
      "}",
      "",
    ].join("\n"),
    "setup.ts": [
      "export function setup(name: string): void {",
      "  console.log(name);",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { mode } from "./check.js";',
      'import { setup } from "./setup.js";',
      'setup(["NODE", "ENV"].join("_"));',
      "console.log(mode());",
      "",
    ].join("\n"),
  });
  workspace.define = { "process.env.NODE_ENV": "production" };
  const development = '"development branch"';
  try {
    await workspace.build();
    const before = await workspace.both();
    expect(before.reused).toBe(before.plain);
    expect(has(before.applied, "mode")).toBe(true);
    expect(before.reused).not.toContain(development);
    await workspace.edit("setup.ts", "console.log(name);", 'process.env[name] = "development";');
    const after = await workspace.both();
    expect(after.reused).toBe(after.plain);
    expect(after.reused).toContain(development);
    expect(has(after.applied, "mode")).toBe(false);
    expect(has(after.applied, "setup")).toBe(false);
    // Once the updated program digest is cached, subsequent unchanged builds
    // reuse `mode` again.
    const steady = await workspace.build();
    expect(has(steady, "mode")).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("the changed-unit set names what a build lowered, and nothing it applied", async () => {
  const workspace = await Workspace.create(MODULES);
  try {
    await workspace.build();
    const unchangedApplied = await workspace.build();
    expect(unchangedApplied.length).toBeGreaterThan(4);
    // An unchanged rebuild still lowers the units no record covers; it never
    // lowers a unit that applied.
    const unchangedLowered = workspace.buildChanged;
    expect(unchangedLowered.every((unit) => !unchangedApplied.includes(unit))).toBe(true);

    await workspace.edit("shapes.ts", "return width * height;", "return width * height + 1;");
    const applied = await workspace.build();
    const changed = workspace.buildChanged;
    expect(changed.length).toBeGreaterThan(0);
    // What lowered and what applied are disjoint and sorted.
    expect(changed.every((unit) => !applied.includes(unit))).toBe(true);
    expect([...changed].sort()).toEqual(changed);
    // The edit lowers more than the unchanged rebuild did: its file's units
    // join the unrecorded ones.
    expect(changed.length).toBeGreaterThan(unchangedLowered.length);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("a class expression's lowered units join the changed set", async () => {
  // The constructor and methods of a class expression are registered while
  // lowering and own no source file: they must still be named when a build
  // lowers their bodies again.
  const workspace = await Workspace.create({
    "main.ts": [
      "const Box = class {",
      "  value(): number {",
      "    return 1;",
      "  }",
      "};",
      "console.log(new Box().value());",
      "",
    ].join("\n"),
  });
  try {
    await workspace.build();
    await workspace.build();
    await workspace.edit("main.ts", "return 1;", "return 2;");
    await workspace.build();
    const changed = workspace.buildChanged;
    expect(changed.some((unit) => unit.includes(".value"))).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

/** A program whose unit reads a fetch handle's body, and a module it imports
 * for its side effect only: no declaration of `patch.ts` is spelled by the
 * unit, so editing that module's body changes no name the unit reads except
 * the member its write names. */
const FETCH_READER = {
  "main.ts": [
    'import "./patch.js";',
    "export async function body(url: string): Promise<string> {",
    "  const res = await fetch(url);",
    "  return await res.text();",
    "}",
    'void body("https://example.invalid/");',
    "",
  ].join("\n"),
  "patch.ts": ["export function install(res: Response): void {", "  void res;", "}", ""].join("\n"),
};

test.each([
  ["Object.defineProperty", 'Object.defineProperty(res, "text", { value: (): string => "x" });'],
  [
    "an element assignment",
    '(res as unknown as Record<string, unknown>)["text"] = (): string => "x";',
  ],
  ["Object.assign", 'Object.assign(res, { text: (): string => "x" });'],
])(
  "a reflective definition of a body method (%s) stops the record that reads it",
  async (_form, write) => {
    // `body` lowers its `res.text()` to the native body read while no module
    // writes the member. The write arrives in a module the unit does not
    // spell, so the whole-program fact that decides the call (a fetch
    // handle's own members, handle-properties.ts) flips without a changed
    // declaration name reaching the unit. Its applied record must not keep
    // the native read: the would-be replacement never runs in Node's place.
    const workspace = await Workspace.create(FETCH_READER);
    try {
      await workspace.build();
      const before = await workspace.both();
      expect(before.reused).toContain("fetch.responseText");
      await workspace.edit("patch.ts", "void res;", write);
      const after = await workspace.both();
      expect(after.reused).toBe(after.plain);
      expect(after.reused).not.toContain("fetch.responseText");
      expect(after.applied).not.toContain("body");
    } finally {
      await workspace.dispose();
    }
  },
  300_000,
);

test("UnitReuse invalidates cached units when nodeIslandsKey changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-unit-reuse-islands-"));
  try {
    const store = directoryUnitStore(join(dir, "units"), "k", true);
    const fakeProgram = { getSourceFiles: () => [] } as unknown as ts.Program;
    const hooks = (nodeIslandsKey: string, loweringKey = "") => ({
      facts: () => "",
      exportsOf: () => null,
      isLocal: () => true,
      nodeIslandsKey: () => nodeIslandsKey,
      loweringKey: () => loweringKey,
    });
    const fakeFile = {
      fileName: join(dir, "raw_port.ts"),
      text: "export function rawExplicitBzero(): void {}\n",
      statements: { nodes: [] },
      isDeclarationFile: false,
    } as unknown as ts.SourceFile;
    const fakeNode = { pos: 0, end: 10, kind: 0 } as unknown as ts.Node;
    const key24 =
      '{"packages":["@scriptc/experimental\\u0000/x"],"modules":[],"globals":["/x=%g.island.24[]"]}';
    const key25 =
      '{"packages":["@scriptc/experimental\\u0000/x"],"modules":[],"globals":["/x=%g.island.25[]"]}';

    const first = UnitReuse.open(store, fakeProgram, [fakeFile], hooks(key24));
    first.note(
      "rawExplicitBzero",
      fakeFile.fileName,
      {
        name: "rawExplicitBzero",
        fn: null,
        poisoned: false,
        events: [],
        tables: {},
        reads: {},
      },
      false,
      [],
    );
    first.finish();

    const same = UnitReuse.open(store, fakeProgram, [fakeFile], hooks(key24));
    expect(same.candidate("rawExplicitBzero", fakeFile.fileName, fakeNode, [])).not.toBeNull();

    const noIslands = UnitReuse.open(store, fakeProgram, [fakeFile], hooks("none"));
    expect(noIslands.candidate("rawExplicitBzero", fakeFile.fileName, fakeNode, [])).toBeNull();

    const shiftedGlobal = UnitReuse.open(store, fakeProgram, [fakeFile], hooks(key25));
    expect(shiftedGlobal.candidate("rawExplicitBzero", fakeFile.fileName, fakeNode, [])).toBeNull();

    // The lowering key is part of the digest too: the same store key does
    // not make a unit of other options apply.
    const otherOptions = UnitReuse.open(store, fakeProgram, [fakeFile], hooks(key24, "other"));
    expect(otherOptions.candidate("rawExplicitBzero", fakeFile.fileName, fakeNode, [])).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("@scriptc/experimental @inline wrapper lowers with zero %g.island globals under --node-islands=auto", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-exp-auto-island-"));
  try {
    const expPkg = fileURLToPath(new URL("../../experimental", import.meta.url));
    await mkdir(join(dir, "node_modules", "@scriptc"), { recursive: true });
    await symlink(expPkg, join(dir, "node_modules", "@scriptc", "experimental"));
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "exp-auto-repro", type: "module", private: true }),
    );
    await writeFile(
      join(dir, "raw_port.ts"),
      [
        'import { POSIX_O_CLOEXEC, POSIX_O_RDONLY, posixExplicitBzero } from "@scriptc/experimental";',
        "export { POSIX_O_CLOEXEC, POSIX_O_RDONLY };",
        "/** @inline */",
        "export function rawExplicitBzero(buf: Uint8Array, offset: number, length: number): void {",
        "  posixExplicitBzero(buf, offset, length);",
        "}",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(dir, "wrappers.ts"),
      [
        'import { POSIX_O_CLOEXEC, POSIX_O_RDONLY, rawExplicitBzero } from "./raw_port.js";',
        "export function clearFlags(): number {",
        "  return POSIX_O_RDONLY | POSIX_O_CLOEXEC;",
        "}",
        "export function clearBuf(buf: Uint8Array, offset: number, length: number): void {",
        "  rawExplicitBzero(buf, offset, length);",
        "}",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(dir, "main.ts"),
      [
        'import { clearBuf, clearFlags } from "./wrappers.js";',
        "const buf = new Uint8Array(8);",
        "clearBuf(buf, 0, 8);",
        "console.log(clearFlags(), buf[0]);",
        "",
      ].join("\n"),
    );
    process.env["SCRIPTC_CACHE_DIR"] = join(dir, "cache");
    process.env["SCRIPTC_INCR_LOWERING"] = "1";
    for (const nodeIslands of [{ mode: "auto" as const }, undefined]) {
      const outPath = join(dir, nodeIslands ? "auto.ir.json" : "default.ir.json");
      const result = await compile(join(dir, "main.ts"), {
        outDir: join(dir, "out"),
        outPath,
        outputKind: "ir",
        ...(nodeIslands !== undefined ? { nodeIslands } : {}),
      });
      expect(
        result.ok,
        result.ok ? "" : result.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"),
      ).toBe(true);
      const ir = await readFile(outPath, "utf8");
      expect(ir).toContain("posix.explicitBzero");
      expect(ir).not.toContain("%g.island.");
      expect(ir).not.toContain("nodeIsland.");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 300_000);

test("a unit calling a generic function records and reuses both caller and generic instance, and editing the generic invalidates cleanly", async () => {
  const workspace = await Workspace.create({
    "generic.ts": [
      "export function wrap<T>(value: T): { value: T } {",
      "  return { value };",
      "}",
      "",
    ].join("\n"),
    "caller.ts": [
      'import { wrap } from "./generic.js";',
      "export function useWrap(n: number, s: string): string {",
      "  const a = wrap(n);",
      "  const b = wrap(s);",
      "  return `${a.value}:${b.value}`;",
      "}",
      "export function untouched(x: number): number {",
      "  return x + 1;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { untouched, useWrap } from "./caller.js";',
      'console.log(useWrap(7, "ok"), untouched(3));',
      "",
    ].join("\n"),
  });
  try {
    // First build records units + generic instances (matching plain IR & verify).
    expect(await workspace.build()).toEqual([]);
    expect(has(workspace.units, "useWrap")).toBe(true);
    const wrapInstances = workspace.units.filter((u) => u.includes(".wrap%"));
    expect(wrapInstances.length).toBe(2);

    // Unchanged rebuild replays BOTH the caller AND both generic instances!
    const applied = await workspace.build();
    expect(has(applied, "useWrap")).toBe(true);
    expect(has(applied, "untouched")).toBe(true);
    for (const inst of wrapInstances) expect(applied).toContain(inst);

    // Editing the generic declaration invalidates the cached generic instances
    // and their caller, while keeping unrelated units cached.
    await workspace.edit(
      "generic.ts",
      "return { value };",
      "const v = value;\n  return { value: v };",
    );
    const afterEdit = await workspace.build();
    expect(has(afterEdit, "useWrap")).toBe(false);
    expect(has(afterEdit, "untouched")).toBe(true);
    for (const inst of wrapInstances) expect(afterEdit).not.toContain(inst);

    // Next unchanged rebuild reuses the updated caller and instances again.
    const afterSecond = await workspace.build();
    expect(has(afterSecond, "useWrap")).toBe(true);
    for (const inst of wrapInstances) expect(afterSecond).toContain(inst);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("transitive generic calls (generic calling generic) record, replay, and invalidate on inner generic edits", async () => {
  const workspace = await Workspace.create({
    "inner.ts": [
      "export function box<T>(x: T): { item: T } {",
      "  return { item: x };",
      "}",
      "",
    ].join("\n"),
    "outer.ts": [
      'import { box } from "./inner.js";',
      "export function doubleBox<T>(x: T): { outer: { item: T } } {",
      "  return { outer: box(x) };",
      "}",
      "",
    ].join("\n"),
    "consumer.ts": [
      'import { doubleBox } from "./outer.js";',
      "export function runConsumer(n: number): number {",
      "  return doubleBox(n).outer.item;",
      "}",
      "export function unrelated(x: number): number {",
      "  return x * 3;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { runConsumer, unrelated } from "./consumer.js";',
      "console.log(runConsumer(42), unrelated(5));",
      "",
    ].join("\n"),
  });
  try {
    expect(await workspace.build()).toEqual([]);
    expect(has(workspace.units, "runConsumer")).toBe(true);
    const outerInst = workspace.units.find((u) => u.includes(".doubleBox%"));
    const innerInst = workspace.units.find((u) => u.includes(".box%"));
    expect(outerInst).toBeDefined();
    expect(innerInst).toBeDefined();

    // Unchanged rebuild replays consumer, outer generic instance, and inner generic instance.
    const applied = await workspace.build();
    expect(has(applied, "runConsumer")).toBe(true);
    expect(applied).toContain(outerInst!);
    expect(applied).toContain(innerInst!);

    // Editing inner generic invalidates inner and outer generic instances while
    // keeping hydratable caller `runConsumer` and unrelated units cached (with
    // byte-identical IR verified against a cold build).
    await workspace.edit("inner.ts", "return { item: x };", "const item = x;\n  return { item };");
    const afterInnerEdit = await workspace.build();
    expect(has(afterInnerEdit, "runConsumer")).toBe(true);
    expect(afterInnerEdit).not.toContain(outerInst!);
    expect(afterInnerEdit).not.toContain(innerInst!);
    expect(has(afterInnerEdit, "unrelated")).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("units creating protocolDispatches, recordLinks, linkedHelperFinalizers, and shapeOrderHelperFinalizers record and replay", async () => {
  const workspace = await Workspace.create({
    "work.ts": [
      "export interface Runner {",
      "  run(x: number): number;",
      "}",
      "export class FastRunner implements Runner {",
      "  run(x: number): number {",
      "    return x + 1;",
      "  }",
      "}",
      "export class SlowRunner implements Runner {",
      "  run(x: number): number {",
      "    return x + 2;",
      "  }",
      "}",
      "export function invokeProtocol(r: Runner, x: number): number {",
      "  return r.run(x);",
      "}",
      "export type Narrow = { a: number };",
      "export type Wide = { a: number; b: string };",
      "export function narrowAndInspect(w: Wide): string {",
      "  const n: Narrow = w;",
      "  const ks = Object.keys(n);",
      "  const vs = Object.values(n);",
      "  const es = Object.entries(n);",
      "  return `${ks.join(',')}:${vs.length}:${es.length}:${Object.hasOwn(n, 'a')}`;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { FastRunner, SlowRunner, invokeProtocol, narrowAndInspect } from "./work.js";',
      "const r1 = new FastRunner();",
      "const r2 = new SlowRunner();",
      'console.log(invokeProtocol(r1, 1), invokeProtocol(r2, 2), narrowAndInspect({ a: 1, b: "hi" }));',
      "",
    ].join("\n"),
  });
  try {
    expect(await workspace.build()).toEqual([]);
    expect(has(workspace.units, "invokeProtocol")).toBe(true);
    expect(has(workspace.units, "narrowAndInspect")).toBe(true);

    const applied = await workspace.build();
    expect(has(applied, "invokeProtocol")).toBe(true);
    expect(has(applied, "narrowAndInspect")).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("module-scoped changedNames: local non-exported edit does not invalidate unrelated modules spelling the same name", async () => {
  const workspace = await Workspace.create({
    "alpha.ts": [
      "function helper(n: number): number {",
      "  return n + 1;",
      "}",
      "export function fromAlpha(n: number): number {",
      "  return helper(n);",
      "}",
      "",
    ].join("\n"),
    "beta.ts": [
      "function helper(n: number): number {",
      "  return n * 10;",
      "}",
      "export function fromBeta(n: number): number {",
      "  return helper(n);",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { fromAlpha } from "./alpha.js";',
      'import { fromBeta } from "./beta.js";',
      "console.log(fromAlpha(2), fromBeta(3));",
      "",
    ].join("\n"),
  });
  try {
    await workspace.build();
    expect(has(await workspace.build(), "fromBeta")).toBe(true);
    // Edit alpha's non-exported `helper`: beta also spells `helper`, but must stay cached.
    await workspace.edit("alpha.ts", "return n + 1;", "return n + 2;");
    const applied = await workspace.build();
    expect(has(applied, "fromAlpha")).toBe(false);
    expect(has(applied, "fromBeta")).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("module-scoped changedNames: local helper feeding exported inferred const invalidates importers", async () => {
  const workspace = await Workspace.create({
    "provider.ts": [
      "function compute() {",
      "  return 10;",
      "}",
      "export const VALUE = compute();",
      "",
    ].join("\n"),
    "consumer.ts": [
      'import { VALUE } from "./provider.js";',
      "export function show(): string {",
      "  return `${VALUE}`;",
      "}",
      "export function unrelated(): number {",
      "  return 7;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { show, unrelated } from "./consumer.js";',
      "console.log(show(), unrelated());",
      "",
    ].join("\n"),
  });
  try {
    await workspace.build();
    expect(has(await workspace.build(), "show")).toBe(true);
    // Changing `compute()`'s inferred return type from number to string changes `VALUE`'s type.
    await workspace.edit("provider.ts", "return 10;", 'return "ten";');
    const applied = await workspace.build();
    expect(has(applied, "show")).toBe(false);
    expect(has(applied, "unrelated")).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("module-scoped changedNames: re-export chain A -> B -> C and import * as ns invalidate downstream importers", async () => {
  const workspace = await Workspace.create({
    "a.ts": [
      "export function leaf(n: number): number {",
      "  return n + 1;",
      "}",
      "",
    ].join("\n"),
    "b.ts": ['export { leaf as forwarded } from "./a.js";', ""].join("\n"),
    "c.ts": [
      'import { forwarded } from "./b.js";',
      "export function viaReexport(n: number): number {",
      "  return forwarded(n);",
      "}",
      "",
    ].join("\n"),
    "ns.ts": [
      'import * as aNs from "./a.js";',
      "export function viaNamespace(n: number): number {",
      "  return aNs.leaf(n);",
      "}",
      "",
    ].join("\n"),
    "other.ts": [
      "function leaf(n: number): number {",
      "  return n * 2;",
      "}",
      "export function independent(n: number): number {",
      "  return leaf(n);",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { viaReexport } from "./c.js";',
      'import { viaNamespace } from "./ns.js";',
      'import { independent } from "./other.js";',
      "console.log(viaReexport(1), viaNamespace(2), independent(3));",
      "",
    ].join("\n"),
  });
  try {
    await workspace.build();
    expect(has(await workspace.build(), "viaReexport")).toBe(true);
    await workspace.edit("a.ts", "return n + 1;", "return n + 5;");
    const applied = await workspace.build();
    expect(has(applied, "viaReexport")).toBe(false);
    expect(has(applied, "viaNamespace")).toBe(false);
    expect(has(applied, "independent")).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("module-scoped changedNames: non-local assigns still invalidate globally", async () => {
  const workspace = await Workspace.create({
    "patch.ts": [
      "function localHelper(res: Response): void {",
      "  void res;",
      "}",
      "export function touch(res: Response): void {",
      "  localHelper(res);",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import "./patch.js";',
      "export async function readBody(url: string): Promise<string> {",
      "  const res = await fetch(url);",
      "  return await res.text();",
      "}",
      'void readBody("https://example.invalid/");',
      "",
    ].join("\n"),
  });
  try {
    await workspace.build();
    const before = await workspace.both();
    expect(before.reused).toContain("fetch.responseText");
    // Adding a non-local property write inside a NON-exported helper must still invalidate `readBody`.
    await workspace.edit(
      "patch.ts",
      "void res;",
      'Object.defineProperty(res, "text", { value: (): string => "patched" });',
    );
    const after = await workspace.both();
    expect(after.reused).toBe(after.plain);
    expect(after.reused).not.toContain("fetch.responseText");
    expect(has(after.applied, "readBody")).toBe(false);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("generic methods demanding later-queued generics, lifting closures, and reading shared helpers record and replay", async () => {
  // Reproduces the live kilnx patterns that failed eager Phase-A replay:
  // - generic class method calling another generic already queued by a later unit (event:functionDemand)
  // - generic method lifting a closure and reading a shared helper created by another unit (read:liftedFns)
  // - generic function declaring record shapes alongside regular units (disagrees:shapes)
  const workspace = await Workspace.create({
    "shared.ts": [
      "export function leaf<T>(v: T): { item: T } {",
      "  return { item: v };",
      "}",
      "export function resolvePartial<T>(x: T, tag: string): { tag: string; payload: T } {",
      "  const box = { tag, payload: x };",
      "  return box;",
      "}",
      "export class SpanMap {",
      "  private prefix: string;",
      "  constructor(prefix: string) {",
      "    this.prefix = prefix;",
      "  }",
      "  spanSync<T>(v: T, items: number[]): { label: string; got: T; sum: number } {",
      "    const wrapped = leaf(v);",
      "    const doubled = items.map((n) => n * 2);",
      "    let sum = 0;",
      "    for (const d of doubled) sum += d;",
      "    return { label: this.prefix, got: wrapped.item, sum };",
      "  }",
      "}",
      "",
    ].join("\n"),
    "early.ts": [
      'import { SpanMap, resolvePartial } from "./shared.js";',
      "export function runEarly(m: SpanMap, n: number): string {",
      "  const a = m.spanSync(n, [1, 2, 3]);",
      '  const b = resolvePartial(a.sum, "early");',
      "  return `${a.label}:${a.got}:${b.tag}:${b.payload}`;",
      "}",
      "",
    ].join("\n"),
    "late.ts": [
      'import { leaf, resolvePartial } from "./shared.js";',
      "export function runLate(n: number): string {",
      "  const direct = leaf(n);",
      '  const shaped = resolvePartial(direct.item, "late");',
      "  const mapped = [4, 5].map((x) => x * 2);",
      "  return `${shaped.tag}:${shaped.payload}:${mapped.length}`;",
      "}",
      "",
    ].join("\n"),
    "cli.ts": [
      'import { SpanMap } from "./shared.js";',
      'import { runEarly } from "./early.js";',
      'import { runLate } from "./late.js";',
      "export function entry(flag: boolean): string {",
      '  const m = new SpanMap("k");',
      "  return flag ? `${runEarly(m, 7)}|${runLate(7)}` : runEarly(m, 7);",
      "}",
      "",
    ].join("\n"),
    "main.ts": ['import { entry } from "./cli.js";', "console.log(entry(true));", ""].join("\n"),
  });
  try {
    expect(await workspace.build()).toEqual([]);
    expect(has(workspace.units, "runEarly")).toBe(true);
    expect(has(workspace.units, "runLate")).toBe(true);
    const spanInst = workspace.units.find((u) => u.includes(".spanSync%"));
    const leafInst = workspace.units.find((u) => u.includes(".leaf%"));
    const shapeInst = workspace.units.find((u) => u.includes(".resolvePartial%"));
    expect(spanInst).toBeDefined();
    expect(leafInst).toBeDefined();
    expect(shapeInst).toBeDefined();

    // Unchanged rebuild replays callers AND all generic instances cleanly.
    const applied = await workspace.build();
    expect(has(applied, "runEarly")).toBe(true);
    expect(has(applied, "runLate")).toBe(true);
    expect(applied).toContain(spanInst!);
    expect(applied).toContain(leafInst!);
    expect(applied).toContain(shapeInst!);

    // 1-file edit to cli.ts keeps early.ts, late.ts, and all generic instances cached!
    await workspace.edit("cli.ts", 'new SpanMap("k")', 'new SpanMap("k2")');
    const afterCliEdit = await workspace.build();
    expect(has(afterCliEdit, "entry")).toBe(false);
    expect(has(afterCliEdit, "runEarly")).toBe(true);
    expect(has(afterCliEdit, "runLate")).toBe(true);
    expect(afterCliEdit).toContain(spanInst!);
    expect(afterCliEdit).toContain(leafInst!);
    expect(afterCliEdit).toContain(shapeInst!);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("editing the 0th generic instantiation keeps other callers cached and Phase-C fallback hydrates tsBindings cleanly", async () => {
  // Exercises two edge cases:
  // 1. Removing the 0th instantiation of `pickKey` shifts the remaining instance
  //    from ordinal 1 -> ordinal 0; its unchanged caller must still replay!
  // 2. Removing a Phase-A unit's call to `tagValue<string>` causes a cached
  //    generic (`pickAndTag`) whose record had `event:functionDemand(tagValue<string>)`
  //    to fall back in Phase C and hydrate its `tsBindings` (`T[K]`) cleanly!
  const workspace = await Workspace.create({
    "lib.ts": [
      "export function tagValue<T>(v: T): { tagged: T } {",
      "  return { tagged: v };",
      "}",
      "export function pickAndTag<T extends Record<string, string | number>, K extends keyof T>(",
      "  obj: T,",
      "  key: K,",
      "): T[K] {",
      "  return tagValue(obj[key]).tagged;",
      "}",
      "",
    ].join("\n"),
    "other.ts": [
      'import { pickAndTag } from "./lib.js";',
      "export function readTitle(rec: { title: string; count: number }): string {",
      '  return pickAndTag(rec, "title");',
      "}",
      "",
    ].join("\n"),
    "cli.ts": [
      'import { pickAndTag, tagValue } from "./lib.js";',
      'import { readTitle } from "./other.js";',
      "export function runCli(): string {",
      '  const a = pickAndTag({ title: "hi", count: 9 }, "count");',
      '  const b = tagValue("seed").tagged;',
      '  return `${a}:${b}:${readTitle({ title: "ok", count: 1 })}`;',
      "}",
      "",
    ].join("\n"),
    "main.ts": ['import { runCli } from "./cli.js";', "console.log(runCli());", ""].join("\n"),
  });
  try {
    expect(await workspace.build()).toEqual([]);
    const applied1 = await workspace.build();
    expect(has(applied1, "readTitle")).toBe(true);

    // Edit cli.ts to stop calling both `pickAndTag(..., "count")` (0th ordinal)
    // and `tagValue("seed")` (which supplied `tagValue<string>` in Phase A).
    await workspace.edit(
      "cli.ts",
      '  const a = pickAndTag({ title: "hi", count: 9 }, "count");\n  const b = tagValue("seed").tagged;\n  return `${a}:${b}:${readTitle({ title: "ok", count: 1 })}`;',
      '  return readTitle({ title: "ok", count: 1 });',
    );
    const applied2 = await workspace.build();
    // `readTitle` in unchanged other.ts STILL replays cleanly, and Phase-C
    // fallback hydrates `pickAndTag<..., "title">`'s tsBindings for `T[K]`!
    expect(has(applied2, "readTitle")).toBe(true);
    expect(has(applied2, "runCli")).toBe(false);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("module %init units record and replay on unchanged modules during a 1-file edit with verify", async () => {
  const workspace = await Workspace.create({
    "alpha.ts": [
      "export const ALPHA_BASE = 10;",
      "export function computeAlpha(x: number): number {",
      "  return x + ALPHA_BASE;",
      "}",
      "",
    ].join("\n"),
    "beta.ts": [
      "export const BETA_OFFSET = 20;",
      "export function computeBeta(x: number): number {",
      "  return x * BETA_OFFSET;",
      "}",
      "",
    ].join("\n"),
    "gamma.ts": [
      "export const GAMMA_LABEL = 'gamma-v1';",
      "export function computeGamma(): string {",
      "  return GAMMA_LABEL;",
      "}",
      "",
    ].join("\n"),
    "main.ts": [
      'import { computeAlpha } from "./alpha.js";',
      'import { computeBeta } from "./beta.js";',
      'import { computeGamma } from "./gamma.js";',
      "console.log(computeAlpha(1), computeBeta(2), computeGamma());",
      "",
    ].join("\n"),
  });
  try {
    // Build 0: writes declaration tables (and verify pass records units).
    expect(await workspace.build()).toEqual([]);
    // Build 1: unchanged rebuild replays every module's %init.<n> unit.
    const applied1 = await workspace.build();
    const appliedInits1 = applied1.filter((u) => u.startsWith("%init."));
    expect(appliedInits1.length).toBeGreaterThanOrEqual(3);

    // Edit only gamma.ts's function body (signature unchanged).
    await workspace.edit("gamma.ts", "return GAMMA_LABEL;", "return GAMMA_LABEL + '!';");
    // Build 2: unchanged modules (alpha.ts, beta.ts) STILL replay their %init.<n>
    // units with SCRIPTC_INCR_VERIFY=1 passing byte-identically against plain lowering!
    const applied2 = await workspace.build();
    const appliedInits2 = applied2.filter((u) => u.startsWith("%init."));
    expect(appliedInits2.length).toBeGreaterThanOrEqual(2);
    expect(has(applied2, "computeAlpha")).toBe(true);
    expect(has(applied2, "computeBeta")).toBe(true);
    expect(has(applied2, "computeGamma")).toBe(false);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("UnitReuse.open uses otherFileDigests without calling program.getSourceFiles()", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-unit-reuse-digests-"));
  try {
    const store = directoryUnitStore(join(dir, "units"), "k", true);
    let getSourceFilesCalled = 0;
    const dtsPath = join(dir, "ambient.d.ts");
    const appPath = join(dir, "app.ts");
    const fakeProgram = {
      getSourceFileNames: () => [appPath, dtsPath],
      getSourceFiles: () => {
        getSourceFilesCalled++;
        return [];
      },
    } as unknown as ts.Program;
    const fakeFile = {
      fileName: appPath,
      text: "export function hi(): number { return 1; }\n",
      statements: { nodes: [] },
      isDeclarationFile: false,
    } as unknown as ts.SourceFile;
    const fakeNode = { pos: 0, end: 10, kind: 0 } as unknown as ts.Node;
    const makeHooks = (dtsDigest: string) => ({
      facts: () => "",
      exportsOf: () => null,
      isLocal: () => true,
      loweringKey: () => "opts",
      otherFileDigests: new Map<string, string>([[dtsPath, dtsDigest]]),
    });

    const first = UnitReuse.open(store, fakeProgram, [fakeFile], makeHooks("digest-v1"));
    expect(getSourceFilesCalled).toBe(0);
    first.note(
      "hi",
      appPath,
      { name: "hi", fn: null, poisoned: false, events: [], tables: {}, reads: {} },
      false,
      [],
    );
    first.finish();

    const same = UnitReuse.open(store, fakeProgram, [fakeFile], makeHooks("digest-v1"));
    expect(getSourceFilesCalled).toBe(0);
    expect(same.candidate("hi", appPath, fakeNode, [])).not.toBeNull();

    const changedDts = UnitReuse.open(store, fakeProgram, [fakeFile], makeHooks("digest-v2"));
    expect(getSourceFilesCalled).toBe(0);
    expect(changedDts.candidate("hi", appPath, fakeNode, [])).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("generic class instantiations record, replay, and invalidate cleanly when type-argument classes change", async () => {
  const workspace = await Workspace.create({
    "box.ts": `export class Box<T> {
  value: T;
  tag: number = 1;
  constructor(value: T) {
    this.value = value;
  }
  get(): T {
    return this.value;
  }
}
`,
    "item.ts": `export class Item {
  score: number;
  constructor(score: number) {
    this.score = score;
  }
  read(): number {
    return this.score;
  }
}
`,
    "main.ts": `import { Box } from "./box.js";
import { Item } from "./item.js";
function useBox(): number {
  const b = new Box<Item>(new Item(7));
  return b.get().read() + b.tag;
}
function other(): number {
  return 10;
}
console.log(useBox() + other());
`,
  });
  try {
    // Build 0 (table seed) + Build 1 (record generic class members)
    await workspace.build();
    await workspace.build();
    // Build 2: edit an unrelated function in main.ts — generic class Box<Item>
    // constructor and get() must replay from unit-reuse store cleanly!
    await workspace.write(
      "main.ts",
      `import { Box } from "./box.js";
import { Item } from "./item.js";
function useBox(): number {
  const b = new Box<Item>(new Item(7));
  return b.get().read() + b.tag;
}
function other(): number {
  return 20;
}
console.log(useBox() + other());
`,
    );
    const applied2 = await workspace.build();
    expect(applied2.some((u) => u.includes("Box%") && u.endsWith(".constructor"))).toBe(true);
    expect(applied2.some((u) => u.includes("Box%") && u.endsWith(".get"))).toBe(true);

    // Build 3: change Item's layout (add a field) — Box<Item> must invalidate
    // cleanly via extraNames and match plain lowering bit-for-bit!
    await workspace.write(
      "item.ts",
      `export class Item {
  score: number;
  bonus: number = 3;
  constructor(score: number) {
    this.score = score;
  }
  read(): number {
    return this.score + this.bonus;
  }
}
`,
    );
    const applied3 = await workspace.build();
    expect(applied3.some((u) => u.includes("Box%") && u.endsWith(".constructor"))).toBe(false);
    expect(applied3.some((u) => u.includes("Box%") && u.endsWith(".get"))).toBe(false);
  } finally {
    await workspace.dispose();
  }
}, 300_000);

test("out-of-order classDemand replays cleanly via supplemented genericClassInstances", async () => {
  const workspace = await Workspace.create({
    "box.ts": `export class Box<T> {
  value: T;
  constructor(value: T) {
    this.value = value;
  }
  get(): T {
    return this.value;
  }
}
`,
    "first.ts": `import { Box } from "./box.js";
export function makeFirst(): number {
  const b = new Box<number>(11);
  return b.get();
}
`,
    "second.ts": `import { Box } from "./box.js";
export function makeSecond(): number {
  const b = new Box<number>(22);
  return b.get();
}
`,
    "main.ts": `import { makeFirst } from "./first.js";
import { makeSecond } from "./second.js";
console.log(makeFirst() + makeSecond());
`,
  });
  try {
    // Build 0 (seed) + Build 1 (record: makeFirst creates Box<number> first;
    // makeSecond also demands Box<number> via classDemand).
    await workspace.build();
    await workspace.build();

    // Build 2: edit first.ts so makeFirst no longer instantiates Box<number>.
    // makeSecond is unchanged and MUST still replay cleanly (creating
    // Box<number> from its supplemented genericClassInstances entry instead of
    // missing with stored:event:classDemand) and pass SCRIPTC_INCR_VERIFY=1!
    await workspace.write(
      "first.ts",
      `import { Box } from "./box.js";
export function makeFirst(): number {
  void Box;
  return 99;
}
`,
    );
    const applied = await workspace.build();
    expect(has(applied, "makeSecond")).toBe(true);
    expect(applied.some((u) => u.includes("Box%") && u.endsWith(".constructor"))).toBe(true);
    expect(applied.some((u) => u.includes("Box%") && u.endsWith(".get"))).toBe(true);
  } finally {
    await workspace.dispose();
  }
}, 300_000);
