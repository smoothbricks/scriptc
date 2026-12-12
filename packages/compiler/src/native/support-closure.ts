/** Compiles the library-flavor runtime bitcode units required by
 * `--support-closure` inside the self-hosted native compiler, reusing the
 * native cache across builds. */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, join } from "node:path";
import { LIB_RUNTIME_SOURCES } from "../backend/native/runtime-sources.js";
import { NativeCodegenError } from "../backend/native-codegen-core.js";
import type { NativeLinkFeatures } from "../backend/native-link-info-core.js";
import { clangOptimizationFlag, type NativeOptimization } from "../backend/optimization.js";
import { requireNativeArtifact, runNativeTool, runNativeToolAsync } from "../backend/native-tools.js";
import { contentDigest, type NativeCache } from "./cache.js";
import type { NativeToolchain } from "./toolchain.js";

export interface SupportClosureCompileOptions {
  readonly optimization: NativeOptimization;
  readonly threadInstances: boolean;
}

function sectionEliminationCompileFlags(platform: string): readonly string[] {
  return platform === "linux" || platform === "win32"
    ? ["-ffunction-sections", "-fdata-sections"]
    : [];
}

/** Selects the library-flavor C runtime units and compiler flags matching
 * `libraryRuntimeBuild` in the Node-hosted compiler. */
export function selectSupportClosureBuild(
  features: NativeLinkFeatures,
  toolchain: NativeToolchain,
  options: SupportClosureCompileOptions,
  rtSrcDir: string,
): { readonly sources: string[]; readonly cflags: string[] } {
  const target = toolchain.target;
  const isMusl = target.name.endsWith("-musl");
  const sources: string[] = [
    ...LIB_RUNTIME_SOURCES,
    ...(target.platform === "win32" ? ["scr_win.c"] : []),
    ...(isMusl ? ["scr_musl.c"] : []),
    ...(features.assert || features.symbol ? ["scr_assert.c"] : []),
    ...(features.inspect || features.assertIfErrorDyn
      ? ["scr_inspect.c", "scr_console_native.c", "scr_util_style.c"]
      : []),
    ...(features.symbol ? ["scr_symbol.c"] : []),
    ...(features.assert && features.bigint ? ["scr_bigint_assert.c"] : []),
    ...(features.emitter ? ["scr_events_emitter.c", "scr_dyn_handle.c"] : []),
    ...(features.dynInvoke ? ["scr_dyn_invoke.c"] : []),
    ...(features.dynInvoke && features.dynBuffer ? ["scr_bytes_dyn.c"] : []),
    ...(features.dynTier === true ? ["scr_js_value.c", "scr_js_object.c"] : []),
    ...(features.hostAbsentGlobals === true ? ["scr_global_host_absent.c"] : []),
    ...(features.mutableBuffers === true ? ["scr_js_buffers.c"] : []),
    ...(features.x509 ? ["scr_x509.c"] : []),
    ...(features.copying ? ["scr_copying.c"] : []),
    ...(features.recordSourceGet === true ? ["scr_record_source_get.c"] : []),
    ...(features.arrJoinStr === true ? ["scr_arr_join_str.c"] : []),
    ...(features.declAdopt === true ? ["scr_decl_adopt.c"] : []),
    ...(features.classTestPrototype === true ? ["scr_dyn_class_test.c"] : []),
  ];

  const cOpt = options.optimization === "dev" ? "dev" : "release";
  const cflags: string[] = [
    "-std=c11",
    "-target",
    target.linkerTargetTriple,
    ...target.runtimeCompileDefines.map((define) => "-D" + define),
    clangOptimizationFlag(cOpt),
    ...sectionEliminationCompileFlags(target.platform),
    "-fno-math-errno",
    "-fno-strict-aliasing",
    "-Wno-deprecated-declarations",
    "-DSCR_LIB",
    ...(options.threadInstances ? ["-DSCR_THREAD_INSTANCES"] : []),
    ...(features.textDecoderLegacy ? ["-DSCR_TEXT_DECODER_LEGACY"] : []),
    ...(features.jsObjectModel || features.bigintBytes || features.mutableBuffers
      ? ["-DSCR_JS_OBJECT_MODEL"]
      : []),
    ...(features.fnMemberProps === true ? ["-DSCR_FN_MEMBER_PROPS"] : []),
    ...(features.assertIfErrorDyn === true ? ["-DSCR_ASSERT_INSPECT_OPS"] : []),
    ...(features.hostAbsentGlobals === true ? ["-DSCR_GLOBAL_HOST_ABSENT"] : []),
    "-I",
    rtSrcDir,
    "-emit-llvm",
    "-g0",
  ];
  return { sources, cflags };
}

