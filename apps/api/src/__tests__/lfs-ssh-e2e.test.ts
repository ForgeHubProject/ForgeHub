import { execFile as execFileCb, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ssh2 from "ssh2";
import { vi, describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { fingerprintFromRaw, parsePublicKey } from "../ssh/keys.js";

// Git LFS over an SSH remote (#305): git-lfs asks the SSH server for
// git-lfs-authenticate, then moves objects over HTTP with what it was handed.
// git, git-lfs, SSH (through the ssh2 client shim git and git-lfs both drive),
// HTTP and the object store are real; the database is in memory.
//
// CI always runs the git-lfs half. A machine without git-lfs skips it.

const execFile = promisify(execFileCb);
const SSH_PORT = 2254;
const SHIM = fileURLToPath(new URL("./helpers/ssh-shim.mjs", import.meta.url));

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
  throw new Error("git-lfs isn't installed; CI needs it for the Git LFS over SSH end-to-end test");
}

const H = vi.hoisted(() => ({
  userFp: "",
  deployFp: "",
  userPub: "",
  deployPub: "",
  objects: new Map<string, { oid: string; size: bigint }>(),
  links: new Set<string>(),
}));

const REPO = {
  id: "r-art",
  name: "art",
  ownerId: "alice",
  visibility: "PRIVATE",
  storageKey: "alice/art.git",
  archivedAt: null,
  collaborators: [],
};

vi.mock("../prisma.js", () => ({
  prisma: {
    sSHKey: {
      findUnique: vi.fn(async ({ where }: any) =>
        where.fingerprint === H.userFp || where.id === "key-alice"
          ? { id: "key-alice", userId: "alice", publicKey: H.userPub }
          : null,
      ),
      update: vi.fn().mockResolvedValue(undefined),
    },
    deployKey: {
      findUnique: vi.fn(async ({ where }: any) =>
        where.fingerprint === H.deployFp || where.id === "dk-ro"
          ? { id: "dk-ro", repoId: "r-art", readOnly: true, publicKey: H.deployPub }
          : null,
      ),
      update: vi.fn().mockResolvedValue(undefined),
    },
    repo: {
      findFirst: vi.fn(async ({ where }: any) => (where.name === "art" || where.id === "r-art" ? REPO : null)),
    },
    repoRedirect: { findUnique: vi.fn(async () => null) },
    lfsObject: {
      upsert: vi.fn(async ({ where, create }: any) => {
        if (!H.objects.has(where.oid)) H.objects.set(where.oid, create);
        return H.objects.get(where.oid);
      }),
      // The upload claims the object before writing (#337): clears any orphan mark.
      updateMany: vi.fn(async () => ({ count: 0 })),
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
import { generateEd25519KeyPair } from "../ssh/keygen.js";

const remote = `ssh://git@127.0.0.1:${SSH_PORT}/alice/art.git`;

let app: FastifyInstance;
let origin: string;
let storageRoot: string;
let home: string;
const dirs: string[] = [];
const keys: Record<"user" | "deploy" | "stranger", { path: string; private: string }> = {} as never;

async function tempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

beforeAll(async () => {
  const pairs = { user: generateEd25519KeyPair(), deploy: generateEd25519KeyPair(), stranger: generateEd25519KeyPair() };
  H.userPub = pairs.user.public.trim();
  H.deployPub = pairs.deploy.public.trim();
  H.userFp = fingerprintFromRaw(parsePublicKey(pairs.user.public)!.raw);
  H.deployFp = fingerprintFromRaw(parsePublicKey(pairs.deploy.public)!.raw);

  storageRoot = await tempDir("fh-lfs-ssh-");
  dirs.push(`${storageRoot}-lfs`);
  process.env["GIT_STORAGE_ROOT"] = storageRoot;
  await createBareRepo("alice/art.git");
  process.env["FORGEHUB_SSH_PORT"] = String(SSH_PORT);
  app = await createTestServer();
  await app.listen({ port: 0, host: "127.0.0.1" });
  origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  process.env["PUBLIC_URL"] = origin;

  const keyDir = await tempDir("fh-lfs-ssh-keys-");
  for (const [name, pair] of Object.entries(pairs)) {
    const path = join(keyDir, name);
    await writeFile(path, pair.private, { mode: 0o600 });
    keys[name as keyof typeof keys] = { path, private: pair.private };
  }
}, 60000);

afterAll(async () => {
  await app?.close();
  delete process.env["GIT_STORAGE_ROOT"];
  delete process.env["FORGEHUB_SSH_PORT"];
  delete process.env["PUBLIC_URL"];
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

afterEach(() => {
  process.env["PUBLIC_URL"] = origin;
  delete process.env["FORGEHUB_LFS"];
});

/** One SSH command, as `ssh -i <key> git@host <command>` would run it. */
function sshExec(key: string, command: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const conn = new ssh2.Client();
    conn
      .on("ready", () => {
        conn.exec(command, (err, stream) => {
          if (err) return reject(err);
          let stdout = "";
          let stderr = "";
          let code: number | null = null;
          stream.on("data", (d: Buffer) => (stdout += d));
          stream.stderr.on("data", (d: Buffer) => (stderr += d));
          stream.on("exit", (c: number) => (code = c));
          stream.on("close", () => {
            conn.end();
            resolve({ code, stdout, stderr });
          });
        });
      })
      .on("error", reject)
      .connect({ host: "127.0.0.1", port: SSH_PORT, username: "git", privateKey: key });
  });
}

describe("git-lfs-authenticate", () => {
  it("answers with the repository's LFS endpoint and a sign-in for it", async () => {
    const res = await sshExec(keys.user.private, "git-lfs-authenticate alice/art.git upload");
    expect(res.code, res.stderr).toBe(0);
    const answer = JSON.parse(res.stdout);
    expect(answer.href).toBe(`${origin}/git/alice/art.git/info/lfs`);
    expect(answer.header.Authorization).toMatch(/^RemoteAuth \S+$/);
    expect(answer.expires_in).toBe(3600);

    // The sign-in works at the endpoint it names.
    const batch = await fetch(`${answer.href}/objects/batch`, {
      method: "POST",
      headers: { ...answer.header, "content-type": "application/vnd.git-lfs+json" },
      body: JSON.stringify({ operation: "upload", objects: [{ oid: "a".repeat(64), size: 3 }] }),
    });
    expect(batch.status).toBe(200);
    expect(((await batch.json()) as any).objects[0].actions.upload).toBeDefined();
  });

  it("decides access as git does: a stranger's key can't find a private repository", async () => {
    const res = await sshExec(keys.stranger.private, "git-lfs-authenticate alice/art.git download");
    expect(res.code).toBe(1);
    expect(res.stderr).toBe("ForgeHub: Repository not found\n");
    expect(res.stdout).toBe("");
  });

  it("gives a read-only deploy key downloads, never uploads", async () => {
    expect((await sshExec(keys.deploy.private, "git-lfs-authenticate alice/art.git download")).code).toBe(0);
    const up = await sshExec(keys.deploy.private, "git-lfs-authenticate alice/art.git upload");
    expect(up.code).toBe(1);
    expect(up.stderr).toBe("ForgeHub: This deploy key is read-only\n");
  });

  it("says what's missing when the server can't name its own address, or has LFS off", async () => {
    delete process.env["PUBLIC_URL"];
    const noOrigin = await sshExec(keys.user.private, "git-lfs-authenticate alice/art.git download");
    expect(noOrigin.code).toBe(1);
    expect(noOrigin.stderr).toMatch(/needs this server's PUBLIC_URL set/);
    process.env["FORGEHUB_LFS"] = "off";
    const off = await sshExec(keys.user.private, "git-lfs-authenticate alice/art.git download");
    expect(off.stderr).toBe("ForgeHub: Git LFS is turned off on this server.\n");
  });
});

describe.skipIf(!HAVE_GIT_LFS)("Git LFS over SSH with the real git-lfs client", () => {
  /** git and git-lfs over SSH as `key`, configured only by a throwaway HOME. */
  async function git(args: string[], key: string, cwd?: string) {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"],
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_SSH_COMMAND: `node ${SHIM}`,
      GIT_SSH_VARIANT: "ssh",
      FH_SSH_PORT: String(SSH_PORT),
      FH_SSH_KEY: key,
    };
    try {
      const { stdout, stderr } = await execFile("git", args, { cwd, env, timeout: 30000 });
      return { code: 0, stdout, stderr };
    } catch (err: any) {
      return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? String(err) };
    }
  }

  beforeAll(async () => {
    home = await tempDir("fh-lfs-ssh-home-");
    for (const [key, value] of [
      ["user.name", "LFS SSH E2E"],
      ["user.email", "lfs-ssh-e2e@forgehub.io"],
      ["commit.gpgsign", "false"],
      ["init.defaultBranch", "main"],
    ]) {
      await git(["config", "--global", key!, value!], keys.user.path);
    }
    const install = await git(["lfs", "install", "--skip-repo"], keys.user.path);
    expect(install.code, install.stderr).toBe(0);
  });

  it("pushes a model into LFS over SSH and clones it back byte for byte", async () => {
    const model = randomBytes(200 * 1024);
    const oid = createHash("sha256").update(model).digest("hex");

    const work = await tempDir("fh-lfs-ssh-work-");
    expect((await git(["init", "-q", work], keys.user.path)).code).toBe(0);
    expect((await git(["lfs", "track", "*.glb"], keys.user.path, work)).code).toBe(0);
    await writeFile(join(work, "lantern.glb"), model);
    await git(["add", ".gitattributes", "lantern.glb"], keys.user.path, work);
    expect((await git(["commit", "-q", "-m", "Add the lantern"], keys.user.path, work)).code).toBe(0);
    await git(["remote", "add", "origin", remote], keys.user.path, work);

    const push = await git(["push", "origin", "main"], keys.user.path, work);
    expect(push.code, `push:\n${push.stderr}`).toBe(0);
    expect(await readFile(lfsObjectPath(oid))).toEqual(model);
    expect(H.links.has(`r-art:${oid}`)).toBe(true);

    const clone = await tempDir("fh-lfs-ssh-clone-");
    const cloned = await git(["clone", "-q", remote, clone], keys.user.path);
    expect(cloned.code, `clone:\n${cloned.stderr}`).toBe(0);
    expect(await readFile(join(clone, "lantern.glb"))).toEqual(model);
  }, 60000);

  it("lets a read-only deploy key clone the model, and refuses its LFS upload", async () => {
    const clone = await tempDir("fh-lfs-ssh-deploy-");
    const cloned = await git(["clone", "-q", remote, clone], keys.deploy.path);
    expect(cloned.code, `clone:\n${cloned.stderr}`).toBe(0);
    expect((await readFile(join(clone, "lantern.glb"))).length).toBe(200 * 1024);

    await writeFile(join(clone, "lantern.glb"), randomBytes(1024));
    await git(["commit", "-q", "-am", "Should not land"], keys.deploy.path, clone);
    const upload = await git(["lfs", "push", "origin", "main"], keys.deploy.path, clone);
    expect(upload.code).not.toBe(0);
    expect(upload.stderr).toMatch(/This deploy key is read-only/);
  }, 60000);
});
