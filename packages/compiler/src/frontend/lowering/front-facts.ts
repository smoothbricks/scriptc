/* Scoped-dirty front-facts-v1 cache for `prefetchProgramSymbols` and `scans`.
 *
 * On a warm incremental build (e.g. a 1-file body edit in a 732-file project),
 * full `prefetchProgramSymbols` + `scans` walks every runtime identifier and
 * scan site of all 732 files even though only 1 file changed.
 *
 * `front-facts-v1` persists (alongside `embed-units-v1` via `UnitStore`):
 * - Program-level invariants (compiler/codec/loweringKey/nodeIslands/files/
 *   external file digests) so any option, file-list, or .d.ts change falls
 *   back immediately to full `prefetchProgramSymbols` + full `scans`.
 * - Exact post-`scans` deltas to `FnSig`, `ClassMethodSignature`, static
 *   fields, `IrGlobal`, interned shapes/unions, `shapes.extendShape`,
 *   `foreignElementKeys`, `ArrayElementStates` global facts, and module-level
 *   cross-file witnesses (keyed by stable structural `declKey`, never by
 *   unstable numeric IDs or shifted byte offsets).
 * - Per-file `textDigest`, pure-AST `surfaceDigest`, `ownershipExposureDigest`,
 *   `outboundCrossFileDigest`, and `ownPostScanDigest`, plus the compact sets
 *   of files with cross-file `NanCodedReads` / `RecordFlowClasses` /
 *   `ArrayOwnership` / `captureReturns` / `parameterContents` participation.
 *
 * Soundness contract (strictly conservative — zero stale reads):
 * 1. Before `prefetchProgramSymbols`: if the header matches and every dirty
 *    file's `surfaceDigest` is unchanged (and dirty count is bounded), run
 *    `prefetchSymbolRoots` ONLY on `dirtyFiles` (still prefetching module
 *    specifier symbols for all files).
 * 2. After `collectProgram`: replay unchanged global `scans` deltas + seed
 *    cross-file witnesses & `ArrayElementStates`, then run `scans` ONLY on
 *    `dirtyFiles`. Accept ONLY if:
 *    - no dirty file participates in a cross-file risk set or introduces new
 *      cross-file `NanCodedReads` / `RecordFlowClasses` / `ArrayOwnership`
 *      private-field / external `freshDynamicStorage` interactions;
 *    - no global `ArrayElementStates` fact grew or lost its sole contributors;
 *    - every dirty file's `outboundCrossFileDigest` and `ownPostScanDigest`
 *      match the previous build exactly.
 *    Otherwise roll back all `scans` mutations cleanly, prefetch the remaining
 *    files, and run full `scans`.
 * 3. Any unchanged file whose unit misses `unit-reuse` (or demands a fresh
 *    generic instance) is lazily prefetched and scanned BEFORE lowering via
 *    `ensureFilesScanned` so every lowered body has 100% of its per-file
 *    `scans` maps (`nanCodedReads`, `runtimeOptionalBindingTypes`,
 *    `presentElementLoops`, `presentElementCalls`, etc.).
 * 4. Under `SCRIPTC_INCR_VERIFY=1`, whenever scoped-dirty `scans` succeeds,
 *    the verification oracle snapshots every replayed signature/global/shape/
 *    witness AND every per-file scan map for every scanned file, rolls back,
 *    runs full `scans`, and throws on any single discrepancy. */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import * as ts from "../ts7/adapter.js";
import { InternalCompilerError } from "../../errors.js";
import {
  type IrGlobal,
  type IrRecordField,
  type IrRecordShape,
  type IrType,
  type IrUnionDef,
  type IrUnionDiscriminant,
  typeEquals,
  typeKey,
} from "../../ir/ir.js";
import { IrReader, IrWriter } from "../../ir/codec.js";
import { IR_CODEC_LAYOUT, decodeIrType, encodeIrType } from "../../ir/codec.generated.js";
import { IR_VERSION } from "../../ir/serialize.js";
import { withoutParenthesesTypeWrappers } from "../outer-expressions.js";
import {
  cycleEarlyBindings,
  moduleEarlyBindings,
  moduleEarlyBindingsOfFile,
  resolveImport,
  seedCycleEarlyBindings,
  seedModuleEarlyBindings,
  type CycleEarlyBinding,
  type CycleEdge,
} from "../program.js";
import type { EnumObjectEntry } from "../enum-object-layout.js";
import { fileBuiltinWrittenMemberKeys } from "./builtin-member-writes.js";
import { filePatchesStdio, fileReadsExitCode } from "./builtins/process.js";
import { fileUsesCompressionStreams, fileUsesTypedWebStreams } from "./builtins/web-streams-dyn.js";
import {
  dirtyFileClassProtocolsUnsafeReason,
  fileClassProtocolsDigest,
  type ClassProtocolDictViewRef,
  type ClassProtocolNodeRef,
  type ClassProtocolSymbolRef,
  type ClassProtocolsSnapshot,
} from "./class-protocols.js";
import {
  decodeFileCollectBytes,
  encodeFileCollectBytes,
  type FrontFactsFileCollect,
} from "./collect-cache.js";
import type { FnSig } from "./call-signatures.js";
import type { EnumObject } from "./enum-objects.js";
import { globalObjectType } from "./global-object-names.js";
import { scanFileGlobalObjectWrites } from "./global-object-writes.js";
import { fileHoldsConstructorValue } from "./held-constructors.js";
import { fileTouchesInspectTables } from "./inspect-tables.js";
import { fileDeletedPropertyNames } from "./js-class-fields.js";
import type { ClassInfo, ClassMethodSignature } from "./lower-classes.js";
import { fileConstructsOptionConsole } from "./lower-console.js";
import type { FileParts } from "./lower-modules.js";
import {
  fileMemberCallReceiverSignal,
  seedMemberCallReceivers,
  type MemberCallReceiversSnapshot,
} from "./member-call-receivers.js";
import type { ElementStatesGlobalSnapshot } from "./runtime-optional-elements.js";
import { fileMayDefineThenables } from "./thenables.js";
import type { Lowerer } from "./lowerer.js";

/** Binary header prefix ("SCFF") for front-facts-v5 records. */
const FRONT_FACTS_PREFIX_0 = 0x53;
const FRONT_FACTS_PREFIX_1 = 0x43;
const FRONT_FACTS_PREFIX_2 = 0x46;
const FRONT_FACTS_PREFIX_3 = 0x46;
const FRONT_FACTS_MAGIC = "scriptc-front-facts-v8";

/** Maximum number of dirty files eligible for scoped-dirty prefetch + scans. */
export const FRONT_FACTS_MAX_DIRTY_FILES = 16;

export interface FrontFactsShapeExtension {
  readonly shapeId: string;
  readonly fields: readonly { readonly name: string; readonly type: IrType }[];
  readonly files: readonly string[];
}

export interface FrontFactsFnSigDelta {
  readonly name: string;
  readonly file: string;
  readonly params: readonly { readonly index: number; readonly type: IrType }[];
  readonly returnType: IrType | null;
}

export interface FrontFactsMethodSigDelta {
  readonly className: string;
  readonly file: string;
  readonly isStatic: boolean;
  readonly methodName: string;
  readonly params: readonly { readonly index: number; readonly type: IrType }[];
  readonly ret: IrType | null;
}

export interface FrontFactsStaticFieldDelta {
  readonly className: string;
  readonly file: string;
  readonly fieldName: string;
  readonly globalId: string;
  readonly type: IrType;
  readonly runtimeOptional: boolean;
}

export interface FrontFactsGlobalDelta {
  readonly id: string;
  readonly file: string;
  readonly type: IrType;
  readonly isRuntimeOptional: boolean;
  readonly tdzCleared: boolean;
}

export interface FrontFactsTypedWitness {
  readonly declKey: string;
  readonly file: string;
  readonly type: IrType;
}

export interface FrontFactsKeyWitness {
  readonly declKey: string;
  readonly file: string;
}

export interface FrontFactsFieldsWitness {
  readonly declKey: string;
  readonly file: string;
  readonly fields: readonly string[];
}

export interface FrontFactsIndicesWitness {
  readonly declKey: string;
  readonly file: string;
  readonly indices: readonly number[];
}

export interface FrontFactsWitnesses {
  readonly runtimeOptionalGlobalBindings: readonly FrontFactsTypedWitness[];
  readonly runtimeOptionalAssignedGlobals: readonly FrontFactsKeyWitness[];
  readonly runtimeOptionalGenericReturnKeys: readonly FrontFactsKeyWitness[];
  readonly runtimeOptionalRecordsKeptKeys: readonly FrontFactsKeyWitness[];
  readonly dateJsonGlobalKeys: readonly FrontFactsKeyWitness[];
  readonly runtimeOptionalFuncReturnKeys: readonly FrontFactsTypedWitness[];
  readonly earlyReadGlobalKeys: readonly FrontFactsKeyWitness[];
  readonly storedBeforeReadGlobalKeys: readonly FrontFactsKeyWitness[];
  readonly forwardStoredGlobalKeys: readonly FrontFactsKeyWitness[];
  readonly optionalReturnFnKeys: readonly FrontFactsKeyWitness[];
  readonly arithmeticReturnFnKeys: readonly FrontFactsTypedWitness[];
  readonly returnFieldFnKeys: readonly FrontFactsFieldsWitness[];
  readonly optionalParamFnKeys: readonly FrontFactsIndicesWitness[];
  readonly optionalFieldGlobalKeys: readonly FrontFactsFieldsWitness[];
  readonly dynamicObjectEntryGlobalKeys: readonly FrontFactsKeyWitness[];
  readonly reassignedModuleKeys: readonly FrontFactsKeyWitness[];
}

/** Per-file union-additive whole-program facts cached in `front-facts-v5` so
 * warm incremental builds scan only `dirtyParts` instead of walking all files
 * on `pre-collect`, `collect`, or `root-wave` queries. */
export interface FrontFactsWholeProgramFile {
  readonly builtinWrittenMemberKeys: readonly string[];
  readonly globalWriteNames: readonly string[];
  readonly globalWriteComputed: boolean;
  readonly globalWriteUnknownNames: boolean;
  readonly readsExitCode: boolean;
  readonly patchesStdio: boolean;
  readonly consoleOptionsFact: boolean;
  readonly thenablesMayBeDefined: boolean;
  readonly holdsConstructorValue: boolean;
  readonly usesCompressionStreams: boolean;
  readonly usesTypedWebStreams: boolean;
  readonly deletedPropAny: boolean;
  readonly deletedPropNames: readonly string[];
  readonly hasMockTrackerCall: boolean;
  readonly hasReceiverReaderFn: boolean;
  readonly hasNpmOrIslandImport: boolean;
  readonly touchesInspectTables: boolean;
  readonly hasNewProxy: boolean;
}

export interface FrontFactsEarlyBinding {
  readonly kind: "lexical" | "var" | "class";
  readonly nameStart: number;
  readonly nameEnd: number;
  readonly refStart: number;
  readonly refEnd: number;
  readonly foldedStart: number;
  readonly foldedEnd: number;
}

export interface FrontFactsEnumObjectEntry {
  readonly file: string;
  readonly firstStart: number;
  readonly firstEnd: number;
  readonly lastStart: number;
  readonly lastEnd: number;
  readonly name: string;
  readonly entries: readonly EnumObjectEntry[];
}

export interface FrontFactsEnumObjectsSnapshot {
  readonly allNonConstEnumNames: readonly string[];
  readonly used: readonly FrontFactsEnumObjectEntry[];
}

export interface FrontFactsCycleEarlyEntry {
  readonly moduleFile: string;
  readonly kind: "lexical" | "var" | "class";
  readonly nameStart: number;
  readonly nameEnd: number;
  readonly refFile: string;
  readonly refStart: number;
  readonly refEnd: number;
  readonly foldedFile: string;
  readonly foldedStart: number;
  readonly foldedEnd: number;
  readonly settledFiles: readonly string[];
  readonly localNames: readonly (readonly [string, string])[];
}

export interface FrontFactsCycleEarlySnapshot {
  readonly exactCycleFiles: readonly string[];
  readonly singleRoot: boolean;
  readonly bindings: readonly FrontFactsCycleEarlyEntry[];
}

export interface FrontFactsFileEntry {
  readonly path: string;
  readonly textDigest: string;
  readonly surfaceDigest: string;
  readonly classProtocolsDigest: string;
  readonly ownershipExposureDigest: string;
  readonly regexCaptureExportDigest: string;
  readonly outboundCrossFileDigest: string;
  readonly ownPostScanDigest: string;
  readonly wholeProgramFacts: FrontFactsWholeProgramFile | null;
  readonly moduleEarlyBindings: readonly FrontFactsEarlyBinding[] | null;
  readonly collect: FrontFactsFileCollect | null;
  /** Raw encoded bytes of `collect` so unchanged files are copied verbatim on
   * write without re-encoding all 749 files on a 1-file edit. */
  readonly collectRaw?: Uint8Array | null;
}

export interface FrontFactsSnapshot {
  readonly preHeaderDigest: string;
  readonly postHeaderDigest: string;
  readonly nodeIslandsKey: string;
  readonly hasUnitRecords: boolean;
  readonly internedUnions: readonly IrUnionDef[];
  readonly internedShapes: readonly IrRecordShape[];
  readonly shapeExtensions: readonly FrontFactsShapeExtension[];
  readonly fnSigDeltas: readonly FrontFactsFnSigDelta[];
  readonly methodSigDeltas: readonly FrontFactsMethodSigDelta[];
  readonly staticFieldDeltas: readonly FrontFactsStaticFieldDelta[];
  readonly globalDeltas: readonly FrontFactsGlobalDelta[];
  readonly witnesses: FrontFactsWitnesses;
  readonly elementStates: ElementStatesGlobalSnapshot;
  readonly optionalElementKeys: readonly string[];
  readonly foreignElementKeys: readonly string[];
  readonly genericBuilderDeclKeys: readonly string[];
  readonly nanCodedCrossFiles: readonly string[];
  readonly recordFlowCrossFiles: readonly string[];
  readonly ownedPrivateFieldFiles: readonly string[];
  readonly hasAnyOwnedPrivateField: boolean;
  /** Exact connected peer-file edges for cross-file risk analyses (`nanCoded`,
   * `recordFlows`, `ownedPrivateField`, `unindexedParamCross`) so lazy scans
   * expand only to peer components instead of scanning all program files. */
  readonly crossRiskPeers: readonly (readonly [string, readonly string[]])[];
  readonly enumObjects: FrontFactsEnumObjectsSnapshot | null;
  readonly cycleEarlyBindings: FrontFactsCycleEarlySnapshot | null;
  readonly memberCallReceivers: MemberCallReceiversSnapshot | null;
  readonly classProtocols: ClassProtocolsSnapshot | null;
  readonly files: readonly FrontFactsFileEntry[];
}

/** Diagnostic / test stats for front-facts-v1 execution on one build. */
export interface FrontFactsStats {
  mode: "disabled" | "cold" | "header-miss" | "surface-miss" | "fallback" | "scoped" | "noop";
  reason: string;
  totalFiles: number;
  dirtyFiles: number;
  prefetchedSymbolFiles: number;
  collectReplayedFiles: number;
  classesHits?: number;
  classesMisses?: number;
  fnsHits?: number;
  fnsMisses?: number;
  globalsHits?: number;
  globalsMisses?: number;
  bailReasons?: Readonly<Record<string, number>>;
  classProtocolsHit?: boolean;
  classProtocolsReason?: string;
  scannedFiles: number;
  lazyScannedFiles: number;
  verified: boolean;
}

/** Stable structural index of module-level and class-member declarations,
 * keyed without unstable numeric IDs or shifted byte offsets.
 *
 * Construction performs ZERO checker RPCs: already-known symbols (`fnSigsBySymbol`,
 * `genericFnsBySymbol`, `globalsBySymbol`) and AST declaration/parameter nodes
 * are indexed directly in memory, while symbol resolution for method/field/param
 * keys happens lazily on demand (`keyOfSymbol` via AST declaration lookup;
 * `symbolOfKey` via batched `prefetchKeys`). */
export class FrontDeclIndex {
  private readonly checker: ts.TypeChecker;
  readonly symToKey = new Map<ts.Symbol, string>();
  readonly keyToSym = new Map<string, ts.Symbol>();
  readonly nodeToKey = new Map<ts.Node, string>();
  readonly keyToNode = new Map<string, ts.Node>();
  readonly keyToFile = new Map<string, string>();
  private readonly declNodeToKey = new Map<ts.Node, string>();
  private readonly keyToNameNode = new Map<string, ts.Node>();
  readonly fnSigByName = new Map<string, { sig: FnSig; symbol: ts.Symbol; file: string }>();
  readonly globalById = new Map<string, { global: IrGlobal; file: string }>();

