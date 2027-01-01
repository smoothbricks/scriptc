import { expect, test } from "vitest";
import { AstKind, KIND_NODE_LIST, NODE_LEN, PROTOCOL_VERSION } from "./ast-schema.generated.js";
import { PROTOCOL_VERSION_7_0, syntaxKind70 } from "./ast-wire.js";
import { borrowedQueryTransport, type QueryTransport } from "./query-transport.js";
import { createTs7Host, borrowTs7Program } from "./program-host.js";
import { Ts7Api } from "./api.js";
import { rpcQueryTransport, Ts7RpcClient } from "./rpc-client.js";
import { TS7_REQUEST, TS7_RESPONSE, Ts7Wire } from "./rpc-wire.js";
import { Ts7ResidentAstCache, Ts7Session } from "./session.js";

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(offset, value, true);
}

/** Build a valid TS 7.0 binary SourceFile frame in memory with zero external
 * processes. Contains a SourceFile root node, a statements list, and one
 * Identifier child. */
function makeBinarySourceFile(filePath: string, sourceText: string): Uint8Array {
  const textBytes = Buffer.from(sourceText, "utf8");
  const pathBytes = Buffer.from(filePath, "utf8");
  const stringTable = Buffer.concat([textBytes, pathBytes]);
  // 2 strings: [0] sourceText, [1] filePath
  const offsetsOffset = 44;
  const offsetsSize = 16; // 2 * (start, end) u32 pairs
  const stringTableOffset = offsetsOffset + offsetsSize;
  const extendedOffset = stringTableOffset + stringTable.length;
  const extendedSize = 48;
  const structuredOffset = extendedOffset + extendedSize;
  const structuredSize = 4; // 0x90 (empty msgpack array) + padding
  const nodesOffset = structuredOffset + structuredSize;
  const nodeCount = 4; // 0=nil, 1=SourceFile, 2=NodeList, 3=Identifier
  const bytes = new Uint8Array(nodesOffset + NODE_LEN * nodeCount);

  writeU32(bytes, 0, PROTOCOL_VERSION_7_0 * 0x1000000);
  writeU32(bytes, 24, offsetsOffset);
  writeU32(bytes, 28, stringTableOffset);
  writeU32(bytes, 32, extendedOffset);
  writeU32(bytes, 36, structuredOffset);
  writeU32(bytes, 40, nodesOffset);

  // String 0: sourceText, String 1: filePath (index 0 and index 2 in u32 table)
  writeU32(bytes, offsetsOffset + 0, 0);
  writeU32(bytes, offsetsOffset + 4, textBytes.length);
  writeU32(bytes, offsetsOffset + 8, textBytes.length);
  writeU32(bytes, offsetsOffset + 12, textBytes.length + pathBytes.length);
  bytes.set(stringTable, stringTableOffset);

  // Extended data for SourceFile: text=0, fileName=2, path=2; empty refs/comments
  writeU32(bytes, extendedOffset + 0, 0); // text string index
  writeU32(bytes, extendedOffset + 4, 2); // fileName string index
  writeU32(bytes, extendedOffset + 8, 2); // path string index
  for (const rel of [20, 24, 28, 32, 36, 40]) writeU32(bytes, extendedOffset + rel, 0xffffffff);
  bytes[structuredOffset] = 0x90;

  const setNode = (
    index: number,
    kind: number,
    pos: number,
    end: number,
    parent: number,
    next: number,
    data: number,
  ): void => {
    const at = nodesOffset + index * NODE_LEN;
    writeU32(bytes, at + 0, kind);
    writeU32(bytes, at + 4, pos);
    writeU32(bytes, at + 8, end);
    writeU32(bytes, at + 12, next);
    writeU32(bytes, at + 16, parent);
    writeU32(bytes, at + 20, data);
  };
  setNode(1, syntaxKind70(AstKind.SourceFile), 0, sourceText.length, 0, 0, 0x80000000);
  setNode(2, KIND_NODE_LIST, 0, sourceText.length, 1, 0, 1);
  setNode(3, AstKind.Identifier, 0, sourceText.length, 2, 0, 0x40000000);
  return bytes;
}

function jsonBytes(value: unknown): Uint8Array {
  return Buffer.from(JSON.stringify(value), "utf8");
}

