/* jsval class fields (two-tier design stage S3, after ir/jsval.ts).
 *
 * A class field declared without a type in JavaScript is a `dyn` slot: it
 * holds a ScrDyn cell, so a numeric update `this.x += dx` in a method
 * boxes the sum into a fresh cell (`js.toDyn`) and releases the cell it
 * replaces. This pass gives such a field a `jsval` slot instead, the
 * NaN-boxed word whose numbers, booleans, undefined and null are
 * immediates, when the boxing it saves outweighs the boxing it adds:
 *
 * - a write of a jsval value (`js.toDyn(x)` stores `x`, a static number or
 *   boolean stores its immediate) saves a box; a write of any other dyn
 *   value stores the cell under the cell tag (`js.fromDyn`: no copy,
 *   identity kept) and costs nothing;
 * - a read by a jsval consumer (`js.fromDyn(o.f)`, a number check, a truth
 *   test) reads the word as it is; any other read, including every read
 *   in a static function (invariant I1 allows the boundary conversions
 *   there), boxes the word back into a cell (`js.toDyn`) and adds a box;
 * - loop depth weights both, exactly as promoteJsvals weighs dyn locals
 *   and globals (ir/jsval.ts), and a field takes a jsval slot only when
 *   what it saves is greater than what it adds.
 *
 * A compound assignment `o.f += v` reads the field into a hidden local and
 * writes the result back from another one. Such a dyn local whose every
 * write is a jsval value or a read of a jsval field, and whose every read
 * is a jsval consumer, a write of a jsval field or a discarded statement
 * result, becomes a jsval local here, so the update allocates nothing.
 *
 * A field is one slot in every class of its hierarchy (a subclass repeats
 * its base's fields as a layout prefix), so the decision is made per
 * hierarchy root and field name. Fields the IR does not reach through
 * fieldGet and fieldSet alone keep dyn: compiler-owned fields (`%…`),
 * symbol-keyed fields, fields with redefined attributes, fields of
 * frozen-capable hierarchies, fields read by `unionDisc` or updated by
 * `fieldIncDec`, fields of runtime-provided, Array-derived and generic
 * hierarchies, and every field of a library build (the host reads class
 * slots). The backend stores the undefined word in a fresh slot, retains
 * and releases slots with the immediate-aware jsval helpers, traces only a
 * cell-tagged word, and boxes or unboxes a slot when a dynamic view of the
 * instance reads or writes it.
 *
 * The pass runs after promoteJsvals, on the final bodies. */
import {
  CLASS_ATTRIBUTES,
  CLASS_FIELD_ATTRIBUTES_PREFIX,
  DYN,
  JSVAL,
  isClassOwnEnumerableFieldName,
  type IrClassDef,
  type IrExpr,
  type IrFunction,
  type IrModule,
  type IrStmt,
} from "./ir.js";
import { everyExprChild, everyStmtChild, mapExprChildren, mapStmtChildren } from "./traverse.js";

/** The loop weighting of ir/jsval.ts (LOOP_WEIGHT, MAX_WEIGHT). */
const LOOP_WEIGHT = 8;
const MAX_WEIGHT = 8 ** 6;

/** The jsval conversion of a static value that crosses without a cell
 * (ir/jsval.ts STATIC_SOURCES). */
const STATIC_SOURCES: Readonly<Record<string, string>> = {
  f64: "js.fromF64",
  bool: "js.fromBool",
  string: "js.fromStr",
  bigint: "js.fromBigInt",
};

type LibCall = Extract<IrExpr, { kind: "libCall" }>;
type FieldGet = Extract<IrExpr, { kind: "fieldGet" }>;
type SeqExpr = Extract<IrExpr, { kind: "seqExpr" }>;

function isImmediateSource(e: IrExpr): e is Extract<IrExpr, { kind: "dynFrom" }> {
  return (
    e.kind === "dynFrom" &&
    e.liveRef === undefined &&
    e.fnName === undefined &&
    Object.hasOwn(STATIC_SOURCES, e.value.type.kind)
  );
}

