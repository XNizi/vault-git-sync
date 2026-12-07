import { diff3Merge } from "node-diff3";
import { tryDecodeUtf8, utf8 } from "./bytes";

/** Text = valid UTF-8 without NUL bytes. Decided by content, never by file extension. */
export function decodeText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  return tryDecodeUtf8(bytes);
}

/** Split into lines that keep their own line endings, so joining restores the exact text. */
export function splitLinesKeepEnds(text: string): string[] {
  if (text === "") return [];
  // No regex lookbehind: unsupported on iOS before 16.4 (Obsidian plugin guidelines)
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

export type MergeOutcome = { clean: true; bytes: Uint8Array } | { clean: false };

/**
 * Line-based 3-way merge. Clean only when the two sides changed different regions.
 * Anything overlapping (or binary input) is reported as not clean, and the caller
 * keeps both versions instead.
 */
export function merge3(base: Uint8Array, local: Uint8Array, remote: Uint8Array): MergeOutcome {
  const b = decodeText(base);
  const l = decodeText(local);
  const r = decodeText(remote);
  if (b === null || l === null || r === null) return { clean: false };

  const regions = diff3Merge(splitLinesKeepEnds(l), splitLinesKeepEnds(b), splitLinesKeepEnds(r), {
    excludeFalseConflicts: true,
  });
  const out: string[] = [];
  for (const region of regions) {
    if ("ok" in region && region.ok) out.push(...region.ok);
    else return { clean: false };
  }
  return { clean: true, bytes: utf8(out.join("")) };
}
