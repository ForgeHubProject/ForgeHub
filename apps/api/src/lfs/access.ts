import { prisma } from "../prisma.js";
import { canRead, canWrite, type RepoAccessInput } from "../repo-access.js";
import { hasScope, type PatScope } from "../scopes.js";

/**
 * Who a Git LFS request acts for (#305): a person, signed in over HTTPS or
 * through their SSH key; a deploy key, over SSH (lfs/ssh.ts); or, with
 * neither, a guest.
 */
export type LfsActor = {
  userId?: string;
  /** A personal access token's scopes; absent for a full sign-in. */
  scopes?: PatScope[];
  deployKeyId?: string;
};

type Repo = RepoAccessInput & { id: string };

/** The deploy key, when it still exists and belongs to `repoId`. */
async function deployKeyOf(deployKeyId: string, repoId: string) {
  const key = await prisma.deployKey.findUnique({ where: { id: deployKeyId }, select: { repoId: true, readOnly: true } });
  return key?.repoId === repoId ? key : null;
}

/**
 * Whether `actor` may download `repo`'s objects. A deploy key reads its own
 * repository, whatever its visibility, as it does over git.
 */
export async function lfsMayRead(repo: Repo, actor: LfsActor): Promise<boolean> {
  if (actor.deployKeyId) return (await deployKeyOf(actor.deployKeyId, repo.id)) !== null;
  return canRead(repo, actor.userId);
}

/** Why `actor` may not upload to `repo`, or null when they may. */
export async function lfsUploadRefusal(repo: Repo, actor: LfsActor): Promise<string | null> {
  if (repo.archivedAt) return "This repository is archived and read-only.";
  if (actor.deployKeyId) {
    const key = await deployKeyOf(actor.deployKeyId, repo.id);
    if (!key) return "This deploy key is not authorized for this repository";
    return key.readOnly ? "This deploy key is read-only" : null;
  }
  if (!canWrite(repo, actor.userId)) return "Write access denied";
  if (actor.scopes && !hasScope(actor.scopes, "repo:write")) return "Token is missing the 'repo:write' scope";
  return null;
}
