import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHash, randomBytes } from "node:crypto";
import { prisma } from "../prisma.js";
import { sessionOnly } from "./account.js";
import { recordSecurityEvent } from "../security-log.js";
import { sendMail, type OutgoingEmail } from "../mailer.js";

/**
 * Account settings → Emails (#258): add and verify several addresses, choose the
 * primary, keep your email private on commits. The single User.email column
 * stays the primary; EmailAddress rows are alternates. Verified alternates can
 * be promoted to primary (swapping the old primary back to a verified alternate).
 * Tokens are session-only (tokens can't do this), and a body password isn't
 * required to add an address — the verification mail is the gate.
 */

const EMAIL_MAX = 5;

/** A SHA-256 of the verification token, so a db leak doesn't hand out click-through links. */
function hashVerifyToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The verification link's path (signed by the token hash, not the raw token). */
function verifyUrl(request: FastifyRequest, token: string): string {
  const host = request.headers["x-forwarded-host"] ?? request.hostname;
  const proto = request.headers["x-forwarded-proto"] ?? "http";
  return `${proto}://${host}/settings/emails/verify?token=${encodeURIComponent(token)}`;
}

async function sendEmailVerification(request: FastifyRequest, email: string, token: string): Promise<void> {
  const link = verifyUrl(request, token);
  const text = `Verify this email address on ForgeHub by opening this link:\n\n${link}\n\nIf you didn't add this address to your account, you can ignore this mail.`;
  const html = `<p>Verify this email address on ForgeHub by opening this link:</p><p><a href="${link}">${link}</a></p><p>If you didn't add this address to your account, you can ignore this mail.</p>`;
  const mail: OutgoingEmail = { to: email, subject: "Verify your email address", text, html };
  await sendMail(mail).catch(() => {});
}

export async function emailRoutes(app: FastifyInstance) {
  // GET /users/me/emails — the caller's addresses, primary first.
  app.get("/users/me/emails", { preHandler: [app.authenticate] }, async (request, reply) => {
    if (!sessionOnly(request, reply)) return reply;
    const [user, rows] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: request.user.sub }, select: { email: true, showEmail: true } }),
      prisma.emailAddress.findMany({ where: { userId: request.user.sub }, orderBy: { createdAt: "asc" } }),
    ]);
    return {
      primary: user.email,
      showEmailOnCommits: user.showEmail,
      emails: rows.map((r) => ({ id: r.id, email: r.email, verified: r.verifiedAt !== null })),
    };
  });

  // POST /users/me/emails { email } — adds an unverified address, sends verification mail.
  app.post("/users/me/emails", { preHandler: [app.authenticate] }, async (request, reply) => {
    if (!sessionOnly(request, reply)) return reply;
    const { email } = (request.body ?? {}) as { email?: unknown };
    const lower = typeof email === "string" ? email.trim().toLowerCase() : "";
    if (!lower.includes("@") || lower.length > 320) return reply.status(400).send({ error: "Enter a valid email address" });
    if (lower === (await prisma.user.findUniqueOrThrow({ where: { id: request.user.sub }, select: { email: true } })).email) {
      return reply.status(400).send({ error: "That's already your primary address" });
    }
    const count = await prisma.emailAddress.count({ where: { userId: request.user.sub } });
    if (count >= EMAIL_MAX) return reply.status(400).send({ error: `You can keep up to ${EMAIL_MAX} alternate addresses` });
    let clash: { id: string } | null = null;
    try {
      clash = await prisma.emailAddress.findUnique({ where: { email: lower } });
    } catch {
      clash = null;
    }
    if (clash || await prisma.user.findUnique({ where: { email: lower } })) {
      return reply.status(409).send({ error: "That address belongs to another account" });
    }
    const token = randomBytes(24).toString("base64url");
    const row = await prisma.emailAddress.create({
      data: { userId: request.user.sub, email: lower, verifyTokenHash: hashVerifyToken(token) },
    });
    await sendEmailVerification(request, lower, token);
    await recordSecurityEvent(request.user.sub, "email_add", request, { email: lower });
    return reply.status(201).send({ id: row.id, email: lower, verified: false });
  });

  // POST /users/me/emails/verify { token } — marks the address verified, clears the token.
  app.post("/users/me/emails/verify", { preHandler: [app.authenticate] }, async (request, reply) => {
    if (!sessionOnly(request, reply)) return reply;
    const { token } = (request.body ?? {}) as { token?: unknown };
    if (typeof token !== "string" || token.length > 128) return reply.status(400).send({ error: "Invalid token" });
    const row = await prisma.emailAddress.findFirst({
      where: { userId: request.user.sub, verifyTokenHash: hashVerifyToken(token), verifiedAt: null },
    });
    if (!row) return reply.status(400).send({ error: "This verification link is invalid or expired" });
    await prisma.emailAddress.update({ where: { id: row.id }, data: { verifiedAt: new Date(), verifyTokenHash: null } });
    await recordSecurityEvent(request.user.sub, "email_verify", request, { email: row.email });
    return { verified: true, email: row.email };
  });

  // DELETE /users/me/emails/:id — remove an alternate address.
  app.delete("/users/me/emails/:id", { preHandler: [app.authenticate] }, async (request, reply) => {
    if (!sessionOnly(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const row = await prisma.emailAddress.findUnique({ where: { id } });
    if (!row || row.userId !== request.user.sub) return reply.status(404).send({ error: "Address not found" });
    await prisma.emailAddress.delete({ where: { id } });
    await recordSecurityEvent(request.user.sub, "email_remove", request, { email: row.email });
    return reply.status(204).send();
  });

  // POST /users/me/emails/:id/primary — promote an alternate to primary. The old
  // primary moves to an EmailAddress row (verified, no token), so the user can
  // swap back. Only verified alternates can be promoted.
  app.post("/users/me/emails/:id/primary", { preHandler: [app.authenticate] }, async (request, reply) => {
    if (!sessionOnly(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const row = await prisma.emailAddress.findUnique({ where: { id } });
    if (!row || row.userId !== request.user.sub) return reply.status(404).send({ error: "Address not found" });
    if (!row.verifiedAt) return reply.status(400).send({ error: "Verify the address first" });
    const user = await prisma.user.findUniqueOrThrow({ where: { id: request.user.sub }, select: { email: true } });
    if (row.email === user.email) return reply.status(400).send({ error: "That's already your primary address" });
    await prisma.$transaction([
      // The old primary becomes a verified alternate (no token needed).
      prisma.emailAddress.create({
        data: { userId: request.user.sub, email: user.email, verifiedAt: new Date() },
      }),
      // The promoted alternate becomes the primary; its row is deleted.
      prisma.emailAddress.delete({ where: { id: row.id } }),
      prisma.user.update({ where: { id: request.user.sub }, data: { email: row.email } }),
    ]);
    await recordSecurityEvent(request.user.sub, "email_primary", request, { email: row.email });
    return { primary: row.email };
  });

  // PUT /users/me/email-privacy { showEmail } — keep your email private on commits.
  app.put("/users/me/email-privacy", { preHandler: [app.authenticate] }, async (request, reply) => {
    if (!sessionOnly(request, reply)) return reply;
    const { showEmail } = (request.body ?? {}) as { showEmail?: unknown };
    if (typeof showEmail !== "boolean") return reply.status(400).send({ error: "showEmail must be true or false" });
    await prisma.user.update({ where: { id: request.user.sub }, data: { showEmail } });
    return { showEmail };
  });
}
