/* Fold function definitions whose bodies are equivalent into thin wrappers.
 *
 * Monomorphized generics commonly lift the same body once per instantiation:
 * the body only carries the environment pointer, so the *machine code* is
 * identical while the IR texts differ in the names of the per-instance record
 * types and RC helpers they name. The instances' symbols, names, addresses
 * and source text must stay distinct, so a duplicate keeps its own definition
 * (same header, attributes, symbol and name) and its body becomes a call
 * of the canonical one. Identity (function values, `.name`, `toString`,
 * closure pointer comparisons) is untouched, and the fold is pure LLVM IR, so
 * it applies to ELF and Mach-O alike.
 *
 * Equivalence is a bisimulation over the call graph: two definitions are in
 * the same class when their masked headers and bodies are equal after every
 * named type is replaced by its canonical name and their internal callees are
 * replaced by the callees' own classes. The partition only refines, so it
 * settles on cycles. A fold also requires the raw headers to match, so a
 * wrapper's call uses exactly the canonical function's parameter types.
 * %init and %main carry the module's evaluation and entry and stay as they
 * are. Definitions that name themselves (recursion) and bodies that use an
 * internal function as a value rather than calling it stay out of the
 * partition: their addresses are observable, and the canonical body would
 * otherwise see a different function. When the refinement does not settle,
 * nothing folds. */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ForkPrimitives } from "./emitter.js";
import {
  bytesOfText,
  isFileTextPart,
  releaseTextParts,
  textOfPart,
  type TextPart,
} from "../../text-parts.js";

const DEFINE = "define internal ";

/** The RC helpers emitted per record shape. Their bodies are the evidence the
 * emitter's symbol-only fold (symbol-fold.ts) uses to prove two equal-layout
 * shapes interchangeable, and it rewrites the environment-value tables that
 * name their release and trace entry points. A wrapper here would hide that
 * evidence: the shape whose helper was folded no longer reads as equal, its
 * table keeps its own helper, and an equal shape costs a second table. */
const RECORD_HELPER = /^sc_r(?:new|clone|retain|release|trace|gcfree)_/;

/** The longest module text the fold reads at once, the same bound the
 * symbol-only fold uses. A build this large streams its parts to a file (and
 * keeps them out of strings); folding it would hold the whole text and a
 * masked copy of every body on the heap, which is what streaming avoids. */
const MAX_FOLD_CHARS = 256 * 1024 * 1024;

/** The index after the `}` matching the `{` at `open`. Comments and quoted
 * strings are skipped: a name comment may hold a brace, and it is not part
 * of the body’s structure. */
function closingBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === ";") {
      const nl = text.indexOf("\n", i);
      if (nl < 0) return -1;
      i = nl;
      continue;
    }
    if (c === '"') {
      for (i++; i < text.length; i++) {
        if (text[i] === "\\") {
          i++;
          continue;
        }
        if (text[i] === '"') break;
      }
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}
const TYPE = /^%([.$A-Za-z0-9_-]+) = type /;
const IS_SYM_CHAR = new Uint8Array(128);
for (let c = 48; c <= 57; c++) IS_SYM_CHAR[c] = 1; // 0-9
for (let c = 65; c <= 90; c++) IS_SYM_CHAR[c] = 1; // A-Z
for (let c = 97; c <= 122; c++) IS_SYM_CHAR[c] = 1; // a-z
IS_SYM_CHAR[46] = 1; // .
IS_SYM_CHAR[36] = 1; // $
IS_SYM_CHAR[95] = 1; // _
IS_SYM_CHAR[45] = 1; // -

function symEnd(text: string, start: number): number {
  let i = start;
  const n = text.length;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c >= 128 || IS_SYM_CHAR[c] === 0) break;
    i++;
  }
  return i;
}

