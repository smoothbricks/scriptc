/* A host for the embed entry points (borrowed-lower.ts), for tests only.
 *
 * The entry points are compiled into a C library whose host supplies a
 * checked TypeScript program and answers a few callbacks. Under Node those
 * callbacks are global functions, so this module defines them over a program
 * the ordinary loader checked: the queries of the borrowed program go to the
 * same checker connection, and the request names that connection's
 * snapshot and project. */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import type { Int32 } from "@scriptc/types";
import { loadProgram } from "../src/frontend/program.js";
import { FrontendServices } from "../src/frontend/services.js";
import { Ts7Api } from "../src/frontend/ts7/api.js";
import { ts7Executable } from "../src/frontend/ts7/rpc-api.js";
import { Ts7RpcClient, rpcQueryTransport } from "../src/frontend/ts7/rpc-client.js";
import { TS7_FILE_SYSTEM_CALLBACKS } from "../src/frontend/ts7/rpc-filesystem.js";
import { spawnTs7Wire } from "../src/frontend/ts7/rpc-process.js";
import type { Ts7Program } from "../src/frontend/ts7/program-host.js";
import type { QueryTransport } from "../src/frontend/ts7/query-transport.js";
import type { Ts7ReportedProjectData } from "../src/frontend/ts7/session.js";
import {
  scriptcEmbedCopyLlvmAt,
  scriptcEmbedCopyMeta,
  scriptcEmbedLlvmTotalLen,
  scriptcEmbedMetaLen,
} from "../src/embed/borrowed-lower.js";

const require = createRequire(import.meta.url);

/** The fields of an embed request a test chooses; the host fills in the
 * entry, the snapshot and the project. */
export interface EmbedTestOptions {
  readonly keepExports?: boolean;
  readonly ltoExports?: boolean;
  readonly exportInit?: string;
  readonly supportClosure?: boolean;
  readonly threadInstances?: boolean;
  readonly target?: string;
  readonly artifactOrigins?: boolean;
  readonly define?: Readonly<Record<string, string>>;
  /** Where the call keeps lowered units: a directory, or the host's
   * `unitEntries`. */
  readonly unitStore?: { readonly directory?: string; readonly host?: boolean };
  /** Skip TypeScript `getGlobalDiagnostics` RPC calls during preflight. */
  readonly skipGlobalDiagnostics?: boolean;
}

/** One function's facts, as the host encodes them for the embed entry. */
export interface EmbedTestFunctionFacts {
  readonly name: string;
  /** UTF-8 byte range and 1-based line and column of the declaration. */
  readonly span: EmbedTestSpan;
  readonly checkFree?: boolean;
  readonly accesses?: readonly {
    readonly span: EmbedTestSpan;
    readonly kind: string;
    readonly receiver: string;
    readonly width: number;
  }[];
  readonly stepLocals?: readonly EmbedTestSpan[];
  /** Allocations the code generator keeps on the heap. */
  readonly heapPlacements?: readonly EmbedTestSpan[];
}

export interface EmbedTestSpan {
  readonly startByte: number;
  readonly endByte: number;
  readonly line: number;
  readonly col: number;
}

/** The result of the most recent embed call, as a host reads it. */
export interface EmbedTestResult {
  /** The metadata JSON, parsed. */
  readonly meta: unknown;
  readonly llvm: string;
}

class FactsWriter {
  private readonly parts: Buffer[] = [];
  u8(value: number): void {
    this.parts.push(Buffer.from([value]));
  }
  u32(value: number): void {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value, 0);
    this.parts.push(bytes);
  }
  str(value: string): void {
    const bytes = Buffer.from(value, "utf8");
    this.u32(bytes.length);
    this.parts.push(bytes);
  }
  span(span: EmbedTestSpan): void {
    this.u32(span.startByte);
    this.u32(span.endByte);
    this.u32(span.line);
    this.u32(span.col);
  }
  finish(): Buffer {
    return Buffer.concat(this.parts);
  }
}

/** The facts of one file in the form scriptc_embed_facts_module_copy
 * answers: the layout decodeBorrowedModuleFacts reads. */
export function encodeEmbedModuleFacts(functions: readonly EmbedTestFunctionFacts[]): Buffer {
  const w = new FactsWriter();
  w.u8(2);
  w.u32(functions.length);
  for (const fn of functions) {
    w.str(fn.name);
    w.span(fn.span);
    w.u8(fn.checkFree === true ? 1 : 0);
    w.u32(0); // disjoint parameter pairs
    w.u32(fn.accesses?.length ?? 0);
    for (const access of fn.accesses ?? []) {
      w.span(access.span);
      w.str(access.kind);
      w.str(access.receiver);
      w.u32(access.width);
    }
    w.u32(0); // non-zero divisors
    w.u32(fn.stepLocals?.length ?? 0);
    for (const site of fn.stepLocals ?? []) w.span(site);
    w.u32(0); // byte searches
    w.u32(0); // expression ranges
  }
  // The heap placements follow the functions; facts without any end here.
  const placements = functions.flatMap((fn, index) =>
    (fn.heapPlacements ?? []).map((site) => ({ index, site })),
  );
  if (placements.length > 0) {
    w.u32(placements.length);
    for (const { index, site } of placements) {
      w.u32(index);
      w.span(site);
    }
  }
  return w.finish();
}

