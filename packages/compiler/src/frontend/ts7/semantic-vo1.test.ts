import { describe, expect, test } from "vitest";
import {
  decodeVo1Signature,
  decodeVo1Signatures,
  decodeVo1Symbol,
  decodeVo1Symbols,
  decodeVo1Type,
  decodeVo1Types,
  encodeVo1Request,
  isVo1SemanticReply,
  Vo1SessionState,
} from "./semantic-vo1.js";
import {
  SemanticSnapshot,
  symbolNameOf,
  Ts71SymbolTable,
  type Ts71SignatureData,
  type Ts71SymbolData,
  type Ts71TypeData,
} from "./semantic-model.js";
import { SemanticTypeFlags as TypeFlags } from "./semantic-schema.generated.js";
import { FactsIndex } from "../../contracts/facts-index.js";
import { SourceLocations } from "../../backend/source-locations.js";

class TestBuf {
  private bytes: number[] = [];
  u8(v: number): this {
    this.bytes.push(v & 0xff);
    return this;
  }
  u32(v: number): this {
    this.bytes.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    return this;
  }
  u64(v: number): this {
    const lo = v >>> 0;
    const hi = Math.floor(v / 0x100000000) >>> 0;
    this.u32(lo);
    this.u32(hi);
    return this;
  }
  f64(v: number): this {
    const ab = new ArrayBuffer(8);
    new DataView(ab).setFloat64(0, v, true);
    for (const b of new Uint8Array(ab)) this.bytes.push(b);
    return this;
  }
  str(s: string): this {
    const raw = Buffer.from(s, "utf8");
    this.u32(raw.length);
    for (const b of raw) this.bytes.push(b);
    return this;
  }
  magic(s: string): this {
    for (let i = 0; i < s.length; i += 1) this.u8(s.charCodeAt(i));
    return this;
  }
  build(): Uint8Array {
    return new Uint8Array(this.bytes);
  }
}

function makeProject() {
  const snapshot = new SemanticSnapshot(1, {
    text() {
      throw new Error("unexpected text call");
    },
    binary() {
      throw new Error("unexpected binary call");
    },
  });
  return { snapshot, project: snapshot.addProject("borrowed", () => undefined) };
}

