/** Zero-JSON binary VO1 semantic query codec for in-process borrowed tsgo sessions.
 *
 * Matches `tsc/internal/api/borrowed_vo1.go` byte-for-byte:
 *   - Reply magic: `"VO1S"` (`0x56, 0x4f, 0x31, 0x53`), u8 kind (1..6), payload.
 *   - Request magic: `"VO1R"` (`0x56, 0x4f, 0x31, 0x52`), u32 fieldMask, packed fields.
 *   - Session-interned `Ts71SourceFileDescriptor` table (`files[fileIdx]`) and
 *     session-deduplicated `SemanticSymbol` (`symbols[refId]`), `SemanticType`
 *     (`project.types.get(id)`), and `SemanticSignature` (`project.signatures.get(id)`). */
import type {
  SemanticQuery,
  SemanticSignature,
  SemanticSymbol,
  SemanticType,
  Ts71CompactReference,
  Ts71SignatureData,
  Ts71SourceFileDescriptor,
  Ts71SymbolData,
  Ts71SymbolReference,
  Ts71SymbolTable,
  Ts71TypeData,
} from "./semantic-model.js";

const VO1_REPLY_M0 = 0x56; // 'V'
const VO1_REPLY_M1 = 0x4f; // 'O'
const VO1_REPLY_M2 = 0x31; // '1'
const VO1_REPLY_M3 = 0x53; // 'S'

const VO1_REQ_M0 = 0x56;
const VO1_REQ_M1 = 0x4f;
const VO1_REQ_M2 = 0x31;
const VO1_REQ_M3 = 0x52; // 'R'

const VO1_KIND_TYPE_ONE = 1;
const VO1_KIND_TYPE_ARR = 2;
const VO1_KIND_SYM_ONE = 3;
const VO1_KIND_SYM_ARR = 4;
const VO1_KIND_SIG_ONE = 5;
const VO1_KIND_SIG_ARR = 6;

const VO1_ITEM_NULL = 0;
const VO1_ITEM_FULL = 1;
const VO1_ITEM_REF = 2;

const VO1_REQ_LOCATION = 1 << 0;
const VO1_REQ_LOCATIONS = 1 << 1;
const VO1_REQ_OBJECT_ID = 1 << 2;
const VO1_REQ_TYPE = 1 << 3;
const VO1_REQ_SIGNATURE = 1 << 4;
const VO1_REQ_SYMBOL = 1 << 5;
const VO1_REQ_SYMBOLS = 1 << 6;
const VO1_REQ_FILE = 1 << 7;
const VO1_REQ_KIND = 1 << 8;
const VO1_REQ_NAME = 1 << 9;
const VO1_REQ_INDEX = 1 << 10;
const VO1_REQ_SOURCE = 1 << 11;
const VO1_REQ_TARGET = 1 << 12;
const VO1_REQ_FLAGS = 1 << 13;
const VO1_REQ_MEANING = 1 << 14;
const VO1_REQ_EXCL_GLOBAL = 1 << 15;
const VO1_REQ_POSITION = 1 << 16;
const VO1_REQ_POSITIONS = 1 << 17;

