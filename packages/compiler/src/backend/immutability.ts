/* Static immutability facts the backend uses to drop run-time immutability
 * checks (see computeConstructionFacts). Pure functions of the IR module. */
import { functionDigestCached } from "../ir/codec.js";
import type { DynamicFieldStores } from "../ir/int32-slots.js";
import type { IrExpr, IrFunction, IrModule, IrStmt } from "../ir/ir.js";
import { everyExprChild, everyStmtChild } from "../ir/traverse.js";
import {
  eachNodeOfKinds,
  type IrKindScan,
  type IrNodeIndex,
  type IrNodeKind,
} from "../ir/node-index.js";
import type { CachedCtorUseFact, EmitLocalFactsCache } from "./llvm/emit-local-facts.js";
import {
  computeCycleMutability,
  constructorEscapePoint,
  constructorThisAliases,
  fieldKey,
  type CycleMutability,
} from "./cycle-mutability.js";

/** Fields that are never written once their object can be observed outside
 * its own construction (cycle-mutability.ts derives the facts from every
 * store in the IR, including typed-ref commits from checked-dynamic code,
 * and disables them for library builds).
 *
 * Outside constructors, a reference read from such a field stays valid for
 * as long as its owner object is alive: nothing can replace it and release
 * the old value. Constructors themselves may still write their own
 * `this`'s fields, so the facts do not apply while one runs. */
export class ImmutableFields {
  /** Record shapes that may be read through a view of another shape (a
   * record vew, record-views.ts): a write through either name replaces a
   * field the other reads, so none of their fields counts as immutable. */
  private readonly viewAliases = new Set<string>();

  constructor(
    private readonly mutability: CycleMutability,
    private readonly unitByClass: ReadonlyMap<string, string>,
  ) {}

  private unitNameOf(className: string): string {
    return this.unitByClass.get(className) ?? `object:${className}`;
  }

  /** Marks record shapes whose values alias each other (the target and the
   * sources of a planned view). Their fields are never borrowed. */
  markViewAliases(shapeIds: Iterable<string>): void {
    for (const id of shapeIds) this.viewAliases.add(id);
  }

  /** `obj.field` on a class instance is construction-only. */
  classField(className: string, field: string): boolean {
    return this.unit(this.unitNameOf(className), field);
  }

  /** Canonical inheritance-root key for a class field. */
  classFieldKey(className: string, field: string): string {
    return fieldKey(this.unitNameOf(className), field);
  }

  /** `obj.field` on a record is never written after the literal. A shape
   * that a view aliases may be written through the other name. */
  recordField(shapeId: string, field: string): boolean {
    return !this.viewAliases.has(shapeId) && this.unit(`record:${shapeId}`, field);
  }

  private unit(unit: string, field: string): boolean {
    return (
      !this.mutability.all &&
      !this.mutability.units.has(unit) &&
      !this.mutability.fields.has(fieldKey(unit, field))
    );
  }
}

export function computeImmutableFields(
  mod: IrModule,
  stores?: DynamicFieldStores,
  /** computeCycleMutability's answer for this module, when the caller has it. */
  precomputed?: CycleMutability,
): ImmutableFields | null {
  if (mod.lib !== undefined) return null;
  const baseOf = new Map((mod.classes ?? []).map((c) => [c.name, c.base ?? null] as const));
  const roots = new Map<string, string>();
  const rootOf = (name: string): string => {
    const known = roots.get(name);
    if (known !== undefined) return known;
    let cur = name;
    for (let base = baseOf.get(cur); base !== null && base !== undefined; base = baseOf.get(cur))
      cur = base;
    roots.set(name, cur);
    return cur;
  };
  const unitByClass = new Map<string, string>();
  for (const cls of mod.classes ?? []) unitByClass.set(cls.name, `object:${rootOf(cls.name)}`);
  const unitOfClass = (name: string): string => unitByClass.get(name) ?? `object:${rootOf(name)}`;
  const mutability = precomputed ?? computeCycleMutability(mod, unitOfClass, stores);
  return mutability.all ? null : new ImmutableFields(mutability, unitByClass);
}

/** Whether `e` allocates a brand-new typed array with its own unshared backing
 * storage (never wrapping an existing ArrayBuffer or view). */
export function isFreshBytesNew(e: IrExpr): boolean {
  return (
    e.kind === "bytesNew" &&
    e.type.kind === "bytes" &&
    (e.source === null || e.source.type.kind === "f64")
  );
}

const FIELD_SET_KINDS: readonly IrNodeKind[] = ["fieldSet"];

