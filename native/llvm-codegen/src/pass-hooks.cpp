#include "pass-hooks.h"

#include "cache.h"

#include "llvm/ADT/StringExtras.h"
#include "llvm/Passes/PassBuilder.h"
#include "llvm/Support/Error.h"
#include "llvm/Support/MemoryBuffer.h"

using namespace llvm;

namespace scriptc {

namespace {

// The pass manager an extension point's callback fills.
enum class PointManager { Module, CGSCC, Function, Loop };

enum class Point {
  PipelineStart,
  PipelineEarlySimplification,
  OptimizerEarly,
  OptimizerLast,
  CGSCCOptimizerLate,
  Peephole,
  ScalarOptimizerLate,
  VectorizerStart,
  VectorizerEnd,
  LateLoopOptimizations,
  LoopOptimizerEnd,
};

struct PointInfo {
  StringLiteral Name;
  Point Which;
  PointManager Manager;
};

// The names are the ones `opt -passes-ep-<name>` takes.
constexpr PointInfo Points[] = {
    {"pipeline-start", Point::PipelineStart, PointManager::Module},
    {"pipeline-early-simplification", Point::PipelineEarlySimplification,
     PointManager::Module},
    {"optimizer-early", Point::OptimizerEarly, PointManager::Module},
    {"optimizer-last", Point::OptimizerLast, PointManager::Module},
    {"cgscc-optimizer-late", Point::CGSCCOptimizerLate, PointManager::CGSCC},
    {"peephole", Point::Peephole, PointManager::Function},
    {"scalar-optimizer-late", Point::ScalarOptimizerLate,
     PointManager::Function},
    {"vectorizer-start", Point::VectorizerStart, PointManager::Function},
    {"vectorizer-end", Point::VectorizerEnd, PointManager::Function},
    {"late-loop-optimizations", Point::LateLoopOptimizations,
     PointManager::Loop},
    {"loop-optimizer-end", Point::LoopOptimizerEnd, PointManager::Loop},
};

const PointInfo *pointNamed(StringRef Name) {
  for (const PointInfo &Info : Points)
    if (Info.Name == Name)
      return &Info;
  return nullptr;
}

// Parses `Text` as a pipeline of the manager `Info` fills, without keeping
// the passes.
Error checkPipeline(PassBuilder &PB, const PointInfo &Info, StringRef Text) {
  switch (Info.Manager) {
  case PointManager::Module: {
    ModulePassManager PM;
    return PB.parsePassPipeline(PM, Text);
  }
  case PointManager::CGSCC: {
    CGSCCPassManager PM;
    return PB.parsePassPipeline(PM, Text);
  }
  case PointManager::Function: {
    FunctionPassManager PM;
    return PB.parsePassPipeline(PM, Text);
  }
  case PointManager::Loop: {
    LoopPassManager PM;
    return PB.parsePassPipeline(PM, Text);
  }
  }
  llvm_unreachable("unknown pass manager");
}

// Adds `Text` at `Which` on `PB`. PassHooks::load parsed the text once with
// the same plugins, so parsing it again cannot fail.
void registerPipeline(PassBuilder &PB, Point Which, const std::string &Text) {
  auto ModulePasses = [&PB, Text](ModulePassManager &PM, OptimizationLevel,
                                  ThinOrFullLTOPhase) {
    cantFail(PB.parsePassPipeline(PM, Text));
  };
  auto FunctionPasses = [&PB, Text](FunctionPassManager &PM,
                                    OptimizationLevel) {
    cantFail(PB.parsePassPipeline(PM, Text));
  };
  auto LoopPasses = [&PB, Text](LoopPassManager &PM, OptimizationLevel) {
    cantFail(PB.parsePassPipeline(PM, Text));
  };
  switch (Which) {
  case Point::PipelineStart:
    PB.registerPipelineStartEPCallback(
        [&PB, Text](ModulePassManager &PM, OptimizationLevel) {
          cantFail(PB.parsePassPipeline(PM, Text));
        });
    return;
  case Point::PipelineEarlySimplification:
    PB.registerPipelineEarlySimplificationEPCallback(ModulePasses);
    return;
  case Point::OptimizerEarly:
    PB.registerOptimizerEarlyEPCallback(ModulePasses);
    return;
  case Point::OptimizerLast:
    PB.registerOptimizerLastEPCallback(ModulePasses);
    return;
  case Point::CGSCCOptimizerLate:
    PB.registerCGSCCOptimizerLateEPCallback(
        [&PB, Text](CGSCCPassManager &PM, OptimizationLevel) {
          cantFail(PB.parsePassPipeline(PM, Text));
        });
    return;
  case Point::Peephole:
    PB.registerPeepholeEPCallback(FunctionPasses);
    return;
  case Point::ScalarOptimizerLate:
    PB.registerScalarOptimizerLateEPCallback(FunctionPasses);
    return;
  case Point::VectorizerStart:
    PB.registerVectorizerStartEPCallback(FunctionPasses);
    return;
  case Point::VectorizerEnd:
    PB.registerVectorizerEndEPCallback(FunctionPasses);
    return;
  case Point::LateLoopOptimizations:
    PB.registerLateLoopOptimizationsEPCallback(LoopPasses);
    return;
  case Point::LoopOptimizerEnd:
    PB.registerLoopOptimizerEndEPCallback(LoopPasses);
    return;
  }
}

// The hooks of the command in progress. A command runs on the thread that
// started it and sets this before it creates any PassBuilder; the threads it
// starts only read it.
const PassHooks *Active = nullptr;

} // namespace

const StringRef PassExtensionPoints =
    "pipeline-start,pipeline-early-simplification,optimizer-early,"
    "optimizer-last,cgscc-optimizer-late,peephole,scalar-optimizer-late,"
    "vectorizer-start,vectorizer-end,late-loop-optimizations,"
    "loop-optimizer-end";

bool supportsPassPlugins() {
#ifdef SCRIPTC_PASS_PLUGINS
  return true;
#else
  return false;
#endif
}

bool PassHookOptions::addPipeline(StringRef Value) {
  auto [Name, Text] = Value.split('=');
  if (Text.empty() || pointNamed(Name) == nullptr)
    return false;
  Pipelines.emplace_back(Name.str(), Text.str());
  return true;
}

std::optional<PassHookFailure> PassHooks::load(const PassHookOptions &Options) {
  Identity = hashParts({"scriptc-pass-hooks-v1"});
  if (!Options.Plugins.empty() && !supportsPassPlugins())
    return PassHookFailure{
        "pass_plugins_unsupported",
        "this helper was built without pass plugin support "
        "(SCRIPTC_PASS_PLUGINS); use --passes-ep with LLVM's own passes, or "
        "a helper built with it"};
  for (const std::string &Path : Options.Plugins) {
    // The file's bytes, not its path or name: a rebuilt plugin is another
    // plugin.
    ErrorOr<std::unique_ptr<MemoryBuffer>> Bytes =
        MemoryBuffer::getFile(Path, /*IsText=*/false,
                              /*RequiresNullTerminator=*/false);
    if (!Bytes)
      return PassHookFailure{"pass_plugin_load_failed",
                             Path + ": " + Bytes.getError().message()};
    Identity = hashParts({Identity, "plugin", (*Bytes)->getBuffer()});
    Expected<PassPlugin> Plugin = PassPlugin::Load(Path);
    if (!Plugin)
      return PassHookFailure{"pass_plugin_load_failed",
                             Path + ": " + toString(Plugin.takeError())};
    Plugins.push_back(std::make_unique<PassPlugin>(std::move(*Plugin)));
  }
  PassBuilder PB;
  for (const std::unique_ptr<PassPlugin> &Plugin : Plugins)
    Plugin->registerPassBuilderCallbacks(PB);
  for (const auto &[Name, Text] : Options.Pipelines) {
    const PointInfo *Info = pointNamed(Name);
    if (Info == nullptr)
      return PassHookFailure{"pass_pipeline_invalid",
                             "unknown extension point '" + Name +
                                 "' (known: " + PassExtensionPoints.str() + ")"};
    if (Error Invalid = checkPipeline(PB, *Info, Text))
      return PassHookFailure{"pass_pipeline_invalid",
                             Name + "=" + Text + ": " +
                                 toString(std::move(Invalid))};
    Identity = hashParts({Identity, "pipeline", Name, Text});
    Pipelines.emplace_back(Name, Text);
  }
  return std::nullopt;
}

void PassHooks::registerCallbacks(PassBuilder &PB) const {
  for (const std::unique_ptr<PassPlugin> &Plugin : Plugins)
    Plugin->registerPassBuilderCallbacks(PB);
  for (const auto &[Name, Text] : Pipelines)
    registerPipeline(PB, pointNamed(Name)->Which, Text);
}

std::vector<PassPlugin *> PassHooks::plugins() const {
  std::vector<PassPlugin *> Loaded;
  for (const std::unique_ptr<PassPlugin> &Plugin : Plugins)
    Loaded.push_back(Plugin.get());
  return Loaded;
}

const PassHooks *activePassHooks() { return Active; }

PassHookScope::PassHookScope(const PassHookOptions &Options) {
  if (Active != nullptr || Options.empty())
    return;
  Failure = Hooks.load(Options);
  if (Failure)
    return;
  Active = &Hooks;
  Installed = true;
}

PassHookScope::~PassHookScope() {
  if (Installed)
    Active = nullptr;
}

} // namespace scriptc
