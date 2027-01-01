/* Chunked function emission (emit-module.ts). An emitter that emits one
 * contiguous range of a module's functions records here the helpers and
 * sites it numbers from a counter (`sc_td_${size}` and the like). The
 * emitter that merges the ranges replays each range's records in order:
 * replay calls the same entry point with the same arguments, so every
 * helper gets the number and the definition the serial emission gives it,
 * and the range's text is renamed to those numbers. */
import type { DebugRequest } from "./debug-info.js";
import type { LlEmitter } from "./emitter.js";
import { InternalCompilerError } from "../../errors.js";
import { IrReader, IrWriter } from "../../ir/codec.js";
import {
  decodeIrLocal,
  decodeIrType,
  decodeSrcLoc,
  encodeIrLocal,
  encodeIrType,
  encodeSrcLoc,
} from "../../ir/codec.generated.js";
import type { IrType, SrcLoc } from "../../ir/ir.js";

/** One event of a range's emission, in order. */
export type JournalEntry =
  /** A helper or site the range's emitter numbered: the name it gave it
   * (a counter prefix and a number), and the replay entry point
   * (registerReplay) with its arguments, which are plain IR values. */
  | {
      readonly kind: "op";
      readonly name: string;
      readonly op: string;
      readonly args: readonly unknown[];
      /** The source file of the function (or helper definition) whose
       * emission took this entry, so a replayed site knows its file. */
      readonly file?: string | undefined;
    }
  /** The first request of a key of a module-level table made outside any
   * replayable definition, with the value the range's emitter stored. */
  | {
      readonly kind: "entry";
      readonly table: string;
      readonly key: string;
      readonly value: unknown;
    };

export class EmitJournal {
  readonly entries: JournalEntry[] = [];
  constructor(private readonly currentFile?: () => string) {}
  /** The source file of the emission now running, for a replayed site's
   * per-file inline-cache table. */
  private file(): string | undefined {
    return this.currentFile?.();
  }
  /** The replayable definitions being built, innermost last. */
  private readonly open: string[] = [];

  /** The definitions still open (empty between functions). */
  get unclosed(): readonly string[] {
    return this.open;
  }
  /** Keys already recorded per table. */
  private readonly recorded = new Map<string, Set<string>>();

  /** A keyed helper, recorded when its number is taken, before anything its
   * definition creates in turn: that keeps the serial numbering order.
   * Replaying a helper that exists answers its name, so helpers created
   * inside another helper's definition are recorded too. Opens the
   * definition, which the creating entry point closes with `built`. */
  allocated(name: string, op: string, args: readonly unknown[]): void {
    this.entries.push({ kind: "op", name, op, args, file: this.file() });
    this.open.push(op);
  }

  /** Opens a definition whose helper is not replayed itself (its
   * entry point records the request with `used`). */
  opened(op: string): void {
    this.open.push(op);
  }

  /** A request, made outside any definition, of the helper `name` that an
   * entry point answered; recorded once per name. Replay makes the same
   * request. */
  used(name: string, op: string, args: readonly unknown[]): void {
    if (this.open.length !== 0) return;
    if (this.usedNames.has(name)) return;
    this.usedNames.add(name);
    this.entries.push({ kind: "op", name, op, args, file: this.file() });
  }
  private readonly usedNames = new Set<string>();

  /** Closes the definition `allocated` or `opened` opened. */
  built(): void {
    if (this.open.pop() === undefined) this.overclosed = true;
  }

  /** A `built` closed a definition no `allocated` opened. */
  overclosed = false;

  /** An unkeyed site (one per use). Sites taken while a definition is built
   * are taken again when the merging emitter replays that definition. */
  site(name: string, op: string, args: readonly unknown[] = []): void {
    if (this.open.length === 0)
      this.entries.push({ kind: "op", name, op, args, file: this.file() });
  }

  /** A request of `key` in a module-level table. Only the first request
   * made outside any definition is recorded: requests made while a
   * definition is built happen again when it is replayed. */
  entry(table: string, key: string, value: unknown): void {
    if (this.open.length !== 0) return;
    let keys = this.recorded.get(table);
    if (keys === undefined) this.recorded.set(table, (keys = new Set()));
    if (keys.has(key)) return;
    keys.add(key);
    this.entries.push({ kind: "entry", table, key, value });
  }
}

/** A range emitter's result (LlEmitter.chunkResult): plain data, so a
 * worker process can write it. */
export interface ChunkResult {
  readonly entries: readonly JournalEntry[];
  /** The requests that added debug metadata nodes (LlvmDebugInfo.record). */
  readonly debugRequests: readonly DebugRequest[];
  readonly flags: {
    readonly usesCoroutines: boolean;
    readonly usesTimers: boolean;
    readonly usesPromises: boolean;
    readonly usesGenSlots: boolean;
    readonly needsUnionNone: boolean;
    readonly needsNullableAbsent: boolean;
    readonly needsDynAbsent: boolean;
    readonly needsOom: boolean;
    readonly needsBadTag: boolean;
    readonly needsBadKey: boolean;
    readonly needsRetainBox: boolean;
    readonly loopUnrollMask?: number;
  };
  /** The per-module trace stubs the range's bodies named (shapes.ts
   * traceAdapter); the merging emitter defines them in helperDefs. */
  readonly traceStubs: readonly string[];
  readonly publishedNamesSym: string | null;
  readonly rcHelpers: readonly string[];
  readonly immortalValues: readonly string[];
  readonly fnValues: readonly string[];
  readonly arraySearchKinds: readonly string[];
  readonly recordCloneShapes: readonly string[];
  /** ELF `.probes` semaphore globals the range's bodies referenced
   * (`emitProbeEnabled` / `emitProbeFire`); the merging emitter defines them
   * in `emitModuleParts`. */
  readonly elfProbeSemaphores: readonly string[];
  readonly awaitCallees: readonly string[];
  readonly adoptCallees: readonly string[];
  readonly directAwaitCallees: readonly string[];
  readonly inlineAwaitCallees: readonly string[];
  /** Functions in this range that allocated at least one numbered IC/group site. */
  readonly fnHasSite?: readonly string[];
  /** Deduplicated `@sc_f_*` owned-entry symbol names referenced inside this
   * range's emitted function bodies so `emitModuleParts` skips re-scanning
   * cached/worker function text for owned-entry adapters. */
  readonly ownedRefs?: readonly string[];
  /** Functions in this range whose emitted body exceeds the inline release
   * budget (`limitInlineReleases`), so clean functions skip the post-emit scan. */
  readonly fnHasReleaseBurst?: readonly string[];
  /** Parallel per-function mention & suspension scan results computed inside
   * emit workers so `parkingFunctions` skips re-scanning 400+ MB serially. */
  readonly fnParkingScan?: readonly {
    readonly fn: string;
    readonly parks: boolean;
    readonly mentions: readonly string[];
  }[];
}

type Replay = (emitter: LlEmitter, args: readonly unknown[]) => string;
const replays = new Map<string, Replay>();
/** The ops whose helper is named from its arguments alone (contentSymbol):
 * replay must answer the very name the range journaled. */
const contentOps = new Set<string>();