  constructor(lowerer: Lowerer, parts: readonly FileParts[]) {
    this.checker = lowerer.checker;
    const registerSym = (key: string, sym: ts.Symbol, file: string): void => {
      if (!this.symToKey.has(sym)) this.symToKey.set(sym, key);
      if (!this.keyToSym.has(key)) this.keyToSym.set(key, sym);
      this.keyToFile.set(key, file);
    };
    const registerLazySym = (
      key: string,
      declNode: ts.Node,
      nameNode: ts.Node,
      file: string,
    ): void => {
      if (!this.declNodeToKey.has(declNode)) this.declNodeToKey.set(declNode, key);
      if (!this.keyToNameNode.has(key)) this.keyToNameNode.set(key, nameNode);
      this.keyToFile.set(key, file);
    };
    const registerNode = (key: string, node: ts.Node, file: string): void => {
      if (!this.nodeToKey.has(node)) this.nodeToKey.set(node, key);
      if (!this.keyToNode.has(key)) this.keyToNode.set(key, node);
      this.keyToFile.set(key, file);
    };

    // 1. Top-level non-generic functions (stable qualified sig.name)
    for (const [symbol, sig] of lowerer.fnSigsBySymbol) {
      const decl = symbol.valueDeclaration ?? symbol.declarations[0];
      const file = decl !== undefined ? ts.getSourceFileOfNode(decl).fileName : "";
      const key = `fn:${sig.name}`;
      registerSym(key, symbol, file);
      if (decl !== undefined) registerNode(key, decl, file);
      this.fnSigByName.set(sig.name, { sig, symbol, file });
      if (decl !== undefined && ts.isFunctionLikeDeclaration(decl)) {
        const params = decl.parameters.nodes;
        for (let i = 0; i < params.length; i++) {
          const p = params[i];
          if (p !== undefined && ts.isIdentifier(p.name)) {
            registerLazySym(`${key}#p${i}`, p, p.name, file);
          }
        }
      }
    }

    // 2. Top-level generic functions (stable qualifiedName)
    for (const [symbol, info] of lowerer.genericFnsBySymbol) {
      const file = ts.getSourceFileOfNode(info.decl).fileName;
      const key = `gfn:${info.qualifiedName}`;
      registerSym(key, symbol, file);
      registerNode(key, info.decl, file);
      const params = info.decl.parameters.nodes;
      for (let i = 0; i < params.length; i++) {
        const p = params[i];
        if (p !== undefined && ts.isIdentifier(p.name)) {
          registerLazySym(`${key}#p${i}`, p, p.name, file);
        }
      }
    }

    // 3. Classes: methods, static methods, static fields, generic class methods
    for (const info of lowerer.classes.values()) {
      const cName = info.def.name;
      const cFile = info.decl != null ? ts.getSourceFileOfNode(info.decl).fileName : "";
      if (info.decl != null) {
        registerNode(`cls:${cName}`, info.decl, cFile);
        for (const member of info.decl.members.nodes) {
          if (ts.isConstructorDeclaration(member) && member.body !== undefined) {
            const params = member.parameters.nodes;
            for (let i = 0; i < params.length; i++) {
              const p = params[i];
              if (p !== undefined && ts.isIdentifier(p.name)) {
                registerLazySym(`cls:${cName}#ctor#p${i}`, p, p.name, cFile);
              }
            }
          }
        }
      }
      for (const { mName, member } of lowerer.classMethodMembers(info, true)) {
        const mFile = ts.getSourceFileOfNode(member).fileName;
        const key = `cm:${cName}:${mName}`;
        registerNode(key, member, mFile);
        if (
          member.name !== undefined &&
          (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
        ) {
          registerLazySym(key, member, member.name, mFile);
        }
        const params = member.parameters.nodes;
        for (let i = 0; i < params.length; i++) {
          const p = params[i];
          if (p !== undefined && ts.isIdentifier(p.name)) {
            registerLazySym(`${key}#p${i}`, p, p.name, mFile);
          }
        }
      }
      if (info.staticMethods !== undefined) {
        for (const [mName, entry] of info.staticMethods) {
          const mFile = ts.getSourceFileOfNode(entry.member).fileName;
          const key = `csm:${cName}:${mName}`;
          registerNode(key, entry.member, mFile);
          if (
            entry.member.name !== undefined &&
            (ts.isIdentifier(entry.member.name) || ts.isStringLiteral(entry.member.name))
          ) {
            registerLazySym(key, entry.member, entry.member.name, mFile);
          }
          const params = entry.member.parameters.nodes;
          for (let i = 0; i < params.length; i++) {
            const p = params[i];
            if (p !== undefined && ts.isIdentifier(p.name)) {
              registerLazySym(`${key}#p${i}`, p, p.name, mFile);
            }
          }
        }
      }
      for (const field of info.staticFields) {
        const decl = field.initializer.parent;
        const fFile = ts.getSourceFileOfNode(field.initializer).fileName;
        const key = `csf:${cName}:${field.name}`;
        if (ts.isPropertyDeclaration(decl)) {
          registerNode(key, decl, fFile);
          registerLazySym(key, decl, decl.name, fFile);
        }
      }
    }

    // 4. Generic class methods (AST class declarations with typeParameters or generic methods)
    for (const fp of parts) {
      const file = fp.sf.fileName;
      for (const cls of fp.classDecls) {
        const cName = lowerer.classNamer(cls);
        const clsGeneric = (cls.typeParameters?.nodes.length ?? 0) > 0;
        for (const member of cls.members.nodes) {
          if (clsGeneric && ts.isConstructorDeclaration(member) && member.body !== undefined) {
            const params = member.parameters.nodes;
            for (let i = 0; i < params.length; i++) {
              const p = params[i];
              if (p !== undefined && ts.isIdentifier(p.name)) {
                registerLazySym(`cgc:${cName}#ctor#p${i}`, p, p.name, file);
              }
            }
            continue;
          }
          if (!ts.isMethodDeclaration(member) || member.body === undefined) continue;
          const isGenericMethod = (member.typeParameters?.nodes.length ?? 0) > 0;
          if (!clsGeneric && !isGenericMethod) continue;
          if (!ts.isIdentifier(member.name) && !ts.isStringLiteral(member.name)) continue;
          const isStatic = (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static) !== 0;
          const key = `cgm:${cName}:${isStatic ? "S" : "I"}:${member.name.text}`;
          registerNode(key, member, file);
          registerLazySym(key, member, member.name, file);
          const params = member.parameters.nodes;
          for (let i = 0; i < params.length; i++) {
            const p = params[i];
            if (p !== undefined && ts.isIdentifier(p.name)) {
              registerLazySym(`${key}#p${i}`, p, p.name, file);
            }
          }
        }
      }
    }

    // 5. Module globals & top-level variable declarations (and arrow/fn-expr initializers)
    const globalFileById = new Map<string, string>();
    for (const [declNode, global] of lowerer.globalsByDeclNode) {
      const file = ts.getSourceFileOfNode(declNode).fileName;
      globalFileById.set(global.id, file);
      const key = `g:${global.id}`;
      registerNode(key, declNode, file);
      if (ts.isVariableDeclaration(declNode) && ts.isIdentifier(declNode.name)) {
        registerLazySym(key, declNode, declNode.name, file);
        if (
          declNode.initializer !== undefined &&
          (ts.isArrowFunction(declNode.initializer) ||
            ts.isFunctionExpression(declNode.initializer))
        ) {
          const vKey = `vinit:${global.id}`;
          registerNode(vKey, declNode.initializer, file);
          const params = declNode.initializer.parameters.nodes;
          for (let i = 0; i < params.length; i++) {
            const p = params[i];
            if (p !== undefined && ts.isIdentifier(p.name)) {
              registerLazySym(`${vKey}#p${i}`, p, p.name, file);
            }
          }
        }
      }
    }
    for (const [sym, global] of lowerer.globalsBySymbol) {
      const key = `g:${global.id}`;
      let file = globalFileById.get(global.id) ?? "";
      if (file === "") {
        const decl = sym.valueDeclaration ?? sym.declarations[0];
        if (decl !== undefined) file = ts.getSourceFileOfNode(decl).fileName;
      }
      globalFileById.set(global.id, file);
      registerSym(key, sym, file);
    }
    for (const global of lowerer.globalsList) {
      this.globalById.set(global.id, {
        global,
        file: globalFileById.get(global.id) ?? "",
      });
    }
  }

  /** Resolves a symbol's structural declKey with ZERO checker RPCs by matching
   * already-known symbols first, then its AST valueDeclaration/declarations. */
  keyOfSymbol(sym: ts.Symbol): string | undefined {
    const direct = this.symToKey.get(sym);
    if (direct !== undefined) return direct;
    const vd = sym.valueDeclaration;
    if (vd !== undefined) {
      const key = this.declNodeToKey.get(vd);
      if (key !== undefined) {
        this.symToKey.set(sym, key);
        if (!this.keyToSym.has(key)) this.keyToSym.set(key, sym);
        return key;
      }
    }
    const decls = sym.declarations;
    for (let i = 0; i < decls.length; i++) {
      const d = decls[i];
      if (d === undefined) continue;
      const key = this.declNodeToKey.get(d);
      if (key !== undefined) {
        this.symToKey.set(sym, key);
        if (!this.keyToSym.has(key)) this.keyToSym.set(key, sym);
        return key;
      }
    }
    return undefined;
  }

  hasSymbol(sym: ts.Symbol): boolean {
    return this.keyOfSymbol(sym) !== undefined;
  }

  /** Batch-prefetches checker symbols for all unresolved `keys` in ONE RPC wave. */
  prefetchKeys(keys: Iterable<string>): void {
    const nodes: ts.Node[] = [];
    for (const key of keys) {
      if (this.keyToSym.has(key)) continue;
      const nameNode = this.keyToNameNode.get(key);
      if (nameNode !== undefined) nodes.push(nameNode);
    }
    if (nodes.length > 0) this.checker.prefetchSymbolsAtExact(nodes);
  }

  /** Resolves a structural declKey to its `ts.Symbol` (lazily if not already cached). */
  symbolOfKey(key: string): ts.Symbol | undefined {
    const direct = this.keyToSym.get(key);
    if (direct !== undefined) return direct;
    const nameNode = this.keyToNameNode.get(key);
    if (nameNode === undefined) return undefined;
    const sym = this.checker.getSymbolAtLocation(nameNode);
    if (sym === undefined) return undefined;
    this.keyToSym.set(key, sym);
    if (!this.symToKey.has(sym)) this.symToKey.set(sym, key);
    return sym;
  }
}

/** Pre-`scans` state captured for delta extraction, rollback on fallback, and
 * SCRIPTC_INCR_VERIFY=1 full-vs-scoped comparison. */
export interface PreScansSnapshot {
  readonly shapesCount: number;
  readonly unionsCount: number;
  readonly unionJournalSizes: readonly number[];
  readonly fnSigs: readonly {
    readonly sig: FnSig;
    readonly paramTypes: readonly IrType[];
    readonly returnType: IrType;
  }[];
  readonly methods: readonly {
    readonly className: string;
    readonly file: string;
    readonly isStatic: boolean;
    readonly methodName: string;
    readonly sig: ClassMethodSignature;
    readonly paramTypes: readonly IrType[];
    readonly ret: IrType;
  }[];
  readonly staticFields: readonly {
    readonly className: string;
    readonly field: ClassInfo["staticFields"][number];
    readonly type: IrType;
    readonly runtimeOptional: true | undefined;
  }[];
  readonly globals: readonly {
    readonly global: IrGlobal;
    readonly type: IrType;
    readonly tdz: true | undefined;
  }[];
  readonly runtimeOptionalGlobals: ReadonlySet<IrGlobal>;
  readonly runtimeOptionalArithmeticGlobals: ReadonlySet<IrGlobal>;
  readonly runtimeOptionalBindingTypes: ReadonlyMap<ts.Symbol, IrType>;
  readonly jsWidenedBindings: ReadonlySet<ts.Symbol>;
}

/** Captures all pre-`scans` mutable fields on `Lowerer` so deltas can be computed
 * cleanly and rolled back if a scoped-dirty scan must fall back or verify. */
export function capturePreScansState(lowerer: Lowerer): PreScansSnapshot {
  const fnSigs: { sig: FnSig; paramTypes: IrType[]; returnType: IrType }[] = [];
  for (const sig of lowerer.fnSigsBySymbol.values()) {
    fnSigs.push({
      sig,
      paramTypes: sig.params.map((p) => p.type),
      returnType: sig.returnType,
    });
  }
  const methods: {
    className: string;
    file: string;
    isStatic: boolean;
    methodName: string;
    sig: ClassMethodSignature;
    paramTypes: IrType[];
    ret: IrType;
  }[] = [];
  const staticFields: {
    className: string;
    field: ClassInfo["staticFields"][number];
    type: IrType;
    runtimeOptional: true | undefined;
  }[] = [];
  for (const info of lowerer.classes.values()) {
    const cName = info.def.name;
    const cFile = info.decl != null ? ts.getSourceFileOfNode(info.decl).fileName : "";
    const memberFileByName = new Map<string, string>();
    for (const { mName, member } of lowerer.classMethodMembers(info, true)) {
      memberFileByName.set(mName, ts.getSourceFileOfNode(member).fileName);
    }
    for (const [mName, sig] of info.methods) {
      methods.push({
        className: cName,
        file: memberFileByName.get(mName) ?? cFile,
        isStatic: false,
        methodName: mName,
        sig,
        paramTypes: sig.params.map((p) => p.type),
        ret: sig.ret,
      });
    }
    if (info.staticMethods !== undefined) {
      for (const [mName, sig] of info.staticMethods) {
        methods.push({
          className: cName,
          file: ts.getSourceFileOfNode(sig.member).fileName,
          isStatic: true,
          methodName: mName,
          sig,
          paramTypes: sig.params.map((p) => p.type),
          ret: sig.ret,
        });
      }
    }
    for (const field of info.staticFields) {
      staticFields.push({
        className: cName,
        field,
        type: field.type,
        runtimeOptional: field.runtimeOptional,
      });
    }
  }
  const globals: { global: IrGlobal; type: IrType; tdz: true | undefined }[] = [];
  for (const global of lowerer.globalsList) {
    globals.push({ global, type: global.type, tdz: global.tdz });
  }
  return {
    shapesCount: lowerer.shapes.shapes.length,
    unionsCount: lowerer.unions.unions.length,
    unionJournalSizes: lowerer.unions.journalSizes(),
    fnSigs,
    methods,
    staticFields,
    globals,
    runtimeOptionalGlobals: new Set(lowerer.runtimeOptionalGlobals),
    runtimeOptionalArithmeticGlobals: new Set(lowerer.runtimeOptionalArithmeticGlobals),
    runtimeOptionalBindingTypes: new Map(lowerer.runtimeOptionalBindingTypes),
    jsWidenedBindings: new Set(lowerer.jsWidenedBindings),
  };
}

/** Restores `Lowerer` back to `pre` (reverting shape extensions, signature/global
 * mutations, and all `scans`-populated maps/sets). */
export function restorePreScansState(lowerer: Lowerer, pre: PreScansSnapshot): void {
  lowerer.shapes.rollbackScansCheckpoint();
  lowerer.unions.rollbackScansCheckpoint();
  for (const entry of pre.fnSigs) {
    for (let i = 0; i < entry.paramTypes.length; i++) {
      entry.sig.params[i]!.type = entry.paramTypes[i]!;
    }
    entry.sig.returnType = entry.returnType;
  }
  for (const entry of pre.methods) {
    for (let i = 0; i < entry.paramTypes.length; i++) {
      entry.sig.params[i]!.type = entry.paramTypes[i]!;
    }
    entry.sig.ret = entry.ret;
  }
  for (const entry of pre.staticFields) {
    entry.field.type = entry.type;
    if (entry.runtimeOptional === undefined) delete entry.field.runtimeOptional;
    else entry.field.runtimeOptional = entry.runtimeOptional;
  }
  for (const entry of pre.globals) {
    entry.global.type = entry.type;
    if (entry.tdz === undefined) delete entry.global.tdz;
    else entry.global.tdz = entry.tdz;
  }
  lowerer.runtimeOptionalGlobals.clear();
  for (const g of pre.runtimeOptionalGlobals) lowerer.runtimeOptionalGlobals.add(g);
  lowerer.runtimeOptionalArithmeticGlobals.clear();
  for (const g of pre.runtimeOptionalArithmeticGlobals)
    lowerer.runtimeOptionalArithmeticGlobals.add(g);
  lowerer.runtimeOptionalBindingTypes.clear();
  for (const [s, t] of pre.runtimeOptionalBindingTypes)
    lowerer.runtimeOptionalBindingTypes.set(s, t);
  lowerer.jsWidenedBindings.clear();
  for (const s of pre.jsWidenedBindings) lowerer.jsWidenedBindings.add(s);

  lowerer.runtimeOptionalAssignedSymbols.clear();
  lowerer.runtimeOptionalGenericArguments.clear();
  lowerer.runtimeOptionalGenericReturns.clear();
  lowerer.runtimeOptionalFunctionReturns.clear();
  lowerer.runtimeOptionalPatternTypes.clear();
  lowerer.runtimeOptionalReduceTypes.clear();
  lowerer.runtimeOptionalAssertions.clear();
  lowerer.runtimeOptionalRecordsKeptDeclared.clear();
  lowerer.presentElementCalls.clear();
  lowerer.presentElementLoops.clear();
  lowerer.instanceElementLoops.clear();
  lowerer.dateJsonBindings.clear();
  lowerer.earlyReadVars.clear();
  lowerer.storedBeforeReadVars.clear();
  lowerer.forwardStoredVars.clear();
  lowerer.nanCodedReads = null;
  lowerer.elementFacts = null;
  lowerer.foreignElementKeys = new Set();
}

/** Captures runtime-optional scan internal outputs passed back from
 * `Lowerer.analyzeRuntimeOptionalArrayReads` for recording or soundness check. */
export interface RuntimeOptionalScanCapture {
  readonly optionalReturns: ReadonlySet<ts.Symbol>;
  readonly arithmeticReturns: ReadonlyMap<ts.Symbol, IrType>;
  readonly returnFields: ReadonlyMap<ts.Symbol, ReadonlySet<string>>;
  readonly optionalParams: ReadonlyMap<ts.Symbol, ReadonlySet<number>>;
  readonly optionalFields: ReadonlyMap<ts.Symbol, ReadonlySet<string>>;
  readonly dynamicObjectEntryRows: ReadonlySet<ts.Symbol>;
  readonly reassigned: ReadonlySet<ts.Symbol>;
  readonly elementStates: ElementStatesGlobalSnapshot;
  readonly optionalElementKeys: readonly string[];
  readonly genericBuilderNodes: ReadonlySet<ts.Node>;
  readonly nanCodedCrossFiles: ReadonlySet<string>;
  readonly nanCodedExternalInteraction: boolean;
  readonly recordFlowCrossFiles: ReadonlySet<string>;
  readonly recordFlowExternalInteraction: boolean;
  readonly ownedPrivateFieldFiles: ReadonlySet<string>;
  readonly ownershipQueriedPrivateField: boolean;
  readonly freshDynamicExternalQuery: boolean;
  /** Exact peer-file adjacency across `nanCoded`, `recordFlows`, `ownership`. */
  readonly crossRiskPeers: ReadonlyMap<string, ReadonlySet<string>>;
  /** Cross-file outbound effects observed per source file during the scan. */
  readonly outboundByFile: Map<string, Set<string>>;
}

/** Seeded cross-file state passed INTO `Lowerer.analyzeRuntimeOptionalArrayReads`
 * when running a scoped-dirty or lazy-file scan. */
export interface RuntimeOptionalScanSeed {
  /** True when scanning a dirty subset (checks soundness); false when lazily
   * scanning an unchanged file whose unit missed `unit-reuse` (preserves
   * already-replayed global signatures/globals and populates only local maps). */
  readonly lazyUnchanged: boolean;
  readonly assignedGlobals: ReadonlySet<ts.Symbol>;
  readonly optionalReturns: ReadonlySet<ts.Symbol>;
  readonly arithmeticReturns: ReadonlyMap<ts.Symbol, IrType>;
  readonly returnFields: ReadonlyMap<ts.Symbol, ReadonlySet<string>>;
  readonly optionalParams: ReadonlyMap<ts.Symbol, ReadonlySet<number>>;
  readonly optionalFields: ReadonlyMap<ts.Symbol, ReadonlySet<string>>;
  readonly dynamicObjectEntryRows: ReadonlySet<ts.Symbol>;
  readonly reassigned: ReadonlySet<ts.Symbol>;
  readonly elementStates: ElementStatesGlobalSnapshot;
  readonly optionalElementKeys: readonly string[];
  readonly parameterCaptureSymbols: ReadonlySet<ts.Symbol>;
  readonly genericBuilderNodes: ReadonlySet<ts.Node>;
  /** All program parts (so `functionDeclBySymbol` knows declarations across files
   * without walking unchanged file bodies). */
  readonly allParts: readonly FileParts[];
  /** Zero-importer leaf files among the dirty set (no unchanged file can import
   * or reference symbols declared in these files). */
  readonly dirtyLeafFiles?: ReadonlySet<string>;
}

/* ── Pure-AST digests (ZERO checker RPCs) ──────────────────────────────── */

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Text digest of a source file, folded with optional proven-facts identity. */
export function fileTextDigest(
  sf: ts.SourceFile,
  precomputedDigest: string | undefined,
  fileFactsKey: string | null,
): string {
  const base = precomputedDigest ?? sha256Hex(sf.text);
  return fileFactsKey === null ? base : sha256Hex(`${base}\0${fileFactsKey}`);
}

/** Whether a top-level arrow/function-expr has an explicit return type AND
 * explicitly annotated parameters so edits inside its block body cannot change
 * its TypeScript type. */
function isOpaqueTypedFnExpr(node: ts.Expression): ts.Block | null {
  let inner: ts.Expression = node;
  while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
  if (!ts.isArrowFunction(inner) && !ts.isFunctionExpression(inner)) return null;
  if (inner.type === undefined || !ts.isBlock(inner.body)) return null;
  for (const param of inner.parameters.nodes) {
    if (param.type === undefined) return null;
  }
  return inner.body;
}

/** Pure-AST surface digest of `sf`: hashes the entire file EXCEPT opaque bodies
 * (bodies of top-level functions/methods/ctors/setters with explicit return
 * types, and top-level typed arrow/fn-expr initializers with explicit param and
 * return types). Runs in microseconds with ZERO checker RPCs. */
export function fileSurfaceDigest(sf: ts.SourceFile): string {
  const skips: { start: number; end: number }[] = [];
  const addSkip = (node: ts.Node): void => {
    skips.push({ start: node.pos, end: node.end });
  };
  for (const stmt of sf.statements.nodes) {
    if (ts.isFunctionDeclaration(stmt)) {
      if (stmt.body !== undefined && stmt.type !== undefined) addSkip(stmt.body);
      continue;
    }
    if (ts.isClassDeclaration(stmt)) {
      for (const member of stmt.members.nodes) {
        if (ts.isConstructorDeclaration(member) && member.body !== undefined) {
          addSkip(member.body);
        } else if (ts.isSetAccessorDeclaration(member) && member.body !== undefined) {
          addSkip(member.body);
        } else if (
          (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member)) &&
          member.body !== undefined &&
          member.type !== undefined
        ) {
          addSkip(member.body);
        }
      }
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
      for (const decl of stmt.declarationList.declarations.nodes) {
        if (decl.initializer === undefined) continue;
        const block = isOpaqueTypedFnExpr(decl.initializer);
        if (block !== null) addSkip(block);
      }
    }
  }
  if (skips.length === 0) return sha256Hex(sf.text);
  skips.sort((a, b) => a.start - b.start);
  const hash = createHash("sha256");
  const text = sf.text;
  let cursor = 0;
  for (let i = 0; i < skips.length; i++) {
    const span = skips[i]!;
    if (span.start < cursor) continue;
    hash.update(text.slice(cursor, span.start));
    hash.update("{}");
    cursor = span.end;
  }
  if (cursor < text.length) hash.update(text.slice(cursor));
  return hash.digest("hex");
}

const LEAF_IMPORT_CALL_KINDS = new Set<ts.SyntaxKind>([ts.SyntaxKind.CallExpression]);

/** Whether `sf` is a zero-export, non-ambient ES module whose top-level scope
 * is isolated from every other file in the program (pure-AST, zero checker RPCs). */
export function isZeroExportModule(sf: ts.SourceFile): boolean {
  if (sf.isDeclarationFile) return false;
  if (sf.text.includes("module.exports") || sf.text.includes("exports.")) return false;
  let isModule = false;
  for (const stmt of sf.statements.nodes) {
    if (ts.isImportDeclaration(stmt) || ts.isImportEqualsDeclaration(stmt)) {
      isModule = true;
      continue;
    }
    if (ts.isExportDeclaration(stmt)) {
      if (
        stmt.moduleSpecifier === undefined &&
        stmt.exportClause !== undefined &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.nodes.length === 0
      ) {
        isModule = true;
        continue;
      }
      return false;
    }
    if (ts.isExportAssignment(stmt) || ts.isModuleDeclaration(stmt)) return false;
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    if (mods !== undefined) {
      for (const m of mods) {
        if (m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DeclareKeyword) {
          return false;
        }
      }
    }
  }
  return isModule;
}

/** Whether `sf` has zero exports and zero importers across `parts` (checking
 * both static/require `moduleEdges` and any dynamic `import(...)` in other
 * files). Edits to a leaf module's own top-level statements cannot change any
 * other file's types during `collect` or `scans`; outbound cross-file effects
 * and post-collection shape/union tables remain verified in full. */
export function isZeroImporterLeafModule(
  sf: ts.SourceFile,
  parts: readonly FileParts[],
  moduleEdges: ReadonlyMap<ts.SourceFile, readonly CycleEdge[]> | undefined,
  program: ts.Program,
): boolean {
  if (moduleEdges === undefined) return false;
  if (!isZeroExportModule(sf)) return false;
  const targetPath = sf.fileName;
  for (const [from, list] of moduleEdges) {
    if (from.fileName === targetPath) continue;
    for (let i = 0; i < list.length; i++) {
      if (list[i]!.dep.fileName === targetPath) return false;
    }
  }
  for (let i = 0; i < parts.length; i++) {
    const other = parts[i]!.sf;
    if (other.fileName === targetPath) continue;
    if (!other.text.includes("import(")) continue;
    let mayImport = false;
    ts.walkPreorderNodes(
      other,
      (node) => {
        if (mayImport) return "stop";
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const arg = node.arguments.nodes[0];
          if (arg === undefined || !ts.isStringLiteralLike(arg)) {
            mayImport = true;
            return "stop";
          }
          const dep = resolveImport(program, other, arg.text);
          if (dep !== null && dep.fileName === targetPath) {
            mayImport = true;
            return "stop";
          }
        }
        return undefined;
      },
      LEAF_IMPORT_CALL_KINDS,
    );
    if (mayImport) return false;
  }
  return true;
}

