import { prisma } from "../prisma.js";
import type { LfsActor } from "./access.js";
import { openToken, optionalString, signToken } from "./signed.js";

/**
 * Git LFS for a repository cloned over SSH (#305).
 *
 * git-lfs moves objects over HTTPS either way. With an SSH remote it first asks
 * the SSH server where to send them, and as whom:
 *
 *   ssh git@forgehubcode.com git-lfs-authenticate alice/art.git upload
 *
 * and ForgeHub answers with the HTTPS address and a header to send there:
 *
 *   {"href": "https://forgehubcode.com/git/alice/art.git/info/lfs",
 *    "header": {"Authorization": "RemoteAuth <sign-in>"}, "expires_in": 3600}
 *
 * The sign-in is for one repository, one direction, for an hour, as the key
 * that asked: a person's key acts as that person, a deploy key as itself (its
 * own repository, read-only unless it may push), a key nobody registered as a
 * guest. The batch endpoint checks access again on every call, so a sign-in
 * never outlives the access or the key behind it.
 *
 * Spec: https://github.com/git-lfs/git-lfs/blob/main/docs/api/server-discovery.md
 */

export type LfsOperation = "download" | "upload";

export type LfsSshSignIn = {
  repoId: string;
  /** What it was asked for. An upload sign-in downloads too: a push reads before it writes. */
  operation: LfsOperation;
  /** A person's SSH key: who, and which key, so deleting the key ends it. */
  userId?: string;
  sshKeyId?: string;
  /** A deploy key. None of the three: a guest. */
  deployKeyId?: string;
  /** Expiry, in seconds since the epoch. */
  exp: number;
};

export const LFS_SSH_SIGN_IN_SECONDS = 3600;

/** The header scheme git-lfs's own documentation uses for what git-lfs-authenticate hands out. */
export const REMOTE_AUTH = "RemoteAuth";

const LABEL = "forgehub git-lfs ssh sign-ins v1";

export function signLfsSshSignIn(signIn: Omit<LfsSshSignIn, "exp">, now = Date.now()): string {
  return signToken(LABEL, signIn, LFS_SSH_SIGN_IN_SECONDS, now);
}

/** The sign-in `token` carries, or null when it is malformed, forged or expired. */
export function verifyLfsSshSignIn(token: string, now = Date.now()): LfsSshSignIn | null {
  const signIn = openToken(LABEL, token, now);
  if (
    !signIn ||
    typeof signIn["repoId"] !== "string" ||
    (signIn["operation"] !== "download" && signIn["operation"] !== "upload") ||
    !optionalString(signIn["userId"]) ||
    !optionalString(signIn["sshKeyId"]) ||
    !optionalString(signIn["deployKeyId"]) ||
    (signIn["userId"] === undefined) !== (signIn["sshKeyId"] === undefined)
  ) {
    return null;
  }
  return signIn as LfsSshSignIn;
}

/**
 * The sign-in an `Authorization: RemoteAuth …` header carries: undefined when
 * the header is some other kind, null when it is this kind but not valid.
 */
export function lfsSshSignInFromHeader(header: string | undefined, now = Date.now()): LfsSshSignIn | null | undefined {
  if (!header?.startsWith(`${REMOTE_AUTH} `)) return undefined;
  return verifyLfsSshSignIn(header.slice(REMOTE_AUTH.length + 1).trim(), now);
}

/**
 * Who a sign-in acts for now, or null when the person's key it was made with
 * has since been deleted. A deploy key is checked where access is (lfs/access.ts).
 */
export async function lfsSshActor(signIn: LfsSshSignIn): Promise<LfsActor | null> {
  if (signIn.deployKeyId) return { deployKeyId: signIn.deployKeyId };
  if (!signIn.userId || !signIn.sshKeyId) return {};
  const key = await prisma.sSHKey.findUnique({ where: { id: signIn.sshKeyId }, select: { userId: true } });
  return key?.userId === signIn.userId ? { userId: signIn.userId } : null;
}

/** git-lfs-authenticate's answer: where the repository's LFS endpoint is, and the header to send it. */
export function lfsAuthenticateAnswer(
  origin: string,
  path: { ownerHandle: string; repoName: string },
  signIn: Omit<LfsSshSignIn, "exp">,
) {
  return {
    href: `${origin}/git/${encodeURIComponent(path.ownerHandle)}/${encodeURIComponent(path.repoName)}.git/info/lfs`,
    header: { Authorization: `${REMOTE_AUTH} ${signLfsSshSignIn(signIn)}` },
    expires_in: LFS_SSH_SIGN_IN_SECONDS,
  };
}