/** Registers the entry point that creates (or finds) a numbered helper or
 * site from its recorded arguments and answers its name. */
export function registerReplay(op: string, replay: Replay): void {
  replays.set(op, replay);
}

/** Registers the entry point for a helper named from its own key
 * (contentSymbol): the same arguments answer the same name in any emitter,
 * so replay never renames one. */
export function registerContentReplay(op: string, replay: Replay): void {
  replays.set(op, replay);
  contentOps.add(op);
}

/** All registered replay op names (used by tests to verify codec coverage). */
export function registeredReplayOps(): IterableIterator<string> {
  return replays.keys();
}

/** Binary header for ChunkResult encodings: "SCCR" + format version 2. */
const CHUNK_MAGIC = [0x53, 0x43, 0x43, 0x52, 2] as const;

const OP_ARG = {
  None: 0,
  Type: 1,
  TypeType: 2,
  TypeBool: 3,
  TypeOptBool: 4,
  TypeBoolOptBool: 5,
  TypeBoolBoolBool: 6,
  TypeStr: 7,
  TypeBoolStrStr: 8,
  Str: 9,
  StrStr: 10,
  StrType: 11,
  StrArray: 12,
  StrTypeArrayType: 13,
  TypeStrLoc: 14,
  LlVal: 15,
  LlValBool: 16,
} as const;
type OpArgSchema = (typeof OP_ARG)[keyof typeof OP_ARG];

/** Static argument schema for every registered journal replay op.
 * Single source of truth for binary encoding and decoding of op args so
 * worker chunk serialization never touches JSON.stringify/JSON.parse. */
const OP_ARG_SCHEMAS = new Map<string, OpArgSchema>([
  // 0 args
  ["jsIcSite", OP_ARG.None],
  ["jsGroup", OP_ARG.None],
  ["dynReadIcSite", OP_ARG.None],
  ["speculativeLoopSite", OP_ARG.None],
  ["dyn.dynToStrHelper", OP_ARG.None],
  ["dyn.dynIterNHelper", OP_ARG.None],
  ["dyn.dynDestrCheckHelper", OP_ARG.None],
  ["dyn.dynKeyGetHelper", OP_ARG.None],
  ["dyn.dynComputedKeyGetHelper", OP_ARG.None],
  ["dyn.caughtToDynHelper", OP_ARG.None],
  // [IrType]
  ["sniAnswer", OP_ARG.Type],
  ["dynPromiseAdapter", OP_ARG.Type],
  ["streamTypedDesc", OP_ARG.Type],
  ["liveDynUnionRefAdapter", OP_ARG.Type],
  ["streamTypedRefMaterializeAdapter", OP_ARG.Type],
  ["streamFromArrayAdapter", OP_ARG.Type],
  ["childExitThunkFor", OP_ARG.Type],
  ["execFileThunkFor", OP_ARG.Type],
  ["ipcMessageThunkFor", OP_ARG.Type],
  ["ipcSendThunkFor", OP_ARG.Type],
  ["childDataThunkFor", OP_ARG.Type],
  ["emitterFixedAdapter", OP_ARG.Type],
  ["lookupAnswer", OP_ARG.Type],
  ["typedRefRecipe", OP_ARG.Type],
  ["streamDataAdapter", OP_ARG.Type],
  ["fsRenameThunkFor", OP_ARG.Type],
  ["watchNameThunkFor", OP_ARG.Type],
  ["watchErrorThunkFor", OP_ARG.Type],
  ["cryptoIntThunkFor", OP_ARG.Type],
  ["resolveThunkFor", OP_ARG.Type],
  ["messageAdapter", OP_ARG.Type],
  ["boundCallbackThunk", OP_ARG.Type],
  ["dyn.collectionDynOps", OP_ARG.Type],
  ["dyn.jsonSchema", OP_ARG.Type],
  ["dyn.jsonParseHelper", OP_ARG.Type],
  ["dyn.toDynHelper", OP_ARG.Type],
  ["dyn.promiseDynAdapterHelper", OP_ARG.Type],
  ["dyn.dynFuncThunkHelper", OP_ARG.Type],
  ["dyn.dynFuncBoxHelper", OP_ARG.Type],
  ["dyn.unnamedFuncBoxHelper", OP_ARG.Type],
  ["dyn.dynCheckBoundFuncHelper", OP_ARG.Type],
  ["dyn.messageListenerHelper", OP_ARG.Type],
  ["dyn.messageReaderHelper", OP_ARG.Type],
  // [IrType, IrType]
  ["raceAdapterFor", OP_ARG.TypeType],
  ["genResultThunkFor", OP_ARG.TypeType],
  ["childExitSignalThunkFor", OP_ARG.TypeType],
  ["settledStoreFor", OP_ARG.TypeType],
  // [IrType, boolean]
  ["closeBindThunkFor", OP_ARG.TypeBool],
  ["closeOverrideWrapFor", OP_ARG.TypeBool],
  ["dyn.dynMatchHelper", OP_ARG.TypeBool],
  // [IrType] | [IrType, boolean]
  ["walkers.jsonWriteHelper", OP_ARG.TypeOptBool],
  ["dyn.dynFuncAdapterHelper", OP_ARG.TypeOptBool],
  // [IrType, boolean] | [IrType, boolean, boolean]
  ["dyn.dynCheckHelper", OP_ARG.TypeBoolOptBool],
  // [IrType, boolean, boolean, boolean]
  ["dyn.dynCheckAdoptingHelper", OP_ARG.TypeBoolBoolBool],
  // [IrType, string]
  ["emitterOnceAdapter", OP_ARG.TypeStr],
  // [IrType, boolean, string, string]
  ["zlibBytesThunkFor", OP_ARG.TypeBoolStrStr],
  // [string]
  ["childDataDynThunkFor", OP_ARG.Str],
  ["dyn.recordNameTable", OP_ARG.Str],
  ["walkers.recordFieldWriter", OP_ARG.Str],
  ["walkers.unionJoinHelper", OP_ARG.Str],
  // [string, string]
  ["publish.refusal", OP_ARG.StrStr],
  // [string, IrType]
  ["allTupleAdapterFor", OP_ARG.StrType],
  ["streamDoneFnFor", OP_ARG.StrType],
  ["streamCbThunkFor", OP_ARG.StrType],
  // [string[]]
  ["jsGroupKeys", OP_ARG.StrArray],
  // [string, IrType[], IrType]
  ["dyn.jsEntryThunk", OP_ARG.StrTypeArrayType],
  // [IrType, string, SrcLoc]
  ["publish.walker", OP_ARG.TypeStrLoc],
  ["publish.pinWalker", OP_ARG.TypeStrLoc],
  // [LlValue] / [LlValue, boolean]
  ["lookupAdapter", OP_ARG.LlVal],
  ["connectAdapter", OP_ARG.LlValBool],
]);

/** Whether `op` has a binary codec argument schema. */
export function hasOpArgSchema(op: string): boolean {
  return OP_ARG_SCHEMAS.has(op);
}

function writeStrArray(w: IrWriter, values: readonly string[]): void {
  w.length(values.length);
  for (let i = 0; i < values.length; i++) w.str(values[i]!);
}

