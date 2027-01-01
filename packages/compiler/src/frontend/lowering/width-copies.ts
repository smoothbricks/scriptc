/* Width copies: the conversions that build a second object where
 * JavaScript has one.
 *
 * A value converted to another record, array or class layout is copied
 * (width-lift.ts). Node keeps one object, so a write through either name
 * that the other should see is lost, and an identity comparison of the two
 * answers false. The lowering is the only place that knows where it copied,
 * so the facts come from the lowered program itself: every call of a copy
 * helper in the final function list is one conversion. Nothing here reads
 * the syntax tree.
 *
 * A conversion is a finding only when it can change what the program does:
 *
 * - the converted value is ALIASABLE: something else can still reach the
 *   object it copies. A literal, a spread, or another copy has no other
 *   reference, so copying it is not observable;
 * - the program OBSERVES one of the two layouts in a way a copy changes:
 *   it writes a field or element of either, compares values of the copy's
 *   type by identity, or lets either reach code this scan cannot follow.
 *   The observation is a fact about the whole program, not about one
 *   binding, so no flow of the copy can escape it.
 *
 * A program with an aliasable copy and no observation of its layouts
 * behaves as it does under Node; every other aliasable copy is reported
 * (SC6001). Programs without copy helpers skip the scan.
 *
 * A record copy the program observes, and whose pair the backend can plan a
 * record view for, is not left as a copy: viewObservedRecordCopies rewrites
 * it into the live checked conversion that answers a VIEW of the original
 * record (backend/llvm/record-views.ts), so writes and identity through
 * either name reach the one object. The pass runs before the scan, on the
 * same function list, so a rewritten conversion performs no copy and is not
 * reported. */
import type { IrExpr, IrFunction, IrLibFn, IrStmt, IrType, SrcLoc } from "../../ir/ir.js";
import {
  DYN,
  HANDLE_KINDS,
  isDirentShape,
  isUnitType,
  KEY_ORDER_FIELD,
  RECORD_VIEW_LEAF_KINDS,
  shapeHasAccessorSlots,
  shapeKeyOrders,
  typeKey,
  canDynCheckTo,
} from "../../ir/ir.js";
import { IrNodeIndex } from "../../ir/node-index.js";
import { dynamicFieldStores, type DynamicFieldStores } from "../../ir/int32-slots.js";
import {
  everyExprChild,
  everyStmtChild,
  everyStmtList,
  everyTypeChild,
  transformStmtList,
} from "../../ir/traverse.js";
import type { IrModule } from "../../ir/ir.js";
import * as ts from "../ts7/adapter.js";
import {
  ARM_EXTRACTION_HELPER,
  COPY_HELPERS,
  PREDICATE_HELPER,
  ROUTING_HELPERS,
} from "./width-lift.js";
import {
  unionArmCopyDiag,
  unsupportedDiag,
  widthCopyDivergenceDiag,
  type ScrDiagnostic,
} from "../../diagnostics/diagnostic.js";
import type { FunctionCensus } from "./function-census.js";
import type { Lowerer } from "./lowerer.js";

/** The conversions that answer a new object. */
export type WidthCopyKind =
  | "width"
  | "ovf"
  | "objWidth"
  | "clsWidth"
  | "arr"
  | "tupleArr"
  /** A typed value converted to another typed layout through the checked
   * boundary (`dynCheck` of a `dynFrom`): a record inside it that the
   * target declares at another layout is copied unless the backend plans
   * a record view for the pair. */
  | "checked";

/** The helper families that copy their argument, by helper name prefix.
 * The lowering interns them under the names of width-lift.ts. */
const COPY_PREFIXES: readonly (readonly [string, WidthCopyKind])[] = [
  [`${COPY_HELPERS.width}.`, "width"],
  [`${COPY_HELPERS.ovf}.`, "ovf"],
  [`${COPY_HELPERS.objWidth}.`, "objWidth"],
  [`${COPY_HELPERS.clsWidth}.`, "clsWidth"],
  [`${COPY_HELPERS.arr}.`, "arr"],
  [`${COPY_HELPERS.tupleArr}.`, "tupleArr"],
  [`${COPY_HELPERS.builtinMembers}.`, "objWidth"],
];

/** Helpers that only route their argument to copy helpers: the copies
 * inside them belong to the site that calls the helper. */
const ROUTING_PREFIXES: readonly string[] = [
  `${ROUTING_HELPERS.unionRecord}.`,
  `${ROUTING_HELPERS.unionArr}.`,
  `${ROUTING_HELPERS.presence}.`,
  `${ROUTING_HELPERS.recordWrap}.`,
  `${ROUTING_HELPERS.recordRoute}.`,
  `${ROUTING_HELPERS.retag}.`,
  `${ROUTING_HELPERS.narrowWidth}.`,
];

/** A checked arm extraction answers the object its argument holds: the
 * result is as aliasable as the argument. */
const EXTRACTION_PREFIX = `${ARM_EXTRACTION_HELPER}.`;

/** A written predicate's conversion rebuilds a record of another layout
 * and answers an element of the predicate's own type as it is. */
const PREDICATE_PREFIX = `${PREDICATE_HELPER}.`;

/** A union converted to another union arm by arm, and the route an arm
 * takes inside it when it fits several destination arms by width: it
 * enters the arm the value of its own discriminant names (union-retag.ts,
 * the arm kind `own`). */
const RETAG_PREFIX = `${ROUTING_HELPERS.retag}.`;
const RECORD_ROUTE_PREFIX = `${ROUTING_HELPERS.recordRoute}.`;

/** How a program can tell a copy from the object it copied. */
export interface CopyObservation {
  how: "write" | "identity" | "untyped";
  /** Which of the two layouts is observed: the copy's or its source's. */
  side?: "copy" | "source";
  /** What is observed, for the message (`field 'a' of '{ a: number }'`). */
  what: string;
  loc: SrcLoc;
}

export interface WidthCopyFact {
  kind: WidthCopyKind;
  from: IrType;
  to: IrType;
  /** The conversion's place in the program. */
  loc: SrcLoc;
  /** `value`: the converted value is the copied object. `member`: an object
   * reached through it is (a field, an element, a union payload's field). */
  depth: "value" | "member";
  /** Whether something else can still reach the copied object. A copy of
   * a fresh value (a literal, a spread, another copy) is not observable. */
  aliasable: boolean;
  /** What receives the copy: the kind of the IR node the conversion is an
   * operand of (`call` for an argument, `recordLit` for a field value,
   * `arrIntrinsic.push`, `return`, `varDecl`, ...). */
  slot: string;
  /** Whether the copy is made by a union conversion one of whose arms
   * enters the destination by the value of its own discriminant. That
   * conversion compiles only where no copy it makes can be told from the
   * object (refuseObservedCopies). */
  routed: boolean;
  /** The first observation that tells the copy from its object, or null
   * when the program has none. */
  observed: CopyObservation | null;
}

/** One copy a helper performs on (part of) its argument. */
interface CopyEffect {
  kind: WidthCopyKind;
  from: IrType;
  to: IrType;
  depth: "value" | "member";
  routed: boolean;
}

/** A conversion site before the program's observations are asked. `call`
 * names the helper call a value-depth copy is made by, for the pass that
 * turns observed record copies into record views; it never leaves this
 * module. */
type CopySite = Omit<WidthCopyFact, "observed"> & {
  call?: IrExpr & { kind: "call" };
  callTypeKey?: string;
  owner?: IrFunction;
};

interface ResidentHelperCallSite {
  readonly callee: string;
  readonly callTypeKey: string;
  readonly loc: SrcLoc;
  readonly slot: string;
  /** Static freshness of `arg` (`true`/`false`), or `null` when freshness
   * depends on `freshCallees.every((name) => returnsFresh(name))`. */
  readonly freshKnown: boolean | null;
  readonly freshCallees: readonly string[] | null;
  readonly deepFresh: boolean;
}

interface ResidentHelperClosureSite {
  readonly fnName: string;
  readonly loc: SrcLoc;
}

interface ResidentCheckedSite {
  readonly from: IrType;
  readonly to: IrType;
  readonly loc: SrcLoc;
  readonly slot: string;
  readonly aliasable: boolean;
}

interface ResidentFnCopyScan {
  readonly calls: readonly ResidentHelperCallSite[];
  readonly closures: readonly ResidentHelperClosureSite[];
  readonly checked: readonly ResidentCheckedSite[] | null;
}

const RESIDENT_COPY_SITES_MAX = 65536;
const residentCopySites = new Map<string, ResidentFnCopyScan>();

function copyKindOf(name: string): WidthCopyKind | null {
  if (name.charCodeAt(0) !== 37 /* % */) return null;
  for (const [prefix, kind] of COPY_PREFIXES) if (name.startsWith(prefix)) return kind;
  return null;
}

function hasPrefix(name: string, prefixes: readonly string[]): boolean {
  if (name.charCodeAt(0) !== 37 /* % */) return false;
  for (const prefix of prefixes) if (name.startsWith(prefix)) return true;
  return false;
}

/** Whether `name` is a helper whose copies belong to its call sites. */
function isConversionHelper(name: string): boolean {
  return (
    copyKindOf(name) !== null ||
    hasPrefix(name, ROUTING_PREFIXES) ||
    name.startsWith(PREDICATE_PREFIX)
  );
}

/** Types whose values have no identity a program can observe and no state
 * a write can change. */
function isValueType(type: IrType): boolean {
  switch (type.kind) {
    case "f64":
    case "bigint":
    case "string":
    case "bool":
    case "void":
      return true;
    default:
      return isUnitType(type);
  }
}

/** Whether the body of `fn` builds a record: a predicate's conversion
 * that does answers a new object for the elements it rebuilds. */
function buildsRecord(fn: IrFunction): boolean {
  let found = false;
  const expr = (e: IrExpr): boolean => {
    if (e.kind === "recordLit") found = true;
    return !found && everyExprChild(e, expr, stmt);
  };
  const stmt = (s: IrStmt): boolean => !found && everyStmtChild(s, expr, stmt);
  for (const s of fn.body) if (!stmt(s)) break;
  return found;
}

/** The slots that read one member of their operand and drop it. */
const PROJECTING_SLOTS = new Set<string>([
  "recordGet",
  "recordHas",
  "recordKeyGet",
  "arrayGet",
  "arrayHas",
  "arrayState",
  "arrIntrinsic.length",
  "arrIntrinsic.join",
]);

/** The slot name of an operand of `e`. */
function slotOf(e: IrExpr): string {
  switch (e.kind) {
    case "call":
      return e.callee.charCodeAt(0) === 37 /* % */ ? "call:helper" : "call";
    case "arrIntrinsic":
      return `arrIntrinsic.${e.method}`;
    case "mapIntrinsic":
      return `mapIntrinsic.${e.method}`;
    case "setIntrinsic":
      return `setIntrinsic.${e.method}`;
    default:
      return e.kind;
  }
}

function elementType(type: IrType): IrType {
  return type.kind === "array" ? type.elem : type;
}

/** The width copies of a lowered program: every conversion in `functions`
 * that builds a new object, whether it copies a value something else can
 * still reach, and for those the observation that makes the copy a
 * divergence (or null). Called once, on the final function list. */
export function collectWidthCopies(
  lowerer: Lowerer,
  functions: IrFunction[],
  /** Also list the checked conversions between two typed layouts (kind
   * `checked`). They are measured, not reported: whether one copies is the
   * backend's record-view plan's answer. */
  checked = false,
): WidthCopyFact[] {
  return collectCopies(lowerer, functions, checked, false);
}

/** The copies that are refused where the program can tell them from their
 * object, instead of reported (refuseObservedCopies). */
function isNamedCopy(kind: WidthCopyKind, routed: boolean): boolean {
  return kind === "clsWidth" || routed;
}

/** Reusable `CopyScan` from `viewObservedRecordCopies` when it performed zero
 * rewrites, shared with `collectWidthCopies` when the function list and bodies
 * are unchanged. */
