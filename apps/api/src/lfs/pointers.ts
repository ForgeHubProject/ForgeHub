import { prisma } from "../prisma.js";
import { lfsObjectSize } from "../git-storage.js";

// A Git LFS pointer file is what git stores in place of a file kept in LFS
// (https://github.com/git-lfs/git-lfs/blob/main/docs/spec.md):
//
//   version https://git-lfs.github.com/spec/v1
//   oid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393
//   size 12345
//
// "key value" lines ending in "\n", the version first, and under 1024 bytes in
// all. ForgeHub reads such a file through to the object it names (#305 PR 3).

const VERSIONS = ["https://git-lfs.github.com/spec/v1", "https://hawser.github.com/spec/v1"];

/** Pointer files are smaller than this (the spec's limit). */
export const LFS_POINTER_MAX_BYTES = 1024;

/** No pointer is smaller than this: the shortest version line, an oid and `size 0`. */
export const LFS_POINTER_MIN_BYTES = Math.min(
  ...VERSIONS.map((v) => `version ${v}\noid sha256:${"0".repeat(64)}\nsize 0\n`.length),
);

export type LfsPointer = { oid: string; size: number };

/** Whether a blob of this size could be a pointer, before reading it. */
export function couldBeLfsPointer(size: number): boolean {
  return size >= LFS_POINTER_MIN_BYTES && size < LFS_POINTER_MAX_BYTES;
}

/** The pointer file git stores for an object, as `git lfs` writes it. */
export function lfsPointerText(oid: string, size: number): string {
  return `version ${VERSIONS[0]}\noid sha256:${oid}\nsize ${size}\n`;
}

/** The object a pointer file names, or null when the bytes aren't a pointer. */
export function parseLfsPointer(bytes: Buffer): LfsPointer | null {
  if (!couldBeLfsPointer(bytes.length)) return null;
  const text = bytes.toString("utf8");
  if (!text.endsWith("\n") || text.includes("\r") || text.includes("\0")) return null;
  const lines = text.slice(0, -1).split("\n");
  const version = /^version (\S+)$/.exec(lines[0] ?? "");
  if (!version || !VERSIONS.includes(version[1]!)) return null;
  let oid: string | null = null;
  let size: number | null = null;
  for (const line of lines.slice(1)) {
    const kv = /^([a-z0-9.-]+) (\S.*)$/.exec(line);
    if (!kv) return null;
    const [, key, value] = kv;
    if (key === "oid") {
      const m = /^sha256:([0-9a-f]{64})$/.exec(value!);
      if (!m || oid !== null) return null;
      oid = m[1]!;
    } else if (key === "size") {
      if (!/^\d+$/.test(value!) || size !== null) return null;
      size = Number(value);
      if (!Number.isSafeInteger(size)) return null;
    }
  }
  return oid !== null && size !== null ? { oid, size } : null;
}

/**
 * The object's size when this repository may read it: the repository links it
 * (it was pushed here) and the store holds all of it. Otherwise null, even when
 * another repository has the same object: knowing its hash isn't access to it.
 */
export async function heldLfsSize(repoId: string, oid: string): Promise<number | null> {
  const row = await prisma.repoLfsObject.findUnique({
    where: { repoId_oid: { repoId, oid } },
    select: { object: { select: { size: true } } },
  });
  if (!row) return null;
  const onDisk = await lfsObjectSize(oid);
  return onDisk === Number(row.object.size) ? onDisk : null;
}
