import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  emitNativeArtifact,
  nativeProgramOptimizationLevel,
  optimizeNativeIr,
  writeLlvmSource,
  NativeCodegenError,
  validateNativeCodegenVersion,
} from "./native-codegen.js";
import {
  cgroupReclaimableBytes,
  failureText,
  generatedDispatchOptFor,
  nativeBuildPartitions,
  nativeCodegenAvailableBytes,
  nativeCodegenJobs,
  nativeCodegenThreadsFromEnv,
  nativeHelperFailureMessage,
  nativePartitionPaths,
  nativeProgramPartitions,
} from "./native-codegen-core.js";
import { nativeCodegenDiag } from "../diagnostics/diagnostic.js";
import { nativeArtifactDependenciesStillMatch } from "./native-toolchain.js";
import {
  IOS_ARM64_TARGET,
  IOS_SIMULATOR_ARM64_TARGET,
  LINUX_ARM64_GNU_TARGET,
  LINUX_X64_GNU_TARGET,
  MACOS_ARM64_TARGET,
  WASM32_WASI_TARGET,
} from "./targets.js";
import { compilerReleaseVersion } from "../library/sidecar.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fakePackage(
  options: {
    protocol?: string;
    packageVersion?: string;
    emitFailure?: boolean;
    emitExitStatus?: number;
    emitSignal?: string;
    emitStderr?: string;
    emptyOutput?: boolean;
    missingOutput?: boolean;
    changePackageDuringEmit?: boolean;
    profileReport?: string;
    features?: string[];
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "scriptc-native-helper-test-"));
  dirs.push(root);
  const packageJson = join(root, "package.json");
  const bin = join(root, "bin", "scriptc-llvm-codegen");
  const log = join(root, "calls.log");
  await mkdir(join(root, "bin"));
  await writeFile(packageJson, JSON.stringify({ name: MACOS_ARM64_TARGET.helperPackage }));
  const version = JSON.stringify({
    ok: true,
    protocol_version: options.protocol ?? "1",
    scriptc_package_version: options.packageVersion ?? compilerReleaseVersion(),
    llvm_version: "23.1.3",
    host_triple: "arm64-apple-darwin24.0.0",
    targets: ["AArch64"],
    supported_targets: [MACOS_ARM64_TARGET.llvmTriple],
    default_target: MACOS_ARM64_TARGET.llvmTriple,
    data_layout: MACOS_ARM64_TARGET.dataLayout,
    ...(options.features === undefined ? {} : { features: options.features }),
  });
  await writeFile(
    bin,
    `#!/bin/sh
if [ "$1" = version ]; then
  printf '%s\\n' '${version}'
  exit 0
fi
printf '%s\\n' "$*" >> '${log}'
output=''
outputs=''
input=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = --output ]; then output="$2"; outputs="$outputs $2"; shift 2; continue; fi
  if [ "$1" = --input ]; then input="$2"; shift 2; continue; fi
  shift
done
${options.changePackageDuringEmit === true ? `printf '\\n' >> '${packageJson}'` : ""}
${
  options.emitExitStatus !== undefined
    ? `exit ${options.emitExitStatus}`
    : options.emitSignal !== undefined
      ? `kill -${options.emitSignal} $$`
      : options.emitStderr !== undefined
        ? `printf '%s\\n' '${options.emitStderr}' >&2; exit 1`
        : options.emitFailure === true
          ? 'printf \'%s\\n\' \'{"ok":false,"code":"verification_failed","message":"bad module"}\' >&2; exit 1'
          : options.emptyOutput === true
            ? ': > "$output"'
            : options.missingOutput === true
              ? ":"
              : 'for each in $outputs; do cp "$input" "$each"; done'
}
${options.profileReport === undefined ? "" : `printf '%s\\n' '${options.profileReport}'`}
`,
  );
  await chmod(bin, 0o755);
  return { packageJson, bin, log, root };
}

function request(
  root: string,
  packageJson: string,
  output = join(root, "program.o"),
  target = MACOS_ARM64_TARGET,
) {
  return {
    outputPath: output,
    llvm: "define i32 @answer() { ret i32 42 }\n",
    outputKind: "obj" as const,
    sourcePath: "/source/app.ts",
    target,
    helperHost: { platform: "darwin" as const, arch: "arm64" },
    resolvePackageJson: () => packageJson,
    cacheRoot: join(root, "cache"),
  };
}

test("the release posture asks for the light dispatch level", () => {
  expect(generatedDispatchOptFor(undefined)).toBe("light");
  expect(generatedDispatchOptFor("release")).toBe("light");
  expect(generatedDispatchOptFor("dev")).toBeUndefined();
  expect(generatedDispatchOptFor("speed")).toBeUndefined();
});

test("a dispatch level reaches a helper that advertises it and keys the cache", async () => {
  const pkg = await fakePackage({ features: ["dispatch-opt"] });
  await emitNativeArtifact({
    ...request(pkg.root, pkg.packageJson),
    dispatchOpt: generatedDispatchOptFor("release"),
  });
  expect(await readFile(pkg.log, "utf8")).toContain("--dispatch-opt light");

  // A speed build asks for no level: the option is absent, and the artifact
  // is not the release cache entry (the helper runs again).
  await emitNativeArtifact({
    ...request(pkg.root, pkg.packageJson, join(pkg.root, "speed.o")),
    dispatchOpt: generatedDispatchOptFor("speed"),
  });
  const calls = (await readFile(pkg.log, "utf8")).trim().split("\n");
  expect(calls).toHaveLength(2);
  expect(calls[1]).not.toContain("--dispatch-opt");
});

test("a speed build compiles program objects at -O3 and release keeps -O2", async () => {
  expect(nativeProgramOptimizationLevel(undefined)).toBe("2");
  expect(nativeProgramOptimizationLevel("release")).toBe("2");
  expect(nativeProgramOptimizationLevel("dev")).toBe("0");
  expect(nativeProgramOptimizationLevel("speed")).toBe("3");

  const pkg = await fakePackage();
  await emitNativeArtifact({
    ...request(pkg.root, pkg.packageJson),
    optimization: nativeProgramOptimizationLevel("release"),
  });
  await emitNativeArtifact({
    ...request(pkg.root, pkg.packageJson, join(pkg.root, "speed.o")),
    optimization: nativeProgramOptimizationLevel("speed"),
  });
  const calls = (await readFile(pkg.log, "utf8")).trim().split("\n");
  expect(calls).toHaveLength(2);
  expect(calls[0]).toContain("--opt-level 2");
  expect(calls[1]).toContain("--opt-level 3");
});

test("caps codegen lanes by the memory available", () => {
  const bytes = 512 * 1024 * 1024;
  // A lane parses and optimizes one of the module's 64 partitions and may
  // hold 16 times its 8 MB, or the 192 MB floor: 2 GB gives every thread a
  // lane; dividing by the thread count instead would model 64 MB lanes and
  // run a fraction of them.
  expect(nativeCodegenJobs(bytes, 64, { availableBytes: 64 * 2 ** 30, parallelism: 8 })).toBe(8);
  expect(nativeCodegenJobs(bytes, 64, { availableBytes: 2 * 2 ** 30, parallelism: 8 })).toBe(8);
  // A few large partitions peak higher: two 256 MB partitions are 4 GB lanes,
  // so a smaller host gives the build fewer of them.
  expect(nativeCodegenJobs(bytes, 2, { availableBytes: 8 * 2 ** 30, parallelism: 8 })).toBe(1);
  expect(nativeCodegenJobs(bytes, 2, { availableBytes: 16 * 2 ** 30, parallelism: 8 })).toBe(3);
  expect(nativeCodegenJobs(bytes, 2, { availableBytes: 64 * 2 ** 30, parallelism: 8 })).toBe(8);
  // An unoptimized build's lanes peak lower, and one partition compiles alone.
  expect(
    nativeCodegenJobs(bytes, 2, {
      availableBytes: 8 * 2 ** 30,
      parallelism: 8,
      unoptimized: true,
    }),
  ).toBe(2);
  expect(nativeCodegenJobs(bytes, 1, { availableBytes: 64 * 2 ** 30, parallelism: 8 })).toBe(1);
});

test("measures macOS memory by its physical memory", () => {
  // macOS reports only free and inactive pages as available.
  expect(nativeCodegenAvailableBytes(2 * 2 ** 30, 16 * 2 ** 30, "darwin")).toBe(16 * 2 ** 30);
  // A host that reports more than its physical memory keeps that report.
  expect(nativeCodegenAvailableBytes(32 * 2 ** 30, 16 * 2 ** 30, "darwin")).toBe(32 * 2 ** 30);
  // Other hosts keep what the process measured: Linux without page cache its
  // cgroup can reclaim, and any other platform.
  expect(
    nativeCodegenAvailableBytes(2 * 2 ** 30, 16 * 2 ** 30, "linux", { reclaimableBytes: 0 }),
  ).toBe(2 * 2 ** 30);
  expect(nativeCodegenAvailableBytes(2 * 2 ** 30, 16 * 2 ** 30, "win32")).toBe(2 * 2 ** 30);
});

