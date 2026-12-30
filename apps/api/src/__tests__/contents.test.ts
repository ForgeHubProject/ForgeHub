/**
 * POST /contents (#254): web commits through the API, against a real repo.
 * The commit mechanics are web-commit.test.ts's; here, the route's rules:
 * who may commit, protected branches, sizes, and the push follow-ups.
 */
import { vi, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

vi.mock("../prisma.js", () => ({
  prisma: {
    repo: { findFirst: vi.fn() },
    user: { findUnique: vi.fn() },
    protectedBranch: { findFirst: vi.fn() },
    personalAccessToken: { findUnique: vi.fn(), update: vi.fn() },
    // Git LFS locks (#305): none, unless a test says otherwise.
    lfsLock: { findMany: vi.fn(async () => []) },
    // Git LFS storage (#344): the owner stores nothing yet, unless a test says otherwise.
    lfsObject: {
      upsert: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 0 })),
      aggregate: vi.fn(async () => ({ _sum: { size: null } })),
      findMany: vi.fn(async () => []),
    },
    repoLfsObject: { upsert: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
  },
}));
vi.mock("../git-push-shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../git-push-shared.js")>()),
  runPostReceiveEffects: vi.fn().mockResolvedValue(undefined),
}));

import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { prisma } from "../prisma.js";
import { runPostReceiveEffects } from "../git-push-shared.js";
import { createTestRepo, makeCommit, type TestRepo } from "./helpers/git.js";
import { authHeader, createTestServer } from "./helpers/server.js";
import { lfsObjectSize } from "../git-storage.js";

const execFile = promisify(execFileCb);
const OWNER = "user-owner";
const MOCK_REPO = {
  id: "repo-1", name: "site", visibility: "PUBLIC", storageKey: "acme/site.git",
  ownerId: OWNER, orgId: null, collaborators: [], teamAccess: [], org: null,
};

let repo: TestRepo;
let app: FastifyInstance;
let token: string;
let tip: string;

beforeAll(async () => {
  repo = await createTestRepo("acme/site.git");
  tip = await makeCommit(repo.workDir, { "README.md": "# Site\n" }, "initial");
  app = await createTestServer();
  token = await authHeader(app, OWNER);
}, 30_000);
afterAll(async () => { await app.close(); await repo.cleanup(); });
beforeEach(() => {
  vi.mocked(prisma.repo.findFirst).mockResolvedValue(MOCK_REPO as never);
  vi.mocked(prisma.user.findUnique).mockResolvedValue({ handle: "owner", displayName: "Olive Owner", email: "olive@forgehub.io" } as never);
  vi.mocked(prisma.protectedBranch.findFirst).mockResolvedValue(null as never);
  vi.mocked(runPostReceiveEffects).mockClear();
});

const post = (payload: object, auth: string | null = token) =>
  app.inject({ method: "POST", url: "/repos/acme/site/contents", headers: auth ? { authorization: auth } : {}, payload });
const show = async (ref: string, p: string) =>
  (await execFile("git", ["--git-dir", repo.bareRepoPath, "show", `${ref}:${p}`], { cwd: repo.bareRepoPath })).stdout;

