/* Whole-program class field elision for executable builds.
 *
 * A class field costs a slot in every instance and a store in every
 * constructor even when no code ever reads it:
 *
 *   class Stats { hits = 0; misses = 0; } // only `hits` is read
 *
 * The field is dropped across its hierarchy when nothing reads it, every
 * store into it evaluates only a value (so dropping the store changes no
 * observable effect), and its presence is not observable:
 *
 * - `#private` fields are never own enumerable properties, so no
 *   enumeration surface can see them;
 * - a public field's hierarchy must never escape own-field enumeration.
 *   An instance handed to untyped code, a for-in, Object.keys/assign/
 *   entries/values, JSON.stringify, Reflect.ownKeys, a Proxy, inspect or
 *   a class with a tracked property bag can enumerate it, and then the
 *   field stays.
 *
 * Records and unions that only the dropped field's type named are pruned
 * afterwards. Library builds keep their layout: an embedder reads it
 * across the boundary. */
import type { IrClassDef, IrExpr, IrFunction, IrModule, IrStmt, IrType } from "./ir.js";
import { eachNodeOfKinds, type IrNodeIndex, type IrNodeKind } from "./node-index.js";
import { everyModuleNode, transformStmtList, withStructureSharing } from "./traverse.js";

const UNUSED_FIELD_KINDS: readonly IrNodeKind[] = [
  "fieldSet",
  "fieldGet",
  "fieldIncDec",
  "new",
  "classRef",
  "instanceOf",
  "virtualCall",
  "caughtTest",
  "caughtCheck",
  "jsonStringify",
  "libCall",
  "intrinsic",
  "unionDisc",
  "dynFrom",
  "dynCheck",
  "dynHasKey",
  "dynKeyGet",
];

const CALL_KINDS: readonly IrNodeKind[] = ["call"];

