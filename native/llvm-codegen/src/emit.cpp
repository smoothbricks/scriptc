#include "emit.h"

#include "cache.h"
#include "cpu-copies.h"
#include "diagnostics.h"
#include "object-merge.h"
#include "partition.h"
#include "pass-hooks.h"
#include "profile-blocks.h"
#include "runtime-import.h"
#include "target.h"

#include "llvm/ADT/Any.h"
#include "llvm/ADT/STLExtras.h"
#include "llvm/ADT/SmallPtrSet.h"
#include "llvm/ADT/SmallString.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/ADT/StringMap.h"
#include "llvm/ADT/StringRef.h"
#include "llvm/ADT/StringSet.h"
#include "llvm/Analysis/LoopInfo.h"
#include "llvm/Analysis/ProfileSummaryInfo.h"
#include "llvm/Analysis/RuntimeLibcallInfo.h"
#include "llvm/Analysis/TargetLibraryInfo.h"
#include "llvm/Bitcode/BitcodeReader.h"
#include "llvm/Bitcode/BitcodeWriter.h"
#include "llvm/Bitcode/BitcodeWriterPass.h"
#include "llvm/CodeGen/MachineDominators.h"
#include "llvm/CodeGen/MachineFunction.h"
#include "llvm/CodeGen/MachineFunctionPass.h"
#include "llvm/CodeGen/MachineModuleInfo.h"
#include "llvm/IR/DebugInfo.h"
#include "llvm/IR/DebugInfoMetadata.h"
#include "llvm/IR/DiagnosticHandler.h"
#include "llvm/IR/DiagnosticInfo.h"
#include "llvm/IR/DiagnosticPrinter.h"
#include "llvm/IR/GlobalIFunc.h"
#include "llvm/IR/IntrinsicInst.h"
#include "llvm/IR/Intrinsics.h"
#include "llvm/IR/LegacyPassManager.h"
#include "llvm/IR/Module.h"
#include "llvm/IR/ModuleSummaryIndex.h"
#include "llvm/IR/Verifier.h"
#include "llvm/IRReader/IRReader.h"
#include "llvm/Linker/Linker.h"
#include "llvm/LTO/LTO.h"
#include "llvm/Pass.h"
#include "llvm/PassInfo.h"
#include "llvm/PassRegistry.h"
#include "llvm/Passes/PassBuilder.h"
#include "llvm/ProfileData/InstrProf.h"
#include "llvm/ProfileData/InstrProfReader.h"
#include "llvm/Support/CommandLine.h"
#include "llvm/Support/PGOOptions.h"
#include "llvm/Support/VirtualFileSystem.h"
#include "llvm/Support/Caching.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/MemoryBuffer.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/Process.h"
#include "llvm/Support/SHA256.h"
#include "llvm/Support/SourceMgr.h"
#include "llvm/Support/ThreadPool.h"
#include "llvm/Support/Threading.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/raw_ostream.h"
#include "llvm/Target/TargetMachine.h"
#include "llvm/TargetParser/Triple.h"
#include "llvm/Transforms/IPO/DeadArgumentElimination.h"
#include "llvm/Transforms/IPO/GlobalDCE.h"
#include "llvm/Transforms/IPO/GlobalOpt.h"
#include "llvm/Transforms/IPO/Inliner.h"
#include "llvm/Transforms/IPO/SCCP.h"
#include "llvm/Transforms/Scalar/CorrelatedValuePropagation.h"
#include "llvm/Transforms/Scalar/SimplifyCFG.h"
#include "llvm/Transforms/Utils/SplitModule.h"
#include "llvm/Transforms/Utils/ValueMapper.h"

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <atomic>
#include <mutex>
#include <optional>
#include <string>
#include <system_error>
#include <vector>

using namespace llvm;

namespace scriptc {

static constexpr size_t MaxPartitions = 64;
// The thin link's import allowance for hot and hottest call edges, as a
// multiple of the usual size limit, in builds with a profile. See
// limitProfileImports().
static constexpr const char *ProfileImportMultiplier = "2";
// The thin link's size limit, in instructions, for a callee it imports into
// a partition that calls it. See limitImports().
static constexpr const char *ImportInstructionLimit = "40";

std::optional<EmitOptions> parseEmitOptions(int Argc, char **Argv) {
  EmitOptions Options;
  Options.Target = DefaultTarget.str();
  for (int I = 2; I < Argc; ++I) {
    StringRef Arg(Argv[I]);
    if (Arg == "--disable-llvm-passes") {
      Options.DisableLlvmPasses = true;
      continue;
    }
    if (!Arg.starts_with("--") || I + 1 >= Argc)
      return std::nullopt;
    StringRef Value(Argv[++I]);
    if (Arg == "--input")
      Options.Input = Value.str();
    else if (Arg == "--output")
      Options.Outputs.push_back(Value.str());
    else if (Arg == "--filetype")
      Options.FileType = Value.str();
    else if (Arg == "--target")
      Options.Target = Value.str();
    else if (Arg == "--opt-level")
      Options.OptLevel = Value.str();
    else if (Arg == "--relocation-model")
      Options.RelocationModel = Value.str();
    else if (Arg == "--diagnostic-format")
      Options.DiagnosticFormat = Value.str();
    else if (Arg == "--source-path")
      Options.SourcePath = Value.str();
    else if (Arg == "--import-bitcode")
      Options.ImportBitcode.push_back(Value.str());
    else if (Arg == "--cache-dir")
      Options.CacheDirectory = Value.str();
    else if (Arg == "--jobs") {
      if (Value.getAsInteger(10, Options.Jobs) || Options.Jobs > 1024)
        return std::nullopt;
    }
    else if (Arg == "--codegen-threads") {
      unsigned Threads = 0;
      if (Value.getAsInteger(10, Threads) || Threads > 1024)
        return std::nullopt;
      Options.CodegenThreads = Threads;
    }
    else if (Arg == "--profile-generate")
      Options.ProfileGenerate = Value.str();
    else if (Arg == "--profile-use")
      Options.ProfileUse = Value.str();
    else if (Arg == "--profile-blocks")
      Options.ProfileBlocks = Value.str();
    else if (Arg == "--record-profile-blocks")
      Options.RecordProfileBlocks = Value.str();
    else if (Arg == "--split" && Value == "codegen")
      Options.SplitCodegen = true;
    else if (Arg == "--dispatch-opt" && (Value == "off" || Value == "light"))
      Options.DispatchOpt = Value.str();
    else if (Arg == "--load-pass-plugin")
      Options.Hooks.Plugins.push_back(Value.str());
    else if (Arg == "--passes-ep" && Options.Hooks.addPipeline(Value))
      continue;
    else
      return std::nullopt;
  }
  if (Options.Input.empty() || Options.Outputs.empty())
    return std::nullopt;
  return Options;
}

std::optional<OptimizeOptions> parseOptimizeOptions(int Argc, char **Argv) {
  OptimizeOptions Options;
  Options.Target = DefaultTarget.str();
  for (int I = 2; I < Argc; ++I) {
    StringRef Arg(Argv[I]);
    if (!Arg.starts_with("--") || I + 1 >= Argc)
      return std::nullopt;
    StringRef Value(Argv[++I]);
    if (Arg == "--input")
      Options.Input = Value.str();
    else if (Arg == "--output")
      Options.Output = Value.str();
    else if (Arg == "--filetype")
      Options.FileType = Value.str();
    else if (Arg == "--target")
      Options.Target = Value.str();
    else if (Arg == "--opt-level")
      Options.OptLevel = Value.str();
    else if (Arg == "--relocation-model")
      Options.RelocationModel = Value.str();
    else if (Arg == "--diagnostic-format")
      Options.DiagnosticFormat = Value.str();
    else if (Arg == "--source-path")
      Options.SourcePath = Value.str();
    else if (Arg == "--jobs") {
      if (Value.getAsInteger(10, Options.Jobs) || Options.Jobs > 1024)
        return std::nullopt;
    } else if (Arg == "--partitions") {
      if (Value.getAsInteger(10, Options.Partitions) ||
          Options.Partitions > MaxPartitions)
        return std::nullopt;
    } else if (Arg == "--load-pass-plugin")
      Options.Hooks.Plugins.push_back(Value.str());
    else if (Arg == "--passes-ep" && Options.Hooks.addPipeline(Value))
      continue;
    else
      return std::nullopt;
  }
  if (Options.Input.empty() || Options.Output.empty())
    return std::nullopt;
  return Options;
}

struct OptimizationPolicy {
  OptimizationLevel Level = OptimizationLevel::O2;
  bool OptSize = false;
  bool MinSize = false;
};

static OptimizationPolicy optimizationPolicy(StringRef Level) {
  if (Level == "0")
    return {OptimizationLevel::O0, false, false};
  if (Level == "1")
    return {OptimizationLevel::O1, false, false};
  if (Level == "3")
    return {OptimizationLevel::O3, false, false};
  if (Level == "s")
    return {OptimizationLevel::O2, true, false};
  if (Level == "z")
    return {OptimizationLevel::O2, true, true};
  return {OptimizationLevel::O2, false, false};
}

// LLVM 23 removed OptimizationLevel::Os and OptimizationLevel::Oz; size
// optimization is driven by optsize / minsize function attributes with O2.
static void applySizeAttributes(Module &M, OptimizationPolicy Policy) {
  if (!Policy.OptSize && !Policy.MinSize)
    return;
  for (Function &F : M) {
    if (F.isDeclaration() || F.hasFnAttribute(Attribute::OptimizeNone))
      continue;
    if (Policy.OptSize)
      F.addFnAttr(Attribute::OptimizeForSize);
    if (Policy.MinSize)
      F.addFnAttr(Attribute::MinSize);
  }
}

namespace {

struct EmitFailure {
  std::string Code;
  std::string Message;
};

// Library defaults leave SLP vectorization disabled. Enable both
// vectorizers for speed builds, and the loop tuning an O3 build expects,
// without permitting floating-point reassociation or changing the
// size/debug optimization policies.
PipelineTuningOptions tuningFor(OptimizationPolicy Policy) {
  PipelineTuningOptions Tuning;
  if (!Policy.OptSize && !Policy.MinSize &&
      (Policy.Level == OptimizationLevel::O2 ||
       Policy.Level == OptimizationLevel::O3)) {
    Tuning.LoopVectorization = true;
    Tuning.SLPVectorization = true;
  }
  if (!Policy.OptSize && !Policy.MinSize &&
      Policy.Level == OptimizationLevel::O3) {
    Tuning.LoopInterleaving = true;
    Tuning.LoopUnrolling = true;
    Tuning.CallGraphProfile = true;
  }
  return Tuning;
}

// The emitter's generated dynamic-dispatch helpers (emit-function.ts,
// "dyn.class"): the class-operation bodies it builds for untyped property
// and method access. They are large, called directly from program code, and
// rarely inlined, so their own optimization spends most of its time on
// passes whose result the program cannot observe; a release build may run
// them at a cheaper level than the program code around them. Their mangled
// names (`sc_f_`/`sc_bf_` + `%dyn.class` with `%` and `.` encoded) carry the
// prefix through parsing.
constexpr StringLiteral DispatchHelperPrefixes[] = {
    "sc_f__x25_dyn_class_", "sc_bf__x25_dyn_class_"};

enum class DispatchOptimization { Off, Light };

// The treatment of the generated dispatch helpers, from --dispatch-opt.
// An unoptimized build has no level to lower.
DispatchOptimization dispatchOptimization(const EmitOptions &Options) {
  if (Options.OptLevel == "0")
    return DispatchOptimization::Off;
  return StringRef(Options.DispatchOpt) == "light" ? DispatchOptimization::Light
                                                   : DispatchOptimization::Off;
}

bool isDispatchHelper(const Function &F) {
  StringRef Name = F.getName();
  return any_of(DispatchHelperPrefixes, [&](StringLiteral Prefix) {
    return Name.starts_with(Prefix);
  });
}

// Whether the ProfileUse profile also holds context-sensitive counts, which
// a second instrumentation after inlining recorded (inspectProfile).
bool ContextProfile = false;

// The profile-guided optimization a build asks for:
// - IR instrumentation that writes raw profiles to the ProfileGenerate
//   pattern;
// - annotation from the indexed ProfileUse profile, and from its
//   context-sensitive counts after inlining when it has them;
// - with both, annotation from ProfileUse and a second instrumentation after
//   inlining that writes context-sensitive counts to the ProfileGenerate
//   pattern. `scriptc merge-profiles` adds them to the first profile.
// Functions the profile does not describe, or whose control flow changed
// since it was collected, are optimized as without one, so a stale profile
// loses only its gain.
std::optional<PGOOptions> profileOptions(const EmitOptions &Options) {
  if (!Options.ProfileGenerate.empty() && !Options.ProfileUse.empty())
    return PGOOptions(Options.ProfileUse, Options.ProfileGenerate, "", "",
                      PGOOptions::IRUse, PGOOptions::CSIRInstr);
  if (!Options.ProfileGenerate.empty())
    return PGOOptions(Options.ProfileGenerate, "", "", "",
                      PGOOptions::IRInstr);
  if (!Options.ProfileUse.empty())
    return PGOOptions(Options.ProfileUse, "", "", "", PGOOptions::IRUse,
                      ContextProfile ? PGOOptions::CSIRUse
                                     : PGOOptions::NoCSAction);
  return std::nullopt;
}

// Block placement by the extended TSP model, which needs the exact block
// counts a context-sensitive profile gives. The option is process-wide, and
// a resident server answers many emits in one process, so each emit resets it
// to its default, as a one-shot helper starts, and a profile emit turns it on.
void setExtTspPlacement(bool Enabled) {
  cl::Option *Option =
      cl::getRegisteredOptions().lookup("enable-ext-tsp-block-placement");
  if (Option == nullptr) return;
  // A single-valued option rejects a second occurrence and keeps the value of
  // the first, so the reset is what lets the next emit change it.
  Option->reset();
  if (!Enabled) return;
  Option->addOccurrence(0, "enable-ext-tsp-block-placement", "true");
}

// With a profile, the thin link imports the callees of hot call edges up to
// 10 times, and of the hottest edges up to 100 times, the usual size limit,
// into every partition that calls them. On large programs that triples the
// build's time and memory for no measurable run-time gain over a much smaller
// allowance, so profile builds use that one. The importer's limits are
// process-wide options; the helper sets them once.
void limitProfileImports() {
  static const bool Limited = [] {
    auto Registered = cl::getRegisteredOptions();
    for (StringRef Name :
         {"import-hot-multiplier", "import-critical-multiplier"})
      if (cl::Option *Option = Registered.lookup(Name))
        Option->addOccurrence(0, Name, ProfileImportMultiplier);
    return true;
  }();
  (void)Limited;
}

// The thin link imports a callee of up to 100 instructions, LLVM's default,
// into every partition that calls it, and each partition then optimizes and
// compiles its imported copies again. On tsc-ts (64 partitions) a limit of 40
// takes about 7% off the helper's time, and the program runs as fast; 30 and
// below made it run 1-8% slower. The limit is a process-wide option; reset it
// per command so `optimize` and O3 `emit` can keep LLVM's default (100) while
// other multi-output `emit` levels use 40 even in a resident `serve` process.
void setImportInstructionLimit(StringRef Limit) {
  cl::Option *Option =
      cl::getRegisteredOptions().lookup("import-instr-limit");
  if (Option == nullptr)
    return;
  Option->reset();
  if (!Limit.empty())
    Option->addOccurrence(0, "import-instr-limit", Limit);
}

void setImportInstructionLimit(OptimizationLevel Level) {
  setImportInstructionLimit(Level == OptimizationLevel::O3 ? "" : ImportInstructionLimit);
}

void limitImports() { setImportInstructionLimit(ImportInstructionLimit); }

// Drops the names of a partition's struct types before its summary is
// written. Every partition declares the program's types under the same
// names, and a thin link loads the importing partition and the partitions
// it imports from into one context, which tells same-named types apart by
// appending a counter that runs across the whole link. An edit that adds a
// type anywhere shifts the counter, so the module after importing, the
// object cache key, changed in partitions whose code had not. Unnamed types
// carry no such suffix; importing still matches them by their bodies.
struct UnnameStructTypes : PassInfoMixin<UnnameStructTypes> {
  PreservedAnalyses run(Module &M, ModuleAnalysisManager &) {
    for (StructType *Type : M.getIdentifiedStructTypes())
      Type->setName("");
    return PreservedAnalyses::all();
  }
  static bool isRequired() { return true; }
};

// How the --profile-use profile matched the functions it annotated, summed
// over partitions: functions that received its counts, functions whose
// control flow changed since it was collected (hash mismatch), and functions
// it has no record of (new since it was collected, or never run in training
// when the profile was merged with --sparse). A partition reused from the cache
// without its counts is counted in Unknown. Recovered counts the mismatched
// functions that --profile-blocks annotated, so it never exceeds Mismatched.
// The two weights sum the profile's counters for the annotated and for the
// mismatched functions, so a changed hot function weighs more than a changed
// cold one.
struct ProfileMatch {
  std::atomic<uint64_t> Annotated{0};
  std::atomic<uint64_t> Mismatched{0};
  std::atomic<uint64_t> Missing{0};
  std::atomic<uint64_t> Recovered{0};
  std::atomic<uint64_t> Unknown{0};
  std::atomic<uint64_t> AnnotatedCounts{0};
  std::atomic<uint64_t> MismatchedCounts{0};
  // Set once the annotation before inlining has run. The context-sensitive
  // annotation after inlining, which a single-module pipeline also runs,
  // reports its mismatched and missing functions again; they are not
  // counted twice.
  std::atomic<bool> Counted{false};

  void add(const ProfileMatch &Other) {
    Annotated += Other.Annotated;
    Mismatched += Other.Mismatched;
    Missing += Other.Missing;
    Recovered += Other.Recovered;
    AnnotatedCounts += Other.AnnotatedCounts;
    MismatchedCounts += Other.MismatchedCounts;
  }

  std::string serialize() const {
    return formatv("{0} {1} {2} {3} {4} {5}", Annotated.load(),
                   Mismatched.load(), Missing.load(), Recovered.load(),
                   AnnotatedCounts.load(), MismatchedCounts.load())
        .str();
  }

  bool deserialize(StringRef Text) {
    SmallVector<StringRef, 6> Parts;
    Text.split(Parts, ' ');
    uint64_t Values[6];
    if (Parts.size() != 6)
      return false;
    for (size_t I = 0; I < 6; ++I)
      if (Parts[I].getAsInteger(10, Values[I]))
        return false;
    Annotated += Values[0];
    Mismatched += Values[1];
    Missing += Values[2];
    Recovered += Values[3];
    AnnotatedCounts += Values[4];
    MismatchedCounts += Values[5];
    return true;
  }
};

// Counts the profile annotation's hash-mismatch and missing-function
// warnings instead of printing them. Every other diagnostic takes the
// context's default handling.
class ProfileMatchHandler : public DiagnosticHandler {
public:
  explicit ProfileMatchHandler(
      ProfileMatch &Match, std::vector<std::string> *MismatchedNames = nullptr)
      : Match(Match), MismatchedNames(MismatchedNames) {}

