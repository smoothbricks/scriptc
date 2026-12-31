import type { IrWrittenSource, SrcLoc } from "../ir/ir.js";

export interface SourcePosition {
  file: string;
  line: number;
  column: number;
}

/** Plain-data read-only snapshot of prewarmed `SourceLocations` (zero closures,
 * safe for `scr_pin` across worker threads). */
export interface SourceLocationsSnapshot {
  readonly sources: ReadonlyMap<string, string>;
  readonly starts: ReadonlyMap<string, number[] | null>;
  readonly loaded: ReadonlyMap<string, string | null>;
  readonly written: ReadonlyMap<string, IrWrittenSource>;
}

/** The UTF-16 offsets at which each line of `text` starts. */
function lineStarts(text: string): number[] {
  const starts = [0];
  // Fast path: pure LF text (the common case) uses native indexOf/memchr
  // instead of per-character JS loops.
  if (text.indexOf("\r") < 0 && text.indexOf("\u2028") < 0 && text.indexOf("\u2029") < 0) {
    let pos = text.indexOf("\n");
    while (pos >= 0) {
      const next = pos + 1;
      starts.push(next);
      pos = text.indexOf("\n", next);
    }
    return starts;
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13 && text.charCodeAt(i + 1) === 10) i++;
    if (ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029) starts.push(i + 1);
  }
  return starts;
}

/** `pos`, an offset of the rewritten text, as an offset of the text as
 * written (IrWrittenSource.edits). A position inside rewritten text maps to
 * the edge of the written range it replaced: its start for the start of a
 * span, its end for the end of one, so a span holding a rewrite holds what
 * it replaced. */
export function writtenOffset(edits: readonly number[], pos: number, end: boolean): number {
  // Rewritten minus written length of the edits before `pos`.
  let shift = 0;
  for (let i = 0; i < edits.length; i += 3) {
    const start = edits[i]!;
    const stop = edits[i + 1]!;
    const from = start + shift;
    const to = from + edits[i + 2]!;
    if (end ? pos <= from : pos < from) break;
    if (end ? pos <= to : pos < to) return end ? stop : start;
    shift += to - from - (stop - start);
  }
  return pos - shift;
}

/** Resolve IR's UTF-16 offsets against the exact sources used by the frontend.
 * A build from a lowered program that carries no text for a file (an IR
 * artifact) reads the file a location names, through `load`, the first time a
 * position asks for it. A file the module was lowered from in a rewritten
 * form (`written`, IrModule.writtenSources) answers in the text as written:
 * its text, spans and positions are those of the file a person or another
 * tool reads. */
export class SourceLocations {
  /** null: the file has no text, so its locations have no position. Built on
   * a file's first position. */
  private readonly starts = new Map<string, number[] | null>();
  /** null: `load` returned no text for the file. Cached on first read so both
   * `text` and `position` read an on-disk source at most once. */
  private readonly loaded = new Map<string, string | null>();
  private readonly written = new Map<string, IrWrittenSource>();

  constructor(
    private readonly sources: ReadonlyMap<string, string>,
    private readonly load: ((file: string) => string | undefined) | undefined = undefined,
    written: readonly IrWrittenSource[] = [],
  ) {
    for (const source of written) this.written.set(source.file, source);
  }

  /** Visit each carried file with the text its spans refer to. */
  forEachFile(visit: (file: string, text: string) => void): void {
    for (const [file, text] of this.sources) visit(file, this.written.get(file)?.text ?? text);
    for (const [file, source] of this.written)
      if (!this.sources.has(file)) visit(file, source.text);
  }

  /** The text `file`'s spans (span) are offsets of. */
  text(file: string): string | undefined {
    const carried = this.written.get(file)?.text ?? this.sources.get(file);
    if (carried !== undefined) return carried;
    if (this.load === undefined) return undefined;
    let text = this.loaded.get(file);
    if (text === undefined) {
      text = this.load(file) ?? null;
      this.loaded.set(file, text);
    }
    return text ?? undefined;
  }

  /** `loc` as offsets of its file as written. */
  span(loc: SrcLoc): SrcLoc {
    const edits = this.written.get(loc.file)?.edits;
    if (edits === undefined || loc.start < 0) return loc;
    return {
      file: loc.file,
      start: writtenOffset(edits, loc.start, false),
      end: writtenOffset(edits, loc.end, true),
    };
  }

  /** Precomputes line-start tables for `files` so forked workers and later
   * replays share them via copy-on-write without recomputing `lineStarts`. */
  prewarm(files: Iterable<string>): void {
    for (const file of files) if (file !== "") this.startsOf(file);
  }

  /** Returns a plain-data worker snapshot sharing the prewarmed `sources`,
   * `starts`, `loaded`, and `written` tables with zero closures (safe for
   * `scr_pin` and concurrent worker reads). */
  snapshotForWorkers(): SourceLocationsSnapshot {
    return {
      sources: this.sources,
      starts: this.starts,
      loaded: this.loaded,
      written: this.written,
    };
  }

  /** Reconstructs a worker-local `SourceLocations` from a pinned snapshot,
   * sharing prewarmed `number[]` line-start arrays by pointer while keeping
   * the worker's `starts` map isolated. */
  static fromWorkerSnapshot(snap: SourceLocationsSnapshot): SourceLocations {
    const copy = new SourceLocations(snap.sources, undefined);
    for (const [k, v] of snap.starts) copy.starts.set(k, v);
    for (const [k, v] of snap.loaded) copy.loaded.set(k, v);
    for (const [k, v] of snap.written) copy.written.set(k, v);
    return copy;
  }

  private startsOf(file: string): number[] | null {
    let starts = this.starts.get(file);
    if (starts === undefined) {
      const text = this.text(file);
      starts = text === undefined ? null : lineStarts(text);
      this.starts.set(file, starts);
    }
    return starts;
  }

  position(loc: SrcLoc): SourcePosition | null {
    if (loc.start < 0) return null;
    const starts = this.startsOf(loc.file);
    if (starts === null) return null;
    const edits = this.written.get(loc.file)?.edits;
    const start = edits === undefined ? loc.start : writtenOffset(edits, loc.start, false);
    let lo = 0,
      hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (starts[mid]! <= start) lo = mid;
      else hi = mid - 1;
    }
    return { file: loc.file, line: lo + 1, column: start - starts[lo]! + 1 };
  }
}