function createInMemoryTransport(options: {
  cwd: string;
  file: string;
  text: string;
  configPath: string;
  hasServerTiming?: boolean;
}) {
  const astBytes = makeBinarySourceFile(options.file, options.text);
  const methods: string[] = [];
  const callbacks = new Map<string, (payload: string) => string>();
  let closed = 0;
  let nextSnapshot = 1;

  const transport: QueryTransport = {
    request: (method, payload) => {
      methods.push(method);
      const body = payload.length === 0 ? "null" : Buffer.from(payload).toString("utf8");
      switch (method) {
        case "initialize":
          return jsonBytes({
            currentDirectory: options.cwd,
            useCaseSensitiveFileNames: true,
          });
        case "parseConfigFile":
          return jsonBytes({
            options: { strict: true },
            fileNames: [options.file],
          });
        case "updateSnapshot": {
          const params = JSON.parse(body) as { openProjects?: string[] };
          const configFileName = params.openProjects?.[0] ?? options.configPath;
          return jsonBytes({
            snapshot: nextSnapshot++,
            projects: [
              {
                id: "in-memory-project",
                configFileName,
                compilerOptions: { strict: true },
                rootFiles: [options.file],
              },
            ],
          });
        }
        case "getSourceFileNames":
          return jsonBytes([options.file]);
        case "getSourceFile":
          return astBytes;
        case "getSemanticDiagnostics":
          return jsonBytes([
            {
              code: 2322,
              category: 1,
              text: "Type 'string' is not assignable to type 'number'.",
              fileName: options.file,
              pos: 0,
              length: options.text.length,
            },
          ]);
        case "getTypeAtLocation":
          return jsonBytes({
            id: 7,
            flags: 8, // Number
          });
        case "getTypeAtLocations": {
          const parsed = JSON.parse(body) as { locations?: string[] };
          const count = parsed.locations?.length ?? 0;
          return jsonBytes(Array.from({ length: count }, () => ({ id: 7, flags: 8 })));
        }
        case "getSymbolAtLocations": {
          const parsed = JSON.parse(body) as { locations?: string[] };
          const count = parsed.locations?.length ?? 0;
          return jsonBytes(Array.from({ length: count }, () => null));
        }
        case "getAnyType":
          return jsonBytes({
            id: 1,
            flags: 1, // Any
          });
        case "getServerTiming":
          return jsonBytes({
            enabled: true,
            totals: { requestCount: methods.length, totalProcessingTimeMs: 1.5 },
            recentRequests: [],
          });
        case "release":
          return new Uint8Array(0);
        default:
          throw new Error(`unexpected method in mock QueryTransport: ${method}`);
      }
    },
    registerCallback: (name, cb) => {
      callbacks.set(name, cb);
    },
    close: () => {
      closed++;
    },
    ...(options.hasServerTiming === true ? { hasServerTiming: true } : {}),
  };

  return {
    transport,
    methods,
    callbacks,
    closedCount: () => closed,
  };
}

test("in-memory QueryTransport drives Ts7Session, Ts7Api, and createTs7Host with zero child processes", () => {
  const cwd = "/virtual/in-memory";
  const file = "/virtual/in-memory/main.ts";
  const config = "/virtual/in-memory/tsconfig.json";
  const source = "value";
  const mock = createInMemoryTransport({
    cwd,
    file,
    text: source,
    configPath: config,
    hasServerTiming: true,
  });

  const host = createTs7Host(() => mock.transport, { cwd, collectTiming: true });
  try {
    expect(mock.callbacks.has("readFile")).toBe(true);
    expect(mock.callbacks.has("fileExists")).toBe(true);
    expect(host.parseConfigFile(config)).toEqual({
      options: { strict: true },
      fileNames: [file],
    });

    const program = host.createProgram([file], { strict: true });
    try {
      expect(program.getSourceFileNames()).toEqual([file]);
      const sf = program.getSourceFile(file);
      expect(sf).toBeDefined();
      expect(sf!.text).toBe(source);
      expect(program.getSemanticDiagnostics(sf).map((d) => d.code)).toEqual([2322]);

      const checker = program.getTypeChecker();
      const firstStmt = sf!.statements.nodes[0]!;
      const type = checker.getTypeAtLocation(firstStmt);
      expect(type.flags).toBe(8);
    } finally {
      program.dispose();
    }

    const timing = host.getTimingInfo();
    expect(timing.totals.requestCount).toBeGreaterThan(0);
    expect(timing.totals.serverTimeMs).toBe(1.5);
    expect(mock.methods).toContain("getServerTiming");
    expect(mock.methods).toContain("release");
  } finally {
    host.close();
  }

  expect(mock.closedCount()).toBe(1);
});