  bool handleDiagnostics(const DiagnosticInfo &Info) override {
    if (Info.getKind() != DK_PGOProfile)
      return false;
    std::string Message;
    raw_string_ostream Stream(Message);
    DiagnosticPrinterRawOStream Printer(Stream);
    Info.print(Printer);
    bool Mismatched = StringRef(Message).contains("hash mismatch");
    if (!Mismatched &&
        !StringRef(Message).contains_insensitive("no profile data"))
      return false;
    if (Match.Counted)
      return true;
    if (!Mismatched) {
      ++Match.Missing;
      return true;
    }
    ++Match.Mismatched;
    // "...(hash mismatch) <function> Hash = <hash>"
    if (MismatchedNames != nullptr) {
      StringRef Name = StringRef(Message).split("(hash mismatch) ").second;
      MismatchedNames->push_back(Name.split(" Hash = ").first.str());
    }
    return true;
  }

private:
  ProfileMatch &Match;
  std::vector<std::string> *MismatchedNames;
};

// The annotation warns about functions the profile does not describe only
// when asked; the match counts need those warnings. Process-wide, set once.
void reportMissingProfiles() {
  static const bool Reported = [] {
    if (cl::Option *Option =
            cl::getRegisteredOptions().lookup("pgo-warn-missing-function"))
      Option->addOccurrence(0, "pgo-warn-missing-function", "true");
    return true;
  }();
  (void)Reported;
}

// The --profile-blocks counts, read once before any partition needs them
// (inspectProfile), or null without them.
std::unique_ptr<BlockCounts> FallbackCounts;
// The block counts a --record-profile-blocks build collects, or null.
std::unique_ptr<BlockRecorder> Recorder;

// Whether the profile annotation found F's control flow changed: it tags
// such a function with this annotation.
bool hasHashMismatchTag(const Function &F) {
  if (const MDNode *Annotation = F.getMetadata(LLVMContext::MD_annotation))
    for (const MDOperand &Operand : Annotation->operands())
      if (const auto *Name = dyn_cast<MDString>(Operand))
        if (Name->getString() == "instr_prof_hash_mismatch")
          return true;
  return false;
}

// Whether F has counts from a profile.
bool hasProfileCounts(const Function &F) {
  return F.getEntryCount().has_value();
}

// Runs right after the profile annotation, before inlining and dead code
// elimination change the functions it annotated: counts them and records
// their block counts, then annotates from FallbackCounts the functions whose
// control flow changed, and the functions the profile has no record of that
// FallbackCounts records as never run. A sparse profile leaves out the
// functions its training never ran; the block counts name them, so they get
// an entry count of 0 and LLVM optimizes them as cold code, as a profile with
// zero counts would make it. A function neither names keeps no counts, as
// without block counts: it was added after the profile was collected.
// Returns the analyses that remain valid.
PreservedAnalyses afterProfileAnnotation(Module &M, ProfileMatch &Match) {
  std::vector<Function *> Mismatched;
  std::vector<Function *> Unrecorded;
  for (Function &F : M) {
    if (F.isDeclaration())
      continue;
    if (!hasProfileCounts(F)) {
      if (hasHashMismatchTag(F))
        Mismatched.push_back(&F);
      else
        Unrecorded.push_back(&F);
      continue;
    }
    ++Match.Annotated;
    if (Recorder)
      Recorder->add(F);
  }
  if (Recorder)
    for (Function *F : Unrecorded)
      Recorder->addNeverRan(*F);
  if (!FallbackCounts)
    return PreservedAnalyses::all();
  ProfileSummaryInfo Summary(M);
  PreservedAnalyses Preserved = PreservedAnalyses::all();
  for (Function *F : Mismatched) {
    auto Record = FallbackCounts->find(F->getName());
    if (Record == FallbackCounts->end())
      continue;
    annotateFromBlocks(*F, Record->second, Summary);
    ++Match.Recovered;
    Preserved = PreservedAnalyses::none();
  }
  for (Function *F : Unrecorded) {
    auto Record = FallbackCounts->find(F->getName());
    if (Record == FallbackCounts->end() || Record->second.EntryCount != 0)
      continue;
    annotateFromBlocks(*F, Record->second, Summary);
    Preserved = PreservedAnalyses::none();
  }
  return Preserved;
}

// Prints the profile match as the successful emit's one line of JSON.
void reportProfileMatch(const ProfileMatch &Match) {
  json::Object Profile{{"annotated", Match.Annotated.load()},
                       {"mismatched", Match.Mismatched.load()},
                       {"missing", Match.Missing.load()},
                       {"recovered", Match.Recovered.load()},
                       {"unknown_partitions", Match.Unknown.load()},
                       {"annotated_counts", Match.AnnotatedCounts.load()},
                       {"mismatched_counts", Match.MismatchedCounts.load()}};
  json::Object Response{{"ok", true}, {"profile", std::move(Profile)}};
  outs() << formatv("{0}\n", json::Value(std::move(Response)));
}

// The sum of each function's counters in the indexed profile at `Path`, by
// profile name. A one-shot helper reads one profile in its process; a resident
// server answers many emits with whatever profile each one names, so the
// totals belong to one emit: resetProfileCounts clears them, and the first
// weight of the emit reads the profile that emit named. An unreadable profile
// has no counts (the annotation reports it).
StringMap<uint64_t> ProfileCounts;
std::string ProfileCountsPath;
bool ProfileCountsLoaded = false;
// A multi-partition emit weighs its partitions on threads, so each of them
// asks for the totals while the others may be filling them. The lock makes the
// first asker read the profile and the others wait for a complete map, which
// then stays unchanged until the next emit resets it on one thread.
std::mutex ProfileCountsMutex;

void resetProfileCounts() {
  std::lock_guard<std::mutex> Lock(ProfileCountsMutex);
  ProfileCounts.clear();
  ProfileCountsPath.clear();
  ProfileCountsLoaded = false;
}

const StringMap<uint64_t> &profileCounts(const std::string &Path) {
  std::lock_guard<std::mutex> Lock(ProfileCountsMutex);
  if (ProfileCountsLoaded && ProfileCountsPath == Path) return ProfileCounts;
  ProfileCounts.clear();
  ProfileCountsPath = Path;
  Expected<std::unique_ptr<IndexedInstrProfReader>> Reader =
      IndexedInstrProfReader::create(Path, *vfs::getRealFileSystem());
  if (!Reader) {
    consumeError(Reader.takeError());
    ProfileCountsLoaded = true;
    return ProfileCounts;
  }
  for (const NamedInstrProfRecord &Record : **Reader) {
    uint64_t Sum = 0;
    for (uint64_t Count : Record.Counts)
      Sum += Count;
    ProfileCounts[Record.Name] += Sum;
  }
  consumeError((*Reader)->getError());
  // Published last, under the lock, so no thread can take the map as complete
  // before it is.
  ProfileCountsLoaded = true;
  return ProfileCounts;
}

// Weighs one module's profile match by the profile's counters: collects the
// annotated and the mismatched functions while the module is optimized,
// then adds their counts to the match.
class MatchWeigher {
public:
  explicit MatchWeigher(const Module &M) {
    for (const Function &F : M)
      if (!F.isDeclaration())
        ProfileNames[F.getName()] = getIRPGOFuncName(F);
  }

  void weigh(const std::string &ProfileUse, ProfileMatch &Match) const {
    const StringMap<uint64_t> &Counts = profileCounts(ProfileUse);
    auto CountsOf = [&Counts](StringRef Name) -> uint64_t {
      auto It = Counts.find(Name);
      return It == Counts.end() ? 0 : It->second;
    };
    // A context-sensitive profile annotates the module twice; each function
    // counts once.
    StringSet<> Seen;
    for (const std::string &Name : Annotated)
      if (Seen.insert(Name).second)
        Match.AnnotatedCounts += CountsOf(Name);
    // The mismatch warnings name functions by symbol.
    for (const std::string &Name : Mismatched) {
      auto It = ProfileNames.find(Name);
      StringRef ProfileName =
          It == ProfileNames.end() ? StringRef(Name) : StringRef(It->second);
      if (Seen.insert(ProfileName).second)
        Match.MismatchedCounts += CountsOf(ProfileName);
    }
  }

  std::vector<std::string> Annotated;
  std::vector<std::string> Mismatched;

private:
  StringMap<std::string> ProfileNames;
};

// Reads the profile's header once, before any partition needs it: it must
// hold IR-level counts. Context-sensitive counts lay out the code by them;
// a profile that has them cannot take a second set.
std::optional<EmitFailure> inspectProfile(const EmitOptions &Options) {
  // A one-shot helper starts with empty profile state; a resident server
  // answers many emits in one process, so each emit clears what the emits
  // before it left: the recorder it collected blocks in, the counts it read,
  // and the layout a context-sensitive profile turned on.
  FallbackCounts.reset();
  Recorder.reset();
  resetProfileCounts();
  ContextProfile = false;
  setProfileLayout(false);
  setExtTspPlacement(false);
  if (Options.ProfileUse.empty())
    return std::nullopt;
  Expected<std::unique_ptr<IndexedInstrProfReader>> Reader =
      IndexedInstrProfReader::create(Options.ProfileUse,
                                     *vfs::getRealFileSystem());
  if (!Reader)
    return EmitFailure{"profile_read_failed",
                       Options.ProfileUse + ": " +
                           toString(Reader.takeError())};
  if (!(*Reader)->isIRLevelProfile())
    return EmitFailure{"profile_read_failed",
                       Options.ProfileUse +
                           ": not an IR-level instrumentation profile"};
  ContextProfile = (*Reader)->hasCSIRLevelProfile();
  if (ContextProfile && !Options.ProfileGenerate.empty())
    return EmitFailure{"profile_read_failed",
                       Options.ProfileUse +
                           ": already holds context-sensitive counts; "
                           "collect them on top of the IR-level profile"};
  if (ContextProfile && Triple(Options.Target).isOSBinFormatELF()) {
    setProfileLayout(true);
    setExtTspPlacement(true);
  }
  if (!Options.ProfileBlocks.empty()) {
    std::string Error;
    FallbackCounts = readProfileBlocks(Options.ProfileBlocks, Error);
    if (!FallbackCounts)
      return EmitFailure{"profile_blocks_read_failed", Error};
  }
  if (!Options.RecordProfileBlocks.empty())
    Recorder = std::make_unique<BlockRecorder>();
  return std::nullopt;
}

// Writes the block counts a --record-profile-blocks build collected.
std::optional<EmitFailure> writeRecordedBlocks(const EmitOptions &Options) {
  if (!Recorder)
    return std::nullopt;
  if (std::optional<std::string> Error =
          Recorder->write(Options.RecordProfileBlocks))
    return EmitFailure{"profile_blocks_write_failed",
                       Options.RecordProfileBlocks + ": " + *Error};
  return std::nullopt;
}

// The source file name a program's modules carry: the entry's file name,
// without its directory. Profiles name a module's local functions after it
// ("<name>;<function>"), so a profile collected in one checkout matches the
// builds of every other one.
std::string moduleSourceName(StringRef SourcePath) {
  return sys::path::filename(SourcePath).str();
}

// Owns the analysis managers a pipeline needs for one module.
struct Pipeline {
  PassInstrumentationCallbacks Callbacks;
  LoopAnalysisManager LAM;
  FunctionAnalysisManager FAM;
  CGSCCAnalysisManager CGAM;
  ModuleAnalysisManager MAM;
  PassBuilder PB;

  Pipeline(TargetMachine &Machine, OptimizationPolicy Policy,
           std::optional<PGOOptions> Profile = std::nullopt)
      : PB(&Machine, tuningFor(Policy), std::move(Profile), &Callbacks) {
    // Before the analyses: a plugin may register its own.
    if (const PassHooks *Hooks = activePassHooks())
      Hooks->registerCallbacks(PB);
    PB.registerModuleAnalyses(MAM);
    PB.registerCGSCCAnalyses(CGAM);
    PB.registerFunctionAnalyses(FAM);
    PB.registerLoopAnalyses(LAM);
    PB.crossRegisterProxies(LAM, FAM, CGAM, MAM);
    // The module pipeline below runs through this PassBuilder's callbacks, and
    // a PassBuilder built around explicit callbacks never registers the
    // standard "skip an optional pass on an optnone function" predicate.
    // Without it the `optnone` simplifyDispatchHelpers adds would not stop the
    // O2 pipeline from running over the large dispatch helpers the light level
    // exists to keep it off. Loop passes are handed Loop IR, not the enclosing
    // function, so a helper whose loop survives the O1 simplification is
    // resolved through the loop's parent.
    Callbacks.registerShouldRunOptionalPassCallback([](StringRef, Any IR) {
      const Function *F = nullptr;
      if (const auto **Stored = any_cast<const Function *>(&IR)) F = *Stored;
      else if (auto **Mutable = any_cast<Function *>(&IR)) F = *Mutable;
      else if (const auto **StoredLoop = any_cast<const Loop *>(&IR))
        F = (*StoredLoop)->getHeader()->getParent();
      else if (auto **MutableLoop = any_cast<Loop *>(&IR))
        F = (*MutableLoop)->getHeader()->getParent();
      return F == nullptr || !F->hasOptNone();
    });
  }

  // Runs afterProfileAnnotation as soon as the profile annotation has run.
  // The context-sensitive annotation after inlining runs the same pass
  // again, on functions the first one already counted.
  void afterProfileAnnotation(ProfileMatch &Match) {
    Callbacks.registerAfterPassCallback(
        [this, &Match, Done = false](StringRef PassID, Any IR,
                                     const PreservedAnalyses &) mutable {
          if (Done || PassID != "PGOInstrumentationUse")
            return;
          const auto *M = llvm::any_cast<const Module *>(&IR);
          if (M == nullptr)
            return;
          Done = true;
          // The callback receives the module the pipeline runs on; only the
          // signature is const.
          Module &Annotated = const_cast<Module &>(**M);
          MAM.invalidate(Annotated,
                         scriptc::afterProfileAnnotation(Annotated, Match));
          Match.Counted = true;
        });
  }

  // Adds to Names the profile names of the functions the annotation before
  // inlining gave counts to, as soon as that pass has run.
  void collectAnnotated(std::vector<std::string> &Names) {
    Callbacks.registerAfterPassCallback(
        [&Names, Done = false](StringRef PassID, Any IR,
                               const PreservedAnalyses &) mutable {
          if (Done || PassID != "PGOInstrumentationUse")
            return;
          Done = true;
          if (const auto *M = llvm::any_cast<const Module *>(&IR))
            for (const Function &F : **M) {
              if (!F.isDeclaration() && F.getEntryCount().has_value())
                Names.push_back(getIRPGOFuncName(F));
            }
        });
  }
};

// A generated dispatch helper at least this large is past any inline
// threshold, so the program only ever calls it, never inlines it: the O2
// passes over its body cost build time the program cannot observe. The
// smaller helpers are the per-call gadgets program code does inline and the
// most dynamic code runs through, and they keep the program's own level.
constexpr unsigned LightDispatchMinInstructions = 512;

// Marks the helpers simplifyDispatchHelpers made `optnone`, so code
// generation can tell them from functions the emitter itself declares
// `optnone`. A function attribute survives the bitcode a partitioned build
// passes through its thin link.
constexpr StringLiteral LightDispatchAttribute = "scriptc-light-dispatch";

// Runs the O1 function simplification over the large generated dispatch
// helpers and then marks each `optnone noinline`. The module pipeline that
// runs afterwards through the same PassBuilder — which, given the
// instrumentation callbacks `Pipeline` passes it, registers the skip that
// makes it leave `optnone` functions alone — therefore costs a helper
// nothing: it gets the cheap O1 passes (memory promotion, constant folding,
// branch simplification) without the O2 passes that scale with the size of a
// body the program only ever calls. A partitioned build's thin backend skips
// them the same way through LLVM's own instrumentation. The mark lasts only
// until code generation (restoreDispatchCodegen).
void simplifyDispatchHelpers(Module &M, Pipeline &P,
                             DispatchOptimization Mode) {
  if (Mode != DispatchOptimization::Light)
    return;
  FunctionPassManager FPM = P.PB.buildFunctionSimplificationPipeline(
      OptimizationLevel::O1, ThinOrFullLTOPhase::None);
  for (Function &F : M) {
    if (F.isDeclaration() || !isDispatchHelper(F) ||
        F.getInstructionCount() < LightDispatchMinInstructions)
      continue;
    FPM.run(F, P.FAM);
    F.addFnAttr(Attribute::NoInline);
    F.addFnAttr(Attribute::OptimizeNone);
    F.addFnAttr(LightDispatchAttribute);
  }
}

// Takes `optnone` off the helpers simplifyDispatchHelpers marked, once the IR
// pipelines are done with them. Code generation reads `optnone` too and
// compiles such a function at -O0: instruction selection then lowers a
// helper's switch over hundreds of class or property hashes to a chain of
// compares instead of a jump table, and every dynamic access that reaches the
// helper walks it. Without the attribute the helper is generated at the
// module's level like the rest of the program; it stays `noinline`.
void restoreDispatchCodegen(Module &M) {
  for (Function &F : M) {
    if (!F.hasFnAttribute(LightDispatchAttribute))
      continue;
    F.removeFnAttr(Attribute::OptimizeNone);
    F.removeFnAttr(LightDispatchAttribute);
  }
}

std::optional<EmitFailure> verify(Module &M, StringRef Code) {
  std::string Error;
  raw_string_ostream Stream(Error);
  if (verifyModule(M, &Stream))
    return EmitFailure{Code.str(), Stream.str()};
  return std::nullopt;
}

// Whether a partition is verified as it is loaded. The emitter writes this
// assembly, so a cold build skips the pass over text it just produced; a
// build that wants it asks with SCRIPTC_VERIFY_IR=1.
bool verifyOnLoad() {
  const char *Value = std::getenv("SCRIPTC_VERIFY_IR");
  return Value != nullptr && *Value != '\0' && StringRef(Value) != "0";
}

// Whether a build reports its partitioning and timing. A cold build's length
// is its largest partition's, so a slow build needs the size and phase time
// of every partition, not only the program's total.
bool timePassesRequested() {
  const char *Value = std::getenv("SCRIPTC_LLVM_TIME_PASSES");
  return Value != nullptr && *Value != '\0' && StringRef(Value) != "0";
}

int64_t millisecondsSince(std::chrono::steady_clock::time_point Start) {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
             std::chrono::steady_clock::now() - Start)
      .count();
}

// Runs WebAssembly's pass that gives multiple-entry loops a single entry only
// on functions that have such a loop. The pass first records, for every
// block, every block it can reach, so its time and memory grow with the
// square of the block count even when it changes nothing: a module
// initializer of 40,000 blocks took four minutes and 22 GB in it. It changes
// a function only when two loop entries can reach each other, which a
// reducible control flow graph never has, so skipping reducible functions
// leaves the output unchanged.
class IrreducibleControlFlowOnly final : public MachineFunctionPass {
public:
  static char ID;

  explicit IrreducibleControlFlowOnly(FunctionPass *Fix)
      : MachineFunctionPass(ID), Fix(Fix) {}

  StringRef getPassName() const override { return Fix->getPassName(); }

  bool doInitialization(Module &M) override {
    MachineFunctionPass::doInitialization(M);
    return Fix->doInitialization(M);
  }

  bool doFinalization(Module &M) override { return Fix->doFinalization(M); }

  void getAnalysisUsage(AnalysisUsage &Usage) const override {
    Fix->getAnalysisUsage(Usage);
  }

