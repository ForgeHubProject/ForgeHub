import { execFile as execFileCb } from "node:child_process";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { promisify } from "node:util";
import { loadListedFormats } from "./forge-formats.js";
import { officialHandlerId } from "./fhr/official-handlers.js";
import { fileMaxBytes } from "./fhr/limits.js";
import { ingestSceneSnapshot } from "./fhr-entities.js";
import { gitDirArgs, lfsObjectPath } from "./git-storage.js";
import { heldLfsSize, parseLfsPointer } from "./lfs/pointers.js";
import { lfsEnabled } from "./lfs/settings.js";

const execFile = promisify(execFileCb);

// Walk the commits in oldSha..newSha (or all of them if oldSha is the null SHA)
// and record the scene entities of every opted-in file each commit changed, for
// entity search. The file's official FHR handler reads it (fhr-entities.ts);
// ForgeHub runs no parser of its own (#74).
//
// Only the files a commit changed, against its first parent: a file the commit
// left alone is already recorded at the commit that last changed it, so
// re-reading every file at every commit only duplicated the same entities.
//
// A file over the handler limit (fhr/limits.ts) is skipped unread, as /filediff
// refuses it: the handler would not be given it anyway.
export async function ingestCommitRange(
  repoId: string,
  repoPath: string,
  oldSha: string,
  newSha: string,
): Promise<void> {
  // Only extensions the repo's formats file lists at the tip commit: this reads
  // every version of every such file in the range, so a repo asks for it by
  // listing them. No file, or an empty list → nothing to ingest, even though
  // diffs treat that as every format on (loadListedFormats).
  const activeExts = await loadListedFormats(repoPath, newSha);
  if (activeExts.size === 0) return;

  const NULL_SHA = "0".repeat(40);
  const revRange = oldSha === NULL_SHA ? newSha : `${oldSha}..${newSha}`;

  const { stdout: logOut } = await execFile(
    "git",
    [...gitDirArgs(repoPath), "log", "--format=%H|%s", "--reverse", revRange],
    { cwd: repoPath },
  );

  const commits = logOut
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const idx = line.indexOf("|");
      return { sha: line.slice(0, idx), message: line.slice(idx + 1).trim() };
    });

  // One manifest lookup per extension for the whole range.
  const official = new Map<string, boolean>();
  const isOfficial = async (ext: string): Promise<boolean> => {
    if (!official.has(ext)) {
      official.set(ext, await officialHandlerId(ext).then((id) => id !== null, () => false));
    }
    return official.get(ext)!;
  };

  for (const commit of commits) {
    const { stdout: changedOut } = await execFile(
      "git",
      // --root: a first commit lists everything it added. --diff-filter=d: a
      // deleted file has nothing left to read.
      [...gitDirArgs(repoPath), "diff-tree", "--no-commit-id", "-r", "--name-only", "--root", "--diff-merges=first-parent", "--diff-filter=d", commit.sha],
      { cwd: repoPath },
    );
    const paths = changedOut
      .split("\n")
      .map((f) => f.trim())
      .filter(Boolean);

    for (const file of paths) {
      const ext = extname(file).toLowerCase();
      if (!activeExts.has(ext) || !(await isOfficial(ext))) continue;
      // What this file's handler takes (FHR#74); over it, the file is skipped unread.
      const limit = await fileMaxBytes(file);
      try {
        const { stdout: size } = await execFile(
          "git",
          [...gitDirArgs(repoPath), "cat-file", "-s", `${commit.sha}:${file}`],
          { cwd: repoPath },
        );
        if (Number(size.trim()) > limit) continue;
        // Bytes, not text: a UTF-8 decode would corrupt binary formats (.glb).
        const { stdout: content } = await execFile(
          "git",
          [...gitDirArgs(repoPath), "show", `${commit.sha}:${file}`],
          { cwd: repoPath, maxBuffer: limit, encoding: "buffer" },
        );
        // A file kept in Git LFS is read as its object (#305). git-lfs uploads
        // objects before it pushes the commits naming them, so they're here by
        // now, unless the push skipped LFS (or came from an import).
        let bytes = content;
        const pointer = lfsEnabled() ? parseLfsPointer(content) : null;
        if (pointer) {
          const held = await heldLfsSize(repoId, pointer.oid);
          if (held === null) {
            console.error(`[ingest] skipping ${file}@${commit.sha.slice(0, 7)}: its Git LFS object isn't on this server`);
            continue;
          }
          // Over the handler limit, as a file in git is (above): skipped unread.
          if (held > limit) continue;
          bytes = await readFile(lfsObjectPath(pointer.oid));
        }
        await ingestSceneSnapshot({
          repoId,
          sourceFile: file,
          bytes,
          label: commit.message || null,
          gitCommitSha: commit.sha,
          activeExts,
        });
      } catch (e) {
        console.error(`[ingest] skipping ${file}@${commit.sha.slice(0, 7)}: ${String(e)}`);
      }
    }
  }
}
