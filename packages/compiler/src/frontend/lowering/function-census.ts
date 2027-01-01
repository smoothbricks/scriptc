import { InternalCompilerError } from "../../errors.js";
import type { IrExpr, IrFunction, IrStmt, IrType } from "../../ir/ir.js";
import { irExprKindCode, irStmtKindCode } from "../../ir/node-index.js";
import { everyExprChild, everyStmtChild } from "../../ir/traverse.js";

const EMPTY: ReadonlySet<string> = new Set();

/** Compiled 4-word bitmask for a `hasAnyExpr` / `hasAnyStmt` kind list. */
interface KindMask {
  readonly w0: number;
  readonly w1: number;
  readonly w2: number;
  readonly w3: number;
  readonly hasOverflow: boolean;
}

/** What one function's body holds, collected once for the module-finish
 * passes. Each of them looks for a rare node kind or library entry point and
 * otherwise walks every function of the program to find nothing; with this
 * census they read a bitmask or set instead. A kind the census does not mark
 * is a kind the body does not contain: the walk visits every statement and
 * every expression, and a rewrite that changes a body replaces it (or is
 * forgotten explicitly), exactly as for DispatchSites. */
export interface FunctionFacts {
  statements: IrStmt[];
  length: number;
  first: IrStmt | undefined;
  last: IrStmt | undefined;
  /** 128-bit bitset of `irExprKindCode` (`0..99`) and `irStmtKindCode` (`100..126`). */
  w0: number;
  w1: number;
  w2: number;
  w3: number;
  /** Fallback sets for unknown/overflow kind codes (`>= 128`), null in normal IR. */
  extraExprKinds: ReadonlySet<string> | null;
  extraStmtKinds: ReadonlySet<string> | null;
  /** The `libCall` entry points the body names, once each. */
  libFns: ReadonlySet<string>;
  /** The names of the intrinsics the body calls, once each. */
  intrinsics: ReadonlySet<string>;
  /** Direct `call` callees and `closure` target function names in the body. */
  callees: ReadonlySet<string>;
  /** Module global IDs (`%g.*`) referenced by `varRef`, `incDec`, `assignExpr`,
   * or `assign` in the body. */
  globalVarIds: ReadonlySet<string>;
  /** String literals in the body starting with `%` (for function-reference pruning). */
  percentStrLits: ReadonlySet<string>;
  /** Class names referenced by `fieldGet`, `fieldIncDec`, or `fieldSet`. */
  fieldClasses: ReadonlySet<string>;
  /** Class names referenced by `{ kind: "object", className }` inside any
   * expression type in the body (including nested container/func/promise/generator types). */
  objectClasses: ReadonlySet<string>;
  /** All class names referenced by expression/statement types or node fields in
   * the body (used by `moduleArtifacts` to skip re-walking every function body). */
  artifactClasses: ReadonlySet<string>;
  /** All record shape IDs referenced in the body. */
  artifactShapes: ReadonlySet<string>;
  /** All union IDs referenced in the body. */
  artifactUnions: ReadonlySet<string>;
  /** Target class names of `instanceOf` expressions in the body. */
  instanceOfTargets: ReadonlySet<string>;
  /** Object/classval class names of `instanceOfValue` operands in the body. */
  valueInstanceOfClasses: ReadonlySet<string>;
  /** Operand types of `dynFrom` expressions that may transitively contain a
   * `child` type, or null when none exist. */
  dynFromValueTypes: readonly IrType[] | null;
  /** Whether any type in the function's signature, locals, or body reaches a
   * child_process handle/result type (`child`, `childStream`, `childWriter`, `spawnRes`). */
  hasChildProcessType: boolean;
  /** Whether the body holds a `logical` expression with `type.kind === "dyn"`. */
  hasDynLogical: boolean;
  /** Whether the body holds a direct `call` to a `%dyn.*` helper. */
  hasDynHelperCall: boolean;
  /** Whether any expression in the body has an untyped IR type (`dyn`, `jsval`, `caught`). */
  hasUntypedType: boolean;
  /** Whether any expression in the body has a variadic function type (`rest && restAbi === undefined`). */
  hasVariadicFuncType: boolean;
}

const CHECK_CENSUS = process.env["SCRIPTC_CHECK_FUNCTION_CENSUS"] === "1";

function hasBit(facts: FunctionFacts, code: number): boolean {
  const bit = 1 << (code & 31);
  switch (code >>> 5) {
    case 0:
      return (facts.w0 & bit) !== 0;
    case 1:
      return (facts.w1 & bit) !== 0;
    case 2:
      return (facts.w2 & bit) !== 0;
    case 3:
      return (facts.w3 & bit) !== 0;
    default:
      return false;
  }
}

function buildExprMask(kinds: readonly IrExpr["kind"][]): KindMask {
  let w0 = 0;
  let w1 = 0;
  let w2 = 0;
  let w3 = 0;
  let hasOverflow = false;
  for (let i = 0; i < kinds.length; i++) {
    const code = irExprKindCode(kinds[i]!);
    if (code >= 0 && code < 128) {
      const bit = 1 << (code & 31);
      switch (code >>> 5) {
        case 0:
          w0 |= bit;
          break;
        case 1:
          w1 |= bit;
          break;
        case 2:
          w2 |= bit;
          break;
        case 3:
          w3 |= bit;
          break;
      }
    } else {
      hasOverflow = true;
    }
  }
  return { w0, w1, w2, w3, hasOverflow };
}

function buildStmtMask(kinds: readonly IrStmt["kind"][]): KindMask {
  let w0 = 0;
  let w1 = 0;
  let w2 = 0;
  let w3 = 0;
  let hasOverflow = false;
  for (let i = 0; i < kinds.length; i++) {
    const code = irStmtKindCode(kinds[i]!);
    if (code >= 0 && code < 128) {
      const bit = 1 << (code & 31);
      switch (code >>> 5) {
        case 0:
          w0 |= bit;
          break;
        case 1:
          w1 |= bit;
          break;
        case 2:
          w2 |= bit;
          break;
        case 3:
          w3 |= bit;
          break;
      }
    } else {
      hasOverflow = true;
    }
  }
  return { w0, w1, w2, w3, hasOverflow };
}

/** The function bodies of one module-finish pass, scanned on first use. A
 * census is reused while the function's statement list is the same array
 * with the same length and the same first and last statements: the finish
 * passes replace the lists they rewrite, and a pass that changes a node
 * inside an unchanged list reports it with `forget` (or `clear`). */
