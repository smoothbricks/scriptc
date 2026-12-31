import { preservesDynTest } from "./checked-value-lifetimes.js";
import { isStableReceiverOperand } from "../../ir/analysis.js";
import {
  isRefCounted,
  type IrArrIntrinsicMethod,
  type IrClassDef,
  type IrExpr,
  type IrFunction,
  type IrStmt,
} from "../../ir/ir.js";
import { eachNodeOfKinds, type IrNodeIndex, lacksKinds } from "../../ir/node-index.js";
import { everyExprChild, everyStmtChild, everyStmtList } from "../../ir/traverse.js";

/** Expression and statement kinds that always preserve edges and add no
 * callee dependencies (no call/virtualCall). */
const ALWAYS_PRESERVING_KINDS: ReadonlySet<string> = new Set([
  "numLit",
  "boolLit",
  "strLit",
  "unitLit",
  "constCell",
  "varRef",
  "bin",
  "unary",
  "incDec",
  "toBool",
  "logical",
  "nullish",
  "ternary",
  "seqExpr",
  "fieldGet",
  "recordGet",
  "unionNarrow",
  "unionIsTag",
  "unionWrap",
  "unionRetype",
  "arrayRetype",
  "downcast",
  "upcast",
  "instanceOf",
  "strConcat",
  "strEq",
  "strCmp",
  "arrayGet",
  "arrayHas",
  "arrayState",
  "unionEq",
  "unionFuncEq",
  "dynScalarEq",
  "caughtTest",
  "caughtNarrow",
  "caughtCheck",
  "classRef",
  "optChain",
  "chainRecv",
  "varDecl",
  "exprStmt",
  "return",
  "throw",
  "runtimeFence",
  "if",
  "for",
  "forOf",
  "while",
  "doWhile",
  "block",
  "switch",
  "break",
  "continue",
  "bytesSet",
]);
import { functionDigestCached } from "../../ir/codec.js";
import { borrowsStringInputs } from "./string-lifetimes.js";
import { borrowsMapReadInputs } from "./map-read-lifetimes.js";
import { byteNumberAccess } from "../../ir/byte-numbers.js";
import { VirtualTargets } from "../../ir/virtual-targets.js";
import type { EmitLocalFactsCache } from "./emit-local-facts.js";

type Call = IrExpr & { kind: "call" };
type VirtualCall = IrExpr & { kind: "virtualCall" };

/** These native operations may update lastIndex and allocate results, but
 * never invoke user code or remove an existing reference edge. Results own
 * their payloads independently. Callback replacement uses a different IR. */
export function preservesRegexInputs(method: string): boolean {
  switch (method) {
    case "test":
    case "exec":
    case "execGroups":
    case "execSpans":
    case "matchGroups":
    case "match":
    case "search":
    case "matchAll":
    case "matchAllCaptures":
    case "replace":
    case "replaceAll":
    case "split":
    case "source":
    case "flags":
    case "lastIndex":
    case "toString":
      return true;
    default:
      return false;
  }
}

/** Array operations that never release an element or run user code: reads,
 * copies into fresh arrays, and appends (an append retains the new element
 * and may move the slot storage, but every element stays referenced).
 * Removals (pop, shift, splice), truncation and overwrites are absent. */
const EDGE_PRESERVING_ARRAY_METHODS: ReadonlySet<IrArrIntrinsicMethod> = new Set([
  "length",
  "getNumber",
  "indexEq",
  "indexOf",
  "includes",
  "nextPresent",
  "join",
  "slice",
  "concatSpread",
  "toReversed",
  "push",
  "pushSpread",
]);