  bool runOnMachineFunction(MachineFunction &MF) override {
    if (isReducible(MF))
      return false;
    // The wrapped pass reads the machine function through the module's
    // machine code analysis, which this pass requires on its behalf.
    if (Fix->getResolver() == nullptr) {
      auto *Resolver = new AnalysisResolver(getResolver()->getPMDataManager());
      Resolver->addAnalysisImplsPair(
          &MachineModuleInfoWrapperPass::ID,
          &getAnalysis<MachineModuleInfoWrapperPass>());
      Fix->setResolver(Resolver);
    }
    return Fix->runOnFunction(MF.getFunction());
  }

private:
  // A graph is reducible when every edge that a depth-first search finds
  // going back to a block on its stack targets a block that dominates the
  // edge's source. Blocks the entry cannot reach count as irreducible, since
  // the wrapped pass also examines them.
  static bool isReducible(MachineFunction &MF) {
    MachineDominatorTree Dominators(MF);
    enum class State : unsigned char { New, Active, Done };
    std::vector<State> States(MF.getNumBlockIDs(), State::New);
    SmallVector<std::pair<MachineBasicBlock *,
                          MachineBasicBlock::succ_iterator>,
                32>
        Stack;
    size_t Visited = 1;
    MachineBasicBlock *Entry = &MF.front();
    States[Entry->getNumber()] = State::Active;
    Stack.push_back({Entry, Entry->succ_begin()});
    while (!Stack.empty()) {
      auto &[Block, Next] = Stack.back();
      if (Next == Block->succ_end()) {
        States[Block->getNumber()] = State::Done;
        Stack.pop_back();
        continue;
      }
      MachineBasicBlock *Successor = *Next++;
      State &Seen = States[Successor->getNumber()];
      if (Seen == State::Active) {
        if (!Dominators.dominates(Successor, Block))
          return false;
      } else if (Seen == State::New) {
        Seen = State::Active;
        ++Visited;
        Stack.push_back({Successor, Successor->succ_begin()});
      }
    }
    return Visited == MF.size();
  }

  std::unique_ptr<FunctionPass> Fix;
};

char IrreducibleControlFlowOnly::ID = 0;

// The code generation pipeline for one module, with two changes for
// WebAssembly. The irreducible control flow pass runs only where it can
// change the function (see IrreducibleControlFlowOnly). Object emission also
// leaves out the last machine pass, a module pass that records the external
// symbols every function uses so that assembly output can declare them
// before the first function. A module pass in the middle of the pipeline
// keeps the machine code of every function alive until all of them are
// compiled. Object files do not contain those declarations, and the printer
// creates each symbol when it lowers the first use, so without the pass each
// function's machine code is freed once it is printed.
class CodeGenPasses final : public legacy::PassManagerBase {
public:
  CodeGenPasses(const TargetMachine &Machine, CodeGenFileType Type)
      : Wasm(Machine.getTargetTriple().isWasm()),
        Object(Type == CodeGenFileType::ObjectFile) {}

  void add(Pass *P) override {
    if (Wasm) {
      StringRef Argument = passArgument(*P);
      if (Argument == "wasm-fix-irreducible-control-flow") {
        Passes.add(
            new IrreducibleControlFlowOnly(static_cast<FunctionPass *>(P)));
        return;
      }
      if (Object && Argument == "wasm-mclower-prepass") {
        delete P;
        return;
      }
    }
    Passes.add(P);
  }

  void run(Module &M) { Passes.run(M); }

private:
  static StringRef passArgument(const Pass &P) {
    const PassInfo *Info =
        PassRegistry::getPassRegistry()->getPassInfo(P.getPassID());
    return Info == nullptr ? StringRef() : Info->getPassArgument();
  }

