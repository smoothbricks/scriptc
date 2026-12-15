import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { compileLibrary } from "../src/index.js";

test("library builds with u64/i64 exports lower try/catch/finally cleanly without SC3004", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-lib-try-int-"));
  try {
    const entry = join(dir, "entry.ts");
    writeFileSync(
      entry,
      [
        "export function safeCount(n: number): number {",
        "  let out = 0;",
        "  try {",
        "    const local = (n >>> 0) + 1;",
        "    if (local === 0) throw new Error('boom');",
        "    out = local;",
        "  } catch {",
        "    out = 7;",
        "  } finally {",
        "    out = out >>> 0;",
        "  }",
        "  return out;",
        "}",
        "export function signedDelta(a: number): number {",
        "  try {",
        "    const v = a | 0;",
        "    return v;",
        "  } catch {",
        "    return -1;",
        "  }",
        "}",
      ].join("\n"),
    );
    const profilePath = join(dir, "profile.json");
    writeFileSync(
      profilePath,
      JSON.stringify({
        profile_format: 1,
        name: "try-int-slots",
        entry: "entry.ts",
        emission: "llvm",
        abi: {
          prefix: "ti_",
          init_symbol: "ti_init",
          sink_register_symbol: "ti_sink",
          collect_symbol: "ti_collect",
        },
        exports: [
          { export: "safeCount", symbol: "ti_safe_count", params: ["u64"], returns: "u64" },
          { export: "signedDelta", symbol: "ti_signed_delta", params: ["i64"], returns: "i64" },
        ],
      }),
    );
    const result = await compileLibrary({
      profilePath,
      outDir: join(dir, "out"),
      sanitize: true,
    });
    expect(result.ok, JSON.stringify(result.ok ? null : result.diagnostics)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("library builds with u64 exports report SC4022 on entry.ts (not SC3004 on profile.json) when try/finally leaves a slot unproven", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-lib-try-int-refuse-"));
  try {
    const entry = join(dir, "entry.ts");
    writeFileSync(
      entry,
      [
        "export function unprovenAfterTry(n: number): number {",
        "  let out = 0;",
        "  try {",
        "    out = 1.5;",
        "  } catch {",
        "    out = 7;",
        "  }",
        "  return out;",
        "}",
      ].join("\n"),
    );
    const profilePath = join(dir, "profile.json");
    writeFileSync(
      profilePath,
      JSON.stringify({
        profile_format: 1,
        name: "try-int-refuse",
        entry: "entry.ts",
        emission: "llvm",
        abi: {
          prefix: "tr_",
          init_symbol: "tr_init",
          sink_register_symbol: "tr_sink",
          collect_symbol: "tr_collect",
        },
        exports: [
          {
            export: "unprovenAfterTry",
            symbol: "tr_unproven",
            params: ["u64"],
            returns: "u64",
          },
        ],
      }),
    );
    const result = await compileLibrary({
      profilePath,
      outDir: join(dir, "out"),
      sanitize: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnostics.some((d) => d.code === "SC3004")).toBe(false);
      expect(
        result.diagnostics.some((d) => d.code === "SC4022" && d.loc.file.endsWith("entry.ts")),
        JSON.stringify(result.diagnostics),
      ).toBe(true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
