import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { prisma } from "../prisma.js";
import { bareRepoPathFromKey, LfsContentMismatch, writeLfsObject } from "../git-storage.js";
import { readLfsPointers } from "./files.js";
import { heldLfsSize } from "./pointers.js";
import { formatBytes, lfsEnabled, lfsLimitsFor } from "./settings.js";
import { overLfsCaps } from "./usage.js";
import { claimLfsObject } from "./sweep.js";

/**
 * Bringing a repository's Git LFS objects over from GitHub (#341), after the
 * import fetched its history (github-import.ts).
 *
 * Every pointer reachable from the repository's refs names an object; each one
 * this repository doesn't hold yet is asked for through GitHub's LFS batch API
 * and stored as an upload is: written aside, checked against its SHA-256 and
 * size, then moved into place and linked to the repository. Objects the server
 * already holds for another repository are fetched all the same: knowing a hash
 * is never access to it (#305).
 *
 * A retry starts again from the pointers and skips what's already here, so an
 * import cut short (a timeout, a network failure) resumes where it stopped.
 */

/** One object that didn't come over, and why. */
export type LfsImportMiss = {
  oid: string;
  size: number;
  /** Where the repository has it (the first path it's seen at). */
  path: string;
  /**
   * over-limit: larger than this server's per-file limit. over-repo-cap: would
   * take the repository over its storage cap. over-cap: would take the owner
   * over their storage cap. not-on-github: GitHub has no such object. failed:
   * the fetch failed or was cut short; a retry may bring it.
   */
  reason: "over-limit" | "over-repo-cap" | "over-cap" | "not-on-github" | "failed";
};

export type LfsImportOutcome = {
  /** Distinct objects the repository's pointers name. */
  objects: number;
  /** Of those, the ones fetched now. */
  fetched: number;
  /** Of those, the ones the repository held already (a retry). */
  held: number;
  missed: LfsImportMiss[];
  /** The limits as they were applied, for the person's message. */
  maxObjectBytes: number;
  repoQuotaBytes: number;
  /** What the repository stored before the import fetched anything; null when nothing was checked. */
  repoUsedBytes: number | null;
  quotaBytes: number | null;
  usedBytes: number | null;
};

export type LfsImportOptions = {
  /** Where GitHub is; a test points it at a local server. Default https://github.com. */
  githubBase?: string;
  /** Stop starting downloads after this long; what's left is "failed", for a retry. Default 60 min. */
  deadlineMs?: number;
  /** Give up on a download that sends nothing for this long. Default 60 s. */
  idleMs?: number;
  /** Downloads at once. Default 4. */
  concurrency?: number;
  fetchImpl?: typeof fetch;
  /** Why a download failed, when it isn't GitHub's answer or the bytes. */
  log?: (message: string) => void;
};

const BATCH = 100;
const LFS_JSON = "application/vnd.git-lfs+json";

/** Every LFS pointer reachable from the repository's refs: the object it names, at the first path it's seen. */
export async function lfsPointersInRepo(storageKey: string): Promise<Array<{ oid: string; size: number; path: string }>> {
  const cwd = bareRepoPathFromKey(storageKey);
  // rev-list names every blob with a path; cat-file adds its type and size.
  const listing = await new Promise<string>((resolve, reject) => {
    const revList = spawn("git", ["--git-dir", cwd, "rev-list", "--objects", "--all"], { cwd });
    const check = spawn("git", ["--git-dir", cwd, "cat-file", "--batch-check=%(objecttype) %(objectname) %(objectsize) %(rest)"], { cwd });
    revList.stdout.pipe(check.stdin);
    revList.stderr.resume();
    check.stderr.resume();
    check.stdin.on("error", () => undefined);
    const chunks: Buffer[] = [];
    check.stdout.on("data", (c: Buffer) => chunks.push(c));
    let failed = false;
    revList.on("error", reject);
    check.on("error", reject);
    revList.on("close", (code) => {
      if (code !== 0) failed = true;
    });
    check.on("close", (code) =>
      code === 0 && !failed ? resolve(Buffer.concat(chunks).toString("utf8")) : reject(new Error("listing the repository's objects failed")),
    );
  });
  const blobs: { oid: string; size: number; path: string }[] = [];
  for (const line of listing.split("\n")) {
    const m = /^blob ([0-9a-f]{40,64}) (\d+) ?(.*)$/.exec(line);
    if (m) blobs.push({ oid: m[1]!, size: Number(m[2]), path: m[3] ?? "" });
  }
  const pointers = await readLfsPointers(storageKey, blobs);
  const found = new Map<string, { oid: string; size: number; path: string }>();
  for (const b of blobs) {
    const p = pointers.get(b.oid);
    if (p && !found.has(p.oid)) found.set(p.oid, { oid: p.oid, size: p.size, path: b.path });
  }
  return [...found.values()];
}

