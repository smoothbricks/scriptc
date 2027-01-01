/* The embed entry's two phases against its whole pipeline.
 *
 * `scriptcEmbedLowerBorrowed` is the lowering phase followed by the emission
 * phase. A host that calls the phases itself, and decodes and encodes the
 * lowered IR between them as a pass would, must get the LLVM text and the
 * metadata the one call answers, byte for byte. Every program below is
 * lowered first and emitted afterwards, so each emission runs after the
 * frontend has lowered other programs and without a program of its own. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, test } from "vitest";
import {
  compactResidentAstCache,
  scriptcEmbedCopyIrAt,
  scriptcEmbedEmitIr,
  scriptcEmbedIrTotalLen,
  scriptcEmbedLowerBorrowed,
  scriptcEmbedLowerIrBorrowed,
} from "../src/embed/borrowed-lower.js";
import { emitLoweredIr, emitLoweredIrTextParts } from "../src/phases/emit.js";
import { textOfPart } from "../src/text-parts.js";
import {
  EmbedTestHost,
  encodeEmbedModuleFacts,
  type EmbedTestOptions,
  type EmbedTestResult,
} from "./embed-host.js";
import type { IrExpr, IrStmt } from "../src/ir/ir.js";
import { transformModule } from "../src/ir/rewrite.js";
import { IR_VERSION } from "../src/ir/serialize.js";
import { decodeLoweredIr, encodeLoweredIr, type LoweredIr } from "../src/phases/lowered-ir.js";

const corpus = (name: string): string =>
  fileURLToPath(new URL(`../../../tests/corpus/${name}`, import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/embed-phases/proven-read.ts", import.meta.url));
const placed = fileURLToPath(new URL("./fixtures/embed-phases/placed-record.ts", import.meta.url));

/** Corpus programs across the features a pass is likely to rewrite. */
const PROGRAMS = [
  "001-hello.ts",
  "101-arithmetic.ts",
  // strings
  "200-strings.ts",
  "210-string-methods.ts",
  "212-string-aliasing-append.ts",
  "1408-string-indexing.ts",
  "1520-string-split-static.ts",
  // typed arrays and DataView
  "1400-typedarray-basics.ts",
  "1401-typedarray-slice-set.ts",
  "1406-dataview-mp4.ts",
  "1407-dataview-bounds.ts",
  "1409-typedarray-integer-loops.ts",
  // classes
  "1529-class-with-statics.ts",
  "1940-class-values-basics.ts",
  "1951-generic-classes-basics.ts",
  "2046-abstract-classes.ts",
  "1301-errors-subclass.ts",
  // closures, generators, async, records
  "10027-regex-capture-closure.ts",
  "2010-generators-basics.ts",
  "1020-async-basics.ts",
  "111-record-entries.ts",
  "1000-json-stringify-basics.ts",
  // lifetime regions and ProgramLifetime contracts
  "5010-lifetime-region-generations.ts",
  "5012-lifetime-region-shapes.ts",
  "4633-contract-program-lifetime.ts",
];

/** An executable's request and a kept-export object's. */
const CONFIGURATIONS: readonly (readonly [string, EmbedTestOptions])[] = [
  ["executable", {}],
  [
    "kept exports",
    { keepExports: true, exportInit: "unit_init", artifactOrigins: true, threadInstances: true },
  ],
];

interface Unit {
  readonly name: string;
  readonly host: EmbedTestHost;
  readonly request: Uint8Array;
  readonly factsIdentity: Uint8Array;
  /** What the whole pipeline answered. */
  readonly whole: EmbedTestResult;
  /** The lowered IR the lowering phase answered. */
  readonly ir: Buffer;
}

const units = new Map<string, Unit>();

/** A call's metadata without its timings, which differ from run to run. */
function stable(result: EmbedTestResult): EmbedTestResult {
  const meta = result.meta;
  if (meta === null || typeof meta !== "object") return result;
  return {
    meta: Object.fromEntries(Object.entries(meta).filter(([key]) => key !== "timings")),
    llvm: result.llvm,
  };
}

