/**
 * Imports wait their turn (#308): one at a time per person, oldest first, a
 * rate-limited one back in line until GitHub's hour resets, and the queue
 * picked up again at boot. The repository table is a small in-memory stand-in.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";

type Row = {
  id: string; ownerId: string; storageKey: string | null; importSource: string | null; description: string | null;
  importStatus: string | null; importError: string | null; topics: number; createdAt: number; visibility: string;
};
let rows: Row[] = [];
/** The person's GitHub token per repository, sealed as stored (#319). */
let tokens = new Map<string, string>();

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, v]) => {
    const value = row[k as keyof Row];
    if (v && typeof v === "object" && "in" in v) return (v.in as unknown[]).includes(value);
    return value === v;
  });
}

vi.mock("../prisma.js", () => ({
  prisma: {
    repo: {
      count: vi.fn(async ({ where }: { where: Record<string, unknown> }) => rows.filter((r) => matches(r, where)).length),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const r = rows.filter((x) => matches(x, where)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0];
        return r && { ...r, _count: { topics: r.topics } };
      }),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        [...new Set(rows.filter((r) => matches(r, where)).map((r) => r.ownerId))].map((ownerId) => ({ ownerId }))),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        const hit = rows.filter((r) => matches(r, where));
        for (const r of hit) Object.assign(r, data);
        return { count: hit.length };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const r = rows.find((x) => x.id === where.id);
        if (!r) throw Object.assign(new Error("gone"), { code: "P2025" });
        if (typeof data.description === "string") r.description = data.description;
        if (data.topics) r.topics = (data.topics as { create: unknown[] }).create.length;
        return r;
      }),
    },
    githubImportToken: {
      findUnique: vi.fn(async ({ where }: { where: { repoId: string } }) => (tokens.has(where.repoId) ? { token: tokens.get(where.repoId) } : null)),
      deleteMany: vi.fn(async ({ where }: { where: { repoId: string } }) => ({ count: Number(tokens.delete(where.repoId)) })),
      upsert: vi.fn(),
    },
  },
}));
vi.mock("../github-import.js", async (orig) => ({
  ...(await orig<typeof import("../github-import.js")>()),
  fetchGithubRepo: vi.fn(),
  runGithubImport: vi.fn(),
}));
vi.mock("../github-issue-import.js", () => ({
  startIssueImportIfAsked: vi.fn().mockResolvedValue(undefined),
}));

import type { FastifyInstance } from "fastify";
import { fetchGithubRepo, ImportError, runGithubImport, sealImportToken } from "../github-import.js";
import { encryptSecret } from "../two-factor.js";
import { startIssueImportIfAsked } from "../github-issue-import.js";
import { hasImportsUnderWay, resumeImportQueues, runImportQueue } from "../github-import-queue.js";

const app = { log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } } as unknown as FastifyInstance;
const ADA = "user-ada";

function queued(id: string, at: number, extra: Partial<Row> = {}): Row {
  return {
    id, ownerId: ADA, storageKey: `acme/${id}.git`, importSource: `pallets/${id}`, description: null,
    importStatus: "queued", importError: null, topics: 0, createdAt: at, visibility: "PUBLIC", ...extra,
  };
}
const source = (name: string, isPrivate = false) => ({
  owner: "pallets", name, description: `About ${name}`, topics: ["web"], defaultBranch: "main", archived: false, private: isPrivate,
});
const PERSON = "github_pat_person_0123456789";
const status = () => Object.fromEntries(rows.map((r) => [r.id, r.importStatus]));

