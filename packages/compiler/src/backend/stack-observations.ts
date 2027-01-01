/* Whole-program stack-trace gate (see observesStacks). Pure function of the
 * IR module; the emitter keeps a source frame in every function only when
 * it answers true. */
import {
  exprFunctionReference,
  FUNCTION_REFERENCE_KINDS,
  isClassMemberName,
  moduleFunctionReferences,
} from "../ir/function-references.js";
import {
  eachNodeOfKinds,
  type IrKindScan,
  type IrNodeIndex,
  type IrNodeKind,
} from "../ir/node-index.js";
import { MAY_THROW_LIB_FNS } from "../ir/builtin-effects.js";
import { byteNumberAccess } from "../ir/byte-numbers.js";
import type {
  IrClassDef,
  IrExpr,
  IrFunction,
  IrModule,
  IrStmt,
  IrType,
  IrUnionDef,
} from "../ir/ir.js";
import type { IrLibFn } from "../ir/builtin-signatures.js";
import { MAY_THROW_ARR_METHODS, MAY_THROW_BYTES_METHODS } from "../ir/ir.js";
import { everyExprChild, everyModuleNode, everyStmtChild } from "../ir/traverse.js";
import { functionDigestCached } from "../ir/codec.js";
import { VirtualTargets } from "../ir/virtual-targets.js";
import type { EmitLocalFactsCache } from "./llvm/emit-local-facts.js";
import {
  BOUNDED_BIGINT_LIB_CALLS,
  BOUNDED_BYTES_METHODS,
  unreachableStatements,
} from "./may-throw.js";
import type { PublishedTypes } from "./publication.js";
import { writesPublished } from "./publication.js";

/** The nodes the scans below read: stack reads, the "stack" literal, call
 * sites and function references, declarations. */
const STACK_READ_KINDS: readonly IrNodeKind[] = ["libCall", "intrinsic", "dynKeyGet"];

const CONSOLE_VALUE_KINDS: readonly IrNodeKind[] = ["libCall"];
const STRING_KINDS: readonly IrNodeKind[] = ["strLit"];
const CENSUS_KINDS: readonly IrNodeKind[] = ["call", ...FUNCTION_REFERENCE_KINDS];
const DECLARATION_KINDS: readonly IrNodeKind[] = ["varDecl"];

/** Lib calls that read a captured stack trace: an error's own `stack`, and
 * a Console instance's trace (its write carries the frames the call
 * captured, as the global console.trace intrinsic's does). */
const STACK_READS: ReadonlySet<IrLibFn> = new Set<IrLibFn>([
  "error.stack",
  "console.instTrace",
  // The args variant is what a trace with any arguments emits; it formats the
  // heading and then captures the frames, so its program keeps them too.
  "console.instTraceArgs",
  "util.getCallSites",
  // A producer entry wrapper reads the frames for its language traceback.
  "traceback.capture",
]);

/** Lib calls that touch the Error stack formatter: reading or assigning
 * Error.prepareStackTrace, setting Error.stackTraceLimit, or capturing a
 * stack with Error.captureStackTrace. A program that does any of these owns
 * the formatter even when it never reads a `stack`, so the default build of
 * the exception unit (which answers the getter and keeps the setter) is
 * required. */
const STACK_APIS: ReadonlySet<IrLibFn> = new Set<IrLibFn>([
  ...STACK_READS,
  "error.prepareStackTraceGet",
  "error.prepareStackTraceSet",
  "error.stackLimitGet",
  "error.stackLimitSet",
  "error.captureStackTrace",
]);

/** The property names above, for a read that reaches one through a
 * checked-dynamic key. */
const STACK_API_KEYS: ReadonlySet<string> = new Set([
  "prepareStackTrace",
  "stackTraceLimit",
  "captureStackTrace",
]);

const TRACE_MEMBER = "trace";

/** Intrinsics that read a captured stack trace: console.trace prints the
 * frames the call captured. */
const STACK_READ_INTRINSICS: ReadonlySet<string> = new Set(["console.trace"]);

/** Key types whose property names are never `stack`: a number, bigint or
 * boolean key names its decimal or `true`/`false` property. */
const NON_STACK_KEY_TYPES: ReadonlySet<IrType["kind"]> = new Set(["f64", "bigint", "bool"]);

