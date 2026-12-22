/* Lower proven-in-bounds byte-equality counted loops to @memcmp.
 *
 * When a counted `step === 1` loop only compares one byte from source A
 * against one byte from source B — where each source is either a proven
 * in-bounds `Uint8Array` / `Uint8ClampedArray` read (`emitter.bytesBounds`)
 * or a proven-ASCII in-bounds `string.charCodeAt` read (`emitter.bytesBounds`,
 * which excludes UTF-16 `unitsFast` copies) — with optional dead-on-ASCII
 * `>= 128` / `(c & ~0x7f) !== 0` guards, and returns a loop-invariant value
 * on mismatch, replacing the per-byte loop with a single `@memcmp` call
 * lets LLVM emit inline SIMD for constant lengths (e.g. 32-byte digests) and
 * vectorized libc `memcmp` for dynamic spans.
 */
import type { IrExpr, IrStmt } from "../../ir/ir.js";
import type { IntegerCountedForLoop } from "../../ir/integer-loops.js";
import { everyStmtList } from "../../ir/traverse.js";
import { emitCountedLoopLimit, emitCountedStart } from "./counted-loops.js";
import type { LlEmitter } from "./emitter.js";
import { emitBytesData } from "./expr-bytes.js";
import { exactInteger, widenInteger } from "./integer-values.js";

type ByteSource =
  | {
      kind: "bytes";
      receiver: IrExpr & { kind: "varRef" };
      base: IrExpr | null;
      offset: number;
    }
  | {
      kind: "asciiString";
      receiver: IrExpr & { kind: "varRef" };
      base: IrExpr | null;
      offset: number;
    };

interface ByteComparePlan {
  counted: IntegerCountedForLoop;
  left: ByteSource;
  right: ByteSource;
  mismatchReturn: IrStmt & { kind: "return" };
}

/** Unwrap `x | 0` or `0 | x` int32 identity coercions. */
function unwrapInt32Coercion(e: IrExpr): IrExpr {
  if (e.kind === "bin" && e.op === "|") {
    if (e.right.kind === "numLit" && e.right.value === 0) return unwrapInt32Coercion(e.left);
    if (e.left.kind === "numLit" && e.left.value === 0) return unwrapInt32Coercion(e.right);
  }
  return e;
}

/** Whether `e` mentions `localId` anywhere. */
function exprUsesLocal(e: IrExpr, localId: string): boolean {
  let found = false;
  const walkExpr = (node: IrExpr): boolean => {
    if (found) return false;
    if (
      (node.kind === "varRef" || node.kind === "assignExpr" || node.kind === "incDec") &&
      node.localId === localId
    ) {
      found = true;
      return false;
    }
    return true;
  };
  everyStmtList([{ kind: "exprStmt", expr: e, loc: e.loc }], {
    stmt: () => !found,
    expr: walkExpr,
  });
  return found;
}

/** Whether `e` is a pure loop-invariant expression with no writes/calls/counter refs. */
function isInvariantIndexBase(e: IrExpr, counterId: string): boolean {
  if (e.kind === "numLit") return Number.isSafeInteger(e.value) && !Object.is(e.value, -0);
  if (e.kind === "varRef") return e.localId !== counterId;
  if (e.kind === "bin" && (e.op === "+" || e.op === "-" || e.op === "|")) {
    return isInvariantIndexBase(e.left, counterId) && isInvariantIndexBase(e.right, counterId);
  }
  return false;
}

/** Parse `counter`, `counter + base`, `base + counter`, or `(base + counter) | 0`. */
function matchCounterPlusBase(
  rawIndex: IrExpr,
  counterId: string,
): { base: IrExpr | null; offset: number } | null {
  const index = unwrapInt32Coercion(rawIndex);
  if (index.kind === "varRef" && index.localId === counterId) {
    return { base: null, offset: 0 };
  }
  if (index.kind === "bin" && index.op === "+") {
    const l = unwrapInt32Coercion(index.left);
    const r = unwrapInt32Coercion(index.right);
    if (l.kind === "varRef" && l.localId === counterId) {
      if (r.kind === "numLit" && Number.isSafeInteger(r.value) && !Object.is(r.value, -0)) {
        return { base: null, offset: r.value };
      }
      if (isInvariantIndexBase(r, counterId)) return { base: r, offset: 0 };
    }
    if (r.kind === "varRef" && r.localId === counterId) {
      if (l.kind === "numLit" && Number.isSafeInteger(l.value) && !Object.is(l.value, -0)) {
        return { base: null, offset: l.value };
      }
      if (isInvariantIndexBase(l, counterId)) return { base: l, offset: 0 };
    }
  }
  return null;
}

