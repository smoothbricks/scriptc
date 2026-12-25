/* End-to-end verification of the 3-layer compile-time stdlib override hooks:
 * - Layer 1: `stdlibOverrides.libSymbols` / `env.symbols` LLVM symbol remapping
 *   + `@scriptc/experimental` raw OS/runtime escape hatches (`rawEnv*`, `rawJson*`).
 * - Layer 2: `stdlibOverrides.modules` compile-time module specifier redirects.
 * - Layer 3: pure-STS `stdlibOverrides.env.modulePath` + `stdlibOverrides.hooks`
 *   (`onEnvAccess`, `onBuiltinCall`, `onMethodCall`, `onNewExpr`, `onLoweredProgram`). */
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, test } from "vitest";
import { compile, deserializeModule } from "./index.js";
import { STRING } from "./ir/ir.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const EXPERIMENTAL_PKG = join(REPO_ROOT, "packages/experimental");
const TYPES_PKG = join(REPO_ROOT, "packages/types");

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  const scopeDir = join(dir, "node_modules", "@scriptc");
  await mkdir(scopeDir, { recursive: true });
  await symlink(EXPERIMENTAL_PKG, join(scopeDir, "experimental"), "dir");
  await symlink(TYPES_PKG, join(scopeDir, "types"), "dir");
  return dir;
}

test("Layer 1: libSymbols & env.symbols remap LLVM calls directly while raw escape hatches bypass overrides", async () => {
  const dir = await makeTempDir("scriptc-stdlib-layer1-");
  const entry = join(dir, "main.ts");
  const llvmOut = join(dir, "main.ll");
  await writeFile(
    entry,
    `
import { join } from "node:path";
import {
  rawEnvGet,
  rawEnvSet,
  rawEnvUnset,
  rawEnvPairs,
  rawJsonParse,
  rawJsonStringify,
} from "@scriptc/experimental";

export function userOps(k: string, v: string): string {
  const a = process.env[k] ?? "none";
  const b = process.env.FOO ?? "none";
  process.env[k] = v;
  delete process.env[k];
  const snap = { ...process.env };
  const parsed = JSON.parse('{"x":1}');
  const joined = join(a, b);
  return joined + String(Object.keys(snap).length) + String(parsed !== null);
}

export function rawEscapes(k: string, v: string): string {
  const r = rawEnvGet(k) ?? "";
  rawEnvSet(k, v);
  rawEnvUnset(k);
  const pairs = rawEnvPairs();
  const jp = rawJsonParse('{"ok":true}');
  const js = rawJsonStringify(jp);
  return r + String(pairs.length) + String(js !== undefined);
}

console.log(userOps("A", "B"), rawEscapes("C", "D"));
`,
  );

  const res = await compile(entry, {
    outDir: dir,
    outPath: llvmOut,
    outputKind: "llvm",
    stdlibOverrides: {
      env: {
        symbols: {
          get: "stsc_cart_env_get",
          set: "stsc_cart_env_set",
          unset: "stsc_cart_env_unset",
          pairs: "stsc_cart_env_pairs",
        },
      },
      libSymbols: {
        "json.parse": "stsc_fast_json_parse",
        "path.join": "stsc_axpath_join",
      },
    },
  });
  if (!res.ok) throw new Error(res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));

  const llvm = await readFile(llvmOut, "utf8");
  // Overridden user calls emit direct calls to the configured replacement symbols.
  expect(llvm).toContain("@stsc_cart_env_get(");
  expect(llvm).toContain("@stsc_cart_env_set(");
  expect(llvm).toContain("@stsc_cart_env_unset(");
  expect(llvm).toContain("@stsc_cart_env_pairs(");
  expect(llvm).toContain("@stsc_fast_json_parse(");
  expect(llvm).toContain("@stsc_axpath_join(");

  // Raw escape hatches STILL emit the original underlying C runtime symbols.
  expect(llvm).toContain("@scr_env_get(");
  expect(llvm).toContain("@scr_env_set(");
  expect(llvm).toContain("@scr_env_unset(");
  expect(llvm).toContain("@scr_env_pairs(");
  expect(llvm).toContain("@scr_json_parse(");
  expect(llvm).toContain("@scr_json_stringify_value(");
  // Original path.join was completely replaced (never declared).
  expect(llvm).not.toContain("@scr_path_join(");
});

