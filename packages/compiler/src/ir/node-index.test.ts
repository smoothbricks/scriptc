import { expect, test } from "vitest";
import {
  BOOL,
  F64,
  STRING,
  VOID,
  type IrExpr,
  type IrFunction,
  type IrModule,
  type IrStmt,
} from "./ir.js";
import { eachNodeOfKinds, IrNodeIndex, type IrNodeKind } from "./node-index.js";
import { everyStmtList } from "./traverse.js";

const loc = { file: "node-index.test.ts", start: 0, end: 1 };
const num = (value: number): IrExpr => ({ kind: "numLit", value, type: F64, loc });
const str = (value: string): IrExpr => ({ kind: "strLit", value, type: STRING, loc });
const bool = (value: boolean): IrExpr => ({ kind: "boolLit", value, type: BOOL, loc });
const ref = (localId: string): IrExpr => ({ kind: "varRef", localId, type: F64, loc });

function largeFunction(name: string, reps: number): IrFunction {
  const body: IrStmt[] = [];
  for (let i = 0; i < reps; i++) {
    body.push({ kind: "varDecl", localId: `x${i}`, init: num(i), loc });
    body.push({
      kind: "assign",
      localId: `x${i}`,
      value: { kind: "bin", op: "+", left: ref(`x${i}`), right: num(1), type: F64, loc },
      loc,
    });
    body.push({
      kind: "exprStmt",
      expr: {
        kind: "call",
        callee: `fn${i}`,
        args: [str(`s${i}`), bool(i % 2 === 0)],
        type: VOID,
        loc,
      },
      loc,
    });
    body.push({
      kind: "fieldSet",
      obj: ref(`x${i}`),
      className: "C",
      field: "f",
      value: { kind: "fieldGet", obj: ref(`x${i}`), className: "C", field: "g", type: F64, loc },
      loc,
    });
    body.push({
      kind: "if",
      cond: bool(true),
      then: [
        { kind: "return", value: { kind: "unary", op: "-", operand: num(i), type: F64, loc }, loc },
      ],
      else_: [{ kind: "break", loc }],
      loc,
    });
  }
  return {
    name,
    params: [],
    returnType: F64,
    locals: [],
    body,
    loc,
  };
}

function collectByWalk(fn: IrFunction, kinds: ReadonlySet<string>): (IrExpr | IrStmt)[] {
  const out: (IrExpr | IrStmt)[] = [];
  everyStmtList(fn.body, {
    expr: (node) => {
      if (kinds.has(node.kind)) out.push(node);
      return true;
    },
    stmt: (node) => {
      if (kinds.has(node.kind)) out.push(node);
      return true;
    },
  });
  return out;
}

test("IrNodeIndex CSR matches preorder walk order for 1, 2, k<=8, and >8 active kinds", () => {
  const fn1 = largeFunction("f1", 20);
  const fn2 = largeFunction("f2", 2);
  const fn3 = largeFunction("f3", 30);
  const mod: IrModule = {
    irVersion: 17,
    sourceFile: "node-index.test.ts",
    functions: [fn1, fn2, fn3],
    entry: "f1",
  };
  const index = new IrNodeIndex(mod);

  const kindSets: readonly (readonly IrNodeKind[])[] = [
    ["call"], // nCodes === 1
    ["call", "jsonStringify"], // nCodes === 2, activeCount === 1
    ["fieldSet", "fieldGet"], // activeCount === 2
    ["varDecl", "assign", "call", "return"], // activeCount === 4 (k-way merge)
    ["varDecl", "assign", "call", "fieldSet", "fieldGet", "if", "return", "unary"], // activeCount === 8
    ["varDecl", "assign", "call", "fieldSet", "fieldGet", "if", "return", "unary", "bin", "numLit"], // activeCount === 10 (linear fallback)
    ["jsonStringify", "regexLit"], // activeCount === 0
  ];

  for (const kinds of kindSets) {
    const scan = index.scan(kinds);
    const kindSet = new Set<string>(kinds);
    for (const fn of mod.functions) {
      const expected = collectByWalk(fn, kindSet);
      const actual: (IrExpr | IrStmt)[] = [];
      eachNodeOfKinds(fn, scan, (node) => {
        actual.push(node);
      });
      expect(actual).toHaveLength(expected.length);
      for (let i = 0; i < expected.length; i++) expect(actual[i]).toBe(expected[i]);
    }
  }
});

test("IrNodeIndex CSR stops immediately on false and supports re-entrant visit", () => {
  const fn = largeFunction("big", 25);
  const mod: IrModule = {
    irVersion: 17,
    sourceFile: "node-index.test.ts",
    functions: [fn],
    entry: "big",
  };
  const index = new IrNodeIndex(mod);

  // Test early stop for 1, 2, and 4 active kinds.
  for (const kinds of [
    ["call"],
    ["fieldSet", "fieldGet"],
    ["varDecl", "assign", "call", "return"],
  ] as const) {
    const scan = index.scan(kinds);
    const expected = collectByWalk(fn, new Set<string>(kinds));
    const seen: (IrExpr | IrStmt)[] = [];
    eachNodeOfKinds(fn, scan, (node) => {
      seen.push(node);
      return seen.length < 5;
    });
    expect(seen).toEqual(expected.slice(0, 5));
  }

  // Test re-entrant k-way merge visit.
  const outerScan = index.scan(["varDecl", "assign", "call", "return"]);
  const innerScan = index.scan(["fieldSet", "fieldGet", "if", "unary"]);
  const outerExpected = collectByWalk(fn, new Set(["varDecl", "assign", "call", "return"]));
  const innerExpected = collectByWalk(fn, new Set(["fieldSet", "fieldGet", "if", "unary"]));
  const outerSeen: (IrExpr | IrStmt)[] = [];
  let innerChecked = false;
  eachNodeOfKinds(fn, outerScan, (node) => {
    outerSeen.push(node);
    if (!innerChecked && outerSeen.length === 3) {
      innerChecked = true;
      const innerSeen: (IrExpr | IrStmt)[] = [];
      eachNodeOfKinds(fn, innerScan, (inner) => {
        innerSeen.push(inner);
      });
      expect(innerSeen).toEqual(innerExpected);
    }
  });
  expect(outerSeen).toEqual(outerExpected);
});
