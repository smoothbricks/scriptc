import type { IrExpr, IrModule, IrStmt, IrType, SrcLoc } from "./ir.js";

// Child lists are walked with these loops rather than with `every` or `map`
// and an arrow function: the arrow would be a new closure at every visited
// node, which the native compiler allocates and releases per node.

function everyExprOf(children: readonly IrExpr[], visit: (child: IrExpr) => boolean): boolean {
  const length = children.length;
  for (let i = 0; i < length; i++) if (!visit(children[i]!)) return false;
  return true;
}

function everyStmtOf(children: readonly IrStmt[], visit: (child: IrStmt) => boolean): boolean {
  const length = children.length;
  for (let i = 0; i < length; i++) if (!visit(children[i]!)) return false;
  return true;
}

function everyValue(
  children: readonly { value: IrExpr }[],
  expr: (expr: IrExpr) => boolean,
): boolean {
  const length = children.length;
  for (let i = 0; i < length; i++) if (!expr(children[i]!.value)) return false;
  return true;
}

function everyEntry(
  children: readonly { key: IrExpr; value: IrExpr }[],
  expr: (expr: IrExpr) => boolean,
): boolean {
  const length = children.length;
  for (let i = 0; i < length; i++) {
    const child = children[i]!;
    if (!expr(child.key) || !expr(child.value)) return false;
  }
  return true;
}

/** Whether a rewrite may share what it did not change with its input tree.
 * The module finish turns it on; lowering keeps it off (see
 * withStructureSharing). */
let shareUnchanged = false;

/** Runs `body` with structure sharing on: a rewrite that leaves a node's
 * children unchanged then returns the node itself instead of a copy. The
 * module finish runs this way — its passes read the tree the lowering left,
 * so a subtree they keep belongs to the one function that holds it, and the
 * whole-program walks they run allocate nothing for it. Lowering keeps the
 * copy: a pass that shares a node of one function into another would let
 * that function's location reach this one, and settleSharedHelperLocations
 * rewrites locations in place. */
export function withStructureSharing<T>(body: () => T): T {
  const previous = shareUnchanged;
  shareUnchanged = true;
  try {
    return body();
  } finally {
    shareUnchanged = previous;
  }
}

/** Whether a rewrite hands its node back instead of a copy: sharing is on and
 * the child came back as it went in. Outside the shared windows the answer
 * is no, so every rewrite rebuilds the nodes it visits and its output never
 * holds a node of its input tree. kept2 to kept4 ask about that many
 * children. They are calls, and not comparisons in the caller, to keep the
 * caller's frame small; see mapExprChildren. */
function keptExpr(a: IrExpr | null | undefined, wasA: IrExpr | null | undefined): boolean {
  return shareUnchanged && a === wasA;
}

function keptExpr2(
  a: IrExpr | null | undefined,
  wasA: IrExpr | null | undefined,
  b: IrExpr | null | undefined,
  wasB: IrExpr | null | undefined,
): boolean {
  return shareUnchanged && a === wasA && b === wasB;
}

function keptExpr3(
  a: IrExpr | null | undefined,
  wasA: IrExpr | null | undefined,
  b: IrExpr | null | undefined,
  wasB: IrExpr | null | undefined,
  c: IrExpr | null | undefined,
  wasC: IrExpr | null | undefined,
): boolean {
  return shareUnchanged && a === wasA && b === wasB && c === wasC;
}

function keptExprList(a: readonly IrExpr[], wasA: readonly IrExpr[]): boolean {
  return shareUnchanged && a === wasA;
}

function keptStmtList(a: readonly IrStmt[] | null, wasA: readonly IrStmt[] | null): boolean {
  return shareUnchanged && a === wasA;
}

function keptExprAndList(
  a: IrExpr,
  wasA: IrExpr,
  list: readonly IrExpr[],
  wasList: readonly IrExpr[],
): boolean {
  return shareUnchanged && a === wasA && list === wasList;
}

function keptExpr2AndList(
  a: IrExpr,
  wasA: IrExpr,
  b: IrExpr | undefined,
  wasB: IrExpr | undefined,
  list: readonly IrExpr[],
  wasList: readonly IrExpr[],
): boolean {
  return shareUnchanged && a === wasA && b === wasB && list === wasList;
}

function keptExpr3AndList(
  a: IrExpr,
  wasA: IrExpr,
  b: IrExpr | undefined,
  wasB: IrExpr | undefined,
  c: IrExpr | undefined,
  wasC: IrExpr | undefined,
  list: readonly IrExpr[],
  wasList: readonly IrExpr[],
): boolean {
  return shareUnchanged && a === wasA && b === wasB && c === wasC && list === wasList;
}

function keptExprAndStmts(
  a: IrExpr,
  wasA: IrExpr,
  block: readonly IrStmt[],
  wasBlock: readonly IrStmt[],
): boolean {
  return shareUnchanged && a === wasA && block === wasBlock;
}

function keptExprAndStmts2(
  a: IrExpr,
  wasA: IrExpr,
  block: readonly IrStmt[],
  wasBlock: readonly IrStmt[],
  block2: readonly IrStmt[] | null,
  wasBlock2: readonly IrStmt[] | null,
): boolean {
  return shareUnchanged && a === wasA && block === wasBlock && block2 === wasBlock2;
}

function keptStmts3(
  block: readonly IrStmt[],
  wasBlock: readonly IrStmt[],
  block2: readonly IrStmt[] | null,
  wasBlock2: readonly IrStmt[] | null,
  block3: readonly IrStmt[] | null,
  wasBlock3: readonly IrStmt[] | null,
): boolean {
  return shareUnchanged && block === wasBlock && block2 === wasBlock2 && block3 === wasBlock3;
}

function keptFor(
  first: IrStmt | null,
  wasFirst: IrStmt | null,
  cond: IrExpr | null,
  wasCond: IrExpr | null,
  last: IrStmt | null,
  wasLast: IrStmt | null,
  body: readonly IrStmt[],
  wasBody: readonly IrStmt[],
): boolean {
  return (
    shareUnchanged && first === wasFirst && cond === wasCond && last === wasLast && body === wasBody
  );
}

/** Maps a child list, returning `children` itself when no child changed. The
 * list a node already holds is then the answer, which lets a rewrite that
 * touches nothing leave the tree alone. */
function mapExprOf(children: readonly IrExpr[], map: (child: IrExpr) => IrExpr): IrExpr[] {
  const length = children.length;
  if (!shareUnchanged) {
    const copy: IrExpr[] = [];
    for (let i = 0; i < length; i++) copy.push(map(children[i]!));
    return copy;
  }
  let result: IrExpr[] | null = null;
  for (let i = 0; i < length; i++) {
    const child = children[i]!;
    const mapped = map(child);
    if (mapped === child) continue;
    if (result === null) result = children.slice();
    result[i] = mapped;
  }
  return result ?? (children as unknown as IrExpr[]);
}

function mapStmtOf(children: readonly IrStmt[], map: (child: IrStmt) => IrStmt): IrStmt[] {
  const length = children.length;
  if (!shareUnchanged) {
    const copy: IrStmt[] = [];
    for (let i = 0; i < length; i++) copy.push(map(children[i]!));
    return copy;
  }
  let result: IrStmt[] | null = null;
  for (let i = 0; i < length; i++) {
    const child = children[i]!;
    const mapped = map(child);
    if (mapped === child) continue;
    if (result === null) result = children.slice();
    result[i] = mapped;
  }
  return result ?? (children as unknown as IrStmt[]);
}

/** mapOf over entries that hold one expression each (record fields, override
 * tables). */
function mapValues<T extends { value: IrExpr }>(
  entries: readonly T[],
  expr: (expr: IrExpr) => IrExpr,
): T[] {
  const length = entries.length;
  if (!shareUnchanged) {
    const copy: T[] = [];
    for (let i = 0; i < length; i++) {
      const entry = entries[i]!;
      copy.push({ ...entry, value: expr(entry.value) });
    }
    return copy;
  }
  let result: T[] | null = null;
  for (let i = 0; i < length; i++) {
    const entry = entries[i]!;
    const value = expr(entry.value);
    if (value === entry.value) continue;
    if (result === null) result = entries.slice();
    result[i] = { ...entry, value };
  }
  return result ?? (entries as unknown as T[]);
}

/** mapOf over entries that hold a key and a value expression. */
function mapKeyValues<T extends { key: IrExpr; value: IrExpr }>(
  entries: readonly T[],
  expr: (expr: IrExpr) => IrExpr,
): T[] {
  const length = entries.length;
  if (!shareUnchanged) {
    const copy: T[] = [];
    for (let i = 0; i < length; i++) {
      const entry = entries[i]!;
      copy.push({ ...entry, key: expr(entry.key), value: expr(entry.value) });
    }
    return copy;
  }
  let result: T[] | null = null;
  for (let i = 0; i < length; i++) {
    const entry = entries[i]!;
    const key = expr(entry.key);
    const value = expr(entry.value);
    if (key === entry.key && value === entry.value) continue;
    if (result === null) result = entries.slice();
    result[i] = { ...entry, key, value };
  }
  return result ?? (entries as unknown as T[]);
}

