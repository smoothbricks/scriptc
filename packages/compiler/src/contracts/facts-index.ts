/* The caller's proven facts (facts.ts) bound to this build's IR. */

import { SourceLocations, type SourceLocationsSnapshot } from "../backend/source-locations.js";
import { RESULT_ENTRY_PREFIX } from "../backend/result-slots.js";
import { stripCloneSuffix } from "../ir/clone-contracts.js";
import { byteNumberAccess } from "../ir/byte-numbers.js";
import { BYTES_ELEMENT_SIZE } from "../ir/ir.js";
import type { IrClassDef, IrExpr, IrFunction, IrLocal, IrStmt, SrcLoc } from "../ir/ir.js";
import type { IntegerRange, IntegerSlotFacts } from "../ir/integer-ranges.js";
import type { ByteSearchLoop } from "../ir/byte-search-loops.js";
import { everyStmtList } from "../ir/traverse.js";
import type {
  AccessKind,
  ByteSearchFact,
  EntryFact,
  EntryRequirements,
  FactsRefusal,
  FunctionFacts,
  ModuleFacts,
  ProvenFacts,
  ProvenIntegerRange,
  SourceBytes,
} from "./facts.js";

/** Build a one-time UTF-16 code-unit -> UTF-8 byte-offset prefix table for a non-ASCII source file.
 * Matches `Buffer.byteLength(sourceText.slice(0, clamped), "utf8")` for every index, including
 * surrogate pairs (4 UTF-8 bytes) and lone surrogates (U+FFFD = 3 UTF-8 bytes). */
function buildUtf16ToUtf8Table(sourceText: string): Uint32Array {
  const len = sourceText.length;
  const table = new Uint32Array(len + 1);
  let byteOff = 0;
  for (let i = 0; i < len; i += 1) {
    table[i] = byteOff;
    const c = sourceText.charCodeAt(i);
    if (c < 0x80) {
      byteOff += 1;
    } else if (c < 0x800) {
      byteOff += 2;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = sourceText.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        // Surrogate pair: 4 UTF-8 bytes across 2 UTF-16 code units.
        // Slicing between the pair would yield a lone high surrogate (3 bytes).
        table[i + 1] = byteOff + 3;
        byteOff += 4;
        i += 1;
        continue;
      }
      byteOff += 3;
    } else {
      byteOff += 3;
    }
  }
  table[len] = byteOff;
  return table;
}

/** Whether `facts` may be spent: the function's entry obligations, if it
 * has any, are established at every call. An open body keeps checked
 * lowering: none of its other facts grant anything. */
export function spendable(facts: FunctionFacts): boolean {
  // A provider outside the type system may omit the field or misspell it:
  // only an explicit null (no obligations) or established obligations grant.
  const requirements: EntryRequirements | null | undefined = facts.requirements;
  return requirements === null || requirements?.established === true;
}

/** An entry fact the code generator can state: integer parameter indices,
 * and the bound's offset and shift in the ranges the IR's arithmetic holds. */
function wellFormed(fact: EntryFact): boolean {
  if (!Number.isInteger(fact.paramIndex) || fact.paramIndex < 0) return false;
  if (fact.kind === "nonNeg" || fact.kind === "asciiString") return true;
  if (fact.kind === "exactLength" || fact.kind === "minLength") {
    return Number.isInteger(fact.length) && fact.length >= 0 && fact.length <= 0x7fffffff;
  }
  return (
    Number.isInteger(fact.bytesParamIndex) &&
    fact.bytesParamIndex >= 0 &&
    Number.isInteger(fact.offset) &&
    fact.offset >= 0 &&
    fact.offset <= 0x7fffffff &&
    Number.isInteger(fact.shift) &&
    fact.shift >= 0 &&
    fact.shift <= 30
  );
}

/** Whether `e` is a BigInt literal zero (`0n`, `-0n`): a divisor the IR
 * knows is zero contradicts any fact that it is not. */
