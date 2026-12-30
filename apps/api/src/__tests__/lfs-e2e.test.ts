import { execFile as execFileCb, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";

// A real `git lfs` client against a real server: push a repository whose model
// lives in LFS, then clone it back, byte for byte. The database is in memory;
// git, git-lfs, HTTP and the object store are all real.
//
// CI always runs this. A machine without git-lfs skips it.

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
  throw new Error("git-lfs isn't installed; CI needs it for the Git LFS end-to-end test");
}

const H = vi.hoisted(() => ({
  objects: new Map<string, { oid: string; size: bigint }>(),
  links: new Set<string>(),
}));

vi.mock("../prisma.js", () => ({
  prisma: {
    repo: {
      findFirst: vi.fn(async ({ where }: any) =>
        where.name === "art" || where.id === "r-art"
          ? {
              id: "r-art",
              name: "art",
              ownerId: "alice",
              visibility: "PRIVATE",
              storageKey: "alice/art.git",
              archivedAt: null,
              collaborators: [],
            }
          : null,
      ),
    },
    repoRedirect: { findUnique: vi.fn(async () => null) },
    lfsObject: {
      // An upload clears a cleanup mark first (lfs/sweep.ts); nothing here is ever marked.
      updateMany: vi.fn(async () => ({ count: 0 })),
      upsert: vi.fn(async ({ where, create }: any) => {
        if (!H.objects.has(where.oid)) H.objects.set(where.oid, create);
        return H.objects.get(where.oid);
      }),
      // What a repository stores, for its cap (#349): the objects it links.
      aggregate: vi.fn(async ({ where }: any) => {
        const repoId = where?.repos?.some?.repoId;
        let size = 0n;
        for (const key of H.links) {
          const [linkRepo, oid] = key.split(":");
          if (linkRepo === repoId) size += BigInt(H.objects.get(oid!)?.size ?? 0);
        }
        return { _sum: { size } };
      }),
    },
    repoLfsObject: {
      upsert: vi.fn(async ({ where }: any) => {
        H.links.add(`${where.repoId_oid.repoId}:${where.repoId_oid.oid}`);
        return where.repoId_oid;
      }),
      findUnique: vi.fn(async ({ where }: any) => {
        const { repoId, oid } = where.repoId_oid;
        return H.links.has(`${repoId}:${oid}`) ? { object: { size: H.objects.get(oid)!.size } } : null;
      }),
      findMany: vi.fn(async ({ where }: any) =>
        [...H.links]
          .map((key) => key.split(":"))
          .filter(([linkRepo, oid]) => linkRepo === where.repoId && where.oid.in.includes(oid))
          .map(([, oid]) => ({ oid })),
      ),
    },
  },
}));