const OWNERSHIP_EXPOSURE_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.SpreadAssignment,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ObjectBindingPattern,
  ts.SyntaxKind.ElementAccessExpression,
  ts.SyntaxKind.CallExpression,
]);

/** Pure-AST digest of `ArrayOwnership` private-field exposure sites in `sf`.
 * Checked only when the program has at least one owned private array field. */
export function fileOwnershipExposureDigest(sf: ts.SourceFile): string {
  const tokens: string[] = [];
  ts.walkPreorderNodes(
    sf,
    (node) => {
      if (ts.isSpreadAssignment(node)) {
        tokens.push("S");
      } else if (ts.isForInStatement(node)) {
        tokens.push("F");
      } else if (ts.isObjectBindingPattern(node)) {
        for (const el of node.elements.nodes) {
          const name = el.propertyName ?? el.name;
          if (
            !el.dotDotDotToken &&
            (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name))
          ) {
            tokens.push(`D:${name.text}`);
          } else {
            tokens.push("D:*");
          }
        }
      } else if (ts.isElementAccessExpression(node)) {
        const key = withoutParenthesesTypeWrappers(node.argumentExpression);
        if (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) {
          tokens.push(`K:${key.text}`);
        } else if (!ts.isNumericLiteral(key)) {
          tokens.push("K:*");
        }
      } else if (ts.isCallExpression(node)) {
        const callee = withoutParenthesesTypeWrappers(node.expression);
        if (
          ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          (callee.expression.text === "Object" || callee.expression.text === "Reflect")
        ) {
          tokens.push(`C:${callee.expression.text}.${callee.name.text}`);
        } else if (ts.isIdentifier(callee) && callee.text === "structuredClone") {
          tokens.push("C:structuredClone");
        }
      }
      return undefined;
    },
    OWNERSHIP_EXPOSURE_KINDS,
  );
  if (tokens.length === 0) return "";
  tokens.sort();
  return sha256Hex(tokens.join("\n"));
}

/** Pure-AST digest of regex match/exec/split calls in `sf` (for detecting if an
 * exported function might newly start/stop returning a regex capture array). */
export function fileRegexCaptureDigest(sf: ts.SourceFile): string {
  const text = sf.text;
  const hasExec = text.includes(".exec(");
  const hasMatch = text.includes(".match(");
  const hasSplit = text.includes(".split(");
  if (!hasExec && !hasMatch && !hasSplit) return "";
  const tokens: string[] = [];
  ts.walkPreorderNodes(sf, (node) => {
    if (!ts.isCallExpression(node)) return undefined;
    const callee = withoutParenthesesTypeWrappers(node.expression);
    if (!ts.isPropertyAccessExpression(callee)) return undefined;
    const m = callee.name.text;
    if (m === "exec" || m === "match" || m === "split") {
      tokens.push(`${m}:${sf.text.slice(node.pos, node.end)}`);
    }
    return undefined;
  });
  if (tokens.length === 0) return "";
  tokens.sort();
  return sha256Hex(tokens.join("\n"));
}

/** Computes the pre-collection header digest (before `prefetchProgramSymbols`,
 * using `program.fileDigests` to avoid `.d.ts` RPCs). */
export function computePreHeaderDigest(
  program: ts.Program,
  files: readonly ts.SourceFile[],
  loweringKey: string,
  otherFileDigests: ReadonlyMap<string, string> | undefined,
): string {
  const hash = createHash("sha256");
  hash.update(`${FRONT_FACTS_MAGIC}\n${IR_VERSION}\n${IR_CODEC_LAYOUT}\n`);
  hash.update(`lowering=${loweringKey}\n`);
  hash.update(`files=${files.length}\n`);
  const ownNames = new Set<string>();
  for (let i = 0; i < files.length; i++) {
    const name = files[i]!.fileName;
    ownNames.add(name);
    hash.update(`own:${name}\n`);
  }
  const supplied = otherFileDigests ?? program.fileDigests;
  const others: string[] = [];
  const canUseNames =
    typeof program.getSourceFileNames === "function" &&
    (supplied !== undefined || program.hasSourceTextHost === true);
  if (canUseNames) {
    for (const name of program.getSourceFileNames()) {
      if (ownNames.has(name)) continue;
      const pre = supplied?.get(name);
      if (pre !== undefined) {
        others.push(`${name}\n${pre}\n`);
        continue;
      }
      const text =
        program.hasSourceTextHost === true
          ? (program.getSourceText(name) ?? program.getSourceFile(name)?.text)
          : program.getSourceFile(name)?.text;
      if (text !== undefined) others.push(`${name}\n${sha256Hex(text)}\n`);
    }
  } else {
    for (const sf of program.getSourceFiles()) {
      if (!ownNames.has(sf.fileName)) others.push(`${sf.fileName}\n${sha256Hex(sf.text)}\n`);
    }
  }
  others.sort();
  for (let i = 0; i < others.length; i++) hash.update(others[i]!);
  return hash.digest("hex");
}

/** Computes the post-collection header digest (includes `nodeIslandsKey`,
 * `computedEnvironmentWrite`, and the post-`collectProgram` shape/union tables
 * so any leaf-module edit that alters pre-`scans` shape or union IDs falls back
 * cleanly). */
export function computePostHeaderDigest(
  preHeaderDigest: string,
  nodeIslandsKey: string,
  computedEnvironmentWrite: boolean | null,
  shapes?: readonly IrRecordShape[],
  unions?: readonly IrUnionDef[],
): string {
  const hash = createHash("sha256");
  hash.update(preHeaderDigest);
  hash.update(`\nislands=${nodeIslandsKey}\n`);
  if (computedEnvironmentWrite !== null) {
    hash.update(`computedEnv=${computedEnvironmentWrite ? "1" : "0"}\n`);
  }
  if (shapes !== undefined) {
    hash.update(`shapes=${shapes.length}\n`);
    for (let i = 0; i < shapes.length; i++) {
      const s = shapes[i]!;
      hash.update(`${s.id}:`);
      for (let j = 0; j < s.fields.length; j++) {
        const f = s.fields[j]!;
        hash.update(`${f.name}=${typeKey(f.type)},`);
      }
      if (s.tuple) hash.update("T");
      if (s.indexValue !== undefined) hash.update(`I=${typeKey(s.indexValue)}`);
      if (s.declaredOrder !== undefined) hash.update(`O=${s.declaredOrder.join(",")}`);
      hash.update("\n");
    }
  }
  if (unions !== undefined) {
    hash.update(`unions=${unions.length}\n`);
    for (let i = 0; i < unions.length; i++) {
      const u = unions[i]!;
      hash.update(`${u.id}:`);
      for (let j = 0; j < u.arms.length; j++) hash.update(`${typeKey(u.arms[j]!)},`);
      hash.update("\n");
    }
  }
  return hash.digest("hex");
}

/* ── Delta extraction & snapshot construction ──────────────────────────── */

function computeOwnPostScanDigests(
  fnSigDeltas: readonly FrontFactsFnSigDelta[],
  methodSigDeltas: readonly FrontFactsMethodSigDelta[],
  staticFieldDeltas: readonly FrontFactsStaticFieldDelta[],
  globalDeltas: readonly FrontFactsGlobalDelta[],
  witnesses: FrontFactsWitnesses,
): Map<string, string> {
  const linesByFile = new Map<string, string[]>();
  const add = (file: string, line: string): void => {
    if (file === "") return;
    let list = linesByFile.get(file);
    if (list === undefined) {
      list = [];
      linesByFile.set(file, list);
    }
    list.push(line);
  };
  for (const d of fnSigDeltas) {
    const pStr = d.params.map((p) => `${p.index}=${typeKey(p.type)}`).join(",");
    const rStr = d.returnType === null ? "" : typeKey(d.returnType);
    add(d.file, `fn:${d.name}|p:${pStr}|r:${rStr}`);
  }
  for (const d of methodSigDeltas) {
    const pStr = d.params.map((p) => `${p.index}=${typeKey(p.type)}`).join(",");
    const rStr = d.ret === null ? "" : typeKey(d.ret);
    add(d.file, `m:${d.className}:${d.isStatic ? "S" : "I"}:${d.methodName}|p:${pStr}|r:${rStr}`);
  }
  for (const d of staticFieldDeltas) {
    add(
      d.file,
      `sf:${d.className}:${d.fieldName}|t:${typeKey(d.type)}|o:${d.runtimeOptional ? "1" : "0"}`,
    );
  }
  for (const d of globalDeltas) {
    add(
      d.file,
      `g:${d.id}|t:${typeKey(d.type)}|o:${d.isRuntimeOptional ? "1" : "0"}|tdz:${d.tdzCleared ? "1" : "0"}`,
    );
  }
  for (const w of witnesses.runtimeOptionalGlobalBindings)
    add(w.file, `wb:${w.declKey}=${typeKey(w.type)}`);
  for (const w of witnesses.runtimeOptionalAssignedGlobals) add(w.file, `wa:${w.declKey}`);
  for (const w of witnesses.runtimeOptionalGenericReturnKeys) add(w.file, `wgr:${w.declKey}`);
  for (const w of witnesses.runtimeOptionalRecordsKeptKeys) add(w.file, `wrk:${w.declKey}`);
  for (const w of witnesses.dateJsonGlobalKeys) add(w.file, `wdj:${w.declKey}`);
  for (const w of witnesses.runtimeOptionalFuncReturnKeys)
    add(w.file, `wfr:${w.declKey}=${typeKey(w.type)}`);
  for (const w of witnesses.earlyReadGlobalKeys) add(w.file, `wer:${w.declKey}`);
  for (const w of witnesses.storedBeforeReadGlobalKeys) add(w.file, `wsbr:${w.declKey}`);
  for (const w of witnesses.forwardStoredGlobalKeys) add(w.file, `wfs:${w.declKey}`);
  for (const w of witnesses.optionalReturnFnKeys) add(w.file, `wor:${w.declKey}`);
  for (const w of witnesses.arithmeticReturnFnKeys)
    add(w.file, `war:${w.declKey}=${typeKey(w.type)}`);
  for (const w of witnesses.returnFieldFnKeys)
    add(w.file, `wrf:${w.declKey}=${w.fields.join(",")}`);
  for (const w of witnesses.optionalParamFnKeys)
    add(w.file, `wop:${w.declKey}=${w.indices.join(",")}`);
  for (const w of witnesses.optionalFieldGlobalKeys)
    add(w.file, `wof:${w.declKey}=${w.fields.join(",")}`);
  for (const w of witnesses.dynamicObjectEntryGlobalKeys) add(w.file, `wdoe:${w.declKey}`);
  for (const w of witnesses.reassignedModuleKeys) add(w.file, `wra:${w.declKey}`);

  const out = new Map<string, string>();
  for (const [file, lines] of linesByFile) {
    lines.sort();
    out.set(file, sha256Hex(lines.join("\n")));
  }
  return out;
}

/** Extracts post-`scans` deltas and module-level witnesses relative to `pre`.
 * When `filterFiles` is non-null, extracts ONLY deltas/witnesses belonging to
 * files in `filterFiles` (used for dirty-file post-scan digest comparison). */