let reusableCopyScans = new WeakMap<
  Lowerer,
  {
    readonly functions: readonly IrFunction[];
    readonly bodies: readonly IrStmt[][];
    readonly scan: CopyScan;
  }
>();

/** Releases reusable width-copy scans between embed sessions. */
export function clearWidthCopyCaches(): void {
  reusableCopyScans = new WeakMap<
    Lowerer,
    {
      readonly functions: readonly IrFunction[];
      readonly bodies: readonly IrStmt[][];
      readonly scan: CopyScan;
    }
  >();
}

function matchingCachedCopyScan(
  lowerer: Lowerer,
  functions: readonly IrFunction[],
): CopyScan | null {
  const cached = reusableCopyScans.get(lowerer);
  if (cached === undefined) return null;
  reusableCopyScans.delete(lowerer);
  if (cached.functions.length !== functions.length) return null;
  for (let i = 0; i < functions.length; i++) {
    if (cached.functions[i] !== functions[i] || cached.bodies[i] !== functions[i]!.body)
      return null;
  }
  return cached.scan;
}

/** collectWidthCopies, or with `namedOnly` the named copies alone: a program
 * none of whose helpers performs one is then not walked, and the program's
 * observations are asked for those copies only. */
function collectCopies(
  lowerer: Lowerer,
  functions: IrFunction[],
  checked: boolean,
  namedOnly: boolean,
  census?: FunctionCensus,
): WidthCopyFact[] {
  const helpers = new Map<string, IrFunction>();
  for (const fn of functions) if (isConversionHelper(fn.name)) helpers.set(fn.name, fn);
  // A program that interned no conversion helper converts nothing by copy.
  if (helpers.size === 0 && !checked) return [];
  const reusedScan = !checked ? matchingCachedCopyScan(lowerer, functions) : null;
  const scan =
    reusedScan ??
    new CopyScan(
      helpers,
      functions,
      checked,
      (id) => lowerer.unions.get(id)?.arms,
      census,
      (fn) => lowerer.unmutatedFnDigest(fn),
    );
  if (!checked) {
    reusableCopyScans.set(lowerer, {
      functions: [...functions],
      bodies: functions.map((fn) => fn.body),
      scan,
    });
  }
  if (namedOnly && !scan.performsNamedCopy()) return [];
  const sites = namedOnly
    ? scan.sites().filter((site) => isNamedCopy(site.kind, site.routed))
    : scan.sites();
  if (sites.length === 0) return [];
  // The program-wide observations are only needed for an aliasable copy.
  let observations: Observations | null = null;
  const facts: WidthCopyFact[] = [];
  const seen = new Set<string>();
  for (const site of sites) {
    const key = `${site.loc.file}\0${site.loc.start}\0${site.kind}\0${site.depth}\0${site.routed ? 1 : 0}\0${typeKey(site.from)}\0${typeKey(site.to)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const fact: Omit<WidthCopyFact, "observed"> = {
      kind: site.kind,
      from: site.from,
      to: site.to,
      loc: site.loc,
      depth: site.depth,
      aliasable: site.aliasable,
      slot: site.slot,
      routed: site.routed,
    };
    if (!site.aliasable) {
      facts.push({ ...fact, observed: null });
      continue;
    }
    observations ??= new Observations(lowerer, functions, census, true);
    facts.push({ ...fact, observed: observations.of(site) });
  }
  return facts;
}

/** Turns the record-to-record copies the program can observe into record
 * VIEWS (backend/llvm/record-views.ts): the source will be boxed as a live
 * capsule and checked against the narrower record type, which the backend
 * answers with a view whose field offsets point at the source's slots. Reads
 * and writes through either name then reach the same storage, and boxing
 * either answers the source's capsule, so identity holds as in Node.js.
 *
 * Only pairs the program OBSERVES are converted: the same scan that reports
 * SC6001 decides, and a copy nothing can tell from its object stays a native
 * copy, so the dynamic field tests a view target pays are confined to
 * programs that can observe the difference. A pair this pass cannot prove
 * viewable keeps its copies and its warning: a freezable shape, an arm of a
 * shape union, and a pair the backend could not answer with a view (a source
 * that holds a function or a class instance, an unboxable field such as
 * fs.Stats, or the target itself). A worker program and one that publishes
 * values have no view target at all (other threads cannot read one), so
 * those programs keep every copy. Returns the number of conversions
 * rewritten. */
export function viewObservedRecordCopies(
  lowerer: Lowerer,
  functions: IrFunction[],
  census?: FunctionCensus,
): number {
  if (lowerer.usesWorkers) return 0;
  const helpers = new Map<string, IrFunction>();
  for (const fn of functions) if (isConversionHelper(fn.name)) helpers.set(fn.name, fn);
  if (helpers.size === 0) return 0;
  // A published type has no view target: readers in other threads have no
  // entry for the value. The IR names the publish call its arguments reach.
  if (census !== undefined) {
    const publishIntrinsics = ["threads.publish"];
    let anyHelperCall = false;
    for (const fn of functions) {
      if (census.hasAnyIntrinsic(fn, publishIntrinsics)) return 0;
      if (!anyHelperCall && !helpers.has(fn.name) && census.hasAnyCalleeKey(fn, helpers)) {
        anyHelperCall = true;
      }
    }
    if (!anyHelperCall) return 0;
  } else {
    let publishes = false;
    const publishesVisitor = {
      stmt: (): boolean => !publishes,
      expr: (expr: IrExpr): boolean => {
        if (expr.kind === "intrinsic" && expr.name === "threads.publish") publishes = true;
        return !publishes;
      },
    };
    for (const fn of functions) {
      everyStmtList(fn.body, publishesVisitor);
      if (publishes) return 0;
    }
  }
  const scan =
    matchingCachedCopyScan(lowerer, functions) ??
    new CopyScan(
      helpers,
      functions,
      false,
      (id) => lowerer.unions.get(id)?.arms,
      census,
      (fn) => lowerer.unmutatedFnDigest(fn),
    );
  const allSites = scan.sites();
  const sites = allSites.filter(
    (site) =>
      site.callTypeKey !== undefined &&
      site.kind === "width" &&
      site.depth === "value" &&
      !site.routed &&
      // A collection stores its elements by value in a vector, a Map slot
      // or a dictionary table, where a view's own storage is what the slot
      // holds: the copy the store makes is not the object the source names
      // (an untyped write through the stored element does not reach it).
      // Those slots keep their copies and their warning.
      !collectionSlot(site.slot) &&
      // The call must be the conversion itself, not a routing helper whose
      // result is another type.
      site.callTypeKey === typeKey(site.to),
  );
  if (sites.length === 0) {
    reusableCopyScans.set(lowerer, {
      functions: [...functions],
      bodies: functions.map((fn) => fn.body),
      scan,
    });
    return 0;
  }
  const widthSources = new Set<string>();
  for (const site of allSites)
    if (site.kind === "width" && site.from.kind === "record") widthSources.add(site.from.shapeId);
  const multiRecordUnionShapes = new Set<string>();
  for (const union of lowerer.unions.unions) {
    let recordCount = 0;
    for (let i = 0; i < union.arms.length; i++) {
      if (union.arms[i]!.kind === "record") recordCount++;
    }
    if (recordCount > 1) {
      for (let i = 0; i < union.arms.length; i++) {
        const arm = union.arms[i]!;
        if (arm.kind === "record") multiRecordUnionShapes.add(arm.shapeId);
      }
    }
  }
  // Filter to structurally viewable record pairs BEFORE running the expensive
  // whole-program `extraCarryingShapes`, `unionFedShapes`, `unionWrapped`, and
  // `Observations` (which constructs an `IrNodeIndex`) walks.
  const viewableCache = new Map<string, boolean>();
  const pairOf = (site: CopySite): string => `${typeKey(site.from)}\0${typeKey(site.to)}`;
  const eligibleSites: CopySite[] = [];
  for (const site of sites) {
    if (!site.aliasable) continue;
    if (site.from.kind !== "record" || site.to.kind !== "record") continue;
    if (widthSources.has(site.to.shapeId)) continue;
    const key = pairOf(site);
    let ok = viewableCache.get(key);
    if (ok === undefined) {
      ok = viewableRecordPair(lowerer, site.from, site.to, multiRecordUnionShapes);
      viewableCache.set(key, ok);
    }
    if (!ok) continue;
    eligibleSites.push(site);
  }
  if (eligibleSites.length === 0) {
    reusableCopyScans.set(lowerer, {
      functions: [...functions],
      bodies: functions.map((fn) => fn.body),
      scan,
    });
    return 0;
  }
  // Shapes whose values may carry properties their shape does not declare:
  // the target of a narrowing copy keeps the source's other properties
  // beside it, and a conversion of such a value keeps them again. A view of
  // such a value answers its own-key queries (in, hasOwnProperty,
  // getOwnPropertyNames, Object.keys/values/entries, JSON, spread, assign)
  // from the target shape, so a pair with such a source keeps its copy.
  const extraCarrying = extraCarryingShapes(lowerer, functions, allSites, census);
  // Record shapes a union-typed binding holds: the arm keeps the properties
  // its conversion kept beside it, and a view of the same shape loses them
  // for the union's value.
  const unionFed = unionFedShapes(lowerer, functions, census);
  // Record shapes a width conversion reads: a copy made FROM a view loses
  // the properties the view's source kept beside it, so a conversion whose
  // result another width conversion reads stays a copy itself.
  // Record shapes whose value the program also holds in a union arm: the
  // arm keeps the properties its conversion kept beside it, and a view of
  // the same shape would lose them for the arm.
  const unionWrapped = new Set<string>();
  const wrappedSource = (value: IrExpr): void => {
    const target = value.kind === "dynCheck" ? value.value : value;
    const source = target.kind === "dynFrom" ? target.value : target;
    if (source.type.kind === "record") unionWrapped.add(source.type.shapeId);
  };
  const unionWrapVisitor = {
    expr: (expr: IrExpr): boolean => {
      if (expr.kind === "unionWrap") wrappedSource(expr.value);
      return true;
    },
    stmt: (): boolean => true,
  };
  for (const fn of functions) {
    if (census !== undefined && !census.hasExpr(fn, "unionWrap")) continue;
    everyStmtList(fn.body, unionWrapVisitor);
  }
  const survivingSites: CopySite[] = [];
  for (const site of eligibleSites) {
    if (site.from.kind !== "record" || site.to.kind !== "record") continue;
    if (extraCarrying.has(site.from.shapeId)) continue;
    if (unionFed.has(site.from.shapeId)) continue;
    const fromFields = lowerer.shapes.get(site.from.shapeId)?.fields ?? [];
    const toNames = new Set((lowerer.shapes.get(site.to.shapeId)?.fields ?? []).map((f) => f.name));
    const drops = fromFields.some((field) => !toNames.has(field.name));
    if (drops && unionWrapped.has(site.from.shapeId)) continue;
    survivingSites.push(site);
  }
  if (survivingSites.length === 0) {
    reusableCopyScans.set(lowerer, {
      functions: [...functions],
      bodies: functions.map((fn) => fn.body),
      scan,
    });
    return 0;
  }
  const observations = new Observations(lowerer, functions, census, false);
  const candidates = new Map<string, { target: string; source: string }>();
  for (const site of survivingSites) {
    if (observations.of(site) === null) continue;
    if (site.from.kind !== "record" || site.to.kind !== "record") continue;
    candidates.set(pairOf(site), { target: site.to.shapeId, source: site.from.shapeId });
  }
  if (candidates.size === 0) {
    reusableCopyScans.set(lowerer, {
      functions: [...functions],
      bodies: functions.map((fn) => fn.body),
      scan,
    });
    return 0;
  }
  // A pair the backend's planner would refuse is not a view: rewriting it
  // would leave a copy behind the conversion and lose its SC6001 warning.
  // The planner's refusal depends on every other planned pair (a source can
  // hold the target through the sources of the views it reaches), so the
  // pairs are settled together.
  const observed = survivingPairs(lowerer, functions, candidates, census);
  if (observed.size === 0) return 0;
  const views = new Map<IrExpr, IrType>();
  const owners = new Set<IrFunction>();
  const ownersNeedingLiveCalls = new Set<IrFunction>();
  for (const site of sites) {
    if (!site.aliasable) continue;
    if (!observed.has(pairOf(site))) continue;
    if (site.call !== undefined) {
      views.set(site.call, site.to);
      if (site.owner !== undefined) owners.add(site.owner);
    } else if (site.owner !== undefined) {
      ownersNeedingLiveCalls.add(site.owner);
      owners.add(site.owner);
    }
  }
  if (ownersNeedingLiveCalls.size > 0) {
    for (const owner of ownersNeedingLiveCalls) {
      for (const live of scan.rescanOwnerSites(owner)) {
        if (
          live.call === undefined ||
          !live.aliasable ||
          live.kind !== "width" ||
          live.depth !== "value" ||
          live.routed ||
          collectionSlot(live.slot) ||
          live.callTypeKey !== typeKey(live.to)
        )
          continue;
        if (!observed.has(pairOf(live))) continue;
        views.set(live.call, live.to);
      }
    }
  }
  if (views.size === 0) {
    reusableCopyScans.set(lowerer, {
      functions: [...functions],
      bodies: functions.map((fn) => fn.body),
      scan,
    });
    return 0;
  }
  reusableCopyScans.delete(lowerer);
  let rewritten = 0;
  for (const fn of owners) {
    if (helpers.has(fn.name)) continue;
    fn.body = transformStmtList(fn.body, {
      stmt: (stmt) => stmt,
      expr: (expr) => {
        // The map holds the copy-helper calls this pass rewrites and is
        // probed with every expression of the program: the probe is an
        // identity lookup, not a claim that the expression is a call. It
        // reads through the expression's own union type and tests the
        // discriminant; an asserted subtype here would be a checked
        // conversion in the native compiler, which throws for the other arms
        // the probe visits.
        const target = views.get(expr);
        if (target === undefined || expr.kind !== "call") return expr;
        rewritten++;
        const call = expr;
        return {
          kind: "dynCheck",
          value: { kind: "dynFrom", value: call.args[0]!, liveRef: true, type: DYN, loc: call.loc },
          type: target,
          loc: call.loc,
        };
      },
    });
  }
  return rewritten;
}

/** Slots that store a record by value inside a collection: array elements
 * (a literal, `push`/`unshift`/index stores, the element of a width-lifted
 * array), Map/Set entries and dictionary tables. A view stored there keeps
 * its own bytes, so the store's copy is not the source object. */
function collectionSlot(slot: string): boolean {
  return (
    slot === "arrayLit" ||
    slot === "arraySet" ||
    slot === "dynSet" ||
    slot === "recordSet" ||
    slot.startsWith("arrIntrinsic.") ||
    slot.startsWith("mapIntrinsic.") ||
    slot.startsWith("setIntrinsic.")
  );
}

/** Whether a wider record `from` can be viewed as the narrower record `to`:
 * the target's fields all exist in the source with the same types, both
 * shapes are plain, neither may be frozen, and the target is not an arm of
 * a shape union (the backend declines views there, and the frontend cannot
 * see published types, so those programs keep their copies). */
function viewableRecordPair(
  lowerer: Lowerer,
  from: IrType,
  to: IrType,
  multiRecordUnionShapes?: ReadonlySet<string>,
): boolean {
  if (from.kind !== "record" || to.kind !== "record") return false;
  const source = lowerer.shapes.get(from.shapeId);
  const target = lowerer.shapes.get(to.shapeId);
  if (source === undefined || target === undefined) return false;
  const plain = (shape: typeof source): boolean =>
    !shape.tuple &&
    shape.indexValue === undefined &&
    !isDirentShape(shape) &&
    !shapeHasAccessorSlots(shape) &&
    shapeKeyOrders(shape).length === 1 &&
    !shape.fields.some((field) => field.name === KEY_ORDER_FIELD || field.name.startsWith("%"));
  if (!plain(source) || !plain(target)) return false;
  if (source.freezable === true || target.freezable === true) return false;
  const sourceFields = new Map(source.fields.map((field) => [field.name, typeKey(field.type)]));
  if (!target.fields.every((field) => sourceFields.get(field.name) === typeKey(field.type)))
    return false;
  // The view conversion starts by boxing the source as a live capsule. A
  // source that holds a function, a class instance, an untyped value or a
  // promise, anywhere in its fields, cannot be boxed that way: the backend's
  // planner treats the source as holding EVERY record type and declines the
  // pair (record-views.ts), so the copy keeps its SC6001 warning instead of
  // being rewritten into a view the backend answers with a copy.
  if (source.fields.some((field) => mayHoldAny(lowerer, field.type, new Set()))) return false;
  // The capsule is a checked-dynamic box of the source record: a field that
  // cannot be boxed (fs.Stats and the other native-handle kinds) has no
  // dynFrom, which the backend would refuse after the copy was already
  // rewritten.
  if (!lowerer.dynConvertible(from)) return false;
  if (
    holdsShape(
      lowerer,
      source.fields.map((field) => field.type),
      to.shapeId,
      new Set(),
    )
  )
    return false;
  // Only a union of TWO OR MORE record shapes tags its arms' reserved word
  // (the backend's shape union): the target keeps that encoding and cannot
  // carry a view. A single record arm beside a unit arm (`T | null`) does
  // not, so it stays viewable.
  if (multiRecordUnionShapes !== undefined) {
    if (multiRecordUnionShapes.has(to.shapeId)) return false;
  } else {
    for (const union of lowerer.unions.unions) {
      const recordArms = union.arms.filter((arm) => arm.kind === "record");
      if (
        recordArms.length > 1 &&
        recordArms.some((arm) => arm.kind === "record" && arm.shapeId === to.shapeId)
      )
        return false;
    }
  }
  return canDynCheckTo(
    to,
    (id) => lowerer.shapes.get(id),
    (id) => lowerer.unions.get(id),
  );
}

/** Record shapes a union-typed binding holds. A record assigned to a union
 * keeps the properties its conversion kept beside it; a view of the same
 * shape would lose them for the union's value. */
function unionFedShapes(
  lowerer: Lowerer,
  functions: readonly IrFunction[],
  census?: FunctionCensus,
): Set<string> {
  const unionBindings = new Set<string>();
  for (const fn of functions) {
    for (const local of fn.locals ?? []) {
      if (local.type.kind === "union") unionBindings.add(local.id);
    }
  }
  // Top-level bindings are globals: their declared types live in the
  // lowerer's global table, not in a function's locals.
  for (const global of lowerer.globalsList) {
    if (global.type.kind === "union") unionBindings.add(global.id);
  }
  const out = new Set<string>();
  const recordTypeOf = (expr: IrExpr): (IrType & { kind: "record" }) | null => {
    let cur = expr;
    for (;;) {
      if (cur.kind === "unionWrap" || cur.kind === "dynCheck" || cur.kind === "dynFrom") {
        cur = cur.value;
        continue;
      }
      // A conversion call reads its source from its first argument: the
      // record value the union arm was converted from.
      if (cur.kind === "call" && isConversionHelper(cur.callee) && cur.args[0] !== undefined) {
        cur = cur.args[0];
        continue;
      }
      break;
    }
    return cur.type.kind === "record" ? cur.type : null;
  };
  const note = (expr: IrExpr, localId: string): void => {
    if (expr.type.kind !== "union" && !unionBindings.has(localId)) return;
    const record = recordTypeOf(expr);
    if (record !== null) out.add(record.shapeId);
  };
  const visitor = {
    stmt: (stmt: IrStmt) => {
      if (stmt.kind === "varDecl" && stmt.init !== null) note(stmt.init, stmt.localId);
      else if (stmt.kind === "assign") note(stmt.value, stmt.localId);
      return true;
    },
    expr: (expr: IrExpr) => {
      if (expr.kind === "unionWrap") {
        const record = recordTypeOf(expr.value);
        if (record !== null) out.add(record.shapeId);
      }
      return true;
    },
  };
  const stmtOnlyWalk = (stmts: readonly IrStmt[]): void => {
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i]!;
      if (stmt.kind === "varDecl" && stmt.init !== null) note(stmt.init, stmt.localId);
      else if (stmt.kind === "assign") note(stmt.value, stmt.localId);
      else if (stmt.kind === "block") stmtOnlyWalk(stmt.body);
      else if (stmt.kind === "if") {
        stmtOnlyWalk(stmt.then);
        if (stmt.else_ !== null) stmtOnlyWalk(stmt.else_);
      } else if (stmt.kind === "for") {
        if (stmt.init !== null) stmtOnlyWalk([stmt.init]);
        if (stmt.update !== null) stmtOnlyWalk([stmt.update]);
        stmtOnlyWalk(stmt.body);
      } else if (stmt.kind === "forOf" || stmt.kind === "while" || stmt.kind === "doWhile") {
        stmtOnlyWalk(stmt.body);
      } else if (stmt.kind === "switch") {
        for (let c = 0; c < stmt.cases.length; c++) stmtOnlyWalk(stmt.cases[c]!.body);
      } else if (stmt.kind === "tryCatch") {
        stmtOnlyWalk(stmt.tryBody);
        if (stmt.catchBody !== null) stmtOnlyWalk(stmt.catchBody);
        if (stmt.finallyBody !== null) stmtOnlyWalk(stmt.finallyBody);
      }
    }
  };
  for (const fn of functions) {
    if (census !== undefined) {
      const hasWrap = census.hasExpr(fn, "unionWrap");
      const hasDeclOrAssign = census.hasStmt(fn, "varDecl") || census.hasStmt(fn, "assign");
      if (!hasWrap && !hasDeclOrAssign) continue;
      if (!hasWrap && !census.hasExpr(fn, "seqExpr")) {
        stmtOnlyWalk(fn.body);
        continue;
      }
    }
    everyStmtList(fn.body, visitor);
  }
  return out;
}

/** Record shapes whose values may carry properties their shape does not
 * declare. A narrowing copy keeps the source's other properties beside the
 * copy (the runtime's record-source table), and a conversion of such a value
 * keeps them further on. */
function extraCarryingShapes(
  lowerer: Lowerer,
  functions: readonly IrFunction[],
  sites: readonly CopySite[],
  census?: FunctionCensus,
): Set<string> {
  const pairs: { from: string; to: string }[] = [];
  for (const link of lowerer.recordLinks.values()) pairs.push({ from: link.from, to: link.to });
  for (const site of sites)
    if (site.kind === "width" && site.from.kind === "record" && site.to.kind === "record")
      pairs.push({ from: site.from.shapeId, to: site.to.shapeId });
  const recordLocals = new Map<string, string>();
  const fnsToScan: IrFunction[] = [];
  for (const fn of functions) {
    let any = (fn.captures !== undefined && fn.captures.length > 0);
    for (const local of fn.locals ?? []) {
      if (local.type.kind === "record") {
        recordLocals.set(local.id, local.type.shapeId);
        any = true;
      }
    }
    if (any) fnsToScan.push(fn);
  }
  if (recordLocals.size > 0) {
    const binding = (value: IrType, localId: string): void => {
      if (value.kind !== "record") return;
      const toShape = recordLocals.get(localId);
      if (toShape !== undefined) pairs.push({ from: value.shapeId, to: toShape });
    };
    const visitor = {
      stmt: (stmt: IrStmt) => {
        if (stmt.kind === "varDecl" && stmt.init !== null) binding(stmt.init.type, stmt.localId);
        else if (stmt.kind === "assign") binding(stmt.value.type, stmt.localId);
        return true;
      },
      expr: () => true,
    };
    const stmtOnlyWalk = (stmts: readonly IrStmt[]): void => {
      for (let i = 0; i < stmts.length; i++) {
        const stmt = stmts[i]!;
        if (stmt.kind === "varDecl" && stmt.init !== null) binding(stmt.init.type, stmt.localId);
        else if (stmt.kind === "assign") binding(stmt.value.type, stmt.localId);
        else if (stmt.kind === "block") stmtOnlyWalk(stmt.body);
        else if (stmt.kind === "if") {
          stmtOnlyWalk(stmt.then);
          if (stmt.else_ !== null) stmtOnlyWalk(stmt.else_);
        } else if (stmt.kind === "for") {
          if (stmt.init !== null) stmtOnlyWalk([stmt.init]);
          if (stmt.update !== null) stmtOnlyWalk([stmt.update]);
          stmtOnlyWalk(stmt.body);
        } else if (stmt.kind === "forOf" || stmt.kind === "while" || stmt.kind === "doWhile") {
          stmtOnlyWalk(stmt.body);
        } else if (stmt.kind === "switch") {
          for (let c = 0; c < stmt.cases.length; c++) stmtOnlyWalk(stmt.cases[c]!.body);
        } else if (stmt.kind === "tryCatch") {
          stmtOnlyWalk(stmt.tryBody);
          if (stmt.catchBody !== null) stmtOnlyWalk(stmt.catchBody);
          if (stmt.finallyBody !== null) stmtOnlyWalk(stmt.finallyBody);
        }
      }
    };
    for (const fn of fnsToScan) {
      if (census !== undefined) {
        if (!census.hasStmt(fn, "varDecl") && !census.hasStmt(fn, "assign")) continue;
        if (!census.hasExpr(fn, "seqExpr")) {
          stmtOnlyWalk(fn.body);
          continue;
        }
      }
      everyStmtList(fn.body, visitor);
    }
  }
  const extra = new Set<string>();
  for (let changed = true; changed;) {
    changed = false;
    for (const pair of pairs) {
      const from = lowerer.shapes.get(pair.from);
      const to = lowerer.shapes.get(pair.to);
      if (from === undefined || to === undefined) continue;
      const carried =
        extra.has(pair.from) ||
        from.fields.some((field) => !to.fields.some((other) => other.name === field.name));
      if (!carried || extra.has(pair.to)) continue;
      extra.add(pair.to);
      changed = true;
    }
  }
  return extra;
}

/** The pairs among `pairs` the backend's view planner keeps: a pair whose
 * source can hold the target through its fields, elements or the sources of
 * the pairs its records reach is refused there (record-views.ts's `holds`
 * fixpoint), so the copy must keep its SC6001 warning. Dropping one pair
 * removes a source another pair can reach, so the answer repeats to a
 * fixpoint. */
function survivingPairs(
  lowerer: Lowerer,
  functions: readonly IrFunction[],
  pairs: ReadonlyMap<string, { target: string; source: string }>,
  census?: FunctionCensus,
): Set<string> {
  const sourcesOf = new Map<string, Set<string>>();
  const add = (target: string, source: string): void => {
    const set = sourcesOf.get(target);
    if (set === undefined) sourcesOf.set(target, new Set([source]));
    else set.add(source);
  };
  for (const pair of pairs.values()) add(pair.target, pair.source);
  // The planner's graph holds every value it can view, not only this pass's
  // candidates: an existing checked conversion of a boxed record (an
  // `unknown`-to-record assertion, say) is a view source too, and a record
  // that reaches it reaches what it holds.
  const covers = (sourceId: string, targetId: string): boolean => {
    const source = lowerer.shapes.get(sourceId);
    const target = lowerer.shapes.get(targetId);
    if (source === undefined || target === undefined) return false;
    const fields = new Map(source.fields.map((field) => [field.name, typeKey(field.type)]));
    return target.fields.every((field) => fields.get(field.name) === typeKey(field.type));
  };
  for (const fn of functions) {
    if (census !== undefined && !census.hasExpr(fn, "dynCheck")) continue;
    everyStmtList(fn.body, {
      stmt: () => true,
      expr: (expr) => {
        if (expr.kind !== "dynCheck" || expr.value.kind !== "dynFrom") return true;
        if (expr.value.liveRef !== true) return true;
        const from = expr.value.value.type;
        const to = expr.type;
        if (from.kind === "record" && to.kind === "record" && covers(from.shapeId, to.shapeId))
          add(to.shapeId, from.shapeId);
        return true;
      },
    });
  }
  const holds = (shapeId: string): Set<string> | "any" => {
    const out = new Set<string>();
    const seen = new Set<string>();
    const visit = (type: IrType): boolean => {
      const key = `t:${typeKey(type)}`;
      if (seen.has(key)) return true;
      seen.add(key);
      switch (type.kind) {
        case "record": {
          out.add(type.shapeId);
          const shape = lowerer.shapes.get(type.shapeId);
          if (shape?.indexValue !== undefined && !visit(shape.indexValue)) return false;
          for (const source of sourcesOf.get(type.shapeId) ?? [])
            if (!visit({ kind: "record", shapeId: source })) return false;
          return (shape?.fields ?? []).every((field) => visit(field.type));
        }
        case "array":
        case "set":
          return visit(type.elem);
        case "map":
          return visit(type.key) && visit(type.value);
        case "union":
          return (lowerer.unions.get(type.unionId)?.arms ?? []).every(visit);
        default:
          return RECORD_VIEW_LEAF_KINDS.has(type.kind);
      }
    };
    return visit({ kind: "record", shapeId }) ? out : "any";
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const [target, set] of sourcesOf) {
      for (const source of [...set]) {
        const held = holds(source);
        if (held === "any" || held.has(target)) {
          set.delete(source);
          changed = true;
        }
      }
    }
  }
  const kept = new Set<string>();
  for (const [key, pair] of pairs)
    if (sourcesOf.get(pair.target)?.has(pair.source) === true) kept.add(key);
  return kept;
}

/** Whether a value of `type` may reference an arbitrary object: a function,
 * a class instance, an untyped value, a promise or a handle kind. The
 * backend's view planner treats a record that holds one as holding EVERY
 * record type (record-views.ts), so a view pair with such a source is
 * declined there. */
function mayHoldAny(lowerer: Lowerer, type: IrType, seen: Set<string>): boolean {
  const key = `t:${typeKey(type)}`;
  if (seen.has(key)) return false;
  seen.add(key);
  switch (type.kind) {
    case "record":
      return (lowerer.shapes.get(type.shapeId)?.fields ?? []).some((field) =>
        mayHoldAny(lowerer, field.type, seen),
      );
    case "array":
    case "set":
      return mayHoldAny(lowerer, type.elem, seen);
    case "map":
      return mayHoldAny(lowerer, type.key, seen) || mayHoldAny(lowerer, type.value, seen);
    case "union":
      return (lowerer.unions.get(type.unionId)?.arms ?? []).some((arm) =>
        mayHoldAny(lowerer, arm, seen),
      );
    default:
      return !RECORD_VIEW_LEAF_KINDS.has(type.kind);
  }
}

/** Whether any of `types` is, or holds through a record's fields, an array,
 * a map, a set or a union, a record of `shapeId`. */
function holdsShape(
  lowerer: Lowerer,
  types: readonly IrType[],
  shapeId: string,
  seen: Set<string>,
): boolean {
  for (const type of types) {
    if (type.kind === "record") {
      if (type.shapeId === shapeId) return true;
      const key = `t:${typeKey(type)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const shape = lowerer.shapes.get(type.shapeId);
      const inner = (shape?.fields ?? []).map((field) => field.type);
      if (shape?.indexValue !== undefined) inner.push(shape.indexValue);
      if (holdsShape(lowerer, inner, shapeId, seen)) return true;
      continue;
    }
    if (type.kind === "array" || type.kind === "set") {
      if (holdsShape(lowerer, [type.elem], shapeId, seen)) return true;
      continue;
    }
    if (type.kind === "map") {
      if (holdsShape(lowerer, [type.key, type.value], shapeId, seen)) return true;
      continue;
    }
    if (type.kind !== "union" || seen.has(`u:${type.unionId}`)) continue;
    seen.add(`u:${type.unionId}`);
    const arms = lowerer.unions.get(type.unionId)?.arms ?? [];
    if (holdsShape(lowerer, arms, shapeId, seen)) return true;
  }
  return false;
}

