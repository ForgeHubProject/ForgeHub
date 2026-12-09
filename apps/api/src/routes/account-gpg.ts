import type { FastifyInstance } from "fastify";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prisma } from "../prisma.js";
import { sessionOnly } from "./account.js";
import { recordSecurityEvent } from "../security-log.js";

/**
 * Account settings → GPG keys (#258): upload a public key so signed commits
 * show "Verified" for the right person. The key is imported into a throwaway
 * gpg keyring to extract its keyId and fingerprint; the keyring is deleted
 * immediately. Only the ASCII-armored public key is stored.
 */

type ParsedKey = { keyId: string; fingerprint: string };

/** Run `gpg` with `args`, feeding `stdin` to it; resolve stdout on success, reject on failure. */
function runGpg(args: string[], stdin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child: ChildProcessWithoutNullStreams = spawn("gpg", args);
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => { out += d; });
    child.stderr.on("data", (d: string) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`gpg exited ${code}: ${err}`));
      else resolve(out);
    });
    child.stdin.end(stdin);
  });
}

/** Import `armored` into a temp keyring, return its keyId + fingerprint, then delete the keyring. */
async function parseGpgKey(armored: string): Promise<ParsedKey | null> {
  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), "fh-gpg-"));
    const homedir = ["--homedir", dir];
    // Write the armored key to a file so --import can read it (avoids stdin edge cases).
    const keyFile = join(dir, "key.asc");
    await writeFile(keyFile, armored, "utf8");
    await runGpg([...homedir, "--import", "--batch", keyFile], "");
    const stdout = await runGpg([...homedir, "--list-keys", "--with-colons", "--batch"], "");
    const pubLine = stdout.split("\n").find((l) => l.startsWith("pub:"));
    if (!pubLine) return null;
    // pub:fingerprint::algo:keyid:... ; the fingerprint is field 2, the long keyId is field 5.
    const fields = pubLine.split(":");
    const fingerprint = (fields[2] ?? "").toUpperCase();
    // A long fingerprint is 40 hex; the long keyId is its last 16 chars (gpg's "keyId").
    const keyId = fingerprint.length >= 16 ? fingerprint.slice(-16) : (fields[4] ?? "").toUpperCase();
    if (!fingerprint || !keyId) return null;
    return { keyId, fingerprint };
  } catch {
    return null;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function gpgKeyRoutes(app: FastifyInstance) {
  // GET /users/me/gpg-keys — the caller's GPG public keys.
  app.get("/users/me/gpg-keys", { preHandler: [app.authenticate] }, async (request, reply) => {
    if (!sessionOnly(request, reply)) return reply;
    const keys = await prisma.gpgKey.findMany({
      where: { userId: request.user.sub },
      orderBy: { createdAt: "desc" },
      select: { id: true, keyId: true, fingerprint: true, createdAt: true },
    });
    return { keys };
  });

  // POST /users/me/gpg-keys { publicKey } — add a key (parsed + fingerprinted server-side).
  app.post("/users/me/gpg-keys", { preHandler: [app.authenticate] }, async (request, reply) => {
    if (!sessionOnly(request, reply)) return reply;
    const { publicKey } = (request.body ?? {}) as { publicKey?: unknown };
    if (typeof publicKey !== "string" || publicKey.length > 65_536 || !publicKey.includes("BEGIN PGP PUBLIC KEY BLOCK")) {
      return reply.status(400).send({ error: "Paste an ASCII-armored GPG public key (begins with 'BEGIN PGP PUBLIC KEY BLOCK')" });
    }
    const parsed = await parseGpgKey(publicKey);
    if (!parsed) return reply.status(400).send({ error: "Could not parse the key" });
    let clash: { id: string } | null = null;
    try {
      clash = await prisma.gpgKey.findUnique({ where: { fingerprint: parsed.fingerprint } });
    } catch {
      clash = null;
    }
    if (clash) return reply.status(409).send({ error: "That key is already on your account" });
    const row = await prisma.gpgKey.create({
      data: { userId: request.user.sub, keyId: parsed.keyId, publicKey, fingerprint: parsed.fingerprint },
      select: { id: true, keyId: true, fingerprint: true, createdAt: true },
    });
    await recordSecurityEvent(request.user.sub, "gpg_key_add", request, { fingerprint: parsed.fingerprint });
    return reply.status(201).send(row);
  });

  // DELETE /users/me/gpg-keys/:id — remove one of the caller's keys.
  app.delete("/users/me/gpg-keys/:id", { preHandler: [app.authenticate] }, async (request, reply) => {
    if (!sessionOnly(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const row = await prisma.gpgKey.findUnique({ where: { id } });
    if (!row || row.userId !== request.user.sub) return reply.status(404).send({ error: "Key not found" });
    await prisma.gpgKey.delete({ where: { id } });
    await recordSecurityEvent(request.user.sub, "gpg_key_remove", request, { fingerprint: row.fingerprint });
    return reply.status(204).send();
  });
}
