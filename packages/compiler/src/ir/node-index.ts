/* One walk over a module's function bodies, recorded for analyses that
 * only collect facts from nodes of a few kinds. Each such analysis used to
 * walk every body itself; reading the recorded kind codes instead visits
 * the same nodes in the same order without recursing through the tree. */
import { InternalCompilerError } from "../errors.js";
import type { IrExpr, IrFunction, IrModule, IrStmt, IrType } from "./ir.js";
import { everyExprChild, everyStmtChild, everyStmtList, everyTypeChild } from "./traverse.js";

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
  /** Kind code per node in walk order. */
  readonly codes: Uint8Array;
  /** Index into `exprNodes` (if statement bit == 0) or `stmtNodes` (if 1). */
  readonly slots: Int32Array;
  /** Compact CSR index of node positions grouped by kind code. */
  readonly kindStarts: Int32Array;
  readonly kindPositions: Int32Array;
}

const EMPTY_SEGMENT: NodeSegment = {
  exprNodes: [],
  stmtNodes: [],
  codes: new Uint8Array(0),
  slots: new Int32Array(0),
  kindStarts: new Int32Array(1),
  kindPositions: new Int32Array(0),
};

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
 * a kind code per node and, per function, the set of kinds present.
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
  private kindCodes = new Map<string, number>();
  /** By function object: an analysis may see a rewritten copy of a
   * function under the same name, whose nodes are not recorded here. */
  private functionIndex = new Map<IrFunction, number>();
  /** Per function, eight words of kind-present bits. */
  private present: Uint32Array;
  /** By the kind list (or excluded set) a scan was made from. Split by
   * concrete key type so `scr_pin` walks typed keys instead of `dyn` boxes. */
  private readonly listScans = new Map<readonly IrNodeKind[], IrKindScan>();
  private readonly exceptScans = new Map<ReadonlySet<string>, IrKindScan>();
  private expressionScan: IrKindScan | null = null;
  /** By kind code: 1 for statement kinds. */
  private statements = new Uint8Array(256);
  /** Reusable k-way merge scratch buffers (guarded by `merging` for re-entrancy). */
  private merging = false;
  private readonly mergeLo = new Int32Array(8);
  private readonly mergeLim = new Int32Array(8);
  private readonly mergePos = new Int32Array(8);
  private readonly mergeCode = new Uint8Array(8);

  /** With `previous`, an index of an earlier module, the functions both
   * modules hold share the segments `previous` recorded for them without
   * copying or re-walking. Only newly added or rewritten functions are walked
   * into a compact new segment. */
  constructor(mod: IrModule, previous?: IrNodeIndex, cloneFrom?: IrNodeIndex) {
    this.mod = mod;
    if (cloneFrom !== undefined) {
      this.typeList = cloneFrom.typeList;
      this.fnSeg = cloneFrom.fnSeg;
      this.fnStart = cloneFrom.fnStart;
      this.fnEnd = cloneFrom.fnEnd;
      this.fnExprStart = cloneFrom.fnExprStart;
      this.fnExprEnd = cloneFrom.fnExprEnd;
      this.fnStmtStart = cloneFrom.fnStmtStart;
      this.fnStmtEnd = cloneFrom.fnStmtEnd;
      this.singleSegment = cloneFrom.singleSegment;
      this.kindCodes = cloneFrom.kindCodes;
      this.functionIndex = cloneFrom.functionIndex;
      this.present = cloneFrom.present;
      this.statements = cloneFrom.statements;
      return;
    }
    const functions = mod.functions;
    // Fast path: when a pass only updated non-function module tables (globals,
    // classes, etc.) and left `mod.functions` untouched, share all function
    // tables directly in O(1).
    if (previous !== undefined && functions === previous.mod.functions) {
      this.fnSeg = previous.fnSeg;
      this.fnStart = previous.fnStart;
      this.fnEnd = previous.fnEnd;
      this.fnExprStart = previous.fnExprStart;
      this.fnExprEnd = previous.fnExprEnd;
      this.fnStmtStart = previous.fnStmtStart;
      this.fnStmtEnd = previous.fnStmtEnd;
      this.singleSegment = previous.singleSegment;
      this.kindCodes = previous.kindCodes;
      this.functionIndex = previous.functionIndex;
      this.present = previous.present;
      this.statements = previous.statements;
      return;
    }

    if (previous !== undefined) {
      for (const [kind, code] of previous.kindCodes) this.kindCodes.set(kind, code);
      this.statements.set(previous.statements);
    }

    const fnCount = functions.length;
    const fnSeg = new Array<NodeSegment>(fnCount);
    const fnStart = new Int32Array(fnCount);
    const fnEnd = new Int32Array(fnCount);
    const fnExprStart = new Int32Array(fnCount);
    const fnExprEnd = new Int32Array(fnCount);
    const fnStmtStart = new Int32Array(fnCount);
    const fnStmtEnd = new Int32Array(fnCount);
    const present = new Uint32Array(fnCount * 8);

    const exprNodes: IrExpr[] = [];
    const stmtNodes: IrStmt[] = [];
    let bufCap = previous === undefined ? Math.max(256, fnCount * 32) : 256;
    let codesBuf = new Uint8Array(bufCap);
    let slotsBuf = new Int32Array(bufCap);
    let newLen = 0;

    let currentPBase = 0;
    let previousKind = "";
    let previousCode = ABSENT;
    const kindCodes = this.kindCodes;
    const statements = this.statements;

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

    const internKind = (kind: string, isStmt: boolean): number => {
      if (kind !== previousKind) {
        let code = kindCodes.get(kind);
        if (code === undefined) {
          code = kindCodes.size;
          if (code >= ABSENT) throw new InternalCompilerError("more IR node kinds than codes");
          kindCodes.set(kind, code);
          if (isStmt) statements[code] = 1;
        }
        previousKind = kind;
        previousCode = code;
      }
      return previousCode;
    };

    // One shared recursive (walkExpr, walkStmt) pair across every walked
    // function avoids allocating a visitor object per function.
    const walkExpr = (node: IrExpr): boolean => {
      const slot = exprNodes.length;
      exprNodes.push(node);
      const code = internKind(node.kind, false);
      pushCodeSlot(code, slot);
      present[currentPBase + (code >>> 5)]! |= 1 << (code & 31);
      return everyExprChild(node, walkExpr, walkStmt);
    };
    const walkStmt = (node: IrStmt): boolean => {
      const slot = stmtNodes.length;
      stmtNodes.push(node);
      const code = internKind(node.kind, true);
      pushCodeSlot(code, slot);
      present[currentPBase + (code >>> 5)]! |= 1 << (code & 31);
      return everyStmtChild(node, walkExpr, walkStmt);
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
        const prevPBase = p * 8;
        const curPBase = f * 8;
        for (let w = 0; w < 8; w++) present[curPBase + w] = previous!.present[prevPBase + w]!;
      } else {
        currentPBase = f * 8;
        fnStart[f] = newLen;
        fnExprStart[f] = exprNodes.length;
        fnStmtStart[f] = stmtNodes.length;
        const body = fn.body;
        for (let j = 0; j < body.length; j++) walkStmt(body[j]!);
        fnEnd[f] = newLen;
        fnExprEnd[f] = exprNodes.length;
        fnStmtEnd[f] = stmtNodes.length;
        walkedFns.push(f);
      }
    }

    let newSegment: NodeSegment | null = null;
    if (walkedFns.length > 0) {
      if (newLen === 0) {
        newSegment = EMPTY_SEGMENT;
      } else {
        const codes = bufCap > newLen * 2 ? codesBuf.slice(0, newLen) : codesBuf.subarray(0, newLen);
        const slots = bufCap > newLen * 2 ? slotsBuf.slice(0, newLen) : slotsBuf.subarray(0, newLen);
        const kindCount = kindCodes.size;
        const counts = new Int32Array(kindCount);
        for (let i = 0; i < newLen; i++) {
          const c = codes[i]!;
          counts[c] = counts[c]! + 1;
        }
        const kindStarts = new Int32Array(kindCount + 1);
        let offset = 0;
        for (let c = 0; c < kindCount; c++) {
          kindStarts[c] = offset;
          offset += counts[c]!;
          counts[c] = kindStarts[c]!;
        }
        kindStarts[kindCount] = offset;
        const kindPositions = new Int32Array(newLen);
        for (let i = 0; i < newLen; i++) {
          const c = codes[i]!;
          const at = counts[c]!;
          counts[c] = at + 1;
          kindPositions[at] = i;
        }
        newSegment = { exprNodes, stmtNodes, codes, slots, kindStarts, kindPositions };
      }
      for (let i = 0; i < walkedFns.length; i++) fnSeg[walkedFns[i]!] = newSegment;
    }

    this.fnSeg = fnSeg;
    this.fnStart = fnStart;
    this.fnEnd = fnEnd;
    this.fnExprStart = fnExprStart;
    this.fnExprEnd = fnExprEnd;
    this.fnStmtStart = fnStmtStart;
    this.fnStmtEnd = fnStmtEnd;
    this.present = present;
    this.singleSegment =
      walkedFns.length === fnCount
        ? (newSegment ?? EMPTY_SEGMENT)
        : walkedFns.length === 0 &&
            previous !== undefined &&
            previous.singleSegment !== null &&
            fnCount === previous.mod.functions.length &&
            functions.every((fn, i) => fn === previous.mod.functions[i])
          ? previous.singleSegment
          : null;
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

  /** A scan for the nodes of `kinds`, for eachNodeOfKinds. Pass a
   * constant list: scans are kept by the list's identity. */
  scan(kinds: readonly IrNodeKind[]): IrKindScan {
    const known = this.listScans.get(kinds);
    if (known !== undefined) return known;
    const codes: number[] = [];
    for (const kind of kinds) {
      const code = this.kindCodes.get(kind);
      if (code !== undefined) codes.push(code);
    }
    const scan = this.buildScan(codes);
    this.listScans.set(kinds, scan);
    return scan;
  }

  /** A scan for every expression. */
  expressions(): IrKindScan {
    if (this.expressionScan !== null) return this.expressionScan;
    const codes: number[] = [];
    for (const code of this.kindCodes.values()) if (this.statements[code] === 0) codes.push(code);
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
    for (const [kind, code] of this.kindCodes) if (!excluded.has(kind)) codes.push(code);
    const scan = this.buildScan(codes);
    this.exceptScans.set(excluded, scan);
    return scan;
  }

  private buildScan(codes: readonly number[]): IrKindScan {
    const table = new Uint8Array(256);
    const words = new Uint32Array(8);
    const unique: number[] = [];
    for (const code of codes) {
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
    const pBase = f * 8;
    const present = this.present;
    const words = scan.words;
    let any = 0;
    for (let w = 0; w < 8; w++) any |= present[pBase + w]! & words[w]!;
    if (any === 0) return 0;
    const seg = this.fnSeg[f]!;
    const start = this.fnStart[f]!;
    const end = this.fnEnd[f]!;
    const fnLen = end - start;
    const codeList = scan.codeList;
    const nCodes = codeList.length;
    const { exprNodes, stmtNodes, slots, codes, kindStarts, kindPositions } = seg;
    const statements = this.statements;
    // Use CSR kind-position binary search when the function is large enough
    // that jumping directly to matching kind positions beats scanning codes[].
    if (fnLen > 24 && nCodes <= 24) {
      if (nCodes === 1) {
        const c = codeList[0]!;
        const isStmt = statements[c] !== 0;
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
        const isStmt = statements[firstCode] !== 0;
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
        const isStmt0 = statements[firstCode] !== 0;
        const isStmt1 = statements[secondCode] !== 0;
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
            const isStmt = statements[mCode[best]!] !== 0;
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
        const isStmt = statements[code] !== 0;
        const res = isStmt
          ? note(stmtNodes[slots[i]!]!, true)
          : note(exprNodes[slots[i]!]!, false);
        if (stopOnTrue ? res === true : res === false) return 1;
      }
    }
    return 0;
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
    for (let w = 0; w < 8; w++) if ((this.present[f * 8 + w]! & scan.words[w]!) !== 0) return false;
    return true;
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

/** Whether `fn` is recorded by `scan`'s index and at least one node of the
 * scan's kinds passes `test`. False without a scan. */
export function hasMatchingNode(
  fn: IrFunction,
  scan: IrKindScan | undefined,
  test: (node: IrExpr | IrStmt, statement: boolean) => boolean,
): boolean {
  return scan !== undefined && scan.index.hasMatchingNode(fn, scan, test);
}

const cachedNodeIndexes = new WeakMap<IrModule, IrNodeIndex>();

/** Returns a cached `IrNodeIndex` for `mod`, building and caching it on first
 * request. Safe when `mod`'s function bodies are not mutated in place. */
export function nodeIndexFor(mod: IrModule, previous?: IrNodeIndex): IrNodeIndex {
  const existing = cachedNodeIndexes.get(mod);
  if (existing !== undefined) return existing;
  const built = new IrNodeIndex(mod, previous);
  cachedNodeIndexes.set(mod, built);
  return built;
}

/** Drops any cached `IrNodeIndex` for `mod` after an in-place body mutation. */
export function invalidateNodeIndex(mod: IrModule): void {
  cachedNodeIndexes.delete(mod);
}