function readStrArray(r: IrReader): string[] {
  const count = r.length();
  const out = new Array<string>(count);
  for (let i = 0; i < count; i++) out[i] = r.str();
  return out;
}

function writeNullableStr(w: IrWriter, value: string | null): void {
  if (value === null) w.byte(0);
  else {
    w.byte(1);
    w.str(value);
  }
}

function readNullableStr(r: IrReader): string | null {
  return r.byte() === 0 ? null : r.str();
}

function encodeOpArgs(w: IrWriter, op: string, args: readonly unknown[]): void {
  const schema = OP_ARG_SCHEMAS.get(op);
  if (schema === undefined)
    throw new InternalCompilerError(`llvm emitter bug: no binary arg schema for journal op ${op}`);
  switch (schema) {
    case OP_ARG.None:
      return;
    case OP_ARG.Type:
      encodeIrType(w, args[0] as IrType);
      return;
    case OP_ARG.TypeType:
      encodeIrType(w, args[0] as IrType);
      encodeIrType(w, args[1] as IrType);
      return;
    case OP_ARG.TypeBool:
      encodeIrType(w, args[0] as IrType);
      w.bool(args[1] as boolean);
      return;
    case OP_ARG.TypeOptBool:
      encodeIrType(w, args[0] as IrType);
      if (args.length > 1) {
        w.byte(1);
        w.bool(args[1] as boolean);
      } else w.byte(0);
      return;
    case OP_ARG.TypeBoolOptBool:
      encodeIrType(w, args[0] as IrType);
      w.bool(args[1] as boolean);
      if (args.length > 2) {
        w.byte(1);
        w.bool(args[2] as boolean);
      } else w.byte(0);
      return;
    case OP_ARG.TypeBoolBoolBool:
      encodeIrType(w, args[0] as IrType);
      w.bool(args[1] as boolean);
      w.bool(args[2] as boolean);
      w.bool(args[3] as boolean);
      return;
    case OP_ARG.TypeStr:
      encodeIrType(w, args[0] as IrType);
      w.str(args[1] as string);
      return;
    case OP_ARG.TypeBoolStrStr:
      encodeIrType(w, args[0] as IrType);
      w.bool(args[1] as boolean);
      w.str(args[2] as string);
      w.str(args[3] as string);
      return;
    case OP_ARG.Str:
      w.str(args[0] as string);
      return;
    case OP_ARG.StrStr:
      w.str(args[0] as string);
      w.str(args[1] as string);
      return;
    case OP_ARG.StrType:
      w.str(args[0] as string);
      encodeIrType(w, args[1] as IrType);
      return;
    case OP_ARG.StrArray:
      writeStrArray(w, args[0] as readonly string[]);
      return;
    case OP_ARG.StrTypeArrayType: {
      w.str(args[0] as string);
      const params = args[1] as readonly IrType[];
      w.length(params.length);
      for (let i = 0; i < params.length; i++) encodeIrType(w, params[i]!);
      encodeIrType(w, args[2] as IrType);
      return;
    }
    case OP_ARG.TypeStrLoc:
      encodeIrType(w, args[0] as IrType);
      w.str(args[1] as string);
      encodeSrcLoc(w, args[2] as SrcLoc);
      return;
    case OP_ARG.LlVal: {
      const value = args[0] as { name: string; type: IrType };
      w.str(value.name);
      encodeIrType(w, value.type);
      return;
    }
    case OP_ARG.LlValBool: {
      const value = args[0] as { name: string; type: IrType };
      w.str(value.name);
      encodeIrType(w, value.type);
      w.bool(args[1] as boolean);
      return;
    }
  }
}

function decodeOpArgs(r: IrReader, op: string): unknown[] {
  const schema = OP_ARG_SCHEMAS.get(op);
  if (schema === undefined)
    throw new InternalCompilerError(`llvm emitter bug: no binary arg schema for journal op ${op}`);
  switch (schema) {
    case OP_ARG.None:
      return [];
    case OP_ARG.Type:
      return [decodeIrType(r)];
    case OP_ARG.TypeType:
      return [decodeIrType(r), decodeIrType(r)];
    case OP_ARG.TypeBool:
      return [decodeIrType(r), r.bool()];
    case OP_ARG.TypeOptBool: {
      const type = decodeIrType(r);
      return r.byte() === 0 ? [type] : [type, r.bool()];
    }
    case OP_ARG.TypeBoolOptBool: {
      const type = decodeIrType(r);
      const first = r.bool();
      return r.byte() === 0 ? [type, first] : [type, first, r.bool()];
    }
    case OP_ARG.TypeBoolBoolBool:
      return [decodeIrType(r), r.bool(), r.bool(), r.bool()];
    case OP_ARG.TypeStr:
      return [decodeIrType(r), r.str()];
    case OP_ARG.TypeBoolStrStr:
      return [decodeIrType(r), r.bool(), r.str(), r.str()];
    case OP_ARG.Str:
      return [r.str()];
    case OP_ARG.StrStr:
      return [r.str(), r.str()];
    case OP_ARG.StrType:
      return [r.str(), decodeIrType(r)];
    case OP_ARG.StrArray:
      return [readStrArray(r)];
    case OP_ARG.StrTypeArrayType: {
      const target = r.str();
      const count = r.length();
      const params = new Array<IrType>(count);
      for (let i = 0; i < count; i++) params[i] = decodeIrType(r);
      const ret = decodeIrType(r);
      return [target, params, ret];
    }
    case OP_ARG.TypeStrLoc:
      return [decodeIrType(r), r.str(), decodeSrcLoc(r)];
    case OP_ARG.LlVal:
      return [{ name: r.str(), type: decodeIrType(r) }];
    case OP_ARG.LlValBool:
      return [{ name: r.str(), type: decodeIrType(r) }, r.bool()];
  }
}

function encodeTableValue(w: IrWriter, table: string, value: unknown): void {
  switch (table) {
    case "decl":
      return;
    case "literal":
    case "cstr": {
      const v = value as { sym: string; len: number };
      w.str(v.sym);
      w.num(v.len);
      return;
    }
    case "literalEquality":
    case "imageData":
    case "mapOps":
    case "methodIdSlot":
    case "retainWrapper":
    case "releaseWrapper":
    case "unit":
    case "absent":
    case "retype":
    case "slots":
      w.str(value as string);
      return;
    case "bigint": {
      const v = value as { sym: string; value: string };
      w.str(v.sym);
      w.str(v.value);
      return;
    }
    case "arrayConst": {
      const v = value as { sym: string; type: "i32" | "double"; values: readonly string[] };
      w.str(v.sym);
      w.byte(v.type === "i32" ? 0 : 1);
      writeStrArray(w, v.values);
      return;
    }
    case "classObj": {
      const v = value as { nameSym: string; baseNameSym: string | null };
      w.str(v.nameSym);
      writeNullableStr(w, v.baseNameSym);
      return;
    }
    case "regex": {
      const v = value as { sym: string; src: string; fl: string; pattern: string; flags: string };
      w.str(v.sym);
      w.str(v.src);
      w.str(v.fl);
      w.str(v.pattern);
      w.str(v.flags);
      return;
    }
    case "regexReplacer": {
      const v = value as { sym: string; pattern: string; flags: string; replacement: string };
      w.str(v.sym);
      w.str(v.pattern);
      w.str(v.flags);
      w.str(v.replacement);
      return;
    }
    case "templateStrings": {
      const v = value as { sym: string; slots: readonly string[] };
      w.str(v.sym);
      writeStrArray(w, v.slots);
      return;
    }
    case "tag":
      w.num(value as number);
      return;
    default:
      throw new InternalCompilerError(
        `llvm emitter bug: no binary encoder for journal table ${table}`,
      );
  }
}