/** Finds the copy helper calls of a function list and whether each
 * converts an aliasable value. */
class CopyScan {
  private readonly effects = new Map<string, CopyEffect[]>();
  private readonly freshReturns = new Map<string, boolean>();
  private readonly byName = new Map<string, IrFunction>();
  private readonly out: CopySite[] = [];
  private sitesComputed = false;

  constructor(
    private readonly helpers: ReadonlyMap<string, IrFunction>,
    private readonly functions: readonly IrFunction[],
    private readonly withChecked: boolean,
    private readonly unionArms: (unionId: string) => readonly IrType[] | undefined,
    private readonly census?: FunctionCensus,
    private readonly fnDigestOf?: (fn: IrFunction) => string | null,
  ) {
    for (const fn of functions) if (!this.byName.has(fn.name)) this.byName.set(fn.name, fn);
  }

  /** Whether a call of some helper performs a named copy. Reads the
   * helpers alone. */
  performsNamedCopy(): boolean {
    for (const name of this.helpers.keys())
      for (const effect of this.effectsOf(name))
        if (isNamedCopy(effect.kind, effect.routed)) return true;
    return false;
  }

  sites(): CopySite[] {
    if (this.sitesComputed) return this.out;
    this.sitesComputed = true;
    for (const fn of this.functions) {
      if (this.helpers.has(fn.name)) continue;
      if (
        this.census !== undefined &&
        !this.census.hasAnyCalleeKey(fn, this.helpers) &&
        (!this.withChecked || !this.census.hasExpr(fn, "dynCheck"))
      )
        continue;
      const digest = this.fnDigestOf !== undefined ? this.fnDigestOf(fn) : null;
      if (digest !== null) {
        const cached = residentCopySites.get(digest);
        if (cached !== undefined && (!this.withChecked || cached.checked !== null)) {
          this.emitFromResident(fn, cached);
          continue;
        }
      }
      if (digest !== null) {
        const recCalls: ResidentHelperCallSite[] = [];
        const recClosures: ResidentHelperClosureSite[] = [];
        const recChecked: ResidentCheckedSite[] | null = this.withChecked ? [] : null;
        this.walkAllHelpers(
          fn.body,
          (call, slot) => {
            const arg = call.args[0];
            if (arg !== undefined) {
              const freshness = this.classifyFresh(arg);
              recCalls.push({
                callee: call.callee,
                callTypeKey: typeKey(call.type),
                loc: call.loc,
                slot,
                freshKnown: freshness.known,
                freshCallees: freshness.callees,
                deepFresh: this.deepFresh(arg),
              });
            }
            if (this.helpers.has(call.callee)) this.site(call, slot, fn);
          },
          (closure) => {
            recClosures.push({ fnName: closure.fnName, loc: closure.loc });
            if (this.helpers.has(closure.fnName)) this.valued(closure);
          },
          recChecked !== null
            ? (check, slot) => {
                let inner = check.value;
                while (inner.kind === "seqExpr") inner = inner.result;
                if (inner.kind === "dynFrom") {
                  recChecked.push({
                    from: inner.value.type,
                    to: check.type,
                    loc: check.loc,
                    slot,
                    aliasable: !this.deepFresh(inner.value),
                  });
                }
                this.checked(check, slot);
              }
            : undefined,
        );
        const existing = residentCopySites.get(digest);
        if (existing === undefined && residentCopySites.size >= RESIDENT_COPY_SITES_MAX) {
          const oldest = residentCopySites.keys().next();
          if (!oldest.done) residentCopySites.delete(oldest.value);
        }
        residentCopySites.set(digest, {
          calls: recCalls,
          closures: recClosures,
          checked: recChecked ?? existing?.checked ?? null,
        });
        continue;
      }
      this.walk(
        fn.body,
        (call, slot) => this.site(call, slot, fn),
        this.withChecked ? (check, slot) => this.checked(check, slot) : undefined,
      );
    }
    return this.out;
  }