function zeroBigIntLiteral(e: IrExpr | undefined): boolean {
  if (e?.kind === "libCall" && e.fn === "bigint.neg" && e.args.length === 1)
    return zeroBigIntLiteral(e.args[0]);
  if (e?.kind !== "libCall" || e.fn !== "bigint.parse" || e.args[0]?.kind !== "strLit")
    return false;
  try {
    return BigInt(e.args[0].value) === 0n;
  } catch {
    return false;
  }
}
/** The bytes one access of `recv`'s element reads or writes; 0 for a
 * receiver that is no TypedArray, which no fact covers. */
function elementWidth(recv: IrExpr | undefined): number {
  return recv?.type.kind === "bytes" ? BYTES_ELEMENT_SIZE[recv.type.elem] : 0;
}

/** A file the provider refused, with its reason. */
export interface FactsFileRefusal {
  readonly file: string;
  readonly reason: string;
}

/** Plain-data per-function facts extracted once on the main thread before
 * spawning workers: zero closures, zero host FFI callbacks, 100% pinnable. */
export interface PrewarmedFunctionFacts {
  readonly checkFree: boolean;
  readonly exportInto: boolean;
  readonly requirements: EntryRequirements | null;
  readonly disjointParams: readonly (readonly [number, number])[];
  readonly inBoundsKeys: ReadonlySet<string>;
  readonly nonZeroKeys: ReadonlySet<string>;
  readonly stepLocalKeys: ReadonlySet<string>;
  readonly heapPlacementKeys: ReadonlySet<string>;
  readonly exprRanges: ReadonlyMap<string, IntegerRange>;
}

/** Plain-data snapshot of a FactsIndex for concurrent worker threads. */
export interface WorkerFactsSnapshot {
  readonly positions: SourceLocationsSnapshot;
  readonly utf8OffsetTables: ReadonlyMap<string, Uint32Array | null>;
  readonly byFn: ReadonlyMap<string, PrewarmedFunctionFacts>;
}

function spanKey(bytes: SourceBytes): string {
  return `${bytes.startByte}:${bytes.endByte}`;
}

function accessKey(
  bytes: SourceBytes,
  kind: AccessKind,
  width: number,
  receiver: readonly string[],
  statement: boolean,
): string {
  return `${bytes.startByte}:${bytes.endByte}:${kind}:${width}:${statement ? 1 : 0}:${receiver.join("\0")}`;
}

function prewarmedFallbackInBounds(): boolean {
  return false;
}
function prewarmedFallbackNonZero(): boolean {
  return false;
}
function prewarmedFallbackStepLocal(): boolean {
  return false;
}
function prewarmedFallbackByteSearch(): ByteSearchFact | undefined {
  return undefined;
}

/** The caller's facts bound against exact source texts: the files as
 * written, each location read through `positions` (SourceLocations), so a
 * fact proven on a file binds where the build compiled the file in a
 * rewritten form. The provider is asked once per file. */
export class FactsIndex {
  private readonly modules = new Map<string, ModuleFacts | FactsRefusal | undefined>();
  private readonly methodNames = new Map<string, string>();
  /** Per-file UTF-16 -> UTF-8 offset prefix table, or `null` when the file is pure ASCII. */
  private readonly utf8OffsetTables = new Map<string, Uint32Array | null>();
  /** Non-null on worker-snapshot instances: pure plain-data facts with zero
   * closures or host FFI calls. */
  private prewarmed: ReadonlyMap<string, PrewarmedFunctionFacts> | null = null;
  private workerMode = false;

  constructor(
    readonly facts: ProvenFacts,
    private readonly positions: SourceLocations,
    classes?: readonly IrClassDef[],
  ) {
    for (const cls of classes ?? []) {
      if (!cls.jsName) continue;
      for (const own of cls.methods ?? []) {
        if (!cls.abstractMethods?.includes(own)) {
          this.methodNames.set(`%${cls.name}.${own}`, `${cls.jsName}.${own}`);
        }
      }
    }
  }