describe("POST /repos/:handle/:name/contents", () => {
  it("commits a new file to the branch and runs the push follow-ups", async () => {
    const res = await post({
      branch: "main", expectedSha: tip, message: "Create docs/intro.md", description: "First page",
      changes: [{ path: "docs/intro.md", content: "Hello\n" }],
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ branch: "main", parent: tip });
    tip = res.json().sha;
    expect(await show("main", "docs/intro.md")).toBe("Hello\n");
    const { stdout } = await execFile("git", ["--git-dir", repo.bareRepoPath, "log", "-1", "--format=%an|%B", "main"], { cwd: repo.bareRepoPath });
    expect(stdout.trim()).toBe("Olive Owner|Create docs/intro.md\n\nFirst page");
    expect(runPostReceiveEffects).toHaveBeenCalledWith(
      expect.anything(), { id: "repo-1", storageKey: "acme/site.git" }, OWNER, repo.bareRepoPath, expect.any(Map),
    );
  });

  it("uploads base64 content byte for byte", async () => {
    const bytes = Buffer.from([0, 1, 2, 250, 255]);
    const res = await post({
      branch: "main", message: "Upload", changes: [{ path: "bin/data.bin", content: bytes.toString("base64"), encoding: "base64" }],
    });
    expect(res.statusCode).toBe(201);
    const { stdout } = await execFile("git", ["--git-dir", repo.bareRepoPath, "show", "main:bin/data.bin"], { cwd: repo.bareRepoPath, encoding: "buffer" });
    expect(Buffer.compare(stdout, bytes)).toBe(0);
  });

  it("refuses a protected branch, and allows a new branch from it", async () => {
    vi.mocked(prisma.protectedBranch.findFirst).mockImplementation((async (args: { where: { branch: string } }) =>
      args.where.branch === "main" ? { requirePullRequest: true } : null) as never);
    const direct = await post({ branch: "main", message: "x", changes: [{ path: "x.txt", content: "x" }] });
    expect(direct.statusCode).toBe(409);
    expect(direct.json().protection).toBe(true);

    const proposal = await post({ branch: "main", newBranch: "owner-patch-1", message: "x", changes: [{ path: "x.txt", content: "x" }] });
    expect(proposal.statusCode).toBe(201);
    expect(proposal.json().branch).toBe("owner-patch-1");
    expect(await show("owner-patch-1", "x.txt")).toBe("x");
  });

  it("refuses a stale edit with 409 and a missing file with 404", async () => {
    const stale = await post({ branch: "main", expectedSha: "0".repeat(40), message: "x", changes: [{ path: "README.md", content: "late" }] });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().reason).toBe("moved");
    const missing = await post({ branch: "main", message: "x", changes: [{ path: "nope.txt", delete: true }] });
    expect(missing.statusCode).toBe(404);
  });

  it("checks the request: message, changes, sizes, sign-in and write access", async () => {
    expect((await post({ branch: "main", message: " ", changes: [{ path: "a", content: "a" }] })).statusCode).toBe(400);
    expect((await post({ branch: "main", message: "x", changes: [] })).statusCode).toBe(400);
    expect((await post({ branch: "main", message: "x", changes: [{ path: "a" }] })).statusCode).toBe(400);
    expect((await post({ branch: "main", newBranch: "bad name", message: "x", changes: [{ path: "a", content: "a" }] })).statusCode).toBe(400);
    const big = Buffer.alloc(25 * 1024 * 1024 + 1).toString("base64");
    expect((await post({ branch: "main", message: "x", changes: [{ path: "big", content: big, encoding: "base64" }] })).statusCode).toBe(413);
    expect((await post({ branch: "main", message: "x", changes: [{ path: "a", content: "a" }] }, null)).statusCode).toBe(401);
    const stranger = await authHeader(app, "stranger");
    expect((await post({ branch: "main", message: "x", changes: [{ path: "a", content: "a" }] }, stranger)).statusCode).toBe(403);
  });
});