test("Layer 1+3: pure-STS env.modulePath replaces process.env with direct IR calls and initializes before user code", async () => {
  const dir = await makeTempDir("scriptc-stdlib-env-mod-");
  const overridePath = join(dir, "cart-env.ts");
  const entry = join(dir, "main.ts");
  const irOut = join(dir, "main.ir");
  const llvmOut = join(dir, "main.ll");

  await writeFile(
    overridePath,
    `
import { rawEnvPairs, rawEnvSet, rawEnvUnset } from "@scriptc/experimental";

const store = new Map<string, string>();
let seeded = false;

function ensureSeeded(): void {
  if (seeded) return;
  seeded = true;
  const pairs = rawEnvPairs();
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    store.set(pairs[i]!, pairs[i + 1]!);
  }
}

export function envGet(name: string): string | undefined {
  ensureSeeded();
  return store.get(name);
}

export function envSet(name: string, value: string): void {
  ensureSeeded();
  store.set(name, value);
  rawEnvSet(name, value);
}

export function envUnset(name: string): void {
  ensureSeeded();
  store.delete(name);
  rawEnvUnset(name);
}

export function envPairs(): string[] {
  ensureSeeded();
  const out: string[] = [];
  for (const [k, v] of store) {
    out.push(k, v);
  }
  return out;
}
`,
  );

  await writeFile(
    entry,
    `
export function runEnv(k: string): string {
  const v0 = process.env[k] ?? "missing";
  const v1 = process.env.MODE ?? "none";
  process.env[k] = "updated";
  delete process.env[k];
  const snap = { ...process.env };
  return v0 + ":" + v1 + ":" + String(Object.keys(snap).length);
}
console.log(runEnv("CUSTOM_KEY"));
`,
  );

  const irRes = await compile(entry, {
    outDir: dir,
    outPath: irOut,
    outputKind: "ir",
    define: { "process.env.MODE": "prod" },
    stdlibOverrides: {
      env: { modulePath: overridePath },
    },
  });
  if (!irRes.ok)
    throw new Error(irRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));

  const mod = deserializeModule(await readFile(irOut, "utf8"));
  const runEnvFn = mod.functions.find((f) => f.name === "runEnv");
  expect(runEnvFn).toBeDefined();
  const runEnvJson = JSON.stringify(runEnvFn!.body);
  // Zero direct process.env* libCalls remain in user code — all rewritten to direct IR calls!
  expect(runEnvJson).not.toContain('"fn":"process.envGet"');
  expect(runEnvJson).not.toContain('"fn":"process.envSet"');
  expect(runEnvJson).not.toContain('"fn":"process.envUnset"');
  expect(runEnvJson).not.toContain('"fn":"process.envPairs"');
  expect(runEnvJson).toContain("envGet");
  expect(runEnvJson).toContain("envSet");
  expect(runEnvJson).toContain("envUnset");

  // Pre-init --define in %main uses process.envRawSet so OS environ is populated
  // before cart-env.ts initializes.
  const mainFn = mod.functions.find((f) => f.name === "%main");
  expect(mainFn).toBeDefined();
  expect(JSON.stringify(mainFn!.body)).toContain('"fn":"process.envRawSet"');

  // LLVM emission succeeds cleanly with ZERO @scr_env_get calls anywhere!
  const llvmRes = await compile(entry, {
    outDir: dir,
    outPath: llvmOut,
    outputKind: "llvm",
    define: { "process.env.MODE": "prod" },
    stdlibOverrides: {
      env: { modulePath: overridePath },
    },
  });
  if (!llvmRes.ok)
    throw new Error(llvmRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
  const llvm = await readFile(llvmOut, "utf8");
  expect(llvm).not.toContain("@scr_env_get(");
  expect(llvm).toContain("@scr_env_pairs(");
  expect(llvm).toContain("@scr_env_set(");
  expect(llvm).toContain("@scr_env_unset(");
});

