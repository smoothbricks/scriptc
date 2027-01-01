/* Symbol-only folding of instruction-identical function bodies in a module's
 * emitted LLVM text.
 *
 * A generic instantiation is lowered once per concrete type, and its nested
 * closures are lifted once per instantiation. When two instances' types have
 * the same field layout, their bodies are the same instruction stream apart
 * from the symbols they name: the per-shape rnew/release/retain helpers, the
 * lifted closures, their environment descriptors, and (for record types with
 * identical layouts) the struct types themselves. LLVM's MergeFunctions and
 * the linker's ICF do not merge such bodies, because parameters and
 * relocations differ.
 *
 * This pass merges them after the module text is emitted: it proves two
 * definitions equal by a bisimulation (a consistent one-to-one mapping between
 * the symbols they name, with every mapped pair's own definition equal in
 * turn), keeps one definition per class, and rewrites every reference to the
 * kept name. No body changes: it gains no parameter or descriptor, no callee
 * becomes indirect, and no header, closure, runtime or ABI layout moves. A
 * folded body runs the exact instructions its members ran.
 *
 * The pass never merges:
 * - externally visible definitions (the exported surface keeps its symbols),
 * - mutable globals (their identity and contents can change independently);
 *   the one exception is a record shape's emitted cycle-collector descriptor,
 *   whose only differing word is the per-shape statistics kind, which scr_rc.h
 *   documents as safe to share, and whose id word the runtime fills in;
 * - definitions in a section (the start-up tier's placement and the profile
 *   layout name their symbols) or with "scriptc-fallback" placement,
 * - debug builds, whose per-function metadata is not part of the proof.
 *
 * Apart from generic instances and their lifted closures, only the record
 * shape helpers they call may be folded: class and runtime helpers keep their
 * own identities. Record types compare by their field lists, which fully
 * determine layout: a struct whose fields are a prefix of another's places the
 * common fields at the same offsets and with the same types, so the bodies
 * that index them fold when the instructions agree. Record views and tagged
 * shapes are not special-cased: their bodies fold only when they are
 * instruction-identical, which is exactly when sharing is sound.
 */
import { parallelWorkersAvailable, runWorkerBytes, runWorkerU32 } from "./parallel-workers.js";
import { type TextPart, isFileTextPart, releaseTextParts, textOfPart } from "../../text-parts.js";

type EntityKind = "function" | "global" | "type";

interface Entity {
  readonly kind: EntityKind;
  readonly name: string;
  /** The definition's first character in the module text. */
  readonly start: number;
  /** One past the definition's last character. */
  readonly end: number;
  /** The first character of the name, after its `@`/`%` sigil. */
  readonly nameStart: number;
  /** One past the name. */
  readonly nameEnd: number;
  /** A function's first line ends here (the body starts after it). */
  readonly headerEnd: number;
  /** Whether the definition may join a fold class. */
  readonly foldable: boolean;
  /** A function's coarse key, symbol names reduced to their sigils. */
  key: number;
}

/** A symbol reference, `@name` or `%name`, in a definition's text. */
interface Token {
  readonly sigil: "@" | "%";
  readonly name: string;
}

/** One piece of a tokenized text: a literal run or a symbol reference. */
type Segment = { readonly literal: string } | Token;

/** A mapped pair, member symbol to representative symbol, as `@name`/`%name`. */
type Pair = readonly [string, string, boolean];

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** Whether `code` may continue an LLVM symbol name. */
const IS_NAME_CODE = new Uint8Array(128);
for (let c = 48; c <= 57; c++) IS_NAME_CODE[c] = 1;
for (let c = 65; c <= 90; c++) IS_NAME_CODE[c] = 1;
for (let c = 97; c <= 122; c++) IS_NAME_CODE[c] = 1;
IS_NAME_CODE[45] = 1; // -
IS_NAME_CODE[36] = 1; // $
IS_NAME_CODE[46] = 1; // .
IS_NAME_CODE[95] = 1; // _

function isNameCode(code: number): boolean {
  return code < 128 && IS_NAME_CODE[code] === 1;
}

/**
 * The end of the double-quoted LLVM string literal whose opening quote is at
 * `at`, bounded by the next quote or newline. LLVM IR escapes quotes inside
 * literals as `\22`, so the next `"` closes it.
 */
function stringEnd(text: string, at: number): number {
  const close = text.indexOf('"', at + 1);
  const nl = text.indexOf("\n", at + 1);
  if (close >= 0 && (nl < 0 || close < nl)) return close + 1;
  return nl < 0 ? text.length : nl;
}

/**
 * The end of the `; ...` LLVM comment starting at `at` (at the newline or end
 * of text).
 */
function commentEnd(text: string, at: number): number {
  const nl = text.indexOf("\n", at + 1);
  return nl < 0 ? text.length : nl;
}

/**
 * Whether `text[at]` opens a double-quoted LLVM string literal (including
 * `c"..."`, attribute values, section names, and metadata strings).
 */
function isStringQuote(text: string, at: number): boolean {
  return text.charCodeAt(at) === 34;
}

/** The end of the name starting at `at`, a character after a sigil. */
function nameEndIn(text: string, at: number): number {
  let end = at;
  while (end < text.length && isNameCode(text.charCodeAt(end))) end++;
  return end;
}

/** Splits `text` into literal runs and symbol references. A `c"..."` string
 * literal is a literal run: bytes inside it are not symbol references. */
function segments(text: string): Segment[] {
  const out: Segment[] = [];
  let literal = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 59 /* ; */) {
      i = commentEnd(text, i) - 1;
      continue;
    }
    if (isStringQuote(text, i)) {
      i = stringEnd(text, i) - 1;
      continue;
    }
    const code = text.charCodeAt(i);
    if ((code === 64 /* @ */ || code === 37) /* % */ && i + 1 < text.length) {
      let end = i + 1;
      if (!isNameCode(text.charCodeAt(end))) continue;
      while (end < text.length && isNameCode(text.charCodeAt(end))) end++;
      if (i > literal) out.push({ literal: text.slice(literal, i) });
      out.push({ sigil: code === 64 ? "@" : "%", name: text.slice(i + 1, end) });
      literal = end;
      i = end - 1;
    }
  }
  if (literal < text.length) out.push({ literal: text.slice(literal) });
  return out;
}