test("Ts7Api works with a callback-free QueryTransport", () => {
  const cwd = "/virtual/no-callbacks";
  const file = "/virtual/no-callbacks/app.ts";
  const config = "/virtual/no-callbacks/tsconfig.json";
  const mock = createInMemoryTransport({ cwd, file, text: "app", configPath: config });
  const stateless: QueryTransport = {
    request: mock.transport.request,
    close: mock.transport.close,
  };

  const api = new Ts7Api(
    stateless,
    {
      readFile: () => undefined,
      fileExists: () => undefined,
      directoryExists: () => undefined,
      realpath: () => undefined,
      getAccessibleEntries: () => undefined,
    },
    true,
  );
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);
    expect(project).toBeDefined();
    expect(project!.program.getSourceFile(file)?.text).toBe("app");
    // hasServerTiming is unset, so getTimingInfo does not query getServerTiming.
    expect(api.getTimingInfo().totals.requestCount).toBeGreaterThan(0);
    expect(mock.methods).not.toContain("getServerTiming");
  } finally {
    api.close();
  }
  expect(mock.closedCount()).toBe(1);
});

test("borrowTs7Program drives a borrowed QueryTransport without lifecycle mutations and closes on dispose", () => {
  const cwd = "/virtual/borrowed";
  const file = "/virtual/borrowed/entry.ts";
  const config = "/virtual/borrowed/tsconfig.json";
  const mock = createInMemoryTransport({ cwd, file, text: "lent", configPath: config });
  let disposed = 0;

  const transport = borrowedQueryTransport(mock.transport.request, () => {
    disposed++;
  });
  const program = borrowTs7Program(
    1,
    {
      id: "borrowed",
      configFileName: config,
      compilerOptions: { strict: true },
      rootFiles: [file],
    },
    transport,
  );

  expect(program.getSourceText(file)).toBe("lent");
  expect(program.getSourceFileNames()).toEqual([file]);
  expect(program.getSemanticDiagnostics(program.getSourceFile(file)).map((d) => d.code)).toEqual([
    2322,
  ]);
  expect(disposed).toBe(0);

  program.dispose();
  expect(disposed).toBe(1);
  expect(mock.methods).not.toContain("updateSnapshot");
  expect(mock.methods).not.toContain("createSnapshot");
  expect(mock.methods).not.toContain("parseConfigFile");
  expect(mock.methods).not.toContain("release");
  expect(() => program.getSourceFileNames()).toThrow("TypeScript API is closed");
});

test("Ts7Session refuses lifecycle methods on borrowed QueryTransport", () => {
  const mock = createInMemoryTransport({
    cwd: "/virtual/readonly",
    file: "/virtual/readonly/a.ts",
    text: "a",
    configPath: "/virtual/readonly/tsconfig.json",
  });
  const session = new Ts7Session(mock.transport, { borrowed: true });
  try {
    expect(() => session.parseConfigFile("/virtual/readonly/tsconfig.json")).toThrow(
      "borrowed TypeScript session",
    );
    expect(() => session.updateSnapshot({})).toThrow("borrowed TypeScript session");
  } finally {
    session.close();
  }
  expect(mock.closedCount()).toBe(1);
});

test("rpcQueryTransport adapts Ts7RpcClient frames without behavior loss", () => {
  const chunks: Uint8Array[] = [];
  let readChunk: Uint8Array = new Uint8Array(0);
  let readOffset = 0;
  let closed = 0;

  const responseFor = (method: string, payload: Uint8Array): Uint8Array => {
    const out: Uint8Array[] = [];
    const wire = new Ts7Wire({
      read: () => 0,
      write: (buf, off, len) => {
        out.push(buf.slice(off, off + len));
        return len;
      },
      close: () => {},
    });
    wire.write(TS7_RESPONSE, method, payload);
    return Buffer.concat(out);
  };

  const wire = new Ts7Wire({
    read: (buf, off, len) => {
      if (readOffset >= readChunk.length) return 0;
      const take = Math.min(len, readChunk.length - readOffset);
      buf.set(readChunk.subarray(readOffset, readOffset + take), off);
      readOffset += take;
      return take;
    },
    write: (buf, off, len) => {
      chunks.push(buf.slice(off, off + len));
      // Decode the written request frame and enqueue an echo response.
      const written = Buffer.concat(chunks);
      let pos = 0;
      const decoder = new Ts7Wire({
        read: (dst, dstOff, dstLen) => {
          const take = Math.min(dstLen, written.length - pos);
          dst.set(written.subarray(pos, pos + take), dstOff);
          pos += take;
          return take;
        },
        write: () => 0,
        close: () => {},
      });
      const msg = decoder.read();
      expect(msg.kind).toBe(TS7_REQUEST);
      chunks.length = 0;
      readChunk = responseFor(msg.method, msg.payload);
      readOffset = 0;
      return len;
    },
    close: () => {
      closed++;
    },
  });

  const rpc = new Ts7RpcClient(wire);
  const adapted = rpcQueryTransport(rpc);
  expect(adapted.hasServerTiming).toBe(true);
  const reply = adapted.request("echo", Buffer.from('{"ok":true}', "utf8"));
  expect(Buffer.from(reply).toString("utf8")).toBe('{"ok":true}');
  adapted.close?.();
  expect(closed).toBe(1);
});