type Action = { href: string; header?: Record<string, string> };
type BatchAnswer = { oid: string; size: number; actions?: { download?: Action }; error?: { code: number; message: string } };

/** Records that `repoId` holds the object, as an upload does (routes/lfs.ts). */
async function link(repoId: string, oid: string, size: number): Promise<void> {
  const exists = (err: unknown) => {
    if ((err as { code?: string }).code !== "P2002") throw err;
  };
  await prisma.lfsObject.upsert({ where: { oid }, create: { oid, size: BigInt(size) }, update: { orphanedAt: null } }).catch(exists);
  await prisma.repoLfsObject.upsert({ where: { repoId_oid: { repoId, oid } }, create: { repoId, oid }, update: {} }).catch(exists);
}

/**
 * Fetch the repository's LFS objects from GitHub. `token` is the one the git
 * fetch used (the person's), or the server's for a public repository; it goes
 * to GitHub's batch API only, never to the download links it hands out, which
 * carry their own headers. Never throws for GitHub's or the network's
 * failures: they come back as "failed" misses.
 */
export async function importLfsObjects(
  repo: { id: string; storageKey: string },
  source: { owner: string; name: string },
  token: string | null,
  opts: LfsImportOptions = {},
): Promise<LfsImportOutcome> {
  const owner = await prisma.repo.findUnique({ where: { id: repo.id }, select: { ownerId: true, orgId: true } });
  const { maxObjectBytes, repoQuotaBytes, quotaBytes } = lfsLimitsFor(owner ?? { ownerId: "" });
  const outcome: LfsImportOutcome = {
    objects: 0,
    fetched: 0,
    held: 0,
    missed: [],
    maxObjectBytes,
    repoQuotaBytes,
    repoUsedBytes: null,
    quotaBytes,
    usedBytes: null,
  };
  if (!lfsEnabled() || !owner) return outcome;

  const pointers = await lfsPointersInRepo(repo.storageKey);
  outcome.objects = pointers.length;

  // What's here already (a retry), what's too large, and what the repository's and owner's caps leave room for.
  const wanted: typeof pointers = [];
  for (const p of pointers) {
    if ((await heldLfsSize(repo.id, p.oid)) === p.size) outcome.held++;
    else if (p.size > maxObjectBytes) outcome.missed.push({ ...p, reason: "over-limit" });
    else wanted.push(p);
  }
  let toFetch = wanted;
  if (wanted.length > 0) {
    const { repoUsed, ownerUsed, over } = await overLfsCaps(
      { id: repo.id, ...owner },
      { repoQuotaBytes, ownerQuotaBytes: quotaBytes },
      wanted,
    );
    outcome.repoUsedBytes = repoUsed;
    if (quotaBytes !== null) outcome.usedBytes = ownerUsed;
    toFetch = wanted.filter((p) => !over.has(p.oid));
    for (const p of wanted) {
      const cap = over.get(p.oid);
      if (cap) outcome.missed.push({ ...p, reason: cap === "repo" ? "over-repo-cap" : "over-cap" });
    }
  }
  if (toFetch.length === 0) return outcome;

  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = opts.githubBase ?? "https://github.com";
  const secure = new URL(base).protocol === "https:";
  const deadline = Date.now() + (opts.deadlineMs ?? 60 * 60 * 1000);
  const idleMs = opts.idleMs ?? 60_000;
  const auth: Record<string, string> = token ? { Authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` } : {};
  const failed = (p: (typeof pointers)[number]) => outcome.missed.push({ ...p, reason: "failed" });

  /** One object, from GitHub's link to its bytes on disk. */
  const download = async (p: (typeof pointers)[number], action: Action): Promise<void> => {
    let href: URL;
    try {
      href = new URL(action.href);
    } catch {
      return void failed(p);
    }
    if (secure && href.protocol !== "https:") return void failed(p);
    const abort = new AbortController();
    let idle = setTimeout(() => abort.abort(), idleMs);
    try {
      const res = await fetchImpl(href, { headers: { ...(action.header ?? {}) }, signal: abort.signal });
      if (!res.ok || !res.body) return void failed(p);
      const body = Readable.fromWeb(res.body as WebReadableStream<Uint8Array>);
      // A slow download is fine, a stalled one isn't: every chunk resets the timer.
      async function* watched() {
        for await (const chunk of body) {
          clearTimeout(idle);
          idle = setTimeout(() => abort.abort(), idleMs);
          yield chunk as Buffer;
        }
      }
      await claimLfsObject(p.oid);
      await writeLfsObject(p.oid, p.size, Readable.from(watched()));
      await link(repo.id, p.oid, p.size);
      outcome.fetched++;
    } catch (err) {
      // GitHub, the network or the bytes failed: a retry may bring it.
      if (!(err instanceof LfsContentMismatch) && !abort.signal.aborted) opts.log?.(`${p.path}: ${String(err)}`);
      failed(p);
    } finally {
      clearTimeout(idle);
    }
  };

  for (let i = 0; i < toFetch.length; i += BATCH) {
    const chunk = toFetch.slice(i, i + BATCH);
    if (Date.now() > deadline) {
      chunk.forEach(failed);
      continue;
    }
    let answers: BatchAnswer[];
    try {
      const res = await fetchImpl(`${base}/${source.owner}/${source.name}.git/info/lfs/objects/batch`, {
        method: "POST",
        headers: { Accept: LFS_JSON, "Content-Type": LFS_JSON, ...auth },
        body: JSON.stringify({ operation: "download", transfers: ["basic"], objects: chunk.map(({ oid, size }) => ({ oid, size })), hash_algo: "sha256" }),
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
      answers = ((await res.json()) as { objects?: BatchAnswer[] }).objects ?? [];
    } catch {
      chunk.forEach(failed);
      continue;
    }
    const byOid = new Map(answers.map((a) => [a.oid, a]));
    const queue = chunk.slice();
    const worker = async () => {
      for (let p = queue.shift(); p; p = queue.shift()) {
        const answer = byOid.get(p.oid);
        if (Date.now() > deadline) failed(p);
        else if (answer?.error?.code === 404 || answer?.error?.code === 410) outcome.missed.push({ ...p, reason: "not-on-github" });
        else if (!answer?.actions?.download) failed(p);
        else await download(p, answer.actions.download);
      }
    };
    await Promise.all(Array.from({ length: opts.concurrency ?? 4 }, worker));
  }
  return outcome;
}

/** What didn't come over, for the person: counts by reason, with a few paths each. Null when everything did. */
export function describeLfsMisses(outcome: LfsImportOutcome, reasons: LfsImportMiss["reason"][]): string | null {
  const misses = outcome.missed.filter((m) => reasons.includes(m.reason));
  if (misses.length === 0) return null;
  const paths = (list: LfsImportMiss[]) => {
    const shown = list.slice(0, 3).map((m) => m.path || m.oid.slice(0, 12)).join(", ");
    return list.length > 3 ? `${shown} and ${list.length - 3} more` : shown;
  };
  const parts: string[] = [];
  const of = (reason: LfsImportMiss["reason"]) => misses.filter((m) => m.reason === reason);
  const n = (list: LfsImportMiss[]) => (list.length === 1 ? "1 is" : `${list.length} are`);
  const overLimit = of("over-limit");
  if (overLimit.length) parts.push(`${n(overLimit)} over this server's limit of ${formatBytes(outcome.maxObjectBytes)} per file (${paths(overLimit)})`);
  const overRepoCap = of("over-repo-cap");
  if (overRepoCap.length) {
    parts.push(`${n(overRepoCap)} more than the repository's Git LFS storage limit of ${formatBytes(outcome.repoQuotaBytes)} leaves room for (${formatBytes(outcome.repoUsedBytes ?? 0)} used; ${paths(overRepoCap)})`);
  }
  const overCap = of("over-cap");
  if (overCap.length && outcome.quotaBytes !== null) {
    parts.push(`${n(overCap)} more than the owner's Git LFS storage limit of ${formatBytes(outcome.quotaBytes)} leaves room for (${formatBytes(outcome.usedBytes ?? 0)} used; ${paths(overCap)})`);
  }
  const notOnGithub = of("not-on-github");
  if (notOnGithub.length) parts.push(`${notOnGithub.length === 1 ? "1 isn't" : `${notOnGithub.length} aren't`} on GitHub either (${paths(notOnGithub)})`);
  const failedList = of("failed");
  if (failedList.length) parts.push(`${failedList.length === 1 ? "1" : failedList.length} couldn't be fetched (${paths(failedList)})`);
  const total = misses.length;
  return `${total} of the ${outcome.objects} Git LFS files didn't come over: ${parts.join("; ")}.`;
}