type SwitchCase = Extract<IrStmt, { kind: "switch" }>["cases"][number];

/** mapOf over the cases of a switch: a test, when the case has one, and a
 * body. */
function mapCases(
  cases: readonly SwitchCase[],
  expr: (expr: IrExpr) => IrExpr,
  stmt: (stmt: IrStmt) => IrStmt,
): SwitchCase[] {
  const length = cases.length;
  if (!shareUnchanged) {
    const copy: SwitchCase[] = [];
    for (let i = 0; i < length; i++) {
      const entry = cases[i]!;
      copy.push({
        ...entry,
        test: entry.test === null ? null : expr(entry.test),
        body: mapStmtOf(entry.body, stmt),
      });
    }
    return copy;
  }
  let result: SwitchCase[] | null = null;
  for (let i = 0; i < length; i++) {
    const entry = cases[i]!;
    const test = entry.test === null ? null : expr(entry.test);
    const body = mapStmtOf(entry.body, stmt);
    if (test === entry.test && body === entry.body) continue;
    if (result === null) result = cases.slice();
    result[i] = { ...entry, test, body };
  }
  return result ?? (cases as SwitchCase[]);
}

/** The type tree contains structural children; named shapes are references.
 * Module traversal visits each shape definition separately. */
export function everyTypeChild(node: IrType, visit: (node: IrType) => boolean): boolean {
  switch (node.kind) {
    case "array":
    case "set":
      return visit(node.elem);
    case "map":
      return visit(node.key) && visit(node.value);
    case "func": {
      const params = node.params;
      for (let i = 0; i < params.length; i++) if (!visit(params[i]!)) return false;
      return visit(node.ret);
    }
    case "promise":
      return visit(node.inner);
    case "generator":
      return visit(node.yieldT) && visit(node.retT) && visit(node.nextT);
    case "f64":
    case "i64":
    case "u64":
    case "bigint":
    case "date":
    case "string":
    case "bool":
    case "regex":
    case "bytes":
    case "url":
    case "searchParams":
    case "symbol":
    case "stats":
    case "bigintStats":
    case "fileHandle":
    case "dir":
    case "mkdtempResult":
    case "spawnRes":
    case "child":
    case "netServer":
    case "netSocket":
    case "http2Session":
    case "http2Stream":
    case "dgramSocket":
    case "testCtx":
    case "httpReq":
    case "httpRes":
    case "httpClientReq":
    case "childStream":
    case "childWriter":
    case "procStream":
    case "fsWatcher":
    case "watchEvents":
    case "statWatcher":
    case "secureCtx":
    case "cryptoHash":
    case "cryptoHmac":

    case "collectionIterator":
    case "object":
    case "classval":
    case "moduleNs":
    case "record":
    case "union":
    case "dyn":
    case "jsval":
    case "caught":
    case "undefinedT":
    case "nullT":
    case "void":
      return true;
  }
  node satisfies never;
  throw new Error("unhandled IR type");
}

export interface IrModuleVisitor extends IrVisitor {
  type: (type: IrType, loc: SrcLoc) => boolean;
}

let activeModuleVisitor: IrModuleVisitor | null = null;
let activeModuleTypeLoc: SrcLoc | null = null;

function walkActiveModuleType(node: IrType): boolean {
  const v = activeModuleVisitor;
  const loc = activeModuleTypeLoc;
  if (v === null || loc === null) return false;
  return v.type(node, loc) && everyTypeChild(node, walkActiveModuleType);
}

function walkActiveModuleTypeAt(node: IrType, loc: SrcLoc): boolean {
  activeModuleTypeLoc = loc;
  return walkActiveModuleType(node);
}

function walkActiveModuleExpr(node: IrExpr): boolean {
  const v = activeModuleVisitor;
  if (v === null) return false;
  return (
    v.expr(node) &&
    everyExprChild(node, walkActiveModuleExpr, walkActiveModuleStmt) &&
    walkActiveModuleTypeAt(node.type, node.loc)
  );
}

function walkActiveModuleStmt(node: IrStmt): boolean {
  const v = activeModuleVisitor;
  if (v === null) return false;
  return v.stmt(node) && everyStmtChild(node, walkActiveModuleExpr, walkActiveModuleStmt);
}

/** Inspect executable nodes and every typed slot without reflecting over
 * source text, locations, labels, or other metadata. A false predicate stops
 * the whole walk. Results are never retained across mutable compiler passes. */
export function everyModuleNode(mod: IrModule, visitor: IrModuleVisitor): boolean {
  const prevVisitor = activeModuleVisitor;
  const prevLoc = activeModuleTypeLoc;
  activeModuleVisitor = visitor;
  const entryLoc: SrcLoc = { file: mod.sourceFile, start: 0, end: 0 };
  try {
    for (const fn of mod.functions) {
      for (const param of fn.params) if (!walkActiveModuleTypeAt(param.type, fn.loc)) return false;
      if (!walkActiveModuleTypeAt(fn.returnType, fn.loc)) return false;
      for (const local of fn.locals)
        if (!walkActiveModuleTypeAt(local.type, local.source?.loc ?? fn.loc)) return false;
      for (const capture of fn.captures ?? [])
        if (!walkActiveModuleTypeAt(capture.type, fn.loc)) return false;
      for (const capture of fn.classCaptures ?? [])
        if (!walkActiveModuleTypeAt(capture.type, fn.loc)) return false;
      if (
        fn.generator !== undefined &&
        (!walkActiveModuleTypeAt(fn.generator.yieldT, fn.loc) ||
          !walkActiveModuleTypeAt(fn.generator.nextT, fn.loc) ||
          !walkActiveModuleTypeAt(fn.generator.resultType, fn.loc))
      )
        return false;
      for (const node of fn.body) if (!walkActiveModuleStmt(node)) return false;
    }
    for (const cls of mod.classes ?? []) {
      for (const capture of cls.localCaptures ?? [])
        if (!walkActiveModuleTypeAt(capture.type, cls.loc)) return false;
      for (const field of cls.fields)
        if (!walkActiveModuleTypeAt(field.type, cls.loc)) return false;
      if (cls.arrayElem !== undefined && !walkActiveModuleTypeAt(cls.arrayElem, cls.loc))
        return false;
    }
    for (const global of mod.globals ?? [])
      if (!walkActiveModuleTypeAt(global.type, global.source?.loc ?? entryLoc)) return false;
    for (const record of mod.records ?? []) {
      for (const field of record.fields)
        if (!walkActiveModuleTypeAt(field.type, entryLoc)) return false;
      if (record.indexValue !== undefined && !walkActiveModuleTypeAt(record.indexValue, entryLoc))
        return false;
    }
    for (const union of mod.unions ?? [])
      for (const arm of union.arms) if (!walkActiveModuleTypeAt(arm, entryLoc)) return false;
    return true;
  } finally {
    activeModuleVisitor = prevVisitor;
    activeModuleTypeLoc = prevLoc;
  }
}

/** Typed structural traversal of executable IR. Types, source locations,
 * captures, labels and other metadata are deliberately not child nodes.
 * Child order follows the IR schema; this visits all branches, including
 * dormant callbacks and lazy operands, rather than simulating execution.
 * Predicates can stop traversal without allocating a dynamic snapshot. */
export interface IrVisitor {
  expr: (expr: IrExpr) => boolean;
  stmt: (stmt: IrStmt) => boolean;
}

export interface IrTransform {
  expr: (expr: IrExpr) => IrExpr;
  stmt: (stmt: IrStmt) => IrStmt;
}

/** Compile-time exhaustiveness witness for `everyExprChild`: adding a new
 * `IrExpr` variant fails type-checking here so the first-byte jump table
 * below cannot silently drift out of sync with `ir.ts`. */