function runtimeSrcFingerprint(rtSrcDir: string): string {
  const hash = createHash("sha256");
  const entries = readdirSync(rtSrcDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/\.(?:c|h|inc|def)$/.test(entry.name)) continue;
    const p = join(rtSrcDir, entry.name);
    hash.update(entry.name).update("\0").update(readFileSync(p)).update("\0");
  }
  return hash.digest("hex");
}

function resolveSupportCc(toolchain: NativeToolchain): {
  readonly executable: string;
  readonly baseArgs: readonly string[];
} {
  const explicit = process.env["SCRIPTC_CC"]?.trim();
  if (explicit !== undefined && explicit !== "") {
    if (explicit === "zigcc") return { executable: "zig", baseArgs: ["cc"] };
    return { executable: explicit, baseArgs: [] };
  }
  const target = toolchain.target;
  if (
    target.platform !== process.platform ||
    target.architecture !== process.arch ||
    target.name.endsWith("-musl")
  ) {
    return { executable: target.defaultLinker, baseArgs: target.defaultLinkerArgs };
  }
  return { executable: toolchain.linker, baseArgs: toolchain.linkerArgs };
}

/** Compiles (or restores from `cache`) the library-flavor runtime bitcode
 * units into `stageDir` for `scriptc-llvm-codegen link-support`. */
export async function buildNativeSupportClosureBitcode(
  toolchain: NativeToolchain,
  features: NativeLinkFeatures,
  options: SupportClosureCompileOptions,
  stageDir: string,
  cache: NativeCache | null,
): Promise<string[]> {
  if (features.regex || features.zlib) {
    throw new NativeCodegenError(
      "SC3002",
      "a kept-export object links its runtime as bitcode, and the vendored regex and zlib engines have none: build a library archive (--lib) for a program that uses them",
      "support_vendor_engine",
    );
  }
  if (toolchain.runtimeSourceRoot === undefined) {
    throw new NativeCodegenError(
      "SC3003",
      "runtime sources are missing from this scriptc installation; reinstall scriptc",
      "support_runtime_sources_missing",
    );
  }
  const rtSrcDir = join(toolchain.runtimeSourceRoot, "src");
  const { sources, cflags } = selectSupportClosureBuild(features, toolchain, options, rtSrcDir);
  const cc = resolveSupportCc(toolchain);
  let ccIdentity = cc.executable;
  try {
    ccIdentity = runNativeTool(cc.executable, [...cc.baseArgs, "--version"]).trim();
  } catch {
    /* Fall back to driver spelling when --version fails. */
  }
  const srcDigest = runtimeSrcFingerprint(rtSrcDir);
  const salt = contentDigest(
    JSON.stringify({
      schema: 1,
      cc: cc.executable,
      ccBaseArgs: cc.baseArgs,
      ccIdentity,
      target: toolchain.target.name,
      cflags,
      srcDigest,
    }),
  );

  mkdirSync(stageDir, { recursive: true });
  const outputs = sources.map((name) => join(stageDir, `${basename(name, ".c")}.bc`));
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = next++;
      if (idx >= sources.length) return;
      const name = sources[idx]!;
      const outPath = outputs[idx]!;
      const key = contentDigest(`${salt}\0${name}`);
      const cached = cache?.read("support-bc", key) ?? null;
      if (cached !== null) {
        writeFileSync(outPath, cached);
        continue;
      }
      const srcPath = join(rtSrcDir, name);
      await runNativeToolAsync(cc.executable, [
        ...cc.baseArgs,
        ...cflags,
        "-c",
        srcPath,
        "-o",
        outPath,
      ]);
      requireNativeArtifact(outPath);
      try {
        cache?.write("support-bc", key, readFileSync(outPath));
      } catch {
        /* Cache write failures never fail a build. */
      }
    }
  };
  const workers = Math.min(8, Math.max(1, availableParallelism()), sources.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return outputs;
}