function isLib(e: IrExpr, fn: string): e is LibCall {
  return e.kind === "libCall" && e.fn === fn;
}

/** A statement-level sequence whose result nothing reads (ir/jsval.ts). */
function discardedSequence(e: IrExpr): e is SeqExpr {
  return e.kind === "seqExpr" && e.generatorDelegate === undefined && e.diverges === undefined;
}

export interface JsvalFieldCensus {
  hasAnyFieldClass(fn: IrFunction, names: ReadonlySet<string>): boolean;
  hasExpr(fn: IrFunction, kind: IrExpr["kind"]): boolean;
}

/** Give eligible dyn class fields jsval slots. Returns the number of
 * fields (counted once per hierarchy) that now hold jsvals. */
export function promoteJsvalFields(mod: IrModule, census?: JsvalFieldCensus): number {
  if (mod.lib !== undefined) return 0;
  const classes = mod.classes ?? [];
  if (classes.length === 0) return 0;
  const byName = new Map(classes.map((cls) => [cls.name, cls]));
  const rootOf = (name: string): string => {
    let cls = byName.get(name);
    for (let guard = 0; cls?.base !== undefined && guard < 1000; guard++) {
      const base = byName.get(cls.base);
      if (base === undefined) break;
      cls = base;
    }
    return cls?.name ?? name;
  };
  const keyOf = (className: string, field: string): string => `${rootOf(className)}\0${field}`;

  const candidates = candidateFields(classes, byName, rootOf, keyOf);
  if (candidates.size === 0) return 0;
  const candidateRoots = new Set<string>();
  for (const key of candidates) candidateRoots.add(key.slice(0, key.indexOf("\0")));
  const candidateClasses = new Set<string>();
  for (const cls of classes) {
    if (candidateRoots.has(rootOf(cls.name))) candidateClasses.add(cls.name);
  }
  // Single pre-pass: drop fields touched by fieldIncDec/unionDisc and extract
  // all candidate fieldGet/fieldSet sites and dynamic-tier boxed-write locals
  // so the fixpoint loop never re-walks the IR.
  const pre = collectFieldSites(mod, candidates, keyOf, candidateClasses, census);
  if (candidates.size === 0) return 0;

  // Dynamic functions that never read/write any candidate field have
  // fixpoint-invariant jsval locals; compute them once outside the loop.
  const invariantLocals = new Map<IrFunction, Set<string>>();
  const candidateDynamicFns: IrFunction[] = [];
  for (const fn of mod.functions) {
    if (fn.tier !== "dynamic") continue;
    if (pre.fnsTouchingCandidates.has(fn)) candidateDynamicFns.push(fn);
    else {
      const own = jsvalLocals(fn, candidates, keyOf);
      if (own.size > 0) invariantLocals.set(fn, own);
    }
  }

  // Start from every candidate and drop the fields whose saving no longer
  // pays, until nothing changes (jsvalParams in ir/jsval.ts decides the
  // same way): a field's hidden locals depend on the decision for it.
  let promoted = new Set(candidates);
  let locals = new Map<IrFunction, Set<string>>();
  for (;;) {
    locals = new Map(invariantLocals);
    for (const fn of candidateDynamicFns) {
      const own = jsvalLocals(fn, promoted, keyOf);
      if (own.size > 0) locals.set(fn, own);
    }
    const costs = fieldCosts(pre, promoted, locals);
    const next = new Set(
      [...promoted].filter((key) => {
        const cost = costs.get(key);
        return cost !== undefined && cost.saved > cost.added;
      }),
    );
    if (next.size === promoted.size) break;
    promoted = next;
    if (promoted.size === 0) return 0;
  }

  for (const fn of mod.functions) {
    const own = locals.get(fn);
    if (own === undefined && !pre.fnsTouchingCandidates.has(fn)) continue;
    rewriteFunction(fn, promoted, own, keyOf);
  }
  for (const cls of classes)
    for (const field of cls.fields)
      if (promoted.has(keyOf(cls.name, field.name))) field.type = JSVAL;
  return promoted.size;
}

