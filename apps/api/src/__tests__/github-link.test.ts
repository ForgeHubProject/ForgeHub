import { vi, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

vi.mock("../prisma.js", () => {
  const table = () => ({ findMany: vi.fn(), update: vi.fn() });
  return {
    prisma: {
      githubIdentity: { findUnique: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
      repo: { findMany: vi.fn() },
      issue: table(), issueComment: table(), pullRequest: table(), pullRequestComment: table(), release: table(),
      $transaction: vi.fn(async (ops: unknown[]) => Promise.all(ops)),
    },
  };
});
vi.mock("../ghost.js", () => ({ findGhost: vi.fn() }));

import { prisma } from "../prisma.js";
import { findGhost } from "../ghost.js";
import { createTestServer, authHeader } from "./helpers/server.js";
import type { FastifyInstance } from "fastify";

// ─── Part 1: setup ───────────────────────────────────────────────────────────

const ME = "user-me";
const OTHER = "user-other";
const REDIRECT = "https://forgehub.example/settings/github";
const db = vi.mocked(prisma.githubIdentity);
const TABLES = ["issue", "issueComment", "pullRequest", "pullRequestComment", "release"] as const;
const table = (name: (typeof TABLES)[number]) => vi.mocked(prisma[name] as unknown as { findMany: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> });
let app: FastifyInstance;

// ─── Part 2: helpers ─────────────────────────────────────────────────────────

function fakeGithub(user: object = { id: 583231, login: "octocat" }) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.includes("login/oauth/access_token")) return Response.json({ access_token: "gho_test" });
    if (url === "https://api.github.com/user") return Response.json(user);
    return new Response("", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function call(method: "GET" | "POST" | "DELETE", url: string, userId?: string, payload?: object) {
  const headers = userId ? { authorization: await authHeader(app, userId) } : {};
  return app.inject({ method, url, headers, payload });
}

async function start(userId: string) {
  const res = await call("POST", "/user/github/start", userId);
  return new URL(res.json().url).searchParams.get("state")!;
}

function finish(userId: string, state: string) {
  return call("POST", "/user/github/finish", userId, { code: "code-from-github", state });
}

function savesLink() {
  db.findUnique.mockResolvedValue(null);
  db.upsert.mockImplementation((async ({ create }: any) => ({ ...create, createdAt: new Date("2026-11-28") })) as never);
}

// ─── Part 3: tests ───────────────────────────────────────────────────────────

describe("Link a GitHub account (#320)", () => {
  beforeAll(async () => { app = await createTestServer(); });
  afterAll(async () => { await app.close(); });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("FORGEHUB_GITHUB_CLIENT_ID", "client-id");
    vi.stubEnv("FORGEHUB_GITHUB_CLIENT_SECRET", "client-secret");
    vi.stubEnv("PUBLIC_URL", "https://forgehub.example/");
    vi.mocked(findGhost).mockResolvedValue({ id: "ghost-id" });
    vi.mocked(prisma.repo.findMany).mockResolvedValue([]);
    for (const name of TABLES) table(name).findMany.mockResolvedValue([]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("needs a login", async () => {
    expect((await call("GET", "/user/github")).statusCode).toBe(401);
  });

  it("shows the linked account", async () => {
    db.findUnique.mockResolvedValue({ githubId: 583231, login: "octocat", createdAt: new Date("2026-11-28") } as never);
    const res = await call("GET", "/user/github", ME);
    expect(res.json()).toEqual({
      enabled: true,
      link: { githubId: 583231, login: "octocat", linkedAt: "2026-11-28T00:00:00.000Z" },
      claimable: 0,
    });
  });

  it("is off without the OAuth app settings", async () => {
    vi.stubEnv("FORGEHUB_GITHUB_CLIENT_SECRET", "");
    const res = await call("POST", "/user/github/start", ME);
    expect(res.statusCode).toBe(503);
  });

  it("sends GitHub back to PUBLIC_URL's settings page, whatever the browser asks", async () => {
    const res = await call("POST", "/user/github/start", ME, { redirectUri: "https://evil.example/settings/github" });
    expect(new URL(res.json().url).searchParams.get("redirect_uri")).toBe(REDIRECT);
  });

  it("gives a GitHub link with a state and no scope", async () => {
    const res = await call("POST", "/user/github/start", ME);
    const url = new URL(res.json().url);
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("state")).toBeTruthy();
    expect(url.searchParams.has("scope")).toBe(false);
  });

  it("saves GitHub's number id and never the token", async () => {
    const fetchMock = fakeGithub();
    savesLink();
    const res = await finish(ME, await start(ME));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)).redirect_uri).toBe(REDIRECT);
    const saved = db.upsert.mock.calls[0]![0] as any;
    expect(saved.create).toEqual({ userId: ME, githubId: 583231, login: "octocat" });
    expect(JSON.stringify(saved)).not.toContain("gho_test");
  });

  it("uses a state only once", async () => {
    fakeGithub();
    savesLink();
    const state = await start(ME);
    expect((await finish(ME, state)).statusCode).toBe(200);
    expect((await finish(ME, state)).statusCode).toBe(400);
  });

  it("refuses a state someone else started", async () => {
    const fetchMock = fakeGithub();
    expect((await finish(ME, await start(OTHER))).statusCode).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a made-up state", async () => {
    fakeGithub();
    expect((await finish(ME, "made-up")).statusCode).toBe(400);
  });

  it("refuses a GitHub account linked to someone else", async () => {
    fakeGithub();
    db.findUnique.mockResolvedValue({ userId: OTHER } as never);
    expect((await finish(ME, await start(ME))).statusCode).toBe(409);
    expect(db.upsert).not.toHaveBeenCalled();
  });

  it("fails cleanly when GitHub's answer is bad", async () => {
    fakeGithub({ id: "not-a-number", login: "octocat" });
    expect((await finish(ME, await start(ME))).statusCode).toBe(502);
  });

  it("unlinks only my account", async () => {
    db.deleteMany.mockResolvedValue({ count: 1 } as never);
    expect((await call("DELETE", "/user/github", ME)).statusCode).toBe(204);
    expect(db.deleteMany).toHaveBeenCalledWith({ where: { userId: ME } });
  });
});

