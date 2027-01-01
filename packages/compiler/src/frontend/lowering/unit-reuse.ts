/* Reuse of lowered units across builds (on by default; SCRIPTC_INCR_LOWERING=0 turns it off).
 *
 * A build with a unit store records every reachable-emit unit
 * (unit-journal.ts) and writes the records to the store, one entry per
 * source file, beside a program entry that describes the build's program.
 * The next build applies a unit's stored record in place of lowering the
 * unit when nothing the unit's lowering read can have changed:
 *
 * - the program digest is unchanged: the IR version and the layout of its
 *   coders, the lowering options and the project's compiler options
 *   (unit-store-key.ts), the Node islands, the files outside the program's
 *   own modules (declaration files, the library), the module order and the
 *   statements with global effect;
 * - the unit's source file has the same text, and so does every other file
 *   whose source positions its record holds;
 * - the unit's text spells no name in the build's changed names.
 *
 * The changed names come from the two builds' declaration tables. A
 * declaration is a top-level statement or a member of a top-level class or
 * interface. Its surface is its text without the bodies of functions that
 * declare their return type: what other declarations' types can depend on.
 * Its facts are what the steps before the worklist settled for it: a
 * function's signature, a class's layout and method signatures, a
 * variable's globals. The changed names are:
 *
 * - the names of top-level declarations that were added or removed, or
 *   whose surface or facts changed, and the interfaces whose members did,
 *   closed over the surfaces that spell one of them (a declaration whose
 *   surface spells one joins);
 * - the names of such class and interface members, and of declarations
 *   whose text alone changed;
 * - the names a changed, added or removed declaration writes to outside
 *   itself, since analyses read a binding's or property's writes anywhere;
 * - the names that refer to a module's namespace object, by a namespace
 *   import or an `import()` or `require()` call, when the module's exports
 *   changed;
 * - the names that hold one of these under another name (Alias): a renamed
 *   or default import, a renamed or default export, a renamed `require()`
 *   destructuring, and the aliases of those.
 *
 * TypeScript resolves every dependency of a type through a name some text
 * spells, so a unit whose text spells none of these sees the same types,
 * the same declarations and the same facts. A unit's spelled names include
 * its strings, which can name members.
 *
 * The first build into a cache records nothing: it writes only the
 * declaration tables, and the build after it records its units.
 *
 * Applying a record goes through applyRecord, which still lowers the unit
 * when the record disagrees with what this build holds by the unit's turn.
 * SCRIPTC_INCR_VERIFY=1 lowers every unit whose record would apply and
 * throws an InternalCompilerError naming the unit when the new record
 * differs from the stored one. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InternalCompilerError } from "../../errors.js";
import type { IrFunction } from "../../ir/ir.js";
import {
  IrReader,
  IrWriter,
  decodeFunctionBinary,
  seedFunctionDigest,
} from "../../ir/codec.js";
import { markFunctionUnshared } from "../../ir/unshare.js";
import { IR_CODEC_LAYOUT } from "../../ir/codec.generated.js";
import { IR_VERSION } from "../../ir/serialize.js";
import * as ts from "../ts7/adapter.js";
import { invalidateTrackedPath } from "../input-tracker.js";
import { isJsSourceFileName } from "../tsc-codes.js";
import {
  decodeRecordFunction,
  encodeUnitFunction,
  type JournalEvent,
  type StoredRecord,
  type UnitRecord,
} from "./unit-journal.js";
import { RESPONSE_OWN_MEMBERS } from "./lower-stdlib.js";

/** Where a build's unit entries live. The store's owner keys the program
 * entry by everything the lowered module depends on besides the program's
 * sources: the compiler, the entry, the options and the target. */
export interface UnitStore {
  /** The program entry the last build with the same key wrote, or null. */
  readProgram(): Uint8Array | null;
  writeProgram(bytes: Uint8Array): void;
  /** A file entry by the name writeFile gave it, or null. */
  readFile(name: string): Uint8Array | null;
  /** Writes a file entry and returns its name. */
  writeFile(bytes: Uint8Array): string;
  /** Optional front-facts-v1 snapshot for scoped-dirty prefetchProgramSymbols & scans. */
  readFrontFacts?(): Uint8Array | null;
  writeFrontFacts?(bytes: Uint8Array): void;
  /** When true, record units even on the first build into an empty cache so the
   * second build reuses them immediately instead of waiting until the third. */
  readonly eager?: boolean;
}

/** The storage a unit store keeps its entries in: bytes by name. A caller
 * backs it with a directory (directoryUnitEntries) or with a store of its
 * own. The names are the compiler's: `program/<key>` for the program entry
 * of one store key, and `files/<digest>` for a file entry, named by the
 * sha256 of its bytes. Entries of any number of programs, options and
 * compiler builds share one storage, since each is found only by its name. */
export interface UnitEntries {
  /** The bytes last written under `name`, or null. A failing read is a
   * miss. */
  read(name: string): Uint8Array | null;
  /** Keeps `bytes` under `name`, whole or not at all. A failing write only
   * costs the next build its reuse. */
  write(name: string, bytes: Uint8Array): void;
}

/** What reuse asks the lowerer. */
export interface UnitReuseHooks {
  /** The facts the steps before the worklist settled for a declaration (a
   * top-level statement or a class's header), as text. */
  facts(declaration: ts.Node): string;
  /** The names a module specifier's module exports, as text, or null when
   * it names no module of the program. */
  exportsOf(specifier: ts.Node): string | null;
  /** The source file path a module specifier resolves to, or null when it
   * names no module of the program. Optional for tests; omitting it falls
   * back conservatively on imports. */
  resolveModule?(specifier: ts.Node): string | null;
  /** Whether every declaration of the binding `identifier` names is inside
   * `container`. */
  isLocal(identifier: ts.Identifier, container: ts.Node): boolean;
  /** When `--define` is active, whether any implementation file writes or
   * deletes an environment variable through a computed name. Hashed into
   * the program digest so adding or removing such a write invalidates cached
   * units whose folded conditions depend on it. */
  computedEnvironmentWrite?(): boolean;
  /** The active Node island set and any island module/snapshot globals already
   * allocated before unit lowering. Hashed into the program digest so builds
   * or retry rounds with different islands or `%g.island.*` IDs never replay
   * incompatible units (which would otherwise reference undeclared globals). */
  nodeIslandsKey?(): string;
  /** The lowering options and the project's compiler options this build
   * lowers under, as text (unit-store-key.ts). Hashed into the program
   * digest, so a unit lowered under other options is never applied,
   * whatever key its store was opened with. */
  loweringKey(): string;
  /** Optional per-file proven-facts digest folded into each file's text
   * digest so editing facts for one file invalidates only that file's units. */
  fileFactsKey?(sf: ts.SourceFile): string | null;
  /** Optional per-file init header facts key for `%init.<n>` units: folded
   * into `FileTable.initFacts` so inter-module init changes (async deps,
   * guards, entry wrappers, CJS links) invalidate `%init.<n>` without
   * invalidating the file's ordinary function units. */
  initFactsKey?(sf: ts.SourceFile): string;
  /** Optional precomputed content digests for files outside `files` (e.g.
   * declaration files), keyed by file name. Avoids fetching `.d.ts` ASTs
   * over RPC when the host already knows their digests. */
  otherFileDigests?: ReadonlyMap<string, string>;
  /** Optional precomputed `"<fileName>\n<digest>\n"` lines for files outside
   * `files`, or null to fall back to `program`. */
  otherSourceDigests?(): readonly string[] | null;
  /** Optional precomputed text+facts digests per source file path (avoids
   * re-hashing every file's text when `front-facts` already hashed them). */
  precomputedFileTextDigests?: ReadonlyMap<string, string>;
  /** Optional set of file paths proven unchanged by `front-facts` (`scoped`
   * or `noop`): `UnitReuse.open` reuses their previous `FileTable`, `globalDigest`,
   * and `edges` in O(1) without re-walking ASTs or recomputing declaration
   * facts, extracting `DeclarationNode`s lazily only if a surface change reaches
   * that file. */
  fastReuseUnchanged?: ReadonlySet<string>;
}

/** Unit entries in `directory`, each a file at its name. A file entry that
 * exists is left as it is: its name is the digest of its bytes. */
export function directoryUnitEntries(directory: string): UnitEntries {
  return {
    read: (name) => {
      try {
        return readFileSync(join(directory, name));
      } catch {
        return null;
      }
    },
    write: (name, bytes) => {
      const path = join(directory, name);
      try {
        if (name.startsWith("files/") && existsSync(path)) return;
        mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
        const stage = `${path}.${process.pid}.tmp`;
        writeFileSync(stage, bytes);
        renameSync(stage, path);
        invalidateTrackedPath(path);
      } catch {
        // A failed write only costs the next build its reuse.
      }
    },
  };
}

/** The unit store of the builds with store key `key`, kept in `entries`. */
export function unitStoreOf(entries: UnitEntries, key: string, eager = false): UnitStore {
  const program = `program/${key}`;
  const frontFacts = `front-facts-v1/${key}`;
  return {
    readProgram: () => entries.read(program),
    writeProgram: (bytes) => entries.write(program, bytes),
    // A program entry names its file entries, and its bytes are the
    // storage's: only a digest's spelling reaches the storage as a name.
    readFile: (name) => (/^[0-9a-f]{64}$/.test(name) ? entries.read(`files/${name}`) : null),
    writeFile: (bytes) => {
      const name = createHash("sha256").update(bytes).digest("hex");
      entries.write(`files/${name}`, bytes);
      return name;
    },
    readFrontFacts: () => entries.read(frontFacts),
    writeFrontFacts: (bytes) => entries.write(frontFacts, bytes),
    ...(eager ? { eager: true } : {}),
  };
}

/** A unit store in `directory`: the program entry for `key` under
 * `program/`, file entries by content digest under `files/`. Failing reads
 * are misses and failing writes leave the store as it was. */
export function directoryUnitStore(directory: string, key: string, eager = false): UnitStore {
  return unitStoreOf(directoryUnitEntries(directory), key, eager);
}

/** Whether builds reuse lowered units. On by default: a build with a
 * persistent cache records the units it lowers so the next build can apply
 * them. `SCRIPTC_INCR_LOWERING=0` turns it off and `=1` states it. This is
 * the lowering posture, not whether a store exists: a build with
 * SCRIPTC_NO_CACHE keeps no store but still lowers the same way, so its
 * output matches a cached build's. */