test("counts the page cache a Linux cgroup can reclaim as available", () => {
  const GB = 2 ** 30;
  const measure = (measured: number, reclaimable: number, host: number) =>
    nativeCodegenAvailableBytes(measured, 16 * GB, "linux", {
      reclaimableBytes: reclaimable,
      hostAvailableBytes: host,
    });
  // A warm cache inside a limited cgroup: the measured number leaves out the
  // cache the kernel drops on demand, up to what the host has.
  expect(measure(0.25 * GB, 5.5 * GB, 7.75 * GB)).toBe(5.75 * GB);
  expect(measure(2 * GB, 9 * GB, 7.75 * GB)).toBe(7.75 * GB);
  // Never less than what was measured.
  expect(measure(8 * GB, 1 * GB, 7.75 * GB)).toBe(8 * GB);
});

test("reads the reclaimable page cache from the process's memory cgroup", () => {
  const MB = 1024 * 1024;
  const files = (entries: Record<string, string>) => (path: string) => entries[path];
  // cgroup v2: inactive file pages, less those dirty or under writeback.
  const v2 = files({
    "/proc/self/cgroup": "0::/sandbox/task\n",
    "/sys/fs/cgroup/sandbox/task/memory.stat": `anon ${8000 * MB}\nfile ${7000 * MB}\nactive_file ${2000 * MB}\ninactive_file ${5000 * MB}\nfile_dirty ${300 * MB}\nfile_writeback ${200 * MB}\n`,
  });
  expect(cgroupReclaimableBytes(v2)).toBe(4500 * MB);
  // A container whose own path is hidden reads the root's.
  const root = files({
    "/proc/self/cgroup": "0::/\n",
    "/sys/fs/cgroup/memory.stat": `inactive_file ${1000 * MB}\n`,
  });
  expect(cgroupReclaimableBytes(root)).toBe(1000 * MB);
  // cgroup v1 names its totals.
  const v1 = files({
    "/proc/self/cgroup": "12:cpu,cpuacct:/a\n7:memory:/build\n",
    "/sys/fs/cgroup/memory/build/memory.stat": `total_inactive_file ${3000 * MB}\ntotal_dirty ${500 * MB}\ntotal_writeback 0\n`,
  });
  expect(cgroupReclaimableBytes(v1)).toBe(2500 * MB);
  // A hybrid host lists the v2 hierarchy (0::) beside v1 controllers; its
  // memory is accounted by the v1 memory controller, whose stats count.
  const hybrid = files({
    "/proc/self/cgroup": "12:memory:/build\n4:cpu,cpuacct:/build\n0::/build\n",
    "/sys/fs/cgroup/memory/build/memory.stat": `total_inactive_file ${3000 * MB}\ntotal_dirty ${500 * MB}\n`,
  });
  expect(cgroupReclaimableBytes(hybrid)).toBe(2500 * MB);
  // A v1 memory controller whose stats cannot be read leaves the v2 hierarchy.
  const unreadableV1 = files({
    "/proc/self/cgroup": "12:memory:/build\n0::/build\n",
    "/sys/fs/cgroup/build/memory.stat": `inactive_file ${800 * MB}\n`,
  });
  expect(cgroupReclaimableBytes(unreadableV1)).toBe(800 * MB);
  // No cgroup, or files that cannot be read, reclaim nothing.
  expect(cgroupReclaimableBytes(files({}))).toBe(0);
  expect(cgroupReclaimableBytes(files({ "/proc/self/cgroup": "0::/x\n" }))).toBe(0);
  // More dirty than inactive pages is no negative reclaim.
  const dirty = files({
    "/proc/self/cgroup": "0::/x\n",
    "/sys/fs/cgroup/x/memory.stat": `inactive_file ${100 * MB}\nfile_dirty ${300 * MB}\n`,
  });
  expect(cgroupReclaimableBytes(dirty)).toBe(0);
});

test("reuses an artifact for the same module name from another directory", async () => {
  const pkg = await fakePackage();
  await emitNativeArtifact(request(pkg.root, pkg.packageJson));
  // A second app's copy of the same code has a different absolute path but
  // the same module source file name; only the directories differ, so the
  // artifact is the same.
  await emitNativeArtifact({ ...request(pkg.root, pkg.packageJson), sourcePath: "/other/app.ts" });
  const calls = (await readFile(pkg.log, "utf8")).trim().split("\n");
  expect(calls).toHaveLength(1);
});

test("does not reuse an artifact for the same module under another source name", async () => {
  const pkg = await fakePackage();
  await emitNativeArtifact(request(pkg.root, pkg.packageJson));
  // The source file name is the module's source name and prefixes its
  // local-function profile identities, so another name is another artifact.
  const other = join(pkg.root, "other.o");
  await emitNativeArtifact({
    ...request(pkg.root, pkg.packageJson, other),
    sourcePath: "/other/main.ts",
  });
  expect(await readFile(other, "utf8")).toContain("define i32 @answer");
  const calls = (await readFile(pkg.log, "utf8")).trim().split("\n");
  expect(calls).toHaveLength(2);
});

test("resolves the build host's platform helper", async () => {
  const pkg = await fakePackage();
  const output = join(pkg.root, "linux.o");
  await writeFile(pkg.packageJson, JSON.stringify({ name: LINUX_X64_GNU_TARGET.helperPackage }));
  await writeFile(
    pkg.bin,
    (await readFile(pkg.bin, "utf8"))
      .replaceAll(MACOS_ARM64_TARGET.llvmTriple, LINUX_X64_GNU_TARGET.helper.defaultTarget)
      .replaceAll(MACOS_ARM64_TARGET.dataLayout, LINUX_X64_GNU_TARGET.helper.defaultDataLayout)
      .replaceAll('"targets":["AArch64"]', '"targets":["X86"]')
      .replaceAll(
        `"supported_targets":["${MACOS_ARM64_TARGET.llvmTriple}"]`,
        `"supported_targets":["${LINUX_X64_GNU_TARGET.llvmTriple}"]`,
      ),
  );
  await emitNativeArtifact({
    ...request(pkg.root, pkg.packageJson, output, LINUX_X64_GNU_TARGET),
    helperHost: { platform: "linux", arch: "x64", linuxLibc: "gnu" },
  });
  expect(await readFile(output, "utf8")).toContain("define i32 @answer");
});

test("requires a portable target backend in addition to the host helper backend", async () => {
  const pkg = await fakePackage();
  await expect(
    emitNativeArtifact({
      ...request(pkg.root, pkg.packageJson, join(pkg.root, "program.wasm"), WASM32_WASI_TARGET),
      helperHost: { platform: "darwin", arch: "arm64" },
    }),
  ).rejects.toMatchObject({ diagnosticCode: "SC3003", detailCode: "version_mismatch" });
});

test("accepts a WASI-capable helper whose default host target differs", () => {
  const helper = WASM32_WASI_TARGET.hostHelpers?.["darwin-arm64"];
  if (!helper) throw new Error("missing darwin-arm64 WASI helper fixture");
  expect(
    validateNativeCodegenVersion(
      {
        ok: true,
        protocol_version: "1",
        scriptc_package_version: compilerReleaseVersion(),
        llvm_version: "23.1.3",
        host_triple: "arm64-apple-darwin25.0.0",
        targets: ["AArch64", "WebAssembly"],
        supported_targets: [helper.defaultTarget, WASM32_WASI_TARGET.llvmTriple],
        default_target: helper.defaultTarget,
        data_layout: helper.defaultDataLayout,
      },
      WASM32_WASI_TARGET,
      helper,
    ).targets,
  ).toContain("WebAssembly");
});

test("resolves a package helper, emits atomically, and caches by all native inputs", async () => {
  const pkg = await fakePackage();
  const first = join(pkg.root, "first.o");
  const second = join(pkg.root, "second.o");
  const firstArtifact = await emitNativeArtifact(request(pkg.root, pkg.packageJson, first));
  const secondArtifact = await emitNativeArtifact(request(pkg.root, pkg.packageJson, second));
  expect(await readFile(first, "utf8")).toContain("define i32 @answer");
  expect(await readFile(second)).toEqual(await readFile(first));
  const expectedMode = 0o666 & ~process.umask();
  expect((await stat(first)).mode & 0o777).toBe(expectedMode);
  expect((await stat(second)).mode & 0o777).toBe(expectedMode);
  expect((await readFile(pkg.log, "utf8")).trim().split("\n")).toHaveLength(1);
  expect(firstArtifact.dependencies.map((dependency) => dependency.path)).toEqual(
    [pkg.bin, pkg.packageJson].sort(),
  );
  expect(secondArtifact.dependencies).toEqual(firstArtifact.dependencies);
});

test("profiles reach the helper and key the native cache by their bytes", async () => {
  const pkg = await fakePackage();
  const base = request(pkg.root, pkg.packageJson, join(pkg.root, "plain.o"));
  await emitNativeArtifact(base);
  await emitNativeArtifact({
    ...base,
    outputPath: join(pkg.root, "instrumented.o"),
    profile: { generate: "/profiles/%p.profraw" },
  });
  const used = {
    ...base,
    outputPath: join(pkg.root, "used.o"),
    profile: {
      use: { path: "/profiles/a.profdata", digest: "a".repeat(64), contextSensitive: false },
    },
  };
  await emitNativeArtifact(used);
  await emitNativeArtifact({
    ...used,
    outputPath: join(pkg.root, "changed.o"),
    profile: {
      use: { path: "/profiles/a.profdata", digest: "b".repeat(64), contextSensitive: false },
    },
  });
  await emitNativeArtifact({ ...used, outputPath: join(pkg.root, "again.o") });
  const calls = (await readFile(pkg.log, "utf8")).trim().split("\n");
  expect(calls).toHaveLength(4);
  expect(calls[0]).not.toContain("--profile-");
  expect(calls[1]).toContain("--profile-generate /profiles/%p.profraw");
  expect(calls[2]).toContain("--profile-use /profiles/a.profdata");
});