  bool Wasm;
  bool Object;
  legacy::PassManager Passes;
};

// Writes code for an optimized module to a unique sibling of OutputPath,
// which is appended to Temporaries once it exists.
std::optional<EmitFailure>
generateCode(Module &M, TargetMachine &Machine, CodeGenFileType Type,
             StringRef OutputPath, std::vector<SmallString<256>> &Temporaries) {
  SmallString<256> TemporaryPath(OutputPath);
  TemporaryPath.append(".tmp-%%%%%%");
  int TemporaryFd = -1;
  if (std::error_code EC =
          sys::fs::createUniqueFile(TemporaryPath, TemporaryFd, TemporaryPath))
    return EmitFailure{"output_open_failed", EC.message()};
  Temporaries.push_back(TemporaryPath);
  raw_fd_ostream Output(TemporaryFd, true);
  CodeGenPasses CodeGeneration(Machine, Type);
  if (Machine.addPassesToEmitFile(CodeGeneration, Output, nullptr, Type))
    return EmitFailure{"emission_not_supported",
                       "target does not support the requested file type"};
  CodeGeneration.run(M);
  Output.flush();
  if (Output.has_error())
    return EmitFailure{"output_write_failed", Output.error().message()};
  return std::nullopt;
}

std::optional<EmitFailure> publish(StringRef TemporaryPath,
                                   StringRef OutputPath) {
  uint64_t Size = 0;
  if (std::error_code EC = sys::fs::file_size(TemporaryPath, Size))
    return EmitFailure{"output_verify_failed", EC.message()};
  if (Size == 0)
    return EmitFailure{"output_verify_failed", "LLVM emitted an empty file"};
  if (std::error_code EC = sys::fs::rename(TemporaryPath, OutputPath))
    return EmitFailure{"output_publish_failed", EC.message()};
  return std::nullopt;
}

std::optional<EmitFailure>
generateSingleOutputCode(const EmitOptions &Options, Module &M,
                         TargetMachine &Machine, CodeGenFileType Type,
                         StringRef OutputPath,
                         std::vector<SmallString<256>> &Temporaries);

// Restores the context's default diagnostic handler on scope exit so no
// handler retains a pointer to stack-local MatchWeigher state into code
// generation (while keeping getDiagHandlerPtr() non-null for legacy PM passes).
struct DiagHandlerReset {
  LLVMContext &Ctx;
  bool Active = false;
  ~DiagHandlerReset() {
    if (Active)
      Ctx.setDiagnosticHandler(std::make_unique<DiagnosticHandler>());
  }
};

// Strips non-global IR value names (arguments, basic blocks, instructions)
// after parsing and disables future local name creation on the context. This
// cuts single-module bitcode size nearly in half (removing ~45% VALUE_SYMTAB)
// and reduces peak memory and string-table hashing across passes.
void stripLocalValueNames(Module &M) {
  for (Function &F : M) {
    if (F.isDeclaration())
      continue;
    for (Argument &Arg : F.args())
      Arg.setName("");
    for (BasicBlock &BB : F) {
      BB.setName("");
      for (Instruction &I : BB)
        I.setName("");
    }
  }
  M.getContext().setDiscardValueNames(true);
}

std::optional<EmitFailure>
emitModule(const EmitOptions &Options, Module &M, TargetMachine &Machine,
           OptimizationPolicy Policy, std::optional<PGOOptions> Profile,
           CodeGenFileType Type, StringRef OutputPath,
           std::vector<SmallString<256>> &Temporaries, ProfileMatch &Match,
           DispatchOptimization DispatchMode) {
  if (!Options.DisableLlvmPasses) {
    applySizeAttributes(M, Policy);
    bool Annotating = Profile && Profile->Action == PGOOptions::IRUse;
    std::string ProfileUse = Annotating ? Profile->ProfileFile : "";
    MatchWeigher Weigher(M);
    DiagHandlerReset ResetDiag{M.getContext(), Annotating};
    if (Annotating)
      M.getContext().setDiagnosticHandler(
          std::make_unique<ProfileMatchHandler>(Match, &Weigher.Mismatched));
    Pipeline P(Machine, Policy, std::move(Profile));
    simplifyDispatchHelpers(M, P, DispatchMode);
    if (Annotating) {
      // Registered first, so it lists the functions the profile itself
      // annotated, before block counts recover any.
      P.collectAnnotated(Weigher.Annotated);
      P.afterProfileAnnotation(Match);
    }
    P.PB.buildPerModuleDefaultPipeline(Policy.Level).run(M, P.MAM);
    if (Annotating)
      Weigher.weigh(ProfileUse, Match);
    useBaselineBodies(M);
    restoreDispatchCodegen(M);
    if (std::optional<EmitFailure> Failure =
            verify(M, "post_optimization_verification_failed"))
      return Failure;
  }
  return generateSingleOutputCode(Options, M, Machine, Type, OutputPath,
                                  Temporaries);
}

// Bytes of each partition's module, as LLVM assembly or bitcode, plus the
// names of definitions that were externally visible before partitioning.
struct PartitionPlan {
  std::vector<std::string> Modules;
  StringSet<> PublicSymbols;
};

// The bytes of each partition's module, which orders a phase's work largest
// first.
std::vector<uint64_t> partitionSizes(const PartitionPlan &Plan) {
  std::vector<uint64_t> Sizes;
  Sizes.reserve(Plan.Modules.size());
  for (const std::string &Module : Plan.Modules)
    Sizes.push_back(Module.size());
  return Sizes;
}

// Fallback when the input is outside the text partitioner's grammar: parse
// the whole module once and split it with LLVM, which makes every local
// definition hidden so partitions can reference each other.
std::optional<EmitFailure> splitParsedModule(const EmitOptions &Options,
                                             PartitionPlan &Plan) {
  SMDiagnostic ParseDiagnostic;
  LLVMContext Context;
  std::unique_ptr<Module> Mod =
      parseIRFile(Options.Input, ParseDiagnostic, Context);
  if (!Mod) {
    std::string Detail;
    raw_string_ostream Stream(Detail);
    ParseDiagnostic.print("scriptc-llvm-codegen", Stream);
    return EmitFailure{"invalid_ir", Stream.str()};
  }
  if (std::optional<EmitFailure> Failure = verify(*Mod, "verification_failed"))
    return Failure;
  for (const GlobalValue &GV : Mod->global_values())
    if (!GV.isDeclaration() && !GV.hasLocalLinkage())
      Plan.PublicSymbols.insert(GV.getName());
  SplitModule(*Mod, static_cast<unsigned>(Options.Outputs.size()),
              [&](std::unique_ptr<Module> Partition) {
                Plan.Modules.emplace_back();
                raw_string_ostream Stream(Plan.Modules.back());
                WriteBitcodeToFile(*Partition, Stream);
              });
  if (Plan.Modules.size() != Options.Outputs.size())
    return EmitFailure{"partition_failed", "LLVM produced an unexpected number "
                                           "of program partitions"};
  return std::nullopt;
}

// The threads one build compiles with: its caller's --jobs cap, else one per
// hardware thread.
ThreadPoolStrategy laneStrategy(const EmitOptions &Options) {
  ThreadPoolStrategy Strategy = hardware_concurrency();
  if (Options.Jobs != 0) {
    Strategy.ThreadsRequested = Options.Jobs;
    Strategy.Limit = true;
  }
  return Strategy;
}

// Runs Work(I) for every partition on a pool sized to the build, largest
// first when Bytes gives each partition's size: a lane that starts on a small
// partition finishes early and idles while a large one is still running, and
// a cold build ends when its largest partition does. Outputs never depend on
// the pool size or scheduling order.
void forEachPartition(const EmitOptions &Options, size_t Count,
                      ArrayRef<uint64_t> Bytes,
                      function_ref<void(size_t)> Work) {
  DefaultThreadPool Pool(laneStrategy(Options));
  std::vector<size_t> Order(Count);
  for (size_t I = 0; I < Count; ++I)
    Order[I] = I;
  if (Bytes.size() == Count)
    stable_sort(Order,
                [&](size_t A, size_t B) { return Bytes[A] > Bytes[B]; });
  for (size_t I : Order)
    Pool.async([&Work, I] { Work(I); });
  Pool.wait();
}

void forEachPartition(const EmitOptions &Options, size_t Count,
                      function_ref<void(size_t)> Work) {
  forEachPartition(Options, Count, {}, Work);
}

class SharedFailure {
public:
  void set(EmitFailure Failure) {
    std::lock_guard<std::mutex> Lock(Mutex);
    if (!First)
      First = std::move(Failure);
  }
  std::optional<EmitFailure> take() { return std::move(First); }

private:
  std::mutex Mutex;
  std::optional<EmitFailure> First;
};

// Parses one partition into its own context with the requested target.
Expected<std::unique_ptr<Module>> loadPartition(StringRef SourcePath,
                                                StringRef Target,
                                                StringRef Bytes, size_t Index,
                                                LLVMContext &Context,
                                                TargetMachine &Machine) {
  SMDiagnostic Diagnostic;
  std::string Name = "partition-" + std::to_string(Index);
  std::unique_ptr<Module> Mod =
      parseIR(MemoryBufferRef(Bytes, Name), Diagnostic, Context);
  if (!Mod) {
    std::string Detail;
    raw_string_ostream Stream(Detail);
    Diagnostic.print("scriptc-llvm-codegen", Stream);
    return createStringError(inconvertibleErrorCode(), Stream.str());
  }
  if (!SourcePath.empty())
    Mod->setSourceFileName(moduleSourceName(SourcePath));
  Mod->setTargetTriple(Triple(Target));
  Mod->setDataLayout(Machine.createDataLayout());
  if (verifyOnLoad())
    if (std::optional<EmitFailure> Failure =
            verify(*Mod, "verification_failed"))
      return createStringError(inconvertibleErrorCode(), Failure->Message);
  return std::move(Mod);
}

Expected<std::unique_ptr<Module>> loadPartition(const EmitOptions &Options,
                                                StringRef Bytes, size_t Index,
                                                LLVMContext &Context,
                                                TargetMachine &Machine) {
  return loadPartition(Options.SourcePath, Options.Target, Bytes, Index,
                       Context, Machine);
}

// A raw_ostream that only hashes what is written to it.
class HashingStream : public raw_ostream {
public:
  explicit HashingStream(SHA256 &Hash) : Hash(Hash) { SetUnbuffered(); }

private:
  void write_impl(const char *Data, size_t Size) override {
    Hash.update(StringRef(Data, Size));
    Position += Size;
  }
  uint64_t current_pos() const override { return Position; }
  SHA256 &Hash;
  uint64_t Position = 0;
};

// Collects one native object per partition in memory.
class ObjectStream : public CachedFileStream {
public:
  explicit ObjectStream(SmallVector<char, 0> &Buffer)
      : CachedFileStream(std::make_unique<raw_svector_ostream>(Buffer)) {}
};

// Names the module's compilation units after the object that holds them.
//
// A Darwin link's debug map ties an object's symbols to the source its
// compilation units name. Objects compiled from partitions of one program
// otherwise carry units that all name the program's source path, so a
// debugger cannot tell the entries apart and the later objects' symbols are
// attributed to the first. Functions, variables and locations keep the
// original file, so line information still names the source.
void identifyDebugUnits(Module &M, StringRef Identity) {
  NamedMDNode *Units = M.getNamedMetadata("llvm.dbg.cu");
  if (Units == nullptr)
    return;
  for (unsigned I = 0; I < Units->getNumOperands(); ++I) {
    auto *Unit = dyn_cast_or_null<DICompileUnit>(Units->getOperand(I));
    if (Unit == nullptr)
      continue;
    DIFile *File = Unit->getFile();
    if (File == nullptr)
      continue;
    SmallString<256> Name(File->getFilename());
    Name += Identity;
    Unit->replaceOperandWith(0, DIFile::get(M.getContext(), Name,
                                            File->getDirectory(),
                                            File->getChecksum(),
                                            File->getSource()));
  }
}

// What one partition's object appends to its compilation units' file names.
std::string partitionDebugIdentity(size_t I) {
  return ".scriptc-partition-" + std::to_string(I);
}

// Unoptimized partitions are independent: each compiles, or comes from the
// cache keyed by its exact source, on its own thread.
std::optional<EmitFailure>
compileUnoptimizedPartitions(const EmitOptions &Options,
                             const PartitionPlan &Plan, StringRef Salt,
                             const ArtifactCache &Cache,
                             std::vector<SmallVector<char, 0>> &Objects) {
  SharedFailure Failures;
  forEachPartition(Options, Plan.Modules.size(), partitionSizes(Plan),
                   [&](size_t I) {
    // The object names its own partition, so its identity is part of what
    // the cache entry holds.
    std::string Identity = partitionDebugIdentity(I);
    std::string Key = hashParts({Salt, "object", Identity, Plan.Modules[I]});
    if (std::unique_ptr<MemoryBuffer> Hit = Cache.lookup(Key, "o")) {
      Objects[I].assign(Hit->getBufferStart(), Hit->getBufferEnd());
      return;
    }
    std::string LookupError;
    // The context must outlive the target machine: the subtarget caches the
    // GlobalISel selector, whose builder holds metadata handles into it.
    LLVMContext Context;
    std::unique_ptr<TargetMachine> Machine =
        createTargetMachine(Options.Target, Options.OptLevel, LookupError);
    if (!Machine)
      return Failures.set({"target_machine_failed", LookupError});
    Expected<std::unique_ptr<Module>> Mod =
        loadPartition(Options, Plan.Modules[I], I, Context, *Machine);
    if (!Mod)
      return Failures.set({"partition_failed", toString(Mod.takeError())});
    identifyDebugUnits(**Mod, Identity);
    // The O0 pipeline still lowers coroutines and always-inline calls.
    Pipeline P(*Machine, {OptimizationLevel::O0, false, false},
               profileOptions(Options));
    P.PB.buildPerModuleDefaultPipeline(OptimizationLevel::O0)
        .run(**Mod, P.MAM);
    raw_svector_ostream Output(Objects[I]);
    CodeGenPasses CodeGeneration(*Machine, CodeGenFileType::ObjectFile);
    if (Machine->addPassesToEmitFile(CodeGeneration, Output, nullptr,
                                     CodeGenFileType::ObjectFile))
      return Failures.set({"emission_not_supported",
                           "target does not support object emission"});
    CodeGeneration.run(**Mod);
    Cache.store(Key, "o", StringRef(Objects[I].data(), Objects[I].size()));
  });
  return Failures.take();
}

// Optimized partitions follow the ThinLTO model. Each partition is simplified
// on its own thread and summarized; a thin link over the summaries decides
// which small functions every partition imports from the others for
// inlining and which promoted symbols return to internal linkage; then each
// partition is optimized and compiled on its own thread. Simplified bitcode
// is cached by the partition's exact source, and objects by the exact module
// after importing, so an edit recompiles only the partitions it can affect.
std::optional<EmitFailure>
compileOptimizedPartitions(const EmitOptions &Options,
                           const PartitionPlan &Plan,
                           OptimizationPolicy Policy, StringRef Salt,
                           const ArtifactCache &Cache,
                           std::vector<SmallVector<char, 0>> &Objects,
                           ProfileMatch &Match) {
  size_t Count = Plan.Modules.size();
  bool Annotating = !Options.ProfileUse.empty();
  std::vector<std::unique_ptr<MemoryBuffer>> Summaries(Count);
  SharedFailure Failures;
  forEachPartition(Options, Count, partitionSizes(Plan),
                   [&](size_t I) {
    bool Timed = timePassesRequested();
    auto Started = std::chrono::steady_clock::now();
    std::string Key = hashParts({Salt, "summary", Plan.Modules[I]});
    // A reused summary has no block counts to record, so a recording build
    // annotates every partition again.
    if (!Recorder && (Summaries[I] = Cache.lookup(Key, "bc"))) {
      if (Annotating) {
        std::unique_ptr<MemoryBuffer> Counts = Cache.lookup(Key, "match");
        if (!Counts || !Match.deserialize(Counts->getBuffer()))
          ++Match.Unknown;
      }
      if (Timed)
        errs() << "scriptc-llvm-codegen: partition " << I << " "
               << Plan.Modules[I].size() << " bytes pre-link cached\n";
      return;
    }
    std::string LookupError;
    // The context must outlive the target machine: the subtarget caches the
    // GlobalISel selector, whose builder holds metadata handles into it.
    LLVMContext Context;
    std::unique_ptr<TargetMachine> Machine =
        createTargetMachine(Options.Target, Options.OptLevel, LookupError);
    if (!Machine)
      return Failures.set({"target_machine_failed", LookupError});
    ProfileMatch PartitionMatch;
    std::vector<std::string> MismatchedNames;
    if (Annotating)
      Context.setDiagnosticHandler(std::make_unique<ProfileMatchHandler>(
          PartitionMatch, &MismatchedNames));
    Expected<std::unique_ptr<Module>> Loaded =
        loadPartition(Options, Plan.Modules[I], I, Context, *Machine);
    if (!Loaded)
      return Failures.set({"partition_failed", toString(Loaded.takeError())});
    Module &Mod = **Loaded;
    MatchWeigher Weigher(Mod);
    if (!Options.ImportBitcode.empty()) {
      // See emit(): the attribute is inert without a sanitizer pass and
      // would block inlining of the imported runtime bodies.
      for (Function &F : Mod)
        F.removeFnAttr(Attribute::SanitizeAddress);
      if (std::optional<std::string> Error =
              importRuntimeBitcode(Mod, Options.ImportBitcode))
        return Failures.set({"runtime_import_failed", *Error});
      if (std::optional<EmitFailure> Failure =
              verify(Mod, "runtime_import_verification_failed"))
        return Failures.set(std::move(*Failure));
    }
    DispatchOptimization DispatchMode = dispatchOptimization(Options);
    applySizeAttributes(Mod, Policy);
    SmallVector<char, 0> Bitcode;
    {
      raw_svector_ostream Stream(Bitcode);
      // Profile instrumentation or annotation happens here, before the thin
      // link; the post-link optimization reads the annotated weights.
      Pipeline P(*Machine, Policy, profileOptions(Options));
      simplifyDispatchHelpers(Mod, P, DispatchMode);
      if (Annotating) {
        // Registered first, so it lists the functions the profile itself
        // annotated, before block counts recover any.
        P.collectAnnotated(Weigher.Annotated);
        P.afterProfileAnnotation(PartitionMatch);
      }
      // The pre-link runs at the build's own level. An O1 pre-link leaves
      // the backend's optimization after the import more to do: measured on
      // three Native SDK apps it built no faster at 8 lanes and its
      // executables were 0.9% larger.
      ModulePassManager MPM =
          P.PB.buildThinLTOPreLinkDefaultPipeline(Policy.Level);
      MPM.addPass(UnnameStructTypes());
      // The module hash is set at the thin link instead (see Names).
      MPM.addPass(BitcodeWriterPass(Stream, /*ShouldPreserveUseListOrder=*/false,
                                    /*EmitSummaryIndex=*/true,
                                    /*EmitModuleHash=*/false));
      MPM.run(Mod, P.MAM);
    }
    if (Annotating) {
      Weigher.Mismatched = std::move(MismatchedNames);
      Weigher.weigh(Options.ProfileUse, PartitionMatch);
      Match.add(PartitionMatch);
      // Stored before the summary, so a reused summary finds its counts.
      Cache.store(Key, "match", PartitionMatch.serialize());
    }
    StringRef Contents(Bitcode.data(), Bitcode.size());
    Cache.store(Key, "bc", Contents);
    Summaries[I] = MemoryBuffer::getMemBufferCopy(Contents);
    if (Timed)
      errs() << "scriptc-llvm-codegen: partition " << I << " "
             << Plan.Modules[I].size() << " bytes pre-link "
             << millisecondsSince(Started) << " ms\n";
  });
  if (std::optional<EmitFailure> Failure = Failures.take())
    return Failure;

  lto::Config Config;
  Triple TargetTriple(Options.Target);
  Config.CPU = defaultTargetCpu(TargetTriple).str();
  Config.Options = targetOptions(TargetTriple);
  // A definition another partition references is promoted out of internal
  // linkage before the thin link, which decides what stays external from
  // the references each partition holds before it is optimized. A reference
  // the optimizer then removes (a branch on a module constant that folds
  // once the constant is imported, a call the importer inlines) leaves the
  // definition external with nothing referring to it: its own partition
  // cannot drop it, and neither can the link while every function of an
  // object shares one section. One section per function and per datum lets
  // the link's --gc-sections drop it, as it drops unreferenced runtime
  // code. Mach-O objects are already divided at their symbols.
  if (TargetTriple.isOSBinFormatELF()) {
    Config.Options.FunctionSections = true;
    Config.Options.DataSections = true;
  }
  Config.RelocModel = Reloc::PIC_;
  Config.CodeModel = CodeModel::Small;
  Config.CGOptLevel = codeGenLevel(Options.OptLevel);
  Config.OptLevel = Policy.Level == OptimizationLevel::O1   ? 1
                    : Policy.Level == OptimizationLevel::O3 ? 3
                                                            : 2;
  Config.PTO = tuningFor(Policy);
  // The thin backend builds its own PassBuilder, which takes plugins only.
  if (const PassHooks *Hooks = activePassHooks())
    Config.LoadedPassPlugins = Hooks->plugins();
  // The thin backend instruments or annotates context-sensitive counts after
  // its inlining (see profileOptions).
  if (!Options.ProfileGenerate.empty() && !Options.ProfileUse.empty()) {
    Config.RunCSIRInstr = true;
    Config.CSIRProfile = Options.ProfileGenerate;
  } else if (ContextProfile) {
    Config.CSIRProfile = Options.ProfileUse;
  }
  Config.CGFileType = CodeGenFileType::ObjectFile;
  Config.DefaultTriple = Options.Target;
  Config.DiagHandler = [&](const DiagnosticInfo &Info) {
    if (Info.getSeverity() != DS_Error)
      return;
    std::string Message;
    raw_string_ostream Stream(Message);
    DiagnosticPrinterRawOStream Printer(Stream);
    Info.print(Printer);
    Failures.set({"partition_failed", Stream.str()});
  };
  std::vector<std::string> ObjectKeys(Count);
  Config.PostImportModuleHook = [&](unsigned Task, const Module &Imported) {
    size_t I = Task - 1;
    if (I >= Count)
      return true;
    // The units an import brings in keep the name of the partition they came
    // from, so the object names every unit it holds after itself. The object
    // key below then covers the names too.
    Module &Mod = const_cast<Module &>(Imported);
    identifyDebugUnits(Mod, partitionDebugIdentity(I));
    SHA256 Hash;
    {
      HashingStream Stream(Hash);
      WriteBitcodeToFile(Mod, Stream);
    }
    std::string Key =
        hashParts({Salt, "object", toHex(Hash.final(), /*LowerCase=*/true)});
    if (std::unique_ptr<MemoryBuffer> Hit = Cache.lookup(Key, "o")) {
      Objects[I].assign(Hit->getBufferStart(), Hit->getBufferEnd());
      return false;
    }
    ObjectKeys[I] = std::move(Key);
    return true;
  };

  // The backend's own code generation cannot use CodeGenPasses, so
  // WebAssembly partitions are compiled here with the passes it would add,
  // and returning false skips it.
  if (TargetTriple.isWasm())
    Config.PreCodeGenModuleHook = [&](unsigned Task, const Module &Optimized) {
      size_t I = Task - 1;
      if (I >= Count)
        return true;
      std::string LookupError;
      std::unique_ptr<TargetMachine> Machine =
          createTargetMachine(Options.Target, Options.OptLevel, LookupError);
      if (!Machine) {
        Failures.set({"target_machine_failed", LookupError});
        return false;
      }
      // The backend passes the module it owns; only the hook's signature is
      // const.
      Module &Mod = const_cast<Module &>(Optimized);
      restoreDispatchCodegen(Mod);
      Objects[I].clear();
      raw_svector_ostream Output(Objects[I]);
      CodeGenPasses CodeGeneration(*Machine, CodeGenFileType::ObjectFile);
      TargetLibraryInfoImpl LibraryInfo(Mod.getTargetTriple(),
                                        Machine->Options.VecLib);
      CodeGeneration.add(new TargetLibraryInfoWrapperPass(LibraryInfo));
      CodeGeneration.add(new RuntimeLibraryInfoWrapper(
          Mod.getTargetTriple(), Machine->Options.ExceptionModel,
          Machine->Options.FloatABIType, Machine->Options.EABIVersion,
          Machine->Options.MCOptions.ABIName, Machine->Options.VecLib));
      if (Machine->addPassesToEmitFile(CodeGeneration, Output, nullptr,
                                       CodeGenFileType::ObjectFile)) {
        Failures.set({"emission_not_supported",
                      "target does not support object emission"});
        return false;
      }
      CodeGeneration.run(Mod);
      return false;
    };
  else
    // The backend passes the module it owns; only the hook's signature is
    // const.
    Config.PreCodeGenModuleHook = [](unsigned, const Module &Optimized) {
      Module &Mod = const_cast<Module &>(Optimized);
      useBaselineBodies(Mod);
      restoreDispatchCodegen(Mod);
      return true;
    };

  // The link refers to module identifiers for its whole lifetime.
  std::vector<std::string> Names(Count);
  for (size_t I = 0; I < Count; ++I)
    Names[I] = "partition-" + std::to_string(I);
  // An internal function or variable that another partition imports a
  // reference to is renamed <name>.llvm.<first 64 bits of its module's hash>.
  // A hash of the module's contents would change that name in every
  // importing partition after any edit of the exporting one, and compile
  // them all again. Each module's hash is its partition number instead,
  // which keeps the names unique within the program and the same across
  // builds.
  Config.CombinedIndexHook = [&Names](const ModuleSummaryIndex &Index,
                                      const DenseSet<GlobalValue::GUID> &) {
    StringMap<ModuleHash> &Paths =
        const_cast<ModuleSummaryIndex &>(Index).modulePaths();
    for (size_t I = 0; I < Names.size(); ++I) {
      auto It = Paths.find(Names[I]);
      if (It != Paths.end())
        It->second = {0, static_cast<uint32_t>(I + 1), 0, 0, 0};
    }
    return true;
  };
  setImportInstructionLimit(Policy.Level);
  if (!Options.ProfileUse.empty())
    limitProfileImports();
  lto::LTO Link(std::move(Config),
                lto::createInProcessThinBackend(laneStrategy(Options)));
  // Profile instrumentation gives every partition its own weak copy of the
  // variables the profile runtime reads (the profile format and file name).
  // One copy prevails and stays visible so the runtime's defaults do not.
  StringSet<> ProfileSymbols;
  for (size_t I = 0; I < Count; ++I) {
    Expected<std::unique_ptr<lto::InputFile>> Input = lto::InputFile::create(
        MemoryBufferRef(Summaries[I]->getBuffer(), Names[I]));
    if (!Input)
      return EmitFailure{"partition_failed", toString(Input.takeError())};
    std::vector<lto::SymbolResolution> Resolutions;
    for (const lto::InputFile::Symbol &Symbol : (*Input)->symbols()) {
      lto::SymbolResolution Resolution;
      if (!Symbol.isUndefined()) {
        // Partitions define disjoint symbols. Only definitions that were
        // external before partitioning are visible to the runtime objects
        // linked beside them; the rest may become internal again.
        bool Public = Plan.PublicSymbols.contains(Symbol.getIRName());
        bool Profile = Symbol.getIRName().starts_with("__llvm_profile_");
        if (Profile)
          Public = ProfileSymbols.insert(Symbol.getIRName()).second;
        Resolution.Prevailing = !Profile || Public;
        Resolution.VisibleToRegularObj = Public;
        Resolution.FinalDefinitionInLinkageUnit = !Public;
      }
      Resolutions.push_back(Resolution);
    }
    if (Error Err = Link.add(std::move(*Input), Resolutions))
      return EmitFailure{"partition_failed", toString(std::move(Err))};
  }
  auto LinkStarted = std::chrono::steady_clock::now();
  Error Err = Link.run([&](unsigned Task, const Twine &)
                           -> Expected<std::unique_ptr<CachedFileStream>> {
    size_t I = Task - 1;
    if (I >= Count)
      return createStringError(inconvertibleErrorCode(),
                               "unexpected regular LTO output");
    Objects[I].clear();
    return std::make_unique<ObjectStream>(Objects[I]);
  });
  if (timePassesRequested())
    errs() << "scriptc-llvm-codegen: thin link and optimization of " << Count
           << " partitions " << millisecondsSince(LinkStarted) << " ms\n";
  if (Err)
    return EmitFailure{"partition_failed", toString(std::move(Err))};
  if (std::optional<EmitFailure> Failure = Failures.take())
    return Failure;
  for (size_t I = 0; I < Count; ++I)
    if (!ObjectKeys[I].empty())
      Cache.store(ObjectKeys[I], "o",
                  StringRef(Objects[I].data(), Objects[I].size()));
  return std::nullopt;
}

std::optional<EmitFailure>
compilePartitions(const EmitOptions &Options, const PartitionPlan &Plan,
                  std::vector<SmallVector<char, 0>> &Objects,
                  ProfileMatch &Match) {
  // Everything besides a partition's own bytes that determines its
  // artifacts. The caller's cache directory already identifies the exact
  // helper build; source content and partition count arrive per module. Of
  // the source path only the module source file name is part of it: the name
  // is the module's source file name and the prefix of its local-function
  // profile identities, so two entries with different names must not share.
  // The directories are not: partitions with the same bytes from another
  // app's copy of the same code reuse this build's artifacts. The dispatch
  // level changes the simplified bitcode of every partition that holds a
  // generated helper, so it keys them too.
  std::string Salt = hashParts({"scriptc-partition-v1", LLVM_VERSION_STRING,
                                Options.Target, Options.OptLevel, Options.DispatchOpt,
                                Options.RelocationModel,
                                moduleSourceName(Options.SourcePath),
                                "profile-generate", Options.ProfileGenerate});
  // A profile changes every partition it describes, so its bytes key them.
  if (!Options.ProfileUse.empty()) {
    ErrorOr<std::unique_ptr<MemoryBuffer>> Profile =
        MemoryBuffer::getFile(Options.ProfileUse, /*IsText=*/false,
                              /*RequiresNullTerminator=*/false);
    if (!Profile)
      return EmitFailure{"profile_read_failed",
                         Options.ProfileUse + ": " +
                             Profile.getError().message()};
    Salt = hashParts({Salt, "profile-use", (*Profile)->getBuffer()});
  }
  // The block counts change the partitions they annotate.
  if (!Options.ProfileBlocks.empty()) {
    ErrorOr<std::unique_ptr<MemoryBuffer>> Blocks =
        MemoryBuffer::getFile(Options.ProfileBlocks, /*IsText=*/false,
                              /*RequiresNullTerminator=*/false);
    if (!Blocks)
      return EmitFailure{"profile_blocks_read_failed",
                         Options.ProfileBlocks + ": " +
                             Blocks.getError().message()};
    Salt = hashParts({Salt, "profile-blocks", (*Blocks)->getBuffer()});
  }
  for (const std::string &Path : Options.ImportBitcode) {
    ErrorOr<std::unique_ptr<MemoryBuffer>> Bitcode =
        MemoryBuffer::getFile(Path, /*IsText=*/false,
                              /*RequiresNullTerminator=*/false);
    if (!Bitcode)
      return EmitFailure{"runtime_import_failed",
                         Path + ": " + Bitcode.getError().message()};
    Salt = hashParts({Salt, (*Bitcode)->getBuffer()});
  }
  // A plugin or an extension-point pipeline changes what every partition
  // compiles to, so its bytes or text key them.
  if (const PassHooks *Hooks = activePassHooks())
    Salt = hashParts({Salt, "pass-hooks", Hooks->identity()});
  ArtifactCache Cache(Options.CacheDirectory);
  Objects.assign(Plan.Modules.size(), {});
  if (Options.OptLevel == "0")
    return compileUnoptimizedPartitions(Options, Plan, Salt, Cache, Objects);
  return compileOptimizedPartitions(Options, Plan,
                                    optimizationPolicy(Options.OptLevel), Salt,
                                    Cache, Objects, Match);
}

// Publishes in-memory partition objects through private sibling files.
std::optional<EmitFailure>
writePartitionObjects(const EmitOptions &Options,
                      const std::vector<SmallVector<char, 0>> &Objects,
                      std::vector<SmallString<256>> &Temporaries) {
  for (size_t I = 0; I < Objects.size(); ++I) {
    SmallString<256> TemporaryPath(Options.Outputs[I]);
    TemporaryPath.append(".tmp-%%%%%%");
    int TemporaryFd = -1;
    if (std::error_code EC = sys::fs::createUniqueFile(
            TemporaryPath, TemporaryFd, TemporaryPath))
      return EmitFailure{"output_open_failed", EC.message()};
    Temporaries.push_back(TemporaryPath);
    raw_fd_ostream Output(TemporaryFd, true);
    Output.write(Objects[I].data(), Objects[I].size());
    Output.close();
    if (Output.has_error()) {
      std::string Message = Output.error().message();
      Output.clear_error();
      return EmitFailure{"output_write_failed", Message};
    }
  }
  return std::nullopt;
}

// Several outputs: divide the program into that many partitions, then
// compile them concurrently. The division is a deterministic function of the
// module and the partition count, so output never depends on host
// parallelism. Splitting the assembly text lets partitions parse
// concurrently; any input outside the text partitioner's grammar, or a
// partition it produced that does not load, falls back to LLVM's splitter.
int emitPartitions(const EmitOptions &Options) {
  // Every partition may come from the cache, so the optimizer's target
  // lookups cannot rely on an earlier target machine having registered it.
  initializeTargets();
  std::vector<SmallVector<char, 0>> Objects;
  std::optional<EmitFailure> Failure;
  bool Compiled = false;
  // A failed attempt's counts are discarded with its objects.
  auto Match = std::make_unique<ProfileMatch>();
  {
    ErrorOr<std::unique_ptr<MemoryBuffer>> Input =
        MemoryBuffer::getFile(Options.Input, /*IsText=*/false,
                              /*RequiresNullTerminator=*/false);
    if (Input) {
      bool Optimized = Options.OptLevel != "0";
      std::optional<ProgramPartitions> Text = partitionProgramText(
          (*Input)->getBuffer(), static_cast<unsigned>(Options.Outputs.size()),
          /*SkipDominated=*/Optimized, Options.Jobs);
      if (Text && timePassesRequested()) {
        errs() << "scriptc-llvm-codegen: " << Options.Outputs.size()
               << " partitions function bytes:";
        for (uint64_t Bytes : Text->FunctionBytes)
          errs() << ' ' << Bytes;
        errs() << '\n';
      }
      // An optimized partition is simplified before the thin link and
      // optimized again after it, so one that holds more than two thirds of
      // the program's function text takes longer than optimizing the module
      // whole: such a module is optimized whole, and its code is generated in
      // parts.
      if (Text && Optimized && dominatedPartitions(Text->FunctionBytes)) {
        EmitOptions Whole = Options;
        Whole.SplitCodegen = true;
        Whole.CacheDirectory.clear();
        Input->reset();
        return emit(Whole);
      }
      if (Text) {
        Input->reset();
        PartitionPlan Plan{std::move(Text->Sources),
                           std::move(Text->PublicSymbols)};
        Compiled = !compilePartitions(Options, Plan, Objects, *Match);
      }
    }
  }
  if (!Compiled) {
    Match = std::make_unique<ProfileMatch>();
    PartitionPlan Plan;
    Failure = splitParsedModule(Options, Plan);
    if (!Failure)
      Failure = compilePartitions(Options, Plan, Objects, *Match);
  }
  std::vector<SmallString<256>> Temporaries;
  if (!Failure)
    Failure = writePartitionObjects(Options, Objects, Temporaries);
  for (size_t I = 0; !Failure && I < Temporaries.size(); ++I)
    Failure = publish(Temporaries[I], Options.Outputs[I]);
  if (!Failure)
    Failure = writeRecordedBlocks(Options);
  if (Failure) {
    for (const SmallString<256> &Temporary : Temporaries)
      sys::fs::remove(Temporary);
    return reportError(Failure->Code, Failure->Message,
                       Options.DiagnosticFormat);
  }
  if (!Options.ProfileUse.empty())
    reportProfileMatch(*Match);
  return 0;
}

// An optimized module prepared for split code generation.
struct CodegenSplit {
  // The module as bitcode, with the order of every use list.
  SmallVector<char, 0> Bitcode;
  // The output that holds each definition, by name.
  StringMap<size_t> PartOf;
  // Local definitions promoted to hidden external visibility so parts can
  // reference each other; single-object merges demote them back to local.
  StringSet<> PromotedSymbols;
};

bool hasBlockAddress(const Function &F) {
  for (const BasicBlock &BB : F)
    if (BB.hasAddressTaken())
      return true;
  return false;
}

// Divides an optimized module's definitions among Count outputs for code
// generation. Functions are divided in module order into runs of about the
// same instruction count, so linking the outputs in order lays the functions
// out as one module would; each run targets an even share of the remaining
// instructions so later runs do not accumulate excess work. A local definition
// that another output uses becomes hidden so the outputs can reference each
// other; the others stay local. Variables, aliases, and functions whose blocks
// have their address taken go with output 0 unless a comdat, an aliasee or an
// ifunc resolver places them. When one run would hold more than three quarters
// of the instructions, dividing cannot shorten code generation: the result is
// empty and M is unchanged. Placement depends only on the module.
std::optional<CodegenSplit> splitForCodegen(Module &M, size_t Count) {
  if (Count < 2)
    return std::nullopt;
  uint64_t Total = 0;
  DenseMap<const GlobalValue *, size_t> Part;
  DenseMap<const Comdat *, size_t> ComdatPart;
  std::vector<uint64_t> Load(Count, 0);
  for (Function &F : M) {
    if (F.isDeclaration())
      continue;
    uint64_t Size = F.getInstructionCount() + 1;
    Total += Size;
    if (hasBlockAddress(F)) {
      Part[&F] = 0;
      Load[0] += Size;
      if (const Comdat *C = F.getComdat())
        ComdatPart.try_emplace(C, 0);
    }
  }
  if (Total == 0)
    return std::nullopt;
  size_t Current = 0;
  uint64_t Remaining = Total;
  uint64_t InRun = Load[0];
  for (Function &F : M) {
    if (F.isDeclaration() || Part.contains(&F))
      continue;
    uint64_t Size = F.getInstructionCount() + 1;
    size_t PartsLeft = Count - Current;
    uint64_t Share = (Remaining + PartsLeft - 1) / PartsLeft;
    if (InRun > 0 && Current + 1 < Count && InRun + Size > Share) {
      uint64_t Overshoot = (InRun + Size) - Share;
      uint64_t Undershoot = Share > InRun ? Share - InRun : 0;
      if (Overshoot >= Undershoot) {
        Remaining -= InRun;
        ++Current;
        InRun = 0;
      }
    }
    size_t Target = Current;
    if (const Comdat *C = F.getComdat()) {
      auto [It, Inserted] = ComdatPart.try_emplace(C, Target);
      Target = It->second;
    }
    Part[&F] = Target;
    Load[Target] += Size;
    if (Target == Current)
      InRun += Size;
    else if (Remaining >= Size)
      Remaining -= Size;
  }
  if (*std::max_element(Load.begin(), Load.end()) * 4 > Total * 3)
    return std::nullopt;
  auto PartOf = [&](const GlobalValue *GV) -> size_t {
    if (const GlobalObject *Root = GV->getAliaseeObject()) {
      if (const auto *IFunc = dyn_cast<GlobalIFunc>(Root))
        Root = IFunc->getResolverFunction();
      if (Root != nullptr && Root != GV)
        GV = Root;
    }
    if (auto It = Part.find(GV); It != Part.end())
      return It->second;
    if (const auto *GO = dyn_cast<GlobalObject>(GV))
      if (const Comdat *C = GO->getComdat())
        if (auto It = ComdatPart.find(C); It != ComdatPart.end())
          return It->second;
    return 0;
  };
  // Whether a user of GV, through any constants, lies outside output Home.
  auto UsedElsewhere = [&](const GlobalValue &GV, size_t Home) {
    SmallVector<const User *, 8> Work(GV.users());
    SmallPtrSet<const User *, 8> Seen;
    while (!Work.empty()) {
      const User *U = Work.pop_back_val();
      if (!Seen.insert(U).second)
        continue;
      if (const auto *I = dyn_cast<Instruction>(U)) {
        if (PartOf(I->getFunction()) != Home)
          return true;
      } else if (const auto *G = dyn_cast<GlobalValue>(U)) {
        if (PartOf(G) != Home)
          return true;
      } else {
        append_range(Work, U->users());
      }
    }
    return false;
  };
  for (GlobalVariable &GV : M.globals()) {
    if (!GV.isThreadLocal())
      continue;
    SmallVector<Instruction *, 8> Dead;
    for (User *U : GV.users()) {
      if (auto *II = dyn_cast<IntrinsicInst>(U)) {
        if (II->getIntrinsicID() == Intrinsic::threadlocal_address &&
            II->use_empty())
          Dead.push_back(II);
      }
    }
    for (Instruction *I : Dead)
      I->eraseFromParent();
  }
  CodegenSplit Split;
  for (GlobalValue &GV : M.global_values()) {
    bool Promoted = false;
    if (GV.hasLocalLinkage() && UsedElsewhere(GV, PartOf(&GV))) {
      GV.setLinkage(GlobalValue::ExternalLinkage);
      GV.setVisibility(GlobalValue::HiddenVisibility);
      Promoted = true;
    }
    if (!GV.hasName())
      GV.setName("scr.split");
    if (Promoted) {
      StringRef Name = GV.getName();
      if (Name.starts_with("\x01"))
        Name = Name.drop_front();
      Split.PromotedSymbols.insert(Name);
    }
  }
  for (const GlobalValue &GV : M.global_values())
    if (!GV.isDeclaration())
      Split.PartOf[GV.getName()] = PartOf(&GV);
  raw_svector_ostream Stream(Split.Bitcode);
  WriteBitcodeToFile(M, Stream, /*ShouldPreserveUseListOrder=*/true);
  return Split;
}

// Reduces P, a copy of the split module, to the definitions of output I:
// the other definitions become declarations, and declarations that nothing
// uses are removed. A declaration nothing uses would still emit an untyped
// undefined symbol for its visibility, which some linkers reject against a
// thread-local definition. Removing definitions keeps the order of the
// remaining uses, so each function of the output reaches code generation
// as it would in the whole module.
void keepCodegenPart(Module &P, const StringMap<size_t> &PartOf, size_t I) {
  auto Elsewhere = [&](const GlobalValue &GV) {
    auto It = PartOf.find(GV.getName());
    return It != PartOf.end() && It->second != I;
  };
  // Aliases and ifuncs cannot be declarations, so a declaration replaces
  // them.
  SmallVector<GlobalValue *, 4> Indirect;
  for (GlobalAlias &GA : P.aliases())
    if (Elsewhere(GA))
      Indirect.push_back(&GA);
  for (GlobalIFunc &GI : P.ifuncs())
    if (Elsewhere(GI))
      Indirect.push_back(&GI);
  for (GlobalValue *GV : Indirect) {
    GlobalValue *Declaration;
    if (auto *Type = dyn_cast<FunctionType>(GV->getValueType()))
      Declaration = Function::Create(Type, GlobalValue::ExternalLinkage,
                                     GV->getAddressSpace(), "", &P);
    else
      Declaration = new GlobalVariable(
          P, GV->getValueType(), /*isConstant=*/false,
          GlobalValue::ExternalLinkage, nullptr, "", nullptr,
          GV->getThreadLocalMode(), GV->getAddressSpace());
    Declaration->setVisibility(GV->getVisibility());
    Declaration->setDSOLocal(GV->isDSOLocal());
    Declaration->takeName(GV);
    GV->replaceAllUsesWith(Declaration);
    GV->eraseFromParent();
  }
  for (Function &F : P)
    if (!F.isDeclaration() && Elsewhere(F)) {
      F.deleteBody();
      F.setComdat(nullptr);
    }
  for (GlobalVariable &GV : P.globals())
    if (!GV.isDeclaration() && Elsewhere(GV)) {
      GV.setInitializer(nullptr);
      GV.setComdat(nullptr);
      GV.setLinkage(GlobalValue::ExternalLinkage);
    }
  if (I != 0)
    P.removeModuleInlineAsm();
  // Constant expressions that only the removed bodies used remain as users,
  // and O3 can leave dead @llvm.threadlocal.address calls that CodeGen later
  // drops, leaving an unreferenced `.hidden` STT_NOTYPE symbol that ld.bfd
  // rejects against an STT_TLS definition.
  for (GlobalVariable &GV : make_early_inc_range(P.globals()))
    if (GV.isDeclaration()) {
      if (GV.isThreadLocal()) {
        SmallVector<Instruction *, 8> Dead;
        for (User *U : GV.users()) {
          if (auto *II = dyn_cast<IntrinsicInst>(U)) {
            if (II->getIntrinsicID() == Intrinsic::threadlocal_address &&
                II->use_empty())
              Dead.push_back(II);
          }
        }
        for (Instruction *I : Dead)
          I->eraseFromParent();
      }
      GV.removeDeadConstantUsers();
      if (GV.use_empty())
        GV.eraseFromParent();
    }
  for (Function &F : make_early_inc_range(P))
    if (F.isDeclaration()) {
      F.removeDeadConstantUsers();
      if (F.use_empty())
        F.eraseFromParent();
    }
}

// Lazily parses the split bitcode and materializes only the function bodies
// assigned to PartIndex before reducing other definitions to declarations.
Expected<std::unique_ptr<Module>>
loadCodegenPart(StringRef Bitcode, const StringMap<size_t> &PartOf,
                size_t PartIndex, LLVMContext &Context) {
  Expected<std::unique_ptr<Module>> Parsed = getLazyBitcodeModule(
      MemoryBufferRef(Bitcode, "part"), Context,
      /*ShouldLazyLoadMetadata=*/false);
  if (!Parsed)
    return Parsed.takeError();
  std::unique_ptr<Module> Part = std::move(*Parsed);
  if (Error Err = Part->materializeMetadata())
    return std::move(Err);
  for (Function &F : *Part) {
    auto It = PartOf.find(F.getName());
    if (It != PartOf.end() && It->second == PartIndex) {
      if (Error Err = F.materialize())
        return std::move(Err);
    }
  }
  keepCodegenPart(*Part, PartOf, PartIndex);
  Part->setMaterializer(nullptr);
  return Part;
}

// Optimizes M whole, as a single output would, then divides its definitions
// among the outputs and generates code for each on its own thread. The first
// output is generated from M with Machine; the others from copies of M read
// back from bitcode, which keeps the order of every use list, so each
// function's code matches a single-output build except where it refers to a
// definition in another output. Placement depends only
// on the optimized module and the output count. When splitForCodegen keeps
// the module whole, the other outputs are empty objects.
std::optional<EmitFailure>
emitSplitCodegen(const EmitOptions &Options, Module &M, TargetMachine &Machine,
                 OptimizationPolicy Policy, ProfileMatch &Match) {
  if (!Options.DisableLlvmPasses) {
    applySizeAttributes(M, Policy);
    bool Annotating = !Options.ProfileUse.empty();
    MatchWeigher Weigher(M);
    DiagHandlerReset ResetDiag{M.getContext(), Annotating};
    if (Annotating)
      M.getContext().setDiagnosticHandler(
          std::make_unique<ProfileMatchHandler>(Match, &Weigher.Mismatched));
    DispatchOptimization DispatchMode = dispatchOptimization(Options);
    {
      Pipeline P(Machine, Policy, profileOptions(Options));
      simplifyDispatchHelpers(M, P, DispatchMode);
      if (Annotating) {
        // Registered first, so it lists the functions the profile itself
        // annotated, before block counts recover any.
        P.collectAnnotated(Weigher.Annotated);
        P.afterProfileAnnotation(Match);
      }
      P.PB.buildPerModuleDefaultPipeline(Policy.Level).run(M, P.MAM);
    }
    if (Annotating)
      Weigher.weigh(Options.ProfileUse, Match);
    useBaselineBodies(M);
    restoreDispatchCodegen(M);
    if (std::optional<EmitFailure> Failure =
            verify(M, "post_optimization_verification_failed"))
      return Failure;
  }
  size_t Count = Options.Outputs.size();
  std::optional<CodegenSplit> Split = splitForCodegen(M, Count);
  std::string Identifier = M.getModuleIdentifier();
  std::string SourceFileName = M.getSourceFileName();
  Triple TargetTriple = M.getTargetTriple();
  DataLayout Layout = M.getDataLayout();
  std::vector<std::vector<SmallString<256>>> Temporaries(Count);
  SharedFailure Failures;
  forEachPartition(Options, Count, [&](size_t I) {
    if (I == 0) {
      if (Split)
        keepCodegenPart(M, Split->PartOf, 0);
      if (std::optional<EmitFailure> Failure =
              generateCode(M, Machine, CodeGenFileType::ObjectFile,
                           Options.Outputs[0], Temporaries[0]))
        Failures.set(std::move(*Failure));
      return;
    }
    std::string LookupError;
    // The context must outlive the target machine: the subtarget caches the
    // GlobalISel selector, whose builder holds metadata handles into it.
    LLVMContext Context;
    Context.setDiscardValueNames(true);
    std::unique_ptr<TargetMachine> PartMachine =
        createTargetMachine(Options.Target, Options.OptLevel, LookupError);
    if (!PartMachine)
      return Failures.set({"target_machine_failed", LookupError});
    std::unique_ptr<Module> Part;
    if (Split) {
      Expected<std::unique_ptr<Module>> Loaded = loadCodegenPart(
          StringRef(Split->Bitcode.data(), Split->Bitcode.size()),
          Split->PartOf, I, Context);
      if (!Loaded)
        return Failures.set(
            {"partition_failed", toString(Loaded.takeError())});
      Part = std::move(*Loaded);
    } else {
      Part = std::make_unique<Module>(Identifier, Context);
      Part->setSourceFileName(SourceFileName);
      Part->setTargetTriple(TargetTriple);
      Part->setDataLayout(Layout);
    }
    // Output 0 is the object a single-output build of this module produces and
    // keeps the module's own unit names; every further output names its units
    // after itself (see identifyDebugUnits).
    identifyDebugUnits(*Part, partitionDebugIdentity(I));
    if (std::optional<EmitFailure> Failure =
            generateCode(*Part, *PartMachine, CodeGenFileType::ObjectFile,
                         Options.Outputs[I], Temporaries[I]))
      return Failures.set(std::move(*Failure));
  });
  std::optional<EmitFailure> Failure = Failures.take();
  for (size_t I = 0; I < Count && !Failure; ++I)
    Failure = publish(Temporaries[I][0], Options.Outputs[I]);
  if (Failure)
    for (const std::vector<SmallString<256>> &Paths : Temporaries)
      for (const SmallString<256> &Temporary : Paths)
        sys::fs::remove(Temporary);
  return Failure;
}

unsigned resolveCodegenThreads(const EmitOptions &Options) {
  if (Options.CodegenThreads)
    return *Options.CodegenThreads;
  if (const char *Env = std::getenv("SCRIPTC_CODEGEN_THREADS")) {
    StringRef Text = StringRef(Env).trim();
    unsigned Parsed = 0;
    if (!Text.empty() && !Text.getAsInteger(10, Parsed) && Parsed <= 1024)
      return Parsed;
  }
  return 0;
}

// Apple ld -r demotes every private external (hidden) symbol to non-external.
// Skip Mach-O single-object merging if the module already defines a non-local
// hidden symbol so its visibility is preserved verbatim.
bool hasPreexistingHiddenGlobal(const Module &M) {
  for (const GlobalValue &GV : M.global_values())
    if (!GV.isDeclaration() && !GV.hasLocalLinkage() &&
        GV.hasHiddenVisibility())
      return true;
  return false;
}

// Returns true when any compile unit in M requests DWARF emission (NoDebug
// compile units emitted for origin-only metadata produce no DWARF for ld -r).
bool hasDwarfDebugInfo(const Module &M) {
  for (const DICompileUnit *CU : M.debug_compile_units())
    if (CU && CU->getEmissionKind() != DICompileUnit::NoDebug)
      return true;
  return false;
}

size_t chooseSingleOutputCodegenParts(const EmitOptions &Options,
                                      const Module &M,
                                      const Triple &TargetTriple) {
  unsigned Requested = resolveCodegenThreads(Options);
  if (Requested == 1)
    return 1;
  if (!canMergeRelocatableObjects(TargetTriple))
    return 1;
  // Apple ld -r demotes private external symbols and strips DWARF debug info
  // (including DW_TAG_LLVM_annotation metadata), so keep single-threaded
  // emission on Mach-O when the module defines hidden globals or DWARF units.
  if (TargetTriple.isOSBinFormatMachO() &&
      (hasPreexistingHiddenGlobal(M) || hasDwarfDebugInfo(M)))
    return 1;

  size_t DefinedFunctions = 0;
  uint64_t TotalInstructions = 0;
  for (const Function &F : M) {
    if (F.isDeclaration())
      continue;
    ++DefinedFunctions;
    TotalInstructions += F.getInstructionCount();
  }
  if (DefinedFunctions < 2)
    return 1;

  // Derive the part count strictly from the module (never from host hardware
  // threads or --jobs) so emitted object bytes are identical across machines.
  size_t Parts = 1;
  if (Requested == 0) {
    bool Unoptimized = Options.OptLevel == "0";
    size_t MinFunctions = Unoptimized ? 256 : 128;
    uint64_t MinInstructions = Unoptimized ? 65536 : 16384;
    if (DefinedFunctions < MinFunctions || TotalInstructions < MinInstructions)
      return 1;
    constexpr size_t MaxAutoParts = 4;
    size_t MaxAuto = std::min<size_t>(MaxAutoParts, MaxPartitions);
    size_t ByWork = std::min<size_t>(
        DefinedFunctions / 32, static_cast<size_t>(TotalInstructions / 8192));
    Parts = std::min(MaxAuto, ByWork);
  } else {
    Parts = std::min<size_t>(
        {static_cast<size_t>(Requested), MaxPartitions, DefinedFunctions});
  }
  return Parts >= 2 ? Parts : 1;
}

// Emits a single object file after whole-program middle-end optimization. When
// the module is large enough (or --codegen-threads > 1 is requested) and the
// host can relocatably merge objects for the target, machine code generation
// runs concurrently across parts and combines them into one relocatable object
// with all promoted local symbols restored to local linkage.
std::optional<EmitFailure>
generateSingleOutputCode(const EmitOptions &Options, Module &M,
                         TargetMachine &Machine, CodeGenFileType Type,
                         StringRef OutputPath,
                         std::vector<SmallString<256>> &Temporaries) {
  if (Type != CodeGenFileType::ObjectFile)
    return generateCode(M, Machine, Type, OutputPath, Temporaries);

  Triple TargetTriple = M.getTargetTriple();
  size_t Parts = chooseSingleOutputCodegenParts(Options, M, TargetTriple);
  if (Parts < 2)
    return generateCode(M, Machine, Type, OutputPath, Temporaries);

  std::optional<CodegenSplit> Split = splitForCodegen(M, Parts);
  if (!Split)
    return generateCode(M, Machine, Type, OutputPath, Temporaries);

  std::vector<bool> HasPartDef(Parts, false);
  HasPartDef[0] = true;
  for (const auto &Entry : Split->PartOf)
    if (Entry.second < Parts)
      HasPartDef[Entry.second] = true;
  std::vector<size_t> ActiveParts;
  ActiveParts.reserve(Parts);
  for (size_t I = 0; I < Parts; ++I)
    if (HasPartDef[I])
      ActiveParts.push_back(I);

  size_t ActiveCount = ActiveParts.size();
  std::vector<std::vector<SmallString<256>>> PartTemporaries(ActiveCount);
  SharedFailure Failures;

  EmitOptions ThreadOptions = Options;
  size_t HostThreads =
      std::max<unsigned>(1, hardware_concurrency().compute_thread_count());
  size_t DesiredThreads =
      Options.Jobs == 0 ? std::min<size_t>(ActiveCount, HostThreads)
                        : std::min<size_t>(ActiveCount, Options.Jobs);
  ThreadOptions.Jobs = static_cast<unsigned>(std::max<size_t>(1, DesiredThreads));

  forEachPartition(ThreadOptions, ActiveCount, [&](size_t Slot) {
    size_t PartIndex = ActiveParts[Slot];
    std::string PartBase =
        (OutputPath + ".cgpart" + std::to_string(PartIndex) + ".o").str();
    if (PartIndex == 0) {
      keepCodegenPart(M, Split->PartOf, 0);
      if (std::optional<EmitFailure> Failure =
              generateCode(M, Machine, CodeGenFileType::ObjectFile, PartBase,
                           PartTemporaries[Slot]))
        Failures.set(std::move(*Failure));
      return;
    }
    std::string LookupError;
    // The context must outlive the target machine: the subtarget caches the
    // GlobalISel selector, whose builder holds metadata handles into it.
    LLVMContext Context;
    Context.setDiscardValueNames(true);
    std::unique_ptr<TargetMachine> PartMachine =
        createTargetMachine(Options.Target, Options.OptLevel, LookupError);
    if (!PartMachine)
      return Failures.set({"target_machine_failed", LookupError});
    Expected<std::unique_ptr<Module>> Loaded = loadCodegenPart(
        StringRef(Split->Bitcode.data(), Split->Bitcode.size()),
        Split->PartOf, PartIndex, Context);
    if (!Loaded)
      return Failures.set({"partition_failed", toString(Loaded.takeError())});
    std::unique_ptr<Module> Part = std::move(*Loaded);
    if (std::optional<EmitFailure> Failure =
            generateCode(*Part, *PartMachine, CodeGenFileType::ObjectFile,
                         PartBase, PartTemporaries[Slot]))
      return Failures.set(std::move(*Failure));
  });

  auto CleanupParts = [&]() {
    for (const std::vector<SmallString<256>> &Paths : PartTemporaries)
      for (const SmallString<256> &Temporary : Paths)
        sys::fs::remove(Temporary);
  };

  if (std::optional<EmitFailure> Failure = Failures.take()) {
    CleanupParts();
    return Failure;
  }

  std::vector<std::string> PartFiles;
  PartFiles.reserve(ActiveCount);
  for (size_t Slot = 0; Slot < ActiveCount; ++Slot) {
    if (PartTemporaries[Slot].empty()) {
      CleanupParts();
      return EmitFailure{"partition_failed",
                         "parallel codegen worker produced no object file"};
    }
    PartFiles.emplace_back(PartTemporaries[Slot][0].str());
  }

  SmallString<256> MergedPath(OutputPath);
  MergedPath.append(".tmp-%%%%%%");
  int MergedFd = -1;
  if (std::error_code EC =
          sys::fs::createUniqueFile(MergedPath, MergedFd, MergedPath)) {
    CleanupParts();
    return EmitFailure{"output_open_failed", EC.message()};
  }
  sys::Process::SafelyCloseFileDescriptor(MergedFd);
  Temporaries.push_back(MergedPath);

  std::optional<std::string> MergeError = mergeRelocatableObjects(
      TargetTriple, PartFiles, MergedPath, Split->PromotedSymbols);
  CleanupParts();
  if (MergeError)
    return EmitFailure{"object_merge_failed", *MergeError};
  return std::nullopt;
}

// Lists the annotated and the mismatched functions of one module in
// `Result`, each with the sum of its counters in the profile. `ProfileNames`
// maps the module's symbol names, which the mismatch warnings use, to
// profile names.
std::optional<std::string>
weighProfileMatch(const std::string &ProfileUse,
                  const StringMap<std::string> &ProfileNames,
                  const std::vector<std::string> &AnnotatedNames,
                  const std::vector<std::string> &MismatchedNames,
                  ModuleProfileMatch &Result) {
  Expected<std::unique_ptr<IndexedInstrProfReader>> Reader =
      IndexedInstrProfReader::create(ProfileUse, *vfs::getRealFileSystem());
  if (!Reader)
    return ProfileUse + ": " + toString(Reader.takeError());
  StringMap<uint64_t> Counts;
  for (const NamedInstrProfRecord &Record : **Reader) {
    uint64_t Sum = 0;
    for (uint64_t Count : Record.Counts)
      Sum += Count;
    Counts[Record.Name] += Sum;
  }
  if (Error E = (*Reader)->getError())
    return ProfileUse + ": " + toString(std::move(E));
  auto CountsOf = [&Counts](StringRef Name) -> uint64_t {
    auto It = Counts.find(Name);
    return It == Counts.end() ? 0 : It->second;
  };
  for (const std::string &Name : AnnotatedNames)
    Result.AnnotatedCounts.emplace_back(Name, CountsOf(Name));
  for (const std::string &Name : MismatchedNames) {
    auto It = ProfileNames.find(Name);
    std::string ProfileName = It == ProfileNames.end() ? Name : It->second;
    uint64_t Sum = CountsOf(ProfileName);
    Result.MismatchedCounts.emplace_back(std::move(ProfileName), Sum);
  }
  return std::nullopt;
}

} // namespace

