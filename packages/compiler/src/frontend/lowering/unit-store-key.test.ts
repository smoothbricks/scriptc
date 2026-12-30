import { afterEach, expect, test } from "vitest";
import type { ProvenFacts } from "../../contracts/facts.js";
import { canonicalJson } from "../../units/canonical.js";
import type { LowerOptions } from "./lowerer.js";
import { unitStoreOf, type UnitEntries } from "./unit-reuse.js";
import { loweringKey, loweringOptionsKey, unitStoreKey } from "./unit-store-key.js";

const facts = (identity: string): ProvenFacts => ({
  identity: Buffer.from(identity, "utf8"),
  module: () => undefined,
});

const BASE: LowerOptions = {
  targetPlatform: "linux",
  tierMode: "static-only",
  keepExports: true,
};

/** One change to each lowering option a caller chooses. */
const CHANGES: readonly (readonly [string, LowerOptions])[] = [
  ["strict", { strict: true }],
  ["projectCheckJs", { projectCheckJs: true }],
  ["legacyDecoratorFiles", { legacyDecoratorFiles: new Set(["/a.ts"]) }],
  ["decoratorMetadataFiles", { decoratorMetadataFiles: new Set(["/a.ts"]) }],
  ["coverage", { coverage: true }],
  ["coverageRemainder", { coverageRemainder: false }],
  ["shards", { shards: 4 }],
  ["initialStreamMode", { initialStreamMode: "dyn" }],
  ["abortOnStreamFlags", { abortOnStreamFlags: false }],
  ["wasmFiles", { wasmFiles: ["/m.wasm"] }],
  ["targetPlatform", { targetPlatform: "win32" }],
  ["targetArch", { targetArch: "arm64" }],
  ["define", { define: { "process.env.MODE": "test" } }],
  ["stdlibOverrides", { stdlibOverrides: { modules: { "node:fs": "/fs.ts" } } }],
  ["keepExports", { keepExports: false }],
  ["threadInstances", { threadInstances: true }],
  ["ffiImports", { ffiImports: [] }],
  ["libraryCallbacks", { libraryCallbacks: true }],
  ["externalTypes", { externalTypes: new Map([["host", "/host.d.ts"]]) }],
  [
    "externalTypeSpecifiersByFile",
    { externalTypeSpecifiersByFile: new Map([["/host.d.ts", ["host"]]]) },
  ],
  ["tierMode", { tierMode: "auto" }],
  ["requireProofs", { requireProofs: true }],
  ["provenFacts", { provenFacts: facts("one") }],
];

const OWNER = { compiler: "c".repeat(64), entry: "/app/main.ts" };

afterEach(() => {
  delete process.env["SCRIPTC_SHAPE_OVERLAY"];
});

test.each(CHANGES)("%s is part of the lowering key and of the store key", (_name, change) => {
  const changed = { ...BASE, ...change };
  expect(canonicalJson(loweringOptionsKey(changed))).not.toBe(
    canonicalJson(loweringOptionsKey(BASE)),
  );
  expect(unitStoreKey(OWNER, changed)).not.toBe(unitStoreKey(OWNER, BASE));
});

test("facts are keyed by their identity", () => {
  const one = canonicalJson(loweringOptionsKey({ ...BASE, provenFacts: facts("one") }));
  expect(canonicalJson(loweringOptionsKey({ ...BASE, provenFacts: facts("one") }))).toBe(one);
  expect(canonicalJson(loweringOptionsKey({ ...BASE, provenFacts: facts("two") }))).not.toBe(one);
  const perFileOne: ProvenFacts = { ...facts("one"), fileIdentity: () => "f1" };
  const perFileTwo: ProvenFacts = { ...facts("two"), fileIdentity: () => "f2" };
  expect(canonicalJson(loweringOptionsKey({ ...BASE, provenFacts: perFileOne }))).toBe(
    canonicalJson(loweringOptionsKey({ ...BASE, provenFacts: perFileTwo })),
  );
  expect(canonicalJson(loweringOptionsKey({ ...BASE, provenFacts: perFileOne }))).not.toBe(
    canonicalJson(loweringOptionsKey(BASE)),
  );
});