function lowerUnit(
  name: string,
  host: EmbedTestHost,
  options: EmbedTestOptions,
  factsIdentity: Uint8Array,
): void {
  const request = host.request(options);
  expect(
    scriptcEmbedLowerBorrowed(request, request.length, factsIdentity, factsIdentity.length),
  ).toBe(0);
  const whole = stable(host.result());
  expect(whole.meta).toMatchObject({ ok: true });
  expect(scriptcEmbedIrTotalLen()).toBe(0);
  expect(
    scriptcEmbedLowerIrBorrowed(request, request.length, factsIdentity, factsIdentity.length),
  ).toBe(0);
  const lowered = host.result();
  expect(lowered.meta).toMatchObject({ ok: true, ir: { version: IR_VERSION } });
  expect(lowered.llvm).toBe("");
  const ir = Buffer.alloc(scriptcEmbedIrTotalLen());
  expect(scriptcEmbedCopyIrAt(ir, 0, ir.length)).toBe(ir.length);
  units.set(name, { name, host, request, factsIdentity, whole, ir });
}

/** The emission phase's answer for `ir`, with the unit's request and facts. */
function emit(unit: Unit, ir: Uint8Array, request: Uint8Array = unit.request): EmbedTestResult {
  unit.host.install();
  expect(
    scriptcEmbedEmitIr(
      request,
      request.length,
      ir,
      ir.length,
      unit.factsIdentity,
      unit.factsIdentity.length,
    ),
  ).toBe(0);
  return stable(unit.host.result());
}

function decoded(unit: Unit): LoweredIr {
  const result = decodeLoweredIr(unit.ir);
  if (!result.ok) throw new Error(result.diagnostics.map((d) => d.message).join("\n"));
  return result.lowered;
}

function unitOf(name: string): Unit {
  const unit = units.get(name);
  if (unit === undefined) throw new Error(`no unit ${name}`);
  return unit;
}

/** The codes of a refused call, which must have emitted nothing. */
function refusalCodes(result: EmbedTestResult): string[] {
  expect(result.llvm).toBe("");
  expect(result.meta).toMatchObject({ ok: false, error: "" });
  const meta = result.meta;
  if (meta === null || typeof meta !== "object" || !("diagnostics" in meta)) return [];
  const diagnostics: unknown = meta.diagnostics;
  if (!Array.isArray(diagnostics)) return [];
  return diagnostics.map((diagnostic: unknown) =>
    diagnostic !== null && typeof diagnostic === "object" && "code" in diagnostic
      ? String(diagnostic.code)
      : "",
  );
}