/** Whether a computed key can be the string "stack", the question a read
 * on a checked-dynamic value asks before it counts as a stack read.
 * - A string literal answers by its value; a key of a number, bigint or
 *   boolean type, or one converted from such a value, cannot be "stack".
 * - An immutable local answers with its one initializer, and a parameter of
 *   a function the program only calls by name answers with the arguments
 *   its call sites pass.
 * - Any other key can be "stack" when the program spells the literal
 *   "stack" somewhere, since the literal can reach the key through fields,
 *   containers or calls; a key the program assembles from other strings or
 *   from data it reads keeps the static answer. */
class StackKeys {
  private spelled: boolean | undefined;
  private census:
    | { calls: Map<string, { caller: IrFunction; args: IrExpr[] }[]>; named: Set<string> }
    | undefined;
  private readonly inits = new Map<IrFunction, Map<string, IrExpr | null>>();
  /** Settled answers by function and local: true where a search reached a
   * key that can be "stack", false where a search that found none passed. */
  private readonly answers = new Map<string, boolean>();

  // The module walks run on the first question that needs them: a program
  // without a dynamic key read asks none.
  constructor(
    private readonly mod: IrModule,
    private readonly nodes: IrNodeIndex | undefined,
    precomputedSpelled?: boolean,
  ) {
    if (precomputedSpelled !== undefined) this.spelled = precomputedSpelled;
  }

  private spellsStack(): boolean {
    return (this.spelled ??= spellsStack(this.mod, this.nodes));
  }

  private callCensus(): {
    calls: Map<string, { caller: IrFunction; args: IrExpr[] }[]>;
    named: Set<string>;
  } {
    if (this.census !== undefined) return this.census;
    const mod = this.mod;
    const calls = new Map<string, { caller: IrFunction; args: IrExpr[] }[]>();
    const named = new Set(moduleFunctionReferences(mod));
    // Class methods, accessors and constructors are called through dispatch.
    const classNames = new Set((mod.classes ?? []).map((cls) => cls.name));
    const scan = this.nodes?.scan(CENSUS_KINDS);
    for (const fn of mod.functions) {
      if (isClassMemberName(fn.name, classNames)) named.add(fn.name);
      eachNodeOfKinds(fn, scan, (node) => {
        if (node.kind === "call") {
          const sites = calls.get(node.callee) ?? [];
          sites.push({ caller: fn, args: node.args });
          calls.set(node.callee, sites);
        } else if (node.kind === "closure" || node.kind === "orDefault") {
          const referenced = exprFunctionReference(node);
          if (referenced !== undefined) named.add(referenced);
        }
      });
    }
    return (this.census = { calls, named });
  }

  mayBeStack(fn: IrFunction, key: IrExpr): boolean {
    const visited = new Set<string>();
    const answer = this.keyMayBeStack(fn, key, visited);
    // A search that found no way to "stack" explored everything it visited
    // to the end, so none of it can be "stack" either.
    if (!answer) for (const visit of visited) this.answers.set(visit, false);
    return answer;
  }

  private keyMayBeStack(fn: IrFunction, key: IrExpr, visited: Set<string>): boolean {
    if (key.kind === "strLit") return key.value === "stack";
    if (!this.spellsStack()) return false;
    if (NON_STACK_KEY_TYPES.has(key.type.kind)) return false;
    if (key.kind === "toString" && NON_STACK_KEY_TYPES.has(key.operand.type.kind)) return false;
    if (key.kind === "dynFrom" && NON_STACK_KEY_TYPES.has(key.value.type.kind)) return false;
    if (key.kind !== "varRef") return true;
    const visit = `${fn.name}\0${key.localId}`;
    const known = this.answers.get(visit);
    if (known !== undefined) return known;
    // Each local is searched once per question: a cycle, or a second path
    // to a local already searched, adds no value of its own.
    if (visited.has(visit)) return false;
    visited.add(visit);
    const answer = this.localMayBeStack(fn, key.localId, visited);
    if (answer) this.answers.set(visit, true);
    return answer;
  }

