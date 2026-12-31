import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  STRING,
  isRefCounted,
  isUnitType,
  type IrExpr,
  type IrFunction,
  type IrLocal,
  type IrStmt,
  type SrcLoc,
} from "../../ir/ir.js";
import { IrReader, IrWriter, functionDigestCached } from "../../ir/codec.js";
import {
  eachNodeOfKinds,
  type IrKindScan,
  type IrNodeIndex,
  type IrNodeKind,
} from "../../ir/node-index.js";
import { everyExprChild, everyStmtChild } from "../../ir/traverse.js";

const VAR_REF_KINDS: readonly IrNodeKind[] = ["varRef"];
import { borrowsStringInputs } from "./string-lifetimes.js";
import { borrowsMapReadInputs } from "./map-read-lifetimes.js";
import { LazyCaptures } from "./lazy-captures.js";
import { BodyLastUses, movedLastUseRead, returnMoveReads } from "./local-extents.js";
import { InternalCompilerError } from "../../errors.js";

interface ForwardedUse {
  callee: string;
  index: number;
  /** The binding reached the call inside a nullable-pointer union
   * (PointerWrapTest): the callee's parameter holds the binding itself as
   * its payload, so the callee must keep the payload, not only the union,
   * in place. */
  wrapped: boolean;
}

interface Uses {
  invalid: Set<string>;
  written: Set<string>;
  declarations: Map<string, number>;
  forwards: Map<string, ForwardedUse[]>;
  /** Union bindings whose payload a use may keep: a narrowed read that is
   * not projected or passed on, a narrowed nullish read, a store into a
   * nullable-pointer field. The union itself can still be only projected. */
  payloadKept: Set<string>;
  /** Narrowed payloads of union bindings passed directly as call arguments:
   * the payload stays in place if the callee's parameter is proved. */
  payloadForwards: Map<string, ForwardedUse[]>;
  /** Union bindings whose whole value initializes or is assigned to
   * another union local (`const x = y`, `x = y` as a statement), with the
   * locals it is copied to. */
  copies: Map<string, string[]>;
}

interface Parameter {
  safe: boolean;
  callers: Set<Parameter> | null;
}

const EMPTY_FORWARDS: readonly ForwardedUse[] = [];

export interface CallLifetimes {
  /** Unchanged heap bindings can borrow the caller's owner. Copies that
   * escape through returns, stores or other calls still acquire ownership.
   * This does not permit passing a stack box to the parameter. */
  borrowed: Map<string, Set<number>>;
  /** Locals initialized once and never assigned or captured. A source let
   * binding may be stable too; source mutability alone is not a write. */
  bindings: Map<string, Set<string>>;
  /** Parameters consumed only by projections, borrowing string operations,
   * callable invocation, or other proven parameters.
   * This is a lifetime fact, not a purity or nonthrowing guarantee. */
  parameters: Map<string, Set<number>>;
  /** Stable locals with the same use restriction. Their initialization
   * and ownership still need a separate representation proof. */
  locals: Map<string, Set<string>>;
  /** Projection-only local uses, allowing statement assignments. Each
   * initializer and assignment still needs a separate storage proof. */
  projectedLocals: Map<string, Set<string>>;
  /** Locals that projectedLocals leaves out only because their whole value
   * is copied to other union locals, with those locals. Such a local is
   * only projected when every local it is copied to snapshots the copy
   * (local-union-storage.ts) instead of keeping the box. */
  copiedLocals: Map<string, Map<string, readonly string[]>>;
  /** Generator bodies own their parameters for the whole body, including
   * every suspension: the frame releases them only on its final exit. A
   * reference parameter nothing rebinds, declares or captures is therefore
   * a stable owner that reads may borrow, as a borrowed parameter is in a
   * synchronous body. These parameters keep their owned convention. */
  generatorParameters: Map<string, Set<string>>;
}

function eligible(local: IrLocal): boolean {
  // Source parameters are writable bindings even when the body never
  // assigns them. Actual writes are rejected by collectUses below.
  return (
    !local.boxed &&
    !local.tdz &&
    (local.type.kind === "union" ||
      local.type.kind === "object" ||
      local.type.kind === "record" ||
      local.type.kind === "string" ||
      local.type.kind === "func")
  );
}

/** Read each function once. A whole-value use is unsafe unless it is an
 * explicitly supported projection, invocation, borrowing string operation, or direct-call
 * argument whose target parameter can be proved separately. Traversal of every other consumer
 * reaches the ordinary varRef rejection, including future IR nodes.
 *
 * Projection results may escape: the existing emitter retains extracted
 * payloads. The enclosing union box itself must never be retained, released,
 * stored, returned, captured, or passed to arbitrary runtime code. */
/** True for class fields stored as nullable instance pointers: a store
 * extracts and retains the payload, so the stored union is only projected. */
export type NullableFieldTest = (className: string, field: string) => boolean;

function scalarValue(value: IrExpr): boolean {
  return (
    value.type.kind === "f64" ||
    value.type.kind === "bool" ||
    value.type.kind === "i64" ||
    value.type.kind === "u64"
  );
}

/** Record and class fields that store a scalar union's tag and bits inline
 * (inline-unions.ts): a store copies the bits, so the stored union is only
 * projected, and like a number it leaves the object where it is. */
export interface InlineFieldTest {
  record(shapeId: string, field: string): boolean;
  classField(className: string, field: string): boolean;
}

const NO_INLINE_FIELDS: InlineFieldTest = { record: () => false, classField: () => false };

/** Record shapes whose to-dyn conversion copies the fields into a fresh
 * checked-dynamic value (dyn.ts recordDynKeepsIdentity): the conversion
 * reads the record and keeps no reference to it. */
export type RecordDynCopyTest = (shapeId: string) => boolean;

/** Wraps into a nullable-pointer union whose value is the payload pointer
 * itself (LlEmitter.borrowableNullableWrap): the wrapped binding reaches the
 * callee's parameter unchanged. */