/** The (root, field) keys whose every declaration is a plain dyn field
 * the IR alone reads and writes. */
function candidateFields(
  classes: readonly IrClassDef[],
  byName: ReadonlyMap<string, IrClassDef>,
  rootOf: (name: string) => string,
  keyOf: (className: string, field: string) => string,
): Set<string> {
  const candidates = new Set<string>();
  const blocked = new Set<string>();
  const blockedRoots = new Set<string>();
  for (const cls of classes) {
    const root = byName.get(rootOf(cls.name));
    if (
      cls.runtime === true ||
      root === undefined ||
      root.runtime === true ||
      cls.arrayElem !== undefined ||
      cls.genericOf !== undefined ||
      cls.fields.some(
        (f) => f.name === CLASS_ATTRIBUTES || f.name.startsWith(CLASS_FIELD_ATTRIBUTES_PREFIX),
      )
    )
      blockedRoots.add(root?.name ?? cls.name);
    const symbols = new Set((cls.symbolFields ?? []).map((s) => s.field));
    for (const field of cls.fields) {
      const key = keyOf(cls.name, field.name);
      if (
        field.type.kind !== "dyn" ||
        !isClassOwnEnumerableFieldName(field.name) ||
        symbols.has(field.name)
      )
        blocked.add(key);
      else candidates.add(key);
    }
  }
  for (const key of blocked) candidates.delete(key);
  for (const key of [...candidates])
    if (blockedRoots.has(key.slice(0, key.indexOf("\0")))) candidates.delete(key);
  return candidates;
}

/** A candidate fieldGet site whose jsval consumption is not unconditionally
 * true: it adds `weight` unless its parent `targetFieldKey` is promoted or
 * `targetLocalId` is a jsval local of `fn`. */
interface FieldGetSite {
  readonly fn: IrFunction;
  readonly key: string;
  readonly weight: number;
  readonly targetFieldKey: string | null;
  readonly targetLocalId: string | null;
}

/** A candidate fieldSet site that saves `weight` either unconditionally
 * (`valueLocalId === null`) or when `valueLocalId` is a jsval local of `fn`
 * (already verified to have a boxed/immediate write). */
interface FieldSetSite {
  readonly fn: IrFunction;
  readonly key: string;
  readonly weight: number;
  readonly valueLocalId: string | null;
}

interface CandidateSites {
  readonly gets: readonly FieldGetSite[];
  readonly sets: readonly FieldSetSite[];
  readonly fnsTouchingCandidates: ReadonlySet<IrFunction>;
}

/** One weighted walk over the module that drops candidates reached by
 * `fieldIncDec`/`unionDisc` and extracts every candidate `fieldGet`/`fieldSet`
 * site needed by the fixpoint cost loop. */