/** The snapshot a JSON request payload names, when it names one for
 * `project`. */
function payloadSnapshot(payload: Uint8Array, project: string | number): number | undefined {
  if (payload.length === 0 || payload[0] !== 0x7b) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload).toString("utf8"));
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  if (!("snapshot" in parsed) || !("project" in parsed)) return undefined;
  return typeof parsed.snapshot === "number" && parsed.project === project
    ? parsed.snapshot
    : undefined;
}

function utf8(bytes: Uint8Array, length: number): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, length).toString("utf8");
}

/** A relative import's file in the program: the path as written, or with
 * the TypeScript extension its JavaScript one stands for. */
function relativeModule(
  from: string,
  specifier: string,
  inProgram: (file: string) => boolean,
): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(from), specifier);
  const stem = base.replace(/\.[cm]?jsx?$/, "");
  const candidates = [
    base,
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.mts`,
    `${stem}.cts`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}/index.ts`,
  ];
  for (const candidate of candidates) if (inProgram(candidate)) return candidate;
  return null;
}

/** A checked program lent to the embed entry points. */
export class EmbedTestHost {
  private readonly services: FrontendServices;
  private readonly program: Ts7Program;
  private readonly disposeLoad: () => void;
  /** The connection that checked the program: its queries go there. */
  private readonly connection: QueryTransport;
  private readonly snapshotId: number;
  private readonly project: Ts7ReportedProjectData;
  private reply: Uint8Array = new Uint8Array(0);
  private factsReply: Uint8Array = new Uint8Array(0);
  private unitReply: Uint8Array = new Uint8Array(0);
  /** The facts the host answers, by file. */
  readonly facts = new Map<string, Buffer>();
  /** The host's unit storage: what the unit callbacks read and write. A test
   * hands one map to the hosts of several loads of a program. */
  unitEntries = new Map<string, Uint8Array>();
  /** The digest the host answers for the compiler's build. */
  compilerDigest = "c".repeat(64);

  constructor(readonly entryPath: string) {
    // The requests of the load, by connection: the last one that names the
    // entry's project tells its snapshot and its connection.
    const requests: { connection: QueryTransport; payload: Uint8Array }[] = [];
    let loading = true;
    this.services = new FrontendServices((options) => {
      const rpc = new Ts7RpcClient(
        spawnTs7Wire(ts7Executable(), [
          "--api",
          "--cwd",
          options.cwd,
          `--callbacks=${TS7_FILE_SYSTEM_CALLBACKS}`,
        ]),
      );
      const inner = rpcQueryTransport(rpc);
      const connection: QueryTransport = {
        ...inner,
        request: (method, payload) => {
          if (loading) requests.push({ connection, payload: payload.slice() });
          return inner.request(method, payload);
        },
      };
      return new Ts7Api(connection, options.fs, false);
    });
    const load = loadProgram(entryPath, this.services);
    loading = false;
    this.program = load.program;
    this.disposeLoad = load.dispose;
    const project = load.program.project;
    let named: { connection: QueryTransport; snapshot: number } | undefined;
    for (const { connection, payload } of requests) {
      const snapshot = payloadSnapshot(payload, project.handle);
      if (snapshot !== undefined) named = { connection, snapshot };
    }
    if (named === undefined)
      throw new Error(`no request named the snapshot of ${entryPath}'s program`);
    this.connection = named.connection;
    this.snapshotId = named.snapshot;
    this.project = {
      id: project.id,
      ...(typeof project.handle === "number" ? { handle: project.handle } : {}),
      configFileName: project.configFileName,
      compilerOptions: project.compilerOptions,
      rootFiles: project.rootFiles,
    };
    this.install();
  }