  /** Creates a worker-safe FactsIndex backed strictly by a plain-data
   * `WorkerFactsSnapshot` (never invokes host FFI or mutates shared maps). */
  static fromWorkerSnapshot(snapshot: WorkerFactsSnapshot): FactsIndex {
    const emptyFacts: ProvenFacts = {
      identity: new Uint8Array(0),
      module: () => undefined,
    };
    const idx = new FactsIndex(emptyFacts, SourceLocations.fromWorkerSnapshot(snapshot.positions));
    idx.prewarmed = snapshot.byFn;
    idx.workerMode = true;
    for (const [file, table] of snapshot.utf8OffsetTables) {
      idx.utf8OffsetTables.set(file, table);
    }
    return idx;
  }

  /** Precomputes plain-data per-function facts and UTF-8 offset tables for all
   * `functions` on the main thread so worker threads never call TLS host FFI
   * callbacks or mutate shared caches. */
  snapshotForWorkers(functions: readonly IrFunction[]): WorkerFactsSnapshot {
    const byFn = new Map<string, PrewarmedFunctionFacts>();
    const files = new Set<string>();
    for (let i = 0; i < functions.length; i++) {
      const fn = functions[i]!;
      if (fn.loc.file !== "") files.add(fn.loc.file);
    }
    this.positions.prewarm(files);
    for (const file of files) {
      const text = this.positions.text(file);
      if (text !== undefined) this.utf8Offset(file, text, text.length);
    }
    for (let i = 0; i < functions.length; i++) {
      const fn = functions[i]!;
      const fnFacts = this.functionFor(fn);
      if (fnFacts === null) continue;
      const inBoundsKeys = new Set<string>();
      const nonZeroKeys = new Set<string>();
      const stepLocalKeys = new Set<string>();
      const heapPlacementKeys = new Set<string>();
      const exprRanges = new Map<string, IntegerRange>();

      const localNames = new Map<string, string>();
      for (const l of fn.locals) localNames.set(l.id, l.name);
      for (const p of fn.params) localNames.set(p.localId, p.name);
      const receiverNames = (recv: IrExpr | undefined): readonly string[] => {
        if (recv?.kind === "varRef") {
          const name = localNames.get(recv.localId);
          return name === undefined ? [] : [name, recv.localId];
        }
        if (recv?.kind === "fieldGet") {
          const objName =
            recv.obj.kind === "varRef" ? localNames.get(recv.obj.localId) : undefined;
          return objName === undefined ? [recv.field] : [recv.field, `${objName}.${recv.field}`];
        }
        return [];
      };
      const isSpendable = spendable(fnFacts);
      const allowSync = !fn.async && !fn.generator;
      const recordInBounds = (
        loc: SrcLoc,
        recv: IrExpr | undefined,
        kind: AccessKind,
        width: number,
        statement = false,
      ): void => {
        if (!allowSync || !isSpendable) return;
        const receiver = receiverNames(recv);
        if (receiver.length === 0) return;
        const bytes = this.bytesOf(loc);
        if (fnFacts.inBounds({ ...bytes, kind, width, receiver, statement })) {
          inBoundsKeys.add(accessKey(bytes, kind, width, receiver, statement));
        }
      };

      everyStmtList(fn.body, {
        expr: (e) => {
          if (e.kind === "bytesIntrinsic") {
            const bn = byteNumberAccess(e);
            if (e.method === "get") {
              recordInBounds(e.loc, e.receiver, "typedArrayGet", elementWidth(e.receiver));
            } else if (bn !== null) {
              const kind: AccessKind = bn.write
                ? bn.dataView
                  ? "dataViewSet"
                  : "bufferWrite"
                : bn.dataView
                  ? "dataViewGet"
                  : "bufferRead";
              recordInBounds(e.loc, e.receiver, kind, bn.width);
            }
          } else if (e.kind === "call" && e.callee.startsWith("%bytes.idxOr.")) {
            recordInBounds(e.loc, e.args[0], "typedArrayGet", elementWidth(e.args[0]));
          } else if (e.kind === "libCall") {
            if (e.fn === "bigint.dataViewGet") recordInBounds(e.loc, e.args[0], "dataViewGet", 8);
            else if (e.fn === "bigint.bufferRead")
              recordInBounds(e.loc, e.args[0], "bufferRead", 8);
            else if (e.fn === "bigint.dataViewSet")
              recordInBounds(e.loc, e.args[0], "dataViewSet", 8);
            else if (e.fn === "bigint.bufferWrite")
              recordInBounds(e.loc, e.args[0], "bufferWrite", 8);
          }

          if (isSpendable) {
            if (
              e.kind === "libCall" &&
              (e.fn === "bigint.div" || e.fn === "bigint.mod") &&
              e.args.length === 2 &&
              !zeroBigIntLiteral(e.args[1])
            ) {
              const b1 = this.bytesOf(e.loc);
              if (fnFacts.nonZero(b1)) nonZeroKeys.add(spanKey(b1));
              const b2 = this.bytesOf(e.args[1]!.loc);
              if (fnFacts.nonZero(b2)) nonZeroKeys.add(spanKey(b2));
            } else if (
              e.kind === "bin" &&
              (e.op === "/" || e.op === "%") &&
              e.type.kind === "f64" &&
              !(e.right.kind === "numLit" && e.right.value === 0)
            ) {
              const b1 = this.bytesOf(e.loc);
              if (fnFacts.nonZero(b1)) nonZeroKeys.add(spanKey(b1));
              const b2 = this.bytesOf(e.right.loc);
              if (fnFacts.nonZero(b2)) nonZeroKeys.add(spanKey(b2));
            }
          }

          if (allowSync && (e.kind === "recordLit" || e.kind === "new")) {
            const b = this.bytesOf(e.loc);
            if (fnFacts.stepLocal(b)) stepLocalKeys.add(spanKey(b));
          }

          if (
            fnFacts.placement !== undefined &&
            (e.kind === "recordLit" ||
              e.kind === "recordClone" ||
              e.kind === "new" ||
              e.kind === "call")
          ) {
            const b = this.bytesOf(e.loc);
            if (fnFacts.placement(b) === "heap") heapPlacementKeys.add(spanKey(b));
          }

          if (allowSync && isSpendable && fnFacts.exprRange !== undefined && e.type.kind === "f64") {
            const b = this.bytesOf(e.loc);
            const r = fnFacts.exprRange(b);
            if (
              r !== undefined &&
              Number.isSafeInteger(r.min) &&
              Number.isSafeInteger(r.max) &&
              !Object.is(r.min, -0) &&
              !Object.is(r.max, -0) &&
              r.min <= r.max
            ) {
              exprRanges.set(spanKey(b), { min: r.min, max: r.max });
            }
          }
          return true;
        },
        stmt: (s) => {
          if (s.kind === "bytesSet")
            recordInBounds(s.loc, s.arr, "typedArraySet", elementWidth(s.arr), true);
          return true;
        },
      });

      byFn.set(fn.name, {
        checkFree: fnFacts.checkFree,
        exportInto: fnFacts.exportInto === true,
        requirements: fnFacts.requirements,
        disjointParams: fnFacts.disjointParams,
        inBoundsKeys,
        nonZeroKeys,
        stepLocalKeys,
        heapPlacementKeys,
        exprRanges,
      });
    }
    return {
      positions: this.positions.snapshotForWorkers(),
      utf8OffsetTables: this.utf8OffsetTables,
      byFn,
    };
  }