export const EXPR_KIND_FIRST_BYTE = {
  varRef: 118,
  viewOf: 118,
  viewSource: 118,
  virtualCall: 118,
  call: 99,
  closure: 99,
  chainRecv: 99,
  classRef: 99,
  callValue: 99,
  constCell: 99,
  caughtTest: 99,
  caughtNarrow: 99,
  caughtCheck: 99,
  caughtToDyn: 99,
  dynFrom: 100,
  dynCheck: 100,
  dynTest: 100,
  downcast: 100,
  dynHasKey: 100,
  dynDestrCheck: 100,
  dynIterN: 100,
  dynCall: 100,
  dynScalarEq: 100,
  dynInvoke: 100,
  dynArrLit: 100,
  dynObjLit: 100,
  dynKeyGet: 100,
  strLit: 115,
  selfRef: 115,
  strEq: 115,
  strConcat: 115,
  strCmp: 115,
  seqExpr: 115,
  strIntrinsic: 115,
  setIntrinsic: 115,
  setNew: 115,
  libCall: 108,
  logical: 108,
  fieldGet: 102,
  fieldIncDec: 102,
  ffiCall: 102,
  fieldAbsent: 102,
  recordGet: 114,
  recordOvfKeys: 114,
  recordNullProto: 114,
  recordHas: 114,
  recordLit: 114,
  recordClone: 114,
  recordKeyGet: 114,
  recordOvfHas: 114,
  regexLit: 114,
  regexIntrinsic: 114,
  unitLit: 117,
  upcast: 117,
  unionWrap: 117,
  unionRetype: 117,
  unionNarrow: 117,
  unionDisc: 117,
  unionIsTag: 117,
  unary: 117,
  unionFuncEq: 117,
  unionKeyGet: 117,
  unionEq: 117,
  arrayGet: 97,
  arrayHas: 97,
  arrayState: 97,
  arrIntrinsic: 97,
  arrayLit: 97,
  assignExpr: 97,
  awaitExpr: 97,
  awaitUnionExpr: 97,
  arrayNewLen: 97,
  boolLit: 98,
  bin: 98,
  bytesIntrinsic: 98,
  bytesNew: 98,
  ternary: 116,
  toBool: 116,
  toString: 116,
  templateStrings: 116,
  numLit: 110,
  nullish: 110,
  new: 110,
  newValue: 110,
  newPromise: 110,
  intrinsic: 105,
  incDec: 105,
  instanceOf: 105,
  instanceOfValue: 105,
  moduleNsRef: 109,
  mapIntrinsic: 109,
  mapNew: 109,
  orDefault: 111,
  optChain: 111,
  promiseWithResolvers: 112,
  promiseVoidWiden: 112,
  arrayRetype: 97,
  genResume: 103,
  jsonStringify: 106,
  yieldExpr: 121,
} as const satisfies Record<IrExpr["kind"], number>;

/** Visit immediate children, stopping on the first false result. */
export function everyExprChild(
  node: IrExpr,
  expr: (expr: IrExpr) => boolean,
  stmt: (stmt: IrStmt) => boolean,
): boolean {
  switch (node.kind.charCodeAt(0)) {
    case 118 /* v */:
      switch (node.kind) {
        case "varRef":
          return true;
        case "viewOf":
        case "viewSource":
          return expr(node.value);
        case "virtualCall":
          return everyExprOf(node.args, expr);
      }
      break;
    case 99 /* c */:
      switch (node.kind) {
        case "call":
          return everyExprOf(node.args, expr);
        case "closure":
        case "chainRecv":
        case "classRef":
          return true;
        case "callValue":
          return (
            expr(node.callee) &&
            (node.receiver === undefined || expr(node.receiver)) &&
            everyExprOf(node.args, expr)
          );
        case "constCell":
          return expr(node.index);
        case "caughtTest":
        case "caughtNarrow":
        case "caughtCheck":
        case "caughtToDyn":
          return expr(node.value);
      }
      break;
    case 100 /* d */:
      switch (node.kind) {
        case "dynFrom":
        case "dynCheck":
        case "dynTest":
        case "downcast":
        case "dynHasKey":
        case "dynDestrCheck":
        case "dynIterN":
          return expr(node.value);
        case "dynCall":
          return (
            expr(node.callee) &&
            (node.receiver === undefined || expr(node.receiver)) &&
            (node.calleeNameValue === undefined || expr(node.calleeNameValue)) &&
            everyExprOf(node.args, expr)
          );
        case "dynScalarEq":
          return expr(node.left) && expr(node.right);
        case "dynInvoke":
          return (
            expr(node.recv) &&
            (node.calleeNameValue === undefined || expr(node.calleeNameValue)) &&
            everyExprOf(node.args, expr)
          );
        case "dynArrLit":
          return everyExprOf(node.elems, expr);
        case "dynObjLit":
          return node.fields === undefined || everyEntry(node.fields, expr);
        case "dynKeyGet":
          return expr(node.key) && expr(node.value);
      }
      break;
    case 115 /* s */:
      switch (node.kind) {
        case "strLit":
        case "selfRef":
          return true;
        case "strEq":
        case "strConcat":
        case "strCmp":
          return expr(node.left) && expr(node.right);
        case "seqExpr":
          return everyStmtOf(node.stmts, stmt) && expr(node.result);
        case "strIntrinsic":
        case "setIntrinsic":
          return expr(node.receiver) && everyExprOf(node.args, expr);
        case "setNew":
          return node.seed === undefined || expr(node.seed);
      }
      break;
    case 108 /* l */:
      switch (node.kind) {
        case "libCall":
          return everyExprOf(node.args, expr);
        case "logical":
          return expr(node.left) && expr(node.right);
      }
      break;
    case 102 /* f */:
      switch (node.kind) {
        case "fieldGet":
        case "fieldIncDec":
          return expr(node.obj);
        case "ffiCall":
          return everyExprOf(node.args, expr);
        case "fieldAbsent":
          return true;
      }
      break;
    case 114 /* r */:
      switch (node.kind) {
        case "recordGet":
        case "recordOvfKeys":
        case "recordNullProto":
        case "recordHas":
          return expr(node.obj);
        case "recordLit":
          return everyValue(node.fields, expr);
        case "recordClone":
          return expr(node.source) && everyValue(node.overrides, expr);
        case "recordKeyGet":
        case "recordOvfHas":
          return expr(node.obj) && expr(node.key);
        case "regexLit":
          return true;
        case "regexIntrinsic":
          return expr(node.receiver) && everyExprOf(node.args, expr);
      }
      break;
    case 117 /* u */:
      switch (node.kind) {
        case "unitLit":
          return true;
        case "upcast":
        case "unionWrap":
        case "unionRetype":
        case "unionNarrow":
        case "unionDisc":
        case "unionIsTag":
          return expr(node.value);
        case "unary":
          return expr(node.operand);
        case "unionFuncEq":
          return expr(node.union) && expr(node.func);
        case "unionKeyGet":
          return expr(node.key) && expr(node.value);
        case "unionEq":
          return expr(node.left) && expr(node.right);
      }
      break;
    case 97 /* a */:
      switch (node.kind) {
        case "arrayGet":
        case "arrayHas":
        case "arrayState":
          return expr(node.arr) && expr(node.index);
        case "arrIntrinsic":
          return expr(node.receiver) && everyExprOf(node.args, expr);
        case "arrayLit":
          return everyExprOf(node.elems, expr);
        case "assignExpr":
        case "awaitExpr":
        case "awaitUnionExpr":
        case "arrayRetype":
          return expr(node.value);
        case "arrayNewLen":
          return expr(node.length);
      }
      break;
    case 98 /* b */:
      switch (node.kind) {
        case "boolLit":
          return true;
        case "bin":
          return expr(node.left) && expr(node.right);
        case "bytesIntrinsic":
          return expr(node.receiver) && everyExprOf(node.args, expr);
        case "bytesNew":
          return node.source === null || expr(node.source);
      }
      break;
    case 116 /* t */:
      switch (node.kind) {
        case "ternary":
          return expr(node.cond) && expr(node.then) && expr(node.else_);
        case "toBool":
        case "toString":
          return expr(node.operand);
        case "templateStrings":
          return true;
      }
      break;
    case 110 /* n */:
      switch (node.kind) {
        case "numLit":
          return true;
        case "nullish":
          return expr(node.left) && expr(node.right);
        case "new":
          return everyExprOf(node.args, expr);
        case "newValue":
          return expr(node.callee) && everyExprOf(node.args, expr);
        case "newPromise":
          return expr(node.executor);
      }
      break;
    case 105 /* i */:
      switch (node.kind) {
        case "intrinsic":
          return everyExprOf(node.args, expr);
        case "incDec":
          return true;
        case "instanceOf":
          return expr(node.value);
        case "instanceOfValue":
          return expr(node.value) && expr(node.classValue);
      }
      break;
    case 109 /* m */:
      switch (node.kind) {
        case "moduleNsRef":
          return true;
        case "mapIntrinsic":
          return expr(node.receiver) && everyExprOf(node.args, expr);
        case "mapNew":
          return node.seed === undefined || everyEntry(node.seed, expr);
      }
      break;
    case 111 /* o */:
      switch (node.kind) {
        case "orDefault":
          return expr(node.left) && expr(node.right);
        case "optChain":
          return expr(node.receiver) && expr(node.body);
      }
      break;
    case 112 /* p */:
      switch (node.kind) {
        case "promiseWithResolvers":
          return true;
        case "promiseVoidWiden":
          return expr(node.value);
      }
      break;
    case 103 /* g */:
      if (node.kind === "genResume") return expr(node.gen) && (node.arg === null || expr(node.arg));
      break;
    case 106 /* j */:
      if (node.kind === "jsonStringify") return expr(node.value);
      break;
    case 121 /* y */:
      if (node.kind === "yieldExpr") return node.value === null || expr(node.value);
      break;
  }
  throw new Error("unhandled IR node");
}

