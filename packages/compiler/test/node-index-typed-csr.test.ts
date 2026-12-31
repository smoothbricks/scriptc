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
} from "../src/ir/ir.js";
import {
  eachExprOfKinds,
  eachStmtOfKinds,
  eachTypedNodeOfKinds,
  hasMatchingExpr,
  invalidateNodeIndex,
  invalidateNodeSegment,
  irExprKindCode,
  irKindCode,
  IrNodeIndex,
  irStmtKindCode,
  lacksExprMatch,
  lacksStmtMatch,
  type IrNodeKind,
} from "../src/ir/node-index.js";
import { everyStmtList, EXPR_KIND_FIRST_BYTE, STMT_KIND_FIRST_BYTE } from "../src/ir/traverse.js";

const loc = { file: "node-index-typed-csr.test.ts", start: 0, end: 1 };
const num = (value: number): IrExpr => ({ kind: "numLit", value, type: F64, loc });
const str = (value: string): IrExpr => ({ kind: "strLit", value, type: STRING, loc });
const bool = (value: boolean): IrExpr => ({ kind: "boolLit", value, type: BOOL, loc });
const ref = (localId: string): IrExpr => ({ kind: "varRef", localId, type: F64, loc });

function makeFn(name: string, reps: number): IrFunction {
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
  return { name, params: [], returnType: F64, locals: [], body, loc };
}

test("static irKindCode assigns unique contiguous codes for every IrExpr and IrStmt kind", () => {
  const exprKinds = Object.keys(EXPR_KIND_FIRST_BYTE) as IrExpr["kind"][];
  const stmtKinds = Object.keys(STMT_KIND_FIRST_BYTE) as IrStmt["kind"][];
  const seen = new Set<number>();

  for (const kind of exprKinds) {
    const code = irExprKindCode(kind);
    expect(code).toBeGreaterThanOrEqual(0);
    expect(code).toBeLessThan(exprKinds.length);
    expect(irKindCode(kind)).toBe(code);
    expect(seen.has(code)).toBe(false);
    seen.add(code);
  }
  for (const kind of stmtKinds) {
    const code = irStmtKindCode(kind);
    expect(code).toBeGreaterThanOrEqual(exprKinds.length);
    expect(code).toBeLessThan(exprKinds.length + stmtKinds.length);
    expect(irKindCode(kind)).toBe(code);
    expect(seen.has(code)).toBe(false);
    seen.add(code);
  }
  expect(seen.size).toBe(exprKinds.length + stmtKinds.length);
  expect(irKindCode("notARealIrKind")).toBe(255);
});

