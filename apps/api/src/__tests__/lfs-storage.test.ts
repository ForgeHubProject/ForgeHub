import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

// Git LFS storage against a real SQLite database (#305): what each owner stores
// and the cap on it, forks sharing their parent's objects, the cleanup sweep,
// and the settings page's numbers. The queries here (sums, relation filters,
// bulk updates) are the point, so nothing about the database is faked.

const T = await vi.hoisted(async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const dir = mkdtempSync(join(tmpdir(), "fh-lfs-storage-"));
  const apiDir = fileURLToPath(new URL("../..", import.meta.url));
  process.env["DATABASE_URL"] = `file:${join(dir, "lfs.db")}`;
  process.env["GIT_STORAGE_ROOT"] = join(dir, "git");
  execFileSync(join(apiDir, "../../node_modules/.bin/prisma"), ["db", "push", "--skip-generate"], {
    cwd: apiDir,
    env: process.env,
    stdio: "ignore",
  });
  return { dir };
});

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { prisma } from "../prisma.js";
import { createTestServer, authHeader } from "./helpers/server.js";
import { createBareRepo, lfsObjectPath, writeLfsObject } from "../git-storage.js";
import { inheritLfsObjects, overLfsCaps, ownerLfsBytes, repoLfsUsage, repoOwnLfsBytes } from "../lfs/usage.js";
import { LFS_SWEEP_GRACE_MS, claimLfsObject, sweepLfsObjects } from "../lfs/sweep.js";

const LFS = "application/vnd.git-lfs+json";
const HOUR = 60 * 60 * 1000;

/** An object of `size` bytes, its content made from `seed`. */
function blob(seed: string, size: number) {
  const data = Buffer.alloc(size, seed);
  return { data, oid: createHash("sha256").update(data).digest("hex"), size };
}
const O1 = blob("1", 1000);
const O2 = blob("2", 500);
const O3 = blob("3", 300);
const O4 = blob("4", 200);

type Blob = ReturnType<typeof blob>;

/** Store `b` on disk with its row, as an upload would. */
async function store(b: Blob) {
  await writeLfsObject(b.oid, b.size, Readable.from([b.data]));
  await prisma.lfsObject.upsert({ where: { oid: b.oid }, create: { oid: b.oid, size: BigInt(b.size) }, update: {} });
}

async function link(repoId: string, b: Blob, inherited = false) {
  await store(b);
  await prisma.repoLfsObject.create({ data: { repoId, oid: b.oid, inherited } });
}

let app: FastifyInstance;
let alice: string;
let bob: string;
const ids = { alice: "", bob: "", studio: "", art: "", tools: "", game: "", fork: "" };

beforeAll(async () => {
  app = await createTestServer();
  const user = (handle: string) =>
    prisma.user.create({ data: { handle, email: `${handle}@example.test`, passwordHash: "x" } });
  ids.alice = (await user("alice")).id;
  ids.bob = (await user("bob")).id;
  alice = await authHeader(app, ids.alice);
  bob = await authHeader(app, ids.bob);
  const studio = await prisma.organization.create({ data: { handle: "studio", displayName: "Studio" } });
  ids.studio = studio.id;
  await prisma.orgMembership.create({ data: { orgId: studio.id, userId: ids.alice, role: "OWNER" } });
});

beforeEach(async () => {
  await prisma.repoLfsObject.deleteMany();
  await prisma.lfsObject.deleteMany();
  await prisma.repo.deleteMany();
  await rm(join(T.dir, "git"), { recursive: true, force: true });
  await rm(join(T.dir, "git-lfs"), { recursive: true, force: true });
  delete process.env["FORGEHUB_LFS_QUOTA_BYTES"];
  delete process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"];
  delete process.env["FORGEHUB_LFS_MAX_OBJECT_BYTES"];

  const repo = async (name: string, data: Record<string, unknown> = {}) => {
    await createBareRepo(`${name}.git`);
    return (await prisma.repo.create({ data: { name: name.split("/")[1]!, storageKey: `${name}.git`, ownerId: ids.alice, ...data } })).id;
  };
  ids.art = await repo("alice/art");
  ids.tools = await repo("alice/tools");
  ids.game = await repo("studio/game", { orgId: ids.studio });
  ids.fork = await repo("bob/art", { ownerId: ids.bob, forkedFromId: ids.art });
  // alice stores O1 in two repositories and O2 in one; the studio stores O3;
  // bob's fork inherited both of alice's from art.
  await link(ids.art, O1);
  await link(ids.tools, O1);
  await link(ids.art, O2);
  await link(ids.game, O3);
  await link(ids.fork, O1, true);
  await link(ids.fork, O2, true);
});

