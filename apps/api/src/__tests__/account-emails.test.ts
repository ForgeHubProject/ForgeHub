import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../prisma.js", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
    },
    emailAddress: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
    },
    $transaction: vi.fn((args: unknown[]) => Promise.all(args)),
  },
}));

vi.mock("../mailer.js", () => ({
  sendMail: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../security-log.js", () => ({
  recordSecurityEvent: vi.fn().mockResolvedValue(undefined),
}));

import type { FastifyInstance } from "fastify";
import { prisma } from "../prisma.js";
import { buildServer } from "../server.js";
import { authHeader } from "./helpers/server.js";

const ME = { id: "u1", email: "alice@example.com", handle: "alice", showEmail: false };

describe("account emails (#258)", () => {
  let app: FastifyInstance;
  let storageRoot: string;

  beforeAll(async () => {
    process.env["JWT_SECRET"] = "test-secret-at-least-16-chars";
    storageRoot = await mkdtemp(join(tmpdir(), "fh-emails-test-"));
    process.env["GIT_STORAGE_ROOT"] = storageRoot;
    app = await buildServer();
  }, 30_000);

  afterAll(async () => {
    await app.close();
    delete process.env["GIT_STORAGE_ROOT"];
    delete process.env["JWT_SECRET"];
    await rm(storageRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.user.findUniqueOrThrow).mockResolvedValue(ME as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue(null as never);
  });

  it("lists the primary and alternate addresses", async () => {
    vi.mocked(prisma.emailAddress.findMany).mockResolvedValue([
      { id: "e1", email: "alt@example.com", verifiedAt: new Date(), createdAt: new Date() },
    ] as never);
    const res = await app.inject({
      method: "GET",
      url: "/users/me/emails",
      headers: { authorization: await authHeader(app, "u1") },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.primary).toBe("alice@example.com");
    expect(body.showEmailOnCommits).toBe(false);
    expect(body.emails).toHaveLength(1);
    expect(body.emails[0].verified).toBe(true);
  });

  it("adds an address and sends verification mail", async () => {
    vi.mocked(prisma.emailAddress.count).mockResolvedValue(0 as never);
    vi.mocked(prisma.emailAddress.create).mockResolvedValue({ id: "e2", email: "new@example.com" } as never);
    const res = await app.inject({
      method: "POST",
      url: "/users/me/emails",
      headers: { authorization: await authHeader(app, "u1") },
      payload: { email: "new@example.com" },
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).email).toBe("new@example.com");
    expect(prisma.emailAddress.create).toHaveBeenCalled();
  });

  it("refuses an address already on another account", async () => {
    vi.mocked(prisma.emailAddress.count).mockResolvedValue(0 as never);
    vi.mocked(prisma.emailAddress.findUnique).mockResolvedValue({ id: "x", email: "taken@example.com" } as never);
    const res = await app.inject({
      method: "POST",
      url: "/users/me/emails",
      headers: { authorization: await authHeader(app, "u1") },
      payload: { email: "taken@example.com" },
    });
    expect(res.statusCode).toBe(409);
  });

  it("promotes a verified alternate to primary", async () => {
    vi.mocked(prisma.emailAddress.findUnique).mockResolvedValue({
      id: "e1", email: "alt@example.com", verifiedAt: new Date(), userId: "u1",
    } as never);
    vi.mocked(prisma.user.findUniqueOrThrow).mockResolvedValue({ email: "alice@example.com" } as never);
    vi.mocked(prisma.$transaction).mockResolvedValue([] as never);
    const res = await app.inject({
      method: "POST",
      url: "/users/me/emails/e1/primary",
      headers: { authorization: await authHeader(app, "u1") },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).primary).toBe("alt@example.com");
  });

  it("refuses to promote an unverified address", async () => {
    vi.mocked(prisma.emailAddress.findUnique).mockResolvedValue({
      id: "e1", email: "alt@example.com", verifiedAt: null, userId: "u1",
    } as never);
    const res = await app.inject({
      method: "POST",
      url: "/users/me/emails/e1/primary",
      headers: { authorization: await authHeader(app, "u1") },
    });
    expect(res.statusCode).toBe(400);
  });

  it("sets email privacy", async () => {
    vi.mocked(prisma.user.update).mockResolvedValue({ showEmail: true } as never);
    const res = await app.inject({
      method: "PUT",
      url: "/users/me/email-privacy",
      headers: { authorization: await authHeader(app, "u1") },
      payload: { showEmail: true },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).showEmail).toBe(true);
  });
});