interface ResidentFunctionFacts {
  readonly w0: number;
  readonly w1: number;
  readonly w2: number;
  readonly w3: number;
  readonly extraExprKinds: ReadonlySet<string> | null;
  readonly extraStmtKinds: ReadonlySet<string> | null;
  readonly libFns: ReadonlySet<string>;
  readonly intrinsics: ReadonlySet<string>;
  readonly callees: ReadonlySet<string>;
  readonly globalVarIds: ReadonlySet<string>;
  readonly percentStrLits: ReadonlySet<string>;
  readonly fieldClasses: ReadonlySet<string>;
  readonly objectClasses: ReadonlySet<string>;
  readonly artifactClasses: ReadonlySet<string>;
  readonly artifactShapes: ReadonlySet<string>;
  readonly artifactUnions: ReadonlySet<string>;
  readonly instanceOfTargets: ReadonlySet<string>;
  readonly valueInstanceOfClasses: ReadonlySet<string>;
  readonly hasChildProcessType: boolean;
  readonly hasDynLogical: boolean;
  readonly hasDynHelperCall: boolean;
  readonly hasUntypedType: boolean;
  readonly hasVariadicFuncType: boolean;
}

const RESIDENT_FUNCTION_FACTS_MAX = 65536;
const residentFunctionFacts = new Map<string, ResidentFunctionFacts>();

export class FunctionCensus {
  private readonly facts = new Map<IrFunction, FunctionFacts>();
  private readonly forgotten = new Set<IrFunction>();
  private forgottenAll = false;
  private readonly exprMaskCache = new Map<readonly IrExpr["kind"][], KindMask>();
  private readonly stmtMaskCache = new Map<readonly IrStmt["kind"][], KindMask>();
  private readonly onForget: ((fn: IrFunction) => void) | undefined;
  private readonly fnDigestOf: ((fn: IrFunction) => string | null) | undefined;

  constructor(
    onForget?: (fn: IrFunction) => void,
    fnDigestOf?: (fn: IrFunction) => string | null,
  ) {
    this.onForget = onForget;
    this.fnDigestOf = fnDigestOf;
  }

  of(fn: IrFunction): FunctionFacts {
    const cached = this.facts.get(fn);
    if (
      cached !== undefined &&
      cached.statements === fn.body &&
      cached.length === fn.body.length &&
      cached.first === fn.body[0] &&
      cached.last === fn.body[fn.body.length - 1]
    ) {
      if (CHECK_CENSUS && !sameFacts(cached, scanFacts(fn)))
        throw new InternalCompilerError(`reused census of ${fn.name} disagrees with a fresh scan`);
      return cached;
    }
    const digest =
      !this.forgottenAll && !this.forgotten.has(fn) && this.fnDigestOf !== undefined
        ? this.fnDigestOf(fn)
        : null;
    if (digest !== null) {
      const res = residentFunctionFacts.get(digest);
      if (res !== undefined) {
        const reused: FunctionFacts = {
          statements: fn.body,
          length: fn.body.length,
          first: fn.body[0],
          last: fn.body[fn.body.length - 1],
          w0: res.w0,
          w1: res.w1,
          w2: res.w2,
          w3: res.w3,
          extraExprKinds: res.extraExprKinds,
          extraStmtKinds: res.extraStmtKinds,
          libFns: res.libFns,
          intrinsics: res.intrinsics,
          callees: res.callees,
          globalVarIds: res.globalVarIds,
          percentStrLits: res.percentStrLits,
          fieldClasses: res.fieldClasses,
          objectClasses: res.objectClasses,
          artifactClasses: res.artifactClasses,
          artifactShapes: res.artifactShapes,
          artifactUnions: res.artifactUnions,
          instanceOfTargets: res.instanceOfTargets,
          valueInstanceOfClasses: res.valueInstanceOfClasses,
          dynFromValueTypes: null,
          hasChildProcessType: res.hasChildProcessType,
          hasDynLogical: res.hasDynLogical,
          hasDynHelperCall: res.hasDynHelperCall,
          hasUntypedType: res.hasUntypedType,
          hasVariadicFuncType: res.hasVariadicFuncType,
        };
        if (CHECK_CENSUS && !sameFacts(reused, scanFacts(fn)))
          throw new InternalCompilerError(
            `resident census of ${fn.name} disagrees with a fresh scan`,
          );
        this.facts.set(fn, reused);
        return reused;
      }
    }
    const facts = scanFacts(fn);
    this.facts.set(fn, facts);
    if (digest !== null && facts.dynFromValueTypes === null) {
      if (
        !residentFunctionFacts.has(digest) &&
        residentFunctionFacts.size >= RESIDENT_FUNCTION_FACTS_MAX
      ) {
        const oldest = residentFunctionFacts.keys().next();
        if (!oldest.done) residentFunctionFacts.delete(oldest.value);
      }
      residentFunctionFacts.set(digest, {
        w0: facts.w0,
        w1: facts.w1,
        w2: facts.w2,
        w3: facts.w3,
        extraExprKinds: facts.extraExprKinds,
        extraStmtKinds: facts.extraStmtKinds,
        libFns: facts.libFns,
        intrinsics: facts.intrinsics,
        callees: facts.callees,
        globalVarIds: facts.globalVarIds,
        percentStrLits: facts.percentStrLits,
        fieldClasses: facts.fieldClasses,
        objectClasses: facts.objectClasses,
        artifactClasses: facts.artifactClasses,
        artifactShapes: facts.artifactShapes,
        artifactUnions: facts.artifactUnions,
        instanceOfTargets: facts.instanceOfTargets,
        valueInstanceOfClasses: facts.valueInstanceOfClasses,
        hasChildProcessType: facts.hasChildProcessType,
        hasDynLogical: facts.hasDynLogical,
        hasDynHelperCall: facts.hasDynHelperCall,
        hasUntypedType: facts.hasUntypedType,
        hasVariadicFuncType: facts.hasVariadicFuncType,
      });
    }
    return facts;
  }

  /** Whether the body holds an expression of `kind`. */
  hasExpr(fn: IrFunction, kind: IrExpr["kind"]): boolean {
    const facts = this.of(fn);
    const code = irExprKindCode(kind);
    if (code >= 0 && code < 128) return hasBit(facts, code);
    return facts.extraExprKinds !== null && facts.extraExprKinds.has(kind);
  }