/** Construction-only class fields whose every store in the module writes a
 * fresh, unshared `bytesNew` allocation. Two distinct fields in this set hold
 * allocations from disjoint call sites and can never share backing memory. */
export function computeFreshBytesFields(
  mod: IrModule,
  immutable: ImmutableFields | null,
  nodes?: IrNodeIndex,
): ReadonlySet<string> {
  if (immutable === null || mod.lib !== undefined) return new Set();
  const fresh = new Set<string>();
  const tainted = new Set<string>();
  const scan = nodes?.scan(FIELD_SET_KINDS);
  for (const fn of mod.functions) {
    eachNodeOfKinds(fn, scan, (node) => {
      if (node.kind !== "fieldSet") return;
      if (!immutable.classField(node.className, node.field)) return;
      const key = immutable.classFieldKey(node.className, node.field);
      if (isFreshBytesNew(node.value)) fresh.add(key);
      else tainted.add(key);
    });
  }
  for (const key of tainted) fresh.delete(key);
  return fresh;
}

/** Stores that provably target an object no other code can reach yet.
 *
 * A published object (@scriptc/threads `publish`) rejects every write, so
 * the emitter guards each store into a type the program may publish. A
 * store into the constructor's own `this` cannot target a published object
 * when nothing outside the construction can hold `this` at that point:
 *
 * - the constructor runs on a fresh object: it is only reached through
 *   `new` (or a construct thunk) for its class or a subclass, never by a
 *   direct call on an existing object (`%C.constructor` called anywhere but
 *   as the direct super call of a subclass constructor disqualifies C and
 *   every ancestor, which that call reaches with the same receiver);
 * - no ancestor constructor, which runs before this body continues, lets
 *   `this` escape, and the store lies in a top-level statement before the
 *   first one in which this constructor lets it escape
 *   (cycle-mutability's constructorEscapePoint: `this`, or a constant alias
 *   of it, may only be a field-store target, a field-read receiver or the
 *   direct base constructor's receiver; storing it anywhere, including
 *   into one of its own fields whose later reads would hand it out again,
 *   and closures and class references capturing it count as escapes).
 *   A subclass constructor's code only runs after this body returns.
 *
 * Library builds keep every guard: their constructors can be invoked by an
 * embedder in ways the module does not show.
 *
 * A private store is also fresh when it is the first write to a field the
 * constructor's own class declares: no ancestor constructor can write that
 * field, nothing outside the construction can reach `this` yet, and no
 * earlier store of the body (in evaluation order, where every case test of
 * a switch precedes its bodies) or store in a loop that contains it writes
 * the same field. Its slot still holds the value `new`
 * gave it (NULL or an immortal unit), so the store has no old value to
 * release. */
export interface ConstructionFacts {
  /** `fieldSet` statements whose target is a still-private `this`. */
  privateStores: Set<IrStmt>;
  /** Private stores that write a field's first value (initializations). */
  freshStores: Set<IrStmt>;
  /** Owning function names of `privateStores` (for O(1) emit-cache ordinal skipping). */
  privateStoreFunctions: Set<string>;
  /** Owning function names of `freshStores` (for O(1) emit-cache ordinal skipping). */
  freshStoreFunctions: Set<string>;
}

/** The nodes that can reach a constructor with a reused receiver. */
const CONSTRUCTOR_USE_KINDS: readonly IrNodeKind[] = ["call", "closure"];
const EMPTY_STR_ARRAY: readonly string[] = [];

function isThisRefExpr(e: IrExpr, thisId: string | null): boolean {
  if (thisId === null) return false;
  if (e.kind === "varRef") return e.localId === thisId;
  if (e.kind === "upcast") return isThisRefExpr(e.value, thisId);
  if (e.kind === "seqExpr") return isThisRefExpr(e.result, thisId);
  return false;
}