function decodeTableValue(r: IrReader, table: string): unknown {
  switch (table) {
    case "decl":
      return null;
    case "literal":
    case "cstr":
      return { sym: r.str(), len: r.num() };
    case "literalEquality":
    case "imageData":
    case "mapOps":
    case "methodIdSlot":
    case "retainWrapper":
    case "releaseWrapper":
    case "unit":
    case "absent":
    case "retype":
    case "slots":
      return r.str();
    case "bigint":
      return { sym: r.str(), value: r.str() };
    case "arrayConst":
      return {
        sym: r.str(),
        type: r.byte() === 0 ? ("i32" as const) : ("double" as const),
        values: readStrArray(r),
      };
    case "classObj":
      return { nameSym: r.str(), baseNameSym: readNullableStr(r) };
    case "regex":
      return { sym: r.str(), src: r.str(), fl: r.str(), pattern: r.str(), flags: r.str() };
    case "regexReplacer":
      return { sym: r.str(), pattern: r.str(), flags: r.str(), replacement: r.str() };
    case "templateStrings":
      return { sym: r.str(), slots: readStrArray(r) };
    case "tag":
      return r.num();
    default:
      throw new InternalCompilerError(
        `llvm emitter bug: no binary decoder for journal table ${table}`,
      );
  }
}

/** Encodes a worker range's `ChunkResult` into a compact binary buffer with
 * IrWriter (zero JSON.stringify, string-table deduplicated). */
export function encodeChunkResult(result: ChunkResult): Buffer {
  const w = new IrWriter();
  w.maxInternLength = 256;
  for (let i = 0; i < CHUNK_MAGIC.length; i++) w.byte(CHUNK_MAGIC[i]!);
  const f = result.flags;
  const flagBits =
    (f.usesCoroutines ? 1 << 0 : 0) |
    (f.usesTimers ? 1 << 1 : 0) |
    (f.usesPromises ? 1 << 2 : 0) |
    (f.usesGenSlots ? 1 << 3 : 0) |
    (f.needsUnionNone ? 1 << 4 : 0) |
    (f.needsNullableAbsent ? 1 << 5 : 0) |
    (f.needsDynAbsent ? 1 << 6 : 0) |
    (f.needsOom ? 1 << 7 : 0) |
    (f.needsBadTag ? 1 << 8 : 0) |
    (f.needsBadKey ? 1 << 9 : 0) |
    (f.needsRetainBox ? 1 << 10 : 0) |
    (((f.loopUnrollMask ?? 0) & 0x7) << 11);
  w.length(flagBits);
  writeStrArray(w, result.traceStubs);
  writeNullableStr(w, result.publishedNamesSym);
  writeStrArray(w, result.rcHelpers);
  writeStrArray(w, result.immortalValues);
  writeStrArray(w, result.fnValues);
  writeStrArray(w, result.arraySearchKinds);
  writeStrArray(w, result.recordCloneShapes);
  writeStrArray(w, result.elfProbeSemaphores);
  writeStrArray(w, result.awaitCallees);
  writeStrArray(w, result.adoptCallees);
  writeStrArray(w, result.directAwaitCallees);
  writeStrArray(w, result.inlineAwaitCallees);
  writeStrArray(w, result.fnHasSite ?? []);
  writeStrArray(w, result.ownedRefs ?? []);
  writeStrArray(w, result.fnHasReleaseBurst ?? []);
  const parkingScan = result.fnParkingScan ?? [];
  w.length(parkingScan.length);
  for (let i = 0; i < parkingScan.length; i++) {
    const item = parkingScan[i]!;
    w.str(item.fn);
    w.bool(item.parks);
    writeStrArray(w, item.mentions);
  }

  const entries = result.entries;
  w.length(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.kind === "entry") {
      w.byte(0);
      w.str(entry.table);
      w.str(entry.key);
      encodeTableValue(w, entry.table, entry.value);
    } else {
      w.byte(1);
      w.str(entry.name);
      w.str(entry.op);
      if (entry.file === undefined) w.byte(0);
      else {
        w.byte(1);
        w.str(entry.file);
      }
      encodeOpArgs(w, entry.op, entry.args);
    }
  }

  const debugRequests = result.debugRequests;
  w.length(debugRequests.length);
  for (let i = 0; i < debugRequests.length; i++) {
    const req = debugRequests[i]!;
    if (req.op === "function") {
      w.byte(0);
      w.str(req.fn);
      if (req.symbol === undefined) w.byte(0);
      else {
        w.byte(1);
        w.str(req.symbol);
      }
      w.str(req.result);
    } else if (req.op === "local") {
      w.byte(1);
      encodeIrLocal(w, req.local);
      w.str(req.fn);
      w.num(req.arg);
      w.bool(req.captured);
      w.str(req.result.variable);
      w.str(req.result.location);
    } else {
      w.byte(2);
      if (req.loc === null) w.byte(0);
      else {
        w.byte(1);
        encodeSrcLoc(w, req.loc);
      }
      w.str(req.fn);
      w.str(req.result);
    }
  }
  return w.finish();
}

/** Decodes a binary `ChunkResult` written by `encodeChunkResult` directly into
 * statically-typed objects (zero JSON.parse, zero dynamic boxed objects). */
