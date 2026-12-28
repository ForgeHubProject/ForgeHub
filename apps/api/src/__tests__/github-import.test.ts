/**
 * Import a repository from GitHub (#289): the URL parser at the trust boundary,
 * the metadata checks, and the background job with git and GitHub mocked.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";

vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));
vi.mock("../prisma.js", () => ({
  prisma: {
    repo: { update: vi.fn(), updateMany: vi.fn() },
    githubImportToken: { findUnique: vi.fn(), deleteMany: vi.fn(async () => ({ count: 0 })), upsert: vi.fn() },
  },
}));
vi.mock("../git-storage.js", () => ({
  bareRepoPathFromKey: (key: string) => `/srv/git/${key}`,
}));
vi.mock("../git-utils.js", () => ({
  branchExists: vi.fn(),
  setDefaultBranch: vi.fn(),
}));
vi.mock("../git-push-shared.js", () => ({
  runPostReceiveEffects: vi.fn(),
}));
// The Git LFS step (#341) has its own tests (lfs-import.test.ts); here, only what the import does with its outcome.
vi.mock("../lfs/import.js", async (orig) => ({
  ...(await orig<typeof import("../lfs/import.js")>()),
  importLfsObjects: vi.fn(),
}));

import { execFile } from "node:child_process";
import type { FastifyInstance } from "fastify";
import { prisma } from "../prisma.js";
import { branchExists, setDefaultBranch } from "../git-utils.js";
import { runPostReceiveEffects } from "../git-push-shared.js";
import { encryptSecret } from "../two-factor.js";
import { importLfsObjects, type LfsImportOutcome } from "../lfs/import.js";
import {
  failInterruptedImports, fetchGithubOrg, fetchGithubRepo, fetchPullHeads, ImportError, importTokenFor, keepImportToken, MAX_IMPORT_KB,
  MAX_ORG_REPO_PAGES, parseGithubOrg, parseGithubRepo, runGithubImport, type GithubRepo,
} from "../github-import.js";

/** A person's own GitHub token, given for one import (#319). */
const PERSON = "github_pat_person_0123456789";

describe("parseGithubRepo", () => {
  it.each([
    ["https://github.com/octocat/Hello-World", "octocat", "Hello-World"],
    ["https://github.com/octocat/Hello-World.git", "octocat", "Hello-World"],
    ["https://github.com/octocat/Hello-World/", "octocat", "Hello-World"],
    ["https://github.com/octocat/Hello-World.git/", "octocat", "Hello-World"],
    ["  octocat/hello.world_2  ", "octocat", "hello.world_2"],
    ["a-b/.github", "a-b", ".github"],
  ])("accepts %j", (input, owner, name) => {
    expect(parseGithubRepo(input)).toEqual({ owner, name });
  });

  it.each([
    "",
    "octocat",
    "http://github.com/octocat/Hello-World", // https only
    "HTTPS://GITHUB.COM/octocat/Hello-World",
    "github.com/octocat/Hello-World",
    "https://www.github.com/octocat/Hello-World",
    "https://github.com.evil.example/octocat/Hello-World",
    "https://evil.example/octocat/Hello-World",
    "https://github.com@evil.example/octocat/Hello-World",
    "https://user:pass@github.com/octocat/Hello-World",
    "https://github.com:443/octocat/Hello-World",
    "https://github.com/octocat/Hello-World/tree/main",
    "https://github.com/octocat/Hello-World?tab=readme",
    "https://github.com/octocat/Hello-World#readme",
    "https://github.com/octocat",
    "ssh://git@github.com/octocat/Hello-World.git",
    "git@github.com:octocat/Hello-World.git",
    "file:///etc/passwd",
    "ext::sh -c touch% /tmp/pwned",
    "ext::sh/x",
    "--upload-pack=touch /tmp/pwned/x",
    "-o/x",
    "octocat/..",
    "octocat/.",
    "../etc/passwd",
    "octocat/Hello%2e%2e",
    "octocat/Hello World",
    "octocat/Hello\nWorld",
    "octo_cat/Hello-World", // not a GitHub login
    "octocat-/Hello-World",
    `${"a".repeat(40)}/x`,
    `octocat/${"a".repeat(101)}`,
    "octocat/Hellо-World", // Cyrillic о
  ])("rejects %j", (input) => {
    expect(parseGithubRepo(input)).toBeNull();
  });
});