function collectFieldSites(
  mod: IrModule,
  candidates: Set<string>,
  keyOf: (className: string, field: string) => string,
  candidateClasses: ReadonlySet<string>,
  census?: JsvalFieldCensus,
): CandidateSites {
  const unions = new Map((mod.unions ?? []).map((u) => [u.id, u]));
  const gets: FieldGetSite[] = [];
  const sets: FieldSetSite[] = [];
  const fnsTouchingCandidates = new Set<IrFunction>();
  for (const fn of mod.functions) {
    if (
      census !== undefined &&
      !census.hasAnyFieldClass(fn, candidateClasses) &&
      !census.hasExpr(fn, "unionDisc")
    )
      continue;
    const dynamic = fn.tier === "dynamic";
    const boxedWrites = dynamic ? new Set<string>() : null;
    const pendingVarSets: { key: string; weight: number; localId: string }[] = [];
    everyWeighted(fn.body, {
      expr: (e, weight, parent) => {
        if (e.kind === "fieldIncDec") {
          candidates.delete(keyOf(e.className, e.field));
        } else if (e.kind === "unionDisc") {
          for (const arm of unions.get(e.unionId)?.arms ?? [])
            if (arm.kind === "object") candidates.delete(keyOf(arm.className, e.field));
        } else if (e.kind === "fieldGet") {
          const key = keyOf(e.className, e.field);
          if (!candidates.has(key)) return;
          fnsTouchingCandidates.add(fn);
          if (parent !== null) {
            if (parent.kind === "libCall" && parent.fn === "js.fromDyn" && parent.args[0] === e)
              return;
            if (
              dynamic &&
              parent.kind === "dynCheck" &&
              parent.value === e &&
              parent.type.kind === "f64" &&
              parent.preserveRefs === undefined
            )
              return;
            if (dynamic && parent.kind === "toBool" && parent.operand === e) return;
          }
          const targetFieldKey =
            parent !== null && parent.kind === "fieldSet" && parent.value === e
              ? keyOf(parent.className, parent.field)
              : null;
          const targetLocalId =
            dynamic &&
            parent !== null &&
            ((parent.kind === "varDecl" && parent.init === e) ||
              (parent.kind === "assign" && parent.value === e))
              ? parent.localId
              : null;
          gets.push({ fn, key, weight, targetFieldKey, targetLocalId });
        }
      },
      stmt: (s, weight) => {
        if (boxedWrites !== null && (s.kind === "varDecl" || s.kind === "assign")) {
          const value = s.kind === "varDecl" ? s.init : s.value;
          if (value !== null && (isLib(value, "js.toDyn") || isImmediateSource(value)))
            boxedWrites.add(s.localId);
        }
        if (s.kind !== "fieldSet") return;
        const key = keyOf(s.className, s.field);
        if (!candidates.has(key)) return;
        fnsTouchingCandidates.add(fn);
        const v = s.value;
        if ((dynamic && isLib(v, "js.toDyn")) || isImmediateSource(v)) {
          sets.push({ fn, key, weight, valueLocalId: null });
        } else if (dynamic && v.kind === "varRef") {
          pendingVarSets.push({ key, weight, localId: v.localId });
        }
      },
    });
    if (boxedWrites !== null && pendingVarSets.length > 0) {
      for (const item of pendingVarSets) {
        if (boxedWrites.has(item.localId))
          sets.push({ fn, key: item.key, weight: item.weight, valueLocalId: item.localId });
      }
    }
  }
  return { gets, sets, fnsTouchingCandidates };
}

/* ── hidden locals ───────────────────────────────────────────────────── */

/** The dyn locals of a dynamic-tier function that hold jsvals once the
 * `promoted` fields do: every write is a jsval value (`js.toDyn(x)`, an
 * immediate source, a read of a promoted field) and every read is a jsval
 * use (`js.fromDyn`, the value of a promoted field's write, a discarded
 * sequence result). Such a local never adds a box, so every one that
 * qualifies is taken. */