  private localMayBeStack(fn: IrFunction, localId: string, visited: Set<string>): boolean {
    const local = fn.locals.find((candidate) => candidate.id === localId);
    if (local === undefined || local.mutable) return true;
    const index = fn.params.findIndex((param) => param.localId === localId);
    if (index !== -1) {
      const { calls, named } = this.callCensus();
      const sites = calls.get(fn.name);
      if (named.has(fn.name) || sites === undefined) return true;
      return sites.some(
        (site) =>
          site.args.length !== fn.params.length ||
          this.keyMayBeStack(site.caller, site.args[index]!, visited),
      );
    }
    const init = this.initializerOf(fn, localId);
    return init === null || this.keyMayBeStack(fn, init, visited);
  }

  /** The one initializer of an immutable local, or null when it has none
   * or more than one declaration. */
  private initializerOf(fn: IrFunction, localId: string): IrExpr | null {
    let inits = this.inits.get(fn);
    if (inits === undefined) {
      inits = new Map();
      eachNodeOfKinds(fn, this.nodes?.scan(DECLARATION_KINDS), (node) => {
        if (node.kind === "varDecl")
          inits!.set(node.localId, inits!.has(node.localId) ? null : (node.init ?? null));
      });
      this.inits.set(fn, inits);
    }
    return inits.get(localId) ?? null;
  }
}

/** A typed `error.stack` read, a console.trace call (its write carries the
 * frames the call captured), or a read on a checked-dynamic value that can
 * reach an error's own `stack` accessor: one whose key can be "stack"
 * (StackKeys). */
function readsStack(fn: IrFunction, expr: IrExpr, keys: StackKeys, consoleValue: boolean): boolean {
  if (expr.kind === "libCall") return STACK_APIS.has(expr.fn);
  if (expr.kind === "intrinsic") return STACK_READ_INTRINSICS.has(expr.name);
  if (expr.kind !== "dynKeyGet") return false;
  if (expr.key.kind === "strLit" && STACK_API_KEYS.has(expr.key.value)) return true;
  if (expr.key.kind === "strLit" && expr.key.value === TRACE_MEMBER) return consoleValue;
  return keys.mayBeStack(fn, expr.key);
}

/** Whether the module materializes the console object as a value, the only
 * way a dynamic `trace` read can name console.trace. */
function materializesConsole(mod: IrModule, nodes: IrNodeIndex | undefined): boolean {
  const scan = nodes?.scan(CONSOLE_VALUE_KINDS);
  return mod.functions.some((fn) => {
    let found = false;
    eachNodeOfKinds(fn, scan, (node) => {
      found = node.kind === "libCall" && node.fn === "console.native";
      return !found;
    });
    return found;
  });
}

/** The builtin classes whose instances the uncaught report prints
 * natively: its Error branch reads name, message and the captured frame
 * strings, and its primitive branches read the value. */
const NATIVE_THROWN_CLASSES: ReadonlySet<string> = new Set([
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "AggregateError",
  "DOMException",
  "SuppressedError",
]);

/** Whether a thrown value of type `t` prints without the checked-dynamic
 * object model: a primitive the uncaught report knows, or an Error
 * hierarchy instance whose native fields it prints. */
function nativeThrownType(
  t: IrType,
  unions: ReadonlyMap<string, IrUnionDef>,
  classes: ReadonlyMap<string, IrClassDef>,
  seen: Set<string>,
): boolean {
  switch (t.kind) {
    case "f64":
    case "string":
    case "bool":
    case "void":
      return true;
    case "object": {
      /* Builtin classes carry the IR's "%" prefix ("%Error"). */
      const name = t.className.startsWith("%") ? t.className.slice(1) : t.className;
      return NATIVE_THROWN_CLASSES.has(name) || classes.get(name)?.errorNameAfter !== undefined;
    }
    case "union": {
      if (seen.has(t.unionId)) return false;
      seen.add(t.unionId);
      const union = unions.get(t.unionId);
      return (
        union !== undefined &&
        union.arms.every((arm) => nativeThrownType(arm, unions, classes, seen))
      );
    }
    default:
      return false;
  }
}

/** Whether every throw in the module is a value the uncaught report prints
 * natively and no catch clause can observe it. A catch is treated as an
 * observation: it may inspect, rethrow, print or store the caught value.
 * The checked-dynamic tier is excluded separately (a thrown `unknown`
 * value is a dyn value). */
