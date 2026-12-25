/* Compile-time stdlib override hooks for scriptc's lowering and LLVM pipeline.
 *
 * Three composable compile-time layers — zero runtime vtable, zero indirect
 * call, full LLVM inlining & ThinLTO, and dead-stripping of unused C stdlib:
 *
 * - Layer 1 (`libSymbols` / `env.symbols` + `@scriptc/experimental` raw escape
 *   hatches): direct LLVM `libCall` symbol remapping for any stdlib function.
 * - Layer 2 (`modules`): compile-time module specifier redirects (e.g.
 *   `"node:path"` -> pure-STS workspace module).
 * - Layer 3 (`env.modulePath`, `hooks`): typed frontend lowering hooks
 *   (`onEnvAccess`, `onBuiltinCall`, `onNewExpr`, `onMethodCall`) and a
 *   post-lowering SSA IR pass hook (`onLoweredProgram`). */
import { resolve } from "node:path";
import type * as ts from "./frontend/ts7/adapter.js";
import type {
  IrExpr,
  IrFunction,
  IrLibFn,
  IrModule,
  IrRecordShape,
  IrType,
  IrUnionDef,
  SrcLoc,
} from "./ir/ir.js";
import { transformStmtList } from "./ir/traverse.js";

/** Compile-time override for `process.env` (`envGet`, `envSet`, `envUnset`,
 * `envPairs`). Supply a pure-STS/TS `modulePath` (lowered directly into the
 * program's IR) and/or direct LLVM symbol overrides (`symbols`) when linking
 * precompiled ThinLTO objects or archives. */
export interface StdlibEnvOverride {
  /** Absolute path to a TS/STS module exporting `envGet`, `envSet`,
   * `envUnset`, and/or `envPairs` (omitted ops keep the built-in lowering).
   * Inside this module, use `rawEnvGet`, `rawEnvSet`, `rawEnvUnset`, and
   * `rawEnvPairs` from `@scriptc/experimental` to access the underlying OS
   * environment without recursion. */
  readonly modulePath?: string;
  /** Optional custom export names (defaults: `envGet`, `envSet`, `envUnset`,
   * `envPairs`). */
  readonly exports?: {
    readonly get?: string;
    readonly set?: string;
    readonly unset?: string;
    readonly pairs?: string;
  };
  /** Direct LLVM symbol overrides for `process.env*` libCalls. */
  readonly symbols?: {
    readonly get?: string;
    readonly getDyn?: string;
    readonly set?: string;
    readonly setDyn?: string;
    readonly setKeyDyn?: string;
    readonly unset?: string;
    readonly unsetDyn?: string;
    readonly pairs?: string;
  };
}

/** Extensible compile-time hook for overriding builtin call lowerings
 * (e.g. `JSON.stringify`, `JSON.parse`, `node:path`) directly in the compiler
 * pipeline instead of rewriting TypeScript source text. */
export interface StdlibBuiltinOverride {
  /** Absolute path to a TS/STS module providing the replacement exports. */
  readonly modulePath?: string;
  /** Optional map from builtin member name (e.g. `"stringify"`, `"parse"`)
   * to the exported function name in `modulePath`. */
  readonly exports?: Readonly<Record<string, string>>;
}

/** Descriptor passed to `StdlibLoweringHooks.onEnvAccess`. */
export interface StdlibEnvAccessOp {
  readonly kind: "get" | "set" | "unset" | "pairs";
  readonly node: ts.Expression | ts.Statement;
  readonly keyNode?: ts.Expression | ts.MemberName;
  readonly keyLiteral?: string;
  readonly valueNode?: ts.Expression;
  readonly loc: SrcLoc;
}

/** Builtin call domain classification passed to `StdlibLoweringHooks.onBuiltinCall`. */
export type StdlibBuiltinCallDomain =
  | "json"
  | "string"
  | "typedArray"
  | "array"
  | "regexp"
  | "url"
  | "path"
  | "crypto"
  | "map"
  | "set"
  | "other";

/** Resolved call metadata passed to `StdlibLoweringHooks.onBuiltinCall`. */
export interface StdlibBuiltinCallInfo {
  readonly domain: StdlibBuiltinCallDomain;
  readonly calleeName: string;
  readonly receiverNode?: ts.Expression;
  readonly receiverType: IrType | null;
  readonly methodName?: string;
  readonly argTypes: readonly (IrType | null)[];
  readonly loc: SrcLoc;
}

/** Typed lowering helper record handed to Layer 3 hooks (plain record of
 * callbacks so `Lowerer` itself is never exposed as a dynamic value). */
export interface StdlibLoweringContext {
  readonly lowerExpr: (expr: ts.Expression) => IrExpr;
  readonly lowerExprExpecting: (expr: ts.Expression, expected: IrType) => IrExpr;
  readonly mapTypeOf: (node: ts.Node) => IrType | null;
  readonly envValueType: () => IrType;
  readonly resolveExportUnit: (modulePath: string, exportName: string) => string | null;
  readonly demandUnit: (unitName: string) => void;
}

