import type { IrExpr, IrStmt, IrModule } from "./ir.js";
import { lacksNode, LOCAL_BINDING_KINDS, type IrNodeIndex, type IrNodeKind } from "./node-index.js";
import { everyExprChild, everyStmtChild } from "./traverse.js";

const NUMERIC_TABLE_SCAN_KINDS: readonly IrNodeKind[] = [
  "varRef",
  "closure",
  "classRef",
  ...LOCAL_BINDING_KINDS,
];

export interface ConstantNumericTable {
  symbol: string;
  values: readonly number[];
}

const MAX_TABLE_ELEMENTS = 256;

/** A literal of up to this many elements keeps its slots inside the array's
 * own block (SCR_ARR_KNOWN_INLINE_MAX, scr_array.c); a larger one takes
 * storage of its own, which the table in the image replaces. */
const MIN_STATIC_ELEMENTS = 17;

function literalNumber(expr: IrExpr): number | null {
  if (expr.kind === "numLit") return expr.value;
  if (expr.kind === "unary" && expr.op === "-") {
    const value = literalNumber(expr.operand);
    if (value !== null) return -value;
  }
  return null;
}

export interface NumericTablesResult {
  readonly constantNumericTables: ReadonlyMap<string, ConstantNumericTable>;
  readonly staticArrayTables: ReadonlySet<IrExpr>;
  readonly staticArrayTableFunctions: ReadonlySet<string>;
}

/** Single-pass computation of both `constantNumericTables` and
 * `staticArrayTables` over `mod`. Avoids scanning all function bodies twice. */