export function uncaughtValuesAreNative(mod: IrModule): boolean {
  const unions = new Map((mod.unions ?? []).map((union) => [union.id, union]));
  const classes = new Map((mod.classes ?? []).map((cls) => [cls.name, cls]));
  let native = true;
  everyModuleNode(mod, {
    stmt: (node) => {
      if (node.kind === "tryCatch") native = false;
      else if (
        node.kind === "throw" &&
        !nativeThrownType(node.value.type, unions, classes, new Set())
      )
        native = false;
      return native;
    },
    expr: () => native,
    type: () => native,
  });
  return native;
}

/** Whether the module contains the string literal "stack". */
function spellsStack(mod: IrModule, nodes: IrNodeIndex | undefined): boolean {
  const scan = nodes?.scan(STRING_KINDS);
  return mod.functions.some((fn) => {
    let found = false;
    eachNodeOfKinds(fn, scan, (node) => {
      found = node.kind === "strLit" && node.value === "stack";
      return !found;
    });
    return found;
  });
}

function containsStackRead(
  fn: IrFunction,
  keys: StackKeys,
  scan: IrKindScan | undefined,
  consoleValue: boolean,
): boolean {
  let found = false;
  eachNodeOfKinds(fn, scan, (node, statement) => {
    found = !statement && readsStack(fn, node as IrExpr, keys, consoleValue);
    return !found;
  });
  return found;
}

/** Visit every expression of `body` that execution can reach: statements
 * after one that cannot complete normally in the same list are skipped. */
function visitLiveExprs(body: IrStmt[], visit: (expr: IrExpr) => void): void {
  const dead = unreachableStatements(body);
  const expr = (node: IrExpr): boolean => {
    visit(node);
    return everyExprChild(node, expr, stmt);
  };
  const stmt = (node: IrStmt): boolean => dead.has(node) || everyStmtChild(node, expr, stmt);
  body.every(stmt);
}

/** Whether the program can read a captured stack trace, which is what makes
 * every function keep a source frame. A read counts when it can execute:
 * it sits in live code of a function reachable from the module's roots (its
 * entry, library exports, class prototype helpers and every class's
 * methods) through live code. Code after a statement that cannot complete
 * normally is not live: production builds of libraries such as React's
 * Flight server keep development-only stack parsing behind `throw` stubs,
 * and those reads must not cost every call of the program a frame.
 * Programs without any stack read answer false without the walk. */
const STACK_OBS_KINDS: readonly IrNodeKind[] = ["libCall", "intrinsic", "dynKeyGet", "strLit"];
const STACK_OBS_SPELLS_STACK = 1 << 0;
const STACK_OBS_CONSOLE_VALUE = 1 << 1;
const STACK_OBS_READS_UNCOND = 1 << 2;
const STACK_OBS_READS_TRACE = 1 << 3;
const STACK_OBS_COMPUTED_KEY = 1 << 4;

function computeStackObsFlags(fn: IrFunction, scan: IrKindScan | undefined): number {
  let flags = 0;
  eachNodeOfKinds(fn, scan, (node, statement) => {
    if (statement) return true;
    const expr = node as IrExpr;
    if (expr.kind === "strLit") {
      if (expr.value === "stack") flags |= STACK_OBS_SPELLS_STACK;
    } else if (expr.kind === "libCall") {
      if (expr.fn === "console.native") flags |= STACK_OBS_CONSOLE_VALUE;
      if (STACK_APIS.has(expr.fn)) flags |= STACK_OBS_READS_UNCOND;
    } else if (expr.kind === "intrinsic") {
      if (STACK_READ_INTRINSICS.has(expr.name)) flags |= STACK_OBS_READS_UNCOND;
    } else if (expr.kind === "dynKeyGet") {
      const key = expr.key;
      if (key.kind === "strLit") {
        if (key.value === "stack" || STACK_API_KEYS.has(key.value)) {
          flags |= STACK_OBS_READS_UNCOND;
        } else if (key.value === TRACE_MEMBER) {
          flags |= STACK_OBS_READS_TRACE;
        }
      } else if (
        !NON_STACK_KEY_TYPES.has(key.type.kind) &&
        !(key.kind === "toString" && NON_STACK_KEY_TYPES.has(key.operand.type.kind)) &&
        !(key.kind === "dynFrom" && NON_STACK_KEY_TYPES.has(key.value.type.kind))
      ) {
        flags |= STACK_OBS_COMPUTED_KEY;
      }
    }
    return true;
  });
  return flags;
}

