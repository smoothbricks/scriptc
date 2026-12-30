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
    shareUnchanged &&
    first === wasFirst &&
    cond === wasCond &&
    last === wasLast &&
    body === wasBody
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
    case "func":
      return node.params.every(visit) && visit(node.ret);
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

/** Inspect executable nodes and every typed slot without reflecting over
 * source text, locations, labels, or other metadata. A false predicate stops
 * the whole walk. Results are never retained across mutable compiler passes. */
export function everyModuleNode(mod: IrModule, visitor: IrModuleVisitor): boolean {
  // Every node of one type tree reports the tree's location: one shared
  // child callback serves them all.
  let typeLoc: SrcLoc;
  const typeNode = (node: IrType): boolean =>
    visitor.type(node, typeLoc) && everyTypeChild(node, typeNode);
  const type = (node: IrType, loc: SrcLoc): boolean => {
    typeLoc = loc;
    return typeNode(node);
  };
  const expr = (node: IrExpr): boolean =>
    visitor.expr(node) && everyExprChild(node, expr, stmt) && type(node.type, node.loc);
  const stmt = (node: IrStmt): boolean => visitor.stmt(node) && everyStmtChild(node, expr, stmt);
  const entryLoc: SrcLoc = { file: mod.sourceFile, start: 0, end: 0 };
  for (const fn of mod.functions) {
    for (const param of fn.params) if (!type(param.type, fn.loc)) return false;
    if (!type(fn.returnType, fn.loc)) return false;
    for (const local of fn.locals) if (!type(local.type, local.source?.loc ?? fn.loc)) return false;
    for (const capture of fn.captures ?? []) if (!type(capture.type, fn.loc)) return false;
    for (const capture of fn.classCaptures ?? []) if (!type(capture.type, fn.loc)) return false;
    if (
      fn.generator !== undefined &&
      (!type(fn.generator.yieldT, fn.loc) ||
        !type(fn.generator.nextT, fn.loc) ||
        !type(fn.generator.resultType, fn.loc))
    )
      return false;
    for (const node of fn.body) if (!stmt(node)) return false;
  }
  for (const cls of mod.classes ?? []) {
    for (const capture of cls.localCaptures ?? []) if (!type(capture.type, cls.loc)) return false;
    for (const field of cls.fields) if (!type(field.type, cls.loc)) return false;
    if (cls.arrayElem !== undefined && !type(cls.arrayElem, cls.loc)) return false;
  }
  for (const global of mod.globals ?? [])
    if (!type(global.type, global.source?.loc ?? entryLoc)) return false;
  for (const record of mod.records ?? []) {
    for (const field of record.fields) if (!type(field.type, entryLoc)) return false;
    if (record.indexValue !== undefined && !type(record.indexValue, entryLoc)) return false;
  }
  for (const union of mod.unions ?? [])
    for (const arm of union.arms) if (!type(arm, entryLoc)) return false;
  return true;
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
  // The most common node kinds come first: the engine tests string cases
  // one after another, in source order.
  switch (node.kind) {
    case "varRef":
      return true;
    case "call":
      return everyExprOf(node.args, expr);
    case "dynFrom":
      return expr(node.value);
    case "strLit":
      return true;
    case "libCall":
      return everyExprOf(node.args, expr);
    case "dynCheck":
      return expr(node.value);
    case "strEq":
      return expr(node.left) && expr(node.right);
    case "fieldGet":
      return expr(node.obj);
    case "ternary":
      return expr(node.cond) && expr(node.then) && expr(node.else_);
    case "closure":
      return true;
    case "boolLit":
      return true;
    case "numLit":
      return true;
    case "unitLit":
      return true;
    case "seqExpr":
      return everyStmtOf(node.stmts, stmt) && expr(node.result);
    case "dynCall":
      return (
        expr(node.callee) &&
        (node.receiver === undefined || expr(node.receiver)) &&
        (node.calleeNameValue === undefined || expr(node.calleeNameValue)) &&
        everyExprOf(node.args, expr)
      );
    case "dynTest":
      return expr(node.value);
    case "dynScalarEq":
      return expr(node.left) && expr(node.right);
    case "upcast":
    case "viewOf":
    case "viewSource":
      return expr(node.value);
    case "bin":
      return expr(node.left) && expr(node.right);
    case "moduleNsRef":
      return true;
    case "unary":
      return expr(node.operand);
    case "incDec":
      return true;
    case "fieldIncDec":
      return expr(node.obj);
    case "assignExpr":
      return expr(node.value);
    case "toBool":
      return expr(node.operand);
    case "logical":
      return expr(node.left) && expr(node.right);
    case "strConcat":
      return expr(node.left) && expr(node.right);
    case "strCmp":
      return expr(node.left) && expr(node.right);
    case "toString":
      return expr(node.operand);
    case "nullish":
      return expr(node.left) && expr(node.right);
    case "orDefault":
      return expr(node.left) && expr(node.right);
    case "optChain":
      return expr(node.receiver) && expr(node.body);
    case "chainRecv":
      return true;
    case "strIntrinsic":
      return expr(node.receiver) && everyExprOf(node.args, expr);
    case "regexLit":
      return true;
    case "templateStrings":
      return true;
    case "regexIntrinsic":
      return expr(node.receiver) && everyExprOf(node.args, expr);
    case "arrayLit":
      return everyExprOf(node.elems, expr);
    case "arrayNewLen":
      return expr(node.length);
    case "arrayGet":
      return expr(node.arr) && expr(node.index);
    case "arrayHas":
      return expr(node.arr) && expr(node.index);
    case "arrayState":
      return expr(node.arr) && expr(node.index);
    case "constCell":
      return expr(node.index);
    case "arrIntrinsic":
      return expr(node.receiver) && everyExprOf(node.args, expr);
    case "bytesNew":
      return node.source === null || expr(node.source);
    case "bytesIntrinsic":
      return expr(node.receiver) && everyExprOf(node.args, expr);
    case "mapNew":
      return node.seed === undefined || everyEntry(node.seed, expr);
    case "mapIntrinsic":
      return expr(node.receiver) && everyExprOf(node.args, expr);
    case "setNew":
      return node.seed === undefined || expr(node.seed);
    case "setIntrinsic":
      return expr(node.receiver) && everyExprOf(node.args, expr);
    case "ffiCall":
      return everyExprOf(node.args, expr);
    case "callValue":
      return (
        expr(node.callee) &&
        (node.receiver === undefined || expr(node.receiver)) &&
        everyExprOf(node.args, expr)
      );
    case "selfRef":
      return true;
    case "yieldExpr":
      return node.value === null || expr(node.value);
    case "genResume":
      return expr(node.gen) && (node.arg === null || expr(node.arg));
    case "awaitExpr":
      return expr(node.value);
    case "awaitUnionExpr":
      return expr(node.value);
    case "newPromise":
      return expr(node.executor);
    case "promiseWithResolvers":
      return true;
    case "new":
      return everyExprOf(node.args, expr);
    case "classRef":
      return true;
    case "newValue":
      return expr(node.callee) && everyExprOf(node.args, expr);
    case "instanceOfValue":
      return expr(node.value) && expr(node.classValue);
    case "promiseVoidWiden":
      return expr(node.value);
    case "downcast":
      return expr(node.value);
    case "instanceOf":
      return expr(node.value);
    case "virtualCall":
      return everyExprOf(node.args, expr);
    case "recordLit":
      return everyValue(node.fields, expr);
    case "recordClone":
      return expr(node.source) && everyValue(node.overrides, expr);
    case "recordGet":
      return expr(node.obj);
    case "recordKeyGet":
      return expr(node.obj) && expr(node.key);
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
    case "dynHasKey":
      return expr(node.value);
    case "dynDestrCheck":
      return expr(node.value);
    case "dynIterN":
      return expr(node.value);
    case "recordOvfKeys":
      return expr(node.obj);
    case "recordOvfHas":
      return expr(node.obj) && expr(node.key);
    case "recordNullProto":
      return expr(node.obj);
    case "recordHas":
      return expr(node.obj);
    case "fieldAbsent":
      return true;
    case "unionWrap":
      return expr(node.value);
    case "unionRetype":
      return expr(node.value);
    case "arrayRetype":
      return expr(node.value);
    case "unionFuncEq":
      return expr(node.union) && expr(node.func);
    case "caughtTest":
      return expr(node.value);
    case "caughtNarrow":
      return expr(node.value);
    case "caughtCheck":
      return expr(node.value);
    case "caughtToDyn":
      return expr(node.value);
    case "unionNarrow":
      return expr(node.value);
    case "unionDisc":
      return expr(node.value);
    case "unionKeyGet":
      return expr(node.key) && expr(node.value);
    case "unionIsTag":
      return expr(node.value);
    case "unionEq":
      return expr(node.left) && expr(node.right);
    case "intrinsic":
      return everyExprOf(node.args, expr);
    case "jsonStringify":
      return expr(node.value);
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
  // The most common node kinds come first: the engine tests string cases
  // one after another, in source order.
  switch (node.kind) {
    case "varRef":
      return node;
    case "call": {
      list = mapExprOf(node.args, expr);
      if (keptExprList(list, node.args)) return node;
      return { ...node, args: list };
    }
    case "dynFrom": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "strLit":
      return node;
    case "libCall": {
      list = mapExprOf(node.args, expr);
      if (keptExprList(list, node.args)) return node;
      return { ...node, args: list };
    }
    case "dynCheck": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      const rebuilt: IrExpr = { ...node, value: a };
      if (recordLiteralRebuilt !== null) recordLiteralRebuilt(node, rebuilt);
      return rebuilt;
    }
    case "strEq": {
      a = expr(node.left);
      b = expr(node.right);
      if (keptExpr2(a, node.left, b, node.right)) return node;
      return { ...node, left: a, right: b };
    }
    case "fieldGet": {
      a = expr(node.obj);
      if (keptExpr(a, node.obj)) return node;
      return { ...node, obj: a };
    }
    case "ternary": {
      a = expr(node.cond);
      b = expr(node.then);
      c = expr(node.else_);
      if (keptExpr3(a, node.cond, b, node.then, c, node.else_)) return node;
      return { ...node, cond: a, then: b, else_: c };
    }
    case "closure":
      return node;
    case "boolLit":
      return node;
    case "numLit":
      return node;
    case "unitLit":
      return node;
    case "seqExpr": {
      block = mapStmtOf(node.stmts, stmt);
      a = expr(node.result);
      if (keptExprAndStmts(a, node.result, block, node.stmts)) return node;
      return { ...node, stmts: block, result: a };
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
    case "dynTest": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "dynScalarEq": {
      a = expr(node.left);
      b = expr(node.right);
      if (keptExpr2(a, node.left, b, node.right)) return node;
      return { ...node, left: a, right: b };
    }
    case "upcast":
    case "viewOf":
    case "viewSource": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "bin": {
      a = expr(node.left);
      b = expr(node.right);
      if (keptExpr2(a, node.left, b, node.right)) return node;
      return { ...node, left: a, right: b };
    }
    case "moduleNsRef":
      return node;
    case "unary": {
      a = expr(node.operand);
      if (keptExpr(a, node.operand)) return node;
      return { ...node, operand: a };
    }
    case "incDec":
      return node;
    case "fieldIncDec": {
      a = expr(node.obj);
      if (keptExpr(a, node.obj)) return node;
      return { ...node, obj: a };
    }
    case "assignExpr": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "toBool": {
      a = expr(node.operand);
      if (keptExpr(a, node.operand)) return node;
      return { ...node, operand: a };
    }
    case "logical": {
      a = expr(node.left);
      b = expr(node.right);
      if (keptExpr2(a, node.left, b, node.right)) return node;
      return { ...node, left: a, right: b };
    }
    case "strConcat": {
      a = expr(node.left);
      b = expr(node.right);
      if (keptExpr2(a, node.left, b, node.right)) return node;
      return { ...node, left: a, right: b };
    }
    case "strCmp": {
      a = expr(node.left);
      b = expr(node.right);
      if (keptExpr2(a, node.left, b, node.right)) return node;
      return { ...node, left: a, right: b };
    }
    case "toString": {
      a = expr(node.operand);
      if (keptExpr(a, node.operand)) return node;
      return { ...node, operand: a };
    }
    case "nullish": {
      a = expr(node.left);
      b = expr(node.right);
      if (keptExpr2(a, node.left, b, node.right)) return node;
      return { ...node, left: a, right: b };
    }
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
    case "chainRecv":
      return node;
    case "strIntrinsic": {
      a = expr(node.receiver);
      list = mapExprOf(node.args, expr);
      if (keptExprAndList(a, node.receiver, list, node.args)) return node;
      return { ...node, receiver: a, args: list };
    }
    case "regexLit":
      return node;
    case "templateStrings":
      return node;
    case "regexIntrinsic": {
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
    case "arrayNewLen": {
      a = expr(node.length);
      if (keptExpr(a, node.length)) return node;
      return { ...node, length: a };
    }
    case "arrayGet": {
      a = expr(node.arr);
      b = expr(node.index);
      if (keptExpr2(a, node.arr, b, node.index)) return node;
      return { ...node, arr: a, index: b };
    }
    case "arrayHas": {
      a = expr(node.arr);
      b = expr(node.index);
      if (keptExpr2(a, node.arr, b, node.index)) return node;
      return { ...node, arr: a, index: b };
    }
    case "arrayState": {
      a = expr(node.arr);
      b = expr(node.index);
      if (keptExpr2(a, node.arr, b, node.index)) return node;
      return { ...node, arr: a, index: b };
    }
    case "constCell": {
      a = expr(node.index);
      if (keptExpr(a, node.index)) return node;
      return { ...node, index: a };
    }
    case "arrIntrinsic": {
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
    case "bytesIntrinsic": {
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
    case "mapIntrinsic": {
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
    case "setIntrinsic": {
      a = expr(node.receiver);
      list = mapExprOf(node.args, expr);
      if (keptExprAndList(a, node.receiver, list, node.args)) return node;
      return { ...node, receiver: a, args: list };
    }
    case "ffiCall": {
      list = mapExprOf(node.args, expr);
      if (keptExprList(list, node.args)) return node;
      return { ...node, args: list };
    }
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
    case "selfRef":
      return node;
    case "yieldExpr": {
      orNull = node.value === null ? null : expr(node.value);
      if (keptExpr(orNull, node.value)) return node;
      return { ...node, value: orNull };
    }
    case "genResume": {
      a = expr(node.gen);
      orNull = node.arg === null ? null : expr(node.arg);
      if (keptExpr2(a, node.gen, orNull, node.arg)) return node;
      return { ...node, gen: a, arg: orNull };
    }
    case "awaitExpr": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "awaitUnionExpr": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "newPromise": {
      a = expr(node.executor);
      if (keptExpr(a, node.executor)) return node;
      return { ...node, executor: a };
    }
    case "promiseWithResolvers":
      return node;
    case "new": {
      list = mapExprOf(node.args, expr);
      if (keptExprList(list, node.args)) return node;
      return { ...node, args: list };
    }
    case "classRef":
      return node;
    case "newValue": {
      a = expr(node.callee);
      list = mapExprOf(node.args, expr);
      if (keptExprAndList(a, node.callee, list, node.args)) return node;
      return { ...node, callee: a, args: list };
    }
    case "instanceOfValue": {
      a = expr(node.value);
      b = expr(node.classValue);
      if (keptExpr2(a, node.value, b, node.classValue)) return node;
      return { ...node, value: a, classValue: b };
    }
    case "promiseVoidWiden": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "downcast": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "instanceOf": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "virtualCall": {
      list = mapExprOf(node.args, expr);
      if (keptExprList(list, node.args)) return node;
      return { ...node, args: list };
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
    case "recordGet": {
      a = expr(node.obj);
      if (keptExpr(a, node.obj)) return node;
      return { ...node, obj: a };
    }
    case "recordKeyGet": {
      a = expr(node.obj);
      b = expr(node.key);
      if (keptExpr2(a, node.obj, b, node.key)) return node;
      return { ...node, obj: a, key: b };
    }
    case "dynInvoke": {
      a = expr(node.recv);
      optional = node.calleeNameValue === undefined ? undefined : expr(node.calleeNameValue);
      list = mapExprOf(node.args, expr);
      if (keptExpr2AndList(a, node.recv, optional, node.calleeNameValue, list, node.args)) return node;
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
    case "dynHasKey": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "dynDestrCheck": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "dynIterN": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "recordOvfKeys": {
      a = expr(node.obj);
      if (keptExpr(a, node.obj)) return node;
      return { ...node, obj: a };
    }
    case "recordOvfHas": {
      a = expr(node.obj);
      b = expr(node.key);
      if (keptExpr2(a, node.obj, b, node.key)) return node;
      return { ...node, obj: a, key: b };
    }
    case "recordNullProto": {
      a = expr(node.obj);
      if (keptExpr(a, node.obj)) return node;
      return { ...node, obj: a };
    }
    case "recordHas": {
      a = expr(node.obj);
      if (keptExpr(a, node.obj)) return node;
      return { ...node, obj: a };
    }
    case "fieldAbsent":
      return node;
    case "unionWrap": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "unionRetype": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "arrayRetype": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "unionFuncEq": {
      a = expr(node.union);
      b = expr(node.func);
      if (keptExpr2(a, node.union, b, node.func)) return node;
      return { ...node, union: a, func: b };
    }
    case "caughtTest": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "caughtNarrow": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "caughtCheck": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "caughtToDyn": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "unionNarrow": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "unionDisc": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "unionKeyGet": {
      a = expr(node.key);
      b = expr(node.value);
      if (keptExpr2(a, node.key, b, node.value)) return node;
      return { ...node, key: a, value: b };
    }
    case "unionIsTag": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "unionEq": {
      a = expr(node.left);
      b = expr(node.right);
      if (keptExpr2(a, node.left, b, node.right)) return node;
      return { ...node, left: a, right: b };
    }
    case "intrinsic": {
      list = mapExprOf(node.args, expr);
      if (keptExprList(list, node.args)) return node;
      return { ...node, args: list };
    }
    case "jsonStringify": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
  }
  node satisfies never;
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
  // The most common node kinds come first: the engine tests string cases
  // one after another, in source order.
  switch (node.kind) {
    case "return": {
      orNull = node.value === null ? null : expr(node.value);
      if (keptExpr(orNull, node.value)) return node;
      return { ...node, value: orNull };
    }
    case "if": {
      a = expr(node.cond);
      block = mapStmtOf(node.then, stmt);
      block2 = node.else_ === null ? null : mapStmtOf(node.else_, stmt);
      if (keptExprAndStmts2(a, node.cond, block, node.then, block2, node.else_)) return node;
      return { ...node, cond: a, then: block, else_: block2 };
    }
    case "varDecl": {
      orNull = node.init === null ? null : expr(node.init);
      if (keptExpr(orNull, node.init)) return node;
      return { ...node, init: orNull };
    }
    case "exprStmt": {
      a = expr(node.expr);
      if (keptExpr(a, node.expr)) return node;
      return { ...node, expr: a };
    }
    case "assign": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "block": {
      block = mapStmtOf(node.body, stmt);
      if (keptStmtList(block, node.body)) return node;
      return { ...node, body: block };
    }
    case "fieldSet": {
      a = expr(node.obj);
      b = expr(node.value);
      if (keptExpr2(a, node.obj, b, node.value)) return node;
      return { ...node, obj: a, value: b };
    }
    case "while": {
      a = expr(node.cond);
      block = mapStmtOf(node.body, stmt);
      if (keptExprAndStmts(a, node.cond, block, node.body)) return node;
      return { ...node, cond: a, body: block };
    }
    case "doWhile": {
      block = mapStmtOf(node.body, stmt);
      a = expr(node.cond);
      if (keptExprAndStmts(a, node.cond, block, node.body)) return node;
      return { ...node, body: block, cond: a };
    }
    case "switch": {
      a = expr(node.disc);
      const cases = mapCases(node.cases, expr, stmt);
      if (shareUnchanged && a === node.disc && cases === node.cases) return node;
      return { ...node, disc: a, cases };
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
    case "arraySetUndefined": {
      a = expr(node.arr);
      b = expr(node.index);
      if (keptExpr2(a, node.arr, b, node.index)) return node;
      return { ...node, arr: a, index: b };
    }
    case "arrayDelete": {
      a = expr(node.arr);
      b = expr(node.index);
      if (keptExpr2(a, node.arr, b, node.index)) return node;
      return { ...node, arr: a, index: b };
    }
    case "bytesSet": {
      a = expr(node.arr);
      b = expr(node.index);
      c = expr(node.value);
      if (keptExpr3(a, node.arr, b, node.index, c, node.value)) return node;
      return { ...node, arr: a, index: b, value: c };
    }
    case "forOf": {
      a = expr(node.iterable);
      block = mapStmtOf(node.body, stmt);
      if (keptExprAndStmts(a, node.iterable, block, node.body)) return node;
      return { ...node, iterable: a, body: block };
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
    case "break":
      return node;
    case "continue":
      return node;
    case "throw": {
      a = expr(node.value);
      if (keptExpr(a, node.value)) return node;
      return { ...node, value: a };
    }
    case "runtimeFence":
      return node;
    case "genBindBarrier":
      return node;
    case "rethrow":
      return node;
    case "tryCatch": {
      block = mapStmtOf(node.tryBody, stmt);
      block2 = node.catchBody === null ? null : mapStmtOf(node.catchBody, stmt);
      block3 = node.finallyBody === null ? null : mapStmtOf(node.finallyBody, stmt);
      if (keptStmts3(block, node.tryBody, block2, node.catchBody, block3, node.finallyBody)) return node;
      return { ...node, tryBody: block, catchBody: block2, finallyBody: block3 };
    }
  }
  node satisfies never;
  throw new Error("unhandled IR node");
}

/** Preorder traversal. A false predicate stops the complete walk. */
function traversal(visitor: IrVisitor): IrVisitor {
  // Allocate the mutually recursive callbacks once per walk. Creating them
  // at every node makes native traversals allocate and retain their captures
  // in proportion to the tree size, even when the visitor only reads it.
  const expr = (node: IrExpr): boolean => visitor.expr(node) && everyExprChild(node, expr, stmt);
  const stmt = (node: IrStmt): boolean => visitor.stmt(node) && everyStmtChild(node, expr, stmt);
  return { expr, stmt };
}

export function everyExpr(node: IrExpr, visitor: IrVisitor): boolean {
  return traversal(visitor).expr(node);
}

export function everyStmt(node: IrStmt, visitor: IrVisitor): boolean {
  return traversal(visitor).stmt(node);
}

export function everyStmtList(body: IrStmt[], visitor: IrVisitor): boolean {
  return body.every(traversal(visitor).stmt);
}

/** Preorder rewrite: traverse the replacement's children, never mutate
 * the input tree, and leave type/loc/label metadata to the caller. */
function transformation(transform: IrTransform): IrTransform {
  const expr = (node: IrExpr): IrExpr => mapExprChildren(transform.expr(node), expr, stmt);
  const stmt = (node: IrStmt): IrStmt => mapStmtChildren(transform.stmt(node), expr, stmt);
  return { expr, stmt };
}

export function transformExpr(node: IrExpr, transform: IrTransform): IrExpr {
  return transformation(transform).expr(node);
}

export function transformStmt(node: IrStmt, transform: IrTransform): IrStmt {
  return transformation(transform).stmt(node);
}

export function transformStmtList(body: IrStmt[], transform: IrTransform): IrStmt[] {
  // A rewrite that touches nothing returns the list itself, so the caller's
  // body (and any summary validated against its identity) stays as it was.
  return mapStmtOf(body, transformation(transform).stmt);
}
