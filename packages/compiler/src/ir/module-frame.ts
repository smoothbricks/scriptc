/* A module inside a binary frame, written so that it reads back as it is.
 *
 * The binary decoder builds every object with its declared fields in
 * declared order (codec.ts). Emission must see the module the frontend made,
 * so a function that holds an object in another shape is kept through JSON
 * instead: either way an object is read back with its own keys in its own
 * order. The module's header (everything but its functions) is its JSON
 * encoding, then each function follows in the binary encoding when that
 * reads back as the function is (IrWriter.inOrder), and as JSON otherwise.
 *
 * The frame's writer and reader own the magic, the versions and whatever
 * else surrounds the module (executable/lowered.ts, phases/lowered-ir.ts). */
import { encodeFunctionInOrder, type IrFileRoot, type IrReader, type IrWriter } from "./codec.js";
import { decodeIrFunction, encodeIrFunction } from "./codec.generated.js";
import type { IrFunction, IrModule } from "./ir.js";
import {
  deserializeFunction,
  deserializeModuleBytes,
  encodeFunction,
  serializeModuleParts,
} from "./serialize.js";

/** How a function is stored. */
const FUNCTION_BINARY = 0;
const FUNCTION_JSON = 1;

/** How a frame respells source paths. The writer's own `file` fields are
 * respelled by the IrWriter it was built with; the JSON parts go through
 * `json`. */
export interface ModuleFrameRespelling {
  /** The roots serializeModuleParts respells in the module's header. */
  readonly fileRoots?: readonly IrFileRoot[];
  /** Respells the paths in one JSON part (the header, or a function). */
  readonly json?: (text: string) => string;
}

/** Writes `mod` so that readModuleFrame answers a module equal to it,
 * every object with its own keys in its own order. */
export function writeModuleFrame(
  w: IrWriter,
  mod: IrModule,
  respelling: ModuleFrameRespelling = {},
): void {
  const respell = respelling.json;
  const header = serializeModuleParts({ ...mod, functions: [] }, respelling.fileRoots).join("");
  w.str(respell === undefined ? header : respell(header));
  w.length(mod.functions.length);
  for (const fn of mod.functions) {
    if (encodeFunctionInOrder(fn) !== null) {
      w.byte(FUNCTION_BINARY);
      encodeIrFunction(w, fn);
    } else {
      const json = encodeFunction(fn) ?? "null";
      w.byte(FUNCTION_JSON);
      w.str(respell === undefined ? json : respell(json));
    }
  }
}

/** Reads a module writeModuleFrame wrote. `json` respells one JSON part
 * before it is parsed, and `relocate` the functions as they are decoded.
 * Throws an Error that says why the bytes cannot be read. */
export function readModuleFrame(
  r: IrReader,
  json?: (text: string) => string,
  relocate?: (fn: IrFunction) => void,
): IrModule {
  const header = r.str();
  const mod = deserializeModuleBytes(
    Buffer.from(json === undefined ? header : json(header), "utf8"),
  );
  const functions: IrFunction[] = [];
  const total = r.length();
  for (let index = 0; index < total; index++) {
    const stored = r.byte();
    let fn: IrFunction;
    if (stored === FUNCTION_BINARY) fn = decodeIrFunction(r);
    else if (stored === FUNCTION_JSON) {
      const text = r.str();
      fn = deserializeFunction(json === undefined ? text : json(text));
    } else throw new Error("a function is stored in a form this compiler does not read");
    if (relocate !== undefined) relocate(fn);
    functions.push(fn);
  }
  mod.functions = functions;
  return mod;
}
