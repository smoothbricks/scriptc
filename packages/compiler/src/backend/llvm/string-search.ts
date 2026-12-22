/* Inline lowering for common string prefix, suffix, includes, and indexOf checks.
 *
 * UTF-8 / WTF-8 strings store their bytes directly after the %ScrStr header.
 * Any literal without lone UTF-16 surrogates can never match half of a
 * surrogate pair (scr_needle_halves_pairs is false), so `startsWith(lit)` and
 * `endsWith(lit)` decide directly from byte length + little-endian word
 * compares (for <= 32 bytes) or `@memcmp`, with zero runtime call on every
 * string (ASCII or non-ASCII). Similarly, any single ASCII byte cannot appear
 * inside a multi-byte UTF-8 sequence, so `includes(asciiChar)` lowers directly
 * to `@memchr` on all strings, and `indexOf(asciiChar[, from])` lowers to
 * `@memchr` returning an exact `i64` index on proven-ASCII strings.
 */
import type { IrExpr } from "../../ir/ir.js";
import { wtf8Bytes } from "../literals.js";
import type { LlValue, LlvmEmitterContext } from "./expr-context.js";
import { exactInteger, widenInteger } from "./integer-values.js";
import { INLINE_LITERAL_BYTES, literalWords } from "./string-literal-equality.js";
import { emitStringAsciiFlag, emitStringByteLength } from "./string-reads.js";

export const STRING_STARTS_WITH_FAST_MARKER = "; uses @sc_str_starts_with_fast";
export const STRING_ENDS_WITH_FAST_MARKER = "; uses @sc_str_ends_with_fast";
export const STRING_STARTS_WITH_ASCII_MARKER = "; uses @sc_str_starts_with_ascii";
export const STRING_ENDS_WITH_ASCII_MARKER = "; uses @sc_str_ends_with_ascii";
export const STRING_INCLUDES_BYTE_MARKER = "; uses @sc_str_includes_byte";
export const STRING_INDEX_OF_BYTE_MARKER = "; uses @sc_str_index_of_byte";
export const STRING_INDEX_OF_BYTE_ASCII_MARKER = "; uses @sc_str_index_of_byte_ascii";

const COLD_SEARCH_ATTRS = "cold nocallback nounwind willreturn";

export function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= s.length) return true;
      const next = s.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function isAsciiLiteral(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function emitInlineLiteralWordMatch(
  host: LlvmEmitterContext,
  basePtr: string,
  bytes: Uint8Array,
): string {
  const B = host.B;
  const words = literalWords(bytes);
  if (words.length === 1) {
    const w = words[0]!;
    const ty = `i${w.bits}`;
    const v = B.tmp();
    const eq = B.tmp();
    B.line(`${v} = load ${ty}, ptr ${basePtr}, align 1`);
    B.line(`${eq} = icmp eq ${ty} ${v}, ${w.value}`);
    return eq;
  }
  let any = "";
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const ptr = i === 0 ? basePtr : B.tmp();
    if (i > 0) {
      B.line(`${ptr} = getelementptr inbounds i8, ptr ${basePtr}, i32 ${w.offset}`);
    }
    const ty = `i${w.bits}`;
    const v = B.tmp();
    const x = B.tmp();
    B.line(`${v} = load ${ty}, ptr ${ptr}, align 1`);
    B.line(`${x} = xor ${ty} ${v}, ${w.value}`);
    let wide = x;
    if (w.bits < 64) {
      wide = B.tmp();
      B.line(`${wide} = zext ${ty} ${x} to i64`);
    }
    if (any === "") {
      any = wide;
    } else {
      const next = B.tmp();
      B.line(`${next} = or i64 ${any}, ${wide}`);
      any = next;
    }
  }
  const eq = B.tmp();
  B.line(`${eq} = icmp eq i64 ${any}, 0`);
  return eq;
}