describe("the import queue (#308)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rows = [];
    tokens = new Map();
    vi.mocked(fetchGithubRepo).mockImplementation(async (_owner, name) => source(name));
    // The job clears the state when the fetch went well, as the real one does.
    vi.mocked(runGithubImport).mockImplementation(async (_app, repo) => {
      const r = rows.find((x) => x.id === repo.id)!;
      r.importStatus = null;
    });
  });
  afterEach(() => vi.useRealTimers());

  it("imports a person's queued repositories one at a time, oldest first, each then starting its issues", async () => {
    rows = [queued("b", 2), queued("a", 1), queued("c", 3)];
    const order: string[] = [];
    vi.mocked(runGithubImport).mockImplementation(async (_app, repo) => {
      // Never two at once.
      expect(rows.filter((r) => r.importStatus === "importing").map((r) => r.id)).toEqual([repo.id]);
      order.push(repo.id);
      rows.find((x) => x.id === repo.id)!.importStatus = null;
    });
    await runImportQueue(app, ADA);
    expect(order).toEqual(["a", "b", "c"]);
    expect(status()).toEqual({ a: null, b: null, c: null });
    expect(vi.mocked(startIssueImportIfAsked).mock.calls.map(([, id]) => id)).toEqual(["a", "b", "c"]);
    const [, repo, actor, src] = vi.mocked(runGithubImport).mock.calls[0]!;
    expect([repo, actor, src]).toEqual([{ id: "a", storageKey: "acme/a.git" }, ADA, source("a")]);
  });

  it("asks GitHub about each one when its turn comes, and takes its description and topics then", async () => {
    rows = [queued("a", 1), queued("b", 2, { description: "Ours", topics: 2 })];
    await runImportQueue(app, ADA);
    expect(fetchGithubRepo).toHaveBeenNthCalledWith(1, "pallets", "a", null);
    expect(rows[0]).toMatchObject({ description: "About a", topics: 1 });
    // Never over what the person set.
    expect(rows[1]).toMatchObject({ description: "Ours", topics: 2 });
  });

  it("one GitHub refuses is failed with GitHub's reason, and the rest go on", async () => {
    rows = [queued("gone", 1), queued("ok", 2)];
    vi.mocked(fetchGithubRepo).mockImplementation(async (_o, name) => {
      if (name === "gone") throw new ImportError(404, "There is no public repository at github.com/pallets/gone.");
      return source(name);
    });
    await runImportQueue(app, ADA);
    expect(rows[0]).toMatchObject({ importStatus: "failed", importError: "There is no public repository at github.com/pallets/gone." });
    expect(rows[1]!.importStatus).toBeNull();
    expect(vi.mocked(runGithubImport).mock.calls.map(([, r]) => r.id)).toEqual(["ok"]);
  });

  it("when the hour's GitHub requests run out: back in line, and the queue carries on after GitHub's reset", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-21T12:00:00Z"));
    rows = [queued("a", 1), queued("b", 2)];
    vi.mocked(fetchGithubRepo).mockRejectedValueOnce(
      new ImportError(503, "This server has used up its 60 GitHub requests for the hour.", new Date("2026-11-21T12:20:00Z")),
    );
    await runImportQueue(app, ADA);
    expect(status()).toEqual({ a: "queued", b: "queued" });
    expect(runGithubImport).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(19 * 60_000);
    expect(runGithubImport).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await vi.waitFor(() => expect(status()).toEqual({ a: null, b: null }));
  });

  it("waits while an import started on its own is fetching: that one's end starts the queue", async () => {
    rows = [queued("solo", 0, { importStatus: "importing" }), queued("a", 1)];
    await runImportQueue(app, ADA);
    expect(fetchGithubRepo).not.toHaveBeenCalled();
    rows[0]!.importStatus = null;
    await runImportQueue(app, ADA);
    expect(status()).toEqual({ solo: null, a: null });
  });

  it("only works through its own person's imports", async () => {
    rows = [queued("a", 1), queued("bobs", 2, { ownerId: "user-bob" })];
    await runImportQueue(app, ADA);
    expect(status()).toEqual({ a: null, bobs: "queued" });
  });

  it("asked again while it runs: it looks once more before stopping, so nothing queued meanwhile is left behind", async () => {
    rows = [queued("a", 1)];
    let release!: () => void;
    vi.mocked(runGithubImport).mockImplementationOnce(async (_app, repo) => {
      await new Promise<void>((r) => (release = r));
      rows.find((x) => x.id === repo.id)!.importStatus = null;
    });
    const first = runImportQueue(app, ADA);
    await vi.waitFor(() => expect(runGithubImport).toHaveBeenCalledTimes(1));
    rows.push(queued("late", 2));
    await runImportQueue(app, ADA); // returns at once: the first run will look again
    release();
    await first;
    expect(status()).toEqual({ a: null, late: null });
  });

  it("never throws", async () => {
    rows = [queued("a", 1)];
    vi.mocked(runGithubImport).mockRejectedValueOnce(new Error("boom"));
    await expect(runImportQueue(app, ADA)).resolves.toBeUndefined();
    expect(app.log.error).toHaveBeenCalled();
  });

  it("hasImportsUnderWay: fetching or waiting both count", async () => {
    expect(await hasImportsUnderWay(ADA)).toBe(false);
    rows = [queued("a", 1, { importStatus: "failed" })];
    expect(await hasImportsUnderWay(ADA)).toBe(false);
    rows = [queued("a", 1)];
    expect(await hasImportsUnderWay(ADA)).toBe(true);
    rows = [queued("a", 1, { importStatus: "importing" })];
    expect(await hasImportsUnderWay(ADA)).toBe(true);
  });

  describe("with the person's own token (#319)", () => {
    it("reads the one stored for each repository and hands it to GitHub's API and the fetch", async () => {
      rows = [queued("a", 1, { visibility: "PRIVATE" }), queued("b", 2)];
      tokens.set("a", sealImportToken(PERSON));
      vi.mocked(fetchGithubRepo).mockImplementation(async (_o, name) => source(name, name === "a"));
      await runImportQueue(app, ADA);
      expect(vi.mocked(fetchGithubRepo).mock.calls).toEqual([["pallets", "a", PERSON], ["pallets", "b", null]]);
      expect(vi.mocked(runGithubImport).mock.calls.map(([, r, , , token]) => [r.id, token])).toEqual([["a", PERSON], ["b", null]]);
      // Kept for the issues to come: startIssueImportIfAsked decides.
      expect(tokens.has("a")).toBe(true);
    });

    it("a source gone private since it was picked, into a repository public here: failed, its token dropped", async () => {
      rows = [queued("a", 1)];
      tokens.set("a", sealImportToken(PERSON));
      vi.mocked(fetchGithubRepo).mockImplementation(async (_o, name) => source(name, true));
      await runImportQueue(app, ADA);
      expect(rows[0]).toMatchObject({
        importStatus: "failed",
        importError: "github.com/pallets/a is private on GitHub and this repository is public. Make it private, then retry with a GitHub token that can read it.",
      });
      expect(runGithubImport).not.toHaveBeenCalled();
      expect(tokens.has("a")).toBe(false);
    });

    it("a private source with no token of the person's is refused, whatever the server's token can read", async () => {
      rows = [queued("a", 1, { visibility: "PRIVATE" })];
      vi.mocked(fetchGithubRepo).mockImplementation(async (_o, name) => source(name, true));
      await runImportQueue(app, ADA);
      expect(rows[0]).toMatchObject({ importStatus: "failed", importError: "github.com/pallets/a is private on GitHub. Retry with a GitHub token that can read it." });
      expect(runGithubImport).not.toHaveBeenCalled();
    });

    it("GitHub refusing it fails the import and drops the token", async () => {
      rows = [queued("a", 1)];
      tokens.set("a", sealImportToken(PERSON));
      vi.mocked(fetchGithubRepo).mockRejectedValueOnce(new ImportError(400, "GitHub refused your token. It may have expired or been revoked: give a new one."));
      await runImportQueue(app, ADA);
      expect(rows[0]).toMatchObject({ importStatus: "failed", importError: expect.stringMatching(/^GitHub refused your token/) });
      expect(tokens.has("a")).toBe(false);
    });

    it("kept while the import waits for its token's hour to reset", async () => {
      vi.useFakeTimers();
      rows = [queued("a", 1)];
      tokens.set("a", sealImportToken(PERSON));
      vi.mocked(fetchGithubRepo).mockRejectedValueOnce(new ImportError(503, "Your GitHub token has used up its 5,000 requests for the hour.", new Date(Date.now() + 60_000)));
      await runImportQueue(app, ADA);
      expect(status()).toEqual({ a: "queued" });
      expect(tokens.has("a")).toBe(true);
    });

    it("one that can't be read any more: failed, the person asked for it again, and GitHub never asked with the server's", async () => {
      rows = [queued("a", 1, { visibility: "PRIVATE" })];
      tokens.set("a", encryptSecret(Buffer.from(PERSON))); // the TOTP secrets' key
      await runImportQueue(app, ADA);
      expect(rows[0]).toMatchObject({
        importStatus: "failed", importError: "The GitHub token given for this import can't be read any more. Retry and give your token again.",
      });
      expect(fetchGithubRepo).not.toHaveBeenCalled();
      expect(runGithubImport).not.toHaveBeenCalled();
      expect(tokens.has("a")).toBe(false);
    });
  });

  it("at boot: every person's queue carries on", async () => {
    rows = [queued("a", 1), queued("b", 2, { ownerId: "user-bob" }), queued("done", 0, { importStatus: null })];
    expect(await resumeImportQueues(app)).toBe(2);
    await vi.waitFor(() => expect(status()).toEqual({ a: null, b: null, done: null }));
  });
});