function summarizeCtorUses(fn: IrFunction, scan: IrKindScan | undefined): CachedCtorUseFact {
  const isCtor = fn.name.startsWith("%") && fn.name.endsWith(".constructor");
  const thisId = isCtor ? (fn.params[0]?.localId ?? null) : null;
  let reused: Set<string> | null = null;
  let superThis: Set<string> | null = null;
  eachNodeOfKinds(fn, scan, (node) => {
    if (node.kind === "call") {
      const callee = node.callee;
      if (callee.startsWith("%") && callee.endsWith(".constructor")) {
        if (isCtor && node.args.length > 0 && isThisRefExpr(node.args[0]!, thisId)) {
          if (superThis === null) superThis = new Set();
          superThis.add(callee);
        } else {
          if (reused === null) reused = new Set();
          reused.add(callee);
        }
      }
    } else if (node.kind === "closure") {
      const fnName = node.fnName;
      if (fnName.startsWith("%") && fnName.endsWith(".constructor")) {
        if (reused === null) reused = new Set();
        reused.add(fnName);
      }
    }
  });
  const toSorted = (s: Set<string> | null): readonly string[] => {
    if (s === null || s.size === 0) return EMPTY_STR_ARRAY;
    const arr = [...s];
    if (arr.length > 1) arr.sort();
    return arr;
  };
  return { reusedTargets: toSorted(reused), superThisTargets: toSorted(superThis) };
}

function ctorUseFactsEqual(a: CachedCtorUseFact, b: CachedCtorUseFact): boolean {
  if (
    a.reusedTargets.length !== b.reusedTargets.length ||
    a.superThisTargets.length !== b.superThisTargets.length
  )
    return false;
  for (let i = 0; i < a.reusedTargets.length; i++)
    if (a.reusedTargets[i] !== b.reusedTargets[i]) return false;
  for (let i = 0; i < a.superThisTargets.length; i++)
    if (a.superThisTargets[i] !== b.superThisTargets[i]) return false;
  return true;
}

export function computeConstructionFacts(
  mod: IrModule,
  nodes?: IrNodeIndex,
  localFactsCache?: EmitLocalFactsCache,
): ConstructionFacts {
  const facts: ConstructionFacts = {
    privateStores: new Set(),
    freshStores: new Set(),
    privateStoreFunctions: new Set(),
    freshStoreFunctions: new Set(),
  };
  if (mod.lib !== undefined) return facts;
  const classes = new Map((mod.classes ?? []).map((c) => [c.name, c] as const));
  if (classes.size === 0) return facts;
  const ctorClass = new Map([...classes.keys()].map((name) => [`%${name}.constructor`, name]));
  const fnByName = new Map(mod.functions.map((fn) => [fn.name, fn] as const));
  const thisOf = (name: string): string | null =>
    fnByName.get(`%${name}.constructor`)?.params[0]?.localId ?? null;

  // Constructors reached with a receiver that may not be fresh.
  const reused = new Set<string>();
  const markReused = (name: string): void => {
    for (let c: string | undefined = name; c !== undefined && classes.has(c);) {
      if (reused.has(c)) break;
      reused.add(c);
      c = classes.get(c)!.base;
    }
  };
  const scan = nodes?.scan(CONSTRUCTOR_USE_KINDS);
  for (const fn of mod.functions) {
    const own = ctorClass.get(fn.name);
    const baseCtor =
      own !== undefined && classes.get(own)!.base !== undefined
        ? `%${classes.get(own)!.base}.constructor`
        : null;
    let useFact: CachedCtorUseFact;
    if (localFactsCache !== undefined) {
      const digest = functionDigestCached(fn);
      const hit = localFactsCache.getCtorUse(digest);
      if (hit !== null) {
        if (localFactsCache.verify) {
          const fresh = summarizeCtorUses(fn, scan);
          if (!ctorUseFactsEqual(hit, fresh)) {
            throw new Error(`emit-local-facts ctorUse verify mismatch in ${fn.name}`);
          }
        }
        useFact = hit;
      } else {
        useFact = summarizeCtorUses(fn, scan);
        localFactsCache.setCtorUse(digest, useFact);
      }
    } else {
      useFact = summarizeCtorUses(fn, scan);
    }
    for (let i = 0; i < useFact.reusedTargets.length; i++) {
      const target = ctorClass.get(useFact.reusedTargets[i]!);
      if (target !== undefined) markReused(target);
    }
    for (let i = 0; i < useFact.superThisTargets.length; i++) {
      const callee = useFact.superThisTargets[i]!;
      const target = ctorClass.get(callee);
      if (target !== undefined && callee !== baseCtor) markReused(target);
    }
  }

  // The first escaping statement of each constructor (body length: none).
  // A class without a constructor function of its own (runtime roots) is
  // treated as escaping at once.
  const points = new Map<string, number>();
  const escapePoint = (name: string): number => {
    const known = points.get(name);
    if (known !== undefined) return known;
    const fn = fnByName.get(`%${name}.constructor`);
    const base = classes.get(name)?.base;
    const thisId = thisOf(name);
    const point =
      fn === undefined || thisId === null || classes.get(name)?.runtime === true
        ? 0
        : constructorEscapePoint(fn, thisId, base !== undefined ? `%${base}.constructor` : null);
    points.set(name, point);
    return point;
  };
  const ancestorEscapes = (name: string): boolean => {
    for (let c = classes.get(name)?.base; c !== undefined; c = classes.get(c)?.base) {
      const fn = fnByName.get(`%${c}.constructor`);
      if (!classes.has(c) || fn === undefined || escapePoint(c) < fn.body.length) return true;
    }
    return false;
  };

  for (const [name] of classes) {
    const fn = fnByName.get(`%${name}.constructor`);
    if (fn === undefined || reused.has(name) || ancestorEscapes(name)) continue;
    const point = escapePoint(name);
    if (point === 0) continue;
    const aliases = constructorThisAliases(fn, thisOf(name)!);
    const isOwn = (e: IrExpr): boolean =>
      (e.kind === "varRef" && aliases.has(e.localId)) ||
      (e.kind === "upcast" && isOwn(e.value)) ||
      (e.kind === "seqExpr" && isOwn(e.result));
    // Fields of this class's own, unwritten so far on some path to the
    // current statement; a loop writes its fields before its body runs.
    const cls = classes.get(name)!;
    const inherited = new Set(
      cls.base === undefined ? [] : (classes.get(cls.base)?.fields ?? []).map((f) => f.name),
    );
    const unwritten = new Set(
      cls.fields.map((f) => f.name).filter((field) => !inherited.has(field)),
    );
    const write = (field: string): void => {
      unwritten.delete(field);
    };
    const loopWrites = (loop: IrStmt): void => {
      const inner = (e: IrExpr): boolean => {
        if (e.kind === "fieldIncDec" && isOwn(e.obj)) write(e.field);
        return everyExprChild(e, inner, innerStmt);
      };
      const innerStmt = (s: IrStmt): boolean => {
        if (s.kind === "fieldSet" && isOwn(s.obj)) write(s.field);
        return everyStmtChild(s, inner, innerStmt);
      };
      innerStmt(loop);
    };
    const expr = (e: IrExpr): boolean => {
      everyExprChild(e, expr, stmt);
      if (e.kind === "fieldIncDec" && isOwn(e.obj)) write(e.field);
      return true;
    };
    const stmt = (s: IrStmt): boolean => {
      if (s.kind === "while" || s.kind === "doWhile" || s.kind === "for" || s.kind === "forOf")
        loopWrites(s);
      if (s.kind === "switch") {
        // Every case test can run before any body (a `default` clause runs
        // after the tests of the cases that follow it), and the bodies run
        // in source order.
        expr(s.disc);
        for (const c of s.cases) if (c.test !== null) expr(c.test);
        for (const c of s.cases) for (const inner of c.body) stmt(inner);
        return true;
      }
      everyStmtChild(s, expr, stmt);
      if (s.kind === "fieldSet" && isOwn(s.obj)) {
        facts.privateStores.add(s);
        facts.privateStoreFunctions.add(fn.name);
        if (unwritten.has(s.field)) {
          facts.freshStores.add(s);
          facts.freshStoreFunctions.add(fn.name);
        }
        write(s.field);
      }
      return true;
    };
    for (let i = 0; i < point; i++) stmt(fn.body[i]!);
  }
  return facts;
}

