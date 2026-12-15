/* Chunked and forked-worker LLVM emission emits each function range on its own
 * emitter (`LlEmitter.chunkEmitter` / `emitFunctionsOnWorkers`) and merges the
 * side tables back onto the parent emitter before `emitModuleParts` flushes
 * module-level globals. ELF `.probes` semaphores registered by `probeEnabled`
 * and `probeFire` must survive that merge so large modules compiled across
 * workers do not reference undefined `@__usdt_sema_*` globals. */
import { expect, test } from "vitest";
import { LlEmitter } from "../src/backend/llvm/emitter.js";
import { F64, STRING, VOID, type IrFunction, type IrModule } from "../src/ir/ir.js";
import { textOfPart } from "../src/text-parts.js";

const loc = { file: "probes.ts", line: 1, col: 1 };

function probeEnabledFn(name: string, provider: string, probe: string): IrFunction {
  return {
    name,
    params: [],
    returnType: F64,
    locals: [],
    body: [
      {
        kind: "return",
        value: {
          kind: "intrinsic",
          name: "experimental.probeEnabled",
          args: [
            { kind: "strLit", value: provider, type: STRING, loc },
            { kind: "strLit", value: probe, type: STRING, loc },
          ],
          type: F64,
          loc,
        },
        loc,
      },
    ],
    loc,
  };
}

function probeFireFn(name: string, provider: string, probe: string): IrFunction {
  return {
    name,
    params: [],
    returnType: VOID,
    locals: [],
    body: [
      {
        kind: "exprStmt",
        expr: {
          kind: "intrinsic",
          name: "experimental.probeFire",
          args: [
            { kind: "strLit", value: provider, type: STRING, loc },
            { kind: "strLit", value: probe, type: STRING, loc },
            { kind: "numLit", value: 7, type: F64, loc },
          ],
          type: VOID,
          loc,
        },
        loc,
      },
    ],
    loc,
  };
}

function probeModule(): IrModule {
  return {
    irVersion: 17,
    sourceFile: "probes.ts",
    entry: "%main",
    functions: [
      {
        name: "%main",
        params: [],
        returnType: VOID,
        locals: [],
        body: [
          {
            kind: "exprStmt",
            expr: { kind: "call", callee: "checkControls", args: [], type: F64, loc },
            loc,
          },
          {
            kind: "exprStmt",
            expr: { kind: "call", callee: "fireDone", args: [], type: VOID, loc },
            loc,
          },
        ],
        loc,
      },
      probeEnabledFn("checkControls", "hyperf", "source__gate__controls"),
      probeFireFn("fireDone", "hyperf", "source__gate__done(uint32_t)"),
    ],
  };
}

test("chunked ELF emission defines every USDT probe semaphore referenced in worker ranges", () => {
  const mod = probeModule();
  const serial = new LlEmitter(mod, {
    targetTriple: "x86_64-unknown-linux-gnu",
    functionChunks: 1,
  })
    .emitParts()
    .map(textOfPart)
    .join("\n");

  for (const chunks of [1, 2, 4]) {
    const llvm = new LlEmitter(mod, {
      targetTriple: "x86_64-unknown-linux-gnu",
      functionChunks: chunks,
    })
      .emitParts()
      .map(textOfPart)
      .join("\n");

    expect(llvm).toContain(
      '@__usdt_sema_hyperf_source__gate__controls = internal global i16 0, section ".probes", align 2',
    );
    expect(llvm).toContain(
      '@__usdt_sema_hyperf_source__gate__done = internal global i16 0, section ".probes", align 2',
    );
    expect(llvm).toBe(serial);
  }
});