/** Methods supported directly by `borrowed_vo1.go`'s `dispatchVO1Request`. */
const VO1_REQ_METHODS = new Set([
  "getSourceFile",
  "getTypeAtLocation",
  "getTypeAtLocations",
  "getSymbolAtLocation",
  "getSymbolsAtLocations",
  "getContextualType",
  "getContextualTypes",
  "getResolvedSignature",
  "getResolvedSignatures",
  "getTypeOfSymbol",
  "getTypesOfSymbols",
  "getDeclaredTypeOfSymbol",
  "getTypeOfSymbolAtLocation",
  "getTypeFromTypeNode",
  "getAliasedSymbol",
  "getParentOfSymbol",
  "getExportSymbolOfSymbol",
  "getMembersOfSymbol",
  "getExportsOfSymbol",
  "getSignaturesOfType",
  "getSignatureFromDeclaration",
  "getReturnTypeOfSignature",
  "getRestTypeOfSignature",
  "getParameterType",
  "getPropertiesOfType",
  "getPropertyOfType",
  "getApparentType",
  "getNonNullableType",
  "getWidenedType",
  "getBaseTypeOfLiteralType",
  "getConstraintOfTypeParameter",
  "getBaseConstraintOfType",
  "getBaseTypes",
  "getTypeArguments",
  "getTypesOfType",
  "getSymbolOfType",
  "getAliasSymbolOfType",
  "getTargetOfType",
  "getFreshTypeOfType",
  "getRegularTypeOfType",
  "getObjectTypeOfType",
  "getIndexTypeOfType",
  "getCheckTypeOfType",
  "getExtendsTypeOfType",
  "getBaseTypeOfType",
  "getConstraintOfType",
  "getTargetOfSignature",
  "getTypeParametersOfType",
  "getOuterTypeParametersOfType",
  "getLocalTypeParametersOfType",
  "getAliasTypeArgumentsOfType",
  "getTypeParametersOfSignature",
  "getParametersOfSignature",
  "getThisParameterOfSignature",
  "getTrueTypeOfConditionalType",
  "getFalseTypeOfConditionalType",
  "getShorthandAssignmentValueSymbol",
  "getExportSpecifierLocalTargetSymbol",
]);

export function isVo1SemanticReply(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 5 &&
    bytes[0] === VO1_REPLY_M0 &&
    bytes[1] === VO1_REPLY_M1 &&
    bytes[2] === VO1_REPLY_M2 &&
    bytes[3] === VO1_REPLY_M3
  );
}

/** Per-snapshot interned descriptor & symbol reference tables for VO1S/VO1R frames. */
export class Vo1SessionState {
  readonly files: (Ts71SourceFileDescriptor | undefined)[] = [];
  readonly fileIdxByNodeId = new Map<string, number>();
  readonly symbols: (SemanticSymbol | undefined)[] = [undefined];

  rememberFile(idx: number, fd: Ts71SourceFileDescriptor): void {
    this.files[idx] = fd;
    this.fileIdxByNodeId.set(fd.nodeId, idx);
  }

  rememberSymbol(refId: number, sym: SemanticSymbol): void {
    this.symbols[refId] = sym;
  }

  clear(): void {
    this.files.length = 0;
    this.fileIdxByNodeId.clear();
    this.symbols.length = 1;
  }
}

