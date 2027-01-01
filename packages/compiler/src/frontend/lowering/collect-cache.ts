/* Per-file `collectProgram` cache persisted inside `front-facts-v4`.
 *
 * On warm incremental builds (e.g. a 1-file body edit in a 749-file TS
 * project), `collectProgram` and its pre-collection type prefetches walk every
 * class, function, and module global of all 749 files even though 748 files
 * are unchanged and their declaration surfaces are identical.
 *
 * This module captures and replays the three main per-file collection outputs
 * (classes, function signatures, and module globals, together with the exact
 * shapes and unions each file interned in order) for non-JS TypeScript files:
 *
 * - Fail-closed per file & per section: any file with exotic constructs
 *   (computed heritage, deferred diagnostics, generic class families,
 *   decorators, static blocks, symbol-keyed members, mixins, expandos,
 *   recursive shape revisions, enum objects, etc.) stores `null` for that
 *   section and falls back to running the real collector for that file.
 * - Zero resident RSS: all cached data lives inside the on-disk
 *   `front-facts-v4` snapshot; no module-level Maps/Sets/WeakMaps are retained.
 * - Batched symbol resolution: unchanged replayed files resolve all their
 *   declaration symbols in ONE `checker.prefetchSymbolNodesExact` call instead
 *   of thousands of per-node `getSymbolAtLocation` / `getTypeAtLocation` calls. */
import * as ts from "../ts7/adapter.js";
import { IrReader, IrWriter } from "../../ir/codec.js";
import { decodeIrType, encodeIrType } from "../../ir/codec.generated.js";
import type {
  IrBindingSource,
  IrClassDef,
  IrGlobal,
  IrRecordField,
  IrRecordShape,
  IrType,
  IrUnionDef,
  IrUnionDiscriminant,
  SrcLoc,
} from "../../ir/ir.js";
import { bindingSource } from "../binding-source.js";
import type { FnSig, ParamMode, ParamShape } from "./call-signatures.js";
import type { GenericFnInfo } from "./generic-functions.js";
import type { ClassInfo, ClassMethodSignature } from "./lower-classes.js";
import {
  declSymbolOf,
  defaultExportSymbolOf,
  type FileParts,
} from "./lower-modules.js";
import type { Lowerer } from "./lowerer.js";

export interface CachedFnEntry {
  readonly declIdx: number;
  /** Non-null for ordinary `fnSigsBySymbol`; null for generic functions
   * replayed via `collectGenericSignature`. */
  readonly sig: FnSig | null;
}

export interface CachedFileFns {
  readonly unions: readonly IrUnionDef[];
  readonly shapes: readonly IrRecordShape[];
  readonly entries: readonly CachedFnEntry[];
}

export interface CachedGlobalEntry {
  readonly global: IrGlobal;
  readonly locKind: "varIdent" | "varNameSpan" | "defaultExport";
  readonly stmtIdx: number;
  readonly declIdx: number;
  readonly nameStart: number;
  readonly nameEnd: number;
  readonly uninitializedLexical: boolean;
  readonly varEntryInit: boolean;
  readonly receiverFreeBinding: boolean;
  readonly receiverFreeRecordFields: string | null;
  readonly hasDeclNodes: boolean;
}

export interface CachedFileGlobals {
  readonly unions: readonly IrUnionDef[];
  readonly shapes: readonly IrRecordShape[];
  readonly globals: readonly CachedGlobalEntry[];
}

export interface CachedClassFieldOrder {
  readonly name: string;
  readonly type: IrType;
  readonly memberIdx: number;
  readonly undefinedInitializer: SrcLoc | null;
  readonly redeclared: boolean;
  readonly deferredCreation: boolean;
  readonly errorCause: boolean;
}

export interface CachedClassMethod {
  readonly name: string;
  readonly sig: ClassMethodSignature;
}

export interface CachedClassStaticField {
  readonly name: string;
  readonly type: IrType;
  readonly memberIdx: number;
  readonly globalId: string;
  readonly readonly: boolean;
  readonly runtimeOptional: boolean;
  readonly widened: boolean;
}

export interface CachedClassStaticMethod {
  readonly name: string;
  readonly params: readonly ParamShape[];
  readonly ret: IrType;
  readonly memberIdx: number;
}

export interface CachedClassParamProp {
  readonly name: string;
  readonly type: IrType;
  readonly paramIdx: number;
}

export interface CachedClassReturnAdapter {
  readonly name: string;
  readonly params: readonly ParamShape[];
  readonly ret: IrType;
  readonly async: boolean;
}

export interface CachedClassGenericMember {
  readonly name: string;
  readonly qualifiedName: string;
  readonly memberIdx: number;
  readonly isField: boolean;
}

export interface CachedClassEntry {
  readonly declIdx: number;
  readonly def: IrClassDef;
  readonly baseName: string | null;
  readonly isGeneric: boolean;
  readonly extendsArrayElem: IrType | null;
  readonly fields: readonly (readonly [string, IrType])[];
  readonly erasedFields: readonly string[];
  readonly deferredInitFields: readonly string[];
  readonly runtimeOptionalFields: readonly string[];
  readonly constructionEscapes: boolean;
  readonly fieldOrder: readonly CachedClassFieldOrder[];
  readonly methods: readonly CachedClassMethod[];
  readonly ctorParams: readonly ParamShape[];
  readonly paramProps: readonly CachedClassParamProp[];
  readonly throwingSetters: readonly string[];
  readonly staticFields: readonly CachedClassStaticField[];
  readonly declaredStatics: readonly string[] | null;
  readonly staticMethods: readonly CachedClassStaticMethod[];
  readonly staticBlocks: readonly number[];
  readonly genericMethods: readonly CachedClassGenericMember[];
  readonly genericStatics: readonly CachedClassGenericMember[];
  readonly returnAdapters: readonly CachedClassReturnAdapter[];
}

export interface CachedFileClasses {
  readonly unions: readonly IrUnionDef[];
  readonly shapes: readonly IrRecordShape[];
  readonly classes: readonly CachedClassEntry[];
}

export interface FrontFactsFileCollect {
  readonly classes: CachedFileClasses | null;
  readonly fns: CachedFileFns | null;
  readonly globals: CachedFileGlobals | null;
}

export interface CollectCacheStats {
  readonly replayedFiles: number;
  readonly classesHits: number;
  readonly classesMisses: number;
  readonly fnsHits: number;
  readonly fnsMisses: number;
  readonly globalsHits: number;
  readonly globalsMisses: number;
  readonly bailReasons: Readonly<Record<string, number>>;
}

export interface CollectCacheOptions {
  /** Cached per-file collect snapshots from the previous build (keyed by fileName). */
  readonly replayByPath?: ReadonlyMap<string, FrontFactsFileCollect> | undefined;
  /** Files whose sources changed (must run real collection, never replay). */
  readonly dirtyFileSet?: ReadonlySet<string> | undefined;
  /** When provided, captures per-file collect entries for files that ran real collection. */
  readonly captureOut?: Map<string, FrontFactsFileCollect> | undefined;
  /** Set of files to capture (undefined = capture all files). */
  readonly captureFilter?: ReadonlySet<string> | undefined;
  /** Optional stats callback reporting per-section replay/capture stats and bail reasons. */
  readonly onStats?: ((stats: CollectCacheStats) => void) | undefined;
  /** When true, `lowerer.enumObjects` was already replayed from `front-facts-v5`. */
  readonly enumObjectsReplayed?: boolean | undefined;
  /** Unchanged files proven to have zero npm/island imports (skipped by `collectNpmImports`). */
  readonly npmImportSkipFiles?: ReadonlySet<string> | undefined;
  /** Output set receiving file paths for which `collectNpmImports` registered an action/diag. */
  readonly npmImportedFilesOut?: Set<string> | undefined;
  /** Hook invoked right before `markCycleEarlyBindings` to seed cached `moduleEarlyBindings`
   * and `cycleEarlyBindings` memos from `front-facts-v5`. */
  readonly seedEarlyBindings?: (() => void) | undefined;
}

/* ── cloning helpers (prevent in-place scans mutations from aliasing snapshots) ── */

function cloneParamShape(p: ParamShape): ParamShape {
  return {
    type: p.type,
    mode: p.mode,
    ...(p.bodyType !== undefined ? { bodyType: p.bodyType } : {}),
    ...(p.entryNarrow !== undefined ? { entryNarrow: p.entryNarrow } : {}),
    ...(p.slotType !== undefined ? { slotType: p.slotType } : {}),
    ...(p.restTuple === true ? { restTuple: true as const } : {}),
  };
}

function cloneParamShapes(params: readonly ParamShape[]): ParamShape[] {
  const out: ParamShape[] = [];
  for (let i = 0; i < params.length; i++) out.push(cloneParamShape(params[i]!));
  return out;
}

function cloneFnSig(sig: FnSig): FnSig {
  return {
    name: sig.name,
    params: cloneParamShapes(sig.params),
    returnType: sig.returnType,
    ...(sig.isAsync !== undefined ? { isAsync: sig.isAsync } : {}),
    ...(sig.generator !== undefined ? { generator: { ...sig.generator } } : {}),
  };
}

function cloneClassMethodSig(sig: ClassMethodSignature): ClassMethodSignature {
  return {
    params: cloneParamShapes(sig.params),
    ret: sig.ret,
    ...(sig.abstract === true ? { abstract: true as const } : {}),
    ...(sig.async === true ? { async: true as const } : {}),
    ...(sig.gen !== undefined ? { gen: { ...sig.gen } } : {}),
  };
}

function cloneClassDef(def: IrClassDef): IrClassDef {
  return {
    name: def.name,
    ...(def.jsName !== undefined ? { jsName: def.jsName } : {}),
    ...(def.base !== undefined ? { base: def.base } : {}),
    ...(def.ownStaticFields === true ? { ownStaticFields: true as const } : {}),
    ...(def.jsLength !== undefined ? { jsLength: def.jsLength } : {}),
    fields: def.fields.map((f) => ({ name: f.name, type: f.type })),
    ...(def.methods !== undefined ? { methods: def.methods.slice() } : {}),
    ...(def.prototypeNames !== undefined ? { prototypeNames: def.prototypeNames.slice() } : {}),
    ...(def.abstract === true ? { abstract: true as const } : {}),
    ...(def.abstractMethods !== undefined ? { abstractMethods: def.abstractMethods.slice() } : {}),
    loc: { ...def.loc },
    ...(def.tracksOwnFields !== undefined ? { tracksOwnFields: def.tracksOwnFields } : {}),
    ...(def.errorNameAfter !== undefined ? { errorNameAfter: def.errorNameAfter } : {}),
    ...(def.errorBagOrder !== undefined ? { errorBagOrder: def.errorBagOrder } : {}),
    ...(def.arrayElem !== undefined ? { arrayElem: def.arrayElem } : {}),
    ...(def.arrayFields !== undefined ? { arrayFields: def.arrayFields } : {}),
    ...(def.arraySpecies !== undefined ? { arraySpecies: def.arraySpecies } : {}),
  };
}

function cloneShape(s: IrRecordShape): IrRecordShape {
  return {
    id: s.id,
    fields: s.fields.map((f) => (f.optional === true ? { name: f.name, type: f.type, optional: true as const } : { name: f.name, type: f.type })),
    ...(s.tuple === true ? { tuple: true as const } : {}),
    ...(s.indexValue !== undefined ? { indexValue: s.indexValue } : {}),
    ...(s.declaredOrder !== undefined ? { declaredOrder: s.declaredOrder.slice() } : {}),
    ...(s.accessorOrder !== undefined ? { accessorOrder: s.accessorOrder.slice() } : {}),
  };
}

