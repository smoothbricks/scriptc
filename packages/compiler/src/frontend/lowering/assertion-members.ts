/* Members a type assertion attaches to record values. */
import * as ts from "../ts7/adapter.js";
import type { Lowerer } from "./lowerer.js";
import { type IrType, typeEquals } from "../../ir/ir.js";
import { assertedOptionalExtension, hostsAll } from "./expressions/hosted-narrowing.js";

const KINDS_AS_OR_ASSERT = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AsExpression,
  ts.SyntaxKind.TypeAssertionExpression,
]);
const INTERSECTION_LITERAL = /&\s*\{/;

/** `route as Route & { order: number; internal: boolean }` followed by
 * `view.internal = true` adds a property to the very object `route`
 * names: Node has no layouts, so every later read of `route` (its JSON,
 * its keys, a spread) sees the member. Native records are closed structs,
 * and the asserted intersection maps to a different struct, so neither a
 * conversion (a copy that severs the write from `route`) nor an erasure
 * (a struct without the slot) is faithful.
 *
 * This pass finds such assertions before any body lowers and gives each
 * record arm of the operand's type the asserted members it does not
 * declare, as optional fields. Values the program builds hold them absent,
 * which is invisible to every key surface (`in`, Object.keys, JSON,
 * inspect, spread). The asserted type then refines the stored arms
 * instead of naming new ones (hosted-narrowing.ts), so the assertion keeps
 * the value and its writes land in the stored object.
 *
 * Only the plain form qualifies: one intersection whose constituents are
 * the operand's own type and type literals of required property
 * signatures, over plain data types (object types, aliases and interfaces;
 * not classes or the standard library's types). Arms that are tuples or
 * carry an index signature, members whose type does not map, and members
 * two assertions type differently are left alone: those assertions keep
 * their exact-shape diagnostics. Assertions whose operand already declares
 * every member are skipped before any type maps, so programs without the
 * form intern exactly the types they did before. */
export interface AssertedRecordMemberOptions {
  /** When true (scoped-dirty replay), unchanged files already extended shapes,
   * so keepStoredTypeOfAssertedGlobals must run on `files` even if `files` itself
   * adds no new extensions. */
  readonly priorAdditions?: boolean;
  /** Fields already replayed onto shapes from front-facts (`shapeId -> fieldName -> type`),
   * so scoped-dirty scans still observe matching re-contributions for outbound digests
   * without re-extending or treating them as new extensions. */
  readonly replayedFieldsByShape?: ReadonlyMap<string, ReadonlyMap<string, IrType>>;
  /** Called for each shape extended during this pass with its contributing files. */
  readonly onExtension?: (
    shapeId: string,
    fields: readonly { name: string; type: IrType }[],
    files: readonly string[],
  ) => void;
  /** Called for each shape extension observed in `files` that already matched
   * `replayedFieldsByShape` (exact same field name and type). */
  readonly onObservedExtension?: (
    shapeId: string,
    fields: readonly { name: string; type: IrType }[],
    files: readonly string[],
  ) => void;
}

export function extendAssertedRecordMembers(
  lowerer: Lowerer,
  files: readonly ts.SourceFile[],
  options?: AssertedRecordMemberOptions,
): void {
  const additions = new Map<string, Map<string, IrType>>();
  const additionFiles = new Map<string, Set<string>>();
  const conflicts = new Set<string>();
  const replayedByShape = options?.replayedFieldsByShape;
  const isBaseShapeField = (shapeId: string, name: string): boolean => {
    const shape = lowerer.shapes.get(shapeId);
    if (shape === undefined) return false;
    if (replayedByShape?.get(shapeId)?.has(name) === true) return false;
    return shape.fields.some((f) => f.name === name);
  };
  const consider = (sf: ts.SourceFile, node: ts.AsExpression | ts.TypeAssertion): void => {
    let typeNode: ts.TypeNode = node.type;
    while (ts.isParenthesizedTypeNode(typeNode)) typeNode = typeNode.type;
    if (!ts.isIntersectionTypeNode(typeNode)) return;
    const parts = typeNode.types.nodes;
    const literals = parts.filter((p) => ts.isTypeLiteralNode(p));
    const bases = parts.filter((p) => !ts.isTypeLiteralNode(p));
    if (literals.length === 0 || bases.length !== 1) return;
    const memberNodes: { name: string; type: ts.TypeNode }[] = [];
    for (const literal of literals) {
      if (!ts.isTypeLiteralNode(literal)) return;
      for (const member of literal.members.nodes) {
        // A required member: the form that writes through the view. An
        // optional one only reads, and keeps its exact-shape fence.
        if (!ts.isPropertySignatureDeclaration(member) || !member.type || member.questionToken)
          return;
        const name = ts.isIdentifier(member.name)
          ? member.name.text
          : ts.isStringLiteral(member.name)
            ? member.name.text
            : null;
        if (name === null || name.startsWith("%")) return;
        memberNodes.push({ name, type: member.type });
      }
    }
    // Checker-only gate first: an assertion every constituent of whose
    // operand type already declares the members (`e as Expr & { kind:
    // "mul" }`, the refinement idiom) attaches nothing, and mapping its
    // types here would intern them out of the usual order.
    const operandTs = lowerer.typeOf(node.expression);
    const constituents = operandTs.isUnionType() ? ts.constituentTypes(operandTs) : [operandTs];
    const declares = (t: ts.Type, name: string): boolean =>
      lowerer.checker.getPropertyOfType(t, name) !== undefined;
    if (constituents.every((t) => memberNodes.every((m) => declares(t, m.name)))) return;
    // Plain data types only: object literal types, aliases and interfaces
    // (not classes, and not the standard library's types).
    const dataType = (t: ts.Type): boolean => {
      const symbol = t.getAliasSymbol() ?? t.getSymbol();
      return (
        !!symbol &&
        (symbol.flags & ts.SymbolFlags.Class) === 0 &&
        symbol.declarations.length > 0 &&
        symbol.declarations.every(
          (d) =>
            !lowerer.isStdlibFile(ts.getSourceFileOfNode(d)) &&
            (ts.isTypeLiteralNode(d) ||
              ts.isInterfaceDeclaration(d) ||
              ts.isTypeAliasDeclaration(d)),
        )
      );
    };
    if (!constituents.every(dataType)) return;
    const operand = lowerer.mapTypeOf(operandTs);
    const base = lowerer.mapTypeOf(lowerer.checker.getTypeFromTypeNode(bases[0]!));
    if (!operand || !base || !typeEquals(operand, base)) return;
    const arms =
      operand.kind === "union" ? (lowerer.unions.get(operand.unionId)?.arms ?? []) : [operand];
    if (arms.length === 0) return;
    const shapeIds: string[] = [];
    for (const arm of arms) {
      if (arm.kind !== "record") return;
      const shape = lowerer.shapes.get(arm.shapeId);
      if (!shape || shape.tuple || shape.indexValue) return;
      shapeIds.push(arm.shapeId);
    }
    const members: { name: string; type: IrType }[] = [];
    for (const { name, type } of memberNodes) {
      if (shapeIds.every((id) => isBaseShapeField(id, name))) continue;
      const mapped = lowerer.mapTypeOf(lowerer.checker.getTypeFromTypeNode(type));
      if (!mapped || mapped.kind === "void") return;
      const optional = lowerer.withUndefinedArmOf(mapped);
      if (!optional) return;
      members.push({ name, type: optional });
    }
    for (const shapeId of shapeIds) {
      for (const member of members) {
        if (isBaseShapeField(shapeId, member.name)) continue;
        let added = additions.get(shapeId);
        if (!added) additions.set(shapeId, (added = new Map()));
        let contributors = additionFiles.get(shapeId);
        if (!contributors) additionFiles.set(shapeId, (contributors = new Set()));
        contributors.add(sf.fileName);
        const prior = added.get(member.name);
        if (prior && !typeEquals(prior, member.type)) conflicts.add(`${shapeId}:${member.name}`);
        else added.set(member.name, member.type);
      }
    }
  };
  const candidates: { sf: ts.SourceFile; node: ts.AsExpression | ts.TypeAssertion }[] = [];
  const prefetchExprs: ts.Node[] = [];
  for (const sf of files) {
    if (sf.isDeclarationFile) continue;
    // Cheap text gate: the form needs an intersection with a type literal.
    if (!ts.sourceTextIncludes(sf, "&") || !ts.sourceTextMatches(sf, INTERSECTION_LITERAL))
      continue;
    ts.walkPreorderNodes(
      sf,
      (node) => {
        if (ts.isAsExpression(node) || ts.isTypeAssertion(node)) {
          let typeNode: ts.TypeNode = node.type;
          while (ts.isParenthesizedTypeNode(typeNode)) typeNode = typeNode.type;
          if (ts.isIntersectionTypeNode(typeNode)) {
            candidates.push({ sf, node });
            prefetchExprs.push(node.expression);
          }
        }
        return undefined;
      },
      KINDS_AS_OR_ASSERT,
    );
  }
  if (prefetchExprs.length > 0) lowerer.checker.prefetchCollectionTypes(prefetchExprs);
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!;
    consider(c.sf, c.node);
  }
  for (const [shapeId, added] of additions) {
    const extra = [...added]
      .filter(([name]) => !conflicts.has(`${shapeId}:${name}`))
      .map(([name, type]) => ({ name, type }));
    if (extra.length === 0) continue;
    const fileSet = additionFiles.get(shapeId);
    const contributors: string[] = fileSet !== undefined ? Array.from(fileSet).sort() : [];
    const replayedFields = replayedByShape?.get(shapeId);
    if (replayedFields === undefined) {
      lowerer.shapes.extendShape(shapeId, extra);
      if (options?.onExtension !== undefined) {
        options.onExtension(shapeId, extra, contributors);
      }
      continue;
    }
    const newFields: { name: string; type: IrType }[] = [];
    const toExtend: { name: string; type: IrType }[] = [];
    const matchedFields: { name: string; type: IrType }[] = [];
    for (const field of extra) {
      const priorType = replayedFields.get(field.name);
      if (priorType !== undefined && typeEquals(priorType, field.type)) {
        matchedFields.push(field);
      } else {
        newFields.push(field);
        if (priorType === undefined) toExtend.push(field);
      }
    }
    if (toExtend.length > 0) lowerer.shapes.extendShape(shapeId, toExtend);
    if (newFields.length > 0 && options?.onExtension !== undefined) {
      options.onExtension(shapeId, newFields, contributors);
    }
    if (matchedFields.length > 0 && options?.onObservedExtension !== undefined) {
      options.onObservedExtension(shapeId, matchedFields, contributors);
    }
  }
  if (additions.size > 0 || options?.priorAdditions === true)
    keepStoredTypeOfAssertedGlobals(lowerer, files);
  keepStoredTypeOfOptionalAssertionGlobals(lowerer, files);
}