beforeAll(() => {
  for (const program of PROGRAMS)
    for (const [label, options] of CONFIGURATIONS) {
      const host = new EmbedTestHost(corpus(program));
      try {
        lowerUnit(`${program} (${label})`, host, options, new Uint8Array(0));
      } finally {
        host.dispose();
      }
    }
  // A kept export with and without the facts that prove its element read
  // in bounds: emission binds the facts to the sources the lowered IR holds.
  const text = readFileSync(fixture, "utf8");
  const start = text.indexOf("function provenRead");
  const read = text.indexOf("bytes[index]");
  for (const proven of [false, true]) {
    const host = new EmbedTestHost(fixture);
    try {
      if (proven)
        host.facts.set(
          fixture,
          encodeEmbedModuleFacts([
            {
              name: "provenRead",
              span: {
                startByte: start,
                endByte: text.indexOf("\n}\n", start) + 2,
                line: 2,
                col: 1,
              },
              checkFree: true,
              accesses: [
                {
                  span: {
                    startByte: read,
                    endByte: read + "bytes[index]".length,
                    line: 3,
                    col: 10,
                  },
                  kind: "typedArrayGet",
                  receiver: "bytes",
                  width: 1,
                },
              ],
            },
          ]),
        );
      lowerUnit(
        `proven-read.ts (${proven ? "facts" : "no facts"})`,
        host,
        { keepExports: true, exportInit: "unit_init", artifactOrigins: true },
        proven ? Buffer.from("facts-v1", "utf8") : new Uint8Array(0),
      );
    } finally {
      host.dispose();
    }
  }
  // A kept export with and without a placement that keeps its record on
  // the heap, which the host encodes after the functions' facts.
  const placedText = readFileSync(placed, "utf8");
  const declared = placedText.indexOf("function placedRecord");
  const literal = placedText.indexOf("{ x: a, y: b }");
  for (const vetoed of [false, true]) {
    const host = new EmbedTestHost(placed);
    try {
      host.facts.set(
        placed,
        encodeEmbedModuleFacts([
          {
            name: "placedRecord",
            span: {
              startByte: declared,
              endByte: placedText.indexOf("\n}\n", declared) + 2,
              line: 8,
              col: 1,
            },
            ...(vetoed
              ? {
                  heapPlacements: [
                    {
                      startByte: literal,
                      endByte: literal + "{ x: a, y: b }".length,
                      line: 9,
                      col: 24,
                    },
                  ],
                }
              : {}),
          },
        ]),
      );
      lowerUnit(
        `placed-record.ts (${vetoed ? "heap" : "frame"})`,
        host,
        { keepExports: true, exportInit: "unit_init", artifactOrigins: true },
        Buffer.from(vetoed ? "placement-v1" : "placement-v0", "utf8"),
      );
    } finally {
      host.dispose();
    }
  }
});

for (const program of PROGRAMS)
  for (const [label] of CONFIGURATIONS)
    test(`${program} (${label}): the two phases answer what the whole pipeline answers`, () => {
      const unit = unitOf(`${program} (${label})`);
      expect(emit(unit, unit.ir)).toEqual(unit.whole);
      // What a pass does without changing anything: decode, then encode.
      const again = encodeLoweredIr(decoded(unit));
      expect(again.equals(unit.ir)).toBe(true);
      expect(emit(unit, again)).toEqual(unit.whole);
    });

test("the caller's facts reach emission through the lowered IR", () => {
  const plain = unitOf("proven-read.ts (no facts)");
  const proven = unitOf("proven-read.ts (facts)");
  expect(proven.whole.llvm).not.toBe(plain.whole.llvm);
  expect(emit(plain, encodeLoweredIr(decoded(plain)))).toEqual(plain.whole);
  expect(emit(proven, encodeLoweredIr(decoded(proven)))).toEqual(proven.whole);
  // A lowered IR is emitted with the facts it was lowered with.
  expect(refusalCodes(emit({ ...plain, ir: proven.ir }, proven.ir))).toEqual(["SC3002"]);
});

test("a placement in the caller's facts reaches emission through the lowered IR", () => {
  const frame = unitOf("placed-record.ts (frame)");
  const heap = unitOf("placed-record.ts (heap)");
  const constructions = (llvm: string): number => llvm.match(/call ptr @sc_rnew_/g)?.length ?? 0;
  expect(constructions(frame.whole.llvm)).toBe(0);
  expect(constructions(heap.whole.llvm)).toBe(1);
  expect(emit(frame, encodeLoweredIr(decoded(frame)))).toEqual(frame.whole);
  expect(emit(heap, encodeLoweredIr(decoded(heap)))).toEqual(heap.whole);
});

test("a rewritten module emits the rewritten program", () => {
  const unit = unitOf("200-strings.ts (executable)");
  const lowered = decoded(unit);
  let rewrites = 0;
  const module = transformModule(lowered.module, {
    expr: (node: IrExpr): IrExpr => {
      if (node.kind !== "strLit" || node.value !== "hello") return node;
      rewrites++;
      return { ...node, value: "HELLO" };
    },
    stmt: (node: IrStmt): IrStmt => node,
  });
  expect(rewrites).toBeGreaterThan(0);
  const result = emit(unit, encodeLoweredIr({ ...lowered, module }));
  expect(result.meta).toEqual(unit.whole.meta);
  expect(result.llvm).not.toBe(unit.whole.llvm);
  expect(result.llvm).toContain("HELLO");
  expect(unit.whole.llvm).not.toContain("HELLO");
});

