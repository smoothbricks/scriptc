/** Build the production CLI seed and its relocatable compiler assets. */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { compile } from "../packages/compiler/src/index.js";
import { NATIVE_TARGETS, nativeCodegenTarget } from "../packages/compiler/src/backend/targets.js";
import {
  executableLinkInputs,
  systemLibraryLinkerArgs,
} from "../packages/compiler/src/backend/link-plan-core.js";
import { inputsWithoutLld, lldLinkerArgs } from "../packages/compiler/src/backend/lld.js";
import {
  parseRuntimePackManifest,
  type RuntimePackManifest,
} from "../packages/compiler/src/backend/runtime-pack-core.js";
import type { NativeLinkInfo } from "../packages/compiler/src/backend/native-link-info-core.js";
import { tsgoExecutable } from "../packages/compiler/src/frontend/ts7/rpc-api.js";
import { PACK_VERIFIED_FILE } from "../packages/compiler/src/backend/runtime-pack-native.js";
import { prebuiltLibDiagnosticsText } from "../packages/compiler/src/frontend/ts7/lib-diagnostics.js";
import {
  REFRESH_COMMAND,
  judgeProfileMatch,
  profileRecordPath,
} from "./build-native-cli-profile.mjs";
import { stageNativeCliAssets } from "./native-cli-assets.mjs";
import type { NativeToolchainManifest } from "../packages/compiler/src/native/toolchain.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rawArgs = process.argv.slice(2);
let emitObjOnlyDir: string | undefined;
let linkObjDir: string | undefined;
let platformPackages = false;
const positionalArgs: string[] = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i]!;
  if (arg === "--platform-packages") {
    platformPackages = true;
  } else if (arg === "--emit-obj-only") {
    const dir = rawArgs[i + 1];
    if (!dir) throw new Error("--emit-obj-only requires an output directory");
    emitObjOnlyDir = resolve(dir);
    i += 1;
  } else if (arg === "--link-obj-dir") {
    const dir = rawArgs[i + 1];
    if (!dir) throw new Error("--link-obj-dir requires an object directory");
    linkObjDir = resolve(dir);
    i += 1;
  } else {
    positionalArgs.push(arg);
  }
}
if (emitObjOnlyDir !== undefined && linkObjDir !== undefined) {
  throw new Error("--emit-obj-only and --link-obj-dir are mutually exclusive");
}
const output = resolve(positionalArgs[0] ?? join(root, ".scriptc/native-cli"));
const optimization = process.env["SCRIPTC_NATIVE_OPTIMIZATION"] === "dev" ? "dev" : "release";
const sanitize = process.env["SCRIPTC_SAN"] === "1";
// The TS-to-IR lowering is the same work on every platform of one host
// family, and on a small runner it is the phase that drives the build into
// swap. SCRIPTC_NATIVE_LOWERED_OUT writes the lowered program and stops;
// SCRIPTC_NATIVE_LOWERED_IN starts a platform build from that file instead of
// lowering again. The options the manifest records differ only where a path
// or the FFI manifest's object paths differ, which the release build accepts.
const loweredOut = process.env["SCRIPTC_NATIVE_LOWERED_OUT"] || undefined;
const loweredIn = process.env["SCRIPTC_NATIVE_LOWERED_IN"] || undefined;
// SCRIPTC_NATIVE_PROFILE_GENERATE=<pattern> builds a compiler that writes a
// raw profile per run (scripts/refresh-cli-profile.mjs). With it, a
// SCRIPTC_NATIVE_PROFILE_USE profile optimizes the build too and the
// instrumentation runs after inlining: the second, context-sensitive phase
// of the profile. Optimized builds otherwise use the committed profile, or
// the indexed profile that SCRIPTC_NATIVE_PROFILE_USE names (gzip-compressed
// when the name ends in .gz, as refresh-cli-profile.mjs writes it); an empty
// SCRIPTC_NATIVE_PROFILE_USE builds without one. The block counts beside a
// profile (cli.blocks.gz beside cli.profdata.gz) annotate the functions
// whose control flow changed since the profile was collected.
const profileGenerate = process.env["SCRIPTC_NATIVE_PROFILE_GENERATE"] || undefined;
// SCRIPTC_NATIVE_PROFILE_CHECK=1 makes a build with the committed profile
// report the share of the profile's functions it matches and annotate the run
// page with it (scripts/build-native-cli-profile.mjs); CI sets it. The share
// does not fail the build. The check fails only when the profile cannot be
// judged: it is missing, cannot be read, or the build is laid out differently
// from the instrumented build that collected it.
const profileCheck = process.env["SCRIPTC_NATIVE_PROFILE_CHECK"] === "1";
// A pull request reports a profile that moved past its record instead of
// failing the lane; canary, main and the release build keep the strict check.
const profileStrict = process.env["SCRIPTC_NATIVE_PROFILE_STRICT"] !== "0";
const committedProfile = join(root, "packages/compiler/native/cli.profdata.gz");
const requestedProfile = process.env["SCRIPTC_NATIVE_PROFILE_USE"];
// The profile this build uses, and how its messages name it.
const profileInUse = requestedProfile ?? committedProfile;
const profileName =
  requestedProfile === undefined ? "packages/compiler/native/cli.profdata.gz" : requestedProfile;