  private moduleOf(file: string): ModuleFacts | FactsRefusal | undefined {
    if (this.modules.has(file)) return this.modules.get(file);
    const text = this.positions.text(file);
    const answer = text === undefined ? undefined : this.facts.module(file, text);
    this.modules.set(file, answer);
    return answer;
  }

  /** The files of `files` the provider refuses, in order. */
  refusals(files: readonly string[]): FactsFileRefusal[] {
    const out: FactsFileRefusal[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      if (seen.has(file)) continue;
      seen.add(file);
      const answer = this.moduleOf(file);
      if (answer !== undefined && "refused" in answer) out.push({ file, reason: answer.refused });
    }
    return out;
  }

  private utf8Offset(file: string, text: string, utf16Offset: number): number {
    if (utf16Offset <= 0) return 0;
    const clamped = utf16Offset < text.length ? utf16Offset : text.length;
    let table = this.utf8OffsetTables.get(file);
    if (table === undefined) {
      table = Buffer.byteLength(text, "utf8") === text.length ? null : buildUtf16ToUtf8Table(text);
      if (!this.workerMode) this.utf8OffsetTables.set(file, table);
    }
    return table === null ? clamped : table[clamped]!;
  }

  private bytesOf(loc: SrcLoc): SourceBytes {
    const span = this.positions.span(loc);
    const text = this.positions.text(loc.file);
    if (text === undefined) return { startByte: span.start, endByte: span.end };
    return {
      startByte: this.utf8Offset(loc.file, text, span.start),
      endByte: this.utf8Offset(loc.file, text, span.end),
    };
  }

