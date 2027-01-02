/* What selects a stored unit besides the program's sources.
 *
 * Two things decide whether a build applies a unit an earlier build stored
 * (unit-reuse.ts). The store key names the program entry a build reads and
 * writes. The program digest inside that entry is compared before any unit
 * is applied. The lowering key below is part of both, and the lowerer
 * computes it from the options it was handed, so a unit lowered under other
 * options is never applied, whatever key a store was opened with.
 *
 * The lowering key holds every lowering option a caller chooses or a
 * project's configuration decides. `loweringOptionsKey` is typed by the
 * options it leaves out: an option added to LowerOptions fails to compile
 * here until it joins the key or the list below.
 *
 * The store key (unitStoreKey) is for a caller that hands the compiler its
 * storage and no key of its own (phases/lower.ts). It adds what the lowerer
 * cannot know or the digest does not hold: the build of the compiler, the
 * entry, and the SCRIPTC_* variables the frontend's output can depend on. */
import { createHash } from "node:crypto";
import type { ProvenFacts } from "../../contracts/facts.js";
import { stdlibOverridesCacheKey } from "../../stdlib-overrides.js";
import { canonicalJson, type CanonicalValue } from "../../units/canonical.js";
import { jsonValue } from "../../units/key.js";
import { frontendEnvironment } from "../environment.js";
import type { Ts7CompilerOptions } from "../ts7/program-host.js";
import type { LowerOptions } from "./lowerer.js";

/** The lowering options the key leaves out. */
type UnkeyedOption =
  // Services, and the store itself.
  | "frontendServices"
  | "unitStore"
  | "validateBeforePersist"
  // The program digest holds them through UnitReuseHooks.nodeIslandsKey,
  // with the island globals a round has allocated.
  | "nodeIslands"
  // Which records a sharded build applies and keeps, and what a build
  // reports: none changes what a unit lowers to.
  | "reuseOwn"
  | "reuseReadOnly"
  | "recordSource"
  | "recordSink"
  | "unitOrderReport"
  | "unitOriginalTexts"
  // Ends a pass whose result the round discards.
  | "stopAfterPushDown"
  // What the loader derived from the program's files and their resolution.
  // They change with the sources, so the key cannot hold them and keep any
  // unit across an edit; a unit that depends on a changed one is found by
  // the changed names (unit-reuse.ts).
  | "dependencyJs"
  | "parameterPropertiesFirst"
  | "startupCrash"
  | "admittedOpinions"
  | "inlineRequireCycleCalls"
  | "moduleEdges"
  | "dynamicImportRejections"
  | "writtenSources"
  | "libRoots"
  | "tierReport"
  | "skipDivergenceScan";

type KeyedOption = Exclude<keyof LowerOptions, UnkeyedOption>;

function sorted(names: ReadonlySet<string> | undefined): CanonicalValue {
  return names === undefined ? null : [...names].sort();
}

function sortedEntries<V>(
  map: ReadonlyMap<string, V> | undefined,
  value: (entry: V) => CanonicalValue,
): CanonicalValue {
  if (map === undefined) return null;
  return [...map.keys()].sort().map((name): CanonicalValue => [name, value(map.get(name)!)]);
}

/** The digest of a caller's facts by the identity it gives them
 * (contracts/facts.ts): facts with one identity answer alike. */
function factsKey(facts: ProvenFacts | undefined): CanonicalValue {
  if (facts === undefined) return null;
  if (facts.fileIdentity !== undefined) return "per-file-v1";
  return createHash("sha256").update(facts.identity).digest("hex");
}

/** The lowering options a unit's lowering can read, as key data. A value is
 * held as the caller wrote it: two spellings of one default are two keys,
 * which costs a build its reuse and never applies a unit wrongly. */
export function loweringOptionsKey(options: LowerOptions): CanonicalValue {
  const key: { readonly [K in KeyedOption]: CanonicalValue } = {
    strict: options.strict ?? null,
    projectCheckJs: options.projectCheckJs ?? null,
    legacyDecoratorFiles: sorted(options.legacyDecoratorFiles),
    decoratorMetadataFiles: sorted(options.decoratorMetadataFiles),
    coverage: options.coverage ?? null,
    coverageRemainder: options.coverageRemainder ?? null,
    shards: options.shards ?? null,
    initialStreamMode: options.initialStreamMode ?? null,
    abortOnStreamFlags: options.abortOnStreamFlags ?? null,
    wasmFiles: options.wasmFiles === undefined ? null : [...options.wasmFiles],
    targetPlatform: options.targetPlatform ?? null,
    targetArch: options.targetArch ?? null,
    define: jsonValue(options.define),
    stdlibOverrides: stdlibOverridesCacheKey(options.stdlibOverrides) ?? null,
    keepExports: options.keepExports ?? null,
    threadInstances: options.threadInstances ?? null,
    ffiImports: jsonValue(options.ffiImports),
    libraryCallbacks: options.libraryCallbacks ?? null,
    externalTypes: sortedEntries(options.externalTypes, (text) => text),
    externalTypeSpecifiersByFile: sortedEntries(
      options.externalTypeSpecifiersByFile,
      (specifiers) => [...specifiers],
    ),
    tierMode: options.tierMode ?? null,
    requireProofs: options.requireProofs ?? null,
    provenFacts: factsKey(options.provenFacts),
  };
  return key;
}

/** The lowering key of a build: its lowering options, with the platform and
 * architecture it lowers for, and its project's compiler options, as text.
 * The options hold what the project's configuration file decided, so the
 * path it was read from is left out: a loader that writes the file itself
 * names it differently from one load to the next. */
export function loweringKey(
  options: LowerOptions,
  targetPlatform: string,
  targetArch: string,
  compilerOptions: Ts7CompilerOptions,
): string {
  return canonicalJson({
    options: loweringOptionsKey({ ...options, targetPlatform, targetArch }),
    project: jsonValue({ ...compilerOptions, configFilePath: undefined }),
  });
}

/** Who a caller's storage is opened for. */
export interface UnitStoreOwner {
  /** Names this build of the compiler. Units are applied only by a build
   * that gives the name they were stored under, so it must differ between
   * two builds that can lower one program differently. */
  readonly compiler: string;
  /** The program's entry file. */
  readonly entry: string;
}

/** The store key of a build: the name of its program entry in a caller's
 * storage. Builds that agree on it take turns at one program entry, and the
 * program digest decides whether the earlier one's units apply. */
export function unitStoreKey(owner: UnitStoreOwner, options: LowerOptions): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        schema: "scriptc.unit-store-key.v1",
        compiler: owner.compiler,
        entry: owner.entry,
        environment: frontendEnvironment().map(([name, value]): CanonicalValue => [
          name,
          value ?? "",
        ]),
        options: loweringOptionsKey(options),
      }),
    )
    .digest("hex");
}