std::optional<std::string> optimizeModule(Module &M, TargetMachine &Machine,
                                          const std::string &OptLevel,
                                          bool Instrument,
                                          const std::string &ProfileGenerate,
                                          const std::string &ProfileUse,
                                          ModuleProfileMatch &Result) {
  OptimizationPolicy Policy = optimizationPolicy(OptLevel);
  applySizeAttributes(M, Policy);
  std::optional<PGOOptions> Profile;
  if (Instrument) {
    Profile = PGOOptions(ProfileGenerate, "", "", "", PGOOptions::IRInstr);
  } else if (!ProfileUse.empty()) {
    EmitOptions Inspected;
    Inspected.ProfileUse = ProfileUse;
    if (std::optional<EmitFailure> Failure = inspectProfile(Inspected))
      return Failure->Message;
    reportMissingProfiles();
    Profile = PGOOptions(ProfileUse, "", "", "", PGOOptions::IRUse);
  }
  bool Annotating = Profile && Profile->Action == PGOOptions::IRUse;
  ProfileMatch Match;
  // The annotation reports a mismatched function by its symbol name; the
  // profile names local functions after their source file.
  StringMap<std::string> ProfileNames;
  std::vector<std::string> MismatchedNames;
  std::vector<std::string> AnnotatedNames;
  DiagHandlerReset ResetDiag{M.getContext(), Annotating};
  if (Annotating) {
    for (const Function &F : M)
      if (!F.isDeclaration())
        ProfileNames[F.getName()] = getIRPGOFuncName(F);
    M.getContext().setDiagnosticHandler(
        std::make_unique<ProfileMatchHandler>(Match, &MismatchedNames));
  }
  {
    Pipeline P(Machine, Policy, std::move(Profile));
    if (Annotating) {
      P.afterProfileAnnotation(Match);
      P.collectAnnotated(AnnotatedNames);
    }
    P.PB.buildPerModuleDefaultPipeline(Policy.Level).run(M, P.MAM);
  }
  Result.Annotated = Match.Annotated.load();
  Result.Mismatched = Match.Mismatched.load();
  Result.Missing = Match.Missing.load();
  if (Annotating) {
    if (std::optional<std::string> Failure = weighProfileMatch(
            ProfileUse, ProfileNames, AnnotatedNames, MismatchedNames, Result))
      return Failure;
  }
  if (std::optional<EmitFailure> Failure =
          verify(M, "post_optimization_verification_failed"))
    return Failure->Message;
  return std::nullopt;
}