/** The record beside a profile (profileRecordPath), when one is there. */
function readProfileRecord(profile: string): { annotated: number; mismatched: number } | undefined {
  try {
    const record = JSON.parse(readFileSync(profileRecordPath(profile), "utf8")) as {
      annotated?: unknown;
      mismatched?: unknown;
    };
    if (typeof record.annotated !== "number" || typeof record.mismatched !== "number")
      return undefined;
    return { annotated: record.annotated, mismatched: record.mismatched };
  } catch {
    return undefined;
  }
}

function failProfileCheck(problem: string): never {
  console.error(`error: ${problem}`);
  process.exit(1);
}
if (profileCheck) {
  if (optimization === "dev" || sanitize)
    failProfileCheck(
      "the native compiler profile check needs an optimized build; unset SCRIPTC_SAN and SCRIPTC_NATIVE_OPTIMIZATION",
    );
  if (profileInUse === "")
    failProfileCheck(
      "the native compiler profile check needs a profile, and SCRIPTC_NATIVE_PROFILE_USE is empty",
    );
  if (!existsSync(profileInUse))
    failProfileCheck(
      `the native compiler profile ${profileName} is missing; collect it with \`${REFRESH_COMMAND} --context-sensitive\` on a Linux x64 host and commit it`,
    );
}
const useProfile =
  (profileGenerate === undefined || (requestedProfile !== undefined && requestedProfile !== "")) &&
  optimization !== "dev" &&
  !sanitize &&
  requestedProfile !== "" &&
  (requestedProfile !== undefined || existsSync(committedProfile));
// Builds lay out the compiler's functions with the committed layout
// (scripts/refresh-cli-layout.mjs), or the one SCRIPTC_NATIVE_LAYOUT names;
// an empty SCRIPTC_NATIVE_LAYOUT uses none. Instrumented builds use the same
// layout as the builds their profile is for. The layout decides which
// functions share a partition, and a function whose partition differs from
// the instrumented build's is optimized differently before its control flow
// is hashed, so the profile's record for it no longer matches.
const committedLayout = join(root, "packages/compiler/native/cli.layout.gz");
const requestedLayout = process.env["SCRIPTC_NATIVE_LAYOUT"];
const functionLayout =
  requestedLayout === ""
    ? undefined
    : (requestedLayout ?? (existsSync(committedLayout) ? committedLayout : undefined));
// Whether the build lays the compiler out with the committed layout file. The
// files are compared by their resolved paths, so another name for the same
// file, such as a relative one, still counts.
const committedLayoutInUse =
  functionLayout !== undefined &&
  existsSync(functionLayout) &&
  existsSync(committedLayout) &&
  realpathSync(functionLayout) === realpathSync(committedLayout);
// The profile describes the functions of builds laid out like the
// instrumented build that collected it. A check build with another layout
// could not report a comparable match, so it fails rather than reporting a
// lower one that a refresh would not raise.
if (profileCheck) {
  if (!existsSync(committedLayout))
    failProfileCheck(
      "the native compiler profile check needs packages/compiler/native/cli.layout.gz, which is missing; collect it with `node scripts/refresh-cli-layout.mjs` on a Linux x64 host and commit it",
    );
  if (!committedLayoutInUse)
    failProfileCheck(
      "the native compiler profile was collected with packages/compiler/native/cli.layout.gz, and this build lays the compiler out differently; a profile matches only builds laid out like the instrumented build",
    );
}
if (profileCheck && !useProfile)
  failProfileCheck(
    "the native compiler profile check needs a build that uses the profile; unset SCRIPTC_NATIVE_PROFILE_GENERATE",
  );
