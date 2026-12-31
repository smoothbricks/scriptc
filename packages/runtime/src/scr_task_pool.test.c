/* Unit + TSan + ASan/UBSan test for the persistent MPMC script-capable
 * worker thread pool (scr_task_pool.c). */

#include "scr_runtime.h"

#include <assert.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static _Atomic int g_init_calls = 0;
static _Thread_local int tl_worker_slot = 0;

static int32_t test_thread_init(void) {
  /* Each persistent pool worker must run this init callback exactly once. */
  assert(tl_worker_slot == 0);
  tl_worker_slot = atomic_fetch_add(&g_init_calls, 1) + 1;
  return 0;
}

typedef struct {
  uint32_t *u32_out;
  uint32_t fail_idx;
} RawTaskCtx;

static void raw_task_fn(uint32_t idx, void *raw_ctx, ScrTaskOut *out) {
  RawTaskCtx *ctx = (RawTaskCtx *)raw_ctx;
  /* Exercise worker-local scriptc heap allocation + map + string + release. */
  char tmp[32];
  int n = snprintf(tmp, sizeof tmp, "task-%u", idx);
  ScrStr *s = scr_str_new(tmp, (size_t)n);
  ScrArr *a = scr_arr_new(SCR_ELEM_STR, 1);
  scr_arr_set_ref(a, 0, scr_str_retain(s));
  ScrStr *got = (ScrStr *)scr_arr_get_ref(a, 0);
  assert(strcmp(got->data, tmp) == 0);
  scr_str_release(got);
  scr_arr_release(a);

  if (idx == ctx->fail_idx) {
    scr_throw_error_msg(SCR_ERR_ERROR, "simulated failure", 17);
    assert(scr_exc_pending());
    scr_exc_clear();
    scr_str_release(s);
    if (out) {
      out->failed = 1;
      out->buf = NULL;
      out->len = 0;
    }
    return;
  }

  if (ctx->u32_out) ctx->u32_out[idx] = idx * 7u + 3u;
  if (out) {
    out->buf = (uint8_t *)malloc(s->len);
    assert(out->buf != NULL);
    memcpy(out->buf, s->data, s->len);
    out->len = s->len;
    out->failed = 0;
  }
  scr_str_release(s);
  scr_cyc_collect_scheduled();
}

static void test_basic_pool_runs(void) {
  const uint32_t workers_list[] = {1, 4, 8};
  for (size_t w = 0; w < sizeof(workers_list) / sizeof(workers_list[0]); w++) {
    enum { NTASKS = 64 };
    uint32_t u32_out[NTASKS] = {0};
    ScrTaskOut outs[NTASKS];
    RawTaskCtx ctx = { .u32_out = u32_out, .fail_idx = 13 };
    scr_task_pool_run(NTASKS, workers_list[w], raw_task_fn, &ctx, outs);
    for (uint32_t i = 0; i < NTASKS; i++) {
      if (i == 13) {
        assert(outs[i].failed == 1);
        assert(outs[i].buf == NULL);
      } else {
        assert(outs[i].failed == 0);
        assert(u32_out[i] == i * 7u + 3u);
        char expected[32];
        int n = snprintf(expected, sizeof expected, "task-%u", i);
        assert(outs[i].len == (size_t)n);
        assert(memcmp(outs[i].buf, expected, (size_t)n) == 0);
        free(outs[i].buf);
      }
    }
  }
}

/* 4 concurrent caller threads submitting task groups simultaneously: verifies
 * MPMC queue has zero global busy-lock and zero deadlock. */
static void *mpmc_caller(void *arg) {
  int cid = *(int *)arg;
#ifdef SCR_WORKERS
  scr_sa_thread_starting();
  scr_context_enter((uint64_t)(50 + cid));
  scr_exc_swap_cell(NULL);
  scr_stack_guard_init();
#endif
  for (int round = 0; round < 20; round++) {
    enum { NTASKS = 32 };
    uint32_t u32_out[NTASKS] = {0};
    ScrTaskOut outs[NTASKS];
    RawTaskCtx ctx = { .u32_out = u32_out, .fail_idx = UINT32_MAX };
    scr_task_pool_run(NTASKS, 4, raw_task_fn, &ctx, outs);
    for (uint32_t i = 0; i < NTASKS; i++) {
      assert(outs[i].failed == 0);
      assert(u32_out[i] == i * 7u + 3u);
      free(outs[i].buf);
    }
  }
#ifdef SCR_WORKERS
  scr_context_cleanup();
  scr_arena_thread_exit();
  scr_exc_alert_thread_exit();
  scr_itable_thread_exit();
  scr_sa_thread_park();
#endif
  return NULL;
}

static void test_mpmc_concurrent_callers(void) {
  enum { NCALLERS = 4 };
  pthread_t callers[NCALLERS];
  int ids[NCALLERS];
  for (int i = 0; i < NCALLERS; i++) {
    ids[i] = i;
    int rc = pthread_create(&callers[i], NULL, mpmc_caller, &ids[i]);
    assert(rc == 0);
  }
  for (int i = 0; i < NCALLERS; i++) pthread_join(callers[i], NULL);
}

