import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { vi, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

// Bringing a repository's Git LFS objects over from GitHub (#341): a real
// repository whose files are pointers, a real object store, a local stand-in
// for GitHub's LFS batch API and download links, and a database that knows
// which repository links which object.

const H = vi.hoisted(() => ({
  /** `${repoId}:${oid}` → size, for each object a repository links. */
  links: new Map<string, bigint>(),
  /** The size of each object row, so a link can answer with it. */
  sizes: new Map<string, bigint>(),
  /** What the owner stores, for the cap. */
  ownerBytes: 0,
  /** What the repository stores, for its own cap (#349). */
  repoBytes: 0,
}));

vi.mock("../prisma.js", () => ({
  prisma: {
    repo: { findUnique: vi.fn(async () => ({ ownerId: "owner", orgId: null })) },
    repoLfsObject: {
      findUnique: vi.fn(async ({ where }: any) => {
        const size = H.links.get(`${where.repoId_oid.repoId}:${where.repoId_oid.oid}`);
        return size === undefined ? null : { object: { size } };
      }),
      upsert: vi.fn(async ({ create }: any) => {
        H.links.set(`${create.repoId}:${create.oid}`, H.sizes.get(create.oid) ?? 0n);
        return {};
      }),
      findMany: vi.fn(async ({ where }: any) =>
        (where.oid.in as string[]).filter((oid) => H.links.has(`${where.repoId}:${oid}`)).map((oid) => ({ oid })),
      ),
    },
    lfsObject: {
      upsert: vi.fn(async ({ create }: any) => {
        H.sizes.set(create.oid, create.size);
        return {};
      }),
      updateMany: vi.fn(async () => ({ count: 0 })),
      // The repository's storage when asked about one repository, else the owner's.
      aggregate: vi.fn(async ({ where }: any) => ({
        _sum: { size: BigInt(where?.repos?.some?.repoId ? H.repoBytes : H.ownerBytes) },
      })),
      findMany: vi.fn(async () => []),
    },
  },
}));
import { createTestRepo, makeCommit, type TestRepo } from "./helpers/git.js";
import { lfsObjectSize } from "../git-storage.js";
import { describeLfsMisses, importLfsObjects, lfsPointersInRepo } from "../lfs/import.js";

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const pointer = (data: Buffer) => `version https://git-lfs.github.com/spec/v1\noid sha256:${sha256(data)}\nsize ${data.length}\n`;

const MODEL = Buffer.concat([Buffer.from("glTF"), Buffer.alloc(30_000, 7)]);
const MODEL2 = Buffer.concat([Buffer.from("glTF"), Buffer.alloc(40_000, 9)]);
const POSTER = Buffer.from("8BPS".repeat(5_000));
const GONE = Buffer.from("never on GitHub\n");
const BROKEN = Buffer.from("GitHub sends other bytes for this one\n".repeat(20));
const STALLED = Buffer.from("this download stops halfway\n".repeat(50));

const REPO = { id: "repo-1", storageKey: "acme/art.git" };
const SOURCE = { owner: "acme", name: "art" };
const TOKEN = "github_pat_person_0123456789";

let repo: TestRepo;
let github: Server;
let base: string;
/** What GitHub was asked: each batch's Authorization, and each download's headers. */
let asked: { batch: Array<string | undefined>; downloads: Array<{ oid: string; headers: IncomingMessage["headers"] }> };
/** What GitHub holds, by oid. */
const ON_GITHUB = new Map([MODEL, MODEL2, POSTER, BROKEN, STALLED].map((b) => [sha256(b), b]));

beforeAll(async () => {
  repo = await createTestRepo(REPO.storageKey);
  await makeCommit(repo.workDir, {
    "models/lantern.glb": pointer(MODEL),
    "art/poster.psd": pointer(POSTER),
    "art/gone.psd": pointer(GONE),
    "plain.txt": "just text\n",
  }, "Art, in LFS");
  await makeCommit(repo.workDir, { "models/lantern.glb": pointer(MODEL2), "art/copy.psd": pointer(POSTER) }, "Rework the lantern");
  // A branch of its own: its pointers count too.
  await makeCommit(repo.workDir, { "art/broken.psd": pointer(BROKEN), "art/stalled.psd": pointer(STALLED) }, "Two awkward files", "awkward");
  await import("node:child_process").then(({ execFileSync }) =>
    execFileSync("git", ["-C", repo.workDir, "push", "-q", "origin", "awkward"]),
  );

  github = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname === "/acme/art.git/info/lfs/objects/batch") {
      asked.batch.push(req.headers.authorization);
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { objects } = JSON.parse(body) as { objects: Array<{ oid: string; size: number }> };
        res.setHeader("Content-Type", "application/vnd.git-lfs+json");
        res.end(JSON.stringify({
          transfer: "basic",
          objects: objects.map(({ oid, size }) =>
            ON_GITHUB.has(oid)
              ? { oid, size, authenticated: true, actions: { download: { href: `${base}/media/${oid}`, header: { "X-Media-Grant": `grant-${oid.slice(0, 8)}` } } } }
              : { oid, size, error: { code: 404, message: "Object does not exist" } },
          ),
        }));
      });
      return;
    }
    const media = /^\/media\/([0-9a-f]{64})$/.exec(url.pathname);
    if (req.method === "GET" && media) {
      const oid = media[1]!;
      asked.downloads.push({ oid, headers: req.headers });
      if (req.headers["x-media-grant"] !== `grant-${oid.slice(0, 8)}`) return void res.writeHead(403).end();
      const bytes = ON_GITHUB.get(oid)!;
      if (oid === sha256(BROKEN)) return void res.end(Buffer.from(bytes).fill(0x41, 0, 10));
      if (oid === sha256(STALLED)) return void res.write(bytes.subarray(0, 100)); // and never ends
      return void res.end(bytes);
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  github.closeAllConnections();
  await new Promise((resolve) => github.close(resolve));
  await rm(`${repo.storageRoot}-lfs`, { recursive: true, force: true });
  await repo.cleanup();
});