/** `text` with its first unquoted `;` comment removed (LLVM comments run to
 * the end of the line; every caller passes a single line). */
function stripComment(text: string): string {
  for (let i = 0; i < text.length; i++) {
    if (isStringQuote(text, i)) {
      i = stringEnd(text, i) - 1;
      continue;
    }
    if (text.charCodeAt(i) === 59 /* ; */) return text.slice(0, i);
  }
  return text;
}

/** Feeds `text`'s characters into `hash`, replacing each symbol reference with
 * its sigil, so definitions that differ only in the names they use hash the
 * same. */
function feedNormalized(hash: number, text: string, from: number, to: number): number {
  let h = hash >>> 0;
  for (let i = from; i < to; i++) {
    const code = text.charCodeAt(i);
    if (code === 59 /* ; */) {
      const nl = text.indexOf("\n", i + 1);
      i = (nl < 0 || nl > to ? to : nl) - 1;
      continue;
    }
    if (code === 34 /* " */) {
      const close = text.indexOf('"', i + 1);
      const nl = text.indexOf("\n", i + 1);
      let end = close >= 0 && (nl < 0 || close < nl) ? close + 1 : nl < 0 ? text.length : nl;
      if (end > to) end = to;
      for (; i < end; i++) h = Math.imul(h ^ text.charCodeAt(i), FNV_PRIME) >>> 0;
      i--;
      continue;
    }
    if ((code === 64 || code === 37) && i + 1 < to) {
      const nc = text.charCodeAt(i + 1);
      if (nc < 128 && IS_NAME_CODE[nc] === 1) {
        h = Math.imul(h ^ code, FNV_PRIME) >>> 0;
        let end = i + 2;
        while (end < to) {
          const ec = text.charCodeAt(end);
          if (ec >= 128 || IS_NAME_CODE[ec] === 0) break;
          end++;
        }
        i = end - 1;
        continue;
      }
    }
    h = Math.imul(h ^ code, FNV_PRIME) >>> 0;
  }
  return h;
}

/** A function definition's coarse key: its header without its own name and
 * trailing comment, then its body, every symbol name reduced to its sigil. */
function coarseKey(text: string, entity: Entity): number {
  let hash = FNV_OFFSET;
  const header = stripComment(text.slice(entity.start, entity.headerEnd));
  const nameAt = Math.max(0, entity.nameStart - 1 - entity.start);
  const nameEnd = Math.min(header.length, entity.nameEnd - entity.start);
  hash = feedNormalized(hash, header, 0, nameAt);
  hash = feedNormalized(hash, header, nameEnd, header.length);
  return feedNormalized(hash, text, entity.headerEnd, entity.end);
}

function isAsciiWordByte(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95;
}

function hasWord(text: string, word: string): boolean {
  const wlen = word.length;
  let pos = text.indexOf(word);
  while (pos >= 0) {
    const beforeOk = pos === 0 || !isAsciiWordByte(text.charCodeAt(pos - 1));
    const afterIdx = pos + wlen;
    const afterOk = afterIdx >= text.length || !isAsciiWordByte(text.charCodeAt(afterIdx));
    if (beforeOk && afterOk) return true;
    pos = text.indexOf(word, pos + 1);
  }
  return false;
}

const OTHER_LINKAGE_WORDS = new Set([
  "external",
  "available_externally",
  "weak",
  "weak_odr",
  "linkonce",
  "linkonce_odr",
  "common",
  "appending",
  "extern_weak",
]);

const GLOBAL_EXCLUDED_WORDS = new Set([
  "external",
  "available_externally",
  "weak",
  "weak_odr",
  "linkonce",
  "linkonce_odr",
  "common",
  "appending",
  "extern_weak",
  "section",
  "comdat",
  "thread_local",
  "alias",
  "ifunc",
]);

function hasWordInSet(text: string, words: ReadonlySet<string>): boolean {
  const len = text.length;
  let i = 0;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (!isAsciiWordByte(ch)) {
      i++;
      continue;
    }
    const start = i;
    i++;
    while (i < len && isAsciiWordByte(text.charCodeAt(i))) i++;
    const wlen = i - start;
    if (wlen >= 4 && wlen <= 20 && words.has(text.slice(start, i))) return true;
  }
  return false;
}

function hasSectionAttr(header: string): boolean {
  let pos = header.indexOf("section");
  while (pos >= 0) {
    const beforeOk = pos === 0 || !isAsciiWordByte(header.charCodeAt(pos - 1));
    if (beforeOk) {
      let j = pos + 7;
      let sawSpace = false;
      while (j < header.length) {
        const c = header.charCodeAt(j);
        if (c === 32 || (c >= 9 && c <= 13)) {
          sawSpace = true;
          j++;
        } else {
          break;
        }
      }
      if (sawSpace && j < header.length && header.charCodeAt(j) === 34 /* " */) return true;
    }
    pos = header.indexOf("section", pos + 1);
  }
  return false;
}

function genericName(name: string): boolean {
  if (name.includes("_x25_")) return true;
  if (!name.startsWith("sc_r")) return false;
  return (
    name.startsWith("sc_rnew_") ||
    name.startsWith("sc_rretain_") ||
    name.startsWith("sc_rrelease_") ||
    name.startsWith("sc_rtrace_") ||
    name.startsWith("sc_rgcfree_") ||
    name.startsWith("sc_rclone_")
  );
}

function functionFoldable(header: string, name: string): boolean {
  if (!genericName(name)) return false;
  const paren = header.indexOf("(");
  const prefix = paren < 0 ? header : header.slice(0, paren);
  if (!hasWord(prefix, "internal") && !hasWord(prefix, "private")) return false;
  if (hasWordInSet(prefix, OTHER_LINKAGE_WORDS)) return false;
  return !hasSectionAttr(header) && !header.includes('"scriptc-fallback"');
}

