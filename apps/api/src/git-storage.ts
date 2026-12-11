import { promisify } from "node:util";
import { execFile as execFileCb } from "node:child_process";
import { access, mkdir, open, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { createReadStream, createWriteStream, existsSync, type ReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform, type Readable } from "node:stream";
import path from "node:path";
import { installPreReceiveHook } from "./git-hooks.js";

const execFile = promisify(execFileCb);

function storageRoot(): string {
  return process.env["GIT_STORAGE_ROOT"]?.trim() || path.resolve(process.cwd(), "git-storage");
}

// ─── release asset storage ───────────────────────────────────────────────────
//
// Asset bytes live on the filesystem under a sibling of the git storage root
// (`<root>-assets`), never inside the bare repos. A storage key is a relative
// path `<repoSegment>/<releaseId>/<name>` mirroring the bare-repo layout.

function assetsRoot(): string {
  return `${path.resolve(storageRoot())}-assets`;
}

/** Build the relative storage key for a release asset. */
export function buildAssetStorageKey(repoRef: string, releaseId: string, assetName: string): string {
  const repoSegment = repoRef.replace(/\.git$/, "");
  return `${repoSegment}/${releaseId}/${assetName}`;
}

/** Resolve an asset storage key to an absolute path, guarding against traversal. */
export function assetPathFromKey(key: string): string {
  const root = path.resolve(assetsRoot());
  const full = path.resolve(root, key);
  const rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Invalid asset storage key path");
  }
  return full;
}

/** Stream asset bytes to disk. Returns the number of bytes written. */
export async function writeAssetStream(key: string, source: Readable): Promise<number> {
  const full = assetPathFromKey(key);
  await mkdir(path.dirname(full), { recursive: true });
  await pipeline(source, createWriteStream(full));
  const st = await stat(full);
  return st.size;
}

/** Open a readable stream over a stored asset. */
export function readAssetStream(key: string): ReadStream {
  return createReadStream(assetPathFromKey(key));
}

/** Delete a stored asset (idempotent — missing files are ignored). */
export async function removeAsset(key: string): Promise<void> {
  await rm(assetPathFromKey(key), { force: true });
}

// ─── design file storage (issue #121) ────────────────────────────────────────
//
// Design/artifact files attached to issues live under a sibling of the git storage
// root (`<root>-designs`), mirroring the release-asset separation — never inside
// the bare repos. A storage key is a relative path `<repoId>/<designId>/<version>`;
// versions are immutable once written.

function designsRoot(): string {
  return `${path.resolve(storageRoot())}-designs`;
}

/** Build the relative storage key for one design version. */
export function buildDesignStorageKey(repoId: string, designId: string, version: number): string {
  return `${repoId}/${designId}/${version}`;
}

/** Resolve a design storage key to an absolute path, guarding against traversal. */
export function designPathFromKey(key: string): string {
  const root = path.resolve(designsRoot());
  const full = path.resolve(root, key);
  const rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Invalid design storage key path");
  }
  return full;
}

/** Stream design-file bytes to disk. Returns the number of bytes written. */
export async function writeDesignStream(key: string, source: Readable): Promise<number> {
  const full = designPathFromKey(key);
  await mkdir(path.dirname(full), { recursive: true });
  await pipeline(source, createWriteStream(full));
  const st = await stat(full);
  return st.size;
}

/** Open a readable stream over a stored design version. */
export function readDesignStream(key: string): ReadStream {
  return createReadStream(designPathFromKey(key));
}

/** Read a stored design version fully into a Buffer (for handler diff/ingest). */
export async function readDesignBuffer(key: string): Promise<Buffer> {
  return readFile(designPathFromKey(key));
}

/** Delete a stored design version (idempotent — missing files are ignored). */
export async function removeDesign(key: string): Promise<void> {
  await rm(designPathFromKey(key), { force: true });
}