test("block counts reach the helper, and a build that records them reuses no artifact", async () => {
  const pkg = await fakePackage();
  const use = { path: "/profiles/a.profdata", digest: "a".repeat(64), contextSensitive: false };
  const base = request(pkg.root, pkg.packageJson, join(pkg.root, "used.o"));
  await emitNativeArtifact({ ...base, profile: { use } });
  const blocks = { path: "/profiles/a.blocks", digest: "c".repeat(64) };
  const annotated = {
    ...base,
    outputPath: join(pkg.root, "blocks.o"),
    profile: { use: { ...use, blocks } },
  };
  await emitNativeArtifact(annotated);
  await emitNativeArtifact({ ...annotated, outputPath: join(pkg.root, "blocks-again.o") });
  const recording = {
    ...base,
    outputPath: join(pkg.root, "recorded.o"),
    profile: { use, recordBlocks: "/work/a.blocks" },
  };
  await emitNativeArtifact(recording);
  await emitNativeArtifact(recording);
  const calls = (await readFile(pkg.log, "utf8")).trim().split("\n");
  // The block counts key the cache; each recording build runs the helper.
  expect(calls).toHaveLength(4);
  expect(calls[1]).toContain(
    "--profile-use /profiles/a.profdata --profile-blocks /profiles/a.blocks",
  );
  expect(calls[2]).toContain("--record-profile-blocks /work/a.blocks");
  expect(calls[3]).toContain("--record-profile-blocks /work/a.blocks");
});

test("a cached artifact keeps the profile match of the build that produced it", async () => {
  const pkg = await fakePackage({
    profileReport:
      '{"ok":true,"profile":{"annotated":120,"mismatched":7,"missing":40,"unknown_partitions":0}}',
  });
  const used = {
    ...request(pkg.root, pkg.packageJson, join(pkg.root, "used.o")),
    profile: {
      use: { path: "/profiles/a.profdata", digest: "a".repeat(64), contextSensitive: false },
    },
  };
  // A helper that predates block-count files reports no recovered count.
  const match = { annotated: 120, mismatched: 7, missing: 40, recovered: 0, unknownPartitions: 0 };
  expect((await emitNativeArtifact(used)).profileMatch).toEqual(match);
  const again = await emitNativeArtifact({ ...used, outputPath: join(pkg.root, "again.o") });
  expect(again.profileMatch).toEqual(match);
  expect((await readFile(pkg.log, "utf8")).trim().split("\n")).toHaveLength(1);
  // Without the cached match, the cached partition's counts are unknown.
  const cache = join(pkg.root, "cache", "native-codegen-v1");
  const [shard] = await readdir(cache);
  for (const name of await readdir(join(cache, shard!)))
    if (name.includes(".profile-match")) await rm(join(cache, shard!, name));
  const unknown = await emitNativeArtifact({ ...used, outputPath: join(pkg.root, "unknown.o") });
  expect(unknown.profileMatch).toEqual({
    annotated: 0,
    mismatched: 0,
    missing: 0,
    recovered: 0,
    unknownPartitions: 1,
  });
  // Builds without a profile carry no match, from the helper or the cache.
  const plain = request(pkg.root, pkg.packageJson, join(pkg.root, "plain.o"));
  expect((await emitNativeArtifact(plain)).profileMatch).toBeUndefined();
  expect(
    (await emitNativeArtifact({ ...plain, outputPath: join(pkg.root, "plain-again.o") }))
      .profileMatch,
  ).toBeUndefined();
});

test("chunked LLVM input preserves emitted bytes and the native cache identity", async () => {
  const pkg = await fakePackage();
  const first = request(pkg.root, pkg.packageJson, join(pkg.root, "chunks.o"));
  const chunks = [first.llvm.slice(0, 17), first.llvm.slice(17, 23), first.llvm.slice(23)];
  await emitNativeArtifact({ ...first, llvm: chunks });
  const second = request(pkg.root, pkg.packageJson, join(pkg.root, "text.o"));
  await emitNativeArtifact(second);
  expect(await readFile(first.outputPath, "utf8")).toBe(first.llvm);
  expect(await readFile(second.outputPath)).toEqual(await readFile(first.outputPath));
  expect((await readFile(pkg.log, "utf8")).trim().split("\n")).toHaveLength(1);
});

test("returns the pre-emission helper snapshot when its package changes during emission", async () => {
  const pkg = await fakePackage({ changePackageDuringEmit: true });

  const artifact = await emitNativeArtifact(request(pkg.root, pkg.packageJson));

  expect(await readFile(join(pkg.root, "program.o"), "utf8")).toContain("define i32 @answer");
  expect(await nativeArtifactDependenciesStillMatch(artifact.dependencies)).toBe(false);
  expect(
    await stat(join(pkg.root, "cache", "native-codegen-v1")).then(
      () => true,
      () => false,
    ),
  ).toBe(false);
});

test("cache publication failures do not discard a valid requested artifact", async () => {
  const pkg = await fakePackage();
  const cacheRoot = join(pkg.root, "cache");
  const output = join(pkg.root, "uncached-success.o");
  await mkdir(cacheRoot, { mode: 0o700 });
  // Block creation of the cache family below an otherwise valid cache root.
  await writeFile(join(cacheRoot, "native-codegen-v1"), "not a directory\n");

  await emitNativeArtifact({
    ...request(pkg.root, pkg.packageJson, output),
    cacheRoot,
  });

  expect(await readFile(output, "utf8")).toContain("define i32 @answer");
  expect((await readFile(pkg.log, "utf8")).trim().split("\n")).toHaveLength(1);
});

test("reports a missing platform package as an actionable installation diagnostic", async () => {
  const root = await mkdtemp(join(tmpdir(), "scriptc-native-missing-test-"));
  dirs.push(root);
  await expect(
    emitNativeArtifact({
      ...request(root, join(root, "missing.json")),
      resolvePackageJson: () => {
        throw new Error("missing");
      },
    }),
  ).rejects.toMatchObject({
    diagnosticCode: "SC3003",
    detailCode: "missing_package",
    message: expect.stringContaining("optional dependencies"),
  });
});

test.skipIf(process.platform === "win32")(
  "repairs a writable helper binary installed without execute bits",
  async () => {
    const pkg = await fakePackage();
    await chmod(pkg.bin, 0o644);
    const output = join(pkg.root, "repaired.o");
    await emitNativeArtifact(request(pkg.root, pkg.packageJson, output));
    expect((await stat(pkg.bin)).mode & 0o111).not.toBe(0);
    expect(await readFile(output, "utf8")).toContain("define i32 @answer");
  },
);

