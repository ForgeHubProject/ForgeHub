import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

// Git LFS locks (#305) with the real git-lfs client against a real server and a
// real SQLite database: `git lfs lock`, `locks` and `unlock`, the client's own
// check before a push, and the server's check when the client skips it.
//
// CI always runs this. A machine without git-lfs skips it.

const T = await vi.hoisted(async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const dir = mkdtempSync(join(tmpdir(), "fh-lfs-locks-e2e-"));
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

// The push's own follow-ups (ingestion, events, CI) aren't under test here.
vi.mock("../git-push-shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../git-push-shared.js")>()),
  runPostReceiveEffects: vi.fn().mockResolvedValue(undefined),
}));

import { execFile as execFileCb, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { prisma } from "../prisma.js";
import { createTestServer } from "./helpers/server.js";
import { createBareRepo } from "../git-storage.js";

const execFile = promisify(execFileCb);

function haveGitLfs(): boolean {
  try {
    execFileSync("git", ["lfs", "version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const HAVE_GIT_LFS = haveGitLfs();
if (!HAVE_GIT_LFS && process.env["CI"]) {
  throw new Error("git-lfs isn't installed; CI needs it for the Git LFS locks end-to-end test");
}

describe.skipIf(!HAVE_GIT_LFS)("Git LFS locks with the real git-lfs client", () => {
  let app: FastifyInstance;
  let remote: string;
  const homes: Record<string, string> = {};

  /** git as `who`: their own HOME, signed in by a credential helper with their session token. */
  async function git(who: string, args: string[], cwd?: string) {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"],
      HOME: homes[who],
      XDG_CONFIG_HOME: join(homes[who], ".config"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    try {
      const { stdout, stderr } = await execFile("git", args, { cwd, env, timeout: 60000 });
      return { code: 0, stdout, stderr };
    } catch (err: any) {
      return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? String(err) };
    }
  }

  beforeAll(async () => {
    app = await createTestServer();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    remote = `http://127.0.0.1:${port}/git/alice/art.git`;

    const users: Record<string, string> = {};
    for (const handle of ["alice", "bob"]) {
      users[handle] = (await prisma.user.create({ data: { handle, email: `${handle}@example.test`, passwordHash: "x" } })).id;
    }
    const art = await prisma.repo.create({
      data: { name: "art", ownerId: users.alice, visibility: "PRIVATE", storageKey: "alice/art.git" },
    });
    await prisma.repoCollaborator.create({ data: { repoId: art.id, userId: users.bob, role: "WRITER" } });
    await createBareRepo("alice/art.git");

    for (const handle of ["alice", "bob"]) {
      homes[handle] = join(T.dir, `home-${handle}`);
      await mkdir(homes[handle], { recursive: true });
      const token = app.jwt.sign({ sub: users[handle] });
      for (const [key, value] of [
        ["user.name", handle],
        ["user.email", `${handle}@example.test`],
        ["commit.gpgsign", "false"],
        ["init.defaultBranch", "main"],
        ["credential.helper", `!f() { test "$1" = get && echo username=${handle} && echo password=${token}; }; f`],
      ]) {
        await git(handle, ["config", "--global", key!, value!]);
      }
      const install = await git(handle, ["lfs", "install", "--skip-repo"]);
      expect(install.code, install.stderr).toBe(0);
    }
  });

  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
    await rm(T.dir, { recursive: true, force: true });
  });

  it("locks a file, holds everyone else's pushes to it, and lets go", async () => {
    // alice puts the concept art in LFS.
    const a = join(T.dir, "alice-art");
    expect((await git("alice", ["init", "-q", a])).code).toBe(0);
    await git("alice", ["lfs", "track", "*.psd"], a);
    await mkdir(join(a, "art"));
    await writeFile(join(a, "art/hero.psd"), randomBytes(64 * 1024));
    await writeFile(join(a, "README.md"), "# art\n");
    await git("alice", ["add", "."], a);
    await git("alice", ["commit", "-qm", "hero concept"], a);
    await git("alice", ["remote", "add", "origin", remote], a);
    const first = await git("alice", ["push", "-q", "origin", "main"], a);
    expect(first.code, first.stderr).toBe(0);

    const locked = await git("alice", ["lfs", "lock", "art/hero.psd"], a);
    expect(locked.code, locked.stderr).toBe(0);
    expect(locked.stdout).toContain("Locked art/hero.psd");

    // bob sees it.
    const b = join(T.dir, "bob-art");
    const clone = await git("bob", ["clone", "-q", remote, b]);
    expect(clone.code, clone.stderr).toBe(0);
    const list = await git("bob", ["lfs", "locks"], b);
    expect(list.code, list.stderr).toBe(0);
    expect(list.stdout).toMatch(/art\/hero\.psd\s+alice\s+ID:/);

    // bob's change to it. Out of the box his client only warns, and the server
    // refuses the push…
    await writeFile(join(b, "art/hero.psd"), randomBytes(64 * 1024));
    await git("bob", ["commit", "-qam", "bob's hero"], b);
    const byServer = await git("bob", ["push", "origin", "main"], b);
    expect(byServer.code).not.toBe(0);
    expect(byServer.stderr).toContain("would have halted this push");
    expect(byServer.stderr).toContain('Git LFS lock: "art/hero.psd" is locked by @alice.');
    expect(byServer.stderr).toContain("pre-receive hook declined");

    // …and with lock checking on, the client stops it first, from the verify answer.
    const byClient = await git("bob", ["-c", "lfs.locksverify=true", "push", "origin", "main"], b);
    expect(byClient.code).not.toBe(0);
    expect(`${byClient.stdout}${byClient.stderr}`).toMatch(/art\/hero\.psd - alice/);
    expect(byClient.stderr).not.toContain("pre-receive hook");

    // Only alice lets go of it: bob can't, even with --force, as he isn't an admin.
    const plain = await git("bob", ["lfs", "unlock", "art/hero.psd"], b);
    expect(plain.code).not.toBe(0);
    expect(plain.stderr).toContain("@alice");
    const forced = await git("bob", ["lfs", "unlock", "--force", "art/hero.psd"], b);
    expect(forced.code).not.toBe(0);
    expect(forced.stderr).toContain("admin");

    const unlocked = await git("alice", ["lfs", "unlock", "art/hero.psd"], a);
    expect(unlocked.code, unlocked.stderr).toBe(0);
    const now = await git("bob", ["push", "origin", "main"], b);
    expect(now.code, now.stderr).toBe(0);

    // alice runs the repository: she can take back a lock bob left behind.
    expect((await git("bob", ["lfs", "lock", "art/hero.psd"], b)).code).toBe(0);
    await git("alice", ["pull", "-q", "origin", "main"], a);
    const taken = await git("alice", ["lfs", "unlock", "--force", "art/hero.psd"], a);
    expect(taken.code, taken.stderr).toBe(0);
    expect((await git("bob", ["lfs", "locks"], b)).stdout.trim()).toBe("");
  });
});
