import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { open, readFile } from "node:fs/promises";
import type { Readable } from "node:stream";
import { bareRepoPathFromKey, lfsObjectPath } from "../git-storage.js";
import { handlerMaxBytes } from "../fhr/limits.js";
import {
  blobSizeAtCommit,
  openBlobStream,
  readBlobByOid,
  statBlob,
  type BlobReadResult,
  type BlobStat,
} from "../git-utils.js";
import type { ByteRange } from "../http-range.js";
import { lfsEnabled } from "./settings.js";
import { LFS_POINTER_MAX_BYTES, couldBeLfsPointer, heldLfsSize, parseLfsPointer, type LfsPointer } from "./pointers.js";

// A repository's files as a person means them (#305 PR 3): a file kept in Git
// LFS is the object its pointer names, not the 130-byte pointer git holds. The
// file page, raw downloads, diffs, previews and conversions all read through
// here, so each sees the model rather than the pointer.
//
// A pointer is followed only to an object this repository links (it was pushed
// here, see heldLfsSize). One naming an object the repository doesn't have is
// "lfs-missing", never another repository's copy: knowing a hash isn't access.
// With LFS turned off (FORGEHUB_LFS=off) pointers are plain files again.

/** The repository whose files are read: its id gates LFS objects, its storage holds git's. */
export type RepoFiles = { id: string; storageKey: string };

/** What's at `<commit>:<path>`, seen through an LFS pointer. */
export type FileStat =
  /**
   * The file's bytes are here: in git (`lfs: false`, `oid` is the blob's), or
   * in the LFS store (`lfs: true`, `oid` is the object's SHA-256). `size` is
   * the file's own either way, never the pointer's.
   */
  | { kind: "blob"; oid: string; size: number; lfs: boolean }
  /** A pointer whose object this repository doesn't have (never uploaded, or pushed to another one). */
  | { kind: "lfs-missing"; oid: string; size: number }
  | Exclude<BlobStat, { kind: "blob" }>;

/** A file's bytes, or why there are none. */
export type FileRead = BlobReadResult | { kind: "lfs-missing"; oid: string; size: number };

/** The JSON an endpoint answers (with 404) for a file whose LFS object isn't here. */
export function lfsMissingBody(file: { oid: string; size: number }, path?: string) {
  return {
    error: "This file is stored with Git LFS, and its object isn't on this server.",
    code: "lfs-object-missing",
    ...(path !== undefined ? { path } : {}),
    lfs: { oid: file.oid, size: file.size },
  };
}

async function pointerAt(storageKey: string, blob: { oid: string; size: number }): Promise<LfsPointer | null> {
  if (!lfsEnabled() || !couldBeLfsPointer(blob.size)) return null;
  const bytes = await readBlobByOid(storageKey, blob.oid, LFS_POINTER_MAX_BYTES);
  return bytes ? parseLfsPointer(bytes) : null;
}

/** statBlob, through an LFS pointer: one more small read for a blob that could be one. */
export async function statFile(repo: RepoFiles, commitIsh: string, path: string): Promise<FileStat> {
  const stat = await statBlob(repo.storageKey, commitIsh, path);
  if (stat.kind !== "blob") return stat;
  const pointer = await pointerAt(repo.storageKey, stat);
  if (!pointer) return { ...stat, lfs: false };
  const held = await heldLfsSize(repo.id, pointer.oid);
  return held === pointer.size
    ? { kind: "blob", oid: pointer.oid, size: pointer.size, lfs: true }
    : { kind: "lfs-missing", ...pointer };
}

/**
 * The bytes `stat` describes, up to `maxBytes`: by default the handler limit
 * (fhr/limits.ts), since whole buffers are for diffs and handlers.
 */
export async function readStatBytes(repo: RepoFiles, stat: FileStat, maxBytes = handlerMaxBytes()): Promise<FileRead> {
  switch (stat.kind) {
    case "missing":
    case "not-blob":
      return { kind: stat.kind };
    case "invalid":
    case "lfs-missing":
      return stat;
    case "error":
      return { kind: "error" };
  }
  if (stat.size > maxBytes) return { kind: "too-large", size: stat.size };
  if (stat.lfs) {
    try {
      return { kind: "ok", buf: await readFile(lfsObjectPath(stat.oid)) };
    } catch {
      return { kind: "error" };
    }
  }
  const buf = await readBlobByOid(repo.storageKey, stat.oid, maxBytes);
  return buf ? { kind: "ok", buf } : { kind: "error" };
}

/** readBlobAsBuffer, through an LFS pointer. */
export async function readFileBytes(
  repo: RepoFiles,
  commitIsh: string,
  path: string,
  maxBytes = handlerMaxBytes(),
): Promise<FileRead> {
  return readStatBytes(repo, await statFile(repo, commitIsh, path), maxBytes);
}

