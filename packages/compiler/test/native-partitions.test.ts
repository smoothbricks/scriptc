import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import { compile } from "../src/index.js";
import { nativeCodegenTarget, nativeHelperForTarget } from "../src/backend/targets.js";

const execFileAsync = promisify(execFile);
// Mach-O objects define a local label (ltmp0, ltmp1, ...) at the start of
// each section; it names no function.
const machoSectionLabel = /^ltmp\d+$/;
const target = nativeCodegenTarget();
const helperSpec = target === null ? null : nativeHelperForTarget(target);
const helper = (() => {
  if (helperSpec === null || process.platform === "win32") return null;
  if (process.env["SCRIPTC_LLVM_CODEGEN"]) return process.env["SCRIPTC_LLVM_CODEGEN"];
  try {
    const packageJson = createRequire(import.meta.url).resolve(
      `${helperSpec.packageName}/package.json`,
    );
    return join(dirname(packageJson), "bin", "scriptc-llvm-codegen");
  } catch {
    return null;
  }
})();
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A program whose internal functions, constants and state must stay
 * reachable across partitions. `edit` changes one function's addend. */
function program(edit = 0, extra = "", count = 24): string {
  const lines = [
    "; partitioned program",
    "%Pair = type { i64, i64 }",
    "@total = internal global i64 0",
    "@pair = internal global %Pair { i64 3, i64 4 }",
    '@label = private unnamed_addr constant [6 x i8] c"total\\00"',
    "declare i64 @strlen(ptr)",
    extra,
    "define internal void @bump(i64 %value) {",
    "  %old = load i64, ptr @total",
    "  %new = add i64 %old, %value",
    "  store i64 %new, ptr @total",
    "  ret void",
    "}",
  ];
  for (let index = 0; index < count; index++) {
    const addend = index === 5 ? index + edit : index;
    lines.push(
      `define internal void @step${index}(i64 %value) noinline {`,
      `  %scaled = mul i64 %value, ${addend}`,
      `  call void @bump(i64 %scaled)`,
      ...(index + 1 < count ? [`  call void @step${index + 1}(i64 %value)`] : []),
      "  ret void",
      "}",
    );
  }
  lines.push(
    "define i32 @main() {",
    "  %second = load i64, ptr getelementptr (%Pair, ptr @pair, i32 0, i32 1)",
    "  call void @step0(i64 %second)",
    // A second caller for every step keeps the steps in separate partitions.
    ...Array.from({ length: count - 1 }, (_, index) => `  call void @step${index + 1}(i64 1)`),
    "  %length = call i64 @strlen(ptr @label)",
    "  call void @bump(i64 %length)",
    "  %total = load i64, ptr @total",
    "  %low = urem i64 %total, 251",
    "  %code = trunc i64 %low to i32",
    "  ret i32 %code",
    "}",
  );
  return lines.join("\n") + "\n";
}

function expectedExit(edit = 0, count = 24): number {
  const addends = Array.from({ length: count }, (_, index) => (index === 5 ? index + edit : index));
  let total = 5; // strlen("total")
  for (let start = 0; start < count; start++)
    for (let index = start; index < count; index++)
      total += (start === 0 ? 4 : 1) * addends[index]!;
  return total % 251;
}

/** `program()` with debug info: every step definition and the calls between
 * steps carry a subprogram, and one compilation unit names the source. */