  /** Whether the body holds a statement of `kind`. */
  hasStmt(fn: IrFunction, kind: IrStmt["kind"]): boolean {
    const facts = this.of(fn);
    const code = irStmtKindCode(kind);
    if (code >= 0 && code < 128) return hasBit(facts, code);
    return facts.extraStmtKinds !== null && facts.extraStmtKinds.has(kind);
  }

  /** Whether the body holds a statement of any of `kinds`. */
  hasAnyStmt(fn: IrFunction, kinds: readonly IrStmt["kind"][]): boolean {
    const facts = this.of(fn);
    let mask = this.stmtMaskCache.get(kinds);
    if (mask === undefined) {
      mask = buildStmtMask(kinds);
      this.stmtMaskCache.set(kinds, mask);
    }
    if (
      (facts.w0 & mask.w0) !== 0 ||
      (facts.w1 & mask.w1) !== 0 ||
      (facts.w2 & mask.w2) !== 0 ||
      (facts.w3 & mask.w3) !== 0
    )
      return true;
    if (mask.hasOverflow && facts.extraStmtKinds !== null) {
      for (let i = 0; i < kinds.length; i++) {
        if (facts.extraStmtKinds.has(kinds[i]!)) return true;
      }
    }
    return false;
  }

  /** Whether the body holds an expression of any of `kinds`. */
  hasAnyExpr(fn: IrFunction, kinds: readonly IrExpr["kind"][]): boolean {
    const facts = this.of(fn);
    let mask = this.exprMaskCache.get(kinds);
    if (mask === undefined) {
      mask = buildExprMask(kinds);
      this.exprMaskCache.set(kinds, mask);
    }
    if (
      (facts.w0 & mask.w0) !== 0 ||
      (facts.w1 & mask.w1) !== 0 ||
      (facts.w2 & mask.w2) !== 0 ||
      (facts.w3 & mask.w3) !== 0
    )
      return true;
    if (mask.hasOverflow && facts.extraExprKinds !== null) {
      for (let i = 0; i < kinds.length; i++) {
        if (facts.extraExprKinds.has(kinds[i]!)) return true;
      }
    }
    return false;
  }

  /** Whether the body calls the `libCall` entry point `name`. */
  hasLibFn(fn: IrFunction, name: string): boolean {
    return this.of(fn).libFns.has(name);
  }

  /** The `libCall` entry points the body names. */
  libFnsOf(fn: IrFunction): ReadonlySet<string> {
    return this.of(fn).libFns;
  }

  /** Direct `call` callees and `closure` target function names in the body. */
  calleesOf(fn: IrFunction): ReadonlySet<string> {
    return this.of(fn).callees;
  }

  /** Module global IDs (`%g.*`) referenced in the body. */
  globalVarIdsOf(fn: IrFunction): ReadonlySet<string> {
    return this.of(fn).globalVarIds;
  }

  /** Whether the body references any `%g.*` global ID in `names`. */
  hasAnyGlobalVarId(fn: IrFunction, names: ReadonlySet<string>): boolean {
    const held = this.of(fn).globalVarIds;
    if (held.size === 0) return false;
    if (held.size <= names.size) {
      for (const name of held) if (names.has(name)) return true;
    } else {
      for (const name of names) if (held.has(name)) return true;
    }
    return false;
  }

  /** Whether the body references any `%g.*` global ID key of `names`. */
  hasAnyGlobalVarIdKey<V>(fn: IrFunction, names: ReadonlyMap<string, V>): boolean {
    const held = this.of(fn).globalVarIds;
    if (held.size === 0) return false;
    if (held.size <= names.size) {
      for (const name of held) if (names.has(name)) return true;
    } else {
      for (const name of names.keys()) if (held.has(name)) return true;
    }
    return false;
  }

  /** String literals in the body starting with `%`. */
  percentStrLitsOf(fn: IrFunction): ReadonlySet<string> {
    return this.of(fn).percentStrLits;
  }

  /** Whether the body holds a `logical` expression over `dyn`. */
  hasDynLogical(fn: IrFunction): boolean {
    return this.of(fn).hasDynLogical;
  }

  /** Whether the body calls a generated `%dyn.*` helper directly. */
  hasDynHelperCall(fn: IrFunction): boolean {
    return this.of(fn).hasDynHelperCall;
  }

  /** Whether the body calls any `libCall` whose name starts with `prefix`. */
  hasLibFnPrefix(fn: IrFunction, prefix: string): boolean {
    const held = this.of(fn).libFns;
    if (held.size === 0) return false;
    for (const name of held) if (name.startsWith(prefix)) return true;
    return false;
  }

  /** Whether the body calls any of `names` as a `libCall` entry point. */
  hasAnyLibFn(fn: IrFunction, names: ReadonlySet<string>): boolean {
    const held = this.of(fn).libFns;
    if (held.size === 0) return false;
    if (held.size <= names.size) {
      for (const name of held) if (names.has(name)) return true;
    } else {
      for (const name of names) if (held.has(name)) return true;
    }
    return false;
  }

  /** Whether the body calls any key of `names` as a `libCall` entry point. */
  hasAnyLibFnKey<V>(fn: IrFunction, names: ReadonlyMap<string, V>): boolean {
    const held = this.of(fn).libFns;
    if (held.size === 0) return false;
    if (held.size <= names.size) {
      for (const name of held) if (names.has(name)) return true;
    } else {
      for (const name of names.keys()) if (held.has(name)) return true;
    }
    return false;
  }

  /** Whether the body calls any of `names` as a direct `call` or `closure`. */
  hasAnyCallee(fn: IrFunction, names: ReadonlySet<string>): boolean {
    const held = this.of(fn).callees;
    if (held.size === 0) return false;
    if (held.size <= names.size) {
      for (const name of held) if (names.has(name)) return true;
    } else {
      for (const name of names) if (held.has(name)) return true;
    }
    return false;
  }

  /** Whether the body calls any key of `names` as a direct `call` or `closure`. */
  hasAnyCalleeKey<V>(fn: IrFunction, names: ReadonlyMap<string, V>): boolean {
    const held = this.of(fn).callees;
    if (held.size === 0) return false;
    if (held.size <= names.size) {
      for (const name of held) if (names.has(name)) return true;
    } else {
      for (const name of names.keys()) if (held.has(name)) return true;
    }
    return false;
  }