function cloneUnion(u: IrUnionDef): IrUnionDef {
  return {
    id: u.id,
    arms: u.arms.slice(),
    ...(u.discriminant !== undefined ? { discriminant: { ...u.discriminant } } : {}),
  };
}

function cloneGlobal(g: IrGlobal): IrGlobal {
  return {
    id: g.id,
    name: g.name,
    type: g.type,
    mutable: g.mutable,
    ...(g.source !== undefined
      ? { source: { loc: { ...g.source.loc }, scope: { ...g.source.scope } } }
      : {}),
    ...(g.tdz === true ? { tdz: true as const } : {}),
  };
}

/* ── fail-closed cacheability checks & capture ───────────────────────────── */

function paramShapesCacheable(params: readonly ParamShape[]): boolean {
  for (let i = 0; i < params.length; i++) {
    if (params[i]!.callDefault !== undefined) return false;
  }
  return true;
}

function classDefUncacheableReason(def: IrClassDef): string | null {
  if (def.localCaptures !== undefined) return "def.localCaptures";
  if (def.localBaseCapture !== undefined) return "def.localBaseCapture";
  if (def.baseValueGlobal !== undefined) return "def.baseValueGlobal";
  if (def.prototypeDataHelper !== undefined) return "def.prototypeDataHelper";
  if (def.instancePrototypeHelper !== undefined) return "def.instancePrototypeHelper";
  if (def.stringTagHelper !== undefined) return "def.stringTagHelper";
  if (def.viewAccessors !== undefined) return "def.viewAccessors";
  if (def.symbolFields !== undefined) return "def.symbolFields";
  if (def.runtime !== undefined) return "def.runtime";
  if (def.genericOf !== undefined) return "def.genericOf";
  return null;
}

function classInfoUncacheableReason(info: ClassInfo): string | null {
  const defReason = classDefUncacheableReason(info.def);
  if (defReason !== null) return defReason;
  if (info.expressionInitializationEmitted !== undefined) return "info.expressionInitializationEmitted";
  if (info.runtimeStatics !== undefined) return "info.runtimeStatics";
  if (info.hasInstanceHook !== undefined) return "info.hasInstanceHook";
  if (info.runtimeStaticCalls !== undefined) return "info.runtimeStaticCalls";
  if (info.runtimePrototypeMembers !== undefined) return "info.runtimePrototypeMembers";
  if (info.localPrototypeData !== undefined) return "info.localPrototypeData";
  if (info.prototypeMethodValues !== undefined) return "info.prototypeMethodValues";
  if (info.prototypeReflectionReady !== undefined) return "info.prototypeReflectionReady";
  if (info.prototypeReflectedFlag !== undefined) return "info.prototypeReflectedFlag";
  if (info.prototypeObservedMethodsReady !== undefined) return "info.prototypeObservedMethodsReady";
  if (info.prototypeOriginals !== undefined) return "info.prototypeOriginals";
  if (info.prototypeReflectionRefusal !== undefined) return "info.prototypeReflectionRefusal";
  if (info.localClass !== undefined) return "info.localClass";
  if (info.installedMethods !== undefined) return "info.installedMethods";
  if (info.installedMethodAttributes !== undefined) return "info.installedMethodAttributes";
  if (info.methodEntryFences !== undefined) return "info.methodEntryFences";
  if (info.refusedMembers !== undefined) return "info.refusedMembers";
  if (info.refusedStatics !== undefined) return "info.refusedStatics";
  if (info.builtinError !== undefined) return "info.builtinError";
  if (info.builtinEmitter !== undefined) return "info.builtinEmitter";
  if (info.builtinStream !== undefined) return "info.builtinStream";
  if (info.builtinEventTarget !== undefined) return "info.builtinEventTarget";
  if (info.extendsDate !== undefined) return "info.extendsDate";
  if (info.lifetimeRegion !== undefined) return "info.lifetimeRegion";
  if (info.internTable !== undefined) return "info.internTable";
  if (info.threadSlots !== undefined) return "info.threadSlots";
  if (info.emitOverride !== undefined) return "info.emitOverride";
  if (info.valueCtorParams !== undefined) return "info.valueCtorParams";
  if (info.genericBase !== undefined) return "info.genericBase";
  if (info.callableBase !== undefined) return "info.callableBase";
  if (info.factoryBaseExpression !== undefined) return "info.factoryBaseExpression";
  if (info.staticDataHelper !== undefined) return "info.staticDataHelper";
  if (info.staticMethodValues !== undefined) return "info.staticMethodValues";
  if (info.staticTableMethodValues !== undefined) return "info.staticTableMethodValues";
  if (info.symbolFields !== undefined) return "info.symbolFields";
  if (info.symbolMethods !== undefined) return "info.symbolMethods";
  if (info.genericInstance !== undefined) return "info.genericInstance";
  if (info.mixinInstance !== undefined) return "info.mixinInstance";
  if (info.classDecorators !== undefined) return "info.classDecorators";
  if (info.legacyMemberDecorations !== undefined) return "info.legacyMemberDecorations";
  if (info.legacyConstructorDecorations !== undefined) return "info.legacyConstructorDecorations";
  if (info.decorationThrows !== undefined) return "info.decorationThrows";
  return null;
}

function findCtorInDecl(decl: ts.ClassDeclaration): ts.ConstructorDeclaration | null {
  const members = decl.members.nodes;
  for (let i = 0; i < members.length; i++) {
    const m = members[i]!;
    if (ts.isConstructorDeclaration(m) && m.body !== undefined) return m;
  }
  return null;
}

/** Captures per-file `classDecls` collection output right after running real
 * `collectClassShape` for all `fp.classDecls`. Returns `null` (fail-closed)
 * if any exotic construct or unexpected side effect occurred. */
export function captureFileClasses(
  lowerer: Lowerer,
  fp: FileParts,
  run: () => void,
  onBail?: (reason: string) => void,
): CachedFileClasses | null {
  const bail = (r: string): null => {
    onBail?.(`cap:cls:${r}`);
    return null;
  };
  const shapesBefore = lowerer.shapes.shapes.length;
  const unionsBefore = lowerer.unions.unions.length;
  const shapesRevBefore = lowerer.shapes.revision;
  const unionsRevBefore = lowerer.unions.revision;
  const classesBefore = lowerer.classes.size;
  const globalsBefore = lowerer.globalsList.length;
  const diagsBefore = lowerer.diags.length;
  const deferredDiagsBefore = lowerer.deferredDiags.size;
  const deferredCollectorsBefore = lowerer.deferredCollectors.size;
  const fencesBefore = lowerer.runtimeFences.length;
  const slotsBefore = lowerer.dynamicSlots.length;
  const degradedBefore = lowerer.degradedTypes.size;
  const failedBefore = lowerer.failedTypes.size;
  const genericClassBefore = lowerer.genericClassByDecl.size;

  run();

  if (lowerer.shapes.revision !== shapesRevBefore) return bail("shapesRev");
  if (lowerer.unions.revision !== unionsRevBefore) return bail("unionsRev");
  if (lowerer.diags.length !== diagsBefore) return bail("diags");
  if (lowerer.deferredDiags.size !== deferredDiagsBefore) return bail("deferredDiags");
  if (lowerer.deferredCollectors.size !== deferredCollectorsBefore) return bail("deferredCollectors");
  if (lowerer.runtimeFences.length !== fencesBefore) return bail("fences");
  if (lowerer.dynamicSlots.length !== slotsBefore) return bail("slots");
  if (lowerer.degradedTypes.size !== degradedBefore) return bail("degraded");
  if (lowerer.failedTypes.size !== failedBefore) return bail("failed");
  if (lowerer.classes.size - classesBefore !== fp.classDecls.length) return bail("classCount");

  let expectedStaticGlobals = 0;
  let expectedGenericClasses = 0;
  const entries: CachedClassEntry[] = [];
  for (let declIdx = 0; declIdx < fp.classDecls.length; declIdx++) {
    const decl = fp.classDecls[declIdx]!;
    const className = lowerer.classNamer(decl);
    const info = lowerer.classes.get(className);
    if (info === undefined || info.decl !== decl) return bail("infoMissing");
    const infoReason = classInfoUncacheableReason(info);
    if (infoReason !== null) return bail(infoReason);
    if (!paramShapesCacheable(info.ctorParams)) return bail("ctorParamDefault");
    const isGeneric = info.generic !== undefined;
    if (isGeneric) {
      if (decl.typeParameters === undefined || decl.typeParameters.nodes.length === 0)
        return bail("genericNoTp");
      if (lowerer.genericClassByDecl.get(decl) !== info.generic) return bail("genericDeclMap");
      expectedGenericClasses++;
    }
    const expectedCtor = isGeneric ? null : findCtorInDecl(decl);
    if (info.ctor !== expectedCtor) return bail("ctorMismatch");

    // Map members by identity for O(1) index recovery
    const memberIndex = new Map<ts.ClassElement, number>();
    const declMembers = decl.members.nodes;
    for (let mi = 0; mi < declMembers.length; mi++) memberIndex.set(declMembers[mi]!, mi);

    // fieldOrder
    const fieldOrder: CachedClassFieldOrder[] = [];
    for (let i = 0; i < info.fieldOrder.length; i++) {
      const fo = info.fieldOrder[i]!;
      let memberIdx = -1;
      if (fo.initializer !== undefined) {
        let matched = -1;
        for (let mi = 0; mi < declMembers.length; mi++) {
          const m = declMembers[mi]!;
          if (ts.isPropertyDeclaration(m) && m.initializer === fo.initializer) {
            matched = mi;
            break;
          }
        }
        if (matched < 0) return bail("fieldInit");
        memberIdx = matched;
      }
      fieldOrder.push({
        name: fo.name,
        type: fo.type,
        memberIdx,
        undefinedInitializer:
          fo.undefinedInitializer !== undefined ? { ...fo.undefinedInitializer } : null,
        redeclared: fo.redeclared === true,
        deferredCreation: fo.deferredCreation === true,
        errorCause: fo.errorCause === true,
      });
    }

    // methods
    const methods: CachedClassMethod[] = [];
    for (const [mName, mSig] of info.methods) {
      if (!paramShapesCacheable(mSig.params)) return bail("methodParamDefault");
      methods.push({ name: mName, sig: cloneClassMethodSig(mSig) });
    }

    // paramProps
    const paramProps: CachedClassParamProp[] = [];
    if (info.paramProps !== undefined) {
      if (info.ctor === null) return bail("paramPropsNoCtor");
      const ctorParamsNodes = info.ctor.parameters.nodes;
      for (let i = 0; i < info.paramProps.length; i++) {
        const pp = info.paramProps[i]!;
        let paramIdx = -1;
        for (let pi = 0; pi < ctorParamsNodes.length; pi++) {
          if (ctorParamsNodes[pi] === pp.param) {
            paramIdx = pi;
            break;
          }
        }
        if (paramIdx < 0) return bail("paramPropIdx");
        paramProps.push({ name: pp.name, type: pp.type, paramIdx });
      }
    }

    // staticFields
    const staticFields: CachedClassStaticField[] = [];
    for (let i = 0; i < info.staticFields.length; i++) {
      const sf = info.staticFields[i]!;
      const declNode = sf.declaration;
      if (declNode === undefined) return bail("staticFieldNoDecl");
      const memberIdx = memberIndex.get(declNode);
      if (memberIdx === undefined || declNode.initializer !== sf.initializer)
        return bail("staticFieldInit");
      staticFields.push({
        name: sf.name,
        type: sf.type,
        memberIdx,
        globalId: sf.globalId,
        readonly: sf.readonly,
        runtimeOptional: sf.runtimeOptional === true,
        widened: sf.widened === true,
      });
      expectedStaticGlobals++;
    }

    // staticMethods
    const staticMethods: CachedClassStaticMethod[] = [];
    if (info.staticMethods !== undefined) {
      for (const [sName, sEntry] of info.staticMethods) {
        if (sEntry.receiverInfo !== undefined) return bail("staticMethodReceiver");
        if (!paramShapesCacheable(sEntry.params)) return bail("staticMethodParamDefault");
        const memberIdx = memberIndex.get(sEntry.member);
        if (memberIdx === undefined) return bail("staticMethodIdx");
        staticMethods.push({
          name: sName,
          params: cloneParamShapes(sEntry.params),
          ret: sEntry.ret,
          memberIdx,
        });
      }
    }

    // staticBlocks
    const staticBlocks: number[] = [];
    if (info.staticBlocks !== undefined) {
      for (let i = 0; i < info.staticBlocks.length; i++) {
        const sb = info.staticBlocks[i];
        if (sb === undefined) return bail("staticBlockIdx");
        const memberIdx = memberIndex.get(sb);
        if (memberIdx === undefined) return bail("staticBlockIdx");
        staticBlocks.push(memberIdx);
      }
    }

    // genericMethods & genericStatics
    const captureGenericMembers = (
      map: ReadonlyMap<string, GenericFnInfo> | undefined,
    ): CachedClassGenericMember[] | null => {
      const out: CachedClassGenericMember[] = [];
      if (map === undefined) return out;
      for (const [mName, gm] of map) {
        if (
          gm.refused !== undefined ||
          gm.implicitParams !== undefined ||
          gm.staticReceiver !== undefined ||
          gm.baseName !== mName
        ) {
          return null;
        }
        const directIdx = memberIndex.get(gm.decl as ts.ClassElement);
        if (directIdx !== undefined) {
          if (
            !ts.isMethodDeclaration(gm.decl) ||
            gm.decl.typeParameters === undefined ||
            gm.decl.typeParameters.nodes.length !== gm.typeParams.length
          ) {
            return null;
          }
          out.push({
            name: mName,
            qualifiedName: gm.qualifiedName,
            memberIdx: directIdx,
            isField: false,
          });
          continue;
        }
        // Generic arrow/function-expression field initializer (`foo = <T>(...) => ...`)
        let matchedField = -1;
        for (let mi = 0; mi < declMembers.length; mi++) {
          const m = declMembers[mi];
          if (m === undefined || !ts.isPropertyDeclaration(m) || m.initializer === undefined)
            continue;
          let init: ts.Expression = m.initializer;
          while (ts.isParenthesizedExpression(init)) init = init.expression;
          if (init === gm.decl) {
            matchedField = mi;
            break;
          }
        }
        if (
          matchedField < 0 ||
          (!ts.isArrowFunction(gm.decl) && !ts.isFunctionExpression(gm.decl)) ||
          gm.decl.typeParameters === undefined ||
          gm.decl.typeParameters.nodes.length !== gm.typeParams.length
        ) {
          return null;
        }
        out.push({
          name: mName,
          qualifiedName: gm.qualifiedName,
          memberIdx: matchedField,
          isField: true,
        });
      }
      return out;
    };
    const genericMethods = captureGenericMembers(info.genericMethods);
    if (genericMethods === null) return bail("genericMethods");
    const genericStatics = captureGenericMembers(info.genericStatics);
    if (genericStatics === null) return bail("genericStatics");

    // returnAdapters
    const returnAdapters: CachedClassReturnAdapter[] = [];
    if (info.returnAdapters !== undefined) {
      for (const [rName, rEntry] of info.returnAdapters) {
        if (!paramShapesCacheable(rEntry.params)) return bail("returnAdapterParamDefault");
        returnAdapters.push({
          name: rName,
          params: cloneParamShapes(rEntry.params),
          ret: rEntry.ret,
          async: rEntry.async,
        });
      }
    }

    const fields: [string, IrType][] = [];
    for (const [fName, fType] of info.fields) fields.push([fName, fType]);

    entries.push({
      declIdx,
      def: cloneClassDef(info.def),
      baseName: info.base !== null ? info.base.def.name : null,
      isGeneric,
      extendsArrayElem: info.extendsArray !== undefined ? info.extendsArray.elem : null,
      fields,
      erasedFields: info.erasedFields !== undefined ? [...info.erasedFields] : [],
      deferredInitFields: info.deferredInitFields !== undefined ? [...info.deferredInitFields] : [],
      runtimeOptionalFields:
        info.runtimeOptionalFields !== undefined ? [...info.runtimeOptionalFields] : [],
      constructionEscapes: info.constructionEscapes === true,
      fieldOrder,
      methods,
      ctorParams: cloneParamShapes(info.ctorParams),
      paramProps,
      throwingSetters: info.throwingSetters.slice(),
      staticFields,
      declaredStatics: info.declaredStatics !== undefined ? [...info.declaredStatics] : null,
      staticMethods,
      staticBlocks,
      genericMethods,
      genericStatics,
      returnAdapters,
    });
  }

  if (lowerer.globalsList.length - globalsBefore !== expectedStaticGlobals)
    return bail("staticGlobals");
  if (lowerer.genericClassByDecl.size - genericClassBefore !== expectedGenericClasses)
    return bail("genericCount");

  const unions: IrUnionDef[] = [];
  for (let i = unionsBefore; i < lowerer.unions.unions.length; i++) {
    unions.push(cloneUnion(lowerer.unions.unions[i]!));
  }
  const shapes: IrRecordShape[] = [];
  for (let i = shapesBefore; i < lowerer.shapes.shapes.length; i++) {
    shapes.push(cloneShape(lowerer.shapes.shapes[i]!));
  }
  return { unions, shapes, classes: entries };
}