  /** Re-walks one owner function to materialize live `call` expression
   * references when `viewObservedRecordCopies` rewrites a site replayed from
   * `residentCopySites`. */
  rescanOwnerSites(owner: IrFunction): CopySite[] {
    const collected: CopySite[] = [];
    this.walk(owner.body, (call, slot) => {
      const arg = call.args[0];
      if (arg === undefined) return;
      for (const effect of this.effectsOf(call.callee)) {
        const unseen =
          effect.depth === "value"
            ? this.fresh(arg) || PROJECTING_SLOTS.has(slot)
            : this.deepFresh(arg);
        collected.push({
          ...effect,
          loc: call.loc,
          aliasable: !unseen,
          slot,
          ...(effect.depth === "value"
            ? { call, callTypeKey: typeKey(call.type), owner }
            : {}),
        });
      }
    });
    return collected;
  }

  private emitFromResident(owner: IrFunction, cached: ResidentFnCopyScan): void {
    for (const c of cached.calls) {
      if (!this.helpers.has(c.callee)) continue;
      let isFresh: boolean;
      if (c.freshKnown !== null) {
        isFresh = c.freshKnown;
      } else {
        isFresh = true;
        const callees = c.freshCallees;
        if (callees !== null) {
          for (const callee of callees) {
            if (!this.returnsFresh(callee)) {
              isFresh = false;
              break;
            }
          }
        }
      }
      for (const effect of this.effectsOf(c.callee)) {
        const unseen =
          effect.depth === "value" ? isFresh || PROJECTING_SLOTS.has(c.slot) : c.deepFresh;
        this.out.push({
          ...effect,
          loc: c.loc,
          aliasable: !unseen,
          slot: c.slot,
          ...(effect.depth === "value" ? { callTypeKey: c.callTypeKey, owner } : {}),
        });
      }
    }
    for (const cl of cached.closures) {
      if (!this.helpers.has(cl.fnName)) continue;
      for (const effect of this.effectsOf(cl.fnName)) {
        this.out.push({ ...effect, loc: cl.loc, aliasable: true, slot: "closure" });
      }
    }
    if (this.withChecked && cached.checked !== null) {
      for (const ch of cached.checked) {
        const pairs: [IrType, IrType][] = [];
        this.layoutPairs(ch.from, ch.to, pairs, new Set());
        for (const pair of pairs) {
          this.out.push({
            kind: "checked",
            from: pair[0],
            to: pair[1],
            depth: "member",
            loc: ch.loc,
            aliasable: ch.aliasable,
            slot: ch.slot,
            routed: false,
          });
        }
      }
    }
  }

