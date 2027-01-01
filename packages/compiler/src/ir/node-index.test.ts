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
import {
  eachNodeOfKinds,
  hasMatchingNode,
  IrNodeIndex,
  lacksNode,
  nodeIndexFor,
  type IrNodeKind,
} from "./node-index.js";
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

test("IrNodeIndex incremental reuse preserves CSR order, lacksNode/hasMatchingNode, forEachTypedNode, types, and expressionPositions", () => {
  const fn1 = largeFunction("f1", 12);
  const fn2 = largeFunction("f2", 15);
  const fn3 = largeFunction("f3", 10);
  const mod1: IrModule = {
    irVersion: 17,
    sourceFile: "node-index.test.ts",
    functions: [fn1, fn2, fn3],
    entry: "f1",
  };
  const idx1 = new IrNodeIndex(mod1);

  // Rewrite fn2 only; fn1 and fn3 keep object identity and reuse idx1's segment.
  const fn2Rewritten = largeFunction("f2", 20);
  const mod2: IrModule = {
    ...mod1,
    functions: [fn1, fn2Rewritten, fn3],
  };
  const idx2 = new IrNodeIndex(mod2, idx1);
  const fresh2 = new IrNodeIndex(mod2);

  // Verify CSR visit matches walk order on both reused and rewritten functions.
  const scan2 = idx2.scan(["call", "fieldSet", "return"]);
  for (const fn of mod2.functions) {
    const expected = collectByWalk(fn, new Set(["call", "fieldSet", "return"]));
    const actual: (IrExpr | IrStmt)[] = [];
    eachNodeOfKinds(fn, scan2, (node) => {
      actual.push(node);
    });
    expect(actual).toEqual(expected);
  }

  // Verify lacksNode / hasMatchingNode without wrapper closures.
  const callScan = idx2.scan(["call"]);
  expect(
    hasMatchingNode(fn2Rewritten, callScan, (n) => n.kind === "call" && n.callee === "fn19"),
  ).toBe(true);
  expect(lacksNode(fn2Rewritten, callScan, (n) => n.kind === "call" && n.callee === "fn19")).toBe(
    false,
  );
  expect(lacksNode(fn1, callScan, (n) => n.kind === "call" && n.callee === "fn19")).toBe(true);

  // Verify forEachTypedNode produces identical statement/expression walk order.
  for (const fn of mod2.functions) {
    const expectedStmts: IrStmt[] = [];
    const expectedExprs: IrExpr[] = [];
    everyStmtList(fn.body, {
      stmt: (s) => {
        expectedStmts.push(s);
        return true;
      },
      expr: (e) => {
        expectedExprs.push(e);
        return true;
      },
    });
    const actualStmts: IrStmt[] = [];
    const actualExprs: IrExpr[] = [];
    const recorded = idx2.forEachTypedNode(
      fn,
      (s, ord) => {
        expect(ord).toBe(actualStmts.length);
        actualStmts.push(s);
      },
      (e, ord) => {
        expect(ord).toBe(actualExprs.length);
        actualExprs.push(e);
      },
    );
    expect(recorded).toBe(true);
    expect(actualStmts).toEqual(expectedStmts);
    expect(actualExprs).toEqual(expectedExprs);
  }

  // Verify expressionPositions / expressionsAt agree between incremental idx2 and fresh2.
  const picked = new Set<IrExpr>();
  idx2.forEachTypedNode(
    fn1,
    () => {},
    (e, ord) => {
      if (ord % 7 === 0) picked.add(e);
    },
  );
  idx2.forEachTypedNode(
    fn2Rewritten,
    () => {},
    (e, ord) => {
      if (ord % 11 === 0) picked.add(e);
    },
  );
  idx2.forEachTypedNode(
    fn3,
    () => {},
    (e, ord) => {
      if (ord % 9 === 0) picked.add(e);
    },
  );
  const posInc = idx2.expressionPositions(picked);
  const posFresh = fresh2.expressionPositions(picked);
  expect(posInc).not.toBeNull();
  expect(posInc).toEqual(posFresh);
  expect(idx2.expressionsAt(posInc!)).toEqual(fresh2.expressionsAt(posFresh!));

  // Verify primitive types are still represented in `.types` with fast-skip.
  const typeKinds = new Set(idx2.types.map((t) => t.kind));
  expect(typeKinds.has("f64")).toBe(true);
  expect(typeKinds.has("string")).toBe(true);
  expect(typeKinds.has("bool")).toBe(true);
  expect(typeKinds.has("void")).toBe(true);

  // Verify cloneForWorker shares read-only tables and matches queries.
  const cloned = idx2.cloneForWorker();
  const clonedScan = cloned.scan(["call", "return"]);
  const clonedCalls: (IrExpr | IrStmt)[] = [];
  eachNodeOfKinds(fn2Rewritten, clonedScan, (n) => {
    clonedCalls.push(n);
  });
  expect(clonedCalls).toEqual(collectByWalk(fn2Rewritten, new Set(["call", "return"])));
});

