/* Serializable descriptors for post-lowering helper finalizers.
 *
 * Units that intern record-key, Object.values/entries, inspect, index-shape,
 * or linked-copy helpers need those helpers rebuilt once every key order,
 * class property bag, record source, and record link in the program has
 * settled. Storing pure serializable descriptors in appendable journal tables
 * (`irDataTable`) instead of JS closures allows both fresh lowering and
 * cached unit replay to run the exact same finalization.
 *
 * Note: `irDataTable` rejects JSON containing `null` literals, so every
 * optional field on these descriptors MUST be omitted rather than `null`. */

import type { IrType, SrcLoc } from "../../ir/ir.js";
import type { FunctionCensus } from "./function-census.js";
import type { Lowerer } from "./lowerer.js";
import type { AbsentSourceField } from "./record-sources.js";
import {
  finalizeObjectValuesEntriesLinked,
  finalizeObjectValuesEntriesShapeOrder,
  finalizeRecordHasOwnHelper,
  finalizeRecordKeysHelper,
} from "./lower-calls.js";
import { finalizeUndeclaredPropReadLinked } from "./lower-stmts.js";
import {
  finalizeOwnKeyCountHelper,
  finalizeOwnKeyPositionHelper,
  finalizeReflectsStaticLinked,
} from "./own-key-lists.js";
import { finalizeCarryAbsentFieldsLinked } from "./record-sources.js";
import {
  finalizeInspectClassBagHelper,
  finalizeInspectErrorHelper,
  finalizeInspectJsonErrorHelper,
  finalizeInspectRecordHelper,
} from "./lower-inspect.js";
import {
  finalizeReorderFieldStmtsHelper,
  finalizeSpreadFixedSourceHelper,
} from "./containers/indexed-objects.js";

/** Serializable descriptor for a `linkedHelperFinalizers` entry run during
 * `finalizeRecordLinks`. */
export type LinkedHelperFinalizerDesc =
  | {
      readonly kind: "objectValuesEntries";
      readonly fnName: string;
      readonly member: "values" | "entries";
      readonly shapeId: string;
      readonly resultT: IrType;
      readonly valueT?: IrType;
      readonly tupleT?: IrType & { kind: "record" };
      readonly loc: SrcLoc;
    }
  | {
      readonly kind: "undeclaredPropRead";
      readonly fnName: string;
      readonly shapeId: string;
      readonly propName: string;
      readonly bodyT: IrType;
      readonly loc: SrcLoc;
    }
  | {
      readonly kind: "reflectsStatic";
      readonly fnName: string;
      readonly shapeId: string;
      readonly loc: SrcLoc;
    }
  | {
      readonly kind: "carryAbsentFields";
      readonly fnName: string;
      readonly shapeId: string;
      readonly fields: readonly AbsentSourceField[];
      readonly loc: SrcLoc;
    };

/** Serializable descriptor for a `shapeOrderHelperFinalizers` entry run once
 * key-order witnesses and class property bags have settled. */