function rewriteSigilMap(
  text: string,
  sigil: number,
  prefix: string,
  prefixOut: string,
  map: ReadonlyMap<string, string>,
): string {
  if (map.size === 0) return text;
  const n = text.length;
  const pLen = prefix.length;
  let pieces: string[] | null = null;
  let last = 0;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 59 /* ; */) {
      const nl = text.indexOf("\n", i + 1);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (c === 34 /* " */) {
      i++;
      while (i < n) {
        const q = text.charCodeAt(i);
        if (q === 92 /* \ */) {
          i += 2;
          continue;
        }
        i++;
        if (q === 34) break;
      }
      continue;
    }
    if (c === sigil) {
      const nameStart = i + 1;
      if (pLen === 0 || text.startsWith(prefix, nameStart)) {
        const keyStart = nameStart + pLen;
        const end = symEnd(text, keyStart);
        if (end > keyStart) {
          const key = text.slice(keyStart, end);
          const target = map.get(key);
          if (target !== undefined) {
            if (pieces === null) pieces = [];
            if (i > last) pieces.push(text.slice(last, i));
            pieces.push(prefixOut, target);
            last = end;
            i = end;
            continue;
          }
        }
        i = end;
        continue;
      }
    }
    i++;
  }
  if (pieces === null) return text;
  if (last < n) pieces.push(text.slice(last));
  return pieces.join("");
}

function dropTypeLines(text: string, droppedIds: ReadonlySet<string>): string {
  const n = text.length;
  let pieces: string[] | null = null;
  let last = 0;
  let pos = 0;
  while (pos < n) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl < 0 ? n : nl;
    if (text.startsWith("%sc_rs_", pos)) {
      const idEnd = symEnd(text, pos + 7);
      if (idEnd > pos + 7 && text.startsWith(" = type ", idEnd)) {
        const id = text.slice(pos + 7, idEnd);
        if (droppedIds.has(id)) {
          if (pieces === null) pieces = [];
          if (pos > last) pieces.push(text.slice(last, pos));
          last = lineEnd;
        }
      }
    }
    pos = nl < 0 ? n : nl + 1;
  }
  if (pieces === null) return text;
  if (last < n) pieces.push(text.slice(last));
  return pieces.join("");
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The symbol and header of a define text. */
function headerOf(text: string): { header: string; symbol: string; open: number } | null {
  if (!text.startsWith(DEFINE)) return null;
  const nl = text.indexOf("\n");
  if (nl < 0) return null;
  const header = text.slice(0, nl);
  const at = header.indexOf(" @");
  if (at < 0) return null;
  const open = header.indexOf("(", at);
  if (open < 0) return null;
  return { header, symbol: header.slice(at + 2, open), open };
}

/** The end of the definition's braces, so a part's trailing lines (declares,
 * attribute groups, metadata) stay outside the folded body. */
function defineEnd(text: string): number {
  // The parameter list's own braces (a struct return type) come first; the
  // body starts at the first brace after it.
  const open = text.indexOf("(", text.indexOf(" @"));
  let parens = 0;
  let close = -1;
  for (let i = Math.max(open, 0); i < text.length; i++) {
    if (text[i] === "(") parens++;
    else if (text[i] === ")") {
      parens--;
      if (parens === 0) {
        close = i;
        break;
      }
    }
  }
  const start = close < 0 ? text.indexOf("{") : text.indexOf("{", close);
  if (start < 0) return text.length;
  const end = closingBrace(text, start);
  return end < 0 ? text.length : end;
}

/** `header` with the symbol and the trailing name comment masked. */
function maskedHeader(header: string): string {
  const at = header.indexOf(" @");
  const open = header.indexOf("(", at);
  let masked = header.slice(0, at + 2) + "#" + header.slice(open);
  const comment = masked.indexOf("; ");
  if (comment >= 0) masked = masked.slice(0, comment) + "; #";
  return masked;
}

/** `text` with named types replaced by their canonical name. */
function canonicalTypes(text: string, canonical: ReadonlyMap<string, string>): string {
  if (canonical.size === 0 || !text.includes("%")) return text;
  return rewriteSigilMap(text, 37 /* % */, "", "%", canonical);
}

/** The parameter names of a define header, in order. */
function parameters(header: string, open: number): string[] {
  let depth = 0;
  let end = open;
  for (let i = open; i < header.length; i++) {
    const c = header[i];
    if (c === "(" || c === "[" || c === "{" || c === "<") depth++;
    else if (c === ")" || c === "]" || c === "}" || c === ">") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const list = header.slice(open + 1, end).trim();
  if (list === "") return [];
  const names: string[] = [];
  let start = 0;
  depth = 0;
  for (let i = 0; i <= list.length; i++) {
    const c = list[i];
    if (i < list.length) {
      if (c === "(" || c === "[" || c === "{" || c === "<") depth++;
      else if (c === ")" || c === "]" || c === "}" || c === ">") depth--;
    }
    if (i === list.length || (c === "," && depth === 0)) {
      const piece = list.slice(start, i).trim();
      start = i + 1;
      if (piece === "") continue;
      names.push(piece);
    }
  }
  return names;
}

/** The return type of a define header, without its return attributes
 * (`define internal zeroext i1 @f` names the type `i1`). */
const RETURN_ATTRIBUTE =
  /^(?:zeroext|signext|inreg|noalias|nonnull|noundef|swiftself|swifterror|dereferenceable\([^)]*\)|dereferenceable_or_null\([^)]*\)|align \d+)\s+/;