  /** The request JSON of an embed call for this program. */
  request(options: EmbedTestOptions = {}): Uint8Array {
    return Buffer.from(
      JSON.stringify({
        entryPath: this.entryPath,
        snapshotId: this.snapshotId,
        project: this.project,
        keepExports: options.keepExports ?? false,
        ltoExports: options.ltoExports ?? false,
        exportInit: options.exportInit ?? "",
        ...(options.supportClosure === undefined ? {} : { supportClosure: options.supportClosure }),
        ...(options.threadInstances === undefined
          ? {}
          : { threadInstances: options.threadInstances }),
        ...(options.target === undefined ? {} : { target: options.target }),
        artifactOrigins: options.artifactOrigins ?? false,
        ffiProfilePath: "",
        // The entry points set the declaration directory for the process;
        // name the one the loader read, so the next host loads from it too.
        declarationRoot: dirname(require.resolve("@scriptc/compiler/scriptc.d.ts")),
        ...(options.define === undefined ? {} : { define: options.define }),
        ...(options.unitStore === undefined ? {} : { unitStore: options.unitStore }),
        ...(options.skipGlobalDiagnostics === undefined
          ? {}
          : { skipGlobalDiagnostics: options.skipGlobalDiagnostics }),
      }),
      "utf8",
    );
  }

  /** Makes this host the one the embed entry points call. */
  install(): void {
    const answer = (bytes: Uint8Array, dst: Uint8Array, cap: number): Int32 => {
      if (bytes.length > cap || bytes.length > dst.length) return -1;
      dst.set(bytes);
      return bytes.length;
    };
    Object.assign(globalThis, {
      scriptcEmbedQueryLen: (method: string, payload: Uint8Array, length: Int32): Int32 => {
        try {
          this.reply = this.connection.request(method, payload.subarray(0, length));
          return this.reply.length;
        } catch (error) {
          this.reply = Buffer.from(error instanceof Error ? error.message : String(error), "utf8");
          return -this.reply.length - 1;
        }
      },
      scriptcEmbedQueryCopy: (dst: Uint8Array, length: Int32): Int32 =>
        answer(this.reply, dst, length),
      scriptcEmbedQueryViewPtr: (): bigint => 0n,
      scriptcEmbedResolveModule: (
        from: string,
        specifier: string,
        _kind: string,
        dst: Uint8Array,
        cap: Int32,
      ): Int32 => {
        const resolved = relativeModule(
          from,
          specifier,
          (file) => this.program.getSourceFile(file) !== undefined,
        );
        return resolved === null ? 0 : answer(Buffer.from(resolved, "utf8"), dst, cap);
      },
      scriptcEmbedReadPackageJson: (path: string, dst: Uint8Array, cap: Int32): Int32 =>
        existsSync(path) ? answer(readFileSync(path), dst, cap) : -1,
      scriptcEmbedFactsModuleLen: (file: string, _digest: Uint8Array, _length: Int32): Int32 => {
        this.factsReply = this.facts.get(file) ?? new Uint8Array(0);
        return this.factsReply.length;
      },
      scriptcEmbedFactsModuleCopy: (dst: Uint8Array, length: Int32): Int32 =>
        answer(this.factsReply, dst, length),
      scriptcEmbedFork: (): Int32 => -1,
      scriptcEmbedExit: (_code: Int32): void => {},
      scriptcEmbedWait: (_pid: Int32): Int32 => -1,
      scriptcEmbedExited: (): Int32 => -1,
      scriptcEmbedRuntimeDigestCopy: (dst: Uint8Array, cap: Int32): Int32 =>
        answer(Buffer.from("0".repeat(64), "utf8"), dst, cap),
      scriptcEmbedCompilerDigestCopy: (dst: Uint8Array, cap: Int32): Int32 =>
        answer(Buffer.from(this.compilerDigest, "utf8"), dst, cap),
      scriptcEmbedUnitLen: (name: string): Int32 => {
        const held = this.unitEntries.get(name);
        if (held === undefined) return -1;
        this.unitReply = held;
        return held.length;
      },
      scriptcEmbedUnitCopy: (dst: Uint8Array, length: Int32): Int32 =>
        answer(this.unitReply, dst, length),
      scriptcEmbedUnitPut: (name: string, bytes: Uint8Array, length: Int32): Int32 => {
        this.unitEntries.set(name, bytes.slice(0, length));
        return 0;
      },
    });
  }

  /** The metadata and LLVM text of the most recent embed call. */
  result(): EmbedTestResult {
    const metaBytes = new Uint8Array(scriptcEmbedMetaLen());
    if (scriptcEmbedCopyMeta(metaBytes, metaBytes.length) !== metaBytes.length)
      throw new Error("the embed entry copied no metadata");
    const llvmBytes = new Uint8Array(scriptcEmbedLlvmTotalLen());
    if (scriptcEmbedCopyLlvmAt(llvmBytes, 0, llvmBytes.length) !== llvmBytes.length)
      throw new Error("the embed entry copied no LLVM text");
    const meta: unknown = JSON.parse(utf8(metaBytes, metaBytes.length));
    return { meta, llvm: utf8(llvmBytes, llvmBytes.length) };
  }

  dispose(): void {
    this.disposeLoad();
    this.services.close();
  }
}
