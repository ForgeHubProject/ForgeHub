import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { bareRepoPathFromKey } from "./git-storage.js";
import { branchExists, setDefaultBranch } from "./git-utils.js";
import { runPostReceiveEffects } from "./git-push-shared.js";
import { prisma } from "./prisma.js";
import { describeLfsMisses, importLfsObjects, type LfsImportOutcome } from "./lfs/import.js";
import { decryptSecret, encryptSecret } from "./two-factor.js";
import { handleSchema, isGithubAvatarUrl, isWebAddress, topicSchema } from "./validation.js";

const execFile = promisify(execFileCb);

// Import a GitHub repository (#289), phase 1: branches, tags, default branch, description, topics.
// A public one with the server's own token, if any; a private one only with the person's (#319).

/** Checked against GitHub's `size` (KB) before downloading: GitHub asks repositories to stay under 1 GB (#289). */
export const MAX_IMPORT_KB = 1024 * 1024;

/** A fetch running longer is stopped, so an import never stays "importing" for good (#289). */
const FETCH_TIMEOUT_MS = 30 * 60 * 1000;

/** An import refused before it starts: the HTTP status to answer and a message for the person. */
export class ImportError extends Error {
  /** When the server's hourly GitHub requests are used up: when they come back. */
  constructor(readonly status: number, message: string, readonly resetAt: Date | null = null) {
    super(message);
  }
}