export function decodeChunkResult(bytes: Uint8Array): ChunkResult {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const r = new IrReader(buf);
  for (let i = 0; i < CHUNK_MAGIC.length; i++) {
    if (r.byte() !== CHUNK_MAGIC[i]) throw new Error("chunk codec: invalid header");
  }
  const flagBits = r.length();
  const flags = {
    usesCoroutines: (flagBits & (1 << 0)) !== 0,
    usesTimers: (flagBits & (1 << 1)) !== 0,
    usesPromises: (flagBits & (1 << 2)) !== 0,
    usesGenSlots: (flagBits & (1 << 3)) !== 0,
    needsUnionNone: (flagBits & (1 << 4)) !== 0,
    needsNullableAbsent: (flagBits & (1 << 5)) !== 0,
    needsDynAbsent: (flagBits & (1 << 6)) !== 0,
    needsOom: (flagBits & (1 << 7)) !== 0,
    needsBadTag: (flagBits & (1 << 8)) !== 0,
    needsBadKey: (flagBits & (1 << 9)) !== 0,
    needsRetainBox: (flagBits & (1 << 10)) !== 0,
    loopUnrollMask: (flagBits >>> 11) & 0x7,
  };
  const traceStubs = readStrArray(r);
  const publishedNamesSym = readNullableStr(r);
  const rcHelpers = readStrArray(r);
  const immortalValues = readStrArray(r);
  const fnValues = readStrArray(r);
  const arraySearchKinds = readStrArray(r);
  const recordCloneShapes = readStrArray(r);
  const elfProbeSemaphores = readStrArray(r);
  const awaitCallees = readStrArray(r);
  const adoptCallees = readStrArray(r);
  const directAwaitCallees = readStrArray(r);
  const inlineAwaitCallees = readStrArray(r);
  const fnHasSite = readStrArray(r);
  const ownedRefs = readStrArray(r);
  const fnHasReleaseBurst = readStrArray(r);
  const parkingScanCount = r.length();
  const fnParkingScan = new Array<{
    readonly fn: string;
    readonly parks: boolean;
    readonly mentions: readonly string[];
  }>(parkingScanCount);
  for (let i = 0; i < parkingScanCount; i++) {
    const fn = r.str();
    const parks = r.bool();
    const mentions = readStrArray(r);
    fnParkingScan[i] = { fn, parks, mentions };
  }

  const entryCount = r.length();
  const entries = new Array<JournalEntry>(entryCount);
  for (let i = 0; i < entryCount; i++) {
    const kind = r.byte();
    if (kind === 0) {
      const table = r.str();
      const key = r.str();
      const value = decodeTableValue(r, table);
      entries[i] = { kind: "entry", table, key, value };
    } else if (kind === 1) {
      const name = r.str();
      const op = r.str();
      const file = r.byte() === 0 ? undefined : r.str();
      const args = decodeOpArgs(r, op);
      entries[i] =
        file === undefined ? { kind: "op", name, op, args } : { kind: "op", name, op, args, file };
    } else {
      throw new Error(`chunk codec: invalid journal entry kind ${kind}`);
    }
  }

  const debugCount = r.length();
  const debugRequests = new Array<DebugRequest>(debugCount);
  for (let i = 0; i < debugCount; i++) {
    const op = r.byte();
    if (op === 0) {
      const fn = r.str();
      const symbol = r.byte() === 0 ? undefined : r.str();
      const result = r.str();
      debugRequests[i] =
        symbol === undefined
          ? { op: "function", fn, result }
          : { op: "function", fn, symbol, result };
    } else if (op === 1) {
      const local = decodeIrLocal(r);
      const fn = r.str();
      const arg = r.num();
      const captured = r.bool();
      const variable = r.str();
      const location = r.str();
      debugRequests[i] = {
        op: "local",
        local,
        fn,
        arg,
        captured,
        result: { variable, location },
      };
    } else if (op === 2) {
      const loc = r.byte() === 0 ? null : decodeSrcLoc(r);
      const fn = r.str();
      const result = r.str();
      debugRequests[i] = { op: "location", loc, fn, result };
    } else {
      throw new Error(`chunk codec: invalid debug request kind ${op}`);
    }
  }
  if (!r.done()) throw new Error("chunk codec: trailing bytes after chunk result");
  return {
    entries,
    debugRequests,
    flags,
    traceStubs,
    publishedNamesSym,
    rcHelpers,
    immortalValues,
    fnValues,
    arraySearchKinds,
    recordCloneShapes,
    elfProbeSemaphores,
    awaitCallees,
    adoptCallees,
    directAwaitCallees,
    inlineAwaitCallees,
    fnHasSite,
    ...(ownedRefs.length > 0 ? { ownedRefs } : {}),
    ...(fnHasReleaseBurst.length > 0 ? { fnHasReleaseBurst } : {}),
    ...(fnParkingScan.length > 0 ? { fnParkingScan } : {}),
  };
}

/** Pre-decoded POD representation of a binary `ChunkResult` cached in resident
 * super-run / stackless entries so repeated merges replay directly from
 * pre-decoded arrays without re-running `IrReader.str()` across 21K functions.
 * Holds only plain strings/numbers/booleans and `JournalEntry` / `DebugRequest`
 * PODs (zero `IrModule` / `IrFunction` / AST references). */
export interface DecodedChunk {
  readonly flagBits: number;
  readonly traceStubs: readonly string[];
  readonly publishedNamesSym: string | null;
  readonly rcHelpers: readonly string[];
  readonly immortalValues: readonly string[];
  readonly fnValues: readonly string[];
  readonly arraySearchKinds: readonly string[];
  readonly recordCloneShapes: readonly string[];
  readonly elfProbeSemaphores: readonly string[];
  readonly awaitCallees: readonly string[];
  readonly adoptCallees: readonly string[];
  readonly directAwaitCallees: readonly string[];
  readonly inlineAwaitCallees: readonly string[];
  readonly fnHasSite: readonly string[];
  readonly ownedRefs: readonly string[];
  readonly fnHasReleaseBurst: readonly string[];
  readonly fnParkingScan: readonly {
    readonly fn: string;
    readonly parks: boolean;
    readonly mentions: readonly string[];
  }[];
  readonly entries: readonly JournalEntry[];
  readonly debugRequests: readonly DebugRequest[];
}

/** Decodes binary `ChunkResult` bytes once into a reusable POD `DecodedChunk`. */
export function decodeChunkForReplay(bytes: Uint8Array): DecodedChunk {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const r = new IrReader(buf);
  for (let i = 0; i < CHUNK_MAGIC.length; i++) {
    if (r.byte() !== CHUNK_MAGIC[i]) throw new Error("chunk codec: invalid header");
  }
  const flagBits = r.length();
  const traceStubs = readStrArray(r);
  const publishedNamesSym = readNullableStr(r);
  const rcHelpers = readStrArray(r);
  const immortalValues = readStrArray(r);
  const fnValues = readStrArray(r);
  const arraySearchKinds = readStrArray(r);
  const recordCloneShapes = readStrArray(r);
  const elfProbeSemaphores = readStrArray(r);
  const awaitCallees = readStrArray(r);
  const adoptCallees = readStrArray(r);
  const directAwaitCallees = readStrArray(r);
  const inlineAwaitCallees = readStrArray(r);
  const fnHasSite = readStrArray(r);
  const ownedRefs = readStrArray(r);
  const fnHasReleaseBurst = readStrArray(r);
  const parkingScanCount = r.length();
  const fnParkingScan = new Array<{
    readonly fn: string;
    readonly parks: boolean;
    readonly mentions: readonly string[];
  }>(parkingScanCount);
  for (let i = 0; i < parkingScanCount; i++) {
    const fn = r.str();
    const parks = r.bool();
    const mentions = readStrArray(r);
    fnParkingScan[i] = { fn, parks, mentions };
  }
  const entryCount = r.length();
  const entries = new Array<JournalEntry>(entryCount);
  for (let i = 0; i < entryCount; i++) {
    const kind = r.byte();
    if (kind === 0) {
      const table = r.str();
      const key = r.str();
      const value = decodeTableValue(r, table);
      entries[i] = { kind: "entry", table, key, value };
    } else if (kind === 1) {
      const name = r.str();
      const op = r.str();
      const file = r.byte() === 0 ? undefined : r.str();
      const args = decodeOpArgs(r, op);
      entries[i] =
        file === undefined ? { kind: "op", name, op, args } : { kind: "op", name, op, args, file };
    } else {
      throw new Error(`chunk codec: invalid journal entry kind ${kind}`);
    }
  }
  const debugCount = r.length();
  const debugRequests = new Array<DebugRequest>(debugCount);
  for (let i = 0; i < debugCount; i++) {
    const op = r.byte();
    if (op === 0) {
      const fn = r.str();
      const symbol = r.byte() === 0 ? undefined : r.str();
      const result = r.str();
      debugRequests[i] =
        symbol === undefined
          ? { op: "function", fn, result }
          : { op: "function", fn, symbol, result };
    } else if (op === 1) {
      const local = decodeIrLocal(r);
      const fn = r.str();
      const arg = r.num();
      const captured = r.bool();
      const variable = r.str();
      const location = r.str();
      debugRequests[i] = {
        op: "local",
        local,
        fn,
        arg,
        captured,
        result: { variable, location },
      };
    } else if (op === 2) {
      const loc = r.byte() === 0 ? null : decodeSrcLoc(r);
      const fn = r.str();
      const result = r.str();
      debugRequests[i] = { op: "location", loc, fn, result };
    } else {
      throw new Error(`chunk codec: invalid debug request kind ${op}`);
    }
  }
  if (!r.done()) throw new Error("chunk codec: trailing bytes after chunk result");
  return {
    flagBits,
    traceStubs,
    publishedNamesSym,
    rcHelpers,
    immortalValues,
    fnValues,
    arraySearchKinds,
    recordCloneShapes,
    elfProbeSemaphores,
    awaitCallees,
    adoptCallees,
    directAwaitCallees,
    inlineAwaitCallees,
    fnHasSite,
    ownedRefs,
    fnHasReleaseBurst,
    fnParkingScan,
    entries,
    debugRequests,
  };
}

