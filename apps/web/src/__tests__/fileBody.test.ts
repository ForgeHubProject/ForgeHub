import { describe, expect, it } from "vitest";
import { EDITABLE_BYTES, fileBody, fileEdits } from "../lib/fileBody";

const figcraft = { ext: ".figcraft", handlerId: "figcraft", semanticDiffs: true };

describe("fileBody: what a file page draws", () => {
  it("lets a renderer draw the files it draws", () => {
    expect(fileBody({ semantic: true, manifestSettled: true, meta: undefined })).toBe("renderer");
  });

  it("waits for the manifest and the blob's facts before choosing", () => {
    expect(fileBody({ semantic: false, manifestSettled: false, meta: { binary: false, format: null } })).toBe("pending");
    expect(fileBody({ semantic: false, manifestSettled: true, meta: undefined })).toBe("pending");
  });

  it("shows text files as text, and falls back to text when the facts can't be had", () => {
    expect(fileBody({ semantic: false, manifestSettled: true, meta: { binary: false, format: null } })).toBe("text");
    expect(fileBody({ semantic: false, manifestSettled: true, meta: null })).toBe("text");
  });

  it("never decodes a binary file as text", () => {
    expect(fileBody({ semantic: false, manifestSettled: true, meta: { binary: true, format: null } })).toBe("binary");
  });

  it("says so when a file's Git LFS object isn't on the server, whatever would draw it", () => {
    const lfs = { oid: "a".repeat(64), size: 1234, stored: false };
    expect(fileBody({ semantic: true, manifestSettled: true, meta: { binary: false, format: null, lfs } })).toBe("lfs-missing");
    expect(fileBody({ semantic: false, manifestSettled: true, meta: { binary: false, format: null, lfs } })).toBe("lfs-missing");
    // Stored: the object is the file, drawn like any other.
    const stored = { ...lfs, stored: true };
    expect(fileBody({ semantic: true, manifestSettled: true, meta: { binary: true, format: null, lfs: stored } })).toBe("renderer");
    expect(fileBody({ semantic: false, manifestSettled: true, meta: { binary: true, format: null, lfs: stored } })).toBe("binary");
  });

  it("shows a binary design file's latest change when its diffs are semantic", () => {
    expect(fileBody({ semantic: false, manifestSettled: true, meta: { binary: true, format: figcraft } })).toBe("latest-change");
    // Not opted in to .forge/formats: nothing semantic to show, so a download.
    expect(
      fileBody({ semantic: false, manifestSettled: true, meta: { binary: true, format: { ...figcraft, semanticDiffs: false } } }),
    ).toBe("binary");
  });
});

describe("fileEdits: what the file page offers to change", () => {
  const text = { binary: false, size: 100, lfs: null };
  const binary = { binary: true, size: 5_000_000, lfs: null };
  const stored = { oid: "a".repeat(64), size: 5_000_000, stored: true };

  it("offers Edit for text and Upload a new version for binaries, to people who may write", () => {
    expect(fileEdits(true, text)).toEqual({ edit: true, replace: false });
    expect(fileEdits(true, binary)).toEqual({ edit: false, replace: true });
    expect(fileEdits(false, text)).toEqual({ edit: false, replace: false });
    expect(fileEdits(true, undefined)).toEqual({ edit: false, replace: false });
    expect(fileEdits(true, { ...text, size: EDITABLE_BYTES + 1 })).toEqual({ edit: false, replace: false });
  });

  it("offers the same for a file stored with Git LFS (#344), but nothing while its object is missing", () => {
    expect(fileEdits(true, { ...binary, lfs: stored })).toEqual({ edit: false, replace: true });
    expect(fileEdits(true, { ...text, lfs: { ...stored, size: 100 } })).toEqual({ edit: true, replace: false });
    expect(fileEdits(true, { ...binary, lfs: { ...stored, stored: false } })).toEqual({ edit: false, replace: false });
  });
});