  private walkAllHelpers(
    body: readonly IrStmt[],
    visit: (call: IrExpr & { kind: "call" }, slot: string) => void,
    visitClosure: (closure: IrExpr & { kind: "closure" }) => void,
    checked?: (check: IrExpr & { kind: "dynCheck" }, slot: string) => void,
  ): void {
    let slot = "";
    const expr = (e: IrExpr): boolean => {
      if (e.kind === "call" && isConversionHelper(e.callee)) visit(e, slot);
      else if (e.kind === "closure" && isConversionHelper(e.fnName)) visitClosure(e);
      else if (e.kind === "dynCheck" && checked !== undefined) checked(e, slot);
      const outer = slot;
      slot = slotOf(e);
      const all = everyExprChild(e, expr, stmt);
      slot = outer;
      return all;
    };
    const stmt = (s: IrStmt): boolean => {
      const outer = slot;
      slot = s.kind;
      const all = everyStmtChild(s, expr, stmt);
      slot = outer;
      return all;
    };
    for (const s of body) stmt(s);
  }

  /** Reduces `fresh(e)` to either a pure boolean or a conjunction of
   * `returnsFresh(callee)` queries, so the result can be cached across builds. */
  private classifyFresh(e: IrExpr): {
    readonly known: boolean | null;
    readonly callees: readonly string[] | null;
  } {
    let callees: string[] | null = null;
    const visit = (node: IrExpr): boolean => {
      switch (node.kind) {
        case "recordLit":
        case "arrayLit":
        case "arrayNewLen":
        case "recordClone":
          return true;
        case "ternary":
          return visit(node.then) && visit(node.else_);
        case "seqExpr":
          return visit(node.result);
        case "unionWrap":
        case "unionRetype":
        case "unionNarrow":
          return visit(node.value);
        case "call": {
          if (
            copyKindOf(node.callee) !== null ||
            hasPrefix(node.callee, ROUTING_PREFIXES) ||
            node.callee.startsWith(EXTRACTION_PREFIX)
          ) {
            const arg = node.args[0];
            return arg === undefined || visit(arg);
          }
          if (callees === null) callees = [node.callee];
          else if (!callees.includes(node.callee)) callees.push(node.callee);
          return true;
        }
        default:
          return isValueType(node.type);
      }
    };
    const ok = visit(e);
    if (!ok) return { known: false, callees: null };
    if (callees === null) return { known: true, callees: null };
    return { known: null, callees };
  }

  private site(call: IrExpr & { kind: "call" }, slot: string, owner: IrFunction): void {
    const arg = call.args[0];
    if (arg === undefined) return;
    for (const effect of this.effectsOf(call.callee)) {
      // A copy that only has one of its members read is gone before
      // anything can tell it from its object.
      const unseen =
        effect.depth === "value"
          ? this.fresh(arg) || PROJECTING_SLOTS.has(slot)
          : this.deepFresh(arg);
      this.out.push({
        ...effect,
        loc: call.loc,
        aliasable: !unseen,
        slot,
        ...(effect.depth === "value"
          ? { call, callTypeKey: typeKey(call.type), owner }
          : {}),
      });
    }
  }

  /** A conversion helper taken as a function value: whatever calls it
   * hands it a value this scan does not see, so each of its copies counts
   * as one of an aliasable value. */
  private valued(closure: IrExpr & { kind: "closure" }): void {
    for (const effect of this.effectsOf(closure.fnName))
      this.out.push({ ...effect, loc: closure.loc, aliasable: true, slot: "closure" });
  }

  /** A checked conversion of a typed value into another typed layout: one
   * site per pair of record, array or class layouts that the two types
   * declare at the same position. A position the target leaves untyped
   * keeps the value (boxing answers the object itself). */
  private checked(check: IrExpr & { kind: "dynCheck" }, slot: string): void {
    let inner = check.value;
    while (inner.kind === "seqExpr") inner = inner.result;
    if (inner.kind !== "dynFrom") return;
    const pairs: [IrType, IrType][] = [];
    this.layoutPairs(inner.value.type, check.type, pairs, new Set());
    if (pairs.length === 0) return;
    const aliasable = !this.deepFresh(inner.value);
    for (const [from, to] of pairs)
      this.out.push({
        kind: "checked",
        from,
        to,
        depth: "member",
        loc: check.loc,
        aliasable,
        slot,
        routed: false,
      });
  }

  private layoutPairs(from: IrType, to: IrType, out: [IrType, IrType][], seen: Set<string>): void {
    if (from.kind === "dyn" || to.kind === "dyn" || isValueType(from) || isValueType(to)) return;
    const key = `${typeKey(from)}\0${typeKey(to)}`;
    if (typeKey(from) === typeKey(to) || seen.has(key)) return;
    seen.add(key);
    if (from.kind === "union" || to.kind === "union") {
      // Read into a local first: called as `this.unionArms(…)` the function
      // is handed this scan as its receiver, which makes the class a dynamic
      // value in the compiler's own build (LlEmitter.integerCloneHost).
      const unionArms = this.unionArms;
      const sources = from.kind === "union" ? (unionArms(from.unionId) ?? []) : [from];
      const targets = to.kind === "union" ? (unionArms(to.unionId) ?? []) : [to];
      for (const source of sources)
        for (const target of targets)
          if (source.kind === target.kind) this.layoutPairs(source, target, out, seen);
      return;
    }
    if (from.kind === "promise" && to.kind === "promise") {
      this.layoutPairs(from.inner, to.inner, out, seen);
      return;
    }
    if (from.kind === "func" && to.kind === "func") {
      // A caller's argument, typed by the target, enters the source's parameter.
      for (let i = 0; i < from.params.length && i < to.params.length; i++)
        this.layoutPairs(to.params[i]!, from.params[i]!, out, seen);
      this.layoutPairs(from.ret, to.ret, out, seen);
      return;
    }
    const layout = (type: IrType): boolean =>
      type.kind === "record" || type.kind === "array" || type.kind === "object";
    if (!layout(from) || !layout(to)) return;
    out.push([from, to]);
    if (from.kind === "array" && to.kind === "array")
      this.layoutPairs(from.elem, to.elem, out, seen);
  }

  /** Calls `visit` for every call of a conversion helper in `body`, with
   * the kind of the node the call is an operand of. */
  private walk(
    body: readonly IrStmt[],
    visit: (call: IrExpr & { kind: "call" }, slot: string) => void,
    checked?: (check: IrExpr & { kind: "dynCheck" }, slot: string) => void,
  ): void {
    let slot = "";
    const expr = (e: IrExpr): boolean => {
      if (e.kind === "call" && this.helpers.has(e.callee)) visit(e, slot);
      else if (e.kind === "closure" && this.helpers.has(e.fnName)) this.valued(e);
      else if (e.kind === "dynCheck" && checked !== undefined) checked(e, slot);
      const outer = slot;
      slot = slotOf(e);
      const all = everyExprChild(e, expr, stmt);
      slot = outer;
      return all;
    };
    const stmt = (s: IrStmt): boolean => {
      const outer = slot;
      slot = s.kind;
      const all = everyStmtChild(s, expr, stmt);
      slot = outer;
      return all;
    };
    for (const s of body) stmt(s);
  }

  /** The copies a call of the helper `name` performs: its own, when it is
   * a copy helper, and those of the helpers its body passes (parts of) its
   * argument to. A helper that reaches itself adds nothing new. */
  private effectsOf(name: string): CopyEffect[] {
    const known = this.effects.get(name);
    if (known !== undefined) return known;
    const effects: CopyEffect[] = [];
    this.effects.set(name, effects);
    const fn = this.helpers.get(name);
    const param = fn?.params[0];
    if (fn === undefined || param === undefined) return effects;
    const keys = new Set<string>();
    const add = (effect: CopyEffect): void => {
      const key = `${effect.kind}\0${effect.depth}\0${effect.routed ? 1 : 0}\0${typeKey(effect.from)}\0${typeKey(effect.to)}`;
      if (keys.has(key)) return;
      keys.add(key);
      effects.push(effect);
    };
    const kind = copyKindOf(name);
    if (kind !== null)
      add({ kind, from: param.type, to: fn.returnType, depth: "value", routed: false });
    else if (name.startsWith(PREDICATE_PREFIX) && buildsRecord(fn))
      add({ kind: "width", from: param.type, to: fn.returnType, depth: "value", routed: false });
    // A union conversion one of whose arms takes the record's own route:
    // without that route the conversion has no plan, so every copy it
    // makes exists through it, the arms with one destination arm too.
    const routed = name.startsWith(RETAG_PREFIX) && this.takesOwnRoute(fn);
    this.walk(fn.body, (call) => {
      const arg = call.args[0];
      if (arg === undefined) return;
      const reach = this.reach(arg, param.localId);
      if (reach === null) return;
      for (const inner of this.effectsOf(call.callee)) {
        const copy = routed && !inner.routed ? { ...inner, routed: true } : inner;
        add(reach === "value" ? copy : { ...copy, depth: "member" });
      }
    });
    return effects;
  }

  /** Whether the union conversion `fn` hands one of its arms to the
   * record's own route into the destination union. */
  private takesOwnRoute(fn: IrFunction): boolean {
    const routes: string[] = [];
    this.walk(fn.body, (call) => {
      if (call.callee.startsWith(RECORD_ROUTE_PREFIX)) routes.push(call.callee);
    });
    return routes.length > 0;
  }