/** A module-level `const view = value as T & { member: X }` binding keeps
 * the stored type of `value` once the members are attached, exactly as a
 * local binding does (lowerVarDecl): the assertion keeps the object, and
 * writes through the binding must reach it. Globals took their checker
 * (or annotated) type during collection, before the members existed; an
 * annotation the stored type hosts gives way to it the same way. An
 * assertion that only ADDS optional members erases without attaching
 * anything (narrowing.ts), so an annotation that optionally extends the
 * stored layout gives way to it too, exactly as it does for a local
 * (lowerVarDecl's adoption rule). */
function keepStoredTypeOfAssertedGlobals(lowerer: Lowerer, files: readonly ts.SourceFile[]): void {
  for (const sf of files) {
    if (sf.isDeclarationFile) continue;
    for (const statement of sf.statements.nodes) {
      if (!ts.isVariableStatement(statement)) continue;
      if ((statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
      for (const decl of statement.declarationList.declarations.nodes) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        let init: ts.Expression = decl.initializer;
        while (ts.isParenthesizedExpression(init)) init = init.expression;
        if (!ts.isAsExpression(init) && !ts.isTypeAssertion(init)) continue;
        const global = lowerer.globalOf(decl.name);
        const stored = lowerer.mapTypeOf(lowerer.typeOf(init.expression));
        if (!global || !stored || (stored.kind !== "union" && stored.kind !== "record")) continue;
        if (hostsAll(lowerer, stored, global.type)) global.type = stored;
      }
    }
  }
}

/** A module-level `const view = value as T`, where `T` only adds optional
 * members to the record layout `value` has: the assertion erases
 * (narrowing.ts), and the global keeps the stored layout so a read of an
 * added member answers from the layout's kept source
 * (assertedOnlyMemberRead). A local binding takes the same type
 * (lowerVarDecl's adoption rule); globals took their checker type during
 * collection, before the initializer lowered. */
function keepStoredTypeOfOptionalAssertionGlobals(
  lowerer: Lowerer,
  files: readonly ts.SourceFile[],
): void {
  for (const sf of files) {
    if (sf.isDeclarationFile) continue;
    for (const statement of sf.statements.nodes) {
      if (!ts.isVariableStatement(statement)) continue;
      if ((statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
      for (const decl of statement.declarationList.declarations.nodes) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        let init: ts.Expression = decl.initializer;
        while (ts.isParenthesizedExpression(init)) init = init.expression;
        if (!ts.isAsExpression(init) && !ts.isTypeAssertion(init)) continue;
        const global = lowerer.globalOf(decl.name);
        if (!global) continue;
        // Checker-level gate first: the asserted type must DECLARE a member
        // the operand's type does not, or no optional extension is in play
        // and mapping the operand's types would only intern them.
        const declaredTs = lowerer.typeOf(decl.name);
        const operandTs = lowerer.typeOf(init.expression);
        if (
          !lowerer.checker
            .getPropertiesOfType(declaredTs)
            .some(
              (p) =>
                lowerer.checker.getPropertyOfType(operandTs, String(p.escapedName)) === undefined,
            )
        )
          continue;
        const stored = lowerer.mapTypeOf(operandTs);
        if (stored?.kind !== "record") continue;
        if (assertedOptionalExtension(lowerer, stored, global.type)) global.type = stored;
      }
    }
  }
}
