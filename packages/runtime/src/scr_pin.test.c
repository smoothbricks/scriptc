/* Unit + TSan + ASan/UBSan + RC-audit test for scoped graph pin/unpin
 * (scr_pin / scr_unpin in scr_publish.c). */

#include "scr_runtime.h"

#include <assert.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Cycle-capable test node to exercise candidate buffer take + re-buffer + full collection. */
typedef struct PinNode {
  size_t rc;
  struct PinNode *next;
  ScrStr *label;
  ScrArr *items;
  ScrBytes *bytes;
  ScrMap *map;
} PinNode;

static void pin_node_trace(void *obj, ScrTraceVisit visit, void *ctx) {
  PinNode *n = (PinNode *)obj;
  if (n->next) visit(n->next, ctx);
  if (n->items && n->items->cyc) visit(n->items, ctx);
  if (n->map && n->map->traced) visit(n->map, ctx);
}

static void pin_node_free(void *obj) {
  PinNode *n = (PinNode *)obj;
  if (n->label) scr_str_release(n->label);
  if (n->items && !n->items->cyc) scr_arr_release(n->items);
  if (n->bytes) scr_bytes_release(n->bytes);
  if (n->map && !n->map->traced) scr_map_release(n->map);
  scr_cyc_free(n);
}

static ScrCycType pin_node_cyc_type = {
  .trace = pin_node_trace,
  .free_fn = pin_node_free,
  .kind = SCR_CYC_KIND_EMITTED,
  .id = 0,
};

static PinNode *pin_node_new(const char *label) {
  PinNode *n = (PinNode *)scr_cyc_alloc(sizeof(PinNode), &pin_node_cyc_type);
  n->rc = 1;
  n->label = scr_str_new(label, strlen(label));
  return n;
}

static void pin_node_release(PinNode *n) {
  if (!n || n->rc == SIZE_MAX) return;
  if (--n->rc == 0) {
    scr_cyc_dead(n);
    PinNode *next = n->next;
    n->next = NULL;
    if (n->label) scr_str_release(n->label);
    if (n->items) scr_arr_release(n->items);
    if (n->bytes) scr_bytes_release(n->bytes);
    if (n->map) scr_map_release(n->map);
    scr_cyc_free(n);
    if (next) pin_node_release(next);
  } else {
    scr_cyc_released(n);
  }
}

static void pin_arr_str_walker(void *v, ScrPub *ctx) {
  scr_pub_arr(v, ctx, scr_pub_str_fn);
}

static void pin_map_str_str_walker(void *v, ScrPub *ctx) {
  scr_pub_map(v, ctx, scr_pub_str_fn, scr_pub_str_fn);
}

static void pin_node_walker(void *v, ScrPub *ctx) {
  PinNode *n = (PinNode *)v;
  if (!scr_pub_mark(ctx, n, true, SCR_PUB_KIND_OBJECT)) return;
  if (n->next) scr_pub_push(ctx, n->next, pin_node_walker);
  if (n->label) scr_pub_push(ctx, n->label, scr_pub_str_fn);
  if (n->items) {
    ScrArr *a = n->items;
    if (a->elem == SCR_ELEM_ARR) {
      /* nested string[][] */
      scr_pub_arr(a, ctx, pin_arr_str_walker);
    } else if (a->elem == SCR_ELEM_BYTES) {
      scr_pub_arr(a, ctx, scr_pub_bytes_fn);
    } else {
      scr_pub_arr(a, ctx, scr_pub_str_fn);
    }
  }
  if (n->bytes) scr_pub_push(ctx, n->bytes, scr_pub_bytes_fn);
  if (n->map) scr_pub_push(ctx, n->map, pin_map_str_str_walker);
}

static void refusing_walker(void *v, ScrPub *ctx) {
  PinNode *n = (PinNode *)v;
  if (!scr_pub_mark(ctx, n, true, SCR_PUB_KIND_OBJECT)) return;
  if (n->label) scr_pub_push(ctx, n->label, scr_pub_str_fn);
  if (n->next) scr_pub_refuse(ctx, "cannot pin test refusal");
}

static const ScrMapOps str_str_map_ops = {
  .key_retain = NULL,
  .key_release = NULL,
  .key_trace = NULL,
  .val_retain = scr_str_retain_v,
  .val_release = scr_str_release_v,
  .val_trace = NULL,
  .union_keys = NULL,
};

typedef struct {
  PinNode *root;
  int tid;
  _Atomic int *ok;
} ReaderArgs;

