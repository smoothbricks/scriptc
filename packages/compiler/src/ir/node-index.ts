/* One walk over a module's function bodies, recorded for analyses that
 * only collect facts from nodes of a few kinds. Each such analysis used to
 * walk every body itself; reading the recorded kind codes instead visits
 * the same nodes in the same order without recursing through the tree. */
import { InternalCompilerError } from "../errors.js";
import type { IrExpr, IrFunction, IrModule, IrStmt, IrType } from "./ir.js";
import { everyStmtList, everyTypeChild } from "./traverse.js";

/** An expression or statement kind. The two sets of kinds are disjoint. */
export type IrNodeKind = IrExpr["kind"] | IrStmt["kind"];

/** The kinds other than `varRef` whose nodes name a local in `localId`:
 * the declarations and writes of a local. */
type LocalBindingKind = Exclude<Extract<IrExpr | IrStmt, { localId: string }>["kind"], "varRef">;
// Typed as a record so that a new kind with a `localId` must be listed.
const LOCAL_BINDINGS: Record<LocalBindingKind, true> = {
  varDecl: true,
  assign: true,
  forOf: true,
  rethrow: true,
  incDec: true,
  assignExpr: true,
};
export const LOCAL_BINDING_KINDS: readonly IrNodeKind[] = Object.keys(
  LOCAL_BINDINGS,
) as LocalBindingKind[];

/** The code of a kind no node has: it matches no recorded node. */
const ABSENT = 255;

/** Number of `IrExpr` kinds: codes `[0, EXPR_KIND_COUNT)` are expressions and
 * codes `[EXPR_KIND_COUNT, TOTAL_KIND_COUNT)` are statements. */
const EXPR_KIND_COUNT = 100;
const TOTAL_KIND_COUNT = 127;
/** Number of 32-bit words per function's kind-present bitset (`4 * 32 = 128 >= 127`). */
const PRESENT_WORDS = 4;

/** Compile-time exhaustiveness witness for `irExprKindCode`: adding a new
 * `IrExpr` variant fails type-checking here so the static code switches
 * below cannot drift out of sync with `ir.ts`. */
const EXPR_KIND_CODES = {
  varRef: 0,
  viewOf: 1,
  viewSource: 2,
  virtualCall: 3,
  call: 4,
  closure: 5,
  chainRecv: 6,
  classRef: 7,
  callValue: 8,
  constCell: 9,
  caughtTest: 10,
  caughtNarrow: 11,
  caughtCheck: 12,
  caughtToDyn: 13,
  dynFrom: 14,
  dynCheck: 15,
  dynTest: 16,
  downcast: 17,
  dynHasKey: 18,
  dynDestrCheck: 19,
  dynIterN: 20,
  dynCall: 21,
  dynScalarEq: 22,
  dynInvoke: 23,
  dynArrLit: 24,
  dynObjLit: 25,
  dynKeyGet: 26,
  strLit: 27,
  selfRef: 28,
  strEq: 29,
  strConcat: 30,
  strCmp: 31,
  seqExpr: 32,
  strIntrinsic: 33,
  setIntrinsic: 34,
  setNew: 35,
  libCall: 36,
  logical: 37,
  fieldGet: 38,
  fieldIncDec: 39,
  ffiCall: 40,
  fieldAbsent: 41,
  recordGet: 42,
  recordOvfKeys: 43,
  recordNullProto: 44,
  recordHas: 45,
  recordLit: 46,
  recordClone: 47,
  recordKeyGet: 48,
  recordOvfHas: 49,
  regexLit: 50,
  regexIntrinsic: 51,
  unitLit: 52,
  upcast: 53,
  unionWrap: 54,
  unionRetype: 55,
  unionNarrow: 56,
  unionDisc: 57,
  unionIsTag: 58,
  unary: 59,
  unionFuncEq: 60,
  unionKeyGet: 61,
  unionEq: 62,
  arrayGet: 63,
  arrayHas: 64,
  arrayState: 65,
  arrIntrinsic: 66,
  arrayLit: 67,
  assignExpr: 68,
  awaitExpr: 69,
  awaitUnionExpr: 70,
  arrayNewLen: 71,
  arrayRetype: 72,
  boolLit: 73,
  bin: 74,
  bytesIntrinsic: 75,
  bytesNew: 76,
  ternary: 77,
  toBool: 78,
  toString: 79,
  templateStrings: 80,
  numLit: 81,
  nullish: 82,
  new: 83,
  newValue: 84,
  newPromise: 85,
  intrinsic: 86,
  incDec: 87,
  instanceOf: 88,
  instanceOfValue: 89,
  moduleNsRef: 90,
  mapIntrinsic: 91,
  mapNew: 92,
  orDefault: 93,
  optChain: 94,
  promiseWithResolvers: 95,
  promiseVoidWiden: 96,
  genResume: 97,
  jsonStringify: 98,
  yieldExpr: 99,
} as const satisfies Record<IrExpr["kind"], number>;

/** Compile-time exhaustiveness witness for `irStmtKindCode`. */
const STMT_KIND_CODES = {
  return: 100,
  recordSet: 101,
  recordKeySet: 102,
  recordKeyDelete: 103,
  runtimeFence: 104,
  rethrow: 105,
  if: 106,
  varDecl: 107,
  exprStmt: 108,
  assign: 109,
  arraySet: 110,
  arraySetLength: 111,
  arraySetUndefined: 112,
  arrayDelete: 113,
  block: 114,
  break: 115,
  bytesSet: 116,
  fieldSet: 117,
  for: 118,
  forOf: 119,
  while: 120,
  doWhile: 121,
  switch: 122,
  continue: 123,
  throw: 124,
  tryCatch: 125,
  genBindBarrier: 126,
} as const satisfies Record<IrStmt["kind"], number>;

/** Indexed by static kind code `[0, TOTAL_KIND_COUNT)`. */
const KIND_NAMES: readonly IrNodeKind[] = [
  ...(Object.keys(EXPR_KIND_CODES) as IrExpr["kind"][]),
  ...(Object.keys(STMT_KIND_CODES) as IrStmt["kind"][]),
];

/** Static compile-time kind code for an `IrExpr["kind"]` (`0..99`, zero Map lookups). */
export function irExprKindCode(kind: IrExpr["kind"]): number {
  switch (kind.charCodeAt(0)) {
    case 118 /* v */:
      switch (kind) {
        case "varRef":
          return 0;
        case "viewOf":
          return 1;
        case "viewSource":
          return 2;
        case "virtualCall":
          return 3;
      }
      break;
    case 99 /* c */:
      switch (kind) {
        case "call":
          return 4;
        case "closure":
          return 5;
        case "chainRecv":
          return 6;
        case "classRef":
          return 7;
        case "callValue":
          return 8;
        case "constCell":
          return 9;
        case "caughtTest":
          return 10;
        case "caughtNarrow":
          return 11;
        case "caughtCheck":
          return 12;
        case "caughtToDyn":
          return 13;
      }
      break;
    case 100 /* d */:
      switch (kind) {
        case "dynFrom":
          return 14;
        case "dynCheck":
          return 15;
        case "dynTest":
          return 16;
        case "downcast":
          return 17;
        case "dynHasKey":
          return 18;
        case "dynDestrCheck":
          return 19;
        case "dynIterN":
          return 20;
        case "dynCall":
          return 21;
        case "dynScalarEq":
          return 22;
        case "dynInvoke":
          return 23;
        case "dynArrLit":
          return 24;
        case "dynObjLit":
          return 25;
        case "dynKeyGet":
          return 26;
      }
      break;
    case 115 /* s */:
      switch (kind) {
        case "strLit":
          return 27;
        case "selfRef":
          return 28;
        case "strEq":
          return 29;
        case "strConcat":
          return 30;
        case "strCmp":
          return 31;
        case "seqExpr":
          return 32;
        case "strIntrinsic":
          return 33;
        case "setIntrinsic":
          return 34;
        case "setNew":
          return 35;
      }
      break;
    case 108 /* l */:
      switch (kind) {
        case "libCall":
          return 36;
        case "logical":
          return 37;
      }
      break;
    case 102 /* f */:
      switch (kind) {
        case "fieldGet":
          return 38;
        case "fieldIncDec":
          return 39;
        case "ffiCall":
          return 40;
        case "fieldAbsent":
          return 41;
      }
      break;
    case 114 /* r */:
      switch (kind) {
        case "recordGet":
          return 42;
        case "recordOvfKeys":
          return 43;
        case "recordNullProto":
          return 44;
        case "recordHas":
          return 45;
        case "recordLit":
          return 46;
        case "recordClone":
          return 47;
        case "recordKeyGet":
          return 48;
        case "recordOvfHas":
          return 49;
        case "regexLit":
          return 50;
        case "regexIntrinsic":
          return 51;
      }
      break;
    case 117 /* u */:
      switch (kind) {
        case "unitLit":
          return 52;
        case "upcast":
          return 53;
        case "unionWrap":
          return 54;
        case "unionRetype":
          return 55;
        case "unionNarrow":
          return 56;
        case "unionDisc":
          return 57;
        case "unionIsTag":
          return 58;
        case "unary":
          return 59;
        case "unionFuncEq":
          return 60;
        case "unionKeyGet":
          return 61;
        case "unionEq":
          return 62;
      }
      break;
    case 97 /* a */:
      switch (kind) {
        case "arrayGet":
          return 63;
        case "arrayHas":
          return 64;
        case "arrayState":
          return 65;
        case "arrIntrinsic":
          return 66;
        case "arrayLit":
          return 67;
        case "assignExpr":
          return 68;
        case "awaitExpr":
          return 69;
        case "awaitUnionExpr":
          return 70;
        case "arrayNewLen":
          return 71;
        case "arrayRetype":
          return 72;
      }
      break;
    case 98 /* b */:
      switch (kind) {
        case "boolLit":
          return 73;
        case "bin":
          return 74;
        case "bytesIntrinsic":
          return 75;
        case "bytesNew":
          return 76;
      }
      break;
    case 116 /* t */:
      switch (kind) {
        case "ternary":
          return 77;
        case "toBool":
          return 78;
        case "toString":
          return 79;
        case "templateStrings":
          return 80;
      }
      break;
    case 110 /* n */:
      switch (kind) {
        case "numLit":
          return 81;
        case "nullish":
          return 82;
        case "new":
          return 83;
        case "newValue":
          return 84;
        case "newPromise":
          return 85;
      }
      break;
    case 105 /* i */:
      switch (kind) {
        case "intrinsic":
          return 86;
        case "incDec":
          return 87;
        case "instanceOf":
          return 88;
        case "instanceOfValue":
          return 89;
      }
      break;
    case 109 /* m */:
      switch (kind) {
        case "moduleNsRef":
          return 90;
        case "mapIntrinsic":
          return 91;
        case "mapNew":
          return 92;
      }
      break;
    case 111 /* o */:
      switch (kind) {
        case "orDefault":
          return 93;
        case "optChain":
          return 94;
      }
      break;
    case 112 /* p */:
      switch (kind) {
        case "promiseWithResolvers":
          return 95;
        case "promiseVoidWiden":
          return 96;
      }
      break;
    case 103 /* g */:
      if (kind === "genResume") return 97;
      break;
    case 106 /* j */:
      if (kind === "jsonStringify") return 98;
      break;
    case 121 /* y */:
      if (kind === "yieldExpr") return 99;
      break;
  }
  return ABSENT;
}