  /** Whether the body accesses any class field on a class in `names`. */
  hasAnyFieldClass(fn: IrFunction, names: ReadonlySet<string>): boolean {
    const held = this.of(fn).fieldClasses;
    if (held.size === 0) return false;
    if (held.size <= names.size) {
      for (const name of held) if (names.has(name)) return true;
    } else {
      for (const name of names) if (held.has(name)) return true;
    }
    return false;
  }

  /** Whether the body calls any of `names` as an intrinsic. */
  hasAnyIntrinsic(fn: IrFunction, names: readonly string[]): boolean {
    const held = this.of(fn).intrinsics;
    if (held.size === 0) return false;
    for (let i = 0; i < names.length; i++) if (held.has(names[i]!)) return true;
    return false;
  }

  /** Whether the function mentions a child_process handle/result IR type. */
  hasChildProcessType(fn: IrFunction): boolean {
    return this.of(fn).hasChildProcessType;
  }

  /** Whether any expression type in the body references a class not accepted by `hasClass`. */
  hasUnregisteredObject(fn: IrFunction, hasClass: (name: string) => boolean): boolean {
    const classes = this.of(fn).objectClasses;
    if (classes.size === 0) return false;
    for (const name of classes) if (!hasClass(name)) return true;
    return false;
  }

  /** Whether any expression in the body has an untyped IR type (`dyn`, `jsval`, `caught`). */
  hasUntypedType(fn: IrFunction): boolean {
    return this.of(fn).hasUntypedType;
  }

  /** Whether any expression in the body has a variadic function type (`rest && restAbi === undefined`). */
  hasVariadicFuncType(fn: IrFunction): boolean {
    return this.of(fn).hasVariadicFuncType;
  }

  /** Drops the census of a function whose body changed inside an unchanged
   * statement list. */
  forget(fn: IrFunction): void {
    this.facts.delete(fn);
    this.forgotten.add(fn);
    this.onForget?.(fn);
  }

  /** Drops every census, for a pass that rewrites nodes in place. */
  clear(): void {
    this.facts.clear();
    this.forgottenAll = true;
  }
}

/** Direct zero-closure structural check for child_process handle/result types. */
function typeHasChildProcess(type: IrType): boolean {
  switch (type.kind) {
    case "child":
    case "childStream":
    case "childWriter":
    case "spawnRes":
      return true;
    case "array":
    case "set":
      return typeHasChildProcess(type.elem);
    case "map":
      return typeHasChildProcess(type.key) || typeHasChildProcess(type.value);
    case "promise":
      return typeHasChildProcess(type.inner);
    case "generator":
      return (
        typeHasChildProcess(type.yieldT) ||
        typeHasChildProcess(type.retT) ||
        typeHasChildProcess(type.nextT)
      );
    case "func": {
      const params = type.params;
      for (let i = 0; i < params.length; i++) {
        if (typeHasChildProcess(params[i]!)) return true;
      }
      return typeHasChildProcess(type.ret);
    }
    default:
      return false;
  }
}

// Reusable module-level scratch state for zero-closure scanning. Every object
// reference is cleared to `null` before `scanFacts` returns.
let scanActive = false;
let sW0 = 0;
let sW1 = 0;
let sW2 = 0;
let sW3 = 0;
let sExtraExprKinds: Set<string> | null = null;
let sExtraStmtKinds: Set<string> | null = null;
let sLibFns: Set<string> | null = null;
let sIntrinsics: Set<string> | null = null;
let sCallees: Set<string> | null = null;
let sGlobalVarIds: Set<string> | null = null;
let sPercentStrLits: Set<string> | null = null;
let sFieldClasses: Set<string> | null = null;
let sObjectClasses: Set<string> | null = null;
let sArtifactClasses: Set<string> | null = null;
let sArtifactShapes: Set<string> | null = null;
let sArtifactUnions: Set<string> | null = null;
let sInstanceOfTargets: Set<string> | null = null;
let sValueInstanceOfClasses: Set<string> | null = null;
let sDynFromValueTypes: IrType[] | null = null;
let sHasChildProcessType = false;
let sHasDynLogical = false;
let sHasDynHelperCall = false;
let sHasUntypedType = false;
let sHasVariadicFuncType = false;

function mayHoldBoxedChild(type: IrType): boolean {
  switch (type.kind) {
    case "child":
    case "array":
    case "set":
    case "map":
    case "promise":
    case "func":
    case "record":
    case "union":
      return true;
    default:
      return false;
  }
}

function scanExprTypeShared(type: IrType): void {
  switch (type.kind) {
    case "object":
      if (sObjectClasses === null) sObjectClasses = new Set();
      sObjectClasses.add(type.className);
      if (sArtifactClasses === null) sArtifactClasses = new Set();
      sArtifactClasses.add(type.className);
      return;
    case "classval":
      if (sArtifactClasses === null) sArtifactClasses = new Set();
      sArtifactClasses.add(type.className);
      return;
    case "record":
      if (sArtifactShapes === null) sArtifactShapes = new Set();
      sArtifactShapes.add(type.shapeId);
      return;
    case "union":
      if (sArtifactUnions === null) sArtifactUnions = new Set();
      sArtifactUnions.add(type.unionId);
      return;
    case "child":
    case "childStream":
    case "childWriter":
    case "spawnRes":
      sHasChildProcessType = true;
      return;
    case "array":
    case "set":
      scanExprTypeShared(type.elem);
      return;
    case "map":
      scanExprTypeShared(type.key);
      scanExprTypeShared(type.value);
      return;
    case "promise":
      scanExprTypeShared(type.inner);
      return;
    case "generator":
      scanExprTypeShared(type.yieldT);
      scanExprTypeShared(type.retT);
      scanExprTypeShared(type.nextT);
      return;
    case "func": {
      const params = type.params;
      for (let i = 0; i < params.length; i++) scanExprTypeShared(params[i]!);
      scanExprTypeShared(type.ret);
      return;
    }
    default:
      return;
  }
}

