import { prisma } from "../prisma.js";

/**
 * Who stores what in Git LFS (#305): the storage an owner (a person or an
 * organization) uses, checked against their cap, and the objects forks share.
 *
 * An owner's storage is every object linked by one of their repositories, each
 * counted once however many of them link it. Objects a fork inherited from the
 * repository it was forked from aren't counted: they were stored for that
 * repository's owner, and forking copies nothing.
 */

/** A repository's owner, as the repository row names it: an organization's when `orgId` is set. */
export type LfsOwner = { ownerId: string; orgId?: string | null };

/** The repositories an owner's storage covers. */
function ownedRepos(owner: LfsOwner) {
  return owner.orgId ? { orgId: owner.orgId } : { ownerId: owner.ownerId, orgId: null };
}

/** Links that count toward their repository owner's storage. */
function countedLinks(owner: LfsOwner) {
  return { some: { inherited: false, repo: ownedRepos(owner) } };
}

/** The bytes an owner stores in Git LFS. */
export async function ownerLfsBytes(owner: LfsOwner): Promise<number> {
  const sum = await prisma.lfsObject.aggregate({ _sum: { size: true }, where: { repos: countedLinks(owner) } });
  return Number(sum._sum.size ?? 0);
}

/**
 * Of `wanted`, the objects that storing would take the owner over `quotaBytes`,
 * taken in order: each fits or doesn't given the ones before it. An object the
 * owner already stores costs nothing more.
 */
export async function overQuota(
  owner: LfsOwner,
  quotaBytes: number,
  wanted: { oid: string; size: number }[],
): Promise<{ used: number; over: Set<string> }> {
  const oids = [...new Set(wanted.map((o) => o.oid))];
  const [used, stored] = await Promise.all([
    ownerLfsBytes(owner),
    oids.length === 0
      ? Promise.resolve([])
      : prisma.lfsObject.findMany({ where: { oid: { in: oids }, repos: countedLinks(owner) }, select: { oid: true } }),
  ]);
  const counted = new Set(stored.map((o) => o.oid));
  const over = new Set<string>();
  let total = used;
  for (const { oid, size } of wanted) {
    if (counted.has(oid) || over.has(oid)) continue;
    if (total + size > quotaBytes) {
      over.add(oid);
    } else {
      total += size;
      counted.add(oid);
    }
  }
  return { used, over };
}

export type RepoLfsUsage = {
  /** Every object the repository links. */
  objects: number;
  bytes: number;
  /** Of those, the ones it inherited as a fork. */
  inheritedObjects: number;
  inheritedBytes: number;
};

/** What one repository holds in Git LFS. */
export async function repoLfsUsage(repoId: string): Promise<RepoLfsUsage> {
  const sum = (inherited?: boolean) =>
    prisma.lfsObject.aggregate({
      _count: { oid: true },
      _sum: { size: true },
      where: { repos: { some: { repoId, ...(inherited === undefined ? {} : { inherited }) } } },
    });
  const [all, inherited] = await Promise.all([sum(), sum(true)]);
  return {
    objects: all._count.oid,
    bytes: Number(all._sum.size ?? 0),
    inheritedObjects: inherited._count.oid,
    inheritedBytes: Number(inherited._sum.size ?? 0),
  };
}

const LINK_BATCH = 500;

/**
 * Link to the fork every object its parent links that it doesn't link yet, so
 * the fork reads its parent's LFS files without a copy. Run when the fork is made
 * and when it syncs with its parent. Returns how many links it added.
 */
export async function inheritLfsObjects(forkId: string, parentId: string): Promise<number> {
  const [parent, own] = await Promise.all([
    prisma.repoLfsObject.findMany({ where: { repoId: parentId }, select: { oid: true } }),
    prisma.repoLfsObject.findMany({ where: { repoId: forkId }, select: { oid: true } }),
  ]);
  const have = new Set(own.map((r) => r.oid));
  const rows = parent.filter((r) => !have.has(r.oid)).map((r) => ({ repoId: forkId, oid: r.oid, inherited: true }));
  for (let i = 0; i < rows.length; i += LINK_BATCH) {
    const chunk = rows.slice(i, i + LINK_BATCH);
    try {
      await prisma.repoLfsObject.createMany({ data: chunk });
    } catch (err) {
      // A push to the fork linked one of these meanwhile: link the rest one by one.
      if ((err as { code?: string }).code !== "P2002") throw err;
      for (const row of chunk) {
        await prisma.repoLfsObject.upsert({
          where: { repoId_oid: { repoId: row.repoId, oid: row.oid } },
          create: row,
          update: {},
        });
      }
    }
  }
  return rows.length;
}