/** Compile-time exhaustiveness witness for `everyStmtChild`: adding a new
 * `IrStmt` variant fails type-checking here so the first-byte jump table
 * below cannot silently drift out of sync with `ir.ts`. */
export const STMT_KIND_FIRST_BYTE = {
  return: 114,
  recordSet: 114,
  recordKeySet: 114,
  recordKeyDelete: 114,
  runtimeFence: 114,
  rethrow: 114,
  if: 105,
  varDecl: 118,
  exprStmt: 101,
  assign: 97,
  arraySet: 97,
  arraySetLength: 97,
  arraySetUndefined: 97,
  arrayDelete: 97,
  block: 98,
  break: 98,
  bytesSet: 98,
  fieldSet: 102,
  for: 102,
  forOf: 102,
  while: 119,
  doWhile: 100,
  switch: 115,
  continue: 99,
  throw: 116,
  tryCatch: 116,
  genBindBarrier: 103,
} as const satisfies Record<IrStmt["kind"], number>;

/** Visit immediate children, stopping on the first false result. */
export function everyStmtChild(
  node: IrStmt,
  expr: (expr: IrExpr) => boolean,
  stmt: (stmt: IrStmt) => boolean,
): boolean {
  switch (node.kind.charCodeAt(0)) {
    case 114 /* r */:
      switch (node.kind) {
        case "return":
          return node.value === null || expr(node.value);
        case "recordSet":
          return expr(node.obj) && expr(node.value);
        case "recordKeySet":
          return expr(node.obj) && expr(node.key) && expr(node.value);
        case "recordKeyDelete":
          return expr(node.obj) && expr(node.key);
        case "runtimeFence":
        case "rethrow":
          return true;
      }
      break;
    case 105 /* i */:
      if (node.kind === "if") {
        return (
          expr(node.cond) &&
          everyStmtOf(node.then, stmt) &&
          (node.else_ === null || everyStmtOf(node.else_, stmt))
        );
      }
      break;
    case 118 /* v */:
      if (node.kind === "varDecl") return node.init === null || expr(node.init);
      break;
    case 101 /* e */:
      if (node.kind === "exprStmt") return expr(node.expr);
      break;
    case 97 /* a */:
      switch (node.kind) {
        case "assign":
          return expr(node.value);
        case "arraySet":
          return expr(node.arr) && expr(node.index) && expr(node.value);
        case "arraySetLength":
          return expr(node.arr) && expr(node.length);
        case "arraySetUndefined":
        case "arrayDelete":
          return expr(node.arr) && expr(node.index);
      }
      break;
    case 98 /* b */:
      switch (node.kind) {
        case "block":
          return everyStmtOf(node.body, stmt);
        case "break":
          return true;
        case "bytesSet":
          return expr(node.arr) && expr(node.index) && expr(node.value);
      }
      break;
    case 102 /* f */:
      switch (node.kind) {
        case "fieldSet":
          return expr(node.obj) && expr(node.value);
        case "for":
          return (
            (node.init === null || stmt(node.init)) &&
            (node.cond === null || expr(node.cond)) &&
            (node.update === null || stmt(node.update)) &&
            everyStmtOf(node.body, stmt)
          );
        case "forOf":
          return expr(node.iterable) && everyStmtOf(node.body, stmt);
      }
      break;
    case 119 /* w */:
      if (node.kind === "while") return expr(node.cond) && everyStmtOf(node.body, stmt);
      break;
    case 100 /* d */:
      if (node.kind === "doWhile") return everyStmtOf(node.body, stmt) && expr(node.cond);
      break;
    case 115 /* s */:
      if (node.kind === "switch") {
        if (!expr(node.disc)) return false;
        const length = node.cases.length;
        for (let i = 0; i < length; i++) {
          const child = node.cases[i]!;
          if (child.test !== null && !expr(child.test)) return false;
          if (!everyStmtOf(child.body, stmt)) return false;
        }
        return true;
      }
      break;
    case 99 /* c */:
      if (node.kind === "continue") return true;
      break;
    case 116 /* t */:
      switch (node.kind) {
        case "throw":
          return expr(node.value);
        case "tryCatch":
          return (
            everyStmtOf(node.tryBody, stmt) &&
            (node.catchBody === null || everyStmtOf(node.catchBody, stmt)) &&
            (node.finallyBody === null || everyStmtOf(node.finallyBody, stmt))
          );
      }
      break;
    case 103 /* g */:
      if (node.kind === "genBindBarrier") return true;
      break;
  }
  throw new Error("unhandled IR node");
}

/** Called with each record literal and checked conversion mapExprChildren
 * rebuilds and its replacement, so a side table keyed by node identity (the
 * lowering's key-order witness notes) follows the node into the rewritten
 * tree. */
let recordLiteralRebuilt: ((from: IrExpr, to: IrExpr) => void) | null = null;

/** Installs (or with null removes) the record-literal rebuild observer. */
export function observeRecordLiteralRebuilds(
  observer: ((from: IrExpr, to: IrExpr) => void) | null,
): void {
  recordLiteralRebuilt = observer;
}

/** Copy a node with transformed immediate children, returning `node` itself
 * when no child changed. A whole-program rewrite that leaves a subtree alone
 * then shares it with the input tree instead of copying every node: the
 * later walks a module finish runs stay allocation-free, and a caller can
 * tell "not touched" by identity. Nodes are never mutated in place, so the
 * sharing is invisible. */
