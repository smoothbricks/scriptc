#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { availableParallelism, tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { createRuntimePackMatrix } from "../runtime-pack-matrix.mjs";
import {
  RUNTIME_COMPILE_FLAGS,
  assertArtifactsExcludeStrings,
  runtimeForbiddenStrings,
} from "./artifact-policy.mjs";
import { createDeterministicArchive } from "./archive.mjs";
import { buildRuntimeUnit, hostHelperPath, resolveRuntimeUnitHelper } from "./runtime-unit.mjs";
import { probeHardeningSupport, runtimeHardeningFlags } from "./hardening.mjs";
import { installRuntimePack, withBuildLock } from "./build-state.mjs";
import { shareIdenticalArtifacts } from "./share-artifacts.mjs";
import { parallelMap } from "./parallel-map.mjs";
import { profileMatchSummary } from "./profile-match.mjs";
import { zlibInputs } from "./zlib-inputs.mjs";
import { zstdInputs } from "./zstd-inputs.mjs";
import { sqliteInputs } from "./sqlite-inputs.mjs";
import { ICU_DATA_FILE, ensurePackIcuData, ensureIcuSources, icuSourceList } from "./icu-data.mjs";
import { unitVendorIncludes } from "./unit-includes.mjs";
import { assertUnwindTails, moveUnwindTailLast, unwindTailCompileFlags } from "./unwind-tail.mjs";
import {
  keepsUnwindTable,
  objectKeepsUnwindTable,
  packStripsUnwindTables,
} from "../unwind-units.mjs";
import { assertPackIcu } from "./pack-icu-check.mjs";
import { packProvenance } from "./provenance.mjs";

const run = promisify(execFile);

/** Zig's library directory, which carries the libc++/libc++abi sources the ICU
 * archive merges: `ZIG_LIB_DIR` when the caller pins one, else the pinned
 * toolchain's own answer. */
async function zigLibDir() {
  if (process.env.ZIG_LIB_DIR) return process.env.ZIG_LIB_DIR;
  const { stdout } = await run("zig", ["env"]);
  const match = /\.lib_dir\s*=\s*"([^"]+)"/.exec(stdout);
  if (match === null) throw new Error("could not read zig's lib directory from `zig env`");
  return match[1];
}
const packageRoot = process.env.SCRIPTC_RUNTIME_PACK_ROOT;
const configText = process.env.SCRIPTC_RUNTIME_PACK_CONFIG;
if (!packageRoot || !configText)
  throw new Error("runtime-pack build requires package wrapper configuration");
const config = JSON.parse(configText);
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const runtimeRoot = join(repoRoot, "packages/runtime");
const runtimeSrc = join(runtimeRoot, "src");
const vendorRoot = join(runtimeRoot, "vendor");
const outputRoot = join(packageRoot, "artifacts");
const manifestPath = join(packageRoot, "runtime-pack.json");
// ICU (and so every ICU-answered Intl form) ships only in the packs that opt
// in with `icu`. Two shapes:
//   - `icu: true` builds the pinned ICU into the pack (libscriptc-icu.a via
//     Zig's C++ driver for the pack's target): linux-x64-gnu and the macOS
//     packs.
//   - `icu: "system"` links no ICU at all and calls the host's library
//     through scr_intl_icu_system.c (on macOS /usr/lib/libicucore.A.dylib),
//     shipping the same filtered data file as a built-in-ICU pack. No pack in
//     this repository takes that shape; it stays for a pack built for a host
//     whose ICU it does not build.
// Every other pack omits the unit, the archive and the data, and the
// compiler refuses Intl there (SC3002).
const icuBuiltIn = config.icu === true;
const icuFromSystem = config.icu === "system";
const hasIcu = icuBuiltIn || icuFromSystem;
const matrix = createRuntimePackMatrix({
  ...config,
  omitOptionalSources: [...(config.omitOptionalSources ?? []), ...(hasIcu ? [] : ["scr_intl.c"])],
  omitArchives: [...(config.omitArchives ?? []), ...(icuBuiltIn ? [] : ["icu"])],
});