test.skipIf(process.platform === "win32")(
  "reports an unreadable or read-only helper binary as an installation failure",
  async () => {
    for (const mode of [0o111, 0o444]) {
      const pkg = await fakePackage();
      await chmod(pkg.bin, mode);
      await expect(emitNativeArtifact(request(pkg.root, pkg.packageJson))).rejects.toMatchObject({
        diagnosticCode: "SC3003",
        detailCode: "unusable_binary",
        message: expect.stringContaining("reinstall scriptc"),
      });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "reports helper identity execution failures as installation failures",
  async () => {
    const pkg = await fakePackage();
    await writeFile(pkg.bin, "#!/definitely/missing/scriptc-interpreter\n");
    await chmod(pkg.bin, 0o755);
    await expect(emitNativeArtifact(request(pkg.root, pkg.packageJson))).rejects.toMatchObject({
      diagnosticCode: "SC3003",
      detailCode: "identity_probe_failed",
      message: expect.stringContaining("identity check"),
    });
  },
);

test("rejects protocol and package-version mismatches before emission", async () => {
  for (const options of [{ protocol: "99" }, { packageVersion: "9.9.9" }]) {
    const pkg = await fakePackage(options);
    await expect(emitNativeArtifact(request(pkg.root, pkg.packageJson))).rejects.toMatchObject({
      diagnosticCode: "SC3003",
      detailCode: "version_mismatch",
    });
  }
});

test("translates structured helper failures and preserves an existing output", async () => {
  const pkg = await fakePackage({ emitFailure: true });
  const output = join(pkg.root, "existing.o");
  await writeFile(output, "caller artifact\n");
  await expect(
    emitNativeArtifact(request(pkg.root, pkg.packageJson, output)),
  ).rejects.toMatchObject({
    diagnosticCode: "SC3004",
    detailCode: "verification_failed",
    message: expect.stringContaining("bad module"),
  });
  expect(await readFile(output, "utf8")).toBe("caller artifact\n");
});

test.skipIf(process.platform === "win32")(
  "reports the exit status of a helper that fails without a diagnostic",
  async () => {
    const pkg = await fakePackage({ emitExitStatus: 3 });
    await expect(emitNativeArtifact(request(pkg.root, pkg.packageJson))).rejects.toMatchObject({
      diagnosticCode: "SC3004",
      message: expect.stringContaining("exit status 3"),
    });
  },
);

test.skipIf(process.platform === "win32")(
  "reports the signal that ended a helper that printed nothing",
  async () => {
    const pkg = await fakePackage({ emitSignal: "SEGV" });
    await expect(emitNativeArtifact(request(pkg.root, pkg.packageJson))).rejects.toMatchObject({
      diagnosticCode: "SC3004",
      message: expect.stringContaining("signal SIGSEGV"),
    });
  },
);

test.skipIf(process.platform === "win32")(
  "reports what a helper printed when it ends without a diagnostic",
  async () => {
    const pkg = await fakePackage({ emitStderr: "dyld: Library not loaded: libLLVM.dylib" });
    await expect(emitNativeArtifact(request(pkg.root, pkg.packageJson))).rejects.toMatchObject({
      diagnosticCode: "SC3004",
      message: expect.stringContaining("dyld: Library not loaded: libLLVM.dylib"),
    });
  },
);

test("rejects a successful helper that leaves an empty staged output", async () => {
  const pkg = await fakePackage({ emptyOutput: true });
  await expect(emitNativeArtifact(request(pkg.root, pkg.packageJson))).rejects.toMatchObject({
    diagnosticCode: "SC3004",
    detailCode: "empty_output",
  });
});

test("rejects a successful helper that creates no staged output", async () => {
  const pkg = await fakePackage({ missingOutput: true });
  await expect(emitNativeArtifact(request(pkg.root, pkg.packageJson))).rejects.toMatchObject({
    diagnosticCode: "SC3004",
    detailCode: "empty_output",
    message: expect.stringContaining("non-empty regular artifact"),
  });
});

test("sanitized native artifacts fail before helper resolution", async () => {
  const root = await mkdtemp(join(tmpdir(), "scriptc-native-sanitize-test-"));
  dirs.push(root);
  await expect(
    emitNativeArtifact({
      ...request(root, join(root, "unused.json")),
      sanitize: true,
      resolvePackageJson: () => {
        throw new Error("must not resolve");
      },
    }),
  ).rejects.toBeInstanceOf(NativeCodegenError);
  await expect(
    emitNativeArtifact({
      ...request(root, join(root, "unused.json")),
      sanitize: true,
      resolvePackageJson: () => {
        throw new Error("must not resolve");
      },
    }),
  ).rejects.toMatchObject({ diagnosticCode: "SC3002", detailCode: "sanitize_unsupported" });
});

test("program partitions follow module size and the host's threads", () => {
  const kilobyte = 1024;
  const megabyte = 1024 * kilobyte;
  const sixteen = 16;
  expect(nativeProgramPartitions(128 * kilobyte, false, sixteen)).toBe(1);
  expect(nativeProgramPartitions(128 * kilobyte + 1, false, sixteen)).toBe(8);
  // Two partitions per thread, up to the most an executable uses, while the
  // module has MIN_PARTITION_BYTES of text for each.
  expect(nativeProgramPartitions(megabyte, false, sixteen)).toBe(32);
  expect(nativeProgramPartitions(20 * megabyte, false, sixteen)).toBe(32);
  expect(nativeProgramPartitions(100 * megabyte, false, sixteen)).toBe(32);
  // A module the threads cannot divide finely still keeps its 4 MiB
  // partitions, so a host with few threads divides it as before.
  expect(nativeProgramPartitions(1024 * megabyte, false, sixteen)).toBe(64);
  // Powers of two keep every function in its partition across small edits.
  expect(nativeProgramPartitions(512 * kilobyte, false, sixteen)).toBe(16);
  expect(nativeProgramPartitions(256 * kilobyte, false, sixteen)).toBe(8);
  // A module too small to fill the host's threads at MIN_PARTITION_BYTES each
  // gets the partitions its text pays for, and a host with few threads keeps
  // the smallest divided programs at eight.
  expect(nativeProgramPartitions(256 * kilobyte, false, 64)).toBe(8);
  expect(nativeProgramPartitions(megabyte, false, 64)).toBe(32);
  expect(nativeProgramPartitions(20 * megabyte, false, 64)).toBe(64);
  expect(nativeProgramPartitions(20 * megabyte, false, 4)).toBe(8);
  expect(nativeProgramPartitions(200 * megabyte, false, 4)).toBe(64);
  expect(nativeProgramPartitions(200 * megabyte, false, 2)).toBe(64);
  expect(nativeProgramPartitions(megabyte, false, 1)).toBe(8);
  // Unoptimized (dev) programs are divided from 64 KiB.
  expect(nativeProgramPartitions(64 * kilobyte, true, sixteen)).toBe(1);
  expect(nativeProgramPartitions(64 * kilobyte + 1, true, sixteen)).toBe(4);
  expect(nativeProgramPartitions(128 * kilobyte, true, sixteen)).toBe(4);
  expect(nativeProgramPartitions(128 * kilobyte + 1, true, sixteen)).toBe(8);
  expect(nativeProgramPartitions(megabyte, true, sixteen)).toBe(32);
  expect(nativeProgramPartitions(32 * megabyte + 1, true, sixteen)).toBe(32);
  expect(nativeProgramPartitions(64 * kilobyte + 1, true, 4)).toBe(4);
  expect(nativePartitionPaths("/build.d/program.o", 3)).toEqual([
    "/build.d/program.o",
    "/build.d/program.part1.o",
    "/build.d/program.part2.o",
  ]);
  expect(nativePartitionPaths("C:\\build.d\\program", 2)).toEqual([
    "C:\\build.d\\program",
    "C:\\build.d\\program.part1",
  ]);
});

test("a dispatching build compiles the module whole", () => {
  const kilobyte = 1024;
  const megabyte = 1024 * kilobyte;
  // A module's own text would divide, and the copies only add to it, but the
  // copies and the functions they call stay one object so LLVM can inline
  // between them.
  expect(nativeBuildPartitions(4 * megabyte, { cpuDispatch: true })).toBe(1);
  expect(nativeBuildPartitions(4 * megabyte, { cpuDispatch: true, unoptimized: true })).toBe(1);
  // Every other build keeps the partitions of its size.
  expect(nativeBuildPartitions(4 * megabyte, {})).toBe(nativeProgramPartitions(4 * megabyte));
  expect(nativeBuildPartitions(4 * megabyte, { unoptimized: true })).toBe(
    nativeProgramPartitions(4 * megabyte, true),
  );
  expect(nativeBuildPartitions(4 * megabyte, { singleObject: true })).toBe(1);
});

test("partitioned objects are emitted, cached and restored together", async () => {
  const pkg = await fakePackage();
  const first = join(pkg.root, "first", "program.o");
  const artifact = await emitNativeArtifact({
    ...request(pkg.root, pkg.packageJson, first),
    partitions: 3,
  });
  expect(artifact.outputPaths).toEqual(nativePartitionPaths(first, 3));
  for (const path of artifact.outputPaths)
    expect(await readFile(path, "utf8")).toBe("define i32 @answer() { ret i32 42 }\n");
  const calls = (await readFile(pkg.log, "utf8")).trim().split("\n");
  expect(calls).toHaveLength(1);
  const args = calls[0]!.split(" ");
  expect(args.filter((arg) => arg === "--output")).toHaveLength(3);
  // Partition artifacts are reused from a private directory per helper build.
  const partitionCache = args[args.indexOf("--cache-dir") + 1]!;
  expect(partitionCache).toMatch(/[/\\]cache[/\\]native-partitions-v1[/\\][0-9a-f]{32}$/);
  expect((await stat(partitionCache)).mode & 0o777).toBe(0o700);

  const second = join(pkg.root, "second", "program.o");
  const restored = await emitNativeArtifact({
    ...request(pkg.root, pkg.packageJson, second),
    partitions: 3,
  });
  expect(restored.outputPaths).toEqual(nativePartitionPaths(second, 3));
  for (const path of restored.outputPaths) expect((await stat(path)).size).toBeGreaterThan(0);
  expect((await readFile(pkg.log, "utf8")).trim().split("\n")).toHaveLength(1);

  // A single object for the same module is a distinct artifact.
  await emitNativeArtifact(request(pkg.root, pkg.packageJson, join(pkg.root, "whole.o")));
  const all = (await readFile(pkg.log, "utf8")).trim().split("\n");
  expect(all).toHaveLength(2);
  expect(all[1]).not.toContain("--cache-dir");
});

test("LLVM text parts are written as one file and the helper reads a private copy", async () => {
  const pkg = await fakePackage();
  const parts = Array.from({ length: 5000 }, (_, index) => `; part ${index} \u00e9\n`);
  const written = join(pkg.root, "parts.ll");
  await writeLlvmSource(written, parts);
  expect(await readFile(written, "utf8")).toBe(parts.join(""));

  // The caller's .ll can be shared by a concurrent build of another entry
  // with the same stem, so the helper never reads it directly.
  const output = join(pkg.root, "private", "program.o");
  await emitNativeArtifact({
    ...request(pkg.root, pkg.packageJson, output),
    llvm: parts,
    cacheRoot: null,
  });
  const call = (await readFile(pkg.log, "utf8")).trim().split(" ");
  const input = call[call.indexOf("--input") + 1]!;
  expect(input).not.toBe(written);
  expect(dirname(input)).toBe(dirname(output));
  expect(await readFile(output, "utf8")).toBe(parts.join(""));
  await expect(stat(input)).rejects.toThrow();
});

/** Every object the native cache family holds for this package. */
async function cachedObjects(root: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith(".o")) files.push(path);
    }
  };
  await walk(join(root, "cache", "native-codegen-v1"));
  return files.sort();
}