/** Static compile-time kind code for an `IrStmt["kind"]` (`100..126`, zero Map lookups). */
export function irStmtKindCode(kind: IrStmt["kind"]): number {
  switch (kind.charCodeAt(0)) {
    case 114 /* r */:
      switch (kind) {
        case "return":
          return 100;
        case "recordSet":
          return 101;
        case "recordKeySet":
          return 102;
        case "recordKeyDelete":
          return 103;
        case "runtimeFence":
          return 104;
        case "rethrow":
          return 105;
      }
      break;
    case 105 /* i */:
      if (kind === "if") return 106;
      break;
    case 118 /* v */:
      if (kind === "varDecl") return 107;
      break;
    case 101 /* e */:
      if (kind === "exprStmt") return 108;
      break;
    case 97 /* a */:
      switch (kind) {
        case "assign":
          return 109;
        case "arraySet":
          return 110;
        case "arraySetLength":
          return 111;
        case "arraySetUndefined":
          return 112;
        case "arrayDelete":
          return 113;
      }
      break;
    case 98 /* b */:
      switch (kind) {
        case "block":
          return 114;
        case "break":
          return 115;
        case "bytesSet":
          return 116;
      }
      break;
    case 102 /* f */:
      switch (kind) {
        case "fieldSet":
          return 117;
        case "for":
          return 118;
        case "forOf":
          return 119;
      }
      break;
    case 119 /* w */:
      if (kind === "while") return 120;
      break;
    case 100 /* d */:
      if (kind === "doWhile") return 121;
      break;
    case 115 /* s */:
      if (kind === "switch") return 122;
      break;
    case 99 /* c */:
      if (kind === "continue") return 123;
      break;
    case 116 /* t */:
      switch (kind) {
        case "throw":
          return 124;
        case "tryCatch":
          return 125;
      }
      break;
    case 103 /* g */:
      if (kind === "genBindBarrier") return 126;
      break;
  }
  return ABSENT;
}

/** Static compile-time kind code for any `IrExpr["kind"] | IrStmt["kind"]`
 * (or `ABSENT` if unknown). Zero Map lookups. */
export function irKindCode(kind: string): number {
  const expr = irExprKindCode(kind as IrExpr["kind"]);
  if (expr !== ABSENT) return expr;
  return irStmtKindCode(kind as IrStmt["kind"]);
}

/** One immutable segment of walked function bodies.
 *
 * Expressions and statements live in separate typed arrays (`exprNodes` and
 * `stmtNodes`) rather than a combined `(IrExpr | IrStmt)[]` array so native
 * self-compilation never retags/releases every node through a 125-arm union.
 * Incremental `new IrNodeIndex(next, previous)` builds a tiny new segment
 * for only the rewritten functions and shares unchanged functions' segments
 * by pointer in O(changed functions). */
interface NodeSegment {
  readonly exprNodes: IrExpr[];
  readonly stmtNodes: IrStmt[];
  /** Static kind code per node in walk order. */
  readonly codes: Uint8Array;
  /** Index into `exprNodes` (if code < EXPR_KIND_COUNT) or `stmtNodes` (otherwise). */
  readonly slots: Int32Array;
  /** Compact CSR index of node positions grouped by static kind code. */
  readonly kindStarts: Int32Array;
  readonly kindPositions: Int32Array;
}

const EMPTY_SEGMENT: NodeSegment = {
  exprNodes: [],
  stmtNodes: [],
  codes: new Uint8Array(0),
  slots: new Int32Array(0),
  kindStarts: new Int32Array(TOTAL_KIND_COUNT + 1),
  kindPositions: new Int32Array(0),
};

/** Cached per-`IrFunction` slice inside an immutable `NodeSegment`.
 * Reused across cold `new IrNodeIndex(mod)` constructions only when `fn.body`
 * has the exact same array reference, length, and boundary statements so
 * in-place body mutations can never see stale data. */
interface CachedFnSlice {
  readonly bodyRef: readonly IrStmt[];
  readonly bodyLen: number;
  readonly firstStmt: IrStmt | undefined;
  readonly lastStmt: IrStmt | undefined;
  readonly seg: NodeSegment;
  readonly start: number;
  readonly end: number;
  readonly exprStart: number;
  readonly exprEnd: number;
  readonly stmtStart: number;
  readonly stmtEnd: number;
  readonly p0: number;
  readonly p1: number;
  readonly p2: number;
  readonly p3: number;
}

const CACHED_FN_SLICES_MAX = 65536;
const CACHED_MODULE_INDEXES_MAX = 64;

const cachedFnSlices = new Map<IrFunction, CachedFnSlice>();

/** Bitmask index for the most common leaf primitive `IrType` kinds so
 * `collectTypes()` skips `seenTypes.has(type)` hash lookups on >95% of
 * expressions while still emitting one representative of each primitive kind. */
function primitiveTypeBit(kind: IrType["kind"]): number {
  switch (kind) {
    case "f64":
      return 1 << 0;
    case "string":
      return 1 << 1;
    case "bool":
      return 1 << 2;
    case "void":
      return 1 << 3;
    case "undefinedT":
      return 1 << 4;
    case "nullT":
      return 1 << 5;
    case "i64":
      return 1 << 6;
    case "u64":
      return 1 << 7;
    case "dyn":
      return 1 << 8;
    case "jsval":
      return 1 << 9;
    case "bytes":
      return 1 << 10;
    case "bigint":
      return 1 << 11;
    case "regex":
      return 1 << 12;
    case "date":
      return 1 << 13;
    case "symbol":
      return 1 << 14;
    case "caught":
      return 1 << 15;
    default:
      return 0;
  }
}

/** Every expression and statement of each function body of a module, in
 * the order everyStmtList visits them (a node before its children), with
 * a static kind code per node and, per function, the set of kinds present.
 *
 * The bodies must not change while the index is in use. Its owner (the
 * LLVM emitter) builds one before the module passes run and one for each
 * later module; no pass rewrites a recorded body in place, and a function
 * a pass rewrote is a new object, which the passes after it walk. */
export class IrNodeIndex {
  private mod: IrModule;
  private typeList: IrType[] | undefined;
  /** Per function, the segment holding its recorded nodes. */
  private fnSeg: NodeSegment[];
  /** Per function, `[fnStart[f], fnEnd[f])` in `fnSeg[f].codes`/`slots`. */
  private fnStart: Int32Array;
  private fnEnd: Int32Array;
  /** Per function, `[fnExprStart[f], fnExprEnd[f])` in `fnSeg[f].exprNodes`. */
  private fnExprStart: Int32Array;
  private fnExprEnd: Int32Array;
  /** Per function, `[fnStmtStart[f], fnStmtEnd[f])` in `fnSeg[f].stmtNodes`. */
  private fnStmtStart: Int32Array;
  private fnStmtEnd: Int32Array;
  /** Non-null when all functions live in one contiguous segment in module order. */
  private singleSegment: NodeSegment | null;
  /** True when this index is cached or shared with another owner (e.g.
   * `nodeIndexFor`, `cloneForWorker`, or array-sharing construction), so
   * `updateFor` must allocate a fresh index rather than patching in place. */
  private shared = false;
  /** By function object: an analysis may see a rewritten copy of a
   * function under the same name, whose nodes are not recorded here. */
  private functionIndex = new Map<IrFunction, number>();
  /** Per function, four words of kind-present bits (128 bits for 127 kinds). */
  private present: Uint32Array;
  /** By the kind list (or excluded set) a scan was made from. Split by
   * concrete key type so `scr_pin` walks typed keys instead of `dyn` boxes. */
  private readonly listScans = new Map<readonly IrNodeKind[], IrKindScan>();
  private readonly exceptScans = new Map<ReadonlySet<string>, IrKindScan>();
  private expressionScan: IrKindScan | null = null;
  /** Reusable k-way merge scratch buffers (guarded by `merging` for re-entrancy). */
  private merging = false;
  private readonly mergeLo = new Int32Array(8);
  private readonly mergeLim = new Int32Array(8);
  private readonly mergePos = new Int32Array(8);
  private readonly mergeCode = new Uint8Array(8);