beforeEach(() => {
  H.links.clear();
  H.ownerBytes = 0;
  H.repoBytes = 0;
  asked = { batch: [], downloads: [] };
});

afterEach(() => {
  delete process.env["FORGEHUB_LFS_MAX_OBJECT_BYTES"];
  delete process.env["FORGEHUB_LFS_QUOTA_BYTES"];
  delete process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"];
  delete process.env["FORGEHUB_LFS"];
});

const run = (token: string | null = TOKEN) =>
  importLfsObjects(REPO, SOURCE, token, { githubBase: base, idleMs: 300, concurrency: 2 });

describe("lfsPointersInRepo", () => {
  it("finds every object a pointer names, on every branch and in old commits, once, at the first path it's seen", async () => {
    const found = await lfsPointersInRepo(REPO.storageKey);
    const byOid = new Map(found.map((p) => [p.oid, p]));
    expect(found).toHaveLength(6);
    expect(byOid.get(sha256(MODEL))).toEqual({ oid: sha256(MODEL), size: MODEL.length, path: "models/lantern.glb" });
    expect(byOid.get(sha256(MODEL2))?.size).toBe(MODEL2.length);
    expect(["art/poster.psd", "art/copy.psd"]).toContain(byOid.get(sha256(POSTER))?.path);
    expect(byOid.has(sha256(STALLED))).toBe(true);
  });
});