function identityRecordPath(root: string): string {
  return join(root, ".scriptc", "identity.json");
}

function digestOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

test("uses the recorded helper identity and keys the cache exactly as hashing does", async () => {
  const pkg = await fakePackage();
  const output = join(pkg.root, "recorded.o");
  await emitNativeArtifact(request(pkg.root, pkg.packageJson, output));
  const recorded = JSON.parse(await readFile(identityRecordPath(pkg.root), "utf8"));
  expect(recorded.digest).toBe(digestOf(await readFile(pkg.bin)));
  const hashedKeys = await cachedObjects(pkg.root);
  expect(hashedKeys).toHaveLength(1);

  // The same build without a record hashes the binary and finds the same entry.
  await rm(join(pkg.root, ".scriptc"), { recursive: true, force: true });
  await emitNativeArtifact(request(pkg.root, pkg.packageJson, output));
  expect(await cachedObjects(pkg.root)).toEqual(hashedKeys);
  expect((await readFile(pkg.log, "utf8")).trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(await readFile(identityRecordPath(pkg.root), "utf8")).digest).toBe(
    recorded.digest,
  );
});

test("a recorded digest keys the cache, and a stale digest is rehashed", async () => {
  const pkg = await fakePackage();
  const output = join(pkg.root, "recorded.o");
  await emitNativeArtifact(request(pkg.root, pkg.packageJson, output));
  const record = JSON.parse(await readFile(identityRecordPath(pkg.root), "utf8"));
  const realKeys = await cachedObjects(pkg.root);

  // A valid record whose digest is not the binary's own can only reach the
  // cache key if the build took the digest from the record.
  await writeFile(
    identityRecordPath(pkg.root),
    `${JSON.stringify({ ...record, digest: "0".repeat(64) })}\n`,
  );
  await emitNativeArtifact(request(pkg.root, pkg.packageJson, output));
  const recordedKeys = await cachedObjects(pkg.root);
  expect(recordedKeys).toHaveLength(realKeys.length + 1);
  expect(await readFile(identityRecordPath(pkg.root), "utf8")).toContain("0".repeat(64));

  // A record the installed files no longer match costs one hash and is replaced.
  await utimes(pkg.bin, new Date(2020, 0, 1), new Date(2020, 0, 1));
  await emitNativeArtifact(request(pkg.root, pkg.packageJson, join(pkg.root, "touched.o")));
  const rewritten = JSON.parse(await readFile(identityRecordPath(pkg.root), "utf8"));
  expect(rewritten.digest).toBe(record.digest);
  expect(rewritten.dependencies).not.toEqual(record.dependencies);
});

test("a replaced helper is rehashed and a corrupt record falls back to hashing", async () => {
  const pkg = await fakePackage();
  await emitNativeArtifact(request(pkg.root, pkg.packageJson, join(pkg.root, "first.o")));
  const first = JSON.parse(await readFile(identityRecordPath(pkg.root), "utf8"));

  await writeFile(pkg.bin, `${await readFile(pkg.bin, "utf8")}# replaced\n`);
  await chmod(pkg.bin, 0o755);
  await emitNativeArtifact(request(pkg.root, pkg.packageJson, join(pkg.root, "second.o")));
  const replaced = JSON.parse(await readFile(identityRecordPath(pkg.root), "utf8"));
  expect(replaced.digest).toBe(digestOf(await readFile(pkg.bin)));
  expect(replaced.digest).not.toBe(first.digest);

  await writeFile(identityRecordPath(pkg.root), "{ not a record\n");
  await emitNativeArtifact(request(pkg.root, pkg.packageJson, join(pkg.root, "third.o")));
  expect(JSON.parse(await readFile(identityRecordPath(pkg.root), "utf8")).digest).toBe(
    replaced.digest,
  );
});

test.skipIf(process.platform === "win32")(
  "an install that cannot hold the record still builds",
  async () => {
    const pkg = await fakePackage();
    await writeFile(join(pkg.root, ".scriptc"), "not a directory\n");
    const output = join(pkg.root, "read-only.o");
    await emitNativeArtifact(request(pkg.root, pkg.packageJson, output));
    expect(await readFile(output, "utf8")).toContain("define i32 @answer");
  },
);

test("an error without a message names what failed and where it was thrown", () => {
  class Refusal extends Error {
    override name = "Refusal";
  }
  const unnamed = failureText(new Refusal());
  expect(unnamed).toContain("internal compiler error (Refusal)");
  expect(unnamed).toContain("native-codegen.test");
  expect(failureText(new Error("the linker ran out of memory"))).toBe(
    "the linker ran out of memory",
  );
  expect(failureText("not an error")).toBe("not an error");
});

test("a native-helper diagnostic never reports an empty message", () => {
  for (const code of ["SC3002", "SC3003", "SC3004"] as const) {
    const diagnostic = nativeCodegenDiag(code, "   ", "entry.ts");
    expect(diagnostic.code).toBe(code);
    expect(diagnostic.message.trim()).not.toBe("");
  }
  expect(nativeCodegenDiag("SC3004", "the helper wrote no object", "entry.ts").message).toBe(
    "the helper wrote no object",
  );
});

test("a helper diagnostic with a blank reason reports how the helper ended", () => {
  // A native panic can answer its structured diagnostic with a code and an
  // empty message. The build must still name the failure instead of ending
  // the message at its colon.
  const structured = nativeHelperFailureMessage({
    message: "Command failed: scriptc-llvm-codegen emit",
    code: 1,
    stderr: '{"code":"emit_failed","message":""}',
  });
  expect(structured.code).toBe("emit_failed");
  expect(structured.message.trim()).not.toBe("");
  expect(structured.message).toContain("exit status 1");
  expect(structured.message).toContain("gave no reason");
  const signal = nativeHelperFailureMessage({
    message: "Command failed: scriptc-llvm-codegen emit",
    signal: "SIGKILL",
    stderr: '{"message":"   "}',
  });
  expect(signal.message).toContain("signal SIGKILL");
  expect(signal.message.trim()).not.toBe("");
  // A structured message is still reported verbatim.
  expect(
    nativeHelperFailureMessage({ message: "Command failed", stderr: '{"message":"boom"}' }).message,
  ).toBe("boom");
});

test("a non-Error thrown without text still names the internal failure", () => {
  expect(failureText("")).toBe("internal compiler error (a non-Error value was thrown)");
  expect(failureText("   ")).toBe("internal compiler error (a non-Error value was thrown)");
  expect(failureText("plain text")).toBe("plain text");
});

test("nativeCodegenThreadsFromEnv parses valid thread counts and ignores invalid values", () => {
  expect(nativeCodegenThreadsFromEnv({})).toBeUndefined();
  expect(nativeCodegenThreadsFromEnv({ SCRIPTC_CODEGEN_THREADS: "" })).toBeUndefined();
  expect(nativeCodegenThreadsFromEnv({ SCRIPTC_CODEGEN_THREADS: "abc" })).toBeUndefined();
  expect(nativeCodegenThreadsFromEnv({ SCRIPTC_CODEGEN_THREADS: "-1" })).toBeUndefined();
  expect(nativeCodegenThreadsFromEnv({ SCRIPTC_CODEGEN_THREADS: "1025" })).toBeUndefined();
  expect(nativeCodegenThreadsFromEnv({ SCRIPTC_CODEGEN_THREADS: "0" })).toBe(0);
  expect(nativeCodegenThreadsFromEnv({ SCRIPTC_CODEGEN_THREADS: "1" })).toBe(1);
  expect(nativeCodegenThreadsFromEnv({ SCRIPTC_CODEGEN_THREADS: " 8 " })).toBe(8);
});

test("emitNativeArtifact forwards --disable-llvm-passes when advertised and keys cache separately", async () => {
  const pkg = await fakePackage();
  const versionWithFeature = JSON.stringify({
    ok: true,
    protocol_version: "1",
    scriptc_package_version: compilerReleaseVersion(),
    llvm_version: "23.1.3",
    host_triple: "arm64-apple-darwin24.0.0",
    targets: ["AArch64"],
    supported_targets: [MACOS_ARM64_TARGET.llvmTriple],
    default_target: MACOS_ARM64_TARGET.llvmTriple,
    data_layout: MACOS_ARM64_TARGET.dataLayout,
    features: ["codegen-threads", "disable-llvm-passes"],
  });
  await writeFile(
    pkg.bin,
    (await readFile(pkg.bin, "utf8")).replace(
      /printf '%s\\n' '\{[^\n]+\}'/,
      `printf '%s\\n' '${versionWithFeature}'`,
    ),
  );
  const cacheRoot = join(pkg.root, "cache");
  await emitNativeArtifact({
    ...request(pkg.root, pkg.packageJson, join(pkg.root, "a.o")),
    cacheRoot,
    optimization: "3",
    codegenThreads: 4,
    disableLlvmPasses: false,
  });
  await emitNativeArtifact({
    ...request(pkg.root, pkg.packageJson, join(pkg.root, "b.o")),
    cacheRoot,
    optimization: "3",
    codegenThreads: 4,
    disableLlvmPasses: true,
  });
  const calls = (await readFile(pkg.log, "utf8")).trim().split("\n");
  expect(calls).toHaveLength(2);
  expect(calls[0]).not.toContain("--disable-llvm-passes");
  expect(calls[1]).toContain("--disable-llvm-passes");
  expect(calls[1]).toContain("--codegen-threads 4");
});