export function unitReuseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["SCRIPTC_INCR_LOWERING"] !== "0";
}

/** Whether every unit whose record would apply lowers again and is checked
 * against it (SCRIPTC_INCR_VERIFY=1). */
export function unitReuseVerify(): boolean {
  return process.env["SCRIPTC_INCR_VERIFY"] === "1";
}

/** The version tags of a program entry and of a file entry. */
const PROGRAM_MAGIC = "scriptc-units-program-6";
const FILE_MAGIC = "scriptc-units-file-6";
/** 4-byte binary header prefix ("SCUP") so legacy text program entries miss
 * immediately on byte 0 without throwing inside IrReader. */
const PROGRAM_BIN_PREFIX = [0x53, 0x43, 0x55, 0x50] as const;

/** Bounded content-addressed resident cache of decoded per-file `StoredUnit`
 * maps keyed by `files/<sha256>` entry name. Stores ONLY plain scalar/string/
 * Uint8Array/JournalEvent summaries (zero `AstNode`/`IrFunction`/`IrModule`
 * references) and evicts FIFO past `RESIDENT_FILE_ENTRIES_MAX`. */
const RESIDENT_FILE_ENTRIES_MAX = 4096;
const residentFileEntries = new Map<string, Map<string, StoredUnit>>();

function residentFileEntryGet(entryName: string): Map<string, StoredUnit> | undefined {
  return residentFileEntries.get(entryName);
}

function residentFileEntrySet(entryName: string, units: Map<string, StoredUnit>): void {
  if (residentFileEntries.has(entryName)) return;
  if (residentFileEntries.size >= RESIDENT_FILE_ENTRIES_MAX) {
    const oldest = residentFileEntries.keys().next();
    if (!oldest.done) residentFileEntries.delete(oldest.value);
  }
  residentFileEntries.set(entryName, units);
}

export function clearUnitReuseResidentCache(): void {
  residentFileEntries.clear();
}

/** A unit's record as an entry holds it, with the files other than the
 * unit's own whose source positions the record holds. The function is in
 * the binary encoding (`bytes`, the record's `fn` null) when every object
 * in it reads back with its own key order, which frontend passes and the
 * IR's text depend on, and in the record's JSON otherwise. */
interface StoredUnit {
  readonly record: UnitRecord;
  readonly files: readonly string[];
  readonly bytes: Buffer | null;
  readonly fnDigest: string | null;
}

/** A recorded unit as an entry holds it. `named` are the files the fields
 * named `file` in its binary function hold (RecordedUnit.files). */
function storedUnit(
  record: UnitRecord,
  named: readonly string[] | null,
  own: string,
  fnDigest: string | null = null,
): StoredUnit {
  const files = positionFiles(record, named, own);
  const fn = record.fn;
  if (fn === null || typeof fn === "string") return { record, files, bytes: null, fnDigest };
  const bytes = Buffer.from(fn.buffer, fn.byteOffset, fn.byteLength);
  return { record: { ...record, fn: null }, files, bytes, fnDigest };
}

/** The record of a stored unit, with its function. */
function storedRecord(unit: StoredUnit): StoredRecord {
  const bytes = unit.bytes;
  const record = unit.record;
  const fnDigest = unit.fnDigest;
  return {
    record,
    fn: () => {
      const fn =
        bytes !== null
          ? decodeFunctionBinary(bytes)
          : record.fn === null
            ? null
            : decodeRecordFunction(record.fn);
      if (fn !== null) {
        markFunctionUnshared(fn);
        if (fnDigest !== null) seedFunctionDigest(fn, fnDigest);
      }
      return fn;
    },
  };
}

/** The files whose source positions `record` holds, other than `own`:
 * those of its JSON function and entries, and `named` for a binary
 * function. */
function positionFiles(record: UnitRecord, named: readonly string[] | null, own: string): string[] {
  const files = new Set<string>();
  if (named !== null) for (const file of named) if (file !== own) files.add(file);
  const scan = (text: string): void => {
    const pattern = /"file":("(?:[^"\\]|\\.)*")/g;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      const file = JSON.parse(match[1]!) as string;
      if (file !== own) files.add(file);
    }
  };
  if (typeof record.fn === "string") scan(record.fn);
  for (const entries of Object.values(record.tables)) for (const entry of entries) scan(entry);
  return [...files].sort();
}

/** A SHA-256 digest of `text`, in hex. */
function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** One declaration of a module's declaration table. */
interface Declaration {
  /** The declaration's kind and name, with an ordinal for repeated ones:
   * the same declaration across builds. */
  readonly key: string;
  /** The names other text refers to it by. */
  readonly names: readonly string[];
  /** Whether it is a class or interface member: other text reaches it only
   * through a value whose type names the owner. */
  readonly member: boolean;
  /** For an interface member, the interface: another surface of the member
   * is another type of its owner. A class's type as lowering sees it is in
   * its header's facts instead. */
  readonly owner: string | null;
  /** Whether the declaration is exported from its module (or comes from a
   * JavaScript file, whose exports are dynamic). */
  readonly exported: boolean;
  /** Digests of its text, its surface and its facts. */
  readonly text: string;
  readonly surface: string;
  readonly facts: string;
  /** The names its text assigns. */
  readonly assigns: readonly string[];
}

/** A site that refers to a module's namespace object: the names that hold
 * or contain it, and a digest of the module's exports. */
interface NamespaceSite {
  readonly key: string;
  readonly names: readonly string[];
  readonly exports: string;
}

/** What a build records about one of the program's own modules. */
interface FileTable {
  readonly path: string;
  readonly text: string;
  /** Digest of inter-module init header facts for `%init.<n>` reuse. */
  readonly initFacts: string;
  /** Digest of statements with global effect in this module. */
  readonly globalDigest: string;
  /** The file entry holding its units' records, or "" when it has none. */
  entry: string;
  readonly declarations: readonly Declaration[];
  readonly namespaces: readonly NamespaceSite[];
  readonly edges: readonly ImportEdge[];
}

/** A declaration of this build's program, for the closure over surfaces:
 * the names it declares, its owner's, and its node. A class or interface
 * header is its statement without the members. */
interface DeclarationNode {
  readonly path: string;
  readonly key: string;
  readonly names: readonly string[];
  readonly member: boolean;
  readonly owner: string | null;
  readonly exported: boolean;
  readonly node: ts.Node;
  readonly header: boolean;
  readonly js: boolean;
}

/** The body of a function-like node whose body other declarations' types
 * cannot see: it declares its return type, or it is a constructor or set
 * accessor. Undefined for other nodes. */
function opaqueBody(node: ts.Node): ts.Node | undefined {
  if (!ts.isFunctionLikeDeclaration(node) || node.body === undefined) return undefined;
  return node.type !== undefined || ts.isConstructorDeclaration(node) || ts.isSetAccessor(node)
    ? node.body
    : undefined;
}

/** The name node of a declaration or member, if it has one. */
function nameNodeOf(node: ts.Node): ts.Node | undefined {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isClassExpression(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isModuleDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isGetAccessor(node) ||
    ts.isSetAccessor(node) ||
    ts.isPropertySignature(node) ||
    ts.isMethodSignatureDeclaration(node)
  )
    return node.name ?? undefined;
  return undefined;
}

/** The kinds the name walks materialize. */
const NAME_KINDS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.Identifier,
  ts.SyntaxKind.PrivateIdentifier,
]);

/** The kinds of string literals. */
const STRING_KINDS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
]);

/** The kinds that write a member: an assignment, an update, a `delete`, and
 * the reflective calls that define or copy one (`Object.defineProperty`). */
const WRITE_KINDS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.BinaryExpression,
  ts.SyntaxKind.PrefixUnaryExpression,
  ts.SyntaxKind.PostfixUnaryExpression,
  ts.SyntaxKind.DeleteExpression,
  ts.SyntaxKind.CallExpression,
]);

/** The operators of assignments. */
const ASSIGNMENTS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

/** The identifier names `node`'s text spells, all of them or only those
 * outside the bodies opaqueBody names. */
function spelledNames(node: ts.Node, surfaceOnly: boolean, out: Set<string>): void {
  if (!surfaceOnly) {
    ts.walkPreorderNodes(
      node,
      (child) => {
        out.add((child as ts.Identifier).text);
      },
      NAME_KINDS,
    );
    return;
  }
  ts.walkPreorderNodes(node, (child) => {
    if (ts.isIdentifier(child) || ts.isPrivateIdentifier(child)) {
      out.add(child.text);
      return undefined;
    }
    const parent = child.parent;
    if (parent !== undefined && opaqueBody(parent) === child) return "skip";
    return undefined;
  });
}

/** The name `assignedNames` reports for a write whose member its source does
 * not spell: a computed key can name any member the program spells, so no
 * record that spells a name is safe from it. */
const ANY_MEMBER = "*";

/** The names `node`'s text writes to outside it: the bindings, properties
 * and elements that its assignments, `++`, `--` and `delete` target, and the
 * members its reflective definitions name (`Object.defineProperty` and
 * friends), but not bindings declared inside `node`. A property write names
 * the property; an element write names what the element's object spells and
 * the member its key names, or ANY_MEMBER when the key expression does not
 * spell one. */