/** Replays a pre-decoded `DecodedChunk` directly into `emitter` with zero
 * `IrReader` decoding. Produces the exact same emitter state and rename
 * function as `replayChunkBytes`. */
export function replayDecodedChunk(
  emitter: LlEmitter,
  decoded: DecodedChunk,
): ((text: string) => string) | null {
  const names = new Map<string, string>();
  const tags = new Map<number, number>();
  const entries = decoded.entries;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry === undefined) continue;
    if (entry.kind === "entry") {
      emitter.applyJournalEntry(entry.table, entry.key, entry.value, names, tags);
      continue;
    }
    const replay = replays.get(entry.op);
    if (replay === undefined)
      throw new Error(`llvm emitter bug: no replay for journal entry ${entry.op}`);
    const previousFile = emitter.currentFunctionFile;
    if (entry.file !== undefined) emitter.currentFunctionFile = entry.file;
    let replayed: string;
    try {
      replayed = replay(emitter, entry.args);
    } finally {
      emitter.currentFunctionFile = previousFile;
    }
    const own = stripSigil(replayed);
    const local = stripSigil(entry.name);
    if (contentOps.has(entry.op)) {
      if (own !== local)
        throw new InternalCompilerError(
          `llvm emitter bug: replaying ${entry.op} answered ${own}, journaled as ${local}`,
        );
    } else if (own !== local) {
      names.set(local, own);
    }
  }
  const debugIds = new Map<string, string>();
  if (decoded.debugRequests.length > 0) {
    emitter.replayDebugRequests(decoded.debugRequests, debugIds);
  }
  emitter.applyChunkMetadata(
    decoded.flagBits,
    decoded.traceStubs,
    decoded.publishedNamesSym,
    decoded.rcHelpers,
    decoded.immortalValues,
    decoded.fnValues,
    decoded.arraySearchKinds,
    decoded.recordCloneShapes,
    decoded.elfProbeSemaphores,
    decoded.awaitCallees,
    decoded.adoptCallees,
    decoded.directAwaitCallees,
    decoded.inlineAwaitCallees,
    decoded.fnHasSite,
    decoded.ownedRefs,
    decoded.fnHasReleaseBurst,
    decoded.fnParkingScan,
  );
  return renameChunkNullable(names, tags, debugIds);
}

/** Replays a binary `ChunkResult` written by `encodeChunkResult` directly from
 * `IrReader` into `emitter` without allocating intermediate `ChunkResult`,
 * `JournalEntry[]`, or string arrays. Returns `null` when the rename is the
 * identity function (zero numbered name collisions, zero TBAA tag renames,
 * zero debug ID renames) so callers can pass raw UTF-8 `Uint8Array` slices
 * straight through without decoding or scanning! */
export function replayChunkBytes(
  emitter: LlEmitter,
  bytes: Uint8Array,
): ((text: string) => string) | null {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const r = new IrReader(buf);
  for (let i = 0; i < CHUNK_MAGIC.length; i++) {
    if (r.byte() !== CHUNK_MAGIC[i]) throw new Error("chunk codec: invalid header");
  }
  const flagBits = r.length();
  const traceStubs = readStrArray(r);
  const publishedNamesSym = readNullableStr(r);
  const rcHelpers = readStrArray(r);
  const immortalValues = readStrArray(r);
  const fnValues = readStrArray(r);
  const arraySearchKinds = readStrArray(r);
  const recordCloneShapes = readStrArray(r);
  const elfProbeSemaphores = readStrArray(r);
  const awaitCallees = readStrArray(r);
  const adoptCallees = readStrArray(r);
  const directAwaitCallees = readStrArray(r);
  const inlineAwaitCallees = readStrArray(r);
  const fnHasSite = readStrArray(r);
  const ownedRefs = readStrArray(r);
  const fnHasReleaseBurst = readStrArray(r);
  const parkingScanCount = r.length();
  const fnParkingScan: {
    readonly fn: string;
    readonly parks: boolean;
    readonly mentions: readonly string[];
  }[] = new Array(parkingScanCount);
  for (let i = 0; i < parkingScanCount; i++) {
    const fn = r.str();
    const parks = r.bool();
    const mentions = readStrArray(r);
    fnParkingScan[i] = { fn, parks, mentions };
  }

  // Stream-replay journal entries directly without allocating `JournalEntry[]`.
  const names = new Map<string, string>();
  const tags = new Map<number, number>();
  const entryCount = r.length();
  for (let i = 0; i < entryCount; i++) {
    const kind = r.byte();
    if (kind === 0) {
      const table = r.str();
      const key = r.str();
      const value = decodeTableValue(r, table);
      emitter.applyJournalEntry(table, key, value, names, tags);
    } else if (kind === 1) {
      const name = r.str();
      const op = r.str();
      const file = r.byte() === 0 ? undefined : r.str();
      const args = decodeOpArgs(r, op);
      const replay = replays.get(op);
      if (replay === undefined)
        throw new Error(`llvm emitter bug: no replay for journal entry ${op}`);
      const previousFile = emitter.currentFunctionFile;
      if (file !== undefined) emitter.currentFunctionFile = file;
      let replayed: string;
      try {
        replayed = replay(emitter, args);
      } finally {
        emitter.currentFunctionFile = previousFile;
      }
      const own = stripSigil(replayed);
      const local = stripSigil(name);
      if (contentOps.has(op)) {
        if (own !== local)
          throw new InternalCompilerError(
            `llvm emitter bug: replaying ${op} answered ${own}, journaled as ${local}`,
          );
      } else if (own !== local) {
        names.set(local, own);
      }
    } else {
      throw new Error(`chunk codec: invalid journal entry kind ${kind}`);
    }
  }

  const debugCount = r.length();
  const debugIds = new Map<string, string>();
  if (debugCount > 0) {
    const debugRequests = new Array<DebugRequest>(debugCount);
    for (let i = 0; i < debugCount; i++) {
      const op = r.byte();
      if (op === 0) {
        const fn = r.str();
        const symbol = r.byte() === 0 ? undefined : r.str();
        const result = r.str();
        debugRequests[i] =
          symbol === undefined
            ? { op: "function", fn, result }
            : { op: "function", fn, symbol, result };
      } else if (op === 1) {
        const local = decodeIrLocal(r);
        const fn = r.str();
        const arg = r.num();
        const captured = r.bool();
        const variable = r.str();
        const location = r.str();
        debugRequests[i] = {
          op: "local",
          local,
          fn,
          arg,
          captured,
          result: { variable, location },
        };
      } else if (op === 2) {
        const loc = r.byte() === 0 ? null : decodeSrcLoc(r);
        const fn = r.str();
        const result = r.str();
        debugRequests[i] = { op: "location", loc, fn, result };
      } else {
        throw new Error(`chunk codec: invalid debug request kind ${op}`);
      }
    }
    emitter.replayDebugRequests(debugRequests, debugIds);
  }
  if (!r.done()) throw new Error("chunk codec: trailing bytes after chunk result");

  emitter.applyChunkMetadata(
    flagBits,
    traceStubs,
    publishedNamesSym,
    rcHelpers,
    immortalValues,
    fnValues,
    arraySearchKinds,
    recordCloneShapes,
    elfProbeSemaphores,
    awaitCallees,
    adoptCallees,
    directAwaitCallees,
    inlineAwaitCallees,
    fnHasSite,
    ownedRefs,
    fnHasReleaseBurst,
    fnParkingScan,
  );
  return renameChunkNullable(names, tags, debugIds);
}

