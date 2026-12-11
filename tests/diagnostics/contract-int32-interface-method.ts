// Int32 result contracts on interface methods refuse implementers that violate
// Int32 (including subclass overrides) and refuse open/non-class implementers
// whose return values scriptc cannot verify.
import type { Int32 } from "@scriptc/types";

interface BadImplWriter {
  write(buf: Uint8Array): Int32;
}

class FractionalWriter implements BadImplWriter {
  write(buf: Uint8Array): number {
    return buf.length + 0.5;
  }
}

interface SubOverrideWriter {
  write(buf: Uint8Array): Int32;
}

class GoodBase implements SubOverrideWriter {
  write(buf: Uint8Array): number {
    return buf.length | 0;
  }
}

class BadDerived extends GoodBase {
  override write(buf: Uint8Array): number {
    return buf.length / 2;
  }
}

interface LiteralOnlyWriter {
  write(buf: Uint8Array): Int32;
}

interface DynamicWriter {
  write(buf: Uint8Array): Int32;
}

class OkDynamic implements DynamicWriter {
  write(buf: Uint8Array): Int32 {
    return buf.length | 0;
  }
}

function callBad(w: BadImplWriter, b: Uint8Array): Int32 {
  return w.write(b);
}

function callSub(w: SubOverrideWriter, b: Uint8Array): Int32 {
  return w.write(b);
}

function callLit(w: LiteralOnlyWriter, b: Uint8Array): Int32 {
  return w.write(b);
}

function callDyn(w: DynamicWriter, b: Uint8Array): Int32 {
  return w.write(b);
}

const b = new Uint8Array([1, 2, 3]);
const raw: unknown = JSON.parse("{}");
console.log(
  callBad(new FractionalWriter(), b),
  callSub(new BadDerived(), b),
  callLit({ write(x: Uint8Array): number { return x.length | 0; } }, b),
  callDyn(new OkDynamic(), b),
  callDyn(raw as DynamicWriter, b),
);
