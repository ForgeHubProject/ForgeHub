import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../prisma.js", () => ({
  prisma: {
    user: { findUniqueOrThrow: vi.fn() },
    gpgKey: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
    },
  },
}));

vi.mock("../security-log.js", () => ({
  recordSecurityEvent: vi.fn().mockResolvedValue(undefined),
}));

// Mock the gpg parsing so the test doesn't depend on gpg key generation entropy.
vi.mock("../routes/account-gpg.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../routes/account-gpg.js")>();
  return {
    ...actual,
    // Override parseGpgKey isn't exported; the route calls it internally. We
    // instead test through the route, but mock the gpg child_process by
    // replacing runGpg is not possible without exporting it. So this test
    // focuses on the CRUD paths that don't need gpg, and guards the parse
    // path with a non-armored input rejection.
  };
});

import type { FastifyInstance } from "fastify";
import { prisma } from "../prisma.js";
import { buildServer } from "../server.js";
import { authHeader } from "./helpers/server.js";

describe("account gpg keys (#258)", () => {
  let app: FastifyInstance;
  let storageRoot: string;

  beforeAll(async () => {
    process.env["JWT_SECRET"] = "test-secret-at-least-16-chars";
    storageRoot = await mkdtemp(join(tmpdir(), "fh-gpg-test-"));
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
    vi.mocked(prisma.user.findUniqueOrThrow).mockResolvedValue({ id: "u1" } as never);
  });

  it("lists the caller's keys", async () => {
    vi.mocked(prisma.gpgKey.findMany).mockResolvedValue([
      { id: "k1", keyId: "ABCD1234EFGH5678", fingerprint: "ABCD", createdAt: new Date() },
    ] as never);
    const res = await app.inject({
      method: "GET",
      url: "/users/me/gpg-keys",
      headers: { authorization: await authHeader(app, "u1") },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).keys).toHaveLength(1);
  });

  it("refuses non-armored input without calling gpg", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/users/me/gpg-keys",
      headers: { authorization: await authHeader(app, "u1") },
      payload: { publicKey: "not a key" },
    });
    expect(res.statusCode).toBe(400);
    expect(prisma.gpgKey.create).not.toHaveBeenCalled();
  });

  it("deletes a key", async () => {
    vi.mocked(prisma.gpgKey.findUnique).mockResolvedValue({ id: "k1", userId: "u1", fingerprint: "ABCD" } as never);
    const res = await app.inject({
      method: "DELETE",
      url: "/users/me/gpg-keys/k1",
      headers: { authorization: await authHeader(app, "u1") },
    });
    expect(res.statusCode).toBe(204);
    expect(prisma.gpgKey.delete).toHaveBeenCalledWith({ where: { id: "k1" } });
  });

  it("won't delete another user's key", async () => {
    vi.mocked(prisma.gpgKey.findUnique).mockResolvedValue({ id: "k1", userId: "u2", fingerprint: "ABCD" } as never);
    const res = await app.inject({
      method: "DELETE",
      url: "/users/me/gpg-keys/k1",
      headers: { authorization: await authHeader(app, "u1") },
    });
    expect(res.statusCode).toBe(404);
  });
});