function debugProgram(): string {
  const debug = program()
    .split("\n")
    .map((line) => {
      const definition =
        /^define internal void @step(\d+)(?:\.i32)?\(i64 %value\) noinline \{$/.exec(line);
      if (definition !== null) return line.replace(" {", ` !dbg !${10 + Number(definition[1])} {`);
      const call = /^ {2}call void @step(\d+)\(i64 %value\)$/.exec(line);
      return call === null ? line : `${line}, !dbg !${40 + Number(call[1]) - 1}`;
    });
  return [
    ...debug,
    "!llvm.dbg.cu = !{!0}",
    "!llvm.module.flags = !{!2, !3}",
    '!0 = distinct !DICompileUnit(language: DW_LANG_C, file: !1, producer: "test", isOptimized: false, runtimeVersion: 0, emissionKind: FullDebug)',
    '!1 = !DIFile(filename: "program.ts", directory: "/src")',
    '!2 = !{i32 2, !"Debug Info Version", i32 3}',
    '!3 = !{i32 7, !"Dwarf Version", i32 5}',
    "!4 = !DISubroutineType(types: !{})",
    ...Array.from(
      { length: 24 },
      (_, index) =>
        `!${10 + index} = distinct !DISubprogram(name: "step${index}", scope: !1, file: !1, line: ${index + 1}, type: !4, spFlags: DISPFlagDefinition, unit: !0)`,
    ),
    ...Array.from(
      { length: 23 },
      (_, index) =>
        `!${40 + index} = !DILocation(line: ${index + 1}, column: 3, scope: !${10 + index})`,
    ),
    "",
  ].join("\n");
}

async function emit(
  dir: string,
  source: string,
  options: {
    outputs: number;
    optLevel: "0" | "2" | "3";
    cache?: string;
    split?: boolean;
    codegenThreads?: number;
    disableLlvmPasses?: boolean;
    env?: NodeJS.ProcessEnv;
    profileGenerate?: string;
    triple?: string;
    name: string;
  },
): Promise<string[]> {
  const input = join(dir, `${options.name}.ll`);
  await writeFile(input, source);
  const outputs = Array.from({ length: options.outputs }, (_, index) =>
    join(dir, `${options.name}.${index}.o`),
  );
  await execFileAsync(
    helper!,
    [
      "emit",
      "--input",
      input,
      ...outputs.flatMap((output) => ["--output", output]),
      "--filetype",
      "obj",
      "--target",
      options.triple ?? target!.llvmTriple,
      "--opt-level",
      options.optLevel,
      "--relocation-model",
      "pic",
      "--diagnostic-format",
      "json",
      "--source-path",
      "/src/program.ts",
      ...(options.cache === undefined ? [] : ["--cache-dir", options.cache]),
      ...(options.split === true ? ["--split", "codegen"] : []),
      ...(options.codegenThreads === undefined
        ? []
        : ["--codegen-threads", String(options.codegenThreads)]),
      ...(options.disableLlvmPasses === true ? ["--disable-llvm-passes"] : []),
      ...(options.profileGenerate === undefined
        ? []
        : ["--profile-generate", options.profileGenerate]),
    ],
    options.env === undefined ? {} : { env: options.env },
  );
  return outputs;
}

async function exitCode(dir: string, objects: string[], name: string): Promise<number> {
  const executable = join(dir, name);
  await execFileAsync(process.env["CC"] ?? "cc", [...objects, "-o", executable]);
  try {
    await execFileAsync(executable, []);
    return 0;
  } catch (error) {
    return (error as { code: number }).code;
  }
}

async function cacheEntries(cache: string, suffix: string): Promise<Set<string>> {
  const entries = new Set<string>();
  for (const bucket of await readdir(cache).catch(() => [])) {
    for (const name of await readdir(join(cache, bucket)).catch(() => []))
      if (name.endsWith(suffix)) entries.add(name);
  }
  return entries;
}

describe.runIf(helper !== null)("LLVM program partitions", () => {
  for (const optLevel of ["2", "0"] as const) {
    test(`opt-level ${optLevel} partitions link deterministically and reuse unchanged partitions`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-"));
      dirs.push(dir);
      const cache = join(dir, "cache");
      const first = await emit(dir, program(), { outputs: 4, optLevel, cache, name: "first" });
      const whole = await emit(dir, program(), { outputs: 1, optLevel, name: "whole" });
      expect(await exitCode(dir, first, "first")).toBe(expectedExit());
      expect(await exitCode(dir, whole, "whole")).toBe(expectedExit());

      // The same module always yields the same objects, with or without reuse.
      const fresh = await emit(dir, program(), { outputs: 4, optLevel, name: "fresh" });
      const reused = await emit(dir, program(), { outputs: 4, optLevel, cache, name: "reused" });
      const contents = (paths: string[]) => Promise.all(paths.map((path) => readFile(path)));
      expect(await contents(fresh)).toEqual(await contents(first));
      expect(await contents(reused)).toEqual(await contents(first));

      // An edit to one function changes one partition's source; the rest
      // are reused.
      const sources = await cacheEntries(cache, optLevel === "0" ? ".o" : ".bc");
      const edited = await emit(dir, program(7), { outputs: 4, optLevel, cache, name: "edited" });
      const after = await cacheEntries(cache, optLevel === "0" ? ".o" : ".bc");
      expect([...after].filter((entry) => !sources.has(entry))).toHaveLength(1);
      expect(await exitCode(dir, edited, "edited")).toBe(expectedExit(7));
    });
  }

  test("an internal function that other partitions reach through an import keeps its name across edits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-imports-"));
    dirs.push(dir);
    const count = 24;
    const factor = (index: number, edit: number) => index + 3 + (index === 5 ? edit : 0);
    // Each leaf is internal and called only by its wrapper. The wrappers are
    // small, and main and the steps import them from other partitions, with
    // a reference to the leaf, which its partition then exports.
    const source = (edit: number) => {
      const lines: string[] = [];
      for (let index = 0; index < count; index++)
        lines.push(
          `define internal i64 @leaf${index}(i64 %value) noinline {`,
          `  %scaled = mul i64 %value, ${factor(index, edit)}`,
          "  ret i64 %scaled",
          "}",
          `define internal i64 @wrap${index}(i64 %value) {`,
          `  %leaf = call i64 @leaf${index}(i64 %value)`,
          "  %next = add i64 %leaf, 1",
          "  ret i64 %next",
          "}",
          `define i64 @step${index}(i64 %value) noinline {`,
          `  %wrapped = call i64 @wrap${index}(i64 %value)`,
          "  ret i64 %wrapped",
          "}",
        );
      lines.push("define i32 @main() {", "entry:");
      for (let index = 0; index < count; index++)
        lines.push(
          `  %s${index} = call i64 @step${index}(i64 1)`,
          `  %w${index} = call i64 @wrap${index}(i64 2)`,
          `  %a${index} = add i64 ${index === 0 ? "0" : `%t${index - 1}`}, %s${index}`,
          `  %t${index} = add i64 %a${index}, %w${index}`,
        );
      lines.push(
        `  %low = urem i64 %t${count - 1}, 251`,
        "  %code = trunc i64 %low to i32",
        "  ret i32 %code",
        "}",
      );
      return lines.join("\n") + "\n";
    };
    const expected = (edit: number) => {
      let total = 0;
      for (let index = 0; index < count; index++) total += 3 * factor(index, edit) + 2;
      return total % 251;
    };
    // ThinLTO renames an exported internal function <name>.llvm.<module
    // hash>. The hash is the partition number, so an edit of the leaf's
    // partition leaves the name, and the importing partitions, unchanged.
    const promoted = async (objects: string[]) => {
      const names = new Set<string>();
      for (const object of objects)
        for (const match of (await execFileAsync("nm", [object])).stdout.matchAll(
          /^[0-9a-fA-F ]+ ([TU]) _?(leaf\d+\.llvm\.\d+)$/gm,
        ))
          names.add(`${match[1]} ${match[2]}`);
      return names;
    };
    const first = await emit(dir, source(0), { outputs: 4, optLevel: "2", name: "first" });
    expect(await exitCode(dir, first, "first")).toBe(expected(0));
    const edited = await emit(dir, source(4), { outputs: 4, optLevel: "2", name: "edited" });
    expect(await exitCode(dir, edited, "edited")).toBe(expected(4));
    const names = await promoted(first);
    expect([...names].some((name) => name.startsWith("U "))).toBe(true);
    for (const name of names) expect(name).toMatch(/\.llvm\.[1-4]$/);
    expect(await promoted(edited)).toEqual(names);
  });

  test("split code generation links deterministically and defines every function once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-split-codegen-"));
    dirs.push(dir);
    const parts = await emit(dir, program(), {
      outputs: 3,
      optLevel: "2",
      split: true,
      name: "split",
    });
    expect(await exitCode(dir, parts, "split")).toBe(expectedExit());
    const again = await emit(dir, program(), {
      outputs: 3,
      optLevel: "2",
      split: true,
      name: "again",
    });
    const contents = (paths: string[]) => Promise.all(paths.map((path) => readFile(path)));
    expect(await contents(again)).toEqual(await contents(parts));

    // The module is optimized whole, so the parts define the same functions as
    // a single object, each in one part.
    const defined = async (object: string) => {
      const { stdout } = await execFileAsync("nm", ["--defined-only", object]);
      return stdout
        .split("\n")
        .map((line) => /^[0-9a-fA-F]+ [Tt] _?(\w+)$/.exec(line.trim())?.[1])
        .filter((name): name is string => name !== undefined && !machoSectionLabel.test(name));
    };
    const whole = await defined(
      (await emit(dir, program(), { outputs: 1, optLevel: "2", name: "whole" }))[0]!,
    );
    const split = await Promise.all(parts.map(defined));
    expect(split.flat().sort()).toEqual([...whole].sort());
    for (const names of split) expect(names.length).toBeGreaterThan(0);
  });

  test("split code generation keeps local a definition that only its own part uses", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-split-codegen-local-"));
    dirs.push(dir);
    const count = 24;
    const lines = ["@seed = internal global i64 5", "@total = internal global i64 0"];
    for (let index = 0; index < count; index++)
      lines.push(
        `define internal i64 @leaf${index}(i64 %value) noinline {`,
        `  %scaled = mul i64 %value, ${index + 3}`,
        "  ret i64 %scaled",
        "}",
        `define internal void @step${index}(i64 %value) noinline {`,
        `  %scaled = call i64 @leaf${index}(i64 %value)`,
        "  %old = load i64, ptr @total",
        "  %new = add i64 %old, %scaled",
        "  store i64 %new, ptr @total",
        "  ret void",
        "}",
      );
    lines.push(
      "define i32 @main() {",
      "  %seed = load volatile i64, ptr @seed",
      ...Array.from({ length: count }, (_, index) => `  call void @step${index}(i64 %seed)`),
      "  %total = load i64, ptr @total",
      "  %low = urem i64 %total, 251",
      "  %code = trunc i64 %low to i32",
      "  ret i32 %code",
      "}",
    );
    const parts = await emit(dir, lines.join("\n") + "\n", {
      outputs: 3,
      optLevel: "2",
      split: true,
      name: "local",
    });
    let sum = 0;
    for (let index = 0; index < count; index++) sum += 5 * (index + 3);
    expect(await exitCode(dir, parts, "local")).toBe(sum % 251);
    const symbols = await Promise.all(
      parts.map(async (part) => (await execFileAsync("nm", ["--defined-only", part])).stdout),
    );
    const bindings = (listing: string, prefix: string) =>
      [...listing.matchAll(new RegExp(`^[0-9a-fA-F]+ ([Tt]) _?${prefix}\\d+$`, "gm"))].map(
        (match) => match[1],
      );
    // A step in another part than main's is called across parts. A leaf is
    // called only by its step, which is in the same part unless a part
    // boundary falls between them.
    const mainPart = symbols.findIndex((listing) => / T _?main$/m.test(listing));
    expect(mainPart).toBeGreaterThan(0);
    const crossPart = symbols
      .filter((_, index) => index !== mainPart)
      .flatMap((listing) => bindings(listing, "step"));
    expect(crossPart.length).toBeGreaterThan(0);
    expect(new Set(crossPart)).toEqual(new Set(["T"]));
    const leaves = symbols.flatMap((listing) => bindings(listing, "leaf"));
    expect(leaves).toHaveLength(count);
    expect(leaves.filter((bound) => bound === "t").length).toBeGreaterThanOrEqual(count - 2);
  });

  test("split code generation links a thread-local global that only one part uses", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-split-codegen-tls-"));
    dirs.push(dir);
    // @touch and main reach @slots through one constant expression, which
    // outlives their bodies in the part that holds neither.
    const thread = [
      "@calls = internal thread_local(localexec) global i64 0",
      "@slots = internal thread_local(localexec) global [2 x i64] zeroinitializer",
      "define internal void @touch() noinline {",
      "  store volatile i64 1, ptr getelementptr inbounds (i8, ptr @slots, i64 8)",
      "  ret void",
      "}",
    ].join("\n");
    const source = program(0, thread).replace(
      "  %total = load i64, ptr @total",
      [
        "  store volatile i64 1, ptr @calls",
        "  call void @touch()",
        "  %slot = load volatile i64, ptr getelementptr inbounds (i8, ptr @slots, i64 8)",
        "  %total = load i64, ptr @total",
      ].join("\n"),
    );
    const parts = await emit(dir, source, { outputs: 3, optLevel: "2", split: true, name: "tls" });
    expect(await exitCode(dir, parts, "tls")).toBe(expectedExit());
  });

  test("split code generation keeps a module that one function dominates whole", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-split-codegen-whole-"));
    dirs.push(dir);
    const body = Array.from(
      { length: 400 },
      (_, index) => `  %v${index + 1} = mul i64 %v${index}, %v${index}`,
    );
    const heavy = [
      "@sink = internal global i64 0",
      "define internal void @heavy(i64 %v0) noinline {",
      ...body,
      "  store volatile i64 %v400, ptr @sink",
      "  ret void",
      "}",
    ].join("\n");
    const source = program(0, heavy, 2).replace(
      "  %total = load i64, ptr @total",
      "  call void @heavy(i64 %second)\n  %total = load i64, ptr @total",
    );
    const parts = await emit(dir, source, {
      outputs: 3,
      optLevel: "2",
      split: true,
      name: "whole",
    });
    expect(await exitCode(dir, parts, "whole")).toBe(expectedExit(0, 2));
    const { stdout } = await execFileAsync("nm", ["--defined-only", parts[0]!]);
    expect(stdout).toMatch(/ t _?heavy$/m);
    for (const part of parts.slice(1)) {
      const listed = await execFileAsync("nm", ["--defined-only", part]);
      const symbols = listed.stdout
        .split("\n")
        .filter(
          (line) => line.trim() !== "" && !machoSectionLabel.test(line.trim().split(" ").at(-1)!),
        );
      expect(symbols).toEqual([]);
    }
    // The first output is the object that a single output produces.
    const first = await readFile(parts[0]!);
    const [single] = await emit(dir, source, { outputs: 1, optLevel: "2", name: "whole" });
    expect(await readFile(single!)).toEqual(first);
    // The empty parts name the source path, so they do not depend on the
    // input's file name either.
    const renamed = await emit(dir, source, {
      outputs: 3,
      optLevel: "2",
      split: true,
      name: "renamed",
    });
    for (let index = 0; index < parts.length; index++)
      expect(await readFile(renamed[index]!)).toEqual(await readFile(parts[index]!));
  });

  test("an optimized module whose largest partition would hold most of its function text is optimized whole", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-dominated-"));
    dirs.push(dir);
    // One function of 400 instructions and four small ones.
    const lines = [
      "@sink = global i64 0",
      "define void @large(i64 %x) noinline {",
      "  %v0 = add i64 %x, 1",
    ];
    for (let step = 1; step < 400; step++)
      lines.push(`  %v${step} = mul i64 %v${step - 1}, ${step}`);
    lines.push("  store volatile i64 %v399, ptr @sink", "  ret void", "}");
    for (let index = 0; index < 4; index++)
      lines.push(
        `define void @small${index}(i64 %x) noinline {`,
        `  %v = add i64 %x, ${index}`,
        "  store volatile i64 %v, ptr @sink",
        "  ret void",
        "}",
      );
    lines.push("define i32 @main() {", "  call void @large(i64 1)");
    for (let index = 0; index < 4; index++) lines.push(`  call void @small${index}(i64 1)`);
    lines.push("  ret i32 0", "}");
    const source = lines.join("\n") + "\n";
    const cache = join(dir, "cache");
    const contents = (paths: string[]) => Promise.all(paths.map((path) => readFile(path)));
    const partitioned = await emit(dir, source, {
      outputs: 4,
      optLevel: "2",
      cache,
      name: "partitioned",
    });
    const whole = await emit(dir, source, {
      outputs: 4,
      optLevel: "2",
      split: true,
      name: "whole",
    });
    expect(await contents(partitioned)).toEqual(await contents(whole));
    // No partition was simplified for a thin link.
    expect(await cacheEntries(cache, ".bc")).toHaveProperty("size", 0);
    expect(await exitCode(dir, partitioned, "partitioned")).toBe(0);
    // Unoptimized partitions are compiled once each, so they stay divided.
    await emit(dir, source, { outputs: 4, optLevel: "0", cache, name: "unoptimized" });
    expect((await cacheEntries(cache, ".o")).size).toBeGreaterThan(1);
  });

  test("split code generation requires several optimized outputs and no cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-split-codegen-invalid-"));
    dirs.push(dir);
    for (const options of [
      { outputs: 1, optLevel: "2" },
      { outputs: 3, optLevel: "0" },
      { outputs: 3, optLevel: "2", cache: join(dir, "cache") },
    ] as const) {
      const failure = emit(dir, program(), { ...options, split: true, name: "invalid" });
      await expect(failure).rejects.toMatchObject({
        stderr: expect.stringContaining("invalid_split"),
      });
    }
  });

  test("in a small module, a function that one function of another source file calls shares its partition", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-chains-"));
    dirs.push(dir);
    const count = 8;
    const lines: string[] = ["; scriptc-group 0"];
    for (let index = 0; index < count; index++)
      lines.push(
        `define internal i64 @helper${index}(i64 %value) noinline {`,
        `  %scaled = mul i64 %value, ${index + 2}`,
        "  ret i64 %scaled",
        "}",
      );
    lines.push("; scriptc-group 1");
    for (let index = 0; index < count; index++)
      lines.push(
        `define i64 @caller${index}(i64 %value) noinline {`,
        `  %helped = call i64 @helper${index}(i64 %value)`,
        "  ret i64 %helped",
        "}",
      );
    lines.push("; scriptc-group", "define i32 @main() {", "entry:");
    for (let index = 0; index < count; index++)
      lines.push(
        `  %c${index} = call i64 @caller${index}(i64 1)`,
        `  %t${index} = add i64 ${index === 0 ? "0" : `%t${index - 1}`}, %c${index}`,
      );
    lines.push(`  %code = trunc i64 %t${count - 1} to i32`, "  ret i32 %code", "}");
    const objects = await emit(dir, lines.join("\n") + "\n", {
      outputs: 4,
      optLevel: "0",
      name: "chains",
    });
    let sum = 0;
    for (let index = 0; index < count; index++) sum += index + 2;
    expect(await exitCode(dir, objects, "chains")).toBe(sum);
    const listings = await Promise.all(
      objects.map(async (object) => (await execFileAsync("nm", ["--defined-only", object])).stdout),
    );
    const home = (name: string) =>
      listings.findIndex((listing) =>
        new RegExp(`^[0-9a-fA-F]+ [Tt] _?${name}$`, "m").test(listing),
      );
    for (let index = 0; index < count; index++) {
      expect(home(`caller${index}`)).toBeGreaterThanOrEqual(0);
      expect(home(`helper${index}`)).toBe(home(`caller${index}`));
    }
  });

  test("functions under one group line share a partition", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-groups-"));
    dirs.push(dir);
    // Groups of four steps, each smaller than the mean partition; main ends
    // the last group. Placement by group applies from 32 partitions.
    const steps = 128;
    const grouped = (edit: number, count = steps) =>
      program(edit, "", count)
        .split("\n")
        .flatMap((line) => {
          const step = /^define internal void @step(\d+)\(/.exec(line);
          if (step !== null && Number(step[1]) % 4 === 0)
            return [`; scriptc-group ${Number(step[1]) / 4}`, line];
          return line.startsWith("define i32 @main(") ? ["; scriptc-group", line] : [line];
        })
        .join("\n");
    const cache = join(dir, "cache");
    const options = { outputs: 32, optLevel: "0", cache } as const;
    const objects = await emit(dir, grouped(0), { ...options, name: "grouped" });
    expect(await exitCode(dir, objects, "grouped")).toBe(expectedExit(0, steps));
    const owner = new Map<number, number>();
    for (const [index, object] of objects.entries()) {
      const { stdout } = await execFileAsync("nm", [object]);
      for (const line of stdout.split("\n")) {
        const defined = /^[0-9a-fA-F]+ [A-Za-z] _?step(\d+)$/.exec(line.trim());
        if (defined !== null) owner.set(Number(defined[1]), index);
      }
    }
    expect(owner.size).toBe(steps);
    // step0's only caller is main, so it goes with main.
    for (let group = 0; group < steps / 4; group++) {
      const members = [0, 1, 2, 3].map((offset) => group * 4 + offset).filter((step) => step > 0);
      expect(new Set(members.map((step) => owner.get(step))).size).toBe(1);
    }

    // An edit to one function still changes one partition's source.
    const sources = await cacheEntries(cache, ".o");
    const edited = await emit(dir, grouped(7), { ...options, name: "edited" });
    const after = await cacheEntries(cache, ".o");
    expect([...after].filter((entry) => !sources.has(entry))).toHaveLength(1);
    expect(await exitCode(dir, edited, "edited")).toBe(expectedExit(7, steps));

    // With fewer partitions, functions keep their placement by name, and a
    // group line only stops a single-caller chain: step0 joins main without
    // groups, and keeps its own placement in group 0.
    const few = { outputs: 4, optLevel: "0" } as const;
    const placed = async (objects: string[]) => {
      const where = new Map<string, number>();
      for (const [index, object] of objects.entries()) {
        const { stdout } = await execFileAsync("nm", [object]);
        for (const line of stdout.split("\n")) {
          const defined = /^[0-9a-fA-F]+ [A-Za-z] _?(step\d+|main)$/.exec(line.trim());
          if (defined !== null) where.set(defined[1]!, index);
        }
      }
      return where;
    };
    const fewGrouped = await placed(
      await emit(dir, grouped(0, 24), { ...few, name: "few-grouped" }),
    );
    const fewPlain = await placed(await emit(dir, program(), { ...few, name: "few-plain" }));
    expect(fewPlain.get("step0")).toBe(fewPlain.get("main"));
    for (let step = 1; step < 24; step++)
      expect(fewGrouped.get(`step${step}`)).toBe(fewPlain.get(`step${step}`));
    expect(fewGrouped.get("main")).toBe(fewPlain.get("main"));
  });

  test.runIf(target?.llvmTriple.startsWith("x86_64") === true)(
    "an x86-64-v3 copy shares its baseline copy's partition and takes its code unless it has wider vectors",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-cpu-copies-"));
      dirs.push(dir);
      // Copies as --cpu-dispatch emits them: `<name>.base` in #0 and
      // `<name>.v3` in #1. Two callers each, so that every copy is placed by
      // its own name. Each f calls h in its own tier; f and h have 128-bit
      // vectors, g a 256-bit vector, and s only scalar code. t has 128-bit
      // vectors and calls k, an x86-64-v3 function without copies in #2, as
      // a --target-cpu=x86-64-v3 build emits its helpers.
      const pairs = 4;
      const copies = (tier: "base" | "v3", group: number): string[] => [
        `define internal void @h.${tier}(ptr %p) align 64 #${group} {`,
        "  %v = load <2 x double>, ptr %p",
        "  %w = fmul <2 x double> %v, splat (double 3.0)",
        "  store <2 x double> %w, ptr %p",
        "  ret void",
        "}",
        ...Array.from({ length: pairs }, (_, index) => [
          `define internal void @f${index}.${tier}(ptr %p) align 64 #${group} {`,
          "  %v = load <2 x double>, ptr %p",
          `  %w = fadd <2 x double> %v, splat (double ${index + 1}.0)`,
          "  store <2 x double> %w, ptr %p",
          `  call void @h.${tier}(ptr %p)`,
          "  ret void",
          "}",
        ]).flat(),
        `define internal void @g.${tier}(ptr %p) align 64 #${group} {`,
        "  %v = load <4 x double>, ptr %p",
        "  %w = fadd <4 x double> %v, %v",
        "  store <4 x double> %w, ptr %p",
        "  ret void",
        "}",
        `define internal double @s.${tier}(double %x) align 64 #${group} {`,
        "  %y = fadd double %x, 1.0",
        "  ret double %y",
        "}",
        `define internal void @t.${tier}(ptr %p) align 64 #${group} {`,
        "  %v = load <2 x double>, ptr %p",
        "  %w = fadd <2 x double> %v, splat (double 5.0)",
        "  store <2 x double> %w, ptr %p",
        "  call void @k(ptr %p)",
        "  ret void",
        "}",
      ];
      const calls = (result: string): string[] =>
        (["base", "v3"] as const).flatMap((tier) => [
          ...Array.from(
            { length: pairs },
            (_, index) => `  call void @f${index}.${tier}(ptr @sink)`,
          ),
          `  call void @g.${tier}(ptr @sink)`,
          `  call void @t.${tier}(ptr @sink)`,
          `  %${result}.${tier} = call double @s.${tier}(double 1.0)`,
        ]);
      const source = [
        "@sink = global [4 x double] zeroinitializer",
        "define internal void @k(ptr %p) align 64 #2 {",
        "  store double 0.0, ptr %p",
        "  ret void",
        "}",
        ...copies("base", 0),
        ...copies("v3", 1),
        "define void @other() {",
        ...calls("o"),
        "  ret void",
        "}",
        "define i32 @main() {",
        ...calls("m"),
        "  ret i32 0",
        "}",
        "attributes #0 = { noinline uwtable }",
        'attributes #1 = { noinline uwtable "target-cpu"="x86-64-v3" "scriptc-cpu-copy" }',
        'attributes #2 = { noinline uwtable "target-cpu"="x86-64-v3" }',
      ].join("\n");
      // Each function's object and disassembly, by its name without the
      // thin link's `.llvm.<n>` suffix.
      const disassemble = async (objects: string[]) => {
        const functions = new Map<string, { object: number; code: string }>();
        for (const [index, object] of objects.entries()) {
          const { stdout } = await execFileAsync("objdump", ["-dr", "--no-show-raw-insn", object]);
          for (const part of stdout.split(/\n(?=[0-9a-f]+ <)/)) {
            const name = /^[0-9a-f]+ <([^>]+)>:/.exec(part)?.[1]?.replace(/\.llvm\.\d+$/, "");
            if (name !== undefined) functions.set(name, { object: index, code: part });
          }
        }
        return (name: string) => {
          const found = functions.get(name);
          expect(found, name).toBeDefined();
          return found!;
        };
      };
      const at = await disassemble(
        await emit(dir, source + "\n", { outputs: 8, optLevel: "2", name: "copies" }),
      );
      for (const stem of [
        "h",
        "g",
        "s",
        ...Array.from({ length: pairs }, (_, index) => `f${index}`),
      ])
        expect(at(`${stem}.v3`).object, stem).toBe(at(`${stem}.base`).object);
      // 128-bit vectors: the v3 copies run the baseline's code (SSE2, without
      // VEX encodings), and f's still calls h's v3 copy.
      for (let index = 0; index < pairs; index++) {
        const code = at(`f${index}.v3`).code;
        expect(code).toMatch(/\saddpd\s/);
        expect(code).not.toMatch(/\svaddpd\s/);
        expect(code).toMatch(/[\s<]h\.v3(?:\.llvm\.\d+)?[-+>]/);
      }
      expect(at("h.v3").code).toMatch(/\smulpd\s/);
      // A 256-bit vector keeps the v3 code, and so does scalar code.
      expect(at("g.v3").code).toContain("%ymm");
      expect(at("s.v3").code).toMatch(/\svaddsd\s/);
      expect(at("g.base").code).not.toContain("%ymm");
      // A baseline copy that calls a function defined for x86-64-v3 does not
      // give its code to the v3 copy.
      expect(at("t.v3").code).toMatch(/\svaddpd\s/);
      expect(at("t.base").code).toMatch(/\saddpd\s/);
      // An instrumented build keeps every copy's code: a baseline body would
      // count the v3 copy's executions against the baseline copy.
      const counted = await disassemble(
        await emit(dir, source + "\n", {
          outputs: 8,
          optLevel: "2",
          profileGenerate: join(dir, "copies-%p.profraw"),
          name: "counted",
        }),
      );
      for (let index = 0; index < pairs; index++)
        expect(counted(`f${index}.v3`).code).toMatch(/\svaddpd\s/);
      expect(counted("h.v3").code).toMatch(/\svmulpd\s/);
      // A profile that gives f0's baseline copy fewer runs than its v3 copy
      // (collected on an x86-64-v3 machine) keeps f0's v3 code: the baseline
      // body is optimized as colder code. f1 has no profile counts.
      const profiled = source
        .replace(
          "define internal void @f0.v3(ptr %p) align 64 #1 {",
          "define internal void @f0.v3(ptr %p) align 64 #1 !prof !90 {",
        )
        .replace(
          "define internal void @f0.base(ptr %p) align 64 #0 {",
          "define internal void @f0.base(ptr %p) align 64 #0 !prof !91 {",
        );
      const runs = await disassemble(
        await emit(
          dir,
          [
            profiled,
            '!90 = !{!"function_entry_count", i64 1000}',
            '!91 = !{!"function_entry_count", i64 0}',
          ].join("\n") + "\n",
          { outputs: 8, optLevel: "2", name: "runs" },
        ),
      );
      expect(runs("f0.v3").code).toMatch(/\svaddpd\s/);
      expect(runs("f1.v3").code).not.toMatch(/\svaddpd\s/);
    },
  );

  test("an !invariant.group load whose pointer becomes a constant keeps its own function's value", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-invariant-group-"));
    dirs.push(dir);
    // After inlining, both reads load through `getelementptr (ptr null, 4)`,
    // a constant whose uses include the other function's load. Upstream LLVM's
    // memory dependence analysis gave each load the other function's load as
    // its value, and the optimizer crashed (MemoryDependenceAnalysis.cpp).
    const read = (name: string, type: "i32" | "i64") => [
      `define ${type} @${name}(ptr %p) {`,
      "  %tag = call i32 @tag(ptr %p)",
      "  %other = icmp eq i32 %tag, 0",
      "  br i1 %other, label %done, label %read",
      "done:",
      `  ret ${type} 0`,
      "read:",
      "  %field = getelementptr i8, ptr %p, i64 4",
      "  %value = load i32, ptr %field, !invariant.group !0",
      ...(type === "i32"
        ? ["  ret i32 %value"]
        : ["  %wide = zext i32 %value to i64", "  ret i64 %wide"]),
      "}",
    ];
    const source = [
      ...read("first", "i32"),
      ...read("second", "i64"),
      "define i32 @tag(ptr %p) {",
      "  %null = icmp eq ptr %p, null",
      "  %tag = zext i1 %null to i32",
      "  ret i32 %tag",
      "}",
      "!0 = !{}",
    ].join("\n");
    const [object] = await emit(dir, source + "\n", { outputs: 1, optLevel: "2", name: "reads" });
    expect((await readFile(object!)).length).toBeGreaterThan(0);
  });

  test("internal definitions nothing reaches are left out of every partition", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-unreachable-"));
    dirs.push(dir);
    // An unreferenced internal function that uses live code and its own
    // state, which only it references.
    const unused = (name: string) =>
      [
        `@${name}State = internal global i64 7`,
        `define internal void @${name}(i64 %value) {`,
        `  %state = load i64, ptr @${name}State`,
        "  call void @bump(i64 %state)",
        "  ret void",
        "}",
      ].join("\n");
    const cache = join(dir, "cache");
    const options = { outputs: 4, optLevel: "0", cache } as const;
    const objects = await emit(dir, program(0, unused("unusedOne")), { ...options, name: "first" });
    expect(await exitCode(dir, objects, "first")).toBe(expectedExit());
    for (const object of objects) {
      const { stdout } = await execFileAsync("nm", [object]);
      expect(stdout).not.toMatch(/unusedOne/);
    }
    // Adding another one changes no partition.
    const before = await cacheEntries(cache, ".o");
    const more = await emit(dir, program(0, `${unused("unusedOne")}\n${unused("unusedTwo")}`), {
      ...options,
      name: "more",
    });
    expect(await cacheEntries(cache, ".o")).toEqual(before);
    expect(await exitCode(dir, more, "more")).toBe(expectedExit());
  });

  test("a helper that one function uses goes to that function's partition", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-helpers-"));
    dirs.push(dir);
    // step7 calls @helper directly, and step9 calls @viaTable through an
    // internal global only step9 reads.
    const helpers = (withHelpers: boolean) =>
      program()
        .split("\n")
        .flatMap((line) => {
          if (!withHelpers) return [line];
          if (line === "define internal void @step7(i64 %value) noinline {")
            return [
              "define internal void @helper(i64 %value) noinline {",
              "  call void @bump(i64 %value)",
              "  ret void",
              "}",
              "@table = internal constant ptr @viaTable",
              "define internal void @viaTable(i64 %value) noinline {",
              "  call void @bump(i64 %value)",
              "  ret void",
              "}",
              line,
              "  call void @helper(i64 0)",
            ];
          if (line === "define internal void @step9(i64 %value) noinline {")
            return [line, "  %fn = load ptr, ptr @table", "  call void %fn(i64 0)"];
          return [line];
        })
        .join("\n");
    const cache = join(dir, "cache");
    const options = { outputs: 4, optLevel: "0", cache } as const;
    await emit(dir, helpers(false), { ...options, name: "before" });
    const before = await cacheEntries(cache, ".o");
    const objects = await emit(dir, helpers(true), { ...options, name: "after" });
    expect(await exitCode(dir, objects, "after")).toBe(expectedExit());
    const where = new Map<string, number>();
    for (const [index, object] of objects.entries()) {
      const { stdout } = await execFileAsync("nm", [object]);
      for (const line of stdout.split("\n")) {
        const defined = /^[0-9a-fA-F]+ [A-Za-z] _?(step7|step9|helper|viaTable)$/.exec(line.trim());
        if (defined !== null) where.set(defined[1]!, index);
      }
    }
    expect(where.get("helper")).toBe(where.get("step7"));
    expect(where.get("viaTable")).toBe(where.get("step9"));
    // Only the partitions of step7 and step9 change.
    const changed = [...(await cacheEntries(cache, ".o"))].filter((entry) => !before.has(entry));
    expect(changed).toHaveLength(new Set([where.get("step7"), where.get("step9")]).size);
  });

  test("a function that its referrer only takes the address of is placed by its own name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-address-"));
    dirs.push(dir);
    // A body of `lines` additions, past the size under which an
    // address-only function still follows its referrer.
    const body = (name: string, lines: number) => [
      `define internal void @${name}(i64 %value) noinline {`,
      ...Array.from(
        { length: lines },
        (_, index) => `  %v${index} = add i64 ${index === 0 ? "%value" : `%v${index - 1}`}, 1`,
      ),
      "  call void @bump(i64 0)",
      "  ret void",
      "}",
    ];
    // step7 passes @closure and @trampoline to @spawn; step9 calls
    // @matcher through a mutable global only it reads.
    const source = program()
      .split("\n")
      .flatMap((line) => {
        if (line === "define internal void @step7(i64 %value) noinline {")
          return [
            ...body("closure", 40),
            ...body("trampoline", 1),
            "define internal void @spawn(ptr %fn) noinline {",
            "  call void %fn(i64 1)",
            "  ret void",
            "}",
            line,
            "  call void @spawn(ptr @closure)",
            "  call void @spawn(ptr @trampoline)",
          ];
        if (line === "define internal void @step9(i64 %value) noinline {")
          return [
            "@descriptor = internal global ptr @matcher",
            ...body("matcher", 40),
            line,
            "  %fn = load ptr, ptr @descriptor",
            "  call void %fn(i64 0)",
          ];
        return [line];
      })
      .join("\n");
    const objects = await emit(dir, source, { outputs: 4, optLevel: "0", name: "address" });
    expect(await exitCode(dir, objects, "address")).toBe(expectedExit());
    const where = new Map<string, number>();
    for (const [index, object] of objects.entries()) {
      const { stdout } = await execFileAsync("nm", [object]);
      for (const line of stdout.split("\n")) {
        const defined = /^[0-9a-fA-F]+ [A-Za-z] _?(step7|step9|closure|trampoline|matcher)$/.exec(
          line.trim(),
        );
        if (defined !== null) where.set(defined[1]!, index);
      }
    }
    expect(where.size).toBe(5);
    expect(where.get("trampoline")).toBe(where.get("step7"));
    expect(where.get("closure")).not.toBe(where.get("step7"));
    expect(where.get("matcher")).not.toBe(where.get("step9"));
  });

  test.runIf(target?.llvmTriple.includes("linux") === true)(
    "a definition whose last reference the optimizer removes leaves the linked executable",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-unreferenced-"));
      dirs.push(dir);
      // step6 hands @closure to @spawn only when @gate holds, and @gate is a
      // false constant that lives with its first reader, @home, in main's
      // partition. @closure is large, so it is placed by its own name and
      // promoted for step6's reference. step6's partition learns the
      // constant from the thin link, after which the branch folds and
      // nothing refers to @closure any more.
      const source = program()
        .split("\n")
        .flatMap((line) => {
          if (line === "define internal void @step6(i64 %value) noinline {")
            return [
              "@gate = internal constant i1 false",
              "define internal void @home() noinline {",
              "  %held = load i1, ptr @gate",
              "  br i1 %held, label %counted, label %done",
              "counted:",
              "  call void @bump(i64 0)",
              "  br label %done",
              "done:",
              "  ret void",
              "}",
              "define internal void @closure(i64 %value) noinline {",
              ...Array.from(
                { length: 40 },
                (_, index) =>
                  `  %v${index} = add i64 ${index === 0 ? "%value" : `%v${index - 1}`}, 1`,
              ),
              "  call void @bump(i64 0)",
              "  ret void",
              "}",
              "define internal void @spawn(ptr %fn) noinline {",
              "  call void %fn(i64 1)",
              "  ret void",
              "}",
              line,
              "  %held = load i1, ptr @gate",
              "  br i1 %held, label %kept, label %plain",
              "kept:",
              "  call void @spawn(ptr @closure)",
              "  br label %plain",
              "plain:",
            ];
          if (line === "define i32 @main() {") return [line, "  call void @home()"];
          return [line];
        })
        .join("\n");
      const defined = async (path: string): Promise<Set<string>> => {
        const { stdout } = await execFileAsync("nm", ["--defined-only", path]);
        return new Set(stdout.split("\n").map((line) => line.trim().split(" ").pop() ?? ""));
      };
      const objects = await emit(dir, source, { outputs: 4, optLevel: "2", name: "unreferenced" });
      expect(await exitCode(dir, objects, "unreferenced")).toBe(expectedExit());
      // The scenario: @closure is defined beside neither its referrer nor
      // the constant, and no object refers to it.
      const homes = await Promise.all(objects.map(defined));
      const partitionOf = (name: string): number => homes.findIndex((names) => names.has(name));
      expect(partitionOf("closure")).toBeGreaterThanOrEqual(0);
      expect(partitionOf("closure")).not.toBe(partitionOf("step6"));
      expect(partitionOf("step6")).not.toBe(partitionOf("main"));
      for (const object of objects) {
        const { stdout } = await execFileAsync("nm", ["--undefined-only", object]);
        expect(stdout).not.toMatch(/ closure$/m);
      }
      // It has a section of its own, so the link that collects unreferenced
      // sections, as an executable's does, leaves it out.
      const collected = join(dir, "collected");
      await execFileAsync(process.env["CC"] ?? "cc", [
        ...objects,
        "-Wl,--gc-sections",
        "-o",
        collected,
      ]);
      const linked = await defined(collected);
      expect(linked.has("step6")).toBe(true);
      expect(linked.has("closure")).toBe(false);
    },
  );

  test("a fallback body that its referrer calls is placed by its own name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-cold-"));
    dirs.push(dir);
    const body = (name: string, attrs: string) => [
      `define internal void @${name}(i64 %value) ${attrs} {`,
      ...Array.from(
        { length: 40 },
        (_, index) => `  %v${index} = add i64 ${index === 0 ? "%value" : `%v${index - 1}`}, 1`,
      ),
      "  call void @bump(i64 0)",
      "  ret void",
      "}",
    ];
    // step7 calls two fallback bodies, one of them unoptimized, and a cold
    // function without the marker; only the last follows it.
    const source = program()
      .split("\n")
      .flatMap((line) => {
        if (line === "define internal void @step7(i64 %value) noinline {")
          return [
            ...body("fallback", 'noinline cold "scriptc-fallback"'),
            ...body("plainFallback", 'noinline optnone cold "scriptc-fallback"'),
            ...body("missPath", "noinline cold"),
            line,
            "  call void @fallback(i64 1)",
            "  call void @plainFallback(i64 1)",
            "  call void @missPath(i64 1)",
          ];
        return [line];
      })
      .join("\n");
    const objects = await emit(dir, source, { outputs: 4, optLevel: "0", name: "cold" });
    expect(await exitCode(dir, objects, "cold")).toBe(expectedExit());
    const where = new Map<string, number>();
    for (const [index, object] of objects.entries()) {
      const { stdout } = await execFileAsync("nm", [object]);
      for (const line of stdout.split("\n")) {
        const defined = /^[0-9a-fA-F]+ [A-Za-z] _?(step7|fallback|plainFallback|missPath)$/.exec(
          line.trim(),
        );
        if (defined !== null) where.set(defined[1]!, index);
      }
    }
    expect(where.size).toBe(4);
    expect(where.get("missPath")).toBe(where.get("step7"));
    expect(where.get("fallback")).not.toBe(where.get("step7"));
    expect(where.get("plainFallback")).not.toBe(where.get("step7"));
  });

  test("functions are balanced over a few partitions, and a small edit keeps their places", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-balance-"));
    dirs.push(dir);
    // Eight exported functions of about 7 KiB each, which main calls; each
    // returns its argument plus its number of additions. By the hash of
    // their names alone, six of them would share one partition.
    const count = 8;
    const additions = (index: number, edit: number) => 280 + (index === 3 ? edit : 0);
    const source = (edit: number) => {
      const lines: string[] = [];
      for (let index = 0; index < count; index++) {
        lines.push(`define i64 @big${index * 4}(i64 %value) noinline {`);
        for (let step = 0; step < additions(index, edit); step++)
          lines.push(`  %v${step} = add i64 ${step === 0 ? "%value" : `%v${step - 1}`}, 1`);
        lines.push(`  ret i64 %v${additions(index, edit) - 1}`, "}");
      }
      lines.push("define i32 @main() {");
      for (let index = 0; index < count; index++)
        lines.push(
          `  %r${index} = call i64 @big${index * 4}(i64 ${index})`,
          `  %t${index} = add i64 ${index === 0 ? "0" : `%t${index - 1}`}, %r${index}`,
        );
      lines.push(
        `  %low = urem i64 %t${count - 1}, 251`,
        "  %code = trunc i64 %low to i32",
        "  ret i32 %code",
        "}",
      );
      return lines.join("\n") + "\n";
    };
    const expected = (edit: number) => {
      let total = 0;
      for (let index = 0; index < count; index++) total += index + additions(index, edit);
      return total % 251;
    };
    const placed = async (objects: string[]) => {
      const where = new Map<string, number>();
      for (const [index, object] of objects.entries()) {
        const { stdout } = await execFileAsync("nm", ["--defined-only", object]);
        for (const line of stdout.split("\n")) {
          const defined = /^[0-9a-fA-F]+ [A-Za-z] _?(big\d+)$/.exec(line.trim());
          if (defined !== null) where.set(defined[1]!, index);
        }
      }
      return where;
    };
    const cache = join(dir, "cache");
    const options = { outputs: 4, optLevel: "0", cache } as const;
    const objects = await emit(dir, source(0), { ...options, name: "balanced" });
    expect(await exitCode(dir, objects, "balanced")).toBe(expected(0));
    const where = await placed(objects);
    expect(where.size).toBe(count);
    for (let partition = 0; partition < 4; partition++)
      expect([...where.values()].filter((home) => home === partition)).toHaveLength(2);

    // Growing one function by a few hundred bytes recompiles only its
    // partition and moves no function.
    const before = await cacheEntries(cache, ".o");
    const edited = await emit(dir, source(8), { ...options, name: "edited" });
    expect(await exitCode(dir, edited, "edited")).toBe(expected(8));
    expect(await placed(edited)).toEqual(where);
    const changed = [...(await cacheEntries(cache, ".o"))].filter((entry) => !before.has(entry));
    expect(changed).toHaveLength(1);
  });

  test("the entry line gives the top-level code and its chain a partition of their own", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-entry-"));
    dirs.push(dir);
    // Eight exported functions of about 7 KiB, and the marked top-level
    // function @top, which only main calls, so it follows main.
    const count = 8;
    const body = (header: string, lines: number, ret: string) => [
      header,
      ...Array.from(
        { length: lines },
        (_, step) => `  %v${step} = add i64 ${step === 0 ? "%value" : `%v${step - 1}`}, 1`,
      ),
      ret.replace("LAST", `%v${lines - 1}`),
      "}",
    ];
    const source = (marked: boolean) => {
      const lines: string[] = [];
      for (let index = 0; index < count; index++)
        lines.push(
          ...body(`define i64 @big${index * 4}(i64 %value) noinline {`, 280, "  ret i64 LAST"),
        );
      if (marked) lines.push("; scriptc-entry");
      lines.push(
        ...body("define internal i64 @top(i64 %value) noinline {", 280, "  ret i64 LAST"),
        "define i32 @main() {",
        "  %t = call i64 @top(i64 0)",
      );
      for (let index = 0; index < count; index++)
        lines.push(
          `  %r${index} = call i64 @big${index * 4}(i64 ${index})`,
          `  %s${index} = add i64 ${index === 0 ? "%t" : `%s${index - 1}`}, %r${index}`,
        );
      lines.push(
        `  %low = urem i64 %s${count - 1}, 251`,
        "  %code = trunc i64 %low to i32",
        "  ret i32 %code",
        "}",
      );
      return lines.join("\n") + "\n";
    };
    let total = 280;
    for (let index = 0; index < count; index++) total += index + 280;
    const placed = async (objects: string[]) => {
      const where = new Map<string, number>();
      for (const [index, object] of objects.entries()) {
        const { stdout } = await execFileAsync("nm", ["--defined-only", object]);
        for (const line of stdout.split("\n")) {
          const defined = /^[0-9a-fA-F]+ [A-Za-z] _?(big\d+|top|main)$/.exec(line.trim());
          if (defined !== null) where.set(defined[1]!, index);
        }
      }
      return where;
    };
    for (const marked of [false, true]) {
      const objects = await emit(dir, source(marked), {
        outputs: 4,
        optLevel: "0",
        name: marked ? "marked" : "plain",
      });
      expect(await exitCode(dir, objects, marked ? "marked" : "plain")).toBe(total % 251);
      const where = await placed(objects);
      expect(where.get("top")).toBe(where.get("main"));
      const beside = [...where].filter(
        ([name, home]) => name.startsWith("big") && home === where.get("top"),
      );
      // Without the line, balancing places other functions beside main's
      // chain; with it, none.
      if (marked) expect(beside).toEqual([]);
      else expect(beside.length).toBeGreaterThan(0);
    }
  });

  test("a small helper that an edit adds moves no other function", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-helper-roots-"));
    dirs.push(dir);
    // Eight exported functions of these instruction counts and three small
    // exported helpers, each a root of its own. The edit adds a fourth
    // helper, which big1 calls. Counted in the loads, the added helper would
    // raise the cap and move other functions.
    const sizes = [426, 201, 333, 376, 152, 339, 327, 218];
    const helper = (name: string) => [
      `define i64 @${name}(i64 %value) noinline {`,
      "  %r = add i64 %value, 1",
      "  ret i64 %r",
      "}",
    ];
    const source = (edited: boolean) => {
      const lines: string[] = [];
      sizes.forEach((size, index) => {
        lines.push(`define i64 @big${index}(i64 %value) noinline {`);
        for (let step = 0; step < size; step++)
          lines.push(`  %v${step} = add i64 ${step === 0 ? "%value" : `%v${step - 1}`}, 1`);
        if (edited && index === 1)
          lines.push(`  %h = call i64 @added(i64 %v${size - 1})`, "  ret i64 %h");
        else lines.push(`  ret i64 %v${size - 1}`);
        lines.push("}");
      });
      for (let index = 0; index < 3; index++) lines.push(...helper(`helper${index}`));
      if (edited) lines.push(...helper("added"));
      lines.push("define i32 @main() {");
      sizes.forEach((_, index) =>
        lines.push(
          `  %r${index} = call i64 @big${index}(i64 ${index})`,
          `  %t${index} = add i64 ${index === 0 ? "0" : `%t${index - 1}`}, %r${index}`,
        ),
      );
      for (let index = 0; index < 3; index++) {
        const operand = index === 0 ? `%t${sizes.length - 1}` : `%h${index - 1}`;
        lines.push(`  %h${index} = call i64 @helper${index}(i64 ${operand})`);
      }
      lines.push(
        "  %low = urem i64 %h2, 251",
        "  %code = trunc i64 %low to i32",
        "  ret i32 %code",
        "}",
      );
      return lines.join("\n") + "\n";
    };
    const expected = (edited: boolean) => {
      let total = 3 + (edited ? 1 : 0);
      sizes.forEach((size, index) => (total += index + size));
      return total % 251;
    };
    const placed = async (objects: string[]) => {
      const where = new Map<string, number>();
      for (const [index, object] of objects.entries()) {
        const { stdout } = await execFileAsync("nm", ["--defined-only", object]);
        for (const line of stdout.split("\n")) {
          const defined = /^[0-9a-fA-F]+ [A-Za-z] _?(big\d+|helper\d+|main)$/.exec(line.trim());
          if (defined !== null) where.set(defined[1]!, index);
        }
      }
      return where;
    };
    const cache = join(dir, "cache");
    const options = { outputs: 4, optLevel: "0", cache } as const;
    const objects = await emit(dir, source(false), { ...options, name: "before" });
    expect(await exitCode(dir, objects, "before")).toBe(expected(false));
    const before = await cacheEntries(cache, ".o");
    const edited = await emit(dir, source(true), { ...options, name: "after" });
    expect(await exitCode(dir, edited, "after")).toBe(expected(true));
    expect(await placed(edited)).toEqual(await placed(objects));
    // Only big1's partition and the new helper's change.
    const changed = [...(await cacheEntries(cache, ".o"))].filter((entry) => !before.has(entry));
    expect(changed.length).toBeLessThanOrEqual(2);
  });

  test("small helpers spread when one partition is left below the cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-small-spread-"));
    dirs.push(dir);
    // Three exported functions of about 16 KiB, each over the cap of four
    // partitions, whose names hash to partitions 3, 0 and 1, and forty
    // exported helpers of about 2.5 KiB. Partition 2 is the only one left
    // below the cap; counted only against the larger roots' loads, every
    // helper would go there.
    const chain = (header: string, lines: number) => [
      header,
      ...Array.from(
        { length: lines },
        (_, step) => `  %v${step} = add i64 ${step === 0 ? "%value" : `%v${step - 1}`}, 1`,
      ),
      `  ret i64 %v${lines - 1}`,
      "}",
    ];
    const helpers = 40;
    const lines: string[] = [];
    for (let index = 0; index < 3; index++)
      lines.push(...chain(`define i64 @big${index}(i64 %value) noinline {`, 640));
    for (let index = 0; index < helpers; index++)
      lines.push(...chain(`define i64 @helper${index}(i64 %value) noinline {`, 100));
    lines.push("define i32 @main() {");
    const calls = [
      ...[0, 1, 2].map((i) => `big${i}`),
      ...Array.from({ length: helpers }, (_, i) => `helper${i}`),
    ];
    calls.forEach((name, index) =>
      lines.push(
        `  %r${index} = call i64 @${name}(i64 ${index})`,
        `  %s${index} = add i64 ${index === 0 ? "0" : `%s${index - 1}`}, %r${index}`,
      ),
    );
    lines.push(
      `  %low = urem i64 %s${calls.length - 1}, 251`,
      "  %code = trunc i64 %low to i32",
      "  ret i32 %code",
      "}",
    );
    let total = 3 * 640 + helpers * 100;
    calls.forEach((_, index) => (total += index));
    const objects = await emit(dir, lines.join("\n") + "\n", {
      outputs: 4,
      optLevel: "0",
      name: "spread",
    });
    expect(await exitCode(dir, objects, "spread")).toBe(total % 251);
    const homes = new Map<number, number>();
    for (const [index, object] of objects.entries()) {
      const { stdout } = await execFileAsync("nm", ["--defined-only", object]);
      for (const line of stdout.split("\n"))
        if (/^[0-9a-fA-F]+ [A-Za-z] _?helper\d+$/.test(line.trim()))
          homes.set(index, (homes.get(index) ?? 0) + 1);
    }
    expect([...homes.values()].reduce((sum, count) => sum + count, 0)).toBe(helpers);
    expect(Math.max(...homes.values())).toBeLessThan(helpers);
    expect(homes.size).toBeGreaterThan(1);
  });

  test("a table written one element per line keeps the text partitioner and its reuse", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-table-"));
    dirs.push(dir);
    // The emitter writes interface dispatch tables one element per line.
    const table = [
      "@table = internal constant [2 x ptr] [",
      "  ptr @step3,",
      "  ptr @step9",
      "]",
    ].join("\n");
    const source = (edit: number) =>
      program(edit, table).replace(
        "  %total = load i64, ptr @total",
        "  %entry = load ptr, ptr @table\n  call void %entry(i64 0)\n  %total = load i64, ptr @total",
      );
    const cache = join(dir, "cache");
    const first = await emit(dir, source(0), { outputs: 4, optLevel: "2", cache, name: "first" });
    expect(await exitCode(dir, first, "first")).toBe(expectedExit());
    const sources = await cacheEntries(cache, ".bc");
    const edited = await emit(dir, source(7), { outputs: 4, optLevel: "2", cache, name: "edited" });
    const after = await cacheEntries(cache, ".bc");
    expect([...after].filter((entry) => !sources.has(entry))).toHaveLength(1);
    expect(await exitCode(dir, edited, "edited")).toBe(expectedExit(7));
  });

  test("inputs outside the text partitioner's grammar are still partitioned", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-fallback-"));
    dirs.push(dir);
    const source = program(0, '@"quoted name" = internal global i64 1').replace(
      "  %old = load i64, ptr @total",
      '  %old = load i64, ptr @total\n  %unused = load i64, ptr @"quoted name"',
    );
    for (const optLevel of ["2", "0"] as const) {
      const objects = await emit(dir, source, {
        outputs: 3,
        optLevel,
        name: `fallback${optLevel}`,
      });
      expect(await exitCode(dir, objects, `fallback${optLevel}`)).toBe(expectedExit());
    }
  });

  test("debug metadata follows the functions that reference it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-debug-"));
    dirs.push(dir);
    const source = debugProgram();
    const cache = join(dir, "cache");
    const objects = await emit(dir, source, { outputs: 4, optLevel: "0", cache, name: "debug" });
    const bytes = await Promise.all(objects.map((path) => readFile(path)));
    // ELF and COFF name the section .debug_info; Mach-O names it __debug_info.
    expect(bytes.filter((object) => object.includes("debug_info")).length).toBeGreaterThan(1);
    expect(await exitCode(dir, objects, "debug")).toBe(expectedExit());

    // Partitions number their metadata locally, so a module whose node
    // numbers all shift still reuses every partition.
    const before = await cacheEntries(cache, ".o");
    const shifted = source.replace(/!(\d+)/g, (_, number: string) => `!${Number(number) + 100}`);
    const renumbered = await emit(dir, shifted, {
      outputs: 4,
      optLevel: "0",
      cache,
      name: "renumbered",
    });
    expect(await cacheEntries(cache, ".o")).toEqual(before);
    expect(await Promise.all(renumbered.map((path) => readFile(path)))).toEqual(bytes);
  });

  test("each object names the compilation units it holds after itself", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-partitions-units-"));
    dirs.push(dir);
    const source = debugProgram();
    // A Darwin link attributes symbols through one debug-map entry per object,
    // and each entry carries the object's compilation-unit name. The other
    // targets record the same names, so the objects hold them either way.
    const darwin = "arm64-apple-macosx14.0.0";
    const modes = [
      { name: "unoptimized", optLevel: "0" as const },
      { name: "thinlink", optLevel: "2" as const },
      { name: "codegen", optLevel: "2" as const, split: true },
    ];
    for (const mode of modes) {
      const objects = await emit(dir, source, { ...mode, outputs: 4, triple: darwin });
      const contents = await Promise.all(objects.map((path) => readFile(path)));
      // The file a unit names, terminated where the debug strings end it.
      const needle = (index: number) => Buffer.from(`program.ts.scriptc-partition-${index}\0`);
      // The first object of a code-generation split is what a single output
      // produces, so it keeps the module's own unit name.
      const expected = contents.map((_, index) =>
        mode.split === true && index === 0 ? [] : [index],
      );
      const carried = contents.map((object) =>
        expected.flat().filter((index) => object.includes(needle(index))),
      );
      expect(carried, mode.name).toEqual(expected);
      for (const [index, object] of contents.entries()) {
        // The functions, variables and locations keep the source file.
        if (index === 0 || expected[index]!.length === 1)
          expect(object.includes("program.ts\0"), mode.name).toBe(true);
      }
    }
  });

  test("single-object parallel post-opt codegen links deterministically and keeps promoted internals local", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-single-parallel-cg-"));
    dirs.push(dir);
    const [single] = await emit(dir, program(), {
      outputs: 1,
      optLevel: "2",
      codegenThreads: 1,
      name: "single",
    });
    const [parallel] = await emit(dir, program(), {
      outputs: 1,
      optLevel: "2",
      codegenThreads: 4,
      name: "parallel",
    });
    const [parallelAgain] = await emit(dir, program(), {
      outputs: 1,
      optLevel: "2",
      codegenThreads: 4,
      name: "parallel-again",
    });
    const [fromEnv] = await emit(dir, program(), {
      outputs: 1,
      optLevel: "2",
      env: { ...process.env, SCRIPTC_CODEGEN_THREADS: "4" },
      name: "parallel-env",
    });
    expect(await exitCode(dir, [single!], "single")).toBe(expectedExit());
    expect(await exitCode(dir, [parallel!], "parallel")).toBe(expectedExit());
    expect(await exitCode(dir, [fromEnv!], "from-env")).toBe(expectedExit());
    expect(await readFile(parallelAgain!)).toEqual(await readFile(parallel!));
    expect(await readFile(fromEnv!)).toEqual(await readFile(parallel!));

    // Only `main` was external in the input module; every promoted internal
    // helper (bump, step0..step23) must be demoted back to local in the merged
    // single object so separate compiles never collide.
    const { stdout: exported } = await execFileAsync("nm", ["-gU", parallel!]);
    const externalNames = exported
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => line.replace(/^[0-9a-fA-F]+\s+[A-Za-z]\s+_?/, ""));
    expect(externalNames).toEqual(["main"]);
  });

  test("two separate --emit=obj --keep-exports modules with identically named private helpers link without symbol collisions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-single-parallel-collision-"));
    dirs.push(dir);
    const makeModule = (exportName: string, bias: number) => {
      const fns = Array.from(
        { length: 24 },
        (_, i) =>
          `function helper${i}(x: number): number {\n` +
          `  let acc = x + ${i + bias};\n` +
          `  for (let j = 0; j < 4; j++) acc = (acc * 3 + j + ${bias}) | 0;\n` +
          `  return acc;\n` +
          `}`,
      ).join("\n");
      const calls = Array.from(
        { length: 24 },
        (_, i) => `sum = (sum + helper${i}(x + ${i})) | 0;`,
      ).join("\n  ");
      return (
        `${fns}\n` +
        `function sharedHelper(x: number): number {\n` +
        `  let sum = ${bias};\n` +
        `  ${calls}\n` +
        `  return sum;\n` +
        `}\n` +
        `export function ${exportName}(x: number): number {\n` +
        `  return sharedHelper(x) + sharedHelper(x + 1);\n` +
        `}\n`
      );
    };
    const fileA = join(dir, "mod_a.ts");
    const fileB = join(dir, "mod_b.ts");
    const objA = join(dir, "mod_a.o");
    const objB = join(dir, "mod_b.o");
    await writeFile(fileA, makeModule("computeA", 1));
    await writeFile(fileB, makeModule("computeB", 7));

    const prevThreads = process.env["SCRIPTC_CODEGEN_THREADS"];
    const prevNoCache = process.env["SCRIPTC_NO_CACHE"];
    process.env["SCRIPTC_CODEGEN_THREADS"] = "4";
    process.env["SCRIPTC_NO_CACHE"] = "1";
    try {
      const resA = await compile(fileA, {
        outDir: dir,
        outPath: objA,
        outputKind: "obj",
        optimization: "release",
        keepExports: true,
      });
      if (!resA.ok) throw new Error(resA.diagnostics.map((d) => d.message).join("\n"));
      const resB = await compile(fileB, {
        outDir: dir,
        outPath: objB,
        outputKind: "obj",
        optimization: "release",
        keepExports: true,
      });
      if (!resB.ok) throw new Error(resB.diagnostics.map((d) => d.message).join("\n"));
    } finally {
      if (prevThreads === undefined) delete process.env["SCRIPTC_CODEGEN_THREADS"];
      else process.env["SCRIPTC_CODEGEN_THREADS"] = prevThreads;
      if (prevNoCache === undefined) delete process.env["SCRIPTC_NO_CACHE"];
      else process.env["SCRIPTC_NO_CACHE"] = prevNoCache;
    }

    // Both objects must expose only their own export (plus no duplicate
    // promoted private helpers) and link together both directly and via an archive.
    const driverC = join(dir, "driver.c");
    await writeFile(
      driverC,
      [
        "#include <stdio.h>",
        "extern double computeA(double);",
        "extern double computeB(double);",
        "int main(void) {",
        "  double a = computeA(5.0);",
        "  double b = computeB(5.0);",
        '  printf("%.0f %.0f\\n", a, b);',
        "  return (a != b) ? 0 : 1;",
        "}",
        "",
      ].join("\n"),
    );
    const directExe = join(dir, "direct");
    await execFileAsync(process.env["CC"] ?? "cc", [driverC, objA, objB, "-o", directExe]);
    const directOut = (await execFileAsync(directExe, [], { encoding: "utf8" })).stdout.trim();

    const archive = join(dir, "libboth.a");
    await execFileAsync("ar", ["rcs", archive, objA, objB]);
    const archiveExe = join(dir, "archived");
    await execFileAsync(process.env["CC"] ?? "cc", [driverC, archive, "-o", archiveExe]);
    const archiveOut = (await execFileAsync(archiveExe, [], { encoding: "utf8" })).stdout.trim();
    expect(archiveOut).toBe(directOut);
  });

  test("single-object parallel codegen preserves debug info, thread-locals, and constructors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-single-parallel-features-"));
    dirs.push(dir);
    const [debugObj] = await emit(dir, debugProgram(), {
      outputs: 1,
      optLevel: "2",
      codegenThreads: 4,
      name: "debug",
    });
    expect(await exitCode(dir, [debugObj!], "debug-exe")).toBe(expectedExit());
    if (process.platform === "darwin") {
      await execFileAsync("dsymutil", [join(dir, "debug-exe")]);
    }

    const withCtorAndTls = [
      "@tls_counter = internal thread_local(localexec) global i64 0",
      "@ctor_ran = internal global i64 0",
      "@llvm.global_ctors = appending global [1 x { i32, ptr, ptr }] [{ i32, ptr, ptr } { i32 65535, ptr @run_ctor, ptr null }]",
      "define internal void @run_ctor() noinline {",
      "  store volatile i64 17, ptr @ctor_ran",
      "  ret void",
      "}",
    ].join("\n");
    const ctorSource = program(0, withCtorAndTls).replace(
      "  %total = load i64, ptr @total",
      [
        "  store volatile i64 3, ptr @tls_counter",
        "  %tval = load volatile i64, ptr @tls_counter",
        "  %cval = load volatile i64, ptr @ctor_ran",
        "  %extra = add i64 %tval, %cval",
        "  call void @bump(i64 %extra)",
        "  %total = load i64, ptr @total",
      ].join("\n"),
    );
    const [ctorObj] = await emit(dir, ctorSource, {
      outputs: 1,
      optLevel: "2",
      codegenThreads: 4,
      name: "ctor-tls",
    });
    expect(await exitCode(dir, [ctorObj!], "ctor-tls-exe")).toBe((expectedExit() + 20) % 251);
  });

  test("single-object parallel codegen cleanly falls back on wasm32 targets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-single-parallel-wasm-"));
    dirs.push(dir);
    for (const threads of [0, 4]) {
      const [wasmObj] = await emit(dir, program(), {
        outputs: 1,
        optLevel: "2",
        codegenThreads: threads,
        triple: "wasm32-unknown-wasi",
        name: `wasm-${threads}`,
      });
      const bytes = await readFile(wasmObj!);
      // Wasm object magic: \0asm
      expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    }
  });

  test("single-object parallel codegen preserves pre-existing hidden external symbols", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-single-parallel-hidden-"));
    dirs.push(dir);
    const source = [
      program(),
      "define hidden i32 @keep_hidden_ext() noinline {",
      "  ret i32 99",
      "}",
      "",
    ].join("\n");
    const [obj] = await emit(dir, source, {
      outputs: 1,
      optLevel: "2",
      codegenThreads: 4,
      name: "hidden",
    });
    const { stdout } = await execFileAsync("nm", ["-gU", obj!]);
    expect(stdout).toMatch(/ T _?keep_hidden_ext$/m);
  });

  test("single-object parallel codegen localizes promoted symbols on ELF targets when ld.lld is available", async () => {
    const hasLld = await execFileAsync("ld.lld", ["--version"]).then(
      () => true,
      () => false,
    );
    if (!hasLld) return;
    const dir = await mkdtemp(join(tmpdir(), "scriptc-single-parallel-elf-"));
    dirs.push(dir);
    const moduleWithExport = (exportName: string, delta: number) =>
      program(delta).replace("define i32 @main()", `define i32 @${exportName}()`);
    const [elfA] = await emit(dir, moduleWithExport("entry_a", 0), {
      outputs: 1,
      optLevel: "2",
      codegenThreads: 4,
      triple: "x86_64-unknown-linux-gnu",
      name: "elf-a",
    });
    const [elfB] = await emit(dir, moduleWithExport("entry_b", 5), {
      outputs: 1,
      optLevel: "2",
      codegenThreads: 4,
      triple: "x86_64-unknown-linux-gnu",
      name: "elf-b",
    });
    // Only the original external entry symbol remains global in each ELF object.
    const exportedOf = async (obj: string) => {
      const { stdout } = await execFileAsync("llvm-nm", ["-g", "--defined-only", obj]);
      return stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => line.trim().split(/\s+/).at(-1));
    };
    expect(await exportedOf(elfA!)).toEqual(["entry_a"]);
    expect(await exportedOf(elfB!)).toEqual(["entry_b"]);
    // Combining both separate ELF objects must succeed with zero duplicate symbols.
    const combined = join(dir, "combined.o");
    await execFileAsync("ld.lld", ["-r", "-o", combined, elfA!, elfB!]);
    expect((await exportedOf(combined)).sort()).toEqual(["entry_a", "entry_b"]);
  });

  test("--disable-llvm-passes skips middle-end IR passes while running parallel --codegen-threads at -O3", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-disable-llvm-passes-"));
    dirs.push(dir);
    const { stdout: versionText } = await execFileAsync(helper!, ["version", "--format=json"], {
      encoding: "utf8",
    });
    const version = JSON.parse(versionText) as { features?: string[] };
    expect(version.features).toContain("disable-llvm-passes");

    const deadInternal = [
      "define internal i32 @dead_kept_without_middle_end() noinline {",
      "  ret i32 123",
      "}",
    ].join("\n");
    const source = program(0, deadInternal);

    const [optimized] = await emit(dir, source, {
      outputs: 1,
      optLevel: "3",
      codegenThreads: 4,
      name: "opt3",
    });
    const [noMiddleEnd] = await emit(dir, source, {
      outputs: 1,
      optLevel: "3",
      codegenThreads: 4,
      disableLlvmPasses: true,
      name: "no-passes",
    });
    const [noMiddleEndAgain] = await emit(dir, source, {
      outputs: 1,
      optLevel: "3",
      codegenThreads: 4,
      disableLlvmPasses: true,
      name: "no-passes-again",
    });

    // Middle-end GlobalDCE removes the unreferenced internal function under -O3,
    // while --disable-llvm-passes skips the middle-end pipeline so it survives
    // into machine code generation.
    const { stdout: optSyms } = await execFileAsync("nm", [optimized!]);
    const { stdout: rawSyms } = await execFileAsync("nm", [noMiddleEnd!]);
    expect(optSyms).not.toMatch(/dead_kept_without_middle_end/);
    expect(rawSyms).toMatch(/dead_kept_without_middle_end/);

    // Promoted internals are still demoted back to local, and execution matches.
    const { stdout: exported } = await execFileAsync("nm", ["-gU", noMiddleEnd!]);
    const externalNames = exported
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => line.replace(/^[0-9a-fA-F]+\s+[A-Za-z]\s+_?/, ""));
    expect(externalNames).toEqual(["main"]);
    expect(await exitCode(dir, [noMiddleEnd!], "no-passes-exe")).toBe(expectedExit());
    expect(await readFile(noMiddleEndAgain!)).toEqual(await readFile(noMiddleEnd!));

    // Combining --disable-llvm-passes with ThinLTO multi-output partitions is rejected.
    const badInput = join(dir, "bad.ll");
    await writeFile(badInput, source);
    let failed = false;
    try {
      await execFileAsync(helper!, [
        "emit",
        "--input",
        badInput,
        "--output",
        join(dir, "bad.0.o"),
        "--output",
        join(dir, "bad.1.o"),
        "--filetype",
        "obj",
        "--target",
        target!.llvmTriple,
        "--opt-level",
        "3",
        "--disable-llvm-passes",
      ]);
    } catch (error) {
      failed = true;
      const stderr = String((error as { stderr?: string }).stderr ?? "");
      expect(stderr).toContain("invalid_disable_llvm_passes");
    }
    expect(failed).toBe(true);
  });

  test("Mach-O single-object codegen preserves DWARF debug units and DW_TAG_LLVM_annotation with --codegen-threads 4", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-macho-dwarf-guard-"));
    dirs.push(dir);
    // Attach DW_TAG_LLVM_annotation metadata to step0's DISubprogram.
    const annotatedDebug = debugProgram()
      .replace(
        '!10 = distinct !DISubprogram(name: "step0", scope: !1, file: !1, line: 1, type: !4, spFlags: DISPFlagDefinition, unit: !0)',
        '!10 = distinct !DISubprogram(name: "step0", scope: !1, file: !1, line: 1, type: !4, spFlags: DISPFlagDefinition, unit: !0, annotations: !90)',
      )
      .concat('!90 = !{!91}\n!91 = !{!"probe_annotation", !"preserved_on_macho"}\n');

    const [machoObj] = await emit(dir, annotatedDebug, {
      outputs: 1,
      optLevel: "2",
      codegenThreads: 4,
      triple: "arm64-apple-macosx14.0.0",
      name: "macho-dwarf",
    });

    const dwarfdump = await execFileAsync("llvm-dwarfdump", [machoObj!], {
      encoding: "utf8",
    }).catch(() => execFileAsync("dwarfdump", [machoObj!], { encoding: "utf8" }));
    expect(dwarfdump.stdout).toContain("DW_TAG_compile_unit");
    expect(dwarfdump.stdout).toContain("DW_TAG_LLVM_annotation");
    expect(dwarfdump.stdout).toContain("probe_annotation");
    expect(dwarfdump.stdout).toContain("preserved_on_macho");
  });

  test("Linux ELF multi-partition single-object codegen preserves valid .rela.eh_frame and STT_SECTION indices", async () => {
    const hasElfLinker =
      (await execFileAsync("ld.bfd", ["--version"]).then(
        () => true,
        () => false,
      )) ||
      (await execFileAsync("ld.lld", ["--version"]).then(
        () => true,
        () => false,
      ));
    if (!hasElfLinker) return;

    const dir = await mkdtemp(join(tmpdir(), "scriptc-elf-eh-frame-"));
    dirs.push(dir);

    // 200 uwtable functions + 60 internal globals + .data.rel.ro function table +
    // internal personality routine with invoke/landingpad so splitForCodegen
    // promotes cross-partition locals and emits .eh_frame, .rela.eh_frame,
    // .gcc_except_table, and .rela.data.rel.ro.
    const lines = [
      'target datalayout = "e-m:e-p270:32:32-p271:32:32-p272:64:64-i64:64-i128:128-f80:128-n8:16:32:64-S128"',
      'target triple = "x86_64-unknown-linux-gnu"',
      "define internal i32 @eh_internal_personality(i32 %v, i32 %a, i64 %ec, ptr %eo, ptr %ctx) noinline uwtable {",
      "entry:",
      "  ret i32 0",
      "}",
    ];
    for (let i = 0; i < 60; i++) {
      lines.push(`@g_${i} = internal global i64 ${i}, align 8`);
    }
    for (let i = 0; i < 200; i++) {
      const linkage = i % 2 === 0 ? "internal " : "";
      const prev = (i - 1 + 200) % 200;
      const g = i % 60;
      const personality = i % 25 === 0 ? " personality ptr @eh_internal_personality" : "";
      lines.push(`define ${linkage}i64 @f_${i}(i64 %x) noinline uwtable${personality} {`);
      lines.push("entry:");
      lines.push(`  %v = load i64, ptr @g_${g}, align 8`);
      if (i > 0 && i % 25 === 0) {
        lines.push(`  %c = invoke i64 @f_${prev}(i64 %x) to label %ok unwind label %lpad`);
        lines.push("ok:");
        lines.push("  %r = add i64 %c, %v");
        lines.push("  ret i64 %r");
        lines.push("lpad:");
        lines.push("  %lp = landingpad { ptr, i32 } catch ptr null");
        lines.push("  ret i64 0");
      } else if (i > 0) {
        lines.push(`  %c = call i64 @f_${prev}(i64 %x)`);
        lines.push("  %r = add i64 %c, %v");
        lines.push("  ret i64 %r");
      } else {
        lines.push("  %r = add i64 %x, %v");
        lines.push("  ret i64 %r");
      }
      lines.push("}");
    }
    const ptrs = Array.from({ length: 100 }, (_, i) => `ptr @f_${i * 2}`).join(", ");
    lines.push(`@fn_table = internal constant [100 x ptr] [${ptrs}], align 8`);
    lines.push(
      "define i32 @main() uwtable {",
      "entry:",
      "  %p = load ptr, ptr @fn_table, align 8",
      "  %r1 = call i64 %p(i64 1)",
      "  %r2 = call i64 @f_199(i64 %r1)",
      "  %z = sub i64 %r2, %r2",
      "  %ret = trunc i64 %z to i32",
      "  ret i32 %ret",
      "}",
      "",
    );

    const [elfObj] = await emit(dir, lines.join("\n"), {
      outputs: 1,
      optLevel: "3",
      codegenThreads: 4,
      disableLlvmPasses: true,
      triple: "x86_64-unknown-linux-gnu",
      name: "eh-multi",
    });

    const bytes = await readFile(elfObj!);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getUint32(0, false)).toBe(0x7f454c46); // \x7fELF
    expect(bytes[4]).toBe(2); // ELFCLASS64
    expect(bytes[5]).toBe(1); // ELFDATA2LSB
    expect(view.getUint16(16, true)).toBe(1); // ET_REL

    const shoff = Number(view.getBigUint64(40, true));
    const shentsize = view.getUint16(58, true);
    let shnum = view.getUint16(60, true);
    let shstrndx = view.getUint16(62, true);
    expect(shentsize).toBe(64);
    if (shnum === 0) shnum = Number(view.getBigUint64(shoff + 32, true));
    if (shstrndx === 0xffff) shstrndx = view.getUint32(shoff + 40, true);

    const readCString = (off: number, limit: number): string => {
      let end = off;
      while (end < limit && bytes[end] !== 0) end++;
      return bytes.subarray(off, end).toString("utf8");
    };

    const shstrOff = Number(view.getBigUint64(shoff + shstrndx * 64 + 24, true));
    const shstrSize = Number(view.getBigUint64(shoff + shstrndx * 64 + 32, true));

    interface ElfShdr {
      index: number;
      name: string;
      type: number;
      offset: number;
      size: number;
      link: number;
      info: number;
    }
    const sections: ElfShdr[] = [];
    for (let i = 0; i < shnum; i++) {
      const at = shoff + i * 64;
      const nameOff = view.getUint32(at, true);
      sections.push({
        index: i,
        name: readCString(shstrOff + nameOff, shstrOff + shstrSize),
        type: view.getUint32(at + 4, true),
        offset: Number(view.getBigUint64(at + 24, true)),
        size: Number(view.getBigUint64(at + 32, true)),
        link: view.getUint32(at + 40, true),
        info: view.getUint32(at + 44, true),
      });
    }

    const symtab = sections.find((s) => s.type === 2); // SHT_SYMTAB
    const ehFrame = sections.find((s) => s.name === ".eh_frame");
    const relaEhFrame = sections.find((s) => s.name === ".rela.eh_frame");
    expect(symtab).toBeDefined();
    expect(ehFrame).toBeDefined();
    expect(relaEhFrame).toBeDefined();
    expect(relaEhFrame!.size / 24).toBeGreaterThanOrEqual(200);

    const strtab = sections[symtab!.link]!;
    const shndxSec = sections.find((s) => s.type === 18 && s.link === symtab!.index);
    const symCount = symtab!.size / 24;
    const firstNonLocal = symtab!.info;
    expect(firstNonLocal).toBeGreaterThan(1);
    expect(firstNonLocal).toBeLessThan(symCount);

    const symbolsByName = new Map<string, { bind: number; vis: number; shndx: number }>();
    let sectionSymCount = 0;
    for (let i = 0; i < symCount; i++) {
      const at = symtab!.offset + i * 24;
      const nameOff = view.getUint32(at, true);
      const info = bytes[at + 4]!;
      const other = bytes[at + 5]!;
      const bind = info >> 4;
      const type = info & 0x0f;
      let shndx = view.getUint16(at + 6, true);
      if (shndx === 0xffff) {
        expect(shndxSec).toBeDefined();
        shndx = view.getUint32(shndxSec!.offset + i * 4, true);
      }
      // Every STB_LOCAL symbol must strictly precede symtab sh_info.
      if (i < firstNonLocal) {
        expect(bind).toBe(0);
      } else {
        expect(bind).not.toBe(0);
      }
      // Every STT_SECTION symbol must have a valid non-SHN_UNDEF section index.
      if (type === 3) {
        sectionSymCount++;
        expect(shndx).toBeGreaterThan(0);
        expect(shndx).toBeLessThan(shnum);
      }
      if (nameOff > 0) {
        const name = readCString(strtab.offset + nameOff, strtab.offset + strtab.size);
        symbolsByName.set(name, { bind, vis: other & 0x03, shndx });
      }
    }
    expect(sectionSymCount).toBeGreaterThan(0);

    // Every relocation in .rela.eh_frame and all other SHT_RELA/SHT_REL sections
    // must reference an in-range symbol.
    for (const sec of sections) {
      if ((sec.type !== 4 && sec.type !== 9) || sec.link !== symtab!.index) continue;
      const entSize = sec.type === 4 ? 24 : 16;
      expect(sec.size % entSize).toBe(0);
      for (let pos = 0; pos < sec.size; pos += entSize) {
        const rInfo = view.getBigUint64(sec.offset + pos + 8, true);
        const symIdx = Number(rInfo >> 32n);
        expect(symIdx).toBeLessThan(symCount);
      }
    }

    // Promoted internal definitions must be demoted back to STB_LOCAL + STV_DEFAULT.
    for (const localName of [
      "f_0",
      "f_50",
      "f_100",
      "f_150",
      "g_0",
      "g_30",
      "eh_internal_personality",
    ]) {
      const sym = symbolsByName.get(localName);
      expect(sym, localName).toBeDefined();
      expect(sym!.bind, localName).toBe(0);
      expect(sym!.vis, localName).toBe(0);
    }
    for (const globalName of ["main", "f_1", "f_199"]) {
      const sym = symbolsByName.get(globalName);
      expect(sym, globalName).toBeDefined();
      expect(sym!.bind, globalName).toBe(1);
    }

    // On Linux x64, link the merged ELF object into an actual executable with
    // both ld.lld and ld.bfd (when installed) and run it.
    if (process.platform === "linux" && process.arch === "x64") {
      const cc = process.env["CC"] ?? "clang";
      for (const linker of ["lld", "bfd"] as const) {
        const hasLinker = await execFileAsync(`ld.${linker}`, ["--version"]).then(
          () => true,
          () => false,
        );
        if (!hasLinker) continue;
        const exe = join(dir, `eh-multi-${linker}`);
        await execFileAsync(cc, [`-fuse-ld=${linker}`, elfObj!, "-o", exe]);
        await execFileAsync(exe, []);
      }
    }
  });

  test("Linux ELF single-object merge rejects corrupt STT_SECTION SHN_UNDEF linker output and falls back cleanly", async () => {
    if (process.platform !== "linux" || (process.arch !== "x64" && process.arch !== "arm64"))
      return;
    const realBfd = await execFileAsync("sh", ["-c", "command -v ld.bfd"], {
      encoding: "utf8",
    }).then(
      ({ stdout }) => stdout.trim(),
      () => "",
    );
    if (realBfd === "") return;

    const dir = await mkdtemp(join(tmpdir(), "scriptc-elf-corrupt-ld-"));
    dirs.push(dir);
    const binOnlyCorrupt = join(dir, "bin-corrupt");
    const binWithFallback = join(dir, "bin-fallback");
    await mkdir(binOnlyCorrupt, { recursive: true });
    await mkdir(binWithFallback, { recursive: true });

    // A wrapper simulating the LLD 21.x `-r` bug: runs real ld.bfd -r and then
    // zeroes st_shndx on the first STT_SECTION symbol in .symtab.
    const corruptScript = [
      "#!/bin/sh",
      "set -eu",
      `"${realBfd}" "$@"`,
      'out=""',
      'prev=""',
      'for arg in "$@"; do',
      '  if [ "$prev" = "-o" ]; then out="$arg"; break; fi',
      '  prev="$arg"',
      "done",
      `"${process.execPath}" -e '`,
      'const fs = require("node:fs");',
      "const buf = fs.readFileSync(process.argv[1]);",
      "const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);",
      "const shoff = Number(v.getBigUint64(40, true));",
      "const shnum = v.getUint16(60, true) || Number(v.getBigUint64(shoff + 32, true));",
      "for (let i = 0; i < shnum; i++) {",
      "  const at = shoff + i * 64;",
      "  if (v.getUint32(at + 4, true) !== 2) continue;",
      "  const symOff = Number(v.getBigUint64(at + 24, true));",
      "  const symBytes = Number(v.getBigUint64(at + 32, true));",
      "  for (let s = 1; s < symBytes / 24; s++) {",
      "    if ((buf[symOff + s * 24 + 4] & 0x0f) === 3) {",
      "      v.setUint16(symOff + s * 24 + 6, 0, true);",
      "      break;",
      "    }",
      "  }",
      "}",
      "fs.writeFileSync(process.argv[1], buf);",
      '\' "$out"',
      "",
    ].join("\n");

    const corruptBfd1 = join(binOnlyCorrupt, "ld.bfd");
    const corruptBfd2 = join(binWithFallback, "ld.bfd");
    await writeFile(corruptBfd1, corruptScript);
    await writeFile(corruptBfd2, corruptScript);
    await chmod(corruptBfd1, 0o755);
    await chmod(corruptBfd2, 0o755);
    await symlink(realBfd, join(binWithFallback, "ld"));

    // 1. With only the corrupt linker on PATH, emit must fail loudly instead of
    // silently writing an ELF object with SHN_UNDEF STT_SECTION symbols.
    let failedMessage = "";
    try {
      await emit(dir, program(), {
        outputs: 1,
        optLevel: "2",
        codegenThreads: 4,
        env: { ...process.env, PATH: binOnlyCorrupt },
        name: "corrupt-only",
      });
    } catch (error) {
      failedMessage = String((error as { stderr?: string }).stderr ?? error);
    }
    expect(failedMessage).toContain("object_merge_failed");
    expect(failedMessage).toContain("invalid STT_SECTION symbol");

    // 2. With a healthy fallback `ld` also on PATH, emit rejects the corrupt
    // `ld.bfd` output, retries with `ld`, and produces a runnable executable.
    const [recoveredObj] = await emit(dir, program(), {
      outputs: 1,
      optLevel: "2",
      codegenThreads: 4,
      env: { ...process.env, PATH: binWithFallback },
      name: "corrupt-fallback",
    });
    expect(await exitCode(dir, [recoveredObj!], "corrupt-fallback-exe")).toBe(expectedExit());
  });

  test("Linux ELF single-object merge handles promoted internal thread_local with dead and CodeGen-eliminated cross-part refs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-elf-tls-merge-"));
    dirs.push(dir);
    const ir = [
      'target triple = "x86_64-unknown-linux-gnu"',
      "",
      "@tls_dead_intrinsic = internal thread_local unnamed_addr global ptr null, align 8",
      "@tls_dead_branch = internal thread_local unnamed_addr global ptr null, align 8",
      "",
      "define i64 @use_tls_part0(i64 %x) {",
      "entry:",
      "  %p1 = call align 8 ptr @llvm.threadlocal.address.p0(ptr align 8 @tls_dead_intrinsic)",
      "  %v1 = load ptr, ptr %p1, align 8",
      "  %p2 = call align 8 ptr @llvm.threadlocal.address.p0(ptr align 8 @tls_dead_branch)",
      "  %v2 = load ptr, ptr %p2, align 8",
      "  %i1 = ptrtoint ptr %v1 to i64",
      "  %i2 = ptrtoint ptr %v2 to i64",
      "  %s1 = add i64 %x, %i1",
      "  %s2 = add i64 %s1, %i2",
      "  %s3 = add i64 %s2, 1",
      "  %s4 = add i64 %s3, 2",
      "  ret i64 %s4",
      "}",
      "",
      "define i64 @dead_refs_part1(i64 %x) {",
      "entry:",
      "  ; Dead @llvm.threadlocal.address intrinsic (reproduces O3-folded static SCR_TL).",
      "  %dead_addr = call align 8 ptr @llvm.threadlocal.address.p0(ptr align 8 @tls_dead_intrinsic)",
      "  br i1 false, label %never, label %exit",
      "never:",
      "  ; Live IR use inside an unreachable-at-CodeGen branch (dropped by SelectionDAG/MachineDCE).",
      "  %p2 = call align 8 ptr @llvm.threadlocal.address.p0(ptr align 8 @tls_dead_branch)",
      "  %v2 = load ptr, ptr %p2, align 8",
      "  %i2 = ptrtoint ptr %v2 to i64",
      "  br label %exit",
      "exit:",
      "  %res = phi i64 [ %x, %entry ], [ %i2, %never ]",
      "  %a = add i64 %res, 1",
      "  %b = add i64 %a, 2",
      "  %c = add i64 %b, 3",
      "  %d = add i64 %c, 4",
      "  ret i64 %d",
      "}",
      "",
      "define i32 @main() {",
      "entry:",
      "  %r0 = call i64 @use_tls_part0(i64 1)",
      "  %r1 = call i64 @dead_refs_part1(i64 2)",
      "  %sum = add i64 %r0, %r1",
      "  %ret = trunc i64 %sum to i32",
      "  ret i32 %ret",
      "}",
      "",
      "declare nonnull ptr @llvm.threadlocal.address.p0(ptr nonnull)",
      "",
    ].join("\n");

    const input = join(dir, "tls-merge.ll");
    const elfObj = join(dir, "tls-merge.o");
    await writeFile(input, ir);
    await execFileAsync(helper, [
      "emit",
      "--input",
      input,
      "--output",
      elfObj,
      "--filetype",
      "obj",
      "--opt-level",
      "3",
      "--disable-llvm-passes",
      "--codegen-threads",
      "2",
      "--target",
      "x86_64-unknown-linux-gnu",
    ]);

    const bytes = await readFile(elfObj);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const shoff = Number(view.getBigUint64(40, true));
    const shnum = view.getUint16(60, true) || Number(view.getBigUint64(shoff + 32, true));
    let symOff = 0;
    let symBytes = 0;
    let strOff = 0;
    let strBytes = 0;
    for (let i = 0; i < shnum; i++) {
      const at = shoff + i * 64;
      if (view.getUint32(at + 4, true) === 2) {
        symOff = Number(view.getBigUint64(at + 24, true));
        symBytes = Number(view.getBigUint64(at + 32, true));
        const strIdx = view.getUint32(at + 40, true);
        strOff = Number(view.getBigUint64(shoff + strIdx * 64 + 24, true));
        strBytes = Number(view.getBigUint64(shoff + strIdx * 64 + 32, true));
        break;
      }
    }
    const readStr = (off: number): string => {
      let end = strOff + off;
      while (end < strOff + strBytes && bytes[end] !== 0) end++;
      return Buffer.from(bytes.subarray(strOff + off, end)).toString("utf8");
    };
    const symbols = new Map<string, { bind: number; type: number; shndx: number }>();
    for (let s = 1; s < symBytes / 24; s++) {
      const base = symOff + s * 24;
      const name = readStr(view.getUint32(base, true));
      const info = bytes[base + 4]!;
      const shndx = view.getUint16(base + 6, true);
      if (name) symbols.set(name, { bind: info >> 4, type: info & 0x0f, shndx });
    }
    for (const tlsName of ["tls_dead_intrinsic", "tls_dead_branch"]) {
      const sym = symbols.get(tlsName);
      expect(sym, tlsName).toBeDefined();
      expect(sym!.bind, tlsName).toBe(0); // STB_LOCAL
      expect(sym!.type, tlsName).toBe(6); // STT_TLS
      expect(sym!.shndx, tlsName).not.toBe(0);
    }

    if (process.platform === "linux" && process.arch === "x64") {
      const cc = process.env["CC"] ?? "clang";
      const exe = join(dir, "tls-merge-exe");
      await execFileAsync(cc, [elfObj, "-o", exe]);
      const status = await execFileAsync(exe, []).then(
        () => 0,
        (err: { code?: number }) => err.code ?? -1,
      );
      // use_tls_part0(1) = 4, dead_refs_part1(2) = 12 -> 16
      expect(status).toBe(16);
    }
  });
});