let target = nativeCodegenTarget();
if (target === null || target.platform === "wasi")
  throw new Error("a supported native host is required to build the compiler");
// Release executables use the runtime pack's libc baseline, even when the
// build host has a newer libc. Sanitizer builds use the host's sanitizer SDK,
// and instrumented builds the host compiler driver's profile runtime.
if (
  target.name.endsWith("-gnu") &&
  !sanitize &&
  profileGenerate === undefined &&
  process.env["SCRIPTC_NATIVE_HOST_LIBC"] !== "1"
) {
  const architecture = target.architecture === "x64" ? "x86_64" : "aarch64";
  process.env["SCRIPTC_TARGET"] = `${architecture}-linux-gnu.2.34`;
  target = nativeCodegenTarget()!;
}
const bin = join(output, "bin");
const lib = join(output, "lib");
const seed = join(dirname(output), ".scriptc", basename(output) + "-seed");
if (emitObjOnlyDir !== undefined) {
  mkdirSync(emitObjOnlyDir, { recursive: true });
} else {
  for (const dir of [bin, lib, seed]) mkdirSync(dir, { recursive: true });
}
if (loweredOut !== undefined) {
  // Lower only. The FFI function list decides what the frontend emits; the
  // object paths the platform build fills in are not needed to lower.
  const nativeSources = join(root, "packages/compiler/native");
  const functions = ["ts7-process", "codegen-process", "host"].flatMap((name) => {
    const manifest = JSON.parse(readFileSync(join(nativeSources, name + ".ffi.json"), "utf8")) as {
      functions: unknown[];
    };
    return manifest.functions;
  });
  const ffi = join(seed, "compiler.ffi.json");
  writeFileSync(ffi, JSON.stringify({ ffi_format: 6, functions, libraries: [] }, null, 2) + "\n");
  const lowered = await compile(join(root, "packages/compiler/src/native/cli.ts"), {
    outDir: seed,
    outPath: join(seed, "cli.ir.json"),
    outputKind: "ir",
    backend: "llvm",
    optimization,
    ffiProfilePath: ffi,
    sanitize,
    emitLowered: loweredOut,
  });
  if (!lowered.ok)
    throw new Error(
      lowered.diagnostics
        .map(
          (item) =>
            `${item.loc ? `${item.loc.file}:${item.loc.start}: ` : ""}${item.code}: ${item.message}`,
        )
        .join("\n"),
    );
  process.exit(0);
}
let profileUse: string | undefined;
if (useProfile) {
  profileUse = profileInUse;
  if (profileUse.endsWith(".gz")) {
    const compressed = profileUse;
    profileUse = join(seed, "cli.profdata");
    // A check build that cannot read the profile fails with what it tried to
    // read; elsewhere the error stands as it is.
    try {
      writeFileSync(profileUse, gunzipSync(readFileSync(compressed)));
      // The compiler reads the block counts beside the profile it uses.
      const blocks = join(seed, "cli.blocks");
      const compressedBlocks = compressed.endsWith(".profdata.gz")
        ? `${compressed.slice(0, -".profdata.gz".length)}.blocks.gz`
        : `${compressed}.blocks.gz`;
      rmSync(blocks, { force: true });
      if (existsSync(compressedBlocks))
        writeFileSync(blocks, gunzipSync(readFileSync(compressedBlocks)));
    } catch (error) {
      if (profileCheck)
        failProfileCheck(
          `the native compiler profile ${profileName} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
        );
      throw error;
    }
  }
}
const compiler = process.env["SCRIPTC_CC"] ?? target.defaultLinker;
const compilerArgs = process.env["SCRIPTC_CC"] === undefined ? [...target.defaultLinkerArgs] : [];
// Zig's C debug mode otherwise inserts UBSan calls into these objects. They
// must also link through the destination host's ordinary compiler driver.
const cFlags = [
  "-std=c11",
  "-fno-sanitize=undefined",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-target",
  target.linkerTargetTriple,
];
const nativeSources = join(root, "packages/compiler/native");
const executable = join(bin, "scriptc" + target.outputSuffixes.exe);
const strip = process.env["SCRIPTC_NATIVE_KEEP_SYMBOLS"] !== "1";
const bootstrapCompiler = process.env["SCRIPTC_BOOTSTRAP_COMPILER"]?.trim();
let match:
  | {
      annotated: number;
      mismatched: number;
      missing: number;
      recovered: number;
      unknownPartitions?: number;
    }
  | undefined;

if (emitObjOnlyDir !== undefined) {
  const functions: unknown[] = [];
  const libraries: string[] = [];
  const ffiObjectNames: string[] = [];
  for (const name of ["ts7-process", "codegen-process", "host"]) {
    const objName = name + target.outputSuffixes.obj;
    const object = join(emitObjOnlyDir, objName);
    execFileSync(
      compiler,
      [...compilerArgs, ...cFlags, "-c", join(nativeSources, name + ".c"), "-o", object],
      { stdio: "inherit" },
    );
    const manifest = JSON.parse(readFileSync(join(nativeSources, name + ".ffi.json"), "utf8")) as {
      functions: unknown[];
    };
    functions.push(...manifest.functions);
    libraries.push(object);
    ffiObjectNames.push(objName);
  }
  const ffi = join(emitObjOnlyDir, "compiler.ffi.json");
  writeFileSync(ffi, JSON.stringify({ ffi_format: 6, functions, libraries }, null, 2) + "\n");
  const programObjName = "cli" + target.outputSuffixes.obj;
  const programObjPath = join(emitObjOnlyDir, programObjName);
  let linkInfo: NativeLinkInfo;
  if (bootstrapCompiler !== undefined && bootstrapCompiler !== "") {
    const args = [
      "build",
      join(root, "packages/compiler/src/native/cli.ts"),
      "-o",
      programObjPath,
      "--emit=obj",
      "--print=native-link-info",
      "--optimization",
      optimization,
      "--ffi",
      ffi,
      "--no-dynamic-tier-warning",
      "--no-copy-warning",
      "--no-key-order-warning",
      ...(profileUse !== undefined ? ["--profile-use", profileUse] : []),
    ];
    const rawLinkInfo = execFileSync(bootstrapCompiler, args, {
      encoding: "utf8",
      stdio: ["inherit", "pipe", "inherit"],
      maxBuffer: 64 * 1024 * 1024,
      env: process.env,
    });
    linkInfo = JSON.parse(rawLinkInfo) as NativeLinkInfo;
  } else {
    const result = await compile(join(root, "packages/compiler/src/native/cli.ts"), {
      outDir: emitObjOnlyDir,
      outPath: programObjPath,
      outputKind: "obj",
      nativeLinkInfo: true,
      backend: "llvm",
      optimization,
      ffiProfilePath: ffi,
      sanitize,
      ...(profileGenerate === undefined ? {} : { profileGenerate }),
      ...(profileUse === undefined ? {} : { profileUse }),
      ...(functionLayout === undefined ? {} : { functionLayout }),
      ...(loweredIn === undefined
        ? {}
        : { fromLowered: loweredIn, fromLoweredAccept: ["options", "inputs"] as const }),
      hugeText: false,
      emitIr: process.env["SCRIPTC_NATIVE_EMIT_IR"] === "1",
    });
    if (!result.ok)
      throw new Error(
        result.diagnostics
          .map(
            (item) =>
              `${item.loc ? `${item.loc.file}:${item.loc.start}: ` : ""}${item.code}: ${item.message}`,
          )
          .join("\n"),
      );
    if (!("artifact" in result) || result.artifact.nativeLinkInfo === undefined) {
      throw new Error("build-native-cli: --emit-obj-only did not produce nativeLinkInfo");
    }
    linkInfo = result.artifact.nativeLinkInfo;
  }
  if (linkInfo.schema !== "scriptc.native-link-info.v1") {
    throw new Error(`build-native-cli: unexpected native-link-info schema: ${linkInfo.schema}`);
  }
  rmSync(join(emitObjOnlyDir, "cli.ll"), { force: true });
  writeFileSync(
    join(emitObjOnlyDir, "native-link-info.json"),
    JSON.stringify(linkInfo, null, 2) + "\n",
  );
  writeFileSync(
    join(emitObjOnlyDir, "obj-manifest.json"),
    JSON.stringify(
      {
        target: target.name,
        optimization,
        programObject: programObjName,
        ffiObjects: ffiObjectNames,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(programObjPath);
  process.exit(0);
} else if (linkObjDir !== undefined) {
  const objManifest = JSON.parse(readFileSync(join(linkObjDir, "obj-manifest.json"), "utf8")) as {
    target: string;
    optimization: "dev" | "release";
    programObject: string;
    ffiObjects: string[];
  };
  if (objManifest.target !== target.name) {
    throw new Error(
      `build-native-cli: object dir target ${objManifest.target} does not match host target ${target.name}`,
    );
  }
  const linkInfo = JSON.parse(
    readFileSync(join(linkObjDir, "native-link-info.json"), "utf8"),
  ) as NativeLinkInfo;
  const programObject = join(linkObjDir, objManifest.programObject);
  const ffiObjects = objManifest.ffiObjects.map((name) => join(linkObjDir, name));
  const livePackRoot = resolve(
    process.env["SCRIPTC_RUNTIME_PACK"] ??
      join(root, "packages", target.runtimePackPackage.replace("@scriptc/", "")),
  );
  const liveManifest = parseRuntimePackManifest(
    JSON.parse(readFileSync(join(livePackRoot, "runtime-pack.json"), "utf8")),
  );
  const { runtimeObjects, runtimeArchives } = resolveLiveRuntimePackInputs(
    livePackRoot,
    liveManifest,
    linkInfo,
    programObject,
    ffiObjects,
  );
  const plan = executableLinkInputs({
    target,
    programObject,
    ffiLibraries: ffiObjects,
    ffiSystemLibraries: [],
    ffiFrameworks: linkInfo.link.frameworks,
    runtimeObjects,
    runtimeArchives,
    runtimeSystemLibraries: linkInfo.link.system_libraries,
    optimization: objManifest.optimization,
    strip,
  });
  const explicitLinker = process.env["SCRIPTC_LINKER"];
  const linkerDriver = explicitLinker ?? compiler;
  const linkerBaseArgs = explicitLinker === undefined ? [...compilerArgs] : [];
  const lld = lldLinkerArgs(target.platform, linkerDriver, process.env);
  const buildLinkArgs = (withLld: boolean): string[] => [
    ...linkerBaseArgs,
    ...(withLld ? lld : []),
    ...plan.driverFlags,
    ...(withLld ? plan.inputs : inputsWithoutLld(target, plan.inputs)),
    ...systemLibraryLinkerArgs(target, plan.systemLibraries),
    "-o",
    executable,
  ];
  try {
    execFileSync(linkerDriver, buildLinkArgs(lld.length !== 0), { stdio: "inherit" });
  } catch (error) {
    if (lld.length === 0) throw error;
    execFileSync(linkerDriver, buildLinkArgs(false), { stdio: "inherit" });
  }
} else {
  const functions: unknown[] = [];
  const libraries: string[] = [];
  for (const name of ["ts7-process", "codegen-process", "host"]) {
    const object = join(seed, name + target.outputSuffixes.obj);
    execFileSync(
      compiler,
      [...compilerArgs, ...cFlags, "-c", join(nativeSources, name + ".c"), "-o", object],
      { stdio: "inherit" },
    );
    const manifest = JSON.parse(readFileSync(join(nativeSources, name + ".ffi.json"), "utf8")) as {
      functions: unknown[];
    };
    functions.push(...manifest.functions);
    libraries.push(object);
  }
  const ffi = join(seed, "compiler.ffi.json");
  writeFileSync(ffi, JSON.stringify({ ffi_format: 6, functions, libraries }, null, 2) + "\n");
  if (bootstrapCompiler !== undefined && bootstrapCompiler !== "") {
    const args = [
      "build",
      join(root, "packages/compiler/src/native/cli.ts"),
      "-o",
      executable,
      "--optimization",
      optimization,
      ...(strip ? ["--strip"] : []),
      "--ffi",
      ffi,
      "--no-dynamic-tier-warning",
      "--no-copy-warning",
      "--no-key-order-warning",
      ...(profileUse !== undefined ? ["--profile-use", profileUse] : []),
    ];
    execFileSync(bootstrapCompiler, args, { stdio: "inherit", env: process.env });
  } else {
    const result = await compile(join(root, "packages/compiler/src/native/cli.ts"), {
      outDir: seed,
      outPath: executable,
      backend: "llvm",
      optimization,
      strip,
      ffiProfilePath: ffi,
      sanitize,
      ...(profileGenerate === undefined ? {} : { profileGenerate }),
      ...(profileUse === undefined ? {} : { profileUse }),
      ...(functionLayout === undefined ? {} : { functionLayout }),
      // Built from a lowering another job did: only paths, the FFI manifest's
      // object names and the host environment differ, and this job's checkout is
      // the same commit the lowering job read.
      ...(loweredIn === undefined
        ? {}
        : { fromLowered: loweredIn, fromLoweredAccept: ["options", "inputs"] as const }),
      // Most of the compiler's runs are short (an unchanged rebuild takes tens of
      // milliseconds), and a run maps every 2 MiB text window it touches whole. Text
      // on 4 KiB pages keeps an unchanged rebuild at about a third of the peak RSS,
      // and builds of tsc-ts take the same time. Executables the compiler builds
      // keep huge text.
      hugeText: false,
      emitIr: process.env["SCRIPTC_NATIVE_EMIT_IR"] === "1",
    });
    if (!result.ok)
      throw new Error(
        result.diagnostics
          .map(
            (item) =>
              `${item.loc ? `${item.loc.file}:${item.loc.start}: ` : ""}${item.code}: ${item.message}`,
          )
          .join("\n"),
      );
    match = useProfile && "artifact" in result ? result.artifact.profileMatch : undefined;
  }
}

if (match !== undefined) {
  // The record beside the profile says how much of it the build that collected
  // it no longer matched; a build past that by more than the share fails the
  // check lane, so a profile that compiler code has moved away from is
  // refreshed instead of sitting in the tree.
  const recorded = readProfileRecord(profileInUse);
  const verdict = judgeProfileMatch(match, {
    layoutMatchesProfile: committedLayoutInUse,
    recorded,
    strict: profileStrict,
  });
  console.log(verdict.summary);
  // The profile lane annotates the run page with the match, so a stale
  // profile is visible without opening the log. The share is reported, not
  // enforced.
  const annotate = profileCheck && process.env["GITHUB_ACTIONS"] === "true";
  if (annotate) console.log(`::notice title=native compiler profile::${verdict.summary}`);
  if (verdict.warning !== undefined) {
    console.warn(`warning: ${verdict.warning}`);
    if (annotate) console.log(`::warning title=native compiler profile::${verdict.warning}`);
  }
  if (verdict.failure !== undefined) {
    if (profileCheck) failProfileCheck(verdict.failure);
    console.warn(`warning: ${verdict.failure}`);
  }
  // The refresh names the record it commits beside the profile it commits.
  const recordPath = process.env["SCRIPTC_NATIVE_PROFILE_RECORD"];
  if (recordPath !== undefined)
    writeFileSync(
      recordPath,
      JSON.stringify(
        {
          described: match.annotated + match.mismatched,
          annotated: match.annotated,
          mismatched: match.mismatched,
        },
        null,
        2,
      ) + "\n",
    );
}
const compilerVersion = (
  JSON.parse(readFileSync(join(root, "packages/compiler/package.json"), "utf8")) as {
    version: string;
  }
).version;
const assets = stageNativeCliAssets({
  repository: root,
  output,
  target,
  ts7: tsgoExecutable(),
  compilerVersion,
  strip,
  platformPackages,
  // A profile collection checks the helper it will train with and names it here,
  // so the compiler bundles that helper rather than the package's copy.
  helper: process.env.SCRIPTC_LLVM_HELPER,
});
// A cross-libc seed may use Zig on the build host. The installed compiler
// selects the destination platform's ordinary linker and SDK.
const installedTarget = NATIVE_TARGETS.find((item) => item.name === target.name)!;
const manifest: NativeToolchainManifest = {
  schema: "scriptc.native-toolchain.v1",
  compiler_version: compilerVersion,
  target: target.name,
  ...assets,
  linker: process.env["SCRIPTC_LINKER"] ?? installedTarget.defaultLinker,
  linker_args:
    process.env["SCRIPTC_LINKER"] === undefined ? [...installedTarget.defaultLinkerArgs] : [],
  dsymutil: process.env["SCRIPTC_DSYMUTIL"] ?? "dsymutil",
};
writeFileSync(executable + ".json", JSON.stringify(manifest, null, 2) + "\n");
// The prebuilt lib diagnostics (frontend/ts7/lib-diagnostics.ts): the
// declaration file sets the distribution's tsc-ts reports no diagnostics in
// for programs without a tsconfig, recorded by the built compiler itself. A
// compiler this host cannot run ships without them.
const prebuiltKeys = recordPrebuiltLibDiagnostics(executable);
// The probes' builds record the bundled runtime pack's verified artifacts
// beside it, by this host's file identities; the distribution ships without
// that record.
rmSync(join(lib, target.runtimePackPackage.replace("@scriptc/", ""), PACK_VERIFIED_FILE), {
  force: true,
});
if (prebuiltKeys === null) {
  console.warn(
    "warning: the built compiler did not run here; it ships without prebuilt lib diagnostics",
  );
} else {
  const prebuilt = join(lib, "declarations", "lib-diagnostics.json");
  const checker = (
    JSON.parse(readFileSync(join(lib, "tsc-ts", "package.json"), "utf8")) as { version: string }
  ).version;
  writeFileSync(prebuilt, prebuiltLibDiagnosticsText(checker, prebuiltKeys));
  manifest.lib_diagnostics = relative(bin, prebuilt);
  writeFileSync(executable + ".json", JSON.stringify(manifest, null, 2) + "\n");
}
console.log(executable);

/** The content keys the built compiler records building, each in an empty
 * cache, a module without imports (the program it lowers) and a module with
 * a type error (which also checks the program without scriptc's overrides);
 * null when it cannot run. */
function recordPrebuiltLibDiagnostics(compiler: string): string[] | null {
  const work = mkdtempSync(join(tmpdir(), "scriptc-lib-diagnostics-"));
  try {
    const record = join(work, "keys.txt");
    const probes = [
      { name: "clean", source: "export {};\n", status: 0 },
      { name: "error", source: 'export const n: number = "x";\n', status: 1 },
    ];
    for (const probe of probes) {
      const dir = join(work, probe.name);
      mkdirSync(dir);
      writeFileSync(join(dir, "main.ts"), probe.source);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        SCRIPTC_CACHE_DIR: join(dir, "cache"),
        SCRIPTC_LIB_DIAGNOSTICS_RECORD: record,
      };
      delete env["SCRIPTC_TIMING"];
      const run = spawnSync(
        compiler,
        ["build", join(dir, "main.ts"), "--optimization", "dev", "-o", join(dir, "main")],
        { cwd: dir, env, encoding: "utf8" },
      );
      if (run.status !== probe.status) return null;
    }
    if (!existsSync(record)) return null;
    return readFileSync(record, "utf8")
      .split("\n")
      .filter((key) => key !== "");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function listNmSymbols(nmBin: string, flags: string[], objPath: string): string[] {
  const out = execFileSync(nmBin, [...flags, objPath], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const syms: string[] = [];
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.endsWith(":")) continue;
    const parts = line.split(/\s+/);
    const sym = parts[0];
    const kind = parts[1];
    if (!sym || kind === "w" || kind === "v") continue;
    syms.push(sym);
  }
  return syms;
}

/** Remaps Stage-0 native-link-info runtime objects/archives onto the live
 * runtimePack and closes any newly split/added scr_* symbols transitively
 * against the live pack so runtime C edits only relink (~2s). */
function resolveLiveRuntimePackInputs(
  livePackRoot: string,
  liveManifest: RuntimePackManifest,
  linkInfo: NativeLinkInfo,
  programObject: string,
  ffiObjects: readonly string[],
): { runtimeObjects: string[]; runtimeArchives: string[] } {
  const flavorKey = linkInfo.runtime_pack.flavor === "dev" ? "dev" : "release";
  const flavor = liveManifest.flavors[flavorKey];
  if (flavor === undefined) {
    throw new Error(`build-native-cli: live runtime pack missing flavor ${flavorKey}`);
  }
  const unitsByObjBasename = new Map<string, (typeof flavor.runtime_units)[number]>();
  for (const unit of flavor.runtime_units) {
    const base = unit.source.replace(/\.c$/, ".o");
    unitsByObjBasename.set(base, unit);
  }
  const selectedObjects: string[] = [];
  const selectedObjectSet = new Set<string>();
  const selectedBasenames = new Set<string>();
  const addObject = (absPath: string): void => {
    if (!selectedObjectSet.has(absPath)) {
      selectedObjectSet.add(absPath);
      selectedBasenames.add(basename(absPath));
      selectedObjects.push(absPath);
    }
  };
  const linkUsesWorkers = linkInfo.runtime_pack.objects.some(
    (obj) => obj.path.includes("-workers/") || obj.path.includes("/workers/"),
  );
  const pickVariant = (unit: (typeof flavor.runtime_units)[number] | undefined) => {
    if (!unit) return undefined;
    if (linkUsesWorkers) {
      return (
        unit.variants.find((v) => v.defines.includes("SCR_WORKERS") && v.id === "default-workers") ??
        unit.variants.find((v) => v.defines.includes("SCR_WORKERS")) ??
        unit.variants.find((v) => !v.defines.includes("SCR_WORKERS") && v.id === "default") ??
        unit.variants[0]
      );
    }
    return (
      unit.variants.find((v) => !v.defines.includes("SCR_WORKERS") && v.id === "default") ??
      unit.variants.find((v) => !v.defines.includes("SCR_WORKERS"))
    );
  };
  for (const obj of linkInfo.runtime_pack.objects) {
    const exact = join(livePackRoot, obj.path);
    if (existsSync(exact)) {
      addObject(exact);
      continue;
    }
    const unit = unitsByObjBasename.get(basename(obj.path));
    const fallbackVariant = pickVariant(unit);
    if (fallbackVariant === undefined) {
      throw new Error(`build-native-cli: live runtime pack missing object ${obj.path}`);
    }
    addObject(join(livePackRoot, fallbackVariant.path));
  }
  const selectedArchives: string[] = [];
  const selectedArchiveSet = new Set<string>();
  const addArchive = (absPath: string): void => {
    if (!selectedArchiveSet.has(absPath)) {
      selectedArchiveSet.add(absPath);
      selectedArchives.push(absPath);
    }
  };
  for (const arch of linkInfo.runtime_pack.archives) {
    const exact = join(livePackRoot, arch.path);
    if (!existsSync(exact)) {
      throw new Error(`build-native-cli: live runtime pack missing archive ${arch.path}`);
    }
    addArchive(exact);
  }

  // Transitive undefined-symbol safety closure against the live runtime pack.
  const nmBin = process.env["SCRIPTC_NM"] ?? "llvm-nm";
  const defined = new Set<string>();
  for (const path of [...selectedObjects, ...selectedArchives, programObject, ...ffiObjects]) {
    for (const sym of listNmSymbols(nmBin, ["-P", "-g", "--defined-only"], path)) {
      defined.add(sym);
    }
  }
  const neededQueue: string[] = [];
  const queued = new Set<string>();
  const enqueueUndefinedFrom = (objPath: string): void => {
    for (const sym of listNmSymbols(nmBin, ["-P", "-u"], objPath)) {
      const bare = sym.startsWith("_") ? sym.slice(1) : sym;
      if (!bare.startsWith("scr_") && !bare.startsWith("lre_")) continue;
      if (defined.has(sym) || queued.has(sym)) continue;
      queued.add(sym);
      neededQueue.push(sym);
    }
  };
  for (const path of [programObject, ...ffiObjects, ...selectedObjects]) {
    enqueueUndefinedFrom(path);
  }
  if (neededQueue.length > 0) {
    const providerBySym = new Map<string, { kind: "obj" | "arch"; path: string }>();
    for (const unit of flavor.runtime_units) {
      const unitBase = unit.source.replace(/\.c$/, ".o");
      if (selectedBasenames.has(unitBase)) continue;
      const variant = pickVariant(unit);
      if (!variant) continue;
      const absPath = join(livePackRoot, variant.path);
      if (selectedObjectSet.has(absPath) || !existsSync(absPath)) continue;
      for (const sym of listNmSymbols(nmBin, ["-P", "-g", "--defined-only"], absPath)) {
        if (!providerBySym.has(sym)) providerBySym.set(sym, { kind: "obj", path: absPath });
      }
    }
    for (const arch of liveManifest.archives) {
      const absPath = join(livePackRoot, arch.path);
      if (selectedArchiveSet.has(absPath) || !existsSync(absPath)) continue;
      for (const sym of listNmSymbols(nmBin, ["-P", "-g", "--defined-only"], absPath)) {
        if (!providerBySym.has(sym)) providerBySym.set(sym, { kind: "arch", path: absPath });
      }
    }
    while (neededQueue.length > 0) {
      const sym = neededQueue.shift()!;
      if (defined.has(sym)) continue;
      const provider = providerBySym.get(sym);
      if (!provider) continue;
      if (provider.kind === "obj") {
        addObject(provider.path);
        for (const s of listNmSymbols(nmBin, ["-P", "-g", "--defined-only"], provider.path)) {
          defined.add(s);
        }
        enqueueUndefinedFrom(provider.path);
      } else {
        addArchive(provider.path);
        for (const s of listNmSymbols(nmBin, ["-P", "-g", "--defined-only"], provider.path)) {
          defined.add(s);
        }
      }
    }
  }
  return { runtimeObjects: selectedObjects, runtimeArchives: selectedArchives };
}