  /** The provider's facts for `fn`, or null when it holds none. */
  functionFor(fn: IrFunction): FunctionFacts | null {
    if (this.prewarmed !== null) {
      const pre = this.prewarmed.get(fn.name);
      if (pre === undefined) return null;
      return {
        checkFree: pre.checkFree,
        ...(pre.exportInto ? { exportInto: true } : {}),
        requirements: pre.requirements,
        disjointParams: pre.disjointParams,
        inBounds: prewarmedFallbackInBounds,
        nonZero: prewarmedFallbackNonZero,
        stepLocal: prewarmedFallbackStepLocal,
        byteSearch: prewarmedFallbackByteSearch,
        ...(pre.heapPlacementKeys.size > 0 ? { placement: () => undefined } : {}),
        ...(pre.exprRanges.size > 0 ? { exprRange: () => undefined } : {}),
      };
    }
    const mod = this.moduleOf(fn.loc.file);
    if (mod === undefined || "refused" in mod) return null;
    const { startByte, endByte } = this.bytesOf(fn.loc);
    const pos = this.positions.position(fn.loc);
    const at = {
      startByte,
      endByte,
      line: pos?.line ?? 0,
      col: pos?.column ?? 0,
    };
    // The class declaration owns its instance method's IR binding.
    const method = this.methodNames.get(fn.name);
    if (method !== undefined) return mod.function({ ...at, names: [method], method: true }) ?? null;
    const rawName = fn.name.startsWith(RESULT_ENTRY_PREFIX)
      ? fn.name.slice(RESULT_ENTRY_PREFIX.length)
      : fn.name;
    const baseName = stripCloneSuffix(rawName);
    const names = new Set<string>([fn.name, rawName, baseName]);
    if (fn.sourceName) names.add(fn.sourceName);
    return mod.function({ ...at, names: [...names], method: false }) ?? null;
  }