afterAll(async () => {
  await app?.close();
  await prisma.$disconnect();
  await rm(T.dir, { recursive: true, force: true });
});

const alicePersonal = () => ({ ownerId: ids.alice, orgId: null });

describe("an owner's Git LFS storage", () => {
  it("counts each object once, and leaves out what a fork inherited and other owners store", async () => {
    expect(await ownerLfsBytes(alicePersonal())).toBe(1500);
    expect(await ownerLfsBytes({ ownerId: ids.alice, orgId: ids.studio })).toBe(300);
    expect(await ownerLfsBytes({ ownerId: ids.bob })).toBe(0);
    await link(ids.fork, O4);
    expect(await ownerLfsBytes({ ownerId: ids.bob })).toBe(200);
  });

  it("finds the uploads that would go over a cap, in order, counting nothing twice", async () => {
    const O5 = blob("5", 200);
    const O6 = blob("6", 200);
    const { ownerUsed, over } = await overLfsCaps(
      { id: ids.tools, ...alicePersonal() },
      { repoQuotaBytes: 10_000, ownerQuotaBytes: 1800 },
      [O5, O6, O1, O5].map(({ oid, size }) => ({ oid, size })),
    );
    expect(ownerUsed).toBe(1500);
    // O5 fits (1700); O6 would make 1900; O1 is already stored; O5 again costs nothing more.
    expect([...over]).toEqual([[O6.oid, "owner"]]);
  });

  it("tells a repository what it holds, and how much of that came with the fork", async () => {
    await link(ids.fork, O4);
    expect(await repoLfsUsage(ids.fork)).toEqual({ objects: 3, bytes: 1700, inheritedObjects: 2, inheritedBytes: 1500 });
    expect(await repoLfsUsage(ids.tools)).toEqual({ objects: 1, bytes: 1000, inheritedObjects: 0, inheritedBytes: 0 });
  });
});

/** A batch request for `objects`, as `authorization`. */
function batch(path: string, operation: "upload" | "download", objects: Blob[], authorization: string) {
  return app.inject({
    method: "POST",
    url: `/git/${path}.git/info/lfs/objects/batch`,
    headers: { "content-type": LFS, authorization },
    payload: JSON.stringify({ operation, objects: objects.map(({ oid, size }) => ({ oid, size })) }),
  });
}

function put(href: string, header: string, b: Blob) {
  return app.inject({ method: "PUT", url: new URL(href).pathname, headers: { authorization: header }, payload: b.data });
}

describe("the cap on uploads", () => {
  it("refuses, object by object, what would go over it, with how much is used", async () => {
    process.env["FORGEHUB_LFS_QUOTA_BYTES"] = "2048";
    const O8 = blob("8", 300);
    const O9 = blob("9", 400);
    const res = await batch("alice/tools", "upload", [O8, O9, O2], alice);
    expect(res.statusCode).toBe(200);
    const [fits, over, stored] = res.json().objects;
    expect(fits.actions.upload).toBeDefined();
    expect(over.error).toEqual({
      code: 507,
      message: "This would take the repository owner's Git LFS storage over its limit of 2 KiB (1.5 KiB used).",
    });
    // O2 is alice's already (in art): tools still needs it uploaded, but it costs nothing more.
    expect(stored.actions.upload).toBeDefined();
    expect((await put(fits.actions.upload.href, fits.actions.upload.header.Authorization, O8)).statusCode).toBe(200);
    expect(await ownerLfsBytes(alicePersonal())).toBe(1800);
  });

  it("checks again when the bytes arrive, in case another push used the room", async () => {
    process.env["FORGEHUB_LFS_QUOTA_BYTES"] = "2048";
    const O8 = blob("8", 300);
    const answer = (await batch("alice/tools", "upload", [O8], alice)).json().objects[0];
    await link(ids.art, blob("x", 400)); // another push, meanwhile
    const late = await put(answer.actions.upload.href, answer.actions.upload.header.Authorization, O8);
    expect(late.statusCode).toBe(507);
    expect(existsSync(lfsObjectPath(O8.oid))).toBe(false);
  });

  it("is each owner's own: an organization's repositories have theirs", async () => {
    process.env["FORGEHUB_LFS_QUOTA_BYTES"] = "1600";
    const O8 = blob("8", 300);
    // alice personally: 1500 + 300 is over; the studio: 300 + 300 isn't.
    expect((await batch("alice/tools", "upload", [O8], alice)).json().objects[0].error.code).toBe(507);
    expect((await batch("studio/game", "upload", [O8], alice)).json().objects[0].actions.upload).toBeDefined();
  });
});