/* Test script-callable bridges: scr_task_pool_run_bytes & scr_task_pool_run_u32. */
typedef struct {
  size_t rc;
  ScrArr *inputs;
} ScriptBridgeCtx;

static void bridge_ctx_walker(void *v, ScrPub *ctx) {
  ScriptBridgeCtx *c = (ScriptBridgeCtx *)v;
  if (!scr_pub_mark(ctx, c, false, SCR_PUB_KIND_OBJECT)) return;
  if (c->inputs) scr_pub_arr(c->inputs, ctx, scr_pub_str_fn);
}

static ScrBytes *bytes_cb_fn(ScrClosure *env, double task_idx, void *raw_ctx) {
  (void)env;
  ScriptBridgeCtx *c = (ScriptBridgeCtx *)raw_ctx;
  uint32_t idx = (uint32_t)task_idx;
  if (idx == 5) {
    scr_throw_error_msg(SCR_ERR_ERROR, "boom", 4);
    return NULL;
  }
  ScrStr *s = (ScrStr *)scr_arr_get_ref(c->inputs, task_idx);
  assert(s->rc == SIZE_MAX);
  ScrBytes *out = scr_bytes_new(SCR_BYTES_U8, (double)s->len);
  memcpy(out->data, s->data, s->len);
  scr_str_release(s);
  return out;
}

static void u32_cb_fn(ScrClosure *env, double task_idx, void *raw_ctx, ScrBytes *out_u32) {
  (void)env;
  ScriptBridgeCtx *c = (ScriptBridgeCtx *)raw_ctx;
  uint32_t idx = (uint32_t)task_idx;
  ScrStr *s = (ScrStr *)scr_arr_get_ref(c->inputs, task_idx);
  assert(s->rc == SIZE_MAX);
  assert(out_u32->rc == SIZE_MAX);
  ((uint32_t *)out_u32->data)[idx] = (uint32_t)s->len + idx * 100u;
  scr_str_release(s);
}

static void test_script_bridges(void) {
  enum { NTASKS = 24 };
  ScriptBridgeCtx ctx = { .rc = 1, .inputs = scr_arr_new(SCR_ELEM_STR, NTASKS) };
  for (uint32_t i = 0; i < NTASKS; i++) {
    char buf[32];
    int n = snprintf(buf, sizeof buf, "item-%u", i);
    scr_arr_set_ref(ctx.inputs, (double)i, scr_str_new(buf, (size_t)n));
  }

  ScrClosure bytes_cb = { .rc = SIZE_MAX, .fn = (void *)bytes_cb_fn, .ncaps = 0 };
  ScrBytes *status = scr_bytes_new(SCR_BYTES_U32, NTASKS);
  ScrArr *res = scr_task_pool_run_bytes((double)NTASKS, 4.0, &ctx, bridge_ctx_walker, &bytes_cb, status);
  assert(!scr_exc_pending());
  assert(ctx.rc == 1);
  assert(ctx.inputs->rc == 1);
  uint32_t *st = (uint32_t *)status->data;
  for (uint32_t i = 0; i < NTASKS; i++) {
    ScrBytes *b = (ScrBytes *)scr_arr_get_ref(res, (double)i);
    if (i == 5) {
      assert(st[i] == 1u);
      assert(b->len == 0);
    } else {
      assert(st[i] == 0u);
      char expected[32];
      int n = snprintf(expected, sizeof expected, "item-%u", i);
      assert(b->len == (size_t)n);
      assert(memcmp(b->data, expected, (size_t)n) == 0);
    }
    scr_bytes_release(b);
  }
  scr_arr_release(res);
  scr_bytes_release(status);

  ScrClosure u32_cb = { .rc = SIZE_MAX, .fn = (void *)u32_cb_fn, .ncaps = 0 };
  ScrBytes *out_u32 = scr_bytes_new(SCR_BYTES_U32, NTASKS);
  bool ok = scr_task_pool_run_u32((double)NTASKS, 4.0, &ctx, bridge_ctx_walker, out_u32, &u32_cb);
  assert(ok);
  assert(ctx.rc == 1);
  uint32_t *vals = (uint32_t *)out_u32->data;
  for (uint32_t i = 0; i < NTASKS; i++) {
    char expected[32];
    int n = snprintf(expected, sizeof expected, "item-%u", i);
    assert(vals[i] == (uint32_t)n + i * 100u);
  }
  scr_bytes_release(out_u32);
  scr_arr_release(ctx.inputs);
}

int main(void) {
  scr_init();
  scr_stack_guard_init();
  scr_task_pool_set_thread_init(test_thread_init);
  test_basic_pool_runs();
  test_mpmc_concurrent_callers();
  test_script_bridges();
  scr_task_pool_shutdown();
#ifdef SCR_WORKERS
  assert(atomic_load(&g_init_calls) >= 1);
#endif
  scr_context_cleanup();
  printf("scr_task_pool: all tests passed (inits=%d)\n", atomic_load(&g_init_calls));
  return 0;
}