describe("importLfsObjects (#341)", () => {
  it("fetches each object, checks it, stores it and links it; GitHub's links get only their own headers", async () => {
    const outcome = await run();
    expect(outcome.objects).toBe(6);
    expect(outcome.fetched).toBe(3);
    for (const data of [MODEL, MODEL2, POSTER]) {
      expect(await lfsObjectSize(sha256(data))).toBe(data.length);
      expect(H.links.has(`${REPO.id}:${sha256(data)}`)).toBe(true);
    }
    // The person's token went to the batch API, and nowhere else.
    expect(asked.batch).toEqual([`Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`]);
    expect(asked.downloads.every((d) => d.headers.authorization === undefined)).toBe(true);

    const reasons = Object.fromEntries(outcome.missed.map((m) => [m.path, m.reason]));
    expect(reasons).toEqual({ "art/gone.psd": "not-on-github", "art/broken.psd": "failed", "art/stalled.psd": "failed" });
    // Bytes that aren't the object are never stored.
    expect(await lfsObjectSize(sha256(BROKEN))).toBeNull();
    expect(H.links.has(`${REPO.id}:${sha256(BROKEN)}`)).toBe(false);
  });

  it("asks without a token when it has none", async () => {
    await run(null);
    expect(asked.batch).toEqual([undefined]);
  });

  it("skips what the repository holds already, so a retry resumes", async () => {
    await run();
    asked = { batch: [], downloads: [] };
    const again = await run();
    expect(again.held).toBe(3);
    expect(again.fetched).toBe(0);
    expect(asked.downloads.map((d) => d.oid).sort()).toEqual([sha256(BROKEN), sha256(STALLED)].sort());
  });

  it("leaves a file over the server's limit, and what the owner's cap has no room for", async () => {
    process.env["FORGEHUB_LFS_MAX_OBJECT_BYTES"] = String(35_000);
    // 1000 bytes used and room for 2500 more: the three small files fit, the 30 KB and 20 KB ones don't.
    process.env["FORGEHUB_LFS_QUOTA_BYTES"] = String(3_500);
    H.ownerBytes = 1_000;
    const outcome = await run();
    const reasons = Object.fromEntries(outcome.missed.map((m) => [m.oid, m.reason]));
    expect(reasons[sha256(MODEL2)]).toBe("over-limit"); // 40 KB
    expect(reasons[sha256(MODEL)]).toBe("over-cap");
    expect(reasons[sha256(POSTER)]).toBe("over-cap");
    expect(asked.downloads.map((d) => d.oid)).not.toEqual(expect.arrayContaining([sha256(MODEL2)]));
    expect(asked.downloads.map((d) => d.oid).sort()).toEqual([sha256(BROKEN), sha256(STALLED)].sort());
    expect(describeLfsMisses(outcome, ["over-limit", "over-cap", "not-on-github"])).toMatch(
      new RegExp(
        "^4 of the 6 Git LFS files didn't come over: 1 is over this server's limit of 34\\.2 KiB per file \\(models/lantern\\.glb\\); " +
          "2 are more than the owner's Git LFS storage limit of 3\\.4 KiB leaves room for \\(1000 bytes used; .+\\); " +
          "1 isn't on GitHub either \\(art/gone\\.psd\\)\\.$",
      ),
    );
  });

  it("leaves what the repository's own cap has no room for (#349)", async () => {
    process.env["FORGEHUB_LFS_MAX_OBJECT_BYTES"] = String(35_000);
    // The repository holds 1000 bytes and may hold 3500; the owner has no cap.
    process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"] = String(3_500);
    H.repoBytes = 1_000;
    const outcome = await run();
    const reasons = Object.fromEntries(outcome.missed.map((m) => [m.oid, m.reason]));
    expect(reasons[sha256(MODEL2)]).toBe("over-limit");
    expect(reasons[sha256(MODEL)]).toBe("over-repo-cap");
    expect(reasons[sha256(POSTER)]).toBe("over-repo-cap");
    expect(asked.downloads.map((d) => d.oid).sort()).toEqual([sha256(BROKEN), sha256(STALLED)].sort());
    expect(describeLfsMisses(outcome, ["over-limit", "over-repo-cap", "over-cap", "not-on-github"])).toMatch(
      new RegExp(
        "^4 of the 6 Git LFS files didn't come over: 1 is over this server's limit of 34\\.2 KiB per file \\(models/lantern\\.glb\\); " +
          "2 are more than the repository's Git LFS storage limit of 3\\.4 KiB leaves room for \\(1000 bytes used; .+\\); " +
          "1 isn't on GitHub either \\(art/gone\\.psd\\)\\.$",
      ),
    );
  });

  it("does nothing with Git LFS turned off", async () => {
    process.env["FORGEHUB_LFS"] = "off";
    const outcome = await run();
    expect(outcome).toMatchObject({ objects: 0, fetched: 0, missed: [] });
    expect(asked.batch).toEqual([]);
  });

  it("calls everything failed, for a retry, when GitHub's batch API can't be reached", async () => {
    const outcome = await importLfsObjects(REPO, SOURCE, TOKEN, { githubBase: "http://127.0.0.1:9", idleMs: 300 });
    expect(outcome.fetched).toBe(0);
    expect(outcome.missed.filter((m) => m.reason === "failed")).toHaveLength(6);
    expect(describeLfsMisses(outcome, ["failed"])).toMatch(/^6 of the 6 Git LFS files didn't come over: 6 couldn't be fetched \(.+ and 3 more\)\.$/);
  });
});