function jsvalLocals(
  fn: IrFunction,
  promoted: ReadonlySet<string>,
  keyOf: (className: string, field: string) => string,
): Set<string> {
  const candidates = new Set<string>();
  for (const local of fn.locals)
    if (local.type.kind === "dyn" && local.boxed === undefined && local.tdz === undefined)
      candidates.add(local.id);
  for (const p of fn.params) candidates.delete(p.localId);
  for (const c of fn.captures ?? []) candidates.delete(c.localId);
  for (const c of fn.classCaptures ?? []) candidates.delete(c.localId);
  if (candidates.size === 0) return candidates;
  const blocked = new Set<string>();
  const written = new Set<string>();
  const promotedGet = (e: IrExpr): boolean =>
    e.kind === "fieldGet" && promoted.has(keyOf(e.className, e.field));
  const write = (id: string, value: IrExpr | null): void => {
    if (!candidates.has(id)) return;
    if (
      value !== null &&
      (isLib(value, "js.toDyn") || isImmediateSource(value) || promotedGet(value))
    )
      written.add(id);
    else blocked.add(id);
  };
  /** A varRef in a jsval use: not a read that boxes. */
  const jsUse = (e: IrExpr): boolean => e.kind === "varRef" && candidates.has(e.localId);
  const expr = (e: IrExpr): boolean => {
    switch (e.kind) {
      case "varRef":
        blocked.add(e.localId);
        return true;
      case "assignExpr":
      case "incDec":
        blocked.add(e.localId);
        break;
      case "closure":
        for (const id of e.captures) blocked.add(id);
        break;
      case "classRef":
        for (const id of e.captures ?? []) blocked.add(id);
        break;
      case "libCall":
        if (e.fn === "js.fromDyn" && e.args.length === 1 && jsUse(e.args[0]!)) return true;
        break;
      default:
        break;
    }
    everyExprChild(e, expr, stmt);
    return true;
  };
  const stmt = (s: IrStmt): boolean => {
    switch (s.kind) {
      case "varDecl":
        write(s.localId, s.init);
        if (s.init !== null) expr(s.init);
        return true;
      case "assign":
        if (s.initializes !== undefined) blocked.add(s.localId);
        write(s.localId, s.value);
        expr(s.value);
        return true;
      case "fieldSet":
        expr(s.obj);
        if (promoted.has(keyOf(s.className, s.field)) && jsUse(s.value)) return true;
        expr(s.value);
        return true;
      case "exprStmt":
        if (discardedSequence(s.expr)) {
          for (const inner of s.expr.stmts) stmt(inner);
          if (!jsUse(s.expr.result)) expr(s.expr.result);
          return true;
        }
        break;
      case "forOf":
      case "rethrow":
        blocked.add(s.localId);
        break;
      case "tryCatch":
        if (s.catchLocalId !== null) blocked.add(s.catchLocalId);
        break;
      default:
        break;
    }
    everyStmtChild(s, expr, stmt);
    return true;
  };
  for (const s of fn.body) stmt(s);
  const locals = new Set<string>();
  for (const id of written) if (!blocked.has(id)) locals.add(id);
  return locals;
}

/* ── costs ───────────────────────────────────────────────────────────── */

interface FieldCost {
  /** Boxing a jsval slot saves: writes of jsval values. */
  saved: number;
  /** Boxing it adds: reads that need a cell. */
  added: number;
}

function fieldCosts(
  sites: CandidateSites,
  promoted: ReadonlySet<string>,
  locals: ReadonlyMap<IrFunction, ReadonlySet<string>>,
): Map<string, FieldCost> {
  const costs = new Map<string, FieldCost>();
  for (const key of promoted) costs.set(key, { saved: 0, added: 0 });
  for (const site of sites.gets) {
    const cost = costs.get(site.key);
    if (cost === undefined) continue;
    if (site.targetFieldKey !== null && promoted.has(site.targetFieldKey)) continue;
    if (site.targetLocalId !== null && locals.get(site.fn)?.has(site.targetLocalId)) continue;
    cost.added += site.weight;
  }
  for (const site of sites.sets) {
    const cost = costs.get(site.key);
    if (cost === undefined) continue;
    if (site.valueLocalId === null || locals.get(site.fn)?.has(site.valueLocalId))
      cost.saved += site.weight;
  }
  return costs;
}

interface WeightedVisitor {
  expr: (e: IrExpr, weight: number, parent: IrExpr | IrStmt | null) => void;
  stmt: (s: IrStmt, weight: number) => void;
}

/** Visit every node of a body with its loop weight (everyWeightedExpr in
 * ir/jsval.ts) and immediate parent expression/statement, using one closure
 * pair per walk instead of allocating per IR node. */
function everyWeighted(body: IrStmt[], visitor: WeightedVisitor): void {
  let curParent: IrExpr | IrStmt | null = null;
  let curWeight = 1;
  const visitExpr = (e: IrExpr): boolean => {
    const prevParent = curParent;
    visitor.expr(e, curWeight, prevParent);
    curParent = e;
    everyExprChild(e, visitExpr, visitStmt);
    curParent = prevParent;
    return true;
  };
  const visitStmt = (s: IrStmt): boolean => {
    const prevParent = curParent;
    const prevWeight = curWeight;
    visitor.stmt(s, prevWeight);
    curParent = s;
    if (s.kind === "while" || s.kind === "doWhile" || s.kind === "for" || s.kind === "forOf")
      curWeight = Math.min(prevWeight * LOOP_WEIGHT, MAX_WEIGHT);
    everyStmtChild(s, visitExpr, visitStmt);
    curParent = prevParent;
    curWeight = prevWeight;
    return true;
  };
  for (let i = 0; i < body.length; i++) visitStmt(body[i]!);
}

