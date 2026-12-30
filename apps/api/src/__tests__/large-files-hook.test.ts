import { execFile as execFileCb, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installPreReceiveHook } from "../git-hooks.js";

// The pre-receive hook's limit for files outside Git LFS (#350), with real git
// pushing to a bare repository the hook is installed in. The limit reaches the
// hook in FORGEHUB_HOOK_MAX_FILE_BYTES, as receive-pack's environment carries
// it on a real server (git-push-shared.ts pusherEnv; lfs-e2e covers that).

const execFile = promisify(execFileCb);

function haveGitLfs(): boolean {
  try {
    execFileSync("git", ["lfs", "version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

let dir: string;
let bare: string;
let work: string;

/** git with nobody's configuration but this test's. */
async function git(args: string[], opts: { cwd?: string; limit?: number } = {}) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@example.test",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@example.test",
  };
  if (opts.limit !== undefined) env["FORGEHUB_HOOK_MAX_FILE_BYTES"] = String(opts.limit);
  try {
    const { stdout, stderr } = await execFile("git", ["-c", "init.defaultBranch=main", ...args], { cwd: opts.cwd ?? work, env });
    return { ok: true, stdout, stderr };
  } catch (err: any) {
    return { ok: false, stdout: err.stdout ?? "", stderr: err.stderr ?? String(err) };
  }
}

/** Commit `files` (path to size in random bytes, or text) in the work clone. */
async function commit(files: Record<string, number | string>, message = "change") {
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), typeof body === "number" ? randomBytes(body) : body);
  }
  await git(["add", "-A"]);
  await git(["commit", "-qm", message]);
}

/** What the hook printed: its own lines, without git's "remote: " and padding. */
const said = (stderr: string) =>
  stderr
    .split("\n")
    .filter((l) => l.startsWith("remote: "))
    .map((l) => l.slice("remote: ".length).trimEnd());

const tip = async (ref = "main") => (await git(["--git-dir", bare, "rev-parse", "--verify", "-q", ref], { cwd: dir })).stdout.trim();

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fh-large-files-"));
  bare = join(dir, "bare.git");
  work = join(dir, "work");
  await git(["init", "-q", "--bare", bare], { cwd: dir });
  await installPreReceiveHook(bare);
  await git(["init", "-q", work], { cwd: dir });
  await git(["remote", "add", "origin", bare]);
  await commit({ "README.md": "# art\n" }, "first");
  expect((await git(["push", "-q", "origin", "main"])).ok).toBe(true);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("files outside Git LFS (the pre-receive hook, real git)", () => {
  it("refuses a push that adds a file over the limit, naming it, its size and the fix", async () => {
    const before = await tip();
    await commit({ "scans/site.ply": 3000, "notes.txt": "small\n" });
    const push = await git(["push", "origin", "main"], { limit: 2048 });
    expect(push.ok).toBe(false);
    expect(said(push.stderr)).toEqual([
      "scans/site.ply is 2.9 KiB, over this server's 2 KiB limit for files outside Git LFS.",
      "Move it into Git LFS in the commits you haven't pushed, then push again:",
      '  git lfs migrate import --include="*.ply"',
      "  git push",
      "git lfs migrate import adds the patterns to .gitattributes, so later files like these go to Git LFS too. It needs git-lfs: https://git-lfs.com",
    ]);
    expect(await tip()).toBe(before);
  });

  it("names every file once, with one pattern per kind, across every branch pushed", async () => {
    await commit({ "a/one.ply": 3000, "b/two.PLY": 2500, "raw": 5000 });
    await git(["branch", "copy"]);
    const push = await git(["push", "origin", "main", "copy"], { limit: 2048 });
    expect(push.ok).toBe(false);
    const lines = said(push.stderr);
    expect(lines.filter((l) => l.includes("limit for files outside Git LFS"))).toEqual([
      "a/one.ply is 2.9 KiB, over this server's 2 KiB limit for files outside Git LFS.",
      "b/two.PLY is 2.4 KiB, over this server's 2 KiB limit for files outside Git LFS.",
      "raw is 4.9 KiB, over this server's 2 KiB limit for files outside Git LFS.",
    ]);
    expect(lines).toContain("Move them into Git LFS in the commits you haven't pushed, then push again:");
    expect(lines).toContain('  git lfs migrate import --include="*.PLY,*.ply,raw"');
  });

  it("lets through files at or under the limit, and a push with no limit set", async () => {
    await commit({ "exact.bin": 2048, "under.bin": 100 });
    expect((await git(["push", "origin", "main"], { limit: 2048 })).ok).toBe(true);
    await commit({ "big.bin": 5000 });
    expect((await git(["push", "origin", "main"])).ok).toBe(true);
  });

  it("doesn't check again what the server already has: a new branch at a pushed commit", async () => {
    await commit({ "old.bin": 5000 });
    expect((await git(["push", "-q", "origin", "main"])).ok).toBe(true); // before the limit
    await git(["branch", "later"]);
    expect((await git(["push", "origin", "later"], { limit: 2048 })).ok).toBe(true);
  });

  it("still applies the branch rules beside it", async () => {
    await writeFile(join(bare, "forgehub-protection"), "main pr\n");
    await commit({ "big.bin": 5000 });
    const push = await git(["push", "origin", "main"], { limit: 2048 });
    const lines = said(push.stderr);
    expect(lines).toContain('Branch protection: "main" is protected — direct pushes are blocked. Open a pull request to merge your changes.');
    expect(lines.some((l) => l.startsWith("big.bin is 4.9 KiB"))).toBe(true);
  });

  it.skipIf(!haveGitLfs())("takes the push once the fix it gives is followed, with the files as Git LFS pointers", async () => {
    await git(["lfs", "install", "--skip-repo"]);
    await commit({ "scans/site 1/site.ply": 3000, "raw": 5000 });
    const refused = await git(["push", "origin", "main"], { limit: 2048 });
    expect(refused.ok).toBe(false);
    const fix = said(refused.stderr).find((l) => l.includes("git lfs migrate import"))!.trim();
    const include = /--include="([^"]+)"/.exec(fix)![1]!;
    const migrated = await git(["lfs", "migrate", "import", `--include=${include}`]);
    expect(migrated.ok, migrated.stderr).toBe(true);
    const pushed = await git(["push", "origin", "main"], { limit: 2048 });
    expect(pushed.ok, pushed.stderr).toBe(true);
    const stored = await git(["--git-dir", bare, "show", "main:raw"], { cwd: dir });
    expect(stored.stdout).toMatch(/^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/);
    expect((await git(["--git-dir", bare, "show", "main:.gitattributes"], { cwd: dir })).stdout).toContain("*.ply filter=lfs");
  });
});
