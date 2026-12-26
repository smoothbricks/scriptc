// `runtime-unit`: turn one optimized runtime translation unit into the
// native object a runtime pack ships for it and, with --bitcode, the pruned
// bitcode a build could import from (see runtime-import.cpp). Runtime packs
// ship no bitcode since program builds stopped importing it.
//
// Both come from one module. Every translation-unit-local symbol that an
// imported body could need (functions, mutable state, address-significant
// constants) is first promoted to a hidden external symbol with a stable,
// unit-qualified name, exactly like ThinLTO's local promotion. An imported
// copy of a small runtime function can then name the unit's private state
// and helpers, and the reference resolves to the single definition in the
// object. Promotion changes symbol binding only; the code is otherwise what
// the runtime compiler optimized.
#include "runtime-unit.h"

#include "diagnostics.h"
#include "emit.h"
#include "runtime-import.h"
#include "target.h"

#include "llvm/ADT/DenseMap.h"
#include "llvm/ADT/DenseSet.h"
#include "llvm/ADT/SmallPtrSet.h"
#include "llvm/ADT/SmallString.h"
#include "llvm/ADT/SmallVector.h"
#include "llvm/ADT/StringMap.h"
#include "llvm/ADT/StringRef.h"
#include "llvm/ADT/StringSet.h"
#include "llvm/Bitcode/BitcodeReader.h"
#include "llvm/Bitcode/BitcodeWriter.h"
#include "llvm/Object/IRSymtab.h"
#include "llvm/IR/Constants.h"
#include "llvm/IR/GlobalIFunc.h"
#include "llvm/IR/GlobalVariable.h"
#include "llvm/IR/LLVMContext.h"
#include "llvm/IR/LegacyPassManager.h"
#include "llvm/IR/Module.h"
#include "llvm/IR/Verifier.h"
#include "llvm/IRReader/IRReader.h"
#include "llvm/ProfileData/InstrProf.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/FormatVariadic.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/SourceMgr.h"
#include "llvm/Support/raw_ostream.h"
#include "llvm/Target/TargetMachine.h"
#include "llvm/TargetParser/Triple.h"
#include "llvm/Transforms/Utils/Cloning.h"
#include "llvm/Transforms/Utils/SizeOpts.h"
#include "llvm/IR/PassManager.h"
#include "llvm/Linker/Linker.h"
#include "llvm/Passes/PassBuilder.h"
#include "llvm/Support/MemoryBuffer.h"
#include "llvm/Transforms/IPO/GlobalDCE.h"
#include "llvm/Transforms/IPO/Internalize.h"
#include "llvm/Transforms/Utils/ModuleUtils.h"

#include <memory>
#include <optional>
#include <string>
#include <vector>

using namespace llvm;