export function mapExprChildren(
  node: IrExpr,
  expr: (expr: IrExpr) => IrExpr,
  stmt: (stmt: IrStmt) => IrStmt,
): IrExpr {
  // Each case computes its children into these slots and asks kept() about
  // them, instead of naming them and comparing them itself. This function is
  // on the stack once per nesting level of every recursive rewrite, and in a
  // build that does not optimize, every local and every `===`, `&&` and
  // conditional result is a stack slot of its own. Spelled out per case they
  // took this frame from 265 slots to 680, and the sanitized emitter then
  // ran out of native stack emitting the compiler's own IR.
  let a: IrExpr;
  let b: IrExpr;
  let c: IrExpr;
  let orNull: IrExpr | null;
  let optional: IrExpr | undefined;
  let optional2: IrExpr | undefined;
  let list: IrExpr[];
  let block: IrStmt[];
  switch (node.kind.charCodeAt(0)) {
    case 118 /* v */:
      switch (node.kind) {
        case "varRef":
          return node;
        case "viewOf":
        case "viewSource": {
          a = expr(node.value);
          if (keptExpr(a, node.value)) return node;
          return { ...node, value: a };
        }
        case "virtualCall": {
          list = mapExprOf(node.args, expr);
          if (keptExprList(list, node.args)) return node;
          return { ...node, args: list };
        }
      }
      break;
    case 99 /* c */:
      switch (node.kind) {
        case "call": {
          list = mapExprOf(node.args, expr);
          if (keptExprList(list, node.args)) return node;
          return { ...node, args: list };
        }
        case "closure":
        case "chainRecv":
        case "classRef":
          return node;
        case "callValue": {
          a = expr(node.callee);
          if (node.receiver === undefined) {
            list = mapExprOf(node.args, expr);
            if (keptExprAndList(a, node.callee, list, node.args)) return node;
            return { ...node, callee: a, args: list };
          }
          b = expr(node.receiver);
          list = mapExprOf(node.args, expr);
          if (keptExpr2AndList(a, node.callee, b, node.receiver, list, node.args)) return node;
          return { ...node, callee: a, receiver: b, args: list };
        }
        case "constCell": {
          a = expr(node.index);
          if (keptExpr(a, node.index)) return node;
          return { ...node, index: a };
        }
        case "caughtTest":
        case "caughtNarrow":
        case "caughtCheck":
        case "caughtToDyn": {
          a = expr(node.value);
          if (keptExpr(a, node.value)) return node;
          return { ...node, value: a };
        }
      }
      break;
    case 100 /* d */:
      switch (node.kind) {
        case "dynFrom":
        case "dynTest":
        case "downcast":
        case "dynHasKey":
        case "dynDestrCheck":
        case "dynIterN": {
          a = expr(node.value);
          if (keptExpr(a, node.value)) return node;
          return { ...node, value: a };
        }
        case "dynCheck": {
          a = expr(node.value);
          if (keptExpr(a, node.value)) return node;
          const rebuilt: IrExpr = { ...node, value: a };
          if (recordLiteralRebuilt !== null) recordLiteralRebuilt(node, rebuilt);
          return rebuilt;
        }
        case "dynCall": {
          a = expr(node.callee);
          optional = node.receiver === undefined ? undefined : expr(node.receiver);
          optional2 = node.calleeNameValue === undefined ? undefined : expr(node.calleeNameValue);
          list = mapExprOf(node.args, expr);
          if (
            keptExpr3AndList(
              a,
              node.callee,
              optional,
              node.receiver,
              optional2,
              node.calleeNameValue,
              list,
              node.args,
            )
          )
            return node;
          const result: Extract<IrExpr, { kind: "dynCall" }> = { ...node, callee: a };
          if (node.receiver !== undefined) result.receiver = optional!;
          if (node.calleeNameValue !== undefined) result.calleeNameValue = optional2!;
          result.args = list;
          return result;
        }
        case "dynScalarEq": {
          a = expr(node.left);
          b = expr(node.right);
          if (keptExpr2(a, node.left, b, node.right)) return node;
          return { ...node, left: a, right: b };
        }
        case "dynInvoke": {
          a = expr(node.recv);
          optional = node.calleeNameValue === undefined ? undefined : expr(node.calleeNameValue);
          list = mapExprOf(node.args, expr);
          if (keptExpr2AndList(a, node.recv, optional, node.calleeNameValue, list, node.args))
            return node;
          const result: Extract<IrExpr, { kind: "dynInvoke" }> = { ...node, recv: a };
          if (node.calleeNameValue !== undefined) result.calleeNameValue = optional!;
          result.args = list;
          return result;
        }
        case "dynArrLit": {
          list = mapExprOf(node.elems, expr);
          if (keptExprList(list, node.elems)) return node;
          return { ...node, elems: list };
        }
        case "dynObjLit": {
          if (node.fields === undefined) return node;
          const fields = mapKeyValues(node.fields, expr);
          if (shareUnchanged && fields === node.fields) return node;
          return { ...node, fields };
        }
        case "dynKeyGet": {
          a = expr(node.key);
          b = expr(node.value);
          if (keptExpr2(a, node.key, b, node.value)) return node;
          return { ...node, key: a, value: b };
        }
      }
      break;
    case 115 /* s */:
      switch (node.kind) {
        case "strLit":
        case "selfRef":
          return node;
        case "strEq":
        case "strConcat":
        case "strCmp": {
          a = expr(node.left);
          b = expr(node.right);
          if (keptExpr2(a, node.left, b, node.right)) return node;
          return { ...node, left: a, right: b };
        }
        case "seqExpr": {
          block = mapStmtOf(node.stmts, stmt);
          a = expr(node.result);
          if (keptExprAndStmts(a, node.result, block, node.stmts)) return node;
          return { ...node, stmts: block, result: a };
        }
        case "strIntrinsic":
        case "setIntrinsic": {
          a = expr(node.receiver);
          list = mapExprOf(node.args, expr);
          if (keptExprAndList(a, node.receiver, list, node.args)) return node;
          return { ...node, receiver: a, args: list };
        }
        case "setNew": {
          if (node.seed === undefined) return node;
          a = expr(node.seed);
          if (keptExpr(a, node.seed)) return node;
          return { ...node, seed: a };
        }
      }
      break;
    case 108 /* l */:
      switch (node.kind) {
        case "libCall": {
          list = mapExprOf(node.args, expr);
          if (keptExprList(list, node.args)) return node;
          return { ...node, args: list };
        }
        case "logical": {
          a = expr(node.left);
          b = expr(node.right);
          if (keptExpr2(a, node.left, b, node.right)) return node;
          return { ...node, left: a, right: b };
        }
      }
      break;
    case 102 /* f */:
      switch (node.kind) {
        case "fieldGet":
        case "fieldIncDec": {
          a = expr(node.obj);
          if (keptExpr(a, node.obj)) return node;
          return { ...node, obj: a };
        }
        case "ffiCall": {
          list = mapExprOf(node.args, expr);
          if (keptExprList(list, node.args)) return node;
          return { ...node, args: list };
        }
        case "fieldAbsent":
          return node;
      }
      break;
    case 114 /* r */:
      switch (node.kind) {
        case "recordGet":
        case "recordOvfKeys":
        case "recordNullProto":
        case "recordHas": {
          a = expr(node.obj);
          if (keptExpr(a, node.obj)) return node;
          return { ...node, obj: a };
        }
        case "recordLit": {
          const fields = mapValues(node.fields, expr);
          if (shareUnchanged && fields === node.fields) return node;
          const rebuilt: IrExpr = { ...node, fields };
          if (recordLiteralRebuilt !== null) recordLiteralRebuilt(node, rebuilt);
          return rebuilt;
        }
        case "recordClone": {
          a = expr(node.source);
          const overrides = mapValues(node.overrides, expr);
          if (shareUnchanged && a === node.source && overrides === node.overrides) return node;
          return { ...node, source: a, overrides };
        }
        case "recordKeyGet":
        case "recordOvfHas": {
          a = expr(node.obj);
          b = expr(node.key);
          if (keptExpr2(a, node.obj, b, node.key)) return node;
          return { ...node, obj: a, key: b };
        }
        case "regexLit":
          return node;
        case "regexIntrinsic": {
          a = expr(node.receiver);
          list = mapExprOf(node.args, expr);
          if (keptExprAndList(a, node.receiver, list, node.args)) return node;
          return { ...node, receiver: a, args: list };
        }
      }
      break;
    case 117 /* u */:
      switch (node.kind) {
        case "unitLit":
          return node;
        case "upcast":
        case "unionWrap":
        case "unionRetype":
        case "unionNarrow":
        case "unionDisc":
        case "unionIsTag": {
          a = expr(node.value);
          if (keptExpr(a, node.value)) return node;
          return { ...node, value: a };
        }
        case "unary": {
          a = expr(node.operand);
          if (keptExpr(a, node.operand)) return node;
          return { ...node, operand: a };
        }
        case "unionFuncEq": {
          a = expr(node.union);
          b = expr(node.func);
          if (keptExpr2(a, node.union, b, node.func)) return node;
          return { ...node, union: a, func: b };
        }
        case "unionKeyGet": {
          a = expr(node.key);
          b = expr(node.value);
          if (keptExpr2(a, node.key, b, node.value)) return node;
          return { ...node, key: a, value: b };
        }
        case "unionEq": {
          a = expr(node.left);
          b = expr(node.right);
          if (keptExpr2(a, node.left, b, node.right)) return node;
          return { ...node, left: a, right: b };
        }
      }
      break;
    case 97 /* a */:
      switch (node.kind) {
        case "arrayGet":
        case "arrayHas":
        case "arrayState": {
          a = expr(node.arr);
          b = expr(node.index);
          if (keptExpr2(a, node.arr, b, node.index)) return node;
          return { ...node, arr: a, index: b };
        }
        case "arrIntrinsic": {
          a = expr(node.receiver);
          list = mapExprOf(node.args, expr);
          if (keptExprAndList(a, node.receiver, list, node.args)) return node;
          return { ...node, receiver: a, args: list };
        }
        case "arrayLit": {
          list = mapExprOf(node.elems, expr);
          if (keptExprList(list, node.elems)) return node;
          return { ...node, elems: list };
        }
        case "assignExpr":
        case "awaitExpr":
        case "awaitUnionExpr":
        case "arrayRetype": {
          a = expr(node.value);
          if (keptExpr(a, node.value)) return node;
          return { ...node, value: a };
        }
        case "arrayNewLen": {
          a = expr(node.length);
          if (keptExpr(a, node.length)) return node;
          return { ...node, length: a };
        }
      }
      break;
    case 98 /* b */:
      switch (node.kind) {
        case "boolLit":
          return node;
        case "bin": {
          a = expr(node.left);
          b = expr(node.right);
          if (keptExpr2(a, node.left, b, node.right)) return node;
          return { ...node, left: a, right: b };
        }
        case "bytesIntrinsic": {
          a = expr(node.receiver);
          list = mapExprOf(node.args, expr);
          if (keptExprAndList(a, node.receiver, list, node.args)) return node;
          return { ...node, receiver: a, args: list };
        }
        case "bytesNew": {
          orNull = node.source === null ? null : expr(node.source);
          if (keptExpr(orNull, node.source)) return node;
          return { ...node, source: orNull };
        }
      }
      break;
    case 116 /* t */:
      switch (node.kind) {
        case "ternary": {
          a = expr(node.cond);
          b = expr(node.then);
          c = expr(node.else_);
          if (keptExpr3(a, node.cond, b, node.then, c, node.else_)) return node;
          return { ...node, cond: a, then: b, else_: c };
        }
        case "toBool":
        case "toString": {
          a = expr(node.operand);
          if (keptExpr(a, node.operand)) return node;
          return { ...node, operand: a };
        }
        case "templateStrings":
          return node;
      }
      break;
    case 110 /* n */:
      switch (node.kind) {
        case "numLit":
          return node;
        case "nullish": {
          a = expr(node.left);
          b = expr(node.right);
          if (keptExpr2(a, node.left, b, node.right)) return node;
          return { ...node, left: a, right: b };
        }
        case "new": {
          list = mapExprOf(node.args, expr);
          if (keptExprList(list, node.args)) return node;
          return { ...node, args: list };
        }
        case "newValue": {
          a = expr(node.callee);
          list = mapExprOf(node.args, expr);
          if (keptExprAndList(a, node.callee, list, node.args)) return node;
          return { ...node, callee: a, args: list };
        }
        case "newPromise": {
          a = expr(node.executor);
          if (keptExpr(a, node.executor)) return node;
          return { ...node, executor: a };
        }
      }
      break;
    case 105 /* i */:
      switch (node.kind) {
        case "intrinsic": {
          list = mapExprOf(node.args, expr);
          if (keptExprList(list, node.args)) return node;
          return { ...node, args: list };
        }
        case "incDec":
          return node;
        case "instanceOf": {
          a = expr(node.value);
          if (keptExpr(a, node.value)) return node;
          return { ...node, value: a };
        }
        case "instanceOfValue": {
          a = expr(node.value);
          b = expr(node.classValue);
          if (keptExpr2(a, node.value, b, node.classValue)) return node;
          return { ...node, value: a, classValue: b };
        }
      }
      break;
    case 109 /* m */:
      switch (node.kind) {
        case "moduleNsRef":
          return node;
        case "mapIntrinsic": {
          a = expr(node.receiver);
          list = mapExprOf(node.args, expr);
          if (keptExprAndList(a, node.receiver, list, node.args)) return node;
          return { ...node, receiver: a, args: list };
        }
        case "mapNew": {
          if (node.seed === undefined) return node;
          const seed = mapKeyValues(node.seed, expr);
          if (shareUnchanged && seed === node.seed) return node;
          return { ...node, seed };
        }
      }
      break;
    case 111 /* o */:
      switch (node.kind) {
        case "orDefault": {
          a = expr(node.left);
          b = expr(node.right);
          if (keptExpr2(a, node.left, b, node.right)) return node;
          return { ...node, left: a, right: b };
        }
        case "optChain": {
          a = expr(node.receiver);
          b = expr(node.body);
          if (keptExpr2(a, node.receiver, b, node.body)) return node;
          return { ...node, receiver: a, body: b };
        }
      }
      break;
    case 112 /* p */:
      switch (node.kind) {
        case "promiseWithResolvers":
          return node;
        case "promiseVoidWiden": {
          a = expr(node.value);
          if (keptExpr(a, node.value)) return node;
          return { ...node, value: a };
        }
      }
      break;
    case 103 /* g */:
      if (node.kind === "genResume") {
        a = expr(node.gen);
        orNull = node.arg === null ? null : expr(node.arg);
        if (keptExpr2(a, node.gen, orNull, node.arg)) return node;
        return { ...node, gen: a, arg: orNull };
      }
      break;
    case 106 /* j */:
      if (node.kind === "jsonStringify") {
        a = expr(node.value);
        if (keptExpr(a, node.value)) return node;
        return { ...node, value: a };
      }
      break;
    case 121 /* y */:
      if (node.kind === "yieldExpr") {
        orNull = node.value === null ? null : expr(node.value);
        if (keptExpr(orNull, node.value)) return node;
        return { ...node, value: orNull };
      }
      break;
  }
  throw new Error("unhandled IR node");
}