function assignedNames(node: ts.Node, hooks: UnitReuseHooks): string[] {
  const out = new Set<string>();
  const spellsOutside = (expression: ts.Node): void => {
    ts.walkPreorderNodes(
      expression,
      (child) => {
        if (ts.isIdentifier(child)) {
          if (!hooks.isLocal(child, node)) out.add(child.text);
        } else if (ts.isPrivateIdentifier(child)) out.add(child.text);
      },
      NAME_KINDS,
    );
  };
  /** The member a key expression names: a literal names one, and any other
   * expression can name any member. */
  const keyed = (key: ts.Expression | undefined): void => {
    if (key === undefined) return;
    const literal = ts.isParenthesizedExpression(key) ? key.expression : key;
    if (ts.isStringLiteralLike(literal) || ts.isNumericLiteral(literal)) out.add(literal.text);
    else out.add(ANY_MEMBER);
  };
  /** The members a source of properties spells: an object literal's keys, or
   * any member for a value the walk cannot read. */
  const propertiesOf = (source: ts.Expression | undefined): void => {
    if (source === undefined) return;
    if (!ts.isObjectLiteralExpression(source)) {
      out.add(ANY_MEMBER);
      return;
    }
    for (const property of source.properties.nodes) {
      const name = property.name;
      if (ts.isSpreadAssignment(property) || name === undefined) out.add(ANY_MEMBER);
      else if (ts.isComputedPropertyName(name)) keyed(name.expression);
      else if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))
        out.add(name.text);
      else out.add(ANY_MEMBER);
    }
  };
  /** The members a reflective definition writes: `Object.defineProperty` and
   * friends name them in an argument, which no assignment walk sees. The
   * whole-program facts that decide whether a call keeps its native lowering
   * read those definitions (a fetch handle's own members, a built-in
   * member's native readers), so a declaration that gains or loses one must
   * stop the records that spell the member. */
  const defined = (call: ts.CallExpression): void => {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) return;
    const holder = callee.expression.text;
    if ((holder !== "Object" && holder !== "Reflect") || hooks.isLocal(callee.expression, node))
      return;
    const args = call.arguments.nodes;
    switch (callee.name.text) {
      case "defineProperty":
      case "set":
        keyed(args[1]);
        break;
      case "defineProperties":
        propertiesOf(args[1]);
        break;
      case "assign":
        for (const source of args.slice(1)) propertiesOf(source);
        break;
    }
  };
  const written = (target: ts.Node): void => {
    if (ts.isParenthesizedExpression(target)) written(target.expression);
    else if (ts.isIdentifier(target)) {
      if (!hooks.isLocal(target, node)) out.add(target.text);
    } else if (ts.isPropertyAccessExpression(target)) out.add(target.name.text);
    else if (ts.isElementAccessExpression(target)) {
      spellsOutside(target.expression);
      keyed(target.argumentExpression);
    } else if (ts.isObjectLiteralExpression(target)) {
      for (const property of target.properties.nodes) {
        if (ts.isShorthandPropertyAssignment(property)) written(property.name);
        else if (ts.isPropertyAssignment(property)) written(property.initializer);
        else if (ts.isSpreadAssignment(property)) written(property.expression);
      }
    } else if (ts.isArrayLiteralExpression(target)) {
      for (const element of target.elements.nodes)
        written(ts.isSpreadElement(element) ? element.expression : element);
    } else if (ts.isBinaryExpression(target)) written(target.left);
    else spellsOutside(target);
  };
  ts.walkPreorderNodes(
    node,
    (child) => {
      if (ts.isBinaryExpression(child)) {
        if (ASSIGNMENTS.has(child.operatorToken.kind)) written(child.left);
      } else if (ts.isPrefixUnaryExpression(child) || ts.isPostfixUnaryExpression(child)) {
        if (
          child.operator === ts.SyntaxKind.PlusPlusToken ||
          child.operator === ts.SyntaxKind.MinusMinusToken
        )
          written(child.operand);
      } else if (ts.isDeleteExpression(child)) written(child.expression);
      else if (ts.isCallExpression(child)) defined(child);
    },
    WRITE_KINDS,
  );
  return [...out].sort();
}

/** `node`'s text with the bodies opaqueBody names replaced by `{}`. */
function surfaceText(sf: ts.SourceFile, node: ts.Node, js: boolean): string {
  const text = sf.text;
  const start = node.getStart(sf);
  if (js) return text.slice(start, node.end);
  const cuts: [number, number][] = [];
  ts.walkPreorderNodes(node, (child) => {
    const body = child === node ? undefined : opaqueBody(child);
    if (body === undefined) return undefined;
    cuts.push([body.getStart(sf), body.end]);
    return "skip";
  });
  let out = "";
  let at = start;
  for (const [from, to] of cuts) {
    if (from < at) continue;
    out += text.slice(at, from) + "{}";
    at = to;
  }
  return out + text.slice(at, node.end);
}

/** The names a statement declares. A statement without a name (an
 * expression statement, a loop) declares the names it assigns, such as the
 * base of an expando `f.prop = value`; in JavaScript, where such statements
 * also define exports, every name and string it spells. */
function statementNames(statement: ts.Statement, js: boolean, hooks: UnitReuseHooks): string[] {
  const names = declaredNames(statement, js, hooks);
  // A default export also declares the module's `default`, the name a
  // default import holds (Alias), also when it has no name of its own.
  return isDefaultExport(statement) && !names.includes("default") ? [...names, "default"] : names;
}

/** Whether `statement` carries an `export` modifier. */
function hasExportKeyword(statement: ts.Statement): boolean {
  const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
  return modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
}

/** Whether `statement` is its module's default export: `export default`
 * or `export =`. */
function isDefaultExport(statement: ts.Statement): boolean {
  if (ts.isExportAssignment(statement)) return true;
  const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
  return modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword) === true;
}

/** The names `statement` declares (statementNames), apart from `default`. */
function declaredNames(statement: ts.Statement, js: boolean, hooks: UnitReuseHooks): string[] {
  if (ts.isVariableStatement(statement)) {
    const names: string[] = [];
    for (const declaration of statement.declarationList.declarations.nodes) {
      const name = declaration.name;
      if (ts.isIdentifier(name)) names.push(name.text);
      else
        ts.walkPreorderNodes(
          name,
          (child) => {
            names.push((child as ts.Identifier).text);
          },
          NAME_KINDS,
        );
    }
    return names;
  }
  if (ts.isExportDeclaration(statement) || ts.isExportAssignment(statement)) {
    const names = new Set<string>();
    spelledNames(statement, false, names);
    return [...names].sort();
  }
  const name = nameNodeOf(statement);
  if (name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name))) return [name.text];
  if (!js) return assignedNames(statement, hooks);
  const names = new Set<string>();
  spelledNames(statement, false, names);
  ts.walkPreorderNodes(statement, (child) => {
    if (ts.isStringLiteral(child)) names.add(child.text);
    return undefined;
  });
  return [...names].sort();
}

/** Whether a statement of a module changes names outside the module:
 * `declare global`, a module augmentation, or `export * from`. */
function hasGlobalEffect(statement: ts.Statement): boolean {
  if (ts.isModuleDeclaration(statement)) {
    const name = statement.name;
    return !ts.isIdentifier(name) || name.text === "global";
  }
  return ts.isExportDeclaration(statement) && statement.exportClause === undefined;
}

/** The names a class or interface member declares: its name, or the
 * identifiers a computed name spells. */
function memberNames(member: ts.Node): string[] {
  const name = nameNodeOf(member);
  if (name === undefined) return ts.isConstructorDeclaration(member) ? ["constructor"] : [];
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name))
    return [name.text];
  const names = new Set<string>();
  spelledNames(name, false, names);
  if (names.size === 0) names.add(name.getText());
  return [...names].sort();
}

/** The sites in `node` that refer to a module's namespace object: a
 * namespace import or re-export, `import x = require()`, and `import()` and
 * `require()` calls with a string, which `names` stand for. */
function namespaceSites(
  sf: ts.SourceFile,
  statement: ts.Statement,
  names: readonly string[],
  hooks: UnitReuseHooks,
  out: NamespaceSite[],
): void {
  const add = (specifier: ts.Node, holders: readonly string[]): void => {
    const exports = hooks.exportsOf(specifier);
    if (exports === null) return;
    out.push({
      key: `${specifier.getText(sf)}\n${holders.join(",")}`,
      names: holders,
      exports: digestOf(exports),
    });
  };
  if (ts.isImportDeclaration(statement)) {
    const bindings = statement.importClause?.namedBindings;
    if (bindings !== undefined && ts.isNamespaceImport(bindings))
      add(statement.moduleSpecifier, [bindings.name.text]);
    return;
  }
  if (ts.isImportEqualsDeclaration(statement)) {
    const reference = statement.moduleReference;
    if (ts.isExternalModuleReference(reference)) add(reference.expression, [statement.name.text]);
    return;
  }
  if (ts.isExportDeclaration(statement)) {
    const clause = statement.exportClause;
    if (
      clause !== undefined &&
      ts.isNamespaceExport(clause) &&
      statement.moduleSpecifier !== undefined
    )
      add(statement.moduleSpecifier, [clause.name.getText(sf)]);
    return;
  }
  const text = sf.text.slice(statement.pos, statement.end);
  if (!text.includes("import(") && !text.includes("require(")) return;
  ts.walkPreorderNodes(statement, (child) => {
    if (!ts.isCallExpression(child)) return undefined;
    const callee = child.expression;
    const first = child.arguments.nodes[0];
    if (first === undefined || !ts.isStringLiteralLike(first)) return undefined;
    if (
      callee.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(callee) && callee.text === "require")
    )
      add(first, names);
    return undefined;
  });
}

/** A module-scoped name transfer edge: `fromName` in `fromFile` (or any
 * module when `fromFile === null`) reaches `toName` in `toFile`. `fromName`
 * `"*"` stands for any exported name of `fromFile`: with `toName === "*"`
 * it forwards each exported name under its own name (`export * from` or
 * dynamic `import()`/`require()`); with a specific `toName` it taints a
 * namespace binding (`import * as ns`, `export * as ns`, `const m = require(...)`).
 * When `reexport` is true, `toName` is also exported from `toFile`. */
interface ImportEdge {
  readonly fromFile: string | null;
  readonly fromName: string;
  readonly toFile: string;
  readonly toName: string;
  readonly reexport: boolean;
}

/** The import/export edges `statement` creates (ImportEdge). `names` are the
 * names it declares. */