export type PointerWrapTest = (wrap: IrExpr & { kind: "unionWrap" }) => boolean;
export type NullableUnionTest = (unionId: string) => boolean;

function collectUses(
  fn: IrFunction,
  nullableField: NullableFieldTest,
  registerReturn: boolean,
  inlineField: InlineFieldTest,
  recordDynCopy: RecordDynCopyTest,
  pointerWrap: PointerWrapTest,
  nullableUnion: NullableUnionTest,
): Uses {
  const uses: Uses = {
    invalid: new Set(),
    written: new Set(),
    declarations: new Map(),
    forwards: new Map(),
    payloadKept: new Set(),
    payloadForwards: new Map(),
    copies: new Map(),
  };
  const forward = (
    table: Map<string, ForwardedUse[]>,
    localId: string,
    use: ForwardedUse,
  ): void => {
    let forwards = table.get(localId);
    if (!forwards) table.set(localId, (forwards = []));
    forwards.push(use);
  };
  /** The union binding `x` whose payload `value` is: `unionNarrow(x)`, or a
   * checked narrowing `unionIsTag(x) ? <libCall> : unionNarrow(x)` (either
   * order), whose other branch is visited as any use. */
  function narrowedBinding(value: IrExpr): string | null {
    if (value.kind === "unionNarrow")
      return value.value.kind === "varRef" ? value.value.localId : null;
    if (
      value.kind !== "ternary" ||
      value.cond.kind !== "unionIsTag" ||
      value.cond.value.kind !== "varRef"
    )
      return null;
    const id = value.cond.value.localId;
    if (value.else_.kind === "libCall" && narrowedBinding(value.then) === id)
      return expr(value.else_) ? id : null;
    if (value.then.kind === "libCall" && narrowedBinding(value.else_) === id)
      return expr(value.then) ? id : null;
    return null;
  }
  const aliases: { alias: string; source: string }[] = [];
  const stringInput = (value: IrExpr): boolean => {
    if (value.kind === "varRef" && value.type.kind === "string") return true;
    return expr(value);
  };
  // A store through the binding (`obj.f = value`): numbers, booleans and
  // inline unions leave the object where it is, the write itself staying
  // visible to effect proofs, and an inline union local is only projected.
  const fieldStore = (obj: IrExpr, value: IrExpr, inline: boolean): boolean | null => {
    const projectedValue = inline && value.kind === "varRef";
    if (obj.kind === "varRef" && (inline || scalarValue(value)))
      return projectedValue || expr(value);
    return projectedValue ? expr(obj) : null;
  };
  function expr(node: IrExpr): boolean {
    switch (node.kind) {
      case "toBool":
      case "toString":
        if (node.operand.kind === "varRef" && node.operand.type.kind === "union") return true;
        break;
      case "strEq":
      case "strCmp":
      case "strConcat":
        return stringInput(node.left) && stringInput(node.right);
      case "strIntrinsic":
        if (borrowsStringInputs(node.method))
          return stringInput(node.receiver) && node.args.every(stringInput);
        break;
      case "mapIntrinsic":
      case "setIntrinsic":
        if (borrowsMapReadInputs(node)) return expr(node.receiver) && node.args.every(stringInput);
        break;
      case "unionNarrow":
        // The payload may escape; the union itself does not.
        if (node.value.kind === "varRef") {
          uses.payloadKept.add(node.value.localId);
          return true;
        }
        break;
      case "unionIsTag":
        if (node.value.kind === "varRef") return true;
        break;
      case "unionEq": {
        // Tag compare plus a borrowed arm compare; neither box escapes.
        const operand = (value: IrExpr): boolean =>
          (value.kind === "varRef" && value.type.kind === "union") || expr(value);
        return operand(node.left) && operand(node.right);
      }
      case "nullish":
        // The narrowed shape only tests the tag and extracts the payload.
        // The pass-through shape returns the box itself.
        if (
          node.left.kind === "varRef" &&
          node.left.type.kind === "union" &&
          node.type.kind !== "union"
        ) {
          uses.payloadKept.add(node.left.localId);
          return expr(node.right);
        }
        break;
      case "fieldGet":
      case "recordGet":
        // A field read of a binding, or of a union binding's narrowed
        // payload, keeps neither.
        if (node.obj.kind === "varRef" || narrowedBinding(node.obj) !== null) return true;
        break;
      case "dynFrom":
        // A copied record converts field by field; a live capsule keeps it.
        if (
          !node.liveRef &&
          node.value.kind === "varRef" &&
          node.value.type.kind === "record" &&
          recordDynCopy(node.value.type.shapeId)
        )
          return true;
        break;
      case "recordClone":
        // A same-shape spread copies the source's fields (retaining the
        // references) and keeps no reference to the source itself.
        if (node.source.kind !== "varRef") break;
        for (const field of node.overrides) expr(field.value);
        return true;
      case "recordLit":
        if (node.type.kind !== "record") break;
        for (const field of node.fields)
          if (
            field.overflow ||
            field.value.kind !== "varRef" ||
            !inlineField.record(node.type.shapeId, field.name)
          )
            expr(field.value);
        return true;
      case "callValue":
        if (node.callee.kind !== "varRef") expr(node.callee);
        if (node.receiver) expr(node.receiver);
        return node.args.every(expr);
      case "call":
        node.args.forEach((arg, index) => {
          const narrowed = narrowedBinding(arg);
          if (narrowed !== null) {
            forward(uses.payloadForwards, narrowed, { callee: node.callee, index, wrapped: false });
            return;
          }
          const wrapped =
            arg.kind === "unionWrap" && arg.value.kind === "varRef" && pointerWrap(arg);
          const value = wrapped ? arg.value : arg;
          if (value.kind !== "varRef") {
            expr(arg);
            return;
          }
          forward(uses.forwards, value.localId, { callee: node.callee, index, wrapped });
        });
        return true;
      case "assignExpr":
      case "incDec":
        uses.written.add(node.localId);
        uses.invalid.add(node.localId);
        break;
      case "varRef":
        uses.invalid.add(node.localId);
        break;
      case "closure":
      case "classRef":
        for (const id of node.captures ?? []) {
          uses.invalid.add(id);
          uses.written.add(id);
        }
        break;
    }
    return everyExprChild(node, expr, stmtInExpr);
  }
  /** `const x = y` or a statement `x = y` of union locals: the copy is
   * recorded instead of rejecting `y`. A parameter's copy still rejects it,
   * since callers may lend projection-only parameters a stack box. */
  const params = new Set(fn.params.map((param) => param.localId));
  const unionCopy = (target: string, value: IrExpr | null | undefined): boolean => {
    if (value?.kind !== "varRef" || value.type.kind !== "union" || params.has(value.localId))
      return false;
    let targets = uses.copies.get(value.localId);
    if (!targets) uses.copies.set(value.localId, (targets = []));
    targets.push(target);
    return true;
  };
  function stmt(node: IrStmt, inExpression: boolean): boolean {
    switch (node.kind) {
      case "exprStmt":
        // A discarded sequence (`j--` as a statement) runs its statements in
        // order with nothing else of the expression in between.
        if (node.expr.kind === "seqExpr") {
          for (const inner of node.expr.stmts) stmt(inner, inExpression);
          expr(node.expr.result);
          return true;
        }
        break;
      case "return":
        // A register result reads the returned binding's tag and bits.
        if (registerReturn && node.value?.kind === "varRef") return true;
        break;
      case "varDecl":
        uses.declarations.set(node.localId, (uses.declarations.get(node.localId) ?? 0) + 1);
        if (unionCopy(node.localId, node.init)) return true;
        // A receiver temporary (`%compoundReceiver = this`) or switch temporary
        // (`%switch = s`) projects its source as long as the temporary itself
        // is only projected and cannot alias a stack-boxed union.
        if (
          node.init?.kind === "varRef" &&
          (node.init.type.kind === "object" ||
            node.init.type.kind === "record" ||
            node.init.type.kind === "string" ||
            (node.init.type.kind === "union" && nullableUnion(node.init.type.unionId)))
        ) {
          aliases.push({ alias: node.localId, source: node.init.localId });
          return true;
        }
        break;
      case "switch":
        if (
          node.disc.kind === "varRef" &&
          node.disc.type.kind === "string" &&
          node.cases.every((c) => c.test === null || c.test.kind === "strLit")
        ) {
          return node.cases.every((c) => c.body.every((inner) => stmt(inner, inExpression)));
        }
        break;
      case "fieldSet": {
        if (
          node.value.kind === "varRef" &&
          node.value.type.kind === "union" &&
          nullableField(node.className, node.field)
        ) {
          // The field retains the payload.
          uses.payloadKept.add(node.value.localId);
          return expr(node.obj);
        }
        const stored = fieldStore(
          node.obj,
          node.value,
          inlineField.classField(node.className, node.field),
        );
        if (stored !== null) return stored;
        break;
      }
      case "recordSet": {
        const stored = fieldStore(
          node.obj,
          node.value,
          inlineField.record(node.shapeId, node.field),
        );
        if (stored !== null) return stored;
        break;
      }
      case "assign":
        uses.written.add(node.localId);
        // Sequence expressions can rebind a previous call argument before
        // its consumer runs. Those locals need an owned heap snapshot.
        if (inExpression) uses.invalid.add(node.localId);
        else if (unionCopy(node.localId, node.value)) return true;
        break;
      case "forOf":
        // The binding is initialized afresh for each iteration. Its uses
        // can project a borrowed element while the loop owns the array.
        uses.declarations.set(node.localId, (uses.declarations.get(node.localId) ?? 0) + 1);
        break;
      case "rethrow":
        uses.invalid.add(node.localId);
        uses.written.add(node.localId);
        break;
      case "tryCatch":
        if (node.catchLocalId !== null) {
          uses.invalid.add(node.catchLocalId);
          uses.written.add(node.catchLocalId);
        }
        break;
    }
    return everyStmtChild(node, expr, inExpression ? stmtInExpr : stmtOutExpr);
  }
  const stmtInExpr = (node: IrStmt): boolean => stmt(node, true);
  const stmtOutExpr = (node: IrStmt): boolean => stmt(node, false);
  for (let i = 0; i < fn.body.length; i++) stmt(fn.body[i]!, false);
  // An alias of a rebound source would keep the old object; chains of
  // aliases settle to a fixpoint.
  const locals = new Map(fn.locals.map((local) => [local.id, local]));
  for (let changed = aliases.length > 0; changed;) {
    changed = false;
    for (const { alias, source } of aliases) {
      const local = locals.get(alias);
      if (uses.payloadKept.has(alias) && !uses.payloadKept.has(source)) {
        uses.payloadKept.add(source);
        changed = true;
      }
      if (
        !uses.invalid.has(source) &&
        (!local ||
          local.boxed ||
          local.tdz ||
          uses.invalid.has(alias) ||
          uses.written.has(alias) ||
          uses.written.has(source) ||
          uses.declarations.get(alias) !== 1 ||
          uses.forwards.has(alias) ||
          uses.payloadForwards.has(alias) ||
          uses.copies.has(alias))
      ) {
        uses.invalid.add(source);
        changed = true;
      }
    }
  }
  for (const capture of [...(fn.captures ?? []), ...(fn.classCaptures ?? [])]) {
    uses.invalid.add(capture.localId);
    uses.written.add(capture.localId);
  }
  return uses;
}

