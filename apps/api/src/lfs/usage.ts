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

/** The cap an upload would go over: its repository's, or its owner's. */
export type LfsCap = "repo" | "owner";

/** The bytes a repository stores against its own cap: what it links, less what it inherited as a fork. */
export async function repoOwnLfsBytes(repoId: string): Promise<number> {
  const sum = await prisma.lfsObject.aggregate({
    _sum: { size: true },
    where: { repos: { some: { repoId, inherited: false } } },
  });
  return Number(sum._sum.size ?? 0);
}

/**
 * Of `wanted`, the objects that storing in `repo` would take it over a cap,
 * taken in order: each fits or doesn't given the ones before it, and is
 * refused by the first cap it would go over, the repository's or its owner's
 * (`ownerQuotaBytes` null: no owner cap). An object the repository already
 * links costs it nothing more, and one the owner already stores costs the
 * owner nothing more. Objects a fork inherited count for the repository it was
 * forked from, as they do for the owner.
 */
export async function overLfsCaps(
  repo: LfsOwner & { id: string },
  caps: { repoQuotaBytes: number; ownerQuotaBytes: number | null },
  wanted: { oid: string; size: number }[],
): Promise<{ repoUsed: number; ownerUsed: number; over: Map<string, LfsCap> }> {
  const oids = [...new Set(wanted.map((o) => o.oid))];
  const none = Promise.resolve([] as { oid: string }[]);
  const [repoUsed, ownerUsed, linked, stored] = await Promise.all([
    repoOwnLfsBytes(repo.id),
    caps.ownerQuotaBytes === null ? Promise.resolve(0) : ownerLfsBytes(repo),
    oids.length === 0 ? none : prisma.repoLfsObject.findMany({ where: { repoId: repo.id, oid: { in: oids } }, select: { oid: true } }),
    oids.length === 0 || caps.ownerQuotaBytes === null
      ? none
      : prisma.lfsObject.findMany({ where: { oid: { in: oids }, repos: countedLinks(repo) }, select: { oid: true } }),
  ]);
  const inRepo = new Set(linked.map((o) => o.oid));
  const forOwner = new Set(stored.map((o) => o.oid));
  const over = new Map<string, LfsCap>();
  let repoTotal = repoUsed;
  let ownerTotal = ownerUsed;
  for (const { oid, size } of wanted) {
    if (over.has(oid)) continue;
    const repoCost = inRepo.has(oid) ? 0 : size;
    const ownerCost = caps.ownerQuotaBytes === null || forOwner.has(oid) ? 0 : size;
    if (repoTotal + repoCost > caps.repoQuotaBytes) {
      over.set(oid, "repo");
    } else if (caps.ownerQuotaBytes !== null && ownerTotal + ownerCost > caps.ownerQuotaBytes) {
      over.set(oid, "owner");
    } else {
      repoTotal += repoCost;
      ownerTotal += ownerCost;
      inRepo.add(oid);
      forOwner.add(oid);
    }
  }
  return { repoUsed, ownerUsed, over };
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