function importEdgesOf(
  sf: ts.SourceFile,
  statement: ts.Statement,
  names: readonly string[],
  exported: boolean,
  hooks: UnitReuseHooks,
  out: ImportEdge[],
): void {
  const toFile = sf.fileName;
  const resolve = (specifier: ts.Node): string | null => hooks.resolveModule?.(specifier) ?? null;
  const add = (
    fromFile: string | null,
    fromName: string,
    toName: string,
    reexport: boolean,
  ): void => {
    out.push({ fromFile, fromName, toFile, toName, reexport });
  };
  if (ts.isImportDeclaration(statement)) {
    const fromFile = resolve(statement.moduleSpecifier);
    const clause = statement.importClause;
    if (clause?.name !== undefined) add(fromFile, "default", clause.name.text, false);
    const bindings = clause?.namedBindings;
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements.nodes)
        add(fromFile, (element.propertyName ?? element.name).text, element.name.text, false);
    } else if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
      add(fromFile, "*", bindings.name.text, false);
    }
    return;
  }
  if (ts.isImportEqualsDeclaration(statement)) {
    const reexport = hasExportKeyword(statement);
    const reference = statement.moduleReference;
    if (ts.isExternalModuleReference(reference))
      add(resolve(reference.expression), "*", statement.name.text, reexport);
    else if (ts.isIdentifier(reference)) add(toFile, reference.text, statement.name.text, reexport);
    else if (ts.isQualifiedName(reference))
      add(null, reference.right.text, statement.name.text, reexport);
    return;
  }
  if (ts.isExportDeclaration(statement)) {
    const fromFile =
      statement.moduleSpecifier !== undefined ? resolve(statement.moduleSpecifier) : toFile;
    const clause = statement.exportClause;
    if (clause === undefined) {
      if (statement.moduleSpecifier !== undefined) add(fromFile, "*", "*", true);
    } else if (ts.isNamedExports(clause)) {
      for (const element of clause.elements.nodes)
        add(fromFile, (element.propertyName ?? element.name).text, element.name.text, true);
    } else if (ts.isNamespaceExport(clause)) {
      add(fromFile, "*", clause.name.getText(sf), true);
    }
    return;
  }
  if (isDefaultExport(statement)) {
    for (const name of names) if (name !== "default") add(toFile, name, "default", true);
  }
  // `const { from: to } = require("...")`, `const { a } = require("...")`,
  // `const m = require("...")`.
  if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations.nodes) {
      const initializer = declaration.initializer;
      if (
        initializer === undefined ||
        !ts.isCallExpression(initializer) ||
        !ts.isIdentifier(initializer.expression) ||
        initializer.expression.text !== "require"
      )
        continue;
      const first = initializer.arguments.nodes[0];
      const fromFile = first !== undefined && ts.isStringLiteralLike(first) ? resolve(first) : null;
      if (ts.isObjectBindingPattern(declaration.name)) {
        for (const element of declaration.name.elements.nodes) {
          if (
            element.propertyName !== undefined &&
            (ts.isIdentifier(element.propertyName) ||
              ts.isStringLiteralLike(element.propertyName)) &&
            ts.isIdentifier(element.name)
          )
            add(fromFile, element.propertyName.text, element.name.text, exported);
          else if (element.propertyName === undefined && ts.isIdentifier(element.name))
            add(fromFile, element.name.text, element.name.text, exported);
        }
      } else if (ts.isIdentifier(declaration.name)) {
        add(fromFile, "*", declaration.name.text, exported);
      }
    }
  }
  // Dynamic `import(...)`, `require(...)`, or inline `import("...").T` types.
  const text = sf.text.slice(statement.pos, statement.end);
  if (text.includes("import(") || text.includes("require(")) {
    ts.walkPreorderNodes(statement, (child) => {
      if (ts.isCallExpression(child)) {
        const callee = child.expression;
        if (
          callee.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(callee) && callee.text === "require")
        ) {
          const first = child.arguments.nodes[0];
          const fromFile =
            first !== undefined && ts.isStringLiteralLike(first) ? resolve(first) : null;
          add(fromFile, "*", "*", false);
        }
      } else if (ts.isImportTypeNode(child)) {
        const arg = child.argument;
        const fromFile =
          ts.isLiteralTypeNode(arg) && ts.isStringLiteralLike(arg.literal)
            ? resolve(arg.literal)
            : null;
        add(fromFile, "*", "*", false);
      }
      return undefined;
    });
  }
}

function computeFileTextDigest(sf: ts.SourceFile, hooks: UnitReuseHooks): string {
  const pre = hooks.precomputedFileTextDigests?.get(sf.fileName);
  if (pre !== undefined) return pre;
  const fileFacts = hooks.fileFactsKey?.(sf) ?? null;
  return fileFacts === null ? digestOf(sf.text) : digestOf(`${sf.text}\0facts:${fileFacts}`);
}

/** Extracts only the `DeclarationNode` list for `sf` (used lazily by
 * `changedNames` if a surface change ever propagates into a fast-reused file). */
function extractFileDeclarationNodes(sf: ts.SourceFile, hooks: UnitReuseHooks): DeclarationNode[] {
  const js = isJsSourceFileName(sf.fileName);
  const nodes: DeclarationNode[] = [];
  const keys = new Set<string>();
  const locallyExported = new Set<string>();
  for (const statement of sf.statements.nodes) {
    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier === undefined &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements.nodes)
        locallyExported.add((element.propertyName ?? element.name).text);
    } else if (ts.isExportAssignment(statement)) {
      spelledNames(statement.expression, false, locallyExported);
    }
  }
  const nextOrdinal = new Map<string, number>();
  const unique = (key: string): string => {
    let ordinal = nextOrdinal.get(key) ?? 0;
    let out = ordinal === 0 ? key : `${key}#${ordinal}`;
    while (keys.has(out)) out = `${key}#${++ordinal}`;
    nextOrdinal.set(key, ordinal + 1);
    keys.add(out);
    return out;
  };
  const module = ts.isExternalModule(sf) || js;
  for (const statement of sf.statements.nodes) {
    if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) continue;
    if (!module || hasGlobalEffect(statement)) continue;
    const names = statementNames(statement, js, hooks);
    const exported =
      js ||
      hasExportKeyword(statement) ||
      isDefaultExport(statement) ||
      ts.isExportDeclaration(statement) ||
      ts.isExportAssignment(statement) ||
      names.some((name) => locallyExported.has(name));
    const kind = String(statement.kind);
    if (ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
      const owner = names[0] ?? "";
      const seeds = ts.isInterfaceDeclaration(statement) ? owner : null;
      for (const member of statement.members.nodes) {
        const declared = memberNames(member);
        const key = unique(`${kind}:${owner}.${declared.join(",")}`);
        nodes.push({
          path: sf.fileName,
          key,
          names: declared,
          member: true,
          owner: seeds,
          exported,
          node: member,
          header: false,
          js,
        });
      }
      const headerKey = unique(`${kind}:${owner}`);
      nodes.push({
        path: sf.fileName,
        key: headerKey,
        names,
        member: false,
        owner: null,
        exported,
        node: statement,
        header: true,
        js,
      });
      continue;
    }
    const key = unique(`${kind}:${names.join(",")}`);
    nodes.push({
      path: sf.fileName,
      key,
      names,
      member: false,
      owner: null,
      exported,
      node: statement,
      header: false,
      js,
    });
  }
  return nodes;
}

/** A module's declaration table, its declarations' nodes, and the text of
 * its statements with global effect. A file that is not a module has global
 * effect as a whole. */
function fileTable(
  sf: ts.SourceFile,
  hooks: UnitReuseHooks,
  previous: FileTable | undefined,
): { table: FileTable; nodes: DeclarationNode[]; edges: ImportEdge[] } {
  // A declaration with the text it had in the previous build writes what it
  // wrote then.
  const before = new Map((previous?.declarations ?? []).map((d) => [d.key, d]));
  const assigns = (key: string, text: string, node: ts.Node): readonly string[] => {
    const then = before.get(key);
    return then !== undefined && then.text === text ? then.assigns : assignedNames(node, hooks);
  };
  const js = isJsSourceFileName(sf.fileName);
  const declarations: Declaration[] = [];
  const namespaces: NamespaceSite[] = [];
  const nodes: DeclarationNode[] = [];
  const edges: ImportEdge[] = [];
  const keys = new Set<string>();
  let global = "";
  // Collect names exported by local `export { a }`, `export { a as b }`, or
  // `export default a` statements in this file so their declarations are
  // marked `exported: true`.
  const locallyExported = new Set<string>();
  for (const statement of sf.statements.nodes) {
    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier === undefined &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements.nodes)
        locallyExported.add((element.propertyName ?? element.name).text);
    } else if (ts.isExportAssignment(statement)) {
      spelledNames(statement.expression, false, locallyExported);
    }
  }
  // The keys only grow, so the ordinal search for a key resumes where its
  // last one ended: many declarations sharing a key probe each ordinal once.
  const nextOrdinal = new Map<string, number>();
  const unique = (key: string): string => {
    let ordinal = nextOrdinal.get(key) ?? 0;
    let out = ordinal === 0 ? key : `${key}#${ordinal}`;
    while (keys.has(out)) out = `${key}#${++ordinal}`;
    nextOrdinal.set(key, ordinal + 1);
    keys.add(out);
    return out;
  };
  const module = ts.isExternalModule(sf) || js;
  for (const statement of sf.statements.nodes) {
    if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) {
      namespaceSites(sf, statement, [], hooks, namespaces);
      importEdgesOf(sf, statement, [], false, hooks, edges);
      continue;
    }
    if (!module || hasGlobalEffect(statement)) {
      if (ts.isExportDeclaration(statement))
        importEdgesOf(sf, statement, [], true, hooks, edges);
      global += sf.text.slice(statement.getStart(sf), statement.end) + "\n";
      continue;
    }
    const names = statementNames(statement, js, hooks);
    const exported =
      js ||
      hasExportKeyword(statement) ||
      isDefaultExport(statement) ||
      ts.isExportDeclaration(statement) ||
      ts.isExportAssignment(statement) ||
      names.some((name) => locallyExported.has(name));
    namespaceSites(sf, statement, names, hooks, namespaces);
    importEdgesOf(sf, statement, names, exported, hooks, edges);
    const kind = String(statement.kind);
    if (ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
      // Each member is a declaration of its own; the rest of the class or
      // interface (its name, type parameters, heritage and modifiers) is the
      // header, named by the class, and holds the class's facts.
      const owner = names[0] ?? "";
      const seeds = ts.isInterfaceDeclaration(statement) ? owner : null;
      for (const member of statement.members.nodes) {
        const declared = memberNames(member);
        const key = unique(`${kind}:${owner}.${declared.join(",")}`);
        const text = digestOf(sf.text.slice(member.getStart(sf), member.end));
        declarations.push({
          key,
          names: declared,
          member: true,
          owner: seeds,
          exported,
          text,
          surface: digestOf(surfaceText(sf, member, js)),
          facts: "",
          assigns: assigns(key, text, member),
        });
        nodes.push({
          path: sf.fileName,
          key,
          names: declared,
          member: true,
          owner: seeds,
          exported,
          node: member,
          header: false,
          js,
        });
      }
      const members = statement.members;
      const header =
        sf.text.slice(statement.getStart(sf), members.pos) +
        sf.text.slice(members.end, statement.end);
      const digest = digestOf(header);
      const headerKey = unique(`${kind}:${owner}`);
      declarations.push({
        key: headerKey,
        names,
        member: false,
        owner: null,
        exported,
        text: digest,
        surface: digest,
        facts: digestOf(hooks.facts(statement)),
        assigns: [],
      });
      nodes.push({
        path: sf.fileName,
        key: headerKey,
        names,
        member: false,
        owner: null,
        exported,
        node: statement,
        header: true,
        js,
      });
      continue;
    }
    const digest = digestOf(sf.text.slice(statement.getStart(sf), statement.end));
    const key = unique(`${kind}:${names.join(",")}`);
    declarations.push({
      key,
      names,
      member: false,
      owner: null,
      exported,
      text: digest,
      surface: js ? digest : digestOf(surfaceText(sf, statement, js)),
      facts: digestOf(hooks.facts(statement)),
      assigns: assigns(key, digest, statement),
    });
    nodes.push({
      path: sf.fileName,
      key,
      names,
      member: false,
      owner: null,
      exported,
      node: statement,
      header: false,
      js,
    });
  }
  const textDigest = computeFileTextDigest(sf, hooks);
  const initFacts = hooks.initFactsKey !== undefined ? digestOf(hooks.initFactsKey(sf)) : "";
  const globalDigest = digestOf(global);
  return {
    table: {
      path: sf.fileName,
      text: textDigest,
      initFacts,
      globalDigest,
      entry: "",
      declarations,
      namespaces,
      edges,
    },
    nodes,
    edges,
  };
}

