/* Tests scr_in_reactor_callback nesting + SCRIPTC_TRAP_REACTOR_SYNC_SUBPROCESS
 * re-entrancy trap across outside-loop, timer, nextTick, and abort modes. */
#include "scr_async.h"
#include "scr_child.h"
#include "scr_core.h"
#include "scr_error.h"
#include "scr_exception.h"
#include "scr_runtime.h"
#include <assert.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static int timer_fired = 0;
static int tick_fired = 0;
static int seen_depth_timer = 0;
static int seen_depth_tick = 0;
static int trapped_spawn_sync = 0;
static int trapped_exec_sync = 0;
static int allowed_when_off = 0;

static void cb_throw_mode(ScrClosure *cl) {
  (void)cl;
  timer_fired++;
  seen_depth_timer = scr_in_reactor_callback;
  assert(scr_in_reactor_callback > 0);

  ScrStr *cmd = scr_str_new("true", 4);
  ScrArr *args = scr_arr_new(SCR_ELEM_STR, 0);
  ScrStr *enc = scr_str_new("utf8", 4);

  /* 1. spawnSync must throw ERR_SCRIPTC_REACTOR_SYNC_SUBPROCESS. */
  ScrSpawnRes *res = scr_spawn_sync(cmd, args, enc);
  assert(res == NULL);
  assert(scr_exc_pending());
  ScrCaught *caught = scr_exc_take();
  assert(caught != NULL && caught->kind == SCR_EXC_OBJ);
  ScrError *err = (ScrError *)caught->payload;
  assert(err != NULL && err->code != NULL && strcmp(err->code->data, "ERR_SCRIPTC_REACTOR_SYNC_SUBPROCESS") == 0);
  scr_caught_release(caught);
  trapped_spawn_sync++;

  /* 2. execFileSync must throw ERR_SCRIPTC_REACTOR_SYNC_SUBPROCESS. */
  ScrStr *empty = scr_str_new("", 0);
  ScrStr *out = scr_exec_sync(cmd, args, false, empty, false, empty, false, NULL, 0, 1, 1, enc);
  assert(out == NULL);
  assert(scr_exc_pending());
  caught = scr_exc_take();
  assert(caught != NULL && caught->kind == SCR_EXC_OBJ);
  err = (ScrError *)caught->payload;
  assert(err != NULL && err->code != NULL && strcmp(err->code->data, "ERR_SCRIPTC_REACTOR_SYNC_SUBPROCESS") == 0);
  scr_caught_release(caught);
  trapped_exec_sync++;

  scr_str_release(empty);
  scr_str_release(enc);
  scr_arr_release(args);
  scr_str_release(cmd);
}

static void cb_next_tick_off_mode(ScrClosure *cl) {
  (void)cl;
  tick_fired++;
  seen_depth_tick = scr_in_reactor_callback;
  assert(scr_in_reactor_callback > 0);

  ScrStr *cmd = scr_str_new("true", 4);
  ScrArr *args = scr_arr_new(SCR_ELEM_STR, 0);
  ScrStr *enc = scr_str_new("utf8", 4);
  ScrSpawnRes *res = scr_spawn_sync(cmd, args, enc);
  assert(!scr_exc_pending());
  assert(res != NULL);
  scr_spawn_res_release(res);
  allowed_when_off++;
  scr_str_release(enc);
  scr_arr_release(args);
  scr_str_release(cmd);
}

static void cb_abort_mode(ScrClosure *cl) {
  (void)cl;
  ScrStr *cmd = scr_str_new("true", 4);
  ScrArr *args = scr_arr_new(SCR_ELEM_STR, 0);
  ScrStr *enc = scr_str_new("utf8", 4);
  (void)scr_spawn_sync(cmd, args, enc);
  _exit(99); /* unreachable */
}

int main(void) {
  scr_init();
  assert(scr_in_reactor_callback == 0);

  /* Outside the event loop, spawnSync succeeds even when trap mode is enabled. */
  setenv("SCRIPTC_TRAP_REACTOR_SYNC_SUBPROCESS", "1", 1);
  {
    ScrStr *cmd = scr_str_new("true", 4);
    ScrArr *args = scr_arr_new(SCR_ELEM_STR, 0);
    ScrStr *enc = scr_str_new("utf8", 4);
    ScrSpawnRes *res = scr_spawn_sync(cmd, args, enc);
    assert(!scr_exc_pending());
    assert(res != NULL);
    scr_spawn_res_release(res);
    scr_str_release(enc);
    scr_arr_release(args);
    scr_str_release(cmd);
  }

  /* Inside a timer callback with SCRIPTC_TRAP_REACTOR_SYNC_SUBPROCESS=1, sync subprocesses throw. */
  {
    ScrClosure *cl = scr_closure_new((void (*)(void))cb_throw_mode, 0);
    (void)scr_set_timeout(cl, 0);
    assert(!scr_loop_run(NULL));
    assert(!scr_exc_pending());
    assert(timer_fired == 1);
    assert(seen_depth_timer == 1);
    assert(trapped_spawn_sync == 1);
    assert(trapped_exec_sync == 1);
    assert(scr_in_reactor_callback == 0);
  }

  /* With SCRIPTC_TRAP_REACTOR_SYNC_SUBPROCESS unset, nextTick callback sees depth > 0 but allows call. */
  unsetenv("SCRIPTC_TRAP_REACTOR_SYNC_SUBPROCESS");
  {
    ScrClosure *cl = scr_closure_new((void (*)(void))cb_next_tick_off_mode, 0);
    scr_next_tick(cl);
    assert(!scr_loop_run(NULL));
    assert(!scr_exc_pending());
    assert(tick_fired == 1);
    assert(seen_depth_tick == 1);
    assert(allowed_when_off == 1);
    assert(scr_in_reactor_callback == 0);
  }

  /* With SCRIPTC_TRAP_REACTOR_SYNC_SUBPROCESS=abort, forked child dies via SIGABRT. */
  pid_t pid = fork();
  assert(pid >= 0);
  if (pid == 0) {
    setenv("SCRIPTC_TRAP_REACTOR_SYNC_SUBPROCESS", "abort", 1);
    ScrClosure *cl = scr_closure_new((void (*)(void))cb_abort_mode, 0);
    (void)scr_set_timeout(cl, 0);
    (void)scr_loop_run(NULL);
    _exit(98);
  }
  int status = 0;
  assert(waitpid(pid, &status, 0) == pid);
  assert(WIFSIGNALED(status) && WTERMSIG(status) == SIGABRT);

  puts("SCR_REACTOR_SYNC_TRAP_OK");
  return 0;
}
