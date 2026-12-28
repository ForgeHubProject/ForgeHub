/**
 * Web commits (#254) against real bare repos: what the tree holds after each
 * kind of change, and the refusals that keep a concurrent push safe.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { createTestRepo, makeCommit, type TestRepo } from "./helpers/git.js";
import { cleanPath, commitChanges } from "../web-commit.js";

const execFile = promisify(execFileCb);
const AUTHOR = { name: "Web Editor", email: "web@forgehub.io" };

let repo: TestRepo;
let tip: string;

async function bare(args: string[]): Promise<string> {
  const { stdout } = await execFile("git", ["--git-dir", repo.bareRepoPath, ...args], { cwd: repo.bareRepoPath, maxBuffer: 1 << 24, encoding: "buffer" });
  return stdout.toString("utf8").trim();
}
const files = (ref: string) => bare(["ls-tree", "-r", "--name-only", ref]).then((s) => s.split("\n").filter(Boolean));
const show = (ref: string, p: string) => bare(["show", `${ref}:${p}`]);

beforeEach(async () => {
  repo = await createTestRepo("web/commit.git");
  tip = await makeCommit(repo.workDir, { "README.md": "# Hello\n", "docs/a.md": "a\n", "docs/b.md": "b\n" }, "init");
}, 30_000);

afterEach(async () => {
  await repo.cleanup();
});

describe("commitChanges", () => {
  it("edits a file on the branch, authored as the editor, on top of the tip", async () => {
    const r = await commitChanges(repo.storageKey, {
      base: "main", target: "main", expectedSha: tip, message: "Update README.md",
      changes: [{ path: "README.md", content: Buffer.from("# Hello, world\n") }], author: AUTHOR,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.parent).toBe(tip);
    expect(await bare(["rev-parse", "main"])).toBe(r.sha);
    expect(await show("main", "README.md")).toBe("# Hello, world");
    expect(await bare(["log", "-1", "--format=%an <%ae>|%s", "main"])).toBe("Web Editor <web@forgehub.io>|Update README.md");
  });

  it("accepts the tip abbreviated, as the branch list gives it", async () => {
    const r = await commitChanges(repo.storageKey, {
      base: "main", target: "main", expectedSha: tip.slice(0, 7), message: "short",
      changes: [{ path: "short.txt", content: Buffer.from("x\n") }], author: AUTHOR,
    });
    expect(r.ok).toBe(true);
  });

  it("creates files in new folders and keeps bytes exact", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const r = await commitChanges(repo.storageKey, {
      base: "main", target: "main", message: "Add assets",
      changes: [{ path: "assets/img/logo.png", content: png }], author: AUTHOR,
    });
    expect(r.ok).toBe(true);
    const { stdout } = await execFile("git", ["--git-dir", repo.bareRepoPath, "show", "main:assets/img/logo.png"], { cwd: repo.bareRepoPath, encoding: "buffer" });
    expect(Buffer.compare(stdout, png)).toBe(0);
  });

  it("deletes a folder with everything in it", async () => {
    const r = await commitChanges(repo.storageKey, {
      base: "main", target: "main", message: "Remove docs", changes: [{ path: "docs", delete: true }], author: AUTHOR,
    });
    expect(r.ok).toBe(true);
    expect(await files("main")).toEqual(["README.md"]);
  });

  it("moves a file, keeping its content unless new content is given", async () => {
    const r = await commitChanges(repo.storageKey, {
      base: "main", target: "main", message: "Move a",
      changes: [{ path: "guide/a.md", from: "docs/a.md" }], author: AUTHOR,
    });
    expect(r.ok).toBe(true);
    expect(await files("main")).toEqual(["README.md", "docs/b.md", "guide/a.md"]);
    expect(await show("main", "guide/a.md")).toBe("a");
  });

  it("commits to a new branch, leaving the base where it was", async () => {
    const r = await commitChanges(repo.storageKey, {
      base: "main", target: "web-patch-1", expectedSha: tip, message: "Propose",
      changes: [{ path: "README.md", content: Buffer.from("proposal\n") }], author: AUTHOR,
    });
    expect(r.ok).toBe(true);
    expect(await bare(["rev-parse", "main"])).toBe(tip);
    expect(await show("web-patch-1", "README.md")).toBe("proposal");
  });

  it("refuses when the branch moved since the editor read it", async () => {
    const newer = await makeCommit(repo.workDir, { "README.md": "# Newer\n" }, "someone else");
    const r = await commitChanges(repo.storageKey, {
      base: "main", target: "main", expectedSha: tip, message: "stale",
      changes: [{ path: "README.md", content: Buffer.from("mine\n") }], author: AUTHOR,
    });
    expect(r).toEqual({ ok: false, reason: "moved" });
    expect(await bare(["rev-parse", "main"])).toBe(newer);
  });

  it("refuses an existing branch name, a missing file, and a change that changes nothing", async () => {
    await execFile("git", ["--git-dir", repo.bareRepoPath, "branch", "taken", "main"], { cwd: repo.bareRepoPath });
    const taken = await commitChanges(repo.storageKey, {
      base: "main", target: "taken", message: "x", changes: [{ path: "x", content: Buffer.from("x") }], author: AUTHOR,
    });
    expect(taken).toMatchObject({ ok: false, reason: "exists" });

    const missing = await commitChanges(repo.storageKey, {
      base: "main", target: "main", message: "x", changes: [{ path: "nope.md", delete: true }], author: AUTHOR,
    });
    expect(missing).toMatchObject({ ok: false, reason: "missing" });

    const same = await commitChanges(repo.storageKey, {
      base: "main", target: "main", message: "x", changes: [{ path: "README.md", content: Buffer.from("# Hello\n") }], author: AUTHOR,
    });
    expect(same).toEqual({ ok: false, reason: "unchanged" });
  });

  it("refuses paths that leave the repo or touch .git", async () => {
    for (const p of ["../escape", ".git/config", "a//b", "/", "a/./b"]) {
      const r = await commitChanges(repo.storageKey, {
        base: "main", target: "main", message: "x", changes: [{ path: p, content: Buffer.from("x") }], author: AUTHOR,
      });
      expect(r).toMatchObject({ ok: false, reason: "invalid" });
    }
  });
});

describe("cleanPath", () => {
  it("trims slashes and normalizes backslashes", () => {
    expect(cleanPath("/docs/a.md/")).toBe("docs/a.md");
    expect(cleanPath("docs\\a.md")).toBe("docs/a.md");
    expect(cleanPath("  x.txt ")).toBe("x.txt");
  });
});

describe("commitChanges with Git LFS (#344)", () => {
  type Stored = { path: string; oid: string; content: Buffer };
  const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const pointer = (b: Buffer) => `version https://git-lfs.github.com/spec/v1\noid sha256:${sha256(b)}\nsize ${b.length}`;
  const PSD = Buffer.concat([Buffer.from("8BPS"), Buffer.alloc(5000, 3)]);
  let stored: Stored[];
  const storeLfs = async (f: Stored[]) => {
    stored.push(...f);
    return null;
  };
  /** Whether git's object store holds a blob of these bytes. */
  const inGit = async (b: Buffer) => {
    const id = createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
    return bare(["cat-file", "-e", id]).then(() => true, () => false);
  };

  beforeEach(async () => {
    stored = [];
    tip = await makeCommit(repo.workDir, { ".gitattributes": "*.psd filter=lfs diff=lfs merge=lfs -text\n" }, "track psd");
  });

  it("stores a file .gitattributes sends to LFS and commits its pointer; other files stay in git", async () => {
    const r = await commitChanges(repo.storageKey, {
      base: "main", target: "main", message: "Add the poster", author: AUTHOR, storeLfs,
      changes: [{ path: "art/poster.psd", content: PSD }, { path: "art/notes.txt", content: Buffer.from("v1\n") }],
    });
    expect(r).toMatchObject({ ok: true, lfs: ["art/poster.psd"] });
    expect(stored).toEqual([{ path: "art/poster.psd", oid: sha256(PSD), content: PSD }]);
    expect(await show("main", "art/poster.psd")).toBe(pointer(PSD));
    expect(await show("main", "art/notes.txt")).toBe("v1");
    // The file's bytes never entered git's object store.
    expect(await inGit(PSD)).toBe(false);
  });

  it("follows the .gitattributes the same commit adds or edits, in any folder", async () => {
    const BIN = Buffer.from("model bytes\n".repeat(100));
    const r = await commitChanges(repo.storageKey, {
      base: "main", target: "main", message: "Track bins under models", author: AUTHOR, storeLfs,
      changes: [
        { path: "models/a.bin", content: BIN },
        { path: "models/.gitattributes", content: Buffer.from("*.bin filter=lfs diff=lfs merge=lfs -text\n") },
        { path: "other/b.bin", content: BIN },
      ],
    });
    expect(r).toMatchObject({ ok: true, lfs: ["models/a.bin"] });
    expect(await show("main", "models/a.bin")).toBe(pointer(BIN));
    // Same bytes, outside the folder the rule covers: in git, as they are.
    expect(await show("main", "other/b.bin")).toBe(BIN.toString().trim());
  });

  it("puts a moved file's new content in LFS, and moves a stored pointer as it is", async () => {
    const first = await commitChanges(repo.storageKey, {
      base: "main", target: "main", message: "v1", author: AUTHOR, storeLfs,
      changes: [{ path: "draft.txt", content: Buffer.from("draft\n") }, { path: "a.psd", content: PSD }],
    });
    expect(first.ok).toBe(true);
    const PSD2 = Buffer.concat([PSD, Buffer.from("v2")]);
    const r = await commitChanges(repo.storageKey, {
      base: "main", target: "main", message: "rename", author: AUTHOR, storeLfs,
      changes: [{ path: "final.psd", from: "draft.txt", content: PSD2 }, { path: "b.psd", from: "a.psd" }],
    });
    expect(r).toMatchObject({ ok: true, lfs: ["final.psd"] });
    expect(await show("main", "final.psd")).toBe(pointer(PSD2));
    expect(await show("main", "b.psd")).toBe(pointer(PSD));
  });

  it("leaves out what git lfs leaves out: empty files, pointers, .gitattributes itself", async () => {
    const already = Buffer.from(`${pointer(Buffer.from("elsewhere"))}\n`);
    const r = await commitChanges(repo.storageKey, {
      base: "main", target: "main", message: "edge cases", author: AUTHOR, storeLfs,
      changes: [
        { path: ".gitattributes", content: Buffer.from("* filter=lfs diff=lfs merge=lfs -text\n") },
        { path: ".lfsconfig", content: Buffer.from("[lfs]\n") },
        { path: "empty.psd", content: Buffer.alloc(0) },
        { path: "pointer.psd", content: already },
      ],
    });
    expect(r).toMatchObject({ ok: true, lfs: [] });
    expect(stored).toEqual([]);
    expect(await show("main", ".gitattributes")).toBe("* filter=lfs diff=lfs merge=lfs -text");
    expect(await show("main", "pointer.psd")).toBe(already.toString().trim());
    expect(await show("main", "empty.psd")).toBe("");
  });

  it("commits nothing when the store refuses a file", async () => {
    const r = await commitChanges(repo.storageKey, {
      base: "main", target: "main", message: "too big", author: AUTHOR,
      storeLfs: async () => ({ status: 507, detail: "over the cap" }),
      changes: [{ path: "big.psd", content: PSD }, { path: "readme.txt", content: Buffer.from("x\n") }],
    });
    expect(r).toEqual({ ok: false, reason: "lfs", status: 507, detail: "over the cap" });
    expect(await bare(["rev-parse", "main"])).toBe(tip);
    expect(await inGit(PSD)).toBe(false);
  });

  it("puts everything in git as it is without a store (LFS turned off)", async () => {
    const r = await commitChanges(repo.storageKey, {
      base: "main", target: "main", message: "no lfs", author: AUTHOR,
      changes: [{ path: "poster.psd", content: PSD }],
    });
    expect(r).toMatchObject({ ok: true, lfs: [] });
    expect(await inGit(PSD)).toBe(true);
  });
});