/** Solve dependencies between individual parameters, rather than marking
 * every argument unsafe when one parameter escapes. Begin optimistically
 * inside recursive groups, then propagate each rejection through reverse
 * edges. Every parameter enters the worklist at most once; deep call chains
 * do not recurse on the compiler stack or repeatedly rescan function bodies.
 *
 * The result is private to one emission of the finalized IR. No fact is
 * serialized or reused after a compiler transformation. Parameter facts
 * cover synchronous bodies without environments only; closure bodies get
 * local facts alone. */
/** Dep-recorded persistent cache for per-function `collectUses` +
 * `consumedParams` summaries (`<emitCacheDir>/call-lifetimes-v1.bin`).
 * Each entry records the exact external predicate answers observed during
 * `collectUses`; on warm builds, replaying those tiny checks proves soundness
 * without re-walking unchanged function bodies. */
const CALL_LIFETIMES_MAGIC = [0x53, 0x43, 0x43, 0x4c, 1] as const; // "SCCL" v1
const DUMMY_LOC: SrcLoc = { file: "", start: 0, end: 0 };

interface PredicateDep {
  /** 0=nullableField, 1=inlineClassField, 2=inlineRecordField, 3=recordDynCopy, 4=nullableUnion, 5=pointerWrap */
  readonly kind: number;
  readonly a: string;
  readonly b: string;
  readonly tag: number;
  readonly ans: boolean;
}

