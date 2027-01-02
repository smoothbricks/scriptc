import {
  AstDecodeError,
  AstMsgpackReader,
  astBounds,
  astU32,
  decodeAstString,
} from "./ast-bytes.js";
import {
  AstKind,
  HEADER_OFFSET_EXTENDED_DATA,
  HEADER_OFFSET_HASH_HI0,
  HEADER_OFFSET_HASH_HI1,
  HEADER_OFFSET_HASH_LO0,
  HEADER_OFFSET_HASH_LO1,
  HEADER_OFFSET_METADATA,
  HEADER_OFFSET_NODES,
  HEADER_OFFSET_PARSE_OPTIONS,
  HEADER_OFFSET_SOURCE_FILE_ID,
  HEADER_OFFSET_STRING_TABLE,
  HEADER_OFFSET_STRING_TABLE_OFFSETS,
  HEADER_OFFSET_STRUCTURED_DATA,
  HEADER_SIZE,
  KIND_NODE_LIST,
  NODE_LEN,
  NODE_OFFSET_DATA,
  NODE_OFFSET_END,
  NODE_OFFSET_FLAGS,
  NODE_OFFSET_KIND,
  NODE_OFFSET_NEXT,
  NODE_OFFSET_PARENT,
  NODE_OFFSET_POS,
  PROTOCOL_VERSION,
  astChildOrder,
} from "./ast-schema.generated.js";

/** A node table read as a preorder tree (AstWireFile.preorder): each
 * node's kind, with PREORDER_LIST for lists, and the end of its subtree. */
export const PREORDER_KIND_WORDS = 12;

export interface AstPreorder {
  readonly kinds: Uint16Array;
  readonly ends: Uint32Array;
  readonly presentKinds: Uint32Array;
  readonly hasSwappedJsDocTags: boolean;
  /** Flat `[tagIndex, enclosingAttachedJsDocIndex]` pairs for swapped JSDoc
   * parameter/property tags (`enclosingAttachedJsDocIndex === 0` when not
   * inside an attached JSDoc tree), or null when none exist. */
  readonly swappedJsDocTags: Uint32Array | null;
}

/** The kind AstPreorder records for an attached JSDoc subtree (non-list parent). */
export const PREORDER_ATTACHED_JSDOC = 0xfffe;
/** The kind AstPreorder records for a list (KIND_NODE_LIST on the wire). */
export const PREORDER_LIST = 0xffff;

export interface AstFileReference {
  pos: number;
  end: number;
  fileName: string;
  resolutionMode: number;
  preserve: boolean;
}

export interface AstNodeHandle {
  index: number;
  kind: number;
  path: string;
  sourceFileId?: string | undefined;
}

function handleNumber(text: string): number {
  if (text.length === 0) throw new AstDecodeError("empty node handle component");
  let value = 0;
  for (let i = 0; i < text.length; i++) {
    const digit = text.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) throw new AstDecodeError("invalid node handle component");
    value = value * 10 + digit;
    if (value > 0xffffffff) throw new AstDecodeError("node handle component is too large");
  }
  return value;
}

function u64ToDecimal(lo: number, hi: number): string {
  const l = lo >>> 0;
  const h = hi >>> 0;
  if (h === 0) return String(l);
  // Exact 64-bit decimal conversion without BigInt so native self-hosting stays static.
  let high = h;
  let low = l;
  let out = "";
  while (high > 0 || low > 0) {
    const remHi = high % 10;
    high = Math.floor(high / 10);
    const combined = remHi * 4294967296 + low;
    const digit = combined % 10;
    low = Math.floor(combined / 10);
    out = String(digit) + out;
  }
  return out === "" ? "0" : out;
}