function cycleTypeName(name: string): boolean {
  if (!name.startsWith("sc_rtrace_") || !name.endsWith(".cyctype")) return false;
  const end = name.length - 8; // ".cyctype".length
  if (end <= 10) return false; // "sc_rtrace_".length
  for (let i = 10; i < end; i++) {
    const c = name.charCodeAt(i);
    if (!((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57))) return false;
  }
  return true;
}

function globalFoldable(definition: string, name: string): boolean {
  const at = definition.indexOf("=");
  if (at < 0) return false;
  const rest = definition.slice(at + 1);
  if (cycleTypeName(name)) return hasWord(rest, "internal") && !hasWord(rest, "external");
  if (!hasWord(rest, "internal") && !hasWord(rest, "private")) return false;
  if (!hasWord(rest, "constant")) return false;
  if (hasWordInSet(rest, GLOBAL_EXCLUDED_WORDS)) return false;
  return true;
}

/** The index of the first `=`, ignoring `c"..."` string literals. */
function equalsAt(text: string): number {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 59 /* ; */) {
      i = commentEnd(text, i) - 1;
      continue;
    }
    if (isStringQuote(text, i)) {
      i = stringEnd(text, i) - 1;
      continue;
    }
    if (text.charCodeAt(i) === 61) return i;
  }
  return -1;
}

/** Net bracket depth of `text`, ignoring `c"..."` string literals. */
function bracketDepth(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 59 /* ; */) {
      i = commentEnd(text, i) - 1;
      continue;
    }
    if (isStringQuote(text, i)) {
      i = stringEnd(text, i) - 1;
      continue;
    }
    const code = text.charCodeAt(i);
    if (code === 123 || code === 91 || code === 40) depth++;
    else if (code === 125 || code === 93 || code === 41) depth--;
  }
  return depth;
}

/** Finds every definition in the module text. */
function scanDefinitions(text: string, computeKeys = true): Entity[] {
  const out: Entity[] = [];
  const len = text.length;
  let lineStart = 0;
  while (lineStart < len) {
    const ch = text.charCodeAt(lineStart);
    if (ch !== 100 /* d */ && ch !== 64 /* @ */ && ch !== 37 /* % */) {
      const nl = text.indexOf("\n", lineStart);
      if (nl < 0) break;
      lineStart = nl + 1;
      continue;
    }
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl < 0 ? len : nl;
    const next = nl < 0 ? len + 1 : nl + 1;
    const line = text.slice(lineStart, lineEnd);
    if (ch === 100 && line.startsWith("define ")) {
      const at = line.indexOf("@");
      if (at >= 0) {
        const end = nameEndIn(line, at + 1);
        const name = line.slice(at + 1, end);
        const foldable = functionFoldable(line, name);
        let bodyPos = next;
        let closeEnd = -1;
        while (bodyPos < len) {
          if (
            text.charCodeAt(bodyPos) === 125 /* } */ &&
            (bodyPos + 1 === len || text.charCodeAt(bodyPos + 1) === 10)
          ) {
            closeEnd = bodyPos + 1 === len ? len + 1 : bodyPos + 2;
            break;
          }
          const found = text.indexOf("\n}", bodyPos);
          if (found < 0) break;
          const afterBrace = found + 2;
          if (afterBrace === len || text.charCodeAt(afterBrace) === 10) {
            closeEnd = afterBrace === len ? len + 1 : afterBrace + 1;
            break;
          }
          bodyPos = afterBrace;
        }
        if (closeEnd >= 0) {
          const entity: Entity = {
            kind: "function",
            name,
            start: lineStart,
            end: closeEnd,
            nameStart: lineStart + at + 1,
            nameEnd: lineStart + end,
            headerEnd: lineEnd,
            foldable,
            key: 0,
          };
          if (foldable && computeKeys) entity.key = coarseKey(text, entity);
          out.push(entity);
          lineStart = closeEnd;
          continue;
        }
        break;
      }
      lineStart = next;
      continue;
    }
    if (line.startsWith("@") && equalsAt(line) >= 0) {
      const nameEnd = nameEndIn(text, lineStart + 1);
      // A constant's initializer may continue on later lines.
      let end = next;
      let depth = bracketDepth(line);
      while (depth > 0 && end < text.length) {
        const closed = text.indexOf("\n", end);
        const closedEnd = closed < 0 ? text.length : closed;
        depth += bracketDepth(text.slice(end, closedEnd));
        end = closed < 0 ? text.length + 1 : closed + 1;
      }
      out.push({
        kind: "global",
        name: text.slice(lineStart + 1, nameEnd),
        start: lineStart,
        end,
        nameStart: lineStart + 1,
        nameEnd,
        headerEnd: lineEnd,
        foldable: globalFoldable(text.slice(lineStart, end), text.slice(lineStart + 1, nameEnd)),
        key: 0,
      });
      lineStart = next;
      continue;
    }
    if (line.startsWith("%")) {
      const eq = equalsAt(line);
      if (eq > 0 && /^= type\b/.test(line.slice(eq).trimStart())) {
        const nameEnd = nameEndIn(text, lineStart + 1);
        out.push({
          kind: "type",
          name: text.slice(lineStart + 1, nameEnd),
          start: lineStart,
          end: next,
          nameStart: lineStart + 1,
          nameEnd,
          headerEnd: lineEnd,
          foldable: true,
          key: 0,
        });
      }
    }
    lineStart = next;
  }
  return out;
}

/** A consistent one-to-one mapping from a member's symbols to a
 * representative's, in the direction the proof walks. */
class SymbolMap {
  private readonly forward = new Map<string, string>();
  private readonly backward = new Map<string, string>();

  /** Maps `member` to `representative`, answering false when either is
   * already mapped differently. */
  add(member: string, representative: string): boolean {
    const mapped = this.forward.get(member);
    if (mapped !== undefined) return mapped === representative;
    const back = this.backward.get(representative);
    if (back !== undefined) return back === member;
    this.forward.set(member, representative);
    this.backward.set(representative, member);
    return true;
  }