/** Build a valid TS 7.1.2 (protocol 10) binary SourceFile frame carrying an
 * explicit 64-bit `sourceFileId` (at header offset 44) and content hash word. */
function makeProtocol10SourceFile(
  filePath: string,
  sourceText: string,
  sourceFileIdLo: number,
  hashWord: number,
): Uint8Array {
  const textBytes = Buffer.from(sourceText, "utf8");
  const pathBytes = Buffer.from(filePath, "utf8");
  const stringTable = Buffer.concat([textBytes, pathBytes]);
  const offsetsOffset = 64;
  const offsetsSize = 16;
  const stringTableOffset = offsetsOffset + offsetsSize;
  const extendedOffset = stringTableOffset + stringTable.length;
  const extendedSize = 48;
  const structuredOffset = extendedOffset + extendedSize;
  const structuredSize = 4;
  const nodesOffset = structuredOffset + structuredSize;
  const nodeCount = 4;
  const bytes = new Uint8Array(nodesOffset + NODE_LEN * nodeCount);

  writeU32(bytes, 0, PROTOCOL_VERSION * 0x1000000);
  writeU32(bytes, 4, hashWord);
  writeU32(bytes, 24, offsetsOffset);
  writeU32(bytes, 28, stringTableOffset);
  writeU32(bytes, 32, extendedOffset);
  writeU32(bytes, 36, structuredOffset);
  writeU32(bytes, 40, nodesOffset);
  writeU32(bytes, 44, sourceFileIdLo);
  writeU32(bytes, 48, 0);

  writeU32(bytes, offsetsOffset + 0, 0);
  writeU32(bytes, offsetsOffset + 4, textBytes.length);
  writeU32(bytes, offsetsOffset + 8, textBytes.length);
  writeU32(bytes, offsetsOffset + 12, textBytes.length + pathBytes.length);
  bytes.set(stringTable, stringTableOffset);

  writeU32(bytes, extendedOffset + 0, 0);
  writeU32(bytes, extendedOffset + 4, 2);
  writeU32(bytes, extendedOffset + 8, 2);
  for (const rel of [20, 24, 28, 32, 36, 40]) writeU32(bytes, extendedOffset + rel, 0xffffffff);
  bytes[structuredOffset] = 0x90;

  const setNode = (
    index: number,
    kind: number,
    pos: number,
    end: number,
    parent: number,
    next: number,
    data: number,
  ): void => {
    const at = nodesOffset + index * NODE_LEN;
    writeU32(bytes, at + 0, kind);
    writeU32(bytes, at + 4, pos);
    writeU32(bytes, at + 8, end);
    writeU32(bytes, at + 12, next);
    writeU32(bytes, at + 16, parent);
    writeU32(bytes, at + 20, data);
  };
  setNode(1, AstKind.SourceFile, 0, sourceText.length, 0, 0, 0x80000000);
  setNode(2, KIND_NODE_LIST, 0, sourceText.length, 1, 0, 1);
  setNode(3, AstKind.Identifier, 0, sourceText.length, 2, 0, 0x40000000);
  return bytes;
}