/** Replays a range's entries on the merging emitter, in record order, and
 * records the renames from the range's names to its own in `names`. */
export function replayJournal(
  emitter: LlEmitter,
  entries: readonly JournalEntry[],
  names: Map<string, string>,
  tags: Map<number, number>,
): void {
  for (const entry of entries) {
    if (entry.kind === "entry") {
      emitter.applyJournalEntry(entry.table, entry.key, entry.value, names, tags);
      continue;
    }
    const replay = replays.get(entry.op);
    if (replay === undefined)
      throw new Error(`llvm emitter bug: no replay for journal entry ${entry.op}`);
    // A site replayed outside its function (a range's functions merge
    // between bodies) still knows the file whose inline-cache table it
    // belongs to.
    const previousFile = emitter.currentFunctionFile;
    if (entry.file !== undefined) emitter.currentFunctionFile = entry.file;
    let replayed: string;
    try {
      replayed = replay(emitter, entry.args);
    } finally {
      emitter.currentFunctionFile = previousFile;
    }
    const own = stripSigil(replayed);
    const local = stripSigil(entry.name);
    if (contentOps.has(entry.op)) {
      // The name is a digest of the arguments, which replay just repeated:
      // a different answer would give two definitions one name.
      if (own !== local)
        throw new InternalCompilerError(
          `llvm emitter bug: replaying ${entry.op} answered ${own}, journaled as ${local}`,
        );
      continue;
    }
    if (own !== local) names.set(local, own);
  }
}

/** The rename of a range's text: numbered names (`names`, without the
 * sigil), field alias tags (`tags`) and debug metadata ids (`debugIds`,
 * `!N`). One scan for each kind of name: a numbered name starts `sc_`
 * after a character that cannot be part of a name, and ends at the last
 * digit after its counter prefix. */
/** Nullable variant of `renameChunk`: returns `null` when the rename is the
 * exact identity function (zero numbered name renames, zero TBAA tag renames,
 * zero debug ID renames) so callers can pass raw UTF-8 `Uint8Array` slices
 * through with zero decoding or scanning. */
export function renameChunkNullable(
  names: ReadonlyMap<string, string>,
  tags: ReadonlyMap<number, number>,
  debugIds: ReadonlyMap<string, string> = new Map(),
): ((text: string) => string) | null {
  const prefixes = new Set<string>();
  const char3Allowed = new Uint8Array(128);
  for (const [name, own] of names) {
    if (name === own) continue;
    const prefix = name.replace(/\d+$/, "");
    prefixes.add(prefix);
    if (name.length > 3) {
      const c3 = name.charCodeAt(3);
      if (c3 < 128) char3Allowed[c3] = 1;
    }
  }
  let hasTagRename = false;
  for (const [k, v] of tags) {
    if (k !== v) {
      hasTagRename = true;
      break;
    }
  }
  let debugIdTable: (string | undefined)[] | null = null;
  let debugIdMax = -1;
  if (debugIds.size > 0) {
    let maxN = -1;
    for (const [k, v] of debugIds) {
      if (k === v) continue;
      if (k.length > 1 && k.charCodeAt(0) === 33) {
        const n = Number(k.slice(1));
        if (Number.isInteger(n) && n >= 0 && n > maxN) maxN = n;
      }
    }
    if (maxN >= 0) {
      debugIdTable = new Array<string | undefined>(maxN + 1);
      debugIdMax = maxN;
      for (const [k, v] of debugIds) {
        if (k === v) continue;
        if (k.length > 1 && k.charCodeAt(0) === 33) {
          const n = Number(k.slice(1));
          if (Number.isInteger(n) && n >= 0 && n <= maxN) debugIdTable[n] = v;
        }
      }
    }
  }
  if (prefixes.size === 0 && !hasTagRename && debugIdTable === null) return null;
  return (text) => {
    let out = prefixes.size === 0 ? text : renameNames(text, names, prefixes, char3Allowed);
    if (hasTagRename) out = renameTags(out, tags);
    if (debugIdTable !== null) out = renameDebugIds(out, debugIdTable, debugIdMax);
    return out;
  };
}

export function renameChunk(
  names: ReadonlyMap<string, string>,
  tags: ReadonlyMap<number, number>,
  debugIds: ReadonlyMap<string, string> = new Map(),
): (text: string) => string {
  const fn = renameChunkNullable(names, tags, debugIds);
  return fn !== null ? fn : (text) => text;
}

/** Renames metadata references `!N` outside string literals and comments.
 * Debug builds attach no alias tags, so every such reference in a
 * function's text is a debug metadata id. A string literal or a comment
 * (`;` outside a string literal) ends at the end of its line; a quote
 * inside a string literal is escaped (`\22`). */