/** Type ids named by the module's slots and contracts. */
export function dropUnusedClassFields(mod: IrModule, nodes?: IrNodeIndex): IrModule {
  if (mod.lib || !mod.classes?.length) return mod;
  const classes = new Map(mod.classes.map((cls) => [cls.name, cls]));
  const recordsById = new Map((mod.records ?? []).map((entry) => [entry.id, entry]));
  const unionsById = new Map((mod.unions ?? []).map((entry) => [entry.id, entry]));
  const children = new Map<string, string[]>();
  for (const cls of mod.classes)
    if (cls.base !== undefined) {
      const list = children.get(cls.base);
      if (list === undefined) children.set(cls.base, [cls.name]);
      else list.push(cls.name);
    }

  // An instance whose own properties serialize observes every field:
  // JSON.stringify and the enumeration consumers walk them, and a toJSON -
  // own or inherited - may redact or rewrite them. Keep those layouts whole,
  // and keep a toJSON field itself (the runtime finds it by name).
  const observing = new Set<string>();
  const mark = (className: string): void => {
    for (const member of subtreeOf(className, children)) observing.add(member);
  };
  const toJson = new Set<string>();
  for (const cls of mod.classes)
    if ((cls.methods ?? []).includes("toJSON") || cls.fields.some((f) => f.name === "toJSON"))
      toJson.add(cls.name);
  for (const cls of mod.classes) {
    for (let base = cls.base; base !== undefined; base = classes.get(base)?.base)
      if (toJson.has(base)) {
        toJson.add(cls.name);
        break;
      }
  }
  for (const name of toJson) mark(name);
  const allClasses = (): void => {
    for (const cls of mod.classes ?? []) observing.add(cls.name);
  };
  // A program-lifetime hierarchy and a region module are walked by the
  // runtime's publish/visit helpers, which read every field.
  for (const name of mod.contracts?.programLifetime ?? []) if (classes.has(name)) mark(name);
  if (mod.lifetimeRegions === true) allClasses();
  const seenClasses = new Set<string>();
  const observeClass = (className: string, seen: Set<IrType>): void => {
    mark(className);
    if (seenClasses.has(className)) return;
    seenClasses.add(className);
    const cls = classes.get(className);
    for (const field of cls?.fields ?? []) observeType(field.type, seen);
    if (cls?.base !== undefined) observeClass(cls.base, seen);
  };
  const observeType = (type: IrType | undefined, seen: Set<IrType>): void => {
    if (type === undefined || seen.has(type)) return;
    seen.add(type);
    switch (type.kind) {
      case "object":
        observeClass(type.className, seen);
        break;
      case "array":
      case "set":
        observeType(type.elem, seen);
        break;
      case "map":
        observeType(type.key, seen);
        observeType(type.value, seen);
        break;
      case "record": {
        const shape = recordsById.get(type.shapeId);
        for (const field of shape?.fields ?? []) observeType(field.type, seen);
        break;
      }
      case "union": {
        const union = unionsById.get(type.unionId);
        for (const arm of union?.arms ?? []) observeType(arm, seen);
        break;
      }
      case "func":
        for (const param of type.params) observeType(param, seen);
        observeType(type.ret, seen);
        break;
      case "classval":
        mark(type.className);
        break;
      case "dyn":
        allClasses();
        break;
      default:
        break;
    }
  };

  // Single fused walk collecting class references, enumeration-observed types,
  // field reads/writes, per-class fieldSet owners, and escaped classes.
  const referenced = new Set<string>();
  const escapedClasses = new Set<string>();
  const fieldSets = new Set<string>();
  const fieldGets = new Map<string, number>();
  const fieldSetFnsByClass = new Map<string, Set<IrFunction>>();
  const noteRead = (className: string, field: string): void => {
    fieldGets.set(key(className, field), (fieldGets.get(key(className, field)) ?? 0) + 1);
  };
  const scan = nodes?.scan(UNUSED_FIELD_KINDS);
  for (const fn of mod.functions) {
    eachNodeOfKinds(fn, scan, (node, statement) => {
      if (statement) {
        const stmt = node as IrStmt;
        if (stmt.kind === "fieldSet") {
          referenced.add(stmt.className);
          fieldSets.add(key(stmt.className, stmt.field));
          // The store is dropped with the field, so neither the receiver
          // nor the value may evaluate anything.
          if (!pureValue(stmt.value) || !pureValue(stmt.obj))
            fieldSets.add(key(stmt.className, `!${stmt.field}`));
          let fns = fieldSetFnsByClass.get(stmt.className);
          if (fns === undefined) {
            fns = new Set();
            fieldSetFnsByClass.set(stmt.className, fns);
          }
          fns.add(fn);
        }
        return;
      }
      const expr = node as IrExpr;
      switch (expr.kind) {
        case "fieldGet":
        case "fieldIncDec":
          referenced.add(expr.className);
          noteRead(expr.className, expr.field);
          break;
        case "new":
        case "classRef":
        case "instanceOf":
        case "caughtCheck":
          referenced.add(expr.className);
          break;
        case "caughtTest":
          if (expr.className !== undefined) referenced.add(expr.className);
          break;
        case "virtualCall":
          referenced.add(expr.className);
          for (const target of expr.targets ?? []) referenced.add(target);
          break;
        case "jsonStringify":
          observeType(expr.value.type, new Set());
          if (expr.value.type.kind === "object") escapedClasses.add(expr.value.type.className);
          break;
        case "libCall":
        case "intrinsic":
          if (isEnumerationConsumer(expr)) {
            for (const arg of expr.args) {
              observeType(arg.type, new Set());
              if (arg.type.kind === "object") escapedClasses.add(arg.type.className);
            }
          }
          break;
        case "unionDisc": {
          // A discriminant read over a union of classes/prototypes reads
          // each class arm's slot; the shared-field projection names the
          // field on the union, not on any one class.
          const union = unionsById.get(expr.unionId);
          for (const arm of union?.arms ?? []) {
            if (arm.kind !== "object") continue;
            const cls = classes.get(arm.className);
            if (cls?.fields.some((field) => field.name === expr.field))
              noteRead(arm.className, expr.field);
          }
          break;
        }
        case "dynFrom":
        case "dynCheck":
        case "dynHasKey":
        case "dynKeyGet":
          if (expr.value.type.kind === "object") escapedClasses.add(expr.value.type.className);
          break;
        default:
          break;
      }
    });
  }

  // Lazily check once whether any function calls a `%dyn.class` helper
  // (which causes any public hierarchy to escape). Only scanned if an unread
  // public field passes every other check.
  let anyDynClassCall: boolean | undefined;
  const hasDynClassCall = (): boolean => {
    if (anyDynClassCall !== undefined) return anyDynClassCall;
    anyDynClassCall = false;
    const callScan = nodes?.scan(CALL_KINDS);
    for (const fn of mod.functions) {
      eachNodeOfKinds(fn, callScan, (node, statement) => {
        if (!statement && node.kind === "call" && String(node.callee).includes("%dyn.class")) {
          anyDynClassCall = true;
          return false;
        }
        return true;
      });
      if (anyDynClassCall) break;
    }
    return anyDynClassCall;
  };

  const dropped = new Map<string, Set<string>>();
  for (const cls of mod.classes) {
    // Runtime-provided classes (the built-in Error hierarchy) keep their
    // layout: the runtime allocates and reads it.
    if (runtimeProvided(cls.name, classes) || arraySubclass(cls.name, classes)) continue;
    if (observing.has(cls.name)) continue;
    const baseCount = cls.base === undefined ? 0 : (classes.get(cls.base)?.fields.length ?? 0);
    const subtree = subtreeOf(cls.name, children);
    if (!subtree.some((name) => referenced.has(name))) continue;
    let subtreeEscaped: boolean | undefined;
    const escapes = (): boolean => {
      if (subtreeEscaped !== undefined) return subtreeEscaped;
      for (const name of subtree) {
        const entry = classes.get(name);
        if (
          entry !== undefined &&
          (entry.tracksOwnFields ||
            entry.prototypeDataHelper !== undefined ||
            entry.instancePrototypeHelper !== undefined)
        ) {
          subtreeEscaped = true;
          return true;
        }
        if (escapedClasses.has(name)) {
          subtreeEscaped = true;
          return true;
        }
      }
      subtreeEscaped = hasDynClassCall();
      return subtreeEscaped;
    };
    for (let i = baseCount; i < cls.fields.length; i++) {
      const field = cls.fields[i]!;
      // The runtime finds a toJSON by name.
      if (field.name === "toJSON") continue;
      // The class environment is compiler storage: a method reads it through
      // its classCaptures list (emit-function.ts emits that GEP itself), so no
      // IR fieldGet ever names it. Dropping it leaves a local class whose
      // methods capture an environment the layout no longer has.
      if (field.name.startsWith("%classEnvironment:")) continue;
      // A symbol-keyed or error-named field is part of a runtime surface.
      if (
        cls.symbolFields?.some((entry) => entry.field === field.name) ||
        cls.errorNameAfter === field.name
      )
        continue;
      if (subtree.some((name) => fieldGets.has(key(name, field.name)))) continue;
      if (subtree.some((name) => fieldSets.has(key(name, `!${field.name}`)))) continue;
      const privateField = field.name.startsWith("#");
      if (!privateField && escapes()) continue;
      const set = dropped.get(cls.name);
      if (set === undefined) dropped.set(cls.name, new Set([field.name]));
      else set.add(field.name);
    }
  }
  if (dropped.size === 0) return mod;

  const affected = new Set<string>();
  const fnsToRewrite = new Set<IrFunction>();
  for (const name of dropped.keys()) {
    for (const member of subtreeOf(name, children)) {
      affected.add(member);
      const owners = fieldSetFnsByClass.get(member);
      if (owners !== undefined) for (const fn of owners) fnsToRewrite.add(fn);
    }
  }

  const classesOut = mod.classes.map((cls): IrClassDef => {
    if (!affected.has(cls.name)) return cls;
    const own = new Set<string>();
    for (const [owner, fields] of dropped)
      if (owner === cls.name) for (const field of fields) own.add(field);
    // A base's dropped field also leaves every subclass layout.
    for (const [owner, fields] of dropped)
      if (owner !== cls.name && isAncestor(owner, cls.name, classes))
        for (const field of fields) own.add(field);
    if (own.size === 0) return cls;
    return { ...cls, fields: cls.fields.filter((field) => !own.has(field.name)) };
  });

  const functions =
    fnsToRewrite.size === 0
      ? mod.functions
      : withStructureSharing(() =>
          mod.functions.map((fn): IrFunction => {
            if (!fnsToRewrite.has(fn)) return fn;
            let changed = false;
            const body = transformStmtList(fn.body, {
              stmt: (stmt): IrStmt => {
                if (
                  stmt.kind === "fieldSet" &&
                  droppedClass(stmt.className, stmt.field, dropped, classes, affected)
                ) {
                  changed = true;
                  return { kind: "block", body: [], loc: stmt.loc };
                }
                return stmt;
              },
              expr: (expr) => expr,
            });
            return changed ? { ...fn, body } : fn;
          }),
        );

  const contracts = mod.contracts;
  const fieldsOut = contracts?.int32Fields?.filter((entry) => !droppedFieldNamed(entry, dropped));
  const next: IrModule = {
    ...mod,
    classes: classesOut,
    functions,
    ...(contracts === undefined
      ? {}
      : {
          contracts: fieldsOut === undefined ? contracts : { ...contracts, int32Fields: fieldsOut },
        }),
  };
  return pruneTypes(affected, dropped, next, recordsById, unionsById, nodes);
}