  /** Every TypedArray / DataView / Buffer access node in `fn` the facts
   * prove in bounds. */
  attestedAccesses(fn: IrFunction, facts: FunctionFacts): Set<IrExpr | IrStmt> {
    const nodes = new Set<IrExpr | IrStmt>();
    if (fn.async || fn.generator || !spendable(facts)) return nodes;

    const localNames = new Map<string, string>();
    for (const l of fn.locals) localNames.set(l.id, l.name);
    for (const p of fn.params) localNames.set(p.localId, p.name);

    const receiverNames = (recv: IrExpr | undefined): readonly string[] => {
      if (recv?.kind === "varRef") {
        const name = localNames.get(recv.localId);
        return name === undefined ? [] : [name, recv.localId];
      }
      if (recv?.kind === "fieldGet") {
        const objName = recv.obj.kind === "varRef" ? localNames.get(recv.obj.localId) : undefined;
        return objName === undefined ? [recv.field] : [recv.field, `${objName}.${recv.field}`];
      }
      return [];
    };

    const pre = this.prewarmed?.get(fn.name);
    const prove = (
      node: IrExpr | IrStmt,
      loc: SrcLoc,
      recv: IrExpr | undefined,
      kind: AccessKind,
      width: number,
      statement = false,
    ): void => {
      const receiver = receiverNames(recv);
      if (receiver.length === 0) return;
      const bytes = this.bytesOf(loc);
      const ok =
        pre !== undefined
          ? pre.inBoundsKeys.has(accessKey(bytes, kind, width, receiver, statement))
          : facts.inBounds({ ...bytes, kind, width, receiver, statement });
      if (ok) nodes.add(node);
    };

    everyStmtList(fn.body, {
      expr: (e) => {
        if (e.kind === "bytesIntrinsic") {
          const bn = byteNumberAccess(e);
          // A bulk copy (setFrom) takes no fact: an element's proof does not cover it.
          if (e.method === "get") {
            prove(e, e.loc, e.receiver, "typedArrayGet", elementWidth(e.receiver));
          } else if (bn !== null) {
            const kind: AccessKind = bn.write
              ? bn.dataView
                ? "dataViewSet"
                : "bufferWrite"
              : bn.dataView
                ? "dataViewGet"
                : "bufferRead";
            prove(e, e.loc, e.receiver, kind, bn.width);
          }
        } else if (e.kind === "call" && e.callee.startsWith("%bytes.idxOr.")) {
          prove(e, e.loc, e.args[0], "typedArrayGet", elementWidth(e.args[0]));
        } else if (e.kind === "libCall") {
          if (e.fn === "bigint.dataViewGet") prove(e, e.loc, e.args[0], "dataViewGet", 8);
          else if (e.fn === "bigint.bufferRead") prove(e, e.loc, e.args[0], "bufferRead", 8);
          else if (e.fn === "bigint.dataViewSet") prove(e, e.loc, e.args[0], "dataViewSet", 8);
          else if (e.fn === "bigint.bufferWrite") prove(e, e.loc, e.args[0], "bufferWrite", 8);
        }
        return true;
      },
      stmt: (s) => {
        if (s.kind === "bytesSet")
          prove(s, s.loc, s.arr, "typedArraySet", elementWidth(s.arr), true);
        return true;
      },
    });

    return nodes;
  }

  /**
   * Every `bigint.div` / `bigint.mod` or numeric `/` / `%` node of `fn` whose
   * divisor the facts prove non-zero, named by the operation's span or the
   * divisor's.
   */
  attestedNonZeroDivisors(fn: IrFunction, facts: FunctionFacts): Set<IrExpr> {
    const out = new Set<IrExpr>();
    if (!spendable(facts)) return out;
    const pre = this.prewarmed?.get(fn.name);
    const isNonZero = (loc: SrcLoc): boolean => {
      const b = this.bytesOf(loc);
      return pre !== undefined ? pre.nonZeroKeys.has(spanKey(b)) : facts.nonZero(b);
    };
    everyStmtList(fn.body, {
      expr: (e) => {
        if (
          e.kind === "libCall" &&
          (e.fn === "bigint.div" || e.fn === "bigint.mod") &&
          e.args.length === 2 &&
          !zeroBigIntLiteral(e.args[1]) &&
          (isNonZero(e.loc) || isNonZero(e.args[1]!.loc))
        ) {
          out.add(e);
        } else if (
          e.kind === "bin" &&
          (e.op === "/" || e.op === "%") &&
          e.type.kind === "f64" &&
          !(e.right.kind === "numLit" && e.right.value === 0) &&
          (isNonZero(e.loc) || isNonZero(e.right.loc))
        ) {
          out.add(e);
        }
        return true;
      },
      stmt: () => true,
    });
    return out;
  }

