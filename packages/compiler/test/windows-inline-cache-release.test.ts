import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { compile, deserializeModule } from "../src/index.js";
import { emitLlvmModule } from "../src/backend/llvm/emitter.js";

/** A worker program with a dynamic-tier property read: MessageChannel makes
 * the executable allocate one inline-cache table per source file on the
 * heap, behind a thread_local pointer. */
const source = `
import { MessageChannel } from "node:worker_threads";
function collect(objs: any[]): number {
  return objs[0].a + objs[1].b;
}
const c = new MessageChannel();
console.log("ok", typeof collect, typeof c);
`;

async function emitWindows(functionChunks = 1): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-windows-ic-"));
  try {
    const entry = join(dir, "main.ts");
    const output = join(dir, "main.ir.json");
    await writeFile(entry, source);
    const result = await compile(entry, { outDir: dir, outPath: output, outputKind: "ir" });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    return emitLlvmModule(deserializeModule(await readFile(output, "utf8")), {
      targetTriple: "x86_64-pc-windows-msvc",
      functionChunks,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a Windows worker frees its per-file inline-cache tables when the thread exits", async () => {
  const llvm = await emitWindows();
  // The tables are allocated per context thread; Windows has no pthread key
  // destructor, so the context registers the release on its exit stack. The
  // registration happens before any cache record can join the stack, so the
  // records are cleared before the tables are freed.
  expect(llvm).toMatch(/@sc_ic_head = internal thread_local global ptr null/);
  expect(llvm).toMatch(/define internal void @sc_ic_release_thread\(\)/);
  const context = /^define [^\n]*@sc_context_entry\([^]*?^}/m.exec(llvm)?.[0] ?? "";
  expect(context).toMatch(/call i32 @scr_context_atexit\(ptr @sc_ic_release_thread\)/);
  const worker = /^define [^\n]*@sc_worker_entry\([^]*?^}/m.exec(llvm)?.[0] ?? "";
  expect(worker).not.toMatch(/@sc_ic_release_thread/);
  // Windows keeps no pthread registration; the exit-stack release replaces it.
  expect(llvm).not.toMatch(/@pthread_key_create/);
});

const execFileAsync = promisify(execFile);

/** The host's LLVM helper, the one the native lanes install; the Windows
 * module is verified by the same parser the link uses. */
function hostHelper(): string | null {
  const require = createRequire(import.meta.url);
  const names =
    process.platform === "linux"
      ? [`@scriptc/llvm-linux-${process.arch}-gnu`, `@scriptc/llvm-linux-${process.arch}`]
      : process.platform === "darwin"
        ? [`@scriptc/llvm-darwin-${process.arch}`]
        : [`@scriptc/llvm-win32-${process.arch}-msvc`];
  for (const name of names) {
    try {
      const packageJson = require.resolve(`${name}/package.json`);
      const binary = join(
        dirname(packageJson),
        "bin",
        process.platform === "win32" ? "scriptc-llvm-codegen.exe" : "scriptc-llvm-codegen",
      );
      if (existsSync(binary)) return binary;
    } catch {
      // try the next spelling
    }
  }
  return null;
}

const helper = hostHelper();

test.skipIf(helper === null)("the Windows worker module passes the LLVM verifier", async () => {
  // A grep cannot catch an undeclared callee: hand the emitted module to
  // the same LLVM build the linker uses and require it to parse.
  const llvm = await emitWindows();
  const dir = await mkdtemp(join(tmpdir(), "scriptc-windows-ic-verify-"));
  try {
    const input = join(dir, "main.ll");
    const output = join(dir, "main.obj");
    await writeFile(input, llvm);
    await execFileAsync(helper!, [
      "emit",
      "--input",
      input,
      "--output",
      output,
      "--filetype",
      "obj",
      "--target",
      "x86_64-pc-windows-msvc",
      "--opt-level",
      "2",
      "--relocation-model",
      "pic",
      "--diagnostic-format",
      "json",
      "--source-path",
      "/src/main.ts",
    ]);
    expect((await readFile(output)).byteLength).toBeGreaterThan(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(helper === null)(
  "a chunked Windows worker module passes the LLVM verifier",
  async () => {
    // With several chunk emitters, each chunk's journal must name its own
    // source file: the per-file inline-cache table globals are declared by
    // the chunk that references them, and a parent-file entry refers to a
    // global no chunk defines.
    const llvm = await emitWindows(3);
    const dir = await mkdtemp(join(tmpdir(), "scriptc-windows-ic-chunks-"));
    try {
      const input = join(dir, "main.ll");
      const output = join(dir, "main.obj");
      await writeFile(input, llvm);
      await execFileAsync(helper!, [
        "emit",
        "--input",
        input,
        "--output",
        output,
        "--filetype",
        "obj",
        "--target",
        "x86_64-pc-windows-msvc",
        "--opt-level",
        "2",
        "--relocation-model",
        "pic",
        "--diagnostic-format",
        "json",
        "--source-path",
        "/src/main.ts",
      ]);
      expect((await readFile(output)).byteLength).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

async function emitWithOptions(options: Parameters<typeof emitLlvmModule>[1]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-export-init-ic-"));
  try {
    const entry = join(dir, "main.ts");
    const output = join(dir, "main.ir.json");
    await writeFile(entry, source);
    const result = await compile(entry, {
      outDir: dir,
      outPath: output,
      outputKind: "ir",
    });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    return emitLlvmModule(deserializeModule(await readFile(output, "utf8")), options);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("an --export-init worker object initializes its per-file inline-cache tables on POSIX and Windows", async () => {
  const linux = await emitWithOptions({
    targetTriple: "x86_64-unknown-linux-gnu",
    keepExports: true,
    omitMain: true,
    exportInit: "custom_init",
  });
  expect(linux).toMatch(/@sc_ic_key_state = internal global i32 0, align 4/);
  expect(linux).toMatch(/define internal void @sc_ic_ensure_key\(\)/);
  expect(linux).toMatch(/define internal void @sc_ic_init_thread\(\)/);
  const linuxInit = /^define [^\n]*@custom_init\([^]*?^}/m.exec(linux)?.[0] ?? "";
  expect(linuxInit).toMatch(/call void @sc_ic_init_thread\(\)/);

  const win = await emitWithOptions({
    targetTriple: "x86_64-pc-windows-msvc",
    keepExports: true,
    omitMain: true,
    exportInit: "custom_init",
  });
  expect(win).not.toMatch(/@pthread_key_create/);
  expect(win).toMatch(/define internal void @sc_ic_init_thread\(\)/);
  const winInit = /^define [^\n]*@custom_init\([^]*?^}/m.exec(win)?.[0] ?? "";
  expect(winInit).toMatch(/call void @sc_ic_init_thread\(\)/);

  // Without --export-init, an omitMain object has no thread initializer to
  // populate per-file table pointers, so it falls back to direct IC globals.
  const noInit = await emitWithOptions({
    targetTriple: "x86_64-unknown-linux-gnu",
    keepExports: true,
    omitMain: true,
  });
  expect(noInit).not.toMatch(/@sc_ic_tbl_/);
  expect(noInit).not.toMatch(/@sc_ic_init_thread/);
});

test.skipIf(helper === null)(
  "an --export-init POSIX worker object passes the LLVM verifier",
  async () => {
    const llvm = await emitWithOptions({
      targetTriple: "x86_64-unknown-linux-gnu",
      keepExports: true,
      omitMain: true,
      exportInit: "custom_init",
    });
    const dir = await mkdtemp(join(tmpdir(), "scriptc-export-init-ic-verify-"));
    try {
      const input = join(dir, "main.ll");
      const output = join(dir, "main.o");
      await writeFile(input, llvm);
      await execFileAsync(helper!, [
        "emit",
        "--input",
        input,
        "--output",
        output,
        "--filetype",
        "obj",
        "--target",
        "x86_64-unknown-linux-gnu",
        "--opt-level",
        "2",
        "--relocation-model",
        "pic",
        "--diagnostic-format",
        "json",
        "--source-path",
        "/src/main.ts",
      ]);
      expect((await readFile(output)).byteLength).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