function expressionPreservesEdges(
  e: IrExpr,
  call: (value: Call) => boolean,
  privateLocals?: ReadonlySet<string>,
  virtualCall?: (value: VirtualCall) => boolean,
): boolean {
  switch (e.kind) {
    case "numLit":
    case "boolLit":
    case "strLit":
    case "unitLit":
    case "constCell":
    case "varRef":
    case "bin":
    case "unary":
    case "incDec":
    case "toBool":
    case "logical":
    case "nullish":
    case "ternary":
    case "seqExpr":
    case "fieldGet":
    case "recordGet":
    case "unionNarrow":
    case "unionIsTag":
    case "unionWrap":
    case "unionRetype":
    case "arrayRetype":
    case "downcast":
    case "upcast":
    case "instanceOf":
    case "strConcat":
    case "strEq":
    case "strCmp":
    case "arrayGet":
    case "arrayHas":
    case "arrayState":
    case "unionEq":
    case "unionFuncEq":
    case "dynScalarEq":
    case "caughtTest":
    case "caughtNarrow":
    case "caughtCheck":
    // An immortal class object, or a fresh one retaining captured boxes.
    case "classRef":
    // A chain evaluates its receiver and body (checked as children); its
    // bound receiver is a read.
    case "optChain":
    case "chainRecv":
      return true;
    // Formatting a primitive allocates a string and runs no user code.
    case "toString":
      return (
        e.operand.type.kind === "f64" ||
        e.operand.type.kind === "bool" ||
        e.operand.type.kind === "string"
      );
    case "virtualCall":
      return virtualCall?.(e) ?? false;
    // A module binding's TDZ check reads its initialization flag and may
    // throw; it never touches a reference.
    case "intrinsic":
      return e.name === "module.tdzCheck";
    case "dynTest":
      return preservesDynTest(e.test);
    case "assignExpr":
      return !isRefCounted(e.type) || privateLocals?.has(e.localId) === true;
    case "strIntrinsic":
      return borrowsStringInputs(e.method);
    case "regexIntrinsic":
      return preservesRegexInputs(e.method);
    case "mapIntrinsic":
    case "setIntrinsic":
      return borrowsMapReadInputs(e);
    case "libCall":
      // The typed-message constructor only allocates an error and retains
      // its message. The checked options constructor may invoke user code.
      // Math functions take numbers (the spread forms only read an array).
      return (
        e.fn === "error.new" ||
        e.fn === "error.nodeThrow" ||
        e.fn.startsWith("math.") ||
        // Atomic read-modify-write on an integer typed array (a shared id
        // counter): numbers only, no callback.
        e.fn === "atomics.op" ||
        // Class brand tests compare a capsule's key; they run no user code.
        e.fn === "dyn.typedRefKeyIs" ||
        e.fn === "dyn.typedRefIs" ||
        e.fn === "dyn.typedRefBrandIs" ||
        e.fn === "arrayBuffer.is" ||
        e.fn === "sharedArrayBuffer.is" ||
        e.fn === "arrayBuffer.isView" ||
        e.fn === "dyn.dataViewIs" ||
        e.fn === "dyn.classHash" ||
        e.fn === "dyn.classCase" ||
        e.fn === "dyn.classValueHash" ||
        // jsval conversions (ir/jsval.ts) answer as the dyn forms they
        // replace: moving a value between dyn and jsval reads it, and a
        // number, boolean or string crosses like its dynFrom box.
        e.fn === "js.fromDyn" ||
        e.fn === "js.toDyn" ||
        e.fn === "js.fromF64" ||
        e.fn === "js.fromBool" ||
        e.fn === "js.fromStr" ||
        isStableReceiverOperand(e, "")
      );
    // An exact capsule's instance is one load (and a retain when owned).
    case "dynCheck":
      return e.exact === true;
    // Boxing a scalar or the undefined/null value allocates (or returns an
    // immortal value) and runs no user code.
    case "dynFrom":
      return (
        e.value.kind === "unitLit" ||
        e.value.type.kind === "f64" ||
        e.value.type.kind === "bool" ||
        e.value.type.kind === "string"
      );
    case "call":
      return call(e);
    case "arrIntrinsic":
      return EDGE_PRESERVING_ARRAY_METHODS.has(e.method);
    // A fresh array retains its elements. Spreads keep the conservative
    // answer (an iterable spread may run an iterator).
    case "arrayLit":
      return e.spreads === undefined || e.spreads.length === 0;
    case "bytesIntrinsic":
      return (
        e.method === "get" ||
        e.method === "indexOfElem" ||
        e.method === "lastIndexOfElem" ||
        e.method === "includesElem" ||
        e.method === "length" ||
        e.method === "byteLength" ||
        e.method === "byteOffset" ||
        byteNumberAccess(e) !== null
      );
    default:
      return false;
  }
}

function statementPreservesEdges(s: IrStmt, privateLocals?: ReadonlySet<string>): boolean {
  switch (s.kind) {
    case "varDecl":
    case "exprStmt":
    case "return":
    case "throw":
    // Throws a fresh Error with a constant message (an unreachable trap).
    case "runtimeFence":
    case "if":
    case "for":
    case "forOf":
    case "while":
    case "doWhile":
    case "block":
    case "switch":
    case "break":
    case "continue":
    case "bytesSet":
      return true;
    case "assign":
      return !isRefCounted(s.value.type) || privateLocals?.has(s.localId) === true;
    case "fieldSet":
    case "recordSet":
      return !isRefCounted(s.value.type);
    default:
      return false;
  }
}