/** Copy a node with transformed immediate children, returning `node` itself
 * when no child changed; see mapExprChildren. */
export function mapStmtChildren(
  node: IrStmt,
  expr: (expr: IrExpr) => IrExpr,
  stmt: (stmt: IrStmt) => IrStmt,
): IrStmt {
  // One set of slots for every case; see mapExprChildren.
  let a: IrExpr;
  let b: IrExpr;
  let c: IrExpr;
  let orNull: IrExpr | null;
  let block: IrStmt[];
  let block2: IrStmt[] | null;
  let block3: IrStmt[] | null;
  let first: IrStmt | null;
  let last: IrStmt | null;
  switch (node.kind.charCodeAt(0)) {
    case 114 /* r */:
      switch (node.kind) {
        case "return": {
          orNull = node.value === null ? null : expr(node.value);
          if (keptExpr(orNull, node.value)) return node;
          return { ...node, value: orNull };
        }
        case "recordSet": {
          a = expr(node.obj);
          b = expr(node.value);
          if (keptExpr2(a, node.obj, b, node.value)) return node;
          return { ...node, obj: a, value: b };
        }
        case "recordKeySet": {
          a = expr(node.obj);
          b = expr(node.key);
          c = expr(node.value);
          if (keptExpr3(a, node.obj, b, node.key, c, node.value)) return node;
          return { ...node, obj: a, key: b, value: c };
        }
        case "recordKeyDelete": {
          a = expr(node.obj);
          b = expr(node.key);
          if (keptExpr2(a, node.obj, b, node.key)) return node;
          return { ...node, obj: a, key: b };
        }
        case "runtimeFence":
        case "rethrow":
          return node;
      }
      break;
    case 105 /* i */:
      if (node.kind === "if") {
        a = expr(node.cond);
        block = mapStmtOf(node.then, stmt);
        block2 = node.else_ === null ? null : mapStmtOf(node.else_, stmt);
        if (keptExprAndStmts2(a, node.cond, block, node.then, block2, node.else_)) return node;
        return { ...node, cond: a, then: block, else_: block2 };
      }
      break;
    case 118 /* v */:
      if (node.kind === "varDecl") {
        orNull = node.init === null ? null : expr(node.init);
        if (keptExpr(orNull, node.init)) return node;
        return { ...node, init: orNull };
      }
      break;
    case 101 /* e */:
      if (node.kind === "exprStmt") {
        a = expr(node.expr);
        if (keptExpr(a, node.expr)) return node;
        return { ...node, expr: a };
      }
      break;
    case 97 /* a */:
      switch (node.kind) {
        case "assign": {
          a = expr(node.value);
          if (keptExpr(a, node.value)) return node;
          return { ...node, value: a };
        }
        case "arraySet": {
          a = expr(node.arr);
          b = expr(node.index);
          c = expr(node.value);
          if (keptExpr3(a, node.arr, b, node.index, c, node.value)) return node;
          return { ...node, arr: a, index: b, value: c };
        }
        case "arraySetLength": {
          a = expr(node.arr);
          b = expr(node.length);
          if (keptExpr2(a, node.arr, b, node.length)) return node;
          return { ...node, arr: a, length: b };
        }
        case "arraySetUndefined":
        case "arrayDelete": {
          a = expr(node.arr);
          b = expr(node.index);
          if (keptExpr2(a, node.arr, b, node.index)) return node;
          return { ...node, arr: a, index: b };
        }
      }
      break;
    case 98 /* b */:
      switch (node.kind) {
        case "block": {
          block = mapStmtOf(node.body, stmt);
          if (keptStmtList(block, node.body)) return node;
          return { ...node, body: block };
        }
        case "break":
          return node;
        case "bytesSet": {
          a = expr(node.arr);
          b = expr(node.index);
          c = expr(node.value);
          if (keptExpr3(a, node.arr, b, node.index, c, node.value)) return node;
          return { ...node, arr: a, index: b, value: c };
        }
      }
      break;
    case 102 /* f */:
      switch (node.kind) {
        case "fieldSet": {
          a = expr(node.obj);
          b = expr(node.value);
          if (keptExpr2(a, node.obj, b, node.value)) return node;
          return { ...node, obj: a, value: b };
        }
        case "for": {
          first = node.init === null ? null : stmt(node.init);
          orNull = node.cond === null ? null : expr(node.cond);
          last = node.update === null ? null : stmt(node.update);
          block = mapStmtOf(node.body, stmt);
          if (keptFor(first, node.init, orNull, node.cond, last, node.update, block, node.body))
            return node;
          return { ...node, init: first, cond: orNull, update: last, body: block };
        }
        case "forOf": {
          a = expr(node.iterable);
          block = mapStmtOf(node.body, stmt);
          if (keptExprAndStmts(a, node.iterable, block, node.body)) return node;
          return { ...node, iterable: a, body: block };
        }
      }
      break;
    case 119 /* w */:
      if (node.kind === "while") {
        a = expr(node.cond);
        block = mapStmtOf(node.body, stmt);
        if (keptExprAndStmts(a, node.cond, block, node.body)) return node;
        return { ...node, cond: a, body: block };
      }
      break;
    case 100 /* d */:
      if (node.kind === "doWhile") {
        block = mapStmtOf(node.body, stmt);
        a = expr(node.cond);
        if (keptExprAndStmts(a, node.cond, block, node.body)) return node;
        return { ...node, body: block, cond: a };
      }
      break;
    case 115 /* s */:
      if (node.kind === "switch") {
        a = expr(node.disc);
        const cases = mapCases(node.cases, expr, stmt);
        if (shareUnchanged && a === node.disc && cases === node.cases) return node;
        return { ...node, disc: a, cases };
      }
      break;
    case 99 /* c */:
      if (node.kind === "continue") return node;
      break;
    case 116 /* t */:
      switch (node.kind) {
        case "throw": {
          a = expr(node.value);
          if (keptExpr(a, node.value)) return node;
          return { ...node, value: a };
        }
        case "tryCatch": {
          block = mapStmtOf(node.tryBody, stmt);
          block2 = node.catchBody === null ? null : mapStmtOf(node.catchBody, stmt);
          block3 = node.finallyBody === null ? null : mapStmtOf(node.finallyBody, stmt);
          if (keptStmts3(block, node.tryBody, block2, node.catchBody, block3, node.finallyBody))
            return node;
          return { ...node, tryBody: block, catchBody: block2, finallyBody: block3 };
        }
      }
      break;
    case 103 /* g */:
      if (node.kind === "genBindBarrier") return node;
      break;
  }
  throw new Error("unhandled IR node");
}

