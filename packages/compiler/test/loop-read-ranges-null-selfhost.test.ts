import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { compile } from "../src/index.js";

const sanitize = process.env["SCRIPTC_SAN"] === "1";
const here = dirname(fileURLToPath(import.meta.url));
const integerRangesPath = resolve(here, "../src/ir/integer-ranges.ts");
const irPath = resolve(here, "../src/ir/ir.ts");

// Self-host regression: in native scriptc binaries, a non-null assertion `!` on
// a `Map<K, V | null>.get(k)` strips BOTH `undefined` and `null` under
// TypeScript's `NonNullable<T>`, so binding the result to a local emits a
// checked narrowing that throws `TypeError: null is not representable in the
// target union` whenever the entry holds `null`.
//
// `loopReadRanges` hit this on every loop that read an unproven binding more
// than once (`agreed.get(e.localId)!` when the first read stored `null`).
test("compiled loopReadRanges preserves null entries without trapping", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-loop-read-ranges-null-"));
  try {
    const entry = join(dir, "main.ts");
    writeFileSync(
      entry,
      `import { loopReadRanges, type IntegerRange } from ${JSON.stringify(integerRangesPath)};
import type { IrExpr, IrStmt, IrType } from ${JSON.stringify(irPath)};

const loc = { file: "t.ts", start: 0, end: 0 };
const f64: IrType = { kind: "f64" };
const boolT: IrType = { kind: "bool" };
const u8s: IrType = { kind: "bytes", elem: "u8" };
const ref = (localId: string, type: IrType = f64): IrExpr => ({
  kind: "varRef",
  localId,
  type,
  loc,
});
const num = (value: number): IrExpr => ({ kind: "numLit", value, type: f64, loc });

const firstNull = ref("off");
const secondKnown = ref("off");
const bothNullA = ref("unk");
const bothNullB = ref("unk");
const joinA = ref("ok");
const joinB = ref("ok");

const loop: IrStmt = {
  kind: "for",
  init: { kind: "varDecl", localId: "i", init: num(0), loc },
  cond: { kind: "bin", op: "<", left: ref("i"), right: num(10), type: boolT, loc },
  update: {
    kind: "assign",
    localId: "i",
    value: { kind: "bin", op: "+", left: ref("i"), right: num(1), type: f64, loc },
    loc,
  },
  body: [
    { kind: "bytesSet", arr: ref("buf", u8s), index: firstNull, value: num(1), loc },
    { kind: "bytesSet", arr: ref("buf", u8s), index: secondKnown, value: num(2), loc },
    { kind: "bytesSet", arr: ref("buf", u8s), index: bothNullA, value: num(3), loc },
    { kind: "bytesSet", arr: ref("buf", u8s), index: bothNullB, value: num(4), loc },
    { kind: "bytesSet", arr: ref("buf", u8s), index: joinA, value: num(5), loc },
    { kind: "bytesSet", arr: ref("buf", u8s), index: joinB, value: num(6), loc },
  ],
  loc,
};

const ranges = new Map<IrExpr, IntegerRange | null>([
  [firstNull, null],
  [secondKnown, { min: 0, max: 100 }],
  [bothNullA, null],
  [bothNullB, null],
  [joinA, { min: 2, max: 10 }],
  [joinB, { min: 20, max: 30 }],
]);

const agreed = loopReadRanges(loop, ranges);
console.log("off", agreed.has("off"));
console.log("unk", agreed.has("unk"));
const ok = agreed.get("ok");
console.log("ok", ok ? \`\${ok.min}..\${ok.max}\` : "none");
`,
    );
    const result = await compile(entry, {
      backend: "llvm",
      sanitize,
      outDir: dir,
      outPath: join(dir, "program"),
    });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    if (!result.ok) return;
    const child = spawnSync(result.binaryPath, { encoding: "utf8" });
    const stderr =
      sanitize && process.platform === "linux"
        ? child.stderr.replace(
            /^==\d+==WARNING: ASan doesn't fully support makecontext\/swapcontext functions and may produce false positives in some cases!\n/gm,
            "",
          )
        : child.stderr;
    expect(stderr).toBe("");
    expect(child.status).toBe(0);
    expect(child.stdout).toBe(["off false", "unk false", "ok 2..30", ""].join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
