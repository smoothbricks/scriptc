import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { compile, deserializeModule } from "../src/index.js";
import { analyzeFinalFields } from "../src/ir/final-fields.js";
import {
  analyzeInt32Slots,
  dynamicallyExposedClasses,
  dynamicFieldStores,
} from "../src/ir/int32-slots.js";
import type { IrModule } from "../src/ir/ir.js";

// Instances of these classes reach checked-dynamic code (an unknown[] array,
// instanceof, inspection, JSON and string conversion), but the program never
// stores a property through a dynamic value. The helpers the compiler emits
// for those reads (prototype objects, inspection names) store nothing, so the
// classes keep their int32 fields.
const source = `
import { inspect } from "node:util";

class Node {
  kind: number;
  flags = 0;
  constructor(kind: number) {
    this.kind = kind;
  }
}
class Identifier extends Node {
  text = "id";
}
class Type {
  constructor(
    public flags: number,
    public id: number,
  ) {}
}

const values: unknown[] = [new Node(1), new Identifier(2), new Type(4, 7), "s", 3];
let total = 0;
for (const value of values) {
  if (value instanceof Identifier) total += value.kind | value.flags;
  else if (value instanceof Node) total += value.kind;
  else if (value instanceof Type) total += value.flags & 6;
}
console.log(total, values, inspect(new Type(1, 2)));
console.log(JSON.stringify(values), String(values[0]), typeof values[2]);
`;

