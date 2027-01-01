import { fastDigest128Hex } from "../blake3.js";
import * as ts from "./ts7/adapter.js";

export interface ModuleSourceCandidates {
  calls: ts.CallExpression[];
  constructions: ts.NewExpression[];
  specifiers: string[];
}

export interface CachedEsmMarkerLoc {
  readonly start: number;
  readonly end: number;
}

interface ResidentSourceMeta {
  readonly digest: string;
  readonly specifiers: readonly string[];
  readonly hasCalls: boolean;
  readonly hasConstructions: boolean;
  /** `undefined` = not computed yet; `null` = confirmed no ESM syntax marker. */
  esmMarkerLoc: CachedEsmMarkerLoc | null | undefined;
}

const RESIDENT_SOURCE_META_MAX = 16384;

/** Bounded resident digest-keyed metadata cache per source file (pure strings,
 * numbers, and booleans — ZERO AST/SourceFile references). Allows unchanged
 * files to skip full AST walks in `registerWorkspaceEdges`, `isNodeEsmFile7`,
 * `preflightStructure7`, and call/construction-free `moduleSourceCandidates`. */
const residentSourceMetaByFile = new Map<string, ResidentSourceMeta>();

export function clearResidentModuleSourceCache(): void {
  residentSourceMetaByFile.clear();
  residentEsmMarkerByFile.clear();
}

const MODULE_SOURCE_KINDS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.ImportDeclaration,
  ts.SyntaxKind.ExportDeclaration,
  ts.SyntaxKind.CallExpression,
  ts.SyntaxKind.NewExpression,
]);

function sourceFileTextDigest(program: ts.Program, source: ts.SourceFile): string {
  const precomputed = program.fileDigests?.get(source.fileName);
  if (precomputed !== undefined) return precomputed;
  const text = source.text;
  const utf8 = Buffer.from(text, "utf8");
  return fastDigest128Hex(utf8, utf8.byteLength);
}

function getResidentMeta(
  program: ts.Program,
  source: ts.SourceFile,
): { readonly digest: string; readonly meta: ResidentSourceMeta | null } {
  const digest = sourceFileTextDigest(program, source);
  const existing = residentSourceMetaByFile.get(source.fileName);
  if (existing !== undefined && existing.digest === digest) {
    return { digest, meta: existing };
  }
  return { digest, meta: null };
}

function setResidentMeta(fileName: string, meta: ResidentSourceMeta): void {
  if (!residentSourceMetaByFile.has(fileName) && residentSourceMetaByFile.size >= RESIDENT_SOURCE_META_MAX) {
    const oldest = residentSourceMetaByFile.keys().next();
    if (!oldest.done) residentSourceMetaByFile.delete(oldest.value);
  }
  residentSourceMetaByFile.set(fileName, meta);
}

/** Returns cached `nodeEsmSyntaxMarker7(source)` location for `(fileName, digest)`,
 * or `undefined` if not yet computed. Returns `null` when confirmed absent. */
export function getCachedEsmMarkerLoc(
  program: ts.Program,
  source: ts.SourceFile,
): CachedEsmMarkerLoc | null | undefined {
  const { meta } = getResidentMeta(program, source);
  return meta !== null ? meta.esmMarkerLoc : undefined;
}

/** Records `nodeEsmSyntaxMarker7(source)` location for `(fileName, digest)` in
 * the bounded resident cache without retaining any AST node. */
export function setCachedEsmMarkerLoc(
  program: ts.Program,
  source: ts.SourceFile,
  loc: CachedEsmMarkerLoc | null,
): void {
  const { digest, meta } = getResidentMeta(program, source);
  if (meta !== null) {
    meta.esmMarkerLoc = loc;
    return;
  }
  // Do not fabricate `specifiers`/`hasCalls`/`hasConstructions` until walked;
  // store a separate lightweight marker cache entry only when full metadata is
  // absent.
  if (
    !residentEsmMarkerByFile.has(source.fileName) &&
    residentEsmMarkerByFile.size >= RESIDENT_SOURCE_META_MAX
  ) {
    const oldest = residentEsmMarkerByFile.keys().next();
    if (!oldest.done) residentEsmMarkerByFile.delete(oldest.value);
  }
  residentEsmMarkerByFile.set(source.fileName, { digest, loc });
}

interface ResidentEsmMarkerEntry {
  readonly digest: string;
  readonly loc: CachedEsmMarkerLoc | null;
}
const residentEsmMarkerByFile = new Map<string, ResidentEsmMarkerEntry>();

export function lookupCachedEsmMarkerLoc(
  program: ts.Program,
  source: ts.SourceFile,
): CachedEsmMarkerLoc | null | undefined {
  const { digest, meta } = getResidentMeta(program, source);
  if (meta !== null && meta.esmMarkerLoc !== undefined) return meta.esmMarkerLoc;
  const entry = residentEsmMarkerByFile.get(source.fileName);
  if (entry !== undefined && entry.digest === digest) return entry.loc;
  return undefined;
}

/** Returns static/dynamic literal module specifiers for `source`, hitting the
 * bounded resident `(fileName, textDigest)` cache in O(1) without walking the
 * AST when the file is unchanged. */
export function moduleSourceSpecifiers(
  program: ts.Program,
  source: ts.SourceFile,
): readonly string[] {
  const snapshotCached = program.analysis.moduleSourceCandidates.get(source);
  if (snapshotCached !== undefined) return snapshotCached.specifiers;
  const { meta } = getResidentMeta(program, source);
  if (meta !== null) return meta.specifiers;
  return moduleSourceCandidates(program, source).specifiers;
}

/** Root discovery and import admission inspect the same immutable syntax.
 * Share only their syntactic candidates: binding, filesystem resolution,
 * and admission decisions still run in each consumer's current context. */
export function moduleSourceCandidates(
  program: ts.Program,
  source: ts.SourceFile,
): ModuleSourceCandidates {
  const cached = program.analysis.moduleSourceCandidates.get(source);
  if (cached !== undefined) return cached;
  const { digest, meta } = getResidentMeta(program, source);
  if (meta !== null && !meta.hasCalls && !meta.hasConstructions) {
    const fast: ModuleSourceCandidates = {
      calls: [],
      constructions: [],
      specifiers: meta.specifiers.slice(),
    };
    program.analysis.moduleSourceCandidates.set(source, fast);
    return fast;
  }
  const result: ModuleSourceCandidates = { calls: [], constructions: [], specifiers: [] };
  ts.walkPreorder(
    source,
    (node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        result.specifiers.push(node.moduleSpecifier.text);
        return "skip";
      }
      if (ts.isCallExpression(node)) {
        result.calls.push(node);
        const arg = node.arguments.nodes[0];
        if (
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
          arg !== undefined &&
          ts.isStringLiteralLike(arg)
        ) {
          result.specifiers.push(arg.text);
        }
      }
      if (ts.isNewExpression(node)) result.constructions.push(node);
      return undefined;
    },
    MODULE_SOURCE_KINDS,
  );
  const existingMarker = residentEsmMarkerByFile.get(source.fileName);
  const esmMarkerLoc =
    existingMarker !== undefined && existingMarker.digest === digest
      ? existingMarker.loc
      : undefined;
  setResidentMeta(source.fileName, {
    digest,
    specifiers: result.specifiers.slice(),
    hasCalls: result.calls.length > 0,
    hasConstructions: result.constructions.length > 0,
    esmMarkerLoc,
  });
  program.analysis.moduleSourceCandidates.set(source, result);
  return result;
}