  /** How a helper's expression relates to its parameter `param`: `value`
   * when it is the object the parameter holds, `member` when it may be an
   * object reached through it, null when the helper built it. */
  private reach(e: IrExpr, param: string): "value" | "member" | null {
    switch (e.kind) {
      case "varRef":
        return e.localId === param ? "value" : "member";
      case "unionNarrow":
        return this.reach(e.value, param);
      case "seqExpr":
        return this.reach(e.result, param);
      case "call":
        if (e.callee.startsWith(EXTRACTION_PREFIX) && !hasPrefix(e.callee, ROUTING_PREFIXES)) {
          const arg = e.args[0];
          return arg === undefined ? "member" : this.reach(arg, param);
        }
        return this.fresh(e) ? null : "member";
      default:
        return this.fresh(e) ? null : "member";
    }
  }

  /** Whether nothing but this expression's consumer can reach the object
   * it answers. */
  private fresh(e: IrExpr): boolean {
    switch (e.kind) {
      case "recordLit":
      case "arrayLit":
      case "arrayNewLen":
      case "recordClone":
        return true;
      case "ternary":
        return this.fresh(e.then) && this.fresh(e.else_);
      case "seqExpr":
        return this.fresh(e.result);
      // A union box is a value: what a program can reach is the arm inside,
      // and that is the wrapped value, whichever union the box is viewed as.
      case "unionWrap":
      case "unionRetype":
      case "unionNarrow":
        return this.fresh(e.value);
      case "call": {
        // A copy is a new object, but it stands for the value it copied: a
        // conversion of a copy of an aliasable value (`w` to N to M in one
        // expression, or through a function that returns its converted
        // parameter) is still a second object where Node has `w`, and a
        // write to its layout is as lost as one to the first copy's. A
        // helper that routes its argument to copies, or extracts an arm of
        // it, answers that value or a copy of it.
        if (
          copyKindOf(e.callee) !== null ||
          hasPrefix(e.callee, ROUTING_PREFIXES) ||
          e.callee.startsWith(EXTRACTION_PREFIX)
        ) {
          const arg = e.args[0];
          return arg === undefined || this.fresh(arg);
        }
        return this.returnsFresh(e.callee);
      }
      default:
        return isValueType(e.type);
    }
  }

  /** Whether nothing else can reach the object or anything inside it. */
  private deepFresh(e: IrExpr): boolean {
    switch (e.kind) {
      case "recordLit":
        for (const field of e.fields) if (!this.deepFresh(field.value)) return false;
        return true;
      case "arrayLit":
        // A spread element shares its source's elements.
        if (e.spreads !== undefined && e.spreads.length > 0)
          return isValueType(elementType(e.type));
        for (const elem of e.elems) if (!this.deepFresh(elem)) return false;
        return true;
      case "arrayNewLen":
        return true;
      case "ternary":
        return this.deepFresh(e.then) && this.deepFresh(e.else_);
      case "seqExpr":
        return this.deepFresh(e.result);
      default:
        return isValueType(e.type);
    }
  }

  /** Whether every value the function `name` returns is fresh: each
   * `return` answers a literal, a copy of a fresh value, or a call of such
   * a function. */
  private returnsFresh(name: string): boolean {
    const known = this.freshReturns.get(name);
    if (known !== undefined) return known;
    // A function that reaches itself is not assumed fresh.
    this.freshReturns.set(name, false);
    const fn = this.byName.get(name);
    if (fn === undefined || fn.async === true || fn.generator !== undefined) return false;
    let returns = 0;
    let fresh = true;
    const expr = (e: IrExpr): boolean => everyExprChild(e, expr, stmt);
    const stmt = (s: IrStmt): boolean => {
      if (s.kind === "return" && s.value !== null) {
        returns++;
        if (!this.fresh(s.value)) fresh = false;
      }
      return fresh && everyStmtChild(s, expr, stmt);
    };
    for (const s of fn.body) if (!stmt(s)) break;
    const result = fresh && returns > 0;
    this.freshReturns.set(name, result);
    return result;
  }
}

/** Array methods that leave their receiver as it was. Every other method
 * counts as a write. */
const ARRAY_READS = new Set<string>([
  "length",
  "getNumber",
  "indexEq",
  "indexOf",
  "includes",
  "nextPresent",
  "join",
  "slice",
  "concatSpread",
  "toSortedPrimitive",
  "toReversed",
  "toSpliced",
  "withUndefined",
  "with",
]);

/** Array methods that compare elements by identity. */
const ARRAY_SEARCHES = new Set<string>(["indexOf", "includes"]);

/** Runtime calls that take typed operands and neither write them nor
 * compare them: the record-link and kept-source bookkeeping of the copy
 * helpers and the reflective walkers. Any other runtime call that receives
 * a value of a copied layout counts as an observation. */
const READ_ONLY_RUNTIME_CALLS: readonly string[] = [
  "record.link",
  "record.source",
  "insp.",
  "array.hasProperties",
];

function readOnlyRuntimeCall(fn: string): boolean {
  for (const prefix of READ_ONLY_RUNTIME_CALLS) if (fn.startsWith(prefix)) return true;
  return false;
}

/** The runtime calls a constructor makes for the runtime-provided class its
 * class is rooted in (superCall in lower-classes.ts). The runtime
 * initializes the members that class holds on the object being built and
 * runs none of the program's code with it, so the call does not let the
 * object out. */
const RUNTIME_BASE_CONSTRUCTORS: ReadonlySet<IrLibFn> = new Set<IrLibFn>([
  "error.ctor",
  "error.ctorOptions",
  "emitter.ctor",
  "readable.init",
  "writable.init",
  "duplex.init",
  "transform.init",
  "passthrough.init",
]);

/** Constant no-op expression visitor for statement-only scans (avoids per-stmt closures). */
const ALWAYS_TRUE_EXPR = (_e: IrExpr): boolean => true;

const OBS_BUILDER_INIT_EXPRS: readonly IrExpr["kind"][] = [
  "arrayLit",
  "recordLit",
  "arrayNewLen",
];
const OBS_BUILDER_WRITE_STMTS: readonly IrStmt["kind"][] = [
  "recordSet",
  "recordKeySet",
  "recordKeyDelete",
  "arraySet",
  "arraySetLength",
  "arraySetUndefined",
  "arrayDelete",
];
const OBS_SCAN_EXPRS: readonly IrExpr["kind"][] = [
  "bin",
  "unionEq",
  "unionFuncEq",
  "dynScalarEq",
  "arrIntrinsic",
  "mapNew",
  "mapIntrinsic",
  "setNew",
  "setIntrinsic",
  "fieldIncDec",
  "instanceOf",
  "instanceOfValue",
  "dynFrom",
  "dynCheck",
  "ffiCall",
  "intrinsic",
  "libCall",
];
const OBS_SCAN_STMTS: readonly IrStmt["kind"][] = [
  "recordSet",
  "recordKeySet",
  "recordKeyDelete",
  "fieldSet",
  "arraySet",
  "arraySetLength",
  "arraySetUndefined",
  "arrayDelete",
  "switch",
  "throw",
];

/** What the whole program does to values of each layout. */
class Observations {
  /** `record:<shape>\0<field>` and `object:<root class>\0<field>` (field
   * `*` for a write that can name any field) to the first write. */
  private readonly fieldWrites = new Map<string, CopyObservation>();
  /** Array element type key to the first write of such an array. */
  private readonly arrayWrites = new Map<string, CopyObservation>();
  /** Type key to the first identity comparison of values of the type. */
  private readonly identity = new Map<string, CopyObservation>();
  /** Type key to the first place a value of the type (or one holding it)
   * leaves typed code. */
  private readonly untyped = new Map<string, CopyObservation>();
  /** Class name to the first `instanceof` test against it. */
  private readonly instanceTests = new Map<string, CopyObservation>();
  private readonly stores: DynamicFieldStores;
  /** Whether untyped code in the program can compare values by identity. */
  private untypedIdentity = false;
  /** Type keys opaque() has marked. */
  private readonly opaqueSeen = new Set<string>();
  /** Constructors by function name, and whether each lets `this` out. */
  private readonly constructors = new Map<string, IrFunction>();
  private readonly leaky = new Map<string, boolean>();
  /** Reusable scratch state for builders() & scan() to avoid per-function/per-stmt closures. */
  private readonly builderCandidates = new Set<string>();
  private readonly builderUses = new Map<string, number>();
  private readonly builderAllowed = new Map<string, number>();
  private readonly builderOut = new Set<string>();
  private scanHasBuilders = false;
  private scanBuilding: string | null = null;
  private readonly builderDeclareStmt = (s: IrStmt): boolean => {
    if (s.kind === "varDecl" && s.init !== null) {
      const init = s.init;
      if (init.kind === "arrayLit" || init.kind === "recordLit" || init.kind === "arrayNewLen")
        this.builderCandidates.add(s.localId);
    }
    return everyStmtChild(s, ALWAYS_TRUE_EXPR, this.builderDeclareStmt);
  };
  private readonly builderExpr = (e: IrExpr): boolean => {
    const candidates = this.builderCandidates;
    switch (e.kind) {
      case "varRef":
        if (candidates.has(e.localId))
          this.builderUses.set(e.localId, (this.builderUses.get(e.localId) ?? 0) + 1);
        break;
      case "assignExpr":
      case "incDec":
        candidates.delete(e.localId);
        break;
      case "closure":
      case "classRef":
        for (const id of e.captures ?? []) candidates.delete(id);
        break;
      case "arrIntrinsic":
        // A method that answers an array may answer its receiver.
        if (e.type.kind !== "array") this.allowBuilder(e.receiver);
        break;
      case "arrayGet":
      case "arrayHas":
      case "arrayState":
        this.allowBuilder(e.arr);
        break;
      case "recordGet":
      case "recordKeyGet":
      case "recordHas":
        this.allowBuilder(e.obj);
        break;
    }
    return everyExprChild(e, this.builderExpr, this.builderStmt);
  };
  private readonly builderStmt = (s: IrStmt): boolean => {
    switch (s.kind) {
      case "assign":
        this.builderCandidates.delete(s.localId);
        break;
      case "arraySet":
      case "arraySetLength":
      case "arraySetUndefined":
      case "arrayDelete":
        this.allowBuilder(s.arr);
        break;
      case "recordSet":
      case "recordKeySet":
      case "recordKeyDelete":
        this.allowBuilder(s.obj);
        break;
      case "return":
        if (s.value !== null) this.allowBuilder(s.value);
        break;
    }
    return everyStmtChild(s, this.builderExpr, this.builderStmt);
  };
  private readonly scanExpr = (e: IrExpr): boolean => {
    switch (e.kind) {
      case "bin":
        if (e.op === "===" || e.op === "!==") {
          this.compare(e.left.type, e.loc);
          this.compare(e.right.type, e.loc);
        }
        break;
      case "unionEq":
        this.compare(e.left.type, e.loc);
        this.compare(e.right.type, e.loc);
        break;
      case "unionFuncEq":
        this.compare(e.union.type, e.loc);
        break;
      case "dynScalarEq":
        this.untypedIdentity = true;
        break;
      case "arrIntrinsic":
        if (!ARRAY_READS.has(e.method) && !this.isBuilt(e.receiver))
          this.arrayWrite(e.receiver, e.loc);
        if (ARRAY_SEARCHES.has(e.method) && e.receiver.type.kind === "array")
          this.compare(e.receiver.type.elem, e.loc);
        break;
      case "mapNew":
      case "mapIntrinsic": {
        const type = e.kind === "mapNew" ? e.type : e.receiver.type;
        if (type.kind === "map") this.compare(type.key, e.loc);
        break;
      }
      case "setNew":
      case "setIntrinsic": {
        const type = e.kind === "setNew" ? e.type : e.receiver.type;
        if (type.kind === "set") this.compare(type.elem, e.loc);
        break;
      }
      case "fieldIncDec": {
        const key = `object:${this.rootClass(e.className)}\0${e.field}`;
        if (!this.fieldWrites.has(key)) {
          this.fieldWrites.set(key, {
            how: "write",
            what: `field '${e.field}' of a '${e.className}'`,
            loc: e.loc,
          });
        }
        break;
      }
      case "instanceOf":
        if (!this.instanceTests.has(e.className)) {
          this.instanceTests.set(e.className, {
            how: "identity",
            what: `'instanceof ${e.className}'`,
            loc: e.loc,
          });
        }
        break;
      case "instanceOfValue":
        // The class is a run-time value: it can be any class.
        if (!this.instanceTests.has("*")) {
          this.instanceTests.set("*", {
            how: "identity",
            what: "'instanceof' against a class value",
            loc: e.loc,
          });
        }
        break;
      case "dynFrom":
        this.escape(e.value.type, e.loc, "reaches untyped code");
        break;
      case "dynCheck":
        this.escape(e.type, e.loc, "comes from untyped code");
        break;
      case "ffiCall":
        for (const arg of e.args) this.opaque(arg.type, e.loc, "a foreign function");
        break;
      case "intrinsic":
        for (const arg of e.args) this.opaque(arg.type, e.loc, e.name);
        break;
      case "libCall":
        if (!readOnlyRuntimeCall(e.fn))
          for (const arg of e.args) this.opaque(arg.type, e.loc, e.fn);
        break;
    }
    return everyExprChild(e, this.scanExpr, this.scanStmt);
  };
  private readonly scanStmt = (s: IrStmt): boolean => {
    switch (s.kind) {
      case "recordSet":
        if (this.isBuilt(s.obj)) break;
        {
          const key = `record:${s.shapeId}\0${s.field}`;
          if (!this.fieldWrites.has(key)) {
            this.fieldWrites.set(key, {
              how: "write",
              what: `field '${s.field}' of a '${this.fmt({ kind: "record", shapeId: s.shapeId })}'`,
              loc: s.loc,
            });
          }
        }
        break;
      case "recordKeySet":
      case "recordKeyDelete":
        if (this.isBuilt(s.obj)) break;
        {
          const key = `record:${s.shapeId}\0*`;
          if (!this.fieldWrites.has(key)) {
            this.fieldWrites.set(key, {
              how: "write",
              what: `a key of a '${this.fmt({ kind: "record", shapeId: s.shapeId })}'`,
              loc: s.loc,
            });
          }
        }
        break;
      case "fieldSet":
        if (
          this.scanBuilding === null ||
          s.obj.kind !== "varRef" ||
          s.obj.localId !== this.scanBuilding
        ) {
          const key = `object:${this.rootClass(s.className)}\0${s.field}`;
          if (!this.fieldWrites.has(key)) {
            this.fieldWrites.set(key, {
              how: "write",
              what: `field '${s.field}' of a '${s.className}'`,
              loc: s.loc,
            });
          }
        }
        break;
      case "arraySet":
      case "arraySetLength":
      case "arraySetUndefined":
      case "arrayDelete":
        if (!this.isBuilt(s.arr)) this.arrayWrite(s.arr, s.loc);
        break;
      case "switch":
        this.compare(s.disc.type, s.loc);
        break;
      case "throw":
        this.escape(s.value.type, s.loc, "is thrown");
        break;
    }
    return everyStmtChild(s, this.scanExpr, this.scanStmt);
  };