  entries(): Pair[] {
    return [...this.forward].map(([member, representative]) => [member, representative, false]);
  }
}

interface Proof {
  readonly table: Map<string, Entity>;
  /** A definition's comparison text: its name and trailing comment removed. */
  definition(entry: Entity): string | null;
  /** A closure entry's JavaScript name and source text, by `@symbol`. Two
   * bodies may share code only when this program-visible identity matches:
   * the runtime looks a closure's name (and `toString` text) up by its entry
   * address, so merging entries with different names would rename values. */
  readonly identity: ReadonlyMap<string, string> | undefined;
  /** Function symbols whose entry address the program compares (function-view
   * adapters in `viewOf`, the jsval-entry and boxed-view box builders): their
   * identity is the address, so they never fold. */
  readonly addressObserved: ReadonlySet<string> | undefined;
  /** Each weak-only descriptor's weak-analysis trace, by `@descriptor`. The
   * descriptor does not reference it (the runtime's scr_weak_traces table
   * does), so the proof must compare it explicitly: two layouts may share a
   * descriptor — and with it one collector registry id, whose weak trace the
   * analysis caches — only when their weak traces are bisimilar. */
  readonly descriptorTraces: ReadonlyMap<string, string> | undefined;
}

/** A struct type's fields, or null when the text is not a literal struct.
 * Field offsets derive from these in order, so a struct whose field list is a
 * prefix of another's places the common fields at identical offsets. */
function structFields(definition: string): string[] | null {
  const open = definition.indexOf("{");
  if (open < 0) return null;
  const close = definition.lastIndexOf("}");
  if (close <= open + 1) return null;
  const inner = definition.slice(open + 1, close).trim();
  if (inner === "") return [];
  const fields: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < inner.length; i++) {
    const code = inner.charCodeAt(i);
    if (code === 123 || code === 91 || code === 40 || code === 60) depth++;
    else if (code === 125 || code === 93 || code === 41 || code === 62) depth--;
    else if (code === 44 && depth === 0) {
      fields.push(inner.slice(from, i).trim());
      from = i + 1;
    }
  }
  fields.push(inner.slice(from).trim());
  return fields;
}

/** Whether the type token at `index` is a struct field access
 * (`getelementptr %T, ptr %p, i64 0, i32 k`). Only there may a shorter
 * prefix-compatible struct stand in for a longer one: every other use — an
 * `alloca`, a `load`/`store` by value, a size or stride query, a parameter —
 * needs the whole type, including fields the shorter struct lacks. */
function fieldAccessAfter(segments: readonly Segment[], index: number): boolean {
  const pointer = segments[index + 1];
  if (pointer === undefined || !("literal" in pointer)) return false;
  const head = /^\s*,\s*ptr\s+/.exec(pointer.literal);
  if (head === null) return false;
  let rest = pointer.literal.slice(head[0].length);
  if (rest.trim() === "") {
    // The pointer is a symbol (`%local`, `@global`): a segment of its own.
    const name = segments[index + 2];
    const tail = segments[index + 3];
    if (name === undefined || "literal" in name) return false;
    if (tail === undefined || !("literal" in tail)) return false;
    rest = tail.literal;
  } else if (/^(?:null|\d+)\b/.test(rest.trimStart())) {
    rest = rest.trimStart().replace(/^(?:null|\d+)/, "");
  } else return false;
  return /^\s*,\s*i64\s+0,\s*i32\s+\d+/.test(rest);
}

/** Compares two texts under `map`, queueing every differing symbol pair whose
 * own definitions must be compared in turn. */
function compareTexts(
  a: string,
  b: string,
  proof: Proof,
  map: SymbolMap,
  work: Pair[],
  strict = false,
): boolean {
  const left = segments(a);
  const right = segments(b);
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const x = left[i]!;
    const y = right[i]!;
    const xl = "literal" in x;
    const yl = "literal" in y;
    if (xl || yl) {
      if (!xl || !yl || x.literal !== y.literal) return false;
      continue;
    }
    if (x.sigil !== y.sigil) return false;
    if (x.name === y.name) continue;
    const keyA = x.sigil + x.name;
    const keyB = y.sigil + y.name;
    const ea = proof.table.get(keyA);
    const eb = proof.table.get(keyB);
    if (ea === undefined || eb === undefined || ea.kind !== eb.kind) return false;
    if (!ea.foldable || !eb.foldable) return false;
    if (proof.addressObserved?.has(keyA) || proof.addressObserved?.has(keyB)) return false;
    if (x.sigil === "@") {
      const identityA = proof.identity?.get(keyA);
      const identityB = proof.identity?.get(keyB);
      if (identityA !== identityB) return false;
    }
    if (!map.add(keyA, keyB)) return false;
    // A shorter struct may stand in for a longer one only in a field access;
    // any other use needs the whole type.
    const exact = strict || !fieldAccessAfter(left, i) || !fieldAccessAfter(right, i);
    work.push([keyA, keyB, exact]);
  }
  return true;
}

/** The fields of the last top-level brace group of a global definition (its
 * initializer), split at its top-level commas, or null when there is none. */
function initializerFields(definition: string): string[] | null {
  const eq = definition.indexOf("=");
  if (eq < 0) return null;
  let depth = 0;
  let open = -1;
  let close = -1;
  for (let i = eq; i < definition.length; i++) {
    const code = definition.charCodeAt(i);
    if (code === 123) {
      depth++;
      if (depth === 1) open = i + 1;
    } else if (code === 125) {
      if (depth === 1 && open >= 0) close = i;
      depth--;
    }
  }
  if (open < 0 || close < open) return null;
  const inner = definition.slice(open, close).trim();
  if (inner === "") return [];
  const fields: string[] = [];
  let from = 0;
  let nested = 0;
  for (let at = 0; at < inner.length; at++) {
    const code = inner.charCodeAt(at);
    if (code === 123 || code === 91 || code === 40 || code === 60) nested++;
    else if (code === 125 || code === 93 || code === 41 || code === 62) nested--;
    else if (code === 44 && nested === 0) {
      fields.push(inner.slice(from, at).trim());
      from = at + 1;
    }
  }
  fields.push(inner.slice(from).trim());
  return fields;
}

