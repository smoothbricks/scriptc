import { readSync } from "node:fs";

export function preadSync(fd, buffer, offset, length, position) {
  if (!Number.isInteger(fd) || fd < 0 || fd > 2147483647)
    throw new RangeError(`The value of "fd" is out of range. Received ${fd}`);
  if (!(buffer instanceof Uint8Array))
    throw new TypeError(`The "buffer" argument must be an instance of Uint8Array`);
  if (!Number.isInteger(offset) || offset < 0 || offset > buffer.byteLength)
    throw new RangeError(`The value of "offset" is out of range. Received ${offset}`);
  if (!Number.isInteger(length) || length < 0 || offset + length > buffer.byteLength)
    throw new RangeError(`The value of "length" is out of range. Received ${length}`);
  if (!Number.isInteger(position) || position < 0 || position > 9007199254740991)
    throw new RangeError(`The value of "position" is out of range. Received ${position}`);
  if (length === 0) return 0;
  return readSync(fd, buffer, offset, length, position);
}
