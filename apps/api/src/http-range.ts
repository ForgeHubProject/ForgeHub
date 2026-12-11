// HTTP byte ranges (RFC 9110 §14), for the routes that can seek into what they
// serve: the Git LFS download and /rawblob for a file kept in Git LFS.

/** Bytes `start` to `end` of a file, both included, as a `Range` names them. */
export type ByteRange = { start: number; end: number };

/**
 * A single `bytes=` range, as git-lfs sends to resume a download and a browser
 * or `curl -C -` sends to resume one of its own. null means the whole file: no
 * range, or one this doesn't serve (several at once, another unit), which a
 * server may ignore.
 */
export function parseRange(header: string | undefined, size: number): ByteRange | "unsatisfiable" | null {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    // The last N bytes.
    const n = Number(m[2]);
    if (n === 0) return "unsatisfiable";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "unsatisfiable";
  return { start, end };
}

/**
 * Whether a `Range` still applies under the request's `If-Range` (RFC 9110
 * §13.1.5): yes with none, and otherwise only when it names `etag` exactly. A
 * client resuming a download sends the ETag it started with, so a file that
 * changed since comes back whole instead of as a piece of the new one spliced
 * onto the old. A date never matches, since these routes send no Last-Modified
 * to compare it with, and neither does a weak tag, which can't vouch for bytes.
 */
export function ifRangeHolds(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return true;
  const value = (Array.isArray(header) ? header.join(",") : header).trim();
  return value === etag;
}