/** The names a declaration's surface spells: a JavaScript declaration's
 * whole text, a header without its members. */
function surfaceNames(declaration: DeclarationNode): Set<string> {
  const names = new Set<string>();
  if (!declaration.header) {
    spelledNames(declaration.node, !declaration.js, names);
    return names;
  }
  const members = new Set<ts.Node>(
    (declaration.node as ts.ClassDeclaration | ts.InterfaceDeclaration).members.nodes,
  );
  ts.walkPreorderNodes(declaration.node, (child) => {
    if (members.has(child)) return "skip";
    if (ts.isIdentifier(child) || ts.isPrivateIdentifier(child)) names.add(child.text);
    return undefined;
  });
  return names;
}

/** What a build with a unit store did with its units. */
export interface UnitReuseCounts {
  /** Units that took the record an earlier build stored. */
  readonly applied: number;
  /** Units this build lowered. */
  readonly lowered: number;
}

/** What a build knows about the units it lowers, and what it writes. */
export class UnitReuse {
  /** Whether this build records its units. A build that finds no program
   * entry, the first one into a cache, records none: it lowers as a build
   * without reuse does and writes only the declaration tables, so that
   * recording costs the next build instead. */
  readonly records: boolean;
  /** The previous build's tables by path, when its program digest matches. */
  private readonly previous: Map<string, FileTable> | null;
  /** Module-scoped changed names per file path. */
  private readonly changedByFile: Map<string, Set<string>>;
  /** Program-wide changed names (non-local writes, exported/escaping members,
   * JS/CJS declarations, unresolved imports). */
  private readonly changedGlobal: Set<string>;
  /** The decoded file entries by path. */
  private readonly decoded = new Map<string, Map<string, StoredUnit> | null>();
  /** The records this build made or applied, by file path, in unit order. */
  private readonly written = new Map<string, Map<string, StoredUnit>>();
  /** Files whose units this build lowered. */
  private readonly rewritten = new Set<string>();
  /** The emitted-function names this build lowered rather than applied. */
  private readonly lowered = new Set<string>();
  /** Counts, and the time opening (tables and changed names) and finishing
   * (writing entries) took, in milliseconds. */
  readonly stats = {
    candidates: 0,
    hits: 0,
    misses: 0,
    changedNames: 0,
    openMs: 0,
    readMs: 0,
    finishMs: 0,
    /** Functions this build stored in the binary encoding, and as JSON, and
     * the time making their units' entries took. */
    binary: 0,
    json: 0,
    storeMs: 0,
  };

  private constructor(
    private readonly store: UnitStore,
    private readonly program: string,
    private readonly tables: Map<string, FileTable>,
    previous: { program: string; tables: Map<string, FileTable> } | null,
    nodes: readonly DeclarationNode[],
    edges: readonly ImportEdge[],
    lazyNodesOf?: (file: string) => readonly DeclarationNode[],
  ) {
    this.previous = previous !== null && previous.program === program ? previous.tables : null;
    // A build that finds the program entry records its units, so the next
    // build can apply them. The first build into a cache writes only the
    // declaration tables: it lowers as a build without reuse does and leaves
    // recording to the build after it.
    this.records = previous !== null || store.eager === true;
    const computed =
      this.previous === null
        ? { byFile: new Map<string, Set<string>>(), global: new Set<string>() }
        : changedNames(this.previous, tables, nodes, edges, lazyNodesOf);
    this.changedByFile = computed.byFile;
    this.changedGlobal = computed.global;
    let totalChanged = this.changedGlobal.size;
    for (const set of this.changedByFile.values()) totalChanged += set.size;
    this.stats.changedNames = totalChanged;
  }

  /** Opens reuse for a build of `files`, the program's own modules in
   * module order, within `program`. */
  static open(
    store: UnitStore,
    program: ts.Program,
    files: readonly ts.SourceFile[],
    hooks: UnitReuseHooks,
  ): UnitReuse {
    const started = performance.now();
    const own = new Set(files);
    const tables = new Map<string, FileTable>();
    const nodes: DeclarationNode[] = [];
    const edges: ImportEdge[] = [];
    const previous = readProgram(store);
    const digest = createHash("sha256").update(
      `${PROGRAM_MAGIC}\n${IR_VERSION}\n${IR_CODEC_LAYOUT}\n`,
    );
    if (hooks.computedEnvironmentWrite !== undefined) {
      digest.update(`computedEnvWrite=${hooks.computedEnvironmentWrite() ? "1" : "0"}\n`);
    }
    if (hooks.nodeIslandsKey !== undefined) {
      digest.update(`nodeIslands=${hooks.nodeIslandsKey()}\n`);
    }
    digest.update(`lowering=${hooks.loweringKey()}\n`);
    const fastReuse = hooks.fastReuseUnchanged;
    const fastReusedSf = new Map<string, ts.SourceFile>();
    for (const sf of files) {
      const prevTable = previous?.tables.get(sf.fileName);
      if (
        prevTable !== undefined &&
        fastReuse !== undefined &&
        fastReuse.has(sf.fileName)
      ) {
        const nowText = computeFileTextDigest(sf, hooks);
        if (nowText === prevTable.text) {
          const initFacts =
            hooks.initFactsKey !== undefined ? digestOf(hooks.initFactsKey(sf)) : "";
          const reusedTable: FileTable = {
            path: sf.fileName,
            text: nowText,
            initFacts,
            globalDigest: prevTable.globalDigest,
            entry: "",
            declarations: prevTable.declarations,
            namespaces: prevTable.namespaces,
            edges: prevTable.edges,
          };
          tables.set(sf.fileName, reusedTable);
          for (let ei = 0; ei < prevTable.edges.length; ei++) edges.push(prevTable.edges[ei]!);
          digest.update(`${sf.fileName}\n${prevTable.globalDigest}\n`);
          fastReusedSf.set(sf.fileName, sf);
          continue;
        }
      }
      const file = fileTable(sf, hooks, prevTable);
      tables.set(sf.fileName, file.table);
      for (const node of file.nodes) nodes.push(node);
      for (const edge of file.edges) edges.push(edge);
      digest.update(`${sf.fileName}\n${file.table.globalDigest}\n`);
    }
    const lazyNodesCache = new Map<string, readonly DeclarationNode[]>();
    const lazyNodesOf =
      fastReusedSf.size === 0
        ? undefined
        : (filePath: string): readonly DeclarationNode[] => {
            const cached = lazyNodesCache.get(filePath);
            if (cached !== undefined) return cached;
            const sf = fastReusedSf.get(filePath);
            if (sf === undefined) return [];
            const extracted = extractFileDeclarationNodes(sf, hooks);
            lazyNodesCache.set(filePath, extracted);
            return extracted;
          };
    let others: string[];
    const precomputedOthers = hooks.otherSourceDigests?.() ?? null;
    if (precomputedOthers !== null) {
      others = [...precomputedOthers].sort();
    } else {
      const ownNames = new Set(files.map((sf) => sf.fileName));
      const suppliedDigests = hooks.otherFileDigests ?? program.fileDigests;
      const canUseNames =
        typeof program.getSourceFileNames === "function" &&
        (suppliedDigests !== undefined || program.hasSourceTextHost === true);
      if (canUseNames) {
        others = [];
        for (const name of program.getSourceFileNames()) {
          if (ownNames.has(name)) continue;
          const pre = suppliedDigests?.get(name);
          if (pre !== undefined) {
            others.push(`${name}\n${pre}\n`);
            continue;
          }
          const text =
            program.hasSourceTextHost === true
              ? (program.getSourceText(name) ?? program.getSourceFile(name)?.text)
              : program.getSourceFile(name)?.text;
          if (text !== undefined) others.push(`${name}\n${digestOf(text)}\n`);
        }
        others.sort();
      } else {
        others = program
          .getSourceFiles()
          .filter((sf) => !own.has(sf))
          .map((sf) => `${sf.fileName}\n${digestOf(sf.text)}\n`)
          .sort();
      }
    }
    for (const other of others) digest.update(other);
    const reuse = new UnitReuse(
      store,
      digest.digest("hex"),
      tables,
      previous,
      nodes,
      edges,
      lazyNodesOf,
    );
    reuse.stats.openMs = performance.now() - started;
    return reuse;
  }