/** Whether the class or an ancestor is an Array subclass: its layout
 * begins with the runtime array header, and its own fields are part of the
 * array's reflective surface. */
function arraySubclass(name: string, classes: Map<string, IrClassDef>): boolean {
  for (
    let current = classes.get(name);
    current;
    current = current.base === undefined ? undefined : classes.get(current.base)
  )
    if (current.arrayElem !== undefined) return true;
  return false;
}

/** Whether the class or an ancestor is provided by the runtime. */
function runtimeProvided(name: string, classes: Map<string, IrClassDef>): boolean {
  for (
    let current = classes.get(name);
    current;
    current = current.base === undefined ? undefined : classes.get(current.base)
  )
    if (current.runtime === true) return true;
  return false;
}

function key(className: string, field: string): string {
  return `${className}\0${field}`;
}

function droppedClass(
  className: string,
  field: string,
  dropped: Map<string, Set<string>>,
  classes: Map<string, IrClassDef>,
  affected: Set<string>,
): boolean {
  if (!affected.has(className)) return false;
  for (const [owner, fields] of dropped)
    if (fields.has(field) && (owner === className || isAncestor(owner, className, classes)))
      return true;
  return false;
}

function droppedFieldNamed(entry: string, dropped: Map<string, Set<string>>): boolean {
  for (const [owner, fields] of dropped)
    for (const field of fields) if (entry.includes(`${owner}\0${field}`)) return true;
  return false;
}

