"use strict";

function run(label, fn) {
  try {
    console.log(label, "ok", fn());
  } catch (e) {
    console.log(label, e.constructor.name, e.message);
  }
}

// 1. Offset validation runs before length coercion (ECMA-262 order).
const ab16 = new ArrayBuffer(16);
new Uint8Array(ab16).set([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
]);

run("bad-align-bigint-len", () => new Int32Array(ab16, 3, 1n).length);
run("neg-off-bigint-len", () => new Int32Array(ab16, -4, 1n).length);
run("good-off-bigint-len", () => new Int32Array(ab16, 4, 1n).length);

const trace = [];
const sideEffectLen = {
  valueOf() {
    trace.push("len");
    return 1;
  },
};
run("bad-off-skips-len", () => new Int32Array(ab16, 2, sideEffectLen).length);
run("good-off-reads-len", () => new Int32Array(ab16, 4, sideEffectLen).length);
console.log("trace", trace.join(","));

// 2. Width 1, 2, 4, 8 edge offsets (-0, -0.5, NaN, fractional, 2^53-1, 2^53, Inf).
run("u8-neg0", () => new Uint8Array(ab16, -0).length);
run("u8-neg0.5", () => new Uint8Array(ab16, -0.5).length);
run("u8-nan", () => new Uint8Array(ab16, NaN).length);
run("i16-frac", () => new Int16Array(ab16, 2.9).length);
run("i16-misalign", () => new Int16Array(ab16, 1.9).length);
run("i32-frac-ok", () => new Int32Array(ab16, 4.9).length);
run("i32-frac-oob", () => new Int32Array(ab16, 20.5).length);
run("i32-end", () => new Int32Array(ab16, 16.5).length);
run("f64-ok", () => new Float64Array(ab16, 8).length);
run("f64-misalign", () => new Float64Array(ab16, 4).length);
run("f64-max-safe-misalign", () => new Float64Array(ab16, 9007199254740988).length);
run("f64-over-max-safe", () => new Float64Array(ab16, 9007199254740992).length);
run("u8-inf", () => new Uint8Array(ab16, Infinity).length);
run("u8-neg-inf", () => new Uint8Array(ab16, -Infinity).length);
run("f64-max-len", () => new Float64Array(ab16, 0, 9007199254740991).length);

// 3. Width-8 BigInt64Array / BigUint64Array under SCR_JS_OBJECT_MODEL.
const bi64 = new BigInt64Array(ab16, 8, 1);
bi64[0] = -42n;
const bu64 = new BigUint64Array(ab16, 0, 2);
console.log("bigint64", bi64.byteOffset, bi64.length, bi64[0], bu64[1]);
run("bi64-misalign", () => new BigInt64Array(ab16, 4).length);
run("bu64-misalign-max-safe", () => new BigUint64Array(ab16, 9007199254740991).length);

// 4. Unaligned backing byteLength: omitted length vs explicit length.
const ab10 = new ArrayBuffer(10);
run("ab10-u8", () => new Uint8Array(ab10).length);
run("ab10-i16", () => new Int16Array(ab10, 2).length);
run("ab10-i32-omit", () => new Int32Array(ab10).length);
run("ab10-f64-omit", () => new Float64Array(ab10).length);
run("ab10-bi64-omit", () => new BigInt64Array(ab10).length);
run("ab10-i32-explicit", () => new Int32Array(ab10, 4, 1).length);
run("ab10-i32-explicit-oob", () => new Int32Array(ab10, 4, 2).length);
run("ab10-bu64-explicit", () => new BigUint64Array(ab10, 0, 1).length);

// 5. DataView edge cases.
run("dv-neg0.5", () => new DataView(ab16, -0.5).byteLength);
run("dv-nan", () => new DataView(ab16, NaN, NaN).byteLength);
run("dv-oob-off", () => new DataView(ab16, 17).byteLength);
run("dv-oob-len", () => new DataView(ab16, 4, 13).byteLength);
run("dv-max-len", () => new DataView(ab16, 4, 9007199254740991).byteLength);

// 6. Resizable ArrayBuffer tracking & fixed views under SCR_JS_OBJECT_MODEL.
const rab = new ArrayBuffer(10, { maxByteLength: 24 });
const trackI32 = new Int32Array(rab);
const trackBu64 = new BigUint64Array(rab);
const fixedI32 = new Int32Array(rab, 4, 1);
const trackDv = new DataView(rab, 2);
console.log(
  "rab-init",
  trackI32.length,
  trackBu64.length,
  fixedI32.length,
  trackDv.byteLength,
);
rab.resize(24);
console.log(
  "rab-grow",
  trackI32.length,
  trackBu64.length,
  fixedI32.length,
  trackDv.byteLength,
);
rab.resize(6);
console.log(
  "rab-shrink-6",
  trackI32.length,
  trackBu64.length,
  fixedI32.length,
  trackDv.byteLength,
);
rab.resize(1);
console.log("rab-shrink-1", trackI32.length, trackBu64.length, fixedI32.length);
try {
  console.log("rab-dv-oob", trackDv.byteLength);
} catch (e) {
  console.log("rab-dv-oob", e.constructor.name);
}
rab.resize(12);
console.log(
  "rab-regrow",
  trackI32.length,
  trackBu64.length,
  fixedI32.length,
  trackDv.byteLength,
);

// 7. Detached ArrayBuffer: offset alignment checked before detached TypeError.
const det = new ArrayBuffer(16);
det.transfer();
run("det-misalign", () => new Int32Array(det, 3).length);
run("det-aligned", () => new Int32Array(det, 0, 1).length);
run("det-dv", () => new DataView(det, 0, 1).byteLength);
