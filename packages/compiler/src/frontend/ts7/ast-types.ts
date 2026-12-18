import type { AstModifierList, AstNode, AstNodeList } from "./ast-node.js";
import { SyntaxKind } from "./enums.js";
import type {
  EndOfFile,
  EntityName,
  Identifier,
  PropertyAccessExpression,
  Statement,
  ThisExpression,
} from "./ast-types.generated.js";

export * from "./ast-types.generated.js";
export type Node = AstNode;
/** A node list. The type is the list class itself, not a structural shape:
 * native code represents a class and a record type differently. */
export type NodeArray<T extends Node> = AstNodeList<T>;
/** A declaration's modifiers: a node list with the flags of all of them. */
export type ModifierArray<T extends Node> = AstModifierList<T>;
export type Path = string;
/** An escaped symbol name, the key of member and export tables (TypeScript 7's `__String`). */
export type __String = string & { readonly __escapedIdentifier: void };
export interface TextRange {
  pos: number;
  end: number;
}
export interface ReadonlyTextRange {
  readonly pos: number;
  readonly end: number;
}
export interface LineAndCharacter {
  readonly line: number;
  readonly character: number;
}
export interface FileReference extends ReadonlyTextRange {
  readonly fileName: string;
  readonly resolutionMode: number;
  readonly preserve: boolean;
}

/** A source file is the validated root of an AstFile, with the same identity
 * and methods as every other node. Lists carry native array storage only. */
export interface SourceFile extends AstNode {
  readonly kind: SyntaxKind.SourceFile;
  readonly text: string;
  readonly statements: NodeArray<Statement>;
  readonly endOfFileToken: EndOfFile;
}

export interface PropertyAccessEntityNameExpression extends PropertyAccessExpression {
  readonly expression: EntityNameExpression;
  readonly name: Identifier;
}
export type EntityNameExpression = Identifier | PropertyAccessEntityNameExpression;
export type EntityNameOrEntityNameExpression = EntityName | EntityNameExpression;
export interface JsxTagNamePropertyAccess extends PropertyAccessExpression {
  readonly expression: Identifier | ThisExpression | JsxTagNamePropertyAccess;
}

import type {
  ArrowFunction,
  BindingPattern,
  CallExpression,
  ClassDeclaration,
  ClassExpression,
  ConstructorDeclaration,
  ConstructorTypeNode,
  ElementAccessExpression,
  EnumDeclaration,
  ExportAssignment,
  ExportDeclaration,
  ExportSpecifier,
  Expression,
  FunctionDeclaration,
  FunctionExpression,
  GetAccessorDeclaration,
  ImportClause,
  ImportDeclaration,
  ImportEqualsDeclaration,
  ImportSpecifier,
  IndexSignatureDeclaration,
  InterfaceDeclaration,
  MethodDeclaration,
  MethodSignatureDeclaration,
  ModuleDeclaration,
  NamedExports,
  NamedImports,
  NamespaceExport,
  NamespaceImport,
  NonNullExpression,
  ParameterDeclaration,
  PropertyDeclaration,
  PropertySignatureDeclaration,
  SetAccessorDeclaration,
  TypeAliasDeclaration,
  TypeParameterDeclaration,
  VariableStatement,
} from "./ast-types.generated.js";

export type CanHaveDecorators =
  | ParameterDeclaration
  | PropertyDeclaration
  | MethodDeclaration
  | GetAccessorDeclaration
  | SetAccessorDeclaration
  | ClassExpression
  | ClassDeclaration;

export type CanHaveModifiers =
  | TypeParameterDeclaration
  | ParameterDeclaration
  | PropertySignatureDeclaration
  | PropertyDeclaration
  | MethodSignatureDeclaration
  | MethodDeclaration
  | ConstructorDeclaration
  | GetAccessorDeclaration
  | SetAccessorDeclaration
  | IndexSignatureDeclaration
  | ConstructorTypeNode
  | FunctionExpression
  | ArrowFunction
  | ClassExpression
  | VariableStatement
  | FunctionDeclaration
  | ClassDeclaration
  | InterfaceDeclaration
  | TypeAliasDeclaration
  | EnumDeclaration
  | ModuleDeclaration
  | ImportEqualsDeclaration
  | ImportDeclaration
  | (AstNode & { readonly kind: SyntaxKind.JSImportDeclaration })
  | ExportAssignment
  | ExportDeclaration;

export type AutoAccessorPropertyDeclaration = PropertyDeclaration;
export type CallChain = CallExpression;
export type ElementAccessChain = ElementAccessExpression;
export type EmptyBindingPattern = BindingPattern;
export type NonNullChain = NonNullExpression;
export type PropertyAccessChain = PropertyAccessExpression;
export type OptionalChain = PropertyAccessChain | ElementAccessChain | CallChain | NonNullChain;
export type ParameterPropertyDeclaration = ParameterDeclaration;
export type TypeOnlyImportDeclaration =
  | ImportClause
  | ImportEqualsDeclaration
  | NamespaceImport
  | ImportSpecifier;
export type TypeOnlyExportDeclaration = ExportSpecifier | ExportDeclaration | NamespaceExport;
export type TypeOnlyAliasDeclaration = TypeOnlyImportDeclaration | TypeOnlyExportDeclaration;