function isAncestor(owner: string, className: string, classes: Map<string, IrClassDef>): boolean {
  for (
    let current = classes.get(className);
    current;
    current = current.base === undefined ? undefined : classes.get(current.base)
  )
    if (current.name === owner) return true;
  return false;
}

function subtreeOf(name: string, children: Map<string, string[]>): string[] {
  const out: string[] = [name];
  for (let i = 0; i < out.length; i++)
    for (const child of children.get(out[i]!) ?? []) out.push(child);
  return out;
}

/** A value whose evaluation the compiler may drop with its store. */
function pureValue(value: IrExpr): boolean {
  switch (value.kind) {
    case "numLit":
    case "strLit":
    case "boolLit":
    case "unitLit":
    case "varRef":
      return true;
    default:
      return false;
  }
}

/** Named boundaries that enumerate, copy or inspect an object's own
 * properties. */
function isEnumerationConsumer(expr: IrExpr): boolean {
  if (expr.kind === "libCall") {
    const fn = expr.fn;
    return (
      fn === "json.stringify" ||
      fn === "json.stringifyValue" ||
      fn === "json.stringifyReplacer" ||
      fn === "dyn.stringify" ||
      /* A structured clone copies every own property, so an instance's
       * fields are observed even when the instance arrives inside a
       * container: a dropped function-valued field would lose Node's
       * DataCloneError, and a dropped data field would lose the copy. */
      fn === "dyn.structuredClone" ||
      fn === "object.keys" ||
      fn === "object.values" ||
      fn === "object.entries" ||
      fn === "object.assign" ||
      fn === "object.hasOwn" ||
      fn === "object.getOwnPropertyDescriptor" ||
      fn === "object.getOwnPropertyDescriptors" ||
      fn === "object.getOwnPropertyNames" ||
      fn === "object.getOwnPropertySymbols" ||
      fn === "object.freeze" ||
      fn === "object.seal" ||
      fn === "object.preventExtensions" ||
      fn === "object.isFrozen" ||
      fn === "object.isSealed" ||
      fn === "object.isExtensible" ||
      fn === "reflect.has" ||
      fn === "reflect.getOwnPropertyDescriptor" ||
      fn === "reflect.ownKeys" ||
      fn === "util.inspect" ||
      fn === "dyn.inspect" ||
      fn === "proxy.new" ||
      fn === "dyn.proxy"
    );
  }
  if (expr.kind === "intrinsic") return expr.name.startsWith("console.");
  return false;
}