// The push's own side effects aren't under test here.
vi.mock("../ingest.js", () => ({ ingestCommitRange: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../timeline-service.js", () => ({ emitHeadPushedForPush: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../push-events.js", () => ({ emitPushEvents: vi.fn(), ZERO_SHA: "0".repeat(40) }));
vi.mock("../ci/trigger.js", () => ({
  triggerWorkflowsForPrSync: vi.fn().mockResolvedValue(undefined),
  triggerWorkflowsForPush: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../branch-protection.js", () => ({ syncProtectionConfig: vi.fn().mockResolvedValue(undefined) }));

import type { FastifyInstance } from "fastify";
import { createTestServer } from "./helpers/server.js";
import { createBareRepo, lfsObjectPath } from "../git-storage.js";
import { formatBytes } from "../lfs/settings.js";

describe.skipIf(!HAVE_GIT_LFS)("Git LFS with the real git-lfs client", () => {
  let app: FastifyInstance;
  let storageRoot: string;
  let home: string;
  let remote: string;
  const dirs: string[] = [];

  /** git, configured only by the throwaway HOME: never the machine's own git-lfs filter. */
  async function git(args: string[], cwd?: string) {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"],
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    try {
      const { stdout, stderr } = await execFile("git", args, { cwd, env, timeout: 30000 });
      return { code: 0, stdout, stderr };
    } catch (err: any) {
      return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? String(err) };
    }
  }

  async function tempDir(prefix: string) {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    storageRoot = await tempDir("fh-lfs-e2e-");
    dirs.push(`${storageRoot}-lfs`);
    process.env["GIT_STORAGE_ROOT"] = storageRoot;
    await createBareRepo("alice/art.git");
    app = await createTestServer();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    remote = `http://127.0.0.1:${port}/git/alice/art.git`;

    home = await tempDir("fh-lfs-home-");
    // Signs in as alice the way a credential helper would: her session token as the password.
    const token = app.jwt.sign({ sub: "alice" });
    for (const [key, value] of [
      ["user.name", "LFS E2E"],
      ["user.email", "lfs-e2e@forgehub.io"],
      ["commit.gpgsign", "false"],
      ["init.defaultBranch", "main"],
      ["credential.helper", `!f() { test "$1" = get && echo username=alice && echo password=${token}; }; f`],
    ]) {
      await git(["config", "--global", key!, value!]);
    }
    const install = await git(["lfs", "install", "--skip-repo"]);
    expect(install.code, install.stderr).toBe(0);
  }, 60000);

  afterAll(async () => {
    await app?.close();
    delete process.env["GIT_STORAGE_ROOT"];
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  it("pushes a model into LFS and clones it back byte for byte", async () => {
    const model = randomBytes(300 * 1024);
    const oid = createHash("sha256").update(model).digest("hex");

    const work = await tempDir("fh-lfs-work-");
    expect((await git(["init", "-q", work])).code).toBe(0);
    expect((await git(["lfs", "track", "*.glb"], work)).code).toBe(0);
    await writeFile(join(work, "lantern.glb"), model);
    await writeFile(join(work, "README.md"), "# Lanternfall art\n");
    await git(["add", ".gitattributes", "lantern.glb", "README.md"], work);
    expect((await git(["commit", "-q", "-m", "Add the lantern"], work)).code).toBe(0);
    await git(["remote", "add", "origin", remote], work);

    const push = await git(["push", "origin", "main"], work);
    expect(push.code, `push:\n${push.stderr}`).toBe(0);

    // The server stored the model once, by content, and linked it to the repository.
    expect(await readFile(lfsObjectPath(oid))).toEqual(model);
    expect(H.links.has(`r-art:${oid}`)).toBe(true);
    // The repository itself holds the pointer, not the model.
    const pointer = await git(["--git-dir", join(storageRoot, "alice/art.git"), "cat-file", "-p", "main:lantern.glb"]);
    expect(pointer.stdout).toContain("version https://git-lfs.github.com/spec/v1");
    expect(pointer.stdout).toContain(`oid sha256:${oid}`);
    expect(pointer.stdout).toContain(`size ${model.length}`);

    const clone = await tempDir("fh-lfs-clone-");
    const cloned = await git(["clone", "-q", remote, clone]);
    expect(cloned.code, `clone:\n${cloned.stderr}`).toBe(0);
    expect(await readFile(join(clone, "lantern.glb"))).toEqual(model);
  }, 60000);

  it("pushes the next version, and a fresh clone gets every version's object", async () => {
    const clone = await tempDir("fh-lfs-next-");
    expect((await git(["clone", "-q", remote, clone])).code).toBe(0);
    const next = randomBytes(120 * 1024);
    await writeFile(join(clone, "lantern.glb"), next);
    await git(["commit", "-q", "-am", "Rework the lantern"], clone);
    const push = await git(["push", "origin", "main"], clone);
    expect(push.code, `push:\n${push.stderr}`).toBe(0);

    const again = await tempDir("fh-lfs-again-");
    expect((await git(["clone", "-q", remote, again])).code).toBe(0);
    expect(await readFile(join(again, "lantern.glb"))).toEqual(next);
    // The first version is still fetchable from history.
    const fetchAll = await git(["lfs", "fetch", "--all"], again);
    expect(fetchAll.code, `fetch --all:\n${fetchAll.stderr}`).toBe(0);
    const log = await git(["lfs", "ls-files", "--all", "--long"], again);
    expect(log.stdout.trim().split("\n")).toHaveLength(2);
  }, 60000);

  // #350, over HTTPS: the server hands the hook its limit for files outside
  // Git LFS. A file over it is refused with the fix; the same size in LFS is a
  // pointer and goes through.
  it("refuses a file over the limit outside Git LFS, and takes it in LFS", async () => {
    process.env["FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS"] = String(64 * 1024);
    try {
      const clone = await tempDir("fh-lfs-large-");
      expect((await git(["clone", "-q", remote, clone])).code).toBe(0);
      await writeFile(join(clone, "scan.ply"), randomBytes(100 * 1024));
      await git(["add", "scan.ply"], clone);
      await git(["commit", "-q", "-m", "Add the scan, outside LFS"], clone);
      const refused = await git(["push", "origin", "main"], clone);
      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toContain("scan.ply is 100 KiB, over this server's 64 KiB limit for files outside Git LFS.");
      expect(refused.stderr).toContain('git lfs migrate import --include="*.ply"');

      const migrated = await git(["lfs", "migrate", "import", "--include=*.ply"], clone);
      expect(migrated.code, migrated.stderr).toBe(0);
      const pushed = await git(["push", "origin", "main"], clone);
      expect(pushed.code, `push:\n${pushed.stderr}`).toBe(0);
    } finally {
      delete process.env["FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS"];
    }
  }, 60000);

  // #349: a push that would take the repository past its cap is refused, and
  // git-lfs shows the person why; with room, the same push goes through.
  it("refuses a push over the repository's cap with its usage and cap, and takes it once there's room", async () => {
    const clone = await tempDir("fh-lfs-cap-");
    expect((await git(["clone", "-q", remote, clone])).code).toBe(0);
    const scan = randomBytes(64 * 1024);
    await writeFile(join(clone, "scan.glb"), scan);
    await git(["add", "scan.glb"], clone);
    await git(["commit", "-q", "-m", "Add the scan"], clone);

    let used = 0;
    for (const key of H.links) used += Number(H.objects.get(key.split(":")[1]!)!.size);
    process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"] = String(used + 32 * 1024);
    try {
      const refused = await git(["push", "origin", "main"], clone);
      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toContain("This would take the repository's Git LFS storage over its limit of");
      expect(refused.stderr).toContain(`(${formatBytes(used)} used)`);
      const oid = createHash("sha256").update(scan).digest("hex");
      expect(H.links.has(`r-art:${oid}`)).toBe(false);

      process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"] = String(used + 64 * 1024);
      const pushed = await git(["push", "origin", "main"], clone);
      expect(pushed.code, `push:\n${pushed.stderr}`).toBe(0);
      expect(H.links.has(`r-art:${oid}`)).toBe(true);
    } finally {
      delete process.env["FORGEHUB_LFS_REPO_QUOTA_BYTES"];
    }
  }, 60000);
});