function emitLiteralPrefixOrSuffix(
  host: LlvmEmitterContext,
  receiverPtr: string,
  literal: string,
  isEndsWith: boolean,
  resultType: IrExpr["type"],
): LlValue {
  const bytes = wtf8Bytes(literal);
  if (bytes.length === 0) return { name: "1", type: resultType };

  const B = host.B;
  const sz = host.sizeType;
  const slot = B.slot();
  B.entryAllocas.push(`${slot} = alloca i1`);
  B.line(`store i1 false, ptr ${slot}`);

  const len = emitStringByteLength(host, receiverPtr);
  const ok = B.tmp();
  const matchLabel = B.newLabel(isEndsWith ? "strew.match" : "strsw.match");
  const doneLabel = B.newLabel(isEndsWith ? "strew.done" : "strsw.done");
  B.line(`${ok} = icmp uge ${sz} ${len}, ${bytes.length}`);
  B.condBr(ok, matchLabel, doneLabel);

  B.startBlock(matchLabel);
  const data = B.tmp();
  B.line(`${data} = getelementptr inbounds %ScrStr, ptr ${receiverPtr}, i32 1`);
  let base = data;
  if (isEndsWith) {
    const off = B.tmp();
    base = B.tmp();
    B.line(`${off} = sub nuw ${sz} ${len}, ${bytes.length}`);
    B.line(`${base} = getelementptr inbounds i8, ptr ${data}, ${sz} ${off}`);
  }
  let eq: string;
  if (bytes.length <= INLINE_LITERAL_BYTES) {
    eq = emitInlineLiteralWordMatch(host, base, bytes);
  } else {
    const litPtr = host.internLiteral(literal);
    const litData = B.tmp();
    const cmp = B.tmp();
    eq = B.tmp();
    host.declare(`declare i32 @memcmp(ptr, ptr, ${sz})`);
    B.line(`${litData} = getelementptr inbounds %ScrStr, ptr ${litPtr}, i32 1`);
    B.line(`${cmp} = call i32 @memcmp(ptr ${base}, ptr ${litData}, ${sz} ${bytes.length}) nounwind readonly`);
    B.line(`${eq} = icmp eq i32 ${cmp}, 0`);
  }
  B.line(`store i1 ${eq}, ptr ${slot}`);
  B.br(doneLabel);

  B.startBlock(doneLabel);
  const res = B.tmp();
  B.line(`${res} = load i1, ptr ${slot}`);
  return { name: res, type: resultType };
}

function emitAsciiLiteralStartsWithAt(
  host: LlvmEmitterContext,
  receiverPtr: string,
  literal: string,
  posValue: LlValue,
  posI64: string,
  resultType: IrExpr["type"],
  receiverProvenAscii: boolean,
): LlValue {
  const bytes = wtf8Bytes(literal);
  if (bytes.length === 0) return { name: "1", type: resultType };

  const B = host.B;
  const sz = host.sizeType;
  const slot = B.slot();
  B.entryAllocas.push(`${slot} = alloca i1`);
  B.line(`store i1 false, ptr ${slot}`);

  const matchLabel = B.newLabel("strsw.at.match");
  const doneLabel = B.newLabel("strsw.at.done");
  let slowLabel: string | null = null;
  if (!receiverProvenAscii) {
    const ascii = emitStringAsciiFlag(host, receiverPtr);
    const fastLabel = B.newLabel("strsw.at.fast");
    slowLabel = B.newLabel("strsw.at.slow");
    B.condBr(ascii, fastLabel, slowLabel);
    B.startBlock(fastLabel);
  }
  const len = emitStringByteLength(host, receiverPtr);
  let len64 = len;
  if (sz !== "i64") {
    len64 = B.tmp();
    B.line(`${len64} = zext ${sz} ${len} to i64`);
  }
  const neg = B.tmp();
  const clamped = B.tmp();
  const inRange = B.tmp();
  const rem = B.tmp();
  const enough = B.tmp();
  const ok = B.tmp();
  B.line(`${neg} = icmp sle i64 ${posI64}, 0`);
  B.line(`${clamped} = select i1 ${neg}, i64 0, i64 ${posI64}`);
  B.line(`${inRange} = icmp sle i64 ${clamped}, ${len64}`);
  B.line(`${rem} = sub nsw i64 ${len64}, ${clamped}`);
  B.line(`${enough} = icmp sge i64 ${rem}, ${bytes.length}`);
  B.line(`${ok} = and i1 ${inRange}, ${enough}`);
  B.condBr(ok, matchLabel, doneLabel);

  B.startBlock(matchLabel);
  const data = B.tmp();
  B.line(`${data} = getelementptr inbounds %ScrStr, ptr ${receiverPtr}, i32 1`);
  let clampedSz = clamped;
  if (sz !== "i64") {
    clampedSz = B.tmp();
    B.line(`${clampedSz} = trunc i64 ${clamped} to ${sz}`);
  }
  const base = B.tmp();
  B.line(`${base} = getelementptr inbounds i8, ptr ${data}, ${sz} ${clampedSz}`);
  const eq = emitInlineLiteralWordMatch(host, base, bytes);
  B.line(`store i1 ${eq}, ptr ${slot}`);
  B.br(doneLabel);

  if (slowLabel !== null) {
    B.startBlock(slowLabel);
    host.declare("declare zeroext i1 @scr_str_starts_with_from(ptr, ptr, double)");
    const litPtr = host.internLiteral(literal);
    const slowRes = B.tmp();
    B.line(
      `${slowRes} = call zeroext i1 @scr_str_starts_with_from(ptr ${receiverPtr}, ptr ${litPtr}, double ${posValue.name}) ${COLD_SEARCH_ATTRS}`,
    );
    B.line(`store i1 ${slowRes}, ptr ${slot}`);
    B.br(doneLabel);
  }

  B.startBlock(doneLabel);
  const res = B.tmp();
  B.line(`${res} = load i1, ptr ${slot}`);
  return { name: res, type: resultType };
}

