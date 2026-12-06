import type { FastifyBaseLogger } from "fastify";
import { prisma } from "../prisma.js";
import { removeStaleLfsUploads, restoreLfsObject, setLfsObjectAside } from "../git-storage.js";
import { rm } from "node:fs/promises";

/**
 * Removing the Git LFS objects nothing uses any more (#305).
 *
 * Deleting a repository drops its links (RepoLfsObject cascades); the object
 * stays until this sweep finds no repository linking it, marks it, and, a day
 * later and still unlinked, removes it: a margin for anything that unlinks an
 * object and links it again soon after. A sweep runs at boot and every hour.
 *
 * An upload of an object marked for removal clears the mark before it writes
 * (claimLfsObject), and the sweep sets the bytes aside before it deletes the
 * row, so the two can't cross: either the upload's claim stops the removal, or
 * the upload writes its bytes after the old ones are out of the way.
 */

export const LFS_SWEEP_GRACE_MS = 24 * 60 * 60 * 1000;
export const LFS_SWEEP_EVERY_MS = 60 * 60 * 1000;

/** How many due objects one sweep removes; the next sweep takes the rest. */
const REMOVE_PER_SWEEP = 1000;

/** An upload of `oid` is starting: it isn't an orphan any more, whatever the sweep last found. */
export async function claimLfsObject(oid: string): Promise<void> {
  await prisma.lfsObject.updateMany({ where: { oid, orphanedAt: { not: null } }, data: { orphanedAt: null } });
}

export type LfsSweepResult = { marked: number; removed: number; staleUploads: number };

export async function sweepLfsObjects(now = new Date()): Promise<LfsSweepResult> {
  const cutoff = new Date(now.getTime() - LFS_SWEEP_GRACE_MS);
  // Linked again since they were marked (a fork, or the same file pushed anew).
  await prisma.lfsObject.updateMany({ where: { orphanedAt: { not: null }, repos: { some: {} } }, data: { orphanedAt: null } });
  const { count: marked } = await prisma.lfsObject.updateMany({
    where: { orphanedAt: null, repos: { none: {} } },
    data: { orphanedAt: now },
  });

  const due = await prisma.lfsObject.findMany({
    where: { orphanedAt: { lt: cutoff }, repos: { none: {} } },
    select: { oid: true },
    take: REMOVE_PER_SWEEP,
  });
  let removed = 0;
  for (const { oid } of due) {
    const aside = await setLfsObjectAside(oid);
    // Still unlinked and still marked: an upload that started since cleared the mark.
    const { count } = await prisma.lfsObject.deleteMany({ where: { oid, orphanedAt: { lt: cutoff }, repos: { none: {} } } });
    if (count === 0) {
      if (aside) await restoreLfsObject(aside, oid);
      continue;
    }
    if (aside) await rm(aside, { force: true });
    removed++;
  }
  const staleUploads = await removeStaleLfsUploads(cutoff);
  return { marked, removed, staleUploads };
}

/** Sweep now and every hour after; the timer never keeps the process alive. */
export function startLfsSweep(log: Pick<FastifyBaseLogger, "info" | "warn">): () => void {
  const run = () =>
    sweepLfsObjects()
      .then((r) => {
        if (r.removed > 0 || r.staleUploads > 0) {
          log.info(r, "git lfs: removed objects no repository links any more");
        }
      })
      .catch((err) => log.warn({ err }, "git lfs: the cleanup sweep failed"));
  void run();
  const timer = setInterval(run, LFS_SWEEP_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