test("Ts7ResidentAstCache reuses unchanged AstFiles, probes Protocol-10 sourceFileId, and disposes on eviction", () => {
  const cwd = "/virtual/resident";
  const config = "/virtual/resident/tsconfig.json";
  const fileA = "/virtual/resident/a.ts";
  const fileB = "/virtual/resident/b.ts";
  const fileC = "/virtual/resident/c.ts";

  let sfIdBase = 100;
  let activeFiles = [fileA, fileB, fileC];
  let getSourceFileCalls: string[] = [];
  const texts = new Map<string, string>([
    [fileA, "alpha"],
    [fileB, "beta"],
    [fileC, "gamma"],
  ]);
  const hashes = new Map<string, number>([
    [fileA, 1],
    [fileB, 2],
    [fileC, 3],
  ]);

  const makeTransport = (): QueryTransport => ({
    request(method, payload) {
      if (method === "initialize") {
        return jsonBytes({ currentDirectory: cwd, caseSensitivity: 1 });
      }
      if (method === "getSourceFileNames") {
        return jsonBytes(activeFiles);
      }
      if (method === "getSourceFile") {
        if (
          payload.length >= 4 &&
          payload[0] === 0x56 &&
          payload[1] === 0x4f &&
          payload[2] === 0x31 &&
          payload[3] === 0x52
        ) {
          throw new Error("force JSON fallback");
        }
        const parsed = JSON.parse(Buffer.from(payload).toString("utf8")) as { file?: string };
        const requested = parsed.file ?? "";
        getSourceFileCalls.push(requested);
        const idx = activeFiles.indexOf(requested);
        if (idx < 0) return new Uint8Array(0);
        const text = texts.get(requested) ?? "";
        const hash = hashes.get(requested) ?? 0;
        return makeProtocol10SourceFile(requested, text, sfIdBase + idx + 1, hash);
      }
      return jsonBytes(null);
    },
  });

  const cache = new Ts7ResidentAstCache();
  const digests = new Map<string, string>([
    [fileA, "d-a-1"],
    [fileB, "d-b-1"],
    [fileC, "d-c-1"],
  ]);
  const projectMeta = {
    id: "borrowed",
    configFileName: config,
    compilerOptions: { strict: true },
    rootFiles: [fileA, fileB, fileC],
  };

  // Build 1 (cold): fetches all 3 files and populates resident cache.
  const prog1 = borrowTs7Program(1, projectMeta, makeTransport(), {
    fileDigests: digests,
    residentAstCache: cache,
  });
  const sfA1 = prog1.getSourceFile(fileA)!;
  const sfB1 = prog1.getSourceFile(fileB)!;
  const sfC1 = prog1.getSourceFile(fileC)!;
  expect(prog1.getSourceFileNames()).toEqual([fileA, fileB, fileC]);
  expect(getSourceFileCalls).toEqual([fileA, fileB, fileC]);
  expect(cache.size).toBe(3);
  prog1.dispose();
  expect(sfA1.text).toBe("alpha");
  expect(sfB1.text).toBe("beta");

  // Build 2 (warm, same Protocol-10 ParseCache): 1 probe RPC on first hit, 0 RPCs for B and C!
  getSourceFileCalls = [];
  const prog2 = borrowTs7Program(1, projectMeta, makeTransport(), {
    fileDigests: digests,
    residentAstCache: cache,
  });
  const sfA2 = prog2.getSourceFile(fileA)!;
  const sfB2 = prog2.getSourceFile(fileB)!;
  const sfC2 = prog2.getSourceFile(fileC)!;
  expect(sfA2).toBe(sfA1);
  expect(sfB2).toBe(sfB1);
  expect(sfC2).toBe(sfC1);
  expect(getSourceFileCalls).toEqual([fileA]);
  // Drop fileC from activeFiles: dispose() must prune and dispose sfC1 immediately.
  activeFiles = [fileA, fileB];
  expect(prog2.getSourceFileNames()).toEqual([fileA, fileB]);
  prog2.dispose();
  expect(cache.size).toBe(2);
  expect(() => sfC1.file.root).toThrow("AstFile has been disposed");
  expect(sfA1.text).toBe("alpha");

  // Build 3 (changed digest for fileB): old sfB1 is evicted and immediately disposed.
  getSourceFileCalls = [];
  texts.set(fileB, "beta-v2");
  hashes.set(fileB, 22);
  const digests3 = new Map<string, string>([
    [fileA, "d-a-1"],
    [fileB, "d-b-2"],
  ]);
  const prog3 = borrowTs7Program(1, projectMeta, makeTransport(), {
    fileDigests: digests3,
    residentAstCache: cache,
  });
  expect(prog3.getSourceFile(fileA)).toBe(sfA1);
  const sfB3 = prog3.getSourceFile(fileB)!;
  expect(sfB3).not.toBe(sfB1);
  expect(sfB3.text).toBe("beta-v2");
  expect(() => sfB1.file.root).toThrow("AstFile has been disposed");
  prog3.dispose();

  // Build 4 (fresh Go TS7 Program with new Protocol-10 sourceFileIds, same digests):
  // probe detects mismatch, invalidates stale entries, disposes sfA1 and sfB3, and re-fetches!
  getSourceFileCalls = [];
  sfIdBase = 900;
  const prog4 = borrowTs7Program(1, projectMeta, makeTransport(), {
    fileDigests: digests3,
    residentAstCache: cache,
  });
  const sfA4 = prog4.getSourceFile(fileA)!;
  const sfB4 = prog4.getSourceFile(fileB)!;
  expect(sfA4).not.toBe(sfA1);
  expect(sfB4).not.toBe(sfB3);
  expect(sfA4.file.wire.sourceFileId).toBe("901");
  expect(sfB4.file.wire.sourceFileId).toBe("902");
  expect(() => sfA1.file.root).toThrow("AstFile has been disposed");
  expect(() => sfB3.file.root).toThrow("AstFile has been disposed");
  prog4.dispose();

  // Cap eviction while pinned: evicting an in-use file defers dispose until program.dispose().
  const tinyCap = makeProtocol10SourceFile(fileB, "beta-v2", 902, 22).byteLength + 1;
  cache.clear();
  expect(() => sfA4.file.root).toThrow("AstFile has been disposed");
  const boundedCache = new Ts7ResidentAstCache(tinyCap);
  const prog5 = borrowTs7Program(1, projectMeta, makeTransport(), {
    fileDigests: digests3,
    residentAstCache: boundedCache,
  });
  const sfA5 = prog5.getSourceFile(fileA)!;
  const sfB5 = prog5.getSourceFile(fileB)!;
  expect(boundedCache.size).toBe(1);
  expect(sfA5.text).toBe("alpha");
  expect(sfB5.text).toBe("beta-v2");
  prog5.dispose();
  expect(() => sfA5.file.root).toThrow("AstFile has been disposed");
  expect(sfB5.text).toBe("beta-v2");
  boundedCache.clear();
  expect(() => sfB5.file.root).toThrow("AstFile has been disposed");
  expect(boundedCache.size).toBe(0);
  expect(boundedCache.bytes).toBe(0);
});