// ─── avatar storage (issue #115) ─────────────────────────────────────────────
//
// Profile avatars live under a sibling of the git storage root (`<root>-avatars`),
// never inside the bare repos — the same separation the release assets, designs,
// and CI logs use. One file per user or organization, keyed by its id (ids are
// unique across both) and overwritten on re-upload (avatarKey is a
// cache-buster, not the path).

function avatarsRoot(): string {
  return `${path.resolve(storageRoot())}-avatars`;
}

/** Resolve a user's avatar file to an absolute path, guarding against traversal. */
export function avatarPathForUser(userId: string): string {
  const root = path.resolve(avatarsRoot());
  const full = path.resolve(root, userId);
  const rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new Error("Invalid avatar user id");
  }
  return full;
}

/** Persist avatar bytes for a user, overwriting any previous upload. */
export async function writeAvatarBuffer(userId: string, buf: Buffer): Promise<void> {
  const full = avatarPathForUser(userId);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, buf);
}

/** Read a user's stored avatar bytes (throws if absent — callers guard on avatarKey). */
export async function readAvatarBuffer(userId: string): Promise<Buffer> {
  return readFile(avatarPathForUser(userId));
}

/** Delete a user's stored avatar (idempotent — a missing file is ignored). */
export async function removeAvatar(userId: string): Promise<void> {
  await rm(avatarPathForUser(userId), { force: true });
}

// ─── Social preview images (#256) ─────────────────────────────────────────────
//
// One image per repository, beside the avatars: `<root>-social-previews/<repo id>`.
// Keyed by id, so renaming or transferring the repository keeps it.

function socialPreviewsRoot(): string {
  return `${path.resolve(storageRoot())}-social-previews`;
}

/** Resolve a repository's social preview file to an absolute path, guarding against traversal. */
export function socialPreviewPath(repoId: string): string {
  const root = socialPreviewsRoot();
  const full = path.resolve(root, repoId);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new Error("Invalid repository id");
  }
  return full;
}

export async function writeSocialPreview(repoId: string, buf: Buffer): Promise<void> {
  const full = socialPreviewPath(repoId);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, buf);
}

/** The stored image (throws if absent — callers guard on socialPreviewKey). */
export async function readSocialPreview(repoId: string): Promise<Buffer> {
  return readFile(socialPreviewPath(repoId));
}

/** Delete a repository's social preview (idempotent). */
export async function removeSocialPreview(repoId: string): Promise<void> {
  await rm(socialPreviewPath(repoId), { force: true });
}

// ─── Comment attachments (#253) ───────────────────────────────────────────────
//
// Beside the avatars: `<root>-attachments/<repo id>/<attachment id>`. Keyed by
// id, so renaming or transferring the repository keeps them; deleting it removes the folder.

const SAFE_ID = /^[\w-]+$/;

function attachmentPath(repoId: string, id = ""): string {
  if (!SAFE_ID.test(repoId) || (id && !SAFE_ID.test(id))) throw new Error("Invalid attachment path");
  return path.join(`${path.resolve(storageRoot())}-attachments`, repoId, id);
}

export async function writeAttachment(repoId: string, id: string, buf: Buffer): Promise<void> {
  const full = attachmentPath(repoId, id);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, buf);
}

/** A stored attachment's bytes (rejects when the file is gone). */
export async function openAttachment(repoId: string, id: string): Promise<ReadStream> {
  return (await open(attachmentPath(repoId, id))).createReadStream();
}

/** Delete every attachment of a repository (idempotent). */
export async function removeAttachments(repoId: string): Promise<void> {
  await rm(attachmentPath(repoId), { recursive: true, force: true });
}

// ─── Git LFS objects (#305) ──────────────────────────────────────────────────
//
// Stored once per server, by content: `<root>-lfs/<oid[0:2]>/<oid[2:4]>/<oid>`.
// An upload is written to `<root>-lfs/tmp/` first, hashed as it arrives, and
// moved into place only when its bytes match its oid and size, so a reader never
// meets a partial or wrong object. Which repositories may read an object is the
// database's business (RepoLfsObject), not the filesystem's.