int emit(const EmitOptions &Options) {
  if (!supportsTarget(Options.Target))
    return reportError("unsupported_target",
                       Twine("unsupported target '") + Options.Target +
                           "' (supported: " + AllowedTargets + ")",
                       Options.DiagnosticFormat);
  if (Options.DisableLlvmPasses && !Options.Hooks.empty())
    return reportError("invalid_disable_llvm_passes",
                       "--load-pass-plugin and --passes-ep add passes to the "
                       "optimization pipeline, which --disable-llvm-passes "
                       "skips",
                       Options.DiagnosticFormat);
  PassHookScope HookScope(Options.Hooks);
  if (HookScope.failure())
    return reportError(HookScope.failure()->Code, HookScope.failure()->Message,
                       Options.DiagnosticFormat);
  if (Options.FileType != "obj" && Options.FileType != "asm")
    return reportError("invalid_filetype", "filetype must be obj or asm",
                       Options.DiagnosticFormat);
  if (Options.OptLevel != "0" && Options.OptLevel != "1" &&
      Options.OptLevel != "2" && Options.OptLevel != "3" &&
      Options.OptLevel != "s" && Options.OptLevel != "z")
    return reportError("invalid_opt_level",
                       "opt-level must be 0, 1, 2, 3, s, or z",
                       Options.DiagnosticFormat);
  if (Options.Outputs.size() > MaxPartitions)
    return reportError("invalid_partitions",
                       Twine("at most ") + Twine(MaxPartitions) +
                           " outputs are supported",
                       Options.DiagnosticFormat);
  if (Options.Outputs.size() > 1 &&
      (Options.FileType != "obj" || Options.OptLevel == "s" ||
       Options.OptLevel == "z"))
    return reportError("invalid_partitions",
                       "several outputs require object emission at opt-level "
                       "0, 1, 2, or 3",
                       Options.DiagnosticFormat);
  if (!Options.CacheDirectory.empty() && Options.Outputs.size() == 1)
    return reportError("invalid_cache_directory",
                       "a cache directory requires several outputs",
                       Options.DiagnosticFormat);
  if (Options.RelocationModel != "pic")
    return reportError("invalid_relocation_model",
                       "only the pic relocation model is supported",
                       Options.DiagnosticFormat);
  if (!Options.ImportBitcode.empty() && Options.OptLevel == "0")
    return reportError("invalid_import",
                       "runtime bitcode import requires an optimized build",
                       Options.DiagnosticFormat);
  if (Options.ProfileUse.empty() &&
      (!Options.ProfileBlocks.empty() || !Options.RecordProfileBlocks.empty()))
    return reportError("invalid_profile_blocks",
                       "--profile-blocks and --record-profile-blocks require "
                       "--profile-use",
                       Options.DiagnosticFormat);
  if (!Options.ProfileUse.empty())
    reportMissingProfiles();
  if (std::optional<EmitFailure> Failure = inspectProfile(Options))
    return reportError(Failure->Code, Failure->Message,
                       Options.DiagnosticFormat);
  if (Options.SplitCodegen && (Options.Outputs.size() < 2 ||
                               Options.OptLevel == "0" ||
                               !Options.CacheDirectory.empty()))
    return reportError("invalid_split",
                       "--split codegen requires several outputs, an "
                       "optimized build, and no cache directory",
                       Options.DiagnosticFormat);
  if (Options.DisableLlvmPasses &&
      (!Options.ImportBitcode.empty() || !Options.ProfileGenerate.empty() ||
       !Options.ProfileUse.empty() ||
       (Options.Outputs.size() > 1 && !Options.SplitCodegen)))
    return reportError("invalid_disable_llvm_passes",
                       "--disable-llvm-passes cannot be combined with "
                       "--import-bitcode, PGO flags, or ThinLTO partitions",
                       Options.DiagnosticFormat);
  if (Options.Outputs.size() > 1 && !Options.SplitCodegen)
    return emitPartitions(Options);

  SMDiagnostic ParseDiagnostic;
  LLVMContext Context;
  std::unique_ptr<Module> Mod =
      parseIRFile(Options.Input, ParseDiagnostic, Context);
  if (!Mod) {
    std::string Detail;
    raw_string_ostream Stream(Detail);
    ParseDiagnostic.print("scriptc-llvm-codegen", Stream);
    return reportError("invalid_ir", Stream.str(), Options.DiagnosticFormat);
  }
  if (!Options.SourcePath.empty())
    Mod->setSourceFileName(moduleSourceName(Options.SourcePath));

  std::string LookupError;
  std::unique_ptr<TargetMachine> Machine =
      createTargetMachine(Options.Target, Options.OptLevel, LookupError);
  if (!Machine)
    return reportError("target_machine_failed", LookupError,
                       Options.DiagnosticFormat);

  Triple TargetTriple(Options.Target);
  Mod->setTargetTriple(TargetTriple);
  Mod->setDataLayout(Machine->createDataLayout());
  std::string VerificationError;
  raw_string_ostream VerificationStream(VerificationError);
  if (verifyModule(*Mod, &VerificationStream))
    return reportError("verification_failed", VerificationStream.str(),
                       Options.DiagnosticFormat);
  // Keep basic-block labels when profiling is enabled: --record-profile-blocks
  // and --profile-blocks key alignment on block label prefixes (entry/if.t/...).
  if (Options.ProfileUse.empty() && Options.ProfileGenerate.empty() &&
      Options.RecordProfileBlocks.empty() && Options.ProfileBlocks.empty())
    stripLocalValueNames(*Mod);

  // Runtime bitcode import is the `speed` posture's opt-in; without it the
  // module reaches the pipeline exactly as emitted.
  if (!Options.ImportBitcode.empty()) {
    // The emitter marks every function sanitize_address so the sanitized
    // lane's clang link can instrument it. This helper never runs a
    // sanitizer pass, so the attribute is inert here except that it
    // suppresses speculative loads and blocks inlining of runtime bodies,
    // whose sanitizer attributes must match. Dropping it does not change
    // program semantics.
    for (Function &F : *Mod)
      F.removeFnAttr(Attribute::SanitizeAddress);
    if (std::optional<std::string> Error =
            importRuntimeBitcode(*Mod, Options.ImportBitcode))
      return reportError("runtime_import_failed", *Error,
                         Options.DiagnosticFormat);
    std::string ImportError;
    raw_string_ostream ImportStream(ImportError);
    if (verifyModule(*Mod, &ImportStream))
      return reportError("runtime_import_verification_failed",
                         ImportStream.str(), Options.DiagnosticFormat);
  }

  OptimizationPolicy Policy = optimizationPolicy(Options.OptLevel);
  CodeGenFileType Type = Options.FileType == "obj"
                             ? CodeGenFileType::ObjectFile
                             : CodeGenFileType::AssemblyFile;
  if (Options.SplitCodegen) {
    ProfileMatch Match;
    std::optional<EmitFailure> Failure =
        emitSplitCodegen(Options, *Mod, *Machine, Policy, Match);
    if (!Failure)
      Failure = writeRecordedBlocks(Options);
    if (Failure)
      return reportError(Failure->Code, Failure->Message,
                         Options.DiagnosticFormat);
    if (!Options.ProfileUse.empty())
      reportProfileMatch(Match);
    return 0;
  }
  std::vector<SmallString<256>> Temporaries;
  ProfileMatch Match;
  std::optional<EmitFailure> Failure =
      emitModule(Options, *Mod, *Machine, Policy, profileOptions(Options), Type,
                 Options.Outputs[0], Temporaries, Match,
                 dispatchOptimization(Options));
  if (!Failure)
    Failure = publish(Temporaries[0], Options.Outputs[0]);
  if (!Failure)
    Failure = writeRecordedBlocks(Options);
  if (Failure) {
    for (const SmallString<256> &Temporary : Temporaries)
      sys::fs::remove(Temporary);
    return reportError(Failure->Code, Failure->Message,
                       Options.DiagnosticFormat);
  }
  if (!Options.ProfileUse.empty())
    reportProfileMatch(Match);
  return 0;
}

