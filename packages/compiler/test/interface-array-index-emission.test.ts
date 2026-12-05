import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { compile, deserializeModule, validateModule } from "../src/index.js";
import { emitLlvmModule } from "../src/backend/llvm/emitter.js";

const execFileAsync = promisify(execFile);

const SOURCE = `
interface Item {
  readonly id: number;
  readonly tag: string;
}

interface Container {
  readonly items: readonly Item[];
  label(): string;
}

class RichItem implements Item {
  readonly id: number;
  readonly tag: string;
  readonly weight: number;
  constructor(id: number, tag: string, weight: number) {
    this.id = id;
    this.tag = tag;
    this.weight = weight;
  }
}

class CovariantBox implements Container {
  readonly items: readonly RichItem[];
  constructor(items: readonly RichItem[]) {
    this.items = items;
  }
  label(): string {
    return "covariant";
  }
}

class ExactBox implements Container {
  readonly items: readonly Item[];
  constructor(items: readonly Item[]) {
    this.items = items;
  }
  label(): string {
    return "exact";
  }
}

function sumAsserted(c: Container): number {
  let total = 0;
  for (let i = 0; i < c.items.length; i++) {
    total += c.items[i]!.id;
  }
  return total;
}

function sumSafe(c: Container): number {
  let total = 0;
  const n = c.items.length;
  for (let i = 0; i <= n; i++) {
    const item = c.items[i];
    if (item !== undefined) {
      total += item.id;
    }
  }
  return total;
}

function readWithNullish(c: Container, idx: number): number {
  const item = c.items[idx];
  return item !== undefined ? item.id : -1;
}

interface RecordContainer {
  readonly numbers: readonly number[];
  kind(): string;
}

class NumBoxA implements RecordContainer {
  readonly numbers: readonly number[];
  constructor(numbers: readonly number[]) {
    this.numbers = numbers;
  }
  kind(): string {
    return "a";
  }
}

class NumBoxB implements RecordContainer {
  readonly numbers: number[];
  readonly extra = 1;
  constructor(numbers: number[]) {
    this.numbers = numbers;
  }
  kind(): string {
    return "b";
  }
}

function sumNums(c: RecordContainer): number {
  let total = 0;
  for (let i = 0; i <= c.numbers.length; i++) {
    total += c.numbers[i] ?? 0;
  }
  return total;
}

const rich: RichItem[] = [];
const plain: Item[] = [];
const nums: number[] = [];
for (let i = 0; i < 500; i++) {
  rich.push(new RichItem(i + 1, "r" + i, i * 2));
  plain.push({ id: i + 1, tag: "p" + i });
  nums.push(i + 1);
}

const cov: Container = new CovariantBox(rich);
const exact: Container = new ExactBox(plain);
const lit: Container = {
  items: plain,
  label() {
    return "lit";
  },
};

console.log(
  "cov:",
  sumAsserted(cov),
  sumSafe(cov),
  readWithNullish(cov, 0),
  readWithNullish(cov, 499),
  readWithNullish(cov, -1),
  readWithNullish(cov, 500),
);
console.log(
  "exact:",
  sumAsserted(exact),
  sumSafe(exact),
  readWithNullish(exact, 499),
  readWithNullish(exact, 500),
);
console.log("lit:", sumAsserted(lit), sumSafe(lit));
console.log("nums:", sumNums(new NumBoxA(nums)), sumNums(new NumBoxB(nums)));

function readFirst(c: Container): number {
  return c.items[0]!.id;
}

// Non-array smuggled behind interface still fails cleanly with a TypeError.
const bad = { items: 42, label: () => "bad" } as unknown as Container;
try {
  readFirst(bad);
  console.log("bad:no-throw");
} catch (e) {
  console.log("bad:threw", e instanceof TypeError);
}
`;

function functionBody(llvm: string, name: string): string {
  const match = llvm.match(new RegExp(`define [^@]*@sc_bf_${name}(?:\\.i32)?[\\s\\S]*?\\n\\}`));
  if (!match) throw new Error(`missing function sc_bf_${name} in emitted LLVM`);
  return match[0];
}