export function extractPostScansDeltas(
  lowerer: Lowerer,
  pre: PreScansSnapshot,
  declIndex: FrontDeclIndex,
  capture: RuntimeOptionalScanCapture,
  filterFiles: ReadonlySet<string> | null,
): {
  fnSigDeltas: FrontFactsFnSigDelta[];
  methodSigDeltas: FrontFactsMethodSigDelta[];
  staticFieldDeltas: FrontFactsStaticFieldDelta[];
  globalDeltas: FrontFactsGlobalDelta[];
  witnesses: FrontFactsWitnesses;
  ownPostScanDigests: Map<string, string>;
} {
  const keepFile = (file: string): boolean => filterFiles === null || filterFiles.has(file);

  const fnSigDeltas: FrontFactsFnSigDelta[] = [];
  for (const entry of pre.fnSigs) {
    const meta = declIndex.fnSigByName.get(entry.sig.name);
    const file = meta?.file ?? "";
    if (!keepFile(file)) continue;
    const changedParams: { index: number; type: IrType }[] = [];
    for (let i = 0; i < entry.paramTypes.length; i++) {
      const nowType = entry.sig.params[i]!.type;
      if (!typeEquals(entry.paramTypes[i]!, nowType)) {
        changedParams.push({ index: i, type: nowType });
      }
    }
    const retChanged = !typeEquals(entry.returnType, entry.sig.returnType);
    if (changedParams.length > 0 || retChanged) {
      fnSigDeltas.push({
        name: entry.sig.name,
        file,
        params: changedParams,
        returnType: retChanged ? entry.sig.returnType : null,
      });
    }
  }
  fnSigDeltas.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const methodSigDeltas: FrontFactsMethodSigDelta[] = [];
  for (const entry of pre.methods) {
    const mFile = entry.file;
    if (!keepFile(mFile)) continue;
    const changedParams: { index: number; type: IrType }[] = [];
    for (let i = 0; i < entry.paramTypes.length; i++) {
      const nowType = entry.sig.params[i]!.type;
      if (!typeEquals(entry.paramTypes[i]!, nowType)) {
        changedParams.push({ index: i, type: nowType });
      }
    }
    const retChanged = !typeEquals(entry.ret, entry.sig.ret);
    if (changedParams.length > 0 || retChanged) {
      methodSigDeltas.push({
        className: entry.className,
        file: mFile,
        isStatic: entry.isStatic,
        methodName: entry.methodName,
        params: changedParams,
        ret: retChanged ? entry.sig.ret : null,
      });
    }
  }
  methodSigDeltas.sort((a, b) => {
    const ka = `${a.className}\0${a.isStatic ? "S" : "I"}\0${a.methodName}`;
    const kb = `${b.className}\0${b.isStatic ? "S" : "I"}\0${b.methodName}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  const staticFieldDeltas: FrontFactsStaticFieldDelta[] = [];
  for (const entry of pre.staticFields) {
    const fFile = ts.getSourceFileOfNode(entry.field.initializer).fileName;
    if (!keepFile(fFile)) continue;
    const typeChanged = !typeEquals(entry.type, entry.field.type);
    const optChanged = entry.runtimeOptional !== entry.field.runtimeOptional;
    if (typeChanged || optChanged) {
      staticFieldDeltas.push({
        className: entry.className,
        file: fFile,
        fieldName: entry.field.name,
        globalId: entry.field.globalId,
        type: entry.field.type,
        runtimeOptional: entry.field.runtimeOptional === true,
      });
    }
  }
  staticFieldDeltas.sort((a, b) => {
    const ka = `${a.className}\0${a.fieldName}`;
    const kb = `${b.className}\0${b.fieldName}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  const globalDeltas: FrontFactsGlobalDelta[] = [];
  for (const entry of pre.globals) {
    const meta = declIndex.globalById.get(entry.global.id);
    const file = meta?.file ?? "";
    if (!keepFile(file)) continue;
    const typeChanged = !typeEquals(entry.type, entry.global.type);
    const isOpt = lowerer.runtimeOptionalGlobals.has(entry.global);
    const optAdded = isOpt && !pre.runtimeOptionalGlobals.has(entry.global);
    const tdzCleared = entry.tdz === true && entry.global.tdz !== true;
    if (typeChanged || optAdded || tdzCleared) {
      globalDeltas.push({
        id: entry.global.id,
        file,
        type: entry.global.type,
        isRuntimeOptional: isOpt,
        tdzCleared,
      });
    }
  }
  globalDeltas.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const sortTyped = (arr: FrontFactsTypedWitness[]): FrontFactsTypedWitness[] =>
    arr.sort((a, b) => (a.declKey < b.declKey ? -1 : a.declKey > b.declKey ? 1 : 0));
  const sortKeys = (arr: FrontFactsKeyWitness[]): FrontFactsKeyWitness[] =>
    arr.sort((a, b) => (a.declKey < b.declKey ? -1 : a.declKey > b.declKey ? 1 : 0));
  const sortFields = (arr: FrontFactsFieldsWitness[]): FrontFactsFieldsWitness[] =>
    arr.sort((a, b) => (a.declKey < b.declKey ? -1 : a.declKey > b.declKey ? 1 : 0));
  const sortIndices = (arr: FrontFactsIndicesWitness[]): FrontFactsIndicesWitness[] =>
    arr.sort((a, b) => (a.declKey < b.declKey ? -1 : a.declKey > b.declKey ? 1 : 0));

  const runtimeOptionalGlobalBindings: FrontFactsTypedWitness[] = [];
  for (const [sym, ty] of lowerer.runtimeOptionalBindingTypes) {
    const key = declIndex.keyOfSymbol(sym);
    if (key === undefined) continue;
    const file = declIndex.keyToFile.get(key) ?? "";
    if (!keepFile(file)) continue;
    runtimeOptionalGlobalBindings.push({ declKey: key, file, type: ty });
  }

  const collectSymKeys = (set: ReadonlySet<ts.Symbol>): FrontFactsKeyWitness[] => {
    const out: FrontFactsKeyWitness[] = [];
    for (const sym of set) {
      const key = declIndex.keyOfSymbol(sym);
      if (key === undefined) continue;
      const file = declIndex.keyToFile.get(key) ?? "";
      if (!keepFile(file)) continue;
      out.push({ declKey: key, file });
    }
    return sortKeys(out);
  };

  const runtimeOptionalGenericReturnKeys: FrontFactsKeyWitness[] = [];
  for (const node of lowerer.runtimeOptionalGenericReturns) {
    const key = declIndex.nodeToKey.get(node);
    if (key === undefined) continue;
    const file = declIndex.keyToFile.get(key) ?? "";
    if (!keepFile(file)) continue;
    runtimeOptionalGenericReturnKeys.push({ declKey: key, file });
  }

  const runtimeOptionalFuncReturnKeys: FrontFactsTypedWitness[] = [];
  for (const [node, ty] of lowerer.runtimeOptionalFunctionReturns) {
    const key = declIndex.nodeToKey.get(node);
    if (key === undefined) continue;
    const file = declIndex.keyToFile.get(key) ?? "";
    if (!keepFile(file)) continue;
    runtimeOptionalFuncReturnKeys.push({ declKey: key, file, type: ty });
  }

  const arithmeticReturnFnKeys: FrontFactsTypedWitness[] = [];
  for (const [sym, ty] of capture.arithmeticReturns) {
    const key = declIndex.keyOfSymbol(sym);
    if (key === undefined) continue;
    const file = declIndex.keyToFile.get(key) ?? "";
    if (!keepFile(file)) continue;
    arithmeticReturnFnKeys.push({ declKey: key, file, type: ty });
  }

  const returnFieldFnKeys: FrontFactsFieldsWitness[] = [];
  for (const [sym, fields] of capture.returnFields) {
    const key = declIndex.keyOfSymbol(sym);
    if (key === undefined || fields.size === 0) continue;
    const file = declIndex.keyToFile.get(key) ?? "";
    if (!keepFile(file)) continue;
    returnFieldFnKeys.push({ declKey: key, file, fields: [...fields].sort() });
  }

  const optionalParamFnKeys: FrontFactsIndicesWitness[] = [];
  for (const [sym, indices] of capture.optionalParams) {
    const key = declIndex.keyOfSymbol(sym);
    if (key === undefined || indices.size === 0) continue;
    const file = declIndex.keyToFile.get(key) ?? "";
    if (!keepFile(file)) continue;
    optionalParamFnKeys.push({ declKey: key, file, indices: [...indices].sort((a, b) => a - b) });
  }

  const optionalFieldGlobalKeys: FrontFactsFieldsWitness[] = [];
  for (const [sym, fields] of capture.optionalFields) {
    const key = declIndex.keyOfSymbol(sym);
    if (key === undefined || fields.size === 0) continue;
    const file = declIndex.keyToFile.get(key) ?? "";
    if (!keepFile(file)) continue;
    optionalFieldGlobalKeys.push({ declKey: key, file, fields: [...fields].sort() });
  }

  const witnesses: FrontFactsWitnesses = {
    runtimeOptionalGlobalBindings: sortTyped(runtimeOptionalGlobalBindings),
    runtimeOptionalAssignedGlobals: collectSymKeys(lowerer.runtimeOptionalAssignedSymbols),
    runtimeOptionalGenericReturnKeys: sortKeys(runtimeOptionalGenericReturnKeys),
    runtimeOptionalRecordsKeptKeys: collectSymKeys(lowerer.runtimeOptionalRecordsKeptDeclared),
    dateJsonGlobalKeys: collectSymKeys(lowerer.dateJsonBindings),
    runtimeOptionalFuncReturnKeys: sortTyped(runtimeOptionalFuncReturnKeys),
    earlyReadGlobalKeys: collectSymKeys(lowerer.earlyReadVars),
    storedBeforeReadGlobalKeys: collectSymKeys(lowerer.storedBeforeReadVars),
    forwardStoredGlobalKeys: collectSymKeys(lowerer.forwardStoredVars),
    optionalReturnFnKeys: collectSymKeys(capture.optionalReturns),
    arithmeticReturnFnKeys: sortTyped(arithmeticReturnFnKeys),
    returnFieldFnKeys: sortFields(returnFieldFnKeys),
    optionalParamFnKeys: sortIndices(optionalParamFnKeys),
    optionalFieldGlobalKeys: sortFields(optionalFieldGlobalKeys),
    dynamicObjectEntryGlobalKeys: collectSymKeys(capture.dynamicObjectEntryRows),
    reassignedModuleKeys: collectSymKeys(capture.reassigned),
  };

  const ownPostScanDigests = computeOwnPostScanDigests(
    fnSigDeltas,
    methodSigDeltas,
    staticFieldDeltas,
    globalDeltas,
    witnesses,
  );

  return {
    fnSigDeltas,
    methodSigDeltas,
    staticFieldDeltas,
    globalDeltas,
    witnesses,
    ownPostScanDigests,
  };
}

/** Computes the outbound cross-file digest for one file from its observed
 * cross-file effects + shape extensions it contributed. */
export function computeOutboundDigestForFile(
  file: string,
  outboundByFile: ReadonlyMap<string, ReadonlySet<string>>,
  shapeExtensionsForFile: readonly FrontFactsShapeExtension[] | undefined,
): string {
  const lines: string[] = [];
  const effects = outboundByFile.get(file);
  if (effects !== undefined) {
    for (const e of effects) lines.push(e);
  }
  if (shapeExtensionsForFile !== undefined) {
    for (const ext of shapeExtensionsForFile) {
      for (const f of ext.fields) {
        lines.push(`ext:${ext.shapeId}:${f.name}=${typeKey(f.type)}`);
      }
    }
  }
  if (lines.length === 0) return "";
  lines.sort();
  return sha256Hex(lines.join("\n"));
}

function indexShapeExtensionsByFile(
  shapeExtensions: readonly FrontFactsShapeExtension[],
): Map<string, FrontFactsShapeExtension[]> {
  const byFile = new Map<string, FrontFactsShapeExtension[]>();
  for (const ext of shapeExtensions) {
    for (const f of ext.files) {
      let list = byFile.get(f);
      if (list === undefined) {
        list = [];
        byFile.set(f, list);
      }
      list.push(ext);
    }
  }
  return byFile;
}

/** Builds a complete `FrontFactsSnapshot` after a full `scans` pass.
 * Returns null if recursive union placeholders changed during `scans`
 * (those cannot be replayed via plain `UnionRegistry.intern`). */
export function buildFrontFactsSnapshot(
  lowerer: Lowerer,
  parts: readonly FileParts[],
  pre: PreScansSnapshot,
  declIndex: FrontDeclIndex,
  preHeaderDigest: string,
  postHeaderDigest: string,
  hasUnitRecords: boolean,
  shapeExtensions: readonly FrontFactsShapeExtension[],
  capture: RuntimeOptionalScanCapture,
  fileTextDigests: ReadonlyMap<string, string>,
  collectByPath?: ReadonlyMap<string, FrontFactsFileCollect>,
  collectRawByPath?: ReadonlyMap<string, Uint8Array>,
  npmImportedFiles?: ReadonlySet<string>,
  moduleEarlyByPath?: ReadonlyMap<string, readonly FrontFactsEarlyBinding[]>,
  cycleEarlySnapshot?: FrontFactsCycleEarlySnapshot | null,
  enumObjectsSnapshot?: FrontFactsEnumObjectsSnapshot | null,
): FrontFactsSnapshot | null {
  // Refuse to cache if recursive unions changed during scans.
  const nowUnionSizes = lowerer.unions.journalSizes();
  for (let i = 0; i < pre.unionJournalSizes.length; i++) {
    if (nowUnionSizes[i] !== pre.unionJournalSizes[i]) return null;
  }

  // Shapes interned during scans: strip any fields later added by extendShape
  // so replaying intern() followed by extendShape() produces the exact shape ID.
  const extendedFieldNamesByShape = new Map<string, Set<string>>();
  for (const ext of shapeExtensions) {
    let names = extendedFieldNamesByShape.get(ext.shapeId);
    if (names === undefined) {
      names = new Set();
      extendedFieldNamesByShape.set(ext.shapeId, names);
    }
    for (const f of ext.fields) names.add(f.name);
  }
  const internedShapes: IrRecordShape[] = [];
  for (let i = pre.shapesCount; i < lowerer.shapes.shapes.length; i++) {
    const shape = lowerer.shapes.shapes[i]!;
    const extNames = extendedFieldNamesByShape.get(shape.id);
    if (extNames === undefined) {
      internedShapes.push(shape);
    } else {
      const baseFields = shape.fields.filter((f) => !extNames.has(f.name));
      const baseOrder =
        shape.declaredOrder === undefined
          ? undefined
          : shape.declaredOrder.filter((n) => !extNames.has(n));
      internedShapes.push({
        id: shape.id,
        fields: baseFields,
        ...(shape.tuple === true ? { tuple: true as const } : {}),
        ...(shape.indexValue !== undefined ? { indexValue: shape.indexValue } : {}),
        ...(baseOrder !== undefined ? { declaredOrder: baseOrder } : {}),
        ...(shape.accessorOrder !== undefined ? { accessorOrder: shape.accessorOrder } : {}),
      });
    }
  }
  const internedUnions: IrUnionDef[] = [];
  for (let i = pre.unionsCount; i < lowerer.unions.unions.length; i++) {
    internedUnions.push(lowerer.unions.unions[i]!);
  }

  const extracted = extractPostScansDeltas(lowerer, pre, declIndex, capture, null);

  const genericBuilderDeclKeys: string[] = [];
  for (const node of capture.genericBuilderNodes) {
    const key = declIndex.nodeToKey.get(node);
    if (key !== undefined) genericBuilderDeclKeys.push(key);
  }
  genericBuilderDeclKeys.sort();

  const wholeProgramByFile = applyCachedWholeProgramFacts(
    lowerer,
    parts,
    null,
    null,
    npmImportedFiles ?? null,
    null,
  );
  const shapeExtByFile = indexShapeExtensionsByFile(shapeExtensions);
  const files: FrontFactsFileEntry[] = [];
  for (const fp of parts) {
    const path = fp.sf.fileName;
    const rawCollect = collectRawByPath?.get(path) ?? null;
    const parsedCollect = collectByPath?.get(path) ?? null;
    files.push({
      path,
      textDigest: fileTextDigests.get(path) ?? sha256Hex(fp.sf.text),
      surfaceDigest: fileSurfaceDigest(fp.sf),
      classProtocolsDigest: fileClassProtocolsDigest(fp.sf),
      ownershipExposureDigest: fileOwnershipExposureDigest(fp.sf),
      regexCaptureExportDigest: fileRegexCaptureDigest(fp.sf),
      outboundCrossFileDigest: computeOutboundDigestForFile(
        path,
        capture.outboundByFile,
        shapeExtByFile.get(path),
      ),
      ownPostScanDigest: extracted.ownPostScanDigests.get(path) ?? "",
      wholeProgramFacts: wholeProgramByFile.get(path) ?? null,
      moduleEarlyBindings: moduleEarlyByPath?.get(path) ?? null,
      collect: parsedCollect,
      ...(rawCollect !== null ? { collectRaw: rawCollect } : {}),
    });
  }

  const mergedPeers = new Map<string, Set<string>>();
  const addPeer = (file: string, peer: string): void => {
    if (file === peer) return;
    let set = mergedPeers.get(file);
    if (set === undefined) mergedPeers.set(file, (set = new Set()));
    set.add(peer);
  };
  for (const [file, peers] of capture.crossRiskPeers) {
    for (const peer of peers) addPeer(file, peer);
  }
  for (const [file, peers] of capture.elementStates.unindexedParamCrossPeers) {
    for (const peer of peers) addPeer(file, peer);
  }
  const crossRiskPeers: [string, string[]][] = [];
  for (const [file, peers] of mergedPeers) {
    crossRiskPeers.push([file, [...peers].sort()]);
  }
  crossRiskPeers.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  return {
    preHeaderDigest,
    postHeaderDigest,
    nodeIslandsKey: lowerer.nodeIslandsReuseKey(),
    hasUnitRecords,
    internedUnions,
    internedShapes,
    shapeExtensions: [...shapeExtensions],
    fnSigDeltas: extracted.fnSigDeltas,
    methodSigDeltas: extracted.methodSigDeltas,
    staticFieldDeltas: extracted.staticFieldDeltas,
    globalDeltas: extracted.globalDeltas,
    witnesses: extracted.witnesses,
    elementStates: capture.elementStates,
    optionalElementKeys: [...capture.optionalElementKeys].sort(),
    foreignElementKeys: [...lowerer.foreignElementKeys].sort(),
    genericBuilderDeclKeys,
    nanCodedCrossFiles: [...capture.nanCodedCrossFiles].sort(),
    recordFlowCrossFiles: [...capture.recordFlowCrossFiles].sort(),
    ownedPrivateFieldFiles: [...capture.ownedPrivateFieldFiles].sort(),
    hasAnyOwnedPrivateField: capture.ownedPrivateFieldFiles.size > 0,
    crossRiskPeers,
    enumObjects: enumObjectsSnapshot ?? captureEnumObjectsSnapshot(lowerer, parts),
    cycleEarlyBindings: cycleEarlySnapshot ?? null,
    memberCallReceivers: null,
    classProtocols: null,
    files,
  };
}

/** Replays global `scans` state from `snapshot` onto `lowerer` (interned unions
 * & shapes, `extendShape`, `FnSig`, `ClassMethodSignature`, static fields,
 * `IrGlobal`, module-level witnesses, `foreignElementKeys`, and returns the
 * `RuntimeOptionalScanSeed` for dirty/lazy scans). Returns null if any expected
 * shape/union ID or declaration cannot be resolved cleanly (caller falls back). */
export function replayFrontFactsGlobalState(
  lowerer: Lowerer,
  snapshot: FrontFactsSnapshot,
  declIndex: FrontDeclIndex,
  allParts: readonly FileParts[],
  dirtyFileSet: ReadonlySet<string>,
  dirtyLeafFiles?: ReadonlySet<string>,
  outMismatch?: { reason: string },
): RuntimeOptionalScanSeed | null {
  const fail = (why: string): null => {
    if (outMismatch !== undefined) outMismatch.reason = why;
    return null;
  };
  // 1. Replay interned unions & shapes (verifying exact IDs)
  for (const u of snapshot.internedUnions) {
    const id = lowerer.unions.intern(u.arms, u.discriminant);
    if (id !== u.id) return fail(`union:${u.id}!=${id}`);
  }
  for (const s of snapshot.internedShapes) {
    if (!lowerer.shapes.replayExactShape(s)) return fail(`shape:${s.id}`);
  }
  // 2. Replay shapeExtensions (from unchanged files; dirty files will re-check theirs)
  for (const ext of snapshot.shapeExtensions) {
    if (lowerer.shapes.get(ext.shapeId) === undefined) return fail(`shapeExt:${ext.shapeId}`);
    lowerer.shapes.extendShape(ext.shapeId, ext.fields);
  }
  // 3. Replay FnSig deltas (for ALL files; dirty files' own sigs will be compared post-scan)
  for (const d of snapshot.fnSigDeltas) {
    if (dirtyFileSet.has(d.file)) continue;
    const entry = declIndex.fnSigByName.get(d.name);
    if (entry === undefined) return fail(`fnSig:${d.name}`);
    for (const p of d.params) {
      const slot = entry.sig.params[p.index];
      if (slot === undefined) return fail(`fnSigParam:${d.name}:${p.index}`);
      slot.type = p.type;
    }
    if (d.returnType !== null) entry.sig.returnType = d.returnType;
  }
  // 4. Replay ClassMethodSignature deltas (for unchanged files)
  for (const d of snapshot.methodSigDeltas) {
    if (dirtyFileSet.has(d.file)) continue;
    const info = lowerer.classes.get(d.className);
    const sig = d.isStatic
      ? info?.staticMethods?.get(d.methodName)
      : info?.methods.get(d.methodName);
    if (sig === undefined) return fail(`methodSig:${d.className}.${d.methodName}`);
    for (const p of d.params) {
      const slot = sig.params[p.index];
      if (slot === undefined)
        return fail(`methodSigParam:${d.className}.${d.methodName}:${p.index}`);
      slot.type = p.type;
    }
    if (d.ret !== null) sig.ret = d.ret;
  }
  // 5. Replay static field deltas (for unchanged files)
  for (const d of snapshot.staticFieldDeltas) {
    if (dirtyFileSet.has(d.file)) continue;
    const info = lowerer.classes.get(d.className);
    const field = info?.staticFields.find((f) => f.name === d.fieldName);
    if (field === undefined) return fail(`staticField:${d.className}.${d.fieldName}`);
    field.type = d.type;
    if (d.runtimeOptional) field.runtimeOptional = true;
    const gEntry = declIndex.globalById.get(d.globalId);
    if (gEntry !== undefined) {
      gEntry.global.type = d.type;
      if (d.runtimeOptional) lowerer.runtimeOptionalGlobals.add(gEntry.global);
    }
  }
  // 6. Replay global deltas (for unchanged files)
  for (const d of snapshot.globalDeltas) {
    if (dirtyFileSet.has(d.file)) continue;
    const entry = declIndex.globalById.get(d.id);
    if (entry === undefined) return fail(`global:${d.id}`);
    entry.global.type = d.type;
    if (d.isRuntimeOptional) lowerer.runtimeOptionalGlobals.add(entry.global);
    if (d.tdzCleared) delete entry.global.tdz;
  }
  // 7. Replay module-level Lowerer witness maps/sets (for unchanged files).
  // Batch-prefetch all referenced lazy keys in ONE RPC wave before resolving.
  const w = snapshot.witnesses;
  const neededKeys = new Set<string>();
  const addNeeded = (
    list: readonly { readonly declKey: string; readonly file: string }[],
    skipDirty: boolean,
  ): void => {
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (item === undefined) continue;
      if (skipDirty && dirtyFileSet.has(item.file)) continue;
      neededKeys.add(item.declKey);
    }
  };
  addNeeded(w.runtimeOptionalGlobalBindings, true);
  addNeeded(w.runtimeOptionalAssignedGlobals, true);
  addNeeded(w.runtimeOptionalRecordsKeptKeys, true);
  addNeeded(w.dateJsonGlobalKeys, true);
  addNeeded(w.earlyReadGlobalKeys, true);
  addNeeded(w.storedBeforeReadGlobalKeys, true);
  addNeeded(w.forwardStoredGlobalKeys, true);
  addNeeded(w.optionalReturnFnKeys, true);
  addNeeded(w.arithmeticReturnFnKeys, true);
  addNeeded(w.returnFieldFnKeys, true);
  addNeeded(w.optionalParamFnKeys, false);
  addNeeded(w.optionalFieldGlobalKeys, true);
  addNeeded(w.dynamicObjectEntryGlobalKeys, true);
  addNeeded(w.reassignedModuleKeys, true);
  for (let i = 0; i < snapshot.elementStates.crossFileParamCaptureKeys.length; i++) {
    const key = snapshot.elementStates.crossFileParamCaptureKeys[i];
    if (key !== undefined) neededKeys.add(key);
  }
  declIndex.prefetchKeys(neededKeys);

  for (const item of w.runtimeOptionalGlobalBindings) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`roGlobalBinding:${item.declKey}`);
    lowerer.runtimeOptionalBindingTypes.set(sym, item.type);
  }
  for (const item of w.runtimeOptionalAssignedGlobals) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`roAssignedGlobal:${item.declKey}`);
    lowerer.runtimeOptionalAssignedSymbols.add(sym);
  }
  for (const item of w.runtimeOptionalGenericReturnKeys) {
    if (dirtyFileSet.has(item.file)) continue;
    const node = declIndex.keyToNode.get(item.declKey);
    if (node === undefined) return fail(`roGenericReturn:${item.declKey}`);
    lowerer.runtimeOptionalGenericReturns.add(node);
  }
  for (const item of w.runtimeOptionalRecordsKeptKeys) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`roRecordsKept:${item.declKey}`);
    lowerer.runtimeOptionalRecordsKeptDeclared.add(sym);
  }
  for (const item of w.dateJsonGlobalKeys) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`dateJson:${item.declKey}`);
    lowerer.dateJsonBindings.add(sym);
  }
  for (const item of w.runtimeOptionalFuncReturnKeys) {
    if (dirtyFileSet.has(item.file)) continue;
    const node = declIndex.keyToNode.get(item.declKey);
    if (node === undefined) return fail(`roFuncReturn:${item.declKey}`);
    lowerer.runtimeOptionalFunctionReturns.set(node, item.type);
  }
  for (const item of w.earlyReadGlobalKeys) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`earlyRead:${item.declKey}`);
    lowerer.earlyReadVars.add(sym);
  }
  for (const item of w.storedBeforeReadGlobalKeys) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`storedBeforeRead:${item.declKey}`);
    lowerer.storedBeforeReadVars.add(sym);
  }
  for (const item of w.forwardStoredGlobalKeys) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`forwardStored:${item.declKey}`);
    lowerer.forwardStoredVars.add(sym);
  }

  // 8. Build RuntimeOptionalScanSeed for dirty/lazy scans
  const assignedGlobals = new Set<ts.Symbol>();
  for (const item of w.runtimeOptionalAssignedGlobals) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`seedAssignedGlobal:${item.declKey}`);
    assignedGlobals.add(sym);
  }
  const optionalReturns = new Set<ts.Symbol>();
  for (const item of w.optionalReturnFnKeys) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`seedOptionalReturn:${item.declKey}`);
    optionalReturns.add(sym);
  }
  const arithmeticReturns = new Map<ts.Symbol, IrType>();
  for (const item of w.arithmeticReturnFnKeys) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`seedArithmeticReturn:${item.declKey}`);
    arithmeticReturns.set(sym, item.type);
  }
  const returnFields = new Map<ts.Symbol, Set<string>>();
  for (const item of w.returnFieldFnKeys) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`seedReturnField:${item.declKey}`);
    returnFields.set(sym, new Set(item.fields));
  }
  const optionalParams = new Map<ts.Symbol, Set<number>>();
  for (const item of w.optionalParamFnKeys) {
    // Include ALL optionalParams (even for functions declared in dirty files,
    // since an unchanged caller in U may have passed an optional arg into D!),
    // except for zero-importer leaf files which no unchanged file can call.
    if (dirtyLeafFiles?.has(item.file) === true) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`seedOptionalParam:${item.declKey}`);
    optionalParams.set(sym, new Set(item.indices));
  }
  const optionalFields = new Map<ts.Symbol, Set<string>>();
  for (const item of w.optionalFieldGlobalKeys) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`seedOptionalField:${item.declKey}`);
    optionalFields.set(sym, new Set(item.fields));
  }
  const dynamicObjectEntryRows = new Set<ts.Symbol>();
  for (const item of w.dynamicObjectEntryGlobalKeys) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`seedDynObjEntry:${item.declKey}`);
    dynamicObjectEntryRows.add(sym);
  }
  const reassigned = new Set<ts.Symbol>();
  for (const item of w.reassignedModuleKeys) {
    if (dirtyFileSet.has(item.file)) continue;
    const sym = declIndex.symbolOfKey(item.declKey);
    if (sym === undefined) return fail(`seedReassigned:${item.declKey}`);
    reassigned.add(sym);
  }
  const genericBuilderNodes = new Set<ts.Node>();
  for (const key of snapshot.genericBuilderDeclKeys) {
    const node = declIndex.keyToNode.get(key);
    if (node !== undefined) genericBuilderNodes.add(node);
  }
  const parameterCaptureSymbols = new Set<ts.Symbol>();
  for (const key of snapshot.elementStates.crossFileParamCaptureKeys) {
    const file = declIndex.keyToFile.get(key);
    if (file !== undefined && dirtyLeafFiles?.has(file) === true) continue;
    const sym = declIndex.symbolOfKey(key);
    if (sym === undefined) return fail(`paramCapture:${key}`);
    parameterCaptureSymbols.add(sym);
  }

  // 9. Replay foreignElementKeys & seed elementFacts (with per-file source dispatch)
  lowerer.foreignElementKeys = new Set(snapshot.foreignElementKeys);
  const uKeys = new Set(snapshot.elementStates.undefinedKeys);
  const hKeys = new Set(snapshot.elementStates.holeyKeys);
  const optElemKeys = new Set(snapshot.optionalElementKeys);
  const viewKeys =
    snapshot.elementStates.viewKeys === null ? null : new Set(snapshot.elementStates.viewKeys);
  const isViewed = (k: string): boolean =>
    viewKeys !== null && (viewKeys.has(k) || viewKeys.has("*"));
  const anyU = snapshot.elementStates.anyUndefined;
  const anyH = snapshot.elementStates.anyHoley;
  const vH = snapshot.elementStates.viewHoles;
  const vV = snapshot.elementStates.viewValues;
  const keyHoldsMissing = (key: string): boolean =>
    anyU ||
    anyH ||
    uKeys.has(key) ||
    hKeys.has(key) ||
    optElemKeys.has(key) ||
    (vH && isViewed(key)) ||
    (vV && (key === "f64" || key === "string") && isViewed(key));
  const sourcesByFile = new Map<ts.SourceFile, (sources: readonly ts.Expression[]) => boolean>();
  lowerer.elementFacts = {
    sourcesHoldMissing: (sources) => {
      if (sources.length === 0) return false;
      const handler = sourcesByFile.get(ts.getSourceFileOfNode(sources[0]!));
      return handler !== undefined ? handler(sources) : true;
    },
    keyHoldsMissing,
    attachFileSources: (files, handler) => {
      for (const sf of files) sourcesByFile.set(sf, handler);
    },
  };

  return {
    lazyUnchanged: false,
    assignedGlobals,
    optionalReturns,
    arithmeticReturns,
    returnFields,
    optionalParams,
    optionalFields,
    dynamicObjectEntryRows,
    reassigned,
    elementStates: snapshot.elementStates,
    optionalElementKeys: snapshot.optionalElementKeys,
    parameterCaptureSymbols,
    genericBuilderNodes,
    allParts,
    ...(dirtyLeafFiles !== undefined ? { dirtyLeafFiles } : {}),
  };
}