  /** The stored record of unit `name`, whose text is `source` in `file`
   * inside the declarations `owners`, when the unit can apply it. */
  candidate(
    name: string,
    file: string,
    source: ts.Node | null,
    owners: readonly ts.Node[],
    extraDecls?: readonly { readonly file: string | null; readonly name: string }[],
  ): StoredRecord | null {
    if (this.previous === null || source === null) return null;
    const before = this.previous.get(file);
    const now = this.tables.get(file);
    if (
      before === undefined ||
      now === undefined ||
      before.text !== now.text ||
      before.entry === "" ||
      (name.startsWith("%init.") && before.initFacts !== now.initFacts)
    )
      return null;
    let units = this.decoded.get(file);
    if (units === undefined) {
      const resident = residentFileEntryGet(before.entry);
      if (resident !== undefined) {
        units = resident;
      } else {
        const started = performance.now();
        units = readFileEntry(this.store, before.entry);
        this.stats.readMs += performance.now() - started;
        if (units !== null) residentFileEntrySet(before.entry, units);
      }
      this.decoded.set(file, units);
    }
    const stored = units?.get(name);
    if (stored === undefined) return null;
    this.stats.candidates++;
    for (const other of stored.files) {
      const then = this.previous.get(other);
      if (then === undefined || then.text !== this.tables.get(other)?.text) return null;
    }
    const fileChanged = this.changedByFile.get(file);
    if (this.changedGlobal.size > 0 || (fileChanged !== undefined && fileChanged.size > 0)) {
      const names = new Set<string>();
      spelledNames(source, false, names);
      // A string can name a member too (`value["name"]`, `keyof` types).
      ts.walkPreorderNodes(
        source,
        (child) => {
          names.add((child as ts.StringLiteral).text);
        },
        STRING_KINDS,
      );
      for (const owner of owners) {
        const ownerName = nameNodeOf(owner);
        if (ownerName !== undefined && ts.isIdentifier(ownerName)) names.add(ownerName.text);
      }
      // A fetch handle's own-property census (handle-properties.ts) decides
      // how its members lower, and a write under a key the source does not
      // spell can name any of them: a record that reads one must not keep
      // its native call once such a write appears or goes.
      if (this.changedGlobal.has(ANY_MEMBER))
        for (const spelled of names) if (RESPONSE_OWN_MEMBERS.has(spelled)) return null;
      if (this.changedGlobal.size > 0)
        for (const spelled of names) if (this.changedGlobal.has(spelled)) return null;
      if (fileChanged !== undefined && fileChanged.size > 0)
        for (const spelled of names) if (fileChanged.has(spelled)) return null;
    }
    if (extraDecls !== undefined) {
      for (let i = 0; i < extraDecls.length; i++) {
        const dep = extraDecls[i]!;
        if (this.changedGlobal.has(dep.name)) return null;
        if (fileChanged !== undefined && fileChanged.has(dep.name)) return null;
        if (dep.file !== null && this.changedByFile.get(dep.file)?.has(dep.name) === true)
          return null;
      }
    }
    return storedRecord(stored);
  }

  /** Notes the record a unit of `file` lowered to, with the files its
   * binary function names (RecordedUnit.files), or the stored record it
   * applied (`applied`). A unit without a record is noted with null. */
  note(
    name: string,
    file: string,
    record: UnitRecord | null,
    applied: boolean,
    files: readonly string[] | null,
    fnDigest: string | null = null,
  ): void {
    let units = this.written.get(file);
    if (units === undefined) {
      units = new Map();
      this.written.set(file, units);
    }
    if (record !== null) {
      let unit = applied ? this.decoded.get(file)?.get(name) : undefined;
      if (unit === undefined) {
        const started = performance.now();
        unit = storedUnit(record, files, file, fnDigest);
        this.stats.storeMs += performance.now() - started;
        if (unit.bytes !== null) this.stats.binary++;
        else if (unit.record.fn !== null) this.stats.json++;
      }
      units.set(name, unit);
    }
    if (applied) this.stats.hits++;
    else {
      this.stats.misses++;
      this.rewritten.add(file);
      this.lowered.add(name);
    }
  }

  /** Notes a unit with no source file of its own: a class expression's
   * constructor or method, or a declaration registered while lowering. Its
   * body is lowered or applied like any unit's, but no file entry holds it,
   * so it joins `changedUnits` without a record. */
  noteUnfiled(name: string, applied: boolean): void {
    if (applied) this.stats.hits++;
    else {
      this.stats.misses++;
      this.lowered.add(name);
    }
  }

  /** The emitted-function names this build lowered, sorted. A builder that
   * consumes per-unit caches keys them by this set instead of hashing every
   * function's IR. */
  changedUnits(): string[] {
    return [...this.lowered].sort();
  }

  /** Whether this build has a matching previous program entry (unit records can apply). */
  hasPreviousProgram(): boolean {
    return this.previous !== null;
  }

  /** Whether any program-wide changed name exists (meaning unchanged files may miss reuse). */
  hasGlobalChangedNames(): boolean {
    return this.changedGlobal.size > 0;
  }

  /** Files that have module-scoped changed names (or text/initFacts changes). */
  filesWithPotentialMisses(): Set<string> {
    const out = new Set<string>();
    if (this.previous === null) {
      for (const path of this.tables.keys()) out.add(path);
      return out;
    }
    for (const [path, table] of this.tables) {
      const before = this.previous.get(path);
      if (
        before === undefined ||
        before.text !== table.text ||
        before.entry === "" ||
        before.initFacts !== table.initFacts
      ) {
        out.add(path);
      }
    }
    for (const [path, names] of this.changedByFile) {
      if (names.size > 0) out.add(path);
    }
    return out;
  }

  /** How many units applied a stored record, and how many this build
   * lowered. */
  counts(): UnitReuseCounts {
    return { applied: this.stats.hits, lowered: this.stats.misses };
  }

  /** Writes the file entries of files whose units changed and the program
   * entry. A file none of whose units this build lowered or applied keeps
   * no entry. */
  finish(): void {
    const started = performance.now();
    for (const [path, table] of this.tables) {
      const units = this.written.get(path);
      if (units === undefined || units.size === 0) continue;
      const before = this.previous?.get(path);
      const unchanged =
        before !== undefined &&
        before.text === table.text &&
        before.entry !== "" &&
        !this.rewritten.has(path) &&
        this.decoded.get(path)?.size === units.size;
      if (unchanged) {
        table.entry = before.entry;
      } else {
        const entryName = this.store.writeFile(encodeFileEntry(units));
        table.entry = entryName;
        residentFileEntrySet(entryName, units);
      }
    }
    this.store.writeProgram(encodeProgramEntry(this.program, this.tables));
    this.stats.finishMs = performance.now() - started;
    if (process.env["SCRIPTC_TIMING"] === "1") {
      console.error(`scriptc unit-reuse ${JSON.stringify(this.stats)}`);
    }
  }
}

/** Extracts the enclosing class/interface name from a member declaration key
 * (`<kind>:<owner>.<members>`). */
function ownerNameOfMemberKey(key: string): string {
  const colon = key.indexOf(":");
  if (colon < 0) return "";
  const dot = key.indexOf(".", colon + 1);
  return dot < 0 ? "" : key.slice(colon + 1, dot);
}

/** The module-scoped changed names of a build (see the comment at the top)
 * from the previous build's tables and this build's. Non-local writes,
 * exported/escaping class & interface members, JS/CJS declarations, and
 * unresolved imports fall back conservatively to `global`. */