test("optimizeNativeIr forwards optimize flags when advertised and refuses when absent", async () => {
  const pkg = await fakePackage();
  const out = join(pkg.root, "opt.ll");
  await expect(
    optimizeNativeIr({
      outputPath: out,
      llvm: "define i32 @answer() { ret i32 42 }\n",
      optimization: "3",
      target: MACOS_ARM64_TARGET,
      helperHost: { platform: "darwin", arch: "arm64" },
      resolvePackageJson: () => pkg.packageJson,
    }),
  ).rejects.toThrow("does not support the 'optimize' subcommand");

  const versionWithOptimize = JSON.stringify({
    ok: true,
    protocol_version: "1",
    scriptc_package_version: compilerReleaseVersion(),
    llvm_version: "23.1.3",
    host_triple: "arm64-apple-darwin24.0.0",
    targets: ["AArch64"],
    supported_targets: [MACOS_ARM64_TARGET.llvmTriple],
    default_target: MACOS_ARM64_TARGET.llvmTriple,
    data_layout: MACOS_ARM64_TARGET.dataLayout,
    features: ["codegen-threads", "disable-llvm-passes", "optimize"],
  });
  await writeFile(
    pkg.bin,
    (await readFile(pkg.bin, "utf8"))
      .replace(/printf '%s\\n' '\{[^\n]+\}'/, `printf '%s\\n' '${versionWithOptimize}'`)
      .replace('if [ "$1" = "emit" ]; then', 'if [ "$1" = "emit" ] || [ "$1" = "optimize" ]; then'),
  );
  await optimizeNativeIr({
    outputPath: out,
    llvm: "define i32 @answer() { ret i32 42 }\n",
    sourcePath: "app.ts",
    optimization: "3",
    fileType: "bc",
    jobs: 4,
    partitions: 4,
    target: MACOS_ARM64_TARGET,
    helperHost: { platform: "darwin", arch: "arm64" },
    resolvePackageJson: () => pkg.packageJson,
  });
  const calls = (await readFile(pkg.log, "utf8")).trim().split("\n");
  expect(calls[calls.length - 1]).toContain("optimize ");
  expect(calls[calls.length - 1]).toContain("--filetype bc");
  expect(calls[calls.length - 1]).toContain("--opt-level 3");
  expect(calls[calls.length - 1]).toContain("--jobs 4");
  expect(calls[calls.length - 1]).toContain("--partitions 4");
  expect(calls[calls.length - 1]).toContain("--source-path app.ts");

  // When `partitions` is omitted, `optimizeNativeIr` delegates default sizing
  // to the helper's `chooseOptimizePartitions` (single authority).
  await optimizeNativeIr({
    outputPath: out,
    llvm: "define i32 @answer() { ret i32 42 }\n",
    optimization: "3",
    target: MACOS_ARM64_TARGET,
    helperHost: { platform: "darwin", arch: "arm64" },
    resolvePackageJson: () => pkg.packageJson,
  });
  const callsAfter = (await readFile(pkg.log, "utf8")).trim().split("\n");
  expect(callsAfter[callsAfter.length - 1]).not.toContain("--partitions");
});

