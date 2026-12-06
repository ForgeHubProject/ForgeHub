import { createHmac, timingSafeEqual } from "node:crypto";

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
  /** Who asked; absent for a guest downloading from a public repository. */
  userId?: string;
  /** Expiry, in seconds since the epoch. */
  exp: number;
};

export const LFS_LINK_SECONDS = 3600;

function signingKey(): Buffer {
  const secret = process.env["JWT_SECRET"];
  if (!secret) throw new Error("JWT_SECRET is not set");
  return createHmac("sha256", secret).update("forgehub git-lfs object links v1").digest();
}

function signature(payload: string): Buffer {
  return createHmac("sha256", signingKey()).update(payload).digest();
}

export function signLfsLink(link: Omit<LfsLink, "exp">, now = Date.now()): string {
  const body: LfsLink = { ...link, exp: Math.floor(now / 1000) + LFS_LINK_SECONDS };
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  return `${payload}.${signature(payload).toString("base64url")}`;
}

/** The link `token` grants, or null when it is malformed, forged or expired. */
export function verifyLfsLink(token: string, now = Date.now()): LfsLink | null {
  const [payload, sig, ...rest] = token.split(".");
  if (!payload || !sig || rest.length > 0) return null;
  const given = Buffer.from(sig, "base64url");
  const expected = signature(payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let link: Partial<LfsLink>;
  try {
    link = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<LfsLink>;
  } catch {
    return null;
  }
  if (
    typeof link.repoId !== "string" ||
    typeof link.oid !== "string" ||
    (link.action !== "download" && link.action !== "upload") ||
    typeof link.size !== "number" ||
    (link.userId !== undefined && typeof link.userId !== "string") ||
    typeof link.exp !== "number" ||
    link.exp * 1000 <= now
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
