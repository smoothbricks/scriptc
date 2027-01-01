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
 * because that judges the module emission is about to read.
 *
 * A caller that lowers one program again and again hands the phase its
 * storage (`units`): the lowering keeps each unit it lowers there and
 * applies the stored one where nothing the unit read has changed
 * (frontend/lowering/unit-reuse.ts). The caller chooses where the entries
 * live and nothing else: the phase derives the key they are stored under
 * from the options it lowers with (frontend/lowering/unit-store-key.ts), so
 * entries of other options, another entry or another compiler are never
 * read. No environment variable selects the storage. */
import { checkContracts, keepsColumnLists } from "../contracts/check.js";
import type { ProvenFacts } from "../contracts/facts.js";
import type { ScrDiagnostic } from "../diagnostics/diagnostic.js";
import type { ContractAnnotations } from "../frontend/contract-types.js";
import type { LowerOptions } from "../frontend/lowering/lowerer.js";
import {
  unitStoreOf,
  type UnitEntries,
  type UnitReuseCounts,
} from "../frontend/lowering/unit-reuse.js";
import { unitStoreKey, type UnitStoreOwner } from "../frontend/lowering/unit-store-key.js";
import type { Frontend } from "../frontend/pipeline.js";
import type { IrModule, IrWrittenSource } from "../ir/ir.js";
import { validateModule, type IrValidationError } from "../ir/validate.js";

/** A caller's storage for lowered units, and whose it is. */
export interface LoweringUnits extends UnitStoreOwner {
  /** Where the entries live. */
  readonly entries: UnitEntries;
}

/** What a lowering with `units` did. */
export interface LoweredUnits extends UnitReuseCounts {
  /** The emitted-function names the lowering lowered instead of applying
   * their stored unit, sorted. */
  readonly changed: readonly string[];
}

