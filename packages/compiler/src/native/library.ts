import type { NativeOptimization } from "../backend/optimization.js";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { carriesDebugSources } from "../backend/executable-features.js";
import { requireNativeArtifact, runNativeTool } from "../backend/native-tools.js";
import { localizeElfObject, mergeAndLocalizeCoffObjects } from "../backend/object-localize.js";
import { RuntimePackError } from "../backend/runtime-pack-core.js";
import type { NativeRuntimePack } from "../backend/runtime-pack-native.js";
import { executableOptimizationLinkerArgs, type NativeTargetSpec } from "../backend/targets.js";
import type { NativeToolchain } from "./toolchain.js";

function archiver(toolchain: NativeToolchain): { executable: string; args: string[] } {
  if (toolchain.archiver !== undefined)
    return { executable: toolchain.archiver, args: toolchain.archiverArgs ?? [] };
  const zig = /(?:^|[\\/])zig(?:\.exe)?$/.test(toolchain.linker);
  return zig ? { executable: toolchain.linker, args: ["ar"] } : { executable: "ar", args: [] };
}

/** Archive member names are untrusted package data, even after digest verification. */
export function runtimeArchiveMembers(listing: string): string[] {
  const names = listing
    .trim()
    .split(/\r?\n/)
    .filter((name) => name !== "" && name !== "__.SYMDEF" && name !== "__.SYMDEF SORTED");
  if (
    new Set(names).size !== names.length ||
    names.some((name) => !/^[A-Za-z0-9_.-]+\.o$/.test(name))
  ) {
    throw new RuntimePackError(
      "runtime vendor archive has invalid or duplicate object members",
      "invalid",
    );
  }
  return names;
}

/** Localize the runtime without changing the library's declared C ABI. */
export function localizeNativeLibrary(
  toolchain: NativeToolchain,
  stage: string,
  roots: string[],
  support: string[],
  keep: string[],
): string {
  const combined = join(stage, "library.localized.o");
  const platform = toolchain.target.platform;
  if (platform === "win32") {
    writeFileSync(
      combined,
      mergeAndLocalizeCoffObjects(
        roots.map((path) => readFileSync(path)),
        support.map((path) => readFileSync(path)),
        new Set(keep),
        {
          roots: roots.map((path) => basename(path)),
          support: support.map((path) => basename(path)),
        },
      ),
    );
    return combined;
  }
  const ar = archiver(toolchain);
  const supportArgs: string[] = [];
  if (support.length > 0) {
    const archive = join(stage, "support.a");
    runNativeTool(ar.executable, [...ar.args, "rcs", archive, ...support], undefined, {
      ...process.env,
      ZERO_AR_DATE: "1",
    });
    supportArgs.push(archive);
  }
  if (platform === "darwin") {
    if (process.platform !== "darwin")
      throw new Error("Mach-O library localization requires a macOS host");
    const symbols = join(stage, "public.syms");
    writeFileSync(symbols, keep.map((name) => `_${name}\n`).join(""));
    runNativeTool(toolchain.relocatableLinker ?? "ld", [
      "-r",
      ...roots,
      ...supportArgs,
      "-o",
      combined,
      "-exported_symbols_list",
      symbols,
    ]);
  } else if (platform === "linux") {
    runNativeTool(toolchain.linker, [
      ...toolchain.linkerArgs,
      "-target",
      toolchain.target.linkerTargetTriple,
      "-nostdlib",
      "-r",
      ...roots,
      ...supportArgs,
      "-o",
      combined,
    ]);
    writeFileSync(combined, localizeElfObject(readFileSync(combined), new Set(keep)));
  } else throw new Error(`library localization is unavailable for ${toolchain.target.name}`);
  requireNativeArtifact(combined);
  return combined;
}

export function archiveNativeLibrary(options: {
  toolchain: NativeToolchain;
  programObject: string;
  outputPath: string;
  stage: string;
  runtime: NativeRuntimePack;
  localizeSymbols?: string[];
}): void {
  const { toolchain, stage } = options;
  const ar = archiver(toolchain);
  const program = options.programObject;
  const support = [...options.runtime.runtimeObjects];
  for (let index = 0; index < options.runtime.archives.length; index++) {
    const archive = options.runtime.archives[index]!;
    const members = runtimeArchiveMembers(runNativeTool(ar.executable, [...ar.args, "t", archive]));
    const directory = join(stage, `vendor-${index}`);
    mkdirSync(directory);
    if (members.length > 0)
      runNativeTool(ar.executable, [...ar.args, "x", archive, ...members], directory);
    support.push(...members.map((name) => join(directory, name)));
  }
  const objects =
    options.localizeSymbols === undefined
      ? [program, ...support]
      : [localizeNativeLibrary(toolchain, stage, [program], support, options.localizeSymbols)];
  runNativeTool(ar.executable, [...ar.args, "rcs", options.outputPath, ...objects], undefined, {
    ...process.env,
    ZERO_AR_DATE: "1",
  });
  requireNativeArtifact(options.outputPath);
}

