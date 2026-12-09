import { openToken, optionalString, signToken } from "./signed.js";

/**
 * The per-object links Git LFS's batch answer hands out (#305). Each one lets
 * its holder move one object, one way, for one repository, for an hour: long
 * enough for a slow 2 GB upload, which can outlive the session that asked for
 * it. The client sends it back as its Authorization header.
 *
 * It is signed with a key derived from JWT_SECRET for this purpose alone, so a
 * link is never a session token and a session token is never a link.
 */

export type LfsLinkAction = "download" | "upload";

export type LfsLink = {
  repoId: string;
  oid: string;
  action: LfsLinkAction;
  /** The object's size: what an upload must hold. */
  size: number;
  /** Who asked, when a person did. */
  userId?: string;
  /** The deploy key that asked over SSH (lfs/ssh.ts), when one did. Neither: a guest reading a public repository. */
  deployKeyId?: string;
  /** Expiry, in seconds since the epoch. */
  exp: number;
};

export const LFS_LINK_SECONDS = 3600;

const LABEL = "forgehub git-lfs object links v1";

export function signLfsLink(link: Omit<LfsLink, "exp">, now = Date.now()): string {
  return signToken(LABEL, link, LFS_LINK_SECONDS, now);
}

/** The link `token` grants, or null when it is malformed, forged or expired. */
export function verifyLfsLink(token: string, now = Date.now()): LfsLink | null {
  const link = openToken(LABEL, token, now);
  if (
    !link ||
    typeof link["repoId"] !== "string" ||
    typeof link["oid"] !== "string" ||
    (link["action"] !== "download" && link["action"] !== "upload") ||
    typeof link["size"] !== "number" ||
    !optionalString(link["userId"]) ||
    !optionalString(link["deployKeyId"])
  ) {
    return null;
  }
  return link as LfsLink;
}

/** The link a request's `Authorization: Bearer …` carries, if it carries a valid one. */
export function lfsLinkFromHeader(header: string | undefined, now = Date.now()): LfsLink | null {
  if (!header?.startsWith("Bearer ")) return null;
  return verifyLfsLink(header.slice("Bearer ".length).trim(), now);
}