const LFS_OID = /^[0-9a-f]{64}$/;

/** A Git LFS object id: a SHA-256 in lowercase hex. */
export function isLfsOid(oid: string): boolean {
  return LFS_OID.test(oid);
}

function lfsRoot(): string {
  return `${path.resolve(storageRoot())}-lfs`;
}

export function lfsObjectPath(oid: string): string {
  if (!isLfsOid(oid)) throw new Error("Invalid LFS object id");
  return path.join(lfsRoot(), oid.slice(0, 2), oid.slice(2, 4), oid);
}

/** The upload's bytes aren't the object they were sent as. */
export class LfsContentMismatch extends Error {}

/**
 * Store an object from `source`, which must hold exactly `size` bytes whose
 * SHA-256 is `oid`. When it doesn't, rejects with LfsContentMismatch (at the
 * first byte too many, if there are too many) and stores nothing.
 */
export async function writeLfsObject(oid: string, size: number, source: Readable): Promise<void> {
  const target = lfsObjectPath(oid);
  const tmpDir = lfsTmpDir();
  await mkdir(tmpDir, { recursive: true });
  const tmp = path.join(tmpDir, `${oid}.${randomUUID()}`);
  const hash = createHash("sha256");
  let received = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.length;
      if (received > size) {
        done(new LfsContentMismatch(`The upload is larger than the ${size} bytes it was sent as.`));
        return;
      }
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    await pipeline(source, meter, createWriteStream(tmp, { flags: "wx" }));
    if (received !== size) {
      throw new LfsContentMismatch(`The upload is ${received} bytes, not the ${size} it was sent as.`);
    }
    if (hash.digest("hex") !== oid) {
      throw new LfsContentMismatch("The upload's SHA-256 doesn't match its object id.");
    }
    await mkdir(path.dirname(target), { recursive: true });
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** The stored object's size, or null when it isn't on disk. */
export async function lfsObjectSize(oid: string): Promise<number | null> {
  try {
    return (await stat(lfsObjectPath(oid))).size;
  } catch {
    return null;
  }
}

/** The object's bytes, all of them or `start` to `end` inclusive. */
export function openLfsObject(oid: string, range?: { start: number; end: number }): ReadStream {
  return createReadStream(lfsObjectPath(oid), range);
}

function lfsTmpDir(): string {
  return path.join(lfsRoot(), "tmp");
}

/**
 * Move a stored object out of its place before it is deleted (lfs/sweep.ts),
 * so an upload of the same object that lands meanwhile is never the one
 * removed. Returns where it went, or null when it wasn't on disk.
 */
export async function setLfsObjectAside(oid: string): Promise<string | null> {
  await mkdir(lfsTmpDir(), { recursive: true });
  const aside = path.join(lfsTmpDir(), `${oid}.sweep-${randomUUID()}`);
  try {
    await rename(lfsObjectPath(oid), aside);
    return aside;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Put an object set aside back in its place: the bytes are the same whichever copy wins. */
export async function restoreLfsObject(aside: string, oid: string): Promise<void> {
  await rename(aside, lfsObjectPath(oid));
}

/** Delete uploads left unfinished (and objects set aside) since before `cutoff`. Returns how many. */
export async function removeStaleLfsUploads(cutoff: Date): Promise<number> {
  let names: string[];
  try {
    names = await readdir(lfsTmpDir());
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const file = path.join(lfsTmpDir(), name);
    const info = await stat(file).catch(() => null);
    if (info?.isFile() && info.mtime < cutoff) {
      await rm(file, { force: true });
      removed++;
    }
  }
  return removed;
}

// ─── CI (Actions) storage (issue #86) ────────────────────────────────────────
//
// Workflow-run logs and the runner's throwaway commit clones live under a sibling
// of the git storage root (`<root>-ci`), never inside the bare repos — the same
// separation the release assets use. Logs are keyed by
// `<storageKey>/<runId>/<jobId>.log`; the runner clones each job into a temp
// workspace under `<root>-ci/.work/` and deletes it when the job finishes.
//
// `FORGEHUB_CI_ROOT` relocates that tree wholesale. The shipped compose stack sets
// it so the CI tree lands on its OWN volume, with its own lifecycle and its own
// mount point to hang a quota off: a job workspace should not sit in the same
// directory tree as the SQLite database and the bare repos.

/** The default location, used when `FORGEHUB_CI_ROOT` is unset: `<git-root>-ci`. */
function defaultCiRoot(): string {
  return `${path.resolve(storageRoot())}-ci`;
}

function ciRoot(): string {
  const override = process.env["FORGEHUB_CI_ROOT"]?.trim();
  return override ? path.resolve(override) : defaultCiRoot();
}

/** Resolve a path under the CI root, guarding against traversal. */
function ciPathFromKey(key: string): string {
  const root = path.resolve(ciRoot());
  const full = path.resolve(root, key);
  const rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Invalid CI storage key path");
  }
  return full;
}

/** Absolute path to a job's log file: `<root>-ci/<storageKey>/<runId>/<jobId>.log`. */
export function ciLogPath(storageKey: string, runId: string, jobId: string): string {
  return ciPathFromKey(path.join(storageKey, runId, `${jobId}.log`));
}

/** Directory holding one run's logs: `<root>-ci/<storageKey>/<runId>`. */
export function ciRunDir(storageKey: string, runId: string): string {
  return ciPathFromKey(path.join(storageKey, runId));
}

/** Throwaway per-job clone workspace: `<root>-ci/.work/<runId>-<jobId>`. */
export function ciWorkspaceDir(runId: string, jobId: string): string {
  return ciPathFromKey(path.join(".work", `${runId}-${jobId}`));
}

/**
 * The directory holding every throwaway job workspace: `<root>-ci/.work`.
 * Everything under it is disposable by construction — a workspace only exists
 * while its job is executing — which is what lets the boot sweep delete the
 * whole tree unconditionally.
 */
export function ciWorkRoot(): string {
  return ciPathFromKey(".work");
}

/**
 * The work root at the DEFAULT location, when `FORGEHUB_CI_ROOT` has moved the CI
 * tree somewhere else — otherwise null.
 *
 * Relocating the CI root is a one-way move: nothing copies the old tree across, so
 * every workspace an interrupted job left behind at the old location becomes
 * invisible to the boot sweep on the very upgrade that introduced the sweep. Those
 * workspaces are full repo clones and nothing else will ever delete them. The sweep
 * therefore clears both roots. (Old per-run LOGS are a different matter — they are
 * still readable through the API for as long as their runs exist, so deleting them
 * is the operator's call, documented in the README.)
 */
export function legacyCiWorkRoot(): string | null {
  const override = process.env["FORGEHUB_CI_ROOT"]?.trim();
  if (!override) return null;
  const legacy = defaultCiRoot();
  return path.resolve(override) === legacy ? null : path.join(legacy, ".work");
}

/** Ensure a directory exists (used before writing a log / cloning a workspace). */
export async function ensureCiDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

/** Remove a CI workspace clone (idempotent). */
export async function removeCiWorkspace(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

// ─── SSH transport storage (issue #116) ──────────────────────────────────────
//
// The SSH front's persistent host key lives under a sibling of the git storage
// root (`<root>-ssh`), never inside the bare repos — the same separation the
// release assets and CI logs use. Generated on first start (ssh2 ed25519) and
// reused thereafter so a client's known_hosts entry stays stable across restarts.

/** Absolute path to the persisted SSH host private key: `<root>-ssh/host_key`. */
export function sshHostKeyPath(): string {
  return path.join(`${path.resolve(storageRoot())}-ssh`, "host_key");
}

export function buildStorageKey(ownerHandle: string, repoName: string): string {
  return `${ownerHandle}/${repoName}.git`;
}

export function bareRepoPathFromKey(key: string): string {
  const root = path.resolve(storageRoot());
  const full = path.resolve(root, key);
  const rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Invalid storage key path");
  }
  return full;
}

/** The error createBareRepo / moveBareRepo throw when the target path is taken. */
function bareRepoExists(storageKey: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`Bare repository already exists: ${storageKey}`), { code: "EEXIST" });
}