/** Captures per-file `fnDecls` collection output right after running real
 * `collectSignature` for all `fp.fnDecls`. */
export function captureFileFns(
  lowerer: Lowerer,
  fp: FileParts,
  run: () => void,
  onBail?: (reason: string) => void,
): CachedFileFns | null {
  const bail = (r: string): null => {
    onBail?.(`cap:fn:${r}`);
    return null;
  };
  const shapesBefore = lowerer.shapes.shapes.length;
  const unionsBefore = lowerer.unions.unions.length;
  const shapesRevBefore = lowerer.shapes.revision;
  const unionsRevBefore = lowerer.unions.revision;
  const classesBefore = lowerer.classes.size;
  const globalsBefore = lowerer.globalsList.length;
  const fnSigsBefore = lowerer.fnSigsBySymbol.size;
  const genericFnsBefore = lowerer.genericFnsBySymbol.size;
  const diagsBefore = lowerer.diags.length;
  const deferredDiagsBefore = lowerer.deferredDiags.size;
  const deferredCollectorsBefore = lowerer.deferredCollectors.size;
  const mixinSizeBefore = lowerer.mixinFnShapes.size;
  const fencesBefore = lowerer.runtimeFences.length;
  const slotsBefore = lowerer.dynamicSlots.length;
  const degradedBefore = lowerer.degradedTypes.size;
  const failedBefore = lowerer.failedTypes.size;
  const overloadedBefore = lowerer.staticCallables.size;

  run();

  if (lowerer.shapes.revision !== shapesRevBefore) return bail("shapesRev");
  if (lowerer.unions.revision !== unionsRevBefore) return bail("unionsRev");
  if (lowerer.classes.size !== classesBefore) return bail("classes");
  if (lowerer.globalsList.length !== globalsBefore) return bail("globals");
  if (lowerer.diags.length !== diagsBefore) return bail("diags");
  if (lowerer.deferredDiags.size !== deferredDiagsBefore) return bail("deferredDiags");
  if (lowerer.deferredCollectors.size !== deferredCollectorsBefore) return bail("deferredCollectors");
  if (lowerer.mixinFnShapes.size !== mixinSizeBefore) {
    // `mixinFnShapeOf` negative-caches `null` for every ordinary non-generic
    // function; bail only if an actual (non-null) mixin function was discovered.
    let idx = 0;
    for (const shape of lowerer.mixinFnShapes.values()) {
      if (idx++ >= mixinSizeBefore && shape !== null) return bail("mixin");
    }
  }
  if (lowerer.runtimeFences.length !== fencesBefore) return bail("fences");
  if (lowerer.dynamicSlots.length !== slotsBefore) return bail("slots");
  if (lowerer.degradedTypes.size !== degradedBefore) return bail("degraded");
  if (lowerer.failedTypes.size !== failedBefore) return bail("failed");
  if (lowerer.staticCallables.size !== overloadedBefore) return bail("staticCallables");

  let sigAdded = 0;
  let genAdded = 0;
  const entries: CachedFnEntry[] = [];
  for (let declIdx = 0; declIdx < fp.fnDecls.length; declIdx++) {
    const decl = fp.fnDecls[declIdx]!;
    if (decl.body === undefined) continue;
    const sym = declSymbolOf(lowerer, decl);
    if (sym === undefined) return bail("noSym");
    const sig = lowerer.fnSigsBySymbol.get(sym);
    if (sig !== undefined) {
      if (!paramShapesCacheable(sig.params)) return bail("paramDefault");
      entries.push({ declIdx, sig: cloneFnSig(sig) });
      sigAdded++;
      continue;
    }
    const gen = lowerer.genericFnsBySymbol.get(sym);
    if (gen !== undefined && decl.typeParameters?.nodes !== undefined && gen.implicitParams === undefined) {
      entries.push({ declIdx, sig: null });
      genAdded++;
      continue;
    }
    return bail("other");
  }

  if (
    lowerer.fnSigsBySymbol.size - fnSigsBefore !== sigAdded ||
    lowerer.genericFnsBySymbol.size - genericFnsBefore !== genAdded
  ) {
    return bail("countMismatch");
  }

  const unions: IrUnionDef[] = [];
  for (let i = unionsBefore; i < lowerer.unions.unions.length; i++) {
    unions.push(cloneUnion(lowerer.unions.unions[i]!));
  }
  const shapes: IrRecordShape[] = [];
  for (let i = shapesBefore; i < lowerer.shapes.shapes.length; i++) {
    shapes.push(cloneShape(lowerer.shapes.shapes[i]!));
  }
  return { unions, shapes, entries };
}

/** Captures per-file `topStmts` collection output right after running real
 * `collectGlobals(fp.sf, fp.topStmts)`. */