test("typed CSR methods match walk order across 0, 1, 2, k<=8, and >8 active kinds and support early stop", () => {
  const fn1 = makeFn("f1", 20);
  const fn2 = makeFn("f2", 2);
  const mod: IrModule = {
    irVersion: 17,
    sourceFile: "node-index-typed-csr.test.ts",
    functions: [fn1, fn2],
    entry: "f1",
  };
  const index = new IrNodeIndex(mod);

  const exprKindSets: readonly (readonly IrNodeKind[])[] = [
    ["jsonStringify"], // 0 active
    ["call"], // 1 active
    ["call", "fieldGet"], // 2 active
    ["call", "fieldGet", "unary", "bin"], // 4 active
    ["call", "fieldGet", "unary", "bin", "varRef", "numLit", "strLit", "boolLit", "jsonStringify"], // 8 active
  ];
  for (const kinds of exprKindSets) {
    const scan = index.scan(kinds);
    const kindSet = new Set<string>(kinds);
    for (const fn of mod.functions) {
      const expected: IrExpr[] = [];
      everyStmtList(fn.body, {
        expr: (e) => {
          if (kindSet.has(e.kind)) expected.push(e);
          return true;
        },
        stmt: () => true,
      });
      const actual: IrExpr[] = [];
      expect(
        index.visitExprs(fn, scan, (e) => {
          actual.push(e);
        }),
      ).toBe(true);
      expect(actual).toEqual(expected);

      // Early stop after 3 items
      const partial: IrExpr[] = [];
      eachExprOfKinds(fn, scan, (e) => {
        partial.push(e);
        return partial.length < 3;
      });
      expect(partial).toEqual(expected.slice(0, 3));
    }
  }

  const stmtKindSets: readonly (readonly IrNodeKind[])[] = [
    ["throw"], // 0 active
    ["return"], // 1 active
    ["varDecl", "fieldSet"], // 2 active
    ["varDecl", "assign", "fieldSet", "if", "return", "break"], // 6 active
  ];
  for (const kinds of stmtKindSets) {
    const scan = index.scan(kinds);
    const kindSet = new Set<string>(kinds);
    for (const fn of mod.functions) {
      const expected: IrStmt[] = [];
      everyStmtList(fn.body, {
        expr: () => true,
        stmt: (s) => {
          if (kindSet.has(s.kind)) expected.push(s);
          return true;
        },
      });
      const actual: IrStmt[] = [];
      expect(
        index.visitStmts(fn, scan, (s) => {
          actual.push(s);
        }),
      ).toBe(true);
      expect(actual).toEqual(expected);

      const partial: IrStmt[] = [];
      eachStmtOfKinds(fn, scan, (s) => {
        partial.push(s);
        return partial.length < 3;
      });
      expect(partial).toEqual(expected.slice(0, 3));
    }
  }

  // Mixed visitTyped preserves exact interleaved walk order of exprs and stmts.
  const mixedKinds: readonly IrNodeKind[] = [
    "varDecl",
    "assign",
    "call",
    "fieldSet",
    "fieldGet",
    "return",
  ];
  const mixedScan = index.scan(mixedKinds);
  const mixedSet = new Set<string>(mixedKinds);
  for (const fn of mod.functions) {
    const expected: string[] = [];
    everyStmtList(fn.body, {
      expr: (e) => {
        if (mixedSet.has(e.kind)) expected.push(`e:${e.kind}`);
        return true;
      },
      stmt: (s) => {
        if (mixedSet.has(s.kind)) expected.push(`s:${s.kind}`);
        return true;
      },
    });
    const actual: string[] = [];
    eachTypedNodeOfKinds(
      fn,
      mixedScan,
      (e) => {
        actual.push(`e:${e.kind}`);
      },
      (s) => {
        actual.push(`s:${s.kind}`);
      },
    );
    expect(actual).toEqual(expected);
  }

  // Predicate queries + unrecorded function behavior.
  const callScan = index.scan(["call"]);
  const declScan = index.scan(["varDecl"]);
  expect(hasMatchingExpr(fn1, callScan, (e) => e.kind === "call" && e.callee === "fn19")).toBe(
    true,
  );
  expect(lacksExprMatch(fn1, callScan, (e) => e.kind === "call" && e.callee === "fn19")).toBe(
    false,
  );
  expect(lacksExprMatch(fn2, callScan, (e) => e.kind === "call" && e.callee === "fn19")).toBe(true);
  expect(lacksStmtMatch(fn1, declScan, (s) => s.kind === "varDecl" && s.localId === "x19")).toBe(
    false,
  );
  expect(lacksStmtMatch(fn2, declScan, (s) => s.kind === "varDecl" && s.localId === "x19")).toBe(
    true,
  );
  const unrecorded: IrFunction = { ...fn2 };
  expect(index.visitExprs(unrecorded, callScan, () => {})).toBe(false);
  expect(index.visitStmts(unrecorded, declScan, () => {})).toBe(false);
  expect(hasMatchingExpr(unrecorded, callScan, () => true)).toBe(false);
  expect(lacksExprMatch(unrecorded, callScan, () => false)).toBe(false);
  expect(lacksStmtMatch(unrecorded, declScan, () => false)).toBe(false);
});

test("WeakMap per-function segment cache reuses immutable functions across cold builds and detects in-place body mutations", () => {
  const fn1 = makeFn("f1", 10);
  const fn2 = makeFn("f2", 8);
  const mod: IrModule = {
    irVersion: 17,
    sourceFile: "node-index-typed-csr.test.ts",
    functions: [fn1, fn2],
    entry: "f1",
  };
  const cold1 = new IrNodeIndex(mod);
  // Cold construction without `previous` reuses cached segments for fn1 & fn2.
  const cold2 = new IrNodeIndex({ ...mod, functions: [fn1, fn2] });
  expect(cold2.nodeCount(fn1)).toBe(cold1.nodeCount(fn1));
  expect(cold2.nodeCount(fn2)).toBe(cold1.nodeCount(fn2));

  // Mutate fn2.body in place via push(): cold build must detect the change and re-walk fn2.
  const extraCall: IrStmt = {
    kind: "exprStmt",
    expr: { kind: "call", callee: "addedInPlace", args: [], type: VOID, loc },
    loc,
  };
  fn2.body.push(extraCall);
  const cold3 = new IrNodeIndex(mod);
  expect(cold3.nodeCount(fn2)).toBe(cold1.nodeCount(fn2)! + 2);
  expect(
    cold3.hasMatchingExpr(
      fn2,
      cold3.scan(["call"]),
      (e) => e.kind === "call" && e.callee === "addedInPlace",
    ),
  ).toBe(true);

  // Mutate fn1.body by replacing the array reference: cold build must re-walk fn1.
  fn1.body = [extraCall];
  const cold4 = new IrNodeIndex(mod);
  expect(cold4.nodeCount(fn1)).toBe(2);
  expect(
    cold4.hasMatchingExpr(
      fn1,
      cold4.scan(["call"]),
      (e) => e.kind === "call" && e.callee === "addedInPlace",
    ),
  ).toBe(true);

  // Explicit invalidation helpers work cleanly.
  invalidateNodeSegment(fn1);
  invalidateNodeIndex(mod);
  const cold5 = new IrNodeIndex(mod);
  expect(cold5.nodeCount(fn1)).toBe(2);
  expect(cold5.nodeCount(fn2)).toBe(cold3.nodeCount(fn2));
});
