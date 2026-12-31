/* Persistent MPMC script-capable worker thread pool (scr_task_pool.h).
 *
 * Unlike scr_parallel.c (whose helpers hold no runtime state and cannot
 * allocate), each persistent pool thread here bootstraps a full scriptc
 * thread context once (allocator arena, unique context tid, exception cell,
 * 8 MiB stack guard, and the module's per-thread TLS initializer).
 *
 * Multiple callers may submit task groups concurrently without deadlocking:
 * each call links a stack-resident ScrTaskGroup onto the pool's queue, wakes
 * up to min(ntasks - 1, max_workers - 1) helpers, participates in claiming
 * tasks from its own group, and waits only for its own group's active helpers
 * to finish.
 *
 * Ownership boundary: workers never return scriptc RC objects to the caller.
 * They either write into disjoint uint32_t slices or return plain malloc'd
 * byte buffers in ScrTaskOut, releasing all worker-local scriptc objects on
 * their own thread. */

#include "scr_runtime.h"

#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#if defined(SCR_WORKERS) && !defined(_WIN32) && !defined(__wasi__) && !defined(__wasm__)
#include <pthread.h>
#include <unistd.h>
#define SCR_TP_THREADS 1
#endif

static _Atomic uintptr_t scr_tp_thread_init = 0;

void scr_task_pool_set_thread_init(ScrTaskThreadInitFn fn) {
  uintptr_t next = (uintptr_t)fn;
  if (atomic_load_explicit(&scr_tp_thread_init, memory_order_relaxed) != next) {
    atomic_store_explicit(&scr_tp_thread_init, next, memory_order_release);
  }
}

bool scr_task_pool_available(void) {
#ifdef SCR_TP_THREADS
  return true;
#else
  return false;
#endif
}

#ifdef SCR_TP_THREADS

#define SCR_TP_MAX_THREADS 32u

typedef struct ScrTaskGroup {
  ScrTaskFn fn;
  void *ctx;
  ScrTaskOut *outs;
  uint32_t ntasks;
  uint32_t max_helpers;
  _Atomic uint32_t next;
  uint32_t active_helpers;
  struct ScrTaskGroup *prev;
  struct ScrTaskGroup *next_group;
  pthread_cond_t done_cond;
  bool linked;
} ScrTaskGroup;

typedef struct ScrTaskPool {
  pthread_mutex_t lock;
  pthread_cond_t wake;
  ScrTaskGroup *head;
  ScrTaskGroup *tail;
  pthread_t threads[SCR_TP_MAX_THREADS];
  uint32_t nthreads;
  uint32_t max_threads;
  uint32_t idle_threads;
  bool shutdown;
  bool atexit_registered;
} ScrTaskPool;

static ScrTaskPool scr_tp = {
  .lock = PTHREAD_MUTEX_INITIALIZER,
  .wake = PTHREAD_COND_INITIALIZER,
  .head = NULL,
  .tail = NULL,
  .nthreads = 0,
  .max_threads = 0,
  .idle_threads = 0,
  .shutdown = false,
  .atexit_registered = false,
};

/* Distinct non-zero thread ids for pool workers, well above scr_worker.c's
 * 1-based ids so scr_context_is_main() is always false and ids never collide. */
static _Atomic uint64_t scr_tp_next_tid = UINT64_C(0x100000000);

static void scr_tp_unlink_locked(ScrTaskGroup *g) {
  if (!g->linked) return;
  if (g->prev) g->prev->next_group = g->next_group;
  else scr_tp.head = g->next_group;
  if (g->next_group) g->next_group->prev = g->prev;
  else scr_tp.tail = g->prev;
  g->prev = NULL;
  g->next_group = NULL;
  g->linked = false;
}

static ScrTaskGroup *scr_tp_pick_group_locked(void) {
  for (ScrTaskGroup *g = scr_tp.head; g != NULL; g = g->next_group) {
    if (g->active_helpers >= g->max_helpers) continue;
    if (atomic_load_explicit(&g->next, memory_order_relaxed) < g->ntasks) return g;
  }
  return NULL;
}