/** Reference preservation is weaker than purity: scalar writes, allocation
 * and throwing are allowed. Caller owners and their reference edges must
 * survive until the consuming operation; callee-local rebinding is private.
 * Unknown calls, externally visible reference writes,
 * callbacks and suspension stay conservative, including inside recursion.
 * Facts belong to one finalized module, never serialized or reused after a
 * transform. Scan bodies once and propagate rejections through reverse edges. */
export interface ReferenceEffectsSnapshot {
  readonly functions: Set<string>;
  readonly virtualTargets: VirtualTargets | null;
}

export class ReferenceEffects {
  functions = new Set<string>();
  private readonly expressions = new Map<IrExpr, boolean>();

  private virtualTargets: VirtualTargets | null;

  constructor(
    functions: ReadonlyMap<string, IrFunction> | null,
    private readonly intrinsicCall: (call: Call) => boolean,
    classes?: readonly IrClassDef[],
    nodes?: IrNodeIndex,
    snapshot?: ReferenceEffectsSnapshot,
    localFacts?: EmitLocalFactsCache,
    isOptionalArrayReadCallee?: (callee: string) => boolean,
  ) {
    if (snapshot !== undefined) {
      this.functions = snapshot.functions;
      this.virtualTargets = snapshot.virtualTargets?.cloneForWorker() ?? null;
      return;
    }
    this.virtualTargets = classes ? new VirtualTargets(classes) : null;
    if (functions === null) return;
    const callers = new Map<string, Set<string>>();
    const unsafe: string[] = [];
    const dependOn = (callee: string, caller: string): boolean => {
      if (!functions.has(callee)) return false;
      let incoming = callers.get(callee);
      if (!incoming) callers.set(callee, (incoming = new Set()));
      incoming.add(caller);
      return true;
    };
    const checkScan = nodes?.scanExcept(ALWAYS_PRESERVING_KINDS);
    const verifyCache = localFacts !== undefined && localFacts.verify;
    for (const fn of functions.values()) {
      if (fn.async || fn.generator || fn.captures || fn.classCaptures) {
        unsafe.push(fn.name);
        continue;
      }
      if (lacksKinds(fn, checkScan)) {
        this.functions.add(fn.name);
        continue;
      }
      let fnDigest: string | null = null;
      let verifyHit: ReturnType<EmitLocalFactsCache["getRefEffects"]> = null;
      if (localFacts !== undefined) {
        fnDigest = functionDigestCached(fn);
        const hit = localFacts.getRefEffects(fnDigest);
        if (hit !== null) {
          let hasOptReadCallee = false;
          if (hit.safe && isOptionalArrayReadCallee !== undefined) {
            for (let ci = 0; ci < hit.callees.length; ci++) {
              if (isOptionalArrayReadCallee(hit.callees[ci]!)) {
                hasOptReadCallee = true;
                break;
              }
            }
          }
          if (!hasOptReadCallee) {
            if (verifyCache) {
              verifyHit = hit;
            } else if (!hit.safe) {
              unsafe.push(fn.name);
              continue;
            } else {
              let ok = true;
              for (let ci = 0; ci < hit.callees.length; ci++) {
                if (!dependOn(hit.callees[ci]!, fn.name)) {
                  ok = false;
                  break;
                }
              }
              if (ok) {
                for (let vi = 0; vi < hit.virtuals.length; vi++) {
                  const v = hit.virtuals[vi]!;
                  const sep = v.indexOf("\0");
                  const cls = v.slice(0, sep);
                  const method = v.slice(sep + 1);
                  const targets = this.virtualTargets?.targets(cls, method);
                  if (targets === undefined || targets === null) {
                    ok = false;
                    break;
                  }
                  for (let ti = 0; ti < targets.length; ti++) {
                    if (!dependOn(targets[ti]!, fn.name)) {
                      ok = false;
                      break;
                    }
                  }
                  if (!ok) break;
                }
              }
              if (ok) this.functions.add(fn.name);
              else unsafe.push(fn.name);
              continue;
            }
          }
        }
      }
      // Rebinding a callee's unboxed local cannot replace the caller's
      // owner. The same write in a later caller operand still must reject
      // borrowing, so these facts apply only while summarizing this body.
      const privateLocals = new Set(
        fn.locals.filter((local) => !local.boxed).map((local) => local.id),
      );
      let safe = true;
      let rejectedByExternalDep = false;
      let fnCacheable = localFacts !== undefined;
      const rawCallees: string[] | null = fnCacheable ? [] : null;
      const rawVirtuals: string[] | null = fnCacheable ? [] : null;
      eachNodeOfKinds(fn, checkScan, (node, statement) => {
        if (statement) {
          if (!statementPreservesEdges(node as IrStmt, privateLocals)) {
            safe = false;
            return false;
          }
          return true;
        }
        const ok = expressionPreservesEdges(
          node as IrExpr,
          (call) => {
            if (intrinsicCall(call)) {
              fnCacheable = false;
              return true;
            }
            if (rawCallees !== null) rawCallees.push(call.callee);
            const depOk = dependOn(call.callee, fn.name);
            if (!depOk) rejectedByExternalDep = true;
            return depOk;
          },
          privateLocals,
          // Every reachable implementation must preserve edges; the
          // dispatch itself passes owned arguments that callees release.
          (call) => {
            if (rawVirtuals !== null) rawVirtuals.push(`${call.className}\0${call.method}`);
            const depOk =
              this.virtualTargets
                ?.targets(call.className, call.method)
                ?.every((target) => dependOn(target, fn.name)) ?? false;
            if (!depOk) rejectedByExternalDep = true;
            return depOk;
          },
        );
        if (!ok) {
          safe = false;
          return false;
        }
        return true;
      });
      if (verifyHit !== null) {
        let cachedSafe = verifyHit.safe;
        if (cachedSafe) {
          for (let ci = 0; ci < verifyHit.callees.length; ci++) {
            if (!functions.has(verifyHit.callees[ci]!)) {
              cachedSafe = false;
              break;
            }
          }
        }
        if (cachedSafe) {
          for (let vi = 0; vi < verifyHit.virtuals.length; vi++) {
            const v = verifyHit.virtuals[vi]!;
            const sep = v.indexOf("\0");
            const targets = this.virtualTargets?.targets(v.slice(0, sep), v.slice(sep + 1));
            if (
              targets === undefined ||
              targets === null ||
              !targets.every((t) => functions.has(t))
            ) {
              cachedSafe = false;
              break;
            }
          }
        }
        if (cachedSafe !== safe) {
          throw new Error(
            `emit-local-facts refEffects verify mismatch in ${fn.name}: cached=${cachedSafe} fresh=${safe}`,
          );
        }
      } else if (
        fnCacheable &&
        localFacts !== undefined &&
        fnDigest !== null &&
        (safe || !rejectedByExternalDep)
      ) {
        localFacts.setRefEffects(fnDigest, {
          safe,
          callees:
            safe && rawCallees!.length > 1 ? [...new Set(rawCallees)] : safe ? rawCallees! : [],
          virtuals:
            safe && rawVirtuals!.length > 1 ? [...new Set(rawVirtuals)] : safe ? rawVirtuals! : [],
        });
      }
      if (safe) this.functions.add(fn.name);
      else unsafe.push(fn.name);
    }
    for (let i = 0; i < unsafe.length; i++) {
      const incoming = callers.get(unsafe[i]!);
      if (!incoming) continue;
      for (const caller of incoming) {
        if (this.functions.delete(caller)) unsafe.push(caller);
      }
    }
  }