function scanExprShared(node: IrExpr): boolean {
  const code = irExprKindCode(node.kind);
  if (code >= 0 && code < 128) {
    const bit = 1 << (code & 31);
    switch (code >>> 5) {
      case 0:
        sW0 |= bit;
        break;
      case 1:
        sW1 |= bit;
        break;
      case 2:
        sW2 |= bit;
        break;
      case 3:
        sW3 |= bit;
        break;
    }
  } else {
    if (sExtraExprKinds === null) sExtraExprKinds = new Set();
    sExtraExprKinds.add(node.kind);
  }
  const nodeType = node.type;
  const typeKind = nodeType.kind;
  if (typeKind === "dyn" || typeKind === "jsval" || typeKind === "caught") {
    sHasUntypedType = true;
  } else if (typeKind === "record") {
    if (sArtifactShapes === null) sArtifactShapes = new Set();
    sArtifactShapes.add(nodeType.shapeId);
  } else if (typeKind === "union") {
    if (sArtifactUnions === null) sArtifactUnions = new Set();
    sArtifactUnions.add(nodeType.unionId);
  } else if (typeKind === "classval") {
    if (sArtifactClasses === null) sArtifactClasses = new Set();
    sArtifactClasses.add(nodeType.className);
  } else if (typeKind === "func") {
    if (nodeType.rest === true && nodeType.restAbi === undefined) sHasVariadicFuncType = true;
    scanExprTypeShared(nodeType);
  } else if (
    typeKind === "object" ||
    typeKind === "array" ||
    typeKind === "set" ||
    typeKind === "map" ||
    typeKind === "promise" ||
    typeKind === "generator" ||
    typeKind === "child" ||
    typeKind === "childStream" ||
    typeKind === "childWriter" ||
    typeKind === "spawnRes"
  ) {
    scanExprTypeShared(nodeType);
  }
  switch (node.kind) {
    case "libCall":
      if (sLibFns === null) sLibFns = new Set();
      sLibFns.add(node.fn);
      if (node.fn === "child.stdioStream") {
        if (sArtifactClasses === null) sArtifactClasses = new Set();
        sArtifactClasses.add("%Readable");
        sArtifactClasses.add("%Writable");
      } else if (node.fn === "array.dynIsClass" && node.args[1]?.kind === "strLit") {
        if (sArtifactClasses === null) sArtifactClasses = new Set();
        sArtifactClasses.add(node.args[1].value);
      } else if (node.fn === "array.classConstructAdopt" && node.args[0]?.kind === "strLit") {
        if (sArtifactClasses === null) sArtifactClasses = new Set();
        sArtifactClasses.add(node.args[0].value);
      }
      break;
    case "intrinsic":
      if (sIntrinsics === null) sIntrinsics = new Set();
      sIntrinsics.add(node.name);
      break;
    case "call":
      if (sCallees === null) sCallees = new Set();
      sCallees.add(node.callee);
      if (
        !sHasDynHelperCall &&
        node.callee.length > 5 &&
        node.callee.charCodeAt(0) === 37 /* % */ &&
        node.callee.startsWith("%dyn.")
      ) {
        sHasDynHelperCall = true;
      }
      break;
    case "closure":
      if (sCallees === null) sCallees = new Set();
      sCallees.add(node.fnName);
      break;
    case "varRef":
    case "incDec":
    case "assignExpr":
      if (
        node.localId.length > 3 &&
        node.localId.charCodeAt(0) === 37 /* % */ &&
        node.localId.charCodeAt(1) === 103 /* g */ &&
        node.localId.charCodeAt(2) === 46 /* . */
      ) {
        if (sGlobalVarIds === null) sGlobalVarIds = new Set();
        sGlobalVarIds.add(node.localId);
      }
      break;
    case "strLit":
      if (node.value.length > 0 && node.value.charCodeAt(0) === 37 /* % */) {
        if (sPercentStrLits === null) sPercentStrLits = new Set();
        sPercentStrLits.add(node.value);
      }
      break;
    case "logical":
      if (!sHasDynLogical && node.type.kind === "dyn") sHasDynLogical = true;
      break;
    case "fieldGet":
    case "fieldIncDec":
      if (sFieldClasses === null) sFieldClasses = new Set();
      sFieldClasses.add(node.className);
      if (sArtifactClasses === null) sArtifactClasses = new Set();
      sArtifactClasses.add(node.className);
      break;
    case "instanceOf":
      if (sInstanceOfTargets === null) sInstanceOfTargets = new Set();
      sInstanceOfTargets.add(node.className);
      if (sArtifactClasses === null) sArtifactClasses = new Set();
      sArtifactClasses.add(node.className);
      break;
    case "new":
    case "classRef":
    case "virtualCall":
    case "caughtCheck":
      if (sArtifactClasses === null) sArtifactClasses = new Set();
      sArtifactClasses.add(node.className);
      break;
    case "caughtTest":
      if (node.className !== undefined) {
        if (sArtifactClasses === null) sArtifactClasses = new Set();
        sArtifactClasses.add(node.className);
      }
      break;
    case "recordGet":
    case "recordKeyGet":
    case "recordOvfKeys":
    case "recordOvfHas":
    case "recordNullProto":
    case "recordHas":
      if (sArtifactShapes === null) sArtifactShapes = new Set();
      sArtifactShapes.add(node.shapeId);
      break;
    case "unionWrap":
    case "unionFuncEq":
    case "unionNarrow":
    case "unionDisc":
    case "unionKeyGet":
    case "unionIsTag":
    case "unionEq":
    case "arrayRetype":
      if (sArtifactUnions === null) sArtifactUnions = new Set();
      sArtifactUnions.add(node.unionId);
      break;
    case "fieldAbsent":
      if (node.unionId !== undefined) {
        if (sArtifactUnions === null) sArtifactUnions = new Set();
        sArtifactUnions.add(node.unionId);
      }
      break;
    case "unionRetype":
      if (sArtifactUnions === null) sArtifactUnions = new Set();
      sArtifactUnions.add(node.fromId);
      sArtifactUnions.add(node.unionId);
      break;
    case "yieldExpr":
      if (node.captureCompletion !== undefined)
        scanExprTypeShared(node.captureCompletion.returnType);
      break;
    case "genResume":
      if (node.rawResult !== undefined) scanExprTypeShared(node.rawResult.record);
      break;
    case "instanceOfValue": {
      const vt = node.value.type;
      if (vt.kind === "object" || vt.kind === "classval") {
        if (sValueInstanceOfClasses === null) sValueInstanceOfClasses = new Set();
        sValueInstanceOfClasses.add(vt.className);
      }
      const ct = node.classValue.type;
      if (ct.kind === "object" || ct.kind === "classval") {
        if (sValueInstanceOfClasses === null) sValueInstanceOfClasses = new Set();
        sValueInstanceOfClasses.add(ct.className);
      }
      break;
    }
    case "dynFrom":
      if (mayHoldBoxedChild(node.value.type)) {
        if (sDynFromValueTypes === null) sDynFromValueTypes = [];
        sDynFromValueTypes.push(node.value.type);
      }
      break;
    default:
      break;
  }
  return everyExprChild(node, scanExprShared, scanStmtShared);
}

