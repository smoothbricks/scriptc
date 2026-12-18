import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { SourceLocations } from "../src/backend/source-locations.js";
import { compile } from "../src/index.js";
import type { ScrDiagnostic } from "../src/diagnostics/diagnostic.js";

const repoRoot = join(import.meta.dirname, "../../..");
async function compileDiagnostics(source: string): Promise<{
  readonly entry: string;
  readonly diagnostics: readonly ScrDiagnostic[];
  readonly positions: SourceLocations;
}> {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-int32-blame-"));
  try {
    await symlink(join(repoRoot, "node_modules"), join(dir, "node_modules"));
    const entry = join(dir, "main.ts");
    await writeFile(entry, source);
    const result = await compile(entry, {
      outDir: dir,
      outPath: join(dir, "main.ll"),
      outputKind: "llvm",
    });
    const positions = new SourceLocations(new Map([[entry, source]]));
    return { entry, diagnostics: result.diagnostics, positions };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const THREE_HOP_HEADER = `import type { Int32 } from "@scriptc/types";

class InnerInt32 {
  root: Int32 = 0;
  wordCount: Int32 = 1;
  slabCap: Int32 = 16;
  freeHead: Int32 = -1;
}

class RadixTable {
  arena: InnerInt32 = new InnerInt32();
}

class MiddleLayer {
  exactTable: RadixTable = new RadixTable();
}

interface OuterRecord {
  middle: MiddleLayer;
  label: string;
}

function mutateDynamicBag(bag: any, key: string, val: unknown): void {
  bag[key] = val;
}
`;

describe("SC7003 3-hop dynamic-exposure and dynamic-store provenance", () => {
  test("(a) conditional object spread pinpoints exposure site, 3-hop chain, store site, and deduplicates 4 Int32 fields", async () => {
    const source = `${THREE_HOP_HEADER}
function exposeViaConditionalSpread(outer: OuterRecord, includeExtra: boolean): unknown {
  return {
    ...(includeExtra ? { extra: 1 } : {}),
    outer,
  };
}

const item: OuterRecord = { middle: new MiddleLayer(), label: "root" };
const bag: Record<string, unknown> = { a: 1 };
mutateDynamicBag(bag, "k", "v");
console.log(exposeViaConditionalSpread(item, true));
`;
    const { diagnostics, positions } = await compileDiagnostics(source);
    const sc7003 = diagnostics.filter((d) => d.code === "SC7003");
    // All 4 Int32 fields on InnerInt32 share one root cause and collapse to 1 diagnostic.
    expect(sc7003).toHaveLength(1);
    const diag = sc7003[0]!;
    expect(diag.message).toContain("InnerInt32.root");
    expect(diag.message).toContain("+3 other Int32 fields on 'InnerInt32'");
    expect(diag.message).toContain("exposeViaConditionalSpread");
    expect(diag.message).toContain("mutateDynamicBag");
    expect(diag.hint).toContain("conditional spread");

    const expPos = positions.position(diag.loc);
    expect(expPos).not.toBeNull();
    // Line of `outer,` inside the conditional spread object literal in exposeViaConditionalSpread:
    const lines = source.split("\n");
    expect(lines[expPos!.line - 1]).toContain("outer");

    const roles = (diag.causes ?? []).map((c) => c.role);
    expect(roles).toContain("contract");
    expect(roles).toContain("dynamic-exposure");
    expect(roles).toContain("field-edge");
    expect(roles).toContain("dynamic-store");

    const edgeDetails = (diag.causes ?? [])
      .filter((c) => c.role === "field-edge")
      .map((c) => c.detail)
      .join(" | ");
    expect(edgeDetails).toContain("middle -> MiddleLayer");
    expect(edgeDetails).toContain("MiddleLayer.exactTable -> RadixTable");
    expect(edgeDetails).toContain("RadixTable.arena -> InnerInt32");

    const storeCause = diag.causes!.find((c) => c.role === "dynamic-store")!;
    const storePos = positions.position(storeCause.loc)!;
    expect(lines[storePos.line - 1]).toContain("bag[key] = val");
  });

  test("(b) object literal mixing closed record with dynamic/open-bag peer field pinpoints the mixed literal", async () => {
    const source = `${THREE_HOP_HEADER}
function runTargets(outer: OuterRecord, openConfig: unknown): number {
  const params = {
    outer,
    openConfig,
  };
  return params.outer.middle.exactTable.arena.wordCount;
}

const item: OuterRecord = { middle: new MiddleLayer(), label: "ws" };
const scratch: Record<string, unknown> = {};
mutateDynamicBag(scratch, "x", 1.5);
console.log(runTargets(item, scratch));
`;
    const { diagnostics, positions } = await compileDiagnostics(source);
    const sc7003 = diagnostics.filter((d) => d.code === "SC7003");
    expect(sc7003).toHaveLength(1);
    const diag = sc7003[0]!;
    expect(diag.message).toContain("recordLit:mixed-dyn-field");
    expect(diag.message).toContain("runTargets");
    expect(diag.hint).toContain("mixes it with dynamic/open-bag peer fields");

    const expPos = positions.position(diag.loc)!;
    const lines = source.split("\n");
    expect(lines[expPos.line - 1]).toContain("const params = {");
  });

  test("(c) Map<string, OuterRecord> crossing dynamic boundary pinpoints Map.value -> 3-hop chain", async () => {
    const source = `${THREE_HOP_HEADER}
function dumpRegistry(reg: Map<string, OuterRecord>): unknown {
  const boxed: unknown = reg;
  return boxed;
}

const reg = new Map<string, OuterRecord>();
reg.set("root", { middle: new MiddleLayer(), label: "m" });
const scratch: Record<string, unknown> = {};
mutateDynamicBag(scratch, "x", 1.5);
console.log(dumpRegistry(reg));
`;
    const { diagnostics, positions } = await compileDiagnostics(source);
    const sc7003 = diagnostics.filter((d) => d.code === "SC7003");
    expect(sc7003).toHaveLength(1);
    const diag = sc7003[0]!;
    expect(diag.message).toContain("Map<string,");
    expect(diag.message).toContain("Map.value:");
    expect(diag.hint).toContain("Map");

    const expCause = diag.causes!.find((c) => c.role === "dynamic-exposure")!;
    const expPos = positions.position(expCause.loc)!;
    const lines = source.split("\n");
    expect(lines[expPos.line - 1]).toContain("boxed");
  });
});