  constructor(
    private readonly lowerer: Lowerer,
    functions: IrFunction[],
    private readonly census?: FunctionCensus,
    private readonly needWhat = true,
  ) {
    // dynamicFieldStores reads a module's functions, and its records and
    // unions through the two tables. One IrNodeIndex lets it scan CSR kind
    // buckets instead of re-walking every body 4 times.
    const lowered: IrModule = { irVersion: 17, sourceFile: "", functions, entry: "" };
    const nodeIndex = new IrNodeIndex(lowered);
    this.stores = dynamicFieldStores(
      lowered,
      new Map(lowerer.shapes.shapes.map((shape) => [shape.id, shape])),
      new Map(lowerer.unions.unions.map((union) => [union.id, union])),
      nodeIndex,
    );
    for (const fn of functions)
      if (fn.name.endsWith(".constructor")) this.constructors.set(fn.name, fn);
    for (const fn of functions) {
      // A copy helper writes only the object it builds.
      if (isConversionHelper(fn.name) || fn.name.startsWith("%rec.compose.")) continue;
      if (
        census !== undefined &&
        !census.hasAnyExpr(fn, OBS_SCAN_EXPRS) &&
        !census.hasAnyStmt(fn, OBS_SCAN_STMTS)
      )
        continue;
      this.scan(fn);
    }
    if (this.stores.all) this.untypedIdentity = true;
  }

  of(fact: Omit<WidthCopyFact, "observed">): CopyObservation | null {
    // A union on either side stands for its arms (a predicate's conversion
    // takes a union of records and may answer one).
    const targets = this.arms(fact.to);
    const sources = this.arms(fact.from);
    for (const to of targets) {
      const copy =
        this.written(to, null) ??
        this.compared(to) ??
        (fact.kind === "clsWidth" && to.kind === "object"
          ? this.instanceTested(to.className)
          : null);
      if (copy !== null) return { ...copy, side: "copy" };
    }
    for (const from of sources)
      for (const to of targets) {
        const source = this.written(from, to);
        if (source !== null) return { ...source, side: "source" };
      }
    return null;
  }

  /** `type`, or the arms of a union (and of the unions among them). */
  private arms(type: IrType): IrType[] {
    if (type.kind !== "union") return [type];
    const out: IrType[] = [];
    const seen = new Set<string>();
    const stack: IrType[] = [type];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (next.kind !== "union") {
        if (!isValueType(next)) out.push(next);
        continue;
      }
      if (seen.has(next.unionId)) continue;
      seen.add(next.unionId);
      for (const arm of this.lowerer.unions.get(next.unionId)?.arms ?? []) stack.push(arm);
    }
    return out;
  }

  /** The first write to a value of layout `type`: to one of the fields it
   * shares with `other` (any field when `other` is null), to one of its
   * elements, or through untyped code that holds it. */
  private written(type: IrType, other: IrType | null): CopyObservation | null {
    if (type.kind === "array") {
      const direct = this.arrayWrites.get(typeKey(type.elem));
      if (direct !== undefined) return direct;
      return this.untypedWrite(type, null);
    }
    const unit = this.unitOf(type);
    if (unit === null) return null;
    const handle = HANDLE_KINDS.has(type.kind);
    const dataFields =
      handle && other !== null && other.kind === "record"
        ? this.snapshotDataFieldNames(other)
        : null;
    if (handle && dataFields !== null && dataFields.length === 0) return null;
    const any = this.fieldWrites.get(`${unit}\0*`);
    if (any !== undefined) return any;
    if (handle) return this.untypedWrite(type, dataFields);
    // Only a record or class on the other side narrows the fields that
    // matter: a tuple copied into an array shares every position.
    const shared =
      other !== null && (other.kind === "record" || other.kind === "object")
        ? this.fieldNames(other)
        : null;
    const names = this.fieldNames(type);
    for (const name of names) {
      if (shared !== null && !shared.includes(name)) continue;
      const write = this.fieldWrites.get(`${unit}\0${name}`);
      if (write !== undefined) return write;
    }
    return this.untypedWrite(type, shared ?? names);
  }

  private untypedWrite(type: IrType, names: readonly string[] | null): CopyObservation | null {
    const escape = this.untyped.get(typeKey(type));
    if (escape === undefined) return null;
    if (this.stores.all) return escape;
    if (names === null) return this.stores.names.size > 0 ? escape : null;
    for (const name of names) if (this.stores.names.has(name)) return escape;
    return null;
  }

  private compared(type: IrType): CopyObservation | null {
    const direct = this.identity.get(typeKey(type));
    if (direct !== undefined) return direct;
    const escape = this.untyped.get(typeKey(type));
    return escape !== undefined && this.untypedIdentity ? escape : null;
  }

  private instanceTested(className: string): CopyObservation | null {
    for (let info = this.lowerer.classes.get(className) ?? null; info; info = info.base) {
      const test = this.instanceTests.get(info.def.name);
      if (test !== undefined) return test;
    }
    return this.instanceTests.get("*") ?? null;
  }

  private unitOf(type: IrType): string | null {
    if (type.kind === "record") return `record:${type.shapeId}`;
    if (type.kind === "object") return `object:${this.rootClass(type.className)}`;
    if (HANDLE_KINDS.has(type.kind)) return `handle:${type.kind}`;
    return null;
  }

  /** Record fields whose value or presence `%builtin.members` snapshots at
   * projection time (everything except required live `dynInvoke` methods). */
  private snapshotDataFieldNames(type: IrType & { kind: "record" }): string[] {
    const names: string[] = [];
    for (const field of this.lowerer.shapes.get(type.shapeId)?.fields ?? []) {
      if (field.type.kind === "func") continue;
      names.push(field.name);
    }
    return names;
  }

  private rootClass(className: string): string {
    let info = this.lowerer.classes.get(className) ?? null;
    if (info === null) return className;
    while (info.base !== null) info = info.base;
    return info.def.name;
  }

  private fieldNames(type: IrType): string[] {
    if (type.kind === "record")
      return (this.lowerer.shapes.get(type.shapeId)?.fields ?? []).map((f) => f.name);
    if (type.kind === "object") {
      const names: string[] = [];
      for (let info = this.lowerer.classes.get(type.className) ?? null; info; info = info.base)
        for (const name of info.fields.keys()) if (!names.includes(name)) names.push(name);
      return names;
    }
    return [];
  }

  /** Records the first observation under `key`. The description is built
   * only then: a program writes the same fields many times. */
  private note(
    table: Map<string, CopyObservation>,
    key: string,
    how: CopyObservation["how"],
    what: () => string,
    loc: SrcLoc,
  ): void {
    if (!table.has(key)) table.set(key, { how, what: what(), loc });
  }

  private fmt(type: IrType): string {
    return this.needWhat ? typeText(this.lowerer, type) : "";
  }

  /** Records that values of `type`, and of every type reachable inside
   * it, leave typed code at `loc`. */
  private escape(root: IrType, loc: SrcLoc, how: string): void {
    const stack: IrType[] = [root];
    while (stack.length > 0) {
      const type = stack.pop()!;
      if (isValueType(type) || type.kind === "dyn") continue;
      const key = typeKey(type);
      if (this.untyped.has(key)) continue;
      this.untyped.set(key, { how: "untyped", what: `a '${this.fmt(type)}' ${how}`, loc });
      if (type.kind === "record") {
        const shape = this.lowerer.shapes.get(type.shapeId);
        for (const field of shape?.fields ?? []) stack.push(field.type);
        if (shape?.indexValue !== undefined) stack.push(shape.indexValue);
      } else if (type.kind === "union") {
        for (const arm of this.lowerer.unions.get(type.unionId)?.arms ?? []) stack.push(arm);
      } else if (type.kind === "object") {
        for (let info = this.lowerer.classes.get(type.className) ?? null; info; info = info.base)
          for (const field of info.fields.values()) stack.push(field);
      } else {
        everyTypeChild(type, (child) => {
          stack.push(child);
          return true;
        });
      }
    }
  }

  /** Records an identity comparison of values of `type` (of its arms, for
   * a union). */
  private compare(type: IrType, loc: SrcLoc): void {
    if (isValueType(type)) return;
    if (type.kind === "dyn") {
      this.untypedIdentity = true;
      return;
    }
    if (type.kind === "union") {
      for (const arm of this.lowerer.unions.get(type.unionId)?.arms ?? []) this.compare(arm, loc);
      return;
    }
    const key = typeKey(type);
    if (!this.identity.has(key)) {
      this.identity.set(key, { how: "identity", what: `'${this.fmt(type)}' values`, loc });
    }
  }

  private arrayWrite(arr: IrExpr, loc: SrcLoc): void {
    const type = arr.type;
    if (type.kind !== "array") return;
    const key = typeKey(type.elem);
    if (!this.arrayWrites.has(key)) {
      this.arrayWrites.set(key, { how: "write", what: `a '${this.fmt(type)}'`, loc });
    }
  }

  private allowBuilder(e: IrExpr): void {
    if (e.kind === "varRef" && this.builderCandidates.has(e.localId))
      this.builderAllowed.set(e.localId, (this.builderAllowed.get(e.localId) ?? 0) + 1);
  }

  private isBuilt(e: IrExpr): boolean {
    return this.scanHasBuilders && e.kind === "varRef" && this.builderOut.has(e.localId);
  }

  /** The locals of `fn` that hold an object the function built and that
   * nothing else can reach before the function returns it: declared with a
   * literal, never reassigned or captured, and used only as the receiver
   * of element and field reads and writes and as a `return` value. A
   * write to such a local is part of building the object: it can be
   * neither a copy nor copied before it leaves. */
  private fillBuilders(fn: IrFunction): boolean {
    this.builderCandidates.clear();
    this.builderOut.clear();
    for (const s of fn.body) this.builderDeclareStmt(s);
    if (this.builderCandidates.size === 0) return false;
    this.builderUses.clear();
    this.builderAllowed.clear();
    for (const s of fn.body) this.builderStmt(s);
    for (const id of this.builderCandidates) {
      if ((this.builderUses.get(id) ?? 0) === (this.builderAllowed.get(id) ?? 0))
        this.builderOut.add(id);
    }
    return this.builderOut.size > 0;
  }

  private scan(fn: IrFunction): void {
    const needsBuilders =
      this.census === undefined ||
      (this.census.hasAnyExpr(fn, OBS_BUILDER_INIT_EXPRS) &&
        (this.census.hasAnyStmt(fn, OBS_BUILDER_WRITE_STMTS) ||
          this.census.hasExpr(fn, "arrIntrinsic")));
    this.scanHasBuilders = needsBuilders && this.fillBuilders(fn);
    // A constructor's stores into the object it is building happen before
    // anything can have copied that object, unless the constructor lets
    // `this` out.
    const self = fn.name.endsWith(".constructor") ? fn.params[0]?.localId : undefined;
    this.scanBuilding = self !== undefined && !this.leaks(fn.name) ? self : null;
    for (const s of fn.body) this.scanStmt(s);
  }

  /** A typed operand of a runtime call the scan does not know: the call
   * may write or compare the records, arrays and instances it is handed,
   * and anything it can reach through them. */
  private opaque(root: IrType, loc: SrcLoc, fn: string): void {
    const stack: IrType[] = [root];
    while (stack.length > 0) {
      const type = stack.pop()!;
      if (isValueType(type) || type.kind === "dyn") continue;
      if (type.kind === "union") {
        for (const arm of this.lowerer.unions.get(type.unionId)?.arms ?? []) stack.push(arm);
        continue;
      }
      if (
        type.kind !== "record" &&
        type.kind !== "array" &&
        type.kind !== "object" &&
        !HANDLE_KINDS.has(type.kind)
      )
        continue;
      const key = typeKey(type);
      if (this.opaqueSeen.has(key)) continue;
      this.opaqueSeen.add(key);
      const observation: CopyObservation = {
        how: "untyped",
        what: `a '${this.fmt(type)}' reaches the runtime (${fn})`,
        loc,
      };
      if (!this.identity.has(key)) this.identity.set(key, observation);
      if (type.kind === "array") {
        const elem = typeKey(type.elem);
        if (!this.arrayWrites.has(elem)) this.arrayWrites.set(elem, observation);
        stack.push(type.elem);
      } else {
        const unit = this.unitOf(type);
        const held = type.kind === "object" ? this.runtimeHeld(type.className) : null;
        if (unit !== null && held !== null) {
          for (const name of held)
            if (!this.fieldWrites.has(`${unit}\0${name}`))
              this.fieldWrites.set(`${unit}\0${name}`, observation);
        } else if (unit !== null && !this.fieldWrites.has(`${unit}\0*`))
          this.fieldWrites.set(`${unit}\0*`, observation);
        if (type.kind === "record") {
          const shape = this.lowerer.shapes.get(type.shapeId);
          for (const field of shape?.fields ?? []) stack.push(field.type);
          if (shape?.indexValue !== undefined) stack.push(shape.indexValue);
        }
      }
    }
  }

  /** The fields the runtime can write on an instance of `className` it is
   * handed, when the class is rooted in a runtime-provided class (an
   * emitter, an error, a stream; objToRecordPlan's rule): the members that
   * runtime class holds. The runtime knows no other layout of the instance,
   * so the fields the program's classes declare are written by the program's
   * own code, which this scan reads, and no conversion copies a member the
   * runtime class holds. Null for any other class. */
  private runtimeHeld(className: string): string[] | null {
    let rooted = false;
    const names: string[] = [];
    for (let info = this.lowerer.classes.get(className) ?? null; info; info = info.base) {
      if (
        !info.builtinError &&
        !info.builtinEmitter &&
        info.builtinStream === undefined &&
        !info.def.runtime
      )
        continue;
      rooted = true;
      for (const name of info.fields.keys()) if (!names.includes(name)) names.push(name);
    }
    return rooted ? names : null;
  }

  /** Whether the constructor named `name` uses its `this` as anything but
   * the receiver of its own field stores and reads and of a base
   * constructor's call, or calls a base constructor that does. A name
   * that is no known constructor counts as letting it out. */
  private leaks(name: string): boolean {
    const known = this.leaky.get(name);
    if (known !== undefined) return known;
    // A constructor that reaches itself is not assumed private.
    this.leaky.set(name, true);
    const fn = this.constructors.get(name);
    const self = fn?.params[0]?.localId;
    if (fn === undefined || self === undefined) return true;
    let leaked = false;
    const isSelf = (e: IrExpr): boolean => e.kind === "varRef" && e.localId === self;
    // A base constructor takes the object at the base's type.
    const isReceiver = (e: IrExpr): boolean =>
      isSelf(e) || (e.kind === "upcast" && isSelf(e.value));
    const expr = (e: IrExpr): boolean => {
      if (leaked) return false;
      if (isSelf(e)) {
        leaked = true;
        return false;
      }
      if ((e.kind === "closure" || e.kind === "classRef") && (e.captures ?? []).includes(self)) {
        leaked = true;
        return false;
      }
      if (e.kind === "fieldGet" && isSelf(e.obj)) return true;
      if (
        e.kind === "call" &&
        e.callee.endsWith(".constructor") &&
        e.args.length > 0 &&
        isReceiver(e.args[0]!)
      ) {
        if (this.leaks(e.callee)) {
          leaked = true;
          return false;
        }
        for (let i = 1; i < e.args.length; i++) if (!expr(e.args[i]!)) return false;
        return true;
      }
      if (
        e.kind === "libCall" &&
        RUNTIME_BASE_CONSTRUCTORS.has(e.fn) &&
        e.args.length > 0 &&
        isReceiver(e.args[0]!)
      ) {
        for (let i = 1; i < e.args.length; i++) if (!expr(e.args[i]!)) return false;
        return true;
      }
      return everyExprChild(e, expr, stmt);
    };
    const stmt = (s: IrStmt): boolean => {
      if (leaked) return false;
      if (s.kind === "fieldSet" && isSelf(s.obj)) return expr(s.value);
      return everyStmtChild(s, expr, stmt);
    };
    for (const s of fn.body) if (!stmt(s)) break;
    this.leaky.set(name, leaked);
    return leaked;
  }
}