const DEDUPE_VALUE_BODY =
  /^entry:\n  %dedupe = call [^\n]* @([.$A-Za-z0-9_-]+)\(([^\n]*)\)\n  ret [^\n]* %dedupe\n\}$/;
const DEDUPE_VOID_BODY = /^entry:\n  call void @([.$A-Za-z0-9_-]+)\(([^\n]*)\)\n  ret void\n\}$/;

/** Parameter list inside a define header's outer `(...)` (normalized without
 * its symbol name). */
function headerParamList(header: string): string | null {
  const open = header.indexOf("(");
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < header.length; i++) {
    const c = header.charCodeAt(i);
    if (c === 40 || c === 91 || c === 123 || c === 60) depth++;
    else if (c === 41 || c === 93 || c === 125 || c === 62) {
      depth--;
      if (depth === 0) return header.slice(open + 1, i).trim();
    }
  }
  return null;
}

/** If `text` (from `definitionText`) is a single-call forwarding wrapper
 * emitted by `function-dedupe.ts`, returns its normalized header (without
 * `alwaysinline`) and `@target`; otherwise null. */
function dedupeWrapperTarget(text: string): { header: string; target: string } | null {
  const nl = text.indexOf("\n");
  if (nl < 0) return null;
  const header = text.slice(0, nl);
  const body = text.slice(nl + 1).trimEnd();
  const match = DEDUPE_VALUE_BODY.exec(body) ?? DEDUPE_VOID_BODY.exec(body);
  if (match === null) return null;
  const params = headerParamList(header);
  if (params === null || params !== match[2]!.trim()) return null;
  return { header: header.replace(" alwaysinline", ""), target: `@${match[1]!}` };
}

/** Whether `wrapperText` is a `function-dedupe.ts` forwarding wrapper whose
 * target is `targetKey` and whose header matches `targetText`'s header (apart
 * from `alwaysinline`, which `function-dedupe.ts` strips on canonical bodies). */
function isDedupeWrapperFor(wrapperText: string, targetKey: string, targetText: string): boolean {
  const info = dedupeWrapperTarget(wrapperText);
  if (info === null || info.target !== targetKey) return false;
  const targetNl = targetText.indexOf("\n");
  if (targetNl < 0) return false;
  return info.header === targetText.slice(0, targetNl).replace(" alwaysinline", "");
}

/** Compares two definitions. Two record structs need only agree on their
 * common field prefix: an access the shorter struct's body could contain
 * indexes a field both have, at the same offset and with the same type (a GEP
 * past the shorter struct's last field would not have been valid IR there), so
 * the longer struct's extra fields can never be reached by the shared body. */
function compareDefinitions(
  ea: Entity,
  eb: Entity,
  proof: Proof,
  map: SymbolMap,
  work: Pair[],
  strict = false,
): boolean {
  if (ea.kind === "function" && proof.identity !== undefined) {
    // The definition's own symbol may be a closure entry whose name or source
    // text the runtime reports; its own name is not part of the compared text.
    if (proof.identity.get(keyOf(ea)) !== proof.identity.get(keyOf(eb))) return false;
  }
  if (
    ea.kind === "function" &&
    proof.addressObserved !== undefined &&
    (proof.addressObserved.has(keyOf(ea)) || proof.addressObserved.has(keyOf(eb)))
  )
    return false;
  const textA = proof.definition(ea);
  const textB = proof.definition(eb);
  if (textA === null || textB === null) return false;
  if (
    ea.kind === "global" &&
    eb.kind === "global" &&
    cycleTypeName(ea.name) &&
    cycleTypeName(eb.name)
  ) {
    const fieldsA = initializerFields(textA);
    const fieldsB = initializerFields(textB);
    // ScrCycType is { trace, free, kind, id }; anything else is not the
    // descriptor this proof understands.
    if (fieldsA === null || fieldsB === null || fieldsA.length !== 4 || fieldsB.length !== 4)
      return false;
    if (!fieldsA[2]!.startsWith("i32 ") || !fieldsB[2]!.startsWith("i32 ")) return false;
    for (let i = 0; i < fieldsA.length; i++) {
      // The kind word (index 2) is the per-shape statistics index.
      if (i === 2) continue;
      if (!compareTexts(fieldsA[i]!, fieldsB[i]!, proof, map, work)) return false;
    }
    // The weak analysis follows a per-descriptor trace the descriptor itself
    // does not name; a shared descriptor shares its collector registry id, so
    // both layouts must agree on that trace.
    const weakA = proof.descriptorTraces?.get(keyOf(ea));
    const weakB = proof.descriptorTraces?.get(keyOf(eb));
    if (weakA !== weakB) {
      if (weakA === undefined || weakB === undefined) return false;
      if (!map.add(weakA, weakB)) return false;
      work.push([weakA, weakB, false]);
    }
    return true;
  }
  if (ea.kind !== "type" || eb.kind !== "type") {
    if (
      ea.kind === "function" &&
      eb.kind === "function" &&
      (isDedupeWrapperFor(textA, keyOf(eb), textB) || isDedupeWrapperFor(textB, keyOf(ea), textA))
    )
      return true;
    return compareTexts(textA, textB, proof, map, work);
  }
  // A packed struct's fields sit at other offsets than a plain one's.
  if (textA.includes("<{") !== textB.includes("<{")) return false;
  const fieldsA = structFields(textA);
  const fieldsB = structFields(textB);
  if (fieldsA === null || fieldsB === null) return compareTexts(textA, textB, proof, map, work);
  // A longer struct may serve the shorter struct's body only in the top-level
  // case: every field of the shorter one must be a plain scalar or pointer, so
  // the extra trailing fields can neither be reached nor move an earlier field.
  // Below the top level (a field's own type, `strict`) the layouts must match
  // field for field.
  if (strict && fieldsA.length !== fieldsB.length) return false;
  if (fieldsA.length !== fieldsB.length) {
    const shorter = fieldsA.length < fieldsB.length ? fieldsA : fieldsB;
    if (shorter.some((field) => field.includes("%"))) return false;
  }
  const common = Math.min(fieldsA.length, fieldsB.length);
  for (let i = 0; i < common; i++)
    if (!compareTexts(fieldsA[i]!, fieldsB[i]!, proof, map, work, true)) return false;
  return true;
}

