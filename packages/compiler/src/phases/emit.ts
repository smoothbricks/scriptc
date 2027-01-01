/* The emission phase: a lowered IR in, LLVM text out.
 *
 * A lowered IR that arrives as bytes re-enters the compiler here. It is
 * decoded and validated before any emission reads it (readLoweredIr), and a
 * refusal is a diagnostic: bytes that fail are never emitted, and nothing
 * falls back to lowering the program again. */
import {
  emitLlvmModuleParts,
  emitLlvmModuleTextParts,
  type LlvmTargetOptions,
} from "../backend/llvm/emitter.js";
import type { TextPart } from "../text-parts.js";
import {
  decodeLoweredIr,
  validateLoweredIr,
  type LoweredIr,
  type LoweredIrDiagnostic,
  type LoweringIdentity,
} from "./lowered-ir.js";

export type ReadLoweredIrResult =
  | { readonly ok: true; readonly lowered: LoweredIr }
  | { readonly ok: false; readonly diagnostics: readonly LoweredIrDiagnostic[] };

/** Decodes and validates a lowered IR for a build whose lowering identity
 * is `expected` (phases/lowered-ir.ts). */
export function readLoweredIr(bytes: Uint8Array, expected: LoweringIdentity): ReadLoweredIrResult {
  const decoded = decodeLoweredIr(bytes);
  if (!decoded.ok) return decoded;
  const diagnostics = validateLoweredIr(decoded.lowered, expected);
  return diagnostics.length > 0 ? { ok: false, diagnostics } : decoded;
}

/** The LLVM text of a lowered module, as parts that concatenate to it.
 * Positions resolve against the module's own source texts. */
export function emitLoweredIr(
  lowered: Pick<LoweredIr, "module" | "sourceTexts">,
  options: LlvmTargetOptions,
): string[] {
  return emitLlvmModuleParts(lowered.module, {
    ...options,
    positionSources: lowered.sourceTexts,
  });
}

/** The LLVM output of a lowered module as `TextPart[]` (strings or UTF-8
 * `Uint8Array` chunks), avoiding string decode/re-encode round-trips on the
 * embed boundary. */
export function emitLoweredIrTextParts(
  lowered: Pick<LoweredIr, "module" | "sourceTexts">,
  options: LlvmTargetOptions,
): readonly TextPart[] {
  return emitLlvmModuleTextParts(lowered.module, {
    ...options,
    positionSources: lowered.sourceTexts,
  });
}

export type EmitFromIrResult =
  | { readonly ok: true; readonly lowered: LoweredIr; readonly llvm: string[] }
  | { readonly ok: false; readonly diagnostics: readonly LoweredIrDiagnostic[] };

/** Emits LLVM text from the bytes of a lowered IR, or answers why the
 * bytes were refused. */
export function emitFromIr(
  bytes: Uint8Array,
  expected: LoweringIdentity,
  options: LlvmTargetOptions,
): EmitFromIrResult {
  const read = readLoweredIr(bytes, expected);
  if (!read.ok) return read;
  return { ok: true, lowered: read.lowered, llvm: emitLoweredIr(read.lowered, options) };
}