async function build() {
  const buildRoot = join(
    packageRoot,
    `.runtime-pack-build-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  const stagedOutputRoot = join(buildRoot, "artifacts");
  const stagedManifestPath = join(buildRoot, "runtime-pack.json");
  const artifactPath = (path) =>
    ["artifacts", ...relative(stagedOutputRoot, path).split(sep)].join("/");
  const sourcePathFlags = [
    `-ffile-prefix-map=${buildRoot}=${packageRoot}`,
    `-ffile-prefix-map=${repoRoot}=.`,
  ];
  const packageManifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  const compiler = process.env.CC ?? config.compiler ?? "clang";
  const compilerArgs = config.compilerArgs ?? [];
  const archiver = process.env.AR ?? config.archiver ?? "ar";
  const archiverArgs = config.archiverArgs ?? [];
  const objcopy = process.env.OBJCOPY ?? config.objcopy ?? "llvm-objcopy";
  // Zig's C driver emits .eh_frame even with -fno-asynchronous-unwind-tables
  // (it keeps the CIE and FDEs for its own use), so release and speed ELF
  // objects drop the table after the compile instead. Drop .llvm_addrsig too
  // so stripped objects never carry broken sh_link=0 SHT_LLVM_ADDRSIG sections
  // that trigger ld.lld --icf=safe warnings.
  const stripUnwindTables = async (object) => {
    await run(objcopy, [
      "--remove-section=.eh_frame",
      "--remove-section=.eh_frame_hdr",
      "--remove-section=.llvm_addrsig",
      object,
    ]);
  };
  // Optional hardening flags follow what this compiler accepts.
  const hardeningSupport = await probeHardeningSupport({
    compiler,
    args: [...compilerArgs, ...config.targetArgs, ...(config.compilerFlags ?? [])],
  });
  // Suppress Clang/Zig's .llvm_addrsig table on ELF objects when supported so
  // archive members (such as libscriptc_embed.a's rt_scr_*.o) never ship
  // SHT_LLVM_ADDRSIG sections whose sh_link breaks under objcopy or lld --icf.
  const noAddrsigFlags = await (async () => {
    if (matrix.target.object_format !== "elf") return [];
    const probeDir = await mkdtemp(join(tmpdir(), "scriptc-addrsig-probe-"));
    try {
      const source = join(probeDir, "probe.c");
      await writeFile(source, "int scriptc_addrsig_probe;\n");
      await run(
        compiler,
        [
          ...compilerArgs,
          ...config.targetArgs,
          ...(config.compilerFlags ?? []),
          "-fno-addrsig",
          "-c",
          source,
          "-o",
          join(probeDir, "probe.o"),
        ],
        { cwd: probeDir },
      );
      return ["-fno-addrsig"];
    } catch {
      return [];
    } finally {
      await rm(probeDir, { recursive: true, force: true });
    }
  })();
  const commonFlags = [
    ...config.targetArgs,
    ...(config.compilerFlags ?? []),
    ...RUNTIME_COMPILE_FLAGS,
    ...noAddrsigFlags,
    "-std=c11",
    ...(config.threadArgs ?? []),
    "-fno-math-errno",
    "-fno-strict-aliasing",
    ...matrix.executable_section_elimination.compile_flags,
    "-Wno-deprecated-declarations",
    "-I",
    runtimeSrc,
    ...(config.runtimeDefines ?? []).map((define) => `-D${define}`),
  ];
  // Vendored archives build at -Os, which drops function alignment entirely,
  // so their hot loops (the regex interpreter's above all) land wherever
  // surrounding code puts them and run up to ~15% slower or faster as
  // unrelated code changes size. Starting each vendored function on a
  // cache-line boundary keeps their placement fixed; it costs size only in
  // programs that link the archive. WASM code has no addresses to align.
  // libunicode's many small table helpers are exempt: they are not hot
  // loops, and aligning them was most of the regex programs' padding.
  const codeAlignment = config.platform === "wasi" ? [] : ["-falign-functions=64"];
  const unalignedVendorSources = new Set(["libunicode.c"]);
  // On x86-64 the speed flavor aligns the runtime's own functions as well:
  // generated loops that call runtime helpers otherwise swing by several
  // percent with the helpers' offsets within their cache lines. Release and
  // library flavors keep the compiler's default alignment, because aligning
  // every runtime function cost 2-11 KB per program, the largest share of
  // the default build's size budget (results/h45-size-budget). The runtime is
  // linked before the program either way, so program size changes never
  // move runtime code.
  const speedRuntimeAlignment = config.target.architecture === "x64" ? codeAlignment : [];
  const quickjs = join(vendorRoot, "quickjs-ng");
  const zlib = join(vendorRoot, "zlib");
  const mbedtls = join(vendorRoot, "mbedtls");
  const mlkem = join(vendorRoot, "mlkem-native");
  const brotli = join(vendorRoot, "brotli", "c");
  const zstd = join(vendorRoot, "zstd", "lib");
  const sqlite = join(vendorRoot, "sqlite");
  // ICU is fetched from its pinned release, not vendored (see icu-inputs.mjs),
  // and only a pack that ships it pays for the download.
  const icuSourceRoot = async () =>
    ensureIcuSources(join(repoRoot, "node_modules", ".cache", "scriptc-icu-sources"));
  const lreSources = ["libregexp.c", "libunicode.c"];
  const zlibBuild = zlibInputs(config.target.llvm_triple);
  const zstdBuild = zstdInputs(config.target.llvm_triple);
  const sqliteBuild = sqliteInputs(config.target.llvm_triple);
  const sha256 = async (path) =>
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  // Every ELF object of the pack ends its unwind table with the entry of a
  // function no executable links (unwind-tail.mjs), so that an edit to one
  // function of a unit leaves the unwind entries of the unit's other
  // functions, and every executable that links only those, byte-identical.
  const unwindTailFlags = unwindTailCompileFlags(matrix.target.object_format);
  const endUnwindTable = async (object) => {
    if (unwindTailFlags.length === 0) return;
    const bytes = await readFile(object);
    try {
      if (moveUnwindTailLast(bytes)) await writeFile(object, bytes);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${relative(stagedOutputRoot, object)}: ${detail}`, { cause: error });
    }
  };
  const compile = async (source, output, flags, unwindTail = true) => {
    await mkdir(dirname(output), { recursive: true });
    // Zig emits DWARF by default even for optimized C. Packaged runtime
    // objects omit source debug payload, matching clang's default; the
    // compiler owns the program's development debug information.
    await run(compiler, [
      ...compilerArgs,
      ...sourcePathFlags,
      ...(unwindTail ? unwindTailFlags : []),
      ...flags,
      "-g0",
      "-c",
      source,
      "-o",
      output,
    ]);
    if (unwindTail) await endUnwindTable(output);
  };
  // Speed-flavor executable units are emitted through the host LLVM helper
  // (runtime-unit.mjs), which promotes their local symbols and applies the
  // runtime profile.
  const unitHelper =
    config.bitcode === false
      ? null
      : await resolveRuntimeUnitHelper(repoRoot, matrix.target.llvm_triple);
  // Speed units that the LLVM helper optimizes with the target's committed
  // runtime profile (profiles/<target>.profdata.gz), or instruments for
  // scripts/refresh-runtime-profile.mjs (SCRIPTC_RUNTIME_PROFILE_GENERATE=1).
  // The runtime compiler then emits their bitcode unoptimized, and one LLVM,
  // the helper's, instruments, annotates and optimizes every profiled unit.
  // Release and library flavors keep the runtime compiler's optimization.
  const committedProfile = join(
    repoRoot,
    "packages",
    "runtime-pack-common",
    "profiles",
    `${config.target.name}.profdata.gz`,
  );
  // The committed profile is unpacked into the build directory once it exists.
  const unpackedProfile = join(buildRoot, "runtime.profdata");
  // Without a helper that optimizes units itself, speed units are built as
  // before, without the profile.
  const unitProfiles = unitHelper?.features.includes("runtime-unit-profile") === true;
  if (process.env.SCRIPTC_RUNTIME_PROFILE_GENERATE === "1" && !unitProfiles)
    throw new Error(
      "SCRIPTC_RUNTIME_PROFILE_GENERATE=1 needs an LLVM helper with runtime-unit profiles",
    );
  const speedProfile = !unitProfiles
    ? null
    : process.env.SCRIPTC_RUNTIME_PROFILE_GENERATE === "1"
      ? { args: ["--opt-level", "3", "--profile-generate", ""] }
      : existsSync(committedProfile)
        ? { args: ["--opt-level", "3", "--profile-use", unpackedProfile], unpack: true }
        : null;
  // Speed units the helper optimizes without the profile (at the same level).
  // scr_message.c: with the profile on its decoding, a program whose workers
  // each receive many small messages ran 5% slower in its workers' own code,
  // although that code and its data were unchanged; without it, the program
  // runs as fast as with an unprofiled runtime.
  const unprofiledUnits = new Set(["scr_message.c"]);
  // The instrumented units' functions, which SCRIPTC_RUNTIME_PROFILE_FUNCTIONS
  // names a file for; the refresh script keeps only their records.
  const profiledFunctions = new Set();
  const parseBuildCores = () => {
    const raw = Number.parseInt(process.env.NIX_BUILD_CORES ?? "", 10);
    if (Number.isInteger(raw) && raw > 0) return raw;
    return availableParallelism();
  };
  const buildWidth = Math.max(1, parseBuildCores());
  const parallel = async (items, task) => parallelMap(items, buildWidth, task);
  // Archive members are named by basename, so a source in a subdirectory
  // (brotli's dec/ and enc/ share file names) is named after its path.
  const objectName = (source) => source.replaceAll("/", "-").replace(/\.c$/, ".o");

  await rm(buildRoot, { recursive: true, force: true });
  try {
    await mkdir(stagedOutputRoot, { recursive: true });
    if (speedProfile?.unpack)
      await writeFile(unpackedProfile, gunzipSync(await readFile(committedProfile)));
    // Zig 0.16 creates a zero-byte `a.o` in its working directory for
    // `zig cc --version`. Probe from a private temporary directory so a
    // runtime-pack build never leaves that compiler byproduct in the package.
    const versionProbeRoot = await mkdtemp(join(tmpdir(), "scriptc-runtime-pack-version-"));
    let compilerVersion;
    try {
      compilerVersion = (
        await run(compiler, [...compilerArgs, "--version"], {
          cwd: versionProbeRoot,
        })
      ).stdout
        .split("\n", 1)[0]
        .trim();
    } finally {
      await rm(versionProbeRoot, { recursive: true, force: true });
    }
    const flavors = {};
    // The executable `speed` flavor (--optimization=speed) exists only when
    // it differs from release: its static units are emitted through the host
    // LLVM helper.
    // Without that helper no build of the pack can link the flavor, and every
    // --optimization=speed build of the pack silently links its release
    // runtime units instead, which is slower at run time. Say why it is
    // missing here, where the pack is made.
    if ("release" in matrix.flavors && unitHelper === null) {
      // The reason mirrors resolveRuntimeUnitHelper's own refusals, in its
      // order.
      const helper = process.env.SCRIPTC_LLVM_CODEGEN ?? hostHelperPath(repoRoot);
      const reason =
        process.env.SCRIPTC_RUNTIME_BITCODE === "0"
          ? "runtime bitcode output is disabled (SCRIPTC_RUNTIME_BITCODE=0)"
          : config.bitcode === false
            ? "the pack's build configuration disables runtime bitcode"
            : helper === null
              ? "this host has no LLVM codegen helper package"
              : `the LLVM codegen helper at ${helper} is not usable for ${matrix.target.llvm_triple}`;
      process.stdout.write(
        `skipping the speed runtime flavor of ${packageManifest.name}: ${reason}; ` +
          "build the helper with scripts/build-llvm-dist.mjs, then rebuild the pack to include it. " +
          "--optimization=speed builds of this pack will link the release runtime units\n",
      );
    }
    // A system-ICU pack (darwin) ships the same filtered data file as a
    // built-in-ICU pack; the S opt-in (SCRIPTC_DARWIN_ICU_DATA=system) ships
    // no data at all and compiles the runtime's system-data branch instead.
    const darwinSystemPack = config.icu === "system";
    const systemOnlyData = darwinSystemPack && process.env.SCRIPTC_DARWIN_ICU_DATA === "system";
    const flavorPlan = [
      ...Object.entries(matrix.flavors),
      ...("release" in matrix.flavors && unitHelper !== null
        ? [["speed", matrix.flavors.release]]
        : []),
    ];
    // Pre-resolve the ICU source root once before parallel compilation so
    // concurrent flavor/unit/variant jobs never race on ensureIcuSources().
    const resolvedIcuRoot = hasIcu ? await icuSourceRoot() : null;
    // Flatten every (flavor, unit, variant) compilation into one shared worker
    // pool sized to all available cores (NIX_BUILD_CORES / availableParallelism),
    // while reconstructing `flavors[flavor]` and `profileMatches` in exact
    // deterministic declaration order.
    const flavorStates = [];
    const runtimeCompileJobs = [];
    for (const [flavor, flavorSpec] of flavorPlan) {
      process.stdout.write(`building ${packageManifest.name} ${flavor} runtime\n`);
      const flavorCompileLevel = flavor === "speed" ? "-O3" : flavorSpec.optimization;
      // Release and speed x86-64 ELF runtime objects carry no asynchronous
      // unwind tables: an Error's backtrace shows the program's own frames,
      // which the program object describes, and the runtime frames below
      // them are internal. Dropping the runtime FDEs removes .eh_frame and
      // .eh_frame_hdr from every executable. Dev and library flavors keep
      // the tables: a debugger and an app linking the archive may unwind
      // through them. So does the exception ABI's own unwinder and the Node
      // island diagnostic report's backtrace (unwind-units.mjs), on every
      // flavor. Other Linux architectures keep the tables because their
      // unwinder (libgcc's forced unwind) needs an FDE on every frame
      // between a throw and its handler; the x86-64 custom unwinder walks
      // past a frame without one.
      const dropUnwindTables =
        (flavor === "release" || flavor === "speed") && packStripsUnwindTables(matrix.target);
      const unwindTables = !dropUnwindTables;
      // Zig emits DWARF by default, including descriptions of functions
      // removed by section GC. Release packs must opt out explicitly.
      // Zig keeps frame pointers by default; Linux release (and speed) units
      // drop them, which measurably speeds the small hot runtime leaves.
      // Dev flavors keep frame pointers.
      const debugFlags =
        flavor.endsWith("release") || flavor === "speed"
          ? [
              "-g0",
              ...(flavor === "speed" ? speedRuntimeAlignment : []),
              ...(config.platform === "linux"
                ? [config.target.architecture === "arm64" ? "-fno-omit-frame-pointer" : "-fomit-frame-pointer"]
                : []),
            ]
          : [];
      const rawUnits = flavorSpec.runtime_units ?? matrix.runtime_units;
      const unitsOut = rawUnits.map((unit) => ({
        source: unit.source,
        predicate: unit.predicate,
        variants: new Array(unit.variants.length),
      }));
      const profileSlots = [];
      flavorStates.push({ flavor, flavorSpec, unitsOut, profileSlots });
      for (let unitIdx = 0; unitIdx < rawUnits.length; unitIdx++) {
        const unit = rawUnits[unitIdx];
        const unitKeepsUnwind = keepsUnwindTable(unit.source);
        const unitUnwindTables = unwindTables || unitKeepsUnwind;
        const unitDropUnwindTables = dropUnwindTables && !unitKeepsUnwind;
        // The vendor include roots each unit compiles against, from the
        // table the relocated-header check reads too.
        const includeFlags = [];
        for (const key of unitVendorIncludes(unit.source)) {
          const dirs =
            key === "quickjs"
              ? [quickjs]
              : key === "mbedtls"
                ? [join(mbedtls, "include")]
                : key === "zlib"
                  ? [zlib]
                  : key === "brotli"
                    ? [join(brotli, "include")]
                    : key === "zstd"
                      ? [zstd]
                      : key === "sqlite"
                        ? [sqlite]
                        : key === "icu"
                          ? [
                              // ICU's C API headers come straight from
                              // the fetched release: the core ones in
                              // source/common/unicode/*.h, the format
                              // ones (udat.h, unumberformatter.h) in
                              // source/i18n/unicode/*.h.
                              join(resolvedIcuRoot, "source", "common"),
                              join(resolvedIcuRoot, "source", "i18n"),
                            ]
                          : (() => {
                              throw new Error(`unknown vendor include root ${key}`);
                            })();
          for (const dir of dirs) includeFlags.push("-I", dir);
        }
        for (let variantIdx = 0; variantIdx < unit.variants.length; variantIdx++) {
          const baseVariant = unit.variants[variantIdx];
          const variant = {
            ...baseVariant,
            defines: [
              ...(flavorSpec.defines ?? []),
              ...(systemOnlyData ? ["SCR_INTL_SYSTEM_DATA"] : []),
              ...(icuFromSystem ? ["SCR_INTL_ICU_SYSTEM_LIBRARY"] : []),
              ...baseVariant.defines,
            ],
          };
          const unitSource = variant.source ?? unit.source;
          const output = join(
            stagedOutputRoot,
            flavor,
            "runtime",
            variant.id,
            unit.source.replace(/\.c$/, ".o"),
          );
          // Worker variants link only into executables, whose own TLS block
          // holds every runtime thread-local: on ELF the initial-exec model
          // makes each access one %fs-relative load, where the default
          // general-dynamic model compiles to a __tls_get_addr call (the
          // linker relaxes the call away, but the callers already spilled
          // their registers around it).
          const tlsFlags =
            variant.defines.includes("SCR_WORKERS") && matrix.target.object_format === "elf"
              ? ["-ftls-model=initial-exec"]
              : [];
          const unitFlags = [
            ...commonFlags,
            flavorCompileLevel,
            ...debugFlags,
            ...variant.defines.map((define) => `-D${define}`),
            // Debug flavors keep the process stack budget for their fibers.
            // Their bodies are unoptimized, their frames larger, and every
            // async body stays a fiber (a stackless body needs the
            // optimized form), so a top-level-await module's synchronous
            // import graph still evaluates on a fiber and needs the depth
            // Node's main stack gives it.
            ...(flavorCompileLevel === "-O0" ? ["-DSCR_FIBER_STACK=(8*1024*1024)"] : []),
            ...tlsFlags,
            ...includeFlags,
            // Zero-initialized small locals and, on Linux, stack-clash probes.
            ...runtimeHardeningFlags(config, {
              optimized: flavorCompileLevel !== "-O0",
              ...hardeningSupport,
            }),
          ];
          const profileSlot = profileSlots.length;
          profileSlots.push(undefined);
          runtimeCompileJobs.push({
            flavor,
            unit,
            unitSource,
            variant,
            output,
            unitFlags,
            unitUnwindTables,
            unitDropUnwindTables,
            unitsOut,
            unitIdx,
            variantIdx,
            profileSlots,
            profileSlot,
          });
        }
      }
    }
    await parallel(runtimeCompileJobs, async (job) => {
      if (job.flavor === "speed") await mkdir(dirname(job.output), { recursive: true });
      let unitBuild = false;
      if (
        job.flavor === "speed" &&
        (unitBuild = await buildRuntimeUnit({
          helper: unitHelper,
          compileBitcode: (optimized) =>
            run(compiler, [
              ...compilerArgs,
              ...sourcePathFlags,
              ...(job.unitUnwindTables ? unwindTailFlags : []),
              ...job.unitFlags,
              "-g0",
              ...(unitProfiles ? ["-Xclang", "-disable-llvm-passes"] : []),
              "-emit-llvm",
              "-c",
              join(runtimeSrc, job.unitSource),
              "-o",
              optimized,
            ]),
          helperArgs: !unitProfiles
            ? []
            : speedProfile === null ||
                (speedProfile.unpack && unprofiledUnits.has(job.unit.source))
              ? ["--opt-level", "3"]
              : speedProfile.args,
          object: job.output,
          triple: matrix.target.llvm_triple,
          tag: job.unit.source.replace(/\.c$/, ""),
          sections:
            matrix.executable_section_elimination.compile_flags.includes("-ffunction-sections"),
        }))
      ) {
        if (job.unitUnwindTables) await endUnwindTable(job.output);
        else await stripUnwindTables(job.output);
        if (unitBuild.profile !== undefined) job.profileSlots[job.profileSlot] = unitBuild.profile;
        for (const name of unitBuild.functions ?? []) profiledFunctions.add(name);
      } else {
        await compile(
          join(runtimeSrc, job.unitSource),
          job.output,
          job.unitFlags,
          job.unitUnwindTables,
        );
        if (job.unitDropUnwindTables) await stripUnwindTables(job.output);
      }
      job.unitsOut[job.unitIdx].variants[job.variantIdx] = {
        id: job.variant.id,
        when: job.variant.when,
        defines: job.variant.defines,
        path: artifactPath(job.output),
        sha256: await sha256(job.output),
        size: (await stat(job.output)).size,
      };
    });
    for (const { flavor, flavorSpec, unitsOut, profileSlots } of flavorStates) {
      const profileMatches = profileSlots.filter((entry) => entry !== undefined);
      flavors[flavor] = {
        optimization: flavorSpec.optimization,
        runtime_units: unitsOut,
        // How the committed runtime profile matched the units it guided
        // (scripts/refresh-runtime-profile.mjs refreshes it).
        ...(profileMatches.length === 0
          ? {}
          : { runtime_profile: profileMatchSummary(profileMatches) }),
      };
    }
    const mbedtlsSources = (await readdir(join(mbedtls, "library")))
      .filter((name) => !name.startsWith(".") && name.endsWith(".c"))
      .sort();
    const brotliSources = (
      await Promise.all(
        ["common", "dec", "enc"].map(async (dir) =>
          (await readdir(join(brotli, dir)))
            .filter((name) => !name.startsWith(".") && name.endsWith(".c"))
            .map((name) => `${dir}/${name}`),
        ),
      )
    )
      .flat()
      .sort();
    // Vendor sources inherit the target's runtime defines too: WASI exposes
    // some declarations (`clock_gettime` among them) only when its emulation
    // ABIs are selected.
    const vendorTarget = [
      ...config.targetArgs,
      ...(config.compilerFlags ?? []),
      ...RUNTIME_COMPILE_FLAGS,
      ...noAddrsigFlags,
      "-g0",
      ...codeAlignment,
      ...(config.runtimeDefines ?? []).map((define) => `-D${define}`),
    ];
    // zlib, brotli, zstd and mbedtls parse untrusted input and get every
    // protection; libregexp keeps its flags (see hardening.mjs).
    const vendorHardening = runtimeHardeningFlags(config, {
      optimized: true,
      vendor: true,
      ...hardeningSupport,
    });
    const requestedArchives = new Set(matrix.archives.map((entry) => entry.id));
    // Flatten every vendor archive's C/C++ compile units into one shared
    // all-core queue so single-TU heavyweights (sqlite3.c, mlkem 3 levels)
    // run alongside zlib/brotli/zstd/icu/mbedtls with zero 1-core tails.
    const buildAllVendorArchives = async () => {
      if (config.vendorArchives === false) return [];
      const plans = [];
      const compileTasks = [];
      const addStandardArchive = (id, sources, sourceRoot, flags) => {
        process.stdout.write(`building ${packageManifest.name} ${id} archive\n`);
        const root = join(stagedOutputRoot, "vendor", id);
        const objectRoot = join(root, "objects");
        const objects = sources.map((source) => join(objectRoot, objectName(source)));
        for (let i = 0; i < sources.length; i++) {
          const source = sources[i];
          const output = objects[i];
          const effectiveFlags = unalignedVendorSources.has(source)
            ? flags.filter((flag) => !codeAlignment.includes(flag))
            : flags;
          compileTasks.push(() => compile(join(sourceRoot, source), output, effectiveFlags));
        }
        plans.push({ id, root, objectRoot, objects });
      };
      // Schedule sqlite first in the flat queue because sqlite3.c is the
      // longest single-TU compile — starting it at t=0 avoids tail latency.
      if (requestedArchives.has("sqlite")) {
        addStandardArchive("sqlite", sqliteBuild.sources, sqlite, [
          ...vendorTarget,
          "-std=c11",
          // Node builds the amalgamation at -O2.
          "-O2",
          ...sqliteBuild.defines.map((define) => `-D${define}`),
          ...sqliteBuild.compileFlags,
          ...vendorHardening,
          "-I",
          sqlite,
        ]);
      }
      if (requestedArchives.has("libregexp")) {
        addStandardArchive("libregexp", lreSources, quickjs, [
          ...vendorTarget,
          // Section elimination keeps only the libunicode tables a
          // program reaches: the URL host parser's NFC links the
          // normalization tables without the regex property ones.
          ...matrix.executable_section_elimination.compile_flags,
          "-std=c11",
          "-Os",
          // scriptc's lre_check_timeout always answers 0, so the
          // per-opcode poll in lre_exec only costs a decrement.
          // The standalone harnesses keep it for their deadlines.
          "-DSCR_LRE_NO_TIMEOUT=1",
          "-I",
          quickjs,
        ]);
      }
      if (requestedArchives.has("zlib")) {
        addStandardArchive("zlib", zlibBuild.sources, zlib, [
          ...vendorTarget,
          "-std=c11",
          "-O3",
          ...zlibBuild.defines.map((define) => `-D${define}`),
          "-I",
          zlib,
          ...vendorHardening,
        ]);
      }
      if (requestedArchives.has("brotli")) {
        addStandardArchive("brotli", brotliSources, brotli, [
          ...vendorTarget,
          "-std=c11",
          "-Os",
          "-I",
          join(brotli, "include"),
          ...vendorHardening,
        ]);
      }
      if (requestedArchives.has("zstd")) {
        addStandardArchive("zstd", zstdBuild.sources, zstd, [
          ...vendorTarget,
          "-std=c11",
          "-O3",
          ...zstdBuild.defines.map((define) => `-D${define}`),
          ...zstdBuild.compileFlags,
          ...vendorHardening,
          ...codeAlignment,
          "-I",
          zstd,
        ]);
      }
      if (requestedArchives.has("icu")) {
        process.stdout.write(`building ${packageManifest.name} icu archive\n`);
        const icu = join(resolvedIcuRoot ?? (await icuSourceRoot()), "source");
        const root = join(stagedOutputRoot, "vendor", "icu");
        const objectRoot = join(root, "objects");
        const libDir = await zigLibDir();
        const cxx = ["zig", "c++", ...(config.zigTargetArgs ?? config.targetArgs)];
        const optimize = ["-Os"];
        const commonCxxFlags = [
          "-std=c++17",
          ...optimize,
          "-fno-exceptions",
          ...(matrix.target.object_format === "elf" ? ["-fno-addrsig"] : []),
          "-ffunction-sections",
          "-fdata-sections",
        ];
        const icuSystemIncludes = async () => {
          if (!matrix.target.llvm_triple.includes("-apple-")) return [];
          const sdk =
            process.env.SDKROOT ??
            (await run("xcrun", ["--show-sdk-path"], { encoding: "utf8" })).stdout.trim();
          return ["-idirafter", join(sdk, "usr", "include")];
        };
        const icuFlags = [
          ...commonCxxFlags,
          "-DU_STATIC_IMPLEMENTATION",
          "-DU_ATTRIBUTE_DEPRECATED=",
          "-DNDEBUG",
          "-Wno-deprecated-declarations",
          "-I",
          join(icu, "common"),
          "-I",
          join(icu, "i18n"),
          ...(await icuSystemIncludes()),
        ];
        const cxxLibraryFlags = [
          "-std=c++23",
          ...optimize,
          "-fno-exceptions",
          ...(matrix.target.object_format === "elf" ? ["-fno-addrsig"] : []),
          "-ffunction-sections",
          "-fdata-sections",
          "-I",
          join(libDir, "libcxx", "include"),
          "-I",
          join(libDir, "libcxx", "src"),
          "-I",
          join(libDir, "libcxx", "libc"),
          "-I",
          join(libDir, "libcxxabi", "include"),
          "-D_LIBCPP_BUILDING_LIBRARY",
          "-D_LIBCXXABI_BUILDING_LIBRARY",
          "-DLIBCXX_BUILDING_LIBCXXABI",
          "-Wno-unknown-warning-option",
        ];
        const cxxLibraryUnits = async (subdirectory, memberPrefix, skip) => {
          const sources = (await readdir(join(libDir, subdirectory, "src")))
            .filter((name) => name.endsWith(".cpp") && !skip.has(name))
            .sort();
          return sources.map((source) => ({
            path: join(libDir, subdirectory, "src", source),
            member: `${memberPrefix}${source}`,
            flags: cxxLibraryFlags,
          }));
        };
        const icuUnits = [
          ...icuSourceList(await readFile(join(icu, "common", "sources.txt"), "utf8")).map(
            (source) => ({
              path: join(icu, "common", source),
              member: `common-${source}`,
              flags: icuFlags,
              define: "U_COMMON_IMPLEMENTATION",
            }),
          ),
          {
            path: join(icu, "stubdata", "stubdata.cpp"),
            member: "stubdata-stubdata.cpp",
            flags: icuFlags,
            define: "U_COMMON_IMPLEMENTATION",
          },
          ...icuSourceList(await readFile(join(icu, "i18n", "sources.txt"), "utf8")).map(
            (source) => ({
              path: join(icu, "i18n", source),
              member: `i18n-${source}`,
              flags: icuFlags,
              define: "U_I18N_IMPLEMENTATION",
            }),
          ),
          ...(await cxxLibraryUnits("libcxx", "cxx-libcxx-", new Set())),
          ...(await cxxLibraryUnits("libcxxabi", "cxx-libcxxabi-", new Set(["cxa_personality.cpp"]))),
        ];
        const objects = icuUnits.map((unit) => join(objectRoot, unit.member.replace(/\.cpp$/, ".o")));
        for (let i = 0; i < icuUnits.length; i++) {
          const unit = icuUnits[i];
          const output = objects[i];
          compileTasks.push(async () => {
            await mkdir(dirname(output), { recursive: true });
            await run(cxx[0], [
              ...cxx.slice(1),
              ...sourcePathFlags,
              ...unwindTailFlags,
              ...unit.flags,
              ...(unit.define === undefined ? [] : [`-D${unit.define}`]),
              "-g0",
              "-c",
              unit.path,
              "-o",
              output,
            ]);
            await endUnwindTable(output);
          });
        }
        plans.push({ id: "icu", root, objectRoot, objects });
      }
      if (requestedArchives.has("mlkem")) {
        process.stdout.write(`building ${packageManifest.name} mlkem archive\n`);
        const root = join(stagedOutputRoot, "vendor", "mlkem");
        const objectRoot = join(root, "objects");
        const flags = [
          ...vendorTarget,
          "-std=c11",
          "-O2",
          "-I",
          mlkem,
          "-I",
          join(mlkem, "src"),
          ...vendorHardening,
        ];
        const levels = [
          { set: 512, name: "mlkem512", define: "MLK_CONFIG_MULTILEVEL_NO_SHARED" },
          { set: 768, name: "mlkem768", define: "MLK_CONFIG_MULTILEVEL_WITH_SHARED" },
          { set: 1024, name: "mlkem1024", define: "MLK_CONFIG_MULTILEVEL_NO_SHARED" },
        ];
        const objects = levels.map((level) => join(objectRoot, `${level.name}.o`));
        for (let i = 0; i < levels.length; i++) {
          const level = levels[i];
          const output = objects[i];
          compileTasks.push(() =>
            compile(join(mlkem, "mlkem_native.c"), output, [
              ...flags,
              `-DMLK_CONFIG_PARAMETER_SET=${level.set}`,
              "-DMLK_CONFIG_MULTILEVEL_BUILD",
              `-D${level.define}`,
            ]),
          );
        }
        plans.push({ id: "mlkem", root, objectRoot, objects });
      }
      if (requestedArchives.has("mbedtls")) {
        addStandardArchive("mbedtls", mbedtlsSources, join(mbedtls, "library"), [
          ...vendorTarget,
          "-std=c11",
          "-Os",
          "-I",
          join(mbedtls, "include"),
          "-I",
          join(mbedtls, "library"),
          ...vendorHardening,
        ]);
      }
      await parallel(compileTasks, (task) => task());
      const builtById = new Map();
      await parallel(plans, async ({ id, root, objectRoot, objects }) => {
        const output = join(root, `libscriptc-${id}.a`);
        await createDeterministicArchive(archiver, output, objects, archiverArgs);
        await rm(objectRoot, { recursive: true, force: true });
        builtById.set(id, {
          id,
          path: artifactPath(output),
          sha256: await sha256(output),
          size: (await stat(output)).size,
        });
      });
      // Preserve the exact deterministic manifest archive order.
      const manifestOrder = [
        "libregexp",
        "zlib",
        "brotli",
        "zstd",
        "sqlite",
        "icu",
        "mlkem",
        "mbedtls",
      ];
      return manifestOrder.filter((id) => builtById.has(id)).map((id) => builtById.get(id));
    };
    const archives = await buildAllVendorArchives();
    // ICU's data is a RUN-time input, not a link input: the executable loads
    // icudt78l.dat from beside itself (or ICU_DATA). `data` tells the
    // compiler where the pack keeps it, so every Intl build installs it
    // beside the binary it links. The pack's copy leaves out the categories
    // no Intl form reads (ICU_DATA_DROPPED in icu-inputs.mjs). A pack that
    // takes ICU from the system ships it even though it links no ICU object:
    // the library's own data is a different release.
    const data = [];
    // S mode ships no data: the manifest carries no data entry at all.
    if (hasIcu && !systemOnlyData) {
      process.stdout.write(`building ${packageManifest.name} icu data\n`);
      const source = await ensurePackIcuData(
        join(repoRoot, "node_modules", ".cache", "scriptc-icu-data"),
      );
      const destination = join(stagedOutputRoot, "icu", ICU_DATA_FILE);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(source, destination);
      data.push({
        path: artifactPath(destination),
        sha256: await sha256(destination),
        size: (await stat(destination)).size,
      });
    }
    // A sanitized build (`--sanitize` in the native compiler) compiles the
    // runtime units from @scriptc/runtime's sources, and scr_intl.c includes
    // ICU's C API headers, which that package does not carry. The pack ships
    // the ICU headers scr_intl.c includes, as the compiler's dependency scan
    // lists them, under one include root beside the archive.
    const headers = [];
    if (hasIcu) {
      const icu = join(await icuSourceRoot(), "source");
      const icuHeaderDirs = [join(icu, "common", "unicode"), join(icu, "i18n", "unicode")];
      const scan = await run(compiler, [
        ...compilerArgs,
        ...commonFlags,
        "-I",
        join(icu, "common"),
        "-I",
        join(icu, "i18n"),
        "-MM",
        join(runtimeSrc, "scr_intl.c"),
      ]);
      const included = scan.stdout
        .replaceAll("\\\n", " ")
        .split(/\s+/)
        .filter((path) => icuHeaderDirs.includes(dirname(path)))
        .sort((a, b) => basename(a).localeCompare(basename(b)));
      if (included.length === 0) throw new Error("scr_intl.c includes no ICU header");
      const includeRoot = join(stagedOutputRoot, "vendor", "icu", "include", "unicode");
      await mkdir(includeRoot, { recursive: true });
      for (const source of included) {
        const destination = join(includeRoot, basename(source));
        if (existsSync(destination))
          throw new Error(`two ICU headers are named ${basename(source)}`);
        await copyFile(source, destination);
        headers.push({
          path: artifactPath(destination),
          sha256: await sha256(destination),
          size: (await stat(destination)).size,
        });
      }
    }
    await assertArtifactsExcludeStrings(
      stagedOutputRoot,
      runtimeForbiddenStrings(config.forbiddenArtifactStrings),
    );
    if (unwindTailFlags.length > 0) {
      for (const [flavor] of flavorPlan) {
        // Release and speed drop the table everywhere except the units that
        // unwind on purpose (unwind-units.mjs); dev and library keep it on
        // every object.
        const shouldCheck =
          flavor === "release" || flavor === "speed"
            ? (rel) => objectKeepsUnwindTable(rel)
            : () => true;
        await assertUnwindTails(join(stagedOutputRoot, flavor), shouldCheck);
      }
    }
    const archiveSpecs = new Map(matrix.archives.map((entry) => [entry.id, entry]));
    const licensed = [
      [join(runtimeRoot, "LICENSE"), "artifacts/licenses/scriptc-runtime.txt", "Apache-2.0"],
      [join(quickjs, "LICENSE"), "artifacts/licenses/quickjs-ng.txt", "MIT"],
      [join(vendorRoot, "ryu", "LICENSE-Boost"), "artifacts/licenses/ryu.txt", "BSL-1.0"],
      [
        join(vendorRoot, "v8-number-radix", "LICENSE"),
        "artifacts/licenses/v8-number-radix.txt",
        "BSD-3-Clause",
      ],
      [
        join(vendorRoot, "v8-ieee754", "LICENSE"),
        "artifacts/licenses/v8-ieee754.txt",
        "BSD-3-Clause",
      ],
      [join(zlib, "LICENSE"), "artifacts/licenses/zlib.txt", "Zlib"],
      [join(zlib, "LICENSE.chromium"), "artifacts/licenses/zlib-chromium.txt", "BSD-3-Clause"],
      [join(vendorRoot, "brotli", "LICENSE"), "artifacts/licenses/brotli.txt", "MIT"],
      [join(vendorRoot, "zstd", "LICENSE"), "artifacts/licenses/zstd.txt", "BSD-3-Clause"],
      [join(mbedtls, "LICENSE"), "artifacts/licenses/mbedtls.txt", "Apache-2.0"],
      [join(mlkem, "LICENSE"), "artifacts/licenses/mlkem.txt", "Apache-2.0"],
      [join(sqlite, "NOTICE"), "artifacts/licenses/sqlite.txt", "Public-Domain"],
      // ICU's terms cover both the sources and the data file it ships; only a
      // pack that ships them carries its license.
      ...(hasIcu
        ? [[join(await icuSourceRoot(), "LICENSE"), "artifacts/licenses/icu.txt", "Unicode-3.0"]]
        : []),
    ];
    licensed.push([
      join(vendorRoot, "unicode", "LICENSE"),
      "artifacts/licenses/unicode.txt",
      "Unicode-3.0",
    ]);
    await Promise.all(
      licensed.map(async ([source, destination]) => {
        const output = join(buildRoot, destination);
        await mkdir(dirname(output), { recursive: true });
        await copyFile(source, output);
      }),
    );
    await shareIdenticalArtifacts(flavors, buildRoot);
    const manifest = {
      schema: "scriptc.runtime-pack.v1",
      format: 1,
      package: packageManifest.name,
      version: packageManifest.version,
      built_from: packProvenance(repoRoot),
      target: matrix.target,
      runtime_abi: { version: 56, marker: "scr_runtime_abi_v56" },
      compiler: {
        command: compiler,
        identity: compilerVersion,
        target: matrix.target.llvm_triple,
        ...(unitHelper === null ? {} : { speed_codegen: unitHelper.identity }),
      },
      macros: {
        executable: [
          "SCR_TEXT_DECODER_LEGACY",
          "SCR_WARNING_REPLACE",
          "SCR_STREAM_WRITE_ERRORS",
          "SCR_FS_STREAM_SIGNAL",
          "SCR_HANDLE_CLASSES",
          "SCR_WEB_BODIES",
          "SCR_YIN",
          "SCR_CHILD_ERR_FIELDS",
          "SCR_CHILD_STREAM_FLOW",
          "SCR_TTY_COLORS",
          "SCR_NODE_ISLANDS",
          "SCR_NODE_ISLAND_STDIO",
        ],
        excluded: ["SCR_RC_AUDIT", "SCR_ASAN_FIBERS"],
        sanitizer: "external-toolchain-required",
      },
      flavors,
      archives: archives.map((entry) => ({
        ...entry,
        predicate: archiveSpecs.get(entry.id).predicate,
      })),
      ...(data.length === 0 ? {} : { data }),
      ...(headers.length === 0 ? {} : { headers }),
      system_libraries: matrix.system_libraries,
      licenses: licensed.map(([, path, license]) => ({ path, license })),
    };
    assertPackIcu(packageManifest.name, {
      config,
      flavors,
      archives: manifest.archives,
      data: manifest.data ?? [],
      systemOnlyData,
    });
    await writeFile(stagedManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const suffix = `${process.pid}-${Math.random().toString(36).slice(2)}`;
    await installRuntimePack({
      outputRoot,
      manifestPath,
      stagedOutputRoot,
      stagedManifestPath,
      backupRoot: join(packageRoot, `.runtime-pack-artifacts-backup-${suffix}`),
      backupManifestPath: join(packageRoot, `.runtime-pack-manifest-backup-${suffix}`),
    });
    if (process.env.SCRIPTC_RUNTIME_PROFILE_FUNCTIONS !== undefined)
      await writeFile(
        process.env.SCRIPTC_RUNTIME_PROFILE_FUNCTIONS,
        [...profiledFunctions]
          .sort()
          .map((name) => `${name}\n`)
          .join(""),
      );
    process.stdout.write(
      `built ${packageManifest.name}@${packageManifest.version}: ${Object.keys(flavors).length} flavors, ${archives.length} vendor archives\n`,
    );
  } finally {
    await rm(buildRoot, { recursive: true, force: true });
  }
}
await withBuildLock(join(packageRoot, ".runtime-pack-build.lock"), build);