/** Proves `member`'s definition equal to `representative`'s, following every
 * differing symbol reference to its own definition. Answers the pairs proven
 * equal, or null when the definitions differ. */
function prove(member: Entity, representative: Entity, proof: Proof): Pair[] | null {
  const map = new SymbolMap();
  const work: Pair[] = [];
  if (!compareDefinitions(member, representative, proof, map, work)) return null;
  const seen = new Set<string>();
  while (work.length > 0) {
    const [a, b, strict] = work.pop()!;
    const id = `${a}\0${b}\0${strict ? "1" : "0"}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const ea = proof.table.get(a);
    const eb = proof.table.get(b);
    if (ea === undefined || eb === undefined) return null;
    if (!compareDefinitions(ea, eb, proof, map, work, strict)) return null;
  }
  return map.entries();
}

/** The text `entry` compares as: for a function its header without the
 * definition's own name and with its comment removed, then its body; for a
 * global or type, everything after its `=` with the trailing comment removed. */
function definitionText(text: string, entry: Entity): string | null {
  const source = text.slice(entry.start, entry.end);
  if (entry.kind !== "function") {
    const body = stripComment(source);
    const eq = equalsAt(body);
    return eq < 0 ? null : body.slice(eq);
  }
  const headerEnd = entry.headerEnd - entry.start;
  const header = stripComment(source.slice(0, headerEnd));
  const nameAt = entry.nameStart - 1 - entry.start;
  const nameEnd = entry.nameEnd - entry.start;
  const withoutName =
    nameEnd <= header.length && nameAt >= 0
      ? header.slice(0, nameAt) + header.slice(nameEnd)
      : header;
  const bodyAt = headerEnd + (source.charCodeAt(headerEnd) === 10 ? 1 : 0);
  return `${withoutName}\n${source.slice(bodyAt)}`;
}

/** A union-find over `@name`/`%name` symbols. */
class Classes {
  private readonly parent = new Map<string, string>();
  private readonly members = new Map<string, string[]>();

  find(key: string): string {
    let root = this.parent.get(key);
    if (root === undefined) {
      this.parent.set(key, key);
      this.members.set(key, [key]);
      return key;
    }
    let current: string = key;
    while (root !== current) {
      const next: string = this.parent.get(root)!;
      this.parent.set(current, next);
      current = root;
      root = next;
    }
    return root;
  }

  union(a: string, b: string): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA === rootB) return;
    this.parent.set(rootB, rootA);
    const list = this.members.get(rootA)!;
    for (const member of this.members.get(rootB)!) list.push(member);
    this.members.delete(rootB);
  }

  /** Every class with more than one member, its symbols sorted. */
  groups(): string[][] {
    const out: string[][] = [];
    for (const members of this.members.values())
      if (members.length > 1) out.push([...members].sort());
    return out;
  }
}

/** The symbol a definition key names (`@name` or `%name`). */
function keyOf(entity: Entity): string {
  return (entity.kind === "type" ? "%" : "@") + entity.name;
}

/** `text` with every reference to a renamed symbol rewritten, leaving the
 * contents of `c"..."` string literals alone. */
export function renameSymbols(text: string, renamed: ReadonlyMap<string, string>): string {
  if (renamed.size === 0) return text;
  let out = "";
  let literal = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 59 /* ; */) {
      i = commentEnd(text, i) - 1;
      continue;
    }
    if (isStringQuote(text, i)) {
      i = stringEnd(text, i) - 1;
      continue;
    }
    const code = text.charCodeAt(i);
    if ((code === 64 || code === 37) && i + 1 < text.length) {
      let end = i + 1;
      if (!isNameCode(text.charCodeAt(end))) continue;
      while (end < text.length && isNameCode(text.charCodeAt(end))) end++;
      const replacement = renamed.get(text[i]! + text.slice(i + 1, end));
      if (replacement !== undefined) {
        out += text.slice(literal, i) + replacement;
        literal = end;
      }
      i = end - 1;
    }
  }
  return literal === 0 ? text : out + text.slice(literal);
}

/** The longest module text the fold reads at once. A larger build keeps its
 * parts (the emitter streams them to a temporary file): folding it would need
 * the whole text on the heap, which is what streaming exists to avoid. */
const MAX_FOLD_CHARS = 256 * 1024 * 1024;

/** Merges instruction-identical definitions in the emitted module text,
 * answering the text to emit. `debug` builds are returned unchanged: their
 * per-function metadata is not part of the proof, and a shared body would
 * carry one function's debug record. */
export function foldSymbolIdenticalBodies(
  source: string,
  debug = false,
  identity?: ReadonlyMap<string, string>,
  addressObserved?: ReadonlySet<string>,
  descriptorTraces?: ReadonlyMap<string, string>,
): string {
  const parts = foldSymbolIdenticalBodiesPartsInternal(
    source,
    debug,
    identity,
    addressObserved,
    descriptorTraces,
  );
  return parts === null ? source : parts.join("");
}

interface SymCoarseKeyCtx {
  readonly source: string;
  readonly foldableFns: readonly Entity[];
  readonly ranges: readonly { readonly start: number; readonly end: number }[];
}

function symCoarseKeyTask(w: number, ctx: SymCoarseKeyCtx, out: Uint32Array): void {
  const r = ctx.ranges[w]!;
  for (let idx = r.start; idx < r.end; idx++) {
    out[idx] = coarseKey(ctx.source, ctx.foldableFns[idx]!);
  }
}

interface SymRenameCtx {
  readonly source: string;
  readonly workSpans: readonly { readonly start: number; readonly end: number }[];
  readonly ranges: readonly { readonly start: number; readonly end: number }[];
  readonly renamed: ReadonlyMap<string, string>;
}

function symRenameTask(w: number, ctx: SymRenameCtx): Uint8Array {
  const r = ctx.ranges[w]!;
  const pieces: string[] = [];
  for (let i = r.start; i < r.end; i++) {
    const span = ctx.workSpans[i]!;
    pieces.push(renameSymbols(ctx.source.slice(span.start, span.end), ctx.renamed));
  }
  const joined = pieces.join("");
  const byteLen = Buffer.byteLength(joined, "utf8");
  const out = new Uint8Array(byteLen);
  if (byteLen > 0) Buffer.from(out.buffer, out.byteOffset, out.byteLength).write(joined, 0, "utf8");
  return out;
}

function foldSymbolIdenticalBodiesPartsInternal(
  source: string,
  debug = false,
  identity?: ReadonlyMap<string, string>,
  addressObserved?: ReadonlySet<string>,
  descriptorTraces?: ReadonlyMap<string, string>,
  workers?: number,
  renamedOut?: Map<string, string>,
): string[] | null {
  if (debug) return null;
  const parallelKeys = parallelWorkersAvailable() && workers !== undefined && workers >= 2;
  const entities = scanDefinitions(source, !parallelKeys);
  if (entities.length === 0) return null;
  if (parallelKeys) {
    const foldableFns: Entity[] = [];
    for (const entity of entities) {
      if (entity.kind === "function" && entity.foldable && !addressObserved?.has(keyOf(entity))) {
        foldableFns.push(entity);
      }
    }
    const kwCount = Math.min(workers!, 32, Math.floor(foldableFns.length / 16));
    let keysDone = false;
    if (kwCount >= 2 && foldableFns.length >= 256) {
      let totalChars = 0;
      for (const e of foldableFns) totalChars += e.end - e.start;
      const target = Math.ceil(totalChars / kwCount);
      const ranges: { start: number; end: number }[] = [];
      let rStart = 0;
      let acc = 0;
      for (let i = 0; i < foldableFns.length; i++) {
        acc += foldableFns[i]!.end - foldableFns[i]!.start;
        if (acc >= target && ranges.length + 1 < kwCount) {
          ranges.push({ start: rStart, end: i + 1 });
          rStart = i + 1;
          acc = 0;
        }
      }
      if (rStart < foldableFns.length) ranges.push({ start: rStart, end: foldableFns.length });
      if (ranges.length >= 2) {
        const keysOut = new Uint32Array(foldableFns.length);
        const ctx: SymCoarseKeyCtx = { source, foldableFns, ranges };
        const ok = runWorkerU32(ranges.length, kwCount, ctx, keysOut, symCoarseKeyTask);
        if (ok === true) {
          for (let idx = 0; idx < foldableFns.length; idx++) {
            foldableFns[idx]!.key = keysOut[idx]!;
          }
          keysDone = true;
        }
      }
    }
    if (!keysDone) {
      for (const e of foldableFns) e.key = coarseKey(source, e);
    }
  }
  const table = new Map<string, Entity>();
  for (const entity of entities) {
    const key = keyOf(entity);
    const seen = table.get(key);
    // A name defined twice is malformed; leave both definitions alone.
    if (seen !== undefined) table.set(key, { ...entity, foldable: false });
    else table.set(key, entity);
  }
  // Bodies by coarse key. Only function definitions seed a group; the helpers
  // they call (rnew/release, closures, descriptors) join through the proof.
  const groups = new Map<number, Entity[]>();
  for (const entity of entities) {
    if (entity.kind !== "function" || !entity.foldable) continue;
    if (addressObserved?.has(keyOf(entity))) continue;
    const list = groups.get(entity.key);
    if (list === undefined) groups.set(entity.key, [entity]);
    else list.push(entity);
  }
  const proof: Proof = {
    table,
    definition: (entry) => definitionText(source, entry),
    identity,
    addressObserved,
    descriptorTraces,
  };
  // Two struct types may prove a body pair equal while differing in length:
  // the shorter one's body cannot reach the longer one's trailing fields. They
  // are not interchangeable in general (the shorter cannot serve a body that
  // indexes a trailing field), so only layouts that match field for field may
  // share one name; the reference of a kept body is left as it was otherwise.
  const strictTypes = new Map<string, boolean>();
  const interchangeable = (a: string, b: string): boolean => {
    const id = a < b ? `${a}\0${b}` : `${b}\0${a}`;
    const known = strictTypes.get(id);
    if (known !== undefined) return known;
    const ea = table.get(a);
    const eb = table.get(b);
    let equal = false;
    if (ea !== undefined && eb !== undefined) {
      const map = new SymbolMap();
      const work: Pair[] = [];
      equal = compareDefinitions(ea, eb, proof, map, work, true);
      const seen = new Set<string>();
      while (equal && work.length > 0) {
        const [x, y, strict] = work.pop()!;
        const pair = `${x}\0${y}\0${strict ? "1" : "0"}`;
        if (seen.has(pair)) continue;
        seen.add(pair);
        const ex = table.get(x);
        const ey = table.get(y);
        equal =
          ex !== undefined &&
          ey !== undefined &&
          compareDefinitions(ex, ey, proof, map, work, strict);
      }
    }
    strictTypes.set(id, equal);
    return equal;
  };
  const classes = new Classes();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const representative = sorted[0]!;
    for (const member of sorted.slice(1)) {
      const pairs = prove(member, representative, proof);
      if (pairs === null) continue;
      classes.union(keyOf(member), keyOf(representative));
      for (const [a, b] of pairs) {
        if (a.startsWith("%") && b.startsWith("%") && !interchangeable(a, b)) continue;
        classes.union(a, b);
      }
    }
  }
  // A named type must be defined before its first use in the module text, and
  // a class's members are declared at different places. Rename to the member
  // declared earliest, not the smallest name: the earliest definition then
  // precedes every use (each member's own uses follow its definition, which
  // follows the earliest one). Functions and globals may be referenced before
  // their definition, so their classes keep the sorted minimum.
  const earliest = (members: readonly string[]): string => {
    let keep = members[0]!;
    let declared = table.get(keep)?.start ?? Number.POSITIVE_INFINITY;
    for (const member of members.slice(1)) {
      const start = table.get(member)?.start ?? Number.POSITIVE_INFINITY;
      if (start < declared) {
        keep = member;
        declared = start;
      }
    }
    return keep;
  };
  const dedupeWrapperCache = new Map<string, boolean>();
  const isDedupeWrapper = (key: string): boolean => {
    const cached = dedupeWrapperCache.get(key);
    if (cached !== undefined) return cached;
    const entity = table.get(key);
    let result = false;
    if (entity !== undefined && entity.kind === "function") {
      const text = definitionText(source, entity);
      result = text !== null && dedupeWrapperTarget(text) !== null;
    }
    dedupeWrapperCache.set(key, result);
    return result;
  };
  const renamed = new Map<string, string>();
  for (const members of classes.groups()) {
    const keep = members[0]!.startsWith("%")
      ? earliest(members)
      : (members.find((m) => !isDedupeWrapper(m)) ?? members[0]!);
    for (const member of members) if (member !== keep) renamed.set(member, keep);
  }
  if (renamed.size === 0) return null;
  if (renamedOut !== undefined) {
    for (const [from, to] of renamed) renamedOut.set(from, to);
  }
  // Each renamed symbol's definitions are redundant; the kept name is the
  // class's sorted minimum and is never renamed.
  const dropped: { start: number; end: number }[] = [];
  for (const entity of entities)
    if (renamed.has(keyOf(entity))) dropped.push({ start: entity.start, end: entity.end });
  dropped.sort((a, b) => a.start - b.start);
  const keptSpans: { start: number; end: number }[] = [];
  let at = 0;
  for (const range of dropped) {
    if (range.start < at) continue;
    if (range.start > at) keptSpans.push({ start: at, end: range.start });
    at = range.end;
  }
  if (at < source.length) keptSpans.push({ start: at, end: source.length });
  const useWorkers =
    parallelWorkersAvailable() &&
    workers !== undefined &&
    workers >= 2 &&
    source.length >= 4 * 1024 * 1024;
  if (!useWorkers) {
    const outParts: string[] = [];
    for (const span of keptSpans)
      outParts.push(renameSymbols(source.slice(span.start, span.end), renamed));
    return outParts;
  }
  const workSpans: { start: number; end: number }[] = [];
  const targetChunk = Math.max(256 * 1024, Math.ceil(source.length / Math.min(workers, 32)));
  for (const span of keptSpans) {
    let pos = span.start;
    while (span.end - pos > targetChunk * 1.5) {
      const nl = source.indexOf("\n", pos + targetChunk);
      if (nl < 0 || nl >= span.end) break;
      workSpans.push({ start: pos, end: nl + 1 });
      pos = nl + 1;
    }
    if (pos < span.end) workSpans.push({ start: pos, end: span.end });
  }
  const wCount = Math.min(workers, 32, workSpans.length);
  if (wCount < 2) {
    const outParts: string[] = [];
    for (const span of workSpans)
      outParts.push(renameSymbols(source.slice(span.start, span.end), renamed));
    return outParts;
  }
  let totalBytes = 0;
  for (const span of workSpans) totalBytes += span.end - span.start;
  const ranges: { start: number; end: number }[] = [];
  let rStart = 0;
  let acc = 0;
  for (let w = 0; w < wCount && rStart < workSpans.length; w++) {
    const target = Math.ceil(((w + 1) * totalBytes) / wCount);
    let rEnd = rStart + 1;
    acc += workSpans[rStart]!.end - workSpans[rStart]!.start;
    while (rEnd < workSpans.length && acc < target && workSpans.length - rEnd >= wCount - 1 - w) {
      acc += workSpans[rEnd]!.end - workSpans[rEnd]!.start;
      rEnd++;
    }
    if (w === wCount - 1) rEnd = workSpans.length;
    ranges.push({ start: rStart, end: rEnd });
    rStart = rEnd;
  }
  const renameCtx: SymRenameCtx = { source, workSpans, ranges, renamed };
  const ran = runWorkerBytes(ranges.length, wCount, renameCtx, symRenameTask);
  if (ran === null) {
    const outParts: string[] = [];
    for (const span of workSpans)
      outParts.push(renameSymbols(source.slice(span.start, span.end), renamed));
    return outParts;
  }
  const outParts: string[] = new Array(ranges.length);
  for (let w = 0; w < ranges.length; w++) {
    if (ran.status[w] === 0) {
      const raw = ran.buffers[w]!;
      outParts[w] = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
    } else {
      const { start, end } = ranges[w]!;
      const pieces: string[] = [];
      for (let i = start; i < end; i++) {
        const span = workSpans[i]!;
        pieces.push(renameSymbols(source.slice(span.start, span.end), renamed));
      }
      outParts[w] = pieces.join("");
    }
  }
  return outParts;
}

/** The fold over a module's parts: the parts unchanged when nothing folds, or
 * one part holding the rewritten text. */
export function foldSymbolIdenticalBodyParts(
  parts: readonly TextPart[],
  debug = false,
  identity?: ReadonlyMap<string, string>,
  addressObserved?: ReadonlySet<string>,
  descriptorTraces?: ReadonlyMap<string, string>,
  workers?: number,
  renamedOut?: Map<string, string>,
): TextPart[] {
  if (debug) return [...parts];
  // Measure without decoding: a spilled build's parts are file ranges.
  let length = 0;
  for (const part of parts)
    length +=
      (typeof part === "string"
        ? part.length
        : isFileTextPart(part)
          ? part.length
          : part.byteLength) + 1;
  if (length > MAX_FOLD_CHARS) return [...parts];
  const source = parts.map(textOfPart).join("\n");
  const folded = foldSymbolIdenticalBodiesPartsInternal(
    source,
    false,
    identity,
    addressObserved,
    descriptorTraces,
    workers,
    renamedOut,
  );
  if (folded === null) return [...parts];
  releaseTextParts(parts);
  return folded;
}