/** GitHub's repository-name characters. */
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** `https://github.com/<owner>/<name>[.git][/]` or `<owner>/<name>`; only the validated parts ever reach git (#289). */
export function parseGithubRepo(input: string): { owner: string; name: string } | null {
  const m = /^(?:https:\/\/github\.com\/)?([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(input.trim());
  if (!m) return null;
  const [, owner, name] = m as unknown as [string, string, string];
  if (!handleSchema.safeParse(owner).success) return null;
  if (!REPO_NAME.test(name) || name === "." || name === "..") return null;
  return { owner, name };
}

/** What an import takes from GitHub's API. */
export type GithubRepo = {
  owner: string;
  name: string;
  description: string | null;
  topics: string[];
  defaultBranch: string | null;
  /** Archived on GitHub: it comes over archived, once its import is in. */
  archived: boolean;
  /** Private on GitHub: only ever read with the person's own token, and private here too (#319). */
  private: boolean;
};

/**
 * The server's optional GitHub token. GitHub's API allows 60 requests an hour per server address
 * without one, 5,000 with one; each import or retry asks once. Only API requests carry it, the
 * git fetch never does, and never once a person gave their own token for an import (#319).
 */
export function githubToken(): string | null {
  return process.env["FORGEHUB_GITHUB_TOKEN"]?.trim() || null;
}

/** "Try again in 12 minutes", from GitHub's `x-ratelimit-reset` (seconds since the epoch). */
function tryAgain(reset: string | null): string {
  const ms = Number(reset) * 1000 - Date.now();
  if (!reset || !Number.isFinite(ms)) return "Try again later.";
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return `Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

/**
 * A GET to GitHub's API with `token`, if any. A redirect is followed only while it stays on
 * api.github.com (a renamed repository answers with one): the token is never carried elsewhere (#319).
 */
export async function githubFetch(path: string, token: string | null, timeoutMs: number): Promise<Response> {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ForgeHub",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const signal = AbortSignal.timeout(timeoutMs);
  let at = new URL(`https://api.github.com${path}`);
  for (let hops = 0; ; hops++) {
    const res = await fetch(at, { headers, redirect: "manual", signal });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) return res;
    at = new URL(location, at);
    if (at.origin !== "https://api.github.com" || hops >= 3) throw new Error("GitHub redirected elsewhere");
  }
}

/**
 * One request to GitHub's API: with the person's token when they gave one (#319), else as this
 * server, with its token when it has one. Throws {@link ImportError} for anything but an answer to read.
 */
async function githubApi(path: string, notFound: ImportError, own: string | null = null): Promise<unknown> {
  const token = own ?? githubToken();
  let res: Response;
  try {
    res = await githubFetch(path, token, 15_000);
  } catch {
    throw new ImportError(502, "Could not reach GitHub. Try again later.");
  }
  // Asked without a token, GitHub answers a private repository with 404 too.
  if (res.status === 404) throw notFound;
  if (!res.ok) {
    if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") {
      const limit = (Number(res.headers.get("x-ratelimit-limit")) || (token ? 5000 : 60)).toLocaleString("en-US");
      const reset = res.headers.get("x-ratelimit-reset");
      const resetAt = Number.isFinite(Number(reset)) && reset ? new Date(Number(reset) * 1000) : new Date(Date.now() + 60 * 60_000);
      throw new ImportError(
        503,
        own
          ? `Your GitHub token has used up its ${limit} requests for the hour. ${tryAgain(reset)}`
          : `This server has used up its ${limit} GitHub requests for the hour. ${tryAgain(reset)}`,
        resetAt,
      );
    }
    // A revoked or expired token fails every import, public repositories included.
    if (res.status === 401 && own) {
      throw new ImportError(400, "GitHub refused your token. It may have expired or been revoked: give a new one.");
    }
    if (res.status === 401 && token) {
      throw new ImportError(502, "GitHub refused this server's token. Ask the server's administrator to replace it.");
    }
    throw new ImportError(502, `GitHub answered ${res.status}. Try again later.`);
  }
  return res.json().catch(() => null);
}

/**
 * A repository's metadata; throws {@link ImportError} for what can't be imported (#289). A private
 * one only with the person's own token, which must be able to pull it (#319).
 */
export async function fetchGithubRepo(owner: string, name: string, token: string | null = null): Promise<GithubRepo> {
  const where = `github.com/${owner}/${name}`;
  const notPublic = token
    ? new ImportError(404, `Your GitHub token can't read a repository at ${where}.`)
    : new ImportError(404, `There is no public repository at ${where}. To import a private one, give a GitHub token that can read it.`);
  const body = (await githubApi(`/repos/${owner}/${name}`, notPublic, token)) as {
    full_name?: unknown; private?: unknown; size?: unknown; description?: unknown; topics?: unknown; default_branch?: unknown;
    archived?: unknown; permissions?: { pull?: unknown } | null;
  } | null;
  // A private repository the server's token can see answers 200 too: refused unless the person's token may pull it.
  if (body?.private !== false && !(token && body?.private === true && body.permissions?.pull === true)) throw notPublic;
  const canonical = parseGithubRepo(String(body.full_name ?? ""));
  if (!canonical || typeof body.size !== "number") throw new ImportError(502, "GitHub sent an unexpected answer. Try again later.");
  if (body.size > MAX_IMPORT_KB) {
    throw new ImportError(413, `${where} is ${Math.round(body.size / 1024)} MB; repositories up to 1 GB can be imported.`);
  }
  return {
    // The current name: a renamed repository is fetched where it now lives, no redirect needed.
    ...canonical,
    description: typeof body.description === "string" ? body.description.trim().slice(0, 2000) || null : null,
    topics: (Array.isArray(body.topics) ? body.topics : [])
      .filter((t): t is string => topicSchema.safeParse(t).success)
      .slice(0, 20),
    defaultBranch: typeof body.default_branch === "string" ? body.default_branch : null,
    archived: body.archived === true,
    private: body.private === true,
  };
}

/**
 * A private source comes over only with the person's own token, into a repository that is
 * private here; anything else stops the import (#319). Null when it may go on.
 */
export function privateRefusal(source: { owner: string; name: string; private: boolean }, token: string | null, visibility: string): ImportError | null {
  if (!source.private || (token && visibility === "PRIVATE")) return null;
  const where = `github.com/${source.owner}/${source.name}`;
  return new ImportError(
    409,
    visibility === "PRIVATE"
      ? `${where} is private on GitHub. Retry with a GitHub token that can read it.`
      : `${where} is private on GitHub and this repository is public. Make it private, then retry with a GitHub token that can read it.`,
  );
}

/** HKDF info for the key a person's GitHub token is stored under: its own, never the TOTP one (#319). */
const TOKEN_KEY = "forgehub github import token";

/** A person's GitHub token, as stored for their import: AES-256-GCM. */
export function sealImportToken(token: string): string {
  return encryptSecret(Buffer.from(token, "utf8"), TOKEN_KEY);
}

/** Keep the token a person gave for a repository's import while it runs (#319); `db` may be a transaction. */
export async function keepImportToken(
  repoId: string, token: string, db: Pick<typeof prisma, "githubImportToken"> = prisma,
): Promise<void> {
  const sealed = sealImportToken(token);
  await db.githubImportToken.upsert({ where: { repoId }, create: { repoId, token: sealed }, update: { token: sealed } });
}

/**
 * The token a person gave for a repository's import, or null when none was given (the server's
 * own then, for a public repository only). One that can't be read any more (JWT_SECRET changed)
 * is deleted and stops the import with {@link ImportError}: never the server's token instead (#319).
 */
export async function importTokenFor(repoId: string): Promise<string | null> {
  const row = await prisma.githubImportToken.findUnique({ where: { repoId }, select: { token: true } });
  if (!row) return null;
  const token = decryptSecret(row.token, TOKEN_KEY)?.toString("utf8");
  if (token) return token;
  await dropImportToken(repoId);
  throw new ImportError(409, "The GitHub token given for this import can't be read any more. Retry and give your token again.");
}

/** The import ended, or stopped for a person to retry: its token goes. Never throws (#319). */
export async function dropImportToken(repoId: string): Promise<void> {
  await prisma.githubImportToken.deleteMany({ where: { repoId } }).catch(() => {});
}

/** An organization's repositories are listed up to this many pages of 100 (#308). */
export const MAX_ORG_REPO_PAGES = 10;

/** `https://github.com/<org>[/]` or `<org>` (#308). */
export function parseGithubOrg(input: string): string | null {
  const m = /^(?:https:\/\/github\.com\/)?([^/]+?)\/?$/.exec(input.trim());
  return m && handleSchema.safeParse(m[1]).success ? m[1]! : null;
}

/** A repository in an organization's list, as the person picks which to bring (#308). Private ones only with the person's token (#319). */
export type GithubOrgRepo = { name: string; description: string | null; sizeKb: number; fork: boolean; archived: boolean; private: boolean };

/** What an organization import takes from GitHub's API (#308). */
export type GithubOrg = {
  login: string;
  displayName: string | null;
  description: string | null;
  /** Its profile, for a new organization made from it: website (http/https), location, avatar. */
  website: string | null;
  location: string | null;
  avatarUrl: string | null;
  repos: GithubOrgRepo[];
  /** More than {@link MAX_ORG_REPO_PAGES} pages: the rest aren't listed. */
  truncated: boolean;
};

const unexpected = () => new ImportError(502, "GitHub sent an unexpected answer. Try again later.");
const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) || null : null);