function renameDebugIds(
  text: string,
  idTable: readonly (string | undefined)[],
  maxId: number,
): string {
  const len = text.length;
  const parts: string[] = [];
  let copied = 0;
  // The line of the reference being looked at, and whether the reference
  // is inside a string literal or a comment there. The next quote and
  // semicolon positions only move forward, so each is found once.
  // Fast path: skip newline scanning completely unless a quote or semicolon
  // appears before the current `!` reference.
  let lineEnd = -1;
  let quoted = false;
  let comment = false;
  let quote = text.indexOf('"');
  let semicolon = text.indexOf(";");
  for (let at = text.indexOf("!"); at >= 0; at = text.indexOf("!", at + 1)) {
    const needQuoteOrComment = (quote >= 0 && quote < at) || (semicolon >= 0 && semicolon < at);
    if (at > lineEnd) {
      quoted = false;
      comment = false;
      if (needQuoteOrComment) {
        lineEnd = text.indexOf("\n", at);
        if (lineEnd < 0) lineEnd = len;
        const lineStart = text.lastIndexOf("\n", at) + 1;
        while (quote >= 0 && quote < lineStart) quote = text.indexOf('"', quote + 1);
        while (semicolon >= 0 && semicolon < lineStart)
          semicolon = text.indexOf(";", semicolon + 1);
      }
    }
    if (needQuoteOrComment) {
      while (!comment) {
        const nextQuote = quote >= 0 && quote < at ? quote : -1;
        const nextSemicolon = semicolon >= 0 && semicolon < at ? semicolon : -1;
        if (nextQuote < 0 && nextSemicolon < 0) break;
        if (nextQuote >= 0 && (nextSemicolon < 0 || nextQuote < nextSemicolon)) {
          quoted = !quoted;
          quote = text.indexOf('"', quote + 1);
        } else {
          if (!quoted) comment = true;
          semicolon = text.indexOf(";", semicolon + 1);
        }
      }
    }
    if (quoted || comment) continue;
    if (at > 0 && isNameChar(text.charCodeAt(at - 1))) continue;
    let end = at + 1;
    if (end >= len) break;
    const c0 = text.charCodeAt(end);
    if (c0 < 48 || c0 > 57) continue;
    let num = c0 - 48;
    end++;
    while (end < len) {
      const ch = text.charCodeAt(end);
      if (ch < 48 || ch > 57) break;
      num = num * 10 + (ch - 48);
      end++;
    }
    if (end < len && isNameChar(text.charCodeAt(end))) continue;
    if (num > maxId) continue;
    const own = idTable[num];
    if (own === undefined) continue;
    parts.push(text.slice(copied, at), own);
    copied = end;
  }
  if (copied === 0) return text;
  parts.push(text.slice(copied));
  return parts.join("");
}

function renameNames(
  text: string,
  names: ReadonlyMap<string, string>,
  prefixes: ReadonlySet<string>,
  char3Allowed: Uint8Array,
): string {
  const len = text.length;
  // Fast path: when only a few counter prefixes actually got renumbered
  // (typically 1-2, e.g. `sc_ics_` / `sc_dyn_`), search for those exact prefix
  // strings instead of generic `"sc_"` (100x fewer false hits over 500MB IR).
  if (prefixes.size <= 4) {
    const prefixList: string[] = [];
    for (const p of prefixes) prefixList.push(p);
    if (prefixList.length === 1) {
      const p0 = prefixList[0]!;
      const pLen = p0.length;
      const parts: string[] = [];
      let copied = 0;
      for (let at = text.indexOf(p0); at >= 0; at = text.indexOf(p0, at + pLen)) {
        if (at > 0 && isNameChar(text.charCodeAt(at - 1))) continue;
        const end = at + pLen;
        if (end >= len || !isDigit(text.charCodeAt(end))) continue;
        let last = end;
        while (last < len && isDigit(text.charCodeAt(last))) last++;
        const own = names.get(text.slice(at, last));
        if (own === undefined) continue;
        parts.push(text.slice(copied, at), own);
        copied = last;
      }
      if (copied === 0) return text;
      parts.push(text.slice(copied));
      return parts.join("");
    }
    const k = prefixList.length;
    const nextPos = new Int32Array(k);
    for (let i = 0; i < k; i++) nextPos[i] = text.indexOf(prefixList[i]!);
    const parts: string[] = [];
    let copied = 0;
    for (;;) {
      let bestIdx = -1;
      let bestPos = len;
      for (let i = 0; i < k; i++) {
        const pos = nextPos[i]!;
        if (pos >= 0 && pos < bestPos) {
          bestPos = pos;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      const p = prefixList[bestIdx]!;
      const pLen = p.length;
      const at = bestPos;
      let advance = at + pLen;
      if (at >= copied && (at === 0 || !isNameChar(text.charCodeAt(at - 1)))) {
        const end = at + pLen;
        if (end < len && isDigit(text.charCodeAt(end))) {
          let last = end;
          while (last < len && isDigit(text.charCodeAt(last))) last++;
          const own = names.get(text.slice(at, last));
          if (own !== undefined) {
            parts.push(text.slice(copied, at), own);
            copied = last;
            advance = last;
          }
        }
      }
      nextPos[bestIdx] = text.indexOf(p, advance);
      if (copied > at) {
        for (let i = 0; i < k; i++) {
          const pos = nextPos[i]!;
          if (pos >= 0 && pos < copied) nextPos[i] = text.indexOf(prefixList[i]!, copied);
        }
      }
    }
    if (copied === 0) return text;
    parts.push(text.slice(copied));
    return parts.join("");
  }

  const parts: string[] = [];
  let copied = 0;
  for (let at = text.indexOf("sc_"); at >= 0; at = text.indexOf("sc_", at + 3)) {
    const nextIdx = at + 3;
    if (nextIdx >= len) break;
    const c3 = text.charCodeAt(nextIdx);
    if (c3 < 128 && char3Allowed[c3] === 0) continue;
    if (at > 0 && isNameChar(text.charCodeAt(at - 1))) continue;
    // The counter prefix ends where the digits start; the number ends at
    // the last digit.
    let end = nextIdx;
    while (end < len && isNameChar(text.charCodeAt(end)) && !isDigit(text.charCodeAt(end))) end++;
    if (end === len || !isDigit(text.charCodeAt(end))) continue;
    if (!prefixes.has(text.slice(at, end))) continue;
    let last = end;
    while (last < len && isDigit(text.charCodeAt(last))) last++;
    const own = names.get(text.slice(at, last));
    if (own === undefined) continue;
    parts.push(text.slice(copied, at), own);
    copied = last;
  }
  if (copied === 0) return text;
  parts.push(text.slice(copied));
  return parts.join("");
}

function renameTags(text: string, tags: ReadonlyMap<number, number>): string {
  const marker = "!tbaa !";
  const parts: string[] = [];
  const len = text.length;
  let copied = 0;
  for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + marker.length)) {
    const start = at + marker.length;
    if (start >= len) break;
    const c0 = text.charCodeAt(start);
    if (c0 < 48 || c0 > 57) continue;
    let num = c0 - 48;
    let end = start + 1;
    while (end < len) {
      const ch = text.charCodeAt(end);
      if (ch < 48 || ch > 57) break;
      num = num * 10 + (ch - 48);
      end++;
    }
    const own = tags.get(num);
    if (own === undefined) continue;
    parts.push(text.slice(copied, start), String(own));
    copied = end;
  }
  if (copied === 0) return text;
  parts.push(text.slice(copied));
  return parts.join("");
}

/** `[-$._A-Za-z0-9]`: a character of an LLVM identifier. */
function isNameChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code === 45 ||
    code === 46
  );
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function stripSigil(name: string): string {
  return name.startsWith("@") ? name.slice(1) : name;
}
