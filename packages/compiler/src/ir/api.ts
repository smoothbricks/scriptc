/* Public IR facade. Compiler passes import their implementation owner directly.
 *
 * A pass outside the compiler imports this module (`@scriptc/compiler/ir`):
 * the IR's types, the lowered IR it decodes and encodes, the validator, and
 * the traversals and rewrites it is written with. */
export * from "./ir.js";
export { IR_VERSION, MIN_SUPPORTED_IR_VERSION } from "./serialize.js";
export { IR_CODEC_LAYOUT } from "./codec.generated.js";
export { validateModule, type IrValidationError } from "./validate.js";
export {
  everyExpr,
  everyExprChild,
  everyModuleNode,
  everyStmt,
  everyStmtChild,
  everyStmtList,
  everyTypeChild,
  mapExprChildren,
  mapStmtChildren,
  transformExpr,
  transformStmt,
  transformStmtList,
  type IrModuleVisitor,
  type IrTransform,
  type IrVisitor,
} from "./traverse.js";
export { rewriteFunctions, transformModule } from "./rewrite.js";
export {
  contractsDigest,
  decodeLoweredIr,
  encodeLoweredIr,
  isLoweredIr,
  validateLoweredIr,
  type DecodeLoweredIrResult,
  type LoweredIr,
  type LoweredIrDiagnostic,
  type LoweringIdentity,
} from "../phases/lowered-ir.js";
export { MAY_THROW_LIB_FNS } from "./builtin-effects.js";
export {
  type RuntimeFeatures,
  moduleRuntimeFeatures,
  moduleUsesRegex,
  moduleUsesCopying,
  moduleUsesLegacyTextDecoder,
  moduleUsesFileHandle,
  moduleUsesFetch,
  moduleUsesProcessEvents,
  moduleUsesEmitter,
  moduleUsesStream,
  NPM_COMPRESS_MIN,
  moduleUsesZlib,
  moduleUsesDc,
  moduleUsesAssert,
  moduleUsesDynInvoke,
  moduleUsesDynAsync,
  moduleUsesDynTier,
  moduleUsesInspect,
  moduleUsesChildProcess,
  moduleUsesNet,
  moduleUsesSymbol,
  moduleUsesBigInt,
  moduleUsesSearchParams,
  moduleUsesQs,
  moduleUsesParseArgs,
  moduleUsesFsWatch,
  moduleUsesFsWatchFile,
  moduleUsesNodeTest,
  moduleUsesDgram,
  moduleUsesHttpServer,
  moduleUsesHttp2,
  moduleUsesTls,
  moduleUsesTlsCa,
} from "./runtime-features.js";
export {
  LIB_NONDETERMINISTIC_PREFIXES,
  moduleLibAsyncSurface,
  moduleLibNondeterministicSurface,
} from "../library/ir-policy.js";
