import { bytesOfText, isFileTextPart, type TextPart, textOfPart } from "../../text-parts.js";

/** The alignment of every emitted function's entry. Each definition pads to
 * it, so a change in one function's size cannot move another function's code
 * relative to a cache-line boundary: the hot loops inside that function keep
 * the alignment, and the timing, they had before the change. */
export const FUNCTION_ENTRY_ALIGNMENT = 64;

/** `text` with the entry alignment added to each of its function definitions,
 * after the parameter list (where LLVM's grammar puts it, ahead of the
 * attribute group and the personality). A definition that already names an
 * alignment keeps it, so aligning text that is already aligned is a no-op. */
export function alignFunctionText(text: string): string {
  let pos = text.startsWith("define ") ? 0 : text.indexOf("\ndefine ");
  if (pos < 0) return text;
  const pieces: string[] = [];
  let cursor = 0;
  let changed = false;
  while (pos >= 0) {
    const lineStart = pos === 0 && text.startsWith("define ") ? 0 : pos + 1;
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl < 0 ? text.length : nl;
    const at = text.indexOf("@", lineStart);
    const open = at >= 0 && at < lineEnd ? text.indexOf("(", at) : -1;
    if (open >= 0 && open < lineEnd) {
      let depth = 0;
      for (let i = open; i < lineEnd; i++) {
        const c = text.charCodeAt(i);
        if (c === 40 /* ( */) depth++;
        else if (c === 41 /* ) */ && --depth === 0) {
          const rest = text.slice(i + 1, lineEnd);
          if (!/^ align \d+/.test(rest)) {
            pieces.push(text.slice(cursor, i + 1), ` align ${FUNCTION_ENTRY_ALIGNMENT}`);
            cursor = i + 1;
            changed = true;
          }
          break;
        }
      }
    }
    if (nl < 0) break;
    pos = text.indexOf("\ndefine ", nl);
  }
  if (!changed) return text;
  pieces.push(text.slice(cursor));
  return pieces.join("");
}

/** Adds the entry alignment to every function definition in `parts`. A file
 * part is skipped: the module's own function texts are aligned as they are
 * written to their file (`FunctionTexts.add`), so the text it names has the
 * alignment already. */
export function alignFunctionEntries(parts: TextPart[]): TextPart[] {
  // Replace in place: the self-compiled compiler emits hundreds of
  // megabytes of definitions, and mapping into a second array would keep
  // every original string alive beside its aligned copy until the pass ends.
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (isFileTextPart(part)) continue;
    const text = textOfPart(part);
    const aligned = alignFunctionText(text);
    if (aligned === text) continue;
    parts[i] = typeof part === "string" ? aligned : bytesOfText(aligned);
  }
  return parts;
}
