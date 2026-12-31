/* scriptc runtime — persistent MPMC script-capable worker thread pool
 * (scr_task_pool.c). Included by scr_runtime.h, which says where new
 * declarations go. */
#ifndef SCR_TASK_POOL_H
#define SCR_TASK_POOL_H

#include "scr_rc.h"
#include "scr_array.h"
#include "scr_closure.h"
#include "scr_bytes.h"

/* Plain C output carrier for one task: workers allocate `buf` with malloc and
 * never hand back scriptc-heap objects across threads. */
typedef struct ScrTaskOut {
  uint8_t *buf;
  size_t len;
  int32_t failed;
} ScrTaskOut;

typedef void (*ScrTaskFn)(uint32_t task_idx, void *ctx, ScrTaskOut *out);

/* Per-thread module initializer callback (e.g. scriptc_embed_init or
 * sc_task_pool_thread_init) run once per persistent pool worker thread after
 * scr_context_enter and scr_stack_guard_init. */
typedef int32_t (*ScrTaskThreadInitFn)(void);
void scr_task_pool_set_thread_init(ScrTaskThreadInitFn fn);

/* True when this runtime build supports multi-threaded task execution
 * (SCR_WORKERS on POSIX platforms). */
bool scr_task_pool_available(void);

/* Runs tasks [0, ntasks) across up to `max_workers` threads (including the
 * calling thread). Safe for concurrent callers (MPMC task-group queue; no
 * global busy-lock). `outs` may be NULL or point to `ntasks` entries. */
void scr_task_pool_run(uint32_t ntasks, uint32_t max_workers, ScrTaskFn fn,
                       void *ctx, ScrTaskOut *outs);

/* Stops and joins all persistent pool threads (also registered via atexit). */
void scr_task_pool_shutdown(void);

/* Script-callable entry points (lowered from @scriptc/threads intrinsics):
 * pin `ctx` via `pin_fn`, execute `cb` across the task pool, unpin `ctx`,
 * and return results owned by the calling thread. */
ScrArr *scr_task_pool_run_bytes(double ntasks, double max_workers, void *ctx,
                                ScrPubFn pin_fn, ScrClosure *cb, ScrBytes *status_u32);
bool scr_task_pool_run_u32(double ntasks, double max_workers, void *ctx,
                           ScrPubFn pin_fn, ScrBytes *out_u32, ScrClosure *cb);

#endif /* SCR_TASK_POOL_H */