interface CachedCallLifetimeEntry {
  readonly registerReturn: boolean;
  readonly deps: readonly PredicateDep[];
  readonly uses: Uses;
  readonly consumedParams: readonly number[];
  readonly hasConsumed: boolean;
}

function depsMatch(
  deps: readonly PredicateDep[],
  nullableField: NullableFieldTest,
  inlineField: InlineFieldTest,
  recordDynCopy: RecordDynCopyTest,
  pointerWrap: PointerWrapTest,
  nullableUnion: NullableUnionTest,
): boolean {
  for (let i = 0; i < deps.length; i++) {
    const dep = deps[i]!;
    let actual: boolean;
    switch (dep.kind) {
      case 0:
        actual = nullableField(dep.a, dep.b);
        break;
      case 1:
        actual = inlineField.classField(dep.a, dep.b);
        break;
      case 2:
        actual = inlineField.record(dep.a, dep.b);
        break;
      case 3:
        actual = recordDynCopy(dep.a);
        break;
      case 4:
        actual = nullableUnion(dep.a);
        break;
      case 5: {
        const probe: IrExpr & { kind: "unionWrap" } = {
          kind: "unionWrap",
          unionId: dep.a,
          tag: dep.tag,
          value: { kind: "varRef", localId: "", type: STRING, loc: DUMMY_LOC },
          type: { kind: "union", unionId: dep.a },
          loc: DUMMY_LOC,
        };
        actual = pointerWrap(probe);
        break;
      }
      default:
        return false;
    }
    if (actual !== dep.ans) return false;
  }
  return true;
}

function writeStringSet(w: IrWriter, set: ReadonlySet<string>): void {
  w.length(set.size);
  for (const s of set) w.str(s);
}

function readStringSet(r: IrReader): Set<string> {
  const len = r.length();
  const out = new Set<string>();
  for (let i = 0; i < len; i++) out.add(r.str());
  return out;
}

function writeForwardsMap(w: IrWriter, map: ReadonlyMap<string, readonly ForwardedUse[]>): void {
  w.length(map.size);
  for (const [id, list] of map) {
    w.str(id);
    w.length(list.length);
    for (let i = 0; i < list.length; i++) {
      const u = list[i]!;
      w.str(u.callee);
      w.length(u.index);
      w.bool(u.wrapped);
    }
  }
}

function readForwardsMap(r: IrReader): Map<string, ForwardedUse[]> {
  const size = r.length();
  const out = new Map<string, ForwardedUse[]>();
  for (let i = 0; i < size; i++) {
    const id = r.str();
    const len = r.length();
    const list: ForwardedUse[] = new Array<ForwardedUse>(len);
    for (let j = 0; j < len; j++) {
      const callee = r.str();
      const index = r.length();
      const wrapped = r.bool();
      list[j] = { callee, index, wrapped };
    }
    out.set(id, list);
  }
  return out;
}

function readCallLifetimesCache(cachePath: string): Map<string, CachedCallLifetimeEntry> {
  const out = new Map<string, CachedCallLifetimeEntry>();
  if (!existsSync(cachePath)) return out;
  try {
    const buf = readFileSync(cachePath);
    if (buf.length < CALL_LIFETIMES_MAGIC.length) return out;
    for (let i = 0; i < CALL_LIFETIMES_MAGIC.length; i++) {
      if (buf[i] !== CALL_LIFETIMES_MAGIC[i]) return out;
    }
    const r = new IrReader(buf);
    for (let i = 0; i < CALL_LIFETIMES_MAGIC.length; i++) r.byte();
    const count = r.length();
    for (let i = 0; i < count; i++) {
      const digest = r.str();
      const registerReturn = r.bool();
      const hasConsumed = r.bool();
      const depLen = r.length();
      const deps: PredicateDep[] = new Array<PredicateDep>(depLen);
      for (let j = 0; j < depLen; j++) {
        const kind = r.byte();
        const a = r.str();
        const b = kind <= 2 ? r.str() : "";
        const tag = kind === 5 ? r.length() : 0;
        const ans = r.bool();
        deps[j] = { kind, a, b, tag, ans };
      }
      const invalid = readStringSet(r);
      const written = readStringSet(r);
      const declSize = r.length();
      const declarations = new Map<string, number>();
      for (let j = 0; j < declSize; j++) {
        const id = r.str();
        declarations.set(id, r.length());
      }
      const forwards = readForwardsMap(r);
      const payloadKept = readStringSet(r);
      const payloadForwards = readForwardsMap(r);
      const copiesSize = r.length();
      const copies = new Map<string, string[]>();
      for (let j = 0; j < copiesSize; j++) {
        const id = r.str();
        const len = r.length();
        const list: string[] = new Array<string>(len);
        for (let k = 0; k < len; k++) list[k] = r.str();
        copies.set(id, list);
      }
      const consLen = r.length();
      const consumedParams: number[] = new Array<number>(consLen);
      for (let j = 0; j < consLen; j++) consumedParams[j] = r.length();
      out.set(digest, {
        registerReturn,
        deps,
        uses: { invalid, written, declarations, forwards, payloadKept, payloadForwards, copies },
        consumedParams,
        hasConsumed,
      });
    }
    return r.done() ? out : new Map();
  } catch {
    return new Map();
  }
}

