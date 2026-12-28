import type { BlobMeta } from "../api";

/**
 * What a file page draws under its header.
 *
 * - "pending": the facts that decide it are still loading.
 * - "renderer": a format renderer draws the file (a model, a notebook).
 * - "text": the file's text, by the static viewers (code, markdown).
 * - "latest-change": a binary file whose format has semantic diffs, but whose
 *   renderer draws diffs only (a .figcraft design): there is no text to show,
 *   so the page shows what its latest commit changed.
 * - "binary": any other binary file: its size and a download, never its bytes
 *   decoded as text.
 * - "lfs-missing": a file stored with Git LFS whose object isn't on the server:
 *   there is nothing to draw, only the pointer, so the page says so.
 */
export type FileBody = "pending" | "renderer" | "text" | "latest-change" | "binary" | "lfs-missing";

/**
 * `meta` is the blob's facts: undefined while they load, null when they could
 * not be had (the page then shows text, as it did before it knew).
 */
export function fileBody(f: {
  semantic: boolean;
  manifestSettled: boolean;
  meta: Pick<BlobMeta, "binary" | "format" | "lfs"> | null | undefined;
}): FileBody {
  if (f.meta?.lfs && !f.meta.lfs.stored) return "lfs-missing";
  if (f.semantic) return "renderer";
  if (!f.manifestSettled || f.meta === undefined) return "pending";
  if (f.meta?.binary) return f.meta.format?.semanticDiffs ? "latest-change" : "binary";
  return "text";
}

/** Text files up to this size open in the web editor. */
export const EDITABLE_BYTES = 2 * 1024 * 1024;

/**
 * What the file page offers someone who may write to the repository: Edit for
 * a text file small enough for the editor, Upload a new version for a binary
 * file. A file stored with Git LFS is changed like any other, because the web
 * commit stores the new bytes in LFS again (#344), but not while its object is
 * missing from the server: there is nothing to edit.
 */
export function fileEdits(
  canEdit: boolean,
  meta: Pick<BlobMeta, "binary" | "size" | "lfs"> | null | undefined,
): { edit: boolean; replace: boolean } {
  if (!canEdit || !meta || (meta.lfs && !meta.lfs.stored)) return { edit: false, replace: false };
  return { edit: !meta.binary && meta.size <= EDITABLE_BYTES, replace: meta.binary };
}