function changedNames(
  before: Map<string, FileTable>,
  now: Map<string, FileTable>,
  nodes: readonly DeclarationNode[],
  edges: readonly ImportEdge[],
  lazyNodesOf?: (file: string) => readonly DeclarationNode[],
): { byFile: Map<string, Set<string>>; global: Set<string> } {
  const surfacesByFile = new Map<string, Set<string>>();
  const directByFile = new Map<string, Set<string>>();
  const exportedSurfacesByFile = new Map<string, Set<string>>();
  const exportedDirectByFile = new Map<string, Set<string>>();
  const globalSurfaces = new Set<string>();
  const globalDirect = new Set<string>();

  const addTo = (map: Map<string, Set<string>>, file: string, name: string): boolean => {
    let set = map.get(file);
    if (set === undefined) {
      set = new Set();
      map.set(file, set);
    }
    if (set.has(name)) return false;
    set.add(name);
    return true;
  };
  const addGlobal = (set: Set<string>, name: string): boolean => {
    if (set.has(name)) return false;
    set.add(name);
    return true;
  };
  const addSurface = (file: string, name: string, exported: boolean, js: boolean): boolean => {
    let grew = addTo(surfacesByFile, file, name);
    if (exported || js) {
      if (addTo(exportedSurfacesByFile, file, name)) grew = true;
    }
    if (js) {
      if (addGlobal(globalSurfaces, name)) grew = true;
    }
    return grew;
  };
  const addDirect = (file: string, name: string, exported: boolean, js: boolean): boolean => {
    let grew = addTo(directByFile, file, name);
    if (exported || js) {
      if (addTo(exportedDirectByFile, file, name)) grew = true;
    }
    if (js) {
      if (addGlobal(globalDirect, name)) grew = true;
    }
    return grew;
  };

  const nodesByFile = new Map<string, DeclarationNode[]>();
  const pendingByFile = new Map<
    string,
    { declaration: DeclarationNode; spells: Set<string> | null }[]
  >();
  for (const decl of nodes) {
    let fileNodes = nodesByFile.get(decl.path);
    if (fileNodes === undefined) {
      fileNodes = [];
      nodesByFile.set(decl.path, fileNodes);
    }
    fileNodes.push(decl);
    let pending = pendingByFile.get(decl.path);
    if (pending === undefined) {
      pending = [];
      pendingByFile.set(decl.path, pending);
    }
    pending.push({ declaration: decl, spells: null });
  }

  const lazyLoadedFiles = new Set<string>();
  const ensurePendingFor = (file: string): void => {
    if (lazyNodesOf === undefined || lazyLoadedFiles.has(file)) return;
    lazyLoadedFiles.add(file);
    const extracted = lazyNodesOf(file);
    if (extracted.length === 0) return;
    let fileNodes = nodesByFile.get(file);
    if (fileNodes === undefined) {
      fileNodes = [];
      nodesByFile.set(file, fileNodes);
    }
    let pending = pendingByFile.get(file);
    if (pending === undefined) {
      pending = [];
      pendingByFile.set(file, pending);
    }
    for (let i = 0; i < extracted.length; i++) {
      const decl = extracted[i]!;
      fileNodes.push(decl);
      pending.push({ declaration: decl, spells: null });
    }
  };

  // Lazy per-file reachability from exported declarations (full bodies, not
  // just surfaces) to decide whether a non-exported class/interface escapes
  // its module.
  const escapingByFile = new Map<string, Set<string>>();
  const memberEscapes = (file: string, ownerName: string): boolean => {
    if (ownerName === "") return true;
    ensurePendingFor(file);
    let reached = escapingByFile.get(file);
    if (reached === undefined) {
      reached = new Set<string>();
      const fileNodes = nodesByFile.get(file) ?? [];
      const locals: { names: readonly string[]; node: ts.Node }[] = [];
      for (const decl of fileNodes) {
        if (decl.member) continue;
        if (decl.exported) spelledNames(decl.node, false, reached);
        else locals.push({ names: decl.names, node: decl.node });
      }
      for (let grew = true; grew; ) {
        grew = false;
        for (let i = 0; i < locals.length; i++) {
          const local = locals[i]!;
          if (!local.names.some((n) => reached!.has(n))) continue;
          const beforeSize = reached.size;
          spelledNames(local.node, false, reached);
          locals[i] = locals[locals.length - 1]!;
          locals.pop();
          i--;
          if (reached.size > beforeSize) grew = true;
        }
      }
      escapingByFile.set(file, reached);
    }
    return reached.has(ownerName);
  };

  // Text reaches a member through a value whose type names its owner, so a
  // member with another type stops the units that spell it, and an
  // interface's member gives the interface another type. A class's own type
  // changes with its header's facts.
  const typeChanged = (
    file: string,
    declaration: {
      readonly key: string;
      readonly names: readonly string[];
      readonly member: boolean;
      readonly owner: string | null;
    },
    exported: boolean,
    js: boolean,
  ): boolean => {
    let grew = false;
    if (declaration.member) {
      const escapes = exported || js || memberEscapes(file, ownerNameOfMemberKey(declaration.key));
      for (const name of declaration.names) {
        if (addDirect(file, name, exported, js)) grew = true;
        if (escapes && addGlobal(globalDirect, name)) grew = true;
      }
    } else {
      for (const name of declaration.names) {
        if (addSurface(file, name, exported, js)) grew = true;
      }
    }
    if (declaration.owner !== null) {
      if (addSurface(file, declaration.owner, exported, js)) grew = true;
    }
    return grew;
  };

  const compare = (
    path: string,
    from: FileTable | undefined,
    to: FileTable | undefined,
  ): void => {
    const js = isJsSourceFileName(path);
    const old = new Map((from?.declarations ?? []).map((d) => [d.key, d]));
    const seen = new Set<string>();
    for (const declaration of to?.declarations ?? []) {
      seen.add(declaration.key);
      const previous = old.get(declaration.key);
      const isExported = declaration.exported || previous?.exported === true;
      if (
        previous === undefined ||
        previous.surface !== declaration.surface ||
        previous.facts !== declaration.facts ||
        previous.exported !== declaration.exported
      ) {
        typeChanged(path, declaration, isExported, js);
      } else if (previous.text !== declaration.text) {
        if (declaration.member) {
          const escapes =
            isExported || js || memberEscapes(path, ownerNameOfMemberKey(declaration.key));
          for (const name of declaration.names) {
            addDirect(path, name, isExported, js);
            if (escapes) globalDirect.add(name);
          }
        } else {
          for (const name of declaration.names) addDirect(path, name, isExported, js);
        }
      } else continue;
      for (const name of declaration.assigns) globalDirect.add(name);
      for (const name of previous?.assigns ?? []) globalDirect.add(name);
    }
    for (const declaration of from?.declarations ?? [])
      if (!seen.has(declaration.key)) {
        typeChanged(path, declaration, declaration.exported, js);
        for (const name of declaration.assigns) globalDirect.add(name);
      }
    const sites = new Map((from?.namespaces ?? []).map((site) => [site.key, site.exports]));
    for (const site of to?.namespaces ?? [])
      if (sites.get(site.key) !== site.exports)
        for (const name of site.names) addSurface(path, name, false, js);
  };
  for (const [path, table] of now) compare(path, before.get(path), table);
  for (const [path, table] of before) if (!now.has(path)) compare(path, table, undefined);

  const anyExportedHas = (
    exportedMap: Map<string, Set<string>>,
    globalSet: Set<string>,
    name: string,
  ): boolean => {
    if (globalSet.has(name)) return true;
    for (const set of exportedMap.values()) if (set.has(name)) return true;
    return false;
  };

  // Propagate changed names across resolved module import/export edges.
  const follow = (): boolean => {
    let grew = false;
    for (const edge of edges) {
      const toJs = isJsSourceFileName(edge.toFile);
      if (edge.fromFile === null) {
        // Unresolved specifier: fall back conservatively to global.
        if (edge.fromName === "*") {
          if (edge.toName === "*") {
            for (const set of exportedSurfacesByFile.values())
              for (const name of set) {
                if (addSurface(edge.toFile, name, edge.reexport, true)) grew = true;
              }
            for (const set of exportedDirectByFile.values())
              for (const name of set) {
                if (addDirect(edge.toFile, name, edge.reexport, true)) grew = true;
              }
          } else {
            if (globalSurfaces.size > 0 || exportedSurfacesByFile.size > 0) {
              if (addSurface(edge.toFile, edge.toName, edge.reexport, true)) grew = true;
            }
            if (globalDirect.size > 0 || exportedDirectByFile.size > 0) {
              if (addDirect(edge.toFile, edge.toName, edge.reexport, true)) grew = true;
            }
          }
        } else {
          if (anyExportedHas(exportedSurfacesByFile, globalSurfaces, edge.fromName)) {
            if (addSurface(edge.toFile, edge.toName, edge.reexport, true)) grew = true;
          }
          if (anyExportedHas(exportedDirectByFile, globalDirect, edge.fromName)) {
            if (addDirect(edge.toFile, edge.toName, edge.reexport, true)) grew = true;
          }
        }
        continue;
      }
      const isLocalEdge = edge.fromFile === edge.toFile;
      const srcSurfaces = isLocalEdge
        ? surfacesByFile.get(edge.fromFile)
        : exportedSurfacesByFile.get(edge.fromFile);
      const srcDirect = isLocalEdge
        ? directByFile.get(edge.fromFile)
        : exportedDirectByFile.get(edge.fromFile);
      if (edge.fromName === "*") {
        if (edge.toName === "*") {
          if (srcSurfaces !== undefined)
            for (const name of srcSurfaces) {
              if (addSurface(edge.toFile, name, edge.reexport, toJs)) grew = true;
            }
          if (srcDirect !== undefined)
            for (const name of srcDirect) {
              if (addDirect(edge.toFile, name, edge.reexport, toJs)) grew = true;
            }
        } else {
          if (srcSurfaces !== undefined && srcSurfaces.size > 0) {
            if (addSurface(edge.toFile, edge.toName, edge.reexport, toJs)) grew = true;
          }
          if (srcDirect !== undefined && srcDirect.size > 0) {
            if (addDirect(edge.toFile, edge.toName, edge.reexport, toJs)) grew = true;
          }
        }
      } else {
        if (srcSurfaces?.has(edge.fromName) || globalSurfaces.has(edge.fromName)) {
          if (addSurface(edge.toFile, edge.toName, edge.reexport, toJs)) grew = true;
          if (edge.reexport && globalSurfaces.has(edge.fromName)) {
            if (addGlobal(globalSurfaces, edge.toName)) grew = true;
          }
        }
        if (srcDirect?.has(edge.fromName) || globalDirect.has(edge.fromName)) {
          if (addDirect(edge.toFile, edge.toName, edge.reexport, toJs)) grew = true;
          if (edge.reexport && globalDirect.has(edge.fromName)) {
            if (addGlobal(globalDirect, edge.toName)) grew = true;
          }
        }
      }
    }
    return grew;
  };

  for (let grew = true; grew; ) {
    grew = follow();
    const filesToVisit: Iterable<string> =
      globalSurfaces.size > 0 ? now.keys() : surfacesByFile.keys();
    for (const file of filesToVisit) {
      ensurePendingFor(file);
      const pending = pendingByFile.get(file);
      if (pending === undefined || pending.length === 0) continue;
      const fileSurfaces = surfacesByFile.get(file);
      if (globalSurfaces.size === 0 && (fileSurfaces === undefined || fileSurfaces.size === 0))
        continue;
      // A declaration whose surface spells a changed name in this file (or a
      // global surface-changed name) can have another type now (typeChanged);
      // repeat until no surface or import edge adds a name.
      for (let index = 0; index < pending.length; index++) {
        const entry = pending[index]!;
        const spells = (entry.spells ??= surfaceNames(entry.declaration));
        let hit = false;
        if (fileSurfaces !== undefined) {
          for (const name of spells)
            if (fileSurfaces.has(name)) {
              hit = true;
              break;
            }
        }
        if (!hit && globalSurfaces.size > 0) {
          for (const name of spells)
            if (globalSurfaces.has(name)) {
              hit = true;
              break;
            }
        }
        if (!hit) continue;
        const decl = entry.declaration;
        typeChanged(decl.path, decl, decl.exported, decl.js);
        // Each declaration joins once.
        pending[index] = pending[pending.length - 1]!;
        pending.pop();
        index--;
        grew = true;
      }
    }
  }

  const global = new Set<string>(globalSurfaces);
  for (const name of globalDirect) global.add(name);
  const byFile = new Map<string, Set<string>>();
  for (const [file, set] of surfacesByFile) {
    if (set.size > 0) byFile.set(file, new Set(set));
  }
  for (const [file, set] of directByFile) {
    if (set.size === 0) continue;
    let out = byFile.get(file);
    if (out === undefined) {
      out = new Set();
      byFile.set(file, out);
    }
    for (const name of set) out.add(name);
  }
  return { byFile, global };
}

function writeStrList(w: IrWriter, values: readonly string[]): void {
  w.length(values.length);
  for (let i = 0; i < values.length; i++) w.str(values[i]!);
}

function readStrList(r: IrReader): string[] {
  const count = r.length();
  const out = new Array<string>(count);
  for (let i = 0; i < count; i++) out[i] = r.str();
  return out;
}

const JOURNAL_EVENT_KINDS: readonly JournalEvent["kind"][] = [
  "edge",
  "superConstructorEdge",
  "virtualEdge",
  "functionDemand",
  "classDemand",
  "statement",
  "failedStatement",
  "flag",
];

function eventKindByte(kind: JournalEvent["kind"]): number {
  switch (kind) {
    case "edge":
      return 0;
    case "superConstructorEdge":
      return 1;
    case "virtualEdge":
      return 2;
    case "functionDemand":
      return 3;
    case "classDemand":
      return 4;
    case "statement":
      return 5;
    case "failedStatement":
      return 6;
    case "flag":
      return 7;
  }
}