/** Drops records and unions nothing names any more, including from the
 * fields this pass removed. */
function pruneTypes(
  _affected: Set<string>,
  _dropped: Map<string, Set<string>>,
  mod: IrModule,
  recordsById: ReadonlyMap<string, NonNullable<IrModule["records"]>[number]>,
  unionsById: ReadonlyMap<string, NonNullable<IrModule["unions"]>[number]>,
  nodes?: IrNodeIndex,
): IrModule {
  const reachableRecords = new Set<string>();
  const reachableUnions = new Set<string>();
  const queue: IrType[] = [];
  const seenTypes = new Set<IrType>();
  const note = (type: IrType | undefined): void => {
    if (type !== undefined && !seenTypes.has(type)) {
      seenTypes.add(type);
      queue.push(type);
    }
  };
  const notedMetadataRecords = new Set<string>();
  const notedMetadataUnions = new Set<string>();
  const noteRecordId = (id: string): void => {
    if (recordsById.has(id) && !notedMetadataRecords.has(id)) {
      notedMetadataRecords.add(id);
      note({ kind: "record", shapeId: id });
    }
  };
  const noteUnionId = (id: string): void => {
    if (unionsById.has(id) && !notedMetadataUnions.has(id)) {
      notedMetadataUnions.add(id);
      note({ kind: "union", unionId: id });
    }
  };
  const isTypeKeyDelim = (code: number): boolean =>
    code === 60 /* < */ ||
    code === 62 /* > */ ||
    code === 44 /* , */ ||
    code === 40 /* ( */ ||
    code === 41 /* ) */ ||
    code === 61 /* = */ ||
    code === 0 /* \0 */;
  const scanTypeKey = (text: string): void => {
    noteRecordId(text);
    noteUnionId(text);
    let pos = 0;
    while (pos < text.length) {
      const recIdx = text.indexOf("record:", pos);
      const uniIdx = text.indexOf("union:", pos);
      let isRec = false;
      let start = -1;
      if (recIdx !== -1 && (uniIdx === -1 || recIdx < uniIdx)) {
        isRec = true;
        start = recIdx + 7;
      } else if (uniIdx !== -1) {
        start = uniIdx + 6;
      } else {
        break;
      }
      let end = start;
      while (end < text.length && !isTypeKeyDelim(text.charCodeAt(end))) end++;
      if (end > start) {
        const id = text.slice(start, end);
        if (isRec) noteRecordId(id);
        else noteUnionId(id);
      }
      pos = end;
    }
  };
  // A type the module's metadata retains survives pruning, so its own
  // dependencies must be traversed too; seeding happens before the fixed
  // point so a metadata-retained record's fields, union arms and index
  // value keep their definitions.
  const contracts = mod.contracts;
  if (contracts !== undefined) {
    for (const entry of contracts.uint64Fields ?? []) {
      const nul = entry.indexOf("\0");
      if (nul > 0) noteRecordId(entry.slice(0, nul));
    }
    for (const entry of contracts.int32Elements ?? []) {
      if (entry.startsWith("s:")) {
        const nul = entry.indexOf("\0", 2);
        if (nul > 2) noteRecordId(entry.slice(2, nul));
      }
    }
    for (const entry of contracts.acyclic ?? []) {
      if (entry.startsWith("record:")) noteRecordId(entry.slice(7));
      else if (entry.startsWith("union:")) noteUnionId(entry.slice(6));
    }
  }
  for (const link of mod.recordLinks ?? []) {
    noteRecordId(link.from);
    noteRecordId(link.to);
  }
  for (const id of mod.recordSourcesFolded ?? []) noteRecordId(id);
  for (const entry of mod.weakKeys ?? []) scanTypeKey(entry);
  for (const entry of mod.foreignElementKeys ?? []) scanTypeKey(entry);
  for (const entry of mod.freezableArrays ?? []) scanTypeKey(entry);
  // Every typed slot outside the record and union definitions themselves:
  // expressions (including temporaries that live only in a value position),
  // statements, locals, parameters, captures, globals and class metadata.
  // The definitions' own bodies are reached only through the fixed point
  // below, so an unused shape stays prunable.
  if (nodes !== undefined) {
    const exprScan = nodes.expressions();
    for (const fn of mod.functions) {
      for (const param of fn.params) note(param.type);
      note(fn.returnType);
      for (const local of fn.locals) note(local.type);
      for (const capture of fn.captures ?? []) note(capture.type);
      for (const capture of fn.classCaptures ?? []) note(capture.type);
      if (fn.generator !== undefined) {
        note(fn.generator.yieldT);
        note(fn.generator.nextT);
        note(fn.generator.resultType);
      }
      eachNodeOfKinds(fn, exprScan, (node, isStmt) => {
        if (!isStmt) note((node as IrExpr).type);
      });
    }
    for (const cls of mod.classes ?? []) {
      for (const capture of cls.localCaptures ?? []) note(capture.type);
      for (const field of cls.fields) note(field.type);
      if (cls.arrayElem !== undefined) note(cls.arrayElem);
    }
    for (const global of mod.globals ?? []) note(global.type);
  } else {
    everyModuleNode(
      { ...mod, records: [], unions: [] },
      {
        expr: () => true,
        stmt: () => true,
        type: (type) => {
          note(type);
          return true;
        },
      },
    );
  }
  while (queue.length > 0) {
    const type = queue.pop()!;
    switch (type.kind) {
      case "array":
      case "set":
        note(type.elem);
        break;
      case "map":
        note(type.key);
        note(type.value);
        break;
      case "func":
        for (const param of type.params) note(param);
        note(type.ret);
        break;
      case "promise":
        note(type.inner);
        break;
      case "generator":
        note(type.yieldT);
        note(type.retT);
        note(type.nextT);
        break;
      case "record":
        if (!reachableRecords.has(type.shapeId)) {
          reachableRecords.add(type.shapeId);
          const shape = recordsById.get(type.shapeId);
          for (const field of shape?.fields ?? []) note(field.type);
          note(shape?.indexValue);
        }
        break;
      case "union":
        if (!reachableUnions.has(type.unionId)) {
          reachableUnions.add(type.unionId);
          const union = unionsById.get(type.unionId);
          for (const arm of union?.arms ?? []) note(arm);
        }
        break;
      default:
        break;
    }
  }
  const keepRecords = mod.records?.filter((record) => reachableRecords.has(record.id));
  const keepUnions = mod.unions?.filter((union) => reachableUnions.has(union.id));
  if (keepRecords === undefined || keepUnions === undefined) return mod;
  const recordsChanged = keepRecords.length !== mod.records?.length;
  const unionsChanged = keepUnions.length !== mod.unions?.length;
  if (!recordsChanged && !unionsChanged) return mod;
  return {
    ...mod,
    records: keepRecords,
    unions: keepUnions,
  };
}