namespace scriptc {

namespace {

struct UnitOptions {
  std::string Input;
  std::string Object;
  std::string Bitcode;
  std::string Target;
  std::string Tag;
  bool FunctionSections = false;
  bool DataSections = false;
  // When set, the input is unoptimized and the helper optimizes it at this
  // level, with the profile-guided optimization below; otherwise the input
  // is already optimized and is only promoted and emitted.
  std::string OptLevel;
  // Instruments the unit for IR profiling; raw profiles go to this pattern,
  // or, when it is empty, to the file the program that links the unit names.
  bool ProfileGenerate = false;
  std::string ProfileGeneratePattern;
  // Indexed profile (.profdata) that guides the unit's optimization.
  std::string ProfileUse;
};

std::optional<UnitOptions> parse(int Argc, char **Argv) {
  UnitOptions Options;
  for (int I = 2; I < Argc; ++I) {
    StringRef Arg(Argv[I]);
    if (Arg == "--function-sections") {
      Options.FunctionSections = true;
      continue;
    }
    if (Arg == "--data-sections") {
      Options.DataSections = true;
      continue;
    }
    if (!Arg.starts_with("--") || I + 1 >= Argc)
      return std::nullopt;
    StringRef Value(Argv[++I]);
    if (Arg == "--input")
      Options.Input = Value.str();
    else if (Arg == "--object")
      Options.Object = Value.str();
    else if (Arg == "--bitcode")
      Options.Bitcode = Value.str();
    else if (Arg == "--target")
      Options.Target = Value.str();
    else if (Arg == "--tag")
      Options.Tag = Value.str();
    else if (Arg == "--opt-level")
      Options.OptLevel = Value.str();
    else if (Arg == "--profile-generate") {
      Options.ProfileGenerate = true;
      Options.ProfileGeneratePattern = Value.str();
    } else if (Arg == "--profile-use")
      Options.ProfileUse = Value.str();
    else
      return std::nullopt;
  }
  if (Options.Input.empty() || Options.Object.empty() ||
      Options.Target.empty() || Options.Tag.empty())
    return std::nullopt;
  // A profile only guides an optimization the helper runs, and a unit is
  // either instrumented or annotated.
  if ((Options.ProfileGenerate || !Options.ProfileUse.empty()) &&
      Options.OptLevel.empty())
    return std::nullopt;
  if (Options.ProfileGenerate && !Options.ProfileUse.empty())
    return std::nullopt;
  return Options;
}

// Constants whose address is insignificant are copied by the importer
// instead (string literals stay mergeable in their literal sections).
bool keepLocal(const GlobalValue &GV) {
  if (const auto *Var = dyn_cast<GlobalVariable>(&GV))
    return Var->isConstant() && !Var->isThreadLocal() &&
           Var->hasAtLeastLocalUnnamedAddr();
  return false;
}

// The profile's counters and per-function records (instrumented units only)
// stay private to the unit: the profile runtime finds them by section.
bool profileData(const GlobalValue &GV) {
  if (const auto *Object = dyn_cast<GlobalObject>(&GV))
    if (Object->getSection().starts_with("__llvm_prf"))
      return true;
  return GV.getName().starts_with("__llvm_prf") ||
         GV.getName().starts_with("__profc_") ||
         GV.getName().starts_with("__profd_") ||
         GV.getName().starts_with("__profvp_");
}

void promoteLocals(Module &M, StringRef Tag) {
  unsigned Anonymous = 0;
  auto Promote = [&](GlobalValue &GV) {
    if (!GV.hasLocalLinkage() || keepLocal(GV) || profileData(GV))
      return;
    std::string Base =
        GV.hasName() ? GV.getName().str() : ("anon." + Twine(Anonymous++)).str();
    GV.setName(Base + ".scrunit." + Tag.str());
    GV.setLinkage(GlobalValue::ExternalLinkage);
    GV.setVisibility(GlobalValue::HiddenVisibility);
    GV.setDSOLocal(true);
  };
  for (Function &F : M)
    if (!F.isDeclaration())
      Promote(F);
  for (GlobalVariable &V : M.globals())
    if (!V.isDeclaration() && !V.hasAppendingLinkage())
      Promote(V);
  for (GlobalAlias &A : M.aliases())
    Promote(A);
}

int fail(StringRef Code, const Twine &Message) {
  return reportError(Code, Message, "json");
}

std::optional<std::string> writeFileAtomically(
    StringRef Path, function_ref<void(raw_fd_ostream &)> Write) {
  SmallString<256> Temporary(Path);
  Temporary.append(".tmp-%%%%%%");
  int Fd = -1;
  if (std::error_code EC = sys::fs::createUniqueFile(Temporary, Fd, Temporary))
    return EC.message();
  {
    raw_fd_ostream Out(Fd, true);
    Write(Out);
    Out.flush();
    if (Out.has_error()) {
      std::string Message = Out.error().message();
      Out.clear_error();
      sys::fs::remove(Temporary);
      return Message;
    }
  }
  if (std::error_code EC = sys::fs::rename(Temporary, Path)) {
    sys::fs::remove(Temporary);
    return EC.message();
  }
  return std::nullopt;
}

} // namespace

int runtimeUnit(int Argc, char **Argv) {
  std::optional<UnitOptions> Options = parse(Argc, Argv);
  if (!Options)
    return fail("usage",
                "runtime-unit requires --input <bc> --object <o> "
                "--target <triple> --tag <unit> and accepts --bitcode <bc>, "
                "--function-sections --data-sections, and --opt-level <level> "
                "with either --profile-generate <pattern> or --profile-use "
                "<profdata>");
  LLVMContext Context;
  SMDiagnostic Diagnostic;
  std::unique_ptr<Module> M = parseIRFile(Options->Input, Diagnostic, Context);
  if (!M) {
    std::string Detail;
    raw_string_ostream Stream(Detail);
    Diagnostic.print("scriptc-llvm-codegen", Stream);
    return fail("invalid_ir", Stream.str());
  }
  // Runtime compilers may spell OS and libc versions into the triple (zig:
  // x86_64-unknown-linux5.10.0-gnu2.34.0) or use another environment ABI
  // for the same platform (zig builds the Windows pack as windows-gnu). The
  // object must follow the unit's own ABI, so code generation uses the
  // unit's triple once architecture and OS match the pack target.
  const Triple &UnitTriple = M->getTargetTriple();
  Triple Expected(Options->Target);
  if (UnitTriple.getArch() != Expected.getArch() ||
      UnitTriple.getOS() != Expected.getOS())
    return fail("target_mismatch", Twine("runtime unit targets '") +
                                       M->getTargetTriple().str() + "', not '" +
                                       Options->Target + "'");
  std::string Error;
  if (!supportsTarget(Options->Target))
    return fail("unsupported_target", Twine("unsupported target '") +
                                          Options->Target + "'");
  StringRef CodeGenLevel =
      Options->OptLevel.empty() ? StringRef("2") : StringRef(Options->OptLevel);
  std::unique_ptr<TargetMachine> Machine = createTargetMachine(
      UnitTriple.str(), CodeGenLevel, Error, /*RequireAllowed=*/false);
  if (!Machine)
    return fail("target_machine_failed", Error);
  if (M->getDataLayout() != Machine->createDataLayout())
    return fail("data_layout_mismatch",
                "runtime unit data layout differs from the helper target");
  // Objects are position independent like every program object, and use
  // the section layout the pack matrix requests for dead stripping.
  Triple TargetTriple = UnitTriple;
  // Clang always places WebAssembly functions and data in their own
  // sections; the wasm object writer requires it.
  Machine->Options.FunctionSections =
      Options->FunctionSections || TargetTriple.isOSBinFormatWasm();
  Machine->Options.DataSections =
      Options->DataSections || TargetTriple.isOSBinFormatWasm();
  Machine->Options.UseInitArray = TargetTriple.isOSBinFormatELF();

  // Apple clang protects every frame against stack clashes by calling
  // __chkstk_darwin, a probing method upstream LLVM does not lower. Keep the
  // protection with LLVM's equivalent inline probes.
  for (Function &F : *M)
    if (F.getFnAttribute("probe-stack").getValueAsString() == "__chkstk_darwin")
      F.addFnAttr("probe-stack", "inline-asm");

  // Profiles name a unit's internal functions after its source file. The
  // unit's own name keeps those names the same in every checkout, so a
  // committed profile matches wherever the pack is built.
  if (!Options->OptLevel.empty()) {
    M->setSourceFileName(Options->Tag + ".c");
    // The runtime profile comes from a fixed set of training programs, and a
    // runtime function they rarely call can be hot in another program (a
    // long UTF-8 decode, a busy worker channel). Code the profile finds cold
    // is therefore optimized for speed as without a profile, not for size:
    // the profile still guides inlining, block layout and branch weights.
    EnablePGSO.setValue(false);
    // The profile names of the functions an instrumented unit defines, so
    // a merged profile can keep the runtime's records and drop the
    // training programs'.
    json::Array Functions;
    if (Options->ProfileGenerate)
      for (const Function &F : *M)
        if (!F.isDeclaration() && !F.hasAvailableExternallyLinkage())
          Functions.push_back(getIRPGOFuncName(F));
    ModuleProfileMatch Match;
    if (std::optional<std::string> Failure = optimizeModule(
            *M, *Machine, Options->OptLevel, Options->ProfileGenerate,
            Options->ProfileGeneratePattern, Options->ProfileUse, Match))
      return fail("optimization_failed", *Failure);
    if (!Options->ProfileUse.empty()) {
      // Each matched function's counters in the profile, by profile name.
      auto Counts =
          [](const std::vector<std::pair<std::string, uint64_t>> &List) {
            json::Object Object;
            for (const auto &[Name, Sum] : List)
              Object[Name] = Sum;
            return Object;
          };
      json::Object Profile{
          {"annotated", Match.Annotated},
          {"mismatched", Match.Mismatched},
          {"missing", Match.Missing},
          {"annotated_counts", Counts(Match.AnnotatedCounts)},
          {"mismatched_counts", Counts(Match.MismatchedCounts)}};
      json::Object Response{{"ok", true}, {"profile", std::move(Profile)}};
      outs() << formatv("{0}\n", json::Value(std::move(Response)));
    } else if (Options->ProfileGenerate) {
      json::Object Response{{"ok", true}, {"functions", std::move(Functions)}};
      outs() << formatv("{0}\n", json::Value(std::move(Response)));
    }
  }

  promoteLocals(*M, Options->Tag);
  std::string VerifyError;
  raw_string_ostream VerifyStream(VerifyError);
  if (verifyModule(*M, &VerifyStream))
    return fail("verification_failed", VerifyStream.str());

  // The bitcode exists only to be imported from, so it carries only what
  // an import can take; program builds then read a fraction of the unit.
  if (!Options->Bitcode.empty()) {
    std::unique_ptr<Module> Import = CloneModule(*M);
    pruneRuntimeImport(*Import);
    if (verifyModule(*Import, &VerifyStream))
      return fail("verification_failed", VerifyStream.str());
    if (std::optional<std::string> Failure = writeFileAtomically(
            Options->Bitcode,
            [&](raw_fd_ostream &Out) { WriteBitcodeToFile(*Import, Out); }))
      return fail("output_write_failed", *Failure);
  }

  bool Unsupported = false;
  std::optional<std::string> Failure =
      writeFileAtomically(Options->Object, [&](raw_fd_ostream &Out) {
        legacy::PassManager CodeGeneration;
        if (Machine->addPassesToEmitFile(CodeGeneration, Out, nullptr,
                                         CodeGenFileType::ObjectFile)) {
          Unsupported = true;
          return;
        }
        CodeGeneration.run(*M);
      });
  if (Unsupported) {
    sys::fs::remove(Options->Object);
    return fail("emission_not_supported",
                "target does not support object emission");
  }
  if (Failure)
    return fail("output_write_failed", *Failure);
  return 0;
}

int pruneImport(int Argc, char **Argv) {
  std::string Input, Output;
  bool Valid = Argc % 2 == 0;
  for (int I = 2; Valid && I + 1 < Argc; I += 2) {
    StringRef Arg(Argv[I]);
    if (Arg == "--input")
      Input = Argv[I + 1];
    else if (Arg == "--output")
      Output = Argv[I + 1];
    else
      Valid = false;
  }
  if (!Valid || Input.empty() || Output.empty())
    return fail("usage", "prune-import requires --input <bc> --output <bc>");
  LLVMContext Context;
  SMDiagnostic Diagnostic;
  std::unique_ptr<Module> M = parseIRFile(Input, Diagnostic, Context);
  if (!M) {
    std::string Detail;
    raw_string_ostream Stream(Detail);
    Diagnostic.print("scriptc-llvm-codegen", Stream);
    return fail("invalid_ir", Stream.str());
  }
  pruneRuntimeImport(*M);
  std::string VerifyError;
  raw_string_ostream VerifyStream(VerifyError);
  if (verifyModule(*M, &VerifyStream))
    return fail("verification_failed", VerifyStream.str());
  if (std::optional<std::string> Failure = writeFileAtomically(
          Output, [&](raw_fd_ostream &Out) { WriteBitcodeToFile(*M, Out); }))
    return fail("output_write_failed", *Failure);
  return 0;
}


namespace {

// One runtime unit's bitcode as the support link reads it: its lazy module
// with the unit's constructors taken out of llvm.global_ctors, the
// constructors (renamed to stable external names), and the names of the
// external definitions and declarations. Function bodies stay unmaterialized
// until reachability actually joins the unit into the link.
struct SupportUnit {
  std::unique_ptr<MemoryBuffer> Buffer;
  std::unique_ptr<Module> Code;
  std::vector<std::pair<unsigned, std::string>> Constructors;
  std::vector<std::string> Definitions;
  // The names the unit references without defining: what the program or
  // another unit supplies to it.
  std::vector<std::string> Declarations;
  bool Loaded = false;
  bool Materialized = false;
};

std::optional<std::string> loadSupportUnit(const std::string &Path, unsigned Index,
                                           Module &Program, SupportUnit &Unit) {
  if (Unit.Loaded)
    return std::nullopt;
  if (!Unit.Buffer) {
    ErrorOr<std::unique_ptr<MemoryBuffer>> Buffer = MemoryBuffer::getFile(Path);
    if (!Buffer)
      return (Twine("could not read runtime bitcode ") + Path + ": " +
              Buffer.getError().message())
          .str();
    Unit.Buffer = std::move(*Buffer);
  }
  Expected<std::unique_ptr<Module>> Code =
      getLazyBitcodeModule(Unit.Buffer->getMemBufferRef(), Program.getContext(),
                           /*ShouldLazyLoadMetadata=*/true);
  if (!Code)
    return (Twine("invalid runtime bitcode ") + Path + ": " + toString(Code.takeError())).str();
  Module &M = **Code;
  // The emitter leaves the data layout to the object compiler; the runtime
  // compiler states it, for the same target.
  if (Program.getDataLayoutStr().empty())
    Program.setDataLayout(M.getDataLayout());
  if (M.getDataLayout() != Program.getDataLayout())
    return (Twine("runtime bitcode ") + Path + " has a different data layout than the program")
        .str();
  M.setTargetTriple(Program.getTargetTriple());
  // A unit's constructors run when the unit is part of the link, as an
  // archive member's do when the member is pulled in: they join the program
  // only with the unit, never by themselves.
  if (GlobalVariable *Ctors = M.getGlobalVariable("llvm.global_ctors")) {
    if (Error Err = Ctors->materialize())
      return (Twine("invalid runtime bitcode ") + Path + ": " + toString(std::move(Err))).str();
    if (auto *Entries = dyn_cast<ConstantArray>(Ctors->getInitializer()))
      for (Use &Entry : Entries->operands()) {
        auto *Fields = cast<ConstantStruct>(Entry.get());
        auto *F = dyn_cast<Function>(Fields->getOperand(1)->stripPointerCasts());
        if (!F)
          return (Twine("runtime bitcode ") + Path + " has a constructor that is no function")
              .str();
        if (F->hasLocalLinkage()) {
          F->setName(F->getName() + ".scrsupport." + Twine(Index));
          F->setLinkage(GlobalValue::ExternalLinkage);
          F->setVisibility(GlobalValue::HiddenVisibility);
        }
        Unit.Constructors.emplace_back(
            unsigned(cast<ConstantInt>(Fields->getOperand(0))->getZExtValue()),
            F->getName().str());
      }
    Ctors->eraseFromParent();
  }
  Unit.Definitions.clear();
  Unit.Declarations.clear();
  for (const GlobalValue &GV : M.global_values())
    if (GV.isDeclaration())
      Unit.Declarations.push_back(GV.getName().str());
    else if (!GV.hasLocalLinkage())
      Unit.Definitions.push_back(GV.getName().str());
  Unit.Code = std::move(*Code);
  Unit.Loaded = true;
  return std::nullopt;
}

std::optional<std::string> indexSupportUnit(const std::string &Path, unsigned Index,
                                            Module &Program, SupportUnit &Unit,
                                            StringSet<> &Supplied,
                                            StringMap<SmallVector<unsigned, 1>> &Owners) {
  ErrorOr<std::unique_ptr<MemoryBuffer>> Buffer = MemoryBuffer::getFile(Path);
  if (!Buffer)
    return (Twine("could not read runtime bitcode ") + Path + ": " +
            Buffer.getError().message())
        .str();
  Unit.Buffer = std::move(*Buffer);
  Expected<BitcodeFileContents> BFC = getBitcodeFileContents(Unit.Buffer->getMemBufferRef());
  if (!BFC)
    return (Twine("invalid runtime bitcode ") + Path + ": " + toString(BFC.takeError())).str();
  if (!BFC->Symtab.empty()) {
    Expected<irsymtab::FileContents> Symtab = irsymtab::readBitcode(*BFC);
    if (Symtab) {
      for (const irsymtab::Symbol &Sym : Symtab->TheReader.symbols()) {
        if (Sym.isFormatSpecific())
          continue;
        StringRef Name = Sym.getIRName();
        if (Name.empty())
          continue;
        if (Sym.isUndefined())
          Supplied.insert(Name);
        else if (Sym.isGlobal())
          Owners[Name].push_back(Index);
      }
      return std::nullopt;
    }
    consumeError(Symtab.takeError());
  }
  if (std::optional<std::string> Failure = loadSupportUnit(Path, Index, Program, Unit))
    return Failure;
  for (const std::string &Name : Unit.Declarations)
    Supplied.insert(Name);
  for (const std::string &Name : Unit.Definitions)
    Owners[Name].push_back(Index);
  return std::nullopt;
}

std::optional<std::string> materializeSupportUnit(SupportUnit &Unit, const std::string &Path) {
  if (Unit.Materialized)
    return std::nullopt;
  if (Error Err = Unit.Code->materializeAll())
    return (Twine("invalid runtime bitcode ") + Path + ": " + toString(std::move(Err))).str();
  // Apple clang protects every frame against stack clashes by calling
  // __chkstk_darwin, which upstream LLVM does not lower (runtimeUnit keeps the
  // protection the same way).
  for (Function &F : *Unit.Code)
    if (F.getFnAttribute("probe-stack").getValueAsString() == "__chkstk_darwin")
      F.addFnAttr("probe-stack", "inline-asm");
  Unit.Materialized = true;
  return std::nullopt;
}

// The ambient receiver stack (scr_json.c) has one reader, scr_dyn_this_get.
// A link that holds no reader cannot observe a push, so the program's
// receiver brackets are dropped and their bodies never join it.
const char *const ReceiverBrackets[] = {"scr_dyn_this_push", "scr_dyn_this_push_dyn",
                                        "scr_dyn_this_push_dyn_once",
                                        "scr_dyn_this_push_typed", "scr_dyn_this_pop"};

void dropReceiverBrackets(Module &Program) {
  for (const char *Name : ReceiverBrackets) {
    Function *F = Program.getFunction(Name);
    if (!F || !F->isDeclaration())
      continue;
    std::vector<CallBase *> Calls;
    for (User *U : F->users())
      // Only a void call of the bracket itself: a use as an argument or a stored
      // address is the program's, and keeps the bracket.
      if (auto *Call = dyn_cast<CallInst>(U);
          Call && Call->getCalledOperand() == F && Call->getType()->isVoidTy())
        Calls.push_back(Call);
    for (CallBase *Call : Calls)
      Call->eraseFromParent();
    if (F->use_empty())
      F->eraseFromParent();
  }
}

// Links into Program every runtime definition it reaches, with the
// constructors of each unit that contributes one, to a fixed point: a
// constructor can reach a unit that was not part of the link yet.
//
// Reachability is resolved lazily across (Program, Units) in place (without
// cloning Program or merging unreached runtime units): receiver-bracket calls
// are tentatively skipped during the first pass; if scr_dyn_this_get is not
// reached they are dropped in place, otherwise they are resumed into the same
// reachability pass. Only the units that actually join are materialized and
// merged into one Runtime module before a single LinkOnlyNeeded link pass,
// preserving single instances of unit-local globals across transitive
// constructors.
std::optional<std::string> linkReached(Module &Program, const std::vector<std::string> &Paths,
                                       const std::vector<std::string> &Interface,
                                       StringSet<> &Supplied) {
  if (Paths.empty())
    return std::nullopt;
  std::vector<SupportUnit> Units(Paths.size());
  DenseMap<const Module *, unsigned> ModuleToUnit;
  StringMap<SmallVector<unsigned, 1>> Owners;
  StringMap<const GlobalValue *> DefByName;
  std::optional<std::string> MaterializeFailure;

  auto RegisterLoadedUnit = [&](unsigned I) {
    ModuleToUnit[Units[I].Code.get()] = I;
    for (const std::string &Name : Units[I].Definitions) {
      const GlobalValue *GV = Units[I].Code->getNamedValue(Name);
      if (GV && !GV->isDeclaration() && !GV->hasLocalLinkage()) {
        auto [It, Inserted] = DefByName.try_emplace(Name, GV);
        if (!Inserted && It->second->isWeakForLinker() && !GV->isWeakForLinker())
          It->second = GV;
      }
    }
  };
  auto EnsureUnitLoaded = [&](unsigned I) -> bool {
    if (Units[I].Loaded)
      return true;
    if (std::optional<std::string> Failure = loadSupportUnit(Paths[I], I, Program, Units[I])) {
      MaterializeFailure = std::move(Failure);
      return false;
    }
    RegisterLoadedUnit(I);
    return true;
  };

  for (unsigned I = 0; I < Paths.size(); ++I) {
    if (std::optional<std::string> Failure =
            indexSupportUnit(Paths[I], I, Program, Units[I], Supplied, Owners))
      return Failure;
    if (Units[I].Loaded)
      RegisterLoadedUnit(I);
  }
  if (Program.getDataLayoutStr().empty()) {
    if (!EnsureUnitLoaded(0))
      return MaterializeFailure;
  }

  SmallPtrSet<const Function *, 8> BracketFns;
  for (const char *Name : ReceiverBrackets)
    if (const Function *F = Program.getFunction(Name); F && F->isDeclaration())
      BracketFns.insert(F);

  std::vector<bool> Joined(Units.size(), false);
  DenseSet<const GlobalValue *> Seen;
  DenseSet<const Constant *> SeenConstants;
  std::vector<const GlobalValue *> Work;
  std::vector<const Constant *> Pending;
  std::vector<const CallInst *> SkippedBracketCalls;

  auto ResolveDef = [&](StringRef Name, const GlobalValue *&Out) -> bool {
    Out = nullptr;
    if (auto OwnerIt = Owners.find(Name); OwnerIt != Owners.end()) {
      for (unsigned U : OwnerIt->second) {
        if (!EnsureUnitLoaded(U))
          return false;
      }
    }
    if (auto It = DefByName.find(Name); It != DefByName.end())
      Out = It->second;
    return true;
  };

  auto Visit = [&](const GlobalValue *GV) {
    if (GV != nullptr && Seen.insert(GV).second)
      Work.push_back(GV);
  };
  auto Scan = [&](const Constant *Root) {
    if (Root == nullptr)
      return;
    Pending.push_back(Root);
    while (!Pending.empty()) {
      const Constant *C = Pending.back();
      Pending.pop_back();
      if (!SeenConstants.insert(C).second)
        continue;
      if (const auto *GV = dyn_cast<GlobalValue>(C)) {
        Visit(GV);
        continue;
      }
      for (const Use &Op : C->operands())
        if (const auto *Operand = dyn_cast<Constant>(Op.get()))
          Pending.push_back(Operand);
    }
  };
  auto JoinUnit = [&](unsigned I) -> bool {
    if (Joined[I])
      return true;
    if (!EnsureUnitLoaded(I))
      return false;
    Joined[I] = true;
    if (std::optional<std::string> Failure = materializeSupportUnit(Units[I], Paths[I])) {
      MaterializeFailure = std::move(Failure);
      return false;
    }
    for (const auto &[Priority, CtorName] : Units[I].Constructors) {
      (void)Priority;
      Visit(Units[I].Code->getNamedValue(CtorName));
    }
    for (const char *Root : {"llvm.used", "llvm.compiler.used"})
      Visit(Units[I].Code->getNamedGlobal(Root));
    return true;
  };
  auto Drain = [&](bool SkipBrackets) -> bool {
    while (!Work.empty()) {
      const GlobalValue *GV = Work.back();
      Work.pop_back();
      const bool FromProgram = (GV->getParent() == &Program);
      if (GV->isDeclaration()) {
        if (!GV->hasLocalLinkage() && GV->hasName()) {
          if (FromProgram) {
            const GlobalValue *Def = nullptr;
            if (!ResolveDef(GV->getName(), Def))
              return false;
            if (Def != nullptr)
              Visit(Def);
          } else {
            if (const GlobalValue *ProgDef = Program.getNamedValue(GV->getName());
                ProgDef && !ProgDef->isDeclaration() && !ProgDef->hasLocalLinkage()) {
              Visit(ProgDef);
            } else {
              const GlobalValue *Def = nullptr;
              if (!ResolveDef(GV->getName(), Def))
                return false;
              if (Def != nullptr)
                Visit(Def);
            }
          }
        }
        continue;
      }
      if (!FromProgram) {
        if (!GV->hasLocalLinkage() && GV->hasName()) {
          if (const GlobalValue *Override = Program.getNamedValue(GV->getName());
              Override && !Override->isDeclaration() && !Override->hasLocalLinkage()) {
            Visit(Override);
            continue;
          }
        }
        auto UnitIt = ModuleToUnit.find(GV->getParent());
        if (UnitIt != ModuleToUnit.end()) {
          if (!JoinUnit(UnitIt->second))
            return false;
        }
        if (!GV->hasLocalLinkage() && GV->hasName()) {
          if (auto It = Owners.find(GV->getName()); It != Owners.end()) {
            for (unsigned I : It->second)
              if (!JoinUnit(I))
                return false;
          }
        }
      }
      if (const auto *F = dyn_cast<Function>(GV)) {
        if (F->hasPersonalityFn())
          Scan(F->getPersonalityFn());
        if (F->hasPrefixData())
          Scan(F->getPrefixData());
        if (F->hasPrologueData())
          Scan(F->getPrologueData());
        for (const BasicBlock &Block : *F)
          for (const Instruction &I : Block) {
            if (SkipBrackets && FromProgram && !BracketFns.empty()) {
              if (const auto *Call = dyn_cast<CallInst>(&I);
                  Call && Call->getType()->isVoidTy()) {
                if (const auto *Callee = dyn_cast<Function>(Call->getCalledOperand());
                    Callee && BracketFns.contains(Callee)) {
                  SkippedBracketCalls.push_back(Call);
                  continue;
                }
              }
            }
            for (const Use &Op : I.operands())
              if (const auto *Operand = dyn_cast<Constant>(Op.get()))
                Scan(Operand);
          }
      } else if (const auto *Var = dyn_cast<GlobalVariable>(GV)) {
        if (Var->hasInitializer())
          Scan(Var->getInitializer());
      } else if (const auto *Alias = dyn_cast<GlobalAlias>(GV)) {
        Scan(Alias->getAliasee());
      } else if (const auto *IFunc = dyn_cast<GlobalIFunc>(GV)) {
        Scan(IFunc->getResolver());
      }
    }
    return true;
  };

  for (const std::string &Name : Interface)
    Visit(Program.getNamedValue(Name));
  for (const char *Root : {"llvm.global_ctors", "llvm.used", "llvm.compiler.used"})
    Visit(Program.getNamedGlobal(Root));

  if (!Drain(/*SkipBrackets=*/true))
    return MaterializeFailure;

  const GlobalValue *ReaderProg = Program.getNamedValue("scr_dyn_this_get");
  auto ReaderDefIt = DefByName.find("scr_dyn_this_get");
  bool ReaderReached =
      (ReaderProg && Seen.contains(ReaderProg)) ||
      (ReaderDefIt != DefByName.end() && Seen.contains(ReaderDefIt->second));

  if (!ReaderReached) {
    dropReceiverBrackets(Program);
  } else if (!SkippedBracketCalls.empty()) {
    for (const CallInst *Call : SkippedBracketCalls)
      for (const Use &Op : Call->operands())
        if (const auto *Operand = dyn_cast<Constant>(Op.get()))
          Scan(Operand);
    if (!Drain(/*SkipBrackets=*/false))
      return MaterializeFailure;
  }

  std::unique_ptr<Module> Runtime;
  for (unsigned I = 0; I < Units.size(); ++I) {
    if (!Joined[I])
      continue;
    for (const auto &[Priority, Name] : Units[I].Constructors) {
      FunctionCallee Ctor = Program.getOrInsertFunction(
          Name, FunctionType::get(Type::getVoidTy(Program.getContext()), false));
      appendToGlobalCtors(Program, cast<Function>(Ctor.getCallee()), Priority);
    }
    if (!Runtime) {
      Runtime = std::move(Units[I].Code);
    } else {
      if (Linker::linkModules(*Runtime, std::move(Units[I].Code)))
        return (Twine("could not merge runtime bitcode ") + Paths[I]).str();
    }
  }
  if (Runtime && Linker::linkModules(Program, std::move(Runtime), Linker::Flags::LinkOnlyNeeded))
    return std::string("could not link the runtime bodies into the program");
  return std::nullopt;
}

} // namespace

std::optional<std::string> linkSupportInMemory(
    StringRef InputIR, StringRef Target,
    const std::vector<std::string> &Bitcode, bool EmitBitcode,
    SmallVectorImpl<char> &Out) {
  if (Target.empty() || Bitcode.empty())
    return std::string("link-support requires target and at least one bitcode unit");
  LLVMContext Context;
  SMDiagnostic Diagnostic;
  const bool IsBC =
      InputIR.size() >= 4 &&
      ((static_cast<unsigned char>(InputIR[0]) == 0x42 &&
        static_cast<unsigned char>(InputIR[1]) == 0x43 &&
        static_cast<unsigned char>(InputIR[2]) == 0xc0 &&
        static_cast<unsigned char>(InputIR[3]) == 0xde) ||
       (static_cast<unsigned char>(InputIR[0]) == 0xde &&
        static_cast<unsigned char>(InputIR[1]) == 0xc0 &&
        static_cast<unsigned char>(InputIR[2]) == 0x17 &&
        static_cast<unsigned char>(InputIR[3]) == 0x0b));
  std::unique_ptr<MemoryBuffer> OwnedText;
  MemoryBufferRef InputRef =
      IsBC ? MemoryBufferRef(InputIR, "program.bc")
           : (OwnedText = MemoryBuffer::getMemBufferCopy(InputIR, "program.ll"),
              OwnedText->getMemBufferRef());
  std::unique_ptr<Module> Program =
      parseIR(InputRef, Diagnostic, Context);
  if (!Program) {
    std::string Detail;
    raw_string_ostream Stream(Detail);
    Diagnostic.print("scriptc-llvm-codegen", Stream);
    return Detail;
  }
  if (Program->getTargetTriple().empty())
    Program->setTargetTriple(Triple(Target));
  std::vector<std::string> Interface;
  for (const GlobalValue &GV : Program->global_values())
    if (!GV.isDeclaration() && !GV.hasLocalLinkage())
      Interface.push_back(GV.getName().str());
  StringSet<> Supplied;
  if (std::optional<std::string> Failure = linkReached(*Program, Bitcode, Interface, Supplied))
    return Failure;
  StringSet<> Kept;
  for (const std::string &Name : Interface)
    if (!Supplied.contains(Name))
      Kept.insert(Name);
  internalizeModule(*Program, [&](const GlobalValue &GV) { return Kept.contains(GV.getName()); });
  LoopAnalysisManager LAM;
  FunctionAnalysisManager FAM;
  CGSCCAnalysisManager CGAM;
  ModuleAnalysisManager MAM;
  PassBuilder PB;
  PB.registerModuleAnalyses(MAM);
  PB.registerCGSCCAnalyses(CGAM);
  PB.registerFunctionAnalyses(FAM);
  PB.registerLoopAnalyses(LAM);
  PB.crossRegisterProxies(LAM, FAM, CGAM, MAM);
  ModulePassManager Passes;
  Passes.addPass(GlobalDCEPass());
  Passes.run(*Program, MAM);
  std::string VerifyError;
  raw_string_ostream VerifyStream(VerifyError);
  if (verifyModule(*Program, &VerifyStream))
    return VerifyStream.str();
  Out.clear();
  raw_svector_ostream OutStream(Out);
  if (EmitBitcode)
    WriteBitcodeToFile(*Program, OutStream);
  else
    Program->print(OutStream, nullptr);
  return std::nullopt;
}

int linkSupport(int Argc, char **Argv) {
  std::string Input, Output, Target;
  std::string FileType = "ir";
  std::vector<std::string> Bitcode;
  bool Valid = Argc % 2 == 0;
  for (int I = 2; Valid && I + 1 < Argc; I += 2) {
    StringRef Arg(Argv[I]);
    if (Arg == "--input")
      Input = Argv[I + 1];
    else if (Arg == "--output")
      Output = Argv[I + 1];
    else if (Arg == "--bitcode")
      Bitcode.push_back(Argv[I + 1]);
    else if (Arg == "--target")
      Target = Argv[I + 1];
    else if (Arg == "--filetype")
      FileType = Argv[I + 1];
    else
      Valid = false;
  }
  if (!Valid || Input.empty() || Output.empty() || Target.empty() || Bitcode.empty() ||
      (FileType != "ir" && FileType != "bc"))
    return fail("usage",
                "link-support requires --input <ll> --output <ll|bc> --target <triple> and one "
                "--bitcode <bc> per runtime unit (optional --filetype <ir|bc>)");
  ErrorOr<std::unique_ptr<MemoryBuffer>> InputBuf =
      MemoryBuffer::getFile(Input, /*IsText=*/false, /*RequiresNullTerminator=*/false);
  if (!InputBuf)
    return fail("invalid_ir", InputBuf.getError().message());
  SmallVector<char, 0> LinkedOut;
  if (std::optional<std::string> Failure = linkSupportInMemory(
          (*InputBuf)->getBuffer(), Target, Bitcode, FileType == "bc", LinkedOut))
    return fail("link_failed", *Failure);
  if (std::optional<std::string> Failure = writeFileAtomically(
          Output, [&](raw_fd_ostream &Out) { Out.write(LinkedOut.data(), LinkedOut.size()); }))
    return fail("output_write_failed", *Failure);
  return 0;
}
} // namespace scriptc
