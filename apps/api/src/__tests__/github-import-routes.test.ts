/**
 * Import a repository from GitHub (#289): who may start or retry one, and what
 * is refused before anything is created. GitHub's API is stubbed and the job is
 * mocked; github-import.test.ts covers the job itself.
 */
import { vi, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

vi.mock("../prisma.js", () => {
  const prisma = {
    user: { findUnique: vi.fn() },
    organization: { findUnique: vi.fn() },
    orgMembership: { findUnique: vi.fn() },
    repo: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), count: vi.fn(), update: vi.fn(), updateMany: vi.fn(), delete: vi.fn() },
    repoRedirect: { findUnique: vi.fn().mockResolvedValue(null) },
    watch: { upsert: vi.fn() },
    githubIssueImport: { findUnique: vi.fn(), updateMany: vi.fn() },
    githubImportToken: { upsert: vi.fn() },
    // Retry's status change and the token are written in one transaction (#319).
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation((fn: (tx: typeof prisma) => unknown) => fn(prisma));
  return { prisma };
});
vi.mock("../github-issue-import.js", () => ({
  startIssueImport: vi.fn(),
  startIssueImportIfAsked: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../git-storage.js", async (orig) => ({
  ...(await orig<typeof import("../git-storage.js")>()),
  createBareRepo: vi.fn().mockResolvedValue("/srv/git/ada/hello-world.git"),
  removeBareRepo: vi.fn().mockResolvedValue(undefined),
  moveBareRepo: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../github-import.js", async (orig) => ({
  ...(await orig<typeof import("../github-import.js")>()),
  runGithubImport: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../github-import-queue.js", async (orig) => ({
  ...(await orig<typeof import("../github-import-queue.js")>()),
  runImportQueue: vi.fn().mockResolvedValue(undefined),
}));

import type { FastifyInstance } from "fastify";
import { prisma } from "../prisma.js";
import { createBareRepo, moveBareRepo, removeBareRepo } from "../git-storage.js";
import { runGithubImport } from "../github-import.js";
import { runImportQueue } from "../github-import-queue.js";
import { startIssueImport, startIssueImportIfAsked } from "../github-issue-import.js";
import { decryptSecret } from "../two-factor.js";
import { authHeader, createTestServer } from "./helpers/server.js";

const ADA = "user-ada";
const BOB = "user-bob";
const publicRepo = {
  full_name: "octocat/Hello-World", private: false, size: 108, description: "My first repository",
  topics: ["demo"], default_branch: "master",
};
// A person's own GitHub token (#319), and the server's, which must never stand in for it.
const TOKEN = "ghp_PersonsOwnToken0123456789abcdefABCD";
const SERVER_TOKEN = "ghp_ServerToken0123456789abcdefABCDEF";
const privateRepo = { ...publicRepo, private: true, permissions: { pull: true } };
const opened = (sealed: string) => decryptSecret(sealed, "forgehub github import token")?.toString("utf8");