namespace {

ThreadPoolStrategy optimizeLaneStrategy(unsigned Jobs) {
  ThreadPoolStrategy Strategy = hardware_concurrency();
  if (Jobs != 0) {
    Strategy.ThreadsRequested = Jobs;
    Strategy.Limit = true;
  }
  return Strategy;
}

std::optional<EmitFailure>
writeOptimizedModule(Module &M, StringRef FileType, StringRef OutputPath,
                     SmallVectorImpl<char> *OutBuf = nullptr) {
  if (OutBuf != nullptr) {
    OutBuf->clear();
    raw_svector_ostream Output(*OutBuf);
    if (FileType == "bc")
      WriteBitcodeToFile(M, Output);
    else
      M.print(Output, nullptr);
    return std::nullopt;
  }
  SmallString<256> TemporaryPath(OutputPath);
  TemporaryPath.append(".tmp-%%%%%%");
  int TemporaryFd = -1;
  if (std::error_code EC =
          sys::fs::createUniqueFile(TemporaryPath, TemporaryFd, TemporaryPath))
    return EmitFailure{"output_open_failed", EC.message()};
  {
    raw_fd_ostream Output(TemporaryFd, true);
    if (FileType == "bc")
      WriteBitcodeToFile(M, Output);
    else
      M.print(Output, nullptr);
    Output.flush();
    if (Output.has_error()) {
      std::string Message = Output.error().message();
      Output.clear_error();
      sys::fs::remove(TemporaryPath);
      return EmitFailure{"output_write_failed", Message};
    }
  }
  if (std::optional<EmitFailure> Failure = publish(TemporaryPath, OutputPath)) {
    sys::fs::remove(TemporaryPath);
    return Failure;
  }
  return std::nullopt;
}

struct OriginalLinkage {
  GlobalValue::LinkageTypes Linkage = GlobalValue::ExternalLinkage;
  GlobalValue::VisibilityTypes Visibility = GlobalValue::DefaultVisibility;
};

std::string optimizeModuleIdentity(const OptimizeOptions &Options) {
  return Options.SourcePath.empty() ? std::string("scriptc-module")
                                    : moduleSourceName(Options.SourcePath);
}

// Collapses duplicate DICompileUnits produced by partitioning and ThinLTO
// importing back onto one canonical unit per distinct unit identity, remapping
// all metadata references (subprograms, unit-scoped global variables, types,
// locations, and named metadata) and merging unit-level metadata lists in
// deterministic llvm.dbg.cu operand order.
void deduplicateDebugCompileUnits(Module &M) {
  NamedMDNode *DbgCU = M.getNamedMetadata("llvm.dbg.cu");
  if (!DbgCU || DbgCU->getNumOperands() <= 1)
    return;

  StringMap<DICompileUnit *> Canonical;
  SmallVector<DICompileUnit *, 4> UniqueCUs;
  SmallVector<std::pair<DICompileUnit *, DICompileUnit *>, 16> Duplicates;
  ValueToValueMapTy VMap;
  for (unsigned I = 0; I < DbgCU->getNumOperands(); ++I) {
    auto *CU = dyn_cast_or_null<DICompileUnit>(DbgCU->getOperand(I));
    if (!CU)
      continue;
    DISourceLanguageName Lang = CU->getSourceLanguage();
    DIFile *File = CU->getFile();
    std::string Key;
    raw_string_ostream KeyStream(Key);
    KeyStream << Lang.getName() << '\0' << Lang.hasVersionedName() << '\0'
              << (Lang.hasVersionedName() ? Lang.getVersion() : 0u) << '\0'
              << Lang.getDialect() << '\0'
              << (File ? File->getFilename() : StringRef()) << '\0'
              << (File ? File->getDirectory() : StringRef()) << '\0'
              << CU->getProducer() << '\0'
              << static_cast<unsigned>(CU->getEmissionKind()) << '\0'
              << CU->getFlags() << '\0' << CU->isOptimized() << '\0'
              << CU->getSplitDebugFilename() << '\0' << CU->getDWOId();
    auto [It, Inserted] = Canonical.try_emplace(Key, CU);
    if (Inserted) {
      UniqueCUs.push_back(CU);
      VMap.MD()[CU].reset(CU);
    } else if (It->second != CU) {
      Duplicates.push_back({CU, It->second});
      VMap.MD()[CU].reset(It->second);
    }
  }
  if (Duplicates.empty())
    return;

  ValueMapper Mapper(VMap, RF_ReuseAndMutateDistinctMDs | RF_IgnoreMissingLocals);

  // Remap all references to duplicate DICompileUnits across functions,
  // globals (including DIGlobalVariableExpression attachments), and named
  // metadata nodes.
  for (Function &F : M) {
    Mapper.remapFunction(F);
    SmallVector<std::pair<unsigned, MDNode *>, 4> MDs;
    F.getAllMetadata(MDs);
    if (!MDs.empty()) {
      F.clearMetadata();
      for (auto [Kind, MD] : MDs) {
        if (Metadata *Mapped = Mapper.mapMetadata(*MD))
          F.addMetadata(Kind, *cast<MDNode>(Mapped));
      }
    }
  }
  for (GlobalVariable &GV : M.globals()) {
    SmallVector<std::pair<unsigned, MDNode *>, 4> MDs;
    GV.getAllMetadata(MDs);
    if (!MDs.empty()) {
      GV.clearMetadata();
      for (auto [Kind, MD] : MDs) {
        if (Metadata *Mapped = Mapper.mapMetadata(*MD))
          GV.addMetadata(Kind, *cast<MDNode>(Mapped));
      }
    }
  }
  for (NamedMDNode &NMD : M.named_metadata()) {
    if (NMD.getName() == "llvm.dbg.cu")
      continue;
    for (unsigned I = 0; I < NMD.getNumOperands(); ++I) {
      if (MDNode *Op = NMD.getOperand(I)) {
        if (Metadata *Mapped = Mapper.mapMetadata(*Op))
          NMD.setOperand(I, cast<MDNode>(Mapped));
      }
    }
  }

  // Merge unit-level metadata arrays in deterministic llvm.dbg.cu operand
  // order, mapping every operand first so duplicate DIGlobalVariables and
  // other unit-scoped metadata collapse cleanly onto the canonical CU.
  auto MergeMDArray = [&](auto GetArray, auto ReplaceArray) {
    for (DICompileUnit *Canon : UniqueCUs) {
      SmallVector<Metadata *, 16> Items;
      SmallPtrSet<const Metadata *, 16> Seen;
      bool AnyDuplicate = false;
      auto Append = [&](Metadata *Raw, bool FromDuplicate) {
        auto *Arr = dyn_cast_or_null<MDTuple>(Raw);
        if (!Arr)
          return;
        for (const MDOperand &Op : Arr->operands()) {
          Metadata *MD = Op.get();
          if (!MD)
            continue;
          if (Metadata *Mapped = Mapper.mapMetadata(*MD))
            MD = Mapped;
          if (Seen.insert(MD).second) {
            Items.push_back(MD);
            if (FromDuplicate)
              AnyDuplicate = true;
          }
        }
      };
      Append(GetArray(Canon), /*FromDuplicate=*/false);
      for (const auto &[DupCU, TargetCanon] : Duplicates) {
        if (TargetCanon != Canon)
          continue;
        Append(GetArray(DupCU), /*FromDuplicate=*/true);
      }
      if (AnyDuplicate || !Items.empty()) {
        MDTuple *MergedArr = Items.empty() ? nullptr : MDNode::get(M.getContext(), Items);
        if (MergedArr != dyn_cast_or_null<MDTuple>(GetArray(Canon)))
          ReplaceArray(Canon, MergedArr);
      }
    }
  };
  MergeMDArray(
      [](DICompileUnit *CU) { return CU->getRawEnumTypes(); },
      [](DICompileUnit *CU, MDTuple *Arr) {
        CU->replaceEnumTypes(DICompositeTypeArray(Arr));
      });
  MergeMDArray(
      [](DICompileUnit *CU) { return CU->getRawRetainedTypes(); },
      [](DICompileUnit *CU, MDTuple *Arr) {
        CU->replaceRetainedTypes(DITypeArray(Arr));
      });
  // Deduplicate DIGlobalVariableExpression entries in each canonical CU's
  // `globals:` list by variable identity + expression, preferring the copy
  // attached via `!dbg` to a live GlobalVariable so DWARF does not repeat a
  // module-level variable once per partition.
  {
    SmallPtrSet<const Metadata *, 16> AttachedGVEs;
    for (const GlobalVariable &GV : M.globals()) {
      SmallVector<std::pair<unsigned, MDNode *>, 4> MDs;
      GV.getAllMetadata(MDs);
      for (auto [Kind, MD] : MDs) {
        if (Kind == LLVMContext::MD_dbg)
          AttachedGVEs.insert(MD);
      }
    }
    for (DICompileUnit *Canon : UniqueCUs) {
      SmallVector<Metadata *, 16> Items;
      SmallPtrSet<const Metadata *, 16> Seen;
      StringMap<size_t> ByVarKey;
      auto AppendGlobal = [&](Metadata *Raw) {
        auto *Arr = dyn_cast_or_null<MDTuple>(Raw);
        if (!Arr)
          return;
        for (const MDOperand &Op : Arr->operands()) {
          Metadata *MD = Op.get();
          if (!MD)
            continue;
          if (Metadata *Mapped = Mapper.mapMetadata(*MD))
            MD = Mapped;
          if (!Seen.insert(MD).second)
            continue;
          if (auto *GVE = dyn_cast<DIGlobalVariableExpression>(MD)) {
            if (DIGlobalVariable *DGV = GVE->getVariable()) {
              DIFile *VarFile = DGV->getFile();
              std::string VarKey;
              raw_string_ostream VarKeyStream(VarKey);
              VarKeyStream << DGV->getName() << '\0' << DGV->getLinkageName()
                           << '\0'
                           << (VarFile ? VarFile->getFilename() : StringRef())
                           << '\0'
                           << (VarFile ? VarFile->getDirectory() : StringRef())
                           << '\0' << DGV->getLine() << '\0'
                           << DGV->isLocalToUnit() << '\0';
              if (DIExpression *Expr = GVE->getExpression()) {
                for (uint64_t Elem : Expr->getElements())
                  VarKeyStream << Elem << ',';
              }
              auto [It, Inserted] = ByVarKey.try_emplace(VarKey, Items.size());
              if (Inserted) {
                Items.push_back(MD);
              } else if (!AttachedGVEs.contains(Items[It->second]) &&
                         AttachedGVEs.contains(MD)) {
                Items[It->second] = MD;
              }
              continue;
            }
          }
          Items.push_back(MD);
        }
      };
      AppendGlobal(Canon->getRawGlobalVariables());
      for (const auto &[DupCU, TargetCanon] : Duplicates) {
        if (TargetCanon != Canon)
          continue;
        AppendGlobal(DupCU->getRawGlobalVariables());
      }
      MDTuple *MergedArr =
          Items.empty() ? nullptr : MDNode::get(M.getContext(), Items);
      if (MergedArr != dyn_cast_or_null<MDTuple>(Canon->getRawGlobalVariables()))
        Canon->replaceGlobalVariables(
            DIGlobalVariableExpressionArray(MergedArr));
    }
  }
  MergeMDArray(
      [](DICompileUnit *CU) { return CU->getRawImportedEntities(); },
      [](DICompileUnit *CU, MDTuple *Arr) {
        CU->replaceImportedEntities(DIImportedEntityArray(Arr));
      });
  MergeMDArray(
      [](DICompileUnit *CU) { return CU->getRawMacros(); },
      [](DICompileUnit *CU, MDTuple *Arr) {
        CU->replaceMacros(DIMacroNodeArray(Arr));
      });

  DbgCU->clearOperands();
  for (DICompileUnit *CU : UniqueCUs)
    DbgCU->addOperand(CU);
}

std::optional<EmitFailure>
optimizeSingleModule(const OptimizeOptions &Options, Module &M,
                     TargetMachine &Machine, OptimizationPolicy Policy,
                     SmallVectorImpl<char> *OutBuf = nullptr) {
  std::string Identity = optimizeModuleIdentity(Options);
  M.setModuleIdentifier(Identity);
  M.setSourceFileName(Identity);
  if (Options.FileType == "bc")
    stripLocalValueNames(M);
  applySizeAttributes(M, Policy);
  {
    Pipeline P(Machine, Policy);
    P.PB.buildPerModuleDefaultPipeline(Policy.Level).run(M, P.MAM);
  }
  useBaselineBodies(M);
  if (std::optional<EmitFailure> Failure =
          verify(M, "post_optimization_verification_failed"))
    return Failure;
  return writeOptimizedModule(M, Options.FileType, Options.Output, OutBuf);
}

unsigned chooseOptimizePartitions(const OptimizeOptions &Options,
                                  uint64_t InputBytes) {
  if (Options.OptLevel == "0" || Options.OptLevel == "s" ||
      Options.OptLevel == "z" || Options.Partitions == 1)
    return 1;
  if (Options.Partitions >= 2)
    return std::min<unsigned>(Options.Partitions,
                              static_cast<unsigned>(MaxPartitions));
  // Keep modules under 2 MiB on the single-module path (ThinLTO split/merge
  // overhead outweighs parallelism below that size), target ~2 MiB per
  // partition capped at 8, and derive the count strictly from input size so
  // output never depends on host thread count or --jobs.
  constexpr uint64_t MinParallelBytes = 2 * 1024 * 1024;
  constexpr uint64_t TargetPartitionBytes = 2 * 1024 * 1024;
  if (InputBytes < MinParallelBytes)
    return 1;
  unsigned BySize = static_cast<unsigned>(
      std::max<uint64_t>(2, (InputBytes + TargetPartitionBytes - 1) /
                                TargetPartitionBytes));
  return std::min<unsigned>(
      BySize, std::min<unsigned>(8u, static_cast<unsigned>(MaxPartitions)));
}

bool isBitcodePrefix(StringRef Bytes) {
  if (Bytes.size() < 4)
    return false;
  auto B0 = static_cast<unsigned char>(Bytes[0]);
  auto B1 = static_cast<unsigned char>(Bytes[1]);
  auto B2 = static_cast<unsigned char>(Bytes[2]);
  auto B3 = static_cast<unsigned char>(Bytes[3]);
  return (B0 == 'B' && B1 == 'C' && B2 == 0xc0 && B3 == 0xde) ||
         (B0 == 0xde && B1 == 0xc0 && B2 == 0x17 && B3 == 0x0b);
}

// Optimizes a partitioned module concurrently through LLVM's in-process
// ThinLTO middle-end pipeline, captures each partition's post-link optimized
// IR before codegen, links the partitions back into one unified module,
// strips ThinLTO residue, restores pre-split symbol names and linkages, runs
// post-merge whole-module cleanup (IPSCCP, DAE, GlobalOpt, internal inlining,
// GlobalDCE), verifies, and writes the result as IR or bitcode.
std::optional<EmitFailure>
optimizeParallelPartitions(const OptimizeOptions &Options,
                           const PartitionPlan &Plan,
                           const StringSet<> &OrigAvailableExternally,
                           const StringMap<OriginalLinkage> &OrigLinkages,
                           OptimizationPolicy Policy,
                           SmallVectorImpl<char> *OutBuf = nullptr) {
  size_t Count = Plan.Modules.size();
  ThreadPoolStrategy Strategy = optimizeLaneStrategy(Options.Jobs);
  std::vector<std::unique_ptr<MemoryBuffer>> Summaries(Count);
  SharedFailure Failures;

  {
    DefaultThreadPool Pool(Strategy);
    for (size_t I = 0; I < Count; ++I) {
      Pool.async([&, I] {
        std::string LookupError;
        LLVMContext Context;
        std::unique_ptr<TargetMachine> Machine =
            createTargetMachine(Options.Target, Options.OptLevel, LookupError);
        if (!Machine)
          return Failures.set({"target_machine_failed", LookupError});
        Expected<std::unique_ptr<Module>> Loaded =
            loadPartition(Options.SourcePath, Options.Target, Plan.Modules[I],
                          I, Context, *Machine);
        if (!Loaded)
          return Failures.set(
              {isBitcodePrefix(Plan.Modules[I]) ? "partition_failed"
                                                : "text_partition_failed",
               toString(Loaded.takeError())});
        Module &Mod = **Loaded;
        if (Options.FileType == "bc")
          stripLocalValueNames(Mod);
        applySizeAttributes(Mod, Policy);
        SmallVector<char, 0> Bitcode;
        {
          raw_svector_ostream Stream(Bitcode);
          Pipeline P(*Machine, Policy);
          ModulePassManager MPM =
              P.PB.buildThinLTOPreLinkDefaultPipeline(Policy.Level);
          MPM.addPass(BitcodeWriterPass(Stream,
                                        /*ShouldPreserveUseListOrder=*/false,
                                        /*EmitSummaryIndex=*/true,
                                        /*EmitModuleHash=*/false));
          MPM.run(Mod, P.MAM);
        }
        Summaries[I] = MemoryBuffer::getMemBufferCopy(
            StringRef(Bitcode.data(), Bitcode.size()));
      });
    }
    Pool.wait();
  }
  if (std::optional<EmitFailure> Failure = Failures.take())
    return Failure;

  lto::Config Config;
  Triple TargetTriple(Options.Target);
  Config.CPU = defaultTargetCpu(TargetTriple).str();
  Config.Options = targetOptions(TargetTriple);
  Config.RelocModel = Reloc::PIC_;
  Config.CodeModel = CodeModel::Small;
  Config.CGOptLevel = codeGenLevel(Options.OptLevel);
  Config.OptLevel = Policy.Level == OptimizationLevel::O1   ? 1
                    : Policy.Level == OptimizationLevel::O3 ? 3
                                                            : 2;
  Config.PTO = tuningFor(Policy);
  // The thin backend builds its own PassBuilder, which takes plugins only.
  if (const PassHooks *Hooks = activePassHooks())
    Config.LoadedPassPlugins = Hooks->plugins();
  Config.CGFileType = CodeGenFileType::ObjectFile;
  Config.DefaultTriple = Options.Target;
  Config.DiagHandler = [&](const DiagnosticInfo &Info) {
    if (Info.getSeverity() != DS_Error)
      return;
    std::string Message;
    raw_string_ostream Stream(Message);
    DiagnosticPrinterRawOStream Printer(Stream);
    Info.print(Printer);
    Failures.set({"partition_failed", Stream.str()});
  };

  std::vector<SmallVector<char, 0>> OptimizedBitcode(Count);
  Config.PreCodeGenModuleHook = [&](unsigned Task, const Module &Optimized) {
    size_t I = Task - 1;
    if (I >= Count)
      return false;
    Module &Mod = const_cast<Module &>(Optimized);
    useBaselineBodies(Mod);
    // Strip ThinLTO-imported available_externally bodies back to declarations
    // so only the prevailing partition carries each definition into the merge.
    for (Function &F : Mod) {
      if (F.hasAvailableExternallyLinkage() &&
          !OrigAvailableExternally.contains(F.getName())) {
        F.deleteBody();
        F.setComdat(nullptr);
      }
    }
    for (GlobalVariable &GV : Mod.globals()) {
      if (GV.hasAvailableExternallyLinkage() &&
          !OrigAvailableExternally.contains(GV.getName())) {
        GV.setInitializer(nullptr);
        GV.setComdat(nullptr);
        GV.setLinkage(GlobalValue::ExternalLinkage);
      }
    }
    for (GlobalVariable &GV : make_early_inc_range(Mod.globals()))
      if (GV.isDeclaration()) {
        GV.removeDeadConstantUsers();
        if (GV.use_empty())
          GV.eraseFromParent();
      }
    for (Function &F : make_early_inc_range(Mod))
      if (F.isDeclaration()) {
        F.removeDeadConstantUsers();
        if (F.use_empty())
          F.eraseFromParent();
      }
    raw_svector_ostream Stream(OptimizedBitcode[I]);
    WriteBitcodeToFile(Mod, Stream);
    return false;
  };

  std::vector<std::string> Names(Count);
  for (size_t I = 0; I < Count; ++I)
    Names[I] = "partition-" + std::to_string(I);
  Config.CombinedIndexHook = [&Names](const ModuleSummaryIndex &Index,
                                      const DenseSet<GlobalValue::GUID> &) {
    StringMap<ModuleHash> &Paths =
        const_cast<ModuleSummaryIndex &>(Index).modulePaths();
    for (size_t I = 0; I < Names.size(); ++I) {
      auto It = Paths.find(Names[I]);
      if (It != Paths.end())
        It->second = {0, static_cast<uint32_t>(I + 1), 0, 0, 0};
    }
    return true;
  };
  // Reset the process-wide ThinLTO import instruction limit to LLVM's default
  // (100 instructions) so `optimize` does not inherit `emit`'s stricter cap of
  // 40; cross-partition calls above that limit are handled after merge once
  // local linkages are restored.
  setImportInstructionLimit("");
  lto::LTO Link(std::move(Config), lto::createInProcessThinBackend(Strategy));
  StringSet<> SeenDefined;
  for (size_t I = 0; I < Count; ++I) {
    Expected<std::unique_ptr<lto::InputFile>> Input = lto::InputFile::create(
        MemoryBufferRef(Summaries[I]->getBuffer(), Names[I]));
    if (!Input)
      return EmitFailure{"partition_failed", toString(Input.takeError())};
    std::vector<lto::SymbolResolution> Resolutions;
    for (const lto::InputFile::Symbol &Symbol : (*Input)->symbols()) {
      lto::SymbolResolution Resolution;
      if (!Symbol.isUndefined()) {
        bool Public = Plan.PublicSymbols.contains(Symbol.getIRName());
        Resolution.Prevailing = SeenDefined.insert(Symbol.getIRName()).second;
        Resolution.VisibleToRegularObj = Public;
        Resolution.FinalDefinitionInLinkageUnit = !Public;
      }
      Resolutions.push_back(Resolution);
    }
    if (Error Err = Link.add(std::move(*Input), Resolutions))
      return EmitFailure{"partition_failed", toString(std::move(Err))};
  }
  std::vector<SmallVector<char, 0>> UnusedObjects(Count);
  Error Err = Link.run([&](unsigned Task, const Twine &)
                           -> Expected<std::unique_ptr<CachedFileStream>> {
    size_t I = Task - 1;
    if (I >= Count)
      return createStringError(inconvertibleErrorCode(),
                               "unexpected regular LTO output");
    UnusedObjects[I].clear();
    return std::make_unique<ObjectStream>(UnusedObjects[I]);
  });
  if (Err)
    return EmitFailure{"partition_failed", toString(std::move(Err))};
  if (std::optional<EmitFailure> Failure = Failures.take())
    return Failure;
  // Release pre-link summaries before deserializing optimized partitions.
  Summaries.clear();

  // Link every partition into a fresh Module so the destination holds no
  // stale pointer-keyed ValueToGUIDMap entries parsed from partition 0's
  // bitcode (which otherwise makes bitcode GUIDLIST output non-deterministic).
  LLVMContext MergedContext;
  if (Options.FileType == "bc")
    MergedContext.setDiscardValueNames(true);
  std::string Identity = optimizeModuleIdentity(Options);
  auto Merged = std::make_unique<Module>(Identity, MergedContext);
  Merged->setSourceFileName(Identity);
  for (size_t I = 0; I < Count; ++I) {
    if (OptimizedBitcode[I].empty())
      return EmitFailure{"partition_failed",
                         "parallel optimization partition produced empty bitcode"};
    Expected<std::unique_ptr<Module>> Part = parseBitcodeFile(
        MemoryBufferRef(StringRef(OptimizedBitcode[I].data(),
                                  OptimizedBitcode[I].size()),
                        Names[I]),
        MergedContext);
    // Free each partition buffer as soon as it is parsed.
    SmallVector<char, 0>().swap(OptimizedBitcode[I]);
    if (!Part)
      return EmitFailure{"partition_failed", toString(Part.takeError())};
    if (I == 0) {
      Merged->setTargetTriple((*Part)->getTargetTriple());
      Merged->setDataLayout((*Part)->getDataLayout());
    }
    if (Linker::linkModules(*Merged, std::move(*Part)))
      return EmitFailure{"partition_failed",
                         "failed to merge optimized partition into module"};
  }

  std::string LookupError;
  std::unique_ptr<TargetMachine> Machine =
      createTargetMachine(Options.Target, Options.OptLevel, LookupError);
  if (!Machine)
    return EmitFailure{"target_machine_failed", LookupError};
  Merged->setTargetTriple(TargetTriple);
  Merged->setDataLayout(Machine->createDataLayout());

  // Strip ThinLTO !guid attachments and collapse duplicate DICompileUnits
  // introduced by partitioning and cross-partition importing.
  unsigned GuidMD = Merged->getMDKindID("guid");
  for (Function &F : *Merged)
    F.setMetadata(GuidMD, nullptr);
  for (GlobalVariable &GV : Merged->globals())
    GV.setMetadata(GuidMD, nullptr);
  deduplicateDebugCompileUnits(*Merged);

  // Strip ThinLTO promotion suffixes (.llvm.<hash>) whenever the full name was
  // not already present in the input and the original base name is unoccupied,
  // then restore each symbol's pre-split linkage and visibility directly
  // (checking full name before base name so preexisting `.llvm.` names keep
  // their original linkage).
  for (GlobalValue &GV : Merged->global_values()) {
    StringRef Name = GV.getName();
    if (OrigLinkages.contains(Name) || Plan.PublicSymbols.contains(Name))
      continue;
    StringRef BaseName =
        ModuleSummaryIndex::getOriginalNameBeforePromote(Name);
    if (BaseName != Name && Merged->getNamedValue(BaseName) == nullptr)
      GV.setName(BaseName);
  }
  for (GlobalValue &GV : Merged->global_values()) {
    if (GV.isDeclaration())
      continue;
    StringRef FullName = GV.getName();
    StringRef BaseName =
        ModuleSummaryIndex::getOriginalNameBeforePromote(FullName);
    auto It = OrigLinkages.find(FullName);
    if (It == OrigLinkages.end() && BaseName != FullName)
      It = OrigLinkages.find(BaseName);
    if (It != OrigLinkages.end()) {
      if (GlobalValue::isLocalLinkage(It->second.Linkage)) {
        GV.setVisibility(GlobalValue::DefaultVisibility);
        GV.setDLLStorageClass(GlobalValue::DefaultStorageClass);
        GV.setLinkage(It->second.Linkage);
      } else {
        GV.setLinkage(It->second.Linkage);
        GV.setVisibility(It->second.Visibility);
      }
    } else if (!GV.hasLocalLinkage() && !GV.hasAppendingLinkage() &&
               !Plan.PublicSymbols.contains(FullName) &&
               !Plan.PublicSymbols.contains(BaseName)) {
      GV.setVisibility(GlobalValue::DefaultVisibility);
      GV.setDLLStorageClass(GlobalValue::DefaultStorageClass);
      GV.setLinkage(GlobalValue::InternalLinkage);
    }
  }

  // Run lightweight whole-module cleanup over the merged, re-internalized IR.
  // Each partition already ran full pre-link and ThinLTO backend optimization
  // (including cross-partition importing and inlining) in parallel; running a
  // third whole-module inliner/simplification pass here is serial and slower
  // than optimizing whole. GlobalOpt + GlobalDCE clean up newly internalized
  // dead globals/functions in milliseconds.
  {
    Pipeline P(*Machine, Policy);
    ModulePassManager Cleanup;
    Cleanup.addPass(GlobalOptPass());
    Cleanup.addPass(GlobalDCEPass());
    Cleanup.run(*Merged, P.MAM);
  }
  if (std::optional<EmitFailure> Failure =
          verify(*Merged, "post_optimization_verification_failed"))
    return Failure;
  return writeOptimizedModule(*Merged, Options.FileType, Options.Output, OutBuf);
}

} // namespace

