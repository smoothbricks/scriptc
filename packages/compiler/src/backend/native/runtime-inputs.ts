import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BROTLI_VERSION,
  ICU_VERSION,
  MBEDTLS_VERSION,
  QJS_COMMIT,
  ZLIB_VERSION,
  ZSTD_VERSION,
} from "../vendor-inputs.js";
import { stableTestMemo } from "./session.js";

const implementationPath = fileURLToPath(import.meta.url);
const backendDir = dirname(dirname(implementationPath));

/** Recipe bytes and dependency snapshots must cover every extracted owner in
 * both source and installed builds. Keep this explicit: directory enumeration
 * could accidentally hash tests, source maps, or stale installed modules. */
export const NATIVE_RECIPE_IMPLEMENTATION_PATHS = [
  "native-toolchain",
  "build-cache",
  "vendor-archives",
  "native/process",
  "native/runtime-inputs",
  "native/runtime-sources",
  "native/session",
  "native/driver",
  "native/tool-identity",
  "native/contracts",
  "native/program-shards",
  "native/library",
  "native/object-merge",
  "native/compiler-fingerprint",
  "native/linker-fingerprint",
  "native/dependency-files",
  "native/trace-paths",
  "native/runtime-objects",
  "native/vendor",
  "native/artifact-stamps",
  "native/helper-identity-record",
  "native/executable",
  "native/cache-warm",
].map((stem) => join(backendDir, `${stem}${extname(implementationPath)}`));

import { EXECUTABLE_RUNTIME_SOURCES, LIB_RUNTIME_SOURCES } from "./runtime-sources.js";
export { EXECUTABLE_RUNTIME_SOURCES, LIB_RUNTIME_SOURCES };

/** The executable runtime sources for a program: the Proxy build swaps the
 * feature-gated scr_dyn_proxy.c for scr_json.c. */
export function executableRuntimeSources(nativeProxy: boolean): readonly string[] {
  if (!nativeProxy) return EXECUTABLE_RUNTIME_SOURCES;
  return EXECUTABLE_RUNTIME_SOURCES.map((source) =>
    source === "scr_json.c" ? "scr_dyn_proxy.c" : source,
  );
}

export function runtimeSrcDir(): string {
  const testRoot = process.env["SCRIPTC_TEST_RUNTIME_SRC_DIR"];
  if (testRoot !== undefined) return resolve(testRoot);
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve("@scriptc/runtime/package.json")), "src");
}

export async function nativeSourceFiles(
  directory: string,
  recursive: boolean,
  include: (name: string) => boolean = (name) => name.endsWith(".c") || name.endsWith(".h"),
): Promise<string[]> {
  const files: string[] = [];
  const walk = async (current: string, ancestors: ReadonlySet<string>): Promise<void> => {
    const canonical = await realpath(current).catch(() => resolve(current));
    if (ancestors.has(canonical)) return;
    const nestedAncestors = new Set(ancestors).add(canonical);
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory() && recursive) {
        await walk(path, nestedAncestors);
      } else if (entry.isSymbolicLink()) {
        const target = await stat(path).catch(() => null);
        if (target?.isDirectory() && recursive) await walk(path, nestedAncestors);
        else if (target?.isFile() && include(entry.name)) files.push(path);
      } else if (entry.isFile() && include(entry.name)) {
        files.push(path);
      }
    }
  };
  await walk(directory, new Set());
  return files.sort();
}

/** Content hash of every owned native source/header plus this backend's build
 * recipe implementation. It keys complete artifacts, runtime objects, and the
 * separately built vendor prerequisites, so two installed scriptc versions or
 * worktrees can share a user cache without exchanging outputs produced from
 * different vendored bytes or compile/archive recipes. Recursive enumeration
 * also catches a newly added nested header that begins shadowing a system
 * include, while content hashing catches same-size timestamp-preserving edits. */
async function runtimeFingerprintFresh(rtDir: string): Promise<string> {
  const groups = await runtimeFingerprintInputGroups(rtDir);
  const h = createHash("sha256")
    .update("native-owned-inputs-v2\0")
    .update(QJS_COMMIT)
    .update(MBEDTLS_VERSION)
    .update(ZLIB_VERSION)
    .update(BROTLI_VERSION)
    .update(ZSTD_VERSION)
    .update(ICU_VERSION)
    .update("\0backend-recipe\0");
  for (const path of NATIVE_RECIPE_IMPLEMENTATION_PATHS) {
    h.update(basename(path))
      .update("\0")
      .update(await readFile(path))
      .update("\0");
  }
  for (const group of groups) {
    for (const n of group.names) {
      h.update(group.label)
        .update("/")
        .update(n)
        .update("\0")
        .update(await readFile(join(group.dir, n)))
        .update("\0");
    }
  }
  return h.digest("hex");
}

interface RuntimeFingerprintGroup {
  label: string;
  dir: string;
}

async function runtimeFingerprintInputGroups(
  rtDir: string,
): Promise<{ label: string; dir: string; names: string[] }[]> {
  return Promise.all(
    (
      [
        { label: "runtime", dir: rtDir },
        { label: "ryu", dir: join(rtDir, "..", "vendor", "ryu") },
        { label: "quickjs-ng", dir: join(rtDir, "..", "vendor", "quickjs-ng") },
        { label: "mbedtls", dir: join(rtDir, "..", "vendor", "mbedtls") },
        { label: "zlib", dir: join(rtDir, "..", "vendor", "zlib") },
        { label: "brotli", dir: join(rtDir, "..", "vendor", "brotli", "c") },
        { label: "zstd", dir: join(rtDir, "..", "vendor", "zstd", "lib") },
        // ICU is fetched, not vendored: its pinned version and sha256 key the
        // archive's cache path (vendor-archives.ts icuArchivePath), so it is
        // not part of the runtime tree's fingerprint.
        { label: "curl", dir: join(rtDir, "..", "vendor", "curl") },
      ] satisfies RuntimeFingerprintGroup[]
    ).map(async (group) => {
      const names = (await nativeSourceFiles(group.dir, true))
        .map((path) => relative(group.dir, path))
        .sort();
      return { ...group, names };
    }),
  );
}

export async function runtimeFingerprintInputPaths(rtDir: string): Promise<string[]> {
  return [
    ...(await runtimeFingerprintInputGroups(rtDir)).flatMap((group) =>
      group.names.map((name) => join(group.dir, name)),
    ),
    ...NATIVE_RECIPE_IMPLEMENTATION_PATHS,
  ];
}

const stableRuntimeFingerprintMemos = new Map<string, Promise<string>>();
export function runtimeFingerprint(rtDir: string): Promise<string> {
  const key = resolve(rtDir);
  return stableTestMemo(stableRuntimeFingerprintMemos, key, () => runtimeFingerprintFresh(rtDir));
}
