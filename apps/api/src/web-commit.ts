import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { bareRepoPathFromKey } from "./git-storage.js";
import type { CommitAuthor } from "./git-utils.js";
import { lfsPointerText, parseLfsPointer } from "./lfs/pointers.js";
import { formatBytes } from "./lfs/settings.js";
import type { LfsFile, LfsStoreRefusal } from "./lfs/store.js";

const execFile = promisify(execFileCb);
const MAX = 64 * 1024 * 1024;
const ZERO = "0".repeat(40);

/**
 * One change a web commit makes (#254): write a file (create or replace),
 * delete a file or folder, or move one (`from` → `path`, optionally with new
 * content).
 */
export type FileChange =
  | { path: string; content: Buffer }
  | { path: string; delete: true }
  | { path: string; from: string; content?: Buffer };

export type WebCommitInput = {
  /** The branch the change starts from. */
  base: string;
  /** The branch it's committed to: `base`, or a new branch made from it. */
  target: string;
  /** `base`'s tip as the editor saw it (full or abbreviated); the commit is refused if it moved. */
  expectedSha?: string | null;
  changes: FileChange[];
  message: string;
  author: CommitAuthor;
  /**
   * Stores the files `.gitattributes` sends to Git LFS (#344); the commit then
   * holds their pointers. Without it, every file goes into git as it is.
   */
  storeLfs?: (files: LfsFile[]) => Promise<LfsStoreRefusal | null>;
  /**
   * The largest file the commit may put in git itself rather than Git LFS
   * (#350); a larger one it would commit as it is refuses the commit. Unset or
   * null: no limit. The pre-receive hook holds pushes to the same number.
   */
  maxFileBytesOutsideLfs?: number | null;
};

export type WebCommitResult =
  | { ok: true; sha: string; parent: string | null; /** The files stored in Git LFS. */ lfs: string[] }
  | { ok: false; reason: "moved" | "exists" | "missing" | "unchanged" | "invalid"; detail?: string }
  | { ok: false; reason: "lfs"; status: LfsStoreRefusal["status"]; detail: string }
  | { ok: false; reason: "large"; detail: string };

/**
 * Why a web commit can't put these files in git itself (#350), and how to send
 * them to Git LFS instead: from the website, a .gitattributes rule, which the
 * next upload follows (#344).
 */
export function largeFilesMessage(files: { path: string; size: number }[], max: number): string {
  const each = files.map((f) => `'${f.path}' is ${formatBytes(f.size)}`).join(", ");
  const patterns = [...new Set(files.map((f) => lfsPattern(f.path)))];
  const rules = patterns.map((p) => `${p} filter=lfs diff=lfs merge=lfs -text`).join("; ");
  return (
    `${each}: over this server's ${formatBytes(max)} limit for files outside Git LFS. ` +
    `To keep ${files.length === 1 ? "it" : "them"} in Git LFS, add ${patterns.length === 1 ? "this line" : "these lines"} to .gitattributes, then upload again: ${rules}`
  );
}

/** The .gitattributes pattern for files like this one: its extension, or its own path when it has none. */
export function lfsPattern(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `*${name.slice(dot)}` : path;
}

/** The id git gives a blob of these bytes (SHA-1 repositories, as ForgeHub makes). */
function blobId(content: Buffer): string {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/** `.gitattributes` files say which paths go to Git LFS; they and `.lfsconfig` never go there themselves. */
function isLfsControl(p: string): boolean {
  const name = p.slice(p.lastIndexOf("/") + 1);
  return name === ".gitattributes" || name === ".lfsconfig";
}

/**
 * A path a web commit may write: relative, no `.`/`..`/empty segments, never
 * inside `.git`, at most 4096 characters. Returns the normalized path or null.
 */
export function cleanPath(input: string): string | null {
  const p = input.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!p || p.length > 4096) return null;
  const parts = p.split("/");
  if (parts.some((s) => !s || s === "." || s === ".." || s.toLowerCase() === ".git" || s.includes("\0"))) return null;
  return p;
}

/**
 * Commit `changes` on top of `base` and point `target` at it, without a working
 * tree: the tree is built in a temporary index from base's tree, and the ref
 * moves with a compare-and-swap update-ref, so a push that landed meanwhile is
 * never overwritten. Server-side writes skip the pre-receive hook, like merges
 * do: the caller enforces branch protection.
 *
 * New content is staged by its blob id and written once every change is in,
 * because only then are the commit's `.gitattributes` known: a file they give
 * `filter=lfs` is stored through `storeLfs` and committed as its pointer, as
 * `git lfs` does on a desktop (#344). Empty files and files that are pointers
 * already stay as they are, as they do with `git lfs`.
 */