/**
 * A GitHub organization and its public repositories (#308), and with the person's token the
 * private ones it can pull too (#319): one request for the organization and one per 100
 * repositories. Throws {@link ImportError}.
 */
export async function fetchGithubOrg(login: string, token: string | null = null): Promise<GithubOrg> {
  const notFound = new ImportError(404, `There is no GitHub organization named ${login}.`);
  const org = (await githubApi(`/orgs/${login}`, notFound, token)) as {
    login?: unknown; name?: unknown; description?: unknown; blog?: unknown; location?: unknown; avatar_url?: unknown;
  } | null;
  if (typeof org?.login !== "string" || !handleSchema.safeParse(org.login).success) throw unexpected();
  const repos: GithubOrgRepo[] = [];
  let truncated = false;
  for (let page = 1; ; page++) {
    const list = await githubApi(`/orgs/${org.login}/repos?type=${token ? "all" : "public"}&sort=full_name&per_page=100&page=${page}`, notFound, token);
    if (!Array.isArray(list)) throw unexpected();
    for (const r of list as Array<Record<string, unknown> | null>) {
      // A private repository the server's token sees is never offered; one the person's token can pull is.
      const pull = (r?.permissions as { pull?: unknown } | null | undefined)?.pull === true;
      if (typeof r?.private !== "boolean" || (r.private && !(token && pull))) continue;
      if (typeof r.name !== "string" || !REPO_NAME.test(r.name) || typeof r.size !== "number") continue;
      repos.push({
        name: r.name,
        description: text(r.description, 2000),
        sizeKb: r.size,
        fork: r.fork === true,
        archived: r.archived === true,
        private: r.private,
      });
    }
    if (list.length < 100) break;
    if (page === MAX_ORG_REPO_PAGES) {
      truncated = true;
      break;
    }
  }
  return {
    login: org.login,
    displayName: text(org.name, 120),
    description: text(org.description, 2000),
    website: githubWebsite(org.blog),
    location: text(org.location, 120),
    avatarUrl: typeof org.avatar_url === "string" && isGithubAvatarUrl(org.avatar_url) ? org.avatar_url : null,
    repos,
    truncated,
  };
}