  /** With `previous`, an index of an earlier module, the functions both
   * modules hold share the segments `previous` recorded for them without
   * copying or re-walking. Unchanged functions also reuse cached immutable
   * `NodeSegment` slices across cold constructions. Only newly added or
   * rewritten functions are walked into a compact new segment. */
  constructor(mod: IrModule, previous?: IrNodeIndex, cloneFrom?: IrNodeIndex) {
    this.mod = mod;
    if (cloneFrom !== undefined) {
      if (cloneFrom === null) {
        // Unreachable guard for TypeScript narrowing.
      } else {
        cloneFrom.shared = true;
        this.shared = true;
        this.typeList = cloneFrom.typeList;
        this.fnSeg = cloneFrom.fnSeg;
        this.fnStart = cloneFrom.fnStart;
        this.fnEnd = cloneFrom.fnEnd;
        this.fnExprStart = cloneFrom.fnExprStart;
        this.fnExprEnd = cloneFrom.fnExprEnd;
        this.fnStmtStart = cloneFrom.fnStmtStart;
        this.fnStmtEnd = cloneFrom.fnStmtEnd;
        this.singleSegment = cloneFrom.singleSegment;
        this.functionIndex = cloneFrom.functionIndex;
        this.present = cloneFrom.present;
        return;
      }
    }
    const functions = mod.functions;
    // Fast path: when a pass only updated non-function module tables (globals,
    // classes, etc.) and left `mod.functions` untouched, share all function
    // tables directly in O(1).
    if (previous !== undefined && functions === previous.mod.functions) {
      previous.shared = true;
      this.shared = true;
      this.fnSeg = previous.fnSeg;
      this.fnStart = previous.fnStart;
      this.fnEnd = previous.fnEnd;
      this.fnExprStart = previous.fnExprStart;
      this.fnExprEnd = previous.fnExprEnd;
      this.fnStmtStart = previous.fnStmtStart;
      this.fnStmtEnd = previous.fnStmtEnd;
      this.singleSegment = previous.singleSegment;
      this.functionIndex = previous.functionIndex;
      this.present = previous.present;
      return;
    }

    const fnCount = functions.length;
    const fnSeg = new Array<NodeSegment>(fnCount);
    const fnStart = new Int32Array(fnCount);
    const fnEnd = new Int32Array(fnCount);
    const fnExprStart = new Int32Array(fnCount);
    const fnExprEnd = new Int32Array(fnCount);
    const fnStmtStart = new Int32Array(fnCount);
    const fnStmtEnd = new Int32Array(fnCount);
    const present = new Uint32Array(fnCount * PRESENT_WORDS);

    const exprNodes: IrExpr[] = [];
    const stmtNodes: IrStmt[] = [];
    let bufCap = previous === undefined ? 256 : 256;
    let codesBuf = new Uint8Array(bufCap);
    let slotsBuf = new Int32Array(bufCap);
    let newLen = 0;

    let currentPBase = 0;

    const pushCodeSlot = (code: number, slot: number): void => {
      if (newLen === bufCap) {
        const nextCap = bufCap * 2;
        const nextCodes = new Uint8Array(nextCap);
        nextCodes.set(codesBuf);
        const nextSlots = new Int32Array(nextCap);
        nextSlots.set(slotsBuf);
        codesBuf = nextCodes;
        slotsBuf = nextSlots;
        bufCap = nextCap;
      }
      codesBuf[newLen] = code;
      slotsBuf[newLen] = slot;
      newLen++;
    };

    // One shared recursive (walkExpr, walkStmt) pair across every walked
    // function avoids allocating a visitor object per function.
    const walkVisitor = {
      expr: (node: IrExpr): boolean => {
        const slot = exprNodes.length;
        exprNodes.push(node);
        const code = irExprKindCode(node.kind);
        pushCodeSlot(code, slot);
        present[currentPBase + (code >>> 5)]! |= 1 << (code & 31);
        return true;
      },
      stmt: (node: IrStmt): boolean => {
        const slot = stmtNodes.length;
        stmtNodes.push(node);
        const code = irStmtKindCode(node.kind);
        pushCodeSlot(code, slot);
        present[currentPBase + (code >>> 5)]! |= 1 << (code & 31);
        return true;
      },
    };

    const walkedFns: number[] = [];
    for (let f = 0; f < fnCount; f++) {
      const fn = functions[f]!;
      this.functionIndex.set(fn, f);
      const p = previous?.functionIndex.get(fn);
      if (p !== undefined) {
        fnSeg[f] = previous!.fnSeg[p]!;
        fnStart[f] = previous!.fnStart[p]!;
        fnEnd[f] = previous!.fnEnd[p]!;
        fnExprStart[f] = previous!.fnExprStart[p]!;
        fnExprEnd[f] = previous!.fnExprEnd[p]!;
        fnStmtStart[f] = previous!.fnStmtStart[p]!;
        fnStmtEnd[f] = previous!.fnStmtEnd[p]!;
        const prevPBase = p * PRESENT_WORDS;
        const curPBase = f * PRESENT_WORDS;
        present[curPBase] = previous!.present[prevPBase]!;
        present[curPBase + 1] = previous!.present[prevPBase + 1]!;
        present[curPBase + 2] = previous!.present[prevPBase + 2]!;
        present[curPBase + 3] = previous!.present[prevPBase + 3]!;
        continue;
      }
      const body = fn.body;
      const bodyLen = body.length;
      const cached = cachedFnSlices.get(fn);
      if (
        cached !== undefined &&
        cached.bodyRef === body &&
        cached.bodyLen === bodyLen &&
        (bodyLen === 0 || (cached.firstStmt === body[0] && cached.lastStmt === body[bodyLen - 1]))
      ) {
        fnSeg[f] = cached.seg;
        fnStart[f] = cached.start;
        fnEnd[f] = cached.end;
        fnExprStart[f] = cached.exprStart;
        fnExprEnd[f] = cached.exprEnd;
        fnStmtStart[f] = cached.stmtStart;
        fnStmtEnd[f] = cached.stmtEnd;
        const curPBase = f * PRESENT_WORDS;
        present[curPBase] = cached.p0;
        present[curPBase + 1] = cached.p1;
        present[curPBase + 2] = cached.p2;
        present[curPBase + 3] = cached.p3;
        continue;
      }
      if (walkedFns.length === 0 && previous === undefined && fnCount > 8) {
        // Grow initial scratch buffer once we know we are doing a cold walk.
        const initCap = Math.max(bufCap, (fnCount - f) * 32);
        if (initCap > bufCap) {
          codesBuf = new Uint8Array(initCap);
          slotsBuf = new Int32Array(initCap);
          bufCap = initCap;
        }
      }
      currentPBase = f * PRESENT_WORDS;
      fnStart[f] = newLen;
      fnExprStart[f] = exprNodes.length;
      fnStmtStart[f] = stmtNodes.length;
      everyStmtList(body, walkVisitor);
      fnEnd[f] = newLen;
      fnExprEnd[f] = exprNodes.length;
      fnStmtEnd[f] = stmtNodes.length;
      walkedFns.push(f);
    }

    let newSegment: NodeSegment | null = null;
    if (walkedFns.length > 0) {
      if (newLen === 0) {
        newSegment = EMPTY_SEGMENT;
      } else {
        const codes =
          bufCap > newLen * 2 ? codesBuf.slice(0, newLen) : codesBuf.subarray(0, newLen);
        const slots =
          bufCap > newLen * 2 ? slotsBuf.slice(0, newLen) : slotsBuf.subarray(0, newLen);
        const counts = new Int32Array(TOTAL_KIND_COUNT);
        for (let i = 0; i < newLen; i++) {
          const c = codes[i]!;
          counts[c] = counts[c]! + 1;
        }
        const kindStarts = new Int32Array(TOTAL_KIND_COUNT + 1);
        let offset = 0;
        for (let c = 0; c < TOTAL_KIND_COUNT; c++) {
          kindStarts[c] = offset;
          offset += counts[c]!;
          counts[c] = kindStarts[c]!;
        }
        kindStarts[TOTAL_KIND_COUNT] = offset;
        const kindPositions = new Int32Array(newLen);
        for (let i = 0; i < newLen; i++) {
          const c = codes[i]!;
          const at = counts[c]!;
          counts[c] = at + 1;
          kindPositions[at] = i;
        }
        newSegment = { exprNodes, stmtNodes, codes, slots, kindStarts, kindPositions };
      }
      for (let i = 0; i < walkedFns.length; i++) {
        const f = walkedFns[i]!;
        fnSeg[f] = newSegment;
        const fn = functions[f]!;
        const body = fn.body;
        const bodyLen = body.length;
        const pBase = f * PRESENT_WORDS;
        if (cachedFnSlices.size >= CACHED_FN_SLICES_MAX) cachedFnSlices.clear();
        cachedFnSlices.set(fn, {
          bodyRef: body,
          bodyLen,
          firstStmt: bodyLen > 0 ? body[0] : undefined,
          lastStmt: bodyLen > 0 ? body[bodyLen - 1] : undefined,
          seg: newSegment,
          start: fnStart[f]!,
          end: fnEnd[f]!,
          exprStart: fnExprStart[f]!,
          exprEnd: fnExprEnd[f]!,
          stmtStart: fnStmtStart[f]!,
          stmtEnd: fnStmtEnd[f]!,
          p0: present[pBase]!,
          p1: present[pBase + 1]!,
          p2: present[pBase + 2]!,
          p3: present[pBase + 3]!,
        });
      }
    }

    this.fnSeg = fnSeg;
    this.fnStart = fnStart;
    this.fnEnd = fnEnd;
    this.fnExprStart = fnExprStart;
    this.fnExprEnd = fnExprEnd;
    this.fnStmtStart = fnStmtStart;
    this.fnStmtEnd = fnStmtEnd;
    this.present = present;
    if (walkedFns.length === fnCount) {
      this.singleSegment = newSegment ?? EMPTY_SEGMENT;
    } else if (walkedFns.length === 0 && fnCount > 0) {
      const seg0 = fnSeg[0]!;
      let contiguous =
        fnStart[0] === 0 &&
        fnExprStart[0] === 0 &&
        fnEnd[fnCount - 1] === seg0.codes.length &&
        fnExprEnd[fnCount - 1] === seg0.exprNodes.length;
      if (contiguous) {
        for (let f = 1; f < fnCount; f++) {
          if (
            fnSeg[f] !== seg0 ||
            fnStart[f] !== fnEnd[f - 1] ||
            fnExprStart[f] !== fnExprEnd[f - 1]
          ) {
            contiguous = false;
            break;
          }
        }
      }
      this.singleSegment = contiguous ? seg0 : null;
    } else {
      this.singleSegment = null;
    }
  }

