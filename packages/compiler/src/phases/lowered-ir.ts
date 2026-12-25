/* Lowered IR: what the lowering phase hands the emission phase, as bytes.
 *
 * A build that runs its own passes between the two phases takes the lowered
 * IR from the first (phases/lower.ts), decodes it, rewrites the module and
 * encodes it again, and gives the result to the second (phases/emit.ts).
 * The bytes hold everything emission reads besides its own options:
 *
 * - the module, as the frontend made it (ir/module-frame.ts);
 * - the source texts its locations are offsets of, which positions, debug
 *   information and the caller's facts (contracts/facts.ts) bind through;
 * - the lowering identity: what lowering read that emission must be given
 *   again (the entry, the target platform, the options and facts that shaped
 *   the module), so bytes lowered for one build are refused by another;
 * - the digest of the contracts the contract check verified. The backend
 *   trusts `IrModule.contracts`, and the check that fills them judges the
 *   program as written, so it runs before any rewrite and a rewrite carries
 *   them unchanged.
 *
 * Version contract: the bytes are read by the compiler release that wrote
 * them. They name the IR version and the layout of the binary coders
 * (IR_CODEC_LAYOUT); a reader refuses another layout, and an IR version
 * outside MIN_SUPPORTED_IR_VERSION..IR_VERSION. A producer that is not this
 * release sends the external envelope instead (ir/external-format.ts), whose
 * validator refuses the frontend-only fields a lowered module carries.
 *
 * Layout, in the IR codec's primitives (ir/codec.ts): the magic and a format
 * byte, the IR version and the layout digest, the lowering identity as
 * tagged entries, the contracts digest, the source texts, and the module.
 *
 * Reading reports instead of throwing: a refusal is a diagnostic with the
 * serialized IR format's code (malformed, unsupported, or invalid). */
import { blake3Hex } from "../blake3.js";
import { IrReader, IrWriter } from "../ir/codec.js";
import { IR_CODEC_LAYOUT } from "../ir/codec.generated.js";
import type { IrContracts, IrModule, SrcLoc } from "../ir/ir.js";
import { readModuleFrame, writeModuleFrame } from "../ir/module-frame.js";
import { IR_VERSION, MIN_SUPPORTED_IR_VERSION } from "../ir/serialize.js";
import { validateModule } from "../ir/validate.js";

/** The first bytes of a lowered IR: "SCLI". */
const MAGIC = [0x53, 0x43, 0x4c, 0x49];
const FORMAT = 1;

/** How an identity value is stored. */
const VALUE_NULL = 0;
const VALUE_FALSE = 1;
const VALUE_TRUE = 2;
const VALUE_TEXT = 3;

/** What lowering read that emission must be given again, by name. Values
 * are compared exactly; a large input is named by its digest. */
export type LoweringIdentity = Readonly<Record<string, string | boolean | null>>;

export interface LoweredIr {
  module: IrModule;
  /** The texts the module's locations are offsets of, by file. */
  sourceTexts: ReadonlyMap<string, string>;
  lowering: LoweringIdentity;
  /** contractsDigest of the contracts the contract check verified. A
   * rewrite carries it, and `module.contracts`, unchanged. */
  verifiedContracts: string;
}

/** One refusal of a lowered IR. */
export interface LoweredIrDiagnostic {
  /** SC3010: the bytes are malformed. SC3011: another IR version or codec
   * layout wrote them. SC3012: the module is invalid, or its contracts are
   * not the verified ones. SC3002: they were lowered for another build. */
  readonly code: "SC3002" | "SC3010" | "SC3011" | "SC3012";
  readonly message: string;
  /** The IR location of the node, when the refusal has one. */
  readonly loc?: SrcLoc;
}

export type DecodeLoweredIrResult =
  | { readonly ok: true; readonly lowered: LoweredIr }
  | { readonly ok: false; readonly diagnostics: readonly LoweredIrDiagnostic[] };

function sortedKeys(record: object): string[] {
  return Object.keys(record).sort();
}

/** A digest of a module's contracts as they are written. The module's
 * header travels as JSON (ir/module-frame.ts), so the contracts read back
 * with their own keys in their own order and the digest of an unchanged
 * object is the same on both sides. */
export function contractsDigest(contracts: IrContracts | undefined): string {
  return contracts === undefined ? "none" : blake3Hex(JSON.stringify(contracts));
}

/** Whether `bytes` start like a lowered IR. */
export function isLoweredIr(bytes: Uint8Array): boolean {
  return MAGIC.every((byte, index) => bytes[index] === byte);
}

/** The bytes of `lowered`. The result is the writer's own buffer: nothing
 * is copied or joined. */
export function encodeLoweredIr(lowered: LoweredIr): Buffer {
  const w = new IrWriter();
  for (const byte of MAGIC) w.byte(byte);
  w.byte(FORMAT);
  w.length(IR_VERSION);
  w.str(IR_CODEC_LAYOUT);
  const names = sortedKeys(lowered.lowering);
  w.length(names.length);
  for (const name of names) {
    const value = lowered.lowering[name];
    w.str(name);
    if (typeof value === "string") {
      w.byte(VALUE_TEXT);
      w.str(value);
    } else w.byte(value === true ? VALUE_TRUE : value === false ? VALUE_FALSE : VALUE_NULL);
  }
  w.str(lowered.verifiedContracts);
  w.length(lowered.sourceTexts.size);
  for (const [file, text] of lowered.sourceTexts) {
    w.str(file);
    w.str(text);
  }
  writeModuleFrame(w, lowered.module);
  return w.finish();
}