function writeCallLifetimesCache(
  cachePath: string,
  cacheDir: string,
  entries: ReadonlyMap<string, CachedCallLifetimeEntry>,
): void {
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const w = new IrWriter();
    for (let i = 0; i < CALL_LIFETIMES_MAGIC.length; i++) w.byte(CALL_LIFETIMES_MAGIC[i]!);
    w.length(entries.size);
    for (const [digest, entry] of entries) {
      w.str(digest);
      w.bool(entry.registerReturn);
      w.bool(entry.hasConsumed);
      w.length(entry.deps.length);
      for (let i = 0; i < entry.deps.length; i++) {
        const dep = entry.deps[i]!;
        w.byte(dep.kind);
        w.str(dep.a);
        if (dep.kind <= 2) w.str(dep.b);
        if (dep.kind === 5) w.length(dep.tag);
        w.bool(dep.ans);
      }
      const u = entry.uses;
      writeStringSet(w, u.invalid);
      writeStringSet(w, u.written);
      w.length(u.declarations.size);
      for (const [id, n] of u.declarations) {
        w.str(id);
        w.length(n);
      }
      writeForwardsMap(w, u.forwards);
      writeStringSet(w, u.payloadKept);
      writeForwardsMap(w, u.payloadForwards);
      w.length(u.copies.size);
      for (const [id, list] of u.copies) {
        w.str(id);
        w.length(list.length);
        for (let j = 0; j < list.length; j++) w.str(list[j]!);
      }
      w.length(entry.consumedParams.length);
      for (let i = 0; i < entry.consumedParams.length; i++) w.length(entry.consumedParams[i]!);
    }
    const stage = `${cachePath}.${process.pid}.tmp`;
    writeFileSync(stage, w.finish());
    renameSync(stage, cachePath);
  } catch {
    // Cache write failure is non-fatal.
  }
}