/** Checks whether any dirty file in `dirtyFileSet` violates pre-scan cross-file
 * safety invariants against `prev`. Returns null when safe, or a reason string
 * explaining why full `scans` must run. */
export function checkDirtyPreScanSafety(
  prev: FrontFactsSnapshot,
  dirtyFiles: readonly ts.SourceFile[],
  dirtyFileSet: ReadonlySet<string>,
  dirtyLeafFiles?: ReadonlySet<string>,
): string | null {
  const prevByPath = new Map<string, FrontFactsFileEntry>();
  for (const f of prev.files) prevByPath.set(f.path, f);

  const nanCross = new Set(prev.nanCodedCrossFiles);
  const rfCross = new Set(prev.recordFlowCrossFiles);
  const ownedPriv = new Set(prev.ownedPrivateFieldFiles);
  const paramTargetCross = new Set(prev.elementStates.crossFileParamTargetFiles);
  const paramUnindexedCross = new Set(prev.elementStates.unindexedParamCrossFiles);

  // Check if all known contributors of any global element fact are dirty (removal risk).
  // factOwners caps at FRONT_FACTS_MAX_DIRTY_FILES + 1 (9): if length <= FRONT_FACTS_MAX_DIRTY_FILES,
  // `owner.files` is the exact contributor set; if length > FRONT_FACTS_MAX_DIRTY_FILES, pigeonhole
  // guarantees at least one unchanged file still contributes the fact.
  for (const owner of prev.elementStates.factOwners) {
    if (owner.files.length > 0 && owner.files.length <= FRONT_FACTS_MAX_DIRTY_FILES) {
      let allDirty = true;
      for (const f of owner.files) {
        if (!dirtyFileSet.has(f)) {
          allDirty = false;
          break;
        }
      }
      if (allDirty) return `sole-element-fact:${owner.fact}`;
    }
  }
  // Check if all contributors of any shape extension are dirty (removal risk).
  for (const ext of prev.shapeExtensions) {
    if (ext.files.length > 0 && ext.files.every((f) => dirtyFileSet.has(f))) {
      return `sole-shape-ext:${ext.shapeId}`;
    }
  }

  for (const sf of dirtyFiles) {
    const path = sf.fileName;
    const prevEntry = prevByPath.get(path);
    if (prevEntry === undefined) return `unknown-file:${path}`;
    if (nanCross.has(path)) return `nan-coded-cross:${path}`;
    if (rfCross.has(path)) return `record-flow-cross:${path}`;
    if (ownedPriv.has(path)) return `owned-private-field:${path}`;
    if (paramUnindexedCross.has(path) || paramTargetCross.has(path)) {
      return `param-capture-cross:${path}`;
    }
    if (prev.hasAnyOwnedPrivateField) {
      const nowExposure = fileOwnershipExposureDigest(sf);
      if (nowExposure !== prevEntry.ownershipExposureDigest) {
        return `ownership-exposure:${path}`;
      }
    }
    if (dirtyLeafFiles?.has(path) !== true) {
      const nowRegex = fileRegexCaptureDigest(sf);
      if (nowRegex !== prevEntry.regexCaptureExportDigest) {
        return `regex-capture:${path}`;
      }
    }
  }
  return null;
}

/** Checks post-dirty-scan soundness invariants after running scoped `scans` on
 * `dirtyFiles`. Returns null when 100% sound, or a reason string to fall back. */
export function checkDirtyPostScanSafety(
  lowerer: Lowerer,
  prev: FrontFactsSnapshot,
  pre: PreScansSnapshot,
  declIndex: FrontDeclIndex,
  dirtyFiles: readonly ts.SourceFile[],
  dirtyFileSet: ReadonlySet<string>,
  dirtyShapeExtensions: readonly FrontFactsShapeExtension[],
  dirtyObservedShapeExtensions: readonly FrontFactsShapeExtension[],
  capture: RuntimeOptionalScanCapture,
  dirtyLeafFiles?: ReadonlySet<string>,
): string | null {
  if (capture.nanCodedExternalInteraction) return "dirty-nan-coded-external";
  if (capture.recordFlowExternalInteraction) return "dirty-record-flow-external";
  if (capture.ownershipQueriedPrivateField) return "dirty-ownership-private-field";
  if (capture.freshDynamicExternalQuery) return "dirty-fresh-dynamic-external";

  // Check if recursive unions changed during dirty scans.
  const nowUnionSizes = lowerer.unions.journalSizes();
  for (let i = 0; i < pre.unionJournalSizes.length; i++) {
    if (nowUnionSizes[i] !== pre.unionJournalSizes[i]) return "dirty-recursive-union";
  }

  // Check if dirty scan added any NEW global elementStates fact beyond prev.
  const prevElem = prev.elementStates;
  const nowElem = capture.elementStates;
  if (nowElem.anyUndefined && !prevElem.anyUndefined) return "grew-anyUndefined";
  if (nowElem.anyHoley && !prevElem.anyHoley) return "grew-anyHoley";
  if (nowElem.viewHoles && !prevElem.viewHoles) return "grew-viewHoles";
  if (nowElem.viewValues && !prevElem.viewValues) return "grew-viewValues";
  const prevU = new Set(prevElem.undefinedKeys);
  for (const k of nowElem.undefinedKeys) if (!prevU.has(k)) return `grew-undefinedKey:${k}`;
  const prevH = new Set(prevElem.holeyKeys);
  for (const k of nowElem.holeyKeys) if (!prevH.has(k)) return `grew-holeyKey:${k}`;
  if (nowElem.viewKeys !== null) {
    if (prevElem.viewKeys === null) return "grew-viewKeys-new";
    const prevVK = new Set(prevElem.viewKeys);
    if (!prevVK.has("*")) {
      for (const k of nowElem.viewKeys) if (!prevVK.has(k)) return `grew-viewKey:${k}`;
    }
  }
  const prevOptKeys = new Set(prev.optionalElementKeys);
  for (const k of capture.optionalElementKeys)
    if (!prevOptKeys.has(k)) return `grew-optElemKey:${k}`;
  const prevForeign = new Set(prev.foreignElementKeys);
  for (const k of lowerer.foreignElementKeys)
    if (!prevForeign.has(k)) return `grew-foreignKey:${k}`;
  if (nowElem.unindexedParamCrossFiles.length > 0) return "dirty-param-capture-cross";

  // Check if dirty scan added any new genericBuilder not already in prev.
  const prevBuilders = new Set(prev.genericBuilderDeclKeys);
  for (const node of capture.genericBuilderNodes) {
    const key = declIndex.nodeToKey.get(node);
    if (key === undefined || !prevBuilders.has(key)) return "grew-generic-builder";
  }

  // Check if dirty scan added any new shape extension.
  if (dirtyShapeExtensions.length > 0) return "dirty-shape-extension";

  // Check that every dirty file's outboundCrossFileDigest & ownPostScanDigest match prev.
  const prevByPath = new Map<string, FrontFactsFileEntry>();
  for (const f of prev.files) prevByPath.set(f.path, f);

  const dirtyExtByFile = indexShapeExtensionsByFile(
    dirtyObservedShapeExtensions.length === 0
      ? dirtyShapeExtensions
      : [...dirtyShapeExtensions, ...dirtyObservedShapeExtensions],
  );
  const dirtyExtracted = extractPostScansDeltas(lowerer, pre, declIndex, capture, dirtyFileSet);
  for (const sf of dirtyFiles) {
    const path = sf.fileName;
    const prevEntry = prevByPath.get(path);
    if (prevEntry === undefined) return `missing-prev:${path}`;
    const nowOutbound = computeOutboundDigestForFile(
      path,
      capture.outboundByFile,
      dirtyExtByFile.get(path),
    );
    if (nowOutbound !== prevEntry.outboundCrossFileDigest) {
      return `outbound-changed:${path}`;
    }
    if (dirtyLeafFiles?.has(path) !== true) {
      const nowOwn = dirtyExtracted.ownPostScanDigests.get(path) ?? "";
      if (nowOwn !== prevEntry.ownPostScanDigest) {
        return `own-post-scan-changed:${path}`;
      }
    }
  }

  // Check that NO declaration in an UNCHANGED file was mutated beyond prev's replay!
  // (e.g. a dirty file calling or assigning to an unchanged global/function)
  for (const [file, effects] of capture.outboundByFile) {
    if (!dirtyFileSet.has(file)) continue;
    if (effects.size > 0 && (prevByPath.get(file)?.outboundCrossFileDigest ?? "") === "") {
      return `unexpected-outbound:${file}`;
    }
  }
  return null;
}

/* ── SCRIPTC_INCR_VERIFY=1 Oracle ──────────────────────────────────────── */

export interface VerifyScansState {
  readonly fnSigs: ReadonlyMap<string, string>;
  readonly methods: ReadonlyMap<string, string>;
  readonly staticFields: ReadonlyMap<string, string>;
  readonly globals: ReadonlyMap<string, string>;
  readonly extendedShapes: ReadonlyMap<string, string>;
  readonly foreignElementKeys: string;
  readonly elementKeyChecks: ReadonlyMap<string, boolean>;
  readonly perFile: ReadonlyMap<string, string>;
}

/** Captures a canonical verification fingerprint of ALL global `scans` outputs
 * plus every per-file map for `scannedFiles` (used by `SCRIPTC_INCR_VERIFY=1`). */
export function captureVerifyScansState(
  lowerer: Lowerer,
  declIndex: FrontDeclIndex,
  scannedFiles: ReadonlySet<ts.SourceFile>,
  checkKeys: readonly string[],
): VerifyScansState {
  const fnSigs = new Map<string, string>();
  for (const [name, entry] of declIndex.fnSigByName) {
    fnSigs.set(
      name,
      `${entry.sig.params.map((p) => typeKey(p.type)).join(",")}=>${typeKey(entry.sig.returnType)}`,
    );
  }
  const methods = new Map<string, string>();
  const staticFields = new Map<string, string>();
  for (const info of lowerer.classes.values()) {
    const cName = info.def.name;
    for (const [mName, sig] of info.methods) {
      methods.set(
        `${cName}:I:${mName}`,
        `${sig.params.map((p) => typeKey(p.type)).join(",")}=>${typeKey(sig.ret)}`,
      );
    }
    if (info.staticMethods !== undefined) {
      for (const [mName, sig] of info.staticMethods) {
        methods.set(
          `${cName}:S:${mName}`,
          `${sig.params.map((p) => typeKey(p.type)).join(",")}=>${typeKey(sig.ret)}`,
        );
      }
    }
    for (const field of info.staticFields) {
      staticFields.set(
        `${cName}:${field.name}`,
        `${typeKey(field.type)}|${field.runtimeOptional === true ? "1" : "0"}`,
      );
    }
  }
  const globals = new Map<string, string>();
  for (const g of lowerer.globalsList) {
    globals.set(
      g.id,
      `${typeKey(g.type)}|${lowerer.runtimeOptionalGlobals.has(g) ? "1" : "0"}|${g.tdz === true ? "1" : "0"}`,
    );
  }
  const extendedShapes = new Map<string, string>();
  for (const s of lowerer.shapes.shapes) {
    extendedShapes.set(
      s.id,
      `${s.fields.map((f) => `${f.name}:${typeKey(f.type)}`).join(",")}|${(s.declaredOrder ?? []).join(",")}`,
    );
  }
  const foreignElementKeys = [...lowerer.foreignElementKeys].sort().join(",");
  const elementKeyChecks = new Map<string, boolean>();
  for (const k of checkKeys) {
    elementKeyChecks.set(k, lowerer.elementFacts?.keyHoldsMissing(k) ?? true);
  }

  const perFile = new Map<string, string>();
  for (const sf of scannedFiles) {
    const lines: string[] = [];
    for (const call of lowerer.presentElementCalls) {
      if (ts.getSourceFileOfNode(call) === sf) lines.push(`pec:${call.pos}`);
    }
    for (const loop of lowerer.presentElementLoops) {
      if (ts.getSourceFileOfNode(loop) === sf) lines.push(`pel:${loop.pos}`);
    }
    for (const [loop, srcs] of lowerer.instanceElementLoops) {
      if (ts.getSourceFileOfNode(loop) === sf)
        lines.push(`iel:${loop.pos}:${srcs.map((s) => s.pos).join(",")}`);
    }
    for (const a of lowerer.runtimeOptionalAssertions) {
      if (ts.getSourceFileOfNode(a) === sf) lines.push(`roa:${a.pos}`);
    }
    for (const [call, ty] of lowerer.runtimeOptionalReduceTypes) {
      if (ts.getSourceFileOfNode(call) === sf) lines.push(`ror:${call.pos}=${typeKey(ty)}`);
    }
    for (const [call, set] of lowerer.runtimeOptionalGenericArguments) {
      if (ts.getSourceFileOfNode(call) === sf) {
        const names = [...set]
          .map((s) => ts.symbolName(s))
          .sort()
          .join(",");
        lines.push(`roga:${call.pos}=${names}`);
      }
    }
    for (const [node, ty] of lowerer.runtimeOptionalFunctionReturns) {
      if (ts.getSourceFileOfNode(node) === sf) lines.push(`rofr:${node.pos}=${typeKey(ty)}`);
    }
    for (const node of lowerer.runtimeOptionalGenericReturns) {
      if (ts.getSourceFileOfNode(node) === sf) lines.push(`rogr:${node.pos}`);
    }
    for (const [node, ty] of lowerer.runtimeOptionalPatternTypes) {
      if (ts.getSourceFileOfNode(node) === sf) lines.push(`ropt:${node.pos}=${typeKey(ty)}`);
    }
    const symFileAndPos = (sym: ts.Symbol): number | null => {
      const decl = sym.valueDeclaration ?? sym.declarations[0];
      if (decl === undefined || ts.getSourceFileOfNode(decl) !== sf) return null;
      return decl.pos;
    };
    for (const [sym, ty] of lowerer.runtimeOptionalBindingTypes) {
      const pos = symFileAndPos(sym);
      if (pos !== null) lines.push(`robt:${pos}:${ts.symbolName(sym)}=${typeKey(ty)}`);
    }
    for (const sym of lowerer.runtimeOptionalAssignedSymbols) {
      const pos = symFileAndPos(sym);
      if (pos !== null) lines.push(`roas:${pos}:${ts.symbolName(sym)}`);
    }
    for (const sym of lowerer.runtimeOptionalRecordsKeptDeclared) {
      const pos = symFileAndPos(sym);
      if (pos !== null) lines.push(`rork:${pos}:${ts.symbolName(sym)}`);
    }
    for (const sym of lowerer.dateJsonBindings) {
      const pos = symFileAndPos(sym);
      if (pos !== null) lines.push(`djb:${pos}:${ts.symbolName(sym)}`);
    }
    for (const sym of lowerer.earlyReadVars) {
      const pos = symFileAndPos(sym);
      if (pos !== null) lines.push(`erv:${pos}:${ts.symbolName(sym)}`);
    }
    if (lowerer.nanCodedReads !== null) {
      const nanSnap = lowerer.nanCodedReads.verifySnapshotForFile(sf);
      lines.push(`nan-nr:${nanSnap.numericReads.join(",")}`);
      lines.push(`nan-pr:${nanSnap.presentReads.join(",")}`);
      lines.push(`nan-eb:${nanSnap.eligibleBindings.join(",")}`);
      lines.push(`nan-er:${nanSnap.eligibleReturns.join(",")}`);
    }
    lines.sort();
    perFile.set(sf.fileName, lines.join("\n"));
  }

  return {
    fnSigs,
    methods,
    staticFields,
    globals,
    extendedShapes,
    foreignElementKeys,
    elementKeyChecks,
    perFile,
  };
}

/** Asserts exact parity between scoped-dirty `scans` state and full `scans` state.
 * Throws an `InternalCompilerError` naming the exact mismatch on any gap. */
export function assertVerifyScansParity(scoped: VerifyScansState, full: VerifyScansState): void {
  const diffMap = (
    label: string,
    a: ReadonlyMap<string, string>,
    b: ReadonlyMap<string, string>,
  ): void => {
    for (const [k, v] of b) {
      const av = a.get(k);
      if (av !== v) {
        throw new InternalCompilerError(
          `SCRIPTC_INCR_VERIFY: front-facts-v1 ${label} mismatch for '${k}': scoped=${av ?? "<missing>"} full=${v}`,
        );
      }
    }
    for (const [k, v] of a) {
      if (!b.has(k)) {
        throw new InternalCompilerError(
          `SCRIPTC_INCR_VERIFY: front-facts-v1 ${label} extra entry '${k}': scoped=${v}`,
        );
      }
    }
  };
  diffMap("fnSig", scoped.fnSigs, full.fnSigs);
  diffMap("methodSig", scoped.methods, full.methods);
  diffMap("staticField", scoped.staticFields, full.staticFields);
  diffMap("global", scoped.globals, full.globals);
  for (const [id, fullDesc] of full.extendedShapes) {
    const scopedDesc = scoped.extendedShapes.get(id);
    if (scopedDesc !== undefined && scopedDesc !== fullDesc) {
      throw new InternalCompilerError(
        `SCRIPTC_INCR_VERIFY: front-facts-v1 shape mismatch for '${id}': scoped=${scopedDesc} full=${fullDesc}`,
      );
    }
  }
  if (scoped.foreignElementKeys !== full.foreignElementKeys) {
    throw new InternalCompilerError(
      `SCRIPTC_INCR_VERIFY: front-facts-v1 foreignElementKeys mismatch: scoped=${scoped.foreignElementKeys} full=${full.foreignElementKeys}`,
    );
  }
  for (const [k, v] of full.elementKeyChecks) {
    const av = scoped.elementKeyChecks.get(k);
    if (av !== v) {
      throw new InternalCompilerError(
        `SCRIPTC_INCR_VERIFY: front-facts-v1 elementFacts.keyHoldsMissing('${k}') mismatch: scoped=${String(av)} full=${String(v)}`,
      );
    }
  }
  for (const [file, scopedLines] of scoped.perFile) {
    const fullLines = full.perFile.get(file);
    if (scopedLines !== fullLines) {
      throw new InternalCompilerError(
        `SCRIPTC_INCR_VERIFY: front-facts-v1 per-file scans mismatch for '${file}':\n--- scoped ---\n${scopedLines}\n--- full ---\n${fullLines ?? "<missing>"}`,
      );
    }
  }
}

/* ── Binary Codec (IrWriter / IrReader + blob, zero byte-by-byte loops) ── */

function writeStrArray(w: IrWriter, arr: readonly string[]): void {
  w.length(arr.length);
  for (let i = 0; i < arr.length; i++) w.str(arr[i]!);
}

function readStrArray(r: IrReader): string[] {
  const n = r.length();
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(r.str());
  return out;
}

function writeDiscriminant(w: IrWriter, d: IrUnionDiscriminant | undefined): void {
  if (d === undefined) {
    w.byte(0);
    return;
  }
  w.byte(1);
  w.str(d.field);
  w.length(d.cases.length);
  for (let i = 0; i < d.cases.length; i++) {
    const c = d.cases[i]!;
    w.length(c.tag);
    w.length(c.values.length);
    for (let j = 0; j < c.values.length; j++) {
      const v = c.values[j]!;
      if (typeof v === "string") {
        w.byte(0);
        w.str(v);
      } else if (typeof v === "number") {
        w.byte(1);
        w.num(v);
      } else {
        w.byte(2);
        w.bool(v);
      }
    }
  }
}

function readDiscriminant(r: IrReader): IrUnionDiscriminant | undefined {
  if (r.byte() === 0) return undefined;
  const field = r.str();
  const cn = r.length();
  const cases: { tag: number; values: (string | number | boolean)[] }[] = [];
  for (let i = 0; i < cn; i++) {
    const tag = r.length();
    const vn = r.length();
    const values: (string | number | boolean)[] = [];
    for (let j = 0; j < vn; j++) {
      const kind = r.byte();
      if (kind === 0) values.push(r.str());
      else if (kind === 1) values.push(r.num());
      else values.push(r.bool());
    }
    cases.push({ tag, values });
  }
  return { field, cases };
}

function writeTypedWitnesses(w: IrWriter, arr: readonly FrontFactsTypedWitness[]): void {
  w.length(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i]!;
    w.str(item.declKey);
    w.str(item.file);
    encodeIrType(w, item.type);
  }
}

function readTypedWitnesses(r: IrReader): FrontFactsTypedWitness[] {
  const n = r.length();
  const out: FrontFactsTypedWitness[] = [];
  for (let i = 0; i < n; i++) {
    const declKey = r.str();
    const file = r.str();
    const type = decodeIrType(r);
    out.push({ declKey, file, type });
  }
  return out;
}

function writeKeyWitnesses(w: IrWriter, arr: readonly FrontFactsKeyWitness[]): void {
  w.length(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i]!;
    w.str(item.declKey);
    w.str(item.file);
  }
}

function readKeyWitnesses(r: IrReader): FrontFactsKeyWitness[] {
  const n = r.length();
  const out: FrontFactsKeyWitness[] = [];
  for (let i = 0; i < n; i++) {
    out.push({ declKey: r.str(), file: r.str() });
  }
  return out;
}

function writeFieldsWitnesses(w: IrWriter, arr: readonly FrontFactsFieldsWitness[]): void {
  w.length(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i]!;
    w.str(item.declKey);
    w.str(item.file);
    writeStrArray(w, item.fields);
  }
}