export type ShapeOrderHelperFinalizerDesc =
  | {
      readonly kind: "recordKeys";
      readonly fnName: string;
      readonly shapeId: string;
      readonly loc: SrcLoc;
    }
  | {
      readonly kind: "recordHasOwn";
      readonly fnName: string;
      readonly shapeId: string;
      readonly loc: SrcLoc;
    }
  | {
      readonly kind: "objectValuesEntries";
      readonly fnName: string;
      readonly member: "values" | "entries";
      readonly shapeId: string;
      readonly resultT: IrType;
      readonly valueT?: IrType;
      readonly tupleT?: IrType & { kind: "record" };
      readonly loc: SrcLoc;
    }
  | {
      readonly kind: "ownKeyCount";
      readonly fnName: string;
      readonly shapeId: string;
      readonly loc: SrcLoc;
    }
  | {
      readonly kind: "ownKeyPosition";
      readonly fnName: string;
      readonly shapeId: string;
      readonly propName: string;
      readonly loc: SrcLoc;
    }
  | {
      readonly kind: "inspectJsonError";
      readonly fnName: string;
      readonly className: string;
      readonly fieldArmClasses: readonly string[];
      readonly loc: SrcLoc;
    }
  | {
      readonly kind: "inspectError";
      readonly fnName: string;
      readonly className: string;
      readonly loc: SrcLoc;
    }
  | {
      readonly kind: "inspectClassBag";
      readonly fnName: string;
      readonly className: string;
      readonly loc: SrcLoc;
    }
  | {
      readonly kind: "inspectRecord";
      readonly fnName: string;
      readonly shapeId: string;
      readonly onCycle: boolean;
      readonly hasSourceGate: boolean;
      readonly loc: SrcLoc;
    }
  | {
      readonly kind: "reorderFieldStmts";
      readonly fnName: string;
      readonly shapeId: string;
      readonly prefixLen: number;
      readonly fieldNames: readonly string[];
      readonly sourcedFromView?: {
        readonly fromId: string;
        readonly toId: string;
        readonly loc: SrcLoc;
      };
    }
  | {
      readonly kind: "spreadFixedSource";
      readonly fnName: string;
      readonly stmtIndex: number;
      readonly inThen: boolean;
      readonly shapeId: string;
      readonly toId: string;
      readonly tIv: IrType;
      readonly ci: number;
      readonly n: number;
      readonly paramT: IrType;
      readonly maybeAbsent?: { readonly unionId: string; readonly recordTag: number };
      readonly sourcedFromView: boolean;
      readonly fieldNames: readonly string[];
      readonly loc: SrcLoc;
    };

/** Runs every registered `linkedHelperFinalizers` descriptor against the
 * module's lifted functions and `sourced` shape set. */
export function runLinkedHelperFinalizers(lowerer: Lowerer, sourced: ReadonlySet<string>): void {
  for (const desc of lowerer.linkedHelperFinalizers.values()) {
    switch (desc.kind) {
      case "objectValuesEntries":
        finalizeObjectValuesEntriesLinked(lowerer, desc);
        break;
      case "undeclaredPropRead":
        finalizeUndeclaredPropReadLinked(lowerer, desc, sourced);
        break;
      case "reflectsStatic":
        finalizeReflectsStaticLinked(lowerer, desc);
        break;
      case "carryAbsentFields":
        finalizeCarryAbsentFieldsLinked(lowerer, desc, sourced);
        break;
    }
  }
}

/** Runs every registered `shapeOrderHelperFinalizers` descriptor against the
 * module's lifted functions. */
export function runShapeOrderHelperFinalizers(
  lowerer: Lowerer,
  census?: FunctionCensus,
): void {
  for (const desc of lowerer.shapeOrderHelperFinalizers.values()) {
    switch (desc.kind) {
      case "recordKeys":
        finalizeRecordKeysHelper(lowerer, desc);
        break;
      case "recordHasOwn":
        finalizeRecordHasOwnHelper(lowerer, desc);
        break;
      case "objectValuesEntries":
        finalizeObjectValuesEntriesShapeOrder(lowerer, desc);
        break;
      case "ownKeyCount":
        finalizeOwnKeyCountHelper(lowerer, desc);
        break;
      case "ownKeyPosition":
        finalizeOwnKeyPositionHelper(lowerer, desc);
        break;
      case "inspectJsonError":
        finalizeInspectJsonErrorHelper(lowerer, desc);
        break;
      case "inspectError":
        finalizeInspectErrorHelper(lowerer, desc);
        break;
      case "inspectClassBag":
        finalizeInspectClassBagHelper(lowerer, desc);
        break;
      case "inspectRecord":
        finalizeInspectRecordHelper(lowerer, desc);
        break;
      case "reorderFieldStmts":
        finalizeReorderFieldStmtsHelper(lowerer, desc);
        break;
      case "spreadFixedSource":
        finalizeSpreadFixedSourceHelper(lowerer, desc);
        break;
    }
    if (census !== undefined) {
      const fn = lowerer.liftedFnNamed(desc.fnName);
      if (fn !== undefined) census.forget(fn);
    }
  }
}