export function captureFileGlobals(
  lowerer: Lowerer,
  fp: FileParts,
  run: () => void,
  onBail?: (reason: string) => void,
): CachedFileGlobals | null {
  const bail = (r: string): null => {
    onBail?.(`cap:glb:${r}`);
    return null;
  };
  // Files with enum objects register enum globals directly; fall back cleanly.
  for (let i = 0; i < fp.topStmts.length; i++) {
    const stmt = fp.topStmts[i]!;
    if (ts.isEnumDeclaration(stmt) && lowerer.enumObjectDecls.has(stmt)) {
      run();
      return bail("enumObj");
    }
  }

  const shapesBefore = lowerer.shapes.shapes.length;
  const unionsBefore = lowerer.unions.unions.length;
  const shapesRevBefore = lowerer.shapes.revision;
  const unionsRevBefore = lowerer.unions.revision;
  const classesBefore = lowerer.classes.size;
  const fnSigsBefore = lowerer.fnSigsBySymbol.size;
  const genericFnsBefore = lowerer.genericFnsBySymbol.size;
  const trapBindingsBefore = lowerer.trapBindings.size;
  const globalsBefore = lowerer.globalsList.length;
  const globalsBySymBefore = lowerer.globalsBySymbol.size;
  const globalsByDeclBefore = lowerer.globalsByDeclNode.size;
  const diagsBefore = lowerer.diags.length;
  const deferredDiagsBefore = lowerer.deferredDiags.size;
  const deferredCollectorsBefore = lowerer.deferredCollectors.size;
  const fencesBefore = lowerer.runtimeFences.length;
  const slotsBefore = lowerer.dynamicSlots.length;
  const degradedBefore = lowerer.degradedTypes.size;
  const failedBefore = lowerer.failedTypes.size;
  const expandoBefore = lowerer.expandoMembers.size;
  const overloadedBefore = lowerer.staticCallables.size;
  const cjsPartialBefore = lowerer.cjsPartialRequireObjects.size;
  const proxyBefore = lowerer.proxyTaintedSymbols.size;
  const varInitsBefore = lowerer.varGlobalEntryInits.get(fp.sf)?.length ?? 0;
  const uninitLexBefore = lowerer.uninitializedLexicalGlobals.size;
  const rfBindingsBefore = lowerer.receiverFreeGlobalBindings.size;
  const rfRecordFieldsBefore = lowerer.receiverFreeGlobalRecordFields.size;

  run();

  if (lowerer.shapes.revision !== shapesRevBefore) return bail("shapesRev");
  if (lowerer.unions.revision !== unionsRevBefore) return bail("unionsRev");
  if (lowerer.classes.size !== classesBefore) return bail("classes");
  if (lowerer.fnSigsBySymbol.size !== fnSigsBefore) return bail("fnSigs");
  if (lowerer.genericFnsBySymbol.size !== genericFnsBefore) return bail("genericFns");
  if (lowerer.trapBindings.size !== trapBindingsBefore) return bail("trapBindings");
  if (lowerer.diags.length !== diagsBefore) return bail("diags");
  if (lowerer.deferredDiags.size !== deferredDiagsBefore) return bail("deferredDiags");
  if (lowerer.deferredCollectors.size !== deferredCollectorsBefore) return bail("deferredCollectors");
  if (lowerer.runtimeFences.length !== fencesBefore) return bail("fences");
  if (lowerer.dynamicSlots.length !== slotsBefore) return bail("slots");
  if (lowerer.degradedTypes.size !== degradedBefore) return bail("degraded");
  if (lowerer.failedTypes.size !== failedBefore) return bail("failed");
  if (lowerer.expandoMembers.size !== expandoBefore) return bail("expando");
  if (lowerer.staticCallables.size !== overloadedBefore) return bail("staticCallables");
  if (lowerer.cjsPartialRequireObjects.size !== cjsPartialBefore) return bail("cjsPartial");
  if (lowerer.proxyTaintedSymbols.size !== proxyBefore) return bail("proxy");

  const addedGlobals = lowerer.globalsList.slice(globalsBefore);
  if (lowerer.globalsBySymbol.size - globalsBySymBefore !== addedGlobals.length)
    return bail("symCount");

  // Verify every new `globalsByDeclNode` entry belongs to one of `addedGlobals`
  // via `sym.declarations` (or default export statement).
  const addedGlobalSet = new Set<IrGlobal>(addedGlobals);
  let declNodeIdx = 0;
  for (const [, g] of lowerer.globalsByDeclNode) {
    if (declNodeIdx++ >= globalsByDeclBefore && !addedGlobalSet.has(g))
      return bail("declNodeExtra");
  }

  // Map newly added globals -> their symbol by iterating only the tail of globalsBySymbol
  const symByGlobal = new Map<IrGlobal, ts.Symbol>();
  let symIdx = 0;
  for (const [sym, g] of lowerer.globalsBySymbol) {
    if (symIdx++ >= globalsBySymBefore) symByGlobal.set(g, sym);
  }

  // Index direct top-level `const|let|var <ident>` declarations in `fp.topStmts`
  const directDeclPos = new Map<ts.Node, { stmtIdx: number; declIdx: number }>();
  let defaultExportStmtIdx = -1;
  for (let si = 0; si < fp.topStmts.length; si++) {
    const stmt = fp.topStmts[si]!;
    if (ts.isVariableStatement(stmt)) {
      const decls = stmt.declarationList.declarations.nodes;
      for (let di = 0; di < decls.length; di++) {
        const d = decls[di]!;
        if (ts.isIdentifier(d.name)) directDeclPos.set(d, { stmtIdx: si, declIdx: di });
      }
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      defaultExportStmtIdx = si;
    }
  }

  const varInitSet = new Set<IrGlobal>();
  const varInits = lowerer.varGlobalEntryInits.get(fp.sf);
  if (varInits !== undefined) {
    for (let i = varInitsBefore; i < varInits.length; i++) varInitSet.add(varInits[i]!);
  }

  const addedIds = new Set<string>();
  const entries: CachedGlobalEntry[] = [];
  let matchedVarInits = 0;
  let matchedUninitLex = 0;
  let matchedRfBindings = 0;
  let matchedRfRecordFields = 0;

  for (let i = 0; i < addedGlobals.length; i++) {
    const g = addedGlobals[i]!;
    addedIds.add(g.id);
    const sym = symByGlobal.get(g);
    if (sym === undefined) return bail("noSym");

    let locKind: "varIdent" | "varNameSpan" | "defaultExport" | null = null;
    let stmtIdx = -1;
    let declIdx = -1;
    let nameStart = 0;
    let nameEnd = 0;

    const vd = sym.valueDeclaration ?? sym.declarations[0];
    const direct = vd !== undefined ? directDeclPos.get(vd) : undefined;
    if (direct !== undefined) {
      locKind = "varIdent";
      stmtIdx = direct.stmtIdx;
      declIdx = direct.declIdx;
    } else if (
      g.name === "default" &&
      defaultExportStmtIdx >= 0 &&
      defaultExportSymbolOf(lowerer, fp.sf) === sym
    ) {
      locKind = "defaultExport";
      stmtIdx = defaultExportStmtIdx;
    } else if (
      vd !== undefined &&
      ts.getSourceFileOfNode(vd) === fp.sf &&
      (ts.isVariableDeclaration(vd) || ts.isBindingElement(vd)) &&
      ts.isIdentifier(vd.name)
    ) {
      const start = vd.name.getStart(fp.sf);
      const end = vd.name.getEnd();
      const found = ts.nodeAtSpan(fp.sf, start, end);
      if (
        found !== undefined &&
        ts.isIdentifier(found) &&
        lowerer.checker.getSymbolAtLocation(found) === sym
      ) {
        locKind = "varNameSpan";
        nameStart = start;
        nameEnd = end;
      }
    }
    if (locKind === null) return bail("locKind");

    const uninitializedLexical = lowerer.uninitializedLexicalGlobals.has(g.id);
    if (uninitializedLexical) {
      const entry = lowerer.uninitializedLexicalGlobals.get(g.id);
      if (entry === undefined || entry.module !== fp.sf || entry.symbol !== sym)
        return bail("uninitLex");
      matchedUninitLex++;
    }
    const varEntryInit = varInitSet.has(g);
    if (varEntryInit) matchedVarInits++;
    const receiverFreeBinding = lowerer.receiverFreeGlobalBindings.has(g.id);
    if (receiverFreeBinding) matchedRfBindings++;
    const rfFields = lowerer.receiverFreeGlobalRecordFields.get(g.id) ?? null;
    if (rfFields !== null) matchedRfRecordFields++;

    let symDeclMatches = 0;
    let symDeclTotal = 0;
    for (let di = 0; di < sym.declarations.length; di++) {
      const d = sym.declarations[di];
      if (d === undefined) continue;
      symDeclTotal++;
      if (lowerer.globalsByDeclNode.get(d) === g) symDeclMatches++;
    }
    if (symDeclMatches > 0 && symDeclMatches !== symDeclTotal) {
      return bail("declNodePartial");
    }
    const hasDeclNodes = symDeclMatches > 0;
    if (locKind === "defaultExport") {
      const defStmt = fp.topStmts[stmtIdx];
      if (defStmt !== undefined && lowerer.globalsByDeclNode.get(defStmt) === g) {
        return bail("declNodeDefault");
      }
    }

    entries.push({
      global: cloneGlobal(g),
      locKind,
      stmtIdx,
      declIdx,
      nameStart,
      nameEnd,
      uninitializedLexical,
      varEntryInit,
      receiverFreeBinding,
      receiverFreeRecordFields: rfFields,
      hasDeclNodes,
    });
  }

  let matchedDeclNodes = 0;
  const expectedDeclNodeSet = new Set<ts.Node>();
  for (let i = 0; i < addedGlobals.length; i++) {
    const g = addedGlobals[i]!;
    const sym = symByGlobal.get(g);
    if (sym === undefined) return bail("noSym");
    for (let di = 0; di < sym.declarations.length; di++) {
      const d = sym.declarations[di];
      if (d !== undefined && lowerer.globalsByDeclNode.get(d) === g) {
        expectedDeclNodeSet.add(d);
      }
    }
  }
  if (defaultExportStmtIdx >= 0) {
    const defStmt = fp.topStmts[defaultExportStmtIdx];
    if (defStmt !== undefined) {
      const dg = lowerer.globalsByDeclNode.get(defStmt);
      if (dg !== undefined && addedGlobalSet.has(dg)) expectedDeclNodeSet.add(defStmt);
    }
  }
  matchedDeclNodes = expectedDeclNodeSet.size;
  if (lowerer.globalsByDeclNode.size - globalsByDeclBefore !== matchedDeclNodes) {
    return bail("declNodeCount");
  }

  // Ensure no extraneous side-table entries were added outside `addedGlobals`
  if (
    varInitSet.size !== matchedVarInits ||
    lowerer.uninitializedLexicalGlobals.size - uninitLexBefore !== matchedUninitLex ||
    lowerer.receiverFreeGlobalBindings.size - rfBindingsBefore !== matchedRfBindings ||
    lowerer.receiverFreeGlobalRecordFields.size - rfRecordFieldsBefore !== matchedRfRecordFields
  ) {
    return bail("sideTable");
  }

  const unions: IrUnionDef[] = [];
  for (let i = unionsBefore; i < lowerer.unions.unions.length; i++) {
    unions.push(cloneUnion(lowerer.unions.unions[i]!));
  }
  const shapes: IrRecordShape[] = [];
  for (let i = shapesBefore; i < lowerer.shapes.shapes.length; i++) {
    shapes.push(cloneShape(lowerer.shapes.shapes[i]!));
  }
  return { unions, shapes, globals: entries };
}

/* ── batched symbol prefetch & replay ────────────────────────────────────── */

/** Collects every declaration symbol AST node needed to replay all unchanged
 * cacheable files, and fetches them in ONE `prefetchSymbolNodesExact` batch. */