describe("POST /contents with Git LFS (#344)", () => {
  const PSD = Buffer.concat([Buffer.from("8BPS"), Buffer.alloc(40_000, 5)]);
  const oid = createHash("sha256").update(PSD).digest("hex");
  const upload = (path: string, bytes = PSD) =>
    post({ branch: "main", message: `Upload ${path}`, changes: [{ path, content: bytes.toString("base64"), encoding: "base64" }] });

  beforeAll(async () => {
    const res = await post({ branch: "main", message: "Track psd", changes: [{ path: ".gitattributes", content: "*.psd filter=lfs diff=lfs merge=lfs -text\n" }] });
    expect(res.statusCode).toBe(201);
  });
  afterEach(() => {
    delete process.env["FORGEHUB_LFS"];
    delete process.env["FORGEHUB_LFS_MAX_OBJECT_BYTES"];
    delete process.env["FORGEHUB_LFS_QUOTA_BYTES"];
    delete process.env["FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS"];
    delete process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"];
    vi.mocked(prisma.lfsObject.aggregate).mockImplementation((async () => ({ _sum: { size: null } })) as never);
  });

  it("stores the upload as an LFS object linked to the repository, and commits its pointer", async () => {
    const res = await upload("art/poster.psd");
    expect(res.statusCode).toBe(201);
    expect(res.json().lfs).toEqual(["art/poster.psd"]);
    expect(await show("main", "art/poster.psd")).toBe(`version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${PSD.length}\n`);
    expect(await lfsObjectSize(oid)).toBe(PSD.length);
    expect(prisma.repoLfsObject.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: { repoId: "repo-1", oid } }));
  });

  it("refuses a file over the server's LFS limit with 413, and one over the owner's cap with 507", async () => {
    process.env["FORGEHUB_LFS_MAX_OBJECT_BYTES"] = "1000";
    const big = await upload("art/big.psd");
    expect(big.statusCode).toBe(413);
    expect(big.json()).toMatchObject({ reason: "lfs", error: expect.stringContaining("'art/big.psd' is 39.1 KiB, over this server's limit of 1000 bytes") });
    delete process.env["FORGEHUB_LFS_MAX_OBJECT_BYTES"];

    process.env["FORGEHUB_LFS_QUOTA_BYTES"] = String(50_000);
    // The owner stores 30 000 bytes; this repository, nothing.
    vi.mocked(prisma.lfsObject.aggregate).mockImplementation((async ({ where }: any) => ({
      _sum: { size: where?.repos?.some?.repoId ? null : BigInt(30_000) },
    })) as never);
    const capped = await upload("art/capped.psd", Buffer.concat([PSD, Buffer.from("capped")]));
    expect(capped.statusCode).toBe(507);
    expect(capped.json().error).toContain("the repository owner's Git LFS storage over its limit of 48.8 KiB (29.3 KiB used)");
    expect(await show("main", "art/poster.psd")).toContain("oid sha256:");
    await expect(show("main", "art/capped.psd")).rejects.toThrow();
  });

  // #350: a web commit is held to the pre-receive hook's limit for files outside Git LFS.
  it("refuses a file over the limit outside Git LFS, saying what to track; a tracked one goes to LFS", async () => {
    process.env["FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS"] = "10000";
    const big = await upload("art/poster.png", PSD);
    expect(big.statusCode).toBe(413);
    expect(big.json()).toEqual({
      reason: "large",
      error:
        "'art/poster.png' is 39.1 KiB: over this server's 9.8 KiB limit for files outside Git LFS. " +
        "To keep it in Git LFS, add this line to .gitattributes, then upload again: *.png filter=lfs diff=lfs merge=lfs -text",
    });
    await expect(show("main", "art/poster.png")).rejects.toThrow();
    // The same bytes where .gitattributes sends them to Git LFS: the commit holds a pointer.
    const tracked = await upload("art/also.psd", PSD);
    expect(tracked.statusCode).toBe(201);
    expect(tracked.json().lfs).toEqual(["art/also.psd"]);
  });

  it("refuses a file over the repository's cap with 507 (#349)", async () => {
    process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"] = String(50_000);
    // This repository stores 30 000 bytes; the owner has no cap.
    vi.mocked(prisma.lfsObject.aggregate).mockImplementation((async ({ where }: any) => ({
      _sum: { size: where?.repos?.some?.repoId ? BigInt(30_000) : null },
    })) as never);
    const capped = await upload("art/repo-capped.psd", Buffer.concat([PSD, Buffer.from("repo")]));
    expect(capped.statusCode).toBe(507);
    expect(capped.json().error).toBe(
      "'art/repo-capped.psd': This would take the repository's Git LFS storage over its limit of 48.8 KiB (29.3 KiB used).",
    );
    await expect(show("main", "art/repo-capped.psd")).rejects.toThrow();
  });

  it("commits the file as it is with LFS turned off", async () => {
    process.env["FORGEHUB_LFS"] = "off";
    const res = await upload("art/plain.psd", Buffer.from("8BPS plain"));
    expect(res.statusCode).toBe(201);
    expect(res.json().lfs).toEqual([]);
    expect(await show("main", "art/plain.psd")).toBe("8BPS plain");
  });
});
