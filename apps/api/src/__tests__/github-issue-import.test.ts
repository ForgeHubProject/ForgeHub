/**
 * GitHub import, phase 2 (#289): labels, milestones, issues and comments, a page at
 * a time with GitHub and the database mocked.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";

vi.mock("../prisma.js", () => {
  const op = (name: string) => vi.fn((args: unknown) => ({ op: name, args }));
  return {
    prisma: {
      label: { upsert: op("label.upsert"), findMany: vi.fn() },
      milestone: { upsert: op("milestone.upsert"), findMany: vi.fn() },
      issue: { create: op("issue.create"), findMany: vi.fn() },
      issueComment: { create: op("issueComment.create") },
      pullRequest: { create: op("pullRequest.create"), findMany: vi.fn() },
      pullRequestComment: { create: op("pullRequestComment.create") },
      repo: { updateMany: op("repo.updateMany"), findUniqueOrThrow: vi.fn(), findUnique: vi.fn() },
      githubImportToken: { findUnique: vi.fn(), deleteMany: vi.fn(async () => ({ count: 0 })), upsert: vi.fn() },
      githubIssueImport: { update: op("job.update"), updateMany: vi.fn(), findUnique: vi.fn(), findMany: vi.fn() },
      release: { create: op("release.create"), findMany: vi.fn() },
      $transaction: vi.fn(async (ops: unknown[]) => ops),
    },
  };
});
vi.mock("../ghost.js", () => ({ ghostUser: vi.fn().mockResolvedValue({ id: "ghost-id" }) }));
vi.mock("../git-utils.js", () => ({ git: vi.fn() }));
vi.mock("../git-storage.js", () => ({
  buildAssetStorageKey: (repo: string, release: string, name: string) => `${repo.replace(/\.git$/, "")}/${release}/${name}`,
  // Reads the whole stream, as writing it to disk would.
  writeAssetStream: vi.fn(async (_key: string, source: AsyncIterable<Buffer>) => {
    let n = 0;
    for await (const chunk of source) n += chunk.length;
    return n;
  }),
  removeAsset: vi.fn().mockResolvedValue(undefined),
}));

import type { FastifyInstance } from "fastify";
import type { GithubIssueImport } from "@prisma/client";
import { prisma } from "../prisma.js";
import { git } from "../git-utils.js";
import {
  downloadAsset, githubGet, GithubFailed, GithubRateLimited, importStep, issueNumberFromUrl, PER_PAGE, runIssueImport, startIssueImportIfAsked,
} from "../github-issue-import.js";
import { githubFetch, ImportError, sealImportToken } from "../github-import.js";
import { encryptSecret } from "../two-factor.js";
import { removeAsset } from "../git-storage.js";

/** A person's own GitHub token, given for one import (#319). */
const PERSON = "github_pat_person_0123456789";

const fetchMock = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "");
  vi.mocked(prisma.label.findMany).mockResolvedValue([]);
  vi.mocked(prisma.milestone.findMany).mockResolvedValue([]);
  vi.mocked(prisma.issue.findMany).mockResolvedValue([]);
  vi.mocked(prisma.pullRequest.findMany).mockResolvedValue([]);
  vi.mocked(prisma.release.findMany).mockResolvedValue([]);
  vi.mocked(prisma.repo.findUniqueOrThrow).mockResolvedValue({ storageKey: "ada/hello.git" } as never);
  vi.mocked(prisma.githubImportToken.findUnique).mockResolvedValue(null);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status, headers }));
const job = (overrides: Partial<GithubIssueImport> = {}): GithubIssueImport => ({
  repoId: "repo-1", stage: "labels", page: 1, issues: 0, pulls: 0, comments: 0, releases: 0, waitUntil: null, error: null,
  createdAt: new Date(), updatedAt: new Date(), ...overrides,
});
const source = { owner: "octocat", name: "Hello-World" };
/** What the step wrote, in one transaction. */
const written = () => vi.mocked(prisma.$transaction).mock.calls[0]![0] as unknown as Array<{ op: string; args: { where?: unknown; data?: Record<string, unknown>; create?: Record<string, unknown> } }>;
const ops = (name: string) => written().filter((o) => o.op === name);
const cursor = () => ops("job.update")[0]!.args.data;
const urls = () => fetchMock.mock.calls.map(([url]) => String(url));
/** Every request made carried the person's token, never the server's. */
const onlyPersonsToken = () => {
  expect(fetchMock).toHaveBeenCalled();
  for (const [, init] of fetchMock.mock.calls) expect(init.headers.Authorization).toBe(`Bearer ${PERSON}`);
};
const redirect = (location: string, status = 302) => fetchMock.mockResolvedValueOnce(new Response(null, { status, headers: { location } }));

