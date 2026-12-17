import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const exec = promisify(execFile);

function hasZig(): boolean {
  try {
    execFileSync("zig", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const sources = [
  join(import.meta.dirname, "scr_text_pages.test.c"),
  join(import.meta.dirname, "scr_text_pages.c"),
];

/* The code-page move links alone (it needs only libc). Whether it moves the
 * code depends on the system's transparent huge page mode. glibc and musl
 * report the main program to dl_iterate_phdr under different names, so the
 * check runs against both: a glibc build with clang, and a static musl
 * build with zig (the compiler musl runtime packs use) where it is
 * installed. */
const lanes = [
  {
    name: "glibc",
    compiler: "clang",
    args: ["-fsanitize=undefined"],
    run: true,
  },
  {
    name: "musl",
    compiler: "zig",
    args: ["cc", "-target", `${process.arch === "arm64" ? "aarch64" : "x86_64"}-linux-musl`],
    run: process.platform === "linux" && hasZig(),
  },
];

for (const lane of lanes) {
  test.skipIf(process.platform !== "linux" || !lane.run)(
    `an opted-in program's code moves onto huge pages when the system allows them (${lane.name})`,
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "scriptc-text-pages-"));
      try {
        const bin = join(dir, "text-pages");
        await exec(lane.compiler, [
          ...lane.args,
          "-std=c11",
          "-O1",
          "-Wall",
          "-Wextra",
          "-D_GNU_SOURCE",
          ...sources,
          "-o",
          bin,
        ]);
        const enabled = await readFile("/sys/kernel/mm/transparent_hugepage/enabled", "utf8").catch(
          () => "",
        );
        const defrag = await readFile("/sys/kernel/mm/transparent_hugepage/defrag", "utf8").catch(
          () => "",
        );
        const kernelThp = enabled.includes("[always]") || enabled.includes("[madvise]");
        const defragSafe = defrag.includes("[defer]") || defrag.includes("[never]");
        const autoAllowed = kernelThp && defragSafe;

        const baseEnv = { ...process.env, UBSAN_OPTIONS: "halt_on_error=1" };
        delete baseEnv.SCRIPTC_THP;

        const autoRes = await exec(bin, [], { env: baseEnv });
        expect(autoRes.stdout).toBe(`text page checks passed: ${autoAllowed ? "moved" : "kept"}\n`);
        expect(autoRes.stderr).toBe("");

        const offRes = await exec(bin, [], { env: { ...baseEnv, SCRIPTC_THP: "0" } });
        expect(offRes.stdout).toBe("text page checks passed: kept\n");
        expect(offRes.stderr).toBe("");

        const forceRes = await exec(bin, [], { env: { ...baseEnv, SCRIPTC_THP: "1" } });
        expect(forceRes.stdout).toBe(`text page checks passed: ${kernelThp ? "moved" : "kept"}\n`);
        expect(forceRes.stderr).toBe("");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
}