describe("VO1S / VO1R semantic binary codec", () => {
  test("decodes symbols with session-interned SourceFileDescriptor and 5-byte VO1_REF dedup", () => {
    const { project } = makeProject();
    const state = new Vo1SessionState();

    // Frame: VO1S kind=4 (SYM_ARR), count=3:
    //   [0]: FULL refId=1, kind=0 (file def fileIdx=0), id=42, name="foo"
    //   [1]: NULL
    //   [2]: REF refId=1 (reuses exact same SemanticSymbol instance!)
    const frame = new TestBuf()
      .magic("VO1S")
      .u8(4)
      .u32(3)
      // [0] FULL (64-bit SymbolID above 2^32 to verify u64 round-trip!)
      .u8(1)
      .u32(1) // refId
      .u8(0) // kind=0 (source file symbol)
      .u64(0x1_0000_002a) // 64-bit id
      .u8(1) // isDef=1
      .u32(0) // fileIdx=0
      .str("/app/a.ts")
      .str("/app/a.ts")
      .str("hash-a")
      .str("opts-a")
      .u32(3) // scriptKind TS
      .str("#node-a")
      .str("foo")
      .u32(2) // flags
      .u32(0) // checkFlags
      .u8(0x01) // mask: declarations present
      .u32(1)
      .str("1.#node-a")
      // [1] NULL
      .u8(0)
      // [2] REF
      .u8(2)
      .u32(1)
      .build();

    expect(isVo1SemanticReply(frame)).toBe(true);
    const table = new Ts71SymbolTable();
    const built: Ts71SymbolData[] = [];
    const syms = decodeVo1Symbols(frame, state, (d) => {
      built.push(d);
      return project.symbol(table.symbolData(d, project.id));
    });
    expect(syms).toHaveLength(3);
    expect(syms[0]).toBeDefined();
    expect(syms[1]).toBeUndefined();
    expect(syms[2]).toBe(syms[0]);
    expect(built).toHaveLength(1);
    expect(built[0]!.reference.id).toBe(0x1_0000_002a);
    expect(state.fileIdxByNodeId.get("#node-a")).toBe(0);

    // Second frame referencing fileIdx=0 by ref (isDef=0) without repeating file metadata
    const second = new TestBuf()
      .magic("VO1S")
      .u8(3) // SYM_ONE
      .u8(1) // FULL
      .u32(2) // refId
      .u8(0)
      .u64(0x1_0000_002b)
      .u8(0) // isDef=0 -> lookup fileIdx=0
      .u32(0)
      .str("bar")
      .u32(2)
      .u32(0)
      .u8(0)
      .build();
    const sym2 = decodeVo1Symbol(second, state, (d) =>
      project.symbol(table.symbolData(d, project.id)),
    );
    expect(symbolNameOf(sym2!)).toBe("bar");
    expect(state.symbols[2]).toBe(sym2);
  });

  test("decodes types and signatures with VO1_ITEM_REF reuse", () => {
    const { project } = makeProject();
    const table = new Ts71SymbolTable();
    const typeCache = new Map<number, ReturnType<typeof project.type>>();
    const frame = new TestBuf()
      .magic("VO1S")
      .u8(2) // TYPE_ARR
      .u32(2)
      // [0] FULL number literal 42.5
      .u8(1)
      .u32(10) // id
      .u32(TypeFlags.NumberLiteral)
      .u32(0) // objectFlags
      .u32(1 << 3) // mask: value present
      .u8(2) // vk=f64
      .f64(42.5)
      // [1] REF id=10
      .u8(2)
      .u32(10)
      .build();

    const types = decodeVo1Types(
      frame,
      (id) => typeCache.get(id),
      (d: Ts71TypeData) => {
        const t = project.type(table.typeData(d, project.id));
        typeCache.set(d.id, t);
        return t;
      },
    );
    expect(types).toHaveLength(2);
    expect(types[0]).toBe(types[1]);
    expect((types[0] as unknown as { value: number }).value).toBe(42.5);

    const singleType = new TestBuf().magic("VO1S").u8(1).u8(2).u32(10).build();
    expect(
      decodeVo1Type(
        singleType,
        (id) => typeCache.get(id),
        (d) => project.type(table.typeData(d, project.id)),
      ),
    ).toBe(types[0]);

    const sigCache = new Map<number, ReturnType<typeof project.signature>>();
    const sigId = 0x2_0000_004d;
    const sigFrame = new TestBuf()
      .magic("VO1S")
      .u8(6) // SIG_ARR
      .u32(2)
      .u8(1)
      .u64(sigId) // 64-bit SignatureID
      .u32(0) // flags
      .u8(1 << 0) // declaration present
      .str("5.#node-a")
      .u8(2)
      .u64(sigId)
      .build();
    const sigs = decodeVo1Signatures(
      sigFrame,
      (id) => sigCache.get(id),
      (d: Ts71SignatureData) => {
        const s = project.signature(table.signatureData(d, project.id));
        sigCache.set(d.id, s);
        return s;
      },
    );
    expect(sigs).toHaveLength(2);
    expect(sigs[0]).toBe(sigs[1]);
    const sigOne = new TestBuf().magic("VO1S").u8(5).u8(2).u64(sigId).build();
    expect(
      decodeVo1Signature(
        sigOne,
        (id) => sigCache.get(id),
        (d) => project.signature(table.signatureData(d, project.id)),
      ),
    ).toBe(sigs[0]);
  });

  test("encodes VO1R requests with expected magic, field mask, and interned symbol refs", () => {
    const state = new Vo1SessionState();
    state.rememberFile(3, {
      fileName: "/app/x.ts",
      path: "/app/x.ts",
      contentHash: "h",
      parseOptionsKey: "k",
      scriptKind: 3,
      nodeId: "#node-x",
    });
    const table = new Ts71SymbolTable();
    const symId = table.fromReference({
      kind: 0,
      id: 99,
      file: state.files[3]!,
    });

    const req = encodeVo1Request(
      "getTypeOfSymbolAtLocation",
      { symbol: symId, location: "12.#node-x" },
      table,
      state,
    );
    expect(req).not.toBeNull();
    const dv = new DataView(req!.buffer, req!.byteOffset, req!.byteLength);
    // "VO1R"
    expect(Buffer.from(req!.subarray(0, 4)).toString("ascii")).toBe("VO1R");
    // mask: VO1_REQ_LOCATION (1<<0) | VO1_REQ_SYMBOL (1<<5)
    expect(dv.getUint32(4, true)).toBe((1 << 0) | (1 << 5));

    // Unknown method returns null (falls back to JSON cleanly)
    expect(encodeVo1Request("unknownMethod", { location: "1.#node-x" }, table, state)).toBeNull();
  });
});

describe("FactsIndex UTF-16 -> UTF-8 prefix offset table", () => {
  test("matches Buffer.byteLength(text.slice(0, pos), 'utf8') for ASCII, multibyte, surrogate pairs, and lone surrogates", () => {
    // Mix of ASCII, 2-byte ('é'), 3-byte ('€'), 4-byte surrogate pair ('🚀'), and a lone high surrogate ('\ud800').
    const text = "const a = 'é'; const b = '€'; const c = '🚀'; const d = '\ud800x';";
    const file = "/utf8-test.ts";
    const seen: { startByte: number; endByte: number }[] = [];
    const positions = new SourceLocations(new Map([[file, text]]));
    const idx = new FactsIndex(
      {
        identity: new Uint8Array(32),
        module() {
          return {
            function(at) {
              seen.push({ startByte: at.startByte, endByte: at.endByte });
              return undefined;
            },
          };
        },
      },
      positions,
    );
    for (let pos = 0; pos <= text.length; pos += 1) {
      idx.functionFor({
        name: "f",
        params: [],
        locals: [],
        body: [],
        returnType: { kind: "void" },
        loc: { file, start: pos, end: Math.min(text.length, pos + 1) },
      } as never);
      const got = seen[seen.length - 1]!;
      const wantStart = Buffer.byteLength(text.slice(0, pos), "utf8");
      const wantEnd = Buffer.byteLength(text.slice(0, Math.min(text.length, pos + 1)), "utf8");
      expect(got.startByte).toBe(wantStart);
      expect(got.endByte).toBe(wantEnd);
    }
  });
});