int optimizeIr(const OptimizeOptions &Options) {
  if (!supportsTarget(Options.Target))
    return reportError("unsupported_target",
                       Twine("unsupported target '") + Options.Target +
                           "' (supported: " + AllowedTargets + ")",
                       Options.DiagnosticFormat);
  PassHookScope HookScope(Options.Hooks);
  if (HookScope.failure())
    return reportError(HookScope.failure()->Code, HookScope.failure()->Message,
                       Options.DiagnosticFormat);
  if (Options.FileType != "ir" && Options.FileType != "bc")
    return reportError("invalid_filetype", "filetype must be ir or bc",
                       Options.DiagnosticFormat);
  if (Options.OptLevel != "0" && Options.OptLevel != "1" &&
      Options.OptLevel != "2" && Options.OptLevel != "3" &&
      Options.OptLevel != "s" && Options.OptLevel != "z")
    return reportError("invalid_opt_level",
                       "opt-level must be 0, 1, 2, 3, s, or z",
                       Options.DiagnosticFormat);
  if (Options.RelocationModel != "pic")
    return reportError("invalid_relocation_model",
                       "only the pic relocation model is supported",
                       Options.DiagnosticFormat);

  initializeTargets();
  OptimizationPolicy Policy = optimizationPolicy(Options.OptLevel);

  uint64_t InputBytes = 0;
  if (std::error_code EC = sys::fs::file_size(Options.Input, InputBytes))
    return reportError("input_read_failed", EC.message(),
                       Options.DiagnosticFormat);

  unsigned Parts = chooseOptimizePartitions(Options, InputBytes);
  bool SkipDominated = Options.Partitions == 0;
  if (Parts >= 2) {
    // Fast path: split emitter assembly text directly so partitions parse
    // concurrently without a single-threaded whole-module parse.
    ErrorOr<std::unique_ptr<MemoryBuffer>> Input =
        MemoryBuffer::getFile(Options.Input, /*IsText=*/false,
                              /*RequiresNullTerminator=*/false);
    if (Input && !isBitcodePrefix((*Input)->getBuffer())) {
      std::optional<ProgramPartitions> Text = partitionProgramText(
          (*Input)->getBuffer(), Parts, SkipDominated, Options.Jobs,
          /*BalanceClusters=*/true);
      if (Text && Text->Sources.empty()) {
        Parts = 1;
      } else if (Text) {
        Input->reset();
        StringMap<OriginalLinkage> OrigLinkages;
        for (const auto &Entry : Text->LocalSymbols) {
          OrigLinkages.try_emplace(
              Entry.getKey(),
              OriginalLinkage{Entry.getValue() ? GlobalValue::PrivateLinkage
                                               : GlobalValue::InternalLinkage,
                              GlobalValue::DefaultVisibility});
        }
        PartitionPlan Plan{std::move(Text->Sources),
                           std::move(Text->PublicSymbols)};
        StringSet<> OrigAvailableExternally;
        std::optional<EmitFailure> Failure = optimizeParallelPartitions(
            Options, Plan, OrigAvailableExternally, OrigLinkages, Policy);
        if (!Failure)
          return 0;
        if (Failure->Code != "text_partition_failed")
          return reportError(Failure->Code, Failure->Message,
                             Options.DiagnosticFormat);
        // Fall through to parsed split / whole-module path only when text
        // partitioning encountered an unexpected IR construct during parse.
      }
    }
  }

  SMDiagnostic ParseDiagnostic;
  LLVMContext Context;
  std::unique_ptr<Module> Mod =
      parseIRFile(Options.Input, ParseDiagnostic, Context);
  if (!Mod) {
    std::string Detail;
    raw_string_ostream Stream(Detail);
    ParseDiagnostic.print("scriptc-llvm-codegen", Stream);
    return reportError("invalid_ir", Stream.str(), Options.DiagnosticFormat);
  }
  if (!Options.SourcePath.empty())
    Mod->setSourceFileName(moduleSourceName(Options.SourcePath));

  std::string LookupError;
  std::unique_ptr<TargetMachine> Machine =
      createTargetMachine(Options.Target, Options.OptLevel, LookupError);
  if (!Machine)
    return reportError("target_machine_failed", LookupError,
                       Options.DiagnosticFormat);

  Triple TargetTriple(Options.Target);
  Mod->setTargetTriple(TargetTriple);
  Mod->setDataLayout(Machine->createDataLayout());
  if (std::optional<EmitFailure> Failure = verify(*Mod, "verification_failed"))
    return reportError(Failure->Code, Failure->Message,
                       Options.DiagnosticFormat);

  if (Parts >= 2) {
    size_t DefinedFunctions = 0;
    uint64_t TotalInstructions = 0;
    uint64_t MaxInstructions = 0;
    for (const Function &F : *Mod) {
      if (F.isDeclaration())
        continue;
      ++DefinedFunctions;
      uint64_t Count = F.getInstructionCount();
      TotalInstructions += Count;
      MaxInstructions = std::max(MaxInstructions, Count);
    }
    if (DefinedFunctions < 4 ||
        (SkipDominated && MaxInstructions * 3 > TotalInstructions * 2)) {
      Parts = 1;
    } else if (Parts > DefinedFunctions / 2) {
      Parts = static_cast<unsigned>(std::max<size_t>(2, DefinedFunctions / 2));
    }
  }

  if (Parts < 2) {
    if (std::optional<EmitFailure> Failure =
            optimizeSingleModule(Options, *Mod, *Machine, Policy))
      return reportError(Failure->Code, Failure->Message,
                         Options.DiagnosticFormat);
    return 0;
  }

  PartitionPlan Plan;
  StringSet<> OrigAvailableExternally;
  StringMap<OriginalLinkage> OrigLinkages;
  for (GlobalValue &GV : Mod->global_values()) {
    if (GV.hasAvailableExternallyLinkage())
      OrigAvailableExternally.insert(GV.getName());
    if (GV.isDeclaration())
      continue;
    OrigLinkages.try_emplace(
        GV.getName(), OriginalLinkage{GV.getLinkage(), GV.getVisibility()});
    if (!GV.hasLocalLinkage())
      Plan.PublicSymbols.insert(GV.getName());
    // SplitModule places a linkonce/linkonce_odr definition in one partition
    // and declarations in others; pre-link passes in the defining partition
    // would delete it as unreferenced if left linkonce. Promote to weak/weak_odr
    // across partitioning and restore the original linkage after merge.
    if (GV.getLinkage() == GlobalValue::LinkOnceAnyLinkage)
      GV.setLinkage(GlobalValue::WeakAnyLinkage);
    else if (GV.getLinkage() == GlobalValue::LinkOnceODRLinkage)
      GV.setLinkage(GlobalValue::WeakODRLinkage);
  }
  SplitModule(*Mod, Parts, [&](std::unique_ptr<Module> Partition) {
    Plan.Modules.emplace_back();
    raw_string_ostream Stream(Plan.Modules.back());
    WriteBitcodeToFile(*Partition, Stream);
  });
  // Release the monolithic parsed module before spinning up worker contexts.
  Mod.reset();
  Machine.reset();
  if (Plan.Modules.size() != Parts)
    return reportError("partition_failed",
                       "LLVM produced an unexpected number of program partitions",
                       Options.DiagnosticFormat);
  if (std::optional<EmitFailure> Failure = optimizeParallelPartitions(
          Options, Plan, OrigAvailableExternally, OrigLinkages, Policy))
    return reportError(Failure->Code, Failure->Message,
                       Options.DiagnosticFormat);
  return 0;
}

std::optional<std::string> optimizeIrInMemory(const OptimizeOptions &Options,
                                              StringRef InputIR,
                                              SmallVectorImpl<char> &Out) {
  if (!supportsTarget(Options.Target))
    return (Twine("unsupported target '") + Options.Target + "'").str();
  if (Options.FileType != "ir" && Options.FileType != "bc")
    return std::string("filetype must be ir or bc");
  if (Options.OptLevel != "0" && Options.OptLevel != "1" &&
      Options.OptLevel != "2" && Options.OptLevel != "3" &&
      Options.OptLevel != "s" && Options.OptLevel != "z")
    return std::string("opt-level must be 0, 1, 2, 3, s, or z");

  initializeTargets();
  OptimizationPolicy Policy = optimizationPolicy(Options.OptLevel);
  unsigned Parts = chooseOptimizePartitions(Options, InputIR.size());
  bool SkipDominated = Options.Partitions == 0;
  if (Parts >= 2 && !isBitcodePrefix(InputIR)) {
    std::optional<ProgramPartitions> Text = partitionProgramText(
        InputIR, Parts, SkipDominated, Options.Jobs, /*BalanceClusters=*/true);
    if (Text && Text->Sources.empty()) {
      Parts = 1;
    } else if (Text) {
      StringMap<OriginalLinkage> OrigLinkages;
      for (const auto &Entry : Text->LocalSymbols) {
        OrigLinkages.try_emplace(
            Entry.getKey(),
            OriginalLinkage{Entry.getValue() ? GlobalValue::PrivateLinkage
                                             : GlobalValue::InternalLinkage,
                            GlobalValue::DefaultVisibility});
      }
      PartitionPlan Plan{std::move(Text->Sources),
                         std::move(Text->PublicSymbols)};
      StringSet<> OrigAvailableExternally;
      std::optional<EmitFailure> Failure = optimizeParallelPartitions(
          Options, Plan, OrigAvailableExternally, OrigLinkages, Policy, &Out);
      if (!Failure)
        return std::nullopt;
      if (Failure->Code != "text_partition_failed")
        return Failure->Message;
    }
  }

  SMDiagnostic ParseDiagnostic;
  LLVMContext Context;
  std::unique_ptr<MemoryBuffer> OwnedText;
  MemoryBufferRef InputRef =
      isBitcodePrefix(InputIR)
          ? MemoryBufferRef(InputIR, "program.bc")
          : (OwnedText = MemoryBuffer::getMemBufferCopy(InputIR, "program.ll"),
             OwnedText->getMemBufferRef());
  std::unique_ptr<Module> Mod =
      parseIR(InputRef, ParseDiagnostic, Context);
  if (!Mod) {
    std::string Detail;
    raw_string_ostream Stream(Detail);
    ParseDiagnostic.print("scriptc-llvm-codegen", Stream);
    return Detail;
  }
  if (!Options.SourcePath.empty())
    Mod->setSourceFileName(moduleSourceName(Options.SourcePath));

  std::string LookupError;
  std::unique_ptr<TargetMachine> Machine =
      createTargetMachine(Options.Target, Options.OptLevel, LookupError);
  if (!Machine)
    return LookupError;
  Triple TargetTriple(Options.Target);
  Mod->setTargetTriple(TargetTriple);
  Mod->setDataLayout(Machine->createDataLayout());
  if (std::optional<EmitFailure> Failure = verify(*Mod, "verification_failed"))
    return Failure->Message;

  if (Parts >= 2) {
    size_t DefinedFunctions = 0;
    uint64_t TotalInstructions = 0;
    uint64_t MaxInstructions = 0;
    for (const Function &F : *Mod) {
      if (F.isDeclaration())
        continue;
      ++DefinedFunctions;
      uint64_t Count = F.getInstructionCount();
      TotalInstructions += Count;
      MaxInstructions = std::max(MaxInstructions, Count);
    }
    if (DefinedFunctions < 4 ||
        (SkipDominated && MaxInstructions * 3 > TotalInstructions * 2)) {
      Parts = 1;
    } else if (Parts > DefinedFunctions / 2) {
      Parts = static_cast<unsigned>(std::max<size_t>(2, DefinedFunctions / 2));
    }
  }
  if (Parts < 2) {
    if (std::optional<EmitFailure> Failure =
            optimizeSingleModule(Options, *Mod, *Machine, Policy, &Out))
      return Failure->Message;
    return std::nullopt;
  }
  PartitionPlan Plan;
  StringSet<> OrigAvailableExternally;
  StringMap<OriginalLinkage> OrigLinkages;
  for (GlobalValue &GV : Mod->global_values()) {
    if (GV.hasAvailableExternallyLinkage())
      OrigAvailableExternally.insert(GV.getName());
    if (GV.isDeclaration())
      continue;
    OrigLinkages.try_emplace(
        GV.getName(), OriginalLinkage{GV.getLinkage(), GV.getVisibility()});
    if (!GV.hasLocalLinkage())
      Plan.PublicSymbols.insert(GV.getName());
    if (GV.getLinkage() == GlobalValue::LinkOnceAnyLinkage)
      GV.setLinkage(GlobalValue::WeakAnyLinkage);
    else if (GV.getLinkage() == GlobalValue::LinkOnceODRLinkage)
      GV.setLinkage(GlobalValue::WeakODRLinkage);
  }
  SplitModule(*Mod, Parts, [&](std::unique_ptr<Module> Partition) {
    Plan.Modules.emplace_back();
    raw_string_ostream Stream(Plan.Modules.back());
    WriteBitcodeToFile(*Partition, Stream);
  });
  Mod.reset();
  Machine.reset();
  if (Plan.Modules.size() != Parts)
    return std::string("LLVM produced an unexpected number of program partitions");
  if (std::optional<EmitFailure> Failure = optimizeParallelPartitions(
          Options, Plan, OrigAvailableExternally, OrigLinkages, Policy, &Out))
    return Failure->Message;
  return std::nullopt;
}

std::optional<std::string> emitObjFromMemory(const EmitOptions &Options,
                                             StringRef InputIR) {
  if (!supportsTarget(Options.Target))
    return (Twine("unsupported target '") + Options.Target + "'").str();
  if (Options.Outputs.size() != 1 || Options.Outputs[0].empty())
    return std::string("emitObjFromMemory requires exactly one output path");
  initializeTargets();
  SMDiagnostic ParseDiagnostic;
  LLVMContext Context;
  std::unique_ptr<MemoryBuffer> OwnedText;
  MemoryBufferRef InputRef =
      isBitcodePrefix(InputIR)
          ? MemoryBufferRef(InputIR, "program.bc")
          : (OwnedText = MemoryBuffer::getMemBufferCopy(InputIR, "program.ll"),
             OwnedText->getMemBufferRef());
  std::unique_ptr<Module> Mod =
      parseIR(InputRef, ParseDiagnostic, Context);
  if (!Mod) {
    std::string Detail;
    raw_string_ostream Stream(Detail);
    ParseDiagnostic.print("scriptc-llvm-codegen", Stream);
    return Detail;
  }
  if (!Options.SourcePath.empty())
    Mod->setSourceFileName(moduleSourceName(Options.SourcePath));
  std::string LookupError;
  std::unique_ptr<TargetMachine> Machine =
      createTargetMachine(Options.Target, Options.OptLevel, LookupError);
  if (!Machine)
    return LookupError;
  Mod->setTargetTriple(Triple(Options.Target));
  Mod->setDataLayout(Machine->createDataLayout());
  std::string VerificationError;
  raw_string_ostream VerificationStream(VerificationError);
  if (verifyModule(*Mod, &VerificationStream))
    return VerificationStream.str();
  stripLocalValueNames(*Mod);

  OptimizationPolicy Policy = optimizationPolicy(Options.OptLevel);
  std::vector<SmallString<256>> Temporaries;
  ProfileMatch Match;
  std::optional<EmitFailure> Failure =
      emitModule(Options, *Mod, *Machine, Policy, std::nullopt,
                 CodeGenFileType::ObjectFile, Options.Outputs[0], Temporaries,
                 Match, dispatchOptimization(Options));
  if (!Failure)
    Failure = publish(Temporaries[0], Options.Outputs[0]);
  if (Failure) {
    for (const SmallString<256> &Temporary : Temporaries)
      sys::fs::remove(Temporary);
    return Failure->Message;
  }
  return std::nullopt;
}

} // namespace scriptc