/** GitHub's "blog" field, often written without a scheme: a web address, or null. */
function githubWebsite(blog: unknown): string | null {
  const raw = text(blog, 255);
  if (!raw) return null;
  const url = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  return isWebAddress(url) && url.length <= 255 ? url : null;
}


/** git doesn't read it, but nothing git starts gets the server's token either. */
function withoutGithubToken(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { FORGEHUB_GITHUB_TOKEN: _token, ...rest } = env;
  return rest;
}

/**
 * A fetch from GitHub: no redirects, https only, never interactive. No credentials but the
 * person's own token, when they gave one (#319).
 */
async function fetchRefs(
  storageKey: string, source: { owner: string; name: string }, flags: string[], refspecs: string[], token: string | null,
): Promise<void> {
  const dir = bareRepoPathFromKey(storageKey);
  await execFile(
    "git",
    [
      "--git-dir", dir,
      // None of the server's credentials are ever offered.
      "-c", "credential.helper=",
      "-c", "http.followRedirects=false",
      "fetch", ...flags, "--no-tags", "--quiet", "--",
      `https://github.com/${source.owner}/${source.name}.git`,
      ...refspecs,
    ],
    {
      cwd: dir,
      timeout: FETCH_TIMEOUT_MS,
      env: {
        ...withoutGithubToken(process.env), GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_ALLOW_PROTOCOL: "https",
        // The person's token reaches git through its environment, as a header for github.com only:
        // never on its command line (other processes read that), in the URL, .git/config or its
        // messages (#319). The count is set, so an inherited GIT_CONFIG_COUNT can't shift the keys.
        ...(token && {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
        }),
      },
    },
  );
}

/** Branches and tags only, atomic and never forced: all refs land or none, and none already there moves (#289). */
async function fetchFromGithub(storageKey: string, source: { owner: string; name: string }, token: string | null): Promise<void> {
  await fetchRefs(storageKey, source, ["--atomic"], ["refs/heads/*:refs/heads/*", "refs/tags/*:refs/tags/*"], token);
}

/**
 * Every pull request's head, as GitHub keeps it, into refs/pull/<n>/head (#289, phase 3):
 * the commits of pull requests from forks or with deleted branches live nowhere else.
 * Forced, since a pull request's head moves when it's pushed to; ForgeHub keeps none of
 * its own refs there.
 */
export async function fetchPullHeads(storageKey: string, source: { owner: string; name: string }, token: string | null = null): Promise<void> {
  await fetchRefs(storageKey, source, [], ["+refs/pull/*/head:refs/pull/*/head"], token);
}

/** The import stopped: recorded for the repository's page to offer Retry, and its token dropped. */
async function failImport(repoId: string, importError: string): Promise<void> {
  await prisma.repo
    .update({ where: { id: repoId }, data: { importStatus: "failed", importError } })
    .catch(() => {}); // deleted meanwhile
  await dropImportToken(repoId);
}

