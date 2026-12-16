#include "object-merge.h"

#include "llvm/ADT/SmallString.h"
#include "llvm/ADT/SmallVector.h"
#include "llvm/BinaryFormat/ELF.h"
#include "llvm/Support/Endian.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/LEB128.h"
#include "llvm/Support/MemoryBuffer.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/Process.h"
#include "llvm/Support/Program.h"
#include "llvm/Support/raw_ostream.h"

#include <cstdint>
#include <cstring>
#include <optional>
#include <string>
#include <system_error>
#include <vector>

using namespace llvm;
using namespace llvm::support::endian;

namespace scriptc {

namespace {

#if defined(__APPLE__)
StringRef machoArchName(Triple::ArchType Arch) {
  switch (Arch) {
  case Triple::aarch64:
    return "arm64";
  case Triple::x86_64:
    return "x86_64";
  default:
    return "";
  }
}
#endif

bool hostMatchesElfArch(const Triple &TargetTriple) {
#if defined(__linux__) && defined(__x86_64__)
  return TargetTriple.getArch() == Triple::x86_64;
#elif defined(__linux__) && defined(__aarch64__)
  return TargetTriple.getArch() == Triple::aarch64;
#else
  (void)TargetTriple;
  return false;
#endif
}

bool supportsForceGroupAllocation(StringRef LinkerPath) {
  StringRef Name = sys::path::filename(LinkerPath);
  return Name == "ld" || Name == "ld.bfd" || Name == "ld.lld" ||
         Name.ends_with("-ld") || Name.ends_with("-ld.bfd") ||
         Name.ends_with("-ld.lld") || Name.starts_with("ld.lld-");
}

SmallVector<std::string, 4> findRelocatableLinkers(const Triple &TargetTriple) {
  SmallVector<std::string, 4> Result;
  StringSet<> SeenCanonical;
  auto AddIfFound = [&](StringRef Name) {
    ErrorOr<std::string> Found = sys::findProgramByName(Name);
    if (!Found)
      return;
    SmallString<256> Real;
    StringRef Key = *Found;
    if (!sys::fs::real_path(*Found, Real))
      Key = Real;
    if (SeenCanonical.insert(Key).second)
      Result.push_back(std::move(*Found));
  };

  if (TargetTriple.isOSBinFormatMachO()) {
#if defined(__APPLE__)
    if (!machoArchName(TargetTriple.getArch()).empty())
      AddIfFound("ld");
#endif
    return Result;
  }
  if (TargetTriple.isOSBinFormatELF()) {
    if (TargetTriple.getArch() != Triple::x86_64 &&
        TargetTriple.getArch() != Triple::aarch64)
      return Result;
    // On native Linux hosts, prefer GNU ld.bfd over ld.lld for relocatable
    // (`-r`) merges: some LLD 21.x builds corrupt local STT_SECTION symbols by
    // writing st_shndx = SHN_UNDEF (0), breaking every relocation referencing
    // those sections (including .rela.eh_frame and .rela.data.rel.ro), and
    // GNU ld.bfd is also faster for -r merges. Keep ld and ld.lld as ordered
    // fallbacks when ld.bfd is absent.
    if (hostMatchesElfArch(TargetTriple)) {
      AddIfFound("ld.bfd");
      AddIfFound("ld");
      AddIfFound("ld.lld");
    } else {
      if (TargetTriple.getArch() == Triple::x86_64) {
        AddIfFound("x86_64-linux-gnu-ld.bfd");
        AddIfFound("x86_64-linux-gnu-ld");
        AddIfFound("x86_64-unknown-linux-gnu-ld.bfd");
        AddIfFound("x86_64-unknown-linux-gnu-ld");
      } else if (TargetTriple.getArch() == Triple::aarch64) {
        AddIfFound("aarch64-linux-gnu-ld.bfd");
        AddIfFound("aarch64-linux-gnu-ld");
        AddIfFound("aarch64-unknown-linux-gnu-ld.bfd");
        AddIfFound("aarch64-unknown-linux-gnu-ld");
      }
      AddIfFound("ld.lld");
    }
    return Result;
  }
  return Result;
}

std::optional<std::string> runLinker(StringRef Program,
                                     ArrayRef<StringRef> Args,
                                     StringRef OutputPath) {
  SmallString<256> ErrPath(OutputPath);
  ErrPath.append(".ld-err-%%%%%%");
  int ErrFd = -1;
  if (std::error_code EC = sys::fs::createUniqueFile(ErrPath, ErrFd, ErrPath))
    return "failed to create linker diagnostic file: " + EC.message();
  sys::Process::SafelyCloseFileDescriptor(ErrFd);

  std::optional<StringRef> Redirects[] = {std::nullopt, std::nullopt,
                                          StringRef(ErrPath)};
  std::string ExecError;
  bool ExecutionFailed = false;
  int ExitCode = sys::ExecuteAndWait(Program, Args, std::nullopt, Redirects,
                                     /*SecondsToWait=*/0, /*MemoryLimit=*/0,
                                     &ExecError, &ExecutionFailed);

  std::string Stderr;
  if (ErrorOr<std::unique_ptr<MemoryBuffer>> Buf =
          MemoryBuffer::getFile(ErrPath))
    Stderr = (*Buf)->getBuffer().trim().str();
  sys::fs::remove(ErrPath);

  if (ExecutionFailed)
    return "relocatable linker failed to execute: " + ExecError;
  if (ExitCode != 0) {
    std::string Message =
        "relocatable linker exited with status " + std::to_string(ExitCode);
    if (!Stderr.empty())
      Message += ": " + Stderr;
    return Message;
  }
  return std::nullopt;
}

struct ElfLocalizationResult {
  std::optional<std::string> Error;
  // True when the relocatable linker produced a structurally corrupt ELF object
  // (such as LLD 21.x `-r` emitting STT_SECTION symbols with st_shndx ==
  // SHN_UNDEF), allowing mergeRelocatableObjects to retry with another linker.
  bool CorruptLinkerOutput = false;
};

// Validates a merged ELF64 little-endian relocatable object and demotes only
// the promoted local symbols back to STB_LOCAL, updating .symtab ordering,
// sh_info, optional SHT_SYMTAB_SHNDX, relocations (including .rela.eh_frame),
// section groups, SHT_LLVM_ADDRSIG, and legacy SHT_LLVM_CALL_GRAPH_PROFILE in
// place without renumbering sections.
ElfLocalizationResult
localizeElfPromotedSymbols(StringRef Path,
                           const StringSet<> &PromotedSymbols) {
  auto Fail = [](std::string Msg, bool Corrupt = false) {
    return ElfLocalizationResult{std::move(Msg), Corrupt};
  };

  ErrorOr<std::unique_ptr<MemoryBuffer>> FileBuf =
      MemoryBuffer::getFile(Path, /*IsText=*/false,
                            /*RequiresNullTerminator=*/false);
  if (!FileBuf)
    return Fail("failed to read merged ELF object: " +
                FileBuf.getError().message());

  StringRef Raw = (*FileBuf)->getBuffer();
  std::vector<uint8_t> Data(Raw.begin(), Raw.end());

  constexpr size_t EhdrSize = 64;
  constexpr size_t ShdrSize = 64;
  constexpr size_t SymSize = 24;

  if (Data.size() < EhdrSize ||
      std::memcmp(Data.data(), "\x7f" "ELF", 4) != 0)
    return Fail("merged object is not an ELF file", /*Corrupt=*/true);
  if (Data[ELF::EI_CLASS] != ELF::ELFCLASS64 ||
      Data[ELF::EI_DATA] != ELF::ELFDATA2LSB)
    return Fail("unsupported ELF class or byte order (expected 64-bit "
                "little-endian)");
  if (read16le(Data.data() + 16) != ELF::ET_REL)
    return Fail("merged ELF object is not relocatable (ET_REL)",
                /*Corrupt=*/true);

  uint64_t ShOff = read64le(Data.data() + 40);
  uint16_t ShEntSize = read16le(Data.data() + 58);
  uint32_t ShNum = read16le(Data.data() + 60);
  if (ShEntSize != ShdrSize)
    return Fail("unexpected ELF section header size", /*Corrupt=*/true);
  if (ShOff > Data.size())
    return Fail("invalid ELF section header table offset", /*Corrupt=*/true);
  if (ShNum == 0) {
    if (ShOff + ShdrSize > Data.size())
      return Fail("truncated ELF section header 0", /*Corrupt=*/true);
    uint64_t ExtShNum = read64le(Data.data() + ShOff + 32);
    if (ExtShNum > UINT32_MAX)
      return Fail("ELF section count out of range", /*Corrupt=*/true);
    ShNum = static_cast<uint32_t>(ExtShNum);
  }
  if (uint64_t(ShNum) * ShdrSize > Data.size() - ShOff)
    return Fail("truncated ELF section header table", /*Corrupt=*/true);

  auto shdrAt = [&](uint32_t Idx) -> uint8_t * {
    return Data.data() + ShOff + uint64_t(Idx) * ShdrSize;
  };

  uint32_t SymtabIdx = 0;
  bool HasSymtab = false;
  for (uint32_t I = 0; I < ShNum; ++I) {
    if (read32le(shdrAt(I) + 4) == ELF::SHT_SYMTAB) {
      SymtabIdx = I;
      HasSymtab = true;
      break;
    }
  }
  if (!HasSymtab)
    return {};

  uint64_t SymOff = read64le(shdrAt(SymtabIdx) + 24);
  uint64_t SymBytes = read64le(shdrAt(SymtabIdx) + 32);
  uint32_t StrtabIdx = read32le(shdrAt(SymtabIdx) + 40);
  uint32_t OrigFirstNonLocal = read32le(shdrAt(SymtabIdx) + 44);
  uint64_t SymEntSize = read64le(shdrAt(SymtabIdx) + 56);
  if (SymEntSize != SymSize || SymBytes % SymSize != 0 ||
      SymOff > Data.size() || SymBytes > Data.size() - SymOff)
    return Fail("invalid ELF symbol table", /*Corrupt=*/true);
  if (StrtabIdx >= ShNum)
    return Fail("ELF symbol table references invalid string table",
                /*Corrupt=*/true);

  uint64_t StrOff = read64le(shdrAt(StrtabIdx) + 24);
  uint64_t StrSize = read64le(shdrAt(StrtabIdx) + 32);
  if (StrOff > Data.size() || StrSize > Data.size() - StrOff)
    return Fail("invalid ELF string table", /*Corrupt=*/true);

  uint32_t SymCount = static_cast<uint32_t>(SymBytes / SymSize);
  if (SymCount <= 1)
    return {};

  uint32_t ShndxIdx = 0;
  bool HasShndx = false;
  uint64_t ShndxOff = 0;
  uint64_t ShndxBytes = 0;
  for (uint32_t I = 0; I < ShNum; ++I) {
    uint8_t *Sh = shdrAt(I);
    if (read32le(Sh + 4) == ELF::SHT_SYMTAB_SHNDX &&
        read32le(Sh + 40) == SymtabIdx) {
      ShndxIdx = I;
      HasShndx = true;
      ShndxOff = read64le(Sh + 24);
      ShndxBytes = read64le(Sh + 32);
      if (ShndxOff > Data.size() || ShndxBytes > Data.size() - ShndxOff ||
          ShndxBytes != uint64_t(SymCount) * 4)
        return Fail("invalid SHT_SYMTAB_SHNDX section", /*Corrupt=*/true);
      break;
    }
  }

  std::vector<uint8_t> OrigSymtab(Data.begin() + SymOff,
                                  Data.begin() + SymOff + SymBytes);
  bool Changed = false;
  bool NeedsReorder = OrigFirstNonLocal > SymCount;
  for (uint32_t I = 1; I < SymCount; ++I) {
    uint8_t *Sym = OrigSymtab.data() + uint64_t(I) * SymSize;
    uint32_t NameOff = read32le(Sym);
    uint8_t Info = Sym[4];
    uint16_t RawShndx = read16le(Sym + 6);
    uint8_t Binding = Info >> 4;
    uint8_t Type = Info & 0x0f;

    uint32_t RealShndx = RawShndx;
    bool IsReserved = false;
    if (RawShndx == ELF::SHN_XINDEX) {
      if (!HasShndx)
        return Fail("ELF symbol " + std::to_string(I) +
                        " uses SHN_XINDEX without SHT_SYMTAB_SHNDX",
                    /*Corrupt=*/true);
      RealShndx = read32le(Data.data() + ShndxOff + uint64_t(I) * 4);
    } else if (RawShndx >= ELF::SHN_LORESERVE) {
      IsReserved = true;
    }

    // Validate section indices for all symbols. In particular, an STT_SECTION
    // symbol with SHN_UNDEF (0) is never valid ELF and corrupts every
    // relocation referencing it (e.g. .rela.eh_frame and .rela.data.rel.ro).
    if (Type == ELF::STT_SECTION) {
      if (IsReserved || RealShndx == ELF::SHN_UNDEF || RealShndx >= ShNum) {
        return Fail("relocatable linker emitted invalid STT_SECTION symbol " +
                        std::to_string(I) + " with section index " +
                        std::to_string(RealShndx),
                    /*Corrupt=*/true);
      }
    } else if (!IsReserved && RealShndx >= ShNum) {
      return Fail("relocatable linker emitted symbol " + std::to_string(I) +
                      " with out-of-range section index " +
                      std::to_string(RealShndx),
                  /*Corrupt=*/true);
    }

    if ((Binding == ELF::STB_LOCAL) != (I < OrigFirstNonLocal))
      NeedsReorder = true;

    bool Defined = IsReserved ? (RealShndx != ELF::SHN_COMMON)
                              : (RealShndx != ELF::SHN_UNDEF);
    if (PromotedSymbols.empty() || Binding == ELF::STB_LOCAL || !Defined ||
        NameOff >= StrSize)
      continue;
    const char *NameStart =
        reinterpret_cast<const char *>(Data.data() + StrOff + NameOff);
    size_t MaxLen = static_cast<size_t>(StrSize - NameOff);
    const void *Nul = std::memchr(NameStart, '\0', MaxLen);
    StringRef Name(NameStart,
                   Nul ? static_cast<size_t>(static_cast<const char *>(Nul) -
                                             NameStart)
                       : MaxLen);
    if (PromotedSymbols.contains(Name)) {
      Sym[4] = static_cast<uint8_t>((ELF::STB_LOCAL << 4) | Type);
      Sym[5] = static_cast<uint8_t>((Sym[5] & ~0x03u) | ELF::STV_DEFAULT);
      Changed = true;
    }
  }

  // Validate all relocation and group sections linked to .symtab even when no
  // symbol needs demotion, so corrupt linker outputs are always caught.
  if (!Changed && !NeedsReorder) {
    for (uint32_t I = 0; I < ShNum; ++I) {
      uint32_t Type = read32le(shdrAt(I) + 4);
      uint32_t Link = read32le(shdrAt(I) + 40);
      if (Link != SymtabIdx)
        continue;
      if (Type == ELF::SHT_RELA || Type == ELF::SHT_REL) {
        size_t EntSize = Type == ELF::SHT_RELA ? 24 : 16;
        uint64_t Off = read64le(shdrAt(I) + 24);
        uint64_t Bytes = read64le(shdrAt(I) + 32);
        uint64_t ShEnt = read64le(shdrAt(I) + 56);
        if ((ShEnt != 0 && ShEnt != EntSize) || Off > Data.size() ||
            Bytes > Data.size() - Off || Bytes % EntSize != 0)
          return Fail("invalid ELF relocation section", /*Corrupt=*/true);
        for (uint64_t Pos = 0; Pos < Bytes; Pos += EntSize) {
          uint64_t RInfo = read64le(Data.data() + Off + Pos + 8);
          uint32_t SymIdx = static_cast<uint32_t>(RInfo >> 32);
          if (SymIdx >= SymCount)
            return Fail("ELF relocation references out-of-range symbol",
                        /*Corrupt=*/true);
        }
      } else if (Type == ELF::SHT_GROUP) {
        uint32_t SigSym = read32le(shdrAt(I) + 44);
        if (SigSym >= SymCount)
          return Fail("ELF SHT_GROUP references out-of-range symbol",
                      /*Corrupt=*/true);
      }
    }
    return {};
  }

  // ELF requires all STB_LOCAL symbols to precede non-local symbols in .symtab,
  // with sh_info holding the index of the first non-local symbol.
  std::vector<uint32_t> LocalOrder;
  std::vector<uint32_t> GlobalOrder;
  LocalOrder.reserve(SymCount);
  GlobalOrder.reserve(SymCount);
  LocalOrder.push_back(0);
  for (uint32_t I = 1; I < SymCount; ++I) {
    uint8_t Info = OrigSymtab[uint64_t(I) * SymSize + 4];
    if ((Info >> 4) == ELF::STB_LOCAL)
      LocalOrder.push_back(I);
    else
      GlobalOrder.push_back(I);
  }
  uint32_t FirstNonLocal = static_cast<uint32_t>(LocalOrder.size());

  std::vector<uint32_t> NewOrder;
  NewOrder.reserve(SymCount);
  NewOrder.insert(NewOrder.end(), LocalOrder.begin(), LocalOrder.end());
  NewOrder.insert(NewOrder.end(), GlobalOrder.begin(), GlobalOrder.end());

  std::vector<uint32_t> OldToNew(SymCount, 0);
  for (uint32_t NewIdx = 0; NewIdx < SymCount; ++NewIdx)
    OldToNew[NewOrder[NewIdx]] = NewIdx;

  // Rewrite .symtab and update its sh_info.
  for (uint32_t NewIdx = 0; NewIdx < SymCount; ++NewIdx) {
    std::memcpy(Data.data() + SymOff + uint64_t(NewIdx) * SymSize,
                OrigSymtab.data() + uint64_t(NewOrder[NewIdx]) * SymSize,
                SymSize);
  }
  write32le(shdrAt(SymtabIdx) + 44, FirstNonLocal);

  // Reorder SHT_SYMTAB_SHNDX if present.
  if (HasShndx) {
    std::vector<uint8_t> OrigShndx(Data.begin() + ShndxOff,
                                   Data.begin() + ShndxOff + ShndxBytes);
    for (uint32_t NewIdx = 0; NewIdx < SymCount; ++NewIdx) {
      std::memcpy(Data.data() + ShndxOff + uint64_t(NewIdx) * 4,
                  OrigShndx.data() + uint64_t(NewOrder[NewIdx]) * 4, 4);
    }
  }

  // Remap symbol indices in relocations, section groups, .llvm_addrsig, and
  // legacy call-graph profile sections.
  for (uint32_t I = 0; I < ShNum; ++I) {
    uint32_t Type = read32le(shdrAt(I) + 4);
    uint32_t Link = read32le(shdrAt(I) + 40);
    if (Link != SymtabIdx)
      continue;
    if (Type == ELF::SHT_RELA) {
      uint64_t Off = read64le(shdrAt(I) + 24);
      uint64_t Bytes = read64le(shdrAt(I) + 32);
      uint64_t ShEnt = read64le(shdrAt(I) + 56);
      constexpr size_t RelaSize = 24;
      if ((ShEnt != 0 && ShEnt != RelaSize) || Off > Data.size() ||
          Bytes > Data.size() - Off || Bytes % RelaSize != 0)
        return Fail("invalid ELF SHT_RELA section", /*Corrupt=*/true);
      for (uint64_t Pos = 0; Pos < Bytes; Pos += RelaSize) {
        uint8_t *Entry = Data.data() + Off + Pos;
        uint64_t RInfo = read64le(Entry + 8);
        uint32_t OldSym = static_cast<uint32_t>(RInfo >> 32);
        if (OldSym >= SymCount)
          return Fail("ELF relocation references out-of-range symbol",
                      /*Corrupt=*/true);
        uint64_t NewRInfo =
            (uint64_t(OldToNew[OldSym]) << 32) | (RInfo & 0xffffffffULL);
        write64le(Entry + 8, NewRInfo);
      }
    } else if (Type == ELF::SHT_REL) {
      uint64_t Off = read64le(shdrAt(I) + 24);
      uint64_t Bytes = read64le(shdrAt(I) + 32);
      uint64_t ShEnt = read64le(shdrAt(I) + 56);
      constexpr size_t RelSize = 16;
      if ((ShEnt != 0 && ShEnt != RelSize) || Off > Data.size() ||
          Bytes > Data.size() - Off || Bytes % RelSize != 0)
        return Fail("invalid ELF SHT_REL section", /*Corrupt=*/true);
      for (uint64_t Pos = 0; Pos < Bytes; Pos += RelSize) {
        uint8_t *Entry = Data.data() + Off + Pos;
        uint64_t RInfo = read64le(Entry + 8);
        uint32_t OldSym = static_cast<uint32_t>(RInfo >> 32);
        if (OldSym >= SymCount)
          return Fail("ELF relocation references out-of-range symbol",
                      /*Corrupt=*/true);
        uint64_t NewRInfo =
            (uint64_t(OldToNew[OldSym]) << 32) | (RInfo & 0xffffffffULL);
        write64le(Entry + 8, NewRInfo);
      }
    } else if (Type == ELF::SHT_GROUP) {
      uint32_t SigSym = read32le(shdrAt(I) + 44);
      if (SigSym >= SymCount)
        return Fail("ELF SHT_GROUP references out-of-range symbol",
                    /*Corrupt=*/true);
      write32le(shdrAt(I) + 44, OldToNew[SigSym]);
    } else if (Type == ELF::SHT_LLVM_ADDRSIG) {
      uint64_t Off = read64le(shdrAt(I) + 24);
      uint64_t Bytes = read64le(shdrAt(I) + 32);
      if (Off > Data.size() || Bytes > Data.size() - Off)
        return Fail("invalid SHT_LLVM_ADDRSIG section", /*Corrupt=*/true);
      SmallString<256> Encoded;
      raw_svector_ostream EncStream(Encoded);
      const uint8_t *Cur = Data.data() + Off;
      const uint8_t *End = Cur + Bytes;
      while (Cur < End) {
        unsigned N = 0;
        const char *Err = nullptr;
        uint64_t OldSym = decodeULEB128(Cur, &N, End, &Err);
        if (Err != nullptr || N == 0 || OldSym >= SymCount)
          return Fail("invalid SHT_LLVM_ADDRSIG entry", /*Corrupt=*/true);
        Cur += N;
        encodeULEB128(OldToNew[static_cast<uint32_t>(OldSym)], EncStream);
      }
      if (Encoded.size() <= Bytes) {
        std::memcpy(Data.data() + Off, Encoded.data(), Encoded.size());
        write64le(shdrAt(I) + 32, Encoded.size());
      } else {
        uint64_t NewOff = Data.size();
        Data.insert(Data.end(), Encoded.begin(), Encoded.end());
        write64le(shdrAt(I) + 24, NewOff);
        write64le(shdrAt(I) + 32, Encoded.size());
      }
    } else if (Type == ELF::SHT_LLVM_CALL_GRAPH_PROFILE) {
      uint64_t ShEnt = read64le(shdrAt(I) + 56);
      if (ShEnt == 16) {
        uint64_t Off = read64le(shdrAt(I) + 24);
        uint64_t Bytes = read64le(shdrAt(I) + 32);
        if (Off > Data.size() || Bytes > Data.size() - Off || Bytes % 16 != 0)
          return Fail("invalid SHT_LLVM_CALL_GRAPH_PROFILE section",
                      /*Corrupt=*/true);
        for (uint64_t Pos = 0; Pos < Bytes; Pos += 16) {
          uint8_t *Entry = Data.data() + Off + Pos;
          uint32_t FromSym = read32le(Entry);
          uint32_t ToSym = read32le(Entry + 4);
          if (FromSym >= SymCount || ToSym >= SymCount)
            return Fail("SHT_LLVM_CALL_GRAPH_PROFILE references out-of-range "
                        "symbol",
                        /*Corrupt=*/true);
          write32le(Entry, OldToNew[FromSym]);
          write32le(Entry + 4, OldToNew[ToSym]);
        }
      }
    }
  }

  std::error_code EC;
  raw_fd_ostream Out(Path, EC, sys::fs::OF_None);
  if (EC)
    return Fail("failed to write localized ELF object: " + EC.message());
  Out.write(reinterpret_cast<const char *>(Data.data()), Data.size());
  Out.close();
  if (Out.has_error())
    return Fail("failed to write localized ELF object: " +
                Out.error().message());
  return {};
}

// When split codegen promotes an internal `thread_local` global to hidden
// visibility, another partition can still reference it in IR (e.g. inside an
// unreachable branch or a load eliminated during SelectionDAG/MachineDCE),
// causing AsmPrinter to emit `.hidden <sym>` with zero TLS relocations. That
// creates an unreferenced `SHN_UNDEF` `STT_NOTYPE` symbol which GNU `ld.bfd -r`
// rejects against the defining partition's `STT_TLS` `.tbss`/`.tdata` symbol.
// For any such unreferenced `SHN_UNDEF` `STT_NOTYPE` promoted symbol that is
// defined as `STT_TLS` in another partition, align its ELF symbol type to
// `STT_TLS` in place. Symbols referenced by any relocation are left untouched
// so genuine TLS/non-TLS relocation mismatches still fail loudly.
std::optional<std::string>
alignElfUnreferencedPromotedTlsDeclarations(ArrayRef<std::string> PartPaths,
                                            const StringSet<> &PromotedSymbols) {
  if (PromotedSymbols.empty() || PartPaths.size() < 2)
    return std::nullopt;

  struct ElfPartView {
    std::vector<uint8_t> Data;
    uint64_t ShOff = 0;
    uint32_t ShNum = 0;
    uint32_t SymtabIdx = 0;
    uint64_t SymOff = 0;
    uint64_t SymCount = 0;
    uint64_t StrOff = 0;
    uint64_t StrBytes = 0;
    bool Valid = false;
  };

  constexpr size_t SymSize = 24;
  constexpr size_t ShdrSize = 64;
  auto parseElf64Part = [&](StringRef Path) -> ElfPartView {
    ElfPartView View;
    ErrorOr<std::unique_ptr<MemoryBuffer>> BufOrErr =
        MemoryBuffer::getFile(Path);
    if (!BufOrErr)
      return View;
    StringRef Raw = (*BufOrErr)->getBuffer();
    if (Raw.size() < 64 || std::memcmp(Raw.data(), "\x7f" "ELF", 4) != 0)
      return View;
    const auto *B = reinterpret_cast<const uint8_t *>(Raw.data());
    if (B[ELF::EI_CLASS] != ELF::ELFCLASS64 ||
        B[ELF::EI_DATA] != ELF::ELFDATA2LSB)
      return View;
    uint64_t ShOff = read64le(B + 40);
    uint16_t ShEntSize = read16le(B + 58);
    uint32_t ShNum = read16le(B + 60);
    if (ShEntSize != ShdrSize || ShOff == 0 || ShOff > Raw.size())
      return View;
    if (ShNum == 0) {
      if (ShOff + ShdrSize > Raw.size())
        return View;
      uint64_t Ext = read64le(B + ShOff + 32);
      if (Ext == 0 || Ext > UINT32_MAX)
        return View;
      ShNum = static_cast<uint32_t>(Ext);
    }
    if (uint64_t(ShNum) * ShdrSize > Raw.size() - ShOff)
      return View;

    uint32_t SymtabIdx = UINT32_MAX;
    for (uint32_t I = 0; I < ShNum; ++I) {
      if (read32le(B + ShOff + uint64_t(I) * ShdrSize + 4) ==
          ELF::SHT_SYMTAB) {
        SymtabIdx = I;
        break;
      }
    }
    if (SymtabIdx == UINT32_MAX)
      return View;
    const uint8_t *SymSh = B + ShOff + uint64_t(SymtabIdx) * ShdrSize;
    uint64_t SymOff = read64le(SymSh + 24);
    uint64_t SymBytes = read64le(SymSh + 32);
    uint32_t StrIdx = read32le(SymSh + 40);
    uint64_t SymEnt = read64le(SymSh + 56);
    if (SymEnt != SymSize || SymOff > Raw.size() ||
        SymBytes > Raw.size() - SymOff || SymBytes % SymSize != 0 ||
        StrIdx >= ShNum)
      return View;
    const uint8_t *StrSh = B + ShOff + uint64_t(StrIdx) * ShdrSize;
    uint64_t StrOff = read64le(StrSh + 24);
    uint64_t StrBytes = read64le(StrSh + 32);
    if (StrOff > Raw.size() || StrBytes > Raw.size() - StrOff)
      return View;

    View.Data.assign(B, B + Raw.size());
    View.ShOff = ShOff;
    View.ShNum = ShNum;
    View.SymtabIdx = SymtabIdx;
    View.SymOff = SymOff;
    View.SymCount = SymBytes / SymSize;
    View.StrOff = StrOff;
    View.StrBytes = StrBytes;
    View.Valid = true;
    return View;
  };

  auto symbolName = [&](const ElfPartView &V, uint32_t NameOff) -> StringRef {
    if (NameOff >= V.StrBytes)
      return {};
    const char *Start =
        reinterpret_cast<const char *>(V.Data.data() + V.StrOff + NameOff);
    size_t MaxLen = static_cast<size_t>(V.StrBytes - NameOff);
    return StringRef(Start, strnlen(Start, MaxLen));
  };

  std::vector<ElfPartView> Views;
  Views.reserve(PartPaths.size());
  StringSet<> PromotedTlsDefs;
  for (const std::string &Path : PartPaths) {
    Views.push_back(parseElf64Part(Path));
    const ElfPartView &V = Views.back();
    if (!V.Valid)
      continue;
    for (uint64_t I = 1; I < V.SymCount; ++I) {
      const uint8_t *Sym = V.Data.data() + V.SymOff + I * SymSize;
      uint8_t Info = Sym[4];
      uint16_t Shndx = read16le(Sym + 6);
      if (Shndx == ELF::SHN_UNDEF || (Info & 0x0f) != ELF::STT_TLS)
        continue;
      StringRef Name = symbolName(V, read32le(Sym));
      if (!Name.empty() && PromotedSymbols.contains(Name))
        PromotedTlsDefs.insert(Name);
    }
  }
  if (PromotedTlsDefs.empty())
    return std::nullopt;

  for (size_t P = 0; P < Views.size(); ++P) {
    ElfPartView &V = Views[P];
    if (!V.Valid)
      continue;
    SmallVector<uint64_t, 8> Candidates;
    for (uint64_t I = 1; I < V.SymCount; ++I) {
      const uint8_t *Sym = V.Data.data() + V.SymOff + I * SymSize;
      uint8_t Info = Sym[4];
      uint16_t Shndx = read16le(Sym + 6);
      if (Shndx != ELF::SHN_UNDEF || (Info & 0x0f) != ELF::STT_NOTYPE)
        continue;
      StringRef Name = symbolName(V, read32le(Sym));
      if (!Name.empty() && PromotedTlsDefs.contains(Name))
        Candidates.push_back(I);
    }
    if (Candidates.empty())
      continue;

    std::vector<bool> Referenced(static_cast<size_t>(V.SymCount), false);
    for (uint32_t S = 0; S < V.ShNum; ++S) {
      const uint8_t *Sh = V.Data.data() + V.ShOff + uint64_t(S) * ShdrSize;
      uint32_t Type = read32le(Sh + 4);
      uint32_t Link = read32le(Sh + 40);
      if (Link != V.SymtabIdx)
        continue;
      if (Type == ELF::SHT_RELA || Type == ELF::SHT_REL) {
        size_t EntSize = Type == ELF::SHT_RELA ? 24 : 16;
        uint64_t Off = read64le(Sh + 24);
        uint64_t Bytes = read64le(Sh + 32);
        if (Off <= V.Data.size() && Bytes <= V.Data.size() - Off &&
            Bytes % EntSize == 0) {
          for (uint64_t Pos = 0; Pos < Bytes; Pos += EntSize) {
            uint32_t SymIdx = static_cast<uint32_t>(
                read64le(V.Data.data() + Off + Pos + 8) >> 32);
            if (SymIdx < V.SymCount)
              Referenced[SymIdx] = true;
          }
        }
      } else if (Type == ELF::SHT_GROUP) {
        uint32_t SigSym = read32le(Sh + 44);
        if (SigSym < V.SymCount)
          Referenced[SigSym] = true;
      } else if (Type == ELF::SHT_LLVM_ADDRSIG) {
        uint64_t Off = read64le(Sh + 24);
        uint64_t Bytes = read64le(Sh + 32);
        if (Off <= V.Data.size() && Bytes <= V.Data.size() - Off) {
          const uint8_t *Cur = V.Data.data() + Off;
          const uint8_t *End = Cur + Bytes;
          while (Cur < End) {
            unsigned N = 0;
            const char *Err = nullptr;
            uint64_t SymIdx = decodeULEB128(Cur, &N, End, &Err);
            if (Err != nullptr || N == 0)
              break;
            if (SymIdx < V.SymCount)
              Referenced[static_cast<size_t>(SymIdx)] = true;
            Cur += N;
          }
        }
      } else if (Type == ELF::SHT_LLVM_CALL_GRAPH_PROFILE) {
        uint64_t ShEnt = read64le(Sh + 56);
        uint64_t Off = read64le(Sh + 24);
        uint64_t Bytes = read64le(Sh + 32);
        if (ShEnt == 16 && Off <= V.Data.size() &&
            Bytes <= V.Data.size() - Off && Bytes % 16 == 0) {
          for (uint64_t Pos = 0; Pos < Bytes; Pos += 16) {
            uint32_t FromSym = read32le(V.Data.data() + Off + Pos);
            uint32_t ToSym = read32le(V.Data.data() + Off + Pos + 4);
            if (FromSym < V.SymCount)
              Referenced[FromSym] = true;
            if (ToSym < V.SymCount)
              Referenced[ToSym] = true;
          }
        }
      }
    }

    bool Modified = false;
    for (uint64_t Idx : Candidates) {
      if (Referenced[static_cast<size_t>(Idx)])
        continue;
      uint8_t &Info = V.Data[V.SymOff + Idx * SymSize + 4];
      Info = static_cast<uint8_t>((Info & 0xf0) | ELF::STT_TLS);
      Modified = true;
    }
    if (Modified) {
      std::error_code EC;
      raw_fd_ostream Out(PartPaths[P], EC, sys::fs::OF_None);
      if (EC)
        return "failed to update promoted TLS symbol type in " + PartPaths[P] +
               ": " + EC.message();
      Out.write(reinterpret_cast<const char *>(V.Data.data()), V.Data.size());
      Out.close();
      if (Out.has_error())
        return "failed to update promoted TLS symbol type in " + PartPaths[P] +
               ": " + Out.error().message();
    }
  }
  return std::nullopt;
}

} // namespace

bool canMergeRelocatableObjects(const Triple &TargetTriple) {
  return !findRelocatableLinkers(TargetTriple).empty();
}

std::optional<std::string>
mergeRelocatableObjects(const Triple &TargetTriple,
                        ArrayRef<std::string> PartPaths, StringRef OutputPath,
                        const StringSet<> &PromotedSymbols) {
  SmallVector<std::string, 4> Linkers = findRelocatableLinkers(TargetTriple);
  if (Linkers.empty())
    return "no relocatable linker available for target " + TargetTriple.str();

  if (TargetTriple.isOSBinFormatELF()) {
    if (std::optional<std::string> Error =
            alignElfUnreferencedPromotedTlsDeclarations(PartPaths,
                                                        PromotedSymbols))
      return Error;
  }

  std::string LastError;
  for (size_t Idx = 0; Idx < Linkers.size(); ++Idx) {
    const std::string &Linker = Linkers[Idx];
    SmallVector<StringRef, 16> Args;
    Args.push_back(Linker);
    Args.push_back("-r");
    if (TargetTriple.isOSBinFormatELF() && supportsForceGroupAllocation(Linker))
      Args.push_back("--force-group-allocation");
#if defined(__APPLE__)
    if (TargetTriple.isOSBinFormatMachO()) {
      StringRef Arch = machoArchName(TargetTriple.getArch());
      if (Arch.empty())
        return "unsupported Mach-O architecture for relocatable merge";
      Args.push_back("-arch");
      Args.push_back(Arch);
    }
#endif
    Args.push_back("-o");
    Args.push_back(OutputPath);
    for (const std::string &Part : PartPaths)
      Args.push_back(Part);

    if (std::optional<std::string> Error = runLinker(Linker, Args, OutputPath))
      return Error;

    if (!TargetTriple.isOSBinFormatELF())
      return std::nullopt;

    ElfLocalizationResult Result =
        localizeElfPromotedSymbols(OutputPath, PromotedSymbols);
    if (!Result.Error)
      return std::nullopt;
    LastError = *Result.Error;
    if (!Result.CorruptLinkerOutput || Idx + 1 == Linkers.size())
      return LastError;
    sys::fs::remove(OutputPath);
  }

  return LastError;
}

} // namespace scriptc