export function observesStacks(
  mod: IrModule,
  nodes?: IrNodeIndex,
  localFactsCache?: EmitLocalFactsCache,
): boolean {
  let consoleValue: boolean;
  let keys: StackKeys;
  let hasAnyRead = false;
  if (localFactsCache !== undefined) {
    let obsScan: IrKindScan | undefined;
    let spelled = false;
    let consoleVal = false;
    const fns = mod.functions;
    const fnFlags = new Uint8Array(fns.length);
    for (let i = 0; i < fns.length; i++) {
      const fn = fns[i]!;
      const digest = functionDigestCached(fn);
      let cached = localFactsCache.getStackObs(digest);
      if (cached === null) {
        obsScan ??= nodes?.scan(STACK_OBS_KINDS);
        cached = { flags: computeStackObsFlags(fn, obsScan) };
        localFactsCache.setStackObs(digest, cached);
      }
      const fl = cached.flags;
      fnFlags[i] = fl;
      if ((fl & STACK_OBS_SPELLS_STACK) !== 0) spelled = true;
      if ((fl & STACK_OBS_CONSOLE_VALUE) !== 0) consoleVal = true;
    }
    consoleValue = consoleVal;
    keys = new StackKeys(mod, nodes, spelled);
    let readsScan: IrKindScan | undefined;
    for (let i = 0; i < fns.length; i++) {
      const fl = fnFlags[i]!;
      if (
        (fl & STACK_OBS_READS_UNCOND) !== 0 ||
        (consoleValue && (fl & STACK_OBS_READS_TRACE) !== 0)
      ) {
        hasAnyRead = true;
        break;
      }
      if (spelled && (fl & STACK_OBS_COMPUTED_KEY) !== 0) {
        readsScan ??= nodes?.scan(STACK_READ_KINDS);
        if (containsStackRead(fns[i]!, keys, readsScan, consoleValue)) {
          hasAnyRead = true;
          break;
        }
      }
    }
    if (!hasAnyRead) {
      if (localFactsCache.verify && observesStacks(mod, nodes)) {
        throw new Error("emit-local-facts stackObs verify mismatch: cached=false fresh=true");
      }
      return false;
    }
  } else {
    keys = new StackKeys(mod, nodes);
    const reads = nodes?.scan(STACK_READ_KINDS);
    consoleValue = materializesConsole(mod, nodes);
    if (!mod.functions.some((fn) => containsStackRead(fn, keys, reads, consoleValue))) return false;
  }
  const byName = new Map(mod.functions.map((fn) => [fn.name, fn]));
  const classNames = new Set((mod.classes ?? []).map((cls) => cls.name));
  const pending: string[] = [...moduleFunctionReferences(mod)];
  // Class methods, accessors and constructors are reachable through
  // dispatch the IR does not name per site: all of them are roots.
  for (const fn of mod.functions) if (isClassMemberName(fn.name, classNames)) pending.push(fn.name);
  const reached = new Set<string>();
  let observed = false;
  while (pending.length > 0 && !observed) {
    const name = pending.pop()!;
    if (reached.has(name)) continue;
    reached.add(name);
    const fn = byName.get(name);
    if (fn === undefined) continue;
    visitLiveExprs(fn.body, (expr) => {
      if (readsStack(fn, expr, keys, consoleValue)) observed = true;
      if (expr.kind === "call" && !reached.has(expr.callee)) pending.push(expr.callee);
      const referenced = exprFunctionReference(expr);
      if (referenced !== undefined && !reached.has(referenced)) pending.push(referenced);
    });
  }
  if (localFactsCache !== undefined && localFactsCache.verify) {
    const fresh = observesStacks(mod, nodes);
    if (fresh !== observed) {
      throw new Error(
        `emit-local-facts stackObs verify mismatch: cached=${observed} fresh=${fresh}`,
      );
    }
  }
  return observed;
}

/** Expressions that neither create an Error nor throw one by themselves.
 * Calls, `new` and virtual calls are capture-free when their callees are. */