/** Typed IR pass context handed to `StdlibLoweringHooks.onLoweredProgram`. */
export interface StdlibIrPassContext {
  readonly module: IrModule;
  readonly shapes: ReadonlyMap<string, IrRecordShape>;
  readonly unions: ReadonlyMap<string, IrUnionDef>;
}

/** Layer 3: in-process compile-time lowering and post-lowering SSA IR hooks.
 * Strictly optional; omitted hooks incur only a single null check. */
export interface StdlibLoweringHooks {
  /** Fires on `process.env` reads (`get`), writes (`set`), deletes (`unset`),
   * and bare snapshots (`pairs`). Return an `IrExpr` to override or `null` to
   * continue with built-in lowering. */
  readonly onEnvAccess?: (ctx: StdlibLoweringContext, op: StdlibEnvAccessOp) => IrExpr | null;
  /** Fires BEFORE builtin call lowering on calls (`JSON.parse`/`stringify`,
   * `String.*`, `TypedArray.*`, `Array.*`, `RegExp.*`, `URL.*`, `path.*`,
   * `crypto.*`, or any call). */
  readonly onBuiltinCall?: (
    ctx: StdlibLoweringContext,
    expr: ts.CallExpression,
    info: StdlibBuiltinCallInfo,
  ) => IrExpr | null;
  /** Fires BEFORE `new Expr(...)` lowering (`Map`, `Set`, `URL`, `RegExp`,
   * `SoaSlab`, etc.) with resolved `IrType`s of type arguments. */
  readonly onNewExpr?: (
    ctx: StdlibLoweringContext,
    expr: ts.NewExpression,
    typeArgs: readonly (IrType | null)[],
  ) => IrExpr | null;
  /** Fires BEFORE method call lowering on typed receivers (`Map.get/set/...`,
   * `Set.add/has/...`, `String.*`, `TypedArray.slice`, `SoaSlab.*`, etc.). */
  readonly onMethodCall?: (
    ctx: StdlibLoweringContext,
    expr: ts.CallExpression,
    receiverType: IrType | null,
    methodName: string,
  ) => IrExpr | null;
  /** Fires ONCE right after lowering (before IR validation & LLVM emission)
   * on the full typed SSA `IrModule`. */
  readonly onLoweredProgram?: (module: IrModule, ctx: StdlibIrPassContext) => void;
}

/** Compile-time stdlib overrides for `scriptc`'s lowering & LLVM pipeline. */
export interface StdlibOverrides {
  /** Override `process.env` reads, writes, deletes, and snapshots. */
  readonly env?: StdlibEnvOverride;
  /** Extensible domain slot for `JSON.stringify` / `JSON.parse` overrides. */
  readonly json?: StdlibBuiltinOverride;
  /** Extensible domain slot for `node:path` overrides. */
  readonly path?: StdlibBuiltinOverride;
  /** Layer 1: direct compile-time LLVM symbol overrides keyed by `IrLibFn`
   * (e.g. `"process.envGet"`, `"json.parse"`, `"json.stringifyValue"`,
   * `"path.join"`, `"crypto.hash"`). */
  readonly libSymbols?: Readonly<Record<string, string>>;
  /** Layer 2: compile-time module specifier redirects (e.g.
   * `{ "node:path": "/abs/path/to/axpath.ts" }` or workspace specifier). */
  readonly modules?: Readonly<Record<string, string>>;
  /** Layer 3: in-process typed lowering and post-lowering SSA IR hooks. */
  readonly hooks?: StdlibLoweringHooks;
}

/** Raw OS/runtime escape-hatch libCalls that ALWAYS bypass `stdlibOverrides`
 * so custom STS override modules (CART `process.env`, `@axe.sc/json-sts`,
 * etc.) can bootstrap or fall back to the underlying C runtime without
 * recursion. */
export const STDLIB_RAW_BYPASS_LIB_FNS: ReadonlySet<string> = new Set([
  "process.envRawGet",
  "process.envRawSet",
  "process.envRawUnset",
  "process.envRawPairs",
  "json.rawParse",
  "json.rawStringify",
]);

/** Collects normalized module paths declared by `overrides` so the frontend
 * includes them in the TypeScript program and initializes them before user
 * modules. */
export function stdlibOverrideModulePaths(overrides?: StdlibOverrides): string[] {
  if (overrides === undefined) return [];
  const out: string[] = [];
  const add = (p: string | undefined): void => {
    if (p === undefined || p === "") return;
    const abs = resolve(p);
    if (!out.includes(abs)) out.push(abs);
  };
  add(overrides.env?.modulePath);
  add(overrides.json?.modulePath);
  add(overrides.path?.modulePath);
  return out;
}

/** Builds the effective `IrLibFn` -> LLVM symbol override map from
 * `overrides.libSymbols` and domain-specific `symbols` tables. Returns
 * undefined when no symbol overrides are configured. */