export function analyzeCallLifetimes(
  functions: ReadonlyMap<string, IrFunction>,
  nullableField: NullableFieldTest = () => false,
  /** Rebound parameters that only ever hold borrowed walk pointers
   * (walk-borrows.ts): they keep the borrowed convention although written. */
  walkParameters: ReadonlyMap<string, ReadonlySet<number>> = new Map(),
  /** Functions returning a scalar union as tag and payload bits
   * (Int32Abi.union): `return x` only projects `x`. */
  registerReturns: ReadonlySet<string> = new Set(),
  inlineField: InlineFieldTest = NO_INLINE_FIELDS,
  recordDynCopy: RecordDynCopyTest = () => false,
  pointerWrap: PointerWrapTest = () => false,
  nullableUnion: NullableUnionTest = () => false,
  nodeIndex?: IrNodeIndex,
  existingLazyCaptures?: LazyCaptures,
  emitCacheDir?: string,
): CallLifetimes {
  const usesByFunction = new Map<string, Uses>();
  const lazyCaptures = existingLazyCaptures ?? new LazyCaptures(functions, nodeIndex);
  const varRefScan = nodeIndex?.scan(VAR_REF_KINDS);
  const useDiskCache = emitCacheDir !== undefined && emitCacheDir !== "" && !verifiesLastUses;
  const cachePath = useDiskCache ? join(emitCacheDir, "call-lifetimes-v1.bin") : "";
  const diskCache = useDiskCache ? readCallLifetimesCache(cachePath) : null;
  const liveEntries = useDiskCache ? new Map<string, CachedCallLifetimeEntry>() : null;
  let cacheDirty = false;
  const nodes = new Map<string, Parameter[]>();
  /** Union parameters that keep their payload in place too, which a
   * pointer-wrapped argument needs (ForwardedUse.wrapped). */
  const payloadNodes = new Map<string, (Parameter | undefined)[]>();
  const unsafe: Parameter[] = [];
  const consumed: { fn: string; index: number }[] = [];
  const result: CallLifetimes = {
    parameters: new Map(),
    locals: new Map(),
    borrowed: new Map(),
    bindings: new Map(),
    projectedLocals: new Map(),
    copiedLocals: new Map(),
    generatorParameters: new Map(),
  };
  const scratchLocals = new Map<string, IrLocal>();
  const scratchParams = new Set<string>();
  const fillLocals = (fn: IrFunction): void => {
    scratchLocals.clear();
    const list = fn.locals;
    for (let i = 0; i < list.length; i++) {
      const local = list[i]!;
      scratchLocals.set(local.id, local);
    }
  };

  // Reusable recording wrappers so cache misses capture exact predicate deps.
  let activeDeps: PredicateDep[] | null = null;
  let activeDepKeys: Set<string> | null = null;
  let depCacheable = true;
  const recNullableField: NullableFieldTest = (className, field) => {
    const ans = nullableField(className, field);
    if (activeDeps !== null) {
      const key = `0\0${className}\0${field}`;
      if (!activeDepKeys!.has(key)) {
        activeDepKeys!.add(key);
        activeDeps.push({ kind: 0, a: className, b: field, tag: 0, ans });
      }
    }
    return ans;
  };
  const recInlineField: InlineFieldTest = {
    classField: (className, field) => {
      const ans = inlineField.classField(className, field);
      if (activeDeps !== null) {
        const key = `1\0${className}\0${field}`;
        if (!activeDepKeys!.has(key)) {
          activeDepKeys!.add(key);
          activeDeps.push({ kind: 1, a: className, b: field, tag: 0, ans });
        }
      }
      return ans;
    },
    record: (shapeId, field) => {
      const ans = inlineField.record(shapeId, field);
      if (activeDeps !== null) {
        const key = `2\0${shapeId}\0${field}`;
        if (!activeDepKeys!.has(key)) {
          activeDepKeys!.add(key);
          activeDeps.push({ kind: 2, a: shapeId, b: field, tag: 0, ans });
        }
      }
      return ans;
    },
  };
  const recRecordDynCopy: RecordDynCopyTest = (shapeId) => {
    const ans = recordDynCopy(shapeId);
    if (activeDeps !== null) {
      const key = `3\0${shapeId}`;
      if (!activeDepKeys!.has(key)) {
        activeDepKeys!.add(key);
        activeDeps.push({ kind: 3, a: shapeId, b: "", tag: 0, ans });
      }
    }
    return ans;
  };
  const recNullableUnion: NullableUnionTest = (unionId) => {
    const ans = nullableUnion(unionId);
    if (activeDeps !== null) {
      const key = `4\0${unionId}`;
      if (!activeDepKeys!.has(key)) {
        activeDepKeys!.add(key);
        activeDeps.push({ kind: 4, a: unionId, b: "", tag: 0, ans });
      }
    }
    return ans;
  };
  const recPointerWrap: PointerWrapTest = (wrap) => {
    const ans = pointerWrap(wrap);
    if (activeDeps !== null) {
      if (isUnitType(wrap.value.type) || !isRefCounted(wrap.value.type)) {
        if (ans) depCacheable = false;
      } else {
        const key = `5\0${wrap.unionId}\0${wrap.tag}`;
        if (!activeDepKeys!.has(key)) {
          activeDepKeys!.add(key);
          activeDeps.push({ kind: 5, a: wrap.unionId, b: "", tag: wrap.tag, ans });
        }
      }
    }
    return ans;
  };

  for (const fn of functions.values()) {
    if (fn.generator !== undefined && fn.classCaptures === undefined) {
      let uses: Uses | null = null;
      let digest = "";
      if (diskCache !== null) {
        digest = functionDigestCached(fn);
        const hit = diskCache.get(digest);
        if (
          hit !== undefined &&
          !hit.registerReturn &&
          depsMatch(hit.deps, nullableField, inlineField, recordDynCopy, pointerWrap, nullableUnion)
        ) {
          uses = hit.uses;
          liveEntries!.set(digest, hit);
        }
      }
      if (uses === null) {
        if (diskCache !== null) {
          activeDeps = [];
          activeDepKeys = new Set();
          depCacheable = true;
          uses = collectUses(
            fn,
            recNullableField,
            false,
            recInlineField,
            recRecordDynCopy,
            recPointerWrap,
            recNullableUnion,
          );
          if (depCacheable) {
            liveEntries!.set(digest, {
              registerReturn: false,
              deps: activeDeps,
              uses,
              consumedParams: [],
              hasConsumed: false,
            });
            cacheDirty = true;
          }
          activeDeps = null;
          activeDepKeys = null;
        } else {
          uses = collectUses(
            fn,
            nullableField,
            false,
            inlineField,
            recordDynCopy,
            pointerWrap,
            nullableUnion,
          );
        }
      }
      fillLocals(fn);
      let stable: Set<string> | null = null;
      const fnParams = fn.params;
      for (let i = 0; i < fnParams.length; i++) {
        const param = fnParams[i]!;
        const local = scratchLocals.get(param.localId);
        if (
          local &&
          isRefCounted(param.type) &&
          !local.boxed &&
          !local.tdz &&
          !uses.written.has(local.id) &&
          !uses.declarations.has(local.id)
        ) {
          if (stable === null) stable = new Set<string>();
          stable.add(local.id);
        }
      }
      if (stable !== null) result.generatorParameters.set(fn.name, stable);
      continue;
    }
    if (fn.async || fn.generator) continue;
    const isRegRet = registerReturns.has(fn.name);
    const needsConsumed = fn.classCaptures === undefined && fn.captures === undefined;
    let uses: Uses | null = null;
    let cachedConsumed: readonly number[] | null = null;
    let digest = "";
    if (diskCache !== null) {
      digest = functionDigestCached(fn);
      const hit = diskCache.get(digest);
      if (
        hit !== undefined &&
        hit.registerReturn === isRegRet &&
        (!needsConsumed || hit.hasConsumed) &&
        depsMatch(hit.deps, nullableField, inlineField, recordDynCopy, pointerWrap, nullableUnion)
      ) {
        uses = hit.uses;
        cachedConsumed = hit.consumedParams;
        liveEntries!.set(digest, hit);
      }
    }
    let collectedDeps: PredicateDep[] | null = null;
    let collectedCacheable = false;
    if (uses === null) {
      if (diskCache !== null) {
        activeDeps = [];
        activeDepKeys = new Set();
        depCacheable = true;
        uses = collectUses(
          fn,
          recNullableField,
          isRegRet,
          recInlineField,
          recRecordDynCopy,
          recPointerWrap,
          recNullableUnion,
        );
        collectedDeps = activeDeps;
        collectedCacheable = depCacheable;
        activeDeps = null;
        activeDepKeys = null;
      } else {
        uses = collectUses(
          fn,
          nullableField,
          isRegRet,
          inlineField,
          recordDynCopy,
          pointerWrap,
          nullableUnion,
        );
      }
    }
    usesByFunction.set(fn.name, uses);
    // Class-capturing bodies get only local facts (computed below from
    // their uses; class captures are already invalid). Binding and
    // parameter facts stay limited to plain functions and closures.
    if (fn.classCaptures !== undefined) {
      if (diskCache !== null && collectedDeps !== null && collectedCacheable) {
        liveEntries!.set(digest, {
          registerReturn: isRegRet,
          deps: collectedDeps,
          uses,
          consumedParams: [],
          hasConsumed: false,
        });
        cacheDirty = true;
      }
      continue;
    }
    fillLocals(fn);
    const fnLocals = fn.locals;
    const fnParams = fn.params;
    const fnBindings = new Set<string>();
    for (let i = 0; i < fnLocals.length; i++) {
      const local = fnLocals[i]!;
      if (
        !local.boxed &&
        !local.tdz &&
        !uses.written.has(local.id) &&
        uses.declarations.get(local.id) === 1
      )
        fnBindings.add(local.id);
    }
    result.bindings.set(fn.name, fnBindings);
    if (fn.captures !== undefined) {
      // A closure body is invoked through its environment: its owned entry
      // adapts the closure ABI to a body that borrows every unchanged
      // reference parameter, and callers that know the body (or the
      // runtime, through the closure's borrowing entry) may lend instead.
      // No direct call can forward to these parameters. Its own unboxed
      // locals follow the same rules as any synchronous body; captured
      // cells are boxed and marked invalid.
      let borrowed: Set<number> | null = null;
      for (let index = 0; index < fnParams.length; index++) {
        const param = fnParams[index]!;
        const local = scratchLocals.get(param.localId);
        if (
          local &&
          isRefCounted(param.type) &&
          !local.boxed &&
          !local.tdz &&
          !uses.written.has(local.id) &&
          !uses.declarations.has(local.id)
        ) {
          if (borrowed === null) borrowed = new Set<number>();
          borrowed.add(index);
        }
      }
      if (borrowed !== null) result.borrowed.set(fn.name, borrowed);
      if (diskCache !== null && collectedDeps !== null && collectedCacheable) {
        liveEntries!.set(digest, {
          registerReturn: isRegRet,
          deps: collectedDeps,
          uses,
          consumedParams: [],
          hasConsumed: false,
        });
        cacheDirty = true;
      }
      continue;
    }
    const walks = walkParameters.get(fn.name);
    let borrowed: Set<number> | null =
      walks !== undefined && walks.size > 0 ? new Set<number>(walks) : null;
    // A captured parameter that nothing rebinds keeps its entry value; its
    // environment box takes a reference of its own when it is created.
    const unchangedCaptures = lazyCaptures.parameters(fn);
    if (cachedConsumed !== null) {
      const consumedSet = cachedConsumed.length > 0 ? new Set<number>(cachedConsumed) : null;
      for (let index = 0; index < fnParams.length; index++) {
        const param = fnParams[index]!;
        const local = scratchLocals.get(param.localId);
        if (
          local &&
          !param.owned &&
          param.byRef === undefined &&
          isRefCounted(param.type) &&
          ((!local.boxed && !local.tdz && !uses.written.has(local.id)) ||
            unchangedCaptures.has(local.id)) &&
          !uses.declarations.has(local.id)
        ) {
          if (borrowed === null) borrowed = new Set<number>();
          borrowed.add(index);
          if (
            !walks?.has(index) &&
            !unchangedCaptures.has(local.id) &&
            param.name !== "this" &&
            consumedSet !== null &&
            consumedSet.has(index)
          )
            consumed.push({ fn: fn.name, index });
        }
      }
    } else {
      // One walk of the body answers every parameter's last use (consumedParameter).
      let lastUses: BodyLastUses | undefined;
      const bodyLastUses = (): BodyLastUses => (lastUses ??= new BodyLastUses(fn.body));
      const computedConsumed: number[] = [];
      for (let index = 0; index < fnParams.length; index++) {
        const param = fnParams[index]!;
        const local = scratchLocals.get(param.localId);
        if (
          local &&
          !param.owned &&
          param.byRef === undefined &&
          isRefCounted(param.type) &&
          ((!local.boxed && !local.tdz && !uses.written.has(local.id)) ||
            unchangedCaptures.has(local.id)) &&
          !uses.declarations.has(local.id)
        ) {
          if (borrowed === null) borrowed = new Set<number>();
          borrowed.add(index);
          const eligiblePlainConsumed =
            !local.boxed && !local.tdz && !uses.written.has(local.id) && param.name !== "this";
          if (diskCache !== null && eligiblePlainConsumed) {
            // Compute independent of `walks`/`unchangedCaptures` so the cached
            // summary stays valid even if `walks` changes on a later build.
            if (consumedParameter(fn, param.localId, bodyLastUses, varRefScan)) {
              computedConsumed.push(index);
              if (!walks?.has(index) && !unchangedCaptures.has(local.id)) {
                consumed.push({ fn: fn.name, index });
              }
            }
          } else if (
            !walks?.has(index) &&
            !unchangedCaptures.has(local.id) &&
            param.name !== "this" &&
            consumedParameter(fn, param.localId, bodyLastUses, varRefScan)
          ) {
            consumed.push({ fn: fn.name, index });
          }
        }
      }
      if (diskCache !== null && collectedDeps !== null && collectedCacheable) {
        liveEntries!.set(digest, {
          registerReturn: isRegRet,
          deps: collectedDeps,
          uses,
          consumedParams: computedConsumed,
          hasConsumed: true,
        });
        cacheDirty = true;
      }
    }
    if (borrowed !== null && borrowed.size > 0) result.borrowed.set(fn.name, borrowed);
    const paramNodes = new Array<Parameter>(fnParams.length);
    let hasUnionParam = false;
    for (let i = 0; i < fnParams.length; i++) {
      const param = fnParams[i]!;
      if (param.type.kind === "union") hasUnionParam = true;
      const local = scratchLocals.get(param.localId);
      const safe =
        local !== undefined &&
        eligible(local) &&
        !uses.written.has(param.localId) &&
        !uses.invalid.has(param.localId) &&
        !uses.declarations.has(param.localId);
      const node: Parameter = { safe, callers: null };
      if (!safe) unsafe.push(node);
      paramNodes[i] = node;
    }
    nodes.set(fn.name, paramNodes);
    if (hasUnionParam) {
      const pNodes = new Array<Parameter | undefined>(fnParams.length);
      for (let i = 0; i < fnParams.length; i++) {
        const param = fnParams[i]!;
        if (param.type.kind !== "union") {
          pNodes[i] = undefined;
          continue;
        }
        const node: Parameter = { safe: !uses.payloadKept.has(param.localId), callers: null };
        if (!node.safe) unsafe.push(node);
        pNodes[i] = node;
      }
      payloadNodes.set(fn.name, pNodes);
    }
  }
  /** The fact a forwarded use needs from the callee's parameter. */
  const target = (use: ForwardedUse): Parameter | undefined =>
    use.wrapped ? payloadNodes.get(use.callee)?.[use.index] : nodes.get(use.callee)?.[use.index];
  const linkCallee = (node: Parameter, callee: Parameter | undefined): boolean => {
    if (!callee) {
      node.safe = false;
      unsafe.push(node);
      return false;
    }
    if (callee.callers === null) callee.callers = new Set<Parameter>();
    callee.callers.add(node);
    return true;
  };
  for (const fn of functions.values()) {
    const params = nodes.get(fn.name);
    const uses = usesByFunction.get(fn.name);
    if (!params || !uses) continue;
    const fnParams = fn.params;
    const fnPayloadNodes = payloadNodes.get(fn.name);
    for (let index = 0; index < fnParams.length; index++) {
      const param = fnParams[index]!;
      const node = params[index]!;
      const forwards = uses.forwards.get(param.localId) ?? EMPTY_FORWARDS;
      if (node.safe) {
        for (let fi = 0; fi < forwards.length; fi++) {
          if (!linkCallee(node, target(forwards[fi]!))) break;
        }
      }
      const payload = fnPayloadNodes?.[index];
      if (!payload || !payload.safe) continue;
      // The payload stays in place when the union does, when every callee
      // the union reaches keeps its payload too, and when every callee its
      // narrowed payload reaches proves that parameter.
      if (!linkCallee(payload, node)) continue;
      let ok = true;
      for (let fi = 0; fi < forwards.length; fi++) {
        const use = forwards[fi]!;
        if (!linkCallee(payload, payloadNodes.get(use.callee)?.[use.index])) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const pForwards = uses.payloadForwards.get(param.localId);
      if (pForwards !== undefined) {
        for (let pi = 0; pi < pForwards.length; pi++) {
          const use = pForwards[pi]!;
          if (!linkCallee(payload, nodes.get(use.callee)?.[use.index])) break;
        }
      }
    }
  }
  for (let i = 0; i < unsafe.length; i++) {
    const callers = unsafe[i]!.callers;
    if (callers === null) continue;
    for (const caller of callers) {
      if (!caller.safe) continue;
      caller.safe = false;
      unsafe.push(caller);
    }
  }
  for (const [name, params] of nodes) {
    let safe: Set<number> | null = null;
    for (let index = 0; index < params.length; index++) {
      if (params[index]!.safe) {
        if (safe === null) safe = new Set<number>();
        safe.add(index);
      }
    }
    if (safe !== null) result.parameters.set(name, safe);
  }
  for (const fn of functions.values()) {
    const uses = usesByFunction.get(fn.name);
    if (!uses) continue;
    scratchParams.clear();
    for (let i = 0; i < fn.params.length; i++) scratchParams.add(fn.params[i]!.localId);
    const safe = new Set<string>();
    const projected = new Set<string>();
    let copied: Map<string, readonly string[]> | null = null;
    const fnLocals = fn.locals;
    for (let i = 0; i < fnLocals.length; i++) {
      const local = fnLocals[i]!;
      if (
        scratchParams.has(local.id) ||
        !eligible(local) ||
        uses.invalid.has(local.id) ||
        uses.declarations.get(local.id) !== 1
      )
        continue;
      const forwards = uses.forwards.get(local.id);
      if (forwards !== undefined) {
        let allSafe = true;
        for (let fi = 0; fi < forwards.length; fi++) {
          if (target(forwards[fi]!)?.safe !== true) {
            allSafe = false;
            break;
          }
        }
        if (!allSafe) continue;
      }
      const copies = uses.copies.get(local.id);
      if (copies) {
        if (copied === null) copied = new Map<string, readonly string[]>();
        copied.set(local.id, copies);
        continue;
      }
      projected.add(local.id);
      if (!uses.written.has(local.id)) safe.add(local.id);
    }
    result.locals.set(fn.name, safe);
    result.projectedLocals.set(fn.name, projected);
    if (copied !== null) result.copiedLocals.set(fn.name, copied);
  }
  // Consumed parameters take the owned convention, unless only projected.
  for (const { fn, index } of consumed) {
    if (result.parameters.get(fn)?.has(index) === true) continue;
    const borrowed = result.borrowed.get(fn);
    if (!borrowed) continue;
    borrowed.delete(index);
    if (borrowed.size === 0) result.borrowed.delete(fn);
  }
  if (useDiskCache && cacheDirty && liveEntries !== null) {
    writeCallLifetimesCache(cachePath, emitCacheDir, liveEntries);
  }
  return result;
}

/** SCRIPTC_EMIT_FACTS_VERIFY=1: every BodyLastUses answer is checked against storedLastUseRead. */
const verifiesLastUses = process.env["SCRIPTC_EMIT_FACTS_VERIFY"] === "1";

/** A parameter whose last use in the body stores it (a field, record or
 * element store, a record literal field, a push) and moves its reference
 * there (lastUseRead). Its owned convention lets a caller hand over a
 * temporary or its own last use; a borrowed one would retain the stored
 * copy while the caller releases its temporary right after the call. The
 * read must be the only node of its kind in the function, like every
 * moved read. */
function consumedParameter(
  fn: IrFunction,
  localId: string,
  lastUses: () => BodyLastUses,
  varRefScan?: IrKindScan,
): boolean {
  const last = lastUses().movedRead(localId);
  if (verifiesLastUses && last !== movedLastUseRead(fn.body, -1, localId, true))
    throw new InternalCompilerError(
      `call lifetimes: the body's last use of ${localId} in ${fn.name} differs`,
    );
  // A store moves the binding on its path; a return moves it on its branch.
  // Either makes the owned convention good for the caller; branches that do
  // neither release their own reference at function exit.
  const candidates = last === null ? returnMoveReads(fn.body, localId) : [last];
  const seen = new Set<IrExpr>();
  for (const read of candidates) {
    if (seen.has(read)) continue;
    seen.add(read);
    let count = 0;
    eachNodeOfKinds(fn, varRefScan, (node, statement) => {
      if (!statement && node === read) {
        count++;
        if (count > 1) return false;
      }
      return true;
    });
    if (count === 1) return true;
  }
  return false;
}