/**
 * The file's size as a reader sees it (an LFS object's own), or null when no
 * file is there. Throws when git fails, a commit that doesn't resolve included
 * (blobSizeAtCommit): an unknown size is never reported as none.
 */
export async function fileSize(repo: RepoFiles, commitIsh: string, path: string): Promise<number | null> {
  const size = await blobSizeAtCommit(repo.storageKey, commitIsh, path);
  if (size === null || !lfsEnabled() || !couldBeLfsPointer(size)) return size;
  const stat = await statFile(repo, commitIsh, path);
  return stat.kind === "blob" || stat.kind === "lfs-missing" ? stat.size : size;
}

/** Up to the first `n` bytes of the file `stat` describes (git's binary test reads 8000). */
export async function headBytes(repo: RepoFiles, stat: { oid: string; lfs: boolean }, n: number): Promise<Buffer> {
  if (stat.lfs) {
    const file = await open(lfsObjectPath(stat.oid), "r");
    try {
      const buf = Buffer.alloc(n);
      const { bytesRead } = await file.read(buf, 0, n, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  }
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["--git-dir", bareRepoPathFromKey(repo.storageKey), "cat-file", "blob", stat.oid], {
      cwd: bareRepoPathFromKey(repo.storageKey),
    });
    const chunks: Buffer[] = [];
    let seen = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      child.kill();
      resolve(Buffer.concat(chunks).subarray(0, n));
    };
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      seen += chunk.length;
      if (seen >= n) finish();
    });
    child.stderr.resume();
    child.on("error", (e) => { if (!done) { done = true; reject(e); } });
    child.on("close", (code) => {
      if (done) return;
      if (code !== 0) { done = true; return reject(new Error(`git cat-file exited with ${code}`)); }
      finish();
    });
  });
}

/**
 * The file's bytes as a stream, from git or the LFS store. `onFailure` fires
 * when the read fails partway (see openBlobStream for why that's out of band);
 * `stop` ends it early, for a client that's gone.
 *
 * `range` is only for a file in the LFS store, which sits on disk whole and can
 * be read from any offset. git keeps a blob compressed, so a range of one would
 * mean reading it from the start and throwing away everything before the range.
 */
export function openFileStream(
  repo: RepoFiles,
  stat: { oid: string; lfs: boolean },
  onFailure: (reason: Error) => void,
  range?: ByteRange,
): { stream: Readable; stop: () => void } {
  if (stat.lfs) {
    const stream = createReadStream(lfsObjectPath(stat.oid), range);
    stream.once("error", onFailure);
    return { stream, stop: () => stream.destroy() };
  }
  if (range) throw new Error("A file stored in git can only be read whole");
  const child = openBlobStream(repo.storageKey, stat.oid, onFailure);
  return { stream: child.stdout, stop: () => child.kill() };
}

/**
 * The sizes of the files among `blobs` that are LFS pointers, by blob oid: the
 * size each pointer declares, whether or not its object is here (the formats
 * bar counts what the repository holds, not what this server does). One
 * `git cat-file --batch` reads every blob small enough to be a pointer.
 */
export async function lfsPointerSizes(
  storageKey: string,
  blobs: { oid: string; size: number }[],
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  if (!lfsEnabled()) return sizes;
  for (const [blob, pointer] of await readLfsPointers(storageKey, blobs)) sizes.set(blob, pointer.size);
  return sizes;
}

/**
 * The LFS pointers among `blobs`, by blob oid: the object each one names. One
 * `git cat-file --batch` reads every blob small enough to be a pointer.
 */
export async function readLfsPointers(
  storageKey: string,
  blobs: { oid: string; size: number }[],
): Promise<Map<string, LfsPointer>> {
  const pointers = new Map<string, LfsPointer>();
  const candidates = [...new Set(blobs.filter((b) => couldBeLfsPointer(b.size)).map((b) => b.oid))];
  if (candidates.length === 0) return pointers;

  const cwd = bareRepoPathFromKey(storageKey);
  const out = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn("git", ["--git-dir", cwd, "cat-file", "--batch"], { cwd });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.resume();
    child.on("error", reject);
    child.stdin.on("error", () => undefined);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`git cat-file exited with ${code}`))));
    child.stdin.end(candidates.map((oid) => `${oid}\n`).join(""));
  });

  // "<oid> <type> <size>\n<content>\n" per object; "<oid> missing\n" for none.
  let at = 0;
  while (at < out.length) {
    const eol = out.indexOf(0x0a, at);
    if (eol < 0) break;
    const header = /^([0-9a-f]{40,64}) (\S+) (\d+)$/.exec(out.subarray(at, eol).toString("latin1"));
    at = eol + 1;
    if (!header) continue;
    const length = Number(header[3]);
    const pointer = header[2] === "blob" ? parseLfsPointer(out.subarray(at, at + length)) : null;
    if (pointer) pointers.set(header[1]!, pointer);
    at += length + 1;
  }
  return pointers;
}
