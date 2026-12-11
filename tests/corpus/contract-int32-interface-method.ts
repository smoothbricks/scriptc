// Int32 result contracts on interface methods: every class method reachable
// through the interface's closed-world dispatch is checked to return an Int32,
// and calls through the interface produce an Int32 directly without `| 0`.
import type { Int32 } from "@scriptc/types";

export interface Writer {
  write(buf: Uint8Array): Int32;
}

export interface TaggedWriter extends Writer {
  tag(): string;
}

class TotalWriter implements Writer {
  total: Int32 = 0;
  write(buf: Uint8Array): Int32 {
    this.total = (this.total + buf.length) | 0;
    return this.total;
  }
}

// Return type written as plain `number`: the interface contract still checks it.
class ByteCountWriter implements Writer {
  write(buf: Uint8Array): number {
    return buf.length | 0;
  }
}

class BaseWriter implements TaggedWriter {
  write(buf: Uint8Array): number {
    return (buf.length * 2) | 0;
  }
  tag(): string {
    return "base";
  }
}

class OffsetWriter extends BaseWriter {
  private readonly bias: Int32;
  constructor(bias: Int32) {
    super();
    this.bias = bias;
  }
  override write(buf: Uint8Array): number {
    return (buf.length + this.bias) | 0;
  }
  override tag(): string {
    return "offset";
  }
}

class Runner {
  private readonly sink: Writer;
  constructor(sink: Writer) {
    this.sink = sink;
  }
  run(buf: Uint8Array): Int32 {
    const status: Int32 = this.sink.write(buf);
    return status;
  }
}

function invoke(w: Writer, buf: Uint8Array): Int32 {
  const status: Int32 = w.write(buf);
  return status;
}

function invokeTagged(w: TaggedWriter, buf: Uint8Array): Int32 {
  const n: Int32 = w.write(buf);
  return (n + w.tag().length) | 0;
}

function sumAll(writers: Writer[], buf: Uint8Array): Int32 {
  let acc: Int32 = 0;
  for (const w of writers) {
    const n: Int32 = w.write(buf);
    acc = (acc + n) | 0;
  }
  return acc;
}

const sample = new Uint8Array([1, 2, 3, 4]);
const total = new TotalWriter();
const count = new ByteCountWriter();
const base = new BaseWriter();
const offset = new OffsetWriter(10);

console.log("direct", invoke(total, sample), invoke(total, sample), invoke(count, sample));
console.log("sub", invoke(base, sample), invoke(offset, sample));
console.log("tagged", invokeTagged(base, sample), invokeTagged(offset, sample));
console.log("runner", new Runner(count).run(sample), new Runner(offset).run(sample));
console.log("all", sumAll([total, count, base, offset], sample));
