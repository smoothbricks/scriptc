/** True when postMessage and workerData deliver published graphs by reference
 * (scriptc builds); false under Node.js, which clones them. */
export declare const sharesPublishedGraphs: boolean;

/** True when the runtime provides a multi-threaded script-capable worker pool
 * (scriptc SCR_WORKERS native builds); false under Node.js and WASI. */
export declare const hasTaskPool: boolean;

/** Opaque handle returned by pinGraph() and released by unpinGraph(). */
export type PinHandle = number;

/** Makes `value` and everything it reaches immutable and, in scriptc builds,
 * immortal, so postMessage and workerData can share it with other threads by
 * reference. Publishable: plain objects, arrays, class instances, Maps, Sets
 * and primitives other than symbols. Writes into a published graph throw a
 * TypeError (frozen-object messages; Maps and Sets report "Cannot modify a
 * published Map/Set"). Returns `value`. */
export declare function publish<T>(value: T): T;

/** Temporarily pins `value` and everything it reaches so worker threads can
 * read it concurrently without RC mutations. Must be paired with unpinGraph().
 * Unlike publish(), objects are NOT made permanently immortal. */
export declare function pinGraph<T>(value: T): PinHandle;

/** Restores every reference count and cycle-collector state modified by pinGraph(). */
export declare function unpinGraph(handle: PinHandle): void;

/** Runs `ntasks` tasks [0, ntasks) across up to `maxWorkers` pool threads,
 * pinning `ctx` for the duration of the call and returning one Uint8Array per
 * task. `status` (length >= ntasks) receives 0 on success or 1 if the task
 * threw. `fn` must be a top-level / non-capturing function. */
export declare function runParallelBytes<Ctx>(
  ntasks: number,
  maxWorkers: number,
  ctx: Ctx,
  status: Uint32Array,
  fn: (taskIdx: number, ctx: Ctx) => Uint8Array,
): Uint8Array[];

/** Runs `ntasks` tasks [0, ntasks) across up to `maxWorkers` pool threads,
 * pinning `ctx` for the duration of the call and letting each task write into
 * disjoint ranges of `out`. Returns true iff every task succeeded without throwing.
 * `fn` must be a top-level / non-capturing function. */
export declare function runParallelU32<Ctx>(
  ntasks: number,
  maxWorkers: number,
  ctx: Ctx,
  out: Uint32Array,
  fn: (taskIdx: number, ctx: Ctx, out: Uint32Array) => void,
): boolean;