export function stdlibOverrideLibSymbols(
  overrides?: StdlibOverrides,
): ReadonlyMap<string, string> | undefined {
  if (overrides === undefined) return undefined;
  const map = new Map<string, string>();
  if (overrides.libSymbols !== undefined) {
    for (const [fn, sym] of Object.entries(overrides.libSymbols)) {
      if (sym !== "" && !STDLIB_RAW_BYPASS_LIB_FNS.has(fn)) map.set(fn, sym);
    }
  }
  const envSyms = overrides.env?.symbols;
  if (envSyms !== undefined) {
    if (envSyms.get !== undefined && envSyms.get !== "") map.set("process.envGet", envSyms.get);
    if (envSyms.getDyn !== undefined && envSyms.getDyn !== "")
      map.set("process.envGetDyn", envSyms.getDyn);
    if (envSyms.set !== undefined && envSyms.set !== "") map.set("process.envSet", envSyms.set);
    if (envSyms.setDyn !== undefined && envSyms.setDyn !== "")
      map.set("process.envSetDyn", envSyms.setDyn);
    if (envSyms.setKeyDyn !== undefined && envSyms.setKeyDyn !== "")
      map.set("process.envSetKeyDyn", envSyms.setKeyDyn);
    if (envSyms.unset !== undefined && envSyms.unset !== "")
      map.set("process.envUnset", envSyms.unset);
    if (envSyms.unsetDyn !== undefined && envSyms.unsetDyn !== "")
      map.set("process.envUnsetDyn", envSyms.unsetDyn);
    if (envSyms.pairs !== undefined && envSyms.pairs !== "")
      map.set("process.envPairs", envSyms.pairs);
  }
  return map.size > 0 ? map : undefined;
}

/** Returns whether `overrides` registers any in-process Layer 3 JS callbacks
 * (which cannot be content-hashed for cross-process build caches). */
export function hasStdlibLoweringHooks(overrides?: StdlibOverrides): boolean {
  const h = overrides?.hooks;
  if (h === undefined) return false;
  return (
    h.onEnvAccess !== undefined ||
    h.onBuiltinCall !== undefined ||
    h.onNewExpr !== undefined ||
    h.onMethodCall !== undefined ||
    h.onLoweredProgram !== undefined
  );
}

/** Deterministic cache-key representation of `overrides` (or undefined when
 * unset). */
export function stdlibOverridesCacheKey(overrides?: StdlibOverrides): string | undefined {
  if (overrides === undefined) return undefined;
  const syms = stdlibOverrideLibSymbols(overrides);
  const env = overrides.env;
  const mods = overrides.modules;
  const payload = {
    ...(env !== undefined
      ? {
          env: {
            ...(env.modulePath !== undefined ? { modulePath: resolve(env.modulePath) } : {}),
            ...(env.exports !== undefined ? { exports: env.exports } : {}),
          },
        }
      : {}),
    ...(overrides.json !== undefined ? { json: overrides.json } : {}),
    ...(overrides.path !== undefined ? { path: overrides.path } : {}),
    ...(mods !== undefined && Object.keys(mods).length > 0
      ? { modules: Object.entries(mods).sort((a, b) => a[0].localeCompare(b[0])) }
      : {}),
    ...(syms !== undefined
      ? { libSymbols: [...syms.entries()].sort((a, b) => a[0].localeCompare(b[0])) }
      : {}),
    ...(hasStdlibLoweringHooks(overrides) ? { hooks: true } : {}),
  };
  return JSON.stringify(payload);
}

/** Rewrites `process.envGet` / `process.envSet` / `process.envUnset` /
 * `process.envPairs` libCalls in `functions` into direct IR `call`s targeting
 * the resolved override module's STS functions. Calls originating inside
 * `skipFile` (the override module itself) are left untouched to prevent
 * accidental self-recursion if the override module also touches `process.env`. */
export function rewriteStdlibEnvLibCalls(
  functions: readonly IrFunction[],
  targets: ReadonlyMap<IrLibFn, string>,
  skipFile?: string,
): void {
  if (targets.size === 0) return;
  const skipNorm = skipFile !== undefined ? resolve(skipFile) : undefined;
  const rewriteExpr = (expr: IrExpr): IrExpr => {
    if (expr.kind !== "libCall") return expr;
    const callee = targets.get(expr.fn);
    if (callee === undefined) return expr;
    if (skipNorm !== undefined && resolve(expr.loc.file) === skipNorm) return expr;
    return {
      kind: "call",
      callee,
      args: expr.args,
      type: expr.type,
      loc: expr.loc,
    };
  };
  for (const fn of functions) {
    if (skipNorm !== undefined && resolve(fn.loc.file) === skipNorm) continue;
    fn.body = transformStmtList(fn.body, { expr: rewriteExpr, stmt: (s) => s });
  }
}
