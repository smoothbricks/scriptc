import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (path: string): string => readFileSync(join(root, path), "utf8");

test("flake.nix pins match icu-inputs.mjs, toolchain.sha256, targets.mjs, and llvm-dist.mjs", async () => {
  const flake = read("flake.nix");

  const icuInputs = (await import(
    pathToFileURL(join(root, "packages/runtime-pack-common/scripts/icu-inputs.mjs")).href
  )) as {
    ICU_VERSION: string;
    ICU_SOURCE_URL: string;
    ICU_SOURCE_SHA256: string;
    ICU_DATA_URL: string;
    ICU_DATA_ZIP_SHA256: string;
  };
  expect(flake).toContain(`url = "${icuInputs.ICU_SOURCE_URL}";`);
  expect(flake).toContain(`sha256 = "${icuInputs.ICU_SOURCE_SHA256}";`);
  expect(flake).toContain(`url = "${icuInputs.ICU_DATA_URL}";`);
  expect(flake).toContain(`sha256 = "${icuInputs.ICU_DATA_ZIP_SHA256}";`);
  expect(flake).toContain(
    `ln -sfn "\${icuSourcesTarball}" node_modules/.cache/scriptc-icu-sources/icu4c-${icuInputs.ICU_VERSION}-sources.tgz`,
  );
  expect(flake).toContain(
    `ln -sfn "\${icuDataZip}" node_modules/.cache/scriptc-icu-data/icu4c-${icuInputs.ICU_VERSION}-data-bin-l.zip`,
  );

  const pins = new Map<string, string>();
  for (const line of read("scripts/toolchain.sha256").split("\n")) {
    const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (match) pins.set(match[2]!, match[1]!);
  }
  const zigVersion = /^ARG ZIG_VERSION=(.+)$/m.exec(read("Dockerfile.sandbox"))![1]!;
  expect(flake).toContain(`pname = "zig-bin";\n          version = "${zigVersion}";`);
  for (const arch of ["x86_64", "aarch64"]) {
    const archive = `zig-${arch}-linux-${zigVersion}.tar.xz`;
    const sha = pins.get(archive);
    expect(sha, `missing pin for ${archive}`).toBeDefined();
    expect(flake).toContain(`https://ziglang.org/download/${zigVersion}/${archive}`);
    expect(flake).toContain(`sha256 = "${sha}";`);
  }

  const targetsMod = (await import(
    pathToFileURL(join(root, "native/llvm-codegen/targets.mjs")).href
  )) as { nativeTargetCmakeArgs: string[] };
  const backendsArg = targetsMod.nativeTargetCmakeArgs.find((a) =>
    a.startsWith("-DSCRIPTC_TARGET_BACKENDS="),
  )!;
  const allowedArg = targetsMod.nativeTargetCmakeArgs.find((a) =>
    a.startsWith("-DSCRIPTC_ALLOWED_TARGETS="),
  )!;
  expect(flake).toContain(
    `-DSCRIPTC_TARGET_BACKENDS="${backendsArg.slice("-DSCRIPTC_TARGET_BACKENDS=".length)}"`,
  );
  const allowedMatch = /allowedTargets = builtins\.concatStringsSep "," \[([\s\S]*?)\];/.exec(
    flake,
  );
  expect(allowedMatch).not.toBeNull();
  const flakeTargets = [...allowedMatch![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  expect(flakeTargets.join(",")).toBe(allowedArg.slice("-DSCRIPTC_ALLOWED_TARGETS=".length));

  const llvmDist = (await import(
    pathToFileURL(join(root, "native/llvm-codegen/llvm-dist.mjs")).href
  )) as { LLVM_VERSION: string };
  expect(flake).toContain(`v.llvm_version !== "${llvmDist.LLVM_VERSION}"`);

  // Hardening stays enabled on llvmHelper and disabled only on mkRuntimePack.
  const hardeningMatches = flake.match(/hardeningDisable = \["all"\];/g) ?? [];
  expect(hardeningMatches).toHaveLength(1);
  const mkRuntimePackBlock = flake.slice(flake.indexOf("mkRuntimePack = {"));
  expect(mkRuntimePackBlock).toContain('hardeningDisable = ["all"];');
  expect(mkRuntimePackBlock).toContain("export CC=clang\n                export AR=ar");

  // Linux gnu packs build through Zig and their package build.mjs so runtime-pack.json stays canonical.
  for (const pkg of ["runtime-linux-x64-gnu", "runtime-linux-arm64-gnu"]) {
    expect(flake).toContain(
      `pkgName = "${pkg}";\n            buildScript = "packages/${pkg}/scripts/build.mjs";\n            useZig = true;`,
    );
  }

  // devShells use the shared mkZigPkg helper rather than raw pkgs.zig.
  const devShellsBlock = flake.slice(flake.indexOf("devShells = "));
  expect(devShellsBlock).toContain("zigPkg = mkZigPkg system pkgs;");
  expect(devShellsBlock).not.toContain("pkgs.zig");
});
