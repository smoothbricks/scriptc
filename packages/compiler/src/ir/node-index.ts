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
  private nodes: (IrExpr | IrStmt)[] = [];
  private codes: Uint8Array;
  private kindCodes = new Map<string, number>();
  /** By function object: an analysis may see a rewritten copy of a
   * function under the same name, whose nodes are not recorded here. */
  private functionIndex = new Map<IrFunction, number>();
  /** nodes[starts[i]] .. nodes[starts[i + 1] - 1] belong to function i. */
  private starts: Int32Array;
  /** Per function, eight words of kind-present bits. */
  private present: Uint32Array;
  /** By the kind list (or excluded set) a scan was made from. Split by
   * concrete key type so `scr_pin` walks typed keys instead of `dyn` boxes. */
  private readonly listScans = new Map<readonly IrNodeKind[], IrKindScan>();
  private readonly exceptScans = new Map<ReadonlySet<string>, IrKindScan>();
  private expressionScan: IrKindScan | null = null;
  /** By kind code: 1 for statement kinds. */
  private statements = new Uint8Array(256);
  /** Compact CSR index of node positions grouped by kind code.
   * kindPositions[kindStarts[c] .. kindStarts[c + 1] - 1] lists every index
   * `i` where `codes[i] === c`, in strictly ascending (walk) order. */
  private kindStarts: Int32Array;
  private kindPositions: Int32Array;
  /** Reusable k-way merge scratch buffers (guarded by `merging` for re-entrancy). */
  private merging = false;
  private readonly mergeLo = new Int32Array(8);
  private readonly mergeLim = new Int32Array(8);
  private readonly mergePos = new Int32Array(8);
  private readonly mergeCode = new Uint8Array(8);

  /** With `previous`, an index of an earlier module, the functions both
   * modules hold take the nodes `previous` recorded for them instead of
   * being walked again. The index then holds the same nodes in the same
   * order as one built without `previous`. */
  constructor(mod: IrModule, previous?: IrNodeIndex, cloneFrom?: IrNodeIndex) {
    this.mod = mod;
    if (cloneFrom !== undefined) {
      this.typeList = cloneFrom.typeList;
      this.nodes = cloneFrom.nodes;
      this.codes = cloneFrom.codes;
      this.kindCodes = cloneFrom.kindCodes;
      this.functionIndex = cloneFrom.functionIndex;
      this.starts = cloneFrom.starts;
      this.present = cloneFrom.present;
      this.statements = cloneFrom.statements;
      this.kindStarts = cloneFrom.kindStarts;
      this.kindPositions = cloneFrom.kindPositions;
      return;
    }
    const nodes = this.nodes;
    const statementKinds = new Set<string>();
    const visitor = {
      expr: (node: IrExpr): boolean => {
        nodes.push(node);
        return true;
      },
      stmt: (node: IrStmt): boolean => {
        nodes.push(node);
        statementKinds.add(node.kind);
        return true;
      },
    };
    if (previous !== undefined) {
      for (const [kind, code] of previous.kindCodes) this.kindCodes.set(kind, code);
      this.statements.set(previous.statements);
    }
    const functions = mod.functions;
    this.starts = new Int32Array(functions.length + 1);
    // Per function, its position in `previous`, or -1 when it was walked.
    const reused = new Int32Array(functions.length).fill(-1);
    for (let f = 0; f < functions.length; f++) {
      const fn = functions[f]!;
      this.functionIndex.set(fn, f);
      this.starts[f] = nodes.length;
      const p = previous?.functionIndex.get(fn);
      if (p !== undefined) {
        reused[f] = p;
        const end = previous!.starts[p + 1]!;
        for (let i = previous!.starts[p]!; i < end; i++) nodes.push(previous!.nodes[i]!);
      } else everyStmtList(fn.body, visitor);
    }
    this.starts[functions.length] = nodes.length;
    const codes = new Uint8Array(nodes.length);
    const present = new Uint32Array(functions.length * 8);
    let previousKind = "";
    let previousCode = ABSENT;
    for (let f = 0; f < functions.length; f++) {
      const start = this.starts[f]!;
      const end = this.starts[f + 1]!;
      const p = reused[f]!;
      if (p >= 0) {
        const from = previous!.starts[p]!;
        codes.set(previous!.codes.subarray(from, from + end - start), start);
        present.set(previous!.present.subarray(p * 8, p * 8 + 8), f * 8);
        continue;
      }
      for (let i = start; i < end; i++) {
        const kind = nodes[i]!.kind;
        if (kind !== previousKind) {
          let code = this.kindCodes.get(kind);
          if (code === undefined) {
            code = this.kindCodes.size;
            if (code >= ABSENT) throw new InternalCompilerError("more IR node kinds than codes");
            this.kindCodes.set(kind, code);
          }
          previousKind = kind;
          previousCode = code;
        }
        codes[i] = previousCode;
        present[f * 8 + (previousCode >>> 5)]! |= 1 << (previousCode & 31);
      }
    }
    this.codes = codes;
    this.present = present;
    for (const [kind, code] of this.kindCodes)
      if (statementKinds.has(kind)) this.statements[code] = 1;
    const total = nodes.length;
    const kindCount = this.kindCodes.size;
    const counts = new Int32Array(kindCount);
    for (let i = 0; i < total; i++) {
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
    const kindPositions = new Int32Array(total);
    for (let i = 0; i < total; i++) {
      const c = codes[i]!;
      const at = counts[c]!;
      counts[c] = at + 1;
      kindPositions[at] = i;
    }
    this.kindStarts = kindStarts;
    this.kindPositions = kindPositions;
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
    // A type object's children never change: one visit covers its tree.
    const addType = (type: IrType): boolean => {
      if (seenTypes.has(type)) return true;
      seenTypes.add(type);
      types.push(type);
      return everyTypeChild(type, addType);
    };
    const { nodes, codes, statements } = this;
    for (let i = 0; i < nodes.length; i++)
      if (statements[codes[i]!] === 0) addType((nodes[i]! as IrExpr).type);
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
    const { nodes, codes, statements } = this;
    for (let i = 0; i < nodes.length; i++) {
      if (statements[codes[i]!] !== 0) continue;
      const node = nodes[i]! as IrExpr;
      if (!wanted.has(node)) continue;
      if (found.has(node)) return null;
      found.add(node);
      positions.push(i);
    }
    return found.size === wanted.size ? positions : null;
  }

  /** The expressions at `positions` (expressionPositions). */
  expressionsAt(positions: readonly number[]): IrExpr[] {
    return positions.map((position) => {
      const code = this.codes[position];
      if (code === undefined || this.statements[code] !== 0)
        throw new InternalCompilerError(`no IR expression at index position ${position}`);
      return this.nodes[position]! as IrExpr;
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
    return f === undefined ? undefined : this.starts[f + 1]! - this.starts[f]!;
  }

  /** Calls `note` with each recorded node of `fn` whose kind `scan` names,
   * in walk order, until it answers false. False (nothing called) when
   * `fn` is not recorded. */
  visit(fn: IrFunction, scan: IrKindScan, note: IrNodeNote): boolean {
    const f = this.functionIndex.get(fn);
    if (f === undefined) return false;
    const pBase = f * 8;
    const present = this.present;
    const words = scan.words;
    let any = 0;
    for (let w = 0; w < 8; w++) any |= present[pBase + w]! & words[w]!;
    if (any === 0) return true;
    const start = this.starts[f]!;
    const end = this.starts[f + 1]!;
    const fnLen = end - start;
    const codeList = scan.codeList;
    const nCodes = codeList.length;
    const { nodes, statements } = this;
    // Use CSR kind-position binary search when the function is large enough
    // that jumping directly to matching kind positions beats scanning codes[].
    if (fnLen > 24 && nCodes <= 24) {
      const { kindStarts, kindPositions } = this;
      if (nCodes === 1) {
        const c = codeList[0]!;
        const isStmt = statements[c] !== 0;
        const kEnd = kindStarts[c + 1]!;
        for (let lo = lowerBound(kindPositions, kindStarts[c]!, kEnd, start); lo < kEnd; lo++) {
          const pos = kindPositions[lo]!;
          if (pos >= end) break;
          if (note(nodes[pos]!, isStmt) === false) break;
        }
        return true;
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
        for (
          let lo = lowerBound(kindPositions, kindStarts[firstCode]!, kEnd, start);
          lo < kEnd;
          lo++
        ) {
          const pos = kindPositions[lo]!;
          if (pos >= end) break;
          if (note(nodes[pos]!, isStmt) === false) break;
        }
        return true;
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
            if (note(nodes[p]!, isStmt0) === false) break;
          } else {
            const p = pos1;
            lo1++;
            pos1 = lo1 < lim1 ? kindPositions[lo1]! : end;
            if (note(nodes[p]!, isStmt1) === false) break;
          }
        }
        return true;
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
            if (note(nodes[bestPos]!, statements[mCode[best]!] !== 0) === false) break;
          }
        } finally {
          if (!reentrant) this.merging = false;
        }
        return true;
      }
    }
    const codes = this.codes;
    const table = scan.table;
    for (let i = start; i < end; i++) {
      const code = codes[i]!;
      if (table[code] !== 0 && note(nodes[i]!, statements[code] !== 0) === false) break;
    }
    return true;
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
  if (scan === undefined) return false;
  let found = false;
  const recorded = scan.index.visit(fn, scan, (node, statement) => {
    found = test(node, statement);
    return !found;
  });
  return recorded && !found;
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