test.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "optimizeNativeIr preserves linkonce_odr, restores internal/private/llvm.used linkages, stays job-deterministic, and deduplicates DICompileUnit",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "scriptc-opt-par-"));
    dirs.push(dir);
    const { execFileSync } = await import("node:child_process");

    // 1. Cross-partition noinline helpers + private constant + internal global
    // in llvm.used + linkonce_odr definition (forces parsed-split path).
    const parts: string[] = [
      `@keep_used = internal global i32 9`,
      `@.priv_str = private unnamed_addr constant [6 x i8] c"hello\\00"`,
      `@llvm.used = appending global [1 x ptr] [ptr @keep_used], section "llvm.metadata"`,
      `define linkonce_odr i32 @odr_helper(i32 %x) noinline {\n  %a = add i32 %x, 7\n  %b = xor i32 %a, 3\n  ret i32 %b\n}`,
      `define i64 @pub.llvm.123(i64 %x) noinline {\n  %r = add i64 %x, 11\n  ret i64 %r\n}`,
    ];
    for (let i = 0; i < 12; i++) {
      parts.push(
        `define internal i32 @helper_${i}(i32 %x) noinline {\n  %g = load volatile i32, ptr @keep_used\n  %a = add i32 %x, %g\n  %b = add i32 %a, ${i + 1}\n  %c = call i32 @odr_helper(i32 %b)\n  ret i32 %c\n}`,
        `define i32 @export_${i}(i32 %x) {\n  %r = call i32 @helper_${i}(i32 %x)\n  %n = call i32 @helper_${(i + 1) % 12}(i32 %r)\n  %p = load volatile i8, ptr @.priv_str\n  %pe = zext i8 %p to i32\n  %out = add i32 %n, %pe\n  ret i32 %out\n}`,
      );
    }
    const source = parts.join("\n\n") + "\n";
    const singleOut = join(dir, "single.ll");
    const par4Jobs2 = join(dir, "par4-j2.ll");
    const par4Jobs8 = join(dir, "par4-j8.ll");
    const par8Out = join(dir, "par8.ll");
    const bcOutA = join(dir, "par4-a.bc");
    const bcOutB = join(dir, "par4-b.bc");

    await optimizeNativeIr({
      outputPath: singleOut,
      llvm: source,
      optimization: "3",
      fileType: "ir",
      jobs: 1,
      partitions: 1,
      target: MACOS_ARM64_TARGET,
    });
    await optimizeNativeIr({
      outputPath: par4Jobs2,
      llvm: source,
      optimization: "3",
      fileType: "ir",
      jobs: 2,
      partitions: 4,
      target: MACOS_ARM64_TARGET,
    });
    await optimizeNativeIr({
      outputPath: par4Jobs8,
      llvm: source,
      optimization: "3",
      fileType: "ir",
      jobs: 8,
      partitions: 4,
      target: MACOS_ARM64_TARGET,
    });
    await optimizeNativeIr({
      outputPath: par8Out,
      llvm: source,
      optimization: "3",
      fileType: "ir",
      jobs: 4,
      partitions: 8,
      target: MACOS_ARM64_TARGET,
    });
    await optimizeNativeIr({
      outputPath: bcOutA,
      llvm: source,
      optimization: "3",
      fileType: "bc",
      jobs: 4,
      partitions: 4,
      target: MACOS_ARM64_TARGET,
    });
    await optimizeNativeIr({
      outputPath: bcOutB,
      llvm: source,
      optimization: "3",
      fileType: "bc",
      jobs: 2,
      partitions: 4,
      target: MACOS_ARM64_TARGET,
    });

    const singleIr = await readFile(singleOut, "utf8");
    const par4J2Ir = await readFile(par4Jobs2, "utf8");
    const par4J8Ir = await readFile(par4Jobs8, "utf8");
    const par8Ir = await readFile(par8Out, "utf8");

    // Identical bytes across --jobs 2 and --jobs 8 even without --source-path,
    // and no ThinLTO !guid metadata residue.
    expect(par4J2Ir).toBe(par4J8Ir);
    expect(par4J2Ir).not.toContain("!guid");

    // Internal helpers stay internal (never hidden, no .llvm.<n> promotion
    // suffix), private globals stay private, llvm.used internal global stays
    // internal, preexisting `.llvm.` public symbols survive, and public
    // exports match single-module output.
    for (let i = 0; i < 12; i++) {
      expect(par4J2Ir).toMatch(new RegExp(`^define internal [^\\n]*@helper_${i}\\b`, "m"));
      expect(par4J2Ir).toMatch(new RegExp(`^define [^\\n]*@export_${i}\\b`, "m"));
      expect(singleIr).toMatch(new RegExp(`^define [^\\n]*@export_${i}\\b`, "m"));
    }
    expect(par4J2Ir).toMatch(/^define [^\n]*@pub\.llvm\.123\b/m);
    expect(par4J2Ir).not.toMatch(/^define hidden /m);
    expect(par4J2Ir).not.toMatch(/@helper_\d+\.llvm\.\d+/);
    expect(par4J2Ir).toMatch(/^@keep_used = internal global i32 9/m);
    expect(par4J2Ir).toMatch(/^@\.priv_str = private /m);

    // Preexisting `.llvm.` public symbols also survive on the text-partition path.
    const textPubParts: string[] = [
      `define i64 @pub.llvm.123(i64 %x) noinline {\n  %r = add i64 %x, 11\n  ret i64 %r\n}`,
    ];
    for (let i = 0; i < 12; i++) {
      textPubParts.push(
        `define internal i32 @th_${i}(i32 %x) noinline {\n  %a = add i32 %x, ${i + 1}\n  ret i32 %a\n}`,
        `define i32 @te_${i}(i32 %x) {\n  %r = call i32 @th_${i}(i32 %x)\n  %n = call i32 @th_${(i + 1) % 12}(i32 %r)\n  ret i32 %n\n}`,
      );
    }
    const textPubOut = join(dir, "text-pub-llvm.ll");
    await optimizeNativeIr({
      outputPath: textPubOut,
      llvm: textPubParts.join("\n\n") + "\n",
      optimization: "3",
      fileType: "ir",
      jobs: 4,
      partitions: 4,
      target: MACOS_ARM64_TARGET,
    });
    const textPubIr = await readFile(textPubOut, "utf8");
    expect(textPubIr).toMatch(/^define [^\n]*@pub\.llvm\.123\b/m);

    // linkonce_odr definitions survive at 4 and 8 partitions and leave no
    // dangling undefined symbol in the emitted object file.
    for (const [label, irText] of [
      ["par4", par4J2Ir],
      ["par8", par8Ir],
    ] as const) {
      const objPath = join(dir, `${label}.o`);
      await emitNativeArtifact({
        outputPath: objPath,
        llvm: irText,
        sourcePath: `${label}.ts`,
        outputKind: "obj",
        optimization: "3",
        disableLlvmPasses: true,
        target: MACOS_ARM64_TARGET,
      });
      const undef = execFileSync("nm", ["-u", objPath], { encoding: "utf8" });
      expect(undef).not.toContain("odr_helper");
      expect(par8Ir).toMatch(/^define linkonce_odr [^\n]*@odr_helper\b/m);
    }

    const bcBytesA = await readFile(bcOutA);
    const bcBytesB = await readFile(bcOutB);
    const magic = bcBytesA.subarray(0, 4).toString("hex");
    expect(["4243c0de", "dec0170b"]).toContain(magic);
    // Bitcode output is byte-identical across repeated runs and job counts.
    expect(bcBytesA.equals(bcBytesB)).toBe(true);

    // Debug compile units collapse back to 1 distinct !DICompileUnit even with
    // unit-scoped DIGlobalVariable globals, non-empty enums lists, and
    // #dbg_value SSA parameter records that must keep non-poison locations.
    const dbgFns: string[] = [`@dbg_seed = internal global i32 42, !dbg !6`];
    const dbgMeta: string[] = [
      `!llvm.dbg.cu = !{!0}`,
      `!llvm.module.flags = !{!3, !4}`,
      `!0 = distinct !DICompileUnit(language: DW_LANG_C99, file: !1, producer: "scriptc-test", isOptimized: true, runtimeVersion: 0, emissionKind: FullDebug, enums: !8, globals: !7)`,
      `!1 = !DIFile(filename: "app.ts", directory: "/src")`,
      `!2 = !{}`,
      `!3 = !{i32 7, !"Dwarf Version", i32 4}`,
      `!4 = !{i32 2, !"Debug Info Version", i32 3}`,
      `!5 = !DISubroutineType(types: !2)`,
      `!6 = !DIGlobalVariableExpression(var: !9, expr: !DIExpression())`,
      `!7 = !{!6}`,
      `!8 = !{!10}`,
      `!9 = distinct !DIGlobalVariable(name: "dbg_seed", scope: !0, file: !1, line: 1, type: !11, isLocal: true, isDefinition: true)`,
      `!10 = !DICompositeType(tag: DW_TAG_enumeration_type, name: "Kind", file: !1, line: 1, baseType: !11, size: 32, elements: !2)`,
      `!11 = !DIBasicType(name: "int", size: 32, encoding: DW_ATE_signed)`,
    ];
    let mdId = 20;
    for (let i = 0; i < 8; i++) {
      const spId = mdId++;
      const locId = mdId++;
      const varId = mdId++;
      dbgFns.push(
        `define internal i32 @dbg_h_${i}(i32 %x) noinline !dbg !${spId} {\n    #dbg_value(i32 %x, !${varId}, !DIExpression(), !${locId})\n  %g = load volatile i32, ptr @dbg_seed, !dbg !${locId}\n  %r = add i32 %x, %g, !dbg !${locId}\n  ret i32 %r, !dbg !${locId}\n}`,
      );
      dbgMeta.push(
        `!${spId} = distinct !DISubprogram(name: "dbg_h_${i}", scope: !1, file: !1, line: ${i + 2}, type: !5, scopeLine: ${i + 2}, spFlags: DISPFlagLocalToUnit | DISPFlagDefinition, unit: !0)`,
        `!${locId} = !DILocation(line: ${i + 2}, column: 1, scope: !${spId})`,
        `!${varId} = !DILocalVariable(name: "x", arg: 1, scope: !${spId}, file: !1, line: ${i + 2}, type: !11)`,
      );
      const expSpId = mdId++;
      const expLocId = mdId++;
      dbgFns.push(
        `define i32 @dbg_e_${i}(i32 %x) !dbg !${expSpId} {\n  %a = call i32 @dbg_h_${i}(i32 %x), !dbg !${expLocId}\n  %b = call i32 @dbg_h_${(i + 1) % 8}(i32 %a), !dbg !${expLocId}\n  ret i32 %b, !dbg !${expLocId}\n}`,
      );
      dbgMeta.push(
        `!${expSpId} = distinct !DISubprogram(name: "dbg_e_${i}", scope: !1, file: !1, line: ${i + 20}, type: !5, scopeLine: ${i + 20}, spFlags: DISPFlagDefinition, unit: !0)`,
        `!${expLocId} = !DILocation(line: ${i + 20}, column: 1, scope: !${expSpId})`,
      );
    }
    const dbgOut = join(dir, "dbg-par4.ll");
    await optimizeNativeIr({
      outputPath: dbgOut,
      llvm: `${dbgFns.join("\n\n")}\n\n${dbgMeta.join("\n")}\n`,
      optimization: "2",
      fileType: "ir",
      jobs: 4,
      partitions: 4,
      target: MACOS_ARM64_TARGET,
    });
    const dbgIr = await readFile(dbgOut, "utf8");
    const cuMatches = dbgIr.match(/distinct !DICompileUnit\(/g) ?? [];
    expect(cuMatches).toHaveLength(1);
    const gvMatches = dbgIr.match(/!DIGlobalVariable\(name: "dbg_seed"/g) ?? [];
    expect(gvMatches).toHaveLength(1);
    expect(dbgIr).toContain('name: "Kind"');
    // #dbg_value SSA argument records preserve their live SSA value (never killed to poison).
    const liveDbgValues = dbgIr.match(/#dbg_value\(i32 %[A-Za-z0-9_.]+,/g) ?? [];
    expect(liveDbgValues).toHaveLength(8);
    expect(dbgIr).not.toMatch(/#dbg_value\([^)]*poison/);
  },
);

test.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "single-object emit with --profile-use succeeds and preserves block labels for --record-profile-blocks",
  async () => {
    const { spawnSync } = await import("node:child_process");
    const { fileURLToPath, pathToFileURL } = await import("node:url");
    const resolveProfdata = async (): Promise<string | null> => {
      if (spawnSync("llvm-profdata", ["--version"], { encoding: "utf8" }).status === 0) {
        return "llvm-profdata";
      }
      try {
        const targetsPath = fileURLToPath(
          new URL("../../../../native/llvm-codegen/targets.mjs", import.meta.url),
        );
        const { resolveLlvmDir } = (await import(pathToFileURL(targetsPath).href)) as {
          resolveLlvmDir: () => string;
        };
        const llvmPrefix = dirname(dirname(dirname(resolveLlvmDir())));
        const candidates = [join(llvmPrefix, "bin", "llvm-profdata")];
        const llvmConfig = spawnSync(join(llvmPrefix, "bin", "llvm-config"), ["--bindir"], {
          encoding: "utf8",
        });
        if (llvmConfig.status === 0 && llvmConfig.stdout.trim() !== "") {
          candidates.push(join(llvmConfig.stdout.trim(), "llvm-profdata"));
        }
        for (const candidate of candidates) {
          if (spawnSync(candidate, ["--version"], { encoding: "utf8" }).status === 0) {
            return candidate;
          }
        }
      } catch {
        // No LLVM_DIR or llvm-config 23.1.3 on this host.
      }
      return null;
    };
    const profdataBin = await resolveProfdata();
    if (profdataBin === null) return;

    const dir = await mkdtemp(join(tmpdir(), "scriptc-pgo-single-"));
    dirs.push(dir);
    const proftext = join(dir, "train.proftext");
    const profdata = join(dir, "train.profdata");
    const blocksFile = join(dir, "out.blocks");
    const objOut = join(dir, "out.o");

    await writeFile(
      proftext,
      [
        "# IR level Instrumentation Flag",
        ":ir",
        "answer",
        "# Func Hash:",
        "146835647075900052",
        "# Num Counters:",
        "2",
        "# Counter Values:",
        "42",
        "7",
        "",
      ].join("\n"),
    );
    const merge = spawnSync(profdataBin, ["merge", proftext, "-o", profdata], {
      encoding: "utf8",
    });
    expect(merge.status, merge.stderr).toBe(0);
    const digest = createHash("sha256")
      .update(await readFile(profdata))
      .digest("hex");

    const ir = [
      "declare i32 @side_a(i32)",
      "declare i32 @side_b(i32)",
      "define i32 @answer(i32 %x) {",
      "entry:",
      "  %c = icmp sgt i32 %x, 0",
      "  br i1 %c, label %pos, label %neg",
      "pos:",
      "  %a = call i32 @side_a(i32 %x)",
      "  ret i32 %a",
      "neg:",
      "  %b = call i32 @side_b(i32 %x)",
      "  ret i32 %b",
      "}",
      "",
    ].join("\n");

    const artifact = await emitNativeArtifact({
      outputPath: objOut,
      llvm: ir,
      sourcePath: "pgo.ts",
      outputKind: "obj",
      optimization: "2",
      profile: {
        use: { path: profdata, digest, contextSensitive: false },
        recordBlocks: blocksFile,
      },
      target: MACOS_ARM64_TARGET,
      cacheRoot: join(dir, "cache"),
    });

    const objBytes = await readFile(objOut);
    expect(objBytes.length).toBeGreaterThan(0);
    expect(artifact.profileMatch?.annotated).toBe(1);
    const blocks = await readFile(blocksFile, "utf8");
    expect(blocks).toContain("entry");
    expect(blocks).toContain("pos");
    expect(blocks).toContain("neg");
  },
);

test.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "single-object parallel codegen is deterministic across --jobs and supports Mach-O NoDebug compile units",
  async () => {
    const { spawnSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const helperBin = fileURLToPath(
      new URL("../../../llvm-darwin-arm64/bin/scriptc-llvm-codegen", import.meta.url),
    );
    const dir = await mkdtemp(join(tmpdir(), "scriptc-cg-par-"));
    dirs.push(dir);
    const fns: string[] = [];
    for (let i = 0; i < 16; i++) {
      fns.push(
        `define internal i32 @local_${i}(i32 %x) noinline {\n  %a = add i32 %x, ${i + 1}\n  %b = mul i32 %a, 3\n  ret i32 %b\n}`,
        `define i32 @pub_${i}(i32 %x) {\n  %a = call i32 @local_${i}(i32 %x)\n  %b = call i32 @local_${(i + 1) % 16}(i32 %a)\n  ret i32 %b\n}`,
      );
    }
    const noDebugMeta = [
      "!llvm.dbg.cu = !{!0}",
      '!0 = distinct !DICompileUnit(language: DW_LANG_C99, file: !1, producer: "scriptc", isOptimized: true, runtimeVersion: 0, emissionKind: NoDebug)',
      '!1 = !DIFile(filename: "app.ts", directory: "/src")',
    ].join("\n");
    const llvm = `${fns.join("\n\n")}\n\n${noDebugMeta}\n`;
    const irPath = join(dir, "in.ll");
    await writeFile(irPath, llvm);

    const outJ1 = join(dir, "j1.o");
    const outJ4 = join(dir, "j4.o");
    for (const [out, jobs] of [
      [outJ1, "1"],
      [outJ4, "4"],
    ] as const) {
      const run = spawnSync(
        helperBin,
        [
          "emit",
          "--input",
          irPath,
          "--output",
          out,
          "--filetype",
          "obj",
          "--target",
          MACOS_ARM64_TARGET.llvmTriple,
          "--opt-level",
          "2",
          "--relocation-model",
          "pic",
          "--codegen-threads",
          "4",
          "--jobs",
          jobs,
        ],
        { encoding: "utf8" },
      );
      expect(run.status, run.stderr).toBe(0);
    }

    const bytes1 = await readFile(outJ1);
    const bytes4 = await readFile(outJ4);
    expect(bytes1.length).toBeGreaterThan(0);
    expect(bytes1.equals(bytes4)).toBe(true);
  },
);

test.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "macOS arm64 uses apple-m1 baseline CPU (LSE) while iOS arm64 and Linux arm64 stay generic",
  async () => {
    expect(MACOS_ARM64_TARGET.cpu).toBe("apple-m1");
    expect(IOS_ARM64_TARGET.cpu).toBe("generic");
    expect(IOS_SIMULATOR_ARM64_TARGET.cpu).toBe("generic");
    expect(LINUX_ARM64_GNU_TARGET.cpu).toBe("generic");

    const dir = await mkdtemp(join(tmpdir(), "scriptc-darwin-cpu-"));
    dirs.push(dir);
    // Atomic RMW proves the actual TargetMachine CPU: apple-m1 has LSE
    // (`ldaddal`), while generic arm64 (iOS 15 A9-A12 and Linux arm64) must
    // emit LL/SC (`ldaxr`) and never `ldaddal`.
    const atomicIr = [
      "define i64 @inc(ptr %p) {",
      "entry:",
      "  %old = atomicrmw add ptr %p, i64 1 seq_cst",
      "  ret i64 %old",
      "}",
      "",
    ].join("\n");

    const macAsmPath = join(dir, "mac.s");
    await emitNativeArtifact({
      outputPath: macAsmPath,
      llvm: atomicIr,
      sourcePath: "atomic.ts",
      outputKind: "asm",
      optimization: "2",
      target: MACOS_ARM64_TARGET,
      cacheRoot: join(dir, "cache-mac"),
    });
    const macAsm = await readFile(macAsmPath, "utf8");
    expect(macAsm).toContain("ldaddal");

    for (const [label, target] of [
      ["ios", IOS_ARM64_TARGET],
      ["ios-sim", IOS_SIMULATOR_ARM64_TARGET],
      ["linux-arm64", LINUX_ARM64_GNU_TARGET],
    ] as const) {
      const asmPath = join(dir, `${label}.s`);
      await emitNativeArtifact({
        outputPath: asmPath,
        llvm: atomicIr,
        sourcePath: "atomic.ts",
        outputKind: "asm",
        optimization: "2",
        target,
        cacheRoot: join(dir, `cache-${label}`),
      });
      const asm = await readFile(asmPath, "utf8");
      expect(asm, label).toContain("ldaxr");
      expect(asm, label).not.toContain("ldaddal");
    }
  },
);