describe("Claim work imported from GitHub (#324)", () => {
  const LINKED = { userId: ME, githubId: 583231, login: "octocat", createdAt: new Date("2026-11-28") };
  const repo = (id: string, visibility: "PUBLIC" | "PRIVATE", ownerId: string) =>
    ({ id, visibility, ownerId, collaborators: [], org: null, teamAccess: [] });
  const row = (id: string) => ({ id, updatedAt: new Date("2025-01-02T03:04:05Z") });

  beforeAll(async () => { app = await createTestServer(); });
  afterAll(async () => { await app.close(); });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(findGhost).mockResolvedValue({ id: "ghost-id" });
    vi.mocked(prisma.repo.findMany).mockResolvedValue([]);
    for (const name of TABLES) table(name).findMany.mockResolvedValue([]);
  });

  it("needs a linked GitHub account", async () => {
    db.findUnique.mockResolvedValue(null);
    expect((await call("POST", "/user/github/claim", ME)).statusCode).toBe(409);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("counts what I can claim", async () => {
    db.findUnique.mockResolvedValue(LINKED as never);
    table("issue").findMany.mockResolvedValue([row("is-1")]);
    table("issueComment").findMany.mockResolvedValue([row("ic-1"), row("ic-2")]);
    expect((await call("GET", "/user/github", ME)).json().claimable).toBe(3);
  });

  it("claims only the ghost's unclaimed rows imported under my GitHub id, in repositories I can read", async () => {
    db.findUnique.mockResolvedValue(LINKED as never);
    vi.mocked(prisma.repo.findMany).mockResolvedValue([
      repo("r-public", "PUBLIC", OTHER), repo("r-mine", "PRIVATE", ME), repo("r-hidden", "PRIVATE", OTHER),
    ] as never);
    for (const name of TABLES) table(name).findMany.mockResolvedValue([row(`${name}-1`)]);

    const res = await call("POST", "/user/github/claim", ME);
    expect(res.json()).toEqual({ claimed: 5 });

    const mine = { importedAuthorId: 583231, authorId: "ghost-id", importedAuthor: { not: null } };
    const repoId = { in: ["r-public", "r-mine"] };
    const select = { id: true, updatedAt: true };
    expect(table("issue").findMany).toHaveBeenCalledWith({ where: { ...mine, repoId }, select });
    expect(table("issueComment").findMany).toHaveBeenCalledWith({ where: { ...mine, issue: { repoId } }, select });
    expect(table("pullRequest").findMany).toHaveBeenCalledWith({ where: { ...mine, repoId }, select });
    expect(table("pullRequestComment").findMany).toHaveBeenCalledWith({ where: { ...mine, pullRequest: { repoId } }, select });
    expect(table("release").findMany).toHaveBeenCalledWith({ where: { ...mine, repoId }, select });
    for (const name of TABLES) {
      expect(table(name).update).toHaveBeenCalledWith({
        where: { id: `${name}-1` },
        data: { authorId: ME, importedAuthor: null, updatedAt: new Date("2025-01-02T03:04:05Z") },
      });
    }
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("claims nothing without a ghost, and never creates one", async () => {
    db.findUnique.mockResolvedValue(LINKED as never);
    vi.mocked(findGhost).mockResolvedValue(null);
    expect((await call("POST", "/user/github/claim", ME)).json()).toEqual({ claimed: 0 });
    expect(prisma.repo.findMany).not.toHaveBeenCalled();
  });
});