describe("a repository's own cap (#349)", () => {
  it("counts what the repository links, and not what it inherited as a fork", async () => {
    expect(await repoOwnLfsBytes(ids.art)).toBe(1500);
    expect(await repoOwnLfsBytes(ids.tools)).toBe(1000);
    expect(await repoOwnLfsBytes(ids.fork)).toBe(0);
    await link(ids.fork, O4);
    expect(await repoOwnLfsBytes(ids.fork)).toBe(200);
  });

  it("charges nothing more for an object the repository links already, nor twice for one asked twice", async () => {
    const O5 = blob("5", 200);
    // tools holds O1 (1000) and is exactly full.
    const full = await overLfsCaps({ id: ids.tools, ...alicePersonal() }, { repoQuotaBytes: 1000, ownerQuotaBytes: null }, [O1]);
    expect(full).toEqual({ repoUsed: 1000, ownerUsed: 0, over: new Map() });
    const room = await overLfsCaps(
      { id: ids.tools, ...alicePersonal() },
      { repoQuotaBytes: 1200, ownerQuotaBytes: null },
      [O5, O5, O1].map(({ oid, size }) => ({ oid, size })),
    );
    expect(room.over).toEqual(new Map());
  });

  it("refuses, object by object, what would take the repository over it, with its usage and cap", async () => {
    process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"] = "2048";
    const O8 = blob("8", 300);
    const O9 = blob("9", 400);
    const res = await batch("alice/art", "upload", [O8, O9], alice);
    expect(res.statusCode).toBe(200);
    const [fits, over] = res.json().objects;
    expect(fits.actions.upload).toBeDefined();
    // art holds 1500: O8 makes 1800, O9 would make 2200.
    expect(over.error).toEqual({
      code: 507,
      message: "This would take the repository's Git LFS storage over its limit of 2 KiB (1.5 KiB used).",
    });
    expect((await put(fits.actions.upload.href, fits.actions.upload.header.Authorization, O8)).statusCode).toBe(200);
    expect(await repoOwnLfsBytes(ids.art)).toBe(1800);
  });

  it("is each repository's own: another of the owner's repositories has room", async () => {
    process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"] = "1800";
    const O9 = blob("9", 400);
    // art: 1500 + 400 is over; tools: 1000 + 400 isn't.
    expect((await batch("alice/art", "upload", [O9], alice)).json().objects[0].error.code).toBe(507);
    expect((await batch("alice/tools", "upload", [O9], alice)).json().objects[0].actions.upload).toBeDefined();
  });

  it("counts a fork's inherited objects for the repository it was forked from", async () => {
    process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"] = "1000";
    // bob's fork inherited 1500 bytes and stores none of its own, so it has room; art, already past 1000, doesn't.
    expect((await batch("bob/art", "upload", [O4], bob)).json().objects[0].actions.upload).toBeDefined();
    expect((await batch("alice/art", "upload", [O4], alice)).json().objects[0].error.code).toBe(507);
  });

  it("refuses by whichever cap an upload would go over first", async () => {
    const O8 = blob("8", 300);
    // tools holds 1000 and alice 1500 in all.
    process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"] = "1200";
    process.env["FORGEHUB_LFS_QUOTA_BYTES"] = "4096";
    expect((await batch("alice/tools", "upload", [O8], alice)).json().objects[0].error.message).toMatch(/^This would take the repository's/);
    process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"] = "4096";
    process.env["FORGEHUB_LFS_QUOTA_BYTES"] = "1700";
    expect((await batch("alice/tools", "upload", [O8], alice)).json().objects[0].error.message).toMatch(
      /^This would take the repository owner's/,
    );
    // What one cap turns away takes no room in the other. The 400-byte file would
    // fit alice's 1900 but not tools' 1350, so it's refused, and O8 after it still
    // fits both; counted against alice anyway, it would have pushed O8 over.
    process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"] = "1350";
    process.env["FORGEHUB_LFS_QUOTA_BYTES"] = "1900";
    const [big, small] = (await batch("alice/tools", "upload", [blob("b", 400), O8], alice)).json().objects;
    expect(big.error.message).toMatch(/^This would take the repository's/);
    expect(small.actions.upload).toBeDefined();
  });

  it("checks again when the bytes arrive, in case another push used the room", async () => {
    process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"] = "2048";
    const O8 = blob("8", 300);
    const answer = (await batch("alice/art", "upload", [O8], alice)).json().objects[0];
    await link(ids.art, blob("x", 400)); // another push to art, meanwhile
    const late = await put(answer.actions.upload.href, answer.actions.upload.header.Authorization, O8);
    expect(late.statusCode).toBe(507);
    expect(late.json().message).toBe("This would take the repository's Git LFS storage over its limit of 2 KiB (1.9 KiB used).");
    expect(existsSync(lfsObjectPath(O8.oid))).toBe(false);
  });

  it("sets the per-file limit too, unless the server sets that apart", async () => {
    process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"] = "2048";
    const huge = blob("h", 3000);
    expect((await batch("alice/tools", "upload", [huge], alice)).json().objects[0].error).toEqual({
      code: 422,
      message: "2.9 KiB is over this server's limit of 2 KiB per file.",
    });
  });
});

describe("forks", () => {
  it("link their parent's objects without a copy, once, and catch up on what it gained", async () => {
    const fresh = (await prisma.repo.create({ data: { name: "art-2", ownerId: ids.bob, forkedFromId: ids.art } })).id;
    expect(await inheritLfsObjects(fresh, ids.art)).toBe(2);
    expect(await inheritLfsObjects(fresh, ids.art)).toBe(0);
    await link(ids.art, O4);
    expect(await inheritLfsObjects(fresh, ids.art)).toBe(1);
    const links = await prisma.repoLfsObject.findMany({ where: { repoId: fresh } });
    expect(links.every((l) => l.inherited)).toBe(true);
    expect(await ownerLfsBytes({ ownerId: ids.bob })).toBe(0);
  });

  it("get their parent's objects when made from the website", async () => {
    await prisma.repo.delete({ where: { id: ids.fork } });
    const res = await app.inject({ method: "POST", url: "/repos/alice/art/fork", headers: { authorization: bob } });
    expect(res.statusCode).toBe(201);
    const links = await prisma.repoLfsObject.findMany({ where: { repoId: res.json().id }, orderBy: { oid: "asc" } });
    expect(links.map((l) => [l.oid, l.inherited])).toEqual([[O1.oid, true], [O2.oid, true]].sort());
    // And bob downloads them through the fork.
    const down = await batch("bob/art", "download", [O1], bob);
    expect(down.json().objects[0].actions.download).toBeDefined();
  });
});

describe("forks, syncing", () => {
  it("bring the objects their parent gained since", async () => {
    // One commit, in the parent and its fork alike.
    const work = join(T.dir, "work");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], {
        cwd: work,
        stdio: "ignore",
      });
    await mkdir(work, { recursive: true });
    git("init", "-q", "-b", "main");
    await writeFile(join(work, "README.md"), "# art\n");
    git("add", ".");
    git("commit", "-q", "-m", "First");
    for (const repo of ["alice/art", "bob/art"]) git("push", "-q", join(T.dir, "git", `${repo}.git`), "main");

    await link(ids.art, O4);
    const res = await app.inject({ method: "POST", url: "/repos/bob/art/sync", headers: { authorization: bob } });
    expect(res.statusCode, res.body).toBe(200);
    const link4 = await prisma.repoLfsObject.findUnique({ where: { repoId_oid: { repoId: ids.fork, oid: O4.oid } } });
    expect(link4?.inherited).toBe(true);
  });
});

