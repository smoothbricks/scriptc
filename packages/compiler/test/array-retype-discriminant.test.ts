/* Widening an array of records into an array of a discriminated union must not
 * use the in-place `arrayRetype` fast path when the element shape collides with
 * a different union arm after literal-type erasure (for example, an inferred
 * `{ kind: string; value: Expr; loc: number }` literal matching the `throw` arm's
 * erased shape even though its runtime `kind` is `"return"`). In that case,
 * `widthLiftPlan` routes each element by its discriminant instead of tagging
 * every element unconditionally with the colliding arm. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { compile, deserializeModule } from "../src/index.js";

function collectArrayRetypes(root: unknown): { unionId: string; tag: number }[] {
  const found: { unionId: string; tag: number }[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value === null || typeof value !== "object") return;
    const node = value as { kind?: unknown; unionId?: unknown; tag?: unknown };
    if (
      node.kind === "arrayRetype" &&
      typeof node.unionId === "string" &&
      typeof node.tag === "number"
    ) {
      found.push({ unionId: node.unionId, tag: node.tag });
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(root);
  return found;
}

async function lowerArrayRetypes(source: string): Promise<{ unionId: string; tag: number }[]> {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-array-retype-ir-"));
  try {
    const entry = join(dir, "main.ts");
    const irPath = join(dir, "main.ir.json");
    writeFileSync(entry, source);
    const lowered = await compile(entry, { outDir: dir, outPath: irPath, outputKind: "ir" });
    if (!lowered.ok) throw new Error(lowered.diagnostics.map((d) => d.message).join("\n"));
    const mod = deserializeModule(readFileSync(irPath, "utf8"));
    return collectArrayRetypes(mod.functions);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runNative(source: string): Promise<{
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-array-retype-run-"));
  try {
    const entry = join(dir, "main.ts");
    writeFileSync(entry, source);
    const built = await compile(entry, {
      outDir: dir,
      outPath: join(dir, "program"),
      sanitize: process.env["SCRIPTC_SAN"] === "1",
    });
    if (!built.ok) throw new Error(built.diagnostics.map((d) => d.message).join("\n"));
    const result = spawnSync(built.binaryPath, [], { timeout: 30_000 });
    return {
      status: result.status,
      signal: result.signal,
      stdout: String(result.stdout),
      stderr: String(result.stderr),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const COLLIDING_ARMS_PROGRAM = `
type Expr = { kind: "num"; value: number };
type ThrowStmt = { kind: "throw"; value: Expr; loc: number };
type ReturnStmt = { kind: "return"; value?: Expr; loc: number };
type IfStmt = { kind: "if"; cond: Expr; then: Stmt[]; else_: Stmt[] | null; loc: number };
type Stmt = ThrowStmt | ReturnStmt | IfStmt;

function makeNum(value: number): Expr {
  return { kind: "num", value };
}

function describe(stmts: readonly Stmt[]): string[] {
  const out: string[] = [];
  for (const s of stmts) {
    if (s.kind === "return") {
      out.push("return:" + (s.value ? String(s.value.value) : "void"));
    } else if (s.kind === "throw") {
      out.push("throw:" + String(s.value.value));
    } else if (s.kind === "if") {
      out.push("if(" + describe(s.then).join(",") + ")");
    }
  }
  return out;
}

// 1. Nested array field widening (widthLiftPlanUncached): mirrors stdioModeChain,
//    where an unannotated .map callback produces records whose erased shape
//    ({ kind: string; value: Expr; loc: number }) collides with ThrowStmt.
const nested: Stmt[] = [1, 2].map((n) => ({
  kind: "if",
  cond: makeNum(n),
  then: [{ kind: "return", value: makeNum(n * 10), loc: n }],
  else_: null,
  loc: n,
}));

// 2. Direct array widening (widthCoerce): an array whose element shape collides
//    with ThrowStmt widened straight into Stmt[].
const directArr = [
  { kind: "return" as const, value: makeNum(42), loc: 3 },
];
const direct: Stmt[] = directArr;

console.log(describe(nested).join("|"));
console.log(describe(direct).join("|"));
`;

const UNAMBIGUOUS_ARM_PROGRAM = `
interface Item { value: string; label: string }
interface Group { type: "group"; items: readonly Item[] }
type Entry = Item | Group;
const items: Item[] = [{ value: "a", label: "A" }];
const entries: Entry[] = items;
console.log(entries.length);
`;

test("colliding discriminated-union record array does not emit arrayRetype", async () => {
  expect(await lowerArrayRetypes(COLLIDING_ARMS_PROGRAM)).toEqual([]);
});

test("unambiguous union arm array still emits arrayRetype", async () => {
  expect((await lowerArrayRetypes(UNAMBIGUOUS_ARM_PROGRAM)).length).toBeGreaterThan(0);
});

test.skipIf(process.platform === "win32")(
  "colliding discriminated-union record array executes without tripping narrow guards",
  async () => {
    const result = await runNative(COLLIDING_ARMS_PROGRAM);
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("if(return:10)|if(return:20)\nreturn:42\n");
  },
);
