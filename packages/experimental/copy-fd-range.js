import { readSync, writeSync } from "node:fs";

export function copyFdRange(inFd, inOffset, outFd, length) {
  if (!Number.isInteger(inFd) || inFd < 0 || inFd > 2147483647)
    throw new RangeError(`The value of "fd" is out of range. Received ${inFd}`);
  if (!Number.isInteger(inOffset) || inOffset < 0 || inOffset > 9007199254740991)
    throw new RangeError(`The value of "inOffset" is out of range. Received ${inOffset}`);
  if (!Number.isInteger(outFd) || outFd < 0 || outFd > 2147483647)
    throw new RangeError(`The value of "fd" is out of range. Received ${outFd}`);
  if (!Number.isInteger(length) || length < 0 || length > 9007199254740991)
    throw new RangeError(`The value of "length" is out of range. Received ${length}`);
  if (length === 0) return 0;
  const buf = new Uint8Array(Math.min(length, 65536));
  let pos = inOffset;
  let remaining = length;
  let total = 0;
  while (remaining > 0) {
    const want = Math.min(remaining, buf.length);
    const got = readSync(inFd, buf, 0, want, pos);
    if (got === 0) break;
    let at = 0;
    while (at < got) {
      at += writeSync(outFd, buf, at, got - at);
    }
    pos += got;
    total += got;
    remaining -= got;
  }
  return total;
}