test("sets and maps are keyed by their content, in any order", () => {
  const key = (files: string[]): string =>
    canonicalJson(loweringOptionsKey({ ...BASE, legacyDecoratorFiles: new Set(files) }));
  expect(key(["/b.ts", "/a.ts"])).toBe(key(["/a.ts", "/b.ts"]));
  expect(key(["/a.ts"])).not.toBe(key(["/a.ts", "/b.ts"]));
});

test("what a build reports or plumbs is not part of the key", () => {
  const plumbed: LowerOptions = {
    ...BASE,
    unitOrderReport: () => {},
    reuseReadOnly: true,
    recordSink: new Map(),
    unitStore: null,
  };
  expect(canonicalJson(loweringOptionsKey(plumbed))).toBe(canonicalJson(loweringOptionsKey(BASE)));
});

test("the lowering key holds the target a build lowers for and the project's options", () => {
  const key = (platform: string, arch: string, project: object): string =>
    loweringKey(BASE, platform, arch, project);
  const base = key("linux", "x64", { strict: true });
  expect(key("linux", "x64", { strict: true })).toBe(base);
  expect(key("linux", "arm64", { strict: true })).not.toBe(base);
  expect(key("wasi", "x64", { strict: true })).not.toBe(base);
  expect(key("linux", "x64", { strict: false })).not.toBe(base);
  // The file a loader read the options from names no option.
  expect(key("linux", "x64", { strict: true, configFilePath: "/tmp/0.tsconfig.json" })).toBe(base);
});

test("the store key separates compiler builds, entries and the frontend's environment", () => {
  const base = unitStoreKey(OWNER, BASE);
  expect(base).toMatch(/^[0-9a-f]{64}$/);
  expect(unitStoreKey(OWNER, { ...BASE })).toBe(base);
  expect(unitStoreKey({ ...OWNER, compiler: "d".repeat(64) }, BASE)).not.toBe(base);
  expect(unitStoreKey({ ...OWNER, entry: "/app/other.ts" }, BASE)).not.toBe(base);
  process.env["SCRIPTC_SHAPE_OVERLAY"] = "0";
  expect(unitStoreKey(OWNER, BASE)).not.toBe(base);
});

test("a store reads and writes its caller's entries under the compiler's names", () => {
  const held = new Map<string, Uint8Array>();
  const asked: string[] = [];
  const entries: UnitEntries = {
    read: (name) => {
      asked.push(name);
      return held.get(name) ?? null;
    },
    write: (name, bytes) => void held.set(name, bytes),
  };
  const key = "a".repeat(64);
  const store = unitStoreOf(entries, key);
  expect(store.readProgram()).toBeNull();
  store.writeProgram(Buffer.from("program"));
  const file = store.writeFile(Buffer.from("units"));
  expect(file).toMatch(/^[0-9a-f]{64}$/);
  expect([...held.keys()].sort()).toEqual([`files/${file}`, `program/${key}`]);
  expect(Buffer.from(store.readFile(file)!).toString()).toBe("units");
  // A stored program entry names its file entries: only a digest reaches
  // the caller's storage.
  asked.length = 0;
  expect(store.readFile("../program/" + key)).toBeNull();
  expect(asked).toEqual([]);
  // Another key reads another program entry and the same file entries.
  const other = unitStoreOf(entries, "b".repeat(64));
  expect(other.readProgram()).toBeNull();
  expect(other.readFile(file)).not.toBeNull();
});

test("every keyed option has a change above", () => {
  const keyed = loweringOptionsKey(BASE);
  if (keyed === null || typeof keyed !== "object" || Array.isArray(keyed))
    throw new Error("the lowering options key is not an object");
  expect(CHANGES.map(([name]) => name).sort()).toEqual(Object.keys(keyed).sort());
});