function encodeProgramEntry(program: string, tables: Map<string, FileTable>): Uint8Array {
  const w = new IrWriter();
  for (let i = 0; i < PROGRAM_BIN_PREFIX.length; i++) w.byte(PROGRAM_BIN_PREFIX[i]!);
  w.str(PROGRAM_MAGIC);
  w.str(program);
  w.length(tables.size);
  for (const table of tables.values()) {
    w.str(table.path);
    w.str(table.text);
    w.str(table.initFacts);
    w.str(table.globalDigest);
    w.str(table.entry);
    w.length(table.declarations.length);
    for (let i = 0; i < table.declarations.length; i++) {
      const d = table.declarations[i]!;
      w.str(d.key);
      writeStrList(w, d.names);
      w.bool(d.member);
      if (d.owner === null) w.byte(0);
      else {
        w.byte(1);
        w.str(d.owner);
      }
      w.bool(d.exported);
      w.str(d.text);
      w.str(d.surface);
      w.str(d.facts);
      writeStrList(w, d.assigns);
    }
    w.length(table.namespaces.length);
    for (let i = 0; i < table.namespaces.length; i++) {
      const ns = table.namespaces[i]!;
      w.str(ns.key);
      writeStrList(w, ns.names);
      w.str(ns.exports);
    }
    w.length(table.edges.length);
    for (let i = 0; i < table.edges.length; i++) {
      const edge = table.edges[i]!;
      if (edge.fromFile === null) w.byte(0);
      else {
        w.byte(1);
        w.str(edge.fromFile);
      }
      w.str(edge.fromName);
      w.str(edge.toFile);
      w.str(edge.toName);
      w.bool(edge.reexport);
    }
  }
  return w.finish();
}

function readProgram(store: UnitStore): { program: string; tables: Map<string, FileTable> } | null {
  const bytes = store.readProgram();
  if (bytes === null || bytes.length < PROGRAM_BIN_PREFIX.length) return null;
  for (let i = 0; i < PROGRAM_BIN_PREFIX.length; i++) {
    if (bytes[i] !== PROGRAM_BIN_PREFIX[i]) return null;
  }
  try {
    const buf = Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const r = new IrReader(buf);
    for (let i = 0; i < PROGRAM_BIN_PREFIX.length; i++) r.byte();
    if (r.str() !== PROGRAM_MAGIC) return null;
    const program = r.str();
    const tableCount = r.length();
    const tables = new Map<string, FileTable>();
    for (let t = 0; t < tableCount; t++) {
      const path = r.str();
      const text = r.str();
      const initFacts = r.str();
      const globalDigest = r.str();
      const entry = r.str();
      const declCount = r.length();
      const declarations = new Array<Declaration>(declCount);
      for (let i = 0; i < declCount; i++) {
        const key = r.str();
        const names = readStrList(r);
        const member = r.bool();
        const owner = r.byte() === 0 ? null : r.str();
        const exported = r.bool();
        const declText = r.str();
        const surface = r.str();
        const facts = r.str();
        const assigns = readStrList(r);
        declarations[i] = {
          key,
          names,
          member,
          owner,
          exported,
          text: declText,
          surface,
          facts,
          assigns,
        };
      }
      const nsCount = r.length();
      const namespaces = new Array<NamespaceSite>(nsCount);
      for (let i = 0; i < nsCount; i++) {
        const key = r.str();
        const names = readStrList(r);
        const exports = r.str();
        namespaces[i] = { key, names, exports };
      }
      const edgeCount = r.length();
      const edges = new Array<ImportEdge>(edgeCount);
      for (let i = 0; i < edgeCount; i++) {
        const fromFile = r.byte() === 0 ? null : r.str();
        const fromName = r.str();
        const toFile = r.str();
        const toName = r.str();
        const reexport = r.bool();
        edges[i] = { fromFile, fromName, toFile, toName, reexport };
      }
      tables.set(path, {
        path,
        text,
        initFacts,
        globalDigest,
        entry,
        declarations,
        namespaces,
        edges,
      });
    }
    return r.done() ? { program, tables } : null;
  } catch {
    // An unreadable entry is a miss.
    return null;
  }
}

/** A file entry: per stored unit, its statically-typed `UnitRecord`, referenced
 * `files`, and optional binary function `bytes`, encoded directly with
 * `IrWriter` (zero JSON.stringify/JSON.parse). */
function encodeFileEntry(units: Map<string, StoredUnit>): Uint8Array {
  const w = new IrWriter();
  w.str(FILE_MAGIC);
  w.length(units.size);
  for (const unit of units.values()) {
    const rec = unit.record;
    w.str(rec.name);
    if (typeof rec.fn === "string") {
      w.byte(1);
      w.str(rec.fn);
    } else {
      w.byte(0);
    }
    w.bool(rec.poisoned);
    w.length(rec.events.length);
    for (let i = 0; i < rec.events.length; i++) {
      const ev = rec.events[i]!;
      w.byte(eventKindByte(ev.kind));
      w.str(ev.name);
      if (ev.detail === null) w.byte(0);
      else {
        w.byte(1);
        w.str(ev.detail);
      }
      w.num(ev.index);
    }
    const tableKeys = Object.keys(rec.tables);
    w.length(tableKeys.length);
    for (let i = 0; i < tableKeys.length; i++) {
      const key = tableKeys[i]!;
      w.str(key);
      writeStrList(w, rec.tables[key]!);
    }
    const readKeys = Object.keys(rec.reads);
    w.length(readKeys.length);
    for (let i = 0; i < readKeys.length; i++) {
      const key = readKeys[i]!;
      w.str(key);
      const pairs = rec.reads[key]!;
      w.length(pairs.length);
      for (let j = 0; j < pairs.length; j++) {
        const pair = pairs[j]!;
        w.str(pair[0]);
        w.str(pair[1]);
      }
    }
    writeStrList(w, unit.files);
    if (unit.bytes === null) w.byte(0);
    else {
      w.byte(1);
      w.blob(unit.bytes);
    }
    if (unit.fnDigest === null) w.byte(0);
    else {
      w.byte(1);
      w.str(unit.fnDigest);
    }
  }
  return w.finish();
}

function readFileEntry(store: UnitStore, name: string): Map<string, StoredUnit> | null {
  const bytes = store.readFile(name);
  if (bytes === null) return null;
  try {
    const buf = Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const r = new IrReader(buf);
    if (r.str() !== FILE_MAGIC) return null;
    const units = new Map<string, StoredUnit>();
    for (let count = r.length(); count > 0; count--) {
      const recName = r.str();
      const recFn = r.byte() === 0 ? null : r.str();
      const poisoned = r.bool();
      const eventCount = r.length();
      const events = new Array<JournalEvent>(eventCount);
      for (let i = 0; i < eventCount; i++) {
        const kindTag = r.byte();
        const kind = JOURNAL_EVENT_KINDS[kindTag];
        if (kind === undefined) return null;
        const evName = r.str();
        const detail = r.byte() === 0 ? null : r.str();
        const index = r.num();
        events[i] = { kind, name: evName, detail, index };
      }
      const tableCount = r.length();
      const tables: Record<string, string[]> = {};
      for (let i = 0; i < tableCount; i++) {
        const key = r.str();
        tables[key] = readStrList(r);
      }
      const readCount = r.length();
      const reads: Record<string, (readonly [string, string])[]> = {};
      for (let i = 0; i < readCount; i++) {
        const key = r.str();
        const pairCount = r.length();
        const pairs = new Array<readonly [string, string]>(pairCount);
        for (let j = 0; j < pairCount; j++) {
          pairs[j] = [r.str(), r.str()];
        }
        reads[key] = pairs;
      }
      const files = readStrList(r);
      const fnBytes = r.byte() === 0 ? null : r.blob();
      const fnDigest = r.byte() === 0 ? null : r.str();
      const record: UnitRecord = {
        name: recName,
        fn: recFn,
        poisoned,
        events,
        tables,
        reads,
      };
      units.set(recName, { record, files, bytes: fnBytes, fnDigest });
    }
    return r.done() ? units : null;
  } catch {
    return null;
  }
}

/** Throws when a unit lowered to another record than its stored one
 * (SCRIPTC_INCR_VERIFY=1), naming the unit and the first part that
 * differs. `pending` is the stored record's entries the tables did not hold
 * at the unit's turn. */
export function verifyStoredUnit(
  name: string,
  storedRecord: StoredRecord,
  pending: Readonly<Record<string, readonly string[]>>,
  lowered: UnitRecord | null,
  reasons: readonly string[],
  ignoreStatEvents = false,
): void {
  const stored = storedRecord.record;
  const fail = (what: string): never => {
    throw new InternalCompilerError(
      `SCRIPTC_INCR_VERIFY: unit ${name} lowered to another ${what} than its stored record`,
    );
  };
  if (lowered === null) return fail(`result (no record: ${reasons.join(", ")})`);
  if (lowered.poisoned !== stored.poisoned) fail("poison");
  // As JSON text, which keeps key order, whichever encoding each record has.
  const text = (fn: IrFunction | null): string | null =>
    fn === null ? null : (encodeUnitFunction(fn) ?? "");
  const loweredFn = lowered.fn === null ? null : decodeRecordFunction(lowered.fn);
  if (text(loweredFn) !== text(storedRecord.fn())) fail("function");
  const filterEvents = (events: readonly UnitRecord["events"][number][]) =>
    ignoreStatEvents
      ? events.filter((e) => e.kind !== "statement" && e.kind !== "failedStatement")
      : events;
  if (JSON.stringify(filterEvents(lowered.events)) !== JSON.stringify(filterEvents(stored.events)))
    fail("event list");
  // A stored entry the tables hold already is one an earlier unit of this
  // build added: applying the record leaves it as it is.
  if (JSON.stringify(lowered.tables) !== JSON.stringify(pending)) {
    const lKeys = Object.keys(lowered.tables);
    const pKeys = Object.keys(pending);
    const diffTable =
      lKeys.find((k) => JSON.stringify(lowered.tables[k]) !== JSON.stringify(pending[k])) ??
      pKeys.find((k) => JSON.stringify(lowered.tables[k]) !== JSON.stringify(pending[k])) ??
      "key-order";
    fail(
      `table entries (${diffTable}: lowered=${JSON.stringify(lowered.tables[diffTable])} vs pending=${JSON.stringify(pending[diffTable])})`,
    );
  }
}
