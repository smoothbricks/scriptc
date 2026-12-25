/* The lowering phase: a checked program in, a validated IR module out.
 *
 * It runs the steps every build runs between the frontend and LLVM
 * emission, in their order: the preflight's verdict, lowering, the IR
 * validator, and the contract check. Each failure names its step, so a
 * caller reports it as that step's own diagnostics.
 *
 * The contract check is the last step here, and so runs before any pass a
 * caller applies to the module (phases/lowered-ir.ts): it judges the program
 * as written, and its diagnostics name source the user wrote. What it
 * verifies becomes `IrModule.contracts`, which the backend trusts. The IR
 * validator runs again on a module that re-enters (validateLoweredIr),
 * because that judges the module emission is about to read. */
import { checkContracts, keepsColumnLists } from "../contracts/check.js";
import type { ProvenFacts } from "../contracts/facts.js";
import type { ScrDiagnostic } from "../diagnostics/diagnostic.js";
import type { ContractAnnotations } from "../frontend/contract-types.js";
import type { LowerOptions } from "../frontend/lowering/lowerer.js";
import type { Frontend } from "../frontend/pipeline.js";
import type { IrModule, IrWrittenSource } from "../ir/ir.js";
import { validateModule, type IrValidationError } from "../ir/validate.js";

export interface LowerToIrOptions {
  /** The lowering options. They are asked for once the preflight has
   * passed, so they may be derived from the frontend's sources. */
  readonly lowerOptions: (frontend: Frontend) => LowerOptions;
  /** The caller's proven facts (contracts/facts.ts). With facts, every
   * contract needs its proof. */
  readonly facts?: ProvenFacts | undefined;
}

/** When each step ended, in milliseconds since the epoch. */
export interface LowerToIrTimes {
  readonly lowered: number;
  readonly validated: number;
  readonly checked: number;
}

export type LowerToIrResult =
  | {
      readonly ok: true;
      /** The validated module, with the contracts the check verified. */
      readonly module: IrModule;
      /** The texts the module's locations are offsets of. */
      readonly sourceTexts: Map<string, string>;
      readonly times: LowerToIrTimes;
    }
  /** The frontend's preflight refused the program. */
  | { readonly ok: false; readonly step: "preflight"; readonly diagnostics: ScrDiagnostic[] }
  /** Lowering refused it. */
  | {
      readonly ok: false;
      readonly step: "lowering";
      readonly diagnostics: ScrDiagnostic[];
      readonly sourceTexts: Map<string, string>;
    }
  /** The frontend made a module the IR validator refuses: a compiler
   * defect, not a verdict on the program. */
  | { readonly ok: false; readonly step: "validation"; readonly errors: IrValidationError[] }
  /** A contract the program writes does not hold, or lacks its proof. */
  | {
      readonly ok: false;
      readonly step: "contracts";
      readonly diagnostics: ScrDiagnostic[];
      readonly sourceTexts: Map<string, string>;
      readonly writtenSources: readonly IrWrittenSource[] | undefined;
    };

/** Verifies the contracts `module` was lowered with and records what holds
 * as `module.contracts`. Answers the check's diagnostics: when there are
 * any, the module keeps no contracts and must not be emitted. A module
 * that writes no contract, takes no facts and keeps no column list is not
 * checked. */
export function checkLoweredContracts(
  module: IrModule,
  annotations: ContractAnnotations | undefined,
  sourceTexts: ReadonlyMap<string, string>,
  facts: ProvenFacts | undefined,
): ScrDiagnostic[] {
  if (!annotations && facts === undefined && !keepsColumnLists(module)) return [];
  const checked = checkContracts(module, annotations, sourceTexts, {
    ...(facts !== undefined ? { facts } : {}),
    requireProofs: facts !== undefined,
  });
  if (checked.diagnostics.length > 0) return checked.diagnostics;
  if (checked.contracts) module.contracts = checked.contracts;
  return [];
}

/** Lowers the program `frontend` holds to a validated IR module. The
 * caller disposes the frontend. */
export function lowerToIr(frontend: Frontend, options: LowerToIrOptions): LowerToIrResult {
  if (frontend.preflight.length > 0)
    return { ok: false, step: "preflight", diagnostics: frontend.preflight };
  const lowered = frontend.lower(
    options.lowerOptions(frontend),
    (candidate) => validateModule(candidate).length === 0,
  );
  const loweredAt = Date.now();
  if (lowered.module === null)
    return {
      ok: false,
      step: "lowering",
      diagnostics: lowered.diagnostics,
      sourceTexts: frontend.sourceTexts(),
    };
  const module = lowered.module;
  const errors = validateModule(module);
  if (errors.length > 0) return { ok: false, step: "validation", errors };
  const validatedAt = Date.now();
  const sourceTexts = frontend.sourceTexts();
  const diagnostics = checkLoweredContracts(module, lowered.contracts, sourceTexts, options.facts);
  if (diagnostics.length > 0)
    return {
      ok: false,
      step: "contracts",
      diagnostics,
      sourceTexts,
      writtenSources: module.writtenSources,
    };
  return {
    ok: true,
    module,
    sourceTexts,
    times: { lowered: loweredAt, validated: validatedAt, checked: Date.now() },
  };
}