export function parseAstNodeHandle(handle: string): AstNodeHandle {
  const first = handle.indexOf(".");
  if (first < 0 || first === handle.length - 1) throw new AstDecodeError("invalid node handle");
  const index = handleNumber(handle.slice(0, first));
  if (index === 0) throw new AstDecodeError("node handle refers to the nil sentinel");
  // TypeScript 7.1.2 (protocol 10) request handle: "index.#sourceFileId"
  if (handle.charCodeAt(first + 1) === 35 /* '#' */) {
    const sfId = handle.slice(first + 2);
    if (sfId.length === 0) throw new AstDecodeError("invalid node handle");
    return { index, kind: -1, path: "", sourceFileId: sfId };
  }
  const second = handle.indexOf(".", first + 1);
  if (second < 0 || second === handle.length - 1) throw new AstDecodeError("invalid node handle");
  const kind = handleNumber(handle.slice(first + 1, second));
  // TypeScript 7.1.2 (protocol 10) response handle: "index.kind.#sourceFileId.path"
  if (handle.charCodeAt(second + 1) === 35 /* '#' */) {
    const third = handle.indexOf(".", second + 2);
    if (third < 0 || third === handle.length - 1) throw new AstDecodeError("invalid node handle");
    return {
      index,
      kind,
      sourceFileId: handle.slice(second + 2, third),
      path: handle.slice(third + 1),
    };
  }
  return {
    index,
    kind,
    path: handle.slice(second + 1),
  };
}

/** Node fields as word offsets into a node's NODE_LEN bytes. */
const NODE_WORDS = NODE_LEN / 4;
const WORD_KIND = NODE_OFFSET_KIND / 4;
const WORD_POS = NODE_OFFSET_POS / 4;
const WORD_END = NODE_OFFSET_END / 4;
const WORD_NEXT = NODE_OFFSET_NEXT / 4;
const WORD_PARENT = NODE_OFFSET_PARENT / 4;
const WORD_DATA = NODE_OFFSET_DATA / 4;
const WORD_FLAGS = NODE_OFFSET_FLAGS / 4;
if (
  !Number.isInteger(NODE_WORDS) ||
  ![WORD_KIND, WORD_POS, WORD_END, WORD_NEXT, WORD_PARENT, WORD_DATA, WORD_FLAGS].every((word) =>
    Number.isInteger(word),
  )
)
  throw new AstDecodeError("node fields are not word-aligned");

/** Kept out of line, so the index check that calls it stays small enough
 * to inline into every node accessor. */
function invalidNodeIndex(index: number): never {
  throw new AstDecodeError(`invalid node index ${index}`);
}

/** Whether this host stores a Uint32Array's words little-endian, the wire's
 * byte order. */
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** `count` little-endian words of `bytes` from `offset`, which the caller has
 * bounds-checked: a view of the response when the words are aligned on a
 * little-endian host, a copy of their bytes when they are not, and a decoded
 * copy on a big-endian host. Where a section starts depends on the lengths of
 * the strings before it (file paths among them), so most files are unaligned. */
function astWords(bytes: Uint8Array, offset: number, count: number): Uint32Array {
  const start = bytes.byteOffset + offset;
  if (LITTLE_ENDIAN && start % 4 === 0) return new Uint32Array(bytes.buffer, start, count);
  const words = new Uint32Array(count);
  if (LITTLE_ENDIAN) new Uint8Array(words.buffer).set(bytes.subarray(offset, offset + count * 4));
  else for (let i = 0; i < count; i++) words[i] = astU32(bytes, offset + i * 4);
  return words;
}

/** Older binary AST wire encodings accepted beside PROTOCOL_VERSION (10,
 * TypeScript 7.1.2):
 * - PROTOCOL_VERSION_7_1_BETA (9, TypeScript 7.1.0-beta / tsc-ts 0.2.0): same
 *   64-byte header and node data masks as 7.1.2, with vestigial
 *   ImmediateKeyword at 139 shifting every kind >= 139 up by 1 on the wire.
 * - PROTOCOL_VERSION_7_0 (5, TypeScript 7.0.2): 44-byte header, ImmediateKeyword
 *   at 139 (+1 for 139..165), no SourceKeyword (166 in 7.1.2), so kinds >= 167
 *   match 7.1.2 (+1 - 1 = 0), and ModuleDeclaration lacks the attributes slot. */