/** Refuses the two conversions whose copy is named instead of reported,
 * when the value converted is one something else can still reach and the
 * program can tell the copy from it. Runs while the module can still fail;
 * programs without such a conversion skip it.
 *
 * - A record converted to a class instance: an instance is not the record
 *   it was built from, so a write through either is lost. Nothing keeps
 *   such a value one object, and no program measured needs it.
 * - A union's arm that fits several arms of the destination union and
 *   enters the one its own discriminant names. That conversion compiles
 *   where the program cannot tell the copy from the object: a fresh value,
 *   or layouts nothing writes, compares or hands to code the scan cannot
 *   follow. Elsewhere it has no layout mapping that keeps the object, and
 *   it is refused as a union conversion without a mapping is. The object
 *   copied may be the arm or one inside a record or array converted with
 *   it. An arm with one destination arm is copied and reported (SC6001):
 *   the observation is a fact about a layout, not about one value, and
 *   programs that convert that way and write another value of the layout
 *   behave as they do under Node. */
export function refuseObservedCopies(
  lowerer: Lowerer,
  functions: IrFunction[],
  census?: FunctionCensus,
): void {
  const refusedArms = new Set<string>();
  for (const fact of collectCopies(lowerer, functions, false, true, census)) {
    const observed = fact.observed;
    if (observed === null) continue;
    if (fact.kind !== "clsWidth") {
      // One refusal per conversion, whichever of its arms is observed first.
      const site = `${fact.loc.file}\0${fact.loc.start}`;
      if (refusedArms.has(site)) continue;
      refusedArms.add(site);
      lowerer.pushDiag(
        unionArmCopyDiag(
          typeText(lowerer, fact.from),
          typeText(lowerer, fact.to),
          { how: observed.how, what: observed.what, where: whereOf(lowerer, observed.loc) },
          fact.loc,
        ),
      );
      continue;
    }
    lowerer.pushDiag(
      unsupportedDiag(
        "SC1090",
        fact.loc,
        `converting a '${typeText(lowerer, fact.from)}' to the class '${typeText(lowerer, fact.to)}' in a program that ${
          observed.how === "write"
            ? `writes ${observed.what}`
            : observed.how === "identity"
              ? `tests ${observed.what}`
              : `lets ${observed.what}`
        } (${whereOf(lowerer, observed.loc)})`,
        `the conversion would construct a new instance where Node has the one plain object: construct the instance where the value is made ('new ${lowerer.fmt(fact.to)}(...)'), or declare the slot with the record's own type`,
      ),
    );
  }
}

/** A type as a message names it: its structural text, cut where a large
 * record or union would otherwise fill the line. A program can carry
 * thousands of these warnings, and each names up to three types. */
function typeText(lowerer: Lowerer, type: IrType): string {
  const text = lowerer.fmt(type);
  return text.length <= TYPE_TEXT ? text : `${text.slice(0, TYPE_TEXT - 4)} ...`;
}

const TYPE_TEXT = 120;

/** The SC6001 warnings of a program's width copies: one per copy the
 * program can tell from its object. */
export function widthCopyDivergences(
  lowerer: Lowerer,
  facts: readonly WidthCopyFact[],
): ScrDiagnostic[] {
  const out: ScrDiagnostic[] = [];
  for (const fact of facts) {
    const observed = fact.observed;
    if (observed === null || fact.kind === "checked") continue;
    out.push(
      widthCopyDivergenceDiag(
        {
          from: typeText(lowerer, fact.from),
          to: typeText(lowerer, fact.to),
          member: fact.depth === "member",
        },
        { how: observed.how, what: observed.what, where: whereOf(lowerer, observed.loc) },
        fact.loc,
      ),
    );
  }
  return out;
}

/** `<file name>:<line>` of a place in the program. Sites that convert the
 * same pair share one observation and so one message, which lets the
 * coverage report count them as one group. */
function whereOf(lowerer: Lowerer, loc: SrcLoc): string {
  const slash = Math.max(loc.file.lastIndexOf("/"), loc.file.lastIndexOf("\\"));
  const name = loc.file.slice(slash + 1);
  const source = lowerer.program.getSourceFile(loc.file);
  if (source === undefined) return name;
  return `${name}:${ts.getLineAndCharacterOfPosition(source, loc.start).line + 1}`;
}

/** One line per fact, for `SCRIPTC_TRACE_WIDTH_COPIES=1` (the census the
 * copy baseline is measured with). */
export function traceWidthCopies(lowerer: Lowerer, facts: readonly WidthCopyFact[]): string[] {
  return facts.map((fact) => {
    const observed = !fact.aliasable
      ? "fresh"
      : fact.observed === null
        ? "unobserved"
        : `${fact.observed.how}:${fact.observed.side ?? ""}:${fact.observed.what}@${fact.observed.loc.file}:${fact.observed.loc.start}`;
    return `width-copy\t${fact.routed ? `${fact.kind}:routed` : fact.kind}\t${fact.depth}\t${observed}\t${lowerer.fmt(fact.from)}\t${lowerer.fmt(fact.to)}\t${fact.loc.file}:${fact.loc.start}\t${fact.slot}`;
  });
}