describe("the cleanup sweep", () => {
  const now = new Date("2026-12-05T12:00:00Z");
  const later = (ms: number) => new Date(now.getTime() + ms);

  it("marks an object no repository links, keeps it a day, then removes it and its bytes", async () => {
    await prisma.repo.delete({ where: { id: ids.game } }); // O3 was only the studio's
    expect(await sweepLfsObjects(now)).toMatchObject({ marked: 1, removed: 0 });
    expect(existsSync(lfsObjectPath(O3.oid))).toBe(true);
    expect((await sweepLfsObjects(later(LFS_SWEEP_GRACE_MS - HOUR))).removed).toBe(0);
    expect((await sweepLfsObjects(later(LFS_SWEEP_GRACE_MS + HOUR))).removed).toBe(1);
    expect(existsSync(lfsObjectPath(O3.oid))).toBe(false);
    expect(await prisma.lfsObject.findUnique({ where: { oid: O3.oid } })).toBeNull();
    // Everything still linked stays, the inherited links included.
    expect(await prisma.lfsObject.count()).toBe(2);
  });

  it("keeps what a repository deletion leaves another repository, or a fork, still linking", async () => {
    await prisma.repo.delete({ where: { id: ids.art } });
    await sweepLfsObjects(now);
    expect((await sweepLfsObjects(later(2 * LFS_SWEEP_GRACE_MS))).removed).toBe(0);
    expect(existsSync(lfsObjectPath(O1.oid)) && existsSync(lfsObjectPath(O2.oid))).toBe(true);
  });

  it("forgets the mark once the object is linked again, or an upload of it starts", async () => {
    await prisma.repo.delete({ where: { id: ids.game } });
    await sweepLfsObjects(now);
    await claimLfsObject(O3.oid);
    expect((await prisma.lfsObject.findUnique({ where: { oid: O3.oid } }))?.orphanedAt).toBeNull();
    // The next sweep marks it afresh, so a day starts again.
    await sweepLfsObjects(later(LFS_SWEEP_GRACE_MS + HOUR));
    expect(existsSync(lfsObjectPath(O3.oid))).toBe(true);

    await prisma.repoLfsObject.create({ data: { repoId: ids.tools, oid: O3.oid } });
    await sweepLfsObjects(later(2 * LFS_SWEEP_GRACE_MS + 2 * HOUR));
    expect((await prisma.lfsObject.findUnique({ where: { oid: O3.oid } }))?.orphanedAt).toBeNull();
    expect(existsSync(lfsObjectPath(O3.oid))).toBe(true);
  });

  it("removes uploads left unfinished for a day, and no fresher ones", async () => {
    const tmp = join(T.dir, "git-lfs", "tmp");
    await mkdir(tmp, { recursive: true });
    await writeFile(join(tmp, "old.part"), "x");
    await writeFile(join(tmp, "new.part"), "x");
    const twoDaysAgo = new Date(Date.now() - 2 * LFS_SWEEP_GRACE_MS);
    await utimes(join(tmp, "old.part"), twoDaysAgo, twoDaysAgo);
    expect((await sweepLfsObjects()).staleUploads).toBe(1);
    expect(existsSync(join(tmp, "old.part"))).toBe(false);
    expect(existsSync(join(tmp, "new.part"))).toBe(true);
  });
});

describe("the settings page's numbers", () => {
  it("show a repository's admins what it stores, and its owner against the cap", async () => {
    process.env["FORGEHUB_LFS_QUOTA_BYTES"] = "1073741824";
    const res = await app.inject({ method: "GET", url: "/repos/alice/art/lfs", headers: { authorization: alice } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      enabled: true,
      repo: { objects: 2, bytes: 1500, inheritedObjects: 0, inheritedBytes: 0, quotaBytes: 12 * 1024 ** 3 },
      owner: { bytes: 1500, quotaBytes: 1073741824 },
      maxObjectBytes: 12 * 1024 ** 3,
    });
    const forkView = await app.inject({ method: "GET", url: "/repos/bob/art/lfs", headers: { authorization: bob } });
    expect(forkView.json()).toMatchObject({ repo: { inheritedBytes: 1500 }, owner: { bytes: 0, quotaBytes: 1073741824 } });
  });

  it("aren't anyone else's business", async () => {
    const res = await app.inject({ method: "GET", url: "/repos/alice/art/lfs", headers: { authorization: bob } });
    expect(res.statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/repos/alice/art/lfs" })).statusCode).toBe(401);
  });
});