export const PROTOCOL_VERSION_7_0 = 5;
export const PROTOCOL_VERSION_7_1_BETA = 9;
const HEADER_SIZE_7_0 = 44;
/** First SyntaxKind after deleted ImmediateKeyword (139) in TypeScript 7.1.2. */
const INFER_KEYWORD_7_1_2 = 139;
/** Last SyntaxKind before SourceKeyword (166) in TypeScript 7.1.2. */
const SATISFIES_KEYWORD_7_1_2 = 165;

/** A TypeScript 7.1.2 SyntaxKind as TypeScript 7.0 numbers it. */
export function syntaxKind70(kind: number): number {
  return kind >= INFER_KEYWORD_7_1_2 && kind <= SATISFIES_KEYWORD_7_1_2 ? kind + 1 : kind;
}

/** A TypeScript 7.1.2 SyntaxKind as TypeScript 7.1.0-beta (protocol 9) numbers it. */
export function syntaxKind71Beta(kind: number): number {
  return kind >= INFER_KEYWORD_7_1_2 ? kind + 1 : kind;
}

function wordsAs712From70(words: Uint32Array, count: number): Uint32Array {
  const result = new Uint32Array(words);
  for (let index = 1; index < count; index++) {
    const word = index * NODE_WORDS;
    let kind = result[word + WORD_KIND]!;
    if (kind === KIND_NODE_LIST) continue;
    if (kind >= INFER_KEYWORD_7_1_2 + 1 && kind <= SATISFIES_KEYWORD_7_1_2 + 1) {
      result[word + WORD_KIND] = --kind;
    }
    const data = result[word + WORD_DATA]!;
    if (kind === AstKind.ModuleDeclaration && data >>> 30 === 0)
      result[word + WORD_DATA] = ((data & ~0xff) | (data & 3) | ((data & 4) << 1)) >>> 0;
    if (kind === AstKind.DefaultClause && data >>> 30 === 0)
      result[word + WORD_DATA] = ((data & ~0xff) | ((data & 2) >>> 1)) >>> 0;
  }
  return result;
}

function wordsAs712From71Beta(words: Uint32Array, count: number): Uint32Array {
  const result = new Uint32Array(words);
  for (let index = 1; index < count; index++) {
    const word = index * NODE_WORDS;
    const kind = result[word + WORD_KIND]!;
    if (kind === KIND_NODE_LIST) continue;
    let mapped = kind;
    if (mapped >= INFER_KEYWORD_7_1_2 + 1) {
      result[word + WORD_KIND] = --mapped;
    }
    const data = result[word + WORD_DATA]!;
    if (mapped === AstKind.DefaultClause && data >>> 30 === 0) {
      result[word + WORD_DATA] = ((data & ~0xff) | ((data & 2) >>> 1)) >>> 0;
    }
  }
  return result;
}

function hexWord(value: number): string {
  const digits = "0123456789abcdef";
  let result = "";
  for (let shift = 28; shift >= 0; shift -= 4) result += digits.charAt((value >>> shift) & 15);
  return result;
}

const EMPTY_WIRE_BYTES = new Uint8Array(0);
const EMPTY_WIRE_WORDS = new Uint32Array(0);

/** A checked view of one immutable response. Node indices, rather than
 * object pointers, preserve the server's identity and avoid creating parent
 * cycles merely to inspect the tree. Object materialization sits above this
 * layer; the same reader runs in the Node and native compiler. */
