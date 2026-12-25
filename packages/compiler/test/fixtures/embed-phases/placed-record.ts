// A kept export whose record the code generator keeps in the frame, unless
// a caller's facts place it on the heap.
interface Point {
  x: number;
  y: number;
}

function placedRecord(a: number, b: number): number {
  const point: Point = { x: a, y: b };
  return point.x * point.y;
}

export { placedRecord };