export function prefetchReplayCollectSymbols(
  lowerer: Lowerer,
  parts: readonly FileParts[],
  replayByPath: ReadonlyMap<string, FrontFactsFileCollect>,
  dirtyFileSet: ReadonlySet<string>,
): void {
  const nodes: ts.Node[] = [];
  for (let pi = 0; pi < parts.length; pi++) {
    const fp = parts[pi]!;
    if (dirtyFileSet.has(fp.sf.fileName)) continue;
    const cached = replayByPath.get(fp.sf.fileName);
    if (cached === undefined) continue;

    if (cached.classes !== null) {
      const clsEntries = cached.classes.classes;
      for (let i = 0; i < clsEntries.length; i++) {
        const ce = clsEntries[i]!;
        const decl = fp.classDecls[ce.declIdx];
        if (decl === undefined) continue;
        if (decl.name !== undefined) nodes.push(decl.name);
        else nodes.push(fp.sf);
        if (ce.isGeneric && decl.typeParameters !== undefined) {
          const tps = decl.typeParameters.nodes;
          for (let ti = 0; ti < tps.length; ti++) nodes.push(tps[ti]!.name);
        }
        const declMembers = decl.members.nodes;
        const pushGenericMemberTps = (list: readonly CachedClassGenericMember[]): void => {
          for (let gi = 0; gi < list.length; gi++) {
            const gm = list[gi];
            if (gm === undefined) continue;
            const m = declMembers[gm.memberIdx];
            if (m === undefined) continue;
            let fnNode: ts.MethodDeclaration | ts.ArrowFunction | ts.FunctionExpression | null = null;
            if (!gm.isField && ts.isMethodDeclaration(m)) {
              fnNode = m;
            } else if (gm.isField && ts.isPropertyDeclaration(m) && m.initializer !== undefined) {
              let init: ts.Expression = m.initializer;
              while (ts.isParenthesizedExpression(init)) init = init.expression;
              if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) fnNode = init;
            }
            if (fnNode?.typeParameters !== undefined) {
              const tps = fnNode.typeParameters.nodes;
              for (let ti = 0; ti < tps.length; ti++) {
                const tp = tps[ti];
                if (tp !== undefined) nodes.push(tp.name);
              }
            }
          }
        };
        pushGenericMemberTps(ce.genericMethods);
        pushGenericMemberTps(ce.genericStatics);
      }
    }

    if (cached.fns !== null) {
      const fnEntries = cached.fns.entries;
      for (let i = 0; i < fnEntries.length; i++) {
        const entry = fnEntries[i]!;
        const decl = fp.fnDecls[entry.declIdx];
        if (decl === undefined) continue;
        if (decl.name !== undefined) nodes.push(decl.name);
        else nodes.push(fp.sf);
        if (entry.sig === null && decl.typeParameters !== undefined) {
          const tps = decl.typeParameters.nodes;
          for (let ti = 0; ti < tps.length; ti++) nodes.push(tps[ti]!.name);
        }
      }
    }

    if (cached.globals !== null) {
      const gEntries = cached.globals.globals;
      for (let i = 0; i < gEntries.length; i++) {
        const entry = gEntries[i]!;
        if (entry.locKind === "varIdent") {
          const stmt = fp.topStmts[entry.stmtIdx];
          if (stmt !== undefined && ts.isVariableStatement(stmt)) {
            const decl = stmt.declarationList.declarations.nodes[entry.declIdx];
            if (decl !== undefined && ts.isIdentifier(decl.name)) nodes.push(decl.name);
          }
        } else if (entry.locKind === "varNameSpan") {
          const node = ts.nodeAtSpan(fp.sf, entry.nameStart, entry.nameEnd);
          if (node !== undefined) nodes.push(node);
        } else {
          nodes.push(fp.sf);
        }
      }
    }
  }
  if (nodes.length > 0) lowerer.checker.prefetchSymbolNodesExact(nodes);
}

function replayUnionsAndShapes(
  lowerer: Lowerer,
  unions: readonly IrUnionDef[],
  shapes: readonly IrRecordShape[],
): boolean {
  for (let i = 0; i < unions.length; i++) {
    const u = unions[i]!;
    const id = lowerer.unions.intern(u.arms, u.discriminant);
    if (id !== u.id) return false;
  }
  for (let i = 0; i < shapes.length; i++) {
    if (!lowerer.shapes.replayExactShape(shapes[i]!)) return false;
  }
  return true;
}

/** Replays cached `classDecls` for an unchanged file. Returns `false` if any
 * invariant disagrees (caller falls back to real `collectClassShape`). */
export function replayFileClasses(
  lowerer: Lowerer,
  fp: FileParts,
  cached: CachedFileClasses,
): boolean {
  const entries = cached.classes;
  if (entries.length !== fp.classDecls.length) return false;
  const localClassNames = new Set<string>();
  const entryByName = new Map<string, CachedClassEntry>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e === undefined) return false;
    if (localClassNames.has(e.def.name)) return false;
    localClassNames.add(e.def.name);
    entryByName.set(e.def.name, e);
  }
  // Pre-validate every class entry before mutating lowerer tables.
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e === undefined) return false;
    const decl = fp.classDecls[e.declIdx];
    if (decl === undefined) return false;
    if (lowerer.classes.has(e.def.name)) return false;
    if (
      e.baseName !== null &&
      !lowerer.classes.has(e.baseName) &&
      !localClassNames.has(e.baseName)
    ) {
      return false;
    }
    if (e.isGeneric) {
      const tps = decl.typeParameters?.nodes;
      if (tps === undefined || tps.length === 0) return false;
      for (let ti = 0; ti < tps.length; ti++) {
        if (lowerer.checker.getSymbolAtLocation(tps[ti]!.name) === undefined) return false;
      }
    }
    if (e.paramProps.length > 0 && findCtorInDecl(decl) === null) return false;
    const declMembers = decl.members.nodes;
    for (let j = 0; j < e.fieldOrder.length; j++) {
      const mIdx = e.fieldOrder[j]!.memberIdx;
      if (mIdx >= 0) {
        const m = declMembers[mIdx];
        if (m === undefined || !ts.isPropertyDeclaration(m) || m.initializer === undefined)
          return false;
      }
    }
    for (let j = 0; j < e.staticFields.length; j++) {
      const m = declMembers[e.staticFields[j]!.memberIdx];
      if (m === undefined || !ts.isPropertyDeclaration(m) || m.initializer === undefined)
        return false;
    }
    for (let j = 0; j < e.staticMethods.length; j++) {
      const m = declMembers[e.staticMethods[j]!.memberIdx];
      if (
        m === undefined ||
        (!ts.isMethodDeclaration(m) &&
          !ts.isGetAccessorDeclaration(m) &&
          !ts.isSetAccessorDeclaration(m))
      )
        return false;
    }
    for (let j = 0; j < e.staticBlocks.length; j++) {
      const sbIdx = e.staticBlocks[j];
      if (sbIdx === undefined) return false;
      const m = declMembers[sbIdx];
      if (m === undefined || !ts.isClassStaticBlockDeclaration(m)) return false;
    }
    const validateGenericMembers = (list: readonly CachedClassGenericMember[]): boolean => {
      for (let j = 0; j < list.length; j++) {
        const gm = list[j];
        if (gm === undefined) return false;
        const m = declMembers[gm.memberIdx];
        if (m === undefined) return false;
        let fnNode: ts.MethodDeclaration | ts.ArrowFunction | ts.FunctionExpression | null = null;
        if (!gm.isField) {
          if (!ts.isMethodDeclaration(m)) return false;
          fnNode = m;
        } else {
          if (!ts.isPropertyDeclaration(m) || m.initializer === undefined) return false;
          let init: ts.Expression = m.initializer;
          while (ts.isParenthesizedExpression(init)) init = init.expression;
          if (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init)) return false;
          fnNode = init;
        }
        const tps = fnNode.typeParameters?.nodes;
        if (tps === undefined || tps.length === 0) return false;
        for (let ti = 0; ti < tps.length; ti++) {
          const tp = tps[ti];
          if (tp === undefined || lowerer.checker.getSymbolAtLocation(tp.name) === undefined)
            return false;
        }
      }
      return true;
    };
    if (!validateGenericMembers(e.genericMethods) || !validateGenericMembers(e.genericStatics)) {
      return false;
    }
  }
  // Order entries topologically so same-file base classes register before their
  // subclasses (matching collectClassShapeDeferring's base-first recursion).
  const ordered: CachedClassEntry[] = [];
  const visitState = new Map<string, number>();
  const visitEntry = (entry: CachedClassEntry): boolean => {
    const state = visitState.get(entry.def.name) ?? 0;
    if (state === 2) return true;
    if (state === 1) return false;
    visitState.set(entry.def.name, 1);
    if (entry.baseName !== null && localClassNames.has(entry.baseName)) {
      const baseEntry = entryByName.get(entry.baseName);
      if (baseEntry === undefined || !visitEntry(baseEntry)) return false;
    }
    visitState.set(entry.def.name, 2);
    ordered.push(entry);
    return true;
  };
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e === undefined || !visitEntry(e)) return false;
  }
  if (!replayUnionsAndShapes(lowerer, cached.unions, cached.shapes)) return false;

  for (let i = 0; i < ordered.length; i++) {
    const e = ordered[i];
    if (e === undefined) return false;
    const decl = fp.classDecls[e.declIdx];
    if (decl === undefined) return false;
    const declMembers = decl.members.nodes;
    const ctor = e.isGeneric ? null : findCtorInDecl(decl);
    const base = e.baseName !== null ? (lowerer.classes.get(e.baseName) ?? null) : null;

    const fields = new Map<string, IrType>();
    for (let j = 0; j < e.fields.length; j++) {
      const pair = e.fields[j]!;
      fields.set(pair[0], pair[1]);
    }

    const fieldOrder: ClassInfo["fieldOrder"] = [];
    for (let j = 0; j < e.fieldOrder.length; j++) {
      const fo = e.fieldOrder[j]!;
      const initializer =
        fo.memberIdx >= 0
          ? (declMembers[fo.memberIdx] as ts.PropertyDeclaration).initializer
          : undefined;
      fieldOrder.push({
        name: fo.name,
        type: fo.type,
        initializer,
        ...(fo.undefinedInitializer !== null
          ? { undefinedInitializer: { ...fo.undefinedInitializer } }
          : {}),
        ...(fo.redeclared ? { redeclared: true as const } : {}),
        ...(fo.deferredCreation ? { deferredCreation: true as const } : {}),
        ...(fo.errorCause ? { errorCause: true as const } : {}),
      });
    }

    const methods = new Map<string, ClassMethodSignature>();
    for (let j = 0; j < e.methods.length; j++) {
      const m = e.methods[j]!;
      methods.set(m.name, cloneClassMethodSig(m.sig));
    }

    const staticFields: ClassInfo["staticFields"] = [];
    for (let j = 0; j < e.staticFields.length; j++) {
      const sf = e.staticFields[j]!;
      const propDecl = declMembers[sf.memberIdx] as ts.PropertyDeclaration;
      staticFields.push({
        name: sf.name,
        type: sf.type,
        ...(sf.runtimeOptional ? { runtimeOptional: true as const } : {}),
        ...(sf.widened ? { widened: true as const } : {}),
        initializer: propDecl.initializer!,
        globalId: sf.globalId,
        readonly: sf.readonly,
        declaration: propDecl,
      });
    }

    let staticMethods: ClassInfo["staticMethods"];
    if (e.staticMethods.length > 0) {
      staticMethods = new Map();
      for (let j = 0; j < e.staticMethods.length; j++) {
        const sm = e.staticMethods[j]!;
        const member = declMembers[sm.memberIdx] as
          | ts.MethodDeclaration
          | ts.GetAccessorDeclaration
          | ts.SetAccessorDeclaration;
        staticMethods.set(sm.name, {
          params: cloneParamShapes(sm.params),
          ret: sm.ret,
          member,
        });
      }
    }

    let paramProps: ClassInfo["paramProps"];
    if (e.paramProps.length > 0 && ctor !== null) {
      paramProps = [];
      for (let j = 0; j < e.paramProps.length; j++) {
        const pp = e.paramProps[j]!;
        const param = ctor.parameters.nodes[pp.paramIdx];
        if (param === undefined) return false;
        paramProps.push({ name: pp.name, type: pp.type, param });
      }
    }

    let returnAdapters: ClassInfo["returnAdapters"];
    if (e.returnAdapters.length > 0) {
      returnAdapters = new Map();
      for (let j = 0; j < e.returnAdapters.length; j++) {
        const ra = e.returnAdapters[j]!;
        returnAdapters.set(ra.name, {
          params: cloneParamShapes(ra.params),
          ret: ra.ret,
          async: ra.async,
        });
      }
    }

    let staticBlocks: ts.ClassStaticBlockDeclaration[] | undefined;
    if (e.staticBlocks.length > 0) {
      staticBlocks = [];
      for (let j = 0; j < e.staticBlocks.length; j++) {
        const sbIdx = e.staticBlocks[j];
        if (sbIdx === undefined) continue;
        const sbNode = declMembers[sbIdx];
        if (sbNode !== undefined && ts.isClassStaticBlockDeclaration(sbNode)) {
          staticBlocks.push(sbNode);
        }
      }
    }

    const def = cloneClassDef(e.def);
    const info: ClassInfo = {
      def,
      fields,
      ...(e.erasedFields.length > 0 ? { erasedFields: new Set(e.erasedFields) } : {}),
      ...(e.deferredInitFields.length > 0
        ? { deferredInitFields: new Set(e.deferredInitFields) }
        : {}),
      ...(e.runtimeOptionalFields.length > 0
        ? { runtimeOptionalFields: new Set(e.runtimeOptionalFields) }
        : {}),
      ...(e.constructionEscapes ? { constructionEscapes: true as const } : {}),
      ...(e.extendsArrayElem !== null ? { extendsArray: { elem: e.extendsArrayElem } } : {}),
      fieldOrder,
      methods,
      ...(returnAdapters !== undefined ? { returnAdapters } : {}),
      decl,
      ctor,
      ...(paramProps !== undefined ? { paramProps } : {}),
      ctorParams: cloneParamShapes(e.ctorParams),
      base,
      subclasses: [],
      throwingSetters: e.throwingSetters.slice(),
      staticFields,
      ...(e.declaredStatics !== null ? { declaredStatics: new Set(e.declaredStatics) } : {}),
      ...(staticMethods !== undefined ? { staticMethods } : {}),
      ...(staticBlocks !== undefined ? { staticBlocks } : {}),
    };
    const buildGenericMembers = (
      list: readonly CachedClassGenericMember[],
      kind: "method" | "static",
    ): Map<string, GenericFnInfo> | undefined => {
      if (list.length === 0) return undefined;
      const out = new Map<string, GenericFnInfo>();
      for (let j = 0; j < list.length; j++) {
        const gm = list[j];
        if (gm === undefined) continue;
        const m = declMembers[gm.memberIdx];
        if (m === undefined) continue;
        let fnNode: ts.MethodDeclaration | ts.ArrowFunction | ts.FunctionExpression;
        if (!gm.isField) {
          fnNode = m as ts.MethodDeclaration;
        } else {
          const propInit = (m as ts.PropertyDeclaration).initializer;
          if (propInit === undefined) continue;
          let init: ts.Expression = propInit;
          while (ts.isParenthesizedExpression(init)) init = init.expression;
          fnNode = init as ts.ArrowFunction | ts.FunctionExpression;
        }
        const typeParams: ts.Symbol[] = [];
        const tpNodes = fnNode.typeParameters?.nodes;
        if (tpNodes !== undefined) {
          for (let ti = 0; ti < tpNodes.length; ti++) {
            const tp = tpNodes[ti];
            if (tp === undefined) continue;
            const tpSym = lowerer.checker.getSymbolAtLocation(tp.name);
            if (tpSym !== undefined) typeParams.push(tpSym);
          }
        }
        out.set(gm.name, {
          decl: fnNode,
          baseName: gm.name,
          qualifiedName: gm.qualifiedName,
          typeParams,
          instances: new Map(),
          member: { cls: info, kind },
        });
      }
      return out;
    };
    const genericMethods = buildGenericMembers(e.genericMethods, "method");
    if (genericMethods !== undefined) info.genericMethods = genericMethods;
    const genericStatics = buildGenericMembers(e.genericStatics, "static");
    if (genericStatics !== undefined) info.genericStatics = genericStatics;
    if (e.isGeneric && decl.typeParameters !== undefined) {
      const typeParams: ts.Symbol[] = [];
      for (const tp of decl.typeParameters.nodes) {
        const tpSym = lowerer.checker.getSymbolAtLocation(tp.name);
        if (tpSym !== undefined) typeParams.push(tpSym);
      }
      info.generic = {
        decl,
        baseName: decl.name?.text ?? "%anon",
        typeParams,
        family: info,
        instances: new Map(),
      };
      lowerer.genericClassByDecl.set(decl, info.generic);
    }

    if (base !== null) {
      base.subclasses.push(info);
      lowerer.subclassLinks++;
    }
    lowerer.classes.set(def.name, info);
    const classSymbol = decl.name
      ? lowerer.checker.getSymbolAtLocation(decl.name)
      : declSymbolOf(lowerer, decl);
    if (classSymbol !== undefined) lowerer.classBySymbol.set(classSymbol, info);
    for (let j = 0; j < staticFields.length; j++) {
      const sf = staticFields[j]!;
      lowerer.globalsList.push({
        id: sf.globalId,
        name: `${def.jsName ?? def.name}.${sf.name}`,
        type: sf.type,
        mutable: !sf.readonly,
      });
    }
  }
  return true;
}