function returnTypeOf(text: string): string {
  let rest = text.trim();
  for (;;) {
    const match = RETURN_ATTRIBUTE.exec(rest);
    if (match === null) return rest;
    rest = rest.slice(match[0].length).trim();
  }
}

/** A duplicate's wrapper text. The call carries the header's return as
 * written (attributes included); only `ret` takes the bare type. */
function wrapper(header: string, ret: string, canonical: string): string {
  const open = header.indexOf("(", header.indexOf(" @") + 2);
  const args = parameters(header, open).join(", ");
  const type = returnTypeOf(ret);
  const call =
    type === "void"
      ? `  call void @${canonical}(${args})\n  ret void`
      : `  %dedupe = call ${ret} @${canonical}(${args})\n  ret ${type} %dedupe`;
  return `${header}\nentry:\n${call}\n}\n`;
}

/** One retain per distinct body, and one struct type per lowered layout:
 * monomorphized instances that differ only in shape names then share the same
 * text, which lets the wrapper fold see them as equal. A retain is shared only
 * when its definition is textually identical apart from its own name, so a
 * shape with a different header path keeps its own helper. Works part by part:
 * a spilled module's parts are file-backed, and joining them would both lose
 * their release references and exceed the engine's string limit. */
export function canonicalizeShapeText(
  parts: readonly TextPart[],
  fork?: ForkPrimitives,
  workers?: number,
): TextPart[] {
  const texts: string[] = [];
  let pieces: string[] = [];
  const emitChunk = (): void => {
    if (pieces.length === 0) return;
    const text = pieces.join("\n");
    if (text !== "") texts.push(text);
    pieces = [];
  };
  for (let index = 0; index < parts.length; index++) {
    const text = textOfPart(parts[index]!);
    if (pieces.length !== 0 && text.startsWith("define ")) emitChunk();
    let pos = 0;
    for (;;) {
      const boundary = text.indexOf("\ndefine ", pos);
      if (boundary < 0) break;
      pieces.push(text.slice(pos, boundary));
      emitChunk();
      pos = boundary + 1;
    }
    pieces.push(pos === 0 ? text : text.slice(pos));
  }
  emitChunk();
  if (process.env["SCRIPTC_CANON_TRACE"] !== undefined) {
    let before = 0;
    for (const part of parts) before += textOfPart(part).length;
    let after = 0;
    for (const text of texts) after += text.length;
    process.stderr.write(
      `[canon] parts=${parts.length} chunks=${texts.length} before=${before} after=${after}\n`,
    );
  }
  releaseTextParts(parts);

  interface Def {
    part: number;
    symbol: string;
    start: number;
    end: number;
    text: string;
  }
  const found: Def[] = [];
  const RETAIN_PREFIX = "define internal ptr @sc_rretain_";
  for (let index = 0; index < texts.length; index++) {
    const text = texts[index]!;
    if (!text.includes("sc_rretain_")) continue;
    let pos = 0;
    while (pos < text.length) {
      const at = text.indexOf(RETAIN_PREFIX, pos);
      if (at < 0) break;
      if (at > 0 && text.charCodeAt(at - 1) !== 10) {
        pos = at + RETAIN_PREFIX.length;
        continue;
      }
      const symStart = at + 21; // after "define internal ptr @"
      const symStop = symEnd(text, symStart);
      if (!text.startsWith("(ptr %o)", symStop)) {
        pos = symStop;
        continue;
      }
      const lineEnd = text.indexOf("\n", symStop);
      const bodyStart = text.indexOf("{", symStop);
      if (bodyStart < 0 || (lineEnd >= 0 && bodyStart > lineEnd)) {
        pos = lineEnd < 0 ? text.length : lineEnd + 1;
        continue;
      }
      const bodyEnd = closingBrace(text, bodyStart);
      if (bodyEnd < 0) break;
      found.push({
        part: index,
        symbol: text.slice(symStart, symStop),
        start: at,
        end: bodyEnd,
        text: text.slice(at, bodyEnd),
      });
      pos = bodyEnd;
    }
  }
  const kept = new Map<string, string>();
  const renamed = new Map<string, string>();
  const removals = new Map<number, { start: number; end: number }[]>();
  for (const def of found) {
    const shape = def.text.replace(def.symbol, "#");
    const first = kept.get(shape);
    if (first === undefined) {
      kept.set(shape, def.symbol);
      continue;
    }
    renamed.set(def.symbol, first);
    const list = removals.get(def.part);
    if (list === undefined) removals.set(def.part, [{ start: def.start, end: def.end }]);
    else list.push({ start: def.start, end: def.end });
  }

  interface Entry {
    id: string;
    rest: string;
  }
  const entries: Entry[] = [];
  for (const text of texts) {
    if (!text.includes("%sc_rs_")) continue;
    let pos = 0;
    while (pos < text.length) {
      const nl = text.indexOf("\n", pos);
      const lineEnd = nl < 0 ? text.length : nl;
      if (text.startsWith("%sc_rs_", pos)) {
        const idEnd = symEnd(text, pos + 7);
        if (idEnd > pos + 7 && text.startsWith(" = type ", idEnd)) {
          entries.push({
            id: text.slice(pos + 7, idEnd),
            rest: text.slice(idEnd + 8, lineEnd),
          });
        }
      }
      pos = nl < 0 ? text.length : nl + 1;
    }
  }
  const canonical = new Map<string, string>();
  const droppedIds = new Set<string>();
  const canonicalRest = (rest: string): string => {
    const comment = rest.indexOf(" ; ");
    const base = comment < 0 ? rest : rest.slice(0, comment);
    return base.includes("%sc_rs_")
      ? rewriteSigilMap(base, 37 /* % */, "sc_rs_", "%sc_rs_", canonical)
      : base;
  };
  for (let round = 0; round < 4; round++) {
    let changed = false;
    const keyOf = new Map<string, string>();
    for (const entry of entries) {
      if (droppedIds.has(entry.id)) continue;
      const rhs = canonicalRest(entry.rest);
      const first = keyOf.get(rhs);
      if (first === undefined) {
        keyOf.set(rhs, entry.id);
        continue;
      }
      if (first !== entry.id) {
        droppedIds.add(entry.id);
        if (canonical.get(entry.id) !== first) {
          canonical.set(entry.id, first);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  if (removals.size === 0 && renamed.size === 0 && droppedIds.size === 0 && canonical.size === 0) {
    return texts;
  }

  const rewriteOne = (index: number): string => {
    let text = texts[index]!;
    const ranges = removals.get(index);
    if (ranges !== undefined) {
      const sortedRanges = ranges.length > 1 ? [...ranges].sort((a, b) => a.start - b.start) : ranges;
      const keptPieces: string[] = [];
      let cursor = 0;
      for (const range of sortedRanges) {
        if (range.start > cursor) keptPieces.push(text.slice(cursor, range.start));
        cursor = Math.max(cursor, range.end);
      }
      if (cursor < text.length) keptPieces.push(text.slice(cursor));
      text = keptPieces.join("");
    }
    const renameRetains = renamed.size !== 0 && text.includes("@sc_rretain_");
    const hasRs = (droppedIds.size !== 0 || canonical.size !== 0) && text.includes("%sc_rs_");
    if (!hasRs && !renameRetains) return text;
    let next = text;
    if (hasRs && droppedIds.size !== 0) next = dropTypeLines(next, droppedIds);
    if (renameRetains) next = rewriteSigilMap(next, 64 /* @ */, "", "@", renamed);
    if (hasRs && canonical.size !== 0) next = rewriteSigilMap(next, 37 /* % */, "sc_rs_", "%sc_rs_", canonical);
    return next.includes("\n\n\n") ? next.replace(/\n{3,}/g, "\n\n") : next;
  };

  let totalChars = 0;
  for (let i = 0; i < texts.length; i++) totalChars += texts[i]!.length;
  const maxW = Math.min(workers ?? 1, 32, texts.length);
  if (fork !== undefined && maxW >= 2 && totalChars >= 512 * 1024) {
    const ranges: { start: number; end: number }[] = [];
    const target = Math.ceil(totalChars / maxW);
    let curStart = 0;
    let curBytes = 0;
    for (let i = 0; i < texts.length; i++) {
      curBytes += texts[i]!.length;
      if (curBytes >= target && ranges.length + 1 < maxW) {
        ranges.push({ start: curStart, end: i + 1 });
        curStart = i + 1;
        curBytes = 0;
      }
    }
    if (curStart < texts.length) ranges.push({ start: curStart, end: texts.length });
    if (ranges.length >= 2) {
      const dir = mkdtempSync(join(tmpdir(), "scriptc-canon-"));
      try {
        const pids: number[] = [];
        let forkFailed = false;
        for (let w = 0; w < ranges.length; w++) {
          const r = ranges[w]!;
          const outFile = join(dir, `w${w}.bin`);
          const pid = fork.fork();
          if (pid < 0) {
            forkFailed = true;
            break;
          }
          if (pid === 0) {
            try {
              const chunks: Uint8Array[] = [];
              const lenBuf = Buffer.allocUnsafe(4);
              for (let idx = r.start; idx < r.end; idx++) {
                const rewritten = rewriteOne(idx);
                const bytes = Buffer.from(rewritten, "utf8");
                lenBuf.writeUInt32LE(bytes.length, 0);
                chunks.push(Buffer.from(lenBuf), bytes);
              }
              writeFileSync(outFile, Buffer.concat(chunks));
              fork.exit(0);
            } catch {
              fork.exit(1);
            }
          }
          pids.push(pid);
        }
        let allOk = !forkFailed;
        for (const pid of pids) {
          if (fork.wait(pid) !== 0) allOk = false;
        }
        if (allOk) {
          const out: TextPart[] = new Array(texts.length);
          for (let w = 0; w < ranges.length; w++) {
            const r = ranges[w]!;
            const buf = readFileSync(join(dir, `w${w}.bin`));
            let off = 0;
            for (let idx = r.start; idx < r.end; idx++) {
              const len = buf.readUInt32LE(off);
              off += 4;
              out[idx] = buf.toString("utf8", off, off + len);
              off += len;
            }
          }
          return out;
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  const out: TextPart[] = new Array(texts.length);
  for (let index = 0; index < texts.length; index++) {
    out[index] = rewriteOne(index);
  }
  return out;
}

/** The parts with duplicate function bodies replaced by wrappers. */
export function foldIdenticalBodies(
  rawParts: readonly TextPart[],
  fork?: ForkPrimitives,
  workers?: number,
): TextPart[] {
  // Measure without decoding: above the bound the build streams its parts, and
  // the fold would put the whole module back on the heap.
  let length = 0;
  for (const part of rawParts)
    length +=
      (typeof part === "string"
        ? part.length
        : isFileTextPart(part)
          ? part.length
          : part.byteLength) + 1;
  if (length > MAX_FOLD_CHARS) return [...rawParts];
  // One shared retain and one struct type per lowered layout first, so the
  // bodies of monomorphized instances become textually equal.
  const parts = canonicalizeShapeText(rawParts, fork, workers);
  // Named types next: structurally identical definitions are interchangeable.
  const typeTexts = new Map<string, string>();
  for (const part of parts) {
    const text = textOfPart(part);
    if (text.length === 0 || text.charCodeAt(0) !== 37 /* % */) continue;
    const match = TYPE.exec(text);
    if (match === null) continue;
    const name = match[1]!;
    if (!typeTexts.has(name)) typeTexts.set(name, text);
  }
  const canonicalType = new Map<string, string>();
  for (let round = 0; round < 4; round++) {
    let changed = false;
    const groups = new Map<string, string>();
    for (const [name, text] of typeTexts) {
      const key = canonicalTypes(text, canonicalType);
      const first = groups.get(key);
      if (first === undefined) groups.set(key, name);
      else if (name !== first && canonicalType.get(name) !== first) {
        canonicalType.set(name, first);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Function definitions, in part order.
  const defs: {
    index: number;
    text: string;
    end: number;
    header: string;
    symbol: string;
    masked: string;
  }[] = [];
  for (let index = 0; index < parts.length; index++) {
    const text = textOfPart(parts[index]!);
    const named = headerOf(text);
    if (named === null) continue;
    // The entry module's initializer and the program's entry stay as they are.
    if (named.header.includes("; %init.") || named.header.includes("; %main")) continue;
    // Keep the per-shape RC helper bodies as emitted; see RECORD_HELPER.
    if (RECORD_HELPER.test(named.symbol)) continue;
    defs.push({
      index,
      text,
      end: defineEnd(text),
      header: named.header,
      symbol: named.symbol,
      masked: maskedHeader(named.header),
    });
  }
  const bySymbol = new Map(defs.map((def) => [def.symbol, def]));
  if (process.env["SCRIPTC_FOLD_TRACE"] !== undefined)
    process.stderr.write(
      `[fold] parts=${parts.length} defs=${defs.length} first=${defs
        .slice(0, 3)
        .map((d) => JSON.stringify(d.text.slice(0, 40)))
        .join("|")}\n`,
    );
  // Coarse masked-skeleton hash for a single def: writes [opaque(0|1), h1, h2].
  // Two defs can only be equivalent after @ref class substitution if they have
  // the exact same skeleton once internal @ref names are masked to "@#".
  const coarseOf = (def: (typeof defs)[number], out: Uint32Array, base: number): void => {
    const nl = def.text.indexOf("\n");
    const step =
      canonicalTypes(def.masked, canonicalType) +
      "\n" +
      canonicalTypes(def.text.slice(nl + 1, def.end), canonicalType);
    const n = step.length;
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    let i = 0;
    while (i < n) {
      const c = step.charCodeAt(i);
      if (c === 59 /* ; */) {
        const nl2 = step.indexOf("\n", i + 1);
        const stop = nl2 < 0 ? n : nl2 + 1;
        for (let k = i; k < stop; k++) {
          const ch = step.charCodeAt(k);
          h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
          h2 = Math.imul(h2 ^ ch, 0x85ebca6b) >>> 0;
        }
        i = stop;
        continue;
      }
      if (c === 34 /* " */) {
        h1 = Math.imul(h1 ^ 34, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ 34, 0x85ebca6b) >>> 0;
        i++;
        while (i < n) {
          const q = step.charCodeAt(i);
          h1 = Math.imul(h1 ^ q, 0x01000193) >>> 0;
          h2 = Math.imul(h2 ^ q, 0x85ebca6b) >>> 0;
          if (q === 92 /* \ */ && i + 1 < n) {
            const q2 = step.charCodeAt(i + 1);
            h1 = Math.imul(h1 ^ q2, 0x01000193) >>> 0;
            h2 = Math.imul(h2 ^ q2, 0x85ebca6b) >>> 0;
            i += 2;
            continue;
          }
          i++;
          if (q === 34) break;
        }
        continue;
      }
      if (c === 64 /* @ */) {
        const end = symEnd(step, i + 1);
        if (end > i + 1) {
          const name = step.slice(i + 1, end);
          if (bySymbol.has(name)) {
            if (name === def.symbol || step.charCodeAt(end) !== 40 /* ( */) {
              out[base] = 1;
              out[base + 1] = 0;
              out[base + 2] = 0;
              return;
            }
            h1 = Math.imul(h1 ^ 64, 0x01000193) >>> 0;
            h1 = Math.imul(h1 ^ 35, 0x01000193) >>> 0;
            h2 = Math.imul(h2 ^ 64, 0x85ebca6b) >>> 0;
            h2 = Math.imul(h2 ^ 35, 0x85ebca6b) >>> 0;
            i = end;
            continue;
          }
        }
        for (let k = i; k < end; k++) {
          const ch = step.charCodeAt(k);
          h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
          h2 = Math.imul(h2 ^ ch, 0x85ebca6b) >>> 0;
        }
        i = end;
        continue;
      }
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
      i++;
    }
    out[base] = 0;
    out[base + 1] = h1;
    out[base + 2] = h2;
  };

  let coarseBuf: Uint32Array | null = null;
  const maxCoarseW = Math.min(workers ?? 1, 32, Math.floor(defs.length / 16));
  if (fork !== undefined && maxCoarseW >= 2 && defs.length >= 256) {
    const dir = mkdtempSync(join(tmpdir(), "scriptc-dedupe-hash-"));
    try {
      const ranges: { start: number; end: number }[] = [];
      let totalChars = 0;
      for (const def of defs) totalChars += def.end;
      const target = Math.ceil(totalChars / maxCoarseW);
      let rStart = 0;
      let acc = 0;
      for (let i = 0; i < defs.length; i++) {
        acc += defs[i]!.end;
        if (acc >= target && ranges.length + 1 < maxCoarseW) {
          ranges.push({ start: rStart, end: i + 1 });
          rStart = i + 1;
          acc = 0;
        }
      }
      if (rStart < defs.length) ranges.push({ start: rStart, end: defs.length });
      if (ranges.length >= 2) {
        const pids: number[] = [];
        let failed = false;
        for (let w = 0; w < ranges.length; w++) {
          const r = ranges[w]!;
          const outFile = join(dir, `h${w}.bin`);
          const pid = fork.fork();
          if (pid < 0) {
            failed = true;
            break;
          }
          if (pid === 0) {
            try {
              const local = new Uint32Array((r.end - r.start) * 3);
              for (let idx = r.start; idx < r.end; idx++) {
                coarseOf(defs[idx]!, local, (idx - r.start) * 3);
              }
              writeFileSync(outFile, new Uint8Array(local.buffer, local.byteOffset, local.byteLength));
              fork.exit(0);
            } catch {
              fork.exit(1);
            }
          }
          pids.push(pid);
        }
        let allOk = !failed;
        for (const pid of pids) {
          if (fork.wait(pid) !== 0) allOk = false;
        }
        if (allOk) {
          const merged = new Uint32Array(defs.length * 3);
          for (let w = 0; w < ranges.length; w++) {
            const r = ranges[w]!;
            const raw = readFileSync(join(dir, `h${w}.bin`));
            const view = new Uint32Array(raw.buffer, raw.byteOffset, raw.byteLength >>> 2);
            merged.set(view, r.start * 3);
          }
          coarseBuf = merged;
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Count coarse buckets so singletons skip steps/canonicalTypes/SHA-256 entirely.
  const classOf = new Map<string, string>();
  const inPartition = new Set<string>();
  const candidateDefs: typeof defs = [];
  if (coarseBuf !== null) {
    const bucketCount = new Map<number, number>();
    for (let idx = 0; idx < defs.length; idx++) {
      if (coarseBuf[idx * 3] !== 0) continue;
      const key = coarseBuf[idx * 3 + 1]! * 4294967296 + coarseBuf[idx * 3 + 2]!;
      bucketCount.set(key, (bucketCount.get(key) ?? 0) + 1);
    }
    for (let idx = 0; idx < defs.length; idx++) {
      if (coarseBuf[idx * 3] !== 0) continue;
      const def = defs[idx]!;
      inPartition.add(def.symbol);
      const key = coarseBuf[idx * 3 + 1]! * 4294967296 + coarseBuf[idx * 3 + 2]!;
      if (bucketCount.get(key) === 1) {
        classOf.set(def.symbol, `u:${def.symbol}`);
      } else {
        candidateDefs.push(def);
      }
    }
  } else {
    for (const def of defs) candidateDefs.push(def);
  }

  // The step of a body before function references are substituted (candidates only).
  const steps = new Map<string, string>();
  for (const def of candidateDefs) {
    const nl = def.text.indexOf("\n");
    steps.set(
      def.symbol,
      canonicalTypes(def.masked, canonicalType) +
        "\n" +
        canonicalTypes(def.text.slice(nl + 1, def.end), canonicalType),
    );
  }
  interface RefOccurrence {
    start: number;
    end: number;
    name: string;
  }
  const refsBySymbol = new Map<string, RefOccurrence[]>();
  const partition: typeof defs = [];
  for (const def of candidateDefs) {
    const step = steps.get(def.symbol)!;
    const n = step.length;
    let isOpaque = false;
    let refs: RefOccurrence[] | null = null;
    let i = 0;
    while (i < n) {
      const c = step.charCodeAt(i);
      if (c === 59 /* ; */) {
        const nl = step.indexOf("\n", i + 1);
        i = nl < 0 ? n : nl + 1;
        continue;
      }
      if (c === 34 /* " */) {
        i++;
        while (i < n) {
          const q = step.charCodeAt(i);
          if (q === 92 /* \ */) {
            i += 2;
            continue;
          }
          i++;
          if (q === 34) break;
        }
        continue;
      }
      if (c === 64 /* @ */) {
        const end = symEnd(step, i + 1);
        if (end > i + 1) {
          const name = step.slice(i + 1, end);
          if (bySymbol.has(name)) {
            if (name === def.symbol || step.charCodeAt(end) !== 40 /* ( */) {
              isOpaque = true;
              break;
            }
            if (refs === null) refs = [];
            refs.push({ start: i, end, name });
          }
        }
        i = end;
        continue;
      }
      i++;
    }
    if (!isOpaque) {
      partition.push(def);
      if (coarseBuf === null) inPartition.add(def.symbol);
      if (refs !== null) refsBySymbol.set(def.symbol, refs);
    }
  }
  const callers = new Map<string, string[]>();
  const splitPieces = new Map<string, string[]>();
  const splitRefs = new Map<string, string[]>();
  const queue: string[] = [];
  const queued = new Set<string>();
  for (const def of partition) {
    const rawRefs = refsBySymbol.get(def.symbol);
    if (rawRefs === undefined) {
      // Leaf function (0 internal callees): its class never changes!
      classOf.set(def.symbol, digest(steps.get(def.symbol)!));
      continue;
    }
    const step = steps.get(def.symbol)!;
    const pieces: string[] = [];
    const names: string[] = [];
    const seen = new Set<string>();
    let last = 0;
    for (const ref of rawRefs) {
      if (!inPartition.has(ref.name)) continue;
      pieces.push(step.slice(last, ref.start));
      names.push(ref.name);
      last = ref.end;
      if (!seen.has(ref.name)) {
        seen.add(ref.name);
        const list = callers.get(ref.name);
        if (list === undefined) callers.set(ref.name, [def.symbol]);
        else list.push(def.symbol);
      }
    }
    if (names.length === 0) {
      classOf.set(def.symbol, digest(step));
      continue;
    }
    pieces.push(step.slice(last));
    splitPieces.set(def.symbol, pieces);
    splitRefs.set(def.symbol, names);
    queue.push(def.symbol);
    queued.add(def.symbol);
  }
  let refinements = 0;
  const limit = 8 * partition.length + 64;
  let queueHead = 0;
  while (queueHead < queue.length) {
    const symbol = queue[queueHead++]!;
    queued.delete(symbol);
    if (++refinements > limit) return [...parts];
    const pieces = splitPieces.get(symbol)!;
    const names = splitRefs.get(symbol)!;
    const h = createHash("sha256");
    for (let k = 0; k < names.length; k++) {
      h.update(pieces[k]!);
      h.update("@#");
      h.update(classOf.get(names[k]!) ?? "?");
    }
    h.update(pieces[names.length]!);
    const next = h.digest("hex");
    if (classOf.get(symbol) === next) continue;
    classOf.set(symbol, next);
    for (const caller of callers.get(symbol) ?? []) {
      if (queued.has(caller)) continue;
      queued.add(caller);
      queue.push(caller);
    }
  }

  // Fold each equivalence class into its first member.
  const canonical = new Map<string, string>();
  const out = [...parts];
  const targets = new Set<string>();
  let folded = false;
  for (const def of partition) {
    const key = classOf.get(def.symbol)!;
    const first = canonical.get(key);
    if (first === undefined) {
      canonical.set(key, def.symbol);
      continue;
    }
    const firstDef = bySymbol.get(first)!;
    // The wrapper calls the canonical definition with exactly its own
    // parameter types, so the raw headers must agree apart from the symbol.
    if (maskedHeader(firstDef.header) !== def.masked) continue;
    const ret = def.header.slice(DEFINE.length, def.header.indexOf(" @")).trim();
    // The wrapper replaces the definition only; the part's trailing declares,
    // attribute groups and metadata stay.
    out[def.index] = bytesOfText(wrapper(def.header, ret, first) + def.text.slice(def.end));
    folded = true;
    targets.add(first);
  }
  if (!folded) return [...parts];
  // The canonical body must stay one copy: an alwaysinline header would force
  // the inliner to put it back into each wrapper. Dropping the attribute (not
  // pinning noinline) leaves the inliner free to inline it where profitable.
  // Wrappers keep their attributes, so identity stays per instance.
  for (const symbol of targets) {
    const def = bySymbol.get(symbol)!;
    const text = textOfPart(out[def.index]!);
    const nl = text.indexOf("\n");
    out[def.index] = bytesOfText(text.slice(0, nl).replace(" alwaysinline", "") + text.slice(nl));
  }
  return out;
}
