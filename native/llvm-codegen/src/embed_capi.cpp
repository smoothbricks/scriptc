#include "scriptc_llvm_codegen_embed.h"

#include "emit.h"
#include "runtime-unit.h"

#include "llvm/ADT/SmallVector.h"
#include "llvm/ADT/StringRef.h"

#include <cstdlib>
#include <cstring>
#include <optional>
#include <string>
#include <vector>

namespace {

void assignBuffer(scriptc_llvm_buffer_t *Dst, const char *Data, size_t Len) {
  if (Dst == nullptr)
    return;
  Dst->data = nullptr;
  Dst->len = 0;
  if (Len == 0)
    return;
  auto *Copy = static_cast<uint8_t *>(std::malloc(Len));
  if (Copy == nullptr)
    return;
  std::memcpy(Copy, Data, Len);
  Dst->data = Copy;
  Dst->len = Len;
}

void assignError(scriptc_llvm_buffer_t *ErrBuf, const std::string &Message) {
  assignBuffer(ErrBuf, Message.data(), Message.size());
}

} // namespace

extern "C" {

void scriptc_llvm_buffer_free(scriptc_llvm_buffer_t *buf) {
  if (buf == nullptr)
    return;
  if (buf->data != nullptr) {
    std::free(buf->data);
    buf->data = nullptr;
  }
  buf->len = 0;
}

int scriptc_llvm_link_support_mem(
    const char *ir_ptr, size_t ir_len,
    const char *target_triple,
    const char *const *bitcode_paths, size_t bitcode_count,
    int emit_bitcode,
    scriptc_llvm_buffer_t *out_buf,
    scriptc_llvm_buffer_t *err_buf) {
  if (out_buf != nullptr) {
    out_buf->data = nullptr;
    out_buf->len = 0;
  }
  if (err_buf != nullptr) {
    err_buf->data = nullptr;
    err_buf->len = 0;
  }
  if (ir_ptr == nullptr || ir_len == 0 ||
      bitcode_paths == nullptr || bitcode_count == 0) {
    assignError(err_buf, "scriptc_llvm_link_support_mem: invalid arguments");
    return 1;
  }
  const char *EffectiveTarget =
      (target_triple != nullptr && target_triple[0] != '\0') ? target_triple : SCRIPTC_DEFAULT_TARGET;
  std::vector<std::string> Paths;
  Paths.reserve(bitcode_count);
  for (size_t I = 0; I < bitcode_count; ++I) {
    if (bitcode_paths[I] == nullptr) {
      assignError(err_buf, "scriptc_llvm_link_support_mem: null bitcode path");
      return 1;
    }
    Paths.emplace_back(bitcode_paths[I]);
  }
  llvm::SmallVector<char, 0> Out;
  if (std::optional<std::string> Failure = scriptc::linkSupportInMemory(
          llvm::StringRef(ir_ptr, ir_len), llvm::StringRef(EffectiveTarget),
          Paths, emit_bitcode != 0, Out)) {
    assignError(err_buf, *Failure);
    return 2;
  }
  assignBuffer(out_buf, Out.data(), Out.size());
  return 0;
}

int scriptc_llvm_optimize_mem(
    const char *ir_ptr, size_t ir_len,
    const char *target_triple,
    const char *opt_level,
    int emit_bitcode,
    unsigned jobs,
    unsigned partitions,
    const char *source_path,
    scriptc_llvm_buffer_t *out_buf,
    scriptc_llvm_buffer_t *err_buf) {
  if (out_buf != nullptr) {
    out_buf->data = nullptr;
    out_buf->len = 0;
  }
  if (err_buf != nullptr) {
    err_buf->data = nullptr;
    err_buf->len = 0;
  }
  if (ir_ptr == nullptr || ir_len == 0) {
    assignError(err_buf, "scriptc_llvm_optimize_mem: invalid arguments");
    return 1;
  }
  scriptc::OptimizeOptions Options;
  Options.Target = (target_triple != nullptr && target_triple[0] != '\0') ? target_triple : SCRIPTC_DEFAULT_TARGET;
  Options.OptLevel = (opt_level != nullptr && opt_level[0] != '\0') ? opt_level : "2";
  Options.FileType = emit_bitcode != 0 ? "bc" : "ir";
  Options.Jobs = jobs;
  Options.Partitions = partitions;
  if (source_path != nullptr)
    Options.SourcePath = source_path;
  llvm::SmallVector<char, 0> Out;
  if (std::optional<std::string> Failure = scriptc::optimizeIrInMemory(
          Options, llvm::StringRef(ir_ptr, ir_len), Out)) {
    assignError(err_buf, *Failure);
    return 2;
  }
  assignBuffer(out_buf, Out.data(), Out.size());
  return 0;
}

int scriptc_llvm_emit_obj_mem(
    const char *ir_ptr, size_t ir_len,
    const char *target_triple,
    const char *opt_level,
    int disable_llvm_passes,
    int codegen_threads,
    unsigned jobs,
    const char *source_path,
    const char *output_path,
    scriptc_llvm_buffer_t *err_buf) {
  if (err_buf != nullptr) {
    err_buf->data = nullptr;
    err_buf->len = 0;
  }
  if (ir_ptr == nullptr || ir_len == 0 ||
      output_path == nullptr || output_path[0] == '\0') {
    assignError(err_buf, "scriptc_llvm_emit_obj_mem: invalid arguments");
    return 1;
  }
  scriptc::EmitOptions Options;
  Options.Target = (target_triple != nullptr && target_triple[0] != '\0') ? target_triple : SCRIPTC_DEFAULT_TARGET;
  Options.OptLevel = (opt_level != nullptr && opt_level[0] != '\0') ? opt_level : "2";
  Options.FileType = "obj";
  Options.DisableLlvmPasses = disable_llvm_passes != 0;
  if (codegen_threads >= 0)
    Options.CodegenThreads = static_cast<unsigned>(codegen_threads);
  Options.Jobs = jobs;
  if (source_path != nullptr)
    Options.SourcePath = source_path;
  Options.Outputs.push_back(output_path);
  if (std::optional<std::string> Failure = scriptc::emitObjFromMemory(
          Options, llvm::StringRef(ir_ptr, ir_len))) {
    assignError(err_buf, *Failure);
    return 2;
  }
  return 0;
}

} // extern "C"
