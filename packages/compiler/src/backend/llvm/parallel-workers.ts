/* Persistent MPMC worker-thread helpers for LLVM backend passes.
 *
 * Uses @scriptc/threads (`runParallelBytes` / `runParallelU32`), which in
 * native SCR_WORKERS builds pins `ctx` with `scr_pin`, dispatches across the
 * persistent C worker thread pool (`scr_task_pool_run`), and restores all RC
 * words with `scr_unpin`. Under Node.js / WASI / non-worker builds returns
 * `null` so callers run serially (unless `SCRIPTC_FORCE_WORKER_TASKS=1` is set
 * for determinism/fallback testing in vitest). */
import { hasTaskPool, runParallelBytes, runParallelU32 } from "@scriptc/threads";

/** Whether thread-based parallel worker tasks should run. */
export function parallelWorkersAvailable(): boolean {
  return hasTaskPool || process.env["SCRIPTC_FORCE_WORKER_TASKS"] === "1";
}

export interface ParallelBytesResult {
  readonly buffers: readonly Uint8Array[];
  readonly status: Uint32Array;
}

/** Runs `ntasks` independent tasks [0, ntasks) on the worker pool, returning
 * one `Uint8Array` per task plus a `status` array (0 = ok, 1 = failed/threw).
 * Returns `null` when parallel workers are unavailable or `maxWorkers < 2`.
 * `fn` MUST be a top-level / non-capturing function! */
export function runWorkerBytes<Ctx>(
  ntasks: number,
  maxWorkers: number,
  ctx: Ctx,
  fn: (taskIdx: number, ctx: Ctx) => Uint8Array,
): ParallelBytesResult | null {
  if (!parallelWorkersAvailable() || maxWorkers < 2 || ntasks < 1) return null;
  const status = new Uint32Array(ntasks);
  const buffers = runParallelBytes(ntasks, maxWorkers, ctx, status, fn);
  return { buffers, status };
}

/** Runs `ntasks` independent tasks [0, ntasks) writing disjoint slices into
 * `out` on the worker pool. Returns `null` when parallel workers are
 * unavailable or `maxWorkers < 2`, `true` when every task succeeded, or
 * `false` if any task threw. `fn` MUST be a top-level / non-capturing function! */
export function runWorkerU32<Ctx>(
  ntasks: number,
  maxWorkers: number,
  ctx: Ctx,
  out: Uint32Array,
  fn: (taskIdx: number, ctx: Ctx, out: Uint32Array) => void,
): boolean | null {
  if (!parallelWorkersAvailable() || maxWorkers < 2 || ntasks < 1) return null;
  return runParallelU32(ntasks, maxWorkers, ctx, out, fn);
}
