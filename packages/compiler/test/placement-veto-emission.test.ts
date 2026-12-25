// A caller's placement veto (FunctionFacts placement): an allocation the
// code generator would keep in the frame stays a heap constructor call, and
// the allocations the facts do not name are placed as before.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { ProvenFacts } from "../src/contracts/facts.js";
import { compile } from "../src/index.js";
import { literalFacts, spanOf } from "./literal-facts.js";

// Both records are only read through their bindings, so both fit the frame.
const SOURCE = `interface Point {
  x: number;
  y: number;
}
export function norm(a: number, b: number): number {
  const first: Point = { x: a, y: b };
  const second: Point = { x: b, y: a };
  return first.x * second.y + first.y * second.x;
}
`;

/** The LLVM text of `norm`'s body. */
async function normBody(facts?: (entry: string) => ProvenFacts): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-placement-"));
  try {
    const entry = join(dir, "main.ts");
    await writeFile(entry, SOURCE);
    const outPath = join(dir, "main.ll");
    const built = await compile(entry, {
      outDir: dir,
      outPath,
      outputKind: "llvm",
      keepExports: true,
      ...(facts === undefined ? {} : { facts: facts(entry) }),
    });
    if (!built.ok) throw new Error(built.diagnostics.map((d) => d.message).join("\n"));
    const ll = await readFile(outPath, "utf8");
    const start = ll.search(/^define [^\n]*norm[^\n]*\{ ; norm$/m);
    expect(start).toBeGreaterThanOrEqual(0);
    return ll.slice(start, ll.indexOf("\n}\n", start));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const factsWith =
  (heapPlacements: readonly string[] | undefined) =>
  (entry: string): ProvenFacts =>
    literalFacts([
      {
        path: entry,
        text: SOURCE,
        functions: [
          {
            name: "norm",
            span: spanOf(SOURCE, "export function norm"),
            ...(heapPlacements === undefined
              ? {}
              : { heapPlacements: heapPlacements.map((site) => spanOf(SOURCE, site)) }),
          },
        ],
      },
    ]);

/** How many record constructor calls a body makes. */
const constructions = (body: string): number => body.match(/call ptr @sc_rnew_/g)?.length ?? 0;

test("a vetoed allocation stays a heap constructor call", async () => {
  const unattested = await normBody();
  // Both records live in the frame: no constructor call at all.
  expect(constructions(unattested)).toBe(0);
  // Facts that place nothing leave the body as it was.
  expect(constructions(await normBody(factsWith(undefined)))).toBe(0);
  expect(constructions(await normBody(factsWith([])))).toBe(0);

  const first = await normBody(factsWith(["{ x: a, y: b }"]));
  expect(constructions(first)).toBe(1);
  const both = await normBody(factsWith(["{ x: a, y: b }", "{ x: b, y: a }"]));
  expect(constructions(both)).toBe(2);
});

test("a placement names an allocation by its exact span", async () => {
  // The span of the binding, not of the literal, names no allocation.
  const body = await normBody(factsWith(["const first: Point = { x: a, y: b };"]));
  expect(constructions(body)).toBe(0);
});