describe("githubGet", () => {
  it("sends the server's token when it has one", async () => {
    vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_test");
    answer([]);
    await githubGet("/repos/octocat/Hello-World/labels");
    expect(String(fetchMock.mock.calls[0]![0])).toBe("https://api.github.com/repos/octocat/Hello-World/labels");
    expect(fetchMock.mock.calls[0]![1].headers).toMatchObject({ Authorization: "Bearer github_pat_test" });
  });

  it("sends the person's token instead, when they gave one (#319)", async () => {
    vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_server");
    answer([]);
    await githubGet("/repos/octocat/Hello-World/labels", PERSON);
    onlyPersonsToken();
    expect(fetchMock.mock.calls[0]![1].redirect).toBe("manual");
  });

  it("says GitHub refused the person's token, for them to give a new one (#319)", async () => {
    answer({ message: "Bad credentials" }, 401);
    const e = await githubGet("/x", PERSON).catch((err: unknown) => err);
    // Not a failure to try again: the job stops at once and asks for a new token.
    expect(e).toEqual(new ImportError(400, "GitHub refused the token given for this import. Retry and give a new one."));
    for (const status of [403, 404]) {
      answer({ message: "Resource not accessible by personal access token" }, status);
      const denied = await githubGet("/x", PERSON).catch((err: unknown) => err);
      expect(denied).toBeInstanceOf(ImportError);
      expect((denied as Error).message).toMatch(new RegExp(`can't read it \\(GitHub answered ${status}\\)\\. Retry with one that has read access`));
    }
    expect((e as Error).message).not.toContain(PERSON);
  });

  it("tells a used-up hour apart, with when it resets", async () => {
    answer({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1795150000" });
    const e = await githubGet("/x").catch((err: unknown) => err);
    expect(e).toBeInstanceOf(GithubRateLimited);
    expect((e as GithubRateLimited).resetAt.getTime()).toBe(1795150000 * 1000);
  });

  it("waits out GitHub's secondary limits too", async () => {
    answer({ message: "You have exceeded a secondary rate limit" }, 403, { "retry-after": "60" });
    const e = (await githubGet("/x").catch((err: unknown) => err)) as GithubRateLimited;
    expect(e).toBeInstanceOf(GithubRateLimited);
    expect(e.resetAt.getTime() - Date.now()).toBeGreaterThan(55_000);
  });

  it("anything else is a failure with a plain message", async () => {
    answer({ message: "Not Found" }, 404);
    await expect(githubGet("/x")).rejects.toThrow(new GithubFailed("GitHub answered 404"));
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(githubGet("/x")).rejects.toThrow("Could not reach GitHub");
  });
});

describe("githubFetch (#319)", () => {
  it("follows a redirect that stays on api.github.com, with the token", async () => {
    redirect("https://api.github.com/repositories/1296269/labels", 301);
    answer([{ name: "bug" }]);
    const res = await githubFetch("/repos/octocat/hello/labels", PERSON, 1000);
    expect(await res.json()).toEqual([{ name: "bug" }]);
    expect(urls()).toEqual(["https://api.github.com/repos/octocat/hello/labels", "https://api.github.com/repositories/1296269/labels"]);
    onlyPersonsToken();
  });

  it.each(["https://evil.example/labels", "http://api.github.com/labels", "//evil.example/labels"])(
    "never follows one to %s: nothing is asked of the other host",
    async (location) => {
      redirect(location);
      answer([]);
      await expect(githubFetch("/repos/octocat/hello/labels", PERSON, 1000)).rejects.toThrow("GitHub redirected elsewhere");
      expect(urls()).toEqual(["https://api.github.com/repos/octocat/hello/labels"]);
    },
  );

  it("githubGet turns that into a plain failure", async () => {
    redirect("https://evil.example/labels");
    await expect(githubGet("/x", PERSON)).rejects.toThrow(new GithubFailed("Could not reach GitHub"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("issueNumberFromUrl", () => {
  it("reads the number off an issue_url", () => {
    expect(issueNumberFromUrl("https://api.github.com/repos/octocat/Hello-World/issues/1347")).toBe(1347);
    expect(issueNumberFromUrl("https://api.github.com/repos/octocat/Hello-World/pulls/3")).toBeNull();
    expect(issueNumberFromUrl(42)).toBeNull();
  });
});

describe("importStep", () => {
  it("labels: GitHub's colour and description win; a short page moves on to milestones", async () => {
    answer([{ name: "bug", color: "D73A4A", description: "Something isn't working" }, { name: "", color: "fff" }, { name: "odd colour", color: "#zz" }]);
    await importStep(job(), source, "ghost-id");
    expect(String(fetchMock.mock.calls[0]![0])).toContain(`/repos/octocat/Hello-World/labels?per_page=${PER_PAGE}&page=1`);
    const [bug, odd] = ops("label.upsert");
    expect(bug!.args).toEqual({
      where: { repoId_name: { repoId: "repo-1", name: "bug" } },
      create: { repoId: "repo-1", name: "bug", color: "d73a4a", description: "Something isn't working" },
      update: { color: "d73a4a", description: "Something isn't working" },
    });
    expect(odd!.args.create).toMatchObject({ name: "odd colour", color: "ededed" });
    expect(ops("label.upsert")).toHaveLength(2);
    expect(cursor()).toEqual({ stage: "milestones", page: 1 });
  });

  it("a full page asks for the next one", async () => {
    answer(Array.from({ length: PER_PAGE }, (_, i) => ({ name: `l${i}`, color: "ededed" })));
    await importStep(job({ page: 3 }), source, "ghost-id");
    expect(cursor()).toEqual({ page: 4 });
  });

  it("milestones: keep GitHub's numbers and state, and skip a title already here", async () => {
    vi.mocked(prisma.milestone.findMany).mockResolvedValueOnce([{ title: "v0.9" }] as never);
    answer([
      { number: 2, title: "v1.0", state: "closed", due_on: "2026-01-01T08:00:00Z", closed_at: "2026-01-02T08:00:00Z", created_at: "2025-12-01T08:00:00Z" },
      { number: 1, title: "v0.9", state: "closed" },
    ]);
    await importStep(job({ stage: "milestones" }), source, "ghost-id");
    const [v1] = ops("milestone.upsert");
    expect(ops("milestone.upsert")).toHaveLength(1);
    expect(v1!.args.where).toEqual({ repoId_number: { repoId: "repo-1", number: 2 } });
    expect(v1!.args.create).toMatchObject({
      number: 2, title: "v1.0", state: "CLOSED", dueOn: new Date("2026-01-01T08:00:00Z"), closedAt: new Date("2026-01-02T08:00:00Z"),
    });
    expect(cursor()).toEqual({ stage: "issues", page: 1 });
  });

  it("issues: numbers, state, labels and milestone kept; authors become the ghost with their GitHub name; pull requests skipped", async () => {
    vi.mocked(prisma.label.findMany).mockResolvedValueOnce([{ id: "lb-bug", name: "bug" }] as never);
    vi.mocked(prisma.milestone.findMany).mockResolvedValueOnce([{ id: "ms-2", number: 2 }] as never);
    answer([
      { number: 1, title: "Crash on start", body: "Steps…", state: "closed", user: { login: "mona", id: 583231 }, labels: [{ name: "bug" }, { name: "not-here" }],
        milestone: { number: 2 }, created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-03T00:00:00Z", closed_at: "2025-01-02T00:00:00Z" },
      { number: 2, title: "Add a test", state: "open", user: { login: "hubot" }, pull_request: { url: "…" } },
      { number: 7, title: "Docs", body: null, state: "open", user: { login: "octocat" }, labels: [], created_at: "2025-02-01T00:00:00Z" },
    ]);
    // Page 1 first raises the counter past GitHub's newest number.
    answer([{ number: 9 }]);
    await importStep(job({ stage: "issues" }), source, "ghost-id");

    const created = ops("issue.create").map((o) => o.args.data!);
    expect(created).toHaveLength(2);
    expect(created[0]).toMatchObject({
      repoId: "repo-1", number: 1, title: "Crash on start", body: "Steps…", state: "CLOSED",
      closedAt: new Date("2025-01-02T00:00:00Z"), createdAt: new Date("2025-01-01T00:00:00Z"), updatedAt: new Date("2025-01-03T00:00:00Z"),
      authorId: "ghost-id", importedAuthor: "mona", importedAuthorId: 583231, milestoneId: "ms-2", labels: { create: [{ labelId: "lb-bug" }] },
    });
    expect(created[1]).toMatchObject({ number: 7, state: "OPEN", closedAt: null, importedAuthor: "octocat", importedAuthorId: null, milestoneId: null, body: null });
    // The counter: GitHub's newest (9) first, then the page's highest, the pull request's #2 included.
    expect(vi.mocked(prisma.repo.updateMany).mock.calls[0]![0]).toEqual({ where: { id: "repo-1", lastNumber: { lt: 9 } }, data: { lastNumber: 9 } });
    expect(ops("repo.updateMany")[0]!.args).toEqual({ where: { id: "repo-1", lastNumber: { lt: 7 } }, data: { lastNumber: 7 } });
    expect(cursor()).toEqual({ stage: "pulls", page: 1, issues: { increment: 2 } });
  });

  it("issues: a page done before a restart isn't doubled", async () => {
    vi.mocked(prisma.issue.findMany).mockResolvedValueOnce([{ number: 1 }] as never);
    answer([{ number: 1, title: "Crash on start", state: "open" }]);
    await importStep(job({ stage: "issues", page: 2 }), source, "ghost-id");
    expect(ops("issue.create")).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1); // no reservation after page 1
  });

  it("comments: to the issue or pull request they were on, by the ghost with their GitHub name", async () => {
    vi.mocked(prisma.issue.findMany).mockResolvedValueOnce([{ id: "is-1", number: 1 }] as never);
    vi.mocked(prisma.pullRequest.findMany).mockResolvedValueOnce([{ id: "pr-2", number: 2 }] as never);
    answer([
      { body: "Same here", user: { login: "mona", id: 583231 }, created_at: "2025-01-01T10:00:00Z", issue_url: "https://api.github.com/repos/octocat/Hello-World/issues/1" },
      { body: "LGTM", user: { login: "hubot" }, created_at: "2025-01-02T10:00:00Z", issue_url: "https://api.github.com/repos/octocat/Hello-World/issues/2" },
      { body: "On something not here", user: { login: "x" }, issue_url: "https://api.github.com/repos/octocat/Hello-World/issues/99" },
    ]);
    await importStep(job({ stage: "comments" }), source, "ghost-id");
    expect(ops("issueComment.create").map((o) => o.args.data!)).toEqual([
      { issueId: "is-1", authorId: "ghost-id", importedAuthor: "mona", importedAuthorId: 583231, body: "Same here", createdAt: new Date("2025-01-01T10:00:00Z"), updatedAt: new Date("2025-01-01T10:00:00Z") },
    ]);
    expect(ops("pullRequestComment.create").map((o) => o.args.data!)).toEqual([
      { pullRequestId: "pr-2", authorId: "ghost-id", importedAuthor: "hubot", importedAuthorId: null, body: "LGTM", createdAt: new Date("2025-01-02T10:00:00Z"), updatedAt: new Date("2025-01-02T10:00:00Z") },
    ]);
    expect(cursor()).toEqual({ stage: "releases", page: 1, comments: { increment: 2 } });
  });

  describe("pulls", () => {
    const H = (c: string) => c.repeat(40);
    const BASE = H("b");
    /** A repository with these commits and branches; merge-base answers BASE. */
    function repoHas(commits: string[], branches: Record<string, string>) {
      const made: string[][] = [];
      vi.mocked(git).mockImplementation((async (_key: string, args: string[]) => {
        const [cmd, ...rest] = args;
        if (cmd === "rev-parse") {
          const rev = rest.at(-1)!;
          if (rev.startsWith("refs/heads/")) {
            const b = branches[rev.slice("refs/heads/".length)];
            if (b) return b;
            throw new Error("no such branch");
          }
          const c = rev.replace("^{commit}", "");
          if (commits.includes(c)) return c;
          throw new Error("no such commit");
        }
        if (cmd === "merge-base") return BASE;
        if (cmd === "check-ref-format") return rest.at(-1)!;
        if (cmd === "update-ref") {
          made.push(rest);
          return "";
        }
        throw new Error(`unexpected git ${args.join(" ")}`);
      }) as never);
      return made;
    }
    const fetchHeads = vi.fn().mockResolvedValue(undefined);
    const pull = (o: Record<string, unknown>) => ({
      title: "A change", state: "closed", user: { login: "mona", id: 583231 }, created_at: "2025-01-01T00:00:00Z",
      head: { ref: "feature", sha: H("1"), repo: { full_name: "octocat/Hello-World", owner: { login: "octocat" } } },
      base: { ref: "main", sha: H("0") }, ...o,
    });

    it("page 1 fetches every pull request's head first; closed and merged ones record the commits they span", async () => {
      repoHas([H("1"), H("2"), H("9")], {});
      answer([
        pull({ number: 4, merged_at: "2025-01-03T00:00:00Z", merge_commit_sha: H("9"), labels: [{ name: "bug" }] }),
        pull({ number: 5, head: { ref: "gone", sha: H("2"), repo: null } }),
      ]);
      vi.mocked(prisma.label.findMany).mockResolvedValueOnce([{ id: "lb-bug", name: "bug" }] as never);
      await importStep(job({ stage: "pulls" }), source, "ghost-id", fetchHeads);
      expect(fetchHeads).toHaveBeenCalledWith("ada/hello.git", source, null);
      const [merged, closed] = ops("pullRequest.create").map((o) => o.args.data!);
      expect(merged).toMatchObject({
        repoId: "repo-1", number: 4, state: "MERGED", fromBranch: "feature", toBranch: "main", mergedAt: new Date("2025-01-03T00:00:00Z"),
        mergeCommitSha: H("9"), baseSha: BASE, headSha: H("1"), authorId: "ghost-id", importedAuthor: "mona", importedAuthorId: 583231, isDraft: false,
        labels: { create: [{ labelId: "lb-bug" }] },
      });
      expect(closed).toMatchObject({ number: 5, state: "CLOSED", fromBranch: "gone", mergedAt: null, mergeCommitSha: null, baseSha: BASE, headSha: H("2") });
      expect(cursor()).toEqual({ stage: "comments", page: 1, pulls: { increment: 2 } });
      expect(ops("repo.updateMany")[0]!.args).toEqual({ where: { id: "repo-1", lastNumber: { lt: 5 } }, data: { lastNumber: 5 } });
    });

    it("an open one reads its own branch; one from a fork gets github/fork/<owner>/<number>/<branch>", async () => {
      const made = repoHas([H("1"), H("3")], { feature: H("1") });
      answer([
        pull({ number: 6, state: "open", draft: true }),
        pull({ number: 7, state: "open", head: { ref: "fix-typo", sha: H("3"), repo: { full_name: "mona/Hello-World", owner: { login: "mona" } } } }),
      ]);
      await importStep(job({ stage: "pulls", page: 2 }), source, "ghost-id", fetchHeads);
      expect(fetchHeads).not.toHaveBeenCalled(); // only on page 1
      const [own, fork] = ops("pullRequest.create").map((o) => o.args.data!);
      expect(own).toMatchObject({ number: 6, state: "OPEN", isDraft: true, fromBranch: "feature", baseSha: null, headSha: null });
      expect(fork).toMatchObject({ number: 7, state: "OPEN", fromBranch: "github/fork/mona/7/fix-typo", baseSha: null, headSha: null });
      expect(made).toEqual([["refs/heads/github/fork/mona/7/fix-typo", H("3"), ""]]);
    });

    it("an open one whose commits GitHub didn't give comes over closed; a number already here is skipped", async () => {
      repoHas([], {});
      vi.mocked(prisma.issue.findMany).mockResolvedValueOnce([{ number: 8 }] as never);
      answer([
        pull({ number: 8, state: "open" }),
        pull({ number: 9, state: "open", head: { ref: "x", sha: H("4"), repo: { full_name: "mona/Hello-World", owner: { login: "mona" } } } }),
      ]);
      await importStep(job({ stage: "pulls", page: 2 }), source, "ghost-id", fetchHeads);
      const created = ops("pullRequest.create").map((o) => o.args.data!);
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ number: 9, state: "CLOSED", fromBranch: "x", baseSha: null, headSha: null });
    });

    it("a failed fetch of the heads stops the step with a plain message", async () => {
      await expect(importStep(job({ stage: "pulls" }), source, "ghost-id", vi.fn().mockRejectedValue(new Error("fatal: …/srv/git")))).rejects.toThrow(
        new GithubFailed("Could not fetch the pull requests' commits from GitHub"),
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("releases: notes, author and files come over; a file over the cap stays on GitHub and the notes say so", async () => {
    vi.stubEnv("RELEASE_ASSET_MAX_BYTES", "1000");
    vi.mocked(prisma.release.findMany).mockResolvedValueOnce([{ tagName: "v0.9" }] as never);
    const dl = (name: string) => `https://github.com/octocat/Hello-World/releases/download/v1.0/${name}`;
    answer([
      { tag_name: "v1.0", name: "First light", body: "Lanterns!", prerelease: true, author: { login: "mona", id: 583231 }, published_at: "2025-03-01T00:00:00Z",
        assets: [
          { name: "game.zip", size: 5, content_type: "application/zip", browser_download_url: dl("game.zip") },
          { name: "trailer.mp4", size: 50_000, content_type: "video/mp4", browser_download_url: dl("trailer.mp4") },
        ] },
      { tag_name: "v0.9", name: "Already here", assets: [] },
      { tag_name: "v2.0-draft", draft: true, assets: [] },
    ]);
    fetchMock.mockResolvedValueOnce(new Response("12345", { status: 200 }));
    await importStep(job({ stage: "releases" }), source, "ghost-id");

    expect(String(fetchMock.mock.calls[0]![0])).toContain("/releases?per_page=10&page=1");
    expect(String(fetchMock.mock.calls[1]![0])).toBe(dl("game.zip"));
    expect(fetchMock).toHaveBeenCalledTimes(2); // the trailer isn't downloaded
    const [release] = ops("release.create").map((o) => o.args.data!) as Array<Record<string, unknown> & { assets: { create: Array<Record<string, unknown>> } }>;
    expect(ops("release.create")).toHaveLength(1);
    expect(release).toMatchObject({
      repoId: "repo-1", tagName: "v1.0", name: "First light", isPrerelease: true, authorId: "ghost-id", importedAuthor: "mona", importedAuthorId: 583231,
      createdAt: new Date("2025-03-01T00:00:00Z"),
    });
    expect(release.body).toBe("Lanterns!\n\n---\nThis file was too big to bring over and is still on GitHub: `trailer.mp4`.");
    expect(release.assets.create).toEqual([{
      name: "game.zip", size: 5, contentType: "application/zip", storageKey: `ada/hello/${String(release.id)}/game.zip`,
      uploadedBy: { connect: { id: "ghost-id" } },
    }]);
    expect(cursor()).toEqual({ stage: "done", page: 1, releases: { increment: 1 } });
  });

  it("releases: when a page fails, the files it downloaded go too", async () => {
    answer([{ tag_name: "v1.0", assets: [{ name: "game.zip", size: 5, browser_download_url: "https://github.com/o/n/releases/download/v1.0/game.zip" }] }]);
    fetchMock.mockResolvedValueOnce(new Response("12345", { status: 200 }));
    vi.mocked(prisma.$transaction).mockRejectedValueOnce(new Error("database is locked"));
    await expect(importStep(job({ stage: "releases" }), source, "ghost-id")).rejects.toThrow("database is locked");
    expect(removeAsset).toHaveBeenCalledWith(expect.stringMatching(/^ada\/hello\/[^/]+\/game\.zip$/));
  });

  it("with the person's token (#319): every stage's listing, the counter's, and the pull requests' heads use it, never the server's", async () => {
    vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_server");
    fetchMock.mockImplementation(async () => new Response("[]"));
    const fetchHeads = vi.fn().mockResolvedValue(undefined);
    for (const stage of ["labels", "milestones", "issues", "pulls", "comments", "releases"]) {
      await importStep(job({ stage }), source, "ghost-id", fetchHeads, PERSON);
    }
    expect(urls().map((u) => new URL(u).pathname)).toEqual([
      "/repos/octocat/Hello-World/labels",
      "/repos/octocat/Hello-World/milestones",
      "/repos/octocat/Hello-World/issues",
      "/repos/octocat/Hello-World/issues", // the newest number, to reserve
      "/repos/octocat/Hello-World/pulls",
      "/repos/octocat/Hello-World/issues/comments",
      "/repos/octocat/Hello-World/releases",
    ]);
    expect(urls()[3]).toContain("direction=desc&per_page=1");
    onlyPersonsToken();
    expect(fetchHeads).toHaveBeenCalledWith("ada/hello.git", source, PERSON);
  });

  it("releases with the person's token (#319): a file comes from its API address with the token, the signed link without it", async () => {
    const api = "https://api.github.com/repos/octocat/Hello-World/releases/assets/7";
    const signed = "https://objects.githubusercontent.com/release-assets/7?sig=abc";
    answer([{ tag_name: "v1.0", assets: [{
      name: "game.zip", size: 5, content_type: "application/zip", url: api,
      browser_download_url: "https://github.com/octocat/Hello-World/releases/download/v1.0/game.zip",
    }] }]);
    redirect(signed);
    const file = new Response("12345", { status: 200 });
    Object.defineProperty(file, "url", { value: signed });
    fetchMock.mockResolvedValueOnce(file);
    await importStep(job({ stage: "releases" }), source, "ghost-id", undefined, PERSON);

    expect(urls()).toEqual([expect.stringContaining("/releases?"), api, signed]);
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({
      headers: { Accept: "application/octet-stream", Authorization: `Bearer ${PERSON}` }, redirect: "manual",
    });
    expect(JSON.stringify(fetchMock.mock.calls[2]![1].headers)).not.toMatch(/authorization/i);
    const [release] = ops("release.create").map((o) => o.args.data!) as Array<{ assets: { create: Array<Record<string, unknown>> } }>;
    expect(release!.assets.create).toEqual([expect.objectContaining({ name: "game.zip", size: 5 })]);
  });

  it("an answer that isn't a list stops the step", async () => {
    answer({ message: "Moved Permanently" });
    await expect(importStep(job(), source, "ghost-id")).rejects.toBeInstanceOf(GithubFailed);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe("downloadAsset", () => {
  it("only from github.com", async () => {
    await expect(downloadAsset("https://evil.example/x.zip", "k", 100)).rejects.toThrow("unexpected file link");
    await expect(downloadAsset("http://github.com/o/n/releases/download/v1/x.zip", "k", 100)).rejects.toThrow("unexpected file link");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("and not when GitHub's redirect lands somewhere else", async () => {
    const res = new Response("x", { status: 200 });
    Object.defineProperty(res, "url", { value: "https://evil.example/x.zip" });
    fetchMock.mockResolvedValueOnce(res);
    await expect(downloadAsset("https://github.com/o/n/releases/download/v1/x.zip", "k", 100)).rejects.toThrow("unexpected host");
  });

  describe("with the person's token (#319)", () => {
    const api = "https://api.github.com/repos/o/n/releases/assets/42";

    it("asks GitHub's API for the file with the token, then fetches the signed link it answers with, without it", async () => {
      const signed = "https://release-assets.githubusercontent.com/o/n/42?sig=abc";
      redirect(signed);
      const file = new Response("12345", { status: 200 });
      Object.defineProperty(file, "url", { value: signed });
      fetchMock.mockResolvedValueOnce(file);
      expect(await downloadAsset(api, "k", 100, PERSON)).toBe(5);
      expect(urls()).toEqual([api, signed]);
      expect(fetchMock.mock.calls[0]![1]).toMatchObject({
        headers: { Accept: "application/octet-stream", Authorization: `Bearer ${PERSON}` }, redirect: "manual",
      });
      expect(JSON.stringify(fetchMock.mock.calls[1]![1].headers)).not.toMatch(/authorization/i);
    });

    it.each(["https://evil.example/x.zip", "http://objects.githubusercontent.com/x.zip", "https://githubusercontent.com.evil.example/x"])(
      "refuses a redirect to %s, without following it",
      async (location) => {
        redirect(location);
        await expect(downloadAsset(api, "k", 100, PERSON)).rejects.toThrow("unexpected host");
        expect(fetchMock).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      "https://github.com/o/n/releases/download/v1/x.zip", // the public link: never with the token
      "https://api.github.com/repos/o/n/contents/secret.txt",
      "https://api.github.com/repos/o/n/releases/assets/42?access_token=x",
      "https://uploads.github.com/repos/o/n/releases/assets/42",
      "http://api.github.com/repos/o/n/releases/assets/42",
      "https://evil.example/repos/o/n/releases/assets/42",
    ])("only from a release file's API address: not %s", async (url) => {
      await expect(downloadAsset(url, "k", 100, PERSON)).rejects.toThrow("unexpected file link");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("without the token, never from the API", async () => {
      await expect(downloadAsset(api, "k", 100)).rejects.toThrow("unexpected file link");
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("stops at the cap even when GitHub said it was smaller", async () => {
    fetchMock.mockResolvedValueOnce(new Response("x".repeat(500), { status: 200 }));
    await expect(downloadAsset("https://github.com/o/n/releases/download/v1/x.zip", "k", 100)).rejects.toThrow("bigger than GitHub said");
    expect(removeAsset).toHaveBeenCalledWith("k");
  });
});

describe("runIssueImport", () => {
  const app = { log: { warn: vi.fn(), error: vi.fn() } } as unknown as FastifyInstance;
  const withRepo = (j: GithubIssueImport, visibility = "PUBLIC") => ({ ...j, repo: { importSource: "octocat/Hello-World", visibility } });
  /** GitHub's answer to whether the source is private, asked once a run before any step (#319). */
  const probe = (isPrivate: boolean) => answer({ full_name: "octocat/Hello-World", private: isPrivate });

  it("steps through to done", async () => {
    vi.mocked(prisma.githubIssueImport.findUnique)
      .mockResolvedValueOnce(withRepo(job({ stage: "comments" })) as never)
      .mockResolvedValueOnce(withRepo(job({ stage: "done" })) as never);
    probe(false);
    answer([]);
    await runIssueImport(app, "repo-1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("pauses at GitHub's limit, recording when it carries on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValueOnce(withRepo(job({ stage: "issues" })) as never);
      probe(false);
      answer({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1795150000" });
      await runIssueImport(app, "repo-1");
      expect(prisma.githubIssueImport.updateMany).toHaveBeenCalledWith({ where: { repoId: "repo-1" }, data: { waitUntil: new Date(1795150000 * 1000) } });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops after three failures in a row, with a message an admin can act on", async () => {
    vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValue(withRepo(job({ stage: "labels" })) as never);
    probe(false);
    for (let i = 0; i < 3; i++) answer({ message: "Server Error" }, 502);
    await runIssueImport(app, "repo-1", async () => undefined);
    expect(prisma.githubIssueImport.updateMany).toHaveBeenCalledWith({ where: { repoId: "repo-1" }, data: { error: "GitHub answered 502. Try again later." } });
  });

  it("does nothing for a job that stopped, finished, or is gone", async () => {
    vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValueOnce(withRepo(job({ error: "GitHub answered 502. Try again later." })) as never);
    await runIssueImport(app, "repo-1");
    vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValueOnce(null);
    await runIssueImport(app, "repo-1");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("a source that went private (#319)", () => {
    const error = () => vi.mocked(prisma.githubIssueImport.updateMany).mock.calls.map(([a]) => (a as { data: { error?: string } }).data.error).find(Boolean);
    const personGaveToken = () => vi.mocked(prisma.githubImportToken.findUnique).mockResolvedValue({ token: sealImportToken(PERSON) } as never);
    beforeEach(() => vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_server"));

    it("with no token of the person's: stops before anything comes over, though the server's token can read it", async () => {
      vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValue(withRepo(job({ stage: "issues" })) as never);
      probe(true);
      await runIssueImport(app, "repo-1");
      expect(error()).toBe("github.com/octocat/Hello-World is private on GitHub and this repository is public. Make it private, then retry with a GitHub token that can read it.");
      expect(urls()).toEqual(["https://api.github.com/repos/octocat/Hello-World"]);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.githubImportToken.deleteMany).toHaveBeenCalledWith({ where: { repoId: "repo-1" } });
    });

    it("with the person's token, into a repository private here: carries on, every request with that token", async () => {
      personGaveToken();
      vi.mocked(prisma.githubIssueImport.findUnique)
        .mockResolvedValueOnce(withRepo(job({ stage: "labels" }), "PRIVATE") as never)
        .mockResolvedValueOnce(withRepo(job({ stage: "done" }), "PRIVATE") as never);
      probe(true);
      answer([]);
      await runIssueImport(app, "repo-1");
      expect(error()).toBeUndefined();
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(urls()[0]).toBe("https://api.github.com/repos/octocat/Hello-World");
      onlyPersonsToken();
      // Done: the token goes.
      expect(prisma.githubImportToken.deleteMany).toHaveBeenCalledWith({ where: { repoId: "repo-1" } });
    });

    it("with the person's token, into a repository public here: stops", async () => {
      personGaveToken();
      vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValue(withRepo(job({ stage: "labels" })) as never);
      probe(true);
      await runIssueImport(app, "repo-1");
      expect(error()).toBe("github.com/octocat/Hello-World is private on GitHub and this repository is public. Make it private, then retry with a GitHub token that can read it.");
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.githubImportToken.deleteMany).toHaveBeenCalled();
    });

    it("the repository here made public part-way: GitHub is asked again before the next step, which stops", async () => {
      personGaveToken();
      vi.mocked(prisma.githubIssueImport.findUnique)
        .mockResolvedValueOnce(withRepo(job({ stage: "labels" }), "PRIVATE") as never)
        .mockResolvedValueOnce(withRepo(job({ stage: "milestones" }), "PUBLIC") as never);
      probe(true);
      answer([]);
      probe(true);
      await runIssueImport(app, "repo-1");
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(error()).toMatch(/is private on GitHub and this repository is public/);
    });

    it("a public source gone private part-way stops a repository private here too, without the person's token: the server's never reads it", async () => {
      vi.mocked(prisma.githubIssueImport.findUnique)
        .mockResolvedValueOnce(withRepo(job({ stage: "labels" }), "PRIVATE") as never)
        .mockResolvedValueOnce(withRepo(job({ stage: "milestones" }), "PRIVATE") as never);
      probe(false);
      answer([]);
      probe(true);
      await runIssueImport(app, "repo-1");
      expect(urls()).toEqual([
        "https://api.github.com/repos/octocat/Hello-World",
        expect.stringContaining("/labels?"),
        "https://api.github.com/repos/octocat/Hello-World",
      ]);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(error()).toBe("github.com/octocat/Hello-World is private on GitHub. Retry with a GitHub token that can read it.");
    });

    it("into a repository public here, GitHub is asked before every step: a source gone private part-way stops the next", async () => {
      vi.mocked(prisma.githubIssueImport.findUnique)
        .mockResolvedValueOnce(withRepo(job({ stage: "labels" })) as never)
        .mockResolvedValueOnce(withRepo(job({ stage: "milestones" })) as never);
      probe(false);
      answer([]);
      probe(true);
      await runIssueImport(app, "repo-1");
      expect(urls()).toEqual([
        "https://api.github.com/repos/octocat/Hello-World",
        expect.stringContaining("/labels?"),
        "https://api.github.com/repos/octocat/Hello-World",
      ]);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(error()).toMatch(/is private on GitHub and this repository is public/);
    });

    it("a public source carries on as before, with the server's token", async () => {
      vi.mocked(prisma.githubIssueImport.findUnique)
        .mockResolvedValueOnce(withRepo(job({ stage: "labels" })) as never)
        .mockResolvedValueOnce(withRepo(job({ stage: "done" })) as never);
      probe(false);
      answer([]);
      await runIssueImport(app, "repo-1");
      expect(error()).toBeUndefined();
      for (const [, init] of fetchMock.mock.calls) expect(init.headers.Authorization).toBe("Bearer github_pat_server");
    });

    it("an answer that doesn't say counts as a failure, and nothing comes over", async () => {
      vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValue(withRepo(job({ stage: "labels" })) as never);
      for (let i = 0; i < 3; i++) answer({ message: "?" });
      await runIssueImport(app, "repo-1", async () => undefined);
      // Asked again each try; the labels never.
      expect(urls()).toEqual(Array(3).fill("https://api.github.com/repos/octocat/Hello-World"));
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(error()).toBe("GitHub sent an unexpected answer. Try again later.");
    });
  });

  describe("the person's token (#319)", () => {
    beforeEach(() => vi.stubEnv("FORGEHUB_GITHUB_TOKEN", "github_pat_server"));

    it("one that can't be read any more stops it, the person asked for it again: the server's is never used instead", async () => {
      // Sealed under the TOTP secrets' key, not the import tokens'.
      vi.mocked(prisma.githubImportToken.findUnique).mockResolvedValue({ token: encryptSecret(Buffer.from(PERSON)) } as never);
      vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValue(withRepo(job({ stage: "labels" }), "PRIVATE") as never);
      await runIssueImport(app, "repo-1");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(prisma.githubIssueImport.updateMany).toHaveBeenCalledWith({
        where: { repoId: "repo-1" },
        data: { error: "The GitHub token given for this import can't be read any more. Retry and give your token again." },
      });
      expect(prisma.githubImportToken.deleteMany).toHaveBeenCalledWith({ where: { repoId: "repo-1" } });
    });

    it("goes when the job stops after failures, or is found done or stopped; never when it's gone", async () => {
      vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValue(withRepo(job({ stage: "labels" })) as never);
      probe(false);
      for (let i = 0; i < 3; i++) answer({ message: "Server Error" }, 502);
      await runIssueImport(app, "repo-1", async () => undefined);
      expect(prisma.githubImportToken.deleteMany).toHaveBeenCalledTimes(1);

      for (const ended of [job({ stage: "done" }), job({ error: "GitHub answered 502. Try again later." })]) {
        vi.mocked(prisma.githubImportToken.deleteMany).mockClear();
        vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValueOnce(withRepo(ended) as never);
        await runIssueImport(app, "repo-1");
        expect(prisma.githubImportToken.deleteMany).toHaveBeenCalledWith({ where: { repoId: "repo-1" } });
      }

      vi.mocked(prisma.githubImportToken.deleteMany).mockClear();
      vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValueOnce(null);
      await runIssueImport(app, "repo-1");
      expect(prisma.githubImportToken.deleteMany).not.toHaveBeenCalled();
    });

    it("is kept while the job waits out GitHub's limit", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        vi.mocked(prisma.githubImportToken.findUnique).mockResolvedValue({ token: sealImportToken(PERSON) } as never);
        vi.mocked(prisma.githubIssueImport.findUnique).mockResolvedValueOnce(withRepo(job({ stage: "issues" }), "PRIVATE") as never);
        answer({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1795150000" });
        await runIssueImport(app, "repo-1");
        expect(prisma.githubIssueImport.updateMany).toHaveBeenCalledWith({ where: { repoId: "repo-1" }, data: { waitUntil: new Date(1795150000 * 1000) } });
        expect(prisma.githubImportToken.deleteMany).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("goes when the git import is in and no issues were asked for; stays when they were", async () => {
      vi.mocked(prisma.repo.findUnique).mockResolvedValueOnce({ importStatus: null, issueImport: null } as never);
      await startIssueImportIfAsked(app, "repo-1");
      expect(prisma.githubImportToken.deleteMany).toHaveBeenCalledWith({ where: { repoId: "repo-1" } });

      vi.mocked(prisma.githubImportToken.deleteMany).mockClear();
      vi.mocked(prisma.repo.findUnique).mockResolvedValueOnce({ importStatus: "failed", issueImport: null } as never);
      await startIssueImportIfAsked(app, "repo-1");
      expect(prisma.githubImportToken.deleteMany).not.toHaveBeenCalled();
    });
  });
});
