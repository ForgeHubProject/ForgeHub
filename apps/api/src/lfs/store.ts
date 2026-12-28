import { Readable } from "node:stream";
import { prisma } from "../prisma.js";
import { lfsObjectSize, writeLfsObject } from "../git-storage.js";
import { formatBytes, lfsLimitsFor, type LfsLimits } from "./settings.js";
import { overLfsCaps, type LfsOwner } from "./usage.js";
import { claimLfsObject } from "./sweep.js";

/**
 * Storing Git LFS objects for a repository (#305): the bookkeeping an upload
 * over the LFS API does, shared with commits made on the web (#344), which
 * hold the file's bytes already and store them the same way.
 */

/** Records that `repoId` holds the object: the row for its bytes, and the repository's link to them. */
export async function linkLfsObject(repoId: string, oid: string, size: number): Promise<void> {
  // Two pushes of the same file can race to create a row; the loser's work is already done.
  const exists = (err: unknown) => {
    if ((err as { code?: string }).code !== "P2002") throw err;
  };
  await prisma.lfsObject
    .upsert({ where: { oid }, create: { oid, size: BigInt(size) }, update: { orphanedAt: null } })
    .catch(exists);
  await prisma.repoLfsObject
    .upsert({ where: { repoId_oid: { repoId, oid } }, create: { repoId, oid }, update: {} })
    .catch(exists);
}

/**
 * What storing these in `repo` would take over a cap, as each object's
 * refusal: the repository's own cap, or its owner's across their repositories.
 */
export async function lfsCapRefusals(
  repo: LfsOwner & { id: string },
  limits: Pick<LfsLimits, "repoQuotaBytes" | "quotaBytes">,
  wanted: { oid: string; size: number }[],
): Promise<Map<string, string>> {
  const refusals = new Map<string, string>();
  if (wanted.length === 0) return refusals;
  const { repoUsed, ownerUsed, over } = await overLfsCaps(
    repo,
    { repoQuotaBytes: limits.repoQuotaBytes, ownerQuotaBytes: limits.quotaBytes },
    wanted,
  );
  for (const [oid, cap] of over) {
    refusals.set(
      oid,
      cap === "repo"
        ? `This would take the repository's Git LFS storage over its limit of ${formatBytes(limits.repoQuotaBytes)} ` +
            `(${formatBytes(repoUsed)} used).`
        : `This would take the repository owner's Git LFS storage over its limit of ${formatBytes(limits.quotaBytes!)} ` +
            `(${formatBytes(ownerUsed)} used).`,
    );
  }
  return refusals;
}

/** A file to keep in Git LFS: its path (for messages), bytes, and their SHA-256. */
export type LfsFile = { path: string; oid: string; content: Buffer };

/** Why the files weren't stored: over the per-file limit (413), or the repository's or owner's cap (507). */
export type LfsStoreRefusal = { status: 413 | 507; detail: string };

/**
 * Store `files` as LFS objects of `repo` and link them to it, under the limits
 * a push gets: the server's per-file limit, the repository's cap and the
 * owner's. Stores nothing when any file is refused.
 */
export async function storeLfsFiles(
  repo: LfsOwner & { id: string },
  files: LfsFile[],
): Promise<LfsStoreRefusal | null> {
  const limits = lfsLimitsFor(repo);
  const { maxObjectBytes } = limits;
  for (const f of files) {
    if (f.content.length > maxObjectBytes) {
      return {
        status: 413,
        detail: `'${f.path}' is ${formatBytes(f.content.length)}, over this server's limit of ${formatBytes(maxObjectBytes)} per file stored in Git LFS.`,
      };
    }
  }
  const refusals = await lfsCapRefusals(
    repo,
    limits,
    files.map((f) => ({ oid: f.oid, size: f.content.length })),
  );
  const refused = files.find((f) => refusals.has(f.oid));
  if (refused) return { status: 507, detail: `'${refused.path}': ${refusals.get(refused.oid)}` };

  for (const f of files) {
    // As an upload does: clear any sweep mark first, so the bytes can't be removed under us.
    await claimLfsObject(f.oid);
    if ((await lfsObjectSize(f.oid)) !== f.content.length) {
      await writeLfsObject(f.oid, f.content.length, Readable.from([f.content]));
    }
    await linkLfsObject(repo.id, f.oid, f.content.length);
  }
  return null;
}
