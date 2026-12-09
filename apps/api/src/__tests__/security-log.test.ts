import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../prisma.js", () => ({
  prisma: {
    user: { findUniqueOrThrow: vi.fn() },
    securityEvent: { findMany: vi.fn() },
  },
}));

import type { FastifyInstance } from "fastify";
import { prisma } from "../prisma.js";
import { buildServer } from "../server.js";
import { authHeader } from "./helpers/server.js";

describe("security log (#258)", () => {
  let app: FastifyInstance;
  let storageRoot: string;

  beforeAll(async () => {
    process.env["JWT_SECRET"] = "test-secret-at-least-16-chars";
    storageRoot = await mkdtemp(join(tmpdir(), "fh-seclog-"));
    process.env["GIT_STORAGE_ROOT"] = storageRoot;
    app = await buildServer();
  }, 30_000);

  afterAll(async () => {
    await app.close();
    delete process.env["GIT_STORAGE_ROOT"];
    delete process.env["JWT_SECRET"];
    await rm(storageRoot, { recursive: true, force: true });
  });

  it("returns the user's own events, newest first", async () => {
    const events = [
      { id: "e2", kind: "password_change", ip: "1.2.3.4", userAgent: "curl", meta: null, createdAt: new Date("2026-12-08T10:00:00Z") },
      { id: "e1", kind: "sign_in", ip: "1.2.3.4", userAgent: "curl", meta: null, createdAt: new Date("2026-12-08T09:00:00Z") },
    ];
    vi.mocked(prisma.securityEvent.findMany).mockResolvedValue(events as never);
    vi.mocked(prisma.user.findUniqueOrThrow).mockResolvedValue({ id: "u1", handle: "alice" } as never);
    const res = await app.inject({
      method: "GET",
      url: "/users/me/security-log",
      headers: { authorization: await authHeader(app, "u1") },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.events).toHaveLength(2);
    expect(body.events[0].kind).toBe("password_change");
    expect(prisma.securityEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: "u1" },
      orderBy: { createdAt: "desc" },
    }));
  });
});