  /** Marks this index as shared so `updateFor` never mutates it in place. */
  markShared(): void {
    this.shared = true;
  }

  /** Returns an exclusively owned (`!shared`) copy of this index whose
   * per-function tables can be patched in place by `updateFor` without
   * mutating the original shared index or re-walking any function bodies. */
  cloneUnshared(): IrNodeIndex {
    if (!this.shared) return this;
    const copy = new IrNodeIndex(this.mod, undefined, this);
    copy.shared = false;
    copy.fnSeg = this.fnSeg.slice();
    copy.fnStart = this.fnStart.slice();
    copy.fnEnd = this.fnEnd.slice();
    copy.fnExprStart = this.fnExprStart.slice();
    copy.fnExprEnd = this.fnExprEnd.slice();
    copy.fnStmtStart = this.fnStmtStart.slice();
    copy.fnStmtEnd = this.fnStmtEnd.slice();
    copy.present = this.present.slice();
    const fnMap = new Map<IrFunction, number>();
    for (const [k, v] of this.functionIndex) fnMap.set(k, v);
    copy.functionIndex = fnMap;
    return copy;
  }

  /** Fast flat-array scan checking whether any expression in `fn` satisfies
   * `predicate`. Returns `undefined` when `fn` is not in this index. */
  anyExpr(fn: IrFunction, predicate: (e: IrExpr) => boolean): boolean | undefined {
    const f = this.functionIndex.get(fn);
    if (f === undefined) return undefined;
    const seg = this.fnSeg[f];
    if (seg === undefined) return undefined;
    const exprs = seg.exprNodes;
    const start = this.fnExprStart[f]!;
    const end = this.fnExprEnd[f]!;
    for (let i = start; i < end; i++) {
      if (predicate(exprs[i]!)) return true;
    }
    return false;
  }

  /** Fast incremental update for sequential module rewrites (e.g. `prepareModule`).
   * When this index is exclusively owned (`!this.shared`) and `nextMod` only
   * rewrote a small subset of slots, appended new functions at the tail, or
   * dropped functions while preserving the order of remaining ones, patches
   * those slots in place instead of rebuilding the full `Map<IrFunction, number>`
   * from scratch. Falls back to constructing a fresh `IrNodeIndex(nextMod, this)`
   * whenever shared or broadly reshaped. */
  updateFor(nextMod: IrModule): IrNodeIndex {
    if (nextMod === this.mod) return this;
    const prevFns = this.mod.functions;
    const nextFns = nextMod.functions;
    if (nextFns === prevFns) {
      if (!this.shared) {
        this.mod = nextMod;
        this.typeList = undefined;
        return this;
      }
      return new IrNodeIndex(nextMod, this);
    }
    if (this.shared) return new IrNodeIndex(nextMod, this);
    const prevLen = prevFns.length;
    const nextLen = nextFns.length;
    const maxPatch = Math.max(64, prevLen >>> 2);
    const changedSlots: number[] = [];
    let appended = 0;

    if (nextLen < prevLen) {
      // Shrinking / deletion path (e.g. `dropUnusedModuleInitializers` or
      // `dropUnwrittenPropertyBags`): compact surviving monotonic slots in
      // place in O(N) without re-walking unchanged bodies or rebuilding
      // `functionIndex` from scratch.
      const sourceSlots = new Int32Array(nextLen);
      let prevOldSlot = -1;
      let newToWalk = 0;
      for (let n = 0; n < nextLen; n++) {
        const fn = nextFns[n]!;
        const oldSlot = this.functionIndex.get(fn);
        if (oldSlot !== undefined) {
          if (oldSlot < n || oldSlot <= prevOldSlot) {
            return new IrNodeIndex(nextMod, this);
          }
          sourceSlots[n] = oldSlot;
          prevOldSlot = oldSlot;
        } else {
          sourceSlots[n] = -1;
          newToWalk++;
          if (newToWalk > maxPatch) return new IrNodeIndex(nextMod, this);
        }
      }
      const keptPrev = new Uint8Array(prevLen);
      for (let n = 0; n < nextLen; n++) {
        const oldSlot = sourceSlots[n]!;
        if (oldSlot >= 0) keptPrev[oldSlot] = 1;
      }
      for (let p = 0; p < prevLen; p++) {
        if (keptPrev[p] === 0) {
          const oldFn = prevFns[p]!;
          if (this.functionIndex.get(oldFn) === p) this.functionIndex.delete(oldFn);
        }
      }
      const fnSeg = this.fnSeg;
      const fnStart = this.fnStart;
      const fnEnd = this.fnEnd;
      const fnExprStart = this.fnExprStart;
      const fnExprEnd = this.fnExprEnd;
      const fnStmtStart = this.fnStmtStart;
      const fnStmtEnd = this.fnStmtEnd;
      const present = this.present;
      for (let n = 0; n < nextLen; n++) {
        const oldSlot = sourceSlots[n]!;
        if (oldSlot >= 0) {
          if (oldSlot !== n) {
            fnSeg[n] = fnSeg[oldSlot]!;
            fnStart[n] = fnStart[oldSlot]!;
            fnEnd[n] = fnEnd[oldSlot]!;
            fnExprStart[n] = fnExprStart[oldSlot]!;
            fnExprEnd[n] = fnExprEnd[oldSlot]!;
            fnStmtStart[n] = fnStmtStart[oldSlot]!;
            fnStmtEnd[n] = fnStmtEnd[oldSlot]!;
            const dstP = n * PRESENT_WORDS;
            const srcP = oldSlot * PRESENT_WORDS;
            present[dstP] = present[srcP]!;
            present[dstP + 1] = present[srcP + 1]!;
            present[dstP + 2] = present[srcP + 2]!;
            present[dstP + 3] = present[srcP + 3]!;
            this.functionIndex.set(nextFns[n]!, n);
          }
        } else {
          changedSlots.push(n);
        }
      }
      this.fnSeg.length = nextLen;
      this.fnStart = fnStart.subarray(0, nextLen);
      this.fnEnd = fnEnd.subarray(0, nextLen);
      this.fnExprStart = fnExprStart.subarray(0, nextLen);
      this.fnExprEnd = fnExprEnd.subarray(0, nextLen);
      this.fnStmtStart = fnStmtStart.subarray(0, nextLen);
      this.fnStmtEnd = fnStmtEnd.subarray(0, nextLen);
      this.present = present.subarray(0, nextLen * PRESENT_WORDS);
      if (changedSlots.length === 0) {
        this.mod = nextMod;
        this.typeList = undefined;
        this.singleSegment = null;
        return this;
      }
    } else {
      appended = nextLen - prevLen;
      if (appended > maxPatch) return new IrNodeIndex(nextMod, this);
      for (let f = 0; f < prevLen; f++) {
        if (nextFns[f] !== prevFns[f]) {
          changedSlots.push(f);
          if (changedSlots.length + appended > maxPatch) {
            return new IrNodeIndex(nextMod, this);
          }
        }
      }
      if (changedSlots.length === 0 && appended === 0) {
        this.mod = nextMod;
        this.typeList = undefined;
        return this;
      }

      // Grow per-function arrays via typed-array bulk copy when functions were appended.
      if (appended > 0) {
        const growI32 = (old: Int32Array): Int32Array => {
          const next = new Int32Array(nextLen);
          next.set(old);
          return next;
        };
        this.fnSeg.length = nextLen;
        this.fnStart = growI32(this.fnStart);
        this.fnEnd = growI32(this.fnEnd);
        this.fnExprStart = growI32(this.fnExprStart);
        this.fnExprEnd = growI32(this.fnExprEnd);
        this.fnStmtStart = growI32(this.fnStmtStart);
        this.fnStmtEnd = growI32(this.fnStmtEnd);
        const nextPresent = new Uint32Array(nextLen * PRESENT_WORDS);
        nextPresent.set(this.present);
        this.present = nextPresent;
      }

      // Remove replaced function identities from `functionIndex` first so a
      // swapped slot never deletes another slot's new entry.
      for (let i = 0; i < changedSlots.length; i++) {
        const f = changedSlots[i]!;
        const oldFn = prevFns[f]!;
        if (this.functionIndex.get(oldFn) === f) this.functionIndex.delete(oldFn);
      }
    }

    // Collect all slots needing index updates (changed + appended).
    const totalToUpdate = changedSlots.length + appended;
    const exprNodes: IrExpr[] = [];
    const stmtNodes: IrStmt[] = [];
    let bufCap = 256;
    let codesBuf = new Uint8Array(bufCap);
    let slotsBuf = new Int32Array(bufCap);
    let newLen = 0;
    let currentPBase = 0;
    const present = this.present;

    const pushCodeSlot = (code: number, slot: number): void => {
      if (newLen === bufCap) {
        const nextCap = bufCap * 2;
        const nextCodes = new Uint8Array(nextCap);
        nextCodes.set(codesBuf);
        const nextSlots = new Int32Array(nextCap);
        nextSlots.set(slotsBuf);
        codesBuf = nextCodes;
        slotsBuf = nextSlots;
        bufCap = nextCap;
      }
      codesBuf[newLen] = code;
      slotsBuf[newLen] = slot;
      newLen++;
    };
    const walkVisitor = {
      expr: (node: IrExpr): boolean => {
        const slot = exprNodes.length;
        exprNodes.push(node);
        const code = irExprKindCode(node.kind);
        pushCodeSlot(code, slot);
        present[currentPBase + (code >>> 5)]! |= 1 << (code & 31);
        return true;
      },
      stmt: (node: IrStmt): boolean => {
        const slot = stmtNodes.length;
        stmtNodes.push(node);
        const code = irStmtKindCode(node.kind);
        pushCodeSlot(code, slot);
        present[currentPBase + (code >>> 5)]! |= 1 << (code & 31);
        return true;
      },
    };

    const walkedFns: number[] = [];
    for (let idx = 0; idx < totalToUpdate; idx++) {
      const f =
        idx < changedSlots.length ? changedSlots[idx]! : prevLen + (idx - changedSlots.length);
      const fn = nextFns[f]!;
      this.functionIndex.set(fn, f);
      const body = fn.body;
      const bodyLen = body.length;
      const pBase = f * PRESENT_WORDS;
      const cached = cachedFnSlices.get(fn);
      if (
        cached !== undefined &&
        cached.bodyRef === body &&
        cached.bodyLen === bodyLen &&
        (bodyLen === 0 || (cached.firstStmt === body[0] && cached.lastStmt === body[bodyLen - 1]))
      ) {
        this.fnSeg[f] = cached.seg;
        this.fnStart[f] = cached.start;
        this.fnEnd[f] = cached.end;
        this.fnExprStart[f] = cached.exprStart;
        this.fnExprEnd[f] = cached.exprEnd;
        this.fnStmtStart[f] = cached.stmtStart;
        this.fnStmtEnd[f] = cached.stmtEnd;
        present[pBase] = cached.p0;
        present[pBase + 1] = cached.p1;
        present[pBase + 2] = cached.p2;
        present[pBase + 3] = cached.p3;
        continue;
      }
      present[pBase] = 0;
      present[pBase + 1] = 0;
      present[pBase + 2] = 0;
      present[pBase + 3] = 0;
      currentPBase = pBase;
      this.fnStart[f] = newLen;
      this.fnExprStart[f] = exprNodes.length;
      this.fnStmtStart[f] = stmtNodes.length;
      everyStmtList(body, walkVisitor);
      this.fnEnd[f] = newLen;
      this.fnExprEnd[f] = exprNodes.length;
      this.fnStmtEnd[f] = stmtNodes.length;
      walkedFns.push(f);
    }

    if (walkedFns.length > 0) {
      let newSegment: NodeSegment;
      if (newLen === 0) {
        newSegment = EMPTY_SEGMENT;
      } else {
        const codes =
          bufCap > newLen * 2 ? codesBuf.slice(0, newLen) : codesBuf.subarray(0, newLen);
        const slots =
          bufCap > newLen * 2 ? slotsBuf.slice(0, newLen) : slotsBuf.subarray(0, newLen);
        const counts = new Int32Array(TOTAL_KIND_COUNT);
        for (let i = 0; i < newLen; i++) {
          const c = codes[i]!;
          counts[c] = counts[c]! + 1;
        }
        const kindStarts = new Int32Array(TOTAL_KIND_COUNT + 1);
        let offset = 0;
        for (let c = 0; c < TOTAL_KIND_COUNT; c++) {
          kindStarts[c] = offset;
          offset += counts[c]!;
          counts[c] = kindStarts[c]!;
        }
        kindStarts[TOTAL_KIND_COUNT] = offset;
        const kindPositions = new Int32Array(newLen);
        for (let i = 0; i < newLen; i++) {
          const c = codes[i]!;
          const at = counts[c]!;
          counts[c] = at + 1;
          kindPositions[at] = i;
        }
        newSegment = { exprNodes, stmtNodes, codes, slots, kindStarts, kindPositions };
      }
      for (let i = 0; i < walkedFns.length; i++) {
        const f = walkedFns[i]!;
        this.fnSeg[f] = newSegment;
        const fn = nextFns[f]!;
        const body = fn.body;
        const bodyLen = body.length;
        const pBase = f * PRESENT_WORDS;
        if (cachedFnSlices.size >= CACHED_FN_SLICES_MAX) cachedFnSlices.clear();
        cachedFnSlices.set(fn, {
          bodyRef: body,
          bodyLen,
          firstStmt: bodyLen > 0 ? body[0] : undefined,
          lastStmt: bodyLen > 0 ? body[bodyLen - 1] : undefined,
          seg: newSegment,
          start: this.fnStart[f]!,
          end: this.fnEnd[f]!,
          exprStart: this.fnExprStart[f]!,
          exprEnd: this.fnExprEnd[f]!,
          stmtStart: this.fnStmtStart[f]!,
          stmtEnd: this.fnStmtEnd[f]!,
          p0: present[pBase]!,
          p1: present[pBase + 1]!,
          p2: present[pBase + 2]!,
          p3: present[pBase + 3]!,
        });
      }
    }

    this.mod = nextMod;
    this.typeList = undefined;
    this.singleSegment = null;
    return this;
  }

