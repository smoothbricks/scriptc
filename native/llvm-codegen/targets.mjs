import { execFileSync } from "node:child_process";

/** Every host helper provides the same set of program object ABIs. */
export const nativeTargetCmakeArgs = [
  "-DSCRIPTC_TARGET_BACKENDS=AArch64;X86;WebAssembly",
  "-DSCRIPTC_ALLOWED_TARGETS=arm64-apple-macosx14.0.0,x86_64-apple-macosx14.0.0,x86_64-unknown-linux-gnu,aarch64-unknown-linux-gnu,x86_64-unknown-linux-musl,aarch64-unknown-linux-musl,x86_64-pc-windows-msvc,aarch64-pc-windows-msvc,wasm32-unknown-wasi,wasm32-unknown-unknown,arm64-apple-ios15.0.0,arm64-apple-ios15.0.0-simulator,aarch64-unknown-linux-android26",
];

/** Resolves LLVM's CMake config directory from LLVM_DIR or llvm-config 23.1.3 on PATH. */
export function resolveLlvmDir(requiredVersion = "23.1.3") {
  if (process.env.LLVM_DIR) return process.env.LLVM_DIR;
  try {
    const version = execFileSync("llvm-config", ["--version"], { encoding: "utf8" }).trim();
    if (version !== requiredVersion) {
      throw new Error(
        `llvm-config on PATH reported LLVM ${version}, expected ${requiredVersion}; set LLVM_DIR to an LLVM ${requiredVersion} lib/cmake/llvm directory`,
      );
    }
    const dir = execFileSync("llvm-config", ["--cmakedir"], { encoding: "utf8" }).trim();
    if (dir) return dir;
  } catch (error) {
    if (error instanceof Error && error.message.includes("llvm-config on PATH reported")) {
      throw error;
    }
  }
  throw new Error(
    `could not locate LLVM ${requiredVersion}: set LLVM_DIR to lib/cmake/llvm or put llvm-config ${requiredVersion} on PATH`,
  );
}