/** The nodes that write a binding: statement and expression assignments. */
const ASSIGNMENT_KINDS: readonly IrNodeKind[] = ["assign", "assignExpr"];

/** Module constants whose value never changes once initialized: immutable,
 * not TDZ-checked (every read follows the initialization), no import-cycle
 * init flag, and at most one assignment in the whole module. Such a global
 * owns its value for the rest of the program, so a read of it can be
 * borrowed across any later operand or call. */
export function stableGlobals(mod: IrModule, nodes?: IrNodeIndex): Set<string> {
  const candidates = new Set(
    (mod.globals ?? [])
      .filter((g) => !g.mutable && g.tdz !== true && g.initFlag === undefined)
      .map((g) => g.id),
  );
  const assigned = new Set<string>();
  const scan = nodes?.scan(ASSIGNMENT_KINDS);
  for (const fn of mod.functions) {
    if (candidates.size === 0) break;
    eachNodeOfKinds(fn, scan, (node) => {
      if (node.kind === "assignExpr" && candidates.has(node.localId))
        candidates.delete(node.localId);
      else if (node.kind === "assign" && candidates.has(node.localId)) {
        if (assigned.has(node.localId)) candidates.delete(node.localId);
        assigned.add(node.localId);
      }
    });
  }
  return candidates;
}