describe("fetchGithubRepo", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("FORGEHUB_GITHUB_TOKEN", ""); // whatever the shell running the tests has
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status, headers }));
  const publicRepo = {
    full_name: "octocat/Hello-World", private: false, size: 108, description: "  My first repository  ",
    topics: ["demo", "Not A Topic", "3d"], default_branch: "master",
  };
  const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as ImportError);

  it("asks GitHub's API without a token and keeps what an import needs", async () => {
    answer(200, publicRepo);
    expect(await fetchGithubRepo("octocat", "hello-world")).toEqual({
      owner: "octocat", name: "Hello-World", description: "My first repository", topics: ["demo", "3d"], defaultBranch: "master",
      archived: false, private: false,
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://api.github.com/repos/octocat/hello-world");
    expect(JSON.stringify(init.headers)).not.toMatch(/authorization/i);
  });

  it("says when GitHub has the repository archived", async () => {
    answer(200, { ...publicRepo, archived: true });
    expect((await fetchGithubRepo("octocat", "hello-world")).archived).toBe(true);
  });

  it("refuses a repository GitHub doesn't show (missing, or private)", async () => {
    answer(404, { message: "Not Found" });
    const e = await refusal(fetchGithubRepo("octocat", "secret"));
    expect(e).toBeInstanceOf(ImportError);
    expect(e!.status).toBe(404);
    expect(e!.message).toBe("There is no public repository at github.com/octocat/secret. To import a private one, give a GitHub token that can read it.");
  });

  it("refuses a repository marked private", async () => {
    answer(200, { ...publicRepo, private: true });
    expect((await refusal(fetchGithubRepo("octocat", "Hello-World")))!.status).toBe(404);
  });

  it("refuses a repository over the size cap before any download", async () => {
    answer(200, { ...publicRepo, size: MAX_IMPORT_KB + 1 });
    const e = await refusal(fetchGithubRepo("octocat", "Hello-World"));
    expect(e!.status).toBe(413);
    expect(e!.message).toMatch(/1 GB/);
  });

  it("accepts a repository exactly at the cap", async () => {
    answer(200, { ...publicRepo, size: MAX_IMPORT_KB });
    await expect(fetchGithubRepo("octocat", "Hello-World")).resolves.toMatchObject({ name: "Hello-World" });
  });

  it("refuses an answer with no size, or a name that isn't a GitHub repository", async () => {
    answer(200, { ...publicRepo, size: undefined });
    expect((await refusal(fetchGithubRepo("octocat", "Hello-World")))!.status).toBe(502);
    answer(200, { ...publicRepo, full_name: "ext::sh/x" });
    expect((await refusal(fetchGithubRepo("octocat", "Hello-World")))!.status).toBe(502);
  });

  it("says when the server's hourly GitHub requests are used up", async () => {
    answer(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0" });
    const e = await refusal(fetchGithubRepo("octocat", "Hello-World"));
    expect(e!.status).toBe(503);
    expect(e!.message).toMatch(/60 GitHub requests/);
    expect(e!.message).toMatch(/Try again later\.$/);
  });

  it("says how many requests the hour had and when they come back, from GitHub's headers", async () => {
    vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_test");
    const reset = String(Math.floor(Date.now() / 1000) + 11 * 60 + 30);
    answer(429, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": reset });
    const e = await refusal(fetchGithubRepo("octocat", "Hello-World"));
    expect(e!.status).toBe(503);
    expect(e!.message).toBe("This server has used up its 5,000 GitHub requests for the hour. Try again in 12 minutes.");
    // So a queue can wait for them (#308).
    expect(e!.resetAt).toEqual(new Date(Number(reset) * 1000));
  });

  describe("with FORGEHUB_GITHUB_TOKEN set", () => {
    it("sends it to GitHub's API, trimmed, for 5,000 requests an hour instead of 60", async () => {
      vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "  github_pat_test\n");
      answer(200, publicRepo);
      await expect(fetchGithubRepo("octocat", "Hello-World")).resolves.toMatchObject({ name: "Hello-World" });
      const [, init] = fetchMock.mock.calls[0]!;
      expect(init.headers).toMatchObject({ Authorization: "Bearer github_pat_test", "User-Agent": "ForgeHub" });
    });

    it("still refuses a private repository the token's owner can see", async () => {
      vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_test");
      answer(200, { ...publicRepo, private: true });
      const e = await refusal(fetchGithubRepo("octocat", "Hello-World"));
      expect(e!.status).toBe(404);
      expect(e!.message).toMatch(/no public repository/i);
    });

    it("says the token was refused, without showing it", async () => {
      vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_test");
      answer(401, { message: "Bad credentials" });
      const e = await refusal(fetchGithubRepo("octocat", "Hello-World"));
      expect(e!.status).toBe(502);
      expect(e!.message).toMatch(/refused this server's token/);
      expect(e!.message).not.toContain("github_pat_test");
    });

    it("a blank one counts as unset", async () => {
      vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "   ");
      answer(200, publicRepo);
      await fetchGithubRepo("octocat", "Hello-World");
      expect(JSON.stringify(fetchMock.mock.calls[0]![1].headers)).not.toMatch(/authorization/i);
    });
  });

  it("reports GitHub being unreachable", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect((await refusal(fetchGithubRepo("octocat", "Hello-World")))!.status).toBe(502);
  });

  describe("with the person's own token (#319)", () => {
    const privateRepo = { ...publicRepo, private: true, permissions: { pull: true } };
    /** Every request this test made carried the person's token, never the server's. */
    const onlyPersonsToken = () => {
      expect(fetchMock).toHaveBeenCalled();
      for (const [, init] of fetchMock.mock.calls) expect(init.headers.Authorization).toBe(`Bearer ${PERSON}`);
    };
    beforeEach(() => vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_server"));

    it("sends it instead of the server's, and follows no redirect on its own", async () => {
      answer(200, publicRepo);
      expect(await fetchGithubRepo("octocat", "Hello-World", PERSON)).toMatchObject({ name: "Hello-World", private: false });
      onlyPersonsToken();
      expect(fetchMock.mock.calls[0]![1].redirect).toBe("manual");
    });

    it("brings a private repository its token can pull, marked private", async () => {
      answer(200, privateRepo);
      expect(await fetchGithubRepo("octocat", "Hello-World", PERSON)).toMatchObject({ name: "Hello-World", private: true });
      onlyPersonsToken();
    });

    it.each([
      ["can't pull it", { permissions: { pull: false } }],
      ["says nothing of its permissions", { permissions: undefined }],
    ])("refuses a private repository the token %s", async (_, extra) => {
      answer(200, { ...privateRepo, ...extra });
      const e = await refusal(fetchGithubRepo("octocat", "Hello-World", PERSON));
      expect(e).toMatchObject({ status: 404, message: "Your GitHub token can't read a repository at github.com/octocat/Hello-World." });
    });

    it("never a private repository without it, even when the answer says it may be pulled", async () => {
      answer(200, privateRepo);
      expect(await refusal(fetchGithubRepo("octocat", "Hello-World"))).toMatchObject({ status: 404 });
    });

    it("says its token can't read a repository GitHub doesn't show it", async () => {
      answer(404, { message: "Not Found" });
      const e = await refusal(fetchGithubRepo("octocat", "secret", PERSON));
      expect(e).toMatchObject({ status: 404, message: "Your GitHub token can't read a repository at github.com/octocat/secret." });
    });

    it("says its own token's hour is used up, not the server's", async () => {
      answer(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000" });
      const e = await refusal(fetchGithubRepo("octocat", "Hello-World", PERSON));
      expect(e!.status).toBe(503);
      expect(e!.message).toMatch(/^Your GitHub token has used up its 5,000 requests for the hour\. /);
    });

    it("says GitHub refused it, as the person's to fix, without showing it", async () => {
      answer(401, { message: "Bad credentials" });
      const e = await refusal(fetchGithubRepo("octocat", "Hello-World", PERSON));
      expect(e).toMatchObject({ status: 400, message: "GitHub refused your token. It may have expired or been revoked: give a new one." });
      expect(e!.message).not.toContain(PERSON);
    });

    it("follows a renamed repository's redirect on api.github.com, token and all", async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: "https://api.github.com/repositories/1296269" } }));
      answer(200, publicRepo);
      await expect(fetchGithubRepo("octocat", "hello", PERSON)).resolves.toMatchObject({ name: "Hello-World" });
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
        "https://api.github.com/repos/octocat/hello", "https://api.github.com/repositories/1296269",
      ]);
      onlyPersonsToken();
    });

    it.each(["https://evil.example/repos/octocat/hello", "http://api.github.com/repos/octocat/hello", "https://api.github.com.evil.example/x"])(
      "never carries it to another host: a redirect to %s isn't followed",
      async (location) => {
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }));
        answer(200, publicRepo);
        expect(await refusal(fetchGithubRepo("octocat", "hello", PERSON))).toMatchObject({ status: 502, message: "Could not reach GitHub. Try again later." });
        expect(fetchMock).toHaveBeenCalledTimes(1);
      },
    );

    it("stops after three redirects", async () => {
      for (let i = 0; i < 4; i++) {
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: `https://api.github.com/repositories/${i}` } }));
      }
      expect(await refusal(fetchGithubRepo("octocat", "hello", PERSON))).toMatchObject({ status: 502 });
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });
  });
});