describe("GitHub import routes", () => {
  let app: FastifyInstance;
  let ada: string;
  let bob: string;
  const fetchMock = vi.fn();

  beforeAll(async () => {
    app = await createTestServer();
    ada = await authHeader(app, ADA);
    bob = await authHeader(app, BOB);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ handle: "ada" } as never);
    vi.mocked(prisma.repo.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.repo.count).mockResolvedValue(0);
    vi.mocked(prisma.repo.create).mockImplementation((async ({ data }: { data: Record<string, unknown> }) => ({
      ...data, id: "repo-1", createdAt: new Date(), updatedAt: new Date(), owner: { handle: "ada" }, org: null, topics: [],
    })) as never);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function github(status: number, body: unknown, headers: Record<string, string> = {}) {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status, headers }));
  }
  /** The token kept for repo-1's import (#319): sealed, the same on create and update. */
  function keptToken(): string | undefined {
    const [{ where, create, update }] = vi.mocked(prisma.githubImportToken.upsert).mock.calls[0]! as unknown as [
      { where: { repoId: string }; create: { repoId: string; token: string }; update: { token: string } },
    ];
    expect([where.repoId, create.repoId, update.token]).toEqual(["repo-1", "repo-1", create.token]);
    expect(create.token).not.toContain(TOKEN);
    return opened(create.token);
  }
  /** The Authorization header of each request made to GitHub. */
  const authorizations = () => fetchMock.mock.calls.map(([, init]) => (init as { headers: Record<string, string> }).headers.Authorization);
  function importRepo(payload: Record<string, unknown>, token: string | null = ada) {
    return app.inject({
      method: "POST", url: "/repos", payload,
      headers: token ? { authorization: token } : {},
    });
  }

  describe("POST /repos with importFrom", () => {
    it("401 when signed out", async () => {
      const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World" }, null);
      expect(res.statusCode).toBe(401);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
      "https://evil.example/octocat/Hello-World",
      "https://github.com.evil.example/octocat/Hello-World",
      "file:///etc/passwd",
      "ext::sh -c id/x",
      "--upload-pack=id/x",
      "http://github.com/octocat/Hello-World",
    ])("400 for %j, without asking GitHub or creating anything", async (importFrom) => {
      const res = await importRepo({ name: "hello-world", importFrom });
      expect(res.statusCode).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(createBareRepo).not.toHaveBeenCalled();
    });

    it("400 when asked to start from a template too", async () => {
      const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World", template: "acme/starter" });
      expect(res.statusCode).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("403 for an organization the caller isn't in, before asking GitHub", async () => {
      vi.mocked(prisma.organization.findUnique).mockResolvedValue({ id: "org-1", handle: "acme" } as never);
      vi.mocked(prisma.orgMembership.findUnique).mockResolvedValue(null);
      const res = await importRepo({ name: "hello-world", owner: "acme", importFrom: "octocat/Hello-World" });
      expect(res.statusCode).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("404 with a clear message for a private or missing repository, and nothing created", async () => {
      github(404, { message: "Not Found" });
      const res = await importRepo({ name: "secret", importFrom: "https://github.com/octocat/secret" });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe(
        "There is no public repository at github.com/octocat/secret. To import a private one, give a GitHub token that can read it.",
      );
      expect(createBareRepo).not.toHaveBeenCalled();
      expect(prisma.repo.create).not.toHaveBeenCalled();
    });

    it("413 with a clear message for a repository over the cap, and nothing created", async () => {
      github(200, { ...publicRepo, size: 5 * 1024 * 1024 });
      const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World" });
      expect(res.statusCode).toBe(413);
      expect(res.json().error).toMatch(/1 GB/);
      expect(createBareRepo).not.toHaveBeenCalled();
    });

    it("409 for a name already taken, without spending a GitHub request", async () => {
      vi.mocked(prisma.repo.findUnique).mockResolvedValue({ id: "repo-0" } as never);
      const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World" });
      expect(res.statusCode).toBe(409);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("while another of the caller's imports is under way: in line behind it (#308)", async () => {
      vi.mocked(prisma.repo.count).mockResolvedValue(1);
      github(200, publicRepo);
      const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World" });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ importStatus: "queued" });
      expect(prisma.repo.count).toHaveBeenCalledWith({ where: { ownerId: ADA, importStatus: { in: ["importing", "queued"] } } });
      const { data } = vi.mocked(prisma.repo.create).mock.calls[0]![0] as { data: Record<string, unknown> };
      expect(data).toMatchObject({ importStatus: "queued", description: "My first repository" });
      expect(runGithubImport).not.toHaveBeenCalled();
      expect(runImportQueue).toHaveBeenCalledWith(expect.anything(), ADA);
    });

    it("201: a public repository in the importing state, with GitHub's description and topics, and the job started", async () => {
      github(200, publicRepo);
      const res = await importRepo({ name: "hello-world", visibility: "private", importFrom: "https://github.com/octocat/hello-world.git" });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ name: "hello-world", visibility: "public", importStatus: "importing", importSource: "octocat/Hello-World" });
      const { data } = vi.mocked(prisma.repo.create).mock.calls[0]![0] as { data: Record<string, unknown> };
      expect(data).toMatchObject({
        visibility: "PUBLIC", description: "My first repository", importSource: "octocat/Hello-World", importStatus: "importing",
        topics: { create: [{ topic: "demo" }] },
      });
      const [, repo, actor, source] = vi.mocked(runGithubImport).mock.calls[0]!;
      expect([repo, actor]).toEqual([{ id: "repo-1", storageKey: "ada/hello-world.git" }, ADA]);
      expect(source).toMatchObject({ owner: "octocat", name: "Hello-World", defaultBranch: "master" });
      // Then whatever waits behind it (#308).
      await vi.waitFor(() => expect(runImportQueue).toHaveBeenCalledWith(expect.anything(), ADA));
    });

    it("with importIssues: the issue import waits for the git history, then starts (#289, phase 2)", async () => {
      github(200, publicRepo);
      await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World", importIssues: true });
      const { data } = vi.mocked(prisma.repo.create).mock.calls[0]![0] as { data: Record<string, unknown> };
      expect(data.issueImport).toEqual({ create: {} });
      await vi.waitFor(() => expect(startIssueImportIfAsked).toHaveBeenCalledWith(expect.anything(), "repo-1"));
    });

    it("without it: no issue import", async () => {
      github(200, publicRepo);
      await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World" });
      const { data } = vi.mocked(prisma.repo.create).mock.calls[0]![0] as { data: Record<string, unknown> };
      expect(data).not.toHaveProperty("issueImport");
    });

    it("keeps a description the caller gave", async () => {
      github(200, publicRepo);
      await importRepo({ name: "hello-world", description: "Mine now", importFrom: "octocat/Hello-World" });
      const { data } = vi.mocked(prisma.repo.create).mock.calls[0]![0] as { data: Record<string, unknown> };
      expect(data.description).toBe("Mine now");
    });

    it("removes the bare repository it made when the row can't be written", async () => {
      github(200, publicRepo);
      vi.mocked(prisma.repo.create).mockRejectedValueOnce({ code: "P2002" });
      const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World" });
      expect(res.statusCode).toBe(409);
      expect(removeBareRepo).toHaveBeenCalledWith("ada/hello-world.git");
      expect(runGithubImport).not.toHaveBeenCalled();
    });

    describe("with the person's GitHub token (#319)", () => {
      beforeEach(() => {
        vi.stubEnv("FORGEHUB_GITHUB_TOKEN", SERVER_TOKEN);
      });

      it("201: a private repository it can pull comes over private, its token sealed for the job, never the server's", async () => {
        github(200, privateRepo);
        const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World", githubToken: ` ${TOKEN} ` });
        expect(res.statusCode).toBe(201);
        expect(res.json()).toMatchObject({ visibility: "private", importStatus: "importing" });
        expect(res.body).not.toContain(TOKEN);
        expect(authorizations()).toEqual([`Bearer ${TOKEN}`]);
        const { data } = vi.mocked(prisma.repo.create).mock.calls[0]![0] as { data: Record<string, unknown> };
        expect(data.visibility).toBe("PRIVATE");
        const sealed = (data.importToken as { create: { token: string } }).create.token;
        expect(sealed).not.toContain(TOKEN);
        expect(opened(sealed)).toBe(TOKEN);
        // Under its own key, never the TOTP secrets' one.
        expect(decryptSecret(sealed)).toBeNull();
        const [, , , source, token] = vi.mocked(runGithubImport).mock.calls[0]!;
        expect(source).toMatchObject({ private: true });
        expect(token).toBe(TOKEN);
      });

      it("a public repository stays public, and the token still does its requests", async () => {
        github(200, publicRepo);
        const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World", githubToken: TOKEN });
        expect(res.statusCode).toBe(201);
        const { data } = vi.mocked(prisma.repo.create).mock.calls[0]![0] as { data: Record<string, unknown> };
        expect(data.visibility).toBe("PUBLIC");
        expect(opened((data.importToken as { create: { token: string } }).create.token)).toBe(TOKEN);
        expect(authorizations()).toEqual([`Bearer ${TOKEN}`]);
        expect(vi.mocked(runGithubImport).mock.calls[0]![4]).toBe(TOKEN);
      });

      it("queued behind another import: the token goes with the row, for the queue", async () => {
        vi.mocked(prisma.repo.count).mockResolvedValue(1);
        github(200, privateRepo);
        const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World", githubToken: TOKEN });
        expect(res.statusCode).toBe(201);
        const { data } = vi.mocked(prisma.repo.create).mock.calls[0]![0] as { data: Record<string, unknown> };
        expect(data).toMatchObject({ visibility: "PRIVATE", importStatus: "queued" });
        expect(opened((data.importToken as { create: { token: string } }).create.token)).toBe(TOKEN);
        expect(runGithubImport).not.toHaveBeenCalled();
      });

      it("without one: a private repository the server's token can see is refused, saying a token would do", async () => {
        github(200, privateRepo);
        const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World" });
        expect(res.statusCode).toBe(404);
        expect(res.json().error).toBe(
          "There is no public repository at github.com/octocat/Hello-World. To import a private one, give a GitHub token that can read it.",
        );
        expect(authorizations()).toEqual([`Bearer ${SERVER_TOKEN}`]);
        expect(prisma.repo.create).not.toHaveBeenCalled();
      });

      it("without one, a public repository: no importToken, and none for the job", async () => {
        github(200, publicRepo);
        await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World" });
        const { data } = vi.mocked(prisma.repo.create).mock.calls[0]![0] as { data: Record<string, unknown> };
        expect(data).not.toHaveProperty("importToken");
        expect(vi.mocked(runGithubImport).mock.calls[0]![4]).toBeNull();
      });

      it("404 for a private repository the token can't pull, and nothing created", async () => {
        github(200, { ...privateRepo, permissions: { pull: false } });
        const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World", githubToken: TOKEN });
        expect(res.statusCode).toBe(404);
        expect(res.json().error).toBe("Your GitHub token can't read a repository at github.com/octocat/Hello-World.");
        expect(res.body).not.toContain(TOKEN);
        expect(createBareRepo).not.toHaveBeenCalled();
        expect(prisma.repo.create).not.toHaveBeenCalled();
      });

      it("400 when GitHub refuses the token, never naming it", async () => {
        github(401, { message: "Bad credentials" });
        const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World", githubToken: TOKEN });
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toBe("GitHub refused your token. It may have expired or been revoked: give a new one.");
        expect(res.body).not.toContain(TOKEN);
        expect(prisma.repo.create).not.toHaveBeenCalled();
      });

      it("503 when the token's own requests are used up, as the person's, not the server's", async () => {
        github(403, { message: "rate limit" }, { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000" });
        const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World", githubToken: TOKEN });
        expect(res.statusCode).toBe(503);
        expect(res.json().error).toMatch(/^Your GitHub token has used up its 5,000 requests for the hour\./);
        expect(res.body).not.toContain(TOKEN);
      });

      it.each([
        ["too short", "ghp_short"],
        ["a character a token never has", `${TOKEN}-x`],
        ["a header broken out of", `${TOKEN}\r\nX-Evil: 1`],
      ])("400 for a token %s, without asking GitHub or echoing it", async (_what, githubToken) => {
        const res = await importRepo({ name: "hello-world", importFrom: "octocat/Hello-World", githubToken });
        expect(res.statusCode).toBe(400);
        // Said plainly, pointing at the token rather than "Invalid body".
        expect(res.json().error).toBe("Enter a GitHub token");
        expect(res.body).not.toContain(TOKEN);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(createBareRepo).not.toHaveBeenCalled();
      });
    });
  });

  describe("DELETE /repos/:handle/:name/import/notice (#341)", () => {
    const noted = {
      id: "repo-1", name: "hello-world", visibility: "PUBLIC", storageKey: "ada/hello-world.git", ownerId: ADA,
      orgId: null, org: null, collaborators: [], teamAccess: [], archivedAt: null,
      importSource: "octocat/Hello-World", importStatus: null, importError: null,
      importNotice: "1 of the 4 Git LFS files didn't come over: 1 isn't on GitHub either (art/old.psd).",
      createdAt: new Date(), updatedAt: new Date(),
    };
    const dismiss = (token: string | null = ada) =>
      app.inject({ method: "DELETE", url: "/repos/ada/hello-world/import/notice", headers: token ? { authorization: token } : {} });

    beforeEach(() => {
      vi.mocked(prisma.repo.findFirst).mockResolvedValue(noted as never);
      vi.mocked(prisma.repo.update).mockResolvedValue({} as never);
    });

    it("is for the repository's admins only", async () => {
      expect((await dismiss(null)).statusCode).toBe(401);
      expect((await dismiss(bob)).statusCode).toBe(403);
      expect(prisma.repo.update).not.toHaveBeenCalled();
    });

    it("clears the note", async () => {
      expect((await dismiss()).statusCode).toBe(204);
      expect(prisma.repo.update).toHaveBeenCalledWith({ where: { id: "repo-1" }, data: { importNotice: null } });
    });

    it("is part of the repository as the page reads it", async () => {
      const res = await app.inject({ method: "GET", url: "/repos/ada/hello-world", headers: { authorization: ada } });
      expect(res.json().importNotice).toBe(noted.importNotice);
    });
  });

  describe("POST /repos/:handle/:name/import/retry", () => {
    const failed = {
      id: "repo-1", name: "hello-world", visibility: "PUBLIC", storageKey: "ada/hello-world.git", ownerId: ADA,
      orgId: null, org: null, collaborators: [], teamAccess: [], archivedAt: null,
      importSource: "octocat/Hello-World", importStatus: "failed", importError: "The server restarted during the import.",
    };
    const retry = (token: string | null = ada, payload?: Record<string, unknown>) =>
      app.inject({ method: "POST", url: "/repos/ada/hello-world/import/retry", payload, headers: token ? { authorization: token } : {} });

    beforeEach(() => {
      vi.mocked(prisma.repo.findFirst).mockResolvedValue(failed as never);
      vi.mocked(prisma.repo.updateMany).mockResolvedValue({ count: 1 } as never);
    });

    it("401 when signed out", async () => {
      expect((await retry(null)).statusCode).toBe(401);
    });

    it("404 for someone who can't see the repository", async () => {
      vi.mocked(prisma.repo.findFirst).mockResolvedValue({ ...failed, visibility: "PRIVATE" } as never);
      expect((await retry(bob)).statusCode).toBe(404);
    });

    it("403 for a reader who doesn't administer it", async () => {
      expect((await retry(bob)).statusCode).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("409 when there is no failed import", async () => {
      vi.mocked(prisma.repo.findFirst).mockResolvedValue({ ...failed, importStatus: null } as never);
      expect((await retry()).statusCode).toBe(409);
      vi.mocked(prisma.repo.findFirst).mockResolvedValue({ ...failed, importStatus: "importing" } as never);
      expect((await retry()).statusCode).toBe(409);
      expect(runGithubImport).not.toHaveBeenCalled();
    });

    it("checks GitHub again: a source gone private stays failed", async () => {
      github(404, { message: "Not Found" });
      expect((await retry()).statusCode).toBe(404);
      expect(prisma.repo.updateMany).not.toHaveBeenCalled();
      expect(runGithubImport).not.toHaveBeenCalled();
    });

    it("202: back to importing, and the job runs again", async () => {
      github(200, publicRepo);
      const res = await retry();
      expect(res.statusCode).toBe(202);
      expect(prisma.repo.updateMany).toHaveBeenCalledWith({
        where: { id: "repo-1", importStatus: "failed" },
        data: { importStatus: "importing", importError: null, importNotice: null },
      });
      const [, repo, actor, source] = vi.mocked(runGithubImport).mock.calls[0]!;
      expect([repo, actor]).toEqual([{ id: "repo-1", storageKey: "ada/hello-world.git" }, ADA]);
      expect(source).toMatchObject({ name: "Hello-World" });
    });

    it("while the owner's other imports are under way: back in line instead (#308)", async () => {
      vi.mocked(prisma.repo.count).mockImplementation((async (args: { where: { importStatus?: unknown } }) =>
        (args.where.importStatus ? 1 : 0)) as never);
      const res = await retry();
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ importStatus: "queued" });
      expect(prisma.repo.updateMany).toHaveBeenCalledWith({
        where: { id: "repo-1", importStatus: "failed" },
        data: { importStatus: "queued", importError: null, importNotice: null },
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(runGithubImport).not.toHaveBeenCalled();
      expect(runImportQueue).toHaveBeenCalledWith(expect.anything(), ADA);
    });

    it("409 when another retry got there first", async () => {
      github(200, publicRepo);
      vi.mocked(prisma.repo.updateMany).mockResolvedValue({ count: 0 } as never);
      expect((await retry()).statusCode).toBe(409);
      expect(runGithubImport).not.toHaveBeenCalled();
    });

    describe("with the person's GitHub token, given again (#319)", () => {
      const privateHere = { ...failed, visibility: "PRIVATE" };
      beforeEach(() => {
        vi.stubEnv("FORGEHUB_GITHUB_TOKEN", SERVER_TOKEN);
      });

      it("400 for a body that isn't a token, with nothing kept or asked", async () => {
        const res = await retry(ada, { githubToken: `${TOKEN}-x` });
        expect(res.statusCode).toBe(400);
        expect(res.body).not.toContain(TOKEN);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(prisma.githubImportToken.upsert).not.toHaveBeenCalled();
        expect(prisma.repo.updateMany).not.toHaveBeenCalled();
      });

      it("202: a private source into a private repository, the token kept once the checks pass and given to the job", async () => {
        vi.mocked(prisma.repo.findFirst).mockResolvedValue(privateHere as never);
        github(200, privateRepo);
        const res = await retry(ada, { githubToken: TOKEN });
        expect(res.statusCode).toBe(202);
        expect(res.body).not.toContain(TOKEN);
        expect(authorizations()).toEqual([`Bearer ${TOKEN}`]);
        expect(keptToken()).toBe(TOKEN);
        // Kept only after this retry won the row.
        expect(vi.mocked(prisma.githubImportToken.upsert).mock.invocationCallOrder[0])
          .toBeGreaterThan(vi.mocked(prisma.repo.updateMany).mock.invocationCallOrder[0]!);
        const [, , , source, token] = vi.mocked(runGithubImport).mock.calls[0]!;
        expect(source).toMatchObject({ private: true });
        expect(token).toBe(TOKEN);
      });

      it.each([
        ["can't read it", 200, { ...privateRepo, permissions: { pull: false } }, 404],
        ["is refused", 401, { message: "Bad credentials" }, 400],
      ])("when GitHub says the token %s: nothing kept, still failed", async (_what, status, body, code) => {
        vi.mocked(prisma.repo.findFirst).mockResolvedValue(privateHere as never);
        github(status, body);
        const res = await retry(ada, { githubToken: TOKEN });
        expect(res.statusCode).toBe(code);
        expect(res.body).not.toContain(TOKEN);
        expect(prisma.githubImportToken.upsert).not.toHaveBeenCalled();
        expect(prisma.repo.updateMany).not.toHaveBeenCalled();
        expect(runGithubImport).not.toHaveBeenCalled();
      });

      it("409 for a private source while the repository here is public: nothing kept, nothing run", async () => {
        github(200, privateRepo);
        const res = await retry(ada, { githubToken: TOKEN });
        expect(res.statusCode).toBe(409);
        expect(res.json().error).toBe(
          "github.com/octocat/Hello-World is private on GitHub and this repository is public. Make it private, then retry with a GitHub token that can read it.",
        );
        expect(prisma.githubImportToken.upsert).not.toHaveBeenCalled();
        expect(prisma.repo.updateMany).not.toHaveBeenCalled();
        expect(runGithubImport).not.toHaveBeenCalled();
      });

      it("without one: a source gone private is refused, saying a token would do", async () => {
        vi.mocked(prisma.repo.findFirst).mockResolvedValue(privateHere as never);
        github(200, privateRepo);
        const res = await retry();
        expect(res.statusCode).toBe(404);
        expect(res.json().error).toMatch(/To import a private one, give a GitHub token that can read it\.$/);
        expect(authorizations()).toEqual([`Bearer ${SERVER_TOKEN}`]);
        expect(runGithubImport).not.toHaveBeenCalled();
      });

      it("lost to another retry: 409, and no token kept", async () => {
        vi.mocked(prisma.repo.findFirst).mockResolvedValue(privateHere as never);
        vi.mocked(prisma.repo.count).mockImplementation((async (args: { where: { importStatus?: unknown } }) =>
          (args.where.importStatus ? 1 : 0)) as never);
        vi.mocked(prisma.repo.updateMany).mockResolvedValue({ count: 0 } as never);
        expect((await retry(ada, { githubToken: TOKEN })).statusCode).toBe(409);
        expect(prisma.githubImportToken.upsert).not.toHaveBeenCalled();
        expect(runImportQueue).not.toHaveBeenCalled();
      });

      it("back in line behind other imports: the token is kept in the same transaction, before the queue can pick it up", async () => {
        vi.mocked(prisma.repo.findFirst).mockResolvedValue(privateHere as never);
        vi.mocked(prisma.repo.count).mockImplementation((async (args: { where: { importStatus?: unknown } }) =>
          (args.where.importStatus ? 1 : 0)) as never);
        const res = await retry(ada, { githubToken: TOKEN });
        expect(res.statusCode).toBe(202);
        expect(res.json()).toEqual({ importStatus: "queued" });
        expect(keptToken()).toBe(TOKEN);
        const keptAt = vi.mocked(prisma.githubImportToken.upsert).mock.invocationCallOrder[0]!;
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(keptAt).toBeGreaterThan(vi.mocked(prisma.repo.updateMany).mock.invocationCallOrder[0]!);
        expect(keptAt).toBeLessThan(vi.mocked(runImportQueue).mock.invocationCallOrder[0]!);
        expect(fetchMock).not.toHaveBeenCalled();
      });
    });
  });

  describe("the issue import (#289, phase 2)", () => {
    const imported = {
      id: "repo-1", name: "hello-world", visibility: "PUBLIC", storageKey: "ada/hello-world.git", ownerId: ADA,
      orgId: null, org: null, collaborators: [], teamAccess: [], archivedAt: null, importSource: "octocat/Hello-World", importStatus: null,
    };
    beforeEach(() => {
      vi.mocked(prisma.repo.findFirst).mockResolvedValue(imported as never);
    });

    it("anyone who can read the repository sees how far it has got", async () => {
      vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValueOnce({
        repoId: "repo-1", stage: "comments", page: 3, issues: 140, pulls: 37, comments: 212, releases: 0, waitUntil: new Date(Date.now() + 600_000), error: null,
      } as never);
      const res = await app.inject({ method: "GET", url: "/repos/ada/hello-world/import/issues", headers: { authorization: bob } });
      expect(res.json()).toEqual({
        import: { source: "octocat/Hello-World", stage: "comments", issues: 140, pulls: 37, comments: 212, releases: 0, waitUntil: expect.any(String), error: null },
      });
      vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValueOnce(null);
      expect((await app.inject({ method: "GET", url: "/repos/ada/hello-world/import/issues" })).json()).toEqual({ import: null });
    });

    it("Retry: admins only, and only a stopped one", async () => {
      const retry = (token: string) => app.inject({ method: "POST", url: "/repos/ada/hello-world/import/issues/retry", headers: { authorization: token } });
      expect((await retry(bob)).statusCode).toBe(403);
      vi.mocked(prisma.githubIssueImport.updateMany).mockResolvedValueOnce({ count: 0 } as never);
      expect((await retry(ada)).statusCode).toBe(409);
      expect(startIssueImport).not.toHaveBeenCalled();
      vi.mocked(prisma.githubIssueImport.updateMany).mockResolvedValueOnce({ count: 1 } as never);
      expect((await retry(ada)).statusCode).toBe(202);
      expect(prisma.githubIssueImport.updateMany).toHaveBeenLastCalledWith({ where: { repoId: "repo-1", error: { not: null } }, data: { error: null } });
      expect(startIssueImport).toHaveBeenCalledWith(expect.anything(), "repo-1");
      // No token given: none kept, the job reads GitHub as before.
      expect(prisma.githubImportToken.upsert).not.toHaveBeenCalled();
    });

    describe("Retry with the person's GitHub token, given again (#319)", () => {
      const retry = (payload: Record<string, unknown>) =>
        app.inject({ method: "POST", url: "/repos/ada/hello-world/import/issues/retry", payload, headers: { authorization: ada } });

      it("400 for a body that isn't a token, with nothing cleared, kept or started", async () => {
        const res = await retry({ githubToken: "ghp_short" });
        expect(res.statusCode).toBe(400);
        expect(prisma.githubIssueImport.updateMany).not.toHaveBeenCalled();
        expect(prisma.githubImportToken.upsert).not.toHaveBeenCalled();
        expect(startIssueImport).not.toHaveBeenCalled();
      });

      it("409 with no stopped issue import: the token isn't kept", async () => {
        vi.mocked(prisma.githubIssueImport.updateMany).mockResolvedValueOnce({ count: 0 } as never);
        expect((await retry({ githubToken: TOKEN })).statusCode).toBe(409);
        expect(prisma.githubImportToken.upsert).not.toHaveBeenCalled();
      });

      it("202: the token kept, sealed, before the job starts", async () => {
        vi.mocked(prisma.githubIssueImport.updateMany).mockResolvedValueOnce({ count: 1 } as never);
        const res = await retry({ githubToken: TOKEN });
        expect(res.statusCode).toBe(202);
        expect(res.body).not.toContain(TOKEN);
        expect(keptToken()).toBe(TOKEN);
        expect(vi.mocked(prisma.githubImportToken.upsert).mock.invocationCallOrder[0])
          .toBeLessThan(vi.mocked(startIssueImport).mock.invocationCallOrder[0]!);
        expect(startIssueImport).toHaveBeenCalledWith(expect.anything(), "repo-1");
      });
    });
  });

  it("refuses to delete a repository while it imports", async () => {
    vi.mocked(prisma.repo.findFirst).mockResolvedValue({
      id: "repo-1", name: "hello-world", storageKey: "ada/hello-world.git", ownerId: ADA, orgId: null, org: null, importStatus: "importing",
    } as never);
    const res = await app.inject({ method: "DELETE", url: "/repos/ada/hello-world", headers: { authorization: ada } });
    expect(res.statusCode).toBe(409);
    expect(prisma.repo.delete).not.toHaveBeenCalled();
    expect(removeBareRepo).not.toHaveBeenCalled();
  });

  it("refuses the legacy rename while it imports", async () => {
    vi.mocked(prisma.repo.findFirst).mockResolvedValue({
      id: "repo-1", name: "hello-world", storageKey: "ada/hello-world.git", ownerId: ADA, orgId: null, owner: { handle: "ada" }, importStatus: "importing",
    } as never);
    const res = await app.inject({ method: "PATCH", url: "/repos/hello-world/rename", headers: { authorization: ada }, payload: { name: "hi" } });
    expect(res.statusCode).toBe(409);
    expect(moveBareRepo).not.toHaveBeenCalled();
  });
});