/**
 * The background job, with the person's token when they gave one (#319); never throws, a
 * failure is recorded for the repository's page to offer Retry (#289), and drops the token.
 */
export async function runGithubImport(
  app: FastifyInstance,
  repo: { id: string; storageKey: string },
  actorId: string,
  source: GithubRepo,
  token: string | null = null,
): Promise<void> {
  const from = `github.com/${source.owner}/${source.name}`;
  try {
    await fetchFromGithub(repo.storageKey, source, token);
    if (source.defaultBranch && (await branchExists(repo.storageKey, source.defaultBranch))) {
      await setDefaultBranch(repo.storageKey, source.defaultBranch);
    }
  } catch (err) {
    app.log.error({ err }, `importing ${from} failed`);
    // git's own message names server paths, so the person gets a plain one.
    const importError = ((err as { killed?: boolean }).killed
      ? `Fetching ${from} took longer than 30 minutes.`
      : `Could not fetch ${from}. It may have been deleted, made private, or changed during the import.`)
      + (token ? " Retry and give your GitHub token again." : "");
    await failImport(repo.id, importError);
    return;
  }
  // Its Git LFS objects (#341): after the history, before what a push runs, so
  // ingestion reads the files and not their pointers. The person's token, or
  // the server's for a public repository, as GitHub's API is asked.
  let lfs: LfsImportOutcome;
  try {
    lfs = await importLfsObjects(repo, source, token ?? (source.private ? null : githubToken()), {
      log: (message) => app.log.warn(`importing ${from}, Git LFS: ${message}`),
    });
  } catch (err) {
    app.log.error({ err }, `importing the Git LFS files of ${from} failed`);
    await failImport(repo.id, `Could not bring the Git LFS files of ${from} over.` + (token ? " Retry and give your GitHub token again." : " Retry to try again."));
    return;
  }
  // A fetch that failed or was cut short: a retry brings the rest (what's here is kept).
  const unfetched = describeLfsMisses(lfs, ["failed"]);
  if (unfetched) {
    await failImport(repo.id, `${unfetched} Retry to fetch the rest.` + (token ? " Give your GitHub token again." : ""));
    return;
  }
  try {
    await prisma.repo.update({
      where: { id: repo.id },
      // Files a retry can't bring (over a limit, missing on GitHub) are a note, not a failure.
      data: { importStatus: null, importError: null, importNotice: describeLfsMisses(lfs, ["over-limit", "over-repo-cap", "over-cap", "not-on-github"]) },
    });
    // The first refs count as a push: ingestion, formats, activity, webhooks, CI.
    await runPostReceiveEffects(app, repo, actorId, bareRepoPathFromKey(repo.storageKey), new Map());
    // Archived on GitHub: read-only here too, now its history is in. Its issues
    // still come over: that job writes directly, and its Retry is let through
    // the archived guard.
    if (source.archived) {
      await prisma.repo.updateMany({ where: { id: repo.id, archivedAt: null }, data: { archivedAt: new Date() } });
    }
  } catch (err) {
    app.log.error({ err }, `finishing the import of ${from} failed`);
  }
}

/**
 * A restart ends any running fetch: mark its import failed so it can be retried, as ci/boot.ts
 * does for runs (#289). Then drop the token of every import that ended or stopped, those included,
 * and any a crash left behind between the two writes (#319).
 */
export async function failInterruptedImports(): Promise<number> {
  const { count } = await prisma.repo.updateMany({
    where: { importStatus: "importing" },
    data: { importStatus: "failed", importError: "The server restarted during the import." },
  });
  await prisma.githubImportToken.deleteMany({
    where: {
      repo: {
        OR: [
          { importStatus: "failed" },
          { importStatus: null, issueImport: { is: null } },
          { importStatus: null, issueImport: { OR: [{ stage: "done" }, { error: { not: null } }] } },
        ],
      },
    },
  });
  return count;
}