  /** Precomputes `typeList` before pinning for worker threads. */
  prewarmForWorkers(): void {
    void this.types;
  }

  /** Lightweight worker clone sharing all read-only index tables by pointer,
   * with fresh per-worker `scans` memo and k-way merge scratch arrays. */
  cloneForWorker(): IrNodeIndex {
    return new IrNodeIndex(this.mod, undefined, this);
  }

  /** Every type object the typed module traversal (everyModuleNode)
   * reaches, nested ones included, each once. Collected on first use. */
  get types(): readonly IrType[] {
    return (this.typeList ??= this.collectTypes());
  }

  private collectTypes(): IrType[] {
    const types: IrType[] = [];
    const seenTypes = new Set<IrType>();
    let seenPrimitiveMask = 0;
    // A type object's children never change: one visit covers its tree.
    // Common leaf primitive singleton kinds are deduplicated via bitmask
    // before touching `seenTypes` or `everyTypeChild`.
    const addType = (type: IrType): boolean => {
      const bit = primitiveTypeBit(type.kind);
      if (bit !== 0) {
        if ((seenPrimitiveMask & bit) !== 0) return true;
        seenPrimitiveMask |= bit;
        types.push(type);
        return true;
      }
      if (seenTypes.has(type)) return true;
      seenTypes.add(type);
      types.push(type);
      return everyTypeChild(type, addType);
    };
    if (this.singleSegment !== null) {
      const exprs = this.singleSegment.exprNodes;
      for (let i = 0; i < exprs.length; i++) addType(exprs[i]!.type);
    } else {
      const { fnSeg, fnExprStart, fnExprEnd } = this;
      for (let f = 0; f < fnSeg.length; f++) {
        const exprs = fnSeg[f]!.exprNodes;
        const start = fnExprStart[f]!;
        const end = fnExprEnd[f]!;
        for (let i = start; i < end; i++) addType(exprs[i]!.type);
      }
    }
    // The other type slots everyModuleNode visits.
    const mod = this.mod;
    for (const fn of mod.functions) {
      for (const param of fn.params) addType(param.type);
      addType(fn.returnType);
      for (const local of fn.locals) addType(local.type);
      for (const capture of fn.captures ?? []) addType(capture.type);
      for (const capture of fn.classCaptures ?? []) addType(capture.type);
      if (fn.generator !== undefined) {
        addType(fn.generator.yieldT);
        addType(fn.generator.nextT);
        addType(fn.generator.resultType);
      }
    }
    for (const cls of mod.classes ?? []) {
      for (const capture of cls.localCaptures ?? []) addType(capture.type);
      for (const field of cls.fields) addType(field.type);
    }
    for (const global of mod.globals ?? []) addType(global.type);
    for (const record of mod.records ?? []) {
      for (const field of record.fields) addType(field.type);
      if (record.indexValue !== undefined) addType(record.indexValue);
    }
    for (const union of mod.unions ?? []) for (const arm of union.arms) addType(arm);
    return types;
  }

  /** The positions of the expressions `wanted` in the index, which an
   * index of the same module in another process resolves with
   * expressionsAt. Null when an expression is not recorded, or is recorded
   * more than once. */
  expressionPositions(wanted: ReadonlySet<IrExpr>): number[] | null {
    const positions: number[] = [];
    if (wanted.size === 0) return positions;
    const found = new Set<IrExpr>();
    if (this.singleSegment !== null) {
      const exprs = this.singleSegment.exprNodes;
      for (let i = 0; i < exprs.length; i++) {
        const node = exprs[i]!;
        if (!wanted.has(node)) continue;
        if (found.has(node)) return null;
        found.add(node);
        positions.push(i);
      }
    } else {
      const { fnSeg, fnExprStart, fnExprEnd } = this;
      let exprOrd = 0;
      for (let f = 0; f < fnSeg.length; f++) {
        const exprs = fnSeg[f]!.exprNodes;
        const start = fnExprStart[f]!;
        const end = fnExprEnd[f]!;
        for (let i = start; i < end; i++) {
          const node = exprs[i]!;
          if (wanted.has(node)) {
            if (found.has(node)) return null;
            found.add(node);
            positions.push(exprOrd);
          }
          exprOrd++;
        }
      }
    }
    return found.size === wanted.size ? positions : null;
  }