export async function commitChanges(storageKey: string, input: WebCommitInput): Promise<WebCommitResult> {
  const repoPath = bareRepoPathFromKey(storageKey);
  const git = (args: string[], env?: NodeJS.ProcessEnv) =>
    execFile("git", ["--git-dir", repoPath, ...args], { cwd: repoPath, maxBuffer: MAX, env: env ? { ...process.env, ...env } : process.env })
      .then((r) => r.stdout.trim());

  const parent = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${input.base}^{commit}`]).catch(() => "");
  if (!parent) {
    // Only an empty repository may start without a parent: the first commit.
    const anyRef = await git(["for-each-ref", "--count=1", "refs/heads/"]).catch(() => "");
    if (anyRef) return { ok: false, reason: "missing", detail: `Branch '${input.base}' not found` };
  }
  if (input.expectedSha && parent) {
    // The editor may hold an abbreviated id (the branch list's): resolve it.
    const expected = await git(["rev-parse", "--verify", "--quiet", `${input.expectedSha}^{commit}`]).catch(() => "");
    if (expected !== parent) return { ok: false, reason: "moved" };
  }
  if (input.target !== input.base) {
    const exists = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${input.target}`]).catch(() => "");
    if (exists) return { ok: false, reason: "exists", detail: `Branch '${input.target}' already exists` };
  }

  const work = await mkdtemp(path.join(tmpdir(), "fh-webcommit-"));
  // A private index. The temp folder doubles as the work tree that some index
  // commands insist on (update-index --force-remove); nothing is checked out.
  const env = { GIT_INDEX_FILE: path.join(work, "index"), GIT_WORK_TREE: work };
  try {
    await git(parent ? ["read-tree", parent] : ["read-tree", "--empty"], env);

    /** Mode and blob of a path at the parent, or null. */
    const entryAt = async (p: string): Promise<{ mode: string; sha: string } | null> => {
      if (!parent) return null;
      const line = await git(["ls-tree", parent, "--", p]).catch(() => "");
      const m = /^(\d+) blob ([0-9a-f]{40})\t/.exec(line);
      return m ? { mode: m[1], sha: m[2] } : null;
    };
    const filesUnder = async (p: string): Promise<string[]> => {
      if (!parent) return [];
      const out = await git(["ls-tree", "-r", "--name-only", parent, "--", p]).catch(() => "");
      return out.split("\n").filter((f) => f === p || f.startsWith(`${p}/`));
    };
    let blobCount = 0;
    const writeBlob = async (content: Buffer): Promise<string> => {
      const file = path.join(work, `blob-${blobCount++}`);
      await writeFile(file, content);
      return git(["hash-object", "-w", "--", file]);
    };
    /** Content staged by id but not written yet, and the paths it was staged at. */
    const pending = new Map<string, Buffer>();
    const stagedPaths = new Set<string>();
    const stage = async (content: Buffer, p: string): Promise<string> => {
      // check-attr reads .gitattributes from the index: those are written now.
      if (isLfsControl(p)) return writeBlob(content);
      const sha = blobId(content);
      pending.set(sha, content);
      stagedPaths.add(p);
      return sha;
    };
    const put = (mode: string, sha: string, p: string) =>
      git(["update-index", "--add", "--cacheinfo", `${mode},${sha},${p}`], env);
    const remove = (p: string) => git(["update-index", "--force-remove", "--", p], env);
    /** Of `paths`, those the commit's own `.gitattributes` (in the index) give `filter=lfs`. */
    const lfsTracked = (paths: string[]) =>
      new Promise<Set<string>>((resolve, reject) => {
        const child = execFileCb(
          "git",
          ["--git-dir", repoPath, "check-attr", "--cached", "-z", "--stdin", "filter"],
          { cwd: repoPath, maxBuffer: MAX, env: { ...process.env, ...env } },
          (err, stdout) => {
            if (err) return reject(err);
            // <path> NUL filter NUL <value> NUL, for each path.
            const fields = stdout.split("\0");
            const tracked = new Set<string>();
            for (let i = 0; i + 2 < fields.length; i += 3) if (fields[i + 2] === "lfs") tracked.add(fields[i]!);
            resolve(tracked);
          },
        );
        child.stdin!.end(paths.map((p) => `${p}\0`).join(""));
      });

    for (const change of input.changes) {
      const target = cleanPath(change.path);
      if (!target) return { ok: false, reason: "invalid", detail: `Invalid path '${change.path}'` };

      if ("delete" in change) {
        const files = await filesUnder(target);
        if (files.length === 0) return { ok: false, reason: "missing", detail: `'${target}' does not exist` };
        for (const f of files) await remove(f);
      } else if ("from" in change) {
        const from = cleanPath(change.from);
        if (!from) return { ok: false, reason: "invalid", detail: `Invalid path '${change.from}'` };
        const old = await entryAt(from);
        if (!old) return { ok: false, reason: "missing", detail: `'${from}' does not exist` };
        if (from !== target && (await entryAt(target))) {
          return { ok: false, reason: "exists", detail: `'${target}' already exists` };
        }
        const sha = change.content ? await stage(change.content, target) : old.sha;
        await remove(from);
        await put(old.mode, sha, target);
      } else {
        const old = await entryAt(target);
        await put(old?.mode ?? "100644", await stage(change.content, target), target);
      }
    }

    // The staged paths the commit still holds (a later change may have removed one).
    const staged: { mode: string; sha: string; path: string }[] = [];
    if (stagedPaths.size > 0) {
      const out = await git(["ls-files", "--stage", "-z", "--", ...stagedPaths], { ...env, GIT_LITERAL_PATHSPECS: "1" });
      for (const record of out.split("\0")) {
        const m = /^(\d+) ([0-9a-f]{40}) \d\t(.*)$/s.exec(record);
        if (m && pending.has(m[2]!)) staged.push({ mode: m[1]!, sha: m[2]!, path: m[3]! });
      }
    }

    const lfs: string[] = [];
    const candidates = input.storeLfs
      ? staged.filter((e) => {
          const content = pending.get(e.sha)!;
          return content.length > 0 && !parseLfsPointer(content);
        })
      : [];
    if (input.storeLfs && candidates.length > 0) {
      const tracked = await lfsTracked(candidates.map((e) => e.path));
      const toLfs = candidates.filter((e) => tracked.has(e.path));
      const files: LfsFile[] = toLfs.map((e) => {
        const content = pending.get(e.sha)!;
        return { path: e.path, oid: createHash("sha256").update(content).digest("hex"), content };
      });
      if (files.length > 0) {
        const refused = await input.storeLfs(files);
        if (refused) return { ok: false, reason: "lfs", ...refused };
        for (const [i, e] of toLfs.entries()) {
          const file = files[i]!;
          const pointer = await writeBlob(Buffer.from(lfsPointerText(file.oid, file.content.length)));
          await put(e.mode, pointer, e.path);
          lfs.push(e.path);
        }
      }
    }
    // Everything else goes into git as it is, if it isn't too large for that.
    const inLfs = new Set(lfs);
    const max = input.maxFileBytesOutsideLfs ?? null;
    if (max !== null) {
      const large = staged.filter((e) => !inLfs.has(e.path) && pending.get(e.sha)!.length > max);
      if (large.length > 0) return { ok: false, reason: "large", detail: largeFilesMessage(large.map((e) => ({ path: e.path, size: pending.get(e.sha)!.length })), max) };
    }
    for (const sha of new Set(staged.filter((e) => !inLfs.has(e.path)).map((e) => e.sha))) {
      const written = await writeBlob(pending.get(sha)!);
      if (written !== sha) throw new Error(`git stored a blob as ${written}, not the ${sha} it was staged as`);
    }

    let tree: string;
    try {
      tree = await git(["write-tree"], env);
    } catch (err) {
      // A file where a folder is (or the reverse): git refuses the index.
      return { ok: false, reason: "invalid", detail: err instanceof Error ? err.message.split("\n")[0] : undefined };
    }
    if (parent && tree === (await git(["rev-parse", `${parent}^{tree}`]))) return { ok: false, reason: "unchanged" };

    const who = {
      GIT_AUTHOR_NAME: input.author.name, GIT_AUTHOR_EMAIL: input.author.email,
      GIT_COMMITTER_NAME: input.author.name, GIT_COMMITTER_EMAIL: input.author.email,
    };
    const sha = await git(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", input.message], who);

    // Compare-and-swap: the target must still be where we read it (or absent, for a new branch).
    const expectedOld = input.target === input.base ? (parent || ZERO) : ZERO;
    try {
      await git(["update-ref", `refs/heads/${input.target}`, sha, expectedOld]);
    } catch {
      return { ok: false, reason: "moved" };
    }
    // A first commit into an empty repo names its default branch.
    if (!parent) await git(["symbolic-ref", "HEAD", `refs/heads/${input.target}`]).catch(() => {});
    return { ok: true, sha, parent: parent || null, lfs };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
