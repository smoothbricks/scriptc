#pragma once

#include "pass-hooks.h"

#include <cstdint>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace llvm {
class Module;
template <typename T> class SmallVectorImpl;
class StringRef;
class TargetMachine;
} // namespace llvm

namespace scriptc {

struct EmitOptions {
  std::string Input;
  // One output per program partition; several require object output.
  std::vector<std::string> Outputs;
  std::string FileType = "obj";
  std::string Target;
  std::string OptLevel = "2";
  std::string RelocationModel = "pic";
  std::string DiagnosticFormat = "json";
  std::string SourcePath;
  // Runtime bitcode whose small functions are imported available_externally.
  std::vector<std::string> ImportBitcode;
  // Private directory for reusable partition artifacts; empty disables reuse.
  std::string CacheDirectory;
  // The most partitions the build compiles at once (0: one per hardware
  // thread). The caller caps it to the memory it has for code generation.
  unsigned Jobs = 0;
  // Instruments the program for IR profiling. The instrumented executable
  // writes raw profiles to this path pattern (LLVM_PROFILE_FILE overrides it
  // at run time). Empty: no instrumentation. With ProfileUse, the program is
  // optimized by that profile and instrumented again after inlining, which
  // records context-sensitive counts.
  std::string ProfileGenerate;
  // Indexed profile (.profdata) that guides optimization. Empty: none.
  std::string ProfileUse;
  // With ProfileUse: block counts (profile-blocks.h) that annotate the
  // functions whose control flow changed since the profile was collected.
  // Empty: none.
  std::string ProfileBlocks;
  // With ProfileUse: writes the block counts of the functions the profile
  // annotates to this path. Empty: none.
  std::string RecordProfileBlocks;
  // With several outputs: optimize the module whole and divide only its code
  // generation among the outputs.
  bool SplitCodegen = false;
  // How the emitter's generated dynamic-dispatch helpers are optimized:
  // "off" (the program's own level) or "light" (the O1 function
  // simplification over the large ones, and nothing more).
  std::string DispatchOpt = "off";
  // Skip the middle-end IR optimization pipeline and run only machine code
  // generation at OptLevel's CodeGenOptLevel (including parallel codegen).
  bool DisableLlvmPasses = false;
  // Parallel post-optimization code generation threads for a single object
  // output: 0 selects automatically when the module is large enough, 1
  // disables splitting, N > 1 splits into up to N parallel parts. Unset
  // checks SCRIPTC_CODEGEN_THREADS before defaulting to 0.
  std::optional<unsigned> CodegenThreads;
  // Pass plugins and extension-point pipelines the optimization pipeline
  // runs besides its own passes (pass-hooks.h).
  PassHookOptions Hooks;
};

std::optional<EmitOptions> parseEmitOptions(int Argc, char **Argv);
int emit(const EmitOptions &Options);

struct OptimizeOptions {
  std::string Input;
  std::string Output;
  // "ir" writes textual LLVM assembly (.ll); "bc" writes LLVM bitcode (.bc).
  std::string FileType = "ir";
  std::string Target;
  std::string OptLevel = "2";
  std::string RelocationModel = "pic";
  std::string DiagnosticFormat = "json";
  std::string SourcePath;
  // Maximum worker threads for parallel optimization (0: hardware concurrency,
  // 1: run the single-module pipeline directly).
  unsigned Jobs = 0;
  // Number of ThinLTO partitions to split into for parallel middle-end
  // optimization (0: select automatically from module size and Jobs,
  // 1: run the single-module pipeline directly).
  unsigned Partitions = 0;
  // Pass plugins and extension-point pipelines the optimization pipeline
  // runs besides its own passes (pass-hooks.h).
  PassHookOptions Hooks;
};

std::optional<OptimizeOptions> parseOptimizeOptions(int Argc, char **Argv);
int optimizeIr(const OptimizeOptions &Options);

// Zero-copy in-memory entry points shared with the embedded C ABI.
std::optional<std::string> optimizeIrInMemory(const OptimizeOptions &Options,
                                              llvm::StringRef InputIR,
                                              llvm::SmallVectorImpl<char> &Out);
std::optional<std::string> emitObjFromMemory(const EmitOptions &Options,
                                             llvm::StringRef InputIR);

// How a profile matched the functions of one optimized module: functions
// that received its counts, functions whose control flow changed since it
// was collected, and functions it has no record of. The annotated and the
// mismatched functions are also listed by profile name, with the sum of the
// profile's counters for each, so a changed hot function can weigh more than
// a changed cold one.
struct ModuleProfileMatch {
  uint64_t Annotated = 0;
  uint64_t Mismatched = 0;
  uint64_t Missing = 0;
  std::vector<std::pair<std::string, uint64_t>> AnnotatedCounts;
  std::vector<std::pair<std::string, uint64_t>> MismatchedCounts;
};

// Optimizes `M` with the per-module default pipeline at `OptLevel`, as `emit`
// does for a whole program, with IR instrumentation when `Instrument` is set
// or annotation from the indexed `ProfileUse` profile. Instrumentation writes
// raw profiles to the `ProfileGenerate` pattern; an empty pattern names no
// file, so the program that links the module names it. Returns an error
// message, or nothing on success.
std::optional<std::string> optimizeModule(llvm::Module &M,
                                          llvm::TargetMachine &Machine,
                                          const std::string &OptLevel,
                                          bool Instrument,
                                          const std::string &ProfileGenerate,
                                          const std::string &ProfileUse,
                                          ModuleProfileMatch &Match);

} // namespace scriptc
