/* Module-level rewrites, for a pass that takes a module and answers another.
 *
 * traverse.ts rewrites one expression, statement or body. These apply such a
 * rewrite to every function of a module and say, by identity, whether it
 * changed anything: a pass that changes nothing answers the module it was
 * given. Neither mutates its input.
 *
 * A pass keeps the `loc` of the nodes it replaces on the nodes it makes:
 * positions, and the caller's facts (contracts/facts.ts), bind to a node by
 * its source location. It leaves `IrModule.contracts` as it is: the backend
 * trusts them, and only the contract check writes them. */
import type { IrFunction, IrModule } from "./ir.js";
import { transformStmtList, withStructureSharing, type IrTransform } from "./traverse.js";

/** `mod` with each function replaced by what `rewrite` answers for it, or
 * `mod` itself when `rewrite` answers every function as it is. */
export function rewriteFunctions(mod: IrModule, rewrite: (fn: IrFunction) => IrFunction): IrModule {
  let changed = false;
  const functions: IrFunction[] = [];
  for (const fn of mod.functions) {
    const next = rewrite(fn);
    if (next !== fn) changed = true;
    functions.push(next);
  }
  return changed ? { ...mod, functions } : mod;
}

/** `mod` with `transform` applied to every function body, parents before
 * children (transformStmtList). A function whose body the transform leaves
 * as it is stays the same object, and so does every subtree of a rewritten
 * body that it does not touch. */
export function transformModule(mod: IrModule, transform: IrTransform): IrModule {
  return withStructureSharing(() =>
    rewriteFunctions(mod, (fn) => {
      const body = transformStmtList(fn.body, transform);
      return body === fn.body ? fn : { ...fn, body };
    }),
  );
}
