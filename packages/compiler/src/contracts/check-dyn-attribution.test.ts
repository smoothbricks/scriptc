import { expect, test } from "vitest";
import { contractLocKey, type ContractAnnotations } from "../frontend/contract-types.js";
import type { IrFunction, IrModule, SrcLoc } from "../ir/ir.js";
import { checkContracts } from "./check.js";

const F64 = { kind: "f64" } as const;
const DYN = { kind: "dyn" } as const;
const VOID = { kind: "void" } as const;
const UNDEF = { kind: "undefinedT" } as const;

const UNRELATED_FILE = "inference.ts";
const UNRELATED_TEXT = "export const x = platforms.values().next().value;\n";
const UNRELATED_LOC: SrcLoc = {
  file: UNRELATED_FILE,
  start: UNRELATED_TEXT.indexOf("platforms"),
  end: UNRELATED_TEXT.indexOf(";"),
};

const TARGET_FILE = "target.ts";
const TARGET_TEXT =
  "export function work(bLen: Int32): void {}\nexport function reset(initialLsn = 0): NoThrow<void> { dynFn(); }\n";
const BLEN_LOC: SrcLoc = {
  file: TARGET_FILE,
  start: TARGET_TEXT.indexOf("bLen"),
  end: TARGET_TEXT.indexOf("bLen") + 4,
};
const WORK_LOC: SrcLoc = {
  file: TARGET_FILE,
  start: TARGET_TEXT.indexOf("export function work"),
  end: TARGET_TEXT.indexOf("{}"),
};
const RESET_LOC: SrcLoc = {
  file: TARGET_FILE,
  start: TARGET_TEXT.indexOf("export function reset"),
  end: TARGET_TEXT.indexOf("dynFn"),
};
const INIT_LSN_LOC: SrcLoc = {
  file: TARGET_FILE,
  start: TARGET_TEXT.indexOf("initialLsn"),
  end: TARGET_TEXT.indexOf("initialLsn") + "initialLsn".length,
};

test("SC7002 and SC7001 from %dyn.* dispatch helpers do not blame the helper's unrelated first-site loc", () => {
  const workFn: IrFunction = {
    name: "work",
    params: [{ localId: "p.0", name: "bLen", type: F64 }],
    returnType: VOID,
    locals: [
      {
        id: "p.0",
        name: "bLen",
        type: F64,
        mutable: false,
        source: { loc: BLEN_LOC, scope: WORK_LOC },
      },
    ],
    body: [],
    loc: WORK_LOC,
  };
  const resetFn: IrFunction = {
    name: "reset",
    params: [{ localId: "p.0", name: "initialLsn", type: { kind: "union", unionId: "u0" } }],
    returnType: VOID,
    locals: [
      {
        id: "p.0",
        name: "initialLsn",
        type: { kind: "union", unionId: "u0" },
        mutable: false,
        source: { loc: INIT_LSN_LOC, scope: RESET_LOC },
      },
    ],
    body: [
      {
        kind: "exprStmt",
        expr: {
          kind: "dynCall",
          callee: { kind: "varRef", localId: "p.0", type: DYN, loc: RESET_LOC },
          calleeName: "dynFn",
          args: [],
          type: DYN,
          loc: RESET_LOC,
        },
        loc: RESET_LOC,
      },
    ],
    loc: RESET_LOC,
  };
  const dynHelper: IrFunction = {
    name: "%dyn.class.call.abc123",
    params: [{ localId: "p.1", name: "arg", type: DYN }],
    returnType: VOID,
    locals: [{ id: "p.1", name: "arg", type: DYN, mutable: false }],
    body: [
      {
        kind: "exprStmt",
        expr: {
          kind: "call",
          callee: "work",
          args: [
            {
              kind: "dynCheck",
              value: { kind: "varRef", localId: "p.1", type: DYN, loc: UNRELATED_LOC },
              type: F64,
              loc: UNRELATED_LOC,
            },
          ],
          type: VOID,
          loc: UNRELATED_LOC,
        },
        loc: UNRELATED_LOC,
      },
      {
        kind: "exprStmt",
        expr: {
          kind: "call",
          callee: "reset",
          args: [
            {
              kind: "unionWrap",
              unionId: "u0",
              tag: 1,
              value: { kind: "unitLit", unit: "undefined", type: UNDEF, loc: UNRELATED_LOC },
              type: { kind: "union", unionId: "u0" },
              loc: UNRELATED_LOC,
            },
          ],
          type: VOID,
          loc: UNRELATED_LOC,
        },
        loc: UNRELATED_LOC,
      },
    ],
    loc: UNRELATED_LOC,
  };

  const mod: IrModule = {
    irVersion: 17,
    sourceFile: TARGET_FILE,
    entry: "work",
    functions: [workFn, resetFn, dynHelper],
    unions: [{ id: "u0", arms: [F64, UNDEF] }],
  };
  const annotations: ContractAnnotations = {
    functions: new Map([
      [contractLocKey(RESET_LOC), [{ marker: "NoThrow", name: "reset", loc: RESET_LOC }]],
    ]),
    bindings: new Map([
      [contractLocKey(BLEN_LOC), { marker: "Int32", name: "bLen", loc: BLEN_LOC }],
    ]),
    fields: new Map(),
    recordFields: [],
    interfaceMethods: [],
    acyclic: [],
    classes: new Map(),
    inlineArrays: new Map(),
    singleOwner: new Map(),
    diagnostics: [],
    count: 2,
  };
  const sources = new Map([
    [UNRELATED_FILE, UNRELATED_TEXT],
    [TARGET_FILE, TARGET_TEXT],
  ]);

  const result = checkContracts(mod, annotations, sources);
  const sc7002 = result.diagnostics.filter((d) => d.code === "SC7002");
  const sc7001 = result.diagnostics.filter((d) => d.code === "SC7001");

  expect(sc7002).toHaveLength(1);
  expect(sc7002[0]!.loc?.file).toBe(TARGET_FILE);
  expect(sc7002[0]!.message).toContain("dynamic dispatch (via 'dyn.class.call.abc123')");
  expect(sc7002[0]!.message).toContain("'bLen' (Int32)");
  expect(sc7002[0]!.message).not.toContain("platforms.values().next().value");

  expect(sc7001).toHaveLength(1);
  expect(sc7001[0]!.message).not.toContain(UNRELATED_FILE);
  expect(sc7001[0]!.message).toContain("a dynamic dispatch call can omit or widen it");
});