/* ── the rewrite ─────────────────────────────────────────────────────── */

function rewriteFunction(
  fn: IrFunction,
  promoted: ReadonlySet<string>,
  locals: ReadonlySet<string> | undefined,
  keyOf: (className: string, field: string) => string,
): void {
  const own = locals ?? new Set<string>();
  const dynamic = fn.tier === "dynamic";
  let changed = false;
  const isPromotedGet = (e: IrExpr): e is FieldGet =>
    e.kind === "fieldGet" && promoted.has(keyOf(e.className, e.field));
  const libCall = (name: string, args: IrExpr[], at: IrExpr, type = JSVAL): IrExpr => ({
    kind: "libCall",
    fn: name as LibCall["fn"],
    args,
    type,
    loc: at.loc,
  });
  /** A promoted field read, its receiver rewritten, typed jsval. */
  const jsGet = (e: FieldGet): IrExpr => {
    changed = true;
    return { ...e, obj: rewrite(e.obj), type: JSVAL };
  };
  /** A dyn value bound for a jsval slot or local. */
  const toJs = (e: IrExpr): IrExpr => {
    changed = true;
    if (isLib(e, "js.toDyn")) return rewrite(e.args[0]!);
    if (isImmediateSource(e)) {
      const value = rewrite(e.value);
      return libCall(STATIC_SOURCES[value.type.kind]!, [value], e);
    }
    if (isPromotedGet(e)) return jsGet(e);
    if (e.kind === "varRef" && own.has(e.localId)) return { ...e, type: JSVAL };
    return libCall("js.fromDyn", [rewrite(e)], e);
  };
  const rewrite = (e: IrExpr): IrExpr => {
    if (isLib(e, "js.fromDyn") && e.args.length === 1) {
      const arg = e.args[0]!;
      if (isPromotedGet(arg)) return jsGet(arg);
      if (arg.kind === "varRef" && own.has(arg.localId)) {
        changed = true;
        return { ...arg, type: JSVAL };
      }
    }
    if (
      dynamic &&
      e.kind === "dynCheck" &&
      e.type.kind === "f64" &&
      e.preserveRefs === undefined &&
      isPromotedGet(e.value)
    )
      return libCall("js.toF64", [jsGet(e.value)], e, e.type);
    if (dynamic && e.kind === "toBool" && isPromotedGet(e.operand))
      return { ...e, operand: jsGet(e.operand) };
    if (isPromotedGet(e)) return libCall("js.toDyn", [jsGet(e)], e, DYN);
    return mapExprChildren(e, rewrite, rewriteStmt);
  };
  const rewriteStmt = (s: IrStmt): IrStmt => {
    if (s.kind === "fieldSet" && promoted.has(keyOf(s.className, s.field)))
      return { ...s, obj: rewrite(s.obj), value: toJs(s.value) };
    if (s.kind === "varDecl" && own.has(s.localId) && s.init !== null)
      return { ...s, init: toJs(s.init) };
    if (s.kind === "assign" && own.has(s.localId)) return { ...s, value: toJs(s.value) };
    if (
      s.kind === "exprStmt" &&
      discardedSequence(s.expr) &&
      s.expr.result.kind === "varRef" &&
      own.has(s.expr.result.localId)
    ) {
      changed = true;
      const seq = s.expr;
      const result: IrExpr = { ...seq.result, type: JSVAL };
      return { ...s, expr: { ...seq, stmts: seq.stmts.map(rewriteStmt), result, type: JSVAL } };
    }
    return mapStmtChildren(s, rewrite, rewriteStmt);
  };
  const body = fn.body.map(rewriteStmt);
  if (!changed) return;
  fn.body = body;
  for (const local of fn.locals) if (own.has(local.id)) local.type = JSVAL;
}