function matchByteSource(
  emitter: LlEmitter,
  raw: IrExpr,
  counterId: string,
  temps: ReadonlyMap<string, ByteSource>,
): ByteSource | null {
  const e = unwrapInt32Coercion(raw);
  if (e.kind === "varRef") {
    return temps.get(e.localId) ?? null;
  }
  if (
    e.kind === "bytesIntrinsic" &&
    e.method === "get" &&
    e.args.length === 1 &&
    e.receiver.kind === "varRef" &&
    e.receiver.type.kind === "bytes" &&
    (e.receiver.type.elem === "u8" || e.receiver.type.elem === "u8c") &&
    emitter.bytesBounds.has(e)
  ) {
    // In worker programs, skip potentially shared views unless proven thread-owned.
    if (emitter.mod.workers && !emitter.bytesOwned.has(e)) return null;
    const idx = matchCounterPlusBase(e.args[0]!, counterId);
    if (idx === null) return null;
    return { kind: "bytes", receiver: e.receiver, base: idx.base, offset: idx.offset };
  }
  if (
    e.kind === "strIntrinsic" &&
    e.method === "charCodeAt" &&
    e.args.length === 1 &&
    e.receiver.kind === "varRef" &&
    emitter.bytesBounds.has(e) &&
    !emitter.stringUnitReads.has(e)
  ) {
    const idx = matchCounterPlusBase(e.args[0]!, counterId);
    if (idx === null) return null;
    return { kind: "asciiString", receiver: e.receiver, base: idx.base, offset: idx.offset };
  }
  return null;
}

function isNumIsNaNCall(e: IrExpr, localId: string): boolean {
  return (
    e.kind === "libCall" &&
    e.fn === "num.isNaN" &&
    e.args.length === 1 &&
    e.args[0]!.kind === "varRef" &&
    e.args[0]!.localId === localId
  );
}

/** Match `a !== b`, `!(a === b)`, or the `invalidNaN` equality `seqExpr`
 * emitted for `u8[i] !== u8[j]` (since proven in-bounds reads are never NaN). */
function matchByteNotEqual(
  emitter: LlEmitter,
  cond: IrExpr,
  counterId: string,
  temps: ReadonlyMap<string, ByteSource>,
): { left: ByteSource; right: ByteSource } | null {
  if (cond.kind === "bin" && cond.op === "!==") {
    const left = matchByteSource(emitter, cond.left, counterId, temps);
    const right = matchByteSource(emitter, cond.right, counterId, temps);
    if (left !== null && right !== null) return { left, right };
    return null;
  }
  if (
    cond.kind === "unary" &&
    cond.op === "!" &&
    cond.operand.kind === "bin" &&
    cond.operand.op === "==="
  ) {
    const left = matchByteSource(emitter, cond.operand.left, counterId, temps);
    const right = matchByteSource(emitter, cond.operand.right, counterId, temps);
    if (left !== null && right !== null) return { left, right };
    return null;
  }
  if (cond.kind === "seqExpr" && cond.stmts.length === 2) {
    const s0 = cond.stmts[0]!;
    const s1 = cond.stmts[1]!;
    if (s0.kind !== "varDecl" || s0.init === null || s1.kind !== "varDecl" || s1.init === null) {
      return null;
    }
    const left = matchByteSource(emitter, s0.init, counterId, temps);
    const right = matchByteSource(emitter, s1.init, counterId, temps);
    if (left === null || right === null) return null;
    const res = cond.result;
    if (
      res.kind === "logical" &&
      res.op === "&&" &&
      res.left.kind === "bin" &&
      res.left.op === "!==" &&
      res.left.left.kind === "varRef" &&
      res.left.left.localId === s0.localId &&
      res.left.right.kind === "varRef" &&
      res.left.right.localId === s1.localId &&
      res.right.kind === "unary" &&
      res.right.op === "!" &&
      res.right.operand.kind === "logical" &&
      res.right.operand.op === "&&" &&
      isNumIsNaNCall(res.right.operand.left, s0.localId) &&
      isNumIsNaNCall(res.right.operand.right, s1.localId)
    ) {
      return { left, right };
    }
  }
  return null;
}

/** Match simple `a !== b` or `!(a === b)` for ASCII guard expressions. */
function matchSimpleNotEqual(cond: IrExpr): { left: IrExpr; right: IrExpr } | null {
  if (cond.kind === "bin" && cond.op === "!==") {
    return { left: cond.left, right: cond.right };
  }
  if (
    cond.kind === "unary" &&
    cond.op === "!" &&
    cond.operand.kind === "bin" &&
    cond.operand.op === "==="
  ) {
    return { left: cond.operand.left, right: cond.operand.right };
  }
  return null;
}