test("%method.value:* for an unexposed class produces no SC7002, and for an exposed class attributes SC7002 to the param loc instead of the helper's first-site loc", () => {
  const clsName = "Box";
  const methodFn: IrFunction = {
    name: `%${clsName}.put`,
    params: [
      { localId: "this", name: "this", type: { kind: "object", className: clsName } },
      { localId: "p.0", name: "bLen", type: F64 },
    ],
    returnType: VOID,
    locals: [
      { id: "this", name: "this", type: { kind: "object", className: clsName }, mutable: false },
      {
        id: "p.0",
        name: "bLen",
        type: F64,
        mutable: false,
        source: { loc: BLEN_LOC, scope: WORK_LOC },
      },
    ],
    body: [],
    loc: WORK_LOC,
  };
  const methodValueHelper: IrFunction = {
    name: `%method.value:%${clsName}.put`,
    params: [
      { localId: "this", name: "this", type: DYN },
      { localId: "p.0", name: "a0", type: DYN },
    ],
    returnType: VOID,
    locals: [
      { id: "this", name: "this", type: DYN, mutable: false },
      { id: "p.0", name: "a0", type: DYN, mutable: false },
    ],
    body: [
      {
        kind: "exprStmt",
        expr: {
          kind: "call",
          callee: methodFn.name,
          args: [
            {
              kind: "dynCheck",
              value: { kind: "varRef", localId: "this", type: DYN, loc: UNRELATED_LOC },
              type: { kind: "object", className: clsName },
              loc: UNRELATED_LOC,
            },
            {
              kind: "dynCheck",
              value: { kind: "varRef", localId: "p.0", type: DYN, loc: UNRELATED_LOC },
              type: F64,
              loc: UNRELATED_LOC,
            },
          ],
          type: VOID,
          loc: UNRELATED_LOC,
        },
        loc: UNRELATED_LOC,
      },
    ],
    loc: UNRELATED_LOC,
  };
  const annotations: ContractAnnotations = {
    functions: new Map(),
    bindings: new Map([
      [contractLocKey(BLEN_LOC), { marker: "Int32", name: "bLen", loc: BLEN_LOC }],
    ]),
    fields: new Map(),
    recordFields: [],
    interfaceMethods: [],
    acyclic: [],
    classes: new Map(),
    inlineArrays: new Map(),
    singleOwner: new Map(),
    diagnostics: [],
    count: 1,
  };
  const sources = new Map([
    [UNRELATED_FILE, UNRELATED_TEXT],
    [TARGET_FILE, TARGET_TEXT],
  ]);

  // Unexposed class: `%method.value:%Box.put` is dead code and emits zero SC7002.
  const entryUnexposed: IrFunction = {
    name: "entry",
    params: [],
    returnType: VOID,
    locals: [],
    body: [],
    loc: WORK_LOC,
  };
  const unexposedMod: IrModule = {
    irVersion: 17,
    sourceFile: TARGET_FILE,
    entry: "entry",
    classes: [{ name: clsName, fields: [], loc: WORK_LOC }],
    functions: [entryUnexposed, methodFn, methodValueHelper],
  };
  expect(checkContracts(unexposedMod, annotations, sources).diagnostics).toHaveLength(0);

  // Exposed class: `%method.value:%Box.put` is reachable and attributes SC7002 to BLEN_LOC,
  // not to the unrelated first-site expression text.
  const entryExposed: IrFunction = {
    name: "entry",
    params: [{ localId: "b", name: "b", type: { kind: "object", className: clsName } }],
    returnType: VOID,
    locals: [{ id: "b", name: "b", type: { kind: "object", className: clsName }, mutable: false }],
    body: [
      {
        kind: "exprStmt",
        expr: {
          kind: "dynFrom",
          value: {
            kind: "varRef",
            localId: "b",
            type: { kind: "object", className: clsName },
            loc: WORK_LOC,
          },
          type: DYN,
          loc: WORK_LOC,
        },
        loc: WORK_LOC,
      },
    ],
    loc: WORK_LOC,
  };
  const exposedMod: IrModule = {
    irVersion: 17,
    sourceFile: TARGET_FILE,
    entry: "entry",
    classes: [{ name: clsName, fields: [], loc: WORK_LOC }],
    functions: [entryExposed, methodFn, methodValueHelper],
  };
  const res = checkContracts(exposedMod, annotations, sources);
  const sc7002 = res.diagnostics.filter((d) => d.code === "SC7002");
  expect(sc7002).toHaveLength(1);
  expect(sc7002[0]!.loc?.file).toBe(TARGET_FILE);
  expect(sc7002[0]!.message).toContain("dynamic dispatch (via 'method.value:%Box.put')");
  expect(sc7002[0]!.message).not.toContain("platforms.values().next().value");
});