export interface LowerToIrOptions {
  /** The lowering options. They are asked for once the preflight has
   * passed, so they may be derived from the frontend's sources. With
   * `units`, the unit store is the phase's to open. */
  readonly lowerOptions: (frontend: Frontend) => LowerOptions;
  /** The caller's proven facts (contracts/facts.ts). With facts, every
   * contract needs its proof. */
  readonly facts?: ProvenFacts | undefined;
  /** Storage for the units this lowering makes and the ones an earlier
   * lowering made. Absent: every unit is lowered and none is kept. */
  readonly units?: LoweringUnits | undefined;
  /** Optional emit-cache directory forwarded to `checkContracts` so
   * `checkNoThrow` reuses `may-throw-v2.bin`. */
  readonly emitCacheDir?: string | undefined;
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
      /** With `units`: what the lowering applied and what it lowered.
       * Absent when the module comes from a pass that read no unit. */
      readonly units?: LoweredUnits;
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

/** Result of lowering + validating IR before contract checking runs. */
export type LowerToValidatedIrResult =
  | {
      readonly ok: true;
      readonly module: IrModule;
      readonly contracts: ContractAnnotations | undefined;
      readonly sourceTexts: Map<string, string>;
      readonly loweredAt: number;
      readonly validatedAt: number;
      readonly units?: LoweredUnits;
    }
  | { readonly ok: false; readonly step: "preflight"; readonly diagnostics: ScrDiagnostic[] }
  | {
      readonly ok: false;
      readonly step: "lowering";
      readonly diagnostics: ScrDiagnostic[];
      readonly sourceTexts: Map<string, string>;
    }
  | { readonly ok: false; readonly step: "validation"; readonly errors: IrValidationError[] };

export interface FinishContractsOptions {
  readonly facts?: ProvenFacts | undefined;
  readonly emitCacheDir?: string | undefined;
}

export type FinishContractsResult =
  | (Extract<LowerToIrResult, { readonly ok: true }> & { readonly ranContracts: boolean })
  | Extract<LowerToIrResult, { readonly ok: false; readonly step: "contracts" }>;

/** Verifies the contracts `module` was lowered with and records what holds
 * as `module.contracts`. Answers the check's diagnostics: when there are
 * any, the module keeps no contracts and must not be emitted. A module
 * that writes no contract, takes no facts and keeps no column list is not
 * checked. */
function checkLoweredContractsWithModule(
  module: IrModule,
  annotations: ContractAnnotations | undefined,
  sourceTexts: ReadonlyMap<string, string>,
  facts: ProvenFacts | undefined,
  emitCacheDir?: string,
): { diagnostics: ScrDiagnostic[]; module: IrModule; ranContracts: boolean } {
  if (!annotations && facts === undefined && !keepsColumnLists(module))
    return { diagnostics: [], module, ranContracts: false };
  const checked = checkContracts(module, annotations, sourceTexts, {
    ...(facts !== undefined ? { facts } : {}),
    requireProofs: facts !== undefined,
    ...(emitCacheDir !== undefined && emitCacheDir !== "" ? { emitCacheDir } : {}),
  });
  if (checked.diagnostics.length > 0)
    return { diagnostics: checked.diagnostics, module, ranContracts: true };
  if (checked.contracts) {
    module.contracts = checked.contracts;
    checked.module.contracts = checked.contracts;
  }
  return { diagnostics: [], module: checked.module, ranContracts: true };
}

export function checkLoweredContracts(
  module: IrModule,
  annotations: ContractAnnotations | undefined,
  sourceTexts: ReadonlyMap<string, string>,
  facts: ProvenFacts | undefined,
): ScrDiagnostic[] {
  return checkLoweredContractsWithModule(module, annotations, sourceTexts, facts).diagnostics;
}

/** Runs preflight, lowering, and IR validation without running `checkContracts`
 * yet so callers (such as `borrowed-lower.ts`) can dispose the TypeScript
 * frontend and collect cycles before contract checking allocates. */
export function lowerToValidatedIr(
  frontend: Frontend,
  options: LowerToIrOptions,
): LowerToValidatedIrResult {
  if (frontend.preflight.length > 0)
    return { ok: false, step: "preflight", diagnostics: frontend.preflight };
  const units = options.units;
  const lowerOptions = options.lowerOptions(frontend);
  const lowered = frontend.lower(
    units === undefined
      ? lowerOptions
      : {
          ...lowerOptions,
          // Every lowering records: the caller asked for the storage.
          unitStore: unitStoreOf(units.entries, unitStoreKey(units, lowerOptions), true),
        },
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
  return {
    ok: true,
    module,
    contracts: lowered.contracts,
    sourceTexts,
    loweredAt,
    validatedAt,
    ...(lowered.unitReuse !== undefined
      ? { units: { ...lowered.unitReuse, changed: lowered.changedUnits ?? [] } }
      : {}),
  };
}

/** Runs contract checking on a validated IR module after the frontend has been
 * disposed. Touches only `validated.module`, `validated.contracts`, and
 * `validated.sourceTexts`. */
export function finishLoweredContracts(
  validated: Extract<LowerToValidatedIrResult, { readonly ok: true }>,
  options: FinishContractsOptions,
): FinishContractsResult {
  const checked = checkLoweredContractsWithModule(
    validated.module,
    validated.contracts,
    validated.sourceTexts,
    options.facts,
    options.emitCacheDir,
  );
  if (checked.diagnostics.length > 0)
    return {
      ok: false,
      step: "contracts",
      diagnostics: checked.diagnostics,
      sourceTexts: validated.sourceTexts,
      writtenSources: validated.module.writtenSources,
    };
  return {
    ok: true,
    module: checked.module,
    sourceTexts: validated.sourceTexts,
    times: {
      lowered: validated.loweredAt,
      validated: validated.validatedAt,
      checked: Date.now(),
    },
    ranContracts: checked.ranContracts,
    ...(validated.units !== undefined ? { units: validated.units } : {}),
  };
}

/** Lowers the program `frontend` holds to a validated IR module. The
 * caller disposes the frontend. */
export function lowerToIr(frontend: Frontend, options: LowerToIrOptions): LowerToIrResult {
  const validated = lowerToValidatedIr(frontend, options);
  if (!validated.ok) return validated;
  return finishLoweredContracts(validated, {
    facts: options.facts,
    emitCacheDir: options.emitCacheDir,
  });
}
