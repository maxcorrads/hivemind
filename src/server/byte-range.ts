/** Inclusive byte offsets of one range of a file. */
export type ByteRange = { start: number; end: number };

/**
 * One `bytes=` range of a file of `size` bytes (RFC 9110 §14.1.2), so Safari and WebKit can play a video.
 * `null` sends the whole file: no header, another unit, several ranges, an invalid one or an empty file
 * (uploads refuse those today), as the RFC allows.
 * `"unsatisfiable"` is a 416: the range starts at or past the end.
 */
export function parseByteRange(header: string | null | undefined, size: number): ByteRange | null | "unsatisfiable" {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!match || size === 0) return null;
  const [, first = "", last = ""] = match;
  if (!first && !last) return null;
  if (!first) {
    const length = Number(last);
    if (length === 0) return "unsatisfiable";
    return { start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(first);
  if (!Number.isSafeInteger(start) || start >= size) return "unsatisfiable";
  const end = last ? Math.min(Number(last), size - 1) : size - 1;
  return end < start ? null : { start, end };
}