test("truncated bytes are refused as malformed", () => {
  const unit = unitOf("101-arithmetic.ts (executable)");
  for (const length of [0, 3, 5, 40, unit.ir.length >> 1, unit.ir.length - 1])
    expect(refusalCodes(emit(unit, unit.ir.subarray(0, length)))).toEqual(["SC3010"]);
  expect(refusalCodes(emit(unit, Buffer.concat([unit.ir, Buffer.from([0])])))).toEqual(["SC3010"]);
  expect(refusalCodes(emit(unit, Buffer.from("not a lowered IR", "utf8")))).toEqual(["SC3010"]);
});

test("another IR version or codec layout is refused as unsupported", () => {
  const unit = unitOf("101-arithmetic.ts (executable)");
  // The IR version follows the magic and the format byte.
  expect(unit.ir[5]).toBe(IR_VERSION);
  for (const version of [IR_VERSION - 1, IR_VERSION + 1]) {
    const other = Buffer.from(unit.ir);
    other[5] = version;
    const result = emit(unit, other);
    expect(refusalCodes(result)).toEqual(["SC3011"]);
    expect(JSON.stringify(result.meta)).toContain(`IR version ${version}`);
  }
  // The layout digest is the first string: its bytes start after the
  // version, the string tag and the string's length.
  const layout = Buffer.from(unit.ir);
  layout[8] = layout[8]! ^ 1;
  const result = emit(unit, layout);
  expect(refusalCodes(result)).toEqual(["SC3011"]);
  expect(JSON.stringify(result.meta)).toContain("codec layout");
});

test("a module the IR validator refuses is not emitted", () => {
  const unit = unitOf("101-arithmetic.ts (executable)");
  const lowered = decoded(unit);
  let broken = 0;
  const module = transformModule(lowered.module, {
    expr: (node: IrExpr): IrExpr => {
      if (node.kind !== "varRef" || broken > 0) return node;
      broken++;
      return { ...node, localId: "%no-such-local" };
    },
    stmt: (node: IrStmt): IrStmt => node,
  });
  expect(broken).toBe(1);
  const result = emit(unit, encodeLoweredIr({ ...lowered, module }));
  expect(refusalCodes(result).every((code) => code === "SC3012")).toBe(true);
  expect(refusalCodes(result).length).toBeGreaterThan(0);
});

test("contracts a rewrite changed are refused", () => {
  const unit = unitOf("4633-contract-program-lifetime.ts (executable)");
  const lowered = decoded(unit);
  expect(lowered.module.contracts).toBeDefined();
  const module = {
    ...lowered.module,
    contracts: { ...lowered.module.contracts, checkFree: ["%main"] },
  };
  expect(refusalCodes(emit(unit, encodeLoweredIr({ ...lowered, module })))).toEqual(["SC3012"]);
});

test("a lowered IR is refused by a build with other lowering options", () => {
  const unit = unitOf("101-arithmetic.ts (executable)");
  const host = unit.host;
  const result = emit(unit, unit.ir, host.request({ keepExports: true }));
  expect(refusalCodes(result)).toEqual(["SC3002"]);
  expect(JSON.stringify(result.meta)).toContain("keepExports");
});

test("emitLoweredIrTextParts matches emitLoweredIr byte-for-byte and compactResidentAstCache is safe", () => {
  const unit = unitOf("101-arithmetic.ts (executable)");
  const lowered = decoded(unit);
  const strParts = emitLoweredIr(lowered, {});
  const textParts = emitLoweredIrTextParts(lowered, {});
  expect(textParts.map((part) => textOfPart(part)).join("")).toBe(strParts.join(""));
  compactResidentAstCache();
});