export class AstWireFile {
  readonly nodeCount: number;
  readonly stringCount: number;
  readonly contentHash: string;
  readonly parseOptionsKey: string;
  /** The source file's 64-bit node ID on protocol 10 (TypeScript 7.1.2), or "" on older protocols. */
  readonly sourceFileId: string;
  /** Per-file memo of flattened semantic children by wire node index (used by ast.ts nodeAtSpan). */
  semanticChildrenCache:
    | Map<number, { readonly nodes: readonly number[]; readonly ordered: boolean }>
    | undefined = undefined;
  /** The response's protocol: PROTOCOL_VERSION or PROTOCOL_VERSION_7_0. */
  readonly protocol: number;
  private readonly strings: number;
  private readonly extended: number;
  private readonly structured: number;
  private readonly nodes: number;
  /** The node table as 32-bit words (astWords). */
  private words: Uint32Array;
  /** The string table's start and end offsets, two words per string
   * (astWords). */
  private stringWords: Uint32Array;
  /** Decoded strings by string word index / 2. */
  private readonly stringCache: (string | undefined)[];
  private preorderTree: AstPreorder | null | undefined;
  private bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    astBounds(bytes, 0, HEADER_SIZE);
    const metadata = astU32(bytes, HEADER_OFFSET_METADATA);
    const protocol = metadata >>> 24;
    if (
      protocol !== PROTOCOL_VERSION &&
      protocol !== PROTOCOL_VERSION_7_1_BETA &&
      protocol !== PROTOCOL_VERSION_7_0
    )
      throw new AstDecodeError(`unsupported protocol version ${protocol}`);
    this.protocol = protocol;
    const headerSize = protocol === PROTOCOL_VERSION_7_0 ? HEADER_SIZE_7_0 : HEADER_SIZE;
    astBounds(bytes, 0, headerSize);
    const stringOffsets = astU32(bytes, HEADER_OFFSET_STRING_TABLE_OFFSETS);
    this.strings = astU32(bytes, HEADER_OFFSET_STRING_TABLE);
    this.extended = astU32(bytes, HEADER_OFFSET_EXTENDED_DATA);
    this.structured = astU32(bytes, HEADER_OFFSET_STRUCTURED_DATA);
    this.nodes = astU32(bytes, HEADER_OFFSET_NODES);
    if (
      stringOffsets < headerSize ||
      this.strings < stringOffsets ||
      this.extended < this.strings ||
      this.structured < this.extended ||
      this.nodes < this.structured ||
      this.nodes > bytes.length ||
      (this.strings - stringOffsets) % 8 !== 0 ||
      (this.structured - this.extended) % 4 !== 0 ||
      (bytes.length - this.nodes) % NODE_LEN !== 0
    ) {
      throw new AstDecodeError("invalid section layout");
    }
    this.nodeCount = (bytes.length - this.nodes) / NODE_LEN;
    this.stringCount = (this.strings - stringOffsets) / 8;
    const words = astWords(bytes, this.nodes, this.nodeCount * NODE_WORDS);
    this.words =
      protocol === PROTOCOL_VERSION_7_0
        ? wordsAs712From70(words, this.nodeCount)
        : protocol === PROTOCOL_VERSION_7_1_BETA
          ? wordsAs712From71Beta(words, this.nodeCount)
          : words;
    this.stringWords = astWords(bytes, stringOffsets, this.stringCount * 2);
    this.stringCache = new Array<string | undefined>(this.stringCount).fill(undefined);
    if (this.nodeCount < 2) throw new AstDecodeError("missing root");
    if (this.kind(1) === KIND_NODE_LIST || this.parent(1) > 1)
      throw new AstDecodeError("invalid root node");
    this.contentHash =
      hexWord(astU32(bytes, HEADER_OFFSET_HASH_HI1)) +
      hexWord(astU32(bytes, HEADER_OFFSET_HASH_HI0)) +
      hexWord(astU32(bytes, HEADER_OFFSET_HASH_LO1)) +
      hexWord(astU32(bytes, HEADER_OFFSET_HASH_LO0));
    this.parseOptionsKey = String(astU32(bytes, HEADER_OFFSET_PARSE_OPTIONS));
    this.sourceFileId =
      protocol === PROTOCOL_VERSION
        ? u64ToDecimal(
            astU32(bytes, HEADER_OFFSET_SOURCE_FILE_ID),
            astU32(bytes, HEADER_OFFSET_SOURCE_FILE_ID + 4),
          )
        : "";
    // Each string has a start/end pair; identifiers can reuse slices of
    // source text, so pairs overlap and are not globally monotone. Handles
    // address words (0, 2, 4...), not pair ordinals.
    for (let i = 0; i < this.stringCount; i++) {
      const start = this.stringWords[i * 2]!;
      const end = this.stringWords[i * 2 + 1]!;
      if (end < start || end > this.extended - this.strings)
        throw new AstDecodeError("invalid string table offset");
    }
  }

  /** `kind` (TypeScript 7.1.2's) as this response's protocol numbers it, the
   * kind a node handle names. */
  kindOnWire(kind: number): number {
    if (this.protocol === PROTOCOL_VERSION_7_0) return syntaxKind70(kind);
    if (this.protocol === PROTOCOL_VERSION_7_1_BETA) return syntaxKind71Beta(kind);
    return kind;
  }

  /** A kind as this response's protocol numbers it (a node handle's) in
   * TypeScript 7.1.2's numbering. */
  kindFromWire(kind: number): number {
    if (this.protocol === PROTOCOL_VERSION_7_0) {
      return kind >= INFER_KEYWORD_7_1_2 + 1 && kind <= SATISFIES_KEYWORD_7_1_2 + 1
        ? kind - 1
        : kind;
    }
    if (this.protocol === PROTOCOL_VERSION_7_1_BETA) {
      return kind >= INFER_KEYWORD_7_1_2 + 1 ? kind - 1 : kind;
    }
    return kind;
  }

  /** Releases backing wire buffers and decoded caches so RC frees wire
   * storage immediately when the owning AstFile is disposed. */
  dispose(): void {
    this.bytes = EMPTY_WIRE_BYTES;
    this.words = EMPTY_WIRE_WORDS;
    this.stringWords = EMPTY_WIRE_WORDS;
    this.stringCache.length = 0;
    this.preorderTree = undefined;
    if (this.semanticChildrenCache !== undefined) {
      this.semanticChildrenCache.clear();
      this.semanticChildrenCache = undefined;
    }
  }

  /** Releases lazily populated per-node memos and decoded string caches while
   * retaining immutable wire bytes, word tables, and the preorder index for
   * fast re-materialization on subsequent resident-cache hits. */
  compact(): void {
    if (this.semanticChildrenCache !== undefined) {
      this.semanticChildrenCache.clear();
      this.semanticChildrenCache = undefined;
    }
    for (let i = 0; i < this.stringCache.length; i++) this.stringCache[i] = undefined;
  }

  /** The first word of node `index`. `index >>> 0 === index` accepts exactly
   * the integers in [0, 2^32), so with the bound it accepts the same indices
   * as an integer and range check. */
  private nodeWord(index: number): number {
    if (index >>> 0 !== index || index >= this.nodeCount) invalidNodeIndex(index);
    return index * NODE_WORDS;
  }

  // The constructor validates the complete fixed-width node table, and
  // nodeWord validates its index.
  kind(index: number): number {
    return this.words[this.nodeWord(index) + WORD_KIND]!;
  }
  pos(index: number): number {
    return this.words[this.nodeWord(index) + WORD_POS]! | 0;
  }
  end(index: number): number {
    return this.words[this.nodeWord(index) + WORD_END]! | 0;
  }
  flags(index: number): number {
    return this.words[this.nodeWord(index) + WORD_FLAGS]!;
  }
  data(index: number): number {
    return this.words[this.nodeWord(index) + WORD_DATA]!;
  }

  next(index: number): number {
    const next = this.words[this.nodeWord(index) + WORD_NEXT]!;
    if (next !== 0 && (next <= index || next >= this.nodeCount))
      throw new AstDecodeError("invalid sibling link");
    return next;
  }

  parent(index: number): number {
    const parent = this.words[this.nodeWord(index) + WORD_PARENT]!;
    if (parent >= this.nodeCount || (index <= 1 ? parent > index : parent >= index))
      throw new AstDecodeError("invalid parent link");
    return parent;
  }

  semanticParent(index: number): number {
    let parent = this.parent(index);
    while (parent !== 0 && this.kind(parent) === KIND_NODE_LIST) parent = this.parent(parent);
    return parent;
  }

  string(index: number): string {
    if (index >>> 0 !== index || index % 2 !== 0 || index >= this.stringCount * 2)
      throw new AstDecodeError(`invalid string index ${index}`);
    const cached = this.stringCache[index >>> 1];
    if (cached !== undefined) return cached;
    const start = this.stringWords[index]!;
    const end = this.stringWords[index + 1]!;
    const text = decodeAstString(this.bytes, this.strings + start, end - start);
    this.stringCache[index >>> 1] = text;
    return text;
  }

  extendedWord(index: number, offset: number): number {
    const data = this.data(index);
    if (data >>> 30 !== 2) throw new AstDecodeError("node does not have extended data");
    const start = (data & 0x00ffffff) + offset;
    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset % 4 !== 0 ||
      start > this.structured - this.extended - 4
    ) {
      throw new AstDecodeError("extended data exceeds its section");
    }
    return astU32(this.bytes, this.extended + start);
  }

  text(index: number): string | undefined {
    const kind = this.kind(index);
    switch (kind) {
      case AstKind.Identifier:
      case AstKind.PrivateIdentifier:
      case AstKind.JsxText:
      case AstKind.JSDocText:
      case AstKind.JSDocLink:
      case AstKind.JSDocLinkPlain:
      case AstKind.JSDocLinkCode:
        return this.string(this.data(index) & 0x00ffffff);
      case AstKind.StringLiteral:
      case AstKind.NumericLiteral:
      case AstKind.BigIntLiteral:
      case AstKind.RegularExpressionLiteral:
      case AstKind.NoSubstitutionTemplateLiteral:
      case AstKind.TemplateHead:
      case AstKind.TemplateMiddle:
      case AstKind.TemplateTail:
      case AstKind.SourceFile:
        return this.string(this.extendedWord(index, 0));
      default:
        return undefined;
    }
  }

  rawText(index: number): string | undefined {
    const kind = this.kind(index);
    return kind === AstKind.TemplateHead ||
      kind === AstKind.TemplateMiddle ||
      kind === AstKind.TemplateTail
      ? this.string(this.extendedWord(index, 4))
      : undefined;
  }

  firstChild(index: number): number {
    this.nodeWord(index);
    return index + 1 < this.nodeCount && this.parent(index + 1) === index ? index + 1 : 0;
  }

  /** Lists and JSDoc containers remain visible here. forEachChild's semantic
   * flattening belongs in the object adapter, so names and raw node ids stay
   * stable for checker handles and structured reference arrays. */
  children(index: number): number[] {
    const result: number[] = [];
    for (let child = this.firstChild(index); child !== 0; child = this.next(child)) {
      if (this.parent(child) !== index)
        throw new AstDecodeError("sibling belongs to another parent");
      result.push(child);
    }
    return result;
  }

  list(index: number): number[] {
    if (this.kind(index) !== KIND_NODE_LIST) throw new AstDecodeError("expected a node list");
    const count = this.data(index);
    if (count > this.nodeCount - index - 1)
      throw new AstDecodeError("node list length exceeds the response");
    const children = this.children(index);
    if (children.length !== count)
      throw new AstDecodeError("node list length does not match its links");
    return children;
  }

  /** The node table as a preorder tree, built on first use: every node's
   * subtree is the index range up to `ends[index]`, and `kinds[index]` is its
   * kind. The pass checks the links the linked walk checks one child at a
   * time: each node's parent is open, the first child follows its parent,
   * each sibling link names the end of the previous sibling's subtree, a
   * last child has no sibling link, and each list holds `data` nodes and no
   * lists. null when any check fails; walks then follow the links and fail
   * where they read the inconsistent node. */
  preorder(): AstPreorder | null {
    if (this.preorderTree === undefined) this.preorderTree = this.buildPreorder();
    return this.preorderTree;
  }

  private buildPreorder(): AstPreorder | null {
    const count = this.nodeCount;
    const words = this.words;
    const kinds = new Uint16Array(count);
    const ends = new Uint32Array(count);
    const presentKinds = new Uint32Array(PREORDER_KIND_WORDS);
    // The nodes whose subtrees contain the current index, innermost last,
    // with the number of children each has so far.
    const open: number[] = [1];
    const children: number[] = [0];
    const rootKind = words[NODE_WORDS + WORD_KIND]!;
    if (rootKind >= PREORDER_ATTACHED_JSDOC) return null;
    kinds[1] = rootKind;
    if (rootKind < PREORDER_KIND_WORDS * 32) {
      presentKinds[rootKind >>> 5]! |= 1 << (rootKind & 31);
    }
    let hasSwappedJsDocTags = false;
    let swappedTags: number[] | null = null;
    if (
      (rootKind === AstKind.JSDocParameterTag || rootKind === AstKind.JSDocPropertyTag) &&
      this.swappedJsDocTagChildren(1) !== null
    ) {
      hasSwappedJsDocTags = true;
      swappedTags = [1, 0];
    }
    // Index of the outermost open attached-JSDoc subtree, or 0 outside one.
    let attachedJsDocRoot = 0;
    for (let index = 2; index <= count; index++) {
      const word = index * NODE_WORDS;
      const parent = index < count ? words[word + WORD_PARENT]! : 0;
      let previous = 0;
      while (open.length > 0 && open[open.length - 1] !== parent) {
        const closed = open.pop()!;
        const closedChildren = children.pop()!;
        ends[closed] = index;
        if (closed === attachedJsDocRoot) attachedJsDocRoot = 0;
        const closedWord = closed * NODE_WORDS;
        if (kinds[closed] === PREORDER_LIST && closedChildren !== words[closedWord + WORD_DATA]!)
          return null;
        if (open.length > 0 && open[open.length - 1] === parent) previous = closed;
        else if (closed !== 1 && words[closedWord + WORD_NEXT]! !== 0) return null;
      }
      if (index === count) break;
      if (open.length === 0 || parent >= index) return null;
      if (
        previous !== 0 ? words[previous * NODE_WORDS + WORD_NEXT]! !== index : index !== parent + 1
      )
        return null;
      const kind = words[word + WORD_KIND]!;
      if (kind === KIND_NODE_LIST) {
        if (kinds[parent] === PREORDER_LIST) return null;
        kinds[index] = PREORDER_LIST;
      } else {
        if (kind >= PREORDER_ATTACHED_JSDOC) return null;
        const isAttachedJsDoc = kind === AstKind.JSDoc && kinds[parent] !== PREORDER_LIST;
        kinds[index] = isAttachedJsDoc ? PREORDER_ATTACHED_JSDOC : kind;
        if (isAttachedJsDoc && attachedJsDocRoot === 0) attachedJsDocRoot = index;
        if (kind < PREORDER_KIND_WORDS * 32) {
          presentKinds[kind >>> 5]! |= 1 << (kind & 31);
        }
        if (
          (kind === AstKind.JSDocParameterTag || kind === AstKind.JSDocPropertyTag) &&
          this.swappedJsDocTagChildren(index) !== null
        ) {
          hasSwappedJsDocTags = true;
          if (swappedTags === null) swappedTags = [index, attachedJsDocRoot];
          else swappedTags.push(index, attachedJsDocRoot);
        }
      }
      children[children.length - 1] = children[children.length - 1]! + 1;
      open.push(index);
      children.push(0);
    }
    return {
      kinds,
      ends,
      presentKinds,
      hasSwappedJsDocTags,
      swappedJsDocTags: swappedTags === null ? null : new Uint32Array(swappedTags),
    };
  }

  /** The semantic walk flattens lists and omits attached JSDoc trees.
   * Validate the same list links as list(), without materializing nodes
   * that a selective syntax scan will never inspect. */
  /** When a JSDoc @param or @property tag writes `{Type} name` (`!isNameFirst`)
   * with both children present, TypeScript 7.1.2 visits `typeExpression`
   * ahead of `name`, whereas the wire node table stores `name` (slot 1)
   * ahead of `typeExpression` (slot 2). */
  swappedJsDocTagChildren(index: number): readonly [number, number] | null {
    const kind = this.kind(index);
    if (
      (kind !== AstKind.JSDocParameterTag && kind !== AstKind.JSDocPropertyTag) ||
      (this.data(index) & (1 << 25)) !== 0
    ) {
      return null;
    }
    const nameIdx = this.namedChild(index, "name");
    const typeIdx = this.namedChild(index, "typeExpression");
    return nameIdx !== 0 && typeIdx !== 0 ? [nameIdx, typeIdx] : null;
  }

  appendChildIndices(index: number, output: number[]): void {
    const swapped = this.swappedJsDocTagChildren(index);
    for (let child = this.firstChild(index); child !== 0; child = this.next(child)) {
      if (this.parent(child) !== index)
        throw new AstDecodeError("sibling belongs to another parent");
      if (swapped !== null) {
        if (child === swapped[0]) {
          output.push(swapped[1], swapped[0]);
          continue;
        }
        if (child === swapped[1]) continue;
      }
      const kind = this.kind(child);
      if (kind === KIND_NODE_LIST) {
        const count = this.data(child);
        if (count > this.nodeCount - child - 1)
          throw new AstDecodeError("node list length exceeds the response");
        const start = output.length;
        for (let item = this.firstChild(child); item !== 0; item = this.next(item)) {
          if (this.parent(item) !== child)
            throw new AstDecodeError("sibling belongs to another parent");
          if (this.kind(item) === KIND_NODE_LIST) throw new AstDecodeError("expected a node index");
          output.push(item);
        }
        if (output.length - start !== count)
          throw new AstDecodeError("node list length does not match its links");
      } else if (kind !== AstKind.JSDoc) {
        output.push(child);
      }
    }
  }

  namedChild(index: number, name: string): number {
    const order = astChildOrder(this.kind(index), name);
    return order < 0 ? 0 : this.childAtOrder(index, order);
  }

  childAtOrder(index: number, order: number): number {
    if (!Number.isInteger(order) || order < 0 || order >= 8)
      throw new AstDecodeError("invalid child slot");
    const data = this.data(index);
    const mask = data >>> 30 === 0 ? data & 0xff : 0xff;
    if ((mask & (1 << order)) === 0) return 0;
    let skip = 0;
    for (let bit = 0; bit < order; bit++) if ((mask & (1 << bit)) !== 0) skip++;
    let child = this.firstChild(index);
    while (skip > 0 && child !== 0) {
      child = this.next(child);
      skip--;
    }
    if (child === 0) throw new AstDecodeError("missing named child");
    if (this.parent(child) !== index)
      throw new AstDecodeError("named child belongs to another parent");
    return child;
  }

  structuredReader(offset: number): AstMsgpackReader {
    if (!Number.isInteger(offset) || offset < 0 || offset >= this.nodes - this.structured)
      throw new AstDecodeError("invalid structured data offset");
    return new AstMsgpackReader(this.bytes, this.structured + offset, this.nodes);
  }

  fileReferences(offset: number): AstFileReference[] {
    if (offset === 0xffffffff) return [];
    const reader = this.structuredReader(offset);
    const count = reader.arrayLength();
    const result: AstFileReference[] = [];
    for (let i = 0; i < count; i++) {
      if (reader.arrayLength() !== 5) throw new AstDecodeError("invalid file reference tuple");
      result.push({
        pos: reader.uint(),
        end: reader.uint(),
        fileName: reader.string(),
        resolutionMode: reader.uint(),
        preserve: reader.bool(),
      });
    }
    return result;
  }

  nodeIndices(offset: number): number[] {
    if (offset === 0xffffffff) return [];
    const reader = this.structuredReader(offset);
    const count = reader.arrayLength();
    const result: number[] = [];
    for (let i = 0; i < count; i++) {
      const index = reader.uint();
      this.nodeWord(index);
      if (index === 0 || this.kind(index) === KIND_NODE_LIST)
        throw new AstDecodeError("structured reference is not a node");
      result.push(index);
    }
    return result;
  }

  stringArray(offset: number): string[] {
    if (offset === 0xffffffff) return [];
    const reader = this.structuredReader(offset);
    const count = reader.arrayLength();
    const result: string[] = [];
    for (let i = 0; i < count; i++) result.push(reader.string());
    return result;
  }
}
