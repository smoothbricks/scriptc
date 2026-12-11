import { KIND } from "./kinds.ts";

export type V = number | string | Uint8Array | readonly V[];

export interface R {
  readonly [attr: string]: V | undefined;
}

export function size(v: V): number {
  return typeof v === "number" ? 8 : typeof v === "string" ? v.length : v.length;
}

export function sizeDirect(v: V): number {
  return typeof v === "number" ? 8 : v.length;
}

export const pick = (r: R, k: string): V | undefined => r[k];

class Bad extends Error {}
const B = new Bad("x");
export const bad = (): Bad => B;

export const T: Readonly<Record<"x" | "y", number>> = { x: KIND.a, y: KIND.b };

function describe(v: V | undefined): string {
  if (v === undefined) return "undef";
  if (typeof v === "number") return `n:${v}`;
  if (typeof v === "string") return `s:${v}:${size(v)}:${sizeDirect(v)}`;
  if (v instanceof Uint8Array) return `b:${size(v)}:${sizeDirect(v)}`;
  return `a:${size(v)}:${sizeDirect(v)}:[${v.map((el) => describe(el)).join(",")}]`;
}

const rec: R = {
  num: 42,
  str: "hello",
  bin: new Uint8Array([1, 2, 3]),
  arr: [7, "ok", new Uint8Array([9, 8]), [1, "deep"]],
};

console.log(describe(pick(rec, "num")));
console.log(describe(pick(rec, "str")));
console.log(describe(pick(rec, "bin")));
console.log(describe(pick(rec, "arr")));
console.log(describe(pick(rec, "missing")));

const err1 = bad();
const err2 = bad();
console.log(err1.message, err1 instanceof Bad, err1 instanceof Error, err1 === err2);
console.log(T.x, T.y, Object.keys(T).join(","));
