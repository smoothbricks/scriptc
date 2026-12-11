import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

function loadOverlayForSourceText(): Map<string, string> | null {
  const overlayPath = process.env["SCRIPTC_SOURCE_OVERLAY"];
  if (!overlayPath) return null;
  const map = new Map<string, string>();
  try {
    const raw = JSON.parse(readFileSync(overlayPath, "utf8")) as unknown;
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v !== "string") continue;
        const resolved = resolve(k);
        map.set(resolved, v);
        try {
          const real = realpathSync(resolved);
          if (real !== resolved) map.set(real, v);
        } catch {
          // Virtual-only path; resolved key suffices.
        }
      }
    }
  } catch {
    return null;
  }
  return map;
}

/**
 * The text of a source file a lowered program's locations name, for the frame
 * positions and line tables a build from that program emits.
 *
 * A lowered program written by `--emit-lowered` carries its source texts, so
 * this loader never runs for it. An IR artifact does not: it records the file
 * names and offsets alone. A build from one reads the files those locations
 * name, once each, so its frames keep the positions a build from the same
 * sources records. A file that is no longer there answers undefined, and the
 * frame keeps the position-less form it has without sources.
 */
export function sourceTextLoader(): (file: string) => string | undefined {
  const loaded = new Map<string, string | undefined>();
  const overlay = loadOverlayForSourceText();
  return (file) => {
    if (loaded.has(file)) return loaded.get(file);
    let text: string | undefined;
    if (overlay !== null) {
      const resolved = resolve(file);
      text = overlay.get(resolved);
      if (text === undefined) {
        try {
          text = overlay.get(realpathSync(resolved));
        } catch {
          text = undefined;
        }
      }
    }
    if (text === undefined) {
      try {
        text = readFileSync(file, "utf8");
      } catch {
        text = undefined;
      }
    }
    loaded.set(file, text);
    return text;
  };
}