  /** The allocations of `fn` the facts prove step-local: an object literal
   * or a `new` whose source span is exactly a proven one. Generators and
   * async functions get none: their frames outlive a step. */
  attestedStepLocal(fn: IrFunction, facts: FunctionFacts): Set<IrExpr> {
    const out = new Set<IrExpr>();
    if (fn.async || fn.generator) return out;
    const pre = this.prewarmed?.get(fn.name);
    everyStmtList(fn.body, {
      expr: (e) => {
        if (e.kind === "recordLit" || e.kind === "new") {
          const b = this.bytesOf(e.loc);
          const ok = pre !== undefined ? pre.stepLocalKeys.has(spanKey(b)) : facts.stepLocal(b);
          if (ok) out.add(e);
        }
        return true;
      },
      stmt: () => true,
    });
    return out;
  }

  /** The allocations of `fn` the facts place on the heap (FunctionFacts
   * placement): the object literals, spread copies, constructions and calls
   * whose source span is exactly a vetoed one. */
  heapPlacements(fn: IrFunction, facts: FunctionFacts): Set<IrExpr> {
    const out = new Set<IrExpr>();
    const pre = this.prewarmed?.get(fn.name);
    if (pre !== undefined) {
      if (pre.heapPlacementKeys.size === 0) return out;
      everyStmtList(fn.body, {
        expr: (e) => {
          if (
            (e.kind === "recordLit" ||
              e.kind === "recordClone" ||
              e.kind === "new" ||
              e.kind === "call") &&
            pre.heapPlacementKeys.has(spanKey(this.bytesOf(e.loc)))
          )
            out.add(e);
          return true;
        },
        stmt: () => true,
      });
      return out;
    }
    if (facts.placement === undefined) return out;
    const query = facts.placement;
    everyStmtList(fn.body, {
      expr: (e) => {
        if (
          (e.kind === "recordLit" ||
            e.kind === "recordClone" ||
            e.kind === "new" ||
            e.kind === "call") &&
          query(this.bytesOf(e.loc)) === "heap"
        )
          out.add(e);
        return true;
      },
      stmt: () => true,
    });
    return out;
  }

  /** The byte search `facts` prove at the canonical loop `s` of `fn`
   * (ir/byte-search-loops.ts), or undefined. Its operands are named by their
   * source names, and each is a parameter or a local of `fn` itself. */
  byteSearch(
    fn: IrFunction,
    facts: FunctionFacts,
    s: IrStmt,
    loop: ByteSearchLoop,
  ): ByteSearchFact | undefined {
    if (fn.async || fn.generator || !spendable(facts)) return undefined;
    const captured = new Set(
      [...(fn.captures ?? []), ...(fn.classCaptures ?? [])].map((capture) => capture.localId),
    );
    const own = new Map<string, Pick<IrLocal, "name">>();
    for (const l of fn.locals) own.set(l.id, l);
    for (const p of fn.params) own.set(p.localId, p);
    const name = (id: string): string | undefined =>
      captured.has(id) ? undefined : own.get(id)?.name;
    const receiver = name(loop.receiver.localId);
    const base = name(loop.base.localId);
    const end = name(loop.end.localId);
    const needle = name(loop.needle.localId);
    if (receiver === undefined || base === undefined || end === undefined || needle === undefined)
      return undefined;
    const fact = facts.byteSearch({
      ...this.bytesOf(s.loc),
      kind: loop.kind,
      receiver,
      base,
      end,
      needle,
    });
    // A provider outside the type system may answer any width or tail.
    const width: number | undefined = fact?.width;
    const tail: string | undefined = fact?.tail;
    return (width === 4 || width === 16) && (tail === "proven" || tail === "selector")
      ? fact
      : undefined;
  }