static void *reader_thread(void *arg) {
  ReaderArgs *r = (ReaderArgs *)arg;
#ifdef SCR_WORKERS
  scr_sa_thread_starting();
  scr_context_enter((uint64_t)(100 + r->tid));
  scr_exc_swap_cell(NULL);
  scr_stack_guard_init();
#endif
  for (int iter = 0; iter < 200; iter++) {
    /* Concurrent retain/release on pinned objects (all must skip SIZE_MAX). */
    ScrStr *lbl = scr_str_retain(r->root->label);
    assert(lbl->rc == SIZE_MAX);
    assert(lbl->ascii == 1);
    scr_str_release(lbl);

    /* Concurrent map lookup on pinned map with pinned string keys. */
    ScrStr *k = scr_str_new("alpha", 5);
    ScrStr *v = (ScrStr *)scr_map_get_str_ref(r->root->map, k);
    assert(v != NULL);
    assert(v->rc == SIZE_MAX);
    assert(strcmp(v->data, "one") == 0);
    scr_str_release(v);
    scr_str_release(k);

    /* Concurrent map iteration (exercises scr_map_iter_enter/skip/exit on pinned map). */
    scr_map_iter_enter(r->root->map);
    double count = scr_map_iter_count(r->root->map);
    int seen = 0;
    for (double idx = scr_map_iter_start(r->root->map); idx < count;
         idx = scr_map_iter_skip(r->root->map, idx + 1.0)) {
      ScrStr *mk = scr_map_iter_key_str(r->root->map, idx);
      ScrStr *mv = (ScrStr *)scr_map_iter_val_ref(r->root->map, idx);
      assert(mk->rc == SIZE_MAX);
      assert(mv->rc == SIZE_MAX);
      scr_str_release(mk);
      scr_str_release(mv);
      seen++;
    }
    scr_map_iter_exit(r->root->map);
    assert(seen == 2);

    /* Concurrent reads of pinned nested array and pinned bytes + subarray view. */
    ScrArr *inner = (ScrArr *)scr_arr_get_ref(r->root->items, 0.0);
    assert(inner->rc == SIZE_MAX);
    ScrStr *elem = (ScrStr *)scr_arr_get_ref(inner, 0.0);
    assert(elem->rc == SIZE_MAX);
    assert(strcmp(elem->data, "nested-0") == 0);
    scr_str_release(elem);
    scr_arr_release(inner);

    ScrBytes *b = scr_bytes_retain(r->root->bytes);
    assert(b->rc == SIZE_MAX);
    assert(b->data[0] == 42);
    assert(b->backing != NULL && b->backing->rc == SIZE_MAX);
    scr_bytes_release(b);
  }
  atomic_fetch_add(r->ok, 1);
#ifdef SCR_WORKERS
  scr_context_cleanup();
  scr_arena_thread_exit();
  scr_exc_alert_thread_exit();
  scr_itable_thread_exit();
  scr_sa_thread_park();
#endif
  return NULL;
}