function readFieldsWitnesses(r: IrReader): FrontFactsFieldsWitness[] {
  const n = r.length();
  const out: FrontFactsFieldsWitness[] = [];
  for (let i = 0; i < n; i++) {
    const declKey = r.str();
    const file = r.str();
    const fields = readStrArray(r);
    out.push({ declKey, file, fields });
  }
  return out;
}

function writeIndicesWitnesses(w: IrWriter, arr: readonly FrontFactsIndicesWitness[]): void {
  w.length(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i]!;
    w.str(item.declKey);
    w.str(item.file);
    w.length(item.indices.length);
    for (let j = 0; j < item.indices.length; j++) w.length(item.indices[j]!);
  }
}

function readIndicesWitnesses(r: IrReader): FrontFactsIndicesWitness[] {
  const n = r.length();
  const out: FrontFactsIndicesWitness[] = [];
  for (let i = 0; i < n; i++) {
    const declKey = r.str();
    const file = r.str();
    const k = r.length();
    const indices: number[] = [];
    for (let j = 0; j < k; j++) indices.push(r.length());
    out.push({ declKey, file, indices });
  }
  return out;
}

/** Encodes a `FrontFactsSnapshot` into a compact binary payload (wrapping the
 * body in `IrWriter.blob()` after a 4-byte prefix + magic tag). */
export function encodeFrontFacts(snap: FrontFactsSnapshot): Buffer {
  const body = new IrWriter();
  body.str(snap.preHeaderDigest);
  body.str(snap.postHeaderDigest);
  body.str(snap.nodeIslandsKey);
  body.bool(snap.hasUnitRecords);

  // internedUnions
  body.length(snap.internedUnions.length);
  for (let i = 0; i < snap.internedUnions.length; i++) {
    const u = snap.internedUnions[i]!;
    body.str(u.id);
    body.length(u.arms.length);
    for (let j = 0; j < u.arms.length; j++) encodeIrType(body, u.arms[j]!);
    writeDiscriminant(body, u.discriminant);
  }

  // internedShapes
  body.length(snap.internedShapes.length);
  for (let i = 0; i < snap.internedShapes.length; i++) {
    const s = snap.internedShapes[i]!;
    body.str(s.id);
    body.length(s.fields.length);
    for (let j = 0; j < s.fields.length; j++) {
      const f = s.fields[j]!;
      body.str(f.name);
      encodeIrType(body, f.type);
      body.bool(f.optional === true);
    }
    body.bool(s.tuple === true);
    if (s.indexValue === undefined) {
      body.byte(0);
    } else {
      body.byte(1);
      encodeIrType(body, s.indexValue);
    }
    if (s.declaredOrder === undefined) {
      body.byte(0);
    } else {
      body.byte(1);
      writeStrArray(body, s.declaredOrder);
    }
    if (s.accessorOrder === undefined) {
      body.byte(0);
    } else {
      body.byte(1);
      writeStrArray(body, s.accessorOrder);
    }
  }

  // shapeExtensions
  body.length(snap.shapeExtensions.length);
  for (let i = 0; i < snap.shapeExtensions.length; i++) {
    const ext = snap.shapeExtensions[i]!;
    body.str(ext.shapeId);
    body.length(ext.fields.length);
    for (let j = 0; j < ext.fields.length; j++) {
      const f = ext.fields[j]!;
      body.str(f.name);
      encodeIrType(body, f.type);
    }
    writeStrArray(body, ext.files);
  }

  // fnSigDeltas
  body.length(snap.fnSigDeltas.length);
  for (let i = 0; i < snap.fnSigDeltas.length; i++) {
    const d = snap.fnSigDeltas[i]!;
    body.str(d.name);
    body.str(d.file);
    body.length(d.params.length);
    for (let j = 0; j < d.params.length; j++) {
      const p = d.params[j]!;
      body.length(p.index);
      encodeIrType(body, p.type);
    }
    if (d.returnType === null) {
      body.byte(0);
    } else {
      body.byte(1);
      encodeIrType(body, d.returnType);
    }
  }

  // methodSigDeltas
  body.length(snap.methodSigDeltas.length);
  for (let i = 0; i < snap.methodSigDeltas.length; i++) {
    const d = snap.methodSigDeltas[i]!;
    body.str(d.className);
    body.str(d.file);
    body.bool(d.isStatic);
    body.str(d.methodName);
    body.length(d.params.length);
    for (let j = 0; j < d.params.length; j++) {
      const p = d.params[j]!;
      body.length(p.index);
      encodeIrType(body, p.type);
    }
    if (d.ret === null) {
      body.byte(0);
    } else {
      body.byte(1);
      encodeIrType(body, d.ret);
    }
  }

  // staticFieldDeltas
  body.length(snap.staticFieldDeltas.length);
  for (let i = 0; i < snap.staticFieldDeltas.length; i++) {
    const d = snap.staticFieldDeltas[i]!;
    body.str(d.className);
    body.str(d.file);
    body.str(d.fieldName);
    body.str(d.globalId);
    encodeIrType(body, d.type);
    body.bool(d.runtimeOptional);
  }

  // globalDeltas
  body.length(snap.globalDeltas.length);
  for (let i = 0; i < snap.globalDeltas.length; i++) {
    const d = snap.globalDeltas[i]!;
    body.str(d.id);
    body.str(d.file);
    encodeIrType(body, d.type);
    body.bool(d.isRuntimeOptional);
    body.bool(d.tdzCleared);
  }

  // witnesses
  const wit = snap.witnesses;
  writeTypedWitnesses(body, wit.runtimeOptionalGlobalBindings);
  writeKeyWitnesses(body, wit.runtimeOptionalAssignedGlobals);
  writeKeyWitnesses(body, wit.runtimeOptionalGenericReturnKeys);
  writeKeyWitnesses(body, wit.runtimeOptionalRecordsKeptKeys);
  writeKeyWitnesses(body, wit.dateJsonGlobalKeys);
  writeTypedWitnesses(body, wit.runtimeOptionalFuncReturnKeys);
  writeKeyWitnesses(body, wit.earlyReadGlobalKeys);
  writeKeyWitnesses(body, wit.storedBeforeReadGlobalKeys);
  writeKeyWitnesses(body, wit.forwardStoredGlobalKeys);
  writeKeyWitnesses(body, wit.optionalReturnFnKeys);
  writeTypedWitnesses(body, wit.arithmeticReturnFnKeys);
  writeFieldsWitnesses(body, wit.returnFieldFnKeys);
  writeIndicesWitnesses(body, wit.optionalParamFnKeys);
  writeFieldsWitnesses(body, wit.optionalFieldGlobalKeys);
  writeKeyWitnesses(body, wit.dynamicObjectEntryGlobalKeys);
  writeKeyWitnesses(body, wit.reassignedModuleKeys);

  // elementStates
  const es = snap.elementStates;
  writeStrArray(body, es.undefinedKeys);
  writeStrArray(body, es.holeyKeys);
  body.bool(es.anyUndefined);
  body.bool(es.anyHoley);
  body.bool(es.viewHoles);
  body.bool(es.viewValues);
  if (es.viewKeys === null) {
    body.byte(0);
  } else {
    body.byte(1);
    writeStrArray(body, es.viewKeys);
  }
  body.length(es.factOwners.length);
  for (let i = 0; i < es.factOwners.length; i++) {
    const owner = es.factOwners[i]!;
    body.str(owner.fact);
    writeStrArray(body, owner.files);
  }
  writeStrArray(body, es.crossFileParamTargetFiles);
  writeStrArray(body, es.crossFileParamCaptureKeys);
  writeStrArray(body, es.unindexedParamCrossFiles);
  body.length(es.unindexedParamCrossPeers.length);
  for (let i = 0; i < es.unindexedParamCrossPeers.length; i++) {
    const pair = es.unindexedParamCrossPeers[i]!;
    body.str(pair[0]);
    writeStrArray(body, pair[1]);
  }

  writeStrArray(body, snap.optionalElementKeys);
  writeStrArray(body, snap.foreignElementKeys);
  writeStrArray(body, snap.genericBuilderDeclKeys);
  writeStrArray(body, snap.nanCodedCrossFiles);
  writeStrArray(body, snap.recordFlowCrossFiles);
  writeStrArray(body, snap.ownedPrivateFieldFiles);
  body.bool(snap.hasAnyOwnedPrivateField);
  body.length(snap.crossRiskPeers.length);
  for (let i = 0; i < snap.crossRiskPeers.length; i++) {
    const pair = snap.crossRiskPeers[i]!;
    body.str(pair[0]);
    writeStrArray(body, pair[1]);
  }

  // enumObjects
  if (snap.enumObjects === null) {
    body.byte(0);
  } else {
    body.byte(1);
    writeStrArray(body, snap.enumObjects.allNonConstEnumNames);
    body.length(snap.enumObjects.used.length);
    for (let i = 0; i < snap.enumObjects.used.length; i++) {
      const eu = snap.enumObjects.used[i]!;
      body.str(eu.file);
      body.length(eu.firstStart);
      body.length(eu.firstEnd);
      body.length(eu.lastStart);
      body.length(eu.lastEnd);
      body.str(eu.name);
      body.length(eu.entries.length);
      for (let j = 0; j < eu.entries.length; j++) {
        const ent = eu.entries[j]!;
        body.str(ent.key);
        if (typeof ent.value === "string") {
          body.byte(0);
          body.str(ent.value);
        } else {
          body.byte(1);
          body.num(ent.value);
        }
      }
    }
  }

  // cycleEarlyBindings
  if (snap.cycleEarlyBindings === null) {
    body.byte(0);
  } else {
    body.byte(1);
    writeStrArray(body, snap.cycleEarlyBindings.exactCycleFiles);
    body.bool(snap.cycleEarlyBindings.singleRoot);
    body.length(snap.cycleEarlyBindings.bindings.length);
    for (let i = 0; i < snap.cycleEarlyBindings.bindings.length; i++) {
      const b = snap.cycleEarlyBindings.bindings[i]!;
      body.str(b.moduleFile);
      body.byte(b.kind === "lexical" ? 0 : b.kind === "var" ? 1 : 2);
      body.length(b.nameStart);
      body.length(b.nameEnd);
      body.str(b.refFile);
      body.length(b.refStart);
      body.length(b.refEnd);
      body.str(b.foldedFile);
      body.length(b.foldedStart);
      body.length(b.foldedEnd);
      writeStrArray(body, b.settledFiles);
      body.length(b.localNames.length);
      for (let j = 0; j < b.localNames.length; j++) {
        const ln = b.localNames[j]!;
        body.str(ln[0]);
        body.str(ln[1]);
      }
    }
  }

  // memberCallReceivers
  if (snap.memberCallReceivers === null) {
    body.byte(0);
  } else {
    const mcr = snap.memberCallReceivers;
    body.byte(1 | (mcr.any ? 2 : 0) | (mcr.all ? 4 : 0) | (mcr.keyed ? 8 : 0));
    writeStrArray(body, mcr.names);
  }

  // classProtocols
  if (snap.classProtocols === null) {
    body.byte(0);
  } else {
    body.byte(1);
    const cp = snap.classProtocols;
    const writeSymRef = (ref: ClassProtocolSymbolRef): void => {
      body.str(ref.file);
      body.length(ref.start);
      body.length(ref.end);
      body.byte(ref.mode === "sym" ? 0 : 1);
    };
    const writeSymRefs = (refs: readonly ClassProtocolSymbolRef[]): void => {
      body.length(refs.length);
      for (let i = 0; i < refs.length; i++) writeSymRef(refs[i]!);
    };
    const writeNodeRef = (ref: ClassProtocolNodeRef): void => {
      body.str(ref.file);
      body.length(ref.start);
      body.length(ref.end);
    };
    writeSymRefs(cp.implemented);
    writeSymRefs(cp.runtimeViews);
    writeSymRefs(cp.indexedViewSymbols);
    writeSymRefs(cp.errorInterfaces);
    body.length(cp.dictionaryViews.length);
    for (let i = 0; i < cp.dictionaryViews.length; i++) {
      const dv = cp.dictionaryViews[i];
      if (dv === undefined) continue;
      body.str(dv.file);
      body.length(dv.start);
      body.length(dv.end);
      body.length(dv.unionIdx + 1);
    }
    body.length(cp.closedProtocols.length);
    for (let i = 0; i < cp.closedProtocols.length; i++) {
      const entry = cp.closedProtocols[i]!;
      writeSymRef(entry.symbol);
      if (entry.classes === null) {
        body.byte(0);
      } else {
        body.byte(1);
        body.length(entry.classes.length);
        for (let j = 0; j < entry.classes.length; j++) writeNodeRef(entry.classes[j]!);
      }
    }
    body.length(cp.methods.length);
    for (let i = 0; i < cp.methods.length; i++) {
      const m = cp.methods[i]!;
      body.str(m.name);
      body.length(m.classes.length);
      for (let j = 0; j < m.classes.length; j++) writeNodeRef(m.classes[j]!);
    }
  }

  // files (pruned to current parts)
  body.length(snap.files.length);
  for (let i = 0; i < snap.files.length; i++) {
    const f = snap.files[i]!;
    body.str(f.path);
    body.str(f.textDigest);
    body.str(f.surfaceDigest);
    body.str(f.classProtocolsDigest);
    body.str(f.ownershipExposureDigest);
    body.str(f.regexCaptureExportDigest);
    body.str(f.outboundCrossFileDigest);
    body.str(f.ownPostScanDigest);
    const wp = f.wholeProgramFacts;
    if (wp === null) {
      body.byte(0);
    } else {
      const flags =
        1 |
        (wp.globalWriteComputed ? 2 : 0) |
        (wp.globalWriteUnknownNames ? 4 : 0) |
        (wp.readsExitCode ? 8 : 0) |
        (wp.patchesStdio ? 16 : 0) |
        (wp.consoleOptionsFact ? 32 : 0) |
        (wp.thenablesMayBeDefined ? 64 : 0) |
        (wp.holdsConstructorValue ? 128 : 0);
      const flags2 =
        (wp.usesCompressionStreams ? 1 : 0) |
        (wp.usesTypedWebStreams ? 2 : 0) |
        (wp.deletedPropAny ? 4 : 0) |
        (wp.hasMockTrackerCall ? 8 : 0) |
        (wp.hasReceiverReaderFn ? 16 : 0) |
        (wp.hasNpmOrIslandImport ? 32 : 0) |
        (wp.touchesInspectTables ? 64 : 0) |
        (wp.hasNewProxy ? 128 : 0);
      body.byte(flags);
      body.byte(flags2);
      writeStrArray(body, wp.builtinWrittenMemberKeys);
      writeStrArray(body, wp.globalWriteNames);
      writeStrArray(body, wp.deletedPropNames);
    }
    const meb = f.moduleEarlyBindings;
    if (meb === null) {
      body.byte(0);
    } else {
      body.byte(1);
      body.length(meb.length);
      for (let j = 0; j < meb.length; j++) {
        const b = meb[j]!;
        body.byte(b.kind === "lexical" ? 0 : b.kind === "var" ? 1 : 2);
        body.length(b.nameStart);
        body.length(b.nameEnd);
        body.length(b.refStart);
        body.length(b.refEnd);
        body.length(b.foldedStart);
        body.length(b.foldedEnd);
      }
    }
    // Raw-slice per-file collect payload: copy unchanged files verbatim!
    if (f.collectRaw !== undefined && f.collectRaw !== null) {
      body.byte(1);
      body.blob(f.collectRaw);
    } else if (f.collect !== null) {
      body.byte(1);
      body.blob(encodeFileCollectBytes(f.collect));
    } else {
      body.byte(0);
    }
  }

  const payload = body.finish();
  const outer = new IrWriter();
  outer.byte(FRONT_FACTS_PREFIX_0);
  outer.byte(FRONT_FACTS_PREFIX_1);
  outer.byte(FRONT_FACTS_PREFIX_2);
  outer.byte(FRONT_FACTS_PREFIX_3);
  outer.str(FRONT_FACTS_MAGIC);
  outer.blob(payload);
  return outer.finish();
}

/** Decodes a `FrontFactsSnapshot` written by `encodeFrontFacts`, returning null
 * on any version/format mismatch or corruption. */
