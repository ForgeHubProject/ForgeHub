import { randomBytes } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { prisma } from "../prisma.js";
import { bareRepoPathFromKey } from "../git-storage.js";
import { LFS_LOCKS_CONFIG_BASENAME } from "../git-hooks.js";
import { cleanPath } from "../web-commit.js";
import { lfsEnabled } from "./settings.js";

/**
 * Git LFS locks (#305): a person locks a file so nobody else changes it while
 * they work on it, the way binary files that can't be merged need.
 *
 * A lock is held by one person, on one path, for the whole repository (every
 * branch). The git-lfs client checks locks before it pushes; the server checks
 * them too, because a client may skip that check and the web editor never runs
 * the client:
 *
 *  - pushes: the pre-receive hook refuses new commits that change a path someone
 *    else has locked. It reads the locks from a file next to the git dir that
 *    `syncLfsLocksConfig` writes before every push, like branch protection's;
 *  - web commits and applied suggestions: `locksHeldByOthers`, before the commit.
 *
 * Merging a pull request isn't checked: its commits were checked when they were
 * pushed, and a lock stops two people editing a file at once, not one person's
 * finished change from landing.
 *
 * Spec: https://github.com/git-lfs/git-lfs/blob/main/docs/api/locking.md
 */

export const DEFAULT_LOCKS_PAGE = 100;
export const MAX_LOCKS_PAGE = 1000;

const lockSelect = { id: true, path: true, lockedAt: true, ownerId: true, owner: { select: { handle: true } } } as const;

export type LockRow = { id: string; path: string; lockedAt: Date; ownerId: string; owner: { handle: string } };

/**
 * A path a lock may name: what a web commit may write (no `.`/`..` segments,
 * never inside `.git`), and nothing that would break a line of the hook's file.
 */
export function lockPath(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const p = cleanPath(input);
  if (!p || /[\u0000-\u001f\u007f]/.test(p)) return null;
  return p;
}

/** A lock as the git-lfs API answers it. */
export function lockJson(lock: LockRow) {
  return { id: lock.id, path: lock.path, locked_at: lock.lockedAt.toISOString(), owner: { name: lock.owner.handle } };
}

/** Lock `path` for `ownerId`, or the lock someone already holds on it. */
export async function createLfsLock(
  repoId: string,
  ownerId: string,
  path: string,
): Promise<{ created: LockRow } | { existing: LockRow }> {
  try {
    return { created: await prisma.lfsLock.create({ data: { repoId, ownerId, path }, select: lockSelect }) };
  } catch (err) {
    if ((err as { code?: string }).code !== "P2002") throw err;
    const existing = await prisma.lfsLock.findUnique({ where: { repoId_path: { repoId, path } }, select: lockSelect });
    // Unlocked again in the meantime: try once more.
    if (!existing) return createLfsLock(repoId, ownerId, path);
    return { existing };
  }
}

export function pageSize(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_LOCKS_PAGE;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return null;
  return Math.min(n, MAX_LOCKS_PAGE);
}

/**
 * A page of a repository's locks, oldest first, optionally only the one on
 * `path` or with `id`. `nextCursor` is the id the next page starts at.
 */
export async function listLfsLocks(
  repoId: string,
  opts: { path?: string; id?: string; cursor?: string; limit: number },
): Promise<{ locks: LockRow[]; nextCursor?: string }> {
  const id = {
    ...(opts.id !== undefined ? { equals: opts.id } : {}),
    ...(opts.cursor ? { gte: opts.cursor } : {}),
  };
  const rows = await prisma.lfsLock.findMany({
    where: { repoId, ...(opts.path !== undefined ? { path: opts.path } : {}), ...(Object.keys(id).length ? { id } : {}) },
    orderBy: { id: "asc" },
    take: opts.limit + 1,
    select: lockSelect,
  });
  if (rows.length <= opts.limit) return { locks: rows };
  return { locks: rows.slice(0, opts.limit), nextCursor: rows[opts.limit].id };
}

export function findLfsLock(repoId: string, id: string): Promise<LockRow | null> {
  return prisma.lfsLock.findFirst({ where: { id, repoId }, select: lockSelect });
}

/** Let go of a lock. False when it was already gone. */
export async function releaseLfsLock(id: string): Promise<boolean> {
  const { count } = await prisma.lfsLock.deleteMany({ where: { id } });
  return count > 0;
}

/**
 * The locks someone other than `userId` holds on `paths`, or on anything inside
 * them (deleting a folder deletes the locked files in it). Nobody is held up
 * while Git LFS is turned off: its locks can't be seen or released then.
 */
export async function locksHeldByOthers(
  repoId: string,
  userId: string | undefined,
  paths: string[],
): Promise<LockRow[]> {
  if (paths.length === 0 || !lfsEnabled()) return [];
  const locks = await prisma.lfsLock.findMany({
    where: { repoId, ...(userId ? { ownerId: { not: userId } } : {}) },
    orderBy: { path: "asc" },
    select: lockSelect,
  });
  return locks.filter((lock) => paths.some((p) => lock.path === p || lock.path.startsWith(`${p}/`)));
}

/** "a.psd is locked by @mara", for a refused web change. */
export function lockedMessage(locks: LockRow[]): string {
  const [first] = locks;
  const more = locks.length > 1 ? ` (and ${locks.length - 1} more locked file${locks.length === 2 ? "" : "s"})` : "";
  return `"${first.path}" is locked by @${first.owner.handle}${more}. Only the person holding a lock can change the file until it's unlocked.`;
}

/**
 * Write the locks file the pre-receive hook reads: one line per lock,
 * `<owner id>\t<owner handle>\t<path>`. No locks, or Git LFS turned off, removes
 * it. Written to a temporary name and renamed, so a push that reads it meanwhile
 * never sees half a file.
 */
export async function syncLfsLocksConfig(repoId: string, storageKey: string): Promise<void> {
  const file = path.join(bareRepoPathFromKey(storageKey), LFS_LOCKS_CONFIG_BASENAME);
  const locks = lfsEnabled()
    ? await prisma.lfsLock.findMany({ where: { repoId }, orderBy: { path: "asc" }, select: lockSelect })
    : [];
  if (locks.length === 0) {
    await rm(file, { force: true });
    return;
  }
  const lines = locks.map((l) => `${l.ownerId}\t${l.owner.handle}\t${l.path}\n`).join("");
  const temp = `${file}.${randomBytes(6).toString("hex")}`;
  await writeFile(temp, lines, "utf8");
  await rename(temp, file);
}