static void scr_tp_run_group_tasks(ScrTaskGroup *g) {
  for (;;) {
    uint32_t idx = atomic_fetch_add_explicit(&g->next, 1, memory_order_relaxed);
    if (idx >= g->ntasks) return;
    g->fn(idx, g->ctx, g->outs ? &g->outs[idx] : NULL);
  }
}

static void *scr_tp_worker_main(void *arg) {
  (void)arg;
  /* One-time scriptc thread bootstrap. */
  scr_sa_thread_starting();
  uint64_t tid = atomic_fetch_add_explicit(&scr_tp_next_tid, 1, memory_order_relaxed);
  scr_context_enter(tid);
  scr_exc_swap_cell(NULL);
  scr_stack_guard_init();
  ScrTaskThreadInitFn init_fn =
      (ScrTaskThreadInitFn)atomic_load_explicit(&scr_tp_thread_init, memory_order_acquire);
  if (init_fn) {
    (void)init_fn();
    if (scr_exc_pending()) scr_exc_clear();
  }

  pthread_mutex_lock(&scr_tp.lock);
  for (;;) {
    ScrTaskGroup *g = scr_tp_pick_group_locked();
    if (g == NULL) {
      if (scr_tp.shutdown) break;
      scr_tp.idle_threads++;
      pthread_cond_wait(&scr_tp.wake, &scr_tp.lock);
      scr_tp.idle_threads--;
      continue;
    }
    g->active_helpers++;
    pthread_mutex_unlock(&scr_tp.lock);

    scr_tp_run_group_tasks(g);
    /* Return worker-thread temporary emission heap pages promptly while
     * keeping the persistent worker thread warm for subsequent groups. */
    scr_heap_trim();

    pthread_mutex_lock(&scr_tp.lock);
    g->active_helpers--;
    if (g->active_helpers == 0 &&
        atomic_load_explicit(&g->next, memory_order_relaxed) >= g->ntasks) {
      pthread_cond_signal(&g->done_cond);
    }
  }
  pthread_mutex_unlock(&scr_tp.lock);

  /* Clean thread teardown matching scr_worker.c order. */
  scr_context_cleanup();
  scr_arena_thread_exit();
  scr_exc_alert_thread_exit();
  scr_itable_thread_exit();
  scr_sa_thread_park();
  return NULL;
}

static uint32_t scr_tp_detect_max_threads(void) {
  long online = sysconf(_SC_NPROCESSORS_ONLN);
  uint32_t n = online > 1 ? (uint32_t)(online - 1) : 1u;
  if (n > SCR_TP_MAX_THREADS) n = SCR_TP_MAX_THREADS;
  return n;
}

static void scr_tp_ensure_threads_locked(uint32_t want_helpers) {
  if (scr_tp.shutdown) return;
  if (scr_tp.max_threads == 0) scr_tp.max_threads = scr_tp_detect_max_threads();
  uint32_t target = want_helpers < scr_tp.max_threads ? want_helpers : scr_tp.max_threads;
  if (target <= scr_tp.nthreads) return;
  if (!scr_tp.atexit_registered) {
    scr_tp.atexit_registered = true;
    atexit(scr_task_pool_shutdown);
  }
  pthread_attr_t attr;
  if (pthread_attr_init(&attr) != 0) return;
  pthread_attr_setstacksize(&attr, (size_t)8 << 20);
  while (scr_tp.nthreads < target) {
    pthread_t th;
    if (pthread_create(&th, &attr, scr_tp_worker_main, NULL) != 0) break;
    scr_tp.threads[scr_tp.nthreads++] = th;
  }
  pthread_attr_destroy(&attr);
}