/** Replays cached `fnDecls` for an unchanged file. */
export function replayFileFns(
  lowerer: Lowerer,
  fp: FileParts,
  cached: CachedFileFns,
): boolean {
  const entries = cached.entries;
  const resolved: { readonly decl: ts.FunctionDeclaration; readonly sym: ts.Symbol; readonly sig: FnSig | null }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const decl = fp.fnDecls[e.declIdx];
    if (decl === undefined || decl.body === undefined) return false;
    const sym = declSymbolOf(lowerer, decl);
    if (sym === undefined) return false;
    if (e.sig === null && decl.typeParameters?.nodes === undefined) return false;
    resolved.push({ decl, sym, sig: e.sig });
  }
  if (!replayUnionsAndShapes(lowerer, cached.unions, cached.shapes)) return false;

  for (let i = 0; i < resolved.length; i++) {
    const item = resolved[i]!;
    if (item.sig !== null) {
      lowerer.fnSigsBySymbol.set(item.sym, cloneFnSig(item.sig));
    } else {
      lowerer.collectGenericSignature(item.decl);
    }
  }
  return true;
}

/** Replays cached `topStmts` globals for an unchanged file. */
export function replayFileGlobals(
  lowerer: Lowerer,
  fp: FileParts,
  cached: CachedFileGlobals,
): boolean {
  const entries = cached.globals;
  const resolved: {
    readonly entry: CachedGlobalEntry;
    readonly sym: ts.Symbol;
    readonly nameNode: ts.Identifier | null;
  }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    let sym: ts.Symbol | undefined;
    let nameNode: ts.Identifier | null = null;
    if (entry.locKind === "varIdent") {
      const stmt = fp.topStmts[entry.stmtIdx];
      if (stmt === undefined || !ts.isVariableStatement(stmt)) return false;
      const decl = stmt.declarationList.declarations.nodes[entry.declIdx];
      if (decl === undefined || !ts.isIdentifier(decl.name)) return false;
      nameNode = decl.name;
      sym = lowerer.checker.getSymbolAtLocation(nameNode);
    } else if (entry.locKind === "varNameSpan") {
      const node = ts.nodeAtSpan(fp.sf, entry.nameStart, entry.nameEnd);
      if (node === undefined || !ts.isIdentifier(node)) return false;
      nameNode = node;
      sym = lowerer.checker.getSymbolAtLocation(nameNode);
    } else {
      sym = defaultExportSymbolOf(lowerer, fp.sf) ?? undefined;
    }
    if (sym === undefined) return false;
    if (entry.uninitializedLexical && nameNode === null) return false;
    resolved.push({ entry, sym, nameNode });
  }
  if (!replayUnionsAndShapes(lowerer, cached.unions, cached.shapes)) return false;

  for (let i = 0; i < resolved.length; i++) {
    const { entry, sym, nameNode } = resolved[i]!;
    const g = cloneGlobal(entry.global);
    if (g.source === undefined && nameNode !== null && entry.locKind !== "defaultExport") {
      g.source = bindingSource(nameNode);
    }
    lowerer.globalsBySymbol.set(sym, g);
    if (entry.hasDeclNodes) {
      for (let di = 0; di < sym.declarations.length; di++) {
        const d = sym.declarations[di];
        if (d !== undefined) lowerer.globalsByDeclNode.set(d, g);
      }
    }
    lowerer.globalsList.push(g);
    if (entry.uninitializedLexical && nameNode !== null) {
      lowerer.uninitializedLexicalGlobals.set(g.id, { name: nameNode, module: fp.sf, symbol: sym });
    }
    if (entry.varEntryInit) {
      const inits = lowerer.varGlobalEntryInits.get(fp.sf) ?? [];
      inits.push(g);
      lowerer.varGlobalEntryInits.set(fp.sf, inits);
    }
    if (entry.receiverFreeBinding) lowerer.receiverFreeGlobalBindings.add(g.id);
    if (entry.receiverFreeRecordFields !== null) {
      lowerer.receiverFreeGlobalRecordFields.set(g.id, entry.receiverFreeRecordFields);
    }
  }
  return true;
}

/* ── compact binary codec for FrontFactsFileCollect ──────────────────────── */

const PARAM_MODES: readonly ParamMode[] = ["required", "omittable", "rest", "dynRest", "arguments"];

function writeStrList(w: IrWriter, items: readonly string[]): void {
  w.length(items.length);
  for (let i = 0; i < items.length; i++) w.str(items[i]!);
}

function readStrList(r: IrReader): string[] {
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

function writeUnionsAndShapes(
  w: IrWriter,
  unions: readonly IrUnionDef[],
  shapes: readonly IrRecordShape[],
): void {
  w.length(unions.length);
  for (let i = 0; i < unions.length; i++) {
    const u = unions[i]!;
    w.str(u.id);
    w.length(u.arms.length);
    for (let j = 0; j < u.arms.length; j++) encodeIrType(w, u.arms[j]!);
    writeDiscriminant(w, u.discriminant);
  }
  w.length(shapes.length);
  for (let i = 0; i < shapes.length; i++) {
    const s = shapes[i]!;
    w.str(s.id);
    w.length(s.fields.length);
    for (let j = 0; j < s.fields.length; j++) {
      const f = s.fields[j]!;
      w.str(f.name);
      encodeIrType(w, f.type);
      w.bool(f.optional === true);
    }
    w.bool(s.tuple === true);
    if (s.indexValue === undefined) w.byte(0);
    else {
      w.byte(1);
      encodeIrType(w, s.indexValue);
    }
    if (s.declaredOrder === undefined) w.byte(0);
    else {
      w.byte(1);
      writeStrList(w, s.declaredOrder);
    }
    if (s.accessorOrder === undefined) w.byte(0);
    else {
      w.byte(1);
      writeStrList(w, s.accessorOrder);
    }
  }
}

function readUnionsAndShapes(r: IrReader): { unions: IrUnionDef[]; shapes: IrRecordShape[] } {
  const uCount = r.length();
  const unions: IrUnionDef[] = [];
  for (let i = 0; i < uCount; i++) {
    const id = r.str();
    const an = r.length();
    const arms: IrType[] = [];
    for (let j = 0; j < an; j++) arms.push(decodeIrType(r));
    const discriminant = readDiscriminant(r);
    unions.push({ id, arms, ...(discriminant !== undefined ? { discriminant } : {}) });
  }
  const sCount = r.length();
  const shapes: IrRecordShape[] = [];
  for (let i = 0; i < sCount; i++) {
    const id = r.str();
    const fn = r.length();
    const fields: IrRecordField[] = [];
    for (let j = 0; j < fn; j++) {
      const name = r.str();
      const type = decodeIrType(r);
      const optional = r.bool();
      fields.push(optional ? { name, type, optional: true as const } : { name, type });
    }
    const tuple = r.bool();
    const indexValue = r.byte() === 0 ? undefined : decodeIrType(r);
    const declaredOrder = r.byte() === 0 ? undefined : readStrList(r);
    const accessorOrder = r.byte() === 0 ? undefined : readStrList(r);
    shapes.push({
      id,
      fields,
      ...(tuple ? { tuple: true as const } : {}),
      ...(indexValue !== undefined ? { indexValue } : {}),
      ...(declaredOrder !== undefined ? { declaredOrder } : {}),
      ...(accessorOrder !== undefined ? { accessorOrder } : {}),
    });
  }
  return { unions, shapes };
}

function writeParamShapes(w: IrWriter, params: readonly ParamShape[]): void {
  w.length(params.length);
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    encodeIrType(w, p.type);
    const modeIdx = PARAM_MODES.indexOf(p.mode);
    w.byte(modeIdx < 0 ? 0 : modeIdx);
    const flags =
      (p.bodyType !== undefined ? 1 : 0) |
      (p.entryNarrow !== undefined ? 2 : 0) |
      (p.slotType !== undefined ? 4 : 0) |
      (p.restTuple === true ? 8 : 0);
    w.byte(flags);
    if (p.bodyType !== undefined) encodeIrType(w, p.bodyType);
    if (p.entryNarrow !== undefined) encodeIrType(w, p.entryNarrow);
    if (p.slotType !== undefined) encodeIrType(w, p.slotType);
  }
}