const CAPTURE_FREE_EXPRS: ReadonlySet<IrExpr["kind"]> = new Set([
  "numLit",
  "boolLit",
  "strLit",
  "unitLit",
  "constCell",
  "varRef",
  "incDec",
  "assignExpr",
  "bin",
  "unary",
  "logical",
  "ternary",
  "nullish",
  "toBool",
  "fieldGet",
  "recordGet",
  "arrayGet",
  "arrayHas",
  "arrayState",
  "strCmp",
  "strEq",
  "strConcat",
  "upcast",
  "unionDisc",
  "unionIsTag",
  "unionEq",
  "instanceOf",
  "recordLit",
  "arrayLit",
  "unionWrap",
  "unionNarrow",
  "libCall",
  "arrIntrinsic",
  "bytesIntrinsic",
  "intrinsic",
  "call",
  "new",
  "virtualCall",
]);

/** Statements that neither create an Error nor throw one by themselves. */
const CAPTURE_FREE_STMTS: ReadonlySet<IrStmt["kind"]> = new Set([
  "varDecl",
  "assign",
  "exprStmt",
  "if",
  "while",
  "doWhile",
  "for",
  "switch",
  "block",
  "return",
  "break",
  "continue",
  "fieldSet",
  "recordSet",
  "arraySet",
  "bytesSet",
]);

const CAPTURE_FREE_ALL_KINDS: ReadonlySet<string> = new Set([
  ...CAPTURE_FREE_EXPRS,
  ...CAPTURE_FREE_STMTS,
]);

const CAPTURE_FREE_CHECK_KINDS: readonly IrNodeKind[] = [
  "varRef",
  "incDec",
  "assignExpr",
  "bin",
  "unary",
  "libCall",
  "bytesIntrinsic",
  "intrinsic",
  "arrIntrinsic",
  "call",
  "new",
  "virtualCall",
  "assign",
  "fieldSet",
  "recordSet",
  "arraySet",
  "bytesSet",
];

/** Functions whose frame no stack capture can ever include: a capture runs
 * where an Error is created (by the program or by a throwing runtime
 * operation), and these functions only perform operations from a fixed
 * list that never create one and only call functions of the same kind.
 * Their frames are therefore never observable and the emitter omits them,
 * which keeps small leaf methods and helpers free of the per-call frame
 * push in programs that read stacks. Recursive functions (the stack guard
 * throws RangeError), async and generator bodies, and every function of a
 * worker program keep their frames. */