test("default LLVM SLP threshold vectorizes constant byte stores and keeps x86-64 loop-carried periodicity scalar", async () => {
  const { compile, deserializeModule } = await import("../index.js");
  const { emitLlvmModule } = await import("./llvm/emitter.js");
  const dir = await mkdtemp(join(tmpdir(), "scriptc-slp-"));
  dirs.push(dir);

  // Five contiguous constant i8 stores vectorize the leading 4 bytes into a
  // 32-bit store under LLVM's default SLP threshold (0) on both arm64 and x86-64.
  const constStoreIr = [
    "define void @writeTag(ptr %p) {",
    "entry:",
    "  store i8 116, ptr %p, align 1",
    "  %p1 = getelementptr inbounds i8, ptr %p, i64 1",
    "  store i8 105, ptr %p1, align 1",
    "  %p2 = getelementptr inbounds i8, ptr %p, i64 2",
    "  store i8 101, ptr %p2, align 1",
    "  %p3 = getelementptr inbounds i8, ptr %p, i64 3",
    "  store i8 115, ptr %p3, align 1",
    "  %p4 = getelementptr inbounds i8, ptr %p, i64 4",
    "  store i8 33, ptr %p4, align 1",
    "  ret void",
    "}",
    "",
  ].join("\n");

  for (const [label, target] of [
    ["arm64", MACOS_ARM64_TARGET],
    ["x64", LINUX_X64_GNU_TARGET],
  ] as const) {
    const optPath = join(dir, `opt-${label}.ll`);
    await optimizeNativeIr({
      outputPath: optPath,
      llvm: constStoreIr,
      optimization: "3",
      fileType: "ir",
      jobs: 1,
      partitions: 1,
      target,
    });
    const optIr = await readFile(optPath, "utf8");
    expect(optIr, label).toMatch(/store (<4 x i8>|i32)/);
  }

  // Loop-carried symmetric f64 periodicity check (`|x - ox| + |y - oy| < eps`):
  // under LLVM 23's default SLP threshold (0), x86-64 emits zero packed
  // double-precision vector instructions (whereas `-slp-threshold=2` packs it).
  const entry = join(dir, "periodicity.ts");
  const outIr = join(dir, "periodicity.ir.json");
  await writeFile(
    entry,
    `const MAX = 4000;
function sample(px: number, py: number): number {
  let x = 0;
  let y = 0;
  let ox = 0;
  let oy = 0;
  let i = 0;
  while (i < MAX) {
    const nx = x * x - y * y + px;
    const ny = 2 * x * y + py;
    ox = x;
    oy = y;
    x = nx;
    y = ny;
    if (Math.abs(x - ox) + Math.abs(y - oy) < 1e-15) break;
    if (x * x + y * y > 4) break;
    i++;
  }
  return i;
}
let sum = 0;
for (let j = 0; j < 2000; j++) sum += sample(-1.5 + j / 2000, -0.5);
console.log(sum);
`,
  );
  const irRes = await compile(entry, {
    outDir: dir,
    outPath: outIr,
    outputKind: "ir",
  });
  expect(irRes.ok, irRes.ok ? "" : irRes.diagnostics.map((d) => d.message).join("\n")).toBe(true);
  const llvm = emitLlvmModule(deserializeModule(await readFile(outIr, "utf8")), {
    targetTriple: LINUX_X64_GNU_TARGET.llvmTriple,
  });
  const asmPath = join(dir, "periodicity-x64.s");
  await emitNativeArtifact({
    outputPath: asmPath,
    llvm,
    sourcePath: "periodicity.ts",
    outputKind: "asm",
    optimization: "3",
    target: LINUX_X64_GNU_TARGET,
    cacheRoot: join(dir, "cache-periodicity-x64"),
  });
  const x64Asm = await readFile(asmPath, "utf8");
  const packedArithmetic =
    x64Asm.match(/\b(?:unpcklpd|unpckhpd|addpd|subpd|mulpd|divpd|cmpltpd|cmplepd)\b/g)?.length ?? 0;
  expect(packedArithmetic).toBe(0);
});
