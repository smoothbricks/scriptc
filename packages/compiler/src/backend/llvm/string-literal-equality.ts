/** Equality against a string literal, decided inline. Strings compare as
 * their UTF-8 bytes (scr_str_eq), so a literal's equality test is its byte
 * length plus a few little-endian word compares against constants: no
 * runtime call and no read of the literal's own storage. */

/** Literals up to this many bytes compare inline; longer ones keep the
 * length test and call the runtime for the bytes. */
export const INLINE_LITERAL_BYTES = 32;

export interface LiteralWord {
  readonly offset: number;
  readonly bits: number;
  /** The word's little-endian value, signed as LLVM prints an iN constant. */
  readonly value: string;
}

/** Little-endian value of bytes[offset, offset + size) as a signed iN. */
export function littleEndianWord(bytes: Uint8Array, offset: number, size: number): string {
  let value = 0n;
  for (let index = size - 1; index >= 0; index--) {
    value = (value << 8n) | BigInt(bytes[offset + index]!);
  }
  return BigInt.asIntN(size * 8, value).toString();
}

/** The literal's bytes as loads of at most eight bytes each. */
export function literalWords(bytes: Uint8Array): LiteralWord[] {
  const words: LiteralWord[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8) {
    const size = Math.min(8, bytes.length - offset);
    words.push({
      offset,
      bits: size * 8,
      value: littleEndianWord(bytes, offset, size),
    });
  }
  return words;
}

/** The parameter signature of the length-bucketed equality helper for `length`
 * bytes (`0 <= length <= INLINE_LITERAL_BYTES`). */
export function literalEqualityWordWidths(length: number): number[] {
  const widths: number[] = [];
  for (let offset = 0; offset < length; offset += 8) {
    widths.push(Math.min(8, length - offset) * 8);
  }
  return widths;
}

/** An internal length-bucketed helper testing a string for equality against any
 * literal of `bucket` bytes (or `"long"` for literals longer than
 * `INLINE_LITERAL_BYTES`). Sharing one parameterized helper per byte length
 * keeps the module's call graph to at most 34 helpers instead of one per
 * distinct string literal, while letting LLVM inline and fold the immediate
 * word constants identically at hot sites. */
export function literalEqualityHelperDefinition(
  bucket: string,
  sizeType: "i32" | "i64",
  attrs: string,
): string[] {
  if (bucket === "long") {
    return [
      `define internal zeroext i1 @sc_streq_long(ptr %s, ${sizeType} %expected_len, ptr %lit) inlinehint ${attrs} {`,
      `entry:`,
      `  %len.p = getelementptr inbounds %ScrStr, ptr %s, i32 0, i32 1`,
      `  %len = load ${sizeType}, ptr %len.p`,
      `  %samelen = icmp eq ${sizeType} %len, %expected_len`,
      `  br i1 %samelen, label %bytes, label %no`,
      `bytes:`,
      `  %eq = call zeroext i1 @scr_str_eq(ptr %s, ptr %lit)`,
      `  ret i1 %eq`,
      `no:`,
      `  ret i1 false`,
      `}`,
    ];
  }
  const length = Number(bucket);
  const widths = literalEqualityWordWidths(length);
  const wordParams = widths.map((bits, index) => `i${bits} %w${index}`);
  const params = ["ptr %s", ...wordParams].join(", ");
  const lines = [
    `define internal zeroext i1 @sc_streq_${length}(${params}) inlinehint ${attrs} {`,
    `entry:`,
    `  %len.p = getelementptr inbounds %ScrStr, ptr %s, i32 0, i32 1`,
    `  %len = load ${sizeType}, ptr %len.p`,
    `  %samelen = icmp eq ${sizeType} %len, ${length}`,
  ];
  if (length === 0) {
    lines.push(`  ret i1 %samelen`, `}`);
    return lines;
  }
  lines.push(`  br i1 %samelen, label %bytes, label %no`, `bytes:`);
  lines.push(`  %data = getelementptr inbounds %ScrStr, ptr %s, i32 1`);
  if (widths.length === 1) {
    const type = `i${widths[0]!}`;
    lines.push(`  %v0 = load ${type}, ptr %data, align 1`);
    lines.push(`  %eq = icmp eq ${type} %v0, %w0`);
    lines.push(`  ret i1 %eq`);
  } else {
    let any = "";
    widths.forEach((bits, index) => {
      const pointer = index === 0 ? "%data" : `%p${index}`;
      if (index > 0) {
        lines.push(`  ${pointer} = getelementptr inbounds i8, ptr %data, i32 ${index * 8}`);
      }
      const type = `i${bits}`;
      lines.push(`  %v${index} = load ${type}, ptr ${pointer}, align 1`);
      lines.push(`  %x${index} = xor ${type} %v${index}, %w${index}`);
      let wide = `%x${index}`;
      if (bits < 64) {
        wide = `%z${index}`;
        lines.push(`  ${wide} = zext ${type} %x${index} to i64`);
      }
      if (any === "") {
        any = wide;
      } else {
        lines.push(`  %o${index} = or i64 ${any}, ${wide}`);
        any = `%o${index}`;
      }
    });
    lines.push(`  %eq = icmp eq i64 ${any}, 0`, `  ret i1 %eq`);
  }
  lines.push(`no:`, `  ret i1 false`, `}`);
  return lines;
}