test("Ts7ResidentAstCache.compactAll compacts unpinned files and preserves pinned ones", () => {
  const fileA = "/virtual/compact-a.ts";
  const cache = new Ts7ResidentAstCache();
  const projectMeta = {
    id: "/virtual/tsconfig.json",
    configFileName: "/virtual/tsconfig.json",
    compilerOptions: { target: 99 },
    rootFiles: [fileA],
  };
  const makeTransport = () => (method: string): Uint8Array => {
    if (method === "initialize") {
      return Buffer.from(JSON.stringify({ currentDirectory: "/virtual", caseSensitivity: 1 }));
    }
    if (method === "getSourceFile") {
      return makeProtocol10SourceFile(fileA, "alpha", 401, 11);
    }
    if (method === "getSourceFileNames") {
      return Buffer.from(JSON.stringify([fileA]));
    }
    throw new Error(`unexpected method ${method}`);
  };
  const digests = new Map<string, string>([[fileA, "d-compact-1"]]);

  const prog1 = borrowTs7Program(1, projectMeta, makeTransport(), {
    fileDigests: digests,
    residentAstCache: cache,
  });
  const sf1 = prog1.getSourceFile(fileA)!;
  const childWhilePinned = sf1.file.node(3);
  // While pinned by prog1, compactAll must NOT discard materialized child nodes.
  cache.compactAll();
  expect(sf1.file.node(3)).toBe(childWhilePinned);
  prog1.dispose();

  // After unpin, compactAll clears child nodes while keeping the root & wire intact.
  cache.compactAll();
  expect(cache.size).toBe(1);
  expect(sf1.file.sourceFile).toBe(sf1);
  const childAfterCompact = sf1.file.node(3);
  expect(childAfterCompact).not.toBe(childWhilePinned);
  expect(childAfterCompact.kind).toBe(childWhilePinned.kind);
  expect(childAfterCompact.parent).toBe(sf1);
  expect(sf1.text).toBe("alpha");
  cache.clear();
});