// Direct parameter-passing traversal dispatch: passes `visitor` explicitly
// through non-capturing top-level helpers instead of storing it in a module
// global (which emits `_tlv_get_addr` on every node in `threadLocalCode = true`
// builds) and instead of allocating mutually-capturing closures (which form
// RC reference cycles on every walk).

function everyExprOfWith(children: readonly IrExpr[], visitor: IrVisitor): boolean {
  const length = children.length;
  for (let i = 0; i < length; i++) if (!walkExprWith(children[i]!, visitor)) return false;
  return true;
}

function everyStmtOfWith(children: readonly IrStmt[], visitor: IrVisitor): boolean {
  const length = children.length;
  for (let i = 0; i < length; i++) if (!walkStmtWith(children[i]!, visitor)) return false;
  return true;
}

function everyValueWith(children: readonly { value: IrExpr }[], visitor: IrVisitor): boolean {
  const length = children.length;
  for (let i = 0; i < length; i++) if (!walkExprWith(children[i]!.value, visitor)) return false;
  return true;
}

function everyEntryWith(
  children: readonly { key: IrExpr; value: IrExpr }[],
  visitor: IrVisitor,
): boolean {
  const length = children.length;
  for (let i = 0; i < length; i++) {
    const child = children[i]!;
    if (!walkExprWith(child.key, visitor) || !walkExprWith(child.value, visitor)) return false;
  }
  return true;
}

function everyExprChildWith(node: IrExpr, visitor: IrVisitor): boolean {
  switch (node.kind.charCodeAt(0)) {
    case 118 /* v */:
      switch (node.kind) {
        case "varRef":
          return true;
        case "viewOf":
        case "viewSource":
          return walkExprWith(node.value, visitor);
        case "virtualCall":
          return everyExprOfWith(node.args, visitor);
      }
      break;
    case 99 /* c */:
      switch (node.kind) {
        case "call":
          return everyExprOfWith(node.args, visitor);
        case "closure":
        case "chainRecv":
        case "classRef":
          return true;
        case "callValue":
          return (
            walkExprWith(node.callee, visitor) &&
            (node.receiver === undefined || walkExprWith(node.receiver, visitor)) &&
            everyExprOfWith(node.args, visitor)
          );
        case "constCell":
          return walkExprWith(node.index, visitor);
        case "caughtTest":
        case "caughtNarrow":
        case "caughtCheck":
        case "caughtToDyn":
          return walkExprWith(node.value, visitor);
      }
      break;
    case 100 /* d */:
      switch (node.kind) {
        case "dynFrom":
        case "dynCheck":
        case "dynTest":
        case "downcast":
        case "dynHasKey":
        case "dynDestrCheck":
        case "dynIterN":
          return walkExprWith(node.value, visitor);
        case "dynCall":
          return (
            walkExprWith(node.callee, visitor) &&
            (node.receiver === undefined || walkExprWith(node.receiver, visitor)) &&
            (node.calleeNameValue === undefined || walkExprWith(node.calleeNameValue, visitor)) &&
            everyExprOfWith(node.args, visitor)
          );
        case "dynScalarEq":
          return walkExprWith(node.left, visitor) && walkExprWith(node.right, visitor);
        case "dynInvoke":
          return (
            walkExprWith(node.recv, visitor) &&
            (node.calleeNameValue === undefined || walkExprWith(node.calleeNameValue, visitor)) &&
            everyExprOfWith(node.args, visitor)
          );
        case "dynArrLit":
          return everyExprOfWith(node.elems, visitor);
        case "dynObjLit":
          return node.fields === undefined || everyEntryWith(node.fields, visitor);
        case "dynKeyGet":
          return walkExprWith(node.key, visitor) && walkExprWith(node.value, visitor);
      }
      break;
    case 115 /* s */:
      switch (node.kind) {
        case "strLit":
        case "selfRef":
          return true;
        case "strEq":
        case "strConcat":
        case "strCmp":
          return walkExprWith(node.left, visitor) && walkExprWith(node.right, visitor);
        case "seqExpr":
          return everyStmtOfWith(node.stmts, visitor) && walkExprWith(node.result, visitor);
        case "strIntrinsic":
        case "setIntrinsic":
          return walkExprWith(node.receiver, visitor) && everyExprOfWith(node.args, visitor);
        case "setNew":
          return node.seed === undefined || walkExprWith(node.seed, visitor);
      }
      break;
    case 108 /* l */:
      switch (node.kind) {
        case "libCall":
          return everyExprOfWith(node.args, visitor);
        case "logical":
          return walkExprWith(node.left, visitor) && walkExprWith(node.right, visitor);
      }
      break;
    case 102 /* f */:
      switch (node.kind) {
        case "fieldGet":
        case "fieldIncDec":
          return walkExprWith(node.obj, visitor);
        case "ffiCall":
          return everyExprOfWith(node.args, visitor);
        case "fieldAbsent":
          return true;
      }
      break;
    case 114 /* r */:
      switch (node.kind) {
        case "recordGet":
        case "recordOvfKeys":
        case "recordNullProto":
        case "recordHas":
          return walkExprWith(node.obj, visitor);
        case "recordLit":
          return everyValueWith(node.fields, visitor);
        case "recordClone":
          return walkExprWith(node.source, visitor) && everyValueWith(node.overrides, visitor);
        case "recordKeyGet":
        case "recordOvfHas":
          return walkExprWith(node.obj, visitor) && walkExprWith(node.key, visitor);
        case "regexLit":
          return true;
        case "regexIntrinsic":
          return walkExprWith(node.receiver, visitor) && everyExprOfWith(node.args, visitor);
      }
      break;
    case 117 /* u */:
      switch (node.kind) {
        case "unitLit":
          return true;
        case "upcast":
        case "unionWrap":
        case "unionRetype":
        case "unionNarrow":
        case "unionDisc":
        case "unionIsTag":
          return walkExprWith(node.value, visitor);
        case "unary":
          return walkExprWith(node.operand, visitor);
        case "unionFuncEq":
          return walkExprWith(node.union, visitor) && walkExprWith(node.func, visitor);
        case "unionKeyGet":
          return walkExprWith(node.key, visitor) && walkExprWith(node.value, visitor);
        case "unionEq":
          return walkExprWith(node.left, visitor) && walkExprWith(node.right, visitor);
      }
      break;
    case 97 /* a */:
      switch (node.kind) {
        case "arrayGet":
        case "arrayHas":
        case "arrayState":
          return walkExprWith(node.arr, visitor) && walkExprWith(node.index, visitor);
        case "arrIntrinsic":
          return walkExprWith(node.receiver, visitor) && everyExprOfWith(node.args, visitor);
        case "arrayLit":
          return everyExprOfWith(node.elems, visitor);
        case "assignExpr":
        case "awaitExpr":
        case "awaitUnionExpr":
        case "arrayRetype":
          return walkExprWith(node.value, visitor);
        case "arrayNewLen":
          return walkExprWith(node.length, visitor);
      }
      break;
    case 98 /* b */:
      switch (node.kind) {
        case "boolLit":
          return true;
        case "bin":
          return walkExprWith(node.left, visitor) && walkExprWith(node.right, visitor);
        case "bytesIntrinsic":
          return walkExprWith(node.receiver, visitor) && everyExprOfWith(node.args, visitor);
        case "bytesNew":
          return node.source === null || walkExprWith(node.source, visitor);
      }
      break;
    case 116 /* t */:
      switch (node.kind) {
        case "ternary":
          return (
            walkExprWith(node.cond, visitor) &&
            walkExprWith(node.then, visitor) &&
            walkExprWith(node.else_, visitor)
          );
        case "toBool":
        case "toString":
          return walkExprWith(node.operand, visitor);
        case "templateStrings":
          return true;
      }
      break;
    case 110 /* n */:
      switch (node.kind) {
        case "numLit":
          return true;
        case "nullish":
          return walkExprWith(node.left, visitor) && walkExprWith(node.right, visitor);
        case "new":
          return everyExprOfWith(node.args, visitor);
        case "newValue":
          return walkExprWith(node.callee, visitor) && everyExprOfWith(node.args, visitor);
        case "newPromise":
          return walkExprWith(node.executor, visitor);
      }
      break;
    case 105 /* i */:
      switch (node.kind) {
        case "intrinsic":
          return everyExprOfWith(node.args, visitor);
        case "incDec":
          return true;
        case "instanceOf":
          return walkExprWith(node.value, visitor);
        case "instanceOfValue":
          return walkExprWith(node.value, visitor) && walkExprWith(node.classValue, visitor);
      }
      break;
    case 109 /* m */:
      switch (node.kind) {
        case "moduleNsRef":
          return true;
        case "mapIntrinsic":
          return walkExprWith(node.receiver, visitor) && everyExprOfWith(node.args, visitor);
        case "mapNew":
          return node.seed === undefined || everyEntryWith(node.seed, visitor);
      }
      break;
    case 111 /* o */:
      switch (node.kind) {
        case "orDefault":
          return walkExprWith(node.left, visitor) && walkExprWith(node.right, visitor);
        case "optChain":
          return walkExprWith(node.receiver, visitor) && walkExprWith(node.body, visitor);
      }
      break;
    case 112 /* p */:
      switch (node.kind) {
        case "promiseWithResolvers":
          return true;
        case "promiseVoidWiden":
          return walkExprWith(node.value, visitor);
      }
      break;
    case 103 /* g */:
      if (node.kind === "genResume")
        return (
          walkExprWith(node.gen, visitor) && (node.arg === null || walkExprWith(node.arg, visitor))
        );
      break;
    case 106 /* j */:
      if (node.kind === "jsonStringify") return walkExprWith(node.value, visitor);
      break;
    case 121 /* y */:
      if (node.kind === "yieldExpr")
        return node.value === null || walkExprWith(node.value, visitor);
      break;
  }
  throw new Error("unhandled IR node");
}