/** Try to lower `startsWith`, `endsWith`, `includes`, or `indexOf` inline. */
export function tryEmitFastStringSearch(
  host: LlvmEmitterContext,
  e: IrExpr & { kind: "strIntrinsic" },
  r: LlValue,
  args: readonly LlValue[],
): LlValue | null {
  const B = host.B;
  const sz = host.sizeType;
  const needleExpr = e.args[0];
  const receiverProvenAscii =
    e.receiver.kind === "varRef" && host.provenAsciiStrings.has(e.receiver.localId);
  const needleProvenAscii =
    needleExpr?.kind === "varRef" && host.provenAsciiStrings.has(needleExpr.localId);

  if (e.method === "startsWith") {
    if (!e.args[1]) {
      if (needleExpr?.kind === "strLit" && !hasLoneSurrogate(needleExpr.value)) {
        return emitLiteralPrefixOrSuffix(host, r.name, needleExpr.value, false, e.type);
      }
      host.declare(`declare i32 @memcmp(ptr, ptr, ${sz})`);
      if (needleProvenAscii) {
        host.declare(STRING_STARTS_WITH_ASCII_MARKER);
        const t = B.tmp();
        B.line(`${t} = call zeroext i1 @sc_str_starts_with_ascii(ptr ${r.name}, ptr ${args[0]!.name})`);
        return { name: t, type: e.type };
      }
      host.declare("declare zeroext i1 @scr_str_starts_with(ptr, ptr)");
      host.declare(STRING_STARTS_WITH_FAST_MARKER);
      const t = B.tmp();
      B.line(`${t} = call zeroext i1 @sc_str_starts_with_fast(ptr ${r.name}, ptr ${args[0]!.name})`);
      return { name: t, type: e.type };
    }
    if (
      needleExpr?.kind === "strLit" &&
      isAsciiLiteral(needleExpr.value) &&
      needleExpr.value.length <= INLINE_LITERAL_BYTES
    ) {
      const posInt = exactInteger(host, args[1]!, e.args[1]);
      if (posInt !== null) {
        return emitAsciiLiteralStartsWithAt(
          host,
          r.name,
          needleExpr.value,
          args[1]!,
          widenInteger(host, posInt),
          e.type,
          receiverProvenAscii,
        );
      }
    }
    return null;
  }

  if (e.method === "endsWith" && !e.args[1]) {
    if (needleExpr?.kind === "strLit" && !hasLoneSurrogate(needleExpr.value)) {
      return emitLiteralPrefixOrSuffix(host, r.name, needleExpr.value, true, e.type);
    }
    host.declare(`declare i32 @memcmp(ptr, ptr, ${sz})`);
    if (needleProvenAscii) {
      host.declare(STRING_ENDS_WITH_ASCII_MARKER);
      const t = B.tmp();
      B.line(`${t} = call zeroext i1 @sc_str_ends_with_ascii(ptr ${r.name}, ptr ${args[0]!.name})`);
      return { name: t, type: e.type };
    }
    host.declare("declare zeroext i1 @scr_str_ends_with(ptr, ptr)");
    host.declare(STRING_ENDS_WITH_FAST_MARKER);
    const t = B.tmp();
    B.line(`${t} = call zeroext i1 @sc_str_ends_with_fast(ptr ${r.name}, ptr ${args[0]!.name})`);
    return { name: t, type: e.type };
  }

  if (e.method === "includes") {
    if (!e.args[1] && needleExpr?.kind === "strLit") {
      if (needleExpr.value.length === 0) return { name: "1", type: e.type };
      if (needleExpr.value.length === 1 && needleExpr.value.charCodeAt(0) <= 0x7f) {
        host.declare(`declare ptr @memchr(ptr, i32, ${sz})`);
        host.declare(STRING_INCLUDES_BYTE_MARKER);
        const t = B.tmp();
        B.line(
          `${t} = call zeroext i1 @sc_str_includes_byte(ptr ${r.name}, i32 ${needleExpr.value.charCodeAt(0)})`,
        );
        return { name: t, type: e.type };
      }
    }
    if (
      e.args[1] &&
      needleExpr?.kind === "strLit" &&
      needleExpr.value.length === 1 &&
      needleExpr.value.charCodeAt(0) <= 0x7f
    ) {
      const fromInt = exactInteger(host, args[1]!, e.args[1]);
      if (fromInt !== null) {
        const wide = widenInteger(host, fromInt);
        host.declare(`declare ptr @memchr(ptr, i32, ${sz})`);
        const idx = B.tmp();
        const found = B.tmp();
        if (receiverProvenAscii) {
          host.declare(STRING_INDEX_OF_BYTE_ASCII_MARKER);
          B.line(
            `${idx} = call i64 @sc_str_index_of_byte_ascii(ptr ${r.name}, i32 ${needleExpr.value.charCodeAt(0)}, i64 ${wide})`,
          );
        } else {
          host.declare("declare double @scr_str_index_of(ptr, ptr, double)");
          host.declare(STRING_INDEX_OF_BYTE_MARKER);
          B.line(
            `${idx} = call i64 @sc_str_index_of_byte(ptr ${r.name}, i32 ${needleExpr.value.charCodeAt(0)}, i64 ${wide}, ptr ${args[0]!.name})`,
          );
        }
        B.line(`${found} = icmp ne i64 ${idx}, -1`);
        return { name: found, type: e.type };
      }
    }
    return null;
  }

  if (e.method === "indexOf") {
    if (
      needleExpr?.kind === "strLit" &&
      needleExpr.value.length === 1 &&
      needleExpr.value.charCodeAt(0) <= 0x7f
    ) {
      let fromI64: string | null = "0";
      if (e.args[1]) {
        const fromInt = exactInteger(host, args[1]!, e.args[1]);
        fromI64 = fromInt !== null ? widenInteger(host, fromInt) : null;
      }
      if (fromI64 !== null) {
        host.declare(`declare ptr @memchr(ptr, i32, ${sz})`);
        const idx = B.tmp();
        const u32 = B.tmp();
        const fp = B.tmp();
        if (receiverProvenAscii) {
          host.declare(STRING_INDEX_OF_BYTE_ASCII_MARKER);
          B.line(
            `${idx} = call i64 @sc_str_index_of_byte_ascii(ptr ${r.name}, i32 ${needleExpr.value.charCodeAt(0)}, i64 ${fromI64})`,
          );
        } else {
          host.declare("declare double @scr_str_index_of(ptr, ptr, double)");
          host.declare(STRING_INDEX_OF_BYTE_MARKER);
          B.line(
            `${idx} = call i64 @sc_str_index_of_byte(ptr ${r.name}, i32 ${needleExpr.value.charCodeAt(0)}, i64 ${fromI64}, ptr ${args[0]!.name})`,
          );
        }
        B.line(`${u32} = trunc i64 ${idx} to i32`);
        B.line(`${fp} = sitofp i64 ${idx} to double`);
        return {
          name: fp,
          type: e.type,
          integer: { name: idx, type: "i64", signed: true, range: { min: -1, max: 2147483647 } },
          uint32: u32,
          ordered: "true",
        };
      }
    }
    return null;
  }

  return null;
}