  /** Plain-data read-only snapshot (zero closures, safe for `scr_pin`). */
  snapshotForWorker(): ReferenceEffectsSnapshot {
    return {
      functions: this.functions,
      virtualTargets: this.virtualTargets?.cloneForWorker() ?? null,
    };
  }

  preserves(value: IrExpr): boolean {
    const known = this.expressions.get(value);
    if (known !== undefined) return known;
    const expr = (node: IrExpr): boolean => this.preserves(node);
    const stmt = (node: IrStmt): boolean =>
      statementPreservesEdges(node) && everyStmtChild(node, expr, stmt);
    const result =
      expressionPreservesEdges(
        value,
        (call) => this.intrinsicCall(call) || this.functions.has(call.callee),
        undefined,
        (call) => this.virtualPreserves(call),
      ) && everyExprChild(value, expr, stmt);
    this.expressions.set(value, result);
    return result;
  }

  virtualPreserves(call: VirtualCall): boolean {
    return (
      this.virtualTargets
        ?.targets(call.className, call.method)
        ?.every((target) => this.functions.has(target)) ?? false
    );
  }

  preservesScope(body: IrStmt[]): boolean {
    return everyStmtList(body, {
      stmt: (stmt) => statementPreservesEdges(stmt),
      expr: (expr) => this.preserves(expr),
    });
  }
}