function everyStmtChildWith(node: IrStmt, visitor: IrVisitor): boolean {
  switch (node.kind.charCodeAt(0)) {
    case 114 /* r */:
      switch (node.kind) {
        case "return":
          return node.value === null || walkExprWith(node.value, visitor);
        case "recordSet":
          return walkExprWith(node.obj, visitor) && walkExprWith(node.value, visitor);
        case "recordKeySet":
          return (
            walkExprWith(node.obj, visitor) &&
            walkExprWith(node.key, visitor) &&
            walkExprWith(node.value, visitor)
          );
        case "recordKeyDelete":
          return walkExprWith(node.obj, visitor) && walkExprWith(node.key, visitor);
        case "runtimeFence":
        case "rethrow":
          return true;
      }
      break;
    case 105 /* i */:
      if (node.kind === "if") {
        return (
          walkExprWith(node.cond, visitor) &&
          everyStmtOfWith(node.then, visitor) &&
          (node.else_ === null || everyStmtOfWith(node.else_, visitor))
        );
      }
      break;
    case 118 /* v */:
      if (node.kind === "varDecl") return node.init === null || walkExprWith(node.init, visitor);
      break;
    case 101 /* e */:
      if (node.kind === "exprStmt") return walkExprWith(node.expr, visitor);
      break;
    case 97 /* a */:
      switch (node.kind) {
        case "assign":
          return walkExprWith(node.value, visitor);
        case "arraySet":
          return (
            walkExprWith(node.arr, visitor) &&
            walkExprWith(node.index, visitor) &&
            walkExprWith(node.value, visitor)
          );
        case "arraySetLength":
          return walkExprWith(node.arr, visitor) && walkExprWith(node.length, visitor);
        case "arraySetUndefined":
        case "arrayDelete":
          return walkExprWith(node.arr, visitor) && walkExprWith(node.index, visitor);
      }
      break;
    case 98 /* b */:
      switch (node.kind) {
        case "block":
          return everyStmtOfWith(node.body, visitor);
        case "break":
          return true;
        case "bytesSet":
          return (
            walkExprWith(node.arr, visitor) &&
            walkExprWith(node.index, visitor) &&
            walkExprWith(node.value, visitor)
          );
      }
      break;
    case 102 /* f */:
      switch (node.kind) {
        case "fieldSet":
          return walkExprWith(node.obj, visitor) && walkExprWith(node.value, visitor);
        case "for":
          return (
            (node.init === null || walkStmtWith(node.init, visitor)) &&
            (node.cond === null || walkExprWith(node.cond, visitor)) &&
            (node.update === null || walkStmtWith(node.update, visitor)) &&
            everyStmtOfWith(node.body, visitor)
          );
        case "forOf":
          return walkExprWith(node.iterable, visitor) && everyStmtOfWith(node.body, visitor);
      }
      break;
    case 119 /* w */:
      if (node.kind === "while")
        return walkExprWith(node.cond, visitor) && everyStmtOfWith(node.body, visitor);
      break;
    case 100 /* d */:
      if (node.kind === "doWhile")
        return everyStmtOfWith(node.body, visitor) && walkExprWith(node.cond, visitor);
      break;
    case 115 /* s */:
      if (node.kind === "switch") {
        if (!walkExprWith(node.disc, visitor)) return false;
        const length = node.cases.length;
        for (let i = 0; i < length; i++) {
          const child = node.cases[i]!;
          if (child.test !== null && !walkExprWith(child.test, visitor)) return false;
          if (!everyStmtOfWith(child.body, visitor)) return false;
        }
        return true;
      }
      break;
    case 99 /* c */:
      if (node.kind === "continue") return true;
      break;
    case 116 /* t */:
      switch (node.kind) {
        case "throw":
          return walkExprWith(node.value, visitor);
        case "tryCatch":
          return (
            everyStmtOfWith(node.tryBody, visitor) &&
            (node.catchBody === null || everyStmtOfWith(node.catchBody, visitor)) &&
            (node.finallyBody === null || everyStmtOfWith(node.finallyBody, visitor))
          );
      }
      break;
    case 103 /* g */:
      if (node.kind === "genBindBarrier") return true;
      break;
  }
  throw new Error("unhandled IR node");
}

function walkExprWith(node: IrExpr, visitor: IrVisitor): boolean {
  return visitor.expr(node) && everyExprChildWith(node, visitor);
}

function walkStmtWith(node: IrStmt, visitor: IrVisitor): boolean {
  return visitor.stmt(node) && everyStmtChildWith(node, visitor);
}

/** Preorder traversal. A false predicate stops the complete walk. */
export function everyExpr(node: IrExpr, visitor: IrVisitor): boolean {
  return walkExprWith(node, visitor);
}

export function everyStmt(node: IrStmt, visitor: IrVisitor): boolean {
  return walkStmtWith(node, visitor);
}

export function everyStmtList(body: IrStmt[], visitor: IrVisitor): boolean {
  const len = body.length;
  for (let i = 0; i < len; i++) {
    const stmt = body[i];
    if (stmt !== undefined && !walkStmtWith(stmt, visitor)) return false;
  }
  return true;
}

let activeTransform: IrTransform | null = null;

function transformActiveExpr(node: IrExpr): IrExpr {
  const t = activeTransform;
  if (t === null) return node;
  return mapExprChildren(t.expr(node), transformActiveExpr, transformActiveStmt);
}

function transformActiveStmt(node: IrStmt): IrStmt {
  const t = activeTransform;
  if (t === null) return node;
  return mapStmtChildren(t.stmt(node), transformActiveExpr, transformActiveStmt);
}

/** Preorder rewrite: traverse the replacement's children, never mutate
 * the input tree, and leave type/loc/label metadata to the caller. */
export function transformExpr(node: IrExpr, transform: IrTransform): IrExpr {
  const prev = activeTransform;
  activeTransform = transform;
  try {
    return transformActiveExpr(node);
  } finally {
    activeTransform = prev;
  }
}

export function transformStmt(node: IrStmt, transform: IrTransform): IrStmt {
  const prev = activeTransform;
  activeTransform = transform;
  try {
    return transformActiveStmt(node);
  } finally {
    activeTransform = prev;
  }
}

export function transformStmtList(body: IrStmt[], transform: IrTransform): IrStmt[] {
  // A rewrite that touches nothing returns the list itself, so the caller's
  // body (and any summary validated against its identity) stays as it was.
  const prev = activeTransform;
  activeTransform = transform;
  try {
    return mapStmtOf(body, transformActiveStmt);
  } finally {
    activeTransform = prev;
  }
}