function readParamShapes(r: IrReader): ParamShape[] {
  const n = r.length();
  const out: ParamShape[] = [];
  for (let i = 0; i < n; i++) {
    const type = decodeIrType(r);
    const mode = PARAM_MODES[r.byte()] ?? "required";
    const flags = r.byte();
    const bodyType = (flags & 1) !== 0 ? decodeIrType(r) : undefined;
    const entryNarrow = (flags & 2) !== 0 ? decodeIrType(r) : undefined;
    const slotType = (flags & 4) !== 0 ? decodeIrType(r) : undefined;
    const restTuple = (flags & 8) !== 0;
    out.push({
      type,
      mode,
      ...(bodyType !== undefined ? { bodyType } : {}),
      ...(entryNarrow !== undefined ? { entryNarrow } : {}),
      ...(slotType !== undefined ? { slotType } : {}),
      ...(restTuple ? { restTuple: true as const } : {}),
    });
  }
  return out;
}

function writeSrcLoc(w: IrWriter, loc: SrcLoc): void {
  w.str(loc.file);
  w.length(loc.start);
  w.length(loc.end);
}

function readSrcLoc(r: IrReader): SrcLoc {
  return { file: r.str(), start: r.length(), end: r.length() };
}

function writeClassDef(w: IrWriter, def: IrClassDef): void {
  w.str(def.name);
  const flags =
    (def.jsName !== undefined ? 1 : 0) |
    (def.jsLength !== undefined ? 2 : 0) |
    (def.ownStaticFields === true ? 4 : 0) |
    (def.tracksOwnFields !== undefined ? 8 : 0) |
    (def.tracksOwnFields === true ? 16 : 0) |
    (def.errorNameAfter !== undefined ? 32 : 0) |
    (def.errorBagOrder !== undefined ? 64 : 0) |
    (def.errorBagOrder === true ? 128 : 0);
  w.byte(flags);
  if (def.jsName !== undefined) w.str(def.jsName);
  if (def.jsLength !== undefined) w.length(def.jsLength);
  if (def.errorNameAfter !== undefined) {
    if (def.errorNameAfter === null) w.byte(0);
    else {
      w.byte(1);
      w.str(def.errorNameAfter);
    }
  }
  const flags2 =
    (def.base !== undefined ? 1 : 0) |
    (def.methods !== undefined ? 2 : 0) |
    (def.prototypeNames !== undefined ? 4 : 0) |
    (def.abstract === true ? 8 : 0) |
    (def.abstractMethods !== undefined ? 16 : 0) |
    (def.arrayElem !== undefined ? 32 : 0) |
    (def.arrayFields !== undefined ? 64 : 0) |
    (def.arraySpecies !== undefined ? 128 : 0);
  w.byte(flags2);
  if (def.base !== undefined) w.str(def.base);
  w.length(def.fields.length);
  for (let i = 0; i < def.fields.length; i++) {
    const f = def.fields[i]!;
    w.str(f.name);
    encodeIrType(w, f.type);
  }
  if (def.methods !== undefined) writeStrList(w, def.methods);
  if (def.prototypeNames !== undefined) writeStrList(w, def.prototypeNames);
  if (def.abstractMethods !== undefined) writeStrList(w, def.abstractMethods);
  if (def.arrayElem !== undefined) encodeIrType(w, def.arrayElem);
  if (def.arrayFields !== undefined) w.str(def.arrayFields);
  if (def.arraySpecies !== undefined) w.str(def.arraySpecies);
  writeSrcLoc(w, def.loc);
}

function readClassDef(r: IrReader): IrClassDef {
  const name = r.str();
  const flags = r.byte();
  const jsName = (flags & 1) !== 0 ? r.str() : undefined;
  const jsLength = (flags & 2) !== 0 ? r.length() : undefined;
  const ownStaticFields = (flags & 4) !== 0;
  const tracksOwnFields = (flags & 8) !== 0 ? (flags & 16) !== 0 : undefined;
  let errorNameAfter: string | null | undefined;
  if ((flags & 32) !== 0) {
    errorNameAfter = r.byte() === 0 ? null : r.str();
  }
  const errorBagOrder = (flags & 64) !== 0 ? (flags & 128) !== 0 : undefined;
  const flags2 = r.byte();
  const base = (flags2 & 1) !== 0 ? r.str() : undefined;
  const fieldCount = r.length();
  const fields: { name: string; type: IrType }[] = [];
  for (let i = 0; i < fieldCount; i++) {
    fields.push({ name: r.str(), type: decodeIrType(r) });
  }
  const methods = (flags2 & 2) !== 0 ? readStrList(r) : undefined;
  const prototypeNames = (flags2 & 4) !== 0 ? readStrList(r) : undefined;
  const isAbstract = (flags2 & 8) !== 0;
  const abstractMethods = (flags2 & 16) !== 0 ? readStrList(r) : undefined;
  const arrayElem = (flags2 & 32) !== 0 ? decodeIrType(r) : undefined;
  const arrayFields = (flags2 & 64) !== 0 ? r.str() : undefined;
  const arraySpecies = (flags2 & 128) !== 0 ? r.str() : undefined;
  const loc = readSrcLoc(r);
  return {
    name,
    ...(jsName !== undefined ? { jsName } : {}),
    ...(base !== undefined ? { base } : {}),
    ...(ownStaticFields ? { ownStaticFields: true as const } : {}),
    ...(jsLength !== undefined ? { jsLength } : {}),
    fields,
    ...(methods !== undefined ? { methods } : {}),
    ...(prototypeNames !== undefined ? { prototypeNames } : {}),
    ...(isAbstract ? { abstract: true as const } : {}),
    ...(abstractMethods !== undefined ? { abstractMethods } : {}),
    loc,
    ...(tracksOwnFields !== undefined ? { tracksOwnFields } : {}),
    ...(errorNameAfter !== undefined ? { errorNameAfter } : {}),
    ...(errorBagOrder !== undefined ? { errorBagOrder } : {}),
    ...(arrayElem !== undefined ? { arrayElem } : {}),
    ...(arrayFields !== undefined ? { arrayFields } : {}),
    ...(arraySpecies !== undefined ? { arraySpecies } : {}),
  };
}

export function encodeFileCollect(w: IrWriter, collect: FrontFactsFileCollect | null): void {
  if (collect === null) {
    w.byte(0);
    return;
  }
  const mask =
    1 |
    (collect.classes !== null ? 2 : 0) |
    (collect.fns !== null ? 4 : 0) |
    (collect.globals !== null ? 8 : 0);
  w.byte(mask);

  if (collect.classes !== null) {
    writeUnionsAndShapes(w, collect.classes.unions, collect.classes.shapes);
    const list = collect.classes.classes;
    w.length(list.length);
    for (let i = 0; i < list.length; i++) {
      const c = list[i]!;
      w.length(c.declIdx);
      writeClassDef(w, c.def);
      if (c.baseName === null) w.byte(0);
      else {
        w.byte(1);
        w.str(c.baseName);
      }
      w.length(c.fields.length);
      for (let j = 0; j < c.fields.length; j++) {
        w.str(c.fields[j]![0]);
        encodeIrType(w, c.fields[j]![1]);
      }
      writeStrList(w, c.erasedFields);
      writeStrList(w, c.deferredInitFields);
      writeStrList(w, c.runtimeOptionalFields);
      w.byte(
        (c.constructionEscapes ? 1 : 0) |
          (c.isGeneric ? 2 : 0) |
          (c.extendsArrayElem !== null ? 4 : 0),
      );
      if (c.extendsArrayElem !== null) encodeIrType(w, c.extendsArrayElem);
      w.length(c.fieldOrder.length);
      for (let j = 0; j < c.fieldOrder.length; j++) {
        const fo = c.fieldOrder[j]!;
        w.str(fo.name);
        encodeIrType(w, fo.type);
        w.length(fo.memberIdx + 1);
        w.byte(
          (fo.redeclared ? 1 : 0) |
            (fo.deferredCreation ? 2 : 0) |
            (fo.errorCause ? 4 : 0) |
            (fo.undefinedInitializer !== null ? 8 : 0),
        );
        if (fo.undefinedInitializer !== null) writeSrcLoc(w, fo.undefinedInitializer);
      }
      w.length(c.methods.length);
      for (let j = 0; j < c.methods.length; j++) {
        const m = c.methods[j]!;
        w.str(m.name);
        writeParamShapes(w, m.sig.params);
        encodeIrType(w, m.sig.ret);
        const mf =
          (m.sig.abstract === true ? 1 : 0) |
          (m.sig.async === true ? 2 : 0) |
          (m.sig.gen !== undefined ? 4 : 0);
        w.byte(mf);
        if (m.sig.gen !== undefined) {
          encodeIrType(w, m.sig.gen.yieldT);
          encodeIrType(w, m.sig.gen.nextT);
          encodeIrType(w, m.sig.gen.resultType);
        }
      }
      writeParamShapes(w, c.ctorParams);
      w.length(c.paramProps.length);
      for (let j = 0; j < c.paramProps.length; j++) {
        const pp = c.paramProps[j]!;
        w.str(pp.name);
        encodeIrType(w, pp.type);
        w.length(pp.paramIdx);
      }
      writeStrList(w, c.throwingSetters);
      w.length(c.staticFields.length);
      for (let j = 0; j < c.staticFields.length; j++) {
        const sf = c.staticFields[j]!;
        w.str(sf.name);
        encodeIrType(w, sf.type);
        w.length(sf.memberIdx);
        w.str(sf.globalId);
        w.byte((sf.readonly ? 1 : 0) | (sf.runtimeOptional ? 2 : 0) | (sf.widened ? 4 : 0));
      }
      if (c.declaredStatics === null) w.byte(0);
      else {
        w.byte(1);
        writeStrList(w, c.declaredStatics);
      }
      w.length(c.staticMethods.length);
      for (let j = 0; j < c.staticMethods.length; j++) {
        const sm = c.staticMethods[j]!;
        w.str(sm.name);
        writeParamShapes(w, sm.params);
        encodeIrType(w, sm.ret);
        w.length(sm.memberIdx);
      }
      w.length(c.staticBlocks.length);
      for (let j = 0; j < c.staticBlocks.length; j++) {
        const sbIdx = c.staticBlocks[j];
        if (sbIdx !== undefined) w.length(sbIdx);
      }
      const writeGenericMembers = (list: readonly CachedClassGenericMember[]): void => {
        w.length(list.length);
        for (let j = 0; j < list.length; j++) {
          const gm = list[j];
          if (gm === undefined) continue;
          w.str(gm.name);
          w.str(gm.qualifiedName);
          w.length(gm.memberIdx);
          w.bool(gm.isField);
        }
      };
      writeGenericMembers(c.genericMethods);
      writeGenericMembers(c.genericStatics);
      w.length(c.returnAdapters.length);
      for (let j = 0; j < c.returnAdapters.length; j++) {
        const ra = c.returnAdapters[j]!;
        w.str(ra.name);
        writeParamShapes(w, ra.params);
        encodeIrType(w, ra.ret);
        w.bool(ra.async);
      }
    }
  }

  if (collect.fns !== null) {
    writeUnionsAndShapes(w, collect.fns.unions, collect.fns.shapes);
    const list = collect.fns.entries;
    w.length(list.length);
    for (let i = 0; i < list.length; i++) {
      const e = list[i]!;
      w.length(e.declIdx);
      if (e.sig === null) {
        w.byte(0);
      } else {
        const sf =
          1 |
          (e.sig.isAsync !== undefined ? 2 : 0) |
          (e.sig.isAsync === true ? 4 : 0) |
          (e.sig.generator !== undefined ? 8 : 0);
        w.byte(sf);
        w.str(e.sig.name);
        writeParamShapes(w, e.sig.params);
        encodeIrType(w, e.sig.returnType);
        if (e.sig.generator !== undefined) {
          encodeIrType(w, e.sig.generator.yieldT);
          encodeIrType(w, e.sig.generator.nextT);
          encodeIrType(w, e.sig.generator.resultType);
        }
      }
    }
  }

  if (collect.globals !== null) {
    writeUnionsAndShapes(w, collect.globals.unions, collect.globals.shapes);
    const list = collect.globals.globals;
    w.length(list.length);
    for (let i = 0; i < list.length; i++) {
      const e = list[i]!;
      w.str(e.global.id);
      w.str(e.global.name);
      encodeIrType(w, e.global.type);
      const gf =
        (e.global.mutable ? 1 : 0) |
        (e.global.tdz === true ? 2 : 0) |
        (e.global.source !== undefined ? 4 : 0) |
        (e.uninitializedLexical ? 8 : 0) |
        (e.varEntryInit ? 16 : 0) |
        (e.receiverFreeBinding ? 32 : 0) |
        (e.receiverFreeRecordFields !== null ? 64 : 0) |
        (e.hasDeclNodes ? 128 : 0);
      w.byte(gf);
      if (e.global.source !== undefined) {
        writeSrcLoc(w, e.global.source.loc);
        writeSrcLoc(w, e.global.source.scope);
      }
      if (e.receiverFreeRecordFields !== null) w.str(e.receiverFreeRecordFields);
      const locTag = e.locKind === "varIdent" ? 0 : e.locKind === "varNameSpan" ? 1 : 2;
      w.byte(locTag);
      if (locTag === 0) {
        w.length(e.stmtIdx);
        w.length(e.declIdx);
      } else if (locTag === 1) {
        w.length(e.nameStart);
        w.length(e.nameEnd);
      } else {
        w.length(e.stmtIdx);
      }
    }
  }
}