export function decodeFrontFacts(bytes: Uint8Array | null): FrontFactsSnapshot | null {
  if (bytes === null || bytes.length < 8) return null;
  if (
    bytes[0] !== FRONT_FACTS_PREFIX_0 ||
    bytes[1] !== FRONT_FACTS_PREFIX_1 ||
    bytes[2] !== FRONT_FACTS_PREFIX_2 ||
    bytes[3] !== FRONT_FACTS_PREFIX_3
  ) {
    return null;
  }
  try {
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const outer = new IrReader(buf);
    outer.byte();
    outer.byte();
    outer.byte();
    outer.byte();
    if (outer.str() !== FRONT_FACTS_MAGIC) return null;
    const payload = outer.blob();
    const r = new IrReader(payload);

    const preHeaderDigest = r.str();
    const postHeaderDigest = r.str();
    const nodeIslandsKey = r.str();
    const hasUnitRecords = r.bool();

    const uCount = r.length();
    const internedUnions: IrUnionDef[] = [];
    for (let i = 0; i < uCount; i++) {
      const id = r.str();
      const an = r.length();
      const arms: IrType[] = [];
      for (let j = 0; j < an; j++) arms.push(decodeIrType(r));
      const discriminant = readDiscriminant(r);
      internedUnions.push({ id, arms, ...(discriminant !== undefined ? { discriminant } : {}) });
    }

    const sCount = r.length();
    const internedShapes: IrRecordShape[] = [];
    for (let i = 0; i < sCount; i++) {
      const id = r.str();
      const fn = r.length();
      const fields: IrRecordField[] = [];
      for (let j = 0; j < fn; j++) {
        const name = r.str();
        const type = decodeIrType(r);
        const optional = r.bool();
        fields.push(optional ? { name, type, optional: true } : { name, type });
      }
      const tuple = r.bool();
      const indexValue = r.byte() === 0 ? undefined : decodeIrType(r);
      const declaredOrder = r.byte() === 0 ? undefined : readStrArray(r);
      const accessorOrder = r.byte() === 0 ? undefined : readStrArray(r);
      internedShapes.push({
        id,
        fields,
        ...(tuple ? { tuple: true as const } : {}),
        ...(indexValue !== undefined ? { indexValue } : {}),
        ...(declaredOrder !== undefined ? { declaredOrder } : {}),
        ...(accessorOrder !== undefined ? { accessorOrder } : {}),
      });
    }

    const extCount = r.length();
    const shapeExtensions: FrontFactsShapeExtension[] = [];
    for (let i = 0; i < extCount; i++) {
      const shapeId = r.str();
      const fn = r.length();
      const fields: { name: string; type: IrType }[] = [];
      for (let j = 0; j < fn; j++) {
        const name = r.str();
        const type = decodeIrType(r);
        fields.push({ name, type });
      }
      const files = readStrArray(r);
      shapeExtensions.push({ shapeId, fields, files });
    }

    const fnCount = r.length();
    const fnSigDeltas: FrontFactsFnSigDelta[] = [];
    for (let i = 0; i < fnCount; i++) {
      const name = r.str();
      const file = r.str();
      const pn = r.length();
      const params: { index: number; type: IrType }[] = [];
      for (let j = 0; j < pn; j++) {
        const index = r.length();
        const type = decodeIrType(r);
        params.push({ index, type });
      }
      const returnType = r.byte() === 0 ? null : decodeIrType(r);
      fnSigDeltas.push({ name, file, params, returnType });
    }

    const mCount = r.length();
    const methodSigDeltas: FrontFactsMethodSigDelta[] = [];
    for (let i = 0; i < mCount; i++) {
      const className = r.str();
      const file = r.str();
      const isStatic = r.bool();
      const methodName = r.str();
      const pn = r.length();
      const params: { index: number; type: IrType }[] = [];
      for (let j = 0; j < pn; j++) {
        const index = r.length();
        const type = decodeIrType(r);
        params.push({ index, type });
      }
      const ret = r.byte() === 0 ? null : decodeIrType(r);
      methodSigDeltas.push({ className, file, isStatic, methodName, params, ret });
    }

    const sfCount = r.length();
    const staticFieldDeltas: FrontFactsStaticFieldDelta[] = [];
    for (let i = 0; i < sfCount; i++) {
      const className = r.str();
      const file = r.str();
      const fieldName = r.str();
      const globalId = r.str();
      const type = decodeIrType(r);
      const runtimeOptional = r.bool();
      staticFieldDeltas.push({ className, file, fieldName, globalId, type, runtimeOptional });
    }

    const gCount = r.length();
    const globalDeltas: FrontFactsGlobalDelta[] = [];
    for (let i = 0; i < gCount; i++) {
      const id = r.str();
      const file = r.str();
      const type = decodeIrType(r);
      const isRuntimeOptional = r.bool();
      const tdzCleared = r.bool();
      globalDeltas.push({ id, file, type, isRuntimeOptional, tdzCleared });
    }

    const witnesses: FrontFactsWitnesses = {
      runtimeOptionalGlobalBindings: readTypedWitnesses(r),
      runtimeOptionalAssignedGlobals: readKeyWitnesses(r),
      runtimeOptionalGenericReturnKeys: readKeyWitnesses(r),
      runtimeOptionalRecordsKeptKeys: readKeyWitnesses(r),
      dateJsonGlobalKeys: readKeyWitnesses(r),
      runtimeOptionalFuncReturnKeys: readTypedWitnesses(r),
      earlyReadGlobalKeys: readKeyWitnesses(r),
      storedBeforeReadGlobalKeys: readKeyWitnesses(r),
      forwardStoredGlobalKeys: readKeyWitnesses(r),
      optionalReturnFnKeys: readKeyWitnesses(r),
      arithmeticReturnFnKeys: readTypedWitnesses(r),
      returnFieldFnKeys: readFieldsWitnesses(r),
      optionalParamFnKeys: readIndicesWitnesses(r),
      optionalFieldGlobalKeys: readFieldsWitnesses(r),
      dynamicObjectEntryGlobalKeys: readKeyWitnesses(r),
      reassignedModuleKeys: readKeyWitnesses(r),
    };

    const undefinedKeys = readStrArray(r);
    const holeyKeys = readStrArray(r);
    const anyUndefined = r.bool();
    const anyHoley = r.bool();
    const viewHoles = r.bool();
    const viewValues = r.bool();
    const viewKeys = r.byte() === 0 ? null : readStrArray(r);
    const foCount = r.length();
    const factOwners: { fact: string; files: string[] }[] = [];
    for (let i = 0; i < foCount; i++) {
      const fact = r.str();
      const files = readStrArray(r);
      factOwners.push({ fact, files });
    }
    const crossFileParamTargetFiles = readStrArray(r);
    const crossFileParamCaptureKeys = readStrArray(r);
    const unindexedParamCrossFiles = readStrArray(r);
    const upPeerCount = r.length();
    const unindexedParamCrossPeers: [string, string[]][] = [];
    for (let i = 0; i < upPeerCount; i++) {
      const f = r.str();
      const peers = readStrArray(r);
      unindexedParamCrossPeers.push([f, peers]);
    }
    const elementStates: ElementStatesGlobalSnapshot = {
      undefinedKeys,
      holeyKeys,
      anyUndefined,
      anyHoley,
      viewHoles,
      viewValues,
      viewKeys,
      factOwners,
      crossFileParamTargetFiles,
      crossFileParamCaptureKeys,
      unindexedParamCrossFiles,
      unindexedParamCrossPeers,
    };

    const optionalElementKeys = readStrArray(r);
    const foreignElementKeys = readStrArray(r);
    const genericBuilderDeclKeys = readStrArray(r);
    const nanCodedCrossFiles = readStrArray(r);
    const recordFlowCrossFiles = readStrArray(r);
    const ownedPrivateFieldFiles = readStrArray(r);
    const hasAnyOwnedPrivateField = r.bool();
    const crPeerCount = r.length();
    const crossRiskPeers: [string, string[]][] = [];
    for (let i = 0; i < crPeerCount; i++) {
      const f = r.str();
      const peers = readStrArray(r);
      crossRiskPeers.push([f, peers]);
    }

    let enumObjects: FrontFactsEnumObjectsSnapshot | null = null;
    if (r.byte() !== 0) {
      const allNonConstEnumNames = readStrArray(r);
      const uCountEnum = r.length();
      const used: FrontFactsEnumObjectEntry[] = [];
      for (let i = 0; i < uCountEnum; i++) {
        const file = r.str();
        const firstStart = r.length();
        const firstEnd = r.length();
        const lastStart = r.length();
        const lastEnd = r.length();
        const name = r.str();
        const eCount = r.length();
        const entries: EnumObjectEntry[] = [];
        for (let j = 0; j < eCount; j++) {
          const key = r.str();
          const valKind = r.byte();
          const value = valKind === 0 ? r.str() : r.num();
          entries.push({ key, value });
        }
        used.push({ file, firstStart, firstEnd, lastStart, lastEnd, name, entries });
      }
      enumObjects = { allNonConstEnumNames, used };
    }

    let cycleEarlyBindingsSnap: FrontFactsCycleEarlySnapshot | null = null;
    if (r.byte() !== 0) {
      const exactCycleFiles = readStrArray(r);
      const singleRoot = r.bool();
      const bCount = r.length();
      const bindings: FrontFactsCycleEarlyEntry[] = [];
      for (let i = 0; i < bCount; i++) {
        const moduleFile = r.str();
        const kTag = r.byte();
        const kind: "lexical" | "var" | "class" =
          kTag === 0 ? "lexical" : kTag === 1 ? "var" : "class";
        const nameStart = r.length();
        const nameEnd = r.length();
        const refFile = r.str();
        const refStart = r.length();
        const refEnd = r.length();
        const foldedFile = r.str();
        const foldedStart = r.length();
        const foldedEnd = r.length();
        const settledFiles = readStrArray(r);
        const lnCount = r.length();
        const localNames: [string, string][] = [];
        for (let j = 0; j < lnCount; j++) localNames.push([r.str(), r.str()]);
        bindings.push({
          moduleFile,
          kind,
          nameStart,
          nameEnd,
          refFile,
          refStart,
          refEnd,
          foldedFile,
          foldedStart,
          foldedEnd,
          settledFiles,
          localNames,
        });
      }
      cycleEarlyBindingsSnap = { exactCycleFiles, singleRoot, bindings };
    }

    let memberCallReceiversSnap: MemberCallReceiversSnapshot | null = null;
    const mcrFlags = r.byte();
    if ((mcrFlags & 1) !== 0) {
      const names = readStrArray(r);
      memberCallReceiversSnap = {
        any: (mcrFlags & 2) !== 0,
        all: (mcrFlags & 4) !== 0,
        keyed: (mcrFlags & 8) !== 0,
        names,
      };
    }

    let classProtocolsSnap: ClassProtocolsSnapshot | null = null;
    if (r.byte() !== 0) {
      const readSymRef = (): ClassProtocolSymbolRef => {
        const file = r.str();
        const start = r.length();
        const end = r.length();
        const mode: "sym" | "typeSym" = r.byte() === 0 ? "sym" : "typeSym";
        return { file, start, end, mode };
      };
      const readSymRefs = (): ClassProtocolSymbolRef[] => {
        const n = r.length();
        const out: ClassProtocolSymbolRef[] = [];
        for (let i = 0; i < n; i++) out.push(readSymRef());
        return out;
      };
      const readNodeRef = (): ClassProtocolNodeRef => ({
        file: r.str(),
        start: r.length(),
        end: r.length(),
      });
      const implemented = readSymRefs();
      const runtimeViews = readSymRefs();
      const indexedViewSymbols = readSymRefs();
      const errorInterfaces = readSymRefs();
      const dvCount = r.length();
      const dictionaryViews: ClassProtocolDictViewRef[] = [];
      for (let i = 0; i < dvCount; i++) {
        dictionaryViews.push({
          file: r.str(),
          start: r.length(),
          end: r.length(),
          unionIdx: r.length() - 1,
        });
      }
      const cpCount = r.length();
      const closedProtocols: {
        readonly symbol: ClassProtocolSymbolRef;
        readonly classes: readonly ClassProtocolNodeRef[] | null;
      }[] = [];
      for (let i = 0; i < cpCount; i++) {
        const symbol = readSymRef();
        if (r.byte() === 0) {
          closedProtocols.push({ symbol, classes: null });
        } else {
          const cn = r.length();
          const classes: ClassProtocolNodeRef[] = [];
          for (let j = 0; j < cn; j++) classes.push(readNodeRef());
          closedProtocols.push({ symbol, classes });
        }
      }
      const pmCount = r.length();
      const methods: {
        readonly name: string;
        readonly classes: readonly ClassProtocolNodeRef[];
      }[] = [];
      for (let i = 0; i < pmCount; i++) {
        const name = r.str();
        const cn = r.length();
        const classes: ClassProtocolNodeRef[] = [];
        for (let j = 0; j < cn; j++) classes.push(readNodeRef());
        methods.push({ name, classes });
      }
      classProtocolsSnap = {
        implemented,
        runtimeViews,
        indexedViewSymbols,
        errorInterfaces,
        dictionaryViews,
        closedProtocols,
        methods,
      };
    }

    const fileCount = r.length();
    const files: FrontFactsFileEntry[] = [];
    for (let i = 0; i < fileCount; i++) {
      const path = r.str();
      const textDigest = r.str();
      const surfaceDigest = r.str();
      const classProtocolsDigest = r.str();
      const ownershipExposureDigest = r.str();
      const regexCaptureExportDigest = r.str();
      const outboundCrossFileDigest = r.str();
      const ownPostScanDigest = r.str();
      const wpFlags = r.byte();
      let wholeProgramFacts: FrontFactsWholeProgramFile | null = null;
      if ((wpFlags & 1) !== 0) {
        const wpFlags2 = r.byte();
        const builtinWrittenMemberKeys = readStrArray(r);
        const globalWriteNames = readStrArray(r);
        const deletedPropNames = readStrArray(r);
        wholeProgramFacts = {
          builtinWrittenMemberKeys,
          globalWriteNames,
          globalWriteComputed: (wpFlags & 2) !== 0,
          globalWriteUnknownNames: (wpFlags & 4) !== 0,
          readsExitCode: (wpFlags & 8) !== 0,
          patchesStdio: (wpFlags & 16) !== 0,
          consoleOptionsFact: (wpFlags & 32) !== 0,
          thenablesMayBeDefined: (wpFlags & 64) !== 0,
          holdsConstructorValue: (wpFlags & 128) !== 0,
          usesCompressionStreams: (wpFlags2 & 1) !== 0,
          usesTypedWebStreams: (wpFlags2 & 2) !== 0,
          deletedPropAny: (wpFlags2 & 4) !== 0,
          deletedPropNames,
          hasMockTrackerCall: (wpFlags2 & 8) !== 0,
          hasReceiverReaderFn: (wpFlags2 & 16) !== 0,
          hasNpmOrIslandImport: (wpFlags2 & 32) !== 0,
          touchesInspectTables: (wpFlags2 & 64) !== 0,
          hasNewProxy: (wpFlags2 & 128) !== 0,
        };
      }
      let moduleEarlyBindingsEntry: FrontFactsEarlyBinding[] | null = null;
      if (r.byte() !== 0) {
        const bCount = r.length();
        moduleEarlyBindingsEntry = [];
        for (let j = 0; j < bCount; j++) {
          const kTag = r.byte();
          const kind: "lexical" | "var" | "class" =
            kTag === 0 ? "lexical" : kTag === 1 ? "var" : "class";
          moduleEarlyBindingsEntry.push({
            kind,
            nameStart: r.length(),
            nameEnd: r.length(),
            refStart: r.length(),
            refEnd: r.length(),
            foldedStart: r.length(),
            foldedEnd: r.length(),
          });
        }
      }
      const collectRaw = r.byte() === 0 ? null : r.blob();
      files.push({
        path,
        textDigest,
        surfaceDigest,
        classProtocolsDigest,
        ownershipExposureDigest,
        regexCaptureExportDigest,
        outboundCrossFileDigest,
        ownPostScanDigest,
        wholeProgramFacts,
        moduleEarlyBindings: moduleEarlyBindingsEntry,
        collect: null,
        ...(collectRaw !== null ? { collectRaw } : {}),
      });
    }

    return {
      preHeaderDigest,
      postHeaderDigest,
      nodeIslandsKey,
      hasUnitRecords,
      internedUnions,
      internedShapes,
      shapeExtensions,
      fnSigDeltas,
      methodSigDeltas,
      staticFieldDeltas,
      globalDeltas,
      witnesses,
      elementStates,
      optionalElementKeys,
      foreignElementKeys,
      genericBuilderDeclKeys,
      nanCodedCrossFiles,
      recordFlowCrossFiles,
      ownedPrivateFieldFiles,
      hasAnyOwnedPrivateField,
      crossRiskPeers,
      enumObjects,
      cycleEarlyBindings: cycleEarlyBindingsSnap,
      memberCallReceivers: memberCallReceiversSnap,
      classProtocols: classProtocolsSnap,
      files,
    };
  } catch {
    return null;
  }
}

/** Lazily decodes `entry.collect` from `entry.collectRaw` if not already decoded. */
export function decodeEntryCollect(entry: FrontFactsFileEntry): FrontFactsFileCollect | null {
  if (entry.collect !== null) return entry.collect;
  if (entry.collectRaw !== undefined && entry.collectRaw !== null) {
    return decodeFileCollectBytes(entry.collectRaw);
  }
  return null;
}

/** Bounded resident cache of `ClassProtocolsSnapshot` keyed by `postHeaderDigest`
 * (plain scalar/string summaries only — zero AST/IR/Symbol/Type objects). */
const RESIDENT_CLASS_PROTOCOLS_MAX = 4;
const residentClassProtocols = new Map<string, ClassProtocolsSnapshot>();

export function getResidentClassProtocolsSnapshot(
  postHeaderDigest: string,
): ClassProtocolsSnapshot | null {
  return residentClassProtocols.get(postHeaderDigest) ?? null;
}

export function putResidentClassProtocolsSnapshot(
  postHeaderDigest: string,
  snap: ClassProtocolsSnapshot,
): void {
  if (postHeaderDigest === "") return;
  if (
    residentClassProtocols.size >= RESIDENT_CLASS_PROTOCOLS_MAX &&
    !residentClassProtocols.has(postHeaderDigest)
  ) {
    const oldest = residentClassProtocols.keys().next();
    if (!oldest.done) residentClassProtocols.delete(oldest.value);
  }
  residentClassProtocols.set(postHeaderDigest, snap);
}

/** Attempts to seed `lowerer.facts.classProtocols()` from `prevSnapshot` (or
 * resident cache) when `dirtyParts` cannot affect `ClassProtocols`. Fail-closed:
 * returns false if any dirty file changed non-primitive class-protocol sites or
 * if any span/symbol fails to resolve. */
export function trySeedCachedClassProtocols(
  lowerer: Lowerer,
  postHeaderDigest: string,
  prevSnapshot: FrontFactsSnapshot | null,
  prevByPath: ReadonlyMap<string, FrontFactsFileEntry>,
  dirtyParts: readonly FileParts[],
): { readonly hit: boolean; readonly reason: string } {
  const snap =
    getResidentClassProtocolsSnapshot(postHeaderDigest) ?? prevSnapshot?.classProtocols ?? null;
  if (snap === null) return { hit: false, reason: "no-snapshot" };
  for (let i = 0; i < dirtyParts.length; i++) {
    const fp = dirtyParts[i]!;
    const prevEntry = prevByPath.get(fp.sf.fileName);
    if (prevEntry === undefined) return { hit: false, reason: "dirty-no-entry" };
    const nowDigest = fileClassProtocolsDigest(fp.sf);
    if (nowDigest !== prevEntry.classProtocolsDigest) {
      const unsafeReason = dirtyFileClassProtocolsUnsafeReason(fp.sf, lowerer.checker, (sf) =>
        lowerer.isStdlibFile(sf),
      );
      if (unsafeReason !== null) {
        return { hit: false, reason: `dirty-unsafe:${unsafeReason}:${fp.sf.fileName}` };
      }
    }
  }
  const ok = lowerer.facts.seedClassProtocols(snap);
  return { hit: ok, reason: ok ? "hit" : "seed-failed" };
}

/** Captures the program's non-const enum declarations and used enum objects
 * for `front-facts-v5` persistence. */
export function captureEnumObjectsSnapshot(
  lowerer: Lowerer,
  parts: readonly FileParts[],
): FrontFactsEnumObjectsSnapshot {
  const names = new Set<string>();
  for (let i = 0; i < parts.length; i++) {
    const fp = parts[i]!;
    for (let j = 0; j < fp.topStmts.length; j++) {
      const stmt = fp.topStmts[j]!;
      if (!ts.isEnumDeclaration(stmt)) continue;
      if (
        stmt.modifiers?.nodes.some(
          (m) => m.kind === ts.SyntaxKind.ConstKeyword || m.kind === ts.SyntaxKind.DeclareKeyword,
        )
      ) {
        continue;
      }
      names.add(stmt.name.text);
    }
  }
  const used: FrontFactsEnumObjectEntry[] = [];
  for (const info of lowerer.enumObjects.values()) {
    const sf = ts.getSourceFileOfNode(info.first);
    used.push({
      file: sf.fileName,
      firstStart: info.first.getStart(sf),
      firstEnd: info.first.getEnd(),
      lastStart: info.last.getStart(sf),
      lastEnd: info.last.getEnd(),
      name: info.name,
      entries: info.entries.map((e) => ({ key: e.key, value: e.value })),
    });
  }
  return { allNonConstEnumNames: [...names].sort(), used };
}

/** Replays `lowerer.enumObjects` / `lowerer.enumObjectDecls` from `front-facts-v5`
 * when dirty files neither declare a non-const enum nor mention any declared
 * non-const enum name. Returns true if replayed (caller skips `collectEnumObjects`). */
export function replayCachedEnumObjects(
  lowerer: Lowerer,
  parts: readonly FileParts[],
  prev: FrontFactsEnumObjectsSnapshot | null,
  dirtyParts: readonly FileParts[],
): boolean {
  if (prev === null) return false;
  for (let i = 0; i < dirtyParts.length; i++) {
    const fp = dirtyParts[i]!;
    for (let j = 0; j < fp.topStmts.length; j++) {
      const stmt = fp.topStmts[j]!;
      if (
        ts.isEnumDeclaration(stmt) &&
        !stmt.modifiers?.nodes.some(
          (m) => m.kind === ts.SyntaxKind.ConstKeyword || m.kind === ts.SyntaxKind.DeclareKeyword,
        )
      ) {
        return false;
      }
    }
    for (let ni = 0; ni < prev.allNonConstEnumNames.length; ni++) {
      if (ts.sourceTextIncludes(fp.sf, prev.allNonConstEnumNames[ni]!)) return false;
    }
  }
  if (prev.used.length === 0) return true;
  const sfByPath = new Map<string, ts.SourceFile>();
  for (let i = 0; i < parts.length; i++) sfByPath.set(parts[i]!.sf.fileName, parts[i]!.sf);
  const declNodes: {
    readonly entry: FrontFactsEnumObjectEntry;
    readonly first: ts.EnumDeclaration;
    readonly last: ts.EnumDeclaration;
  }[] = [];
  const nameNodes: ts.Node[] = [];
  for (let i = 0; i < prev.used.length; i++) {
    const entry = prev.used[i]!;
    const sf = sfByPath.get(entry.file);
    if (sf === undefined) return false;
    const first = ts.nodeAtSpan(sf, entry.firstStart, entry.firstEnd);
    const last = ts.nodeAtSpan(sf, entry.lastStart, entry.lastEnd);
    if (
      first === undefined ||
      last === undefined ||
      !ts.isEnumDeclaration(first) ||
      !ts.isEnumDeclaration(last)
    ) {
      return false;
    }
    declNodes.push({ entry, first, last });
    nameNodes.push(first.name);
  }
  if (nameNodes.length > 0) lowerer.checker.prefetchSymbolNodesExact(nameNodes);
  for (let i = 0; i < declNodes.length; i++) {
    const item = declNodes[i]!;
    const sym = lowerer.checker.getSymbolAtLocation(item.first.name);
    if (sym === undefined) return false;
    const info: EnumObject = {
      name: item.entry.name,
      entries: item.entry.entries.map((e) => ({ key: e.key, value: e.value })),
      first: item.first,
      last: item.last,
    };
    lowerer.enumObjects.set(sym, info);
    lowerer.enumObjectDecls.set(info.first, info);
    lowerer.enumObjectDecls.set(info.last, info);
  }
  return true;
}

function serializeModuleEarlyBinding(b: CycleEarlyBinding): FrontFactsEarlyBinding {
  const sf = b.module;
  return {
    kind: b.kind,
    nameStart: b.name.getStart(sf),
    nameEnd: b.name.getEnd(),
    refStart: b.reference.getStart(sf),
    refEnd: b.reference.getEnd(),
    foldedStart: b.folded !== undefined ? b.folded.getStart(sf) : 0,
    foldedEnd: b.folded !== undefined ? b.folded.getEnd() : 0,
  };
}

/** Replays `moduleEarlyBindings` for unchanged files and `cycleEarlyBindings`
 * when no exact cycle member is dirty, seeding `program.analysis` memos BEFORE
 * `markCycleEarlyBindings` runs. Returns the updated per-file and cycle
 * snapshots for persistence. */