test("IrNodeIndex.updateFor patches exclusively-owned index in place for changed and appended slots without mutating shared indexes", () => {
  const fn1 = largeFunction("f1", 5);
  const fn2 = largeFunction("f2", 6);
  const fn3 = largeFunction("f3", 4);
  const mod1: IrModule = {
    irVersion: 17,
    sourceFile: "node-index.test.ts",
    functions: [fn1, fn2, fn3],
    entry: "f1",
  };
  // Shared index via nodeIndexFor must NOT be mutated in place.
  const sharedIdx = nodeIndexFor(mod1);
  const fn2Edited = largeFunction("f2", 9);
  const mod2: IrModule = { ...mod1, functions: [fn1, fn2Edited, fn3] };
  const ownedIdx = sharedIdx.updateFor(mod2);
  expect(ownedIdx).not.toBe(sharedIdx);
  expect(sharedIdx.nodeCount(fn2)).toBe(new IrNodeIndex(mod1).nodeCount(fn2));
  expect(sharedIdx.nodeCount(fn2Edited)).toBeUndefined();

  // Subsequent updateFor on exclusively-owned index patches in place (same object identity).
  const fn3Edited = largeFunction("f3", 7);
  const fn4Appended = largeFunction("f4", 3);
  const mod3: IrModule = { ...mod2, functions: [fn1, fn2Edited, fn3Edited, fn4Appended] };
  const patched = ownedIdx.updateFor(mod3);
  expect(patched).toBe(ownedIdx);

  const fresh3 = new IrNodeIndex(mod3);
  const scanPatched = patched.scan(["call", "fieldSet", "return"]);
  const scanFresh = fresh3.scan(["call", "fieldSet", "return"]);
  for (const fn of mod3.functions) {
    expect(patched.nodeCount(fn)).toBe(fresh3.nodeCount(fn));
    const a: (IrExpr | IrStmt)[] = [];
    const b: (IrExpr | IrStmt)[] = [];
    eachNodeOfKinds(fn, scanPatched, (n) => {
      a.push(n);
    });
    eachNodeOfKinds(fn, scanFresh, (n) => {
      b.push(n);
    });
    expect(a).toEqual(b);
  }
  expect(patched.nodeCount(fn3)).toBeUndefined();
});

test("IrNodeIndex.cloneUnshared and updateFor support shrinking/deletion in place without mutating shared index", () => {
  const fn1 = largeFunction("f1", 4);
  const fn2 = largeFunction("f2", 5);
  const fn3 = largeFunction("f3", 6);
  const fn4 = largeFunction("f4", 3);
  const mod1: IrModule = {
    irVersion: 17,
    sourceFile: "node-index.test.ts",
    functions: [fn1, fn2, fn3, fn4],
    entry: "f1",
  };
  const shared = nodeIndexFor(mod1);
  const owned = shared.cloneUnshared();
  expect(owned).not.toBe(shared);

  // Drop fn2 (middle) and rewrite fn3 in one step -> shrinks from 4 to 3 in place.
  const fn3Edited = largeFunction("f3", 8);
  const mod2: IrModule = { ...mod1, functions: [fn1, fn3Edited, fn4] };
  const shrunk = owned.updateFor(mod2);
  expect(shrunk).toBe(owned);
  // Shared index stays completely untouched.
  expect(shared.nodeCount(fn2)).toBe(new IrNodeIndex(mod1).nodeCount(fn2));
  expect(shrunk.nodeCount(fn2)).toBeUndefined();
  expect(shrunk.nodeCount(fn3)).toBeUndefined();

  const fresh2 = new IrNodeIndex(mod2);
  const scanShrunk = shrunk.scan(["call", "fieldSet", "return"]);
  const scanFresh = fresh2.scan(["call", "fieldSet", "return"]);
  for (const fn of mod2.functions) {
    expect(shrunk.nodeCount(fn)).toBe(fresh2.nodeCount(fn));
    const a: (IrExpr | IrStmt)[] = [];
    const b: (IrExpr | IrStmt)[] = [];
    eachNodeOfKinds(fn, scanShrunk, (n) => {
      a.push(n);
    });
    eachNodeOfKinds(fn, scanFresh, (n) => {
      b.push(n);
    });
    expect(a).toEqual(b);
  }
  expect(shrunk.anyExpr(fn1, (e) => e.kind === "call")).toBe(true);
  expect(shrunk.anyExpr(fn1, (e) => e.kind === "regexLit")).toBe(false);
});
