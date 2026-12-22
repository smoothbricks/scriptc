import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { compile } from "../../index.js";

async function compileLlvm(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-strsearch-ll-"));
  try {
    const entry = join(dir, "main.ts");
    const out = join(dir, "main.ll");
    await writeFile(entry, source, "utf8");
    const res = await compile(entry, { outDir: dir, outPath: out, outputKind: "llvm" });
    if (!res.ok) {
      throw new Error(res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    }
    return await readFile(out, "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function compileAndRun(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "scriptc-strsearch-exe-"));
  try {
    const entry = join(dir, "main.ts");
    const out = join(dir, "main");
    await writeFile(entry, source, "utf8");
    const res = await compile(entry, { outDir: dir, outPath: out });
    if (!res.ok) {
      throw new Error(res.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n"));
    }
    return execFileSync(out, { encoding: "utf8" }).trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("inlines startsWith/endsWith literals, includes(char), and indexOf(char) with exact JS semantics across ASCII and UTF-16", async () => {
  const source = `
function checkPath(s: string): number {
  let score = 0;
  if (s.startsWith("packages/")) score += 1;
  if (s.endsWith(".ts")) score += 2;
  if (s.includes("/")) score += 4;
  const q = s.indexOf("?");
  if (q >= 0) score += 8 + q;
  const slash2 = s.indexOf("/", 10);
  if (slash2 >= 0) score += 100 + slash2;
  if (s.startsWith("src/", 14)) score += 1000;
  if (s.includes("?", 5)) score += 10000;
  return score;
}

function checkDyn(s: string, pfx: string, sfx: string): number {
  let out = 0;
  if (s.startsWith(pfx)) out += 1;
  if (s.endsWith(sfx)) out += 2;
  return out;
}

function main(): void {
  const a = checkPath("packages/core/src/a.ts?v=1");
  const b = checkPath("packages/core/src/a.js");
  const c = checkPath("README.md");
  // Non-ASCII + astral surrogate pair (UTF-16 length 2, UTF-8 length 4): indexOf must return UTF-16 index!
  const utf = "a🚀b?c/d.ts";
  const uIdxQ = utf.indexOf("?"); // a(0), 🚀(1,2), b(3), ?(4) -> 4
  const uIdxS = utf.indexOf("/", 3); // 6
  const uInc = utf.includes("?") ? 1 : 0;
  const uSw = utf.startsWith("a🚀") ? 1 : 0;
  const uEw = utf.endsWith(".ts") ? 1 : 0;
  const uAt = utf.startsWith("?c", 4) ? 1 : 0;
  // Lone high surrogate must still match first half of astral pair via runtime fallback!
  const lone = "\\uD83D";
  const surrMatch = "🚀x".startsWith(lone) ? 1 : 0;
  const d1 = checkDyn("packages/foo.ts", "packages/", ".ts");
  const d2 = checkDyn("ab", "abcdef", "xyz");
  const d3 = checkDyn("ab", "", "");
  console.log([a, b, c, uIdxQ, uIdxS, uInc, uSw, uEw, uAt, surrMatch, d1, d2, d3].join(","));
}
main();
`;
  const llvm = await compileLlvm(source);
  const fnPath = llvm.match(/define internal [^\n]*@sc_bf_checkPath(?:\.i32)?\([\s\S]*?\n\}/)?.[0] ?? "";
  expect(fnPath).not.toContain("@scr_str_starts_with(");
  expect(fnPath).not.toContain("@scr_str_ends_with(");
  expect(fnPath).not.toContain("@scr_str_includes(");
  expect(fnPath).toContain("@sc_str_includes_byte(");
  expect(fnPath).toContain("@sc_str_index_of_byte(");

  const fnDyn = llvm.match(/define internal [^\n]*@sc_bf_checkDyn(?:\.i32)?\([\s\S]*?\n\}/)?.[0] ?? "";
  expect(fnDyn).toContain("@sc_str_starts_with_fast(");
  expect(fnDyn).toContain("@sc_str_ends_with_fast(");

  const out = await compileAndRun(source);
  // a: sw(1) + ew(0, ends with ?v=1) + inc(4) + q=22(8+22=30) + slash2=13(100+13=113) + at14(1000) + incFrom5(10000) = 11148
  // b: sw(1) + ew(0) + inc(4) + q(-1) + slash2=13(113) + at14(1000) + incFrom5(0) = 1118
  // c: 0
  expect(out).toBe("11148,1118,0,4,6,1,1,1,1,1,3,0,3");
}, 30_000);