function scanStmtShared(node: IrStmt): boolean {
  const code = irStmtKindCode(node.kind);
  if (code >= 0 && code < 128) {
    const bit = 1 << (code & 31);
    switch (code >>> 5) {
      case 0:
        sW0 |= bit;
        break;
      case 1:
        sW1 |= bit;
        break;
      case 2:
        sW2 |= bit;
        break;
      case 3:
        sW3 |= bit;
        break;
    }
  } else {
    if (sExtraStmtKinds === null) sExtraStmtKinds = new Set();
    sExtraStmtKinds.add(node.kind);
  }
  if (node.kind === "assign") {
    if (
      node.localId.length > 3 &&
      node.localId.charCodeAt(0) === 37 /* % */ &&
      node.localId.charCodeAt(1) === 103 /* g */ &&
      node.localId.charCodeAt(2) === 46 /* . */
    ) {
      if (sGlobalVarIds === null) sGlobalVarIds = new Set();
      sGlobalVarIds.add(node.localId);
    }
  } else if (node.kind === "fieldSet") {
    if (sFieldClasses === null) sFieldClasses = new Set();
    sFieldClasses.add(node.className);
    if (sArtifactClasses === null) sArtifactClasses = new Set();
    sArtifactClasses.add(node.className);
  } else if (
    node.kind === "recordSet" ||
    node.kind === "recordKeySet" ||
    node.kind === "recordKeyDelete"
  ) {
    if (sArtifactShapes === null) sArtifactShapes = new Set();
    sArtifactShapes.add(node.shapeId);
  }
  return everyStmtChild(node, scanExprShared, scanStmtShared);
}

function headerHasChildProcessType(fn: IrFunction): boolean {
  if (typeHasChildProcess(fn.returnType)) return true;
  for (let i = 0; i < fn.params.length; i++) {
    if (typeHasChildProcess(fn.params[i]!.type)) return true;
  }
  for (let i = 0; i < fn.locals.length; i++) {
    if (typeHasChildProcess(fn.locals[i]!.type)) return true;
  }
  return false;
}