test("interface array-property indexing reads single elements directly without full sc_ldr_*_materialize", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-iface-array-idx-"));
  try {
    const entry = join(dir, "main.ts");
    const irPath = join(dir, "main.ir.json");
    const exePath = join(dir, "main");
    await writeFile(entry, SOURCE);

    const irRes = await compile(entry, { outDir: dir, outPath: irPath, outputKind: "ir" });
    if (!irRes.ok)
      throw new Error(irRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    const mod = deserializeModule(await readFile(irPath, "utf8"));
    expect(validateModule(mod)).toEqual([]);

    const llvm = emitLlvmModule(mod);
    for (const name of ["sumAsserted", "sumSafe", "readWithNullish", "sumNums"]) {
      const body = functionBody(llvm, name);
      expect(body, `${name} should use direct live-array element lookup`).toContain(
        "@scr_dyn_live_array_get(",
      );
      expect(body, `${name} should check exact typed-ref unbox fast path`).toContain(
        "@scr_dyn_typed_ref_is(",
      );
      expect(body, `${name} must not call sc_ldr_*_materialize directly`).not.toMatch(
        /@sc_ldr_[^(\s]+_materialize\(/,
      );
    }

    const exeRes = await compile(entry, {
      outDir: dir,
      outPath: exePath,
      outputKind: "exe",
      optimization: "release",
      sanitize: process.env["SCRIPTC_SAN"] === "1",
    });
    if (!exeRes.ok)
      throw new Error(exeRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));

    const [{ stdout: nodeOut }, { stdout: nativeOut }] = await Promise.all([
      execFileAsync(process.execPath, [entry], { encoding: "utf8" }),
      execFileAsync(exePath, [], { encoding: "utf8" }),
    ]);
    expect(nativeOut).toBe(nodeOut);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("interface array and typed-array indexing stays unmaterialized under noUncheckedIndexedAccess", async () => {
  const checkedSource = `
interface Entry {
  readonly id: number;
}
interface Holder {
  readonly entries: readonly Entry[];
  readonly bytes: Uint8Array;
  kind(): string;
}
class SubEntry implements Entry {
  readonly id: number;
  readonly extra: number;
  constructor(id: number, extra: number) {
    this.id = id;
    this.extra = extra;
  }
}
class HolderA implements Holder {
  readonly entries: readonly SubEntry[];
  readonly bytes: Uint8Array;
  constructor(entries: readonly SubEntry[], bytes: Uint8Array) {
    this.entries = entries;
    this.bytes = bytes;
  }
  kind(): string {
    return "a";
  }
}
class HolderB implements Holder {
  readonly entries: readonly Entry[];
  readonly bytes: Uint8Array;
  readonly tag = 1;
  constructor(entries: readonly Entry[], bytes: Uint8Array) {
    this.entries = entries;
    this.bytes = bytes;
  }
  kind(): string {
    return "b";
  }
}

function readEntryOr(h: Holder, i: number, fallback: Entry): number {
  return (h.entries[i] ?? fallback).id;
}
function sumHolder(h: Holder): number {
  let sum = 0;
  for (let i = 0; i <= h.entries.length; i++) {
    sum += h.entries[i]?.id ?? 0;
  }
  for (let i = 0; i <= h.bytes.length; i++) {
    sum += h.bytes[i] ?? 0;
  }
  return sum;
}

const a: Holder = new HolderA([new SubEntry(10, 1), new SubEntry(20, 2)], new Uint8Array([3, 4]));
const b: Holder = new HolderB([{ id: 5 }, { id: 6 }], new Uint8Array([7, 8]));
const def: Entry = { id: -1 };
console.log(
  readEntryOr(a, 0, def),
  readEntryOr(a, 5, def),
  readEntryOr(b, 1, def),
  readEntryOr(b, -1, def),
  sumHolder(a),
  sumHolder(b),
);
`;
  const dir = await mkdtemp(join(tmpdir(), "scriptc-iface-array-checked-"));
  try {
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noUncheckedIndexedAccess: true,
          target: "ES2022",
          module: "ESNext",
        },
      }),
    );
    const entry = join(dir, "main.ts");
    const irPath = join(dir, "main.ir.json");
    const exePath = join(dir, "main");
    await writeFile(entry, checkedSource);

    const irRes = await compile(entry, { outDir: dir, outPath: irPath, outputKind: "ir" });
    if (!irRes.ok)
      throw new Error(irRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    const mod = deserializeModule(await readFile(irPath, "utf8"));
    expect(validateModule(mod)).toEqual([]);

    const llvm = emitLlvmModule(mod);
    for (const name of ["readEntryOr", "sumHolder"]) {
      const body = functionBody(llvm, name);
      expect(body, `${name} should use direct live-array element lookup`).toContain(
        "@scr_dyn_live_array_get(",
      );
      expect(body, `${name} must not call sc_ldr_*_materialize directly`).not.toMatch(
        /@sc_ldr_[^(\s]+_materialize\(/,
      );
    }

    const exeRes = await compile(entry, {
      outDir: dir,
      outPath: exePath,
      outputKind: "exe",
      optimization: "release",
      sanitize: process.env["SCRIPTC_SAN"] === "1",
    });
    if (!exeRes.ok)
      throw new Error(exeRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));

    const [{ stdout: nodeOut }, { stdout: nativeOut }] = await Promise.all([
      execFileAsync(process.execPath, [entry], { encoding: "utf8" }),
      execFileAsync(exePath, [], { encoding: "utf8" }),
    ]);
    expect(nativeOut).toBe(nodeOut);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