/** True when `cond` is guaranteed false for every integer `v` in `[0, 127]`. */
function isAlwaysFalseForAscii(cond: IrExpr, asciiLocals: ReadonlySet<string>): boolean {
  if (cond.kind === "logical" && cond.op === "||") {
    return (
      isAlwaysFalseForAscii(cond.left, asciiLocals) &&
      isAlwaysFalseForAscii(cond.right, asciiLocals)
    );
  }
  const checkMaskZero = (expr: IrExpr, zero: IrExpr): boolean => {
    if (zero.kind !== "numLit" || zero.value !== 0) return false;
    const l = unwrapInt32Coercion(expr);
    if (l.kind !== "bin" || l.op !== "&") return false;
    const checkMask = (a: IrExpr, b: IrExpr): boolean => {
      if (a.kind !== "varRef" || !asciiLocals.has(a.localId)) return false;
      let mask: number | null = null;
      if (b.kind === "numLit") mask = b.value | 0;
      else if (b.kind === "unary" && b.op === "~" && b.operand.kind === "numLit") {
        mask = ~b.operand.value | 0;
      }
      return mask !== null && (mask & 0x7f) === 0;
    };
    return (
      checkMask(unwrapInt32Coercion(l.left), l.right) ||
      checkMask(unwrapInt32Coercion(l.right), l.left)
    );
  };
  const neq = matchSimpleNotEqual(cond);
  if (neq !== null) {
    if (checkMaskZero(neq.left, neq.right) || checkMaskZero(neq.right, neq.left)) return true;
  }
  if (cond.kind !== "bin") return false;
  const { op, left, right } = cond;
  if (op === ">" && checkMaskZero(left, right)) return true;
  const l = unwrapInt32Coercion(left);
  const r = unwrapInt32Coercion(right);
  if (l.kind === "varRef" && asciiLocals.has(l.localId) && r.kind === "numLit") {
    if (op === ">=" && r.value >= 128) return true;
    if (op === ">" && r.value >= 127) return true;
    if (op === "<" && r.value <= 0) return true;
    if (op === "<=" && r.value < 0) return true;
  }
  if (r.kind === "varRef" && asciiLocals.has(r.localId) && l.kind === "numLit") {
    if (op === "<=" && l.value >= 128) return true;
    if (op === "<" && l.value >= 127) return true;
    if (op === ">" && l.value <= 0) return true;
    if (op === ">=" && l.value < 0) return true;
  }
  return false;
}

/** True when `localId` is never referenced outside `loop` in `fnBody`. */
function counterDeadOutsideLoop(
  fnBody: IrStmt[],
  loop: IrStmt,
  localId: string,
): boolean {
  let usedOutside = false;
  const walkStmt = (s: IrStmt): boolean => {
    if (usedOutside) return false;
    if (s === loop) return false;
    if (
      (s.kind === "assign" || s.kind === "varDecl" || s.kind === "forOf") &&
      s.localId === localId
    ) {
      usedOutside = true;
      return false;
    }
    return true;
  };
  const walkExpr = (e: IrExpr): boolean => {
    if (usedOutside) return false;
    if (
      (e.kind === "varRef" || e.kind === "assignExpr" || e.kind === "incDec") &&
      e.localId === localId
    ) {
      usedOutside = true;
      return false;
    }
    return true;
  };
  everyStmtList(fnBody, { stmt: walkStmt, expr: walkExpr });
  return !usedOutside;
}

function unwrapSingleBlock(stmts: readonly IrStmt[]): readonly IrStmt[] {
  if (stmts.length === 1 && stmts[0]!.kind === "block") {
    return unwrapSingleBlock(stmts[0]!.body);
  }
  return stmts;
}

function matchByteCompareLoop(
  emitter: LlEmitter,
  s: IrStmt & { kind: "for" },
  counted: IntegerCountedForLoop,
): ByteComparePlan | null {
  if (counted.step !== 1 || counted.followers.length > 0) return null;
  if (emitter.debug !== null) return null;
  if (!counterDeadOutsideLoop(emitter.currentFunctionBody, s, counted.localId)) return null;

  const body = unwrapSingleBlock(s.body);
  if (body.length === 0 || body.length > 6) return null;

  const temps = new Map<string, ByteSource>();
  const asciiLocals = new Set<string>();
  let mismatchReturn: (IrStmt & { kind: "return" }) | null = null;
  let left: ByteSource | null = null;
  let right: ByteSource | null = null;

  for (let i = 0; i < body.length; i++) {
    const stmt = body[i]!;
    if (stmt.kind === "varDecl") {
      if (stmt.init === null) return null;
      const local = emitter.currentLocals.get(stmt.localId);
      if (!local || local.boxed || local.tdz) return null;
      const src = matchByteSource(emitter, stmt.init, counted.localId, temps);
      if (src === null) return null;
      temps.set(stmt.localId, src);
      if (src.kind === "asciiString") asciiLocals.add(stmt.localId);
      continue;
    }
    if (stmt.kind === "if" && stmt.else_ === null) {
      const thenBody = unwrapSingleBlock(stmt.then);
      if (thenBody.length !== 1 || thenBody[0]!.kind !== "return") return null;
      const retStmt = thenBody[0]!;
      // Dead-on-ASCII guard before the byte compare.
      if (i < body.length - 1) {
        if (!isAlwaysFalseForAscii(stmt.cond, asciiLocals)) return null;
        continue;
      }
      // Final statement: `if (lhs !== rhs) return <val>;`
      const cmp = matchByteNotEqual(emitter, stmt.cond, counted.localId, temps);
      if (cmp === null) return null;
      if (retStmt.value !== null && exprUsesLocal(retStmt.value, counted.localId)) return null;
      if (retStmt.value !== null) {
        for (const tempId of temps.keys()) {
          if (exprUsesLocal(retStmt.value, tempId)) return null;
        }
      }
      left = cmp.left;
      right = cmp.right;
      mismatchReturn = retStmt;
      continue;
    }
    return null;
  }

  if (left === null || right === null || mismatchReturn === null) return null;
  return { counted, left, right, mismatchReturn };
}

