/* A dictionary write through a function-free value type cannot replace a
 * class method, including when the value type is a branded intersection
 * (`string & { readonly __brand: ... }`) or a type parameter whose base
 * constraint is function-free (`<T extends { readonly tag?: string }>`). */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { compile, deserializeModule } from "../../index.js";
import type { IrModule } from "../../ir/ir.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function lowerTs(source: string): Promise<IrModule> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "scriptc-cmm-")));
  dirs.push(dir);
  const entry = join(dir, "main.ts");
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, source);
  const outPath = join(dir, "main.ir.json");
  const result = await compile(entry, { outDir: dir, outPath, outputKind: "ir" });
  if (!result.ok)
    throw new Error(result.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
  return deserializeModule(await readFile(outPath, "utf8"));
}

test("Record<string, T> with a function-free type-parameter constraint keeps class calls native", async () => {
  const mod = await lowerTs(`
    interface TargetCfg {
      readonly executor?: string;
      readonly cache?: boolean;
    }
    class Box {
      private value: number;
      constructor(v: number) { this.value = v; }
      get(): number { return this.value; }
    }
    function putTarget<T extends TargetCfg>(dst: Record<string, T>, key: string, val: T): void {
      dst[key] = val;
    }
    function readBox(b: Box): number {
      return b.get();
    }
    const targets: Record<string, TargetCfg> = {};
    putTarget(targets, "build", { executor: "nx:run-commands", cache: true });
    console.log(readBox(new Box(42)));
  `);
  const dynHelpers = mod.functions.filter((f) => f.name.startsWith("%dyn.class."));
  expect(dynHelpers).toEqual([]);
});

test("Record<string, BrandedString> intersection write keeps class calls native", async () => {
  const mod = await lowerTs(`
    type AbsPath = string & { readonly __brand: "AbsPath" };
    class Box {
      private value: number;
      constructor(v: number) { this.value = v; }
      get(): number { return this.value; }
    }
    function putPath(dst: Record<string, AbsPath>, key: string, val: AbsPath): void {
      dst[key] = val;
    }
    function readBox(b: Box): number {
      return b.get();
    }
    const paths: Record<string, AbsPath> = {};
    putPath(paths, "root", "/tmp" as AbsPath);
    console.log(readBox(new Box(7)));
  `);
  const dynHelpers = mod.functions.filter((f) => f.name.startsWith("%dyn.class."));
  expect(dynHelpers).toEqual([]);
});