export function captureFreeFunctions(
  mod: IrModule,
  stackChecks: ReadonlySet<string> | null,
  published: PublishedTypes | null,
  mayThrow?: ReadonlySet<string>,
  nodes?: IrNodeIndex,
  localFacts?: EmitLocalFactsCache,
): Set<string> {
  const free = new Set<string>();
  if (mod.workers === true) return free;
  const methodImpls = new Map<string, string[]>();
  const dispatch = new VirtualTargets(mod.classes ?? []);
  for (const cls of mod.classes ?? []) {
    for (const m of cls.methods ?? []) {
      let list = methodImpls.get(m);
      if (!list) methodImpls.set(m, (list = []));
      list.push(`%${cls.name}.${m}`);
    }
  }
  const tdzGlobals = new Set((mod.globals ?? []).filter((g) => g.tdz).map((g) => g.id));
  const disallowedScan = nodes?.scanExcept(CAPTURE_FREE_ALL_KINDS);
  const checkScan = nodes?.scan(CAPTURE_FREE_CHECK_KINDS);
  const callees = new Map<string, string[]>();
  const verifyCache = localFacts !== undefined && localFacts.verify;
  for (const fn of mod.functions) {
    if (fn.async === true || fn.generator !== undefined || stackChecks?.has(fn.name)) continue;
    const indexed = nodes !== undefined && nodes.nodeCount(fn) !== undefined;
    if (indexed && !nodes.lacksKinds(fn, disallowedScan!)) continue;
    // Remember CAPTURE_FREE_STMTS excludes tryCatch, so when !mayThrow.has(fn.name),
    // no operation in this body can throw (not even caught).
    const fnNoThrow = mayThrow !== undefined && !mayThrow.has(fn.name);
    let fnDigest: string | null = null;
    let verifyHit: ReturnType<EmitLocalFactsCache["getCaptureFree"]> = null;
    if (localFacts !== undefined) {
      fnDigest = functionDigestCached(fn);
      const hit = localFacts.getCaptureFree(fnDigest);
      if (
        hit !== null &&
        hit.fnNoThrow === fnNoThrow &&
        !(published !== null && hit.hasPublishedWrite)
      ) {
        if (verifyCache) {
          verifyHit = hit;
        } else {
          if (hit.ok) {
            let tdzHit = false;
            if (tdzGlobals.size > 0 && hit.globalRefs.length > 0) {
              for (let gi = 0; gi < hit.globalRefs.length; gi++) {
                if (tdzGlobals.has(hit.globalRefs[gi]!)) {
                  tdzHit = true;
                  break;
                }
              }
            }
            if (!tdzHit) callees.set(fn.name, [...hit.calls]);
          }
          continue;
        }
      }
    }
    let fnCacheable = localFacts !== undefined;
    let hasPublishedWrite = false;
    let publishedWriteHit = false;
    let tdzGlobalHit = false;
    const globalRefs: string[] | null = fnCacheable ? [] : null;
    let fnLocalIds: Set<string> | null = null;
    if (fnCacheable) {
      fnLocalIds = new Set<string>();
      for (let li = 0; li < fn.locals.length; li++) fnLocalIds.add(fn.locals[li]!.id);
      for (let pi = 0; pi < fn.params.length; pi++) fnLocalIds.add(fn.params[pi]!.localId);
      if (fn.captures !== undefined) {
        for (let ci = 0; ci < fn.captures.length; ci++) fnLocalIds.add(fn.captures[ci]!.localId);
      }
      if (fn.classCaptures !== undefined) {
        for (let ci = 0; ci < fn.classCaptures.length; ci++)
          fnLocalIds.add(fn.classCaptures[ci]!.localId);
      }
    }
    const fnTdzLocals = new Set<string>();
    for (let li = 0; li < fn.locals.length; li++) {
      const l = fn.locals[li]!;
      if (l.tdz) fnTdzLocals.add(l.id);
    }
    const calls: string[] = [];
    const bigint = (e: IrExpr): boolean => e.type.kind === "bigint";
    const checkExpr = (e: IrExpr): boolean => {
      if (!CAPTURE_FREE_EXPRS.has(e.kind)) return false;
      switch (e.kind) {
        case "varRef":
        case "incDec":
        case "assignExpr":
          if (fnTdzLocals.has(e.localId)) return false;
          if (globalRefs !== null && (e.localId.startsWith("%g.") || !fnLocalIds!.has(e.localId))) {
            globalRefs.push(e.localId);
          }
          if (tdzGlobals.has(e.localId)) {
            if (fnCacheable) tdzGlobalHit = true;
            else return false;
          }
          break;
        case "bin":
          // BigInt division and remainder by zero throw RangeError unless proven non-throwing.
          if (!fnNoThrow && (bigint(e) || bigint(e.left) || bigint(e.right))) return false;
          break;
        case "unary":
          if (!fnNoThrow && (bigint(e) || bigint(e.operand))) return false;
          break;
        case "libCall":
          // Pure math functions and (in proven non-throwing bodies) bounded
          // BigInt operations neither throw nor construct an Error nor call back.
          if (e.fn.startsWith("math.") && !MAY_THROW_LIB_FNS.has(e.fn)) break;
          if (fnNoThrow && BOUNDED_BIGINT_LIB_CALLS.has(e.fn)) break;
          return false;
        case "bytesIntrinsic":
          // Bounded TypedArray/DataView/Buffer reads & writes that cannot throw
          // never construct an Error or call back into script code.
          if (
            BOUNDED_BYTES_METHODS.has(e.method) &&
            (!MAY_THROW_BYTES_METHODS.has(e.method) || fnNoThrow)
          )
            break;
          if (fnNoThrow && byteNumberAccess(e) !== null) break;
          return false;
        case "intrinsic":
          if (
            e.name === "experimental.popcnt32" ||
            e.name === "experimental.ctz32" ||
            e.name === "experimental.popcnt64" ||
            e.name === "experimental.ctz64" ||
            e.name === "experimental.probeEnabled" ||
            e.name === "experimental.probeFire" ||
            e.name === "experimental.pointerSize" ||
            e.name === "experimental.wasmMemorySize" ||
            e.name === "experimental.wasmMemoryGrow"
          )
            break;
          return false;
        case "arrIntrinsic": {
          // Methods that cannot throw, over numbers, booleans or strings
          // (no element conversion can run program code) and without a
          // callback argument.
          const elem = e.receiver.type.kind === "array" ? e.receiver.type.elem.kind : null;
          if (
            MAY_THROW_ARR_METHODS.has(e.method) ||
            (elem !== "f64" && elem !== "bool" && elem !== "string") ||
            e.args.some((arg) => arg.type.kind === "func")
          )
            return false;
          break;
        }
        case "call":
          calls.push(e.callee);
          break;
        case "new":
          calls.push(`%${e.className}.constructor`);
          break;
        case "virtualCall": {
          fnCacheable = false;
          const resolved = dispatch.targets(e.className, e.method);
          const impls =
            resolved !== null && e.targets !== undefined
              ? e.targets.map((c) => `%${c}.${e.method}`)
              : (resolved ?? methodImpls.get(e.method));
          if (impls === undefined) return false;
          calls.push(...impls);
          break;
        }
      }
      return true;
    };
    const checkStmt = (s: IrStmt): boolean => {
      if (!CAPTURE_FREE_STMTS.has(s.kind)) return false;
      if (s.kind === "assign") {
        if (fnTdzLocals.has(s.localId)) return false;
        if (globalRefs !== null && (s.localId.startsWith("%g.") || !fnLocalIds!.has(s.localId))) {
          globalRefs.push(s.localId);
        }
        if (tdzGlobals.has(s.localId)) {
          if (fnCacheable) tdzGlobalHit = true;
          else return false;
        }
      }
      if (s.kind === "fieldSet" || s.kind === "recordSet" || s.kind === "arraySet") {
        hasPublishedWrite = true;
      }
      if (published !== null && writesPublished(published, s)) {
        if (fnCacheable) publishedWriteHit = true;
        else return false;
      }
      return true;
    };
    let baseOk = true;
    if (indexed) {
      eachNodeOfKinds(fn, checkScan, (node, isStmt) => {
        if (!(isStmt ? checkStmt(node as IrStmt) : checkExpr(node as IrExpr))) {
          baseOk = false;
          return false;
        }
        return true;
      });
    } else {
      const expr = (e: IrExpr): boolean => checkExpr(e) && everyExprChild(e, expr, stmt);
      const stmt = (s: IrStmt): boolean => checkStmt(s) && everyStmtChild(s, expr, stmt);
      for (let bi = 0; bi < fn.body.length; bi++) {
        if (!stmt(fn.body[bi]!)) {
          baseOk = false;
          break;
        }
      }
    }
    const finalOk = baseOk && !tdzGlobalHit && !publishedWriteHit;
    if (verifyHit !== null) {
      let cachedFinalOk = verifyHit.ok;
      if (cachedFinalOk && tdzGlobals.size > 0 && verifyHit.globalRefs.length > 0) {
        for (let gi = 0; gi < verifyHit.globalRefs.length; gi++) {
          if (tdzGlobals.has(verifyHit.globalRefs[gi]!)) {
            cachedFinalOk = false;
            break;
          }
        }
      }
      const cachedCalls = new Set(verifyHit.calls);
      const freshCalls = new Set(calls);
      const callsEqual =
        !finalOk ||
        (cachedCalls.size === freshCalls.size && [...cachedCalls].every((c) => freshCalls.has(c)));
      if (cachedFinalOk !== finalOk || !callsEqual) {
        throw new Error(
          `emit-local-facts captureFree verify mismatch in ${fn.name}: cached=${cachedFinalOk} fresh=${finalOk}`,
        );
      }
    } else if (fnCacheable && localFacts !== undefined && fnDigest !== null) {
      const dedupGlobals =
        baseOk && globalRefs!.length > 1 ? [...new Set(globalRefs)] : baseOk ? globalRefs! : [];
      const dedupCalls = baseOk && calls.length > 1 ? [...new Set(calls)] : baseOk ? calls : [];
      localFacts.setCaptureFree(fnDigest, {
        fnNoThrow,
        ok: baseOk,
        hasPublishedWrite,
        globalRefs: dedupGlobals,
        calls: dedupCalls,
      });
    }
    if (finalOk) callees.set(fn.name, calls);
  }
  // Drop candidates that call a function outside the set until none do.
  for (const name of callees.keys()) free.add(name);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, calls] of callees) {
      if (free.has(name) && !calls.every((callee) => free.has(callee))) {
        free.delete(name);
        changed = true;
      }
    }
  }
  return free;
}