void scr_task_pool_shutdown(void) {
  pthread_t to_join[SCR_TP_MAX_THREADS];
  uint32_t njoin = 0;

  pthread_mutex_lock(&scr_tp.lock);
  scr_tp.shutdown = true;
  njoin = scr_tp.nthreads;
  for (uint32_t i = 0; i < njoin; i++) to_join[i] = scr_tp.threads[i];
  scr_tp.nthreads = 0;
  pthread_cond_broadcast(&scr_tp.wake);
  pthread_mutex_unlock(&scr_tp.lock);

  for (uint32_t i = 0; i < njoin; i++) {
    pthread_join(to_join[i], NULL);
  }

  /* Reset shutdown flag so unit tests can re-use the pool after shutdown. */
  pthread_mutex_lock(&scr_tp.lock);
  scr_tp.shutdown = false;
  pthread_mutex_unlock(&scr_tp.lock);
}

void scr_task_pool_run(uint32_t ntasks, uint32_t max_workers, ScrTaskFn fn,
                       void *ctx, ScrTaskOut *outs) {
  if (ntasks == 0 || fn == NULL) return;
  if (outs != NULL) memset(outs, 0, ntasks * sizeof(*outs));
  if (ntasks == 1 || max_workers <= 1) {
    for (uint32_t i = 0; i < ntasks; i++) fn(i, ctx, outs ? &outs[i] : NULL);
    return;
  }
  uint32_t want_helpers = ntasks - 1 < max_workers - 1 ? ntasks - 1 : max_workers - 1;

  ScrTaskGroup group;
  group.fn = fn;
  group.ctx = ctx;
  group.outs = outs;
  group.ntasks = ntasks;
  group.max_helpers = want_helpers;
  atomic_init(&group.next, 0);
  group.active_helpers = 0;
  group.prev = NULL;
  group.next_group = NULL;
  group.linked = false;
  pthread_cond_init(&group.done_cond, NULL);

  pthread_mutex_lock(&scr_tp.lock);
  scr_tp_ensure_threads_locked(want_helpers);
  uint32_t avail = scr_tp.nthreads;
  if (avail == 0 || scr_tp.shutdown) {
    pthread_mutex_unlock(&scr_tp.lock);
    pthread_cond_destroy(&group.done_cond);
    for (uint32_t i = 0; i < ntasks; i++) fn(i, ctx, outs ? &outs[i] : NULL);
    return;
  }
  /* Append to tail of group queue (FIFO fairness across concurrent callers). */
  group.prev = scr_tp.tail;
  group.next_group = NULL;
  if (scr_tp.tail) scr_tp.tail->next_group = &group;
  else scr_tp.head = &group;
  scr_tp.tail = &group;
  group.linked = true;

  if (want_helpers == 1) pthread_cond_signal(&scr_tp.wake);
  else pthread_cond_broadcast(&scr_tp.wake);
  pthread_mutex_unlock(&scr_tp.lock);

  /* Calling thread claims tasks from its own group too. */
  scr_tp_run_group_tasks(&group);

  pthread_mutex_lock(&scr_tp.lock);
  scr_tp_unlink_locked(&group);
  while (group.active_helpers > 0) {
    pthread_cond_wait(&group.done_cond, &scr_tp.lock);
  }
  pthread_mutex_unlock(&scr_tp.lock);
  pthread_cond_destroy(&group.done_cond);
}

#else /* !SCR_TP_THREADS */

void scr_task_pool_shutdown(void) {}

void scr_task_pool_run(uint32_t ntasks, uint32_t max_workers, ScrTaskFn fn,
                       void *ctx, ScrTaskOut *outs) {
  (void)max_workers;
  if (ntasks == 0 || fn == NULL) return;
  if (outs != NULL) memset(outs, 0, ntasks * sizeof(*outs));
  for (uint32_t i = 0; i < ntasks; i++) fn(i, ctx, outs ? &outs[i] : NULL);
}

#endif /* SCR_TP_THREADS */

/* ── Script-callable bridges (runParallelBytes / runParallelU32) ─────── */

