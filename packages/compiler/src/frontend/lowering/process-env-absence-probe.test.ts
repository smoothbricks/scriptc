/* Bracket and dot reads of `process.env` inside presence/absence probes
 * (`process.env["FOO"] === "1"`, `process.env["FOO"] ?? "fallback"`,
 * `if (process.env["FOO"])`, `process.env.BAR ?? "fallback"`) must lower to
 * `process.envGet` directly and never fall through to `lowerRecordKeyRead` /
 * `fieldTarget`, which would snapshot the entire environment via `%env.snapshot`
 * (`process.envPairs`) on every read. */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { compile, deserializeModule } from "../../index.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const DIRECT_SOURCE = `
export function checkDirect(): string {
  const eq = process.env["FOO"] === "1";
  const nullish = process.env["FOO"] ?? "fallback";
  const truthy = process.env["FOO"] ? "yes" : "no";
  const orVal = process.env["FOO"] || "or-fallback";
  const dotEq = process.env.BAR === "2";
  const dotNullish = process.env.BAR ?? "bar-fallback";
  const parenEq = (process.env)["BAZ"] === "3";
  const nonNullNullish = process.env!["QUX"] ?? "qux-fallback";
  return [
    String(eq),
    nullish,
    truthy,
    orVal,
    String(dotEq),
    dotNullish,
    String(parenEq),
    nonNullNullish,
  ].join("|");
}
console.log(checkDirect());
`;

const HELD_SOURCE = `
export function checkHeld(): string {
  const env = process.env;
  const heldEq = env["FOO"] === "1";
  const heldNullish = env["FOO"] ?? "held-fallback";
  const heldDot = env.BAR ?? "bar-fallback";
  return [String(heldEq), heldNullish, heldDot].join("|");
}
console.log(checkHeld());
`;

test("direct process.env bracket and dot absence probes lower to process.envGet, never %env.snapshot", async () => {
  const dir = await makeTempDir("scriptc-env-probe-ir-");
  const entry = join(dir, "main.ts");
  const output = join(dir, "main.ir");
  await writeFile(entry, DIRECT_SOURCE);

  const result = await compile(entry, { outDir: dir, outPath: output, outputKind: "ir" });
  if (!result.ok)
    throw new Error(result.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));

  const ir = await readFile(output, "utf8");
  expect(ir).toContain("process.envGet");
  expect(ir).not.toContain("%env.snapshot");
  expect(ir).not.toContain("process.envPairs");

  // Also verify LLVM IR has zero @scr_env_pairs calls and uses @scr_env_get.
  const llvmOut = join(dir, "main.ll");
  const llvmRes = await compile(entry, { outDir: dir, outPath: llvmOut, outputKind: "llvm" });
  if (!llvmRes.ok)
    throw new Error(llvmRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
  const llvm = await readFile(llvmOut, "utf8");
  expect(llvm).toContain("@scr_env_get(");
  expect(llvm).not.toContain("@scr_env_pairs");
  expect(llvm).not.toContain("env_snapshot");
});

test("held process.env alias probes lower member reads to process.envGet without extra snapshots", async () => {
  const dir = await makeTempDir("scriptc-env-probe-held-");
  const entry = join(dir, "main.ts");
  const output = join(dir, "main.ir");
  await writeFile(entry, HELD_SOURCE);

  const result = await compile(entry, { outDir: dir, outPath: output, outputKind: "ir" });
  if (!result.ok)
    throw new Error(result.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));

  const mod = deserializeModule(await readFile(output, "utf8"));
  const fn = mod.functions.find((f) => f.name === "checkHeld");
  expect(fn).toBeDefined();
  const bodyJson = JSON.stringify(fn!.body);
  // All three member reads (`env["FOO"] === "1"`, `env["FOO"] ?? ...`, `env.BAR ?? ...`)
  // lower directly to `process.envGet`, never `recordKeyGet`.
  expect((bodyJson.match(/"fn":"process\.envGet"/g) ?? []).length).toBe(3);
  expect(bodyJson).not.toContain('"kind":"recordKeyGet"');
});