test("Layer 2: stdlibOverrides.modules redirects node:path to a pure-STS module and dead-strips C runtime path", async () => {
  const dir = await makeTempDir("scriptc-stdlib-layer2-");
  const customPath = join(dir, "axpath.ts");
  const entry = join(dir, "main.ts");
  const llvmOut = join(dir, "main.ll");

  await writeFile(
    customPath,
    `
export function join(a: string, b: string): string {
  return "AXPATH:" + a + "/" + b;
}
`,
  );

  await writeFile(
    entry,
    `
import { join } from "node:path";
import * as p from "path";

export function buildPath(a: string, b: string): string {
  return join(a, b) + "|" + p.join(b, a);
}
console.log(buildPath("foo", "bar"));
`,
  );

  const res = await compile(entry, {
    outDir: dir,
    outPath: llvmOut,
    outputKind: "llvm",
    stdlibOverrides: {
      modules: {
        "node:path": customPath,
      },
    },
  });
  if (!res.ok) throw new Error(res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));

  const llvm = await readFile(llvmOut, "utf8");
  expect(llvm).toContain("AXPATH:");
  expect(llvm).not.toContain("@scr_path_join");
});

test("Layer 3: typed lowering hooks (onEnvAccess, onBuiltinCall, onMethodCall, onNewExpr, onLoweredProgram) fire cleanly", async () => {
  const dir = await makeTempDir("scriptc-stdlib-layer3-");
  const entry = join(dir, "main.ts");
  const irOut = join(dir, "main.ir");

  await writeFile(
    entry,
    `
export function exercise(s: string): string {
  const e = process.env.HOOKED_VAR ?? "fallback";
  const j = JSON.stringify({ k: s });
  const m = new Map<string, number>();
  m.set(s, 42);
  const v = m.get(s) ?? 0;
  return e + ":" + j + ":" + String(v);
}
console.log(exercise("hi"));
`,
  );

  const seenEnv: string[] = [];
  const seenBuiltins: string[] = [];
  const seenMethods: string[] = [];
  const seenNewTypeArgs: string[][] = [];
  let sawLoweredProgram = false;

  const res = await compile(entry, {
    outDir: dir,
    outPath: irOut,
    outputKind: "ir",
    stdlibOverrides: {
      hooks: {
        onEnvAccess(_ctx, op) {
          seenEnv.push(`${op.kind}:${op.keyLiteral ?? ""}`);
          return null;
        },
        onBuiltinCall(_ctx, _expr, info) {
          seenBuiltins.push(`${info.domain}:${info.calleeName}`);
          if (info.domain === "json" && info.calleeName === "JSON.stringify") {
            return { kind: "strLit", value: '"HOOKED_JSON"', type: STRING, loc: info.loc };
          }
          return null;
        },
        onMethodCall(_ctx, _expr, receiverType, methodName) {
          seenMethods.push(`${receiverType?.kind ?? "null"}.${methodName}`);
          return null;
        },
        onNewExpr(_ctx, _expr, typeArgs) {
          seenNewTypeArgs.push(typeArgs.map((t) => t?.kind ?? "null"));
          return null;
        },
        onLoweredProgram(mod, ctx) {
          sawLoweredProgram =
            mod.functions.some((f) => f.name === "exercise") && ctx.unions.size > 0;
        },
      },
    },
  });
  if (!res.ok) throw new Error(res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));

  expect(seenEnv).toContain("get:HOOKED_VAR");
  expect(seenBuiltins).toContain("json:JSON.stringify");
  expect(seenMethods).toContain("map.set");
  expect(seenMethods).toContain("map.get");
  expect(seenNewTypeArgs).toContainEqual(["string", "f64"]);
  expect(sawLoweredProgram).toBe(true);

  const ir = await readFile(irOut, "utf8");
  expect(ir).toContain("HOOKED_JSON");
  expect(ir).not.toContain("json.stringify");
});