/**
 * Create a fresh bare repo. Throws with `code: "EEXIST"` when anything already
 * sits at the path, and never touches it: `git init --bare` happily
 * reinitialises an existing repo, so a caller that rolled back on a later
 * failure used to `rm -rf` a live repository it had only "created".
 */
export async function createBareRepo(storageKey: string): Promise<string> {
  const fullPath = bareRepoPathFromKey(storageKey);
  await mkdir(path.dirname(fullPath), { recursive: true });
  // The non-recursive mkdir is the claim: it fails if the directory exists, so
  // everything below — and any rollback by the caller — acts on a directory
  // this call created.
  try {
    await mkdir(fullPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw bareRepoExists(storageKey);
    throw e;
  }
  try {
    await execFile("git", ["init", "--bare", "--initial-branch=main", fullPath]);
    // Install the branch-protection pre-receive hook (issue #85). No rules file is
    // written yet, so the hook is inert until a branch is protected.
    await installPreReceiveHook(fullPath);
  } catch (e) {
    // Don't leave a half-made directory behind to block the next attempt.
    await rm(fullPath, { recursive: true, force: true });
    throw e;
  }
  return fullPath;
}

export async function removeBareRepo(storageKey: string): Promise<void> {
  const fullPath = bareRepoPathFromKey(storageKey);
  await rm(fullPath, { recursive: true, force: true });
}

/** Drop the owner folder a storage key lived in, once nothing is left in it (after a move or delete). */
export async function removeEmptyOwnerDir(storageKey: string): Promise<void> {
  await rmdir(path.dirname(bareRepoPathFromKey(storageKey))).catch(() => undefined); // not empty, or already gone
}

/** Move a bare repo to a new key. Throws with `code: "EEXIST"` if the target exists. */
export async function moveBareRepo(oldStorageKey: string, newStorageKey: string): Promise<void> {
  const oldPath = bareRepoPathFromKey(oldStorageKey);
  const newPath = bareRepoPathFromKey(newStorageKey);
  await mkdir(path.dirname(newPath), { recursive: true });
  // rename(2) would silently replace an empty directory at the target and fail
  // with a bare ENOTEMPTY on a full one; check first so both read as "taken".
  const taken = await access(newPath).then(() => true, () => false);
  if (taken) throw bareRepoExists(newStorageKey);
  await rename(oldPath, newPath);
}

export type BareRepoInspection = {
  storageKey: string;
  absolutePath: string;
  exists: boolean;
  isBare: boolean;
};

export async function inspectBareRepo(storageKey: string): Promise<BareRepoInspection> {
  const absolutePath = bareRepoPathFromKey(storageKey);

  try {
    await access(absolutePath);
  } catch {
    return {
      storageKey,
      absolutePath,
      exists: false,
      isBare: false,
    };
  }

  try {
    const { stdout } = await execFile("git", ["--git-dir", absolutePath, "rev-parse", "--is-bare-repository"]);
    const isBare = stdout.trim() === "true";
    return {
      storageKey,
      absolutePath,
      exists: true,
      isBare,
    };
  } catch {
    return {
      storageKey,
      absolutePath,
      exists: true,
      isBare: false,
    };
  }
}

/**
 * git's arguments for running in `dir`. A work tree (a merge's temporary clone)
 * is found as usual; a bare repository is named outright, because git refuses
 * to discover one from the working directory where `safe.bareRepository` is
 * `explicit`, a hardening some hosts turn on.
 */
export function gitDirArgs(dir: string): string[] {
  return existsSync(path.join(dir, ".git")) ? [] : ["--git-dir", dir];
}
