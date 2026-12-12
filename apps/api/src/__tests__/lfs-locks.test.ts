import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

// Git LFS locks (#305) against a real SQLite database and real git: the locking
// API the git-lfs client calls, the website's routes, and what a lock stops
// (web commits, and pushes through the pre-receive hook).

const T = await vi.hoisted(async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const dir = mkdtempSync(join(tmpdir(), "fh-lfs-locks-"));
  const apiDir = fileURLToPath(new URL("../..", import.meta.url));
  process.env["DATABASE_URL"] = `file:${join(dir, "locks.db")}`;
  process.env["GIT_STORAGE_ROOT"] = join(dir, "git");
  execFileSync(join(apiDir, "../../node_modules/.bin/prisma"), ["db", "push", "--skip-generate"], {
    cwd: apiDir,
    env: process.env,
    stdio: "ignore",
  });
  return { dir };
});

// A web commit's follow-ups (ingestion, events, CI) aren't under test here.
vi.mock("../git-push-shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../git-push-shared.js")>()),
  runPostReceiveEffects: vi.fn().mockResolvedValue(undefined),
}));

import { execFile as execFileCb } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { prisma } from "../prisma.js";
import { createTestServer } from "./helpers/server.js";
import { bareRepoPathFromKey, createBareRepo } from "../git-storage.js";
import { hashToken } from "../tokens.js";
import { LFS_LOCKS_CONFIG_BASENAME } from "../git-hooks.js";
import { locksHeldByOthers, syncLfsLocksConfig } from "../lfs/locks.js";

const execFile = promisify(execFileCb);
const LFS = "application/vnd.git-lfs+json";
const API = "/git/alice/art.git/info/lfs";

let app: FastifyInstance;
const ids = { alice: "", bob: "", carol: "", dave: "", art: "" };
/** Bearer headers, as the website sends them. */
const web: Record<string, string> = {};
/** Basic headers, as git-lfs sends them: a session token as the password. */
const lfs: Record<string, string> = {};

beforeAll(async () => {
  app = await createTestServer();
  for (const handle of ["alice", "bob", "carol", "dave"] as const) {
    const user = await prisma.user.create({ data: { handle, email: `${handle}@example.test`, passwordHash: "x" } });
    ids[handle] = user.id;
    const token = app.jwt.sign({ sub: user.id });
    web[handle] = `Bearer ${token}`;
    lfs[handle] = `Basic ${Buffer.from(`${handle}:${token}`).toString("base64")}`;
  }
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  await rm(T.dir, { recursive: true, force: true });
});

/** alice's private `art`, with bob writing to it and carol reading it. */
beforeEach(async () => {
  delete process.env["FORGEHUB_LFS"];
  await prisma.lfsLock.deleteMany();
  await prisma.repo.deleteMany();
  await rm(join(T.dir, "git"), { recursive: true, force: true });
  const art = await prisma.repo.create({
    data: { name: "art", ownerId: ids.alice, visibility: "PRIVATE", storageKey: "alice/art.git" },
  });
  ids.art = art.id;
  await prisma.repoCollaborator.createMany({
    data: [
      { repoId: art.id, userId: ids.bob, role: "WRITER" },
      { repoId: art.id, userId: ids.carol, role: "READER" },
    ],
  });
});