describe("runGithubImport", () => {
  const app = { log: { error: vi.fn() } } as unknown as FastifyInstance;
  const repo = { id: "repo-1", storageKey: "ada/hello.git" };
  const source: GithubRepo = {
    owner: "octocat", name: "Hello-World", description: null, topics: [], defaultBranch: "master", archived: false, private: false,
  };

  /** Answer the next git call the way promisify(execFile) expects. */
  function git(err: (Error & { killed?: boolean }) | null) {
    vi.mocked(execFile).mockImplementationOnce(((...args: unknown[]) => {
      (args[args.length - 1] as (e: unknown, r?: unknown) => void)(err, { stdout: "", stderr: "" });
    }) as never);
  }

  /** What the Git LFS step found: nothing to bring, unless a test says otherwise. */
  const lfs = (over: Partial<LfsImportOutcome> = {}): LfsImportOutcome =>
    ({
      objects: 0,
      fetched: 0,
      held: 0,
      missed: [],
      maxObjectBytes: 2 ** 31,
      repoQuotaBytes: 12 * 2 ** 30,
      repoUsedBytes: null,
      quotaBytes: null,
      usedBytes: null,
      ...over,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.repo.update).mockResolvedValue({} as never);
    vi.mocked(branchExists).mockResolvedValue(true);
    vi.mocked(importLfsObjects).mockResolvedValue(lfs());
  });

  it("fetches only branches and tags, from a URL it builds, with git kept non-interactive", async () => {
    git(null);
    await runGithubImport(app, repo, "user-ada", source);

    const [cmd, args, opts] = vi.mocked(execFile).mock.calls[0]! as unknown as [string, string[], { cwd: string; env: NodeJS.ProcessEnv; timeout: number }];
    expect(cmd).toBe("git");
    // The bare repository is named outright (safe.bareRepository=explicit hosts).
    expect(args.slice(0, 2)).toEqual(["--git-dir", "/srv/git/ada/hello.git"]);
    expect(args).toContain("credential.helper=");
    const rest = args.slice(args.indexOf("--") + 1);
    expect(rest).toEqual(["https://github.com/octocat/Hello-World.git", "refs/heads/*:refs/heads/*", "refs/tags/*:refs/tags/*"]);
    expect(args.join(" ")).not.toMatch(/refs\/pull|\+refs/);
    expect(opts.env).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https", GIT_ASKPASS: "" });
    expect(opts.timeout).toBeGreaterThan(0);
  });

  it("on success: points HEAD at GitHub's default branch, clears the state, and runs what a push runs", async () => {
    git(null);
    await runGithubImport(app, repo, "user-ada", source);

    expect(setDefaultBranch).toHaveBeenCalledWith("ada/hello.git", "master");
    expect(prisma.repo.update).toHaveBeenCalledWith({ where: { id: "repo-1" }, data: { importStatus: null, importError: null, importNotice: null } });
    expect(runPostReceiveEffects).toHaveBeenCalledWith(app, repo, "user-ada", "/srv/git/ada/hello.git", new Map());
    // Not archived on GitHub: left as it is.
    expect(prisma.repo.updateMany).not.toHaveBeenCalled();
  });

  describe("its Git LFS files (#341)", () => {
    const miss = (path: string, reason: "over-limit" | "not-on-github" | "failed") => ({ oid: "a".repeat(64), size: 10, path, reason });

    it("are brought over after the history and before what a push runs, with the server's token for a public repository", async () => {
      vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_server");
      git(null);
      vi.mocked(importLfsObjects).mockImplementationOnce(async () => {
        expect(runPostReceiveEffects).not.toHaveBeenCalled();
        return lfs({ objects: 2, fetched: 2 });
      });
      await runGithubImport(app, repo, "user-ada", source);
      expect(importLfsObjects).toHaveBeenCalledWith(repo, source, "github_pat_server", expect.anything());
      expect(runPostReceiveEffects).toHaveBeenCalled();
      vi.unstubAllEnvs();
    });

    it("never with the server's token for a private repository: the person's", async () => {
      vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_server");
      git(null);
      await runGithubImport(app, repo, "user-ada", { ...source, private: true }, PERSON);
      expect(importLfsObjects).toHaveBeenCalledWith(repo, expect.anything(), PERSON, expect.anything());
      vi.unstubAllEnvs();
    });

    it("a fetch that failed fails the import, for a retry to bring the rest, and runs nothing else", async () => {
      git(null);
      vi.mocked(importLfsObjects).mockResolvedValueOnce(lfs({ objects: 3, fetched: 2, missed: [miss("art/poster.psd", "failed")] }));
      await runGithubImport(app, repo, "user-ada", source);
      expect(prisma.repo.update).toHaveBeenCalledWith({
        where: { id: "repo-1" },
        data: {
          importStatus: "failed",
          importError: "1 of the 3 Git LFS files didn't come over: 1 couldn't be fetched (art/poster.psd). Retry to fetch the rest.",
        },
      });
      expect(runPostReceiveEffects).not.toHaveBeenCalled();
      expect(prisma.githubImportToken.deleteMany).toHaveBeenCalledWith({ where: { repoId: "repo-1" } });
    });

    it("files a retry can't bring are a note on a finished import", async () => {
      git(null);
      vi.mocked(importLfsObjects).mockResolvedValueOnce(lfs({ objects: 3, fetched: 1, missed: [miss("big.blend", "over-limit"), miss("old.psd", "not-on-github")] }));
      await runGithubImport(app, repo, "user-ada", source);
      expect(prisma.repo.update).toHaveBeenCalledWith({
        where: { id: "repo-1" },
        data: {
          importStatus: null,
          importError: null,
          importNotice: "2 of the 3 Git LFS files didn't come over: 1 is over this server's limit of 2 GiB per file (big.blend); 1 isn't on GitHub either (old.psd).",
        },
      });
      expect(runPostReceiveEffects).toHaveBeenCalled();
    });

    it("a step that breaks fails the import with a plain message", async () => {
      git(null);
      vi.mocked(importLfsObjects).mockRejectedValueOnce(new Error("git rev-list exited with 128 in /srv/git/ada/hello.git"));
      await runGithubImport(app, repo, "user-ada", source);
      expect(prisma.repo.update).toHaveBeenCalledWith({
        where: { id: "repo-1" },
        data: { importStatus: "failed", importError: "Could not bring the Git LFS files of github.com/octocat/Hello-World over. Retry to try again." },
      });
      expect(runPostReceiveEffects).not.toHaveBeenCalled();
    });
  });

  it("archives a repository GitHub has archived, once its history is in and its push effects ran", async () => {
    git(null);
    await runGithubImport(app, repo, "user-ada", { ...source, archived: true });
    expect(prisma.repo.updateMany).toHaveBeenCalledWith({
      where: { id: "repo-1", archivedAt: null },
      data: { archivedAt: expect.any(Date) },
    });
    expect(vi.mocked(runPostReceiveEffects).mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(prisma.repo.updateMany).mock.invocationCallOrder[0]!,
    );
  });

  it("leaves a failed import of an archived repository unarchived, so it can be retried", async () => {
    git(Object.assign(new Error("fatal: repository not found"), { killed: false }));
    await runGithubImport(app, repo, "user-ada", { ...source, archived: true });
    expect(prisma.repo.updateMany).not.toHaveBeenCalled();
  });

  it("never hands git the server's GitHub token", async () => {
    vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_test");
    git(null);
    await runGithubImport(app, repo, "user-ada", source);
    vi.unstubAllEnvs();
    const [, args, opts] = vi.mocked(execFile).mock.calls[0]! as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
    expect(JSON.stringify(args)).not.toContain("github_pat_test");
    expect(opts.env).not.toHaveProperty("FORGEHUB_GITHUB_TOKEN");
    expect(JSON.stringify(opts.env)).not.toContain("github_pat_test");
  });

  describe("with the person's own token (#319)", () => {
    const header = `Authorization: Basic ${Buffer.from(`x-access-token:${PERSON}`).toString("base64")}`;
    const gitCall = (i = 0) => vi.mocked(execFile).mock.calls[i]! as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
    /** git fails the way execFile reports it: its command line in the message, never its environment. */
    function gitFails() {
      vi.mocked(execFile).mockImplementationOnce(((cmd: string, args: string[], ...rest: unknown[]) => {
        const line = [cmd, ...args].join(" ");
        const err = Object.assign(new Error(`Command failed: ${line}\nfatal: could not read Username`), { cmd: line, killed: false });
        (rest[rest.length - 1] as (e: unknown) => void)(err);
      }) as never);
    }
    beforeEach(() => vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_server"));
    afterEach(() => vi.unstubAllEnvs());

    it("hands git the person's token as a github.com header in its environment, never on its command line", async () => {
      git(null);
      await runGithubImport(app, repo, "user-ada", { ...source, private: true }, PERSON);
      const [, args, { env }] = gitCall();
      expect(env).toMatchObject({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader", GIT_CONFIG_VALUE_0: header });
      expect(args).toContain("credential.helper=");
      expect(args).toContain("https://github.com/octocat/Hello-World.git");
      expect(JSON.stringify(args)).not.toContain(PERSON);
      expect(JSON.stringify(args)).not.toContain(header.slice("Authorization: Basic ".length));
      // The server's is never sent alongside it.
      expect(JSON.stringify(env)).not.toContain("github_pat_server");
    });

    it("without one, git gets no header", async () => {
      git(null);
      await runGithubImport(app, repo, "user-ada", source);
      expect(gitCall()[2].env).not.toHaveProperty("GIT_CONFIG_VALUE_0");
    });

    it("so does the fetch of pull requests' heads", async () => {
      git(null);
      await fetchPullHeads("ada/hello.git", source, PERSON);
      const [, args, { env }] = gitCall();
      expect(args.slice(args.indexOf("--") + 1)).toEqual(["https://github.com/octocat/Hello-World.git", "+refs/pull/*/head:refs/pull/*/head"]);
      expect(env).toMatchObject({ GIT_CONFIG_VALUE_0: header });
      expect(JSON.stringify(args)).not.toContain(PERSON);
    });

    it("a failed fetch: the token is in neither the log nor the message, the person is asked for it again, and it's dropped", async () => {
      gitFails();
      await runGithubImport(app, repo, "user-ada", source, PERSON);
      const logged = vi.mocked(app.log.error).mock.calls[0]! as unknown as [{ err: Error & { cmd: string } }, string];
      const seen = `${logged[0].err.message} ${logged[0].err.cmd} ${logged[1]} ${JSON.stringify(logged)}`;
      expect(seen).toContain("github.com/octocat/Hello-World");
      expect(seen).not.toContain(PERSON);
      expect(seen).not.toContain(header.slice("Authorization: Basic ".length));
      const { data } = vi.mocked(prisma.repo.update).mock.calls[0]![0] as { data: { importStatus: string; importError: string } };
      expect(data).toEqual({
        importStatus: "failed",
        importError: "Could not fetch github.com/octocat/Hello-World. It may have been deleted, made private, or changed during the import. Retry and give your GitHub token again.",
      });
      expect(prisma.githubImportToken.deleteMany).toHaveBeenCalledWith({ where: { repoId: "repo-1" } });
    });

    it("a fetch that went well keeps it, for the issues to come", async () => {
      git(null);
      await runGithubImport(app, repo, "user-ada", source, PERSON);
      expect(prisma.githubImportToken.deleteMany).not.toHaveBeenCalled();
    });
  });

  it("leaves HEAD alone for an empty repository", async () => {
    git(null);
    vi.mocked(branchExists).mockResolvedValue(false);
    await runGithubImport(app, repo, "user-ada", source);
    expect(setDefaultBranch).not.toHaveBeenCalled();
    expect(prisma.repo.update).toHaveBeenCalledWith(expect.objectContaining({ data: { importStatus: null, importError: null, importNotice: null } }));
  });

  it("on a failed fetch: records a plain message, not git's, and runs nothing else", async () => {
    git(new Error("fatal: unable to write to /srv/git/ada/hello.git/objects"));
    await runGithubImport(app, repo, "user-ada", source);

    const { data } = vi.mocked(prisma.repo.update).mock.calls[0]![0] as { data: { importStatus: string; importError: string } };
    expect(data.importStatus).toBe("failed");
    expect(data.importError).toMatch(/Could not fetch github\.com\/octocat\/Hello-World/);
    expect(data.importError).not.toContain("/srv/git");
    expect(runPostReceiveEffects).not.toHaveBeenCalled();
  });

  it("on a fetch stopped by the timeout: says so", async () => {
    git(Object.assign(new Error("killed"), { killed: true }));
    await runGithubImport(app, repo, "user-ada", source);
    const { data } = vi.mocked(prisma.repo.update).mock.calls[0]![0] as { data: { importError: string } };
    expect(data.importError).toMatch(/longer than 30 minutes/);
  });

  it("never throws when the repository was deleted meanwhile", async () => {
    git(null);
    vi.mocked(prisma.repo.update).mockRejectedValue(Object.assign(new Error("gone"), { code: "P2025" }));
    await expect(runGithubImport(app, repo, "user-ada", source)).resolves.toBeUndefined();
    git(new Error("fatal"));
    await expect(runGithubImport(app, repo, "user-ada", source)).resolves.toBeUndefined();
  });
});

describe("failInterruptedImports", () => {
  it("marks every import a restart cut short as failed, so it can be retried", async () => {
    vi.mocked(prisma.repo.updateMany).mockResolvedValue({ count: 2 } as never);
    expect(await failInterruptedImports()).toBe(2);
    expect(prisma.repo.updateMany).toHaveBeenCalledWith({
      where: { importStatus: "importing" },
      data: { importStatus: "failed", importError: expect.stringMatching(/restarted/) },
    });
  });

  it("then drops the token of every import that failed, finished or stopped, and keeps those still to run (#319)", async () => {
    vi.mocked(prisma.repo.updateMany).mockResolvedValue({ count: 0 } as never);
    await failInterruptedImports();
    expect(prisma.githubImportToken.deleteMany).toHaveBeenCalledWith({
      where: {
        repo: {
          OR: [
            { importStatus: "failed" },
            { importStatus: null, issueImport: { is: null } },
            { importStatus: null, issueImport: { OR: [{ stage: "done" }, { error: { not: null } }] } },
          ],
        },
      },
    });
    // Marked failed first, so the restarted ones' tokens go too.
    expect(vi.mocked(prisma.repo.updateMany).mock.invocationCallOrder.at(-1)!).toBeLessThan(
      vi.mocked(prisma.githubImportToken.deleteMany).mock.invocationCallOrder.at(-1)!,
    );
  });
});

describe("a person's token, kept while their import runs (#319)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("is stored encrypted, and read back", async () => {
    await keepImportToken("repo-1", PERSON);
    const { create, update } = vi.mocked(prisma.githubImportToken.upsert).mock.calls[0]![0] as { create: { repoId: string; token: string }; update: { token: string } };
    expect(create.repoId).toBe("repo-1");
    expect(create.token).not.toContain(PERSON);
    expect(update.token).toBe(create.token);
    vi.mocked(prisma.githubImportToken.findUnique).mockResolvedValueOnce({ token: create.token } as never);
    expect(await importTokenFor("repo-1")).toBe(PERSON);
  });

  it("none given: null, for the server's own on a public repository", async () => {
    vi.mocked(prisma.githubImportToken.findUnique).mockResolvedValueOnce(null);
    expect(await importTokenFor("repo-1")).toBeNull();
  });

  it("one that can't be read any more is dropped, and the person is asked for it again", async () => {
    // Sealed under another key: the TOTP secrets' one.
    vi.mocked(prisma.githubImportToken.findUnique).mockResolvedValueOnce({ token: encryptSecret(Buffer.from(PERSON)) } as never);
    await expect(importTokenFor("repo-1")).rejects.toMatchObject({
      status: 409, message: "The GitHub token given for this import can't be read any more. Retry and give your token again.",
    });
    expect(prisma.githubImportToken.deleteMany).toHaveBeenCalledWith({ where: { repoId: "repo-1" } });
  });
});

