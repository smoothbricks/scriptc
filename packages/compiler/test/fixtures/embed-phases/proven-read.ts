// A kept export whose element read a caller's facts prove in bounds.
function provenRead(bytes: Uint8Array, index: number): number {
  return bytes[index]!;
}

export { provenRead };