function call(method: "GET" | "POST" | "DELETE", url: string, auth?: string, body?: unknown) {
  return app.inject({
    method,
    url,
    headers: {
      ...(auth ? { authorization: auth } : {}),
      ...(body !== undefined ? { "content-type": url.startsWith("/git/") ? LFS : "application/json" } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}

/** Lock `path` through the client API; the new lock's id. */
async function lock(who: string, path: string): Promise<string> {
  const res = await call("POST", `${API}/locks`, lfs[who], { path });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().lock.id;
}

describe("the git-lfs locking API", () => {
  it("locks a path, answering as git-lfs expects", async () => {
    const res = await call("POST", `${API}/locks`, lfs.bob, { path: "art/hero.psd", ref: { name: "refs/heads/main" } });
    expect(res.statusCode).toBe(201);
    expect(res.headers["content-type"]).toContain(LFS);
    const { lock: made } = res.json();
    expect(made).toEqual({ id: expect.any(String), path: "art/hero.psd", locked_at: expect.any(String), owner: { name: "bob" } });
    expect(new Date(made.locked_at).getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("refuses a path that's already locked, naming who holds it", async () => {
    await lock("alice", "art/hero.psd");
    const res = await call("POST", `${API}/locks`, lfs.bob, { path: "art/hero.psd" });
    expect(res.statusCode).toBe(409);
    expect(res.json().lock.owner.name).toBe("alice");
    expect(res.json().message).toBe("art/hero.psd is already locked by @alice.");
  });

  it("takes a path from the repository's root, and nothing outside it", async () => {
    const res = await call("POST", `${API}/locks`, lfs.bob, { path: "/art/hero.psd" });
    expect(res.json().lock.path).toBe("art/hero.psd");
    for (const path of ["", "art/../../etc/passwd", ".git/config", "art/a\nb.psd", 42]) {
      const bad = await call("POST", `${API}/locks`, lfs.bob, { path });
      expect(bad.statusCode, JSON.stringify(path)).toBe(422);
    }
  });

  it("takes write access to lock, as a push does", async () => {
    expect((await call("POST", `${API}/locks`, undefined, { path: "a.psd" })).statusCode).toBe(401);
    const reader = await call("POST", `${API}/locks`, lfs.carol, { path: "a.psd" });
    expect(reader.statusCode).toBe(403);
    expect(reader.json().message).toBe("Write access denied");
    // Someone the private repository isn't shared with doesn't learn it exists.
    expect((await call("POST", `${API}/locks`, lfs.dave, { path: "a.psd" })).statusCode).toBe(404);

    const raw = "fhp_readonly_token";
    await prisma.personalAccessToken.create({
      data: { userId: ids.bob, name: "ci", tokenHash: hashToken(raw), tokenPrefix: "fhp_read", scopes: "repo:read" },
    });
    const basic = `Basic ${Buffer.from(`bob:${raw}`).toString("base64")}`;
    const scoped = await call("POST", `${API}/locks`, basic, { path: "a.psd" });
    expect(scoped.statusCode).toBe(403);
    expect(scoped.json().message).toContain("repo:write");
    // Reading the locks only needs read access.
    expect((await call("GET", `${API}/locks`, basic)).statusCode).toBe(200);
  });

  it("refuses to lock in an archived repository", async () => {
    await prisma.repo.update({ where: { id: ids.art }, data: { archivedAt: new Date() } });
    const res = await call("POST", `${API}/locks`, lfs.alice, { path: "a.psd" });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toContain("archived");
  });

  it("lists locks: all of them, by path, by id, a page at a time", async () => {
    const a = await lock("alice", "a.psd");
    const b = await lock("bob", "b.psd");
    const c = await lock("bob", "c.psd");

    const all = (await call("GET", `${API}/locks`, lfs.carol)).json();
    expect(all.locks.map((l: any) => l.path)).toEqual(["a.psd", "b.psd", "c.psd"]);
    expect(all.next_cursor).toBeUndefined();

    expect((await call("GET", `${API}/locks?path=b.psd`, lfs.carol)).json().locks.map((l: any) => l.id)).toEqual([b]);
    expect((await call("GET", `${API}/locks?id=${c}`, lfs.carol)).json().locks.map((l: any) => l.path)).toEqual(["c.psd"]);
    expect((await call("GET", `${API}/locks?path=nope.psd`, lfs.carol)).json().locks).toEqual([]);

    const first = (await call("GET", `${API}/locks?limit=2`, lfs.carol)).json();
    expect(first.locks.map((l: any) => l.id)).toEqual([a, b]);
    expect(first.next_cursor).toBe(c);
    const second = (await call("GET", `${API}/locks?limit=2&cursor=${first.next_cursor}`, lfs.carol)).json();
    expect(second.locks.map((l: any) => l.id)).toEqual([c]);
    expect(second.next_cursor).toBeUndefined();

    expect((await call("GET", `${API}/locks?limit=0`, lfs.carol)).statusCode).toBe(422);
  });

  it("shows a public repository's locks to anyone, and asks for credentials on a private one", async () => {
    await lock("alice", "a.psd");
    expect((await call("GET", `${API}/locks`)).statusCode).toBe(401);
    await prisma.repo.update({ where: { id: ids.art }, data: { visibility: "PUBLIC" } });
    const res = await call("GET", `${API}/locks`);
    expect(res.statusCode).toBe(200);
    expect(res.json().locks).toHaveLength(1);
  });

  it("splits locks into the pusher's own and everyone else's, before a push", async () => {
    await lock("alice", "a.psd");
    await lock("bob", "b.psd");
    await lock("alice", "c.psd");
    const res = await call("POST", `${API}/locks/verify`, lfs.bob, { ref: { name: "refs/heads/main" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().ours.map((l: any) => l.path)).toEqual(["b.psd"]);
    expect(res.json().theirs.map((l: any) => l.path)).toEqual(["a.psd", "c.psd"]);

    const page = (await call("POST", `${API}/locks/verify`, lfs.bob, { limit: 2 })).json();
    expect([...page.ours, ...page.theirs].map((l: any) => l.path).sort()).toEqual(["a.psd", "b.psd"]);
    const rest = (await call("POST", `${API}/locks/verify`, lfs.bob, { limit: 2, cursor: page.next_cursor })).json();
    expect(rest.theirs.map((l: any) => l.path)).toEqual(["c.psd"]);

    // Only someone who could push verifies.
    expect((await call("POST", `${API}/locks/verify`, lfs.carol, {})).statusCode).toBe(403);
  });

  it("lets the holder unlock, and an admin unlock anyone's with force", async () => {
    const own = await lock("bob", "b.psd");
    const res = await call("POST", `${API}/locks/${own}/unlock`, lfs.bob, {});
    expect(res.statusCode).toBe(200);
    expect(res.json().lock.path).toBe("b.psd");
    expect(await prisma.lfsLock.count()).toBe(0);

    const alices = await lock("alice", "a.psd");
    const plain = await call("POST", `${API}/locks/${alices}/unlock`, lfs.bob, {});
    expect(plain.statusCode).toBe(403);
    expect(plain.json().message).toContain("@alice");
    // bob writes to the repository but doesn't run it.
    const forced = await call("POST", `${API}/locks/${alices}/unlock`, lfs.bob, { force: true });
    expect(forced.statusCode).toBe(403);
    expect(forced.json().message).toContain("admin");
    expect(await prisma.lfsLock.count()).toBe(1);

    const bobs = await lock("bob", "b.psd");
    expect((await call("POST", `${API}/locks/${bobs}/unlock`, lfs.alice, {})).statusCode).toBe(403);
    expect((await call("POST", `${API}/locks/${bobs}/unlock`, lfs.alice, { force: true })).statusCode).toBe(200);
    expect((await call("POST", `${API}/locks/${bobs}/unlock`, lfs.alice, { force: true })).statusCode).toBe(404);
  });

  it("doesn't reach another repository's lock by its id", async () => {
    const other = await prisma.repo.create({
      data: { name: "other", ownerId: ids.bob, visibility: "PUBLIC", storageKey: "bob/other.git" },
    });
    const res = await call("POST", "/git/bob/other.git/info/lfs/locks", lfs.bob, { path: "x.psd" });
    const id = res.json().lock.id;
    expect((await call("POST", `${API}/locks/${id}/unlock`, lfs.alice, { force: true })).statusCode).toBe(404);
    expect(await prisma.lfsLock.count({ where: { repoId: other.id } })).toBe(1);
  });

  it("is off when Git LFS is", async () => {
    process.env["FORGEHUB_LFS"] = "off";
    expect((await call("POST", `${API}/locks`, lfs.alice, { path: "a.psd" })).statusCode).toBe(501);
    expect((await call("GET", `${API}/locks`, lfs.alice)).statusCode).toBe(501);
    expect((await call("GET", "/repos/alice/art/lfs/locks", web.alice)).statusCode).toBe(404);
  });
});

describe("the website's lock routes", () => {
  it("lists locks with what the viewer may do", async () => {
    await lock("alice", "art/hero.psd");
    const asAlice = (await call("GET", "/repos/alice/art/lfs/locks", web.alice)).json();
    expect(asAlice.locks).toEqual([
      {
        id: expect.any(String),
        path: "art/hero.psd",
        lockedAt: expect.any(String),
        owner: { id: ids.alice, handle: "alice" },
        mine: true,
        canUnlock: true,
      },
    ]);
    expect([asAlice.canLock, asAlice.canUnlockAny]).toEqual([true, true]);
    const asBob = (await call("GET", "/repos/alice/art/lfs/locks?path=art/hero.psd", web.bob)).json();
    expect([asBob.locks[0].mine, asBob.locks[0].canUnlock, asBob.canLock, asBob.canUnlockAny]).toEqual([false, false, true, false]);
    const asCarol = (await call("GET", "/repos/alice/art/lfs/locks", web.carol)).json();
    expect([asCarol.locks[0].canUnlock, asCarol.canLock, asCarol.canUnlockAny]).toEqual([false, false, false]);
    // In an archived repository nobody locks or unlocks, its admin included.
    await prisma.repo.update({ where: { id: ids.art }, data: { archivedAt: new Date() } });
    const archived = (await call("GET", "/repos/alice/art/lfs/locks", web.alice)).json();
    expect([archived.locks[0].canUnlock, archived.canLock, archived.canUnlockAny]).toEqual([false, false, false]);
    expect((await call("GET", "/repos/alice/art/lfs/locks", web.dave)).statusCode).toBe(404);
    expect((await call("GET", "/repos/alice/art/lfs/locks?path=art/other.psd", web.bob)).json().locks).toEqual([]);
  });

  it("locks and unlocks: your own lock, or anyone's as an admin", async () => {
    const made = await call("POST", "/repos/alice/art/lfs/locks", web.bob, { path: "art/hero.psd" });
    expect(made.statusCode).toBe(201);
    const id = made.json().lock.id;
    const again = await call("POST", "/repos/alice/art/lfs/locks", web.alice, { path: "art/hero.psd" });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toContain("@bob");
    expect((await call("POST", "/repos/alice/art/lfs/locks", web.carol, { path: "x.psd" })).statusCode).toBe(403);

    const alices = (await call("POST", "/repos/alice/art/lfs/locks", web.alice, { path: "a.psd" })).json().lock.id;
    expect((await call("DELETE", `/repos/alice/art/lfs/locks/${alices}`, web.bob)).statusCode).toBe(403);
    expect((await call("DELETE", `/repos/alice/art/lfs/locks/${id}`, web.bob)).statusCode).toBe(200);
    // alice runs the repository: she may unlock bob's.
    const bobs = (await call("POST", "/repos/alice/art/lfs/locks", web.bob, { path: "b.psd" })).json().lock.id;
    expect((await call("DELETE", `/repos/alice/art/lfs/locks/${bobs}`, web.alice)).statusCode).toBe(200);
    expect((await call("DELETE", `/repos/alice/art/lfs/locks/${bobs}`, web.alice)).statusCode).toBe(404);
  });
});

// ── what a lock stops ──────────────────────────────────────────────────────────

/** git with nobody's configuration but this. */
async function git(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const env = {
    PATH: process.env["PATH"],
    HOME: T.dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Locks Test",
    GIT_AUTHOR_EMAIL: "locks@example.test",
    GIT_COMMITTER_NAME: "Locks Test",
    GIT_COMMITTER_EMAIL: "locks@example.test",
    ...opts.env,
  };
  try {
    const { stdout, stderr } = await execFile("git", ["-c", "init.defaultBranch=main", ...args], { cwd: opts.cwd, env });
    return { ok: true, stdout, stderr };
  } catch (err: any) {
    return { ok: false, stdout: err.stdout ?? "", stderr: err.stderr ?? String(err) };
  }
}

async function put(work: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), content);
  }
}

/** A clone of `art` holding `files` on main, pushed past the hook. */
async function seed(files: Record<string, string>): Promise<string> {
  const bare = await createBareRepo("alice/art.git");
  const work = await mkdtemp(join(T.dir, "work-"));
  await git(["clone", "-q", bare, work]);
  await put(work, files);
  await git(["add", "-A"], { cwd: work });
  await git(["commit", "-qm", "seed"], { cwd: work });
  const pushed = await git(["push", "-q", "origin", "main"], { cwd: work, env: { FORGEHUB_INTERNAL_PUSH: "1" } });
  expect(pushed.ok, pushed.stderr).toBe(true);
  return work;
}

/** Commit what `change` does in `work` and push it as `pusher` (undefined: a deploy key). */
async function commitAndPush(work: string, pusher: string | undefined, change: () => Promise<unknown>, refspec = "HEAD") {
  await change();
  await git(["add", "-A"], { cwd: work });
  await git(["commit", "-qm", "change"], { cwd: work });
  await syncLfsLocksConfig(ids.art, "alice/art.git");
  return git(["push", "origin", refspec], { cwd: work, env: pusher ? { FORGEHUB_PUSHER_ID: pusher } : {} });
}

describe("web commits on a locked file", () => {
  const SEED = { "art/hero.psd": "v1", "art/notes.txt": "notes", "README.md": "# art" };

  async function webCommit(who: string, changes: unknown[]) {
    return call("POST", "/repos/alice/art/contents", web[who], { branch: "main", message: "web change", changes });
  }

  it("refuses someone else's change to it, a move of it, or deleting its folder", async () => {
    await seed(SEED);
    await lock("alice", "art/hero.psd");
    const edit = await webCommit("bob", [{ path: "art/hero.psd", content: "v2" }]);
    expect(edit.statusCode).toBe(423);
    expect(edit.json().error).toBe(
      '"art/hero.psd" is locked by @alice. Only the person holding a lock can change the file until it\'s unlocked.',
    );
    expect((await webCommit("bob", [{ path: "art/hero-v2.psd", from: "art/hero.psd" }])).statusCode).toBe(423);
    expect((await webCommit("bob", [{ path: "art", delete: true }])).statusCode).toBe(423);
    expect((await webCommit("bob", [{ path: "/art/hero.psd/", content: "v2" }])).statusCode).toBe(423);
  });

  it("lets the holder change it, and anyone change the files around it", async () => {
    await seed(SEED);
    await lock("alice", "art/hero.psd");
    expect((await webCommit("bob", [{ path: "art/notes.txt", content: "more notes" }])).statusCode).toBe(201);
    expect((await webCommit("alice", [{ path: "art/hero.psd", content: "v2" }])).statusCode).toBe(201);
  });

  it("names only locks that cover the paths, and never the person's own", async () => {
    await lock("alice", "art/hero.psd");
    await lock("bob", "art/b.psd");
    const paths = async (who: string, touched: string[]) =>
      (await locksHeldByOthers(ids.art, ids[who as "bob"], touched)).map((l) => l.path);
    expect(await paths("bob", ["art"])).toEqual(["art/hero.psd"]);
    expect(await paths("bob", ["ar", "art/hero.ps", "art/hero.psd.bak"])).toEqual([]);
    expect(await paths("alice", ["art"])).toEqual(["art/b.psd"]);
    expect(await paths("carol", ["art/hero.psd", "art/b.psd"])).toEqual(["art/b.psd", "art/hero.psd"]);
    process.env["FORGEHUB_LFS"] = "off";
    expect(await paths("carol", ["art"])).toEqual([]);
  });
});

describe("pushes past a lock (the pre-receive hook, real git)", () => {
  const SEED = { "art/hero.psd": "v1", "art/hero x.psd": "v1", "art/notes.txt": "notes" };
  const hookFile = () => join(bareRepoPathFromKey("alice/art.git"), LFS_LOCKS_CONFIG_BASENAME);

  it("refuses new commits that change someone else's locked file, naming the holder", async () => {
    const work = await seed(SEED);
    await lock("alice", "art/hero.psd");
    const res = await commitAndPush(work, ids.bob, () => put(work, { "art/hero.psd": "v2" }));
    expect(res.ok).toBe(false);
    expect(res.stderr).toContain('Git LFS lock: "art/hero.psd" is locked by @alice.');
    expect(res.stderr).toContain("pre-receive hook declined");
  });

  it("lets the holder push it, and anyone push other files", async () => {
    const work = await seed(SEED);
    await lock("alice", "art/hero.psd");
    const other = await commitAndPush(work, ids.bob, () => put(work, { "art/notes.txt": "more" }));
    expect(other.ok, other.stderr).toBe(true);
    const holder = await commitAndPush(work, ids.alice, () => put(work, { "art/hero.psd": "v2" }));
    expect(holder.ok, holder.stderr).toBe(true);
  });

  it("holds a push with no person behind it (a deploy key) to every lock", async () => {
    const work = await seed(SEED);
    await lock("bob", "art/hero.psd");
    const res = await commitAndPush(work, undefined, () => put(work, { "art/hero.psd": "v2" }));
    expect(res.ok).toBe(false);
    expect(res.stderr).toContain("locked by @bob");
  });

  it("covers deleting and renaming the file, and every branch", async () => {
    const work = await seed(SEED);
    await lock("alice", "art/hero.psd");
    const removed = await commitAndPush(work, ids.bob, () => rm(join(work, "art/hero.psd")));
    expect(removed.ok).toBe(false);
    await git(["reset", "-q", "--hard", "origin/main"], { cwd: work });

    const renamed = await commitAndPush(work, ids.bob, () => git(["mv", "art/hero.psd", "art/hero-old.psd"], { cwd: work }));
    expect(renamed.ok).toBe(false);
    await git(["reset", "-q", "--hard", "origin/main"], { cwd: work });

    await git(["checkout", "-qb", "feature"], { cwd: work });
    const branch = await commitAndPush(work, ids.bob, () => put(work, { "art/hero.psd": "v2" }), "feature");
    expect(branch.ok).toBe(false);
    expect(branch.stderr).toContain("locked by @alice");
  });

  it("matches the locked path exactly: spaces, and no wildcards", async () => {
    const work = await seed({ ...SEED, "art/*.psd": "a file named with a star" });
    await lock("alice", "art/*.psd");
    const lookalike = await commitAndPush(work, ids.bob, () => put(work, { "art/hero x.psd": "v2", "art/hero.psd": "v2" }));
    expect(lookalike.ok, lookalike.stderr).toBe(true);
    await lock("alice", "art/hero x.psd");
    const spaced = await commitAndPush(work, ids.bob, () => put(work, { "art/hero x.psd": "v3" }));
    expect(spaced.ok).toBe(false);
    expect(spaced.stderr).toContain('"art/hero x.psd" is locked by @alice');
  });

  it("doesn't check again commits the server already had, nor its own merges", async () => {
    const work = await seed(SEED);
    // bob changed the file on a branch before alice locked it.
    await git(["checkout", "-qb", "early"], { cwd: work });
    const early = await commitAndPush(work, ids.bob, () => put(work, { "art/hero.psd": "early" }), "early");
    expect(early.ok, early.stderr).toBe(true);
    await lock("alice", "art/hero.psd");
    await syncLfsLocksConfig(ids.art, "alice/art.git");
    const moved = await git(["push", "origin", "early:main"], { cwd: work, env: { FORGEHUB_PUSHER_ID: ids.bob } });
    expect(moved.ok, moved.stderr).toBe(true);

    await git(["checkout", "-q", "main"], { cwd: work });
    await git(["reset", "-q", "--hard", "origin/main"], { cwd: work });
    const fresh = await commitAndPush(work, ids.bob, () => put(work, { "art/hero.psd": "later" }));
    expect(fresh.ok).toBe(false);
    // A server-side merge pushes with FORGEHUB_INTERNAL_PUSH: the hook stands aside.
    const internal = await git(["push", "origin", "HEAD"], { cwd: work, env: { FORGEHUB_INTERNAL_PUSH: "1" } });
    expect(internal.ok, internal.stderr).toBe(true);
  });

  it("writes the hook's file from the database, and removes it when nothing is locked", async () => {
    await seed(SEED);
    await lock("alice", "art/hero.psd");
    await lock("bob", "art/hero x.psd");
    await syncLfsLocksConfig(ids.art, "alice/art.git");
    expect(await readFile(hookFile(), "utf8")).toBe(
      `${ids.bob}\tbob\tart/hero x.psd\n${ids.alice}\talice\tart/hero.psd\n`,
    );
    process.env["FORGEHUB_LFS"] = "off";
    await syncLfsLocksConfig(ids.art, "alice/art.git");
    expect(existsSync(hookFile())).toBe(false);
    delete process.env["FORGEHUB_LFS"];
    await prisma.lfsLock.deleteMany();
    await syncLfsLocksConfig(ids.art, "alice/art.git");
    expect(existsSync(hookFile())).toBe(false);
  });
});
