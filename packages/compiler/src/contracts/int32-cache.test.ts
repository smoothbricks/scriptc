import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { contractLocKey, type ContractAnnotations } from "../frontend/contract-types.js";
import type { IrFunction, IrModule, SrcLoc } from "../ir/ir.js";
import { checkContracts } from "./check.js";

const F64 = { kind: "f64" } as const;
const VOID = { kind: "void" } as const;

const FILE_A = "/virtual/callee.ts";
const FILE_B = "/virtual/caller.ts";
const SRC_A = "export function step(x: Int32): Int32 { return (x + 1) | 0; }\n";
const SRC_B = "export function useStep(a: Int32): Int32 { const b: Int32 = step(a); return b; }\n";

const STEP_FN_LOC: SrcLoc = { file: FILE_A, start: 0, end: 25 };
const STEP_X_LOC: SrcLoc = { file: FILE_A, start: 21, end: 22 };
const USE_FN_LOC: SrcLoc = { file: FILE_B, start: 0, end: 28 };
const USE_A_LOC: SrcLoc = { file: FILE_B, start: 24, end: 25 };
const USE_B_LOC: SrcLoc = { file: FILE_B, start: 49, end: 50 };
const MAIN_LOC: SrcLoc = { file: FILE_B, start: 0, end: 5 };

function emptyNotes(): ContractAnnotations {
  return {
    functions: new Map(),
    bindings: new Map(),
    fields: new Map(),
    recordFields: [],
    classes: new Map(),
    inlineArrays: new Map(),
    singleOwner: new Map(),
    acyclic: [],
    interfaceMethods: [],
    diagnostics: [],
    count: 1,
  };
}

function makeScenario(calleeReturnsInt32: boolean): {
  mod: IrModule;
  notes: ContractAnnotations;
  sources: Map<string, string>;
} {
  const stepFn: IrFunction = {
    name: "%a.step",
    params: [{ localId: "x", name: "x", type: F64 }],
    returnType: F64,
    locals: [
      { id: "x", name: "x", type: F64, mutable: false, source: { loc: STEP_X_LOC, scope: STEP_FN_LOC } },
    ],
    body: [
      {
        kind: "return",
        value: calleeReturnsInt32
          ? {
              kind: "bin",
              op: "|",
              left: {
                kind: "bin",
                op: "+",
                left: { kind: "varRef", localId: "x", type: F64, loc: STEP_X_LOC },
                right: { kind: "numLit", value: 1, type: F64, loc: STEP_X_LOC },
                type: F64,
                loc: STEP_X_LOC,
              },
              right: { kind: "numLit", value: 0, type: F64, loc: STEP_X_LOC },
              type: F64,
              loc: STEP_X_LOC,
            }
          : {
              kind: "bin",
              op: "+",
              left: { kind: "varRef", localId: "x", type: F64, loc: STEP_X_LOC },
              right: { kind: "numLit", value: 0.5, type: F64, loc: STEP_X_LOC },
              type: F64,
              loc: STEP_X_LOC,
            },
        loc: STEP_FN_LOC,
      },
    ],
    loc: STEP_FN_LOC,
  };

  // Identical AST in both scenarios — only callee's Int32 return contract changes!
  const useStepFn: IrFunction = {
    name: "%b.useStep",
    params: [{ localId: "a", name: "a", type: F64 }],
    returnType: F64,
    locals: [
      { id: "a", name: "a", type: F64, mutable: false, source: { loc: USE_A_LOC, scope: USE_FN_LOC } },
      { id: "b", name: "b", type: F64, mutable: false, source: { loc: USE_B_LOC, scope: USE_FN_LOC } },
    ],
    body: [
      {
        kind: "varDecl",
        localId: "b",
        init: {
          kind: "call",
          callee: "%a.step",
          args: [{ kind: "varRef", localId: "a", type: F64, loc: USE_A_LOC }],
          type: F64,
          loc: USE_B_LOC,
        },
        loc: USE_B_LOC,
      },
      {
        kind: "return",
        value: { kind: "varRef", localId: "b", type: F64, loc: USE_B_LOC },
        loc: USE_FN_LOC,
      },
    ],
    loc: USE_FN_LOC,
  };

  const mainFn: IrFunction = {
    name: "%main",
    params: [],
    returnType: VOID,
    locals: [],
    body: [
      {
        kind: "exprStmt",
        expr: {
          kind: "call",
          callee: "%b.useStep",
          args: [{ kind: "numLit", value: 1, type: F64, loc: MAIN_LOC }],
          type: F64,
          loc: MAIN_LOC,
        },
        loc: MAIN_LOC,
      },
    ],
    loc: MAIN_LOC,
  };

  const notes = emptyNotes();
  if (calleeReturnsInt32) {
    notes.functions.set(contractLocKey(STEP_FN_LOC), [
      { marker: "Int32", name: "step", loc: STEP_FN_LOC },
    ]);
  }
  notes.functions.set(contractLocKey(USE_FN_LOC), [
    { marker: "Int32", name: "useStep", loc: USE_FN_LOC },
  ]);
  notes.bindings.set(contractLocKey(STEP_X_LOC), { marker: "Int32", name: "x", loc: STEP_X_LOC });
  notes.bindings.set(contractLocKey(USE_A_LOC), { marker: "Int32", name: "a", loc: USE_A_LOC });
  notes.bindings.set(contractLocKey(USE_B_LOC), { marker: "Int32", name: "b", loc: USE_B_LOC });

  return {
    mod: {
      irVersion: 17,
      sourceFile: FILE_B,
      entry: "%main",
      functions: [stepFn, useStepFn, mainFn],
    },
    notes,
    sources: new Map([
      [FILE_A, SRC_A],
      [FILE_B, SRC_B],
    ]),
  };
}

test("contract-int32-v1.bin caches passing Int32 functions, verifies under SCRIPTC_EMIT_VERIFY=1, and invalidates when callee contract changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-contract-int32-cache-"));
  const cacheDir = join(dir, "cache");
  const prevVerify = process.env["SCRIPTC_EMIT_VERIFY"];
  try {
    process.env["SCRIPTC_EMIT_VERIFY"] = "1";

    // 1. Cold check: passes and persists contract-int32-v1.bin
    const s1 = makeScenario(true);
    const cold = checkContracts(s1.mod, s1.notes, s1.sources, { emitCacheDir: cacheDir });
    expect(cold.diagnostics).toEqual([]);
    expect(existsSync(join(cacheDir, "contract-int32-v1.bin"))).toBe(true);

    // 2. Warm check: hits contract-int32-v1.bin and passes SCRIPTC_EMIT_VERIFY=1
    const s2 = makeScenario(true);
    const warm = checkContracts(s2.mod, s2.notes, s2.sources, { emitCacheDir: cacheDir });
    expect(warm.diagnostics).toEqual([]);

    // 3. Callee stops returning Int32 while caller AST is unchanged:
    //    contextDigest must invalidate caller and report SC7002!
    const s3 = makeScenario(false);
    const invalidated = checkContracts(s3.mod, s3.notes, s3.sources, { emitCacheDir: cacheDir });
    expect(invalidated.diagnostics.some((d) => d.code === "SC7002")).toBe(true);
  } finally {
    if (prevVerify === undefined) delete process.env["SCRIPTC_EMIT_VERIFY"];
    else process.env["SCRIPTC_EMIT_VERIFY"] = prevVerify;
    rmSync(dir, { recursive: true, force: true });
  }
});