function refused(code: LoweredIrDiagnostic["code"], message: string): DecodeLoweredIrResult {
  return { ok: false, diagnostics: [{ code, message }] };
}

function readIdentity(r: IrReader): Record<string, string | boolean | null> {
  const identity: Record<string, string | boolean | null> = {};
  const count = r.length();
  for (let index = 0; index < count; index++) {
    const name = r.str();
    const stored = r.byte();
    if (stored === VALUE_TEXT) identity[name] = r.str();
    else if (stored === VALUE_TRUE) identity[name] = true;
    else if (stored === VALUE_FALSE) identity[name] = false;
    else if (stored === VALUE_NULL) identity[name] = null;
    else
      throw new Error(`the lowering identity stores ${name} in a form this compiler does not read`);
  }
  return identity;
}

/** Reads a lowered IR. A refusal names what the bytes are instead: not a
 * lowered IR, truncated, or written by another IR version or codec layout.
 * The module is decoded, not yet validated (validateLoweredIr). */
export function decodeLoweredIr(bytes: Uint8Array): DecodeLoweredIrResult {
  if (bytes.length < MAGIC.length || !isLoweredIr(bytes))
    return refused("SC3010", "the bytes are not a lowered IR: they do not start with SCLI");
  const r = new IrReader(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  let version: number;
  let layout: string;
  try {
    for (let index = 0; index < MAGIC.length; index++) r.byte();
    const format = r.byte();
    if (format !== FORMAT)
      return refused(
        "SC3011",
        `the lowered IR has format ${format}, and this compiler reads format ${FORMAT}`,
      );
    version = r.length();
    layout = r.str();
  } catch (error) {
    return refused("SC3010", `the lowered IR is truncated: ${errorMessage(error)}`);
  }
  if (version < MIN_SUPPORTED_IR_VERSION || version > IR_VERSION)
    return refused(
      "SC3011",
      `the lowered IR holds IR version ${version}, and this compiler reads ${MIN_SUPPORTED_IR_VERSION}..${IR_VERSION}`,
    );
  if (layout !== IR_CODEC_LAYOUT)
    return refused(
      "SC3011",
      `the lowered IR was written in codec layout ${JSON.stringify(layout)}, and this compiler reads ${JSON.stringify(IR_CODEC_LAYOUT)}: lower and emit with the same compiler release`,
    );
  let lowered: LoweredIr;
  try {
    const lowering = readIdentity(r);
    const verifiedContracts = r.str();
    const sourceTexts = new Map<string, string>();
    const count = r.length();
    for (let index = 0; index < count; index++) {
      const file = r.str();
      sourceTexts.set(file, r.str());
    }
    const module = readModuleFrame(r);
    if (!r.done()) return refused("SC3010", "the lowered IR has bytes after its module");
    lowered = { module, sourceTexts, lowering, verifiedContracts };
  } catch (error) {
    return refused("SC3010", `the lowered IR did not decode: ${errorMessage(error)}`);
  }
  if (lowered.module.irVersion !== version)
    return refused(
      "SC3010",
      `the lowered IR names IR version ${version} but its module holds version ${String(lowered.module.irVersion)}`,
    );
  return { ok: true, lowered };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The refusals of a lowered IR that re-enters the compiler, before it is
 * emitted: it was lowered for another build than `expected` describes, its
 * contracts are not the ones the contract check verified, or the module does
 * not pass the IR validator. Empty when emission may read it. */
export function validateLoweredIr(
  lowered: LoweredIr,
  expected: LoweringIdentity,
): LoweredIrDiagnostic[] {
  const diagnostics: LoweredIrDiagnostic[] = [];
  const names = new Set([...sortedKeys(lowered.lowering), ...sortedKeys(expected)]);
  for (const name of names) {
    const had = lowered.lowering[name];
    const has = expected[name];
    if (had !== has)
      diagnostics.push({
        code: "SC3002",
        message: `the lowered IR was lowered with another ${name} (${describe(had)}) than this build's (${describe(has)}): lower the program again for this build`,
      });
  }
  if (diagnostics.length > 0) return diagnostics;
  if (contractsDigest(lowered.module.contracts) !== lowered.verifiedContracts)
    return [
      {
        code: "SC3012",
        message:
          "the module's contracts are not the ones the contract check verified: a rewrite carries IrModule.contracts unchanged",
      },
    ];
  try {
    for (const error of validateModule(lowered.module))
      diagnostics.push({ code: "SC3012", message: error.message, loc: error.loc });
  } catch (error) {
    // The validator reads fields the IR's types promise; a module whose
    // shape breaks that promise is malformed, not a compiler defect.
    diagnostics.push({
      code: "SC3010",
      message: `the module is malformed: ${errorMessage(error)}`,
    });
  }
  return diagnostics;
}

function describe(value: string | boolean | null | undefined): string {
  return value === undefined ? "absent" : JSON.stringify(value);
}