/** Shared internal helper definitions emitted on demand via STRING_READ_HELPERS. */
export const STRING_SEARCH_HELPER_DEFS = [
  {
    decl: STRING_STARTS_WITH_FAST_MARKER,
    define: (sz: string, attrs: string): string[] => [
      `define internal zeroext i1 @sc_str_starts_with_fast(ptr %s, ptr %needle) inlinehint ${attrs} {`,
      `entry:`,
      `  %nw.p = getelementptr inbounds %ScrStr, ptr %needle, i32 0, i32 2`,
      `  %nw = load i32, ptr %nw.p`,
      `  %nascii = icmp slt i32 %nw, 0`,
      `  br i1 %nascii, label %fast, label %slow`,
      `fast:`,
      `  %nlen.p = getelementptr inbounds %ScrStr, ptr %needle, i32 0, i32 1`,
      `  %nlen = load ${sz}, ptr %nlen.p`,
      `  %nempty = icmp eq ${sz} %nlen, 0`,
      `  br i1 %nempty, label %yes, label %checklen`,
      `checklen:`,
      `  %slen.p = getelementptr inbounds %ScrStr, ptr %s, i32 0, i32 1`,
      `  %slen = load ${sz}, ptr %slen.p`,
      `  %fits = icmp ule ${sz} %nlen, %slen`,
      `  br i1 %fits, label %cmp, label %no`,
      `cmp:`,
      `  %sdata = getelementptr inbounds %ScrStr, ptr %s, i32 1`,
      `  %ndata = getelementptr inbounds %ScrStr, ptr %needle, i32 1`,
      `  %c = call i32 @memcmp(ptr %sdata, ptr %ndata, ${sz} %nlen) nounwind readonly`,
      `  %eq = icmp eq i32 %c, 0`,
      `  ret i1 %eq`,
      `yes:`,
      `  ret i1 true`,
      `no:`,
      `  ret i1 false`,
      `slow:`,
      `  %r = call zeroext i1 @scr_str_starts_with(ptr %s, ptr %needle) ${COLD_SEARCH_ATTRS}`,
      `  ret i1 %r`,
      `}`,
    ],
  },
  {
    decl: STRING_ENDS_WITH_FAST_MARKER,
    define: (sz: string, attrs: string): string[] => [
      `define internal zeroext i1 @sc_str_ends_with_fast(ptr %s, ptr %needle) inlinehint ${attrs} {`,
      `entry:`,
      `  %nw.p = getelementptr inbounds %ScrStr, ptr %needle, i32 0, i32 2`,
      `  %nw = load i32, ptr %nw.p`,
      `  %nascii = icmp slt i32 %nw, 0`,
      `  br i1 %nascii, label %fast, label %slow`,
      `fast:`,
      `  %nlen.p = getelementptr inbounds %ScrStr, ptr %needle, i32 0, i32 1`,
      `  %nlen = load ${sz}, ptr %nlen.p`,
      `  %nempty = icmp eq ${sz} %nlen, 0`,
      `  br i1 %nempty, label %yes, label %checklen`,
      `checklen:`,
      `  %slen.p = getelementptr inbounds %ScrStr, ptr %s, i32 0, i32 1`,
      `  %slen = load ${sz}, ptr %slen.p`,
      `  %fits = icmp ule ${sz} %nlen, %slen`,
      `  br i1 %fits, label %cmp, label %no`,
      `cmp:`,
      `  %sdata = getelementptr inbounds %ScrStr, ptr %s, i32 1`,
      `  %off = sub nuw ${sz} %slen, %nlen`,
      `  %sbase = getelementptr inbounds i8, ptr %sdata, ${sz} %off`,
      `  %ndata = getelementptr inbounds %ScrStr, ptr %needle, i32 1`,
      `  %c = call i32 @memcmp(ptr %sbase, ptr %ndata, ${sz} %nlen) nounwind readonly`,
      `  %eq = icmp eq i32 %c, 0`,
      `  ret i1 %eq`,
      `yes:`,
      `  ret i1 true`,
      `no:`,
      `  ret i1 false`,
      `slow:`,
      `  %r = call zeroext i1 @scr_str_ends_with(ptr %s, ptr %needle) ${COLD_SEARCH_ATTRS}`,
      `  ret i1 %r`,
      `}`,
    ],
  },
  {
    decl: STRING_INCLUDES_BYTE_MARKER,
    define: (sz: string, attrs: string): string[] => [
      `define internal zeroext i1 @sc_str_includes_byte(ptr %s, i32 %byte) inlinehint ${attrs} {`,
      `entry:`,
      `  %len.p = getelementptr inbounds %ScrStr, ptr %s, i32 0, i32 1`,
      `  %len = load ${sz}, ptr %len.p`,
      `  %empty = icmp eq ${sz} %len, 0`,
      `  br i1 %empty, label %no, label %scan`,
      `scan:`,
      `  %data = getelementptr inbounds %ScrStr, ptr %s, i32 1`,
      `  %hit = call ptr @memchr(ptr %data, i32 %byte, ${sz} %len) nounwind readonly`,
      `  %found = icmp ne ptr %hit, null`,
      `  ret i1 %found`,
      `no:`,
      `  ret i1 false`,
      `}`,
    ],
  },
  {
    decl: STRING_INDEX_OF_BYTE_MARKER,
    define: (sz: string, attrs: string): string[] => [
      `define internal i64 @sc_str_index_of_byte(ptr %s, i32 %byte, i64 %from, ptr %lit) inlinehint ${attrs} {`,
      `entry:`,
      `  %w.p = getelementptr inbounds %ScrStr, ptr %s, i32 0, i32 2`,
      `  %w = load i32, ptr %w.p`,
      `  %ascii = icmp slt i32 %w, 0`,
      `  br i1 %ascii, label %fast, label %slow`,
      `fast:`,
      `  %len.p = getelementptr inbounds %ScrStr, ptr %s, i32 0, i32 1`,
      `  %len = load ${sz}, ptr %len.p`,
      ...(sz === "i64" ? [] : [`  %len64 = zext ${sz} %len to i64`]),
      `  %neg = icmp sle i64 %from, 0`,
      `  %clamped = select i1 %neg, i64 0, i64 %from`,
      `  %oob = icmp sge i64 %clamped, ${sz === "i64" ? "%len" : "%len64"}`,
      `  br i1 %oob, label %miss, label %scan`,
      `scan:`,
      `  %data = getelementptr inbounds %ScrStr, ptr %s, i32 1`,
      `  %rem64 = sub nsw i64 ${sz === "i64" ? "%len" : "%len64"}, %clamped`,
      ...(sz === "i64"
        ? [
            `  %start = getelementptr inbounds i8, ptr %data, i64 %clamped`,
            `  %hit = call ptr @memchr(ptr %start, i32 %byte, i64 %rem64) nounwind readonly`,
          ]
        : [
            `  %clamped32 = trunc i64 %clamped to i32`,
            `  %rem32 = trunc i64 %rem64 to i32`,
            `  %start = getelementptr inbounds i8, ptr %data, i32 %clamped32`,
            `  %hit = call ptr @memchr(ptr %start, i32 %byte, i32 %rem32) nounwind readonly`,
          ]),
      `  %found = icmp ne ptr %hit, null`,
      `  br i1 %found, label %hitbb, label %miss`,
      `hitbb:`,
      `  %hi = ptrtoint ptr %hit to ${sz}`,
      `  %di = ptrtoint ptr %data to ${sz}`,
      `  %off = sub nuw ${sz} %hi, %di`,
      ...(sz === "i64" ? [`  ret i64 %off`] : [`  %off64 = zext i32 %off to i64`, `  ret i64 %off64`]),
      `miss:`,
      `  ret i64 -1`,
      `slow:`,
      `  %fd = sitofp i64 %from to double`,
      `  %r = call double @scr_str_index_of(ptr %s, ptr %lit, double %fd) ${COLD_SEARCH_ATTRS}`,
      `  %ri = fptosi double %r to i64`,
      `  ret i64 %ri`,
      `}`,
    ],
  },
  {
    decl: STRING_STARTS_WITH_ASCII_MARKER,
    define: (sz: string, attrs: string): string[] => [
      `define internal zeroext i1 @sc_str_starts_with_ascii(ptr %s, ptr %needle) inlinehint ${attrs} {`,
      `entry:`,
      `  %nlen.p = getelementptr inbounds %ScrStr, ptr %needle, i32 0, i32 1`,
      `  %nlen = load ${sz}, ptr %nlen.p`,
      `  %nempty = icmp eq ${sz} %nlen, 0`,
      `  br i1 %nempty, label %yes, label %checklen`,
      `checklen:`,
      `  %slen.p = getelementptr inbounds %ScrStr, ptr %s, i32 0, i32 1`,
      `  %slen = load ${sz}, ptr %slen.p`,
      `  %fits = icmp ule ${sz} %nlen, %slen`,
      `  br i1 %fits, label %cmp, label %no`,
      `cmp:`,
      `  %sdata = getelementptr inbounds %ScrStr, ptr %s, i32 1`,
      `  %ndata = getelementptr inbounds %ScrStr, ptr %needle, i32 1`,
      `  %c = call i32 @memcmp(ptr %sdata, ptr %ndata, ${sz} %nlen) nounwind readonly`,
      `  %eq = icmp eq i32 %c, 0`,
      `  ret i1 %eq`,
      `yes:`,
      `  ret i1 true`,
      `no:`,
      `  ret i1 false`,
      `}`,
    ],
  },
  {
    decl: STRING_ENDS_WITH_ASCII_MARKER,
    define: (sz: string, attrs: string): string[] => [
      `define internal zeroext i1 @sc_str_ends_with_ascii(ptr %s, ptr %needle) inlinehint ${attrs} {`,
      `entry:`,
      `  %nlen.p = getelementptr inbounds %ScrStr, ptr %needle, i32 0, i32 1`,
      `  %nlen = load ${sz}, ptr %nlen.p`,
      `  %nempty = icmp eq ${sz} %nlen, 0`,
      `  br i1 %nempty, label %yes, label %checklen`,
      `checklen:`,
      `  %slen.p = getelementptr inbounds %ScrStr, ptr %s, i32 0, i32 1`,
      `  %slen = load ${sz}, ptr %slen.p`,
      `  %fits = icmp ule ${sz} %nlen, %slen`,
      `  br i1 %fits, label %cmp, label %no`,
      `cmp:`,
      `  %sdata = getelementptr inbounds %ScrStr, ptr %s, i32 1`,
      `  %off = sub nuw ${sz} %slen, %nlen`,
      `  %sbase = getelementptr inbounds i8, ptr %sdata, ${sz} %off`,
      `  %ndata = getelementptr inbounds %ScrStr, ptr %needle, i32 1`,
      `  %c = call i32 @memcmp(ptr %sbase, ptr %ndata, ${sz} %nlen) nounwind readonly`,
      `  %eq = icmp eq i32 %c, 0`,
      `  ret i1 %eq`,
      `yes:`,
      `  ret i1 true`,
      `no:`,
      `  ret i1 false`,
      `}`,
    ],
  },
  {
    decl: STRING_INDEX_OF_BYTE_ASCII_MARKER,
    define: (sz: string, attrs: string): string[] => [
      `define internal i64 @sc_str_index_of_byte_ascii(ptr %s, i32 %byte, i64 %from) inlinehint ${attrs} {`,
      `entry:`,
      `  %len.p = getelementptr inbounds %ScrStr, ptr %s, i32 0, i32 1`,
      `  %len = load ${sz}, ptr %len.p`,
      ...(sz === "i64" ? [] : [`  %len64 = zext ${sz} %len to i64`]),
      `  %neg = icmp sle i64 %from, 0`,
      `  %clamped = select i1 %neg, i64 0, i64 %from`,
      `  %oob = icmp sge i64 %clamped, ${sz === "i64" ? "%len" : "%len64"}`,
      `  br i1 %oob, label %miss, label %scan`,
      `scan:`,
      `  %data = getelementptr inbounds %ScrStr, ptr %s, i32 1`,
      `  %rem64 = sub nsw i64 ${sz === "i64" ? "%len" : "%len64"}, %clamped`,
      ...(sz === "i64"
        ? [
            `  %start = getelementptr inbounds i8, ptr %data, i64 %clamped`,
            `  %hit = call ptr @memchr(ptr %start, i32 %byte, i64 %rem64) nounwind readonly`,
          ]
        : [
            `  %clamped32 = trunc i64 %clamped to i32`,
            `  %rem32 = trunc i64 %rem64 to i32`,
            `  %start = getelementptr inbounds i8, ptr %data, i32 %clamped32`,
            `  %hit = call ptr @memchr(ptr %start, i32 %byte, i32 %rem32) nounwind readonly`,
          ]),
      `  %found = icmp ne ptr %hit, null`,
      `  br i1 %found, label %hitbb, label %miss`,
      `hitbb:`,
      `  %hi = ptrtoint ptr %hit to ${sz}`,
      `  %di = ptrtoint ptr %data to ${sz}`,
      `  %off = sub nuw ${sz} %hi, %di`,
      ...(sz === "i64" ? [`  ret i64 %off`] : [`  %off64 = zext i32 %off to i64`, `  ret i64 %off64`]),
      `miss:`,
      `  ret i64 -1`,
      `}`,
    ],
  },
] as const;