export function linkNativeWasmLibrary(options: {
  toolchain: NativeToolchain;
  programObject: string;
  outputPath: string;
  runtime: NativeRuntimePack;
  optimization: NativeOptimization;
  exports: string[];
}): void {
  const { toolchain, runtime } = options;
  runNativeTool(toolchain.linker, [
    ...toolchain.linkerArgs,
    "-target",
    toolchain.target.linkerTargetTriple,
    "-mexec-model=reactor",
    ...executableOptimizationLinkerArgs("wasi", options.optimization),
    ...options.exports.map((name) => `-Wl,--export=${name}`),
    options.programObject,
    ...runtime.runtimeObjects,
    ...runtime.archives,
    ...runtime.systemLibraries.map((name) => `-l${name}`),
    "-o",
    options.outputPath,
  ]);
  requireNativeArtifact(options.outputPath);
}

const EMPTY_KEEP_SYMBOLS = new Set<string>();

function hostArchMatchesTarget(arch: NativeTargetSpec["architecture"]): boolean {
  return (
    (arch === "arm64" && process.arch === "arm64") || (arch === "x64" && process.arch === "x64")
  );
}

function findExecutableOnPath(candidates: readonly string[]): string | null {
  const pathEnv = process.env["PATH"] ?? "";
  if (pathEnv === "") return null;
  const dirs = pathEnv.split(delimiter);
  for (const name of candidates) {
    for (const dir of dirs) {
      if (dir === "") continue;
      const candidate = join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Not executable in this PATH directory.
      }
    }
  }
  return null;
}

function commandAvailable(command: string): boolean {
  if (command === "") return false;
  if (isAbsolute(command)) return existsSync(command);
  return findExecutableOnPath([command]) !== null;
}

/** Whether this host can relocatably merge ThinLTO partition objects into one
 * object file while demoting partition-promoted hidden symbols back to local
 * linkage. */
export function canMergeNativePartitionObjects(
  toolchain: NativeToolchain,
  optimization: NativeOptimization,
  strip = false,
): boolean {
  const target = toolchain.target;
  if (target.objectFormat === "macho") {
    // Apple ld -r strips DWARF debug info, so keep single-object emission on
    // Mach-O when debug symbols are carried.
    if (carriesDebugSources(optimization, strip)) return false;
    return (
      process.platform === "darwin" &&
      (target.architecture === "arm64" || target.architecture === "x64")
    );
  }
  if (target.objectFormat === "elf") {
    if (process.platform === "linux" && hostArchMatchesTarget(target.architecture)) {
      if (toolchain.relocatableLinker !== undefined) return true;
      if (findExecutableOnPath(["ld.lld", "ld"]) !== null) return true;
      return commandAvailable(toolchain.linker);
    }
    return commandAvailable(toolchain.linker);
  }
  return false;
}

/** Relocatably merges ThinLTO partition objects into a single object at
 * `outputPath`, demoting partition-promoted hidden symbols back to local
 * linkage while keeping all externally visible definitions intact. */
export function mergeNativePartitionObjects(
  toolchain: NativeToolchain,
  stage: string,
  partPaths: readonly string[],
  outputPath: string,
): void {
  const target = toolchain.target;
  const staged = join(stage, "merged-partitions" + target.outputSuffixes.obj);
  try {
    if (target.objectFormat === "macho") {
      const arch = target.architecture === "arm64" ? "arm64" : "x86_64";
      // Apple ld64 `-r` without `-keep_private_externs` automatically demotes
      // private extern (hidden) symbols back to non-external local symbols.
      runNativeTool(toolchain.relocatableLinker ?? "ld", [
        "-r",
        "-arch",
        arch,
        ...partPaths,
        "-o",
        staged,
      ]);
    } else if (target.objectFormat === "elf") {
      const relocLd =
        process.platform === "linux" && hostArchMatchesTarget(target.architecture)
          ? (toolchain.relocatableLinker ?? findExecutableOnPath(["ld.lld", "ld"]))
          : null;
      if (relocLd !== null) {
        runNativeTool(relocLd, ["-r", "--force-group-allocation", ...partPaths, "-o", staged]);
      } else {
        runNativeTool(toolchain.linker, [
          ...toolchain.linkerArgs,
          "-target",
          target.linkerTargetTriple,
          "-nostdlib",
          "-r",
          ...partPaths,
          "-o",
          staged,
        ]);
      }
      writeFileSync(
        staged,
        localizeElfObject(readFileSync(staged), EMPTY_KEEP_SYMBOLS, { demoteHiddenOnly: true }),
      );
    } else {
      throw new Error(
        `partition object merge is unsupported for object format '${target.objectFormat}'`,
      );
    }
    requireNativeArtifact(staged);
    renameSync(staged, outputPath);
  } catch (err) {
    try {
      rmSync(staged, { force: true });
    } catch {
      // Ignore cleanup error on failure path.
    }
    throw err;
  }
}
