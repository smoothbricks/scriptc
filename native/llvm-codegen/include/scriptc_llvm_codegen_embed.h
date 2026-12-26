#ifndef SCRIPTC_LLVM_CODEGEN_EMBED_H
#define SCRIPTC_LLVM_CODEGEN_EMBED_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** Heap-owned byte buffer returned by in-process LLVM codegen APIs.
 * Callers must release non-NULL `data` with `scriptc_llvm_buffer_free`. */
typedef struct scriptc_llvm_buffer {
  uint8_t *data;
  size_t len;
} scriptc_llvm_buffer_t;

void scriptc_llvm_buffer_free(scriptc_llvm_buffer_t *buf);

/** Links reached runtime support bitcode units into an in-memory LLVM IR module,
 * internalizes runtime definitions, runs GlobalDCE + verification, and writes the
 * resulting textual IR (`emit_bitcode == 0`) or bitcode (`emit_bitcode != 0`) into
 * `out_buf` with zero temporary disk files and zero subprocesses.
 * Returns 0 on success; non-zero on error with UTF-8 diagnostic in `err_buf`. */
int scriptc_llvm_link_support_mem(
    const char *ir_ptr, size_t ir_len,
    const char *target_triple,
    const char *const *bitcode_paths, size_t bitcode_count,
    int emit_bitcode,
    scriptc_llvm_buffer_t *out_buf,
    scriptc_llvm_buffer_t *err_buf);

/** Runs the LLVM middle-end optimization pipeline directly over an in-memory IR or
 * bitcode buffer (`ir_ptr`, `ir_len`) and returns the optimized IR (`emit_bitcode == 0`)
 * or bitcode (`emit_bitcode != 0`) in `out_buf` with zero disk round-trips.
 * Returns 0 on success; non-zero on error with UTF-8 diagnostic in `err_buf`. */
int scriptc_llvm_optimize_mem(
    const char *ir_ptr, size_t ir_len,
    const char *target_triple,
    const char *opt_level,
    int emit_bitcode,
    unsigned jobs,
    unsigned partitions,
    const char *source_path,
    scriptc_llvm_buffer_t *out_buf,
    scriptc_llvm_buffer_t *err_buf);

/** Emits a native object file directly from an in-memory LLVM IR or bitcode buffer
 * (`ir_ptr`, `ir_len`) to `output_path` (atomically published). When `disable_llvm_passes`
 * is non-zero, runs machine codegen only (matching `emit --disable-llvm-passes`).
 * `codegen_threads < 0` leaves it unset, `0` selects auto-parallel, `>= 1` fixes threads.
 * `jobs == 0` uses hardware concurrency; `jobs >= 1` caps parallel codegen workers.
 * Returns 0 on success; non-zero on error with UTF-8 diagnostic in `err_buf`. */
int scriptc_llvm_emit_obj_mem(
    const char *ir_ptr, size_t ir_len,
    const char *target_triple,
    const char *opt_level,
    int disable_llvm_passes,
    int codegen_threads,
    unsigned jobs,
    const char *source_path,
    const char *output_path,
    scriptc_llvm_buffer_t *err_buf);

#ifdef __cplusplus
}
#endif

#endif /* SCRIPTC_LLVM_CODEGEN_EMBED_H */