  /** The expressions at `positions` (expressionPositions). */
  expressionsAt(positions: readonly number[]): IrExpr[] {
    if (positions.length === 0) return [];
    if (this.singleSegment !== null) {
      const exprs = this.singleSegment.exprNodes;
      return positions.map((position) => {
        const node = exprs[position];
        if (node === undefined)
          throw new InternalCompilerError(`no IR expression at index position ${position}`);
        return node;
      });
    }
    const { fnSeg, fnExprStart, fnExprEnd } = this;
    const fnCount = fnSeg.length;
    const prefix = new Int32Array(fnCount + 1);
    for (let f = 0; f < fnCount; f++) {
      prefix[f + 1] = prefix[f]! + (fnExprEnd[f]! - fnExprStart[f]!);
    }
    const total = prefix[fnCount]!;
    return positions.map((position) => {
      if (position < 0 || position >= total)
        throw new InternalCompilerError(`no IR expression at index position ${position}`);
      let lo = 0;
      let hi = fnCount - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (prefix[mid]! <= position) lo = mid;
        else hi = mid - 1;
      }
      return fnSeg[lo]!.exprNodes[fnExprStart[lo]! + (position - prefix[lo]!)]!;
    });
  }

  /** A scan for the nodes of `kinds`, for eachNodeOfKinds / visitTyped. Pass a
   * constant list: scans are kept by the list's identity. */
  scan(kinds: readonly IrNodeKind[]): IrKindScan {
    const known = this.listScans.get(kinds);
    if (known !== undefined) return known;
    const codes: number[] = [];
    for (let i = 0; i < kinds.length; i++) {
      const code = irKindCode(kinds[i]!);
      if (code !== ABSENT) codes.push(code);
    }
    const scan = this.buildScan(codes);
    this.listScans.set(kinds, scan);
    return scan;
  }

  /** A scan for every expression. */
  expressions(): IrKindScan {
    if (this.expressionScan !== null) return this.expressionScan;
    const codes: number[] = [];
    for (let c = 0; c < EXPR_KIND_COUNT; c++) codes.push(c);
    const scan = this.buildScan(codes);
    this.expressionScan = scan;
    return scan;
  }

  /** A scan for the nodes of every kind but those in `excluded`. Pass a
   * constant set: scans are kept by the set's identity. */
  scanExcept(excluded: ReadonlySet<string>): IrKindScan {
    const known = this.exceptScans.get(excluded);
    if (known !== undefined) return known;
    const codes: number[] = [];
    for (let c = 0; c < TOTAL_KIND_COUNT; c++) {
      if (!excluded.has(KIND_NAMES[c]!)) codes.push(c);
    }
    const scan = this.buildScan(codes);
    this.exceptScans.set(excluded, scan);
    return scan;
  }

  private buildScan(codes: readonly number[]): IrKindScan {
    const table = new Uint8Array(TOTAL_KIND_COUNT);
    const words = new Uint32Array(PRESENT_WORDS);
    const unique: number[] = [];
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i]!;
      if (table[code] !== 0) continue;
      table[code] = 1;
      words[code >>> 5]! |= 1 << (code & 31);
      unique.push(code);
    }
    return { index: this, table, words, codeList: unique };
  }

  /** The number of nodes recorded for `fn`, or undefined when `fn` is not
   * recorded. */
  nodeCount(fn: IrFunction): number | undefined {
    const f = this.functionIndex.get(fn);
    return f === undefined ? undefined : this.fnEnd[f]! - this.fnStart[f]!;
  }

  /** Visits every statement of `fn` in walk order, then every expression of
   * `fn` in walk order, keeping `IrStmt` and `IrExpr` strictly typed without
   * union boxing. Returns false when `fn` is not recorded. */
  forEachTypedNode(
    fn: IrFunction,
    onStmt: (stmt: IrStmt, ordinal: number) => void,
    onExpr: (expr: IrExpr, ordinal: number) => void,
  ): boolean {
    const f = this.functionIndex.get(fn);
    if (f === undefined) return false;
    const seg = this.fnSeg[f]!;
    const sStart = this.fnStmtStart[f]!;
    const sEnd = this.fnStmtEnd[f]!;
    const stmts = seg.stmtNodes;
    for (let i = sStart; i < sEnd; i++) onStmt(stmts[i]!, i - sStart);
    const eStart = this.fnExprStart[f]!;
    const eEnd = this.fnExprEnd[f]!;
    const exprs = seg.exprNodes;
    for (let i = eStart; i < eEnd; i++) onExpr(exprs[i]!, i - eStart);
    return true;
  }

  /** Zero-retag typed CSR/linear range scan backing `visitExprs`, `visitStmts`,
   * `visitTyped`, `hasMatchingExpr`, `lacksExprMatch`, and `lacksStmtMatch`.
   * Dispatches `IrExpr` directly to `onExpr` and `IrStmt` directly to `onStmt`
   * without ever boxing into the 127-arm `IrExpr | IrStmt` super-union.
   * Returns `-1` when `fn` is not recorded, `0` when scan ran to completion,
   * `1` when stopped early. */
  private runVisitTyped(
    fn: IrFunction,
    scan: IrKindScan,
    onExpr: ((e: IrExpr) => boolean | void) | null,
    onStmt: ((s: IrStmt) => boolean | void) | null,
    stopOnTrue: boolean,
  ): number {
    const f = this.functionIndex.get(fn);
    if (f === undefined) return -1;
    const pBase = f * PRESENT_WORDS;
    const present = this.present;
    const words = scan.words;
    const any =
      (present[pBase]! & words[0]!) |
      (present[pBase + 1]! & words[1]!) |
      (present[pBase + 2]! & words[2]!) |
      (present[pBase + 3]! & words[3]!);
    if (any === 0) return 0;
    const seg = this.fnSeg[f]!;
    const start = this.fnStart[f]!;
    const end = this.fnEnd[f]!;
    const fnLen = end - start;
    const codeList = scan.codeList;
    const nCodes = codeList.length;
    const { exprNodes, stmtNodes, slots, codes, kindStarts, kindPositions } = seg;
    if (fnLen > 24 && nCodes <= 24) {
      if (nCodes === 1) {
        const c = codeList[0]!;
        const isStmt = c >= EXPR_KIND_COUNT;
        const kEnd = kindStarts[c + 1]!;
        if (isStmt) {
          if (onStmt === null) return 0;
          for (let lo = lowerBound(kindPositions, kindStarts[c]!, kEnd, start); lo < kEnd; lo++) {
            const pos = kindPositions[lo]!;
            if (pos >= end) break;
            const res = onStmt(stmtNodes[slots[pos]!]!);
            if (stopOnTrue ? res === true : res === false) return 1;
          }
        } else {
          if (onExpr === null) return 0;
          for (let lo = lowerBound(kindPositions, kindStarts[c]!, kEnd, start); lo < kEnd; lo++) {
            const pos = kindPositions[lo]!;
            if (pos >= end) break;
            const res = onExpr(exprNodes[slots[pos]!]!);
            if (stopOnTrue ? res === true : res === false) return 1;
          }
        }
        return 0;
      }
      let activeCount = 0;
      let firstCode = 0;
      let secondCode = 0;
      for (let j = 0; j < nCodes; j++) {
        const c = codeList[j]!;
        if (c >= EXPR_KIND_COUNT ? onStmt === null : onExpr === null) continue;
        if ((present[pBase + (c >>> 5)]! & (1 << (c & 31))) !== 0) {
          if (activeCount === 0) firstCode = c;
          else if (activeCount === 1) secondCode = c;
          activeCount++;
          if (activeCount > 8) break;
        }
      }
      if (activeCount === 0) return 0;
      if (activeCount === 1) {
        const isStmt = firstCode >= EXPR_KIND_COUNT;
        const kEnd = kindStarts[firstCode + 1]!;
        if (isStmt) {
          for (
            let lo = lowerBound(kindPositions, kindStarts[firstCode]!, kEnd, start);
            lo < kEnd;
            lo++
          ) {
            const pos = kindPositions[lo]!;
            if (pos >= end) break;
            const res = onStmt!(stmtNodes[slots[pos]!]!);
            if (stopOnTrue ? res === true : res === false) return 1;
          }
        } else {
          for (
            let lo = lowerBound(kindPositions, kindStarts[firstCode]!, kEnd, start);
            lo < kEnd;
            lo++
          ) {
            const pos = kindPositions[lo]!;
            if (pos >= end) break;
            const res = onExpr!(exprNodes[slots[pos]!]!);
            if (stopOnTrue ? res === true : res === false) return 1;
          }
        }
        return 0;
      }
      if (activeCount === 2 && fnLen > 48) {
        const isStmt0 = firstCode >= EXPR_KIND_COUNT;
        const isStmt1 = secondCode >= EXPR_KIND_COUNT;
        const lim0 = kindStarts[firstCode + 1]!;
        const lim1 = kindStarts[secondCode + 1]!;
        let lo0 = lowerBound(kindPositions, kindStarts[firstCode]!, lim0, start);
        let lo1 = lowerBound(kindPositions, kindStarts[secondCode]!, lim1, start);
        let pos0 = lo0 < lim0 ? kindPositions[lo0]! : end;
        let pos1 = lo1 < lim1 ? kindPositions[lo1]! : end;
        while (pos0 < end || pos1 < end) {
          if (pos0 < pos1) {
            const p = pos0;
            lo0++;
            pos0 = lo0 < lim0 ? kindPositions[lo0]! : end;
            const res = isStmt0 ? onStmt!(stmtNodes[slots[p]!]!) : onExpr!(exprNodes[slots[p]!]!);
            if (stopOnTrue ? res === true : res === false) return 1;
          } else {
            const p = pos1;
            lo1++;
            pos1 = lo1 < lim1 ? kindPositions[lo1]! : end;
            const res = isStmt1 ? onStmt!(stmtNodes[slots[p]!]!) : onExpr!(exprNodes[slots[p]!]!);
            if (stopOnTrue ? res === true : res === false) return 1;
          }
        }
        return 0;
      }
      if (activeCount <= 8 && fnLen > activeCount * 24) {
        const reentrant = this.merging;
        const mLo = reentrant ? new Int32Array(activeCount) : this.mergeLo;
        const mLim = reentrant ? new Int32Array(activeCount) : this.mergeLim;
        const mPos = reentrant ? new Int32Array(activeCount) : this.mergePos;
        const mCode = reentrant ? new Uint8Array(activeCount) : this.mergeCode;
        if (!reentrant) this.merging = true;
        try {
          let k = 0;
          for (let j = 0; j < nCodes; j++) {
            const c = codeList[j]!;
            if (c >= EXPR_KIND_COUNT ? onStmt === null : onExpr === null) continue;
            if ((present[pBase + (c >>> 5)]! & (1 << (c & 31))) === 0) continue;
            const lim = kindStarts[c + 1]!;
            const lo = lowerBound(kindPositions, kindStarts[c]!, lim, start);
            mCode[k] = c;
            mLo[k] = lo;
            mLim[k] = lim;
            mPos[k] = lo < lim ? kindPositions[lo]! : end;
            k++;
          }
          for (;;) {
            let best = 0;
            let bestPos = mPos[0]!;
            for (let j = 1; j < k; j++) {
              const p = mPos[j]!;
              if (p < bestPos) {
                bestPos = p;
                best = j;
              }
            }
            if (bestPos >= end) break;
            const nextLo = mLo[best]! + 1;
            mLo[best] = nextLo;
            mPos[best] = nextLo < mLim[best]! ? kindPositions[nextLo]! : end;
            const isStmt = mCode[best]! >= EXPR_KIND_COUNT;
            const res = isStmt
              ? onStmt!(stmtNodes[slots[bestPos]!]!)
              : onExpr!(exprNodes[slots[bestPos]!]!);
            if (stopOnTrue ? res === true : res === false) return 1;
          }
        } finally {
          if (!reentrant) this.merging = false;
        }
        return 0;
      }
    }
    const table = scan.table;
    if (onStmt === null) {
      if (onExpr === null) return 0;
      for (let i = start; i < end; i++) {
        const code = codes[i]!;
        if (table[code] !== 0 && code < EXPR_KIND_COUNT) {
          const res = onExpr(exprNodes[slots[i]!]!);
          if (stopOnTrue ? res === true : res === false) return 1;
        }
      }
    } else if (onExpr === null) {
      for (let i = start; i < end; i++) {
        const code = codes[i]!;
        if (table[code] !== 0 && code >= EXPR_KIND_COUNT) {
          const res = onStmt(stmtNodes[slots[i]!]!);
          if (stopOnTrue ? res === true : res === false) return 1;
        }
      }
    } else {
      for (let i = start; i < end; i++) {
        const code = codes[i]!;
        if (table[code] !== 0) {
          const res =
            code >= EXPR_KIND_COUNT ? onStmt(stmtNodes[slots[i]!]!) : onExpr(exprNodes[slots[i]!]!);
          if (stopOnTrue ? res === true : res === false) return 1;
        }
      }
    }
    return 0;
  }

  /** Shared CSR/linear range scan backing `visit` (stop on `false`) and
   * `hasMatchingNode`/`lacksNodeMatch` (stop on `true`) with zero wrapper
   * closure allocation.
   * Returns `-1` when `fn` is not recorded, `0` when scan ran to completion,
   * `1` when stopped early. */
  private runVisit(
    fn: IrFunction,
    scan: IrKindScan,
    note: IrNodeNote,
    stopOnTrue: boolean,
  ): number {
    const f = this.functionIndex.get(fn);
    if (f === undefined) return -1;
    const pBase = f * PRESENT_WORDS;
    const present = this.present;
    const words = scan.words;
    const any =
      (present[pBase]! & words[0]!) |
      (present[pBase + 1]! & words[1]!) |
      (present[pBase + 2]! & words[2]!) |
      (present[pBase + 3]! & words[3]!);
    if (any === 0) return 0;
    const seg = this.fnSeg[f]!;
    const start = this.fnStart[f]!;
    const end = this.fnEnd[f]!;
    const fnLen = end - start;
    const codeList = scan.codeList;
    const nCodes = codeList.length;
    const { exprNodes, stmtNodes, slots, codes, kindStarts, kindPositions } = seg;
    // Use CSR kind-position binary search when the function is large enough
    // that jumping directly to matching kind positions beats scanning codes[].
    if (fnLen > 24 && nCodes <= 24) {
      if (nCodes === 1) {
        const c = codeList[0]!;
        const isStmt = c >= EXPR_KIND_COUNT;
        const kEnd = kindStarts[c + 1]!;
        if (isStmt) {
          for (let lo = lowerBound(kindPositions, kindStarts[c]!, kEnd, start); lo < kEnd; lo++) {
            const pos = kindPositions[lo]!;
            if (pos >= end) break;
            const res = note(stmtNodes[slots[pos]!]!, true);
            if (stopOnTrue ? res === true : res === false) return 1;
          }
        } else {
          for (let lo = lowerBound(kindPositions, kindStarts[c]!, kEnd, start); lo < kEnd; lo++) {
            const pos = kindPositions[lo]!;
            if (pos >= end) break;
            const res = note(exprNodes[slots[pos]!]!, false);
            if (stopOnTrue ? res === true : res === false) return 1;
          }
        }
        return 0;
      }
      // Count how many of the scan's codes are actually present in this function.
      let activeCount = 0;
      let firstCode = 0;
      let secondCode = 0;
      for (let j = 0; j < nCodes; j++) {
        const c = codeList[j]!;
        if ((present[pBase + (c >>> 5)]! & (1 << (c & 31))) !== 0) {
          if (activeCount === 0) firstCode = c;
          else if (activeCount === 1) secondCode = c;
          activeCount++;
          if (activeCount > 8) break;
        }
      }
      if (activeCount === 1) {
        const isStmt = firstCode >= EXPR_KIND_COUNT;
        const kEnd = kindStarts[firstCode + 1]!;
        if (isStmt) {
          for (
            let lo = lowerBound(kindPositions, kindStarts[firstCode]!, kEnd, start);
            lo < kEnd;
            lo++
          ) {
            const pos = kindPositions[lo]!;
            if (pos >= end) break;
            const res = note(stmtNodes[slots[pos]!]!, true);
            if (stopOnTrue ? res === true : res === false) return 1;
          }
        } else {
          for (
            let lo = lowerBound(kindPositions, kindStarts[firstCode]!, kEnd, start);
            lo < kEnd;
            lo++
          ) {
            const pos = kindPositions[lo]!;
            if (pos >= end) break;
            const res = note(exprNodes[slots[pos]!]!, false);
            if (stopOnTrue ? res === true : res === false) return 1;
          }
        }
        return 0;
      }
      if (activeCount === 2 && fnLen > 48) {
        const isStmt0 = firstCode >= EXPR_KIND_COUNT;
        const isStmt1 = secondCode >= EXPR_KIND_COUNT;
        const lim0 = kindStarts[firstCode + 1]!;
        const lim1 = kindStarts[secondCode + 1]!;
        let lo0 = lowerBound(kindPositions, kindStarts[firstCode]!, lim0, start);
        let lo1 = lowerBound(kindPositions, kindStarts[secondCode]!, lim1, start);
        let pos0 = lo0 < lim0 ? kindPositions[lo0]! : end;
        let pos1 = lo1 < lim1 ? kindPositions[lo1]! : end;
        while (pos0 < end || pos1 < end) {
          if (pos0 < pos1) {
            const p = pos0;
            lo0++;
            pos0 = lo0 < lim0 ? kindPositions[lo0]! : end;
            const res = isStmt0
              ? note(stmtNodes[slots[p]!]!, true)
              : note(exprNodes[slots[p]!]!, false);
            if (stopOnTrue ? res === true : res === false) return 1;
          } else {
            const p = pos1;
            lo1++;
            pos1 = lo1 < lim1 ? kindPositions[lo1]! : end;
            const res = isStmt1
              ? note(stmtNodes[slots[p]!]!, true)
              : note(exprNodes[slots[p]!]!, false);
            if (stopOnTrue ? res === true : res === false) return 1;
          }
        }
        return 0;
      }
      if (activeCount <= 8 && fnLen > activeCount * 24) {
        const reentrant = this.merging;
        const mLo = reentrant ? new Int32Array(activeCount) : this.mergeLo;
        const mLim = reentrant ? new Int32Array(activeCount) : this.mergeLim;
        const mPos = reentrant ? new Int32Array(activeCount) : this.mergePos;
        const mCode = reentrant ? new Uint8Array(activeCount) : this.mergeCode;
        if (!reentrant) this.merging = true;
        try {
          let k = 0;
          for (let j = 0; j < nCodes; j++) {
            const c = codeList[j]!;
            if ((present[pBase + (c >>> 5)]! & (1 << (c & 31))) === 0) continue;
            const lim = kindStarts[c + 1]!;
            const lo = lowerBound(kindPositions, kindStarts[c]!, lim, start);
            mCode[k] = c;
            mLo[k] = lo;
            mLim[k] = lim;
            mPos[k] = lo < lim ? kindPositions[lo]! : end;
            k++;
          }
          for (;;) {
            let best = 0;
            let bestPos = mPos[0]!;
            for (let j = 1; j < k; j++) {
              const p = mPos[j]!;
              if (p < bestPos) {
                bestPos = p;
                best = j;
              }
            }
            if (bestPos >= end) break;
            const nextLo = mLo[best]! + 1;
            mLo[best] = nextLo;
            mPos[best] = nextLo < mLim[best]! ? kindPositions[nextLo]! : end;
            const isStmt = mCode[best]! >= EXPR_KIND_COUNT;
            const res = isStmt
              ? note(stmtNodes[slots[bestPos]!]!, true)
              : note(exprNodes[slots[bestPos]!]!, false);
            if (stopOnTrue ? res === true : res === false) return 1;
          }
        } finally {
          if (!reentrant) this.merging = false;
        }
        return 0;
      }
    }
    const table = scan.table;
    for (let i = start; i < end; i++) {
      const code = codes[i]!;
      if (table[code] !== 0) {
        const isStmt = code >= EXPR_KIND_COUNT;
        const res = isStmt ? note(stmtNodes[slots[i]!]!, true) : note(exprNodes[slots[i]!]!, false);
        if (stopOnTrue ? res === true : res === false) return 1;
      }
    }
    return 0;
  }

  /** Calls `onExpr` with each recorded expression of `fn` whose kind `scan`
   * names, in walk order, until it answers false. Zero `IrExpr | IrStmt`
   * union retagging. False when `fn` is not recorded. */
  visitExprs(fn: IrFunction, scan: IrKindScan, onExpr: (e: IrExpr) => boolean | void): boolean {
    return this.runVisitTyped(fn, scan, onExpr, null, false) >= 0;
  }

  /** Calls `onStmt` with each recorded statement of `fn` whose kind `scan`
   * names, in walk order, until it answers false. Zero `IrExpr | IrStmt`
   * union retagging. False when `fn` is not recorded. */
  visitStmts(fn: IrFunction, scan: IrKindScan, onStmt: (s: IrStmt) => boolean | void): boolean {
    return this.runVisitTyped(fn, scan, null, onStmt, false) >= 0;
  }

  /** Calls `onExpr` / `onStmt` with each recorded node of `fn` whose kind
   * `scan` names, in walk order, until a callback answers false. Zero
   * `IrExpr | IrStmt` union retagging. False when `fn` is not recorded. */
  visitTyped(
    fn: IrFunction,
    scan: IrKindScan,
    onExpr: (e: IrExpr) => boolean | void,
    onStmt: (s: IrStmt) => boolean | void,
  ): boolean {
    return this.runVisitTyped(fn, scan, onExpr, onStmt, false) >= 0;
  }

  /** Whether `fn` is recorded and at least one recorded expression of `scan`'s
   * kinds satisfies `pred` (stopping at the first match, zero union retagging). */
  hasMatchingExpr(fn: IrFunction, scan: IrKindScan, pred: (e: IrExpr) => boolean): boolean {
    return this.runVisitTyped(fn, scan, pred, null, true) === 1;
  }

  /** Whether `fn` is recorded and no recorded expression of `scan`'s kinds
   * satisfies `pred` (zero union retagging). */
  lacksExprMatch(fn: IrFunction, scan: IrKindScan, pred: (e: IrExpr) => boolean): boolean {
    return this.runVisitTyped(fn, scan, pred, null, true) === 0;
  }

  /** Whether `fn` is recorded and no recorded statement of `scan`'s kinds
   * satisfies `pred` (zero union retagging). */
  lacksStmtMatch(fn: IrFunction, scan: IrKindScan, pred: (s: IrStmt) => boolean): boolean {
    return this.runVisitTyped(fn, scan, null, pred, true) === 0;
  }

  /** Calls `note` with each recorded node of `fn` whose kind `scan` names,
   * in walk order, until it answers false. False (nothing called) when
   * `fn` is not recorded. */
  visit(fn: IrFunction, scan: IrKindScan, note: IrNodeNote): boolean {
    return this.runVisit(fn, scan, note, false) >= 0;
  }

  /** Whether `fn` is recorded and at least one of its nodes of `scan`'s
   * kinds satisfies `test` (stopping at the first match, with zero wrapper
   * closure allocation). */
  hasMatchingNode(
    fn: IrFunction,
    scan: IrKindScan,
    test: (node: IrExpr | IrStmt, statement: boolean) => boolean,
  ): boolean {
    return this.runVisit(fn, scan, test, true) === 1;
  }

  /** Whether `fn` is recorded and none of its nodes of `scan`'s kinds
   * satisfies `test`. */
  lacksNodeMatch(
    fn: IrFunction,
    scan: IrKindScan,
    test: (node: IrExpr | IrStmt, statement: boolean) => boolean,
  ): boolean {
    return this.runVisit(fn, scan, test, true) === 0;
  }

  /** Whether `fn` is recorded and holds no node of `scan`'s kinds. */
  lacksKinds(fn: IrFunction, scan: IrKindScan): boolean {
    const f = this.functionIndex.get(fn);
    if (f === undefined) return false;
    const pBase = f * PRESENT_WORDS;
    const words = scan.words;
    return (
      ((this.present[pBase]! & words[0]!) |
        (this.present[pBase + 1]! & words[1]!) |
        (this.present[pBase + 2]! & words[2]!) |
        (this.present[pBase + 3]! & words[3]!)) ===
      0
    );
  }
}