describe("parseGithubOrg (#308)", () => {
  it.each([
    ["pallets", "pallets"],
    ["  octo-org  ", "octo-org"],
    ["https://github.com/octo-org", "octo-org"],
    ["https://github.com/octo-org/", "octo-org"],
  ])("accepts %j", (input, login) => {
    expect(parseGithubOrg(input)).toBe(login);
  });

  it.each([
    "",
    "octo-org/hello",
    "https://github.com/octo-org/hello",
    "http://github.com/octo-org",
    "https://evil.example/octo-org",
    "-octo",
    "octo--org/..",
    "../etc",
    "a".repeat(40),
  ])("refuses %j", (input) => {
    expect(parseGithubOrg(input)).toBeNull();
  });
});

describe("fetchGithubOrg (#308)", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status, headers }));
  const repo = (name: string, extra: Record<string, unknown> = {}) =>
    ({ name, private: false, size: 10, description: null, fork: false, archived: false, ...extra });
  const urls = () => fetchMock.mock.calls.map(([url]) => String(url));

  it("asks for the organization, then its public repositories a page of 100 at a time", async () => {
    answer(200, { login: "Pallets", name: "  Pallets  ", description: "Python projects" });
    answer(200, Array.from({ length: 100 }, (_, i) => repo(`r${i}`)));
    answer(200, [repo("werkzeug", { description: " WSGI ", size: 9000, fork: true, archived: true })]);
    const org = await fetchGithubOrg("pallets");
    expect(urls()).toEqual([
      "https://api.github.com/orgs/pallets",
      "https://api.github.com/orgs/Pallets/repos?type=public&sort=full_name&per_page=100&page=1",
      "https://api.github.com/orgs/Pallets/repos?type=public&sort=full_name&per_page=100&page=2",
    ]);
    expect(org).toMatchObject({ login: "Pallets", displayName: "Pallets", description: "Python projects", truncated: false });
    expect(org.repos).toHaveLength(101);
    expect(org.repos.at(-1)).toEqual({ name: "werkzeug", description: "WSGI", sizeKb: 9000, fork: true, archived: true, private: false });
  });

  it("keeps the organization's profile: a website (given a scheme when GitHub has none), location and avatar", async () => {
    answer(200, {
      login: "pallets", blog: "palletsprojects.com", location: " Earth ",
      avatar_url: "https://avatars.githubusercontent.com/u/16748505?v=4",
    });
    answer(200, []);
    expect(await fetchGithubOrg("pallets")).toMatchObject({
      website: "https://palletsprojects.com", location: "Earth", avatarUrl: "https://avatars.githubusercontent.com/u/16748505?v=4",
    });
  });

  it("drops a website that isn't a web address and an avatar from anywhere but GitHub's avatar host", async () => {
    answer(200, { login: "acme", blog: "javascript:alert(1)", avatar_url: "https://example.com/a.png" });
    answer(200, []);
    expect(await fetchGithubOrg("acme")).toMatchObject({ website: null, location: null, avatarUrl: null });
  });

  it("never lists a private repository, nor one whose name or size isn't GitHub's", async () => {
    answer(200, { login: "acme" });
    answer(200, [repo("open"), repo("secret", { private: true }), repo("odd", { private: undefined }), repo("../x"), repo("nosize", { size: "1" })]);
    expect((await fetchGithubOrg("acme")).repos.map((r) => r.name)).toEqual(["open"]);
  });

  it(`stops after ${MAX_ORG_REPO_PAGES} full pages and says the list is cut short`, async () => {
    answer(200, { login: "huge" });
    for (let p = 0; p < MAX_ORG_REPO_PAGES; p++) answer(200, Array.from({ length: 100 }, (_, i) => repo(`p${p}-${i}`)));
    const org = await fetchGithubOrg("huge");
    expect(fetchMock).toHaveBeenCalledTimes(1 + MAX_ORG_REPO_PAGES);
    expect(org.repos).toHaveLength(100 * MAX_ORG_REPO_PAGES);
    expect(org.truncated).toBe(true);
  });

  it("404 for a name that isn't an organization (a person's account answers 404 here too)", async () => {
    answer(404, { message: "Not Found" });
    await expect(fetchGithubOrg("octocat")).rejects.toMatchObject({ status: 404, message: "There is no GitHub organization named octocat." });
  });

  it("says when the server's hourly requests are used up, partway through the list too", async () => {
    answer(200, { login: "acme" });
    answer(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0" });
    await expect(fetchGithubOrg("acme")).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/60 GitHub requests/) });
  });

  it("sends the server's token when it has one", async () => {
    vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_test");
    answer(200, { login: "acme" });
    answer(200, []);
    await fetchGithubOrg("acme");
    for (const [, init] of fetchMock.mock.calls) expect(init.headers).toMatchObject({ Authorization: "Bearer github_pat_test" });
  });

  describe("with the person's own token (#319)", () => {
    beforeEach(() => vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_server"));

    it("lists every repository, sending only that token, and offers the private ones it can pull", async () => {
      answer(200, { login: "acme" });
      answer(200, [
        repo("open"),
        repo("ours", { private: true, permissions: { pull: true } }),
        repo("theirs", { private: true, permissions: { pull: false } }),
        repo("unsaid", { private: true }),
      ]);
      const org = await fetchGithubOrg("acme", PERSON);
      expect(urls()[1]).toBe("https://api.github.com/orgs/acme/repos?type=all&sort=full_name&per_page=100&page=1");
      for (const [, init] of fetchMock.mock.calls) expect(init.headers.Authorization).toBe(`Bearer ${PERSON}`);
      expect(org.repos.map((r) => [r.name, r.private])).toEqual([["open", false], ["ours", true]]);
    });

    it("without it: public repositories only, a private one never offered even when the server's token can pull it", async () => {
      answer(200, { login: "acme" });
      answer(200, [repo("open"), repo("ours", { private: true, permissions: { pull: true } })]);
      const org = await fetchGithubOrg("acme");
      expect(urls()[1]).toContain("type=public");
      expect(org.repos.map((r) => [r.name, r.private])).toEqual([["open", false]]);
    });
  });

  it("refuses an answer that isn't an organization or a list", async () => {
    answer(200, { message: "?" });
    await expect(fetchGithubOrg("acme")).rejects.toMatchObject({ status: 502 });
    answer(200, { login: "acme" });
    answer(200, { not: "a list" });
    await expect(fetchGithubOrg("acme")).rejects.toMatchObject({ status: 502 });
  });
});