  /** The entry obligations of `fn` the code generator may assume at entry:
   * those its facts state, once they are established at every call. */
  verifiedRequires(fn: IrFunction, facts: FunctionFacts): readonly EntryFact[] {
    // Direct-callback specialization clones remove callback parameters, which
    // can shift parameter indices relative to the source signature.
    if (
      facts.requirements?.established !== true ||
      fn.async ||
      fn.generator ||
      /\.fn\d+_*$/.test(fn.name)
    )
      return [];
    return facts.requirements.facts.filter(wellFormed);
  }

  /**
   * Proven exact-integer expression ranges for `fn`, validated fail-closed
   * against IR literals and safe-integer bounds.
   */
  attestedExprRanges(fn: IrFunction, facts: FunctionFacts): Map<IrExpr, IntegerRange> {
    const out = new Map<IrExpr, IntegerRange>();
    if (fn.async || fn.generator || !spendable(facts)) return out;
    const pre = this.prewarmed?.get(fn.name);
    if (pre !== undefined) {
      if (pre.exprRanges.size === 0) return out;
      everyStmtList(fn.body, {
        expr: (e) => {
          if (e.type.kind !== "f64") return true;
          const range = pre.exprRanges.get(spanKey(this.bytesOf(e.loc)));
          if (range === undefined) return true;
          if (
            e.kind === "numLit" &&
            (!Number.isSafeInteger(e.value) ||
              Object.is(e.value, -0) ||
              e.value < range.min ||
              e.value > range.max)
          )
            return true;
          out.set(e, range);
          return true;
        },
        stmt: () => true,
      });
      return out;
    }
    if (facts.exprRange === undefined) return out;
    const query = facts.exprRange;
    const valid = (r: ProvenIntegerRange | undefined): IntegerRange | undefined => {
      if (
        r === undefined ||
        !Number.isSafeInteger(r.min) ||
        !Number.isSafeInteger(r.max) ||
        Object.is(r.min, -0) ||
        Object.is(r.max, -0) ||
        r.min > r.max
      )
        return undefined;
      return { min: r.min, max: r.max };
    };
    everyStmtList(fn.body, {
      expr: (e) => {
        if (e.type.kind !== "f64") return true;
        const range = valid(query(this.bytesOf(e.loc)));
        if (range === undefined) return true;
        // A numeric literal that contradicts the proven range drops the fact.
        if (
          e.kind === "numLit" &&
          (!Number.isSafeInteger(e.value) ||
            Object.is(e.value, -0) ||
            e.value < range.min ||
            e.value > range.max)
        )
          return true;
        out.set(e, range);
        return true;
      },
      stmt: () => true,
    });
    return out;
  }

  /**
   * Proven in-bounds TypedArray reads and expression integer ranges for
   * `analyzeIntegerRanges` / `analyzeIntegerRangeFacts`, matching
   * `expr-bytes.ts:emitScopedBytesGet`: an attested `bytesIntrinsic` `"get"`
   * with `invalidNaN: true` is non-NaN only in a spendable CheckFree function
   * (any index), or otherwise when its index is a proven exact integer.
   */
  provenBytesGetsFor(
    fn: IrFunction,
    isCheckFree: boolean,
    attested?: ReadonlySet<IrExpr | IrStmt>,
    facts?: FunctionFacts | null,
  ): Pick<IntegerSlotFacts, "provenBytesGets" | "provenBytesGetsCheckFree" | "exprRanges"> {
    if (fn.async || fn.generator) return {};
    const fnFacts = facts !== undefined ? facts : this.functionFor(fn);
    if (fnFacts === null || !spendable(fnFacts)) return {};
    const gets = attested ?? this.attestedAccesses(fn, fnFacts);
    const exprRanges = this.attestedExprRanges(fn, fnFacts);
    if (gets.size === 0 && exprRanges.size === 0) return {};
    return {
      ...(gets.size > 0
        ? {
            provenBytesGets: gets,
            ...(isCheckFree && fnFacts.checkFree ? { provenBytesGetsCheckFree: true } : {}),
          }
        : {}),
      ...(exprRanges.size > 0 ? { exprRanges } : {}),
    };
  }
}