function scanFactsReentrant(fn: IrFunction): FunctionFacts {
  const statements = fn.body;
  let w0 = 0;
  let w1 = 0;
  let w2 = 0;
  let w3 = 0;
  let extraExprKinds: Set<string> | null = null;
  let extraStmtKinds: Set<string> | null = null;
  let libFns: Set<string> | null = null;
  let intrinsics: Set<string> | null = null;
  let callees: Set<string> | null = null;
  let globalVarIds: Set<string> | null = null;
  let percentStrLits: Set<string> | null = null;
  let fieldClasses: Set<string> | null = null;
  let objectClasses: Set<string> | null = null;
  let artifactClasses: Set<string> | null = null;
  let artifactShapes: Set<string> | null = null;
  let artifactUnions: Set<string> | null = null;
  let instanceOfTargets: Set<string> | null = null;
  let valueInstanceOfClasses: Set<string> | null = null;
  let dynFromValueTypes: IrType[] | null = null;
  let hasChildProcessType = headerHasChildProcessType(fn);
  let hasDynLogical = false;
  let hasDynHelperCall = false;
  let hasUntypedType = false;
  let hasVariadicFuncType = false;
  const scanExprType = (type: IrType): void => {
    switch (type.kind) {
      case "object":
        if (objectClasses === null) objectClasses = new Set();
        objectClasses.add(type.className);
        if (artifactClasses === null) artifactClasses = new Set();
        artifactClasses.add(type.className);
        return;
      case "classval":
        if (artifactClasses === null) artifactClasses = new Set();
        artifactClasses.add(type.className);
        return;
      case "record":
        if (artifactShapes === null) artifactShapes = new Set();
        artifactShapes.add(type.shapeId);
        return;
      case "union":
        if (artifactUnions === null) artifactUnions = new Set();
        artifactUnions.add(type.unionId);
        return;
      case "child":
      case "childStream":
      case "childWriter":
      case "spawnRes":
        hasChildProcessType = true;
        return;
      case "array":
      case "set":
        scanExprType(type.elem);
        return;
      case "map":
        scanExprType(type.key);
        scanExprType(type.value);
        return;
      case "promise":
        scanExprType(type.inner);
        return;
      case "generator":
        scanExprType(type.yieldT);
        scanExprType(type.retT);
        scanExprType(type.nextT);
        return;
      case "func": {
        const params = type.params;
        for (let i = 0; i < params.length; i++) scanExprType(params[i]!);
        scanExprType(type.ret);
        return;
      }
      default:
        return;
    }
  };
  const expr = (node: IrExpr): boolean => {
    const code = irExprKindCode(node.kind);
    if (code >= 0 && code < 128) {
      const bit = 1 << (code & 31);
      switch (code >>> 5) {
        case 0:
          w0 |= bit;
          break;
        case 1:
          w1 |= bit;
          break;
        case 2:
          w2 |= bit;
          break;
        case 3:
          w3 |= bit;
          break;
      }
    } else {
      if (extraExprKinds === null) extraExprKinds = new Set();
      extraExprKinds.add(node.kind);
    }
    const nodeType = node.type;
    const typeKind = nodeType.kind;
    if (typeKind === "dyn" || typeKind === "jsval" || typeKind === "caught") {
      hasUntypedType = true;
    } else if (typeKind === "record") {
      if (artifactShapes === null) artifactShapes = new Set();
      artifactShapes.add(nodeType.shapeId);
    } else if (typeKind === "union") {
      if (artifactUnions === null) artifactUnions = new Set();
      artifactUnions.add(nodeType.unionId);
    } else if (typeKind === "classval") {
      if (artifactClasses === null) artifactClasses = new Set();
      artifactClasses.add(nodeType.className);
    } else if (typeKind === "func") {
      if (nodeType.rest === true && nodeType.restAbi === undefined) hasVariadicFuncType = true;
      scanExprType(nodeType);
    } else if (
      typeKind === "object" ||
      typeKind === "array" ||
      typeKind === "set" ||
      typeKind === "map" ||
      typeKind === "promise" ||
      typeKind === "generator" ||
      typeKind === "child" ||
      typeKind === "childStream" ||
      typeKind === "childWriter" ||
      typeKind === "spawnRes"
    ) {
      scanExprType(nodeType);
    }
    switch (node.kind) {
      case "libCall":
        if (libFns === null) libFns = new Set();
        libFns.add(node.fn);
        if (node.fn === "child.stdioStream") {
          if (artifactClasses === null) artifactClasses = new Set();
          artifactClasses.add("%Readable");
          artifactClasses.add("%Writable");
        } else if (node.fn === "array.dynIsClass" && node.args[1]?.kind === "strLit") {
          if (artifactClasses === null) artifactClasses = new Set();
          artifactClasses.add(node.args[1].value);
        } else if (node.fn === "array.classConstructAdopt" && node.args[0]?.kind === "strLit") {
          if (artifactClasses === null) artifactClasses = new Set();
          artifactClasses.add(node.args[0].value);
        }
        break;
      case "intrinsic":
        if (intrinsics === null) intrinsics = new Set();
        intrinsics.add(node.name);
        break;
      case "call":
        if (callees === null) callees = new Set();
        callees.add(node.callee);
        if (
          !hasDynHelperCall &&
          node.callee.length > 5 &&
          node.callee.charCodeAt(0) === 37 /* % */ &&
          node.callee.startsWith("%dyn.")
        ) {
          hasDynHelperCall = true;
        }
        break;
      case "closure":
        if (callees === null) callees = new Set();
        callees.add(node.fnName);
        break;
      case "varRef":
      case "incDec":
      case "assignExpr":
        if (
          node.localId.length > 3 &&
          node.localId.charCodeAt(0) === 37 /* % */ &&
          node.localId.charCodeAt(1) === 103 /* g */ &&
          node.localId.charCodeAt(2) === 46 /* . */
        ) {
          if (globalVarIds === null) globalVarIds = new Set();
          globalVarIds.add(node.localId);
        }
        break;
      case "strLit":
        if (node.value.length > 0 && node.value.charCodeAt(0) === 37 /* % */) {
          if (percentStrLits === null) percentStrLits = new Set();
          percentStrLits.add(node.value);
        }
        break;
      case "logical":
        if (!hasDynLogical && node.type.kind === "dyn") hasDynLogical = true;
        break;
      case "fieldGet":
      case "fieldIncDec":
        if (fieldClasses === null) fieldClasses = new Set();
        fieldClasses.add(node.className);
        if (artifactClasses === null) artifactClasses = new Set();
        artifactClasses.add(node.className);
        break;
      case "instanceOf":
        if (instanceOfTargets === null) instanceOfTargets = new Set();
        instanceOfTargets.add(node.className);
        if (artifactClasses === null) artifactClasses = new Set();
        artifactClasses.add(node.className);
        break;
      case "new":
      case "classRef":
      case "virtualCall":
      case "caughtCheck":
        if (artifactClasses === null) artifactClasses = new Set();
        artifactClasses.add(node.className);
        break;
      case "caughtTest":
        if (node.className !== undefined) {
          if (artifactClasses === null) artifactClasses = new Set();
          artifactClasses.add(node.className);
        }
        break;
      case "recordGet":
      case "recordKeyGet":
      case "recordOvfKeys":
      case "recordOvfHas":
      case "recordNullProto":
      case "recordHas":
        if (artifactShapes === null) artifactShapes = new Set();
        artifactShapes.add(node.shapeId);
        break;
      case "unionWrap":
      case "unionFuncEq":
      case "unionNarrow":
      case "unionDisc":
      case "unionKeyGet":
      case "unionIsTag":
      case "unionEq":
      case "arrayRetype":
        if (artifactUnions === null) artifactUnions = new Set();
        artifactUnions.add(node.unionId);
        break;
      case "fieldAbsent":
        if (node.unionId !== undefined) {
          if (artifactUnions === null) artifactUnions = new Set();
          artifactUnions.add(node.unionId);
        }
        break;
      case "unionRetype":
        if (artifactUnions === null) artifactUnions = new Set();
        artifactUnions.add(node.fromId);
        artifactUnions.add(node.unionId);
        break;
      case "yieldExpr":
        if (node.captureCompletion !== undefined) scanExprType(node.captureCompletion.returnType);
        break;
      case "genResume":
        if (node.rawResult !== undefined) scanExprType(node.rawResult.record);
        break;
      case "instanceOfValue": {
        const vt = node.value.type;
        if (vt.kind === "object" || vt.kind === "classval") {
          if (valueInstanceOfClasses === null) valueInstanceOfClasses = new Set();
          valueInstanceOfClasses.add(vt.className);
        }
        const ct = node.classValue.type;
        if (ct.kind === "object" || ct.kind === "classval") {
          if (valueInstanceOfClasses === null) valueInstanceOfClasses = new Set();
          valueInstanceOfClasses.add(ct.className);
        }
        break;
      }
      case "dynFrom":
        if (mayHoldBoxedChild(node.value.type)) {
          if (dynFromValueTypes === null) dynFromValueTypes = [];
          dynFromValueTypes.push(node.value.type);
        }
        break;
      default:
        break;
    }
    return everyExprChild(node, expr, stmt);
  };
  const stmt = (node: IrStmt): boolean => {
    const code = irStmtKindCode(node.kind);
    if (code >= 0 && code < 128) {
      const bit = 1 << (code & 31);
      switch (code >>> 5) {
        case 0:
          w0 |= bit;
          break;
        case 1:
          w1 |= bit;
          break;
        case 2:
          w2 |= bit;
          break;
        case 3:
          w3 |= bit;
          break;
      }
    } else {
      if (extraStmtKinds === null) extraStmtKinds = new Set();
      extraStmtKinds.add(node.kind);
    }
    if (node.kind === "assign") {
      if (
        node.localId.length > 3 &&
        node.localId.charCodeAt(0) === 37 /* % */ &&
        node.localId.charCodeAt(1) === 103 /* g */ &&
        node.localId.charCodeAt(2) === 46 /* . */
      ) {
        if (globalVarIds === null) globalVarIds = new Set();
        globalVarIds.add(node.localId);
      }
    } else if (node.kind === "fieldSet") {
      if (fieldClasses === null) fieldClasses = new Set();
      fieldClasses.add(node.className);
      if (artifactClasses === null) artifactClasses = new Set();
      artifactClasses.add(node.className);
    } else if (
      node.kind === "recordSet" ||
      node.kind === "recordKeySet" ||
      node.kind === "recordKeyDelete"
    ) {
      if (artifactShapes === null) artifactShapes = new Set();
      artifactShapes.add(node.shapeId);
    }
    return everyStmtChild(node, expr, stmt);
  };
  for (let i = 0; i < statements.length; i++) stmt(statements[i]!);
  return {
    statements,
    length: statements.length,
    first: statements[0],
    last: statements[statements.length - 1],
    w0,
    w1,
    w2,
    w3,
    extraExprKinds,
    extraStmtKinds,
    libFns: libFns ?? EMPTY,
    intrinsics: intrinsics ?? EMPTY,
    callees: callees ?? EMPTY,
    globalVarIds: globalVarIds ?? EMPTY,
    percentStrLits: percentStrLits ?? EMPTY,
    fieldClasses: fieldClasses ?? EMPTY,
    objectClasses: objectClasses ?? EMPTY,
    artifactClasses: artifactClasses ?? EMPTY,
    artifactShapes: artifactShapes ?? EMPTY,
    artifactUnions: artifactUnions ?? EMPTY,
    instanceOfTargets: instanceOfTargets ?? EMPTY,
    valueInstanceOfClasses: valueInstanceOfClasses ?? EMPTY,
    dynFromValueTypes,
    hasChildProcessType,
    hasDynLogical,
    hasDynHelperCall,
    hasUntypedType,
    hasVariadicFuncType,
  };
}