class Vo1Reader {
  pos = 5;
  readonly dv: DataView;
  constructor(readonly b: Uint8Array) {
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  private need(n: number): void {
    if (n < 0 || n > this.b.length - this.pos) {
      throw new Error(`VO1S: truncated frame at offset ${this.pos} (need ${n}, len ${this.b.length})`);
    }
  }
  u8(): number {
    this.need(1);
    const v = this.b[this.pos]!;
    this.pos += 1;
    return v;
  }
  u32(): number {
    this.need(4);
    const v = this.dv.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }
  i32(): number {
    this.need(4);
    const v = this.dv.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }
  u64(): number {
    this.need(8);
    const lo = this.dv.getUint32(this.pos, true);
    const hi = this.dv.getUint32(this.pos + 4, true);
    this.pos += 8;
    return lo + hi * 0x100000000;
  }
  f64(): number {
    this.need(8);
    const v = this.dv.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }
  str(): string {
    const n = this.u32();
    this.need(n);
    const start = this.pos;
    this.pos = start + n;
    if (n === 0) return "";
    return Buffer.from(this.b.buffer, this.b.byteOffset + start, n).toString("utf8");
  }
  u32Array(): number[] {
    const n = this.u32();
    this.need(n * 4);
    const out = new Array<number>(n);
    for (let i = 0; i < n; i += 1) out[i] = this.u32();
    return out;
  }
  compactSym(): Ts71CompactReference {
    const id = this.u64();
    const file = this.str();
    return file === "" ? { id } : { id, file };
  }
}

function readOneSymbol(
  r: Vo1Reader,
  state: Vo1SessionState,
  build: (data: Ts71SymbolData) => SemanticSymbol,
): SemanticSymbol | undefined {
  const tag = r.u8();
  if (tag === VO1_ITEM_NULL) return undefined;
  if (tag === VO1_ITEM_REF) {
    const refId = r.u32();
    const cached = state.symbols[refId];
    if (cached === undefined) throw new Error(`VO1S: unknown symbol ref ${refId}`);
    return cached;
  }
  if (tag !== VO1_ITEM_FULL) throw new Error(`VO1S: invalid symbol tag ${tag}`);
  const refId = r.u32();
  const kind = r.u8();
  const id = r.u64();
  let reference: Ts71SymbolReference;
  if (kind === 0) {
    const isDef = r.u8();
    const fileIdx = r.u32();
    let fd: Ts71SourceFileDescriptor | undefined;
    if (isDef === 1) {
      fd = {
        fileName: r.str(),
        path: r.str(),
        contentHash: r.str(),
        parseOptionsKey: r.str(),
        scriptKind: r.u32(),
        nodeId: r.str(),
      };
      state.rememberFile(fileIdx, fd);
    } else {
      fd = state.files[fileIdx];
      if (fd === undefined) throw new Error(`VO1S: unknown file index ${fileIdx}`);
    }
    reference = { kind: 0, file: fd, id };
  } else {
    const snapshot = r.u64();
    const project = r.u32();
    reference = { kind, snapshot, project, id };
  }
  const name = r.str();
  const flags = r.u32();
  const checkFlags = r.u32();
  const mask = r.u8();
  const data: Ts71SymbolData = { reference, name, flags, checkFlags };
  if ((mask & (1 << 0)) !== 0) {
    const n = r.u32();
    const decls = new Array<string>(n);
    for (let i = 0; i < n; i += 1) decls[i] = r.str();
    data.declarations = decls;
  }
  if ((mask & (1 << 1)) !== 0) data.valueDeclaration = r.str();
  if ((mask & (1 << 2)) !== 0) data.parent = r.compactSym();
  if ((mask & (1 << 3)) !== 0) data.exportSymbol = r.compactSym();
  const sym = build(data);
  state.rememberSymbol(refId, sym);
  return sym;
}

function readOneType(
  r: Vo1Reader,
  cached: (id: number) => SemanticType | undefined,
  build: (data: Ts71TypeData) => SemanticType,
): SemanticType | undefined {
  const tag = r.u8();
  if (tag === VO1_ITEM_NULL) return undefined;
  if (tag === VO1_ITEM_REF) {
    const id = r.u32();
    const hit = cached(id);
    if (hit === undefined) throw new Error(`VO1S: unknown type ref ${id}`);
    return hit;
  }
  if (tag !== VO1_ITEM_FULL) throw new Error(`VO1S: invalid type tag ${tag}`);
  const id = r.u32();
  const flags = r.u32();
  const objectFlags = r.u32();
  const mask = r.u32();
  const data: Ts71TypeData = { id, flags };
  if (objectFlags !== 0) data.objectFlags = objectFlags;
  if ((mask & (1 << 0)) !== 0) data.isTupleType = true;
  if ((mask & (1 << 1)) !== 0) data.isThisType = true;
  if ((mask & (1 << 2)) !== 0) data.readonly = r.u8() !== 0;
  if ((mask & (1 << 3)) !== 0) {
    const vk = r.u8();
    if (vk === 0) data.value = null;
    else if (vk === 1) data.value = r.u8() !== 0;
    else if (vk === 2) data.value = r.f64();
    else if (vk === 3) data.value = r.str();
  }
  if ((mask & (1 << 4)) !== 0) data.freshType = r.u32();
  if ((mask & (1 << 5)) !== 0) data.regularType = r.u32();
  if ((mask & (1 << 6)) !== 0) data.target = r.u32();
  if ((mask & (1 << 7)) !== 0) data.typeParameters = r.u32Array();
  if ((mask & (1 << 8)) !== 0) data.outerTypeParameters = r.u32Array();
  if ((mask & (1 << 9)) !== 0) data.localTypeParameters = r.u32Array();
  if ((mask & (1 << 10)) !== 0) data.elementFlags = r.u32Array();
  if ((mask & (1 << 11)) !== 0) data.fixedLength = r.i32();
  if ((mask & (1 << 12)) !== 0) data.objectType = r.u32();
  if ((mask & (1 << 13)) !== 0) data.indexType = r.u32();
  if ((mask & (1 << 14)) !== 0) data.checkType = r.u32();
  if ((mask & (1 << 15)) !== 0) data.extendsType = r.u32();
  if ((mask & (1 << 16)) !== 0) data.baseType = r.u32();
  if ((mask & (1 << 17)) !== 0) data.substConstraint = r.u32();
  if ((mask & (1 << 18)) !== 0) {
    const n = r.u32();
    const texts = new Array<string>(n);
    for (let i = 0; i < n; i += 1) texts[i] = r.str();
    data.texts = texts;
  }
  if ((mask & (1 << 19)) !== 0) data.intrinsicName = r.str();
  if ((mask & (1 << 20)) !== 0) data.aliasTypeArguments = r.u32Array();
  if ((mask & (1 << 21)) !== 0) data.aliasSymbol = r.compactSym();
  if ((mask & (1 << 22)) !== 0) data.symbol = r.compactSym();
  return build(data);
}

function readOneSignature(
  r: Vo1Reader,
  cached: (id: number) => SemanticSignature | undefined,
  build: (data: Ts71SignatureData) => SemanticSignature,
): SemanticSignature | undefined {
  const tag = r.u8();
  if (tag === VO1_ITEM_NULL) return undefined;
  if (tag === VO1_ITEM_REF) {
    const id = r.u64();
    const hit = cached(id);
    if (hit === undefined) throw new Error(`VO1S: unknown signature ref ${id}`);
    return hit;
  }
  if (tag !== VO1_ITEM_FULL) throw new Error(`VO1S: invalid signature tag ${tag}`);
  const id = r.u64();
  const flags = r.u32();
  const mask = r.u8();
  const data: Ts71SignatureData = { id, flags };
  if ((mask & (1 << 0)) !== 0) data.declaration = r.str();
  if ((mask & (1 << 1)) !== 0) data.typeParameters = r.u32Array();
  if ((mask & (1 << 2)) !== 0) {
    const n = r.u32();
    const params = new Array<Ts71CompactReference>(n);
    for (let i = 0; i < n; i += 1) params[i] = r.compactSym();
    data.parameters = params;
  }
  if ((mask & (1 << 3)) !== 0) data.thisParameter = r.compactSym();
  if ((mask & (1 << 4)) !== 0) data.target = r.u64();
  return build(data);
}

export function decodeVo1Type(
  bytes: Uint8Array,
  cached: (id: number) => SemanticType | undefined,
  build: (data: Ts71TypeData) => SemanticType,
): SemanticType | undefined {
  if (bytes[4] !== VO1_KIND_TYPE_ONE) throw new Error(`VO1S: expected type kind, got ${bytes[4]}`);
  return readOneType(new Vo1Reader(bytes), cached, build);
}

export function decodeVo1Types(
  bytes: Uint8Array,
  cached: (id: number) => SemanticType | undefined,
  build: (data: Ts71TypeData) => SemanticType,
): (SemanticType | undefined)[] {
  if (bytes[4] !== VO1_KIND_TYPE_ARR) throw new Error(`VO1S: expected types kind, got ${bytes[4]}`);
  const r = new Vo1Reader(bytes);
  const n = r.u32();
  const out = new Array<SemanticType | undefined>(n);
  for (let i = 0; i < n; i += 1) out[i] = readOneType(r, cached, build);
  return out;
}

export function decodeVo1Symbol(
  bytes: Uint8Array,
  state: Vo1SessionState,
  build: (data: Ts71SymbolData) => SemanticSymbol,
): SemanticSymbol | undefined {
  if (bytes[4] !== VO1_KIND_SYM_ONE) throw new Error(`VO1S: expected symbol kind, got ${bytes[4]}`);
  return readOneSymbol(new Vo1Reader(bytes), state, build);
}

export function decodeVo1Symbols(
  bytes: Uint8Array,
  state: Vo1SessionState,
  build: (data: Ts71SymbolData) => SemanticSymbol,
): (SemanticSymbol | undefined)[] {
  if (bytes[4] !== VO1_KIND_SYM_ARR) throw new Error(`VO1S: expected symbols kind, got ${bytes[4]}`);
  const r = new Vo1Reader(bytes);
  const n = r.u32();
  const out = new Array<SemanticSymbol | undefined>(n);
  for (let i = 0; i < n; i += 1) out[i] = readOneSymbol(r, state, build);
  return out;
}

export function decodeVo1Signature(
  bytes: Uint8Array,
  cached: (id: number) => SemanticSignature | undefined,
  build: (data: Ts71SignatureData) => SemanticSignature,
): SemanticSignature | undefined {
  if (bytes[4] !== VO1_KIND_SIG_ONE) throw new Error(`VO1S: expected sig kind, got ${bytes[4]}`);
  return readOneSignature(new Vo1Reader(bytes), cached, build);
}

export function decodeVo1Signatures(
  bytes: Uint8Array,
  cached: (id: number) => SemanticSignature | undefined,
  build: (data: Ts71SignatureData) => SemanticSignature,
): (SemanticSignature | undefined)[] {
  if (bytes[4] !== VO1_KIND_SIG_ARR) throw new Error(`VO1S: expected sigs kind, got ${bytes[4]}`);
  const r = new Vo1Reader(bytes);
  const n = r.u32();
  const out = new Array<SemanticSignature | undefined>(n);
  for (let i = 0; i < n; i += 1) out[i] = readOneSignature(r, cached, build);
  return out;
}

class Vo1Writer {
  buf: Uint8Array;
  dv: DataView;
  pos = 0;
  constructor(cap = 256) {
    this.buf = new Uint8Array(cap);
    this.dv = new DataView(this.buf.buffer);
  }
  private ensure(extra: number): void {
    const need = this.pos + extra;
    if (need <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < need) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
    this.dv = new DataView(grown.buffer);
  }
  u8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }
  u32(v: number): void {
    this.ensure(4);
    this.dv.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }
  u64(v: number): void {
    this.ensure(8);
    const lo = v >>> 0;
    const hi = Math.floor(v / 0x100000000) >>> 0;
    this.dv.setUint32(this.pos, lo, true);
    this.dv.setUint32(this.pos + 4, hi, true);
    this.pos += 8;
  }
  str(s: string): void {
    const bytes = Buffer.from(s, "utf8");
    this.ensure(4 + bytes.length);
    this.dv.setUint32(this.pos, bytes.length >>> 0, true);
    this.pos += 4;
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }
  finish(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

const VO1_REQ_SYMBOL_PROPERTY_METHODS = new Set([
  "getParentOfSymbol",
  "getExportSymbolOfSymbol",
  "getMembersOfSymbol",
  "getExportsOfSymbol",
]);

const VO1_REQ_OBJECT_ID_METHODS = new Map<string, "type" | "signature">([
  ["getApparentType", "type"],
  ["getConstraintOfTypeParameter", "type"],
  ["getNonNullableType", "type"],
  ["getReturnTypeOfSignature", "signature"],
]);

function writeSymRef(
  w: Vo1Writer,
  ref: Ts71SymbolReference,
  state: Vo1SessionState,
): boolean {
  w.u8(ref.kind);
  w.u64(ref.id);
  if (ref.kind === 0) {
    const nodeId = ref.file?.nodeId;
    if (nodeId === undefined) return false;
    const fileIdx = state.fileIdxByNodeId.get(nodeId);
    if (fileIdx === undefined) return false;
    w.u32(fileIdx);
    return true;
  }
  w.u64(ref.snapshot ?? 1);
  w.u32(typeof ref.project === "number" ? ref.project : 1);
  return true;
}

/** Encodes a `getSourceFile` request as a binary `"VO1R"` frame with zero JSON.
 * Frame layout matches `borrowed_vo1.go` (`decodeVO1Request` + `MethodGetSourceFile`):
 *   `"VO1R"` (4B) + `u32 mask = VO1_REQ_FILE (1 << 7)` (4B) + `u32 byteLen` (4B) + UTF-8 bytes. */
export function encodeVo1GetSourceFileRequest(fileName: string): Uint8Array {
  const byteLen = Buffer.byteLength(fileName, "utf8");
  const out = new Uint8Array(12 + byteLen);
  out[0] = VO1_REQ_M0;
  out[1] = VO1_REQ_M1;
  out[2] = VO1_REQ_M2;
  out[3] = VO1_REQ_M3;
  out[4] = VO1_REQ_FILE & 0xff;
  out[5] = (VO1_REQ_FILE >>> 8) & 0xff;
  out[6] = (VO1_REQ_FILE >>> 16) & 0xff;
  out[7] = (VO1_REQ_FILE >>> 24) & 0xff;
  out[8] = byteLen & 0xff;
  out[9] = (byteLen >>> 8) & 0xff;
  out[10] = (byteLen >>> 16) & 0xff;
  out[11] = (byteLen >>> 24) & 0xff;
  if (byteLen > 0) {
    Buffer.from(out.buffer, out.byteOffset + 12, byteLen).write(fileName, 0, "utf8");
  }
  return out;
}

/** Encodes a hot `SemanticQuery` directly as a binary `"VO1R"` frame with zero JSON.
 * Returns `null` if the method or any field requires the legacy JSON path. */
export function encodeVo1Request(
  method: string,
  query: SemanticQuery,
  references: Ts71SymbolTable,
  state: Vo1SessionState,
): Uint8Array | null {
  if (!VO1_REQ_METHODS.has(method)) return null;
  if (
    query.node !== undefined ||
    query.signatureDecl !== undefined ||
    query.triggerCharacter !== undefined ||
    query.includeSymbol !== undefined
  ) {
    return null;
  }
  let symField = query.symbol;
  let objIdField = query.objectId;
  let typeField = query.type;
  let sigField = query.signature;
  if (VO1_REQ_SYMBOL_PROPERTY_METHODS.has(method) && objIdField !== undefined) {
    symField = objIdField;
    objIdField = undefined;
  }
  const mappedObj = VO1_REQ_OBJECT_ID_METHODS.get(method);
  if (mappedObj === "type" && typeField !== undefined) {
    objIdField = typeField;
    typeField = undefined;
  } else if (mappedObj === "signature" && sigField !== undefined) {
    objIdField = sigField;
    sigField = undefined;
  }
  let mask = 0;
  if (query.location !== undefined) mask |= VO1_REQ_LOCATION;
  if (query.locations !== undefined) mask |= VO1_REQ_LOCATIONS;
  if (objIdField !== undefined) mask |= VO1_REQ_OBJECT_ID;
  if (typeField !== undefined) mask |= VO1_REQ_TYPE;
  if (sigField !== undefined) mask |= VO1_REQ_SIGNATURE;
  if (symField !== undefined) mask |= VO1_REQ_SYMBOL;
  if (query.symbols !== undefined) mask |= VO1_REQ_SYMBOLS;
  if (query.file !== undefined) {
    if (typeof query.file !== "string") return null;
    mask |= VO1_REQ_FILE;
  }
  if (query.kind !== undefined) mask |= VO1_REQ_KIND;
  if (query.name !== undefined) mask |= VO1_REQ_NAME;
  if (query.index !== undefined) mask |= VO1_REQ_INDEX;
  if (query.source !== undefined) mask |= VO1_REQ_SOURCE;
  if (query.target !== undefined) mask |= VO1_REQ_TARGET;
  if (query.flags !== undefined) mask |= VO1_REQ_FLAGS;
  if (query.meaning !== undefined) mask |= VO1_REQ_MEANING;
  if (query.excludeGlobals !== undefined) mask |= VO1_REQ_EXCL_GLOBAL;
  if (query.position !== undefined) mask |= VO1_REQ_POSITION;
  if (query.positions !== undefined) mask |= VO1_REQ_POSITIONS;

  const w = new Vo1Writer(
    query.locations !== undefined
      ? 64 + query.locations.length * 40
      : query.symbols !== undefined
        ? 64 + query.symbols.length * 16
        : 128,
  );
  w.u8(VO1_REQ_M0);
  w.u8(VO1_REQ_M1);
  w.u8(VO1_REQ_M2);
  w.u8(VO1_REQ_M3);
  w.u32(mask);
  if ((mask & VO1_REQ_LOCATION) !== 0) w.str(query.location!);
  if ((mask & VO1_REQ_LOCATIONS) !== 0) {
    const locs = query.locations!;
    w.u32(locs.length);
    for (let i = 0; i < locs.length; i += 1) w.str(locs[i]!);
  }
  if ((mask & VO1_REQ_OBJECT_ID) !== 0) w.u64(objIdField!);
  if ((mask & VO1_REQ_TYPE) !== 0) w.u32(typeField!);
  if ((mask & VO1_REQ_SIGNATURE) !== 0) w.u64(sigField!);
  if ((mask & VO1_REQ_SYMBOL) !== 0) {
    const ref = typeof symField === "number" ? references.reference(symField) : symField!;
    if (!writeSymRef(w, ref, state)) return null;
  }
  if ((mask & VO1_REQ_SYMBOLS) !== 0) {
    const syms = query.symbols!;
    w.u32(syms.length);
    for (let i = 0; i < syms.length; i += 1) {
      const s = syms[i]!;
      const ref = typeof s === "number" ? references.reference(s) : s;
      if (!writeSymRef(w, ref, state)) return null;
    }
  }
  if ((mask & VO1_REQ_FILE) !== 0) w.str(query.file as string);
  if ((mask & VO1_REQ_KIND) !== 0) w.u32(query.kind!);
  if ((mask & VO1_REQ_NAME) !== 0) w.str(query.name!);
  if ((mask & VO1_REQ_INDEX) !== 0) w.u32(query.index!);
  if ((mask & VO1_REQ_SOURCE) !== 0) w.u32(query.source!);
  if ((mask & VO1_REQ_TARGET) !== 0) w.u32(query.target!);
  if ((mask & VO1_REQ_FLAGS) !== 0) w.u32(query.flags!);
  if ((mask & VO1_REQ_MEANING) !== 0) w.u32(query.meaning!);
  if ((mask & VO1_REQ_EXCL_GLOBAL) !== 0) w.u8(query.excludeGlobals ? 1 : 0);
  if ((mask & VO1_REQ_POSITION) !== 0) w.u32(query.position!);
  if ((mask & VO1_REQ_POSITIONS) !== 0) {
    const ps = query.positions!;
    w.u32(ps.length);
    for (let i = 0; i < ps.length; i += 1) w.u32(ps[i]!);
  }
  return w.finish();
}
