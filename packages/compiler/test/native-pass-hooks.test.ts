/* The code generation helper's pass hooks (native/llvm-codegen/src/pass-hooks.h):
 * a pipeline a caller adds at an extension point runs with the helper's own
 * passes, and it is part of the key of every artifact the helper caches. */
import { execFile, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import { nativeCodegenTarget, nativeHelperForTarget } from "../src/backend/targets.js";

const execFileAsync = promisify(execFile);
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
/** Whether the helper takes `--passes-ep`: one built before the option
 * reports no such feature. */
const hooked = (() => {
  if (helper === null) return false;
  try {
    const version: unknown = JSON.parse(
      execFileSync(helper, ["version", "--format=json"], { encoding: "utf8" }),
    );
    return (
      version !== null &&
      typeof version === "object" &&
      "features" in version &&
      Array.isArray(version.features) &&
      version.features.includes("passes-ep")
    );
  } catch {
    return false;
  }
})();
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Steps that each call the next, with a second caller in main, so the
 * program divides into partitions that hold several functions each. */
function program(count = 24): string {
  const lines = ["@total = internal global i64 0"];
  for (let index = 0; index < count; index++)
    lines.push(
      `define internal void @step${index}(i64 %value) noinline {`,
      "  %old = load i64, ptr @total",
      `  %scaled = mul i64 %value, ${index + 2}`,
      "  %new = add i64 %old, %scaled",
      "  store i64 %new, ptr @total",
      ...(index + 1 < count ? [`  call void @step${index + 1}(i64 %value)`] : []),
      "  ret void",
      "}",
    );
  lines.push(
    "define i32 @main() {",
    ...Array.from({ length: count }, (_, index) => `  call void @step${index}(i64 1)`),
    "  %total = load i64, ptr @total",
    "  %code = trunc i64 %total to i32",
    "  ret i32 %code",
    "}",
  );
  return lines.join("\n") + "\n";
}

interface Run {
  readonly stderr: string;
  readonly failed: boolean;
}

async function emit(
  dir: string,
  options: {
    readonly name: string;
    readonly outputs?: number;
    readonly cache?: string;
    readonly hooks?: readonly string[];
  },
): Promise<Run> {
  const input = join(dir, `${options.name}.ll`);
  await writeFile(input, program());
  const outputs = Array.from({ length: options.outputs ?? 1 }, (_, index) =>
    join(dir, `${options.name}.${index}.o`),
  );
  const args = [
    "emit",
    "--input",
    input,
    ...outputs.flatMap((output) => ["--output", output]),
    "--filetype",
    "obj",
    "--target",
    target!.llvmTriple,
    "--opt-level",
    "2",
    "--source-path",
    "/src/program.ts",
    ...(options.cache === undefined ? [] : ["--cache-dir", options.cache]),
    ...(options.hooks ?? []),
  ];
  try {
    const { stderr } = await execFileAsync(helper!, args, { maxBuffer: 1 << 26 });
    return { stderr, failed: false };
  } catch (error) {
    if (error === null || typeof error !== "object" || !("stderr" in error)) throw error;
    return { stderr: String(error.stderr), failed: true };
  }
}

async function cacheEntries(cache: string): Promise<Set<string>> {
  const entries = new Set<string>();
  for (const bucket of await readdir(cache).catch(() => []))
    for (const name of await readdir(join(cache, bucket)).catch(() => [])) entries.add(name);
  return entries;
}

const added = (after: ReadonlySet<string>, before: ReadonlySet<string>): string[] =>
  [...after].filter((entry) => !before.has(entry));

describe.runIf(hooked)("LLVM pass hooks", () => {
  test("a pipeline at an extension point runs with the helper's own passes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-pass-hooks-"));
    dirs.push(dir);
    const plain = await emit(dir, { name: "plain" });
    expect(plain.failed).toBe(false);
    expect(plain.stderr).not.toContain("DominatorTree for function");
    // An analysis printer reports on stderr each time it runs.
    const printed = await emit(dir, {
      name: "printed",
      hooks: ["--passes-ep", "peephole=print<domtree>"],
    });
    expect(printed.failed).toBe(false);
    expect(printed.stderr).toContain("DominatorTree for function: step0");
    expect(printed.stderr).toContain("DominatorTree for function: main");
  });

  test("a pipeline is part of the key of the artifacts the helper caches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-pass-hooks-cache-"));
    dirs.push(dir);
    const cache = join(dir, "cache");
    const build = (name: string, hooks: readonly string[]) =>
      emit(dir, { name, outputs: 4, cache, hooks });
    const lateDce = ["--passes-ep", "optimizer-last=function(dce)"];
    const lateAdce = ["--passes-ep", "optimizer-last=function(adce)"];

    expect((await build("first", lateDce)).failed).toBe(false);
    const first = await cacheEntries(cache);
    expect(first.size).toBeGreaterThan(0);

    // The same pipeline again: every artifact is reused.
    expect((await build("again", lateDce)).failed).toBe(false);
    expect(added(await cacheEntries(cache), first)).toEqual([]);

    // Another pipeline, another extension point, and no pipeline at all:
    // none of them reuses an artifact compiled with the first.
    let seen = first;
    for (const [name, hooks] of [
      ["other-pipeline", lateAdce],
      ["other-point", ["--passes-ep", "optimizer-early=function(dce)"]],
      ["none", []],
    ] as const) {
      expect((await build(name, hooks)).failed).toBe(false);
      const after = await cacheEntries(cache);
      expect(added(after, seen).length).toBe(first.size);
      seen = after;
    }
  });

  test("a pipeline that does not parse fails the command before it compiles", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-pass-hooks-refusals-"));
    dirs.push(dir);
    const code = async (hooks: readonly string[]): Promise<unknown> => {
      const run = await emit(dir, { name: "refused", hooks });
      expect(run.failed).toBe(true);
      // The helper answers a refusal as one JSON line on stderr.
      const answer: unknown = JSON.parse(run.stderr);
      return answer !== null && typeof answer === "object" && "code" in answer ? answer.code : null;
    };
    expect(await code(["--passes-ep", "peephole=no-such-pass"])).toBe("pass_pipeline_invalid");
    // A module pass is not a pass of the function pipeline the point fills.
    expect(await code(["--passes-ep", "peephole=globaldce"])).toBe("pass_pipeline_invalid");
    expect(await code(["--passes-ep", "nowhere=dce"])).toBe("usage");
    expect(await code(["--passes-ep", "peephole=dce", "--disable-llvm-passes"])).toBe(
      "invalid_disable_llvm_passes",
    );
    expect(await code(["--load-pass-plugin", join(dir, "absent.so")])).toMatch(
      /^pass_plugin(s_unsupported|_load_failed)$/,
    );
  });
});