async function lowered(program = source): Promise<IrModule> {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-int32-dynamic-"));
  try {
    const entry = join(dir, "main.ts");
    await writeFile(entry, program);
    const outPath = join(dir, "main.ir.json");
    const result = await compile(entry, { outDir: dir, outPath, outputKind: "ir" });
    if (!result.ok)
      throw new Error(result.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    return deserializeModule(await readFile(outPath, "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("classes that only reach dynamic reads keep their int32 fields", async () => {
  const mod = await lowered();
  // Name the functions whose dynamic helpers count as stores that can name
  // any property: such a helper either stores into the value or is missing
  // from the analysis's read-only list (DYN_READ_ONLY in int32-slots.ts).
  const storing = mod.functions
    .filter((fn) => dynamicFieldStores({ ...mod, functions: [fn] }).all)
    .map((fn) => fn.name);
  expect(storing).toEqual([]);
  expect(dynamicFieldStores(mod).names.size).toBe(0);

  const slots = analyzeInt32Slots(mod);
  const className = (jsName: string): string =>
    mod.classes!.find((c) => (c.jsName ?? c.name) === jsName || c.name.endsWith(`.${jsName}`))!
      .name;
  expect([
    slots.isField(className("Node"), "kind"),
    slots.isField(className("Node"), "flags"),
    slots.isField(className("Identifier"), "kind"),
    slots.isField(className("Type"), "flags"),
    slots.isField(className("Type"), "id"),
  ]).toEqual([true, true, true, true, true]);
  // The program reaches the helper that names class prototypes for inspection.
  expect(mod.functions.some((fn) => fn.name.startsWith("%prototype.data."))).toBe(true);
});

// A checked cast of a dynamic value that another holder still references
// adopts the source (dyn.adoptShared): the adoption reads the value it built
// and stores no property, so classes that reach dynamic code keep their int32
// fields.
const adopting = `
class Node {
  kind: number;
  flags = 0;
  constructor(kind: number) {
    this.kind = kind;
  }
}
type Job = { name: string; tags: string[] };

const values: unknown[] = [new Node(1), new Node(2)];
let total = 0;
for (const value of values) if (value instanceof Node) total += value.kind | value.flags;
const raw: unknown = JSON.parse(process.argv[2] ?? '{"name":"a","tags":["t"]}');
const job = raw as Job;
const same = raw as Job;
job.tags.push("u");
console.log(total, values, same.tags.join(","), job.name);
`;

// TextEncoder.encode over a checked-dynamic input converts it with
// text.encodeInput (undefined is "", otherwise ToString). The helper stores
// no property, so a program that encodes a dynamic value keeps the int32
// fields of classes that reach dynamic code: without its read-only entry the
// analysis treats the call as a dynamic store that can name any field, and
// every exposed class's number fields become doubles (tsc-ts's
// check-int32-fields gate).
const encoding = `
class Node {
  kind: number;
  constructor(kind: number) {
    this.kind = kind;
  }
}

const values: unknown[] = [new Node(1), new Node(2)];
let total = 0;
for (const value of values) if (value instanceof Node) total += value.kind;
const raw: unknown = JSON.parse(process.argv[2] ?? '{"label":"x"}');
const input: any = raw;
console.log(total, values, new TextEncoder().encode(input).length);
`;

test("a dynamic TextEncoder input keeps int32 fields", async () => {
  const mod = await lowered(encoding);
  const storing = mod.functions
    .filter((fn) => dynamicFieldStores({ ...mod, functions: [fn] }).all)
    .map((fn) => fn.name);
  expect(storing).toEqual([]);
  expect(
    mod.functions.some((fn) => JSON.stringify(fn.body).includes('"fn":"text.encodeInput"')),
  ).toBe(true);
  const slots = analyzeInt32Slots(mod);
  const cls = mod.classes!.find(
    (c) => (c.jsName ?? c.name) === "Node" || c.name.endsWith(".Node"),
  )!;
  expect(slots.isField(cls.name, "kind")).toBe(true);
});

const errorTesting = `
class Node {
  kind: number;
  constructor(kind: number) {
    this.kind = kind;
  }
}

function describe(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

const values: unknown[] = [new Node(1), new Node(2)];
let total = 0;
for (const value of values) if (value instanceof Node) total += value.kind;
console.log(total, values, describe(new Error("x")), describe(3));
`;

test("an Error test of a dynamic value keeps int32 fields", async () => {
  const mod = await lowered(errorTesting);
  const storing = mod.functions
    .filter((fn) => dynamicFieldStores({ ...mod, functions: [fn] }).all)
    .map((fn) => fn.name);
  expect(storing).toEqual([]);
  expect(
    mod.functions.some((fn) =>
      JSON.stringify(fn.body).includes('"fn":"dyn.inheritsErrorPrototype"'),
    ),
  ).toBe(true);
  const slots = analyzeInt32Slots(mod);
  const cls = mod.classes!.find(
    (c) => (c.jsName ?? c.name) === "Node" || c.name.endsWith(".Node"),
  )!;
  expect(slots.isField(cls.name, "kind")).toBe(true);
});

test("adopting checked casts keep int32 fields of dynamically reached classes", async () => {
  const mod = await lowered(adopting);
  const adopts = mod.functions.filter((fn) =>
    JSON.stringify(fn.body).includes('"fn":"dyn.adoptShared"'),
  );
  expect(adopts.length).toBeGreaterThan(0);
  expect(dynamicFieldStores(mod).all).toBe(false);
  const slots = analyzeInt32Slots(mod);
  const node = mod.classes!.find(
    (c) => (c.jsName ?? c.name) === "Node" || c.name.endsWith(".Node"),
  )!;
  expect([slots.isField(node.name, "kind"), slots.isField(node.name, "flags")]).toEqual([
    true,
    true,
  ]);
});

// A weak collection's constructor reads its seed and keeps the identity of
// each key. Owning one stores no property through a dynamic value, so the
// program's classes keep their final fields (reads of them borrow) and their
// int32 fields; a store through a dynamic value still names every field.
const weakOwner = (store: string): string => `
class Item {
  kind: number;
  tags: string[] = [];
  constructor(kind: number) {
    this.kind = kind;
  }
}
const seen = new WeakMap<object, number>();
const marked = new WeakSet<object>([]);
const item = new Item(3);
seen.set(item, 1);
marked.add(item);
item.tags.push("a");
${store}
console.log(item.kind | 0, item.tags.length, seen.get(item), marked.has(item));
`;

test("owning a weak collection is not a dynamic store", async () => {
  const mod = await lowered(weakOwner(""));
  const text = JSON.stringify(mod.functions);
  expect(text).toContain('"fn":"weakMap.new"');
  expect(text).toContain('"fn":"weakSet.new"');
  expect(dynamicFieldStores(mod).all).toBe(false);
  const item = mod.classes!.find(
    (c) => (c.jsName ?? c.name) === "Item" || c.name.endsWith(".Item"),
  )!;
  expect(analyzeFinalFields(mod).isFinal(item.name, "tags")).toBe(true);
  expect(analyzeInt32Slots(mod).isField(item.name, "kind")).toBe(true);

  const stored = await lowered(
    weakOwner('const key: string = process.argv[2] ?? "kind";\n(item as any)[key] = 4;'),
  );
  expect(dynamicFieldStores(stored).all).toBe(true);
  const storedItem = stored.classes!.find(
    (c) => (c.jsName ?? c.name) === "Item" || c.name.endsWith(".Item"),
  )!;
  expect(analyzeFinalFields(stored).isFinal(storedItem.name, "tags")).toBe(false);
});

// Helpers that read a dynamic value and store nothing: `await` of a checked
// value, Object.is, `in` and Object.hasOwn with a computed key, and a string
// replace whose callback has untyped parameters, a DataView over a buffer,
// `instanceof` a built-in error class and Object.values consumed by a loop.
// A program that uses them
// keeps its final fields and int32 fields; one test per helper shows the
// program really lowers to it, and a store through a dynamic value still
// names every field.
const readers = (store: string): string => `
class Item {
  kind: number;
  tags: string[] = [];
  constructor(kind: number) {
    this.kind = kind;
  }
}
const item = new Item(3);
item.tags.push("a");
const values: unknown[] = [item, "kind", 2];
const key: any = values[1];
const target: any = values[0];
async function settle(value: unknown): Promise<number> {
  const settled = await value;
  return settled === item ? 1 : 0;
}
const vars: Record<string, string> = { name: "x" };
const text = "{name}_b".replace(/\\{(\\w+)\\}/g, (_m, name) => vars[name] ?? name);
const same = Object.is(values[0], values[2]);
const has = key in target;
const own = Object.hasOwn(target, key);
const buffer: any = new ArrayBuffer(8);
const view = new DataView(buffer, 2);
const failed = values[0] instanceof TypeError;
let listed = 0;
for (const value of Object.values(target)) listed += value === undefined ? 0 : 1;
${store}
async function main(): Promise<void> {
  const settled = await settle(values[0]);
  console.log(settled, text, same, has, own, item.kind | 0, item.tags.length);
  console.log(view.byteLength, failed, listed);
}
main();
`;

test.each([
  "async.awaitDyn",
  "dyn.sameValue",
  "dyn.hasKeyComputed",
  "dyn.hasOwnComputed",
  "regex.replaceCallback",
  "arrayBuffer.viewDV",
  "dyn.errInstanceof",
  "dyn.objValueList",
])("%s is not a dynamic store", async (fn) => {
  const mod = await lowered(readers(""));
  expect(JSON.stringify(mod.functions)).toContain(`"fn":"${fn}"`);
  // No function of the program holds a call that names every field.
  const storing = mod.functions
    .filter((f) => dynamicFieldStores({ ...mod, functions: [f] }).all)
    .map((f) => f.name);
  expect(storing).toEqual([]);
  const item = mod.classes!.find(
    (c) => (c.jsName ?? c.name) === "Item" || c.name.endsWith(".Item"),
  )!;
  expect(analyzeFinalFields(mod).isFinal(item.name, "tags")).toBe(true);
  expect(analyzeInt32Slots(mod).isField(item.name, "kind")).toBe(true);
});

test("a store through a dynamic value still names every field beside the readers", async () => {
  const stored = await lowered(readers("target[key] = 4;"));
  expect(dynamicFieldStores(stored).all).toBe(true);
  const item = stored.classes!.find(
    (c) => (c.jsName ?? c.name) === "Item" || c.name.endsWith(".Item"),
  )!;
  expect(analyzeFinalFields(stored).isFinal(item.name, "tags")).toBe(false);
});

// Helpers that keep or inspect a dynamic value and store nothing:
// AsyncLocalStorage's enterWith, Object.isFrozen and a property's descriptor.
const gates = (store: string): string => `
import { AsyncLocalStorage } from "node:async_hooks";
class Item {
  kind: number;
  tags: string[] = [];
  constructor(kind: number) {
    this.kind = kind;
  }
}
const item = new Item(3);
item.tags.push("a");
const values: unknown[] = [item, "kind", 2];
const key: any = values[1];
const target: any = values[0];
const context = new AsyncLocalStorage<unknown>();
context.enterWith(values[0]);
const frozen = Object.isFrozen(target);
const descriptor = Object.getOwnPropertyDescriptor(target, key);
${store}
console.log(frozen, descriptor?.value, context.getStore() === item);
console.log(item.kind | 0, item.tags.length);
`;

test.each(["als.enterWith", "dyn.isFrozen", "dyn.getOwnPropertyDescriptor"])(
  "%s is not a dynamic store",
  async (fn) => {
    const mod = await lowered(gates(""));
    expect(JSON.stringify(mod.functions)).toContain(`"fn":"${fn}"`);
    const storing = mod.functions
      .filter((f) => dynamicFieldStores({ ...mod, functions: [f] }).all)
      .map((f) => f.name);
    expect(storing).toEqual([]);
    const item = mod.classes!.find(
      (c) => (c.jsName ?? c.name) === "Item" || c.name.endsWith(".Item"),
    )!;
    expect(analyzeFinalFields(mod).isFinal(item.name, "tags")).toBe(true);
    expect(analyzeInt32Slots(mod).isField(item.name, "kind")).toBe(true);
  },
);

test("a store through a dynamic value still names every field beside the gates", async () => {
  const stored = await lowered(gates("target[key] = 4;"));
  expect(dynamicFieldStores(stored).all).toBe(true);
  const item = stored.classes!.find(
    (c) => (c.jsName ?? c.name) === "Item" || c.name.endsWith(".Item"),
  )!;
  expect(analyzeFinalFields(stored).isFinal(item.name, "tags")).toBe(false);
});

// A store through a dynamic value reaches an instance through its live
// dynamic view, and only an instance whose class reaches checked-dynamic
// code has one. In a program full of such stores, a class that is never
// boxed keeps its final fields; the boxed class that is stored into loses
// them.
const perClass = `
class Inner {
  tags: string[] = ["a"];
  count: number;
  constructor(count: number) {
    this.count = count;
  }
}
class Holder {
  inner: Inner = new Inner(5);
  labels: string[] = ["h"];
}
class Boxed {
  names: string[] = ["n"];
  kind: number;
  constructor(kind: number) {
    this.kind = kind;
  }
}
const inner = new Inner(2);
const holder = new Holder();
const boxed = new Boxed(3);
const values: unknown[] = [boxed, "kind", "names"];
const target: any = values[0];
const key: any = values[1];
target[key] = 4;
target[values[2] as any] = ["x", "y"];
Object.assign(target, { kind: 6 });
Object.defineProperty(target, key, { value: 7, writable: true, enumerable: true, configurable: true });
console.log(inner.tags.length + inner.count, holder.inner.tags.length, holder.labels.length);
console.log(boxed.kind, boxed.names.length);
`;

test("a class that never reaches dynamic code keeps its final fields beside dynamic stores", async () => {
  const mod = await lowered(perClass);
  expect(dynamicFieldStores(mod).all).toBe(true);
  const named = (name: string): string =>
    mod.classes!.find((c) => (c.jsName ?? c.name) === name || c.name.endsWith(`.${name}`))!.name;
  const exposed = dynamicallyExposedClasses(mod);
  expect(exposed.all).toBe(false);
  expect(exposed.classes.has(named("Boxed"))).toBe(true);
  expect(exposed.classes.has(named("Inner"))).toBe(false);
  expect(exposed.classes.has(named("Holder"))).toBe(false);
  const finals = analyzeFinalFields(mod);
  expect(finals.isFinal(named("Inner"), "tags")).toBe(true);
  expect(finals.isFinal(named("Holder"), "inner")).toBe(true);
  expect(finals.isFinal(named("Holder"), "labels")).toBe(true);
  expect(finals.isFinal(named("Boxed"), "names")).toBe(false);
  expect(finals.reasons.get(finals.family(named("Boxed"), "names")!)).toBe(
    "dynamic stores can reach the class",
  );
});

test("a class reached through a field of a boxed class loses its final fields", async () => {
  const mod = await lowered(
    perClass.replace("const values: unknown[] = [boxed,", "const values: unknown[] = [holder,"),
  );
  const named = (name: string): string =>
    mod.classes!.find((c) => (c.jsName ?? c.name) === name || c.name.endsWith(`.${name}`))!.name;
  const finals = analyzeFinalFields(mod);
  expect(finals.isFinal(named("Holder"), "labels")).toBe(false);
  expect(finals.isFinal(named("Inner"), "tags")).toBe(false);
  expect(finals.isFinal(named("Boxed"), "names")).toBe(true);
});

// AsyncLocalStorage's run and exit call the function they are handed. When
// that function is written at the call (a function literal or a declared
// function), it is a function of the program: its stores are counted where
// they are written, and the call itself stores nothing. A callee held in a
// dynamic value can be a built-in that stores, so that call still names
// every field.
const scoped = (inner: string, callee: string): string => `
import { AsyncLocalStorage } from "node:async_hooks";
class Item {
  kind: number;
  tags: string[] = [];
  constructor(kind: number) {
    this.kind = kind;
  }
}
const item = new Item(3);
item.tags.push("a");
const values: unknown[] = [item, "kind", 2];
const key: any = values[1];
const target: any = values[0];
const context = new AsyncLocalStorage<unknown>();
function visit(extra: unknown): number {
  return context.getStore() === item && extra === 2 ? 1 : 0;
}
const held: any = visit;
const ran = context.run(values[0], () => {
  ${inner}
  return item.kind + item.tags.length;
});
const passed = context.run(values[0], ${callee}, values[2]);
const left = context.exit(() => context.getStore() === undefined);
console.log(ran, passed, left, item.kind | 0, item.tags.length);
`;

const itemFacts = (mod: IrModule): { final: boolean; int32: boolean } => {
  const item = mod.classes!.find(
    (c) => (c.jsName ?? c.name) === "Item" || c.name.endsWith(".Item"),
  )!;
  return {
    final: analyzeFinalFields(mod).isFinal(item.name, "tags"),
    int32: analyzeInt32Slots(mod).isField(item.name, "kind"),
  };
};

test("running a function of the program in a store's context is not a dynamic store", async () => {
  const mod = await lowered(scoped("", "visit"));
  const text = JSON.stringify(mod.functions);
  expect(text).toContain('"fn":"als.run"');
  expect(text).toContain('"fn":"als.exitRun"');
  expect(dynamicFieldStores(mod).all).toBe(false);
  expect(itemFacts(mod)).toEqual({ final: true, int32: true });
});

test("a function run in a store's context that stores through a dynamic value names every field", async () => {
  const stored = await lowered(scoped("target[key] = 4;", "visit"));
  expect(dynamicFieldStores(stored).all).toBe(true);
  expect(itemFacts(stored).final).toBe(false);
});

test("running a callee held in a dynamic value in a store's context names every field", async () => {
  const dynamic = await lowered(scoped("", "held"));
  expect(JSON.stringify(dynamic.functions)).toContain('"fn":"als.run"');
  expect(dynamicFieldStores(dynamic).all).toBe(true);
  expect(itemFacts(dynamic).final).toBe(false);
});

const repoRoot = join(import.meta.dirname, "../../..");

async function compileContractDiagnostics(program: string) {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-int32-dyn-contracts-"));
  try {
    await symlink(join(repoRoot, "node_modules"), join(dir, "node_modules"));
    const entry = join(dir, "main.ts");
    await writeFile(entry, program);
    const result = await compile(entry, {
      outDir: dir,
      outPath: join(dir, "main.ll"),
      outputKind: "llvm",
    });
    return result.ok ? [] : result.diagnostics;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const UNEXPOSED_CONTRACT_BASE = `import type { Int32 } from "@scriptc/types";
class Secret {
  z: Int32 = 7;
  arr: Int32[] = [1];
}
class UnboxedClass {
  x: Int32 = 1;
  y: Int32[] = [1, 2];
  s: Secret = new Secret();
  get secret(): Secret { return this.s; }
  put(v: Int32, xs: Int32[]): Int32[] {
    this.x = v;
    this.y = xs;
    return this.y;
  }
}
function readBag(rawWs: Record<string, any>, section: string): unknown {
  return rawWs[section];
}
function storeMap(m: Record<string, any>, k: string, v: any): void {
  m[k] = v;
}
`;

test("unexposed classes with Int32/Int32[] contracts compile cleanly beside dynamic Record reads/writes and primitive fs.readlinkSync/symlinkSync", async () => {
  const diags = await compileContractDiagnostics(`import { readlinkSync, symlinkSync } from "node:fs";
${UNEXPOSED_CONTRACT_BASE}
class GenericHolder<T> {
  item: T;
  constructor(item: T) { this.item = item; }
  touch(v: Int32, xs: Int32[]): Int32[] {
    return xs.length > v ? xs : [v];
  }
}
class Container {
  box: UnboxedClass = new UnboxedClass();
  gen: GenericHolder<number> = new GenericHolder<number>(1);
  run(v: Int32, xs: Int32[]): Int32[] {
    // Field-receiver and generic-class calls use the 3-stmt dyn.sameValue callback guard.
    const a = this.box.put(v, xs);
    return this.gen.touch(v, a);
  }
}
const c = new Container();
const arr = c.run(3, [1, 2]);
if (process.argv.length > 99) {
  const target = readlinkSync("/tmp/src");
  symlinkSync(target, "/tmp/dst");
}
console.log(arr.length, c.box.secret.z, readBag({ a: 1 }, "a"));
storeMap({}, "k", 2);
`);
  expect(diags).toEqual([]);
});

test("exposing class A does not falsely refuse Int32/Int32[] contracts on unrelated unexposed class B", async () => {
  const diags = await compileContractDiagnostics(`import type { Int32 } from "@scriptc/types";
class ExposedA {
  a: Int32 = 1;
}
class UnexposedB {
  b: Int32 = 2;
  bs: Int32[] = [1, 2];
  put(v: Int32, xs: Int32[]): Int32[] {
    this.b = v;
    this.bs = xs;
    return this.bs;
  }
}
function readBag(rawWs: Record<string, any>, section: string): unknown { return rawWs[section]; }
function storeMap(m: Record<string, any>, k: string, v: any): void { m[k] = v; }
const a: any = new ExposedA();
const b = new UnexposedB();
console.log(a.a, b.put(4, [5, 6]).length, readBag({ k: 1 }, "k"));
storeMap({}, "k", 2);
`);
  expect(diags.length).toBeGreaterThan(0);
  expect(diags.every((d) => d.code === "SC7003" && d.message.includes("ExposedA"))).toBe(true);
  expect(diags.some((d) => d.message.includes("UnexposedB"))).toBe(false);
});

test.each([
  [
    "direct any escape",
    `${UNEXPOSED_CONTRACT_BASE}
const u = new UnboxedClass();
const a: any = u;
storeMap(a, "x", 1.5);
console.log(u.put(3, [1, 2]).length);
`,
  ],
  [
    "prototype mutation",
    `${UNEXPOSED_CONTRACT_BASE}
const u = new UnboxedClass();
(UnboxedClass.prototype as any).put = (_v: any, xs: any) => { xs[0] = 1.5; return xs; };
console.log(u.put(3, [1, 2]).length);
`,
  ],
  [
    "Object.getPrototypeOf escape",
    `${UNEXPOSED_CONTRACT_BASE}
const u = new UnboxedClass();
storeMap(Object.getPrototypeOf(u), "put", () => [1.5]);
console.log(u.put(3, [1, 2]).length);
`,
  ],
  [
    "subclass escape activates base hierarchy guarded slow paths",
    `${UNEXPOSED_CONTRACT_BASE}
class Sub extends UnboxedClass { extra: Int32 = 2; }
const u = new UnboxedClass();
const sub: any = new Sub();
storeMap(Object.getPrototypeOf(Object.getPrototypeOf(sub)), "put", () => [1.5]);
console.log(u.put(3, [1, 2]).length);
`,
  ],
  [
    "transitive getter escape via exposed class",
    `import type { Int32 } from "@scriptc/types";
class Inner { z: Int32 = 5; }
class Outer {
  private _i: Inner = new Inner();
  get inner(): Inner { return this._i; }
}
function storeMap(m: Record<string, any>, k: string, v: any): void { m[k] = v; }
const o: any = new Outer();
const i = o.inner;
storeMap(i, "z", 1.5);
console.log(i);
`,
  ],
  [
    "method tear-off keeps %method.value:* reachable",
    `${UNEXPOSED_CONTRACT_BASE}
const u = new UnboxedClass();
const f = u.put;
console.log(f.call(u, 3, [1, 2]).length);
`,
  ],
  [
    "unknown DYN path to symlinkSync still refuses exposed Int32 field",
    `import { symlinkSync } from "node:fs";
import type { Int32 } from "@scriptc/types";
class Box { x: Int32 = 1; }
function run(p: any): number {
  const b = new Box();
  const anyB: unknown = b;
  if (p) symlinkSync(p, "/tmp/y");
  return (b.x + (anyB ? 1 : 0)) | 0;
}
console.log(run(""));
`,
  ],
])("soundness preserved: %s still triggers SC7002/SC7003", async (_label, program) => {
  const diags = await compileContractDiagnostics(program);
  expect(diags.some((d) => d.code === "SC7002" || d.code === "SC7003")).toBe(true);
});

test("exposed Int32 class and unexposed Int32[] class compile cleanly beside 1-arg/2-arg readlinkSync and fresh-object computed Record writes", async () => {
  const diags = await compileContractDiagnostics(`import { readlinkSync } from "node:fs";
import type { Int32 } from "@scriptc/types";

class DigestKeySet {
  w0And: Int32 = -1;
  tagOr: Int32 = 0;
}

class CircuitScratch {
  dirty: Int32[] = [1, 2];
}

function hasOwnKeys(obj: Readonly<Record<string, readonly string[]>>): boolean {
  for (const _k in obj) return true;
  return false;
}

function buildGateProjectMaps(
  root: string,
  namedInputs: Readonly<Record<string, readonly string[]>> | undefined,
): Record<string, unknown> {
  const namedInputsByProjectRoot: Record<string, unknown> = {};
  if (namedInputs !== undefined && hasOwnKeys(namedInputs)) {
    namedInputsByProjectRoot[root] = namedInputs;
  }
  return namedInputsByProjectRoot;
}

function destAlreadyHoldsCasEntry(src: string, dst: string): boolean {
  if (process.argv.length > 99) {
    return readlinkSync(dst, "utf8") === readlinkSync(src, "utf8") && readlinkSync(src).length > 0;
  }
  return false;
}

const d = new DigestKeySet();
const c = new CircuitScratch();
const exposed: unknown[] = [d];
console.log(
  exposed.length,
  d.w0And,
  d.tagOr,
  c.dirty.length,
  buildGateProjectMaps("pkg", { default: ["a"] }),
  destAlreadyHoldsCasEntry("/a", "/b"),
);
`);
  expect(diags).toEqual([]);
});

test("dyn.classCase switch with >= 10 classes skips unexposed classes while still checking the exposed class", async () => {
  const diags = await compileContractDiagnostics(`import type { Int32 } from "@scriptc/types";
class Exposed0 { x: Int32 = 1; }
class Unexp1 { x: Int32 = 1; xs: Int32[] = [1]; put(v: Int32, a: Int32[]): Int32[] { this.x = v; this.xs = a; return this.xs; } }
class Unexp2 { x: Int32 = 2; xs: Int32[] = [2]; put(v: Int32, a: Int32[]): Int32[] { this.x = v; this.xs = a; return this.xs; } }
class Unexp3 { x: Int32 = 3; xs: Int32[] = [3]; put(v: Int32, a: Int32[]): Int32[] { this.x = v; this.xs = a; return this.xs; } }
class Unexp4 { x: Int32 = 4; xs: Int32[] = [4]; put(v: Int32, a: Int32[]): Int32[] { this.x = v; this.xs = a; return this.xs; } }
class Unexp5 { x: Int32 = 5; xs: Int32[] = [5]; put(v: Int32, a: Int32[]): Int32[] { this.x = v; this.xs = a; return this.xs; } }
class Unexp6 { x: Int32 = 6; xs: Int32[] = [6]; put(v: Int32, a: Int32[]): Int32[] { this.x = v; this.xs = a; return this.xs; } }
class Unexp7 { x: Int32 = 7; xs: Int32[] = [7]; put(v: Int32, a: Int32[]): Int32[] { this.x = v; this.xs = a; return this.xs; } }
class Unexp8 { x: Int32 = 8; xs: Int32[] = [8]; put(v: Int32, a: Int32[]): Int32[] { this.x = v; this.xs = a; return this.xs; } }
class Unexp9 { x: Int32 = 9; xs: Int32[] = [9]; put(v: Int32, a: Int32[]): Int32[] { this.x = v; this.xs = a; return this.xs; } }
function storeMap(m: Record<string, any>, k: string, v: any): void { m[k] = v; }
const e: any = new Exposed0();
const u1 = new Unexp1(), u2 = new Unexp2(), u3 = new Unexp3(), u4 = new Unexp4(), u5 = new Unexp5();
const u6 = new Unexp6(), u7 = new Unexp7(), u8 = new Unexp8(), u9 = new Unexp9();
console.log(
  e.x,
  u1.put(1, [1]).length, u2.put(2, [2]).length, u3.put(3, [3]).length,
  u4.put(4, [4]).length, u5.put(5, [5]).length, u6.put(6, [6]).length,
  u7.put(7, [7]).length, u8.put(8, [8]).length, u9.put(9, [9]).length,
);
storeMap({}, "x", 1.5);
`);
  expect(diags.length).toBeGreaterThan(0);
  expect(diags.every((d) => d.code === "SC7003" && d.message.includes("Exposed0"))).toBe(true);
  expect(diags.some((d) => d.message.includes("Unexp"))).toBe(false);
});