function emitSourceBasePtr(
  emitter: LlEmitter,
  source: ByteSource,
  startI64: string,
): string {
  const B = emitter.B;
  let dataPtr: string;
  if (source.kind === "bytes") {
    const header = emitter.bytesHeaders?.locals.get(source.receiver.localId);
    if (header !== undefined) {
      dataPtr = header.data;
    } else {
      const recv = emitter.emitReadReceiver(source.receiver);
      dataPtr = emitBytesData(emitter, recv.name);
    }
  } else {
    const recv = emitter.emitReadReceiver(source.receiver);
    dataPtr = B.tmp();
    B.line(`${dataPtr} = getelementptr inbounds %ScrStr, ptr ${recv.name}, i32 1`);
  }

  let idx = startI64;
  if (source.base !== null) {
    const baseVal = emitter.emitExpr(source.base);
    const baseInt = exactInteger(emitter, baseVal, source.base);
    let baseI64: string;
    if (baseInt !== null) {
      baseI64 = widenInteger(emitter, baseInt);
    } else {
      baseI64 = B.tmp();
      B.line(`${baseI64} = fptosi double ${baseVal.name} to i64`);
    }
    const sum = B.tmp();
    B.line(`${sum} = add i64 ${baseI64}, ${idx}`);
    idx = sum;
  }
  if (source.offset !== 0) {
    const sum = B.tmp();
    B.line(`${sum} = add i64 ${idx}, ${source.offset}`);
    idx = sum;
  }
  const ptr = B.tmp();
  B.line(`${ptr} = getelementptr inbounds i8, ptr ${dataPtr}, i64 ${idx}`);
  return ptr;
}

/** If `s` is a pure proven-in-bounds byte-equality counted loop, emit an
 * inline `@memcmp` call (jumping to `done` if equal, or executing the
 * mismatch `return` statement) and return `true`. */
export function tryEmitByteCompareLoop(
  emitter: LlEmitter,
  s: IrStmt & { kind: "for" },
  counted: IntegerCountedForLoop,
): boolean {
  const plan = matchByteCompareLoop(emitter, s, counted);
  if (plan === null) return false;

  const B = emitter.B;
  const start = emitCountedStart(emitter, plan.counted.start);
  const limit = emitCountedLoopLimit(emitter, plan.counted);
  const count = B.tmp();
  const hasWork = B.tmp();
  const runLabel = B.newLabel("bcmp.run");
  const mismatchLabel = B.newLabel("bcmp.mismatch");
  const doneLabel = B.newLabel("bcmp.done");

  B.line(`${count} = sub i64 ${limit}, ${start}`);
  B.line(`${hasWork} = icmp sgt i64 ${count}, 0`);
  B.condBr(hasWork, runLabel, doneLabel);

  B.startBlock(runLabel);
  const ptrL = emitSourceBasePtr(emitter, plan.left, start);
  const ptrR = emitSourceBasePtr(emitter, plan.right, start);
  const sz = emitter.sizeType;
  emitter.declare(`declare i32 @memcmp(ptr, ptr, ${sz})`);
  let lenArg = count;
  if (sz !== "i64") {
    lenArg = B.tmp();
    B.line(`${lenArg} = trunc i64 ${count} to ${sz}`);
  }
  const cmp = B.tmp();
  const ne = B.tmp();
  B.line(`${cmp} = call i32 @memcmp(ptr ${ptrL}, ptr ${ptrR}, ${sz} ${lenArg}) nounwind readonly`);
  B.line(`${ne} = icmp ne i32 ${cmp}, 0`);
  B.condBr(ne, mismatchLabel, doneLabel);

  B.startBlock(mismatchLabel);
  emitter.emitStmt(plan.mismatchReturn);

  B.startBlock(doneLabel);
  return true;
}
