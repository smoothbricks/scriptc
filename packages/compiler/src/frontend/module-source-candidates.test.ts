import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import * as ast from "./ts7/ast.js";
import { Ts7Api } from "./ts7/rpc-api.js";
import { Ts7Host } from "./ts7/program-host.js";
import {
  clearResidentModuleSourceCache,
  lookupCachedEsmMarkerLoc,
  moduleSourceCandidates,
  moduleSourceSpecifiers,
  setCachedEsmMarkerLoc,
} from "./module-source-candidates.js";
import { getTextOfNode } from "./ts7/node-functions.js";

test("module candidates preserve nested call order and belong to one program snapshot", () => {
  const directory = mkdtempSync(join(tmpdir(), "scriptc-module-candidates-"));
  const entry = join(directory, "entry.ts");
  const host = new Ts7Host((options) => new Ts7Api(options), { cwd: directory });
  writeFileSync(entry, "export {};\n");
  host.addVirtualFile(
    entry,
    'import "first"; export { value } from "second";\n' +
      'function deferred() { return outer(require("third"), import(`fourth`)); }\n' +
      'class Task { run() { return local("fifth"); } }\n',
  );
  const first = host.createProgram([entry], { noLib: true, types: [] });
  const walk = vi.spyOn(ast, "walkPreorder");
  try {
    const source = first.getSourceFile(entry)!;
    const candidates = moduleSourceCandidates(first, source);
    expect(candidates.specifiers).toEqual(["first", "second", "third", "fourth"]);
    expect(candidates.calls.map((call) => getTextOfNode(call.expression))).toEqual([
      "outer",
      "require",
      "import",
      "local",
    ]);
    expect(moduleSourceCandidates(first, source)).toBe(candidates);
    expect(walk).toHaveBeenCalledTimes(1);
    host.addVirtualFile(entry, 'export const next = import("new-target");\n');
    const next = host.createProgram([entry], { noLib: true, types: [] });
    try {
      expect(moduleSourceCandidates(next, next.getSourceFile(entry)!).specifiers).toEqual([
        "new-target",
      ]);
      expect(moduleSourceCandidates(first, source)).toBe(candidates);
      expect(walk).toHaveBeenCalledTimes(2);
    } finally {
      next.dispose();
    }
    first.dispose();
    expect(first.analysis.moduleSourceCandidates.size).toBe(0);
  } finally {
    walk.mockRestore();
    first.dispose();
    host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("resident moduleSourceSpecifiers and ESM marker cache skip AST walks on unchanged files and invalidate on edit", () => {
  clearResidentModuleSourceCache();
  const directory = mkdtempSync(join(tmpdir(), "scriptc-module-specifiers-resident-"));
  const entry = join(directory, "entry.ts");
  const host = new Ts7Host((options) => new Ts7Api(options), { cwd: directory });
  const src1 = 'import { a } from "./alpha.js";\nexport { b } from "./beta.js";\nexport const x = 1;\n';
  writeFileSync(entry, src1);
  host.addVirtualFile(entry, src1);
  const first = host.createProgram([entry], { noLib: true, types: [] });
  const walk = vi.spyOn(ast, "walkPreorder");
  try {
    const sf1 = first.getSourceFile(entry)!;
    expect(moduleSourceSpecifiers(first, sf1)).toEqual(["./alpha.js", "./beta.js"]);
    expect(walk).toHaveBeenCalledTimes(1);
    setCachedEsmMarkerLoc(first, sf1, { start: 0, end: 31 });
    expect(lookupCachedEsmMarkerLoc(first, sf1)).toEqual({ start: 0, end: 31 });

    // New program snapshot with IDENTICAL text: zero extra walkPreorder calls!
    const second = host.createProgram([entry], { noLib: true, types: [] });
    try {
      const sf2 = second.getSourceFile(entry)!;
      expect(moduleSourceSpecifiers(second, sf2)).toEqual(["./alpha.js", "./beta.js"]);
      expect(moduleSourceCandidates(second, sf2).specifiers).toEqual(["./alpha.js", "./beta.js"]);
      expect(lookupCachedEsmMarkerLoc(second, sf2)).toEqual({ start: 0, end: 31 });
      expect(walk).toHaveBeenCalledTimes(1);
    } finally {
      second.dispose();
    }

    // Mutate file text: digest changes, resident cache invalidates immediately!
    const src2 = 'import { c } from "./gamma.js";\nexport const y = 2;\n';
    host.addVirtualFile(entry, src2);
    const third = host.createProgram([entry], { noLib: true, types: [] });
    try {
      const sf3 = third.getSourceFile(entry)!;
      expect(lookupCachedEsmMarkerLoc(third, sf3)).toBeUndefined();
      expect(moduleSourceSpecifiers(third, sf3)).toEqual(["./gamma.js"]);
      expect(walk).toHaveBeenCalledTimes(2);
    } finally {
      third.dispose();
    }
  } finally {
    walk.mockRestore();
    first.dispose();
    host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