typedef ScrBytes *(*ScrTaskBytesCb)(ScrClosure *env, double task_idx, void *ctx);
typedef void (*ScrTaskU32Cb)(ScrClosure *env, double task_idx, void *ctx, ScrBytes *out);

typedef struct {
  ScrClosure *cb;
  void *ctx;
} ScrTaskBytesCtx;

static void scr_tp_bytes_trampoline(uint32_t task_idx, void *raw_ctx, ScrTaskOut *out) {
  const ScrTaskBytesCtx *bctx = (const ScrTaskBytesCtx *)raw_ctx;
  bool prev_active = scr_tp_task_active;
  scr_tp_task_active = true;
  ScrBytes *res = ((ScrTaskBytesCb)bctx->cb->fn)(bctx->cb, (double)task_idx, bctx->ctx);
  if (scr_exc_pending()) {
    scr_exc_clear();
    if (res) scr_bytes_release(res);
    out->buf = NULL;
    out->len = 0;
    out->failed = 1;
  } else if (res != NULL) {
    size_t len = res->len;
    if (len > 0) {
      uint8_t *copy = (uint8_t *)malloc(len);
      if (!copy) {
        scr_bytes_release(res);
        out->buf = NULL;
        out->len = 0;
        out->failed = 1;
      } else {
        memcpy(copy, res->data, len);
        scr_bytes_release(res);
        out->buf = copy;
        out->len = len;
        out->failed = 0;
      }
    } else {
      scr_bytes_release(res);
      out->buf = NULL;
      out->len = 0;
      out->failed = 0;
    }
  } else {
    out->buf = NULL;
    out->len = 0;
    out->failed = 0;
  }
  scr_tp_task_active = prev_active;
  /* Release any task-local record-link / record-source side-table edges and
   * unconditionally drain worker-local cycle buffers BEFORE returning from the
   * task group while the caller's scr_pin(ctx) is still active. Otherwise a
   * cyclic worker-local object (e.g., LlEmitter) pinned by scr_record_links
   * would survive until atexit teardown, after `ctx` has been unpinned and
   * freed on the caller thread (use-after-free SIGSEGV). */
  if (!prev_active) {
    if (scr_tp_task_drain_hook) scr_tp_task_drain_hook();
    scr_collect_cycles();
  }
}

ScrArr *scr_task_pool_run_bytes(double ntasks_d, double max_workers_d, void *ctx,
                                ScrPubFn pin_fn, ScrClosure *cb, ScrBytes *status_u32) {
  uint32_t ntasks = ntasks_d > 0 ? (uint32_t)ntasks_d : 0u;
  uint32_t max_workers = max_workers_d > 1 ? (uint32_t)max_workers_d : 1u;
  ScrArr *result = scr_arr_new(SCR_ELEM_BYTES, (double)ntasks);
  if (ntasks == 0) return result;
  if (!cb || cb->ncaps != 0) {
    scr_throw_error_msg(SCR_ERR_TYPE, "runParallelBytes callback must not capture mutable bindings", 60);
    return result;
  }

  ScrPinHandle *pin = (ctx && pin_fn) ? scr_pin(ctx, pin_fn) : NULL;
  if (ctx && pin_fn && pin == NULL) {
    /* scr_pin already threw TypeError and rolled back. */
    return result;
  }
  /* Also pin the closure struct itself if non-immortal (normally immortal). */
  size_t saved_cb_rc = cb->rc;
  if (cb->rc != SIZE_MAX) cb->rc = SIZE_MAX;

  ScrTaskOut *outs = (ScrTaskOut *)calloc(ntasks, sizeof(*outs));
  if (!outs) scr_trap("scriptc: out of memory\n");

  ScrTaskBytesCtx bctx = { .cb = cb, .ctx = ctx };
  scr_task_pool_run(ntasks, max_workers, scr_tp_bytes_trampoline, &bctx, outs);

  if (saved_cb_rc != SIZE_MAX) cb->rc = saved_cb_rc;
  if (pin) scr_unpin(pin);

  uint32_t *status =
      (status_u32 && status_u32->elem == SCR_BYTES_U32 && status_u32->len >= ntasks)
          ? (uint32_t *)status_u32->data
          : NULL;
  for (uint32_t i = 0; i < ntasks; i++) {
    if (status) status[i] = outs[i].failed ? 1u : 0u;
    ScrBytes *item = scr_bytes_new(SCR_BYTES_U8, (double)outs[i].len);
    if (outs[i].len > 0 && outs[i].buf != NULL) {
      memcpy(item->data, outs[i].buf, outs[i].len);
    }
    free(outs[i].buf);
    scr_arr_set_ref(result, (double)i, item);
  }
  free(outs);
  return result;
}