export function findNumericTables(mod: IrModule, nodes?: IrNodeIndex): NumericTablesResult {
  const candidates = new Map<
    string,
    {
      values: number[] | null;
      node: IrExpr | null;
      ownerFn: string | null;
      writes: number;
      readsBase: number;
      readsExtra: number;
      rejectedBase: boolean;
      rejectedStatic: boolean;
    }
  >();
  for (const global of mod.globals ?? []) {
    if (!global.mutable && global.type.kind === "array" && global.type.elem.kind === "f64") {
      candidates.set(global.id, {
        values: null,
        node: null,
        ownerFn: null,
        writes: 0,
        readsBase: 0,
        readsExtra: 0,
        rejectedBase: false,
        rejectedStatic: false,
      });
    }
  }
  if (candidates.size === 0) {
    return {
      constantNumericTables: new Map(),
      staticArrayTables: new Set(),
      staticArrayTableFunctions: new Set(),
    };
  }
  /* The lifted `a[i]` helpers, by their reserved name (`%` cannot begin a
   * source name); their bodies only read the array. */
  const readerNames = new Set<string>();
  for (const fn of mod.functions) {
    if (fn.name.startsWith("%arr.idxOr.") && fn.params.length === 2) readerNames.add(fn.name);
  }

  function candidateFor(e: IrExpr) {
    return e.kind === "varRef" && e.type.kind === "array" && e.type.elem.kind === "f64"
      ? candidates.get(e.localId)
      : undefined;
  }

  function rejectBoth(id: string): void {
    const candidate = candidates.get(id);
    if (candidate) {
      candidate.rejectedBase = true;
      candidate.rejectedStatic = true;
    }
  }

  function expr(node: IrExpr): boolean {
    switch (node.kind) {
      case "closure":
      case "classRef":
        for (const id of node.captures ?? []) rejectBoth(id);
        break;
      case "arrIntrinsic": {
        const candidate = candidateFor(node.receiver);
        if (
          candidate &&
          ((node.method === "getNumber" && node.args.length === 1) ||
            (node.method === "length" && node.args.length === 0))
        ) {
          if (node.method === "getNumber") candidate.readsBase++;
          for (let i = 0; i < node.args.length; i++) if (!expr(node.args[i]!)) return false;
          return true;
        }
        break;
      }
      case "arrayGet":
      case "arrayHas":
      case "arrayState": {
        const candidate = candidateFor(node.arr);
        if (candidate) {
          // The scan that places the literal counts every indexed read; the
          // constant-data scan leaves these uncounted, so its tables are
          // unchanged.
          candidate.readsExtra++;
          return expr(node.index);
        }
        break;
      }
      case "call": {
        const candidate =
          readerNames.has(node.callee) && node.args.length === 2
            ? candidateFor(node.args[0]!)
            : undefined;
        if (candidate) {
          // Without `readers`, `%arr.idxOr.*` rejects the array argument for
          // constantNumericTables while keeping it eligible for staticArrayTables.
          candidate.rejectedBase = true;
          candidate.readsExtra++;
          return expr(node.args[1]!);
        }
        break;
      }
      case "varRef":
      case "assignExpr":
      case "incDec":
        rejectBoth(node.localId);
        break;
    }
    return everyExprChild(node, expr, stmt);
  }

  let currentFnName = "";
  function stmt(node: IrStmt): boolean {
    switch (node.kind) {
      case "assign": {
        const candidate = candidates.get(node.localId);
        if (candidate) {
          candidate.writes++;
          if (candidate.writes === 1) {
            const init = node.value;
            if (init.kind === "arrayLit" && !init.spreads?.length && init.elems.length > 0) {
              const values: number[] = [];
              for (const elem of init.elems) {
                const value = literalNumber(elem);
                if (value !== null) values.push(value);
              }
              if (values.length === init.elems.length) {
                candidate.values = values;
                candidate.node = init;
                candidate.ownerFn = currentFnName;
                if (init.elems.length > MAX_TABLE_ELEMENTS) candidate.rejectedBase = true;
              }
            }
            if (candidate.node === null) {
              candidate.rejectedBase = true;
              candidate.rejectedStatic = true;
            }
          } else {
            candidate.rejectedBase = true;
            candidate.rejectedStatic = true;
          }
        }
        break;
      }
      case "varDecl":
      case "forOf":
      case "rethrow":
        rejectBoth(node.localId);
        break;
    }
    return everyStmtChild(node, expr, stmt);
  }

  const scan = nodes?.scan(NUMERIC_TABLE_SCAN_KINDS);
  const touchesCandidate = (node: IrExpr | IrStmt): boolean => {
    if (node.kind === "closure" || node.kind === "classRef") {
      for (const id of node.captures ?? []) if (candidates.has(id)) return true;
      return false;
    }
    return "localId" in node && typeof node.localId === "string" && candidates.has(node.localId);
  };
  for (const fn of mod.functions) {
    if (lacksNode(fn, scan, touchesCandidate)) continue;
    currentFnName = fn.name;
    for (let i = 0; i < fn.body.length; i++) if (!stmt(fn.body[i]!)) break;
  }

  const constantNumericTables = new Map<string, ConstantNumericTable>();
  const staticArrayTables = new Set<IrExpr>();
  const staticArrayTableFunctions = new Set<string>();
  for (const [id, candidate] of candidates) {
    if (candidate.writes !== 1 || candidate.values === null || candidate.node === null) continue;
    if (!candidate.rejectedBase && candidate.readsBase > 0) {
      constantNumericTables.set(id, {
        symbol: `sc_const_numbers_${constantNumericTables.size}`,
        values: candidate.values,
      });
    }
    if (
      !candidate.rejectedStatic &&
      candidate.readsBase + candidate.readsExtra > 0 &&
      candidate.values.length >= MIN_STATIC_ELEMENTS
    ) {
      staticArrayTables.add(candidate.node);
      if (candidate.ownerFn !== null) staticArrayTableFunctions.add(candidate.ownerFn);
    }
  }
  return { constantNumericTables, staticArrayTables, staticArrayTableFunctions };
}

/** Find module globals whose only observable uses are primitive indexed
 * reads and length queries. Backends keep the array's own allocation and
 * initialization and read the constant data instead.
 *
 * This is read specialization only. Backends retain the original allocation,
 * initialization, receiver evaluation and cleanup. They must guard against
 * an uninitialized receiver and preserve the generic accessor for invalid
 * indices; the constant data must never make a not-yet-initialized array
 * observable early. No IR or runtime representation changes are needed. */
export function findConstantNumericTables(
  mod: IrModule,
  nodes?: IrNodeIndex,
): ReadonlyMap<string, ConstantNumericTable> {
  return findNumericTables(mod, nodes).constantNumericTables;
}

/** The initializing array literals of the same tables, for the backends that
 * construct them in place: the array becomes immortal storage over the data
 * in the program image, so it is neither allocated nor copied. Those backends
 * rely on the scan above having proved that nothing writes the table. Only
 * literals too large for an array's inline slots qualify: smaller ones are
 * built in place from registers. */
export function findStaticArrayTables(mod: IrModule, nodes?: IrNodeIndex): ReadonlySet<IrExpr> {
  return findNumericTables(mod, nodes).staticArrayTables;
}
