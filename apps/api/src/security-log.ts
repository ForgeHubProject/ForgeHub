import { prisma } from "./prisma.js";
import type { FastifyRequest } from "fastify";

/**
 * The security log (#258): a row per auditable event on a user's account.
 * Kinds are a closed set; the UI groups by kind. `meta` is a JSON string for
 * extra detail (which key fingerprint, which token name) — never secrets.
 */
export type SecurityEventKind =
  | "sign_in"
  | "sign_out"
  | "password_change"
  | "two_factor_enable"
  | "two_factor_disable"
  | "recovery_codes"
  | "ssh_key_add"
  | "ssh_key_remove"
  | "ssh_key_signing"
  | "token_create"
  | "token_revoke"
  | "gpg_key_add"
  | "gpg_key_remove"
  | "email_add"
  | "email_verify"
  | "email_remove"
  | "email_primary"
  | "session_revoke";

/** Append a security log row for `userId`. Never throws: a logging failure
 *  must not break the action it records. */
export async function recordSecurityEvent(
  userId: string,
  kind: SecurityEventKind,
  request: FastifyRequest | null,
  meta: Record<string, unknown> | null = null,
): Promise<void> {
  try {
    await prisma.securityEvent.create({
      data: {
        userId,
        kind,
        ip: request?.ip ?? null,
        userAgent: request?.headers["user-agent"] ?? null,
        meta: meta ? JSON.stringify(meta) : null,
      },
    });
  } catch {
    // A security log row is best-effort; the action it records is the source
    // of truth. Swallow so a logging failure never breaks a password change.
  }
}