static void test_pin_unpin_and_multithread_reads(void) {
  PinNode *a = pin_node_new("root-node");
  PinNode *b = pin_node_new("child-node");
  /* Form a cycle: a -> b -> a, then give b a buffered cycle-candidate status. */
  a->next = b;
  b->next = a;
  a->rc = 2; /* local + b->next */
  b->rc = 2; /* local + a->next */
  pin_node_release(b); /* drops local ref -> b->rc == 1, buffered in scr_cyc_buffers! */
  assert(scr_cyc_is_buffered(scr_cyc_hdr(b)));

  /* Nested string[][] (SCR_ELEM_ARR). */
  ScrArr *outer = scr_arr_new(SCR_ELEM_ARR, 1);
  ScrArr *inner = scr_arr_new(SCR_ELEM_STR, 1);
  scr_arr_set_ref(inner, 0, scr_str_new("nested-0", 8));
  scr_arr_set_ref(outer, 0, inner);
  a->items = outer;

  /* ScrBytes owner + subarray view. */
  ScrBytes *owner = scr_bytes_new(SCR_BYTES_U8, 16);
  owner->data[4] = 42;
  ScrBytes *view = scr_bytes_subarray(owner, 4.0, 12.0);
  scr_bytes_release(owner); /* view keeps owner alive */
  a->bytes = view;

  /* ScrMap with string keys and string values + tombstone at index 0 to test iter_skip. */
  ScrMap *m = scr_map_new(SCR_MAP_KEY_STR, SCR_MAP_VAL_REF, &str_str_map_ops);
  ScrStr *k0 = scr_str_new("dead", 4);
  ScrStr *k1 = scr_str_new("alpha", 5);
  ScrStr *k2 = scr_str_new("beta", 4);
  scr_map_set_str_ref(m, k0, scr_str_new("zero", 4));
  scr_map_set_str_ref(m, k1, scr_str_new("one", 3));
  scr_map_set_str_ref(m, k2, scr_str_new("two", 3));
  scr_map_delete_str(m, k0);
  scr_str_release(k0);
  scr_str_release(k1);
  scr_str_release(k2);
  a->map = m;

  /* SCR_ELEM_BYTES array on b. */
  ScrArr *barr = scr_arr_new(SCR_ELEM_BYTES, 1);
  ScrBytes *be = scr_bytes_new(SCR_BYTES_U8, 4);
  be->data[0] = 99;
  scr_arr_set_ref(barr, 0, be);
  b->items = barr;

  size_t a_rc_before = a->rc;
  size_t b_rc_before = b->rc;
  size_t label_rc_before = a->label->rc;
  size_t map_rc_before = a->map->rc;
  size_t view_rc_before = a->bytes->rc;
  size_t owner_rc_before = a->bytes->backing->rc;

  /* Pin graph! */
  ScrPinHandle *h = scr_pin(a, pin_node_walker);
  assert(h != NULL);
  assert(a->rc == SIZE_MAX);
  assert(b->rc == SIZE_MAX);
  assert(!scr_cyc_is_buffered(scr_cyc_hdr(b)));
  assert(a->label->rc == SIZE_MAX);
  assert(a->label->ascii == 1);
  assert(a->map->rc == SIZE_MAX);
  assert(a->bytes->rc == SIZE_MAX);
  assert(a->bytes->backing->rc == SIZE_MAX);
  assert(inner->rc == SIZE_MAX);
  assert(be->rc == SIZE_MAX);

  /* Nested pin on already-pinned root is a no-op handle. */
  ScrPinHandle *h2 = scr_pin(a, pin_node_walker);
  assert(h2 != NULL);
  scr_unpin(h2);
  assert(a->rc == SIZE_MAX);

  /* Cycle collection on the main thread while pinned must safely skip pinned objects. */
  scr_collect_cycles();
  assert(a->rc == SIZE_MAX);
  assert(b->rc == SIZE_MAX);

  /* Spawn 8 concurrent reader threads (TSan-checked). */
  enum { NTHREADS = 8 };
  pthread_t threads[NTHREADS];
  ReaderArgs args[NTHREADS];
  _Atomic int ok = 0;
  for (int i = 0; i < NTHREADS; i++) {
    args[i] = (ReaderArgs){ .root = a, .tid = i, .ok = &ok };
    int rc = pthread_create(&threads[i], NULL, reader_thread, &args[i]);
    assert(rc == 0);
  }
  for (int i = 0; i < NTHREADS; i++) pthread_join(threads[i], NULL);
  assert(atomic_load(&ok) == NTHREADS);

  /* Unpin restores every exact rc and re-buffers b. */
  scr_unpin(h);
  assert(a->rc == a_rc_before);
  assert(b->rc == b_rc_before);
  assert(scr_cyc_is_buffered(scr_cyc_hdr(b)));
  assert(a->label->rc == label_rc_before);
  assert(a->map->rc == map_rc_before);
  assert(a->bytes->rc == view_rc_before);
  assert(a->bytes->backing->rc == owner_rc_before);
  assert(inner->rc == 1);
  assert(be->rc == 1);

  /* Release our root and collect cycles -> entire cyclic graph must be reclaimed! */
  pin_node_release(a);
  scr_collect_cycles();
#ifdef SCR_RC_AUDIT
  assert(scr_map_live_count() == 0);
  assert(scr_bytes_live_count() == 0);
#endif
}

static void test_pin_refusal_rollback(void) {
  PinNode *a = pin_node_new("refuse-a");
  PinNode *b = pin_node_new("refuse-b");
  a->next = b;
  a->rc = 2;
  pin_node_release(a); /* a->rc == 1, buffered */
  assert(scr_cyc_is_buffered(scr_cyc_hdr(a)));

  ScrPinHandle *h = scr_pin(a, refusing_walker);
  assert(h == NULL);
  assert(scr_exc_pending());
  scr_exc_clear();
  /* Must be completely rolled back! */
  assert(a->rc == 1);
  assert(scr_cyc_is_buffered(scr_cyc_hdr(a)));
  assert(a->label->rc == 1);

  pin_node_release(a);
  scr_collect_cycles();
}

int main(void) {
  scr_init();
  scr_stack_guard_init();
  test_pin_unpin_and_multithread_reads();
  test_pin_refusal_rollback();
  scr_context_cleanup();
  printf("scr_pin: all tests passed\n");
  return 0;
}