typedef struct {
  ScrClosure *cb;
  void *ctx;
  uint8_t *out_data;
  size_t out_len;
} ScrTaskU32Ctx;

static void scr_tp_u32_trampoline(uint32_t task_idx, void *raw_ctx, ScrTaskOut *out) {
  const ScrTaskU32Ctx *uctx = (const ScrTaskU32Ctx *)raw_ctx;
  /* Frame-local immortal view into the caller's Uint32Array backing storage:
   * workers write only to disjoint index ranges, and RC skips SIZE_MAX. */
  ScrBytes view;
  memset(&view, 0, sizeof(view));
  view.rc = SIZE_MAX;
  view.len = uctx->out_len;
  view.elem = SCR_BYTES_U32;
  view.data = uctx->out_data;
  view.external = 1;

  bool prev_active = scr_tp_task_active;
  scr_tp_task_active = true;
  ((ScrTaskU32Cb)uctx->cb->fn)(uctx->cb, (double)task_idx, uctx->ctx, &view);
  if (scr_exc_pending()) {
    scr_exc_clear();
    out->failed = 1;
  } else {
    out->failed = 0;
  }
  scr_tp_task_active = prev_active;
  if (!prev_active) {
    if (scr_tp_task_drain_hook) scr_tp_task_drain_hook();
    scr_collect_cycles();
  }
}

bool scr_task_pool_run_u32(double ntasks_d, double max_workers_d, void *ctx,
                           ScrPubFn pin_fn, ScrBytes *out_u32, ScrClosure *cb) {
  uint32_t ntasks = ntasks_d > 0 ? (uint32_t)ntasks_d : 0u;
  uint32_t max_workers = max_workers_d > 1 ? (uint32_t)max_workers_d : 1u;
  if (ntasks == 0) return true;
  if (!out_u32 || out_u32->elem != SCR_BYTES_U32) {
    scr_throw_error_msg(SCR_ERR_TYPE, "runParallelU32 requires a Uint32Array output", 42);
    return false;
  }
  if (!cb || cb->ncaps != 0) {
    scr_throw_error_msg(SCR_ERR_TYPE, "runParallelU32 callback must not capture mutable bindings", 58);
    return false;
  }

  ScrPinHandle *pin = (ctx && pin_fn) ? scr_pin(ctx, pin_fn) : NULL;
  if (ctx && pin_fn && pin == NULL) {
    return false;
  }
  size_t saved_cb_rc = cb->rc;
  if (cb->rc != SIZE_MAX) cb->rc = SIZE_MAX;

  ScrTaskOut *outs = (ScrTaskOut *)calloc(ntasks, sizeof(*outs));
  if (!outs) scr_trap("scriptc: out of memory\n");

  ScrTaskU32Ctx uctx = {
    .cb = cb,
    .ctx = ctx,
    .out_data = out_u32->data,
    .out_len = out_u32->len,
  };
  scr_task_pool_run(ntasks, max_workers, scr_tp_u32_trampoline, &uctx, outs);

  if (saved_cb_rc != SIZE_MAX) cb->rc = saved_cb_rc;
  if (pin) scr_unpin(pin);

  bool ok = true;
  for (uint32_t i = 0; i < ntasks; i++) {
    if (outs[i].failed) ok = false;
  }
  free(outs);
  return ok;
}