/** First index in `[lo, hi)` where `arr[idx] >= target`, or `hi`. */
function lowerBound(arr: Int32Array, lo: number, hi: number, target: number): number {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Receives a node and whether it is a statement; false stops the visit. */
export type IrNodeNote = (node: IrExpr | IrStmt, statement: boolean) => boolean | void;

/** The kinds one analysis reads, resolved against one index. */
export interface IrKindScan {
  readonly index: IrNodeIndex;
  readonly table: Uint8Array;
  readonly words: Uint32Array;
  readonly codeList: readonly number[];
}

/** Calls `note` for the nodes of `fn` in walk order (everyStmtList's)
 * until it answers false: with `scan`, only those of its kinds, read from
 * the index; without one (or for a function the index did not record),
 * every node, by walking. `note` must ignore the kinds the scan does not
 * name, so both answer the same. */
export function eachNodeOfKinds(
  fn: IrFunction,
  scan: IrKindScan | undefined,
  note: IrNodeNote,
): void {
  if (scan !== undefined && scan.index.visit(fn, scan, note)) return;
  everyStmtList(fn.body, {
    expr: (node) => note(node, false) !== false,
    stmt: (node) => note(node, true) !== false,
  });
}

/** Typed version of `eachNodeOfKinds` for expression-only scans (zero
 * `IrExpr | IrStmt` union retagging). */
export function eachExprOfKinds(
  fn: IrFunction,
  scan: IrKindScan | undefined,
  onExpr: (e: IrExpr) => boolean | void,
): void {
  if (scan !== undefined && scan.index.visitExprs(fn, scan, onExpr)) return;
  everyStmtList(fn.body, {
    expr: (node) => onExpr(node) !== false,
    stmt: () => true,
  });
}

/** Typed version of `eachNodeOfKinds` for statement-only scans (zero
 * `IrExpr | IrStmt` union retagging). */
export function eachStmtOfKinds(
  fn: IrFunction,
  scan: IrKindScan | undefined,
  onStmt: (s: IrStmt) => boolean | void,
): void {
  if (scan !== undefined && scan.index.visitStmts(fn, scan, onStmt)) return;
  everyStmtList(fn.body, {
    expr: () => true,
    stmt: (node) => onStmt(node) !== false,
  });
}

/** Typed version of `eachNodeOfKinds` for mixed expression+statement scans
 * (zero `IrExpr | IrStmt` union retagging). */
export function eachTypedNodeOfKinds(
  fn: IrFunction,
  scan: IrKindScan | undefined,
  onExpr: (e: IrExpr) => boolean | void,
  onStmt: (s: IrStmt) => boolean | void,
): void {
  if (scan !== undefined && scan.index.visitTyped(fn, scan, onExpr, onStmt)) return;
  everyStmtList(fn.body, {
    expr: (node) => onExpr(node) !== false,
    stmt: (node) => onStmt(node) !== false,
  });
}

/** Whether `fn` is recorded by `scan`'s index and holds no node of the
 * scan's kinds. False without a scan. */
export function lacksKinds(fn: IrFunction, scan: IrKindScan | undefined): boolean {
  return scan !== undefined && scan.index.lacksKinds(fn, scan);
}

/** Whether `fn` is recorded by `scan`'s index and none of its nodes of the
 * scan's kinds passes `test`. False without a scan. */
export function lacksNode(
  fn: IrFunction,
  scan: IrKindScan | undefined,
  test: (node: IrExpr | IrStmt, statement: boolean) => boolean,
): boolean {
  return scan !== undefined && scan.index.lacksNodeMatch(fn, scan, test);
}

/** Whether `fn` is recorded by `scan`'s index and none of its expressions of
 * the scan's kinds passes `pred`. False without a scan. */
export function lacksExprMatch(
  fn: IrFunction,
  scan: IrKindScan | undefined,
  pred: (e: IrExpr) => boolean,
): boolean {
  return scan !== undefined && scan.index.lacksExprMatch(fn, scan, pred);
}

/** Whether `fn` is recorded by `scan`'s index and none of its statements of
 * the scan's kinds passes `pred`. False without a scan. */
export function lacksStmtMatch(
  fn: IrFunction,
  scan: IrKindScan | undefined,
  pred: (s: IrStmt) => boolean,
): boolean {
  return scan !== undefined && scan.index.lacksStmtMatch(fn, scan, pred);
}

/** Whether `fn` is recorded by `scan`'s index and at least one node of the
 * scan's kinds passes `test`. False without a scan. */
export function hasMatchingNode(
  fn: IrFunction,
  scan: IrKindScan | undefined,
  test: (node: IrExpr | IrStmt, statement: boolean) => boolean,
): boolean {
  return scan !== undefined && scan.index.hasMatchingNode(fn, scan, test);
}

/** Whether `fn` is recorded by `scan`'s index and at least one expression of
 * the scan's kinds passes `pred`. False without a scan. */
export function hasMatchingExpr(
  fn: IrFunction,
  scan: IrKindScan | undefined,
  pred: (e: IrExpr) => boolean,
): boolean {
  return scan !== undefined && scan.index.hasMatchingExpr(fn, scan, pred);
}

const cachedNodeIndexes = new Map<IrModule, IrNodeIndex>();
const cachedFnArrayIndexes = new Map<readonly IrFunction[], IrNodeIndex>();

/** Releases all cached node indexes and function slices between embed
 * sessions so RC/GC reclaims every IR module and index synchronously. */
export function clearNodeIndexCaches(): void {
  cachedNodeIndexes.clear();
  cachedFnArrayIndexes.clear();
  cachedFnSlices.clear();
}

/** Returns a cached `IrNodeIndex` for `mod`, building and caching it on first
 * request. Safe when `mod`'s function bodies are not mutated in place. */
export function nodeIndexFor(mod: IrModule, previous?: IrNodeIndex): IrNodeIndex {
  const existing = cachedNodeIndexes.get(mod);
  if (existing !== undefined) return existing;
  const byFns = previous === undefined ? cachedFnArrayIndexes.get(mod.functions) : undefined;
  const built = new IrNodeIndex(mod, byFns ?? previous);
  built.markShared();
  if (cachedNodeIndexes.size >= CACHED_MODULE_INDEXES_MAX) cachedNodeIndexes.clear();
  cachedNodeIndexes.set(mod, built);
  if (byFns === undefined) {
    if (cachedFnArrayIndexes.size >= CACHED_MODULE_INDEXES_MAX) cachedFnArrayIndexes.clear();
    cachedFnArrayIndexes.set(mod.functions, built);
  }
  return built;
}

/** Drops any cached `IrNodeIndex` for `mod` (and its functions' cached
 * segments) after an in-place body mutation. */
export function invalidateNodeIndex(mod: IrModule): void {
  cachedNodeIndexes.delete(mod);
  cachedFnArrayIndexes.delete(mod.functions);
  for (let i = 0; i < mod.functions.length; i++) cachedFnSlices.delete(mod.functions[i]!);
}

/** Drops any cached `NodeSegment` slice for `fn` after an in-place body mutation. */
export function invalidateNodeSegment(fn: IrFunction): void {
  cachedFnSlices.delete(fn);
}