export function replayAndSeedEarlyBindings(
  lowerer: Lowerer,
  parts: readonly FileParts[],
  prevByPath: ReadonlyMap<string, FrontFactsFileEntry> | null,
  prevCycle: FrontFactsCycleEarlySnapshot | null,
  dirtyFileSet: ReadonlySet<string> | null,
): {
  readonly moduleEarlyByPath: Map<string, readonly FrontFactsEarlyBinding[]>;
  readonly cycleSnapshot: FrontFactsCycleEarlySnapshot | null;
} {
  const program = lowerer.program;
  const order = lowerer.moduleOrder;
  const exact = program.analysis.exactCycleMembers;
  const sfByPath = new Map<string, ts.SourceFile>();
  for (let i = 0; i < order.length; i++) sfByPath.set(order[i]!.fileName, order[i]!);

  // 1. Reconstruct/compute moduleEarlyBindings per file (100% per-file pure!)
  const moduleEarlyByPath = new Map<string, readonly FrontFactsEarlyBinding[]>();
  const allModuleBindings: CycleEarlyBinding[] = [];
  const pendingDecode: {
    readonly sf: ts.SourceFile;
    readonly items: readonly FrontFactsEarlyBinding[];
    readonly nodes: {
      readonly b: FrontFactsEarlyBinding;
      readonly nameNode: ts.Identifier;
      readonly refNode: ts.Identifier;
      readonly foldedNode: ts.Identifier | undefined;
    }[];
  }[] = [];
  const symNodesToPrefetch: ts.Node[] = [];

  for (let i = 0; i < order.length; i++) {
    const sf = order[i]!;
    if (sf.isDeclarationFile || exact.has(sf)) continue;
    const prevEntry =
      prevByPath !== null && (dirtyFileSet === null || !dirtyFileSet.has(sf.fileName))
        ? prevByPath.get(sf.fileName)
        : undefined;
    const cachedList = prevEntry?.moduleEarlyBindings ?? null;
    if (cachedList !== null) {
      let ok = true;
      const nodes: {
        readonly b: FrontFactsEarlyBinding;
        readonly nameNode: ts.Identifier;
        readonly refNode: ts.Identifier;
        readonly foldedNode: ts.Identifier | undefined;
      }[] = [];
      for (let j = 0; j < cachedList.length; j++) {
        const item = cachedList[j]!;
        const nameNode = ts.nodeAtSpan(sf, item.nameStart, item.nameEnd);
        const refNode = ts.nodeAtSpan(sf, item.refStart, item.refEnd);
        const foldedNode =
          item.foldedEnd > item.foldedStart
            ? ts.nodeAtSpan(sf, item.foldedStart, item.foldedEnd)
            : undefined;
        if (
          nameNode === undefined ||
          !ts.isIdentifier(nameNode) ||
          refNode === undefined ||
          !ts.isIdentifier(refNode) ||
          (item.foldedEnd > item.foldedStart &&
            (foldedNode === undefined || !ts.isIdentifier(foldedNode)))
        ) {
          ok = false;
          break;
        }
        nodes.push({
          b: item,
          nameNode,
          refNode,
          foldedNode:
            foldedNode !== undefined && ts.isIdentifier(foldedNode) ? foldedNode : undefined,
        });
        symNodesToPrefetch.push(nameNode);
      }
      if (ok) {
        moduleEarlyByPath.set(sf.fileName, cachedList);
        if (nodes.length > 0) pendingDecode.push({ sf, items: cachedList, nodes });
        continue;
      }
    }
    const fresh = moduleEarlyBindingsOfFile(program, sf, order);
    const serialized: FrontFactsEarlyBinding[] = [];
    for (let j = 0; j < fresh.length; j++) {
      const fb = fresh[j]!;
      allModuleBindings.push(fb);
      serialized.push(serializeModuleEarlyBinding(fb));
    }
    moduleEarlyByPath.set(sf.fileName, serialized);
  }

  if (symNodesToPrefetch.length > 0) {
    lowerer.checker.prefetchSymbolNodesExact(symNodesToPrefetch);
  }
  const settledCache = new Map<ts.SourceFile, ReadonlySet<ts.SourceFile>>();
  const settledFor = (sf: ts.SourceFile): ReadonlySet<ts.SourceFile> => {
    let s = settledCache.get(sf);
    if (s === undefined) {
      s = new Set(order.filter((m) => m !== sf));
      settledCache.set(sf, s);
    }
    return s;
  };
  for (let i = 0; i < pendingDecode.length; i++) {
    const p = pendingDecode[i]!;
    let ok = true;
    const decoded: CycleEarlyBinding[] = [];
    for (let j = 0; j < p.nodes.length; j++) {
      const n = p.nodes[j]!;
      const sym = lowerer.checker.getSymbolAtLocation(n.nameNode);
      if (sym === undefined) {
        ok = false;
        break;
      }
      decoded.push({
        symbol: sym,
        name: n.nameNode,
        kind: n.b.kind,
        module: p.sf,
        reference: n.refNode,
        ...(n.foldedNode !== undefined ? { folded: n.foldedNode } : {}),
        settled: settledFor(p.sf),
      });
    }
    if (ok) {
      for (let j = 0; j < decoded.length; j++) allModuleBindings.push(decoded[j]!);
    } else {
      const fresh = moduleEarlyBindingsOfFile(program, p.sf, order);
      const serialized: FrontFactsEarlyBinding[] = [];
      for (let j = 0; j < fresh.length; j++) {
        const fb = fresh[j]!;
        allModuleBindings.push(fb);
        serialized.push(serializeModuleEarlyBinding(fb));
      }
      moduleEarlyByPath.set(p.sf.fileName, serialized);
    }
  }
  seedModuleEarlyBindings(program, order, allModuleBindings);

  // 2. Replay/capture cycleEarlyBindings when no exactCycleMember is dirty
  const singleRoot = lowerer.forkTargets.length === 0 && lowerer.workerTargets.length === 0;
  const exactPaths = [...exact].map((sf) => sf.fileName).sort();
  let cycleSnapshot: FrontFactsCycleEarlySnapshot | null = null;
  if (exactPaths.length === 0) {
    cycleSnapshot = { exactCycleFiles: [], singleRoot, bindings: [] };
  } else {
    let canReplayCycle =
      prevCycle !== null &&
      prevCycle.singleRoot === singleRoot &&
      prevCycle.exactCycleFiles.length === exactPaths.length;
    if (canReplayCycle && prevCycle !== null) {
      for (let i = 0; i < exactPaths.length; i++) {
        if (prevCycle.exactCycleFiles[i] !== exactPaths[i]) {
          canReplayCycle = false;
          break;
        }
        if (dirtyFileSet !== null && dirtyFileSet.has(exactPaths[i]!)) {
          canReplayCycle = false;
          break;
        }
      }
    }
    let replayedCycle = false;
    if (canReplayCycle && prevCycle !== null) {
      const cNameNodes: ts.Node[] = [];
      const resolvedEntries: {
        readonly b: FrontFactsCycleEarlyEntry;
        readonly modSf: ts.SourceFile;
        readonly nameNode: ts.Identifier;
        readonly refNode: ts.Identifier;
        readonly foldedNode: ts.Identifier | undefined;
        readonly settled: Set<ts.SourceFile>;
      }[] = [];
      let ok = true;
      for (let i = 0; i < prevCycle.bindings.length; i++) {
        const b = prevCycle.bindings[i]!;
        const modSf = sfByPath.get(b.moduleFile);
        const refSf = sfByPath.get(b.refFile);
        if (modSf === undefined || refSf === undefined) {
          ok = false;
          break;
        }
        const nameNode = ts.nodeAtSpan(modSf, b.nameStart, b.nameEnd);
        const refNode = ts.nodeAtSpan(refSf, b.refStart, b.refEnd);
        let foldedNode: ts.Identifier | undefined;
        if (b.foldedFile !== "") {
          const fSf = sfByPath.get(b.foldedFile);
          const fn = fSf !== undefined ? ts.nodeAtSpan(fSf, b.foldedStart, b.foldedEnd) : undefined;
          if (fn === undefined || !ts.isIdentifier(fn)) {
            ok = false;
            break;
          }
          foldedNode = fn;
        }
        if (
          nameNode === undefined ||
          !ts.isIdentifier(nameNode) ||
          refNode === undefined ||
          !ts.isIdentifier(refNode)
        ) {
          ok = false;
          break;
        }
        const settled = new Set<ts.SourceFile>();
        for (let si = 0; si < b.settledFiles.length; si++) {
          const sSf = sfByPath.get(b.settledFiles[si]!);
          if (sSf === undefined) {
            ok = false;
            break;
          }
          settled.add(sSf);
        }
        if (!ok) break;
        resolvedEntries.push({ b, modSf, nameNode, refNode, foldedNode, settled });
        cNameNodes.push(nameNode);
      }
      if (ok) {
        if (cNameNodes.length > 0) lowerer.checker.prefetchSymbolNodesExact(cNameNodes);
        const decoded: CycleEarlyBinding[] = [];
        for (let i = 0; i < resolvedEntries.length; i++) {
          const r = resolvedEntries[i]!;
          const sym = lowerer.checker.getSymbolAtLocation(r.nameNode);
          if (sym === undefined) {
            ok = false;
            break;
          }
          const localNames =
            r.b.localNames.length > 0 ? new Map<string, string>(r.b.localNames) : undefined;
          decoded.push({
            symbol: sym,
            name: r.nameNode,
            kind: r.b.kind,
            module: r.modSf,
            reference: r.refNode,
            ...(r.foldedNode !== undefined ? { folded: r.foldedNode } : {}),
            settled: r.settled,
            ...(localNames !== undefined ? { localNames } : {}),
          });
        }
        if (ok) {
          seedCycleEarlyBindings(program, lowerer.entry, order, singleRoot, decoded);
          cycleSnapshot = prevCycle;
          replayedCycle = true;
        }
      }
    }
    if (!replayedCycle) {
      const fresh = cycleEarlyBindings(program, lowerer.entry, order, singleRoot);
      const serialized: FrontFactsCycleEarlyEntry[] = [];
      for (let i = 0; i < fresh.length; i++) {
        const b = fresh[i]!;
        const refSf = ts.getSourceFileOfNode(b.reference);
        const foldedSf = b.folded !== undefined ? ts.getSourceFileOfNode(b.folded) : null;
        const localNames: [string, string][] = [];
        if (b.localNames !== undefined) {
          for (const [k, v] of b.localNames) localNames.push([k, v]);
        }
        serialized.push({
          moduleFile: b.module.fileName,
          kind: b.kind,
          nameStart: b.name.getStart(b.module),
          nameEnd: b.name.getEnd(),
          refFile: refSf.fileName,
          refStart: b.reference.getStart(refSf),
          refEnd: b.reference.getEnd(),
          foldedFile: foldedSf !== null ? foldedSf.fileName : "",
          foldedStart:
            foldedSf !== null && b.folded !== undefined ? b.folded.getStart(foldedSf) : 0,
          foldedEnd: foldedSf !== null && b.folded !== undefined ? b.folded.getEnd() : 0,
          settledFiles: [...b.settled].map((s) => s.fileName),
          localNames,
        });
      }
      cycleSnapshot = { exactCycleFiles: exactPaths, singleRoot, bindings: serialized };
    }
  }

  return { moduleEarlyByPath, cycleSnapshot };
}

/** Captures per-file `moduleEarlyBindings` and `cycleEarlyBindings` after a
 * full cold/fallback `collectProgram` pass (zero extra work: reads the already-
 * computed `program.analysis` memos!). */
export function captureEarlyBindingsFromMemo(
  lowerer: Lowerer,
  parts: readonly FileParts[],
): {
  readonly moduleEarlyByPath: Map<string, readonly FrontFactsEarlyBinding[]>;
  readonly cycleSnapshot: FrontFactsCycleEarlySnapshot;
} {
  const program = lowerer.program;
  const order = lowerer.moduleOrder;
  const exact = program.analysis.exactCycleMembers;
  const moduleEarlyByPath = new Map<string, FrontFactsEarlyBinding[]>();
  for (let i = 0; i < parts.length; i++) {
    const sf = parts[i]!.sf;
    if (!sf.isDeclarationFile && !exact.has(sf)) moduleEarlyByPath.set(sf.fileName, []);
  }
  const modBindings = moduleEarlyBindings(program, order);
  for (let i = 0; i < modBindings.length; i++) {
    const b = modBindings[i]!;
    let list = moduleEarlyByPath.get(b.module.fileName);
    if (list === undefined) {
      list = [];
      moduleEarlyByPath.set(b.module.fileName, list);
    }
    list.push(serializeModuleEarlyBinding(b));
  }
  const singleRoot = lowerer.forkTargets.length === 0 && lowerer.workerTargets.length === 0;
  const exactPaths = [...exact].map((sf) => sf.fileName).sort();
  const cycBindings = cycleEarlyBindings(program, lowerer.entry, order, singleRoot);
  const serializedCycle: FrontFactsCycleEarlyEntry[] = [];
  for (let i = 0; i < cycBindings.length; i++) {
    const b = cycBindings[i]!;
    const refSf = ts.getSourceFileOfNode(b.reference);
    const foldedSf = b.folded !== undefined ? ts.getSourceFileOfNode(b.folded) : null;
    const localNames: [string, string][] = [];
    if (b.localNames !== undefined) {
      for (const [k, v] of b.localNames) localNames.push([k, v]);
    }
    serializedCycle.push({
      moduleFile: b.module.fileName,
      kind: b.kind,
      nameStart: b.name.getStart(b.module),
      nameEnd: b.name.getEnd(),
      refFile: refSf.fileName,
      refStart: b.reference.getStart(refSf),
      refEnd: b.reference.getEnd(),
      foldedFile: foldedSf !== null ? foldedSf.fileName : "",
      foldedStart: foldedSf !== null && b.folded !== undefined ? b.folded.getStart(foldedSf) : 0,
      foldedEnd: foldedSf !== null && b.folded !== undefined ? b.folded.getEnd() : 0,
      settledFiles: [...b.settled].map((s) => s.fileName),
      localNames,
    });
  }
  return {
    moduleEarlyByPath,
    cycleSnapshot: { exactCycleFiles: exactPaths, singleRoot, bindings: serializedCycle },
  };
}

/** Pure-AST check whether `sf` contains any `new Proxy(...)` syntax. */
function fileHasNewProxy(sf: ts.SourceFile): boolean {
  if (sf.isDeclarationFile || !ts.sourceTextIncludes(sf, "Proxy")) return false;
  let found = false;
  ts.walkPreorderNodes(sf, (node) => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Proxy"
    ) {
      found = true;
      return "stop";
    }
    return undefined;
  });
  return found;
}

/** Scans union-additive whole-program facts for a single source file.
 * When `includeModuleOnly` is false (unimported program files outside
 * `moduleOrder`), module-only scans whose results `merge()` discards are
 * skipped completely. */
export function scanFileWholeProgramFacts(
  lowerer: Lowerer,
  sf: ts.SourceFile,
  globalType: ts.Type | undefined,
  hasNpmOrIslandImport = false,
  includeModuleOnly = true,
): FrontFactsWholeProgramFile {
  const builtinWrittenMemberKeys = includeModuleOnly
    ? fileBuiltinWrittenMemberKeys(lowerer, sf)
    : [];
  const gw =
    globalType !== undefined
      ? scanFileGlobalObjectWrites(lowerer, sf, globalType)
      : { names: [], computed: false, unknownNames: false };
  const deleted = includeModuleOnly ? fileDeletedPropertyNames(sf) : { any: false, names: [] };
  const mcr = fileMemberCallReceiverSignal(lowerer, sf);
  return {
    builtinWrittenMemberKeys,
    globalWriteNames: gw.names,
    globalWriteComputed: gw.computed,
    globalWriteUnknownNames: gw.unknownNames,
    readsExitCode: fileReadsExitCode(lowerer, sf),
    patchesStdio: filePatchesStdio(lowerer, sf),
    consoleOptionsFact: includeModuleOnly ? fileConstructsOptionConsole(lowerer, sf) : false,
    thenablesMayBeDefined: fileMayDefineThenables(sf),
    holdsConstructorValue: includeModuleOnly ? fileHoldsConstructorValue(lowerer, sf) : false,
    usesCompressionStreams: fileUsesCompressionStreams(lowerer, sf),
    usesTypedWebStreams: fileUsesTypedWebStreams(lowerer, sf),
    deletedPropAny: deleted.any,
    deletedPropNames: deleted.names,
    hasMockTrackerCall: mcr.mockCreated,
    hasReceiverReaderFn: mcr.hasReader,
    hasNpmOrIslandImport,
    touchesInspectTables: fileTouchesInspectTables(lowerer, sf),
    hasNewProxy: fileHasNewProxy(sf),
  };
}

/** Merges cached per-file whole-program facts for unchanged files with fresh
 * per-file scans for `dirtyFileSet` (or all files when `prevFiles` is null),
 * and populates the whole-program memo fields on `lowerer` so `root-wave`
 * performs zero redundant whole-program AST walks. */
export function applyCachedWholeProgramFacts(
  lowerer: Lowerer,
  parts: readonly FileParts[],
  prevFiles: readonly FrontFactsFileEntry[] | null,
  dirtyFileSet: ReadonlySet<string> | null,
  npmImportedFiles: ReadonlySet<string> | null = null,
  prevMemberCallReceivers: MemberCallReceiversSnapshot | null = null,
): Map<string, FrontFactsWholeProgramFile> {
  const prevByPath = new Map<string, FrontFactsWholeProgramFile>();
  if (prevFiles !== null) {
    for (let i = 0; i < prevFiles.length; i++) {
      const entry = prevFiles[i]!;
      if (entry.wholeProgramFacts !== null) prevByPath.set(entry.path, entry.wholeProgramFacts);
    }
  }
  const globalType = globalObjectType(lowerer, lowerer.entry);
  const byPath = new Map<string, FrontFactsWholeProgramFile>();
  const builtinWritten = new Set<string>();
  const globalWriteNames = new Set<string>();
  let globalWriteComputed = false;
  let globalWriteUnknownNames = false;
  let readsExitCode = false;
  let patchesStdio = false;
  let consoleOptionsFact = false;
  let thenablesMayBeDefined = false;
  let usesCompressionStreams = false;
  let usesTypedWebStreams = false;
  let deletedPropAny = false;
  const deletedPropNames = new Set<string>();
  let anyMockTrackerCall = false;
  let anyReceiverReaderFn = false;
  let dirtyHasReceiverSignal = false;
  let touchesInspectTables = false;
  let anyHasNewProxy = false;

  const partFiles = new Set<ts.SourceFile>();
  const merge = (
    wp: FrontFactsWholeProgramFile,
    includeModuleOnly: boolean,
    isDirty: boolean,
  ): void => {
    if (includeModuleOnly) {
      for (let j = 0; j < wp.builtinWrittenMemberKeys.length; j++)
        builtinWritten.add(wp.builtinWrittenMemberKeys[j]!);
      if (wp.consoleOptionsFact) consoleOptionsFact = true;
      if (wp.deletedPropAny) deletedPropAny = true;
      else {
        for (let j = 0; j < wp.deletedPropNames.length; j++)
          deletedPropNames.add(wp.deletedPropNames[j]!);
      }
    }
    for (let j = 0; j < wp.globalWriteNames.length; j++)
      globalWriteNames.add(wp.globalWriteNames[j]!);
    if (wp.globalWriteComputed) globalWriteComputed = true;
    if (wp.globalWriteUnknownNames) globalWriteUnknownNames = true;
    if (wp.readsExitCode) readsExitCode = true;
    if (wp.patchesStdio) patchesStdio = true;
    if (wp.thenablesMayBeDefined) thenablesMayBeDefined = true;
    if (wp.usesCompressionStreams) usesCompressionStreams = true;
    if (wp.usesTypedWebStreams) usesTypedWebStreams = true;
    if (wp.hasMockTrackerCall) {
      anyMockTrackerCall = true;
      if (isDirty) dirtyHasReceiverSignal = true;
    }
    if (wp.hasReceiverReaderFn) {
      anyReceiverReaderFn = true;
      if (isDirty) dirtyHasReceiverSignal = true;
    }
    if (wp.touchesInspectTables) touchesInspectTables = true;
    if (wp.hasNewProxy) anyHasNewProxy = true;
  };

  for (let i = 0; i < parts.length; i++) {
    const sf = parts[i]!.sf;
    partFiles.add(sf);
    const isDirty = dirtyFileSet !== null && dirtyFileSet.has(sf.fileName);
    const cached = !isDirty && dirtyFileSet !== null ? prevByPath.get(sf.fileName) : undefined;
    const hasNpm =
      npmImportedFiles !== null
        ? npmImportedFiles.has(sf.fileName)
        : (cached?.hasNpmOrIslandImport ?? false);
    const wp = cached ?? scanFileWholeProgramFacts(lowerer, sf, globalType, hasNpm);
    byPath.set(sf.fileName, wp);
    merge(wp, true, isDirty);
  }
  // Include any implementation source files outside `parts` (e.g. unimported
  // program files) for the scans that walk `getImplementationSourceFiles()`,
  // skipping module-only scans whose results `merge(..., false, ...)` discards.
  for (const sf of lowerer.program.getImplementationSourceFiles()) {
    if (sf.isDeclarationFile || partFiles.has(sf)) continue;
    const wp = scanFileWholeProgramFacts(lowerer, sf, globalType, false, false);
    merge(wp, false, true);
  }

  lowerer.builtinWrittenMemberKeys = builtinWritten;
  lowerer.readsExitCode = readsExitCode;
  lowerer.patchesStdio = patchesStdio;
  lowerer.consoleOptionsFact = consoleOptionsFact;
  lowerer.thenablesMayBeDefined = thenablesMayBeDefined;
  lowerer.compressionStreams = usesCompressionStreams;
  lowerer.typedWebStreams = usesTypedWebStreams;
  lowerer.inspectTablesTouched = touchesInspectTables;
  if (!anyHasNewProxy) lowerer.seedNoNativeProxyTargets();
  lowerer.setDeletedPropertyNames(deletedPropAny ? null : deletedPropNames);
  if (anyMockTrackerCall) {
    seedMemberCallReceivers(lowerer, { any: true, all: true, names: [], keyed: true });
  } else if (!anyReceiverReaderFn) {
    seedMemberCallReceivers(lowerer, { any: false, all: false, names: [], keyed: false });
  } else if (
    prevMemberCallReceivers !== null &&
    ((dirtyFileSet !== null && dirtyFileSet.size === 0) ||
      (!dirtyHasReceiverSignal && prevMemberCallReceivers.all))
  ) {
    seedMemberCallReceivers(lowerer, prevMemberCallReceivers);
  }
  if (globalType !== undefined) {
    lowerer.globalObjectWrites = {
      names: globalWriteNames,
      computed: globalWriteComputed,
      unknownNames: globalWriteUnknownNames,
    };
  }
  return byPath;
}

/** Writes optional diagnostic stats when `SCRIPTC_FRONT_FACTS_DUMP` is set
 * (used by tests to assert exact scoped-dirty hits and skipped-file counts). */
export function dumpFrontFactsStats(stats: FrontFactsStats): void {
  if (process.env["SCRIPTC_TIMING"] === "1") {
    console.error(`scriptc front-facts ${JSON.stringify(stats)}`);
  }
  const dumpPath = process.env["SCRIPTC_FRONT_FACTS_DUMP"];
  if (dumpPath !== undefined && dumpPath !== "") {
    try {
      writeFileSync(dumpPath, JSON.stringify(stats));
    } catch {
      // Diagnostic dump is best-effort.
    }
  }
}