export function decodeFileCollect(r: IrReader): FrontFactsFileCollect | null {
  const mask = r.byte();
  if ((mask & 1) === 0) return null;

  let classes: CachedFileClasses | null = null;
  if ((mask & 2) !== 0) {
    const { unions, shapes } = readUnionsAndShapes(r);
    const count = r.length();
    const list: CachedClassEntry[] = [];
    for (let i = 0; i < count; i++) {
      const declIdx = r.length();
      const def = readClassDef(r);
      const baseName = r.byte() === 0 ? null : r.str();
      const fCount = r.length();
      const fields: [string, IrType][] = [];
      for (let j = 0; j < fCount; j++) fields.push([r.str(), decodeIrType(r)]);
      const erasedFields = readStrList(r);
      const deferredInitFields = readStrList(r);
      const runtimeOptionalFields = readStrList(r);
      const cf = r.byte();
      const constructionEscapes = (cf & 1) !== 0;
      const isGeneric = (cf & 2) !== 0;
      const extendsArrayElem = (cf & 4) !== 0 ? decodeIrType(r) : null;
      const foCount = r.length();
      const fieldOrder: CachedClassFieldOrder[] = [];
      for (let j = 0; j < foCount; j++) {
        const name = r.str();
        const type = decodeIrType(r);
        const memberIdx = r.length() - 1;
        const fof = r.byte();
        const undefinedInitializer = (fof & 8) !== 0 ? readSrcLoc(r) : null;
        fieldOrder.push({
          name,
          type,
          memberIdx,
          undefinedInitializer,
          redeclared: (fof & 1) !== 0,
          deferredCreation: (fof & 2) !== 0,
          errorCause: (fof & 4) !== 0,
        });
      }
      const mCount = r.length();
      const methods: CachedClassMethod[] = [];
      for (let j = 0; j < mCount; j++) {
        const name = r.str();
        const params = readParamShapes(r);
        const ret = decodeIrType(r);
        const mf = r.byte();
        let gen: ClassMethodSignature["gen"];
        if ((mf & 4) !== 0) {
          const yieldT = decodeIrType(r);
          const nextT = decodeIrType(r);
          const resultType = decodeIrType(r);
          if (resultType.kind !== "record") return null;
          gen = { yieldT, nextT, resultType };
        }
        methods.push({
          name,
          sig: {
            params,
            ret,
            ...((mf & 1) !== 0 ? { abstract: true as const } : {}),
            ...((mf & 2) !== 0 ? { async: true as const } : {}),
            ...(gen !== undefined ? { gen } : {}),
          },
        });
      }
      const ctorParams = readParamShapes(r);
      const ppCount = r.length();
      const paramProps: CachedClassParamProp[] = [];
      for (let j = 0; j < ppCount; j++) {
        paramProps.push({ name: r.str(), type: decodeIrType(r), paramIdx: r.length() });
      }
      const throwingSetters = readStrList(r);
      const sfCount = r.length();
      const staticFields: CachedClassStaticField[] = [];
      for (let j = 0; j < sfCount; j++) {
        const name = r.str();
        const type = decodeIrType(r);
        const memberIdx = r.length();
        const globalId = r.str();
        const sff = r.byte();
        staticFields.push({
          name,
          type,
          memberIdx,
          globalId,
          readonly: (sff & 1) !== 0,
          runtimeOptional: (sff & 2) !== 0,
          widened: (sff & 4) !== 0,
        });
      }
      const declaredStatics = r.byte() === 0 ? null : readStrList(r);
      const smCount = r.length();
      const staticMethods: CachedClassStaticMethod[] = [];
      for (let j = 0; j < smCount; j++) {
        staticMethods.push({
          name: r.str(),
          params: readParamShapes(r),
          ret: decodeIrType(r),
          memberIdx: r.length(),
        });
      }
      const sbCount = r.length();
      const staticBlocks: number[] = [];
      for (let j = 0; j < sbCount; j++) staticBlocks.push(r.length());
      const readGenericMembers = (): CachedClassGenericMember[] => {
        const n = r.length();
        const out: CachedClassGenericMember[] = [];
        for (let j = 0; j < n; j++) {
          out.push({
            name: r.str(),
            qualifiedName: r.str(),
            memberIdx: r.length(),
            isField: r.bool(),
          });
        }
        return out;
      };
      const genericMethods = readGenericMembers();
      const genericStatics = readGenericMembers();
      const raCount = r.length();
      const returnAdapters: CachedClassReturnAdapter[] = [];
      for (let j = 0; j < raCount; j++) {
        returnAdapters.push({
          name: r.str(),
          params: readParamShapes(r),
          ret: decodeIrType(r),
          async: r.bool(),
        });
      }
      list.push({
        declIdx,
        def,
        baseName,
        isGeneric,
        extendsArrayElem,
        fields,
        erasedFields,
        deferredInitFields,
        runtimeOptionalFields,
        constructionEscapes,
        fieldOrder,
        methods,
        ctorParams,
        paramProps,
        throwingSetters,
        staticFields,
        declaredStatics,
        staticMethods,
        staticBlocks,
        genericMethods,
        genericStatics,
        returnAdapters,
      });
    }
    classes = { unions, shapes, classes: list };
  }

  let fns: CachedFileFns | null = null;
  if ((mask & 4) !== 0) {
    const { unions, shapes } = readUnionsAndShapes(r);
    const count = r.length();
    const entries: CachedFnEntry[] = [];
    for (let i = 0; i < count; i++) {
      const declIdx = r.length();
      const sf = r.byte();
      if ((sf & 1) === 0) {
        entries.push({ declIdx, sig: null });
      } else {
        const name = r.str();
        const params = readParamShapes(r);
        const returnType = decodeIrType(r);
        const isAsync = (sf & 2) !== 0 ? (sf & 4) !== 0 : undefined;
        let generator: FnSig["generator"];
        if ((sf & 8) !== 0) {
          const yieldT = decodeIrType(r);
          const nextT = decodeIrType(r);
          const resultType = decodeIrType(r);
          if (resultType.kind !== "record") return null;
          generator = { yieldT, nextT, resultType };
        }
        entries.push({
          declIdx,
          sig: {
            name,
            params,
            returnType,
            ...(isAsync !== undefined ? { isAsync } : {}),
            ...(generator !== undefined ? { generator } : {}),
          },
        });
      }
    }
    fns = { unions, shapes, entries };
  }

  let globals: CachedFileGlobals | null = null;
  if ((mask & 8) !== 0) {
    const { unions, shapes } = readUnionsAndShapes(r);
    const count = r.length();
    const list: CachedGlobalEntry[] = [];
    for (let i = 0; i < count; i++) {
      const id = r.str();
      const name = r.str();
      const type = decodeIrType(r);
      const gf = r.byte();
      const source: IrBindingSource | undefined =
        (gf & 4) !== 0 ? { loc: readSrcLoc(r), scope: readSrcLoc(r) } : undefined;
      const receiverFreeRecordFields = (gf & 64) !== 0 ? r.str() : null;
      const locTag = r.byte();
      const locKind: "varIdent" | "varNameSpan" | "defaultExport" =
        locTag === 0 ? "varIdent" : locTag === 1 ? "varNameSpan" : "defaultExport";
      let stmtIdx = -1;
      let declIdx = -1;
      let nameStart = 0;
      let nameEnd = 0;
      if (locTag === 0) {
        stmtIdx = r.length();
        declIdx = r.length();
      } else if (locTag === 1) {
        nameStart = r.length();
        nameEnd = r.length();
      } else {
        stmtIdx = r.length();
      }
      const global: IrGlobal = {
        id,
        name,
        type,
        mutable: (gf & 1) !== 0,
        ...(source !== undefined ? { source } : {}),
        ...((gf & 2) !== 0 ? { tdz: true as const } : {}),
      };
      list.push({
        global,
        locKind,
        stmtIdx,
        declIdx,
        nameStart,
        nameEnd,
        uninitializedLexical: (gf & 8) !== 0,
        varEntryInit: (gf & 16) !== 0,
        receiverFreeBinding: (gf & 32) !== 0,
        receiverFreeRecordFields,
        hasDeclNodes: (gf & 128) !== 0,
      });
    }
    globals = { unions, shapes, globals: list };
  }

  return { classes, fns, globals };
}

/** Encodes a `FrontFactsFileCollect` into a standalone byte slice so
 * `front-facts-v5` can copy unchanged files' collect payloads verbatim on
 * write without re-encoding all 749 files on a 1-file edit. */
export function encodeFileCollectBytes(collect: FrontFactsFileCollect): Uint8Array {
  const w = new IrWriter();
  encodeFileCollect(w, collect);
  return w.finish();
}

/** Decodes a raw byte slice produced by `encodeFileCollectBytes`. */
export function decodeFileCollectBytes(bytes: Uint8Array): FrontFactsFileCollect | null {
  try {
    const buf = Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return decodeFileCollect(new IrReader(buf));
  } catch {
    return null;
  }
}
