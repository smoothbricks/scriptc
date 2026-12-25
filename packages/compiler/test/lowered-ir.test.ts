import { expect, test } from "vitest";
import { fibModule } from "./fixtures/fib-ir.js";
import { emitLlvmModuleParts } from "../src/backend/llvm/emitter.js";
import type { IrModule } from "../src/ir/ir.js";
import { transformModule } from "../src/ir/rewrite.js";
import { IR_VERSION } from "../src/ir/serialize.js";
import { emitFromIr, readLoweredIr } from "../src/phases/emit.js";
import {
  contractsDigest,
  decodeLoweredIr,
  encodeLoweredIr,
  isLoweredIr,
  type LoweredIr,
  type LoweringIdentity,
} from "../src/phases/lowered-ir.js";

const identity: LoweringIdentity = { entry: "fib.ts", targetPlatform: "linux", facts: null };
const sources = new Map([["fib.ts", "function fib(n: number): number { return n; }\n"]]);

function lowered(module: IrModule = fibModule): LoweredIr {
  return {
    module,
    sourceTexts: sources,
    lowering: identity,
    verifiedContracts: contractsDigest(module.contracts),
  };
}

function codes(bytes: Uint8Array, expected: LoweringIdentity = identity): string[] {
  const read = readLoweredIr(bytes, expected);
  return read.ok ? [] : read.diagnostics.map((diagnostic) => diagnostic.code);
}

test("a lowered IR reads back as it was written", () => {
  const bytes = encodeLoweredIr(lowered());
  expect(isLoweredIr(bytes)).toBe(true);
  const decoded = decodeLoweredIr(bytes);
  if (!decoded.ok) throw new Error(decoded.diagnostics[0]!.message);
  expect(decoded.lowered).toEqual(lowered());
  expect(JSON.stringify(decoded.lowered.module)).toBe(JSON.stringify(fibModule));
  expect(encodeLoweredIr(decoded.lowered).equals(bytes)).toBe(true);
});

test("an object whose keys the binary encoding would reorder keeps its order", () => {
  const fn = fibModule.functions[0]!;
  // `locals` before `params`: the reverse of the declared order.
  const { params, locals, ...rest } = fn;
  const reordered: IrModule = {
    ...fibModule,
    functions: [{ locals, params, ...rest }, ...fibModule.functions.slice(1)],
  };
  const decoded = decodeLoweredIr(encodeLoweredIr(lowered(reordered)));
  if (!decoded.ok) throw new Error(decoded.diagnostics[0]!.message);
  expect(Object.keys(decoded.lowered.module.functions[0]!)).toEqual(
    Object.keys(reordered.functions[0]!),
  );
});

test("emission from the bytes is emission from the module", () => {
  const emitted = emitFromIr(encodeLoweredIr(lowered()), identity, {});
  if (!emitted.ok) throw new Error(emitted.diagnostics[0]!.message);
  expect(emitted.llvm.join("")).toBe(
    emitLlvmModuleParts(fibModule, { positionSources: sources }).join(""),
  );
});

test("every truncation is refused as malformed", () => {
  const bytes = encodeLoweredIr(lowered());
  // Every length through the frame's header, then a sample of the rest.
  for (let length = 0; length < bytes.length; length += length < 96 ? 1 : 37)
    expect(codes(bytes.subarray(0, length))).toEqual(["SC3010"]);
  expect(codes(bytes.subarray(0, bytes.length - 1))).toEqual(["SC3010"]);
  expect(codes(Buffer.concat([bytes, Buffer.from([0])]))).toEqual(["SC3010"]);
  expect(codes(Buffer.from("SCIR"))).toEqual(["SC3010"]);
});

test("another format, IR version or codec layout is refused as unsupported", () => {
  const bytes = encodeLoweredIr(lowered());
  // The magic, then the format byte, the IR version, and the layout digest.
  for (const [offset, value] of [
    [4, 2],
    [5, IR_VERSION - 1],
    [5, IR_VERSION + 1],
    [8, bytes[8]! ^ 1],
  ] as const) {
    const other = Buffer.from(bytes);
    other[offset] = value;
    expect(codes(other)).toEqual(["SC3011"]);
  }
});

test("a module that names another IR version than its frame is malformed", () => {
  const stale: IrModule = { ...fibModule };
  Object.assign(stale, { irVersion: IR_VERSION - 1 });
  expect(codes(encodeLoweredIr(lowered(stale)))).toEqual(["SC3010"]);
});

test("a lowered IR is refused by a build it was not lowered for", () => {
  const bytes = encodeLoweredIr(lowered());
  expect(codes(bytes, { ...identity, targetPlatform: "darwin" })).toEqual(["SC3002"]);
  expect(codes(bytes, { ...identity, facts: "0123" })).toEqual(["SC3002"]);
  expect(codes(bytes, { ...identity, keepExports: true })).toEqual(["SC3002"]);
  expect(codes(bytes, { entry: "fib.ts", facts: null })).toEqual(["SC3002"]);
});

test("contracts other than the verified ones are refused", () => {
  const widened: IrModule = { ...fibModule, contracts: { checkFree: ["fib"] } };
  expect(codes(encodeLoweredIr({ ...lowered(), module: widened }))).toEqual(["SC3012"]);
  expect(codes(encodeLoweredIr(lowered(widened)))).toEqual([]);
});

test("a module the IR validator refuses is not emitted", () => {
  const unbound = transformModule(fibModule, {
    expr: (node) => (node.kind === "varRef" ? { ...node, localId: "no-such-local" } : node),
    stmt: (node) => node,
  });
  expect(unbound).not.toBe(fibModule);
  const bytes = encodeLoweredIr(lowered(unbound));
  const read = readLoweredIr(bytes, identity);
  if (read.ok) throw new Error("the module was accepted");
  expect(read.diagnostics.length).toBeGreaterThan(0);
  for (const diagnostic of read.diagnostics) expect(diagnostic.code).toBe("SC3012");
  expect(emitFromIr(bytes, identity, {})).toEqual(read);
});