function scanFacts(fn: IrFunction): FunctionFacts {
  if (scanActive) return scanFactsReentrant(fn);
  scanActive = true;
  sW0 = 0;
  sW1 = 0;
  sW2 = 0;
  sW3 = 0;
  sExtraExprKinds = null;
  sExtraStmtKinds = null;
  sLibFns = null;
  sIntrinsics = null;
  sCallees = null;
  sGlobalVarIds = null;
  sPercentStrLits = null;
  sFieldClasses = null;
  sObjectClasses = null;
  sArtifactClasses = null;
  sArtifactShapes = null;
  sArtifactUnions = null;
  sInstanceOfTargets = null;
  sValueInstanceOfClasses = null;
  sDynFromValueTypes = null;
  sHasChildProcessType = headerHasChildProcessType(fn);
  sHasDynLogical = false;
  sHasDynHelperCall = false;
  sHasUntypedType = false;
  sHasVariadicFuncType = false;
  const statements = fn.body;
  try {
    for (let i = 0; i < statements.length; i++) scanStmtShared(statements[i]!);
    return {
      statements,
      length: statements.length,
      first: statements[0],
      last: statements[statements.length - 1],
      w0: sW0,
      w1: sW1,
      w2: sW2,
      w3: sW3,
      extraExprKinds: sExtraExprKinds,
      extraStmtKinds: sExtraStmtKinds,
      libFns: sLibFns ?? EMPTY,
      intrinsics: sIntrinsics ?? EMPTY,
      callees: sCallees ?? EMPTY,
      globalVarIds: sGlobalVarIds ?? EMPTY,
      percentStrLits: sPercentStrLits ?? EMPTY,
      fieldClasses: sFieldClasses ?? EMPTY,
      objectClasses: sObjectClasses ?? EMPTY,
      artifactClasses: sArtifactClasses ?? EMPTY,
      artifactShapes: sArtifactShapes ?? EMPTY,
      artifactUnions: sArtifactUnions ?? EMPTY,
      instanceOfTargets: sInstanceOfTargets ?? EMPTY,
      valueInstanceOfClasses: sValueInstanceOfClasses ?? EMPTY,
      dynFromValueTypes: sDynFromValueTypes,
      hasChildProcessType: sHasChildProcessType,
      hasDynLogical: sHasDynLogical,
      hasDynHelperCall: sHasDynHelperCall,
      hasUntypedType: sHasUntypedType,
      hasVariadicFuncType: sHasVariadicFuncType,
    };
  } finally {
    sExtraExprKinds = null;
    sExtraStmtKinds = null;
    sLibFns = null;
    sIntrinsics = null;
    sCallees = null;
    sGlobalVarIds = null;
    sPercentStrLits = null;
    sFieldClasses = null;
    sObjectClasses = null;
    sArtifactClasses = null;
    sArtifactShapes = null;
    sArtifactUnions = null;
    sInstanceOfTargets = null;
    sValueInstanceOfClasses = null;
    sDynFromValueTypes = null;
    scanActive = false;
  }
}

function sameNullableSet(a: ReadonlySet<string> | null, b: ReadonlySet<string> | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

function sameFacts(left: FunctionFacts, right: FunctionFacts): boolean {
  const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
    if (a.size !== b.size) return false;
    for (const item of a) if (!b.has(item)) return false;
    return true;
  };
  return (
    left.w0 === right.w0 &&
    left.w1 === right.w1 &&
    left.w2 === right.w2 &&
    left.w3 === right.w3 &&
    left.hasChildProcessType === right.hasChildProcessType &&
    left.hasDynLogical === right.hasDynLogical &&
    left.hasDynHelperCall === right.hasDynHelperCall &&
    left.hasUntypedType === right.hasUntypedType &&
    left.hasVariadicFuncType === right.hasVariadicFuncType &&
    sameNullableSet(left.extraExprKinds, right.extraExprKinds) &&
    sameNullableSet(left.extraStmtKinds, right.extraStmtKinds) &&
    sameSet(left.libFns, right.libFns) &&
    sameSet(left.intrinsics, right.intrinsics) &&
    sameSet(left.callees, right.callees) &&
    sameSet(left.globalVarIds, right.globalVarIds) &&
    sameSet(left.percentStrLits, right.percentStrLits) &&
    sameSet(left.fieldClasses, right.fieldClasses) &&
    sameSet(left.objectClasses, right.objectClasses) &&
    sameSet(left.artifactClasses, right.artifactClasses) &&
    sameSet(left.artifactShapes, right.artifactShapes) &&
    sameSet(left.artifactUnions, right.artifactUnions) &&
    sameSet(left.instanceOfTargets, right.instanceOfTargets) &&
    sameSet(left.valueInstanceOfClasses, right.valueInstanceOfClasses) &&
    (left.dynFromValueTypes?.length ?? 0) === (right.dynFromValueTypes?.length ?? 0)
  );
}
