import type {
  BlameHunk, BranchInfo, BranchProtection, BranchProtectionRules, CheckSummary, CommitDetail,
  CommitInfo, Composition, Contributions, Contributors, DeployKey, Design, DesignCompareResult,
  DesignVersion, DiffChange, FeedPage, FileDiff, ForkSummary, Issue, IssueComment,
  Label, Milestone, Notification, OrgProfile, OrgRole, Organization, PersonCard, ExploreRepo, ActivityMonth, SavedReply, RefActivity, RepoInsights, NotificationPrefs, NotificationReasonKey, BlockedUser, InboxView, InboxReason, InboxAction, PRFileEntry, PatScope,
  PersonalAccessToken, ProjectColumn, ProjectDetail, ProjectItem, ProjectSubjectType,
  ProjectSummary, ProtectedTag, PublicProfile, PullRequest, ReactionEmoji, ReactionState,
  RefCompareResult, Release, ReleaseAsset, Repo, RepoSocial, RepoTemplates, RequestedReviewer,
  Review, ReviewComment, ReviewCommentPosition, SSHKey, SavedFilter,
  SessionInfo, SyncForkResult, Team, TimelineEvent,
  TreeCommits, TreeEntry, User, WatchLevel, Webhook, WebhookDelivery, WebhookEvent, WorkflowRun,
  GpgKey, EmailAddress, SecurityEvent,
} from "./types";
import { signInPath } from "./lib/guest";

/**
 * An error carrying the HTTP status of a failed API response, so callers can
 * distinguish "not found / not supported" (404) from a genuine failure
 * (500, network). Extends Error, so existing `instanceof Error` / `.message`
 * handling keeps working unchanged.
 */
export class ApiError extends Error {
  readonly status: number;
  /** Per-field messages from a zod 400 (`details.fieldErrors`), when the server sent them. */
  readonly fieldErrors?: Record<string, string[]>;
  /** Names the server refused, when it said which (#308). */
  readonly taken?: string[];
  constructor(status: number, message: string, fieldErrors?: Record<string, string[]>, taken?: string[]) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.fieldErrors = fieldErrors;
    this.taken = taken;
  }
}

/**
 * True when a semantic-diff request failed because the format is genuinely
 * unsupported — a 404 from /filediff (no official handler exists for the
 * extension at all). Such files should fall back to their base text/binary
 * viewer rather than show an error. The fixable "official handler exists but
 * the repo hasn't opted in" case is NOT a 404 — it answers 200 with a
 * FormatNotEnabled payload (#73). Any other failure is genuine.
 */
export function isFormatNotSupported(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404;
}

/**
 * The 200 payload /filediff answers when an official FHR handler EXISTS for the
 * file's extension but the repo hasn't opted it into .forge/formats at this
 * commit (issue #73). Not an error — a fixable state the view renders as an
 * actionable card with the hint commands (`forge formats add/ignore <ext>`).
 */
export type FormatNotEnabled = {
  status: "format-not-enabled";
  path: string;
  ext: string;
  message: string;
  hint: string[];
};

/**
 * Discriminate a /filediff answer: true for the "official handler exists but
 * the repo hasn't opted the format in" payload, false for a real diff.
 */
export function isFormatNotEnabled(res: SemanticFileDiff | FormatNotEnabled): res is FormatNotEnabled {
  return (res as FormatNotEnabled).status === "format-not-enabled";
}

/** Result of GET /repos/:h/:n/filediff — a format-aware diff for one file blob pair. */
export type SemanticFileDiff = {
  version: string;
  format: string;
  handlerId: string;
  path: string;
  changes: DiffChange[];
  // The commit SHAs the diff was computed from, so a client renderer (e.g. the
  // gltf-scene 3D viewport) can fetch the raw blobs to build geometry. baseSha
  // is null for an added file / root commit.
  baseSha: string | null;
  headSha: string;
  // The handler's preview media type (FHR SPEC §7 `preview`), when it has one:
  // its renderer draws /preview of each side instead of the raw blobs.
  preview?: string;
};

/** `&basePath=` for a renamed file's pre-rename path; empty when it is the same path. */
function basePathParam(filePath: string, basePath?: string): string {
  return basePath && basePath !== filePath ? `&basePath=${encodeURIComponent(basePath)}` : "";
}

/** The commit a diff is against, when it isn't the head commit's parent (a PR's merge base). */
function baseParam(base?: string): string {
  return base ? `&base=${encodeURIComponent(base)}` : "";
}

/**
 * Compute a semantic diff for one file at a commit, against `base` when given
 * (a PR's merge base) and otherwise the commit's first parent. May resolve to a FormatNotEnabled payload instead of a diff — see
 * isFormatNotEnabled — when the repo hasn't opted the (official) format in.
 */
export async function getFileSemanticDiff(
  token: string | null,
  handle: string,
  repoName: string,
  filePath: string,
  sha: string,
  basePath?: string,
  base?: string,
): Promise<SemanticFileDiff | FormatNotEnabled> {
  return req(
    `/repos/${handle}/${repoName}/filediff?path=${encodeURIComponent(filePath)}&sha=${encodeURIComponent(sha)}${basePathParam(filePath, basePath)}${baseParam(base)}`,
    { token: token ?? undefined },
  );
}

/**
 * Result of GET /repos/:h/:n/filediff-meta — everything the compute-tier UI
 * needs WITHOUT the server computing a diff (issue #66 P4): blob SHAs + sizes
 * (honest Tier-B download costs, the Tier-L forge command), whether a wasm
 * build exists (Tier-B capability detection), and the manifest's current build
 * vs. the repo's `.forge/handlers` pin (surfacing build skew loudly).
 */
export type FileDiffMeta = {
  handlerId: string;
  path: string;
  baseSha: string | null;
  headSha: string;
  /** Exact blob byte counts — what Tier B would download. Null when absent. */
  baseSize: number | null;
  headSize: number | null;
  wasmAvailable: boolean;
  /** The build the server executes (manifest-stamped), null if unstamped. */
  officialBuild: string | null;
  /** The repo's `.forge/handlers` pin for this handler, null when unpinned. */
  pinnedBuild: string | null;
  /**
   * The largest file, per side, each tier takes for this handler (FHR#74).
   * Absent from a server older than per-handler limits.
   */
  serverMaxBytes?: number;
  browserMaxBytes?: number;
};

/** Compute-tier metadata for one file at a commit (no diff is computed). */
export async function getFileDiffMeta(
  token: string | null,
  handle: string,
  repoName: string,
  filePath: string,
  sha: string,
  basePath?: string,
  base?: string,
): Promise<FileDiffMeta> {
  return req(
    `/repos/${handle}/${repoName}/filediff-meta?path=${encodeURIComponent(filePath)}&sha=${encodeURIComponent(sha)}${basePathParam(filePath, basePath)}${baseParam(base)}`,
    { token: token ?? undefined },
  );
}

/**
 * The public FHR format manifest mirrored by the API: maps a lowercase extension
 * WITH its leading dot (e.g. ".gltf") to the handler id that serves it. No auth
 * required. May 503 while the API has never fetched a manifest — callers degrade
 * gracefully (render base viewers) rather than surface the error. ForgeHub holds
 * no per-format list of its own; this endpoint is the sole source of truth for
 * which extensions have semantic support.
 */
export async function getFhrFormats(): Promise<Record<string, string>> {
  const { formats } = await req<{ formats: Record<string, string> }>("/fhr/formats");
  return formats ?? {};
}

/**
 * Each handler's current build from the same manifest projection (handler id →
 * build; an unstamped handler is absent). A renderer bundle is loaded with its
 * build in the URL so a new build is never answered from the browser's cache.
 */
export async function getFhrBuilds(): Promise<Record<string, string>> {
  const { builds } = await req<{ builds?: Record<string, string> }>("/fhr/formats");
  return builds ?? {};
}

/**
 * Fetch the raw bytes of a file at a commit as a Blob (auth-aware).
 * Used by client renderers that need the actual file — the gltf-scene 3D
 * viewport fetches the head/base blobs to build its mesh. The caller wraps the
 * result in an object URL and hands *that* to the renderer, because the renderer
 * fetch()es the url without an Authorization header (SPEC-RENDERING blobs).
 */
export async function fetchRawBlob(
  token: string | null,
  handle: string,
  repoName: string,
  filePath: string,
  sha: string,
): Promise<Blob> {
  const res = await fetch(
    `${BASE}/repos/${handle}/${repoName}/rawblob?path=${encodeURIComponent(filePath)}&sha=${encodeURIComponent(sha)}`,
    { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) } },
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      details?: { fieldErrors?: Record<string, string[]> };
      taken?: unknown;
    };
    const taken = Array.isArray(body.taken) ? body.taken.filter((n): n is string => typeof n === "string") : undefined;
    throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`, body.details?.fieldErrors, taken);
  }
  return res.blob();
}

/**
 * A handler's preview of one file at a commit (FHR SPEC §7) — for a format the
 * browser cannot draw from its own bytes, what its renderer draws instead.
 * Resolves `{ kind: "none", handlerId }` when the file's handler has no preview
 * (the API's `code: "no-preview"`), so a caller can stop asking for that
 * handler; any other failure throws.
 */
export async function fetchPreview(
  token: string | null,
  handle: string,
  repoName: string,
  filePath: string,
  sha: string,
): Promise<{ kind: "ok"; blob: Blob } | { kind: "none"; handlerId: string | null }> {
  const res = await fetch(
    `${BASE}/repos/${handle}/${repoName}/preview?path=${encodeURIComponent(filePath)}&sha=${encodeURIComponent(sha)}`,
    { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) } },
  );
  if (res.ok) return { kind: "ok", blob: await res.blob() };
  const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string; handlerId?: string | null };
  if (res.status === 404 && body.code === "no-preview") return { kind: "none", handlerId: body.handlerId ?? null };
  throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`);
}

/** A manifest format a 3D handler can read and/or write (FHR SPEC §7 `import` / `export`). */
export type ConvertFormat = { ext: string; handlerId: string; canImport: boolean; canExport: boolean };

/** What the server can convert between (`GET /convert/formats`). */
export async function fetchConvertFormats(): Promise<ConvertFormat[]> {
  const res = await fetch(`${BASE}/convert/formats`);
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  const body = (await res.json()) as { formats?: ConvertFormat[] };
  return body.formats ?? [];
}

/**
 * One file at a commit converted to another 3D format (`GET .../convert`), as
 * bytes to save. Failures carry the server's reason: which side refused, and
 * why, so the toast can say "the target format cannot hold this".
 */
export async function fetchConverted(
  token: string | null,
  handle: string,
  repoName: string,
  filePath: string,
  sha: string,
  to: string,
): Promise<Blob> {
  const res = await fetch(
    `${BASE}/repos/${handle}/${repoName}/convert?path=${encodeURIComponent(filePath)}&sha=${encodeURIComponent(sha)}&to=${encodeURIComponent(to)}`,
    { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) } },
  );
  if (res.ok) return res.blob();
  const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
  throw new ApiError(res.status, [body.error ?? `HTTP ${res.status}`, body.message].filter(Boolean).join(": "));
}

export const API_BASE = import.meta.env.VITE_API_URL ?? "http://localhost:3001";
const BASE = API_BASE;

async function req<T>(
  path: string,
  opts: RequestInit & { token?: string } = {},
): Promise<T> {
  const { token, ...rest } = opts;
  // A signed-out visitor (an empty token) trying to change something — star,
  // comment, fork — goes to sign in and comes back here, like GitHub.
  if ("token" in opts && !token && rest.method && rest.method !== "GET") {
    window.location.assign(signInPath());
    throw new ApiError(401, "Sign in to continue");
  }
  const res = await fetch(`${BASE}${path}`, {
    ...rest,
    headers: {
      ...(rest.body != null ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(rest.headers ?? {}),
    },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      details?: { fieldErrors?: Record<string, string[]> };
    };
    throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`, body.details?.fieldErrors);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

/** A session, or for a two-factor account (#258) a challenge for {@link loginTwoFactor}. */
export type LoginResult = { token: string; user: User } | { twoFactorRequired: true; challenge: string };

export async function login(email: string, password: string): Promise<LoginResult> {
  return req("/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
}

/** The second sign-in step (#258): a code from the authenticator app, or a recovery code. */
export async function loginTwoFactor(challenge: string, code: string): Promise<{ token: string; user: User }> {
  return req("/auth/login/2fa", { method: "POST", body: JSON.stringify({ challenge, code }) });
}

/** Change your password (#258); every other session is signed out. */
export async function changePassword(token: string, currentPassword: string, newPassword: string): Promise<void> {
  return req("/users/me/password", { method: "POST", token, body: JSON.stringify({ currentPassword, newPassword }) });
}

export async function getTwoFactor(token: string): Promise<{ enabled: boolean; recoveryCodesLeft: number }> {
  return req("/users/me/two-factor", { token });
}

/** A new authenticator secret (#258), used once /enable confirms a code from it. */
export async function setupTwoFactor(token: string): Promise<{ secret: string; uri: string }> {
  return req("/users/me/two-factor/setup", { method: "POST", token });
}

export async function enableTwoFactor(token: string, password: string, code: string): Promise<{ recoveryCodes: string[] }> {
  return req("/users/me/two-factor/enable", { method: "POST", token, body: JSON.stringify({ password, code }) });
}

export async function regenerateRecoveryCodes(token: string, password: string): Promise<{ recoveryCodes: string[] }> {
  return req("/users/me/two-factor/recovery-codes", { method: "POST", token, body: JSON.stringify({ password }) });
}

export async function disableTwoFactor(token: string, password: string): Promise<void> {
  return req("/users/me/two-factor", { method: "DELETE", token, body: JSON.stringify({ password }) });
}

export async function getPublicProfile(token: string | null, handle: string): Promise<PublicProfile> {
  return req(`/users/${handle}`, { token: token ?? undefined });
}

export async function updateMyProfile(
  token: string,
  patch: {
    displayName?: string; bio?: string; location?: string; website?: string;
    /** Profile (#257). */
    pronouns?: string; company?: string; socialLinks?: string[];
    status?: { emoji?: string | null; text?: string | null; expiresAt?: string | null } | null;
    privateProfile?: boolean;
    showEmail?: boolean;
    timezone?: string | null;
  },
): Promise<{ user: User }> {
  return req("/users/me", { method: "PATCH", token, body: JSON.stringify(patch) });
}

/** Show or hide your membership of an organization on your profile (#257). */
export async function setOrgMembershipVisibility(token: string, org: string, isPublic: boolean): Promise<{ public: boolean }> {
  return req(`/orgs/${org}/membership/visibility`, { method: "PUT", token, body: JSON.stringify({ public: isPublic }) });
}

/** Notification preferences (#258). */
export async function getNotificationPrefs(token: string): Promise<NotificationPrefs> {
  return req("/user/notification-preferences", { token });
}

export async function setNotificationPrefs(
  token: string,
  patch: { emailNotifications?: boolean; reasons?: Partial<Record<NotificationReasonKey, { web?: boolean; email?: boolean }>> },
): Promise<NotificationPrefs> {
  return req("/user/notification-preferences", { method: "PUT", token, body: JSON.stringify(patch) });
}

/** Saved replies (#258). */
export async function listSavedReplies(token: string): Promise<{ replies: SavedReply[] }> {
  return req("/user/replies", { token });
}

export async function createSavedReply(token: string, title: string, body: string): Promise<SavedReply> {
  return req("/user/replies", { method: "POST", token, body: JSON.stringify({ title, body }) });
}

export async function updateSavedReply(token: string, id: string, title: string, body: string): Promise<SavedReply> {
  return req(`/user/replies/${encodeURIComponent(id)}`, { method: "PATCH", token, body: JSON.stringify({ title, body }) });
}

export async function deleteSavedReply(token: string, id: string): Promise<void> {
  return req(`/user/replies/${encodeURIComponent(id)}`, { method: "DELETE", token });
}

/** Blocked users (#258). */
export async function listBlockedUsers(token: string): Promise<{ users: BlockedUser[] }> {
  return req("/user/blocks", { token });
}

export async function setBlocked(token: string, handle: string, blocked: boolean): Promise<{ blocked: boolean }> {
  return req(`/user/blocks/${encodeURIComponent(handle)}`, { method: blocked ? "PUT" : "DELETE", token });
}

/** Change your username (#258); your repositories move with you and their old URLs redirect. */
export async function renameAccount(token: string, handle: string): Promise<{ handle: string }> {
  return req("/users/me/rename", { method: "POST", token, body: JSON.stringify({ handle }) });
}

/** Everything you made here, as JSON (#258). */
export async function exportAccount(token: string): Promise<unknown> {
  return req("/users/me/export", { token });
}

/** Delete your account (#258); what you wrote elsewhere stays, credited to the ghost. */
export async function deleteAccount(token: string, password: string, confirm: string): Promise<void> {
  return req("/users/me", { method: "DELETE", token, body: JSON.stringify({ password, confirm }) });
}

/** Explore (#257): public repositories, popular or recently updated, by format family and topic. */
export async function exploreRepos(
  token: string | null,
  opts: { sort?: "stars" | "updated"; format?: string; topic?: string; page?: number },
): Promise<{ repos: ExploreRepo[]; total: number; hasMore: boolean }> {
  const qs = new URLSearchParams();
  if (opts.sort) qs.set("sort", opts.sort);
  if (opts.format) qs.set("format", opts.format);
  if (opts.topic) qs.set("topic", opts.topic);
  if (opts.page && opts.page > 1) qs.set("page", String(opts.page));
  return req(`/explore/repos${qs.toString() ? `?${qs}` : ""}`, { token: token ?? undefined });
}

export async function exploreTopics(token: string | null): Promise<{ topics: Array<{ topic: string; count: number }> }> {
  return req("/explore/topics", { token: token ?? undefined });
}

export async function exploreFormats(token: string | null): Promise<{ formats: Array<{ id: string; count: number }> }> {
  return req("/explore/formats", { token: token ?? undefined });
}

/** A profile's contribution activity by month (#257); `private` when hidden from the viewer. */
export async function getActivity(
  token: string | null,
  handle: string,
  from?: string,
  to?: string,
): Promise<{ months: ActivityMonth[]; private?: boolean }> {
  const qs = new URLSearchParams();
  if (from) qs.set("from", from);
  if (to) qs.set("to", to);
  return req(`/users/${handle}/activity${qs.toString() ? `?${qs}` : ""}`, { token: token ?? undefined });
}

/** A profile's pinned repositories, in order, as the viewer may see them (#257). */
export async function getPins(token: string | null, handle: string): Promise<{ repos: Repo[] }> {
  return req(`/users/${handle}/pins`, { token: token ?? undefined });
}

/** Replace your pinned repositories (up to six), in order (#257). */
export async function setPins(token: string, repoIds: string[]): Promise<{ repoIds: string[] }> {
  return req("/users/me/pins", { method: "PUT", token, body: JSON.stringify({ repoIds }) });
}

/** Follow or unfollow someone (#257); the answer has their new follower count. */
export async function setFollowing(token: string, handle: string, follow: boolean): Promise<{ following: boolean; followers: number }> {
  return req(`/users/${handle}/follow`, { method: follow ? "PUT" : "DELETE", token });
}

export async function listPeople(token: string | null, handle: string, kind: "followers" | "following"): Promise<{ users: PersonCard[] }> {
  return req(`/users/${handle}/${kind}`, { token: token ?? undefined });
}

/** Toggle the current user's global email-notifications preference. */
export async function setEmailNotifications(token: string, enabled: boolean): Promise<{ user: User }> {
  return req("/users/me", { method: "PATCH", token, body: JSON.stringify({ emailNotifications: enabled }) });
}

export async function getUserRepos(token: string | null, handle: string): Promise<{ repos: Repo[] }> {
  return req(`/users/${handle}/repos`, { token: token ?? undefined });
}

export async function register(
  email: string,
  password: string,
  handle: string,
  displayName?: string,
): Promise<{ token: string; user: User }> {
  return req("/auth/register", {
    method: "POST",
    body: JSON.stringify({ email, password, handle, displayName }),
  });
}

export async function getMe(token: string): Promise<User> {
  return req("/auth/me", { token });
}

export async function getMyRepos(token: string): Promise<{ repos: Repo[] }> {
  return req("/repos/mine", { token });
}

export async function getCollaboratingRepos(token: string): Promise<{ repos: Repo[] }> {
  return req("/repos/collaborating", { token });
}

export async function getRepo(
  token: string | null,
  handle: string,
  name: string,
): Promise<Repo> {
  return req(`/repos/${handle}/${name}`, { token: token ?? undefined });
}

export async function createRepo(
  token: string,
  name: string,
  description: string | undefined,
  visibility: "public" | "private",
  /** Optional owning namespace (issue #114): an org handle to create the repo in. */
  owner?: string,
  /** Start from a template repository (#256): "owner/name". */
  template?: string,
  /** Import a GitHub repository (#289): its URL or "owner/name". */
  importFrom?: string,
  /** With importFrom: bring its labels, milestones, issues and comments too (#289, phase 2). */
  importIssues?: boolean,
  /** With importFrom: the person's GitHub token, needed for a private repository (#319). */
  githubToken?: string,
): Promise<Repo> {
  return req("/repos", {
    method: "POST",
    token,
    body: JSON.stringify({
      name, description: description || undefined, visibility, owner: owner || undefined, template: template || undefined,
      importFrom: importFrom || undefined, importIssues: importFrom ? importIssues : undefined,
      githubToken: importFrom ? githubToken || undefined : undefined,
    }),
  });
}

/** Run a failed GitHub import again (#289). Admins only. A private one needs the person's GitHub token again (#319). */
export async function retryImport(
  token: string, handle: string, repoName: string, githubToken?: string,
): Promise<{ importStatus: "importing" | "queued" }> {
  return req(`/repos/${handle}/${repoName}/import/retry`, { method: "POST", token, body: JSON.stringify({ githubToken: githubToken || undefined }) });
}

/** Dismiss the note a finished GitHub import left (#341). */
export async function dismissImportNotice(token: string, handle: string, repoName: string): Promise<void> {
  await req(`/repos/${handle}/${repoName}/import/notice`, { method: "DELETE", token });
}

/** A repository's Insights (#256): weekly commits, code frequency, contributors. */
export async function getRepoInsights(token: string | null, handle: string, repoName: string, ref?: string): Promise<RepoInsights> {
  return req(`/repos/${handle}/${repoName}/insights${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`, { token: token ?? undefined });
}

/** A repository's Activity (#256): branch updates, newest first, a page at a time. */
export async function listRepoActivity(
  token: string | null,
  handle: string,
  repoName: string,
  filters: { branch?: string; kind?: RefActivity["kind"]; actor?: string; before?: string },
): Promise<{ events: RefActivity[]; next: string | null }> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) if (v) qs.set(k, v);
  return req(`/repos/${handle}/${repoName}/activity${qs.toString() ? `?${qs}` : ""}`, { token: token ?? undefined });
}

/** "Update branch" (#256): merge a pull request's base into its head. */
export async function updatePullBranch(token: string, handle: string, repoName: string, number: number): Promise<{ sha: string }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/update-branch`, { method: "POST", token });
}

/**
 * Update a repository's description (null clears it) and/or visibility. The
 * server route addresses the caller's own personal repo by name — Settings is
 * only reachable by the owning user, so no handle is sent.
 */
/**
 * Settings, addressed by owner + name (#217): the owner-scoped route reaches an
 * org repo, which the legacy name-only `PATCH /repos/:name` never can — it only
 * finds the caller's own personal repo of that name.
 */
export async function updateRepo(
  token: string,
  owner: string,
  repoName: string,
  patch: {
    description?: string | null;
    visibility?: "public" | "private";
    /** Repository settings (#256). */
    defaultBranch?: string;
    archived?: boolean;
    deleteBranchOnMerge?: boolean;
    hasIssues?: boolean;
    hasProjects?: boolean;
    allowAutoMerge?: boolean;
    autoCloseIssues?: boolean;
    mergeCommitMessage?: Repo["mergeCommitMessage"];
    squashCommitMessage?: Repo["squashCommitMessage"];
    isTemplate?: boolean;
    suggestUpdateBranch?: boolean;
  },
): Promise<Repo> {
  return req(`/repos/${owner}/${repoName}/settings`, { method: "PATCH", token, body: JSON.stringify(patch) });
}

/** How far bringing a repository's issues over from GitHub has got (#289, phase 2). */
export type IssueImport = {
  source: string | null;
  stage: "labels" | "milestones" | "issues" | "pulls" | "comments" | "releases" | "done";
  issues: number;
  pulls: number;
  comments: number;
  releases: number;
  /** GitHub's limit for the hour is used up: it carries on then. */
  waitUntil: string | null;
  /** It stopped; an admin can Retry. */
  error: string | null;
};

export async function getIssueImport(token: string | null, owner: string, repoName: string): Promise<{ import: IssueImport | null }> {
  return req(`/repos/${owner}/${repoName}/import/issues`, { token: token ?? undefined });
}

/** Carry on after the issue import stopped; from a private repository, with the person's GitHub token again (#319). */
export async function retryIssueImport(token: string, owner: string, repoName: string, githubToken?: string): Promise<void> {
  await req(`/repos/${owner}/${repoName}/import/issues/retry`, { method: "POST", token, body: JSON.stringify({ githubToken: githubToken || undefined }) });
}

/** A repository of a GitHub organization, to pick for an import (#308); private ones only through the person's token (#319). */
export type GithubOrgRepo = { name: string; description: string | null; sizeKb: number; fork: boolean; archived: boolean; private: boolean };

export type GithubOrg = {
  login: string;
  displayName: string | null;
  description: string | null;
  website: string | null;
  location: string | null;
  /** On GitHub's avatar host; a new organization made from this one gets the picture. */
  avatarUrl: string | null;
  repos: GithubOrgRepo[];
  /** Over 1,000 repositories: the rest aren't listed. */
  truncated: boolean;
  /** Repositories over this many KB can't be imported. */
  maxSizeKb: number;
};

/** With the person's GitHub token (#319), in a header so it never lands in a URL or a log, its private repositories too. */
export async function lookupGithubOrg(token: string, login: string, githubToken?: string): Promise<GithubOrg> {
  return req(`/import/github/orgs/${encodeURIComponent(login)}`, {
    token,
    headers: githubToken ? { "X-GitHub-Token": githubToken } : undefined,
  });
}

export type OrgImportTarget =
  | { create: true; handle: string; displayName?: string; description?: string; website?: string; location?: string; avatarUrl?: string }
  | { create: false; handle: string };

export async function importGithubOrg(
  token: string,
  login: string,
  body: { into: OrgImportTarget; repos: Array<{ name: string; as: string }>; importIssues: boolean; githubToken?: string },
): Promise<{ org: string; queued: string[]; skipped: string[] }> {
  return req(`/import/github/orgs/${encodeURIComponent(login)}`, { method: "POST", token, body: JSON.stringify(body) });
}

/** One of an organization's imported repositories, and how its import is getting on (#308). */
export type OrgImportRepo = {
  name: string;
  source: string;
  /** Private here: its Retry needs the person's GitHub token again (#319). */
  private: boolean;
  status: "queued" | "importing" | "failed" | "done";
  error: string | null;
  issues: Omit<IssueImport, "source"> | null;
};

export async function getOrgImports(token: string, handle: string): Promise<{ viewerRole: "OWNER" | "MEMBER"; repos: OrgImportRepo[] }> {
  return req(`/orgs/${handle}/imports`, { token });
}

/** A transfer to another person, waiting for them to accept (#256). */
export type PendingTransfer = { to: string; expiresAt: string };

/**
 * Transfer ownership (#256). To an organization you own, or to your own account,
 * it moves at once (`fullName`); to another person it becomes a request they have
 * a day to accept (`pending`).
 */
export async function transferRepo(
  token: string, owner: string, repoName: string, newOwner: string,
): Promise<{ fullName: string } | { pending: PendingTransfer }> {
  return req(`/repos/${owner}/${repoName}/transfer`, { method: "POST", token, body: JSON.stringify({ newOwner }) });
}

/** The transfer waiting for someone to accept, if any. */
export async function getPendingTransfer(token: string, owner: string, repoName: string): Promise<{ pending: PendingTransfer | null }> {
  return req(`/repos/${owner}/${repoName}/transfer`, { token });
}

export async function cancelTransfer(token: string, owner: string, repoName: string): Promise<void> {
  return req(`/repos/${owner}/${repoName}/transfer`, { method: "DELETE", token });
}

/** A repository someone wants to transfer to you. */
export type IncomingTransfer = {
  id: string;
  repoFullName: string;
  visibility: "public" | "private";
  description: string | null;
  from: string;
  expiresAt: string;
};

export async function listIncomingTransfers(token: string): Promise<{ transfers: IncomingTransfer[] }> {
  return req(`/user/repo-transfers`, { token });
}

export async function acceptTransfer(token: string, id: string): Promise<{ fullName: string }> {
  return req(`/user/repo-transfers/${encodeURIComponent(id)}/accept`, { method: "POST", token });
}

export async function declineTransfer(token: string, id: string): Promise<void> {
  return req(`/user/repo-transfers/${encodeURIComponent(id)}/decline`, { method: "POST", token });
}

/** Rename a repository (#256); the old name keeps redirecting, for the web and for git. */
export async function renameRepo(token: string, owner: string, repoName: string, name: string): Promise<{ name: string; fullName: string }> {
  return req(`/repos/${owner}/${repoName}/rename`, { method: "POST", token, body: JSON.stringify({ name }) });
}

/**
 * Permanently delete a repository (DB rows + git storage), addressed by owning
 * handle and name like {@link getRepo}. The owner has to be part of the address:
 * a bare name resolves against the *caller's* namespace server-side, so deleting
 * from someone else's repo page would otherwise hit the caller's same-named repo.
 * Resolves only on the server's 204 — any other status throws.
 */
export async function deleteRepo(token: string, handle: string, repoName: string): Promise<void> {
  return req(`/repos/${handle}/${repoName}`, { method: "DELETE", token });
}

// ─── composition ─────────────────────────────────────────────────────────────

/** Byte-share per format/domain at a ref (default branch when omitted). */
/** Commit authors at a ref, most commits first (issue #209). */
export async function getContributors(
  token: string | null,
  handle: string,
  repoName: string,
  ref?: string,
): Promise<Contributors> {
  const qs = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  return req(`/repos/${handle}/${repoName}/contributors${qs}`, { token: token ?? undefined });
}

export async function getComposition(
  token: string | null,
  handle: string,
  repoName: string,
  ref?: string,
): Promise<Composition> {
  const qs = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  return req(`/repos/${handle}/${repoName}/composition${qs}`, { token: token ?? undefined });
}

// ─── topics ──────────────────────────────────────────────────────────────────

export async function getTopics(
  token: string | null,
  handle: string,
  repoName: string,
): Promise<{ topics: string[] }> {
  return req(`/repos/${handle}/${repoName}/topics`, { token: token ?? undefined });
}

/** Replace the whole topic set (writer-gated). Returns the persisted, sorted set. */
export async function updateTopics(
  token: string,
  handle: string,
  repoName: string,
  topics: string[],
): Promise<{ topics: string[] }> {
  return req(`/repos/${handle}/${repoName}/topics`, {
    method: "PUT",
    token,
    body: JSON.stringify({ topics }),
  });
}

// ─── branches ────────────────────────────────────────────────────────────────

export async function listBranches(
  token: string | null,
  handle: string,
  repoName: string,
): Promise<{ branches: BranchInfo[]; defaultBranch: string }> {
  return req(`/repos/${handle}/${repoName}/branches`, { token: token ?? undefined });
}

export async function createBranch(
  token: string,
  handle: string,
  repoName: string,
  branch: string,
  from?: string,
): Promise<{ branch: string }> {
  return req(`/repos/${handle}/${repoName}/branches`, {
    method: "POST",
    token,
    body: JSON.stringify({ branch, from }),
  });
}

export async function deleteBranch(
  token: string,
  handle: string,
  repoName: string,
  branch: string,
): Promise<void> {
  return req(`/repos/${handle}/${repoName}/branches/${encodeURIComponent(branch)}`, {
    method: "DELETE",
    token,
  });
}

// ─── branch protection (issue #85) ──────────────────────────────────────────────────────

export async function getBranchProtection(
  token: string | null,
  handle: string,
  repoName: string,
  branch: string,
): Promise<BranchProtection> {
  return req(`/repos/${handle}/${repoName}/branches/${encodeURIComponent(branch)}/protection`, {
    token: token ?? undefined,
  });
}

export async function putBranchProtection(
  token: string,
  handle: string,
  repoName: string,
  branch: string,
  rules: BranchProtectionRules,
): Promise<{ branch: string; protected: boolean; rules: BranchProtectionRules }> {
  return req(`/repos/${handle}/${repoName}/branches/${encodeURIComponent(branch)}/protection`, {
    method: "PUT",
    token,
    body: JSON.stringify(rules),
  });
}

export async function deleteBranchProtection(
  token: string,
  handle: string,
  repoName: string,
  branch: string,
): Promise<void> {
  return req(`/repos/${handle}/${repoName}/branches/${encodeURIComponent(branch)}/protection`, {
    method: "DELETE",
    token,
  });
}

/** A git tag: its name, the commit it points at (short), and that commit's subject and date. */
export type TagInfo = { name: string; sha: string; subject: string; date: string };

/** The repository's tags, newest first (#256). */
export async function listTags(token: string | null, handle: string, repoName: string): Promise<{ tags: TagInfo[] }> {
  return req(`/repos/${handle}/${repoName}/tags`, { token: token ?? undefined });
}

// ─── protected tags (issue #117) ────────────────────────────────────────────────

export async function listProtectedTags(
  token: string | null,
  handle: string,
  repoName: string,
): Promise<{ protectedTags: ProtectedTag[] }> {
  return req(`/repos/${handle}/${repoName}/protected-tags`, { token: token ?? undefined });
}

export async function addProtectedTag(
  token: string,
  handle: string,
  repoName: string,
  pattern: string,
): Promise<ProtectedTag> {
  return req(`/repos/${handle}/${repoName}/protected-tags`, {
    method: "POST",
    token,
    body: JSON.stringify({ pattern }),
  });
}

export async function removeProtectedTag(
  token: string,
  handle: string,
  repoName: string,
  id: string,
): Promise<void> {
  return req(`/repos/${handle}/${repoName}/protected-tags/${id}`, { method: "DELETE", token });
}

// ─── pull requests ────────────────────────────────────────────────────────────────

export async function listPulls(
  token: string | null,
  handle: string,
  repoName: string,
  state?: "open" | "closed" | "merged" | "all",
): Promise<{ pulls: PullRequest[] }> {
  const qs = state ? `?state=${state}` : "";
  return req(`/repos/${handle}/${repoName}/pulls${qs}`, { token: token ?? undefined });
}

export async function createPull(
  token: string,
  handle: string,
  repoName: string,
  title: string,
  fromBranch: string,
  toBranch?: string,
  description?: string,
  draft?: boolean,
): Promise<PullRequest> {
  return req(`/repos/${handle}/${repoName}/pulls`, {
    method: "POST",
    token,
    body: JSON.stringify({ title, fromBranch, toBranch, description, draft }),
  });
}

/** Leave draft (issue #82): flips isDraft off. Author-or-owner only; one-way. */
export async function markPullReady(
  token: string,
  handle: string,
  repoName: string,
  number: number,
): Promise<{ id: string; number: number; state: string; isDraft: boolean }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/ready`, {
    method: "POST",
    token,
  });
}

/** Back to draft (#252): the reverse of markPullReady. Author-or-admin, open PRs only. */
export async function convertPullToDraft(
  token: string,
  handle: string,
  repoName: string,
  number: number,
): Promise<{ id: string; number: number; state: string; isDraft: boolean }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/draft`, { method: "POST", token });
}

/**
 * Edit a pull request's title, description, assignee or milestone (#252). The
 * answer carries the edited fields; merge them into the loaded copy.
 */
export async function updatePull(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  patch: { title?: string; description?: string | null; assigneeId?: string | null; milestoneId?: string | null },
): Promise<Pick<PullRequest, "title" | "description" | "assignee" | "labels" | "milestone">> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}`, { method: "PATCH", token, body: JSON.stringify(patch) });
}

export async function addPullLabel(token: string, handle: string, repoName: string, number: number, labelId: string): Promise<void> {
  await req(`/repos/${handle}/${repoName}/pulls/${number}/labels`, { method: "POST", token, body: JSON.stringify({ labelId }) });
}

export async function removePullLabel(token: string, handle: string, repoName: string, number: number, labelId: string): Promise<void> {
  await req(`/repos/${handle}/${repoName}/pulls/${number}/labels/${labelId}`, { method: "DELETE", token });
}

/**
 * Request (or re-request) reviews from repo members (issue #82). Re-requesting
 * someone who already reviewed flips them back to "requested" and re-notifies.
 */
export async function requestReviewers(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  handles: string[],
): Promise<{ requestedReviewers: RequestedReviewer[] }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/requested-reviewers`, {
    method: "POST",
    token,
    body: JSON.stringify({ handles }),
  });
}

/** Withdraw review requests (issue #82). */
export async function removeRequestedReviewers(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  handles: string[],
): Promise<{ requestedReviewers: RequestedReviewer[] }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/requested-reviewers`, {
    method: "DELETE",
    token,
    body: JSON.stringify({ handles }),
  });
}

export async function getPull(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
): Promise<PullRequest> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}`, { token: token ?? undefined });
}

export type MergeMethod = "merge" | "squash" | "rebase";

export async function mergePull(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  mergeMethod: MergeMethod = "merge",
  commitMessage?: string,
  override?: boolean,
): Promise<{ merged: boolean; sha: string; method: MergeMethod }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/merge`, {
    method: "POST",
    token,
    body: JSON.stringify({ mergeMethod, commitMessage, override }),
  });
}

/**
 * Revert a merged PR: opens a new PR whose branch reverts the merge/squash/
 * rebase commit. Returns the newly created reverting PR. A 409 (ApiError)
 * signals the revert conflicts with the base branch.
 */
export async function revertPull(
  token: string,
  handle: string,
  repoName: string,
  number: number,
): Promise<PullRequest> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/revert`, {
    method: "POST",
    token,
  });
}

/**
 * Arm auto-merge (issue #119): the PR merges itself with `mergeMethod` — as the
 * caller — once the review gate and CI checks are green. A PR that is ALREADY
 * green merges immediately (`merged: true` in the response).
 */
export async function enableAutoMerge(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  mergeMethod: MergeMethod,
): Promise<{ autoMerge: { method: MergeMethod; by: string }; merged: boolean; sha?: string }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/auto-merge`, {
    method: "POST",
    token,
    body: JSON.stringify({ mergeMethod }),
  });
}

/** Disarm auto-merge on a PR (any writer may cancel). */
export async function cancelAutoMerge(
  token: string,
  handle: string,
  repoName: string,
  number: number,
): Promise<{ autoMerge: null }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/auto-merge`, {
    method: "DELETE",
    token,
  });
}

/** Set the caller's per-file "Viewed" tick on a PR's files view (issue #119). */
export async function setPRFileViewed(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  path: string,
  viewed: boolean,
): Promise<{ path: string; viewed: boolean }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/viewed-files`, {
    method: "PUT",
    token,
    body: JSON.stringify({ path, viewed }),
  });
}

/** Owner setting (issue #119): the repo's allowed merge methods + default. */
export async function updateRepoMergePolicy(
  token: string,
  owner: string,
  repoName: string,
  allowedMergeMethods: MergeMethod[],
  defaultMergeMethod: MergeMethod,
): Promise<Repo> {
  return req(`/repos/${owner}/${repoName}/settings`, {
    method: "PATCH",
    token,
    body: JSON.stringify({ allowedMergeMethods, defaultMergeMethod }),
  });
}

export async function resolveMergePr(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  options: { strategy: "ours" | "theirs" },
  commitMessage?: string,
  override?: boolean,
): Promise<{ merged: boolean; sha: string }> {
  const body = { strategy: options.strategy, commitMessage, override };
  return req(`/repos/${handle}/${repoName}/pulls/${number}/merge-resolve`, {
    method: "POST",
    token,
    body: JSON.stringify(body),
  });
}

export async function listPRCommits(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
): Promise<{ commits: CommitInfo[] }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/commits`, { token: token ?? undefined });
}

export async function listPRFiles(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
  /** One of the PR's commits on its own (#252). */
  commit?: string | null,
): Promise<{ files: PRFileEntry[]; mergeBaseSha?: string | null; headSha?: string | null }> {
  const q = commit ? `?commit=${encodeURIComponent(commit)}` : "";
  return req(`/repos/${handle}/${repoName}/pulls/${number}/files${q}`, { token: token ?? undefined });
}

export async function getPRFileDiff(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
  filePath: string,
  /** Files changed toolbar (#252): one of the PR's commits, and hide whitespace. */
  opts: { commit?: string | null; hideWhitespace?: boolean } = {},
): Promise<{ files: FileDiff[] }> {
  const qs = new URLSearchParams({ path: filePath });
  if (opts.commit) qs.set("commit", opts.commit);
  if (opts.hideWhitespace) qs.set("w", "1");
  return req(`/repos/${handle}/${repoName}/pulls/${number}/diff?${qs}`, { token: token ?? undefined });
}

export async function closePull(
  token: string,
  handle: string,
  repoName: string,
  number: number,
): Promise<{ state: string }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}`, {
    method: "PATCH",
    token,
    body: JSON.stringify({ state: "closed" }),
  });
}

export async function reopenPull(
  token: string,
  handle: string,
  repoName: string,
  number: number,
): Promise<{ state: string }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}`, {
    method: "PATCH",
    token,
    body: JSON.stringify({ state: "open" }),
  });
}

// ─── fork ─────────────────────────────────────────────────────────────────────────────

export async function forkRepo(
  token: string,
  handle: string,
  repoName: string,
): Promise<Repo> {
  return req(`/repos/${handle}/${repoName}/fork`, { method: "POST", token });
}

// ─── commits ─────────────────────────────────────────────────────────────────────────────

/**
 * List commits on a ref, forwarding the query params the server actually reads
 * (issue #109): `page`/`per_page` for pagination and `path` for per-path
 * history (only commits touching that file or directory).
 */
export async function listCommits(
  token: string | null,
  handle: string,
  repoName: string,
  ref?: string,
  opts: { path?: string; page?: number; perPage?: number; author?: string; since?: string; until?: string } = {},
): Promise<{ commits: CommitInfo[]; branch: string; path: string | null; page: number; perPage: number }> {
  const qs = new URLSearchParams();
  if (ref) qs.set("branch", ref);
  if (opts.path) qs.set("path", opts.path);
  if (opts.author) qs.set("author", opts.author);
  if (opts.since) qs.set("since", opts.since);
  if (opts.until) qs.set("until", opts.until);
  if (opts.page) qs.set("page", String(opts.page));
  if (opts.perPage) qs.set("per_page", String(opts.perPage));
  const q = qs.toString() ? `?${qs}` : "";
  return req(`/repos/${handle}/${repoName}/commits${q}`, { token: token ?? undefined });
}

export async function getCommit(
  token: string | null,
  handle: string,
  repoName: string,
  sha: string,
): Promise<CommitDetail> {
  return req(`/repos/${handle}/${repoName}/commits/${sha}`, { token: token ?? undefined });
}

export async function getCommitDiff(
  token: string | null,
  handle: string,
  repoName: string,
  sha: string,
): Promise<{ files: FileDiff[] }> {
  return req(`/repos/${handle}/${repoName}/commits/${sha}/diff`, { token: token ?? undefined });
}

// ─── tree / blob ────────────────────────────────────────────────────────────────────────────

/** The last commit to touch each entry under `path` (issue #210). */
export async function getTreeCommits(
  token: string | null,
  handle: string,
  repoName: string,
  ref: string,
  path?: string,
): Promise<TreeCommits> {
  const qs = new URLSearchParams({ ref });
  if (path) qs.set("path", path);
  return req(`/repos/${handle}/${repoName}/tree-commits?${qs}`, { token: token ?? undefined });
}

/** What the file header says about a file (#225): its size without downloading it, and its FHR format. */
export type BlobMeta = {
  ref: string;
  sha: string;
  path: string;
  size: number;
  /** git's test: a NUL in the first 8000 bytes. A text file a renderer draws also gets Code and Blame. */
  binary: boolean;
  format: { ext: string; handlerId: string; semanticDiffs: boolean } | null;
  /**
   * Set when the file is stored with Git LFS (#305): `size` and `binary` are
   * then the object's. `stored` is false when the object isn't on the server
   * (never uploaded), and there is nothing to show but the pointer.
   */
  lfs?: { oid: string; size: number; stored: boolean } | null;
};

export async function getBlobMeta(token: string | null, handle: string, repoName: string, ref: string, path: string): Promise<BlobMeta> {
  const qs = new URLSearchParams({ ref, path });
  return req(`/repos/${handle}/${repoName}/blob-meta?${qs}`, { token: token ?? undefined });
}

/** Every file path at a ref, for "Go to file" (#223). `truncated`: the repo has more than the API lists. */
export async function listRepoPaths(
  token: string | null,
  handle: string,
  repoName: string,
  ref: string,
): Promise<{ ref: string; sha: string; paths: string[]; truncated: boolean }> {
  return req(`/repos/${handle}/${repoName}/paths?ref=${encodeURIComponent(ref)}`, { token: token ?? undefined });
}

/** A Git LFS lock (#305): one person holds a file so nobody else changes it meanwhile. */
export type LfsLock = {
  id: string;
  path: string;
  lockedAt: string;
  owner: { id: string; handle: string };
  /** The viewer holds it. */
  mine: boolean;
  /** The viewer may unlock it: their own, or anyone's as an admin. */
  canUnlock: boolean;
};

export type LfsLocks = {
  locks: LfsLock[];
  nextCursor: string | null;
  /** The viewer may lock files (write access). */
  canLock: boolean;
  /** The viewer may unlock anyone's lock (admin). */
  canUnlockAny: boolean;
};

/** A repository's Git LFS locks, or just the one on `path`. Fails with 404 when Git LFS is off. */
export async function listLfsLocks(
  token: string | null,
  handle: string,
  repoName: string,
  opts: { path?: string; cursor?: string } = {},
): Promise<LfsLocks> {
  const qs = new URLSearchParams();
  if (opts.path !== undefined) qs.set("path", opts.path);
  if (opts.cursor) qs.set("cursor", opts.cursor);
  const q = qs.toString();
  return req(`/repos/${handle}/${repoName}/lfs/locks${q ? `?${q}` : ""}`, { token: token ?? undefined });
}

export async function lockLfsFile(token: string, handle: string, repoName: string, path: string): Promise<{ lock: LfsLock }> {
  return req(`/repos/${handle}/${repoName}/lfs/locks`, { method: "POST", token, body: JSON.stringify({ path }) });
}

export async function unlockLfsFile(token: string, handle: string, repoName: string, id: string): Promise<{ lock: LfsLock }> {
  return req(`/repos/${handle}/${repoName}/lfs/locks/${encodeURIComponent(id)}`, { method: "DELETE", token });
}

export async function listTree(
  token: string | null,
  handle: string,
  repoName: string,
  ref?: string,
  path?: string,
): Promise<{ entries: TreeEntry[]; readme: { path: string; content: string } | null }> {
  const qs = new URLSearchParams();
  if (ref) qs.set("ref", ref);
  if (path) qs.set("path", path);
  return req(`/repos/${handle}/${repoName}/tree?${qs}`, { token: token ?? undefined });
}

export async function getBlob(
  token: string | null,
  handle: string,
  repoName: string,
  path: string,
  ref?: string,
): Promise<{ path: string; content: string; encoding: string }> {
  const qs = new URLSearchParams({ path });
  if (ref) qs.set("ref", ref);
  return req(`/repos/${handle}/${repoName}/blob?${qs}`, { token: token ?? undefined });
}

/** An issue or pull request on the "your issues / pull requests" pages (#255). */
export type MyWorkItem = {
  repo: { owner: string; name: string };
  number: number;
  title: string;
  state: string;
  isDraft?: boolean;
  author: string;
  assignee: string | null;
  labels: Label[];
  comments: number;
  createdAt: string;
  updatedAt: string;
};

/** Issues across every repository: assigned to, created by, or mentioning the caller (#255). */
export async function listMyIssues(token: string, filter: string, state: "open" | "closed" | "all" = "open"): Promise<{ issues: MyWorkItem[] }> {
  return req(`/user/issues?${new URLSearchParams({ filter, state })}`, { token });
}

/** Pull requests across every repository: created, assigned, review requested, or involving the caller (#255). */
export async function listMyPulls(token: string, filter: string, state: "open" | "closed" | "merged" | "all" = "open"): Promise<{ pulls: MyWorkItem[] }> {
  return req(`/user/pulls?${new URLSearchParams({ filter, state })}`, { token });
}

/** One change in a web commit (#254): write `content`, delete, or move `from` (optionally with new content). */
export type ContentChange =
  | { path: string; content: string; encoding?: "utf8" | "base64" }
  | { path: string; delete: true }
  | { path: string; from: string; content?: string; encoding?: "utf8" | "base64" };

/**
 * Commit changes from the browser (#254), to `branch` or to a new branch made
 * from it. `expectedSha` is the tip the editor started from; a moved branch is
 * refused (409, reason "moved") rather than overwritten.
 */
export async function commitContents(
  token: string,
  handle: string,
  repoName: string,
  body: {
    branch: string;
    newBranch?: string;
    expectedSha?: string;
    message: string;
    description?: string;
    changes: ContentChange[];
  },
): Promise<{ sha: string; branch: string; parent: string | null }> {
  return req(`/repos/${handle}/${repoName}/contents`, { method: "POST", token, body: JSON.stringify(body) });
}

export async function getReadme(
  token: string | null,
  handle: string,
  repoName: string,
  ref?: string,
  path?: string,
): Promise<{ path: string; content: string }> {
  const qs = new URLSearchParams();
  if (ref) qs.set("ref", ref);
  if (path) qs.set("path", path);
  const q = qs.toString() ? `?${qs}` : "";
  return req(`/repos/${handle}/${repoName}/readme${q}`, { token: token ?? undefined });
}

// ─── code navigation: blame / permalinks / archive / ref-compare ───────────────

/** Line-level authorship for a file at a ref, as contiguous commit hunks. */
export async function getBlame(
  token: string | null,
  handle: string,
  repoName: string,
  path: string,
  ref?: string,
): Promise<{ ref: string; path: string; hunks: BlameHunk[] }> {
  const qs = new URLSearchParams({ path });
  if (ref) qs.set("ref", ref);
  return req(`/repos/${handle}/${repoName}/blame?${qs}`, { token: token ?? undefined });
}

/** Resolve a ref (branch/tag/sha) to its canonical 40-char commit SHA — for permalinks. */
export async function resolveRef(
  token: string | null,
  handle: string,
  repoName: string,
  ref: string,
): Promise<{ ref: string; sha: string }> {
  return req(`/repos/${handle}/${repoName}/resolve-ref?ref=${encodeURIComponent(ref)}`, { token: token ?? undefined });
}

/** URL of the streaming source archive for a ref (used for direct links on public repos). */
export function archiveUrl(handle: string, repoName: string, ref: string, format: "zip" | "tar.gz" = "zip"): string {
  const qs = new URLSearchParams({ ref, format });
  return `${BASE}/repos/${handle}/${repoName}/archive?${qs}`;
}

/**
 * Download the source archive for a ref via an authenticated fetch, so private
 * repos work too, then trigger a browser download of the resulting blob.
 */
export async function downloadArchive(
  token: string | null,
  handle: string,
  repoName: string,
  ref: string,
  format: "zip" | "tar.gz" = "zip",
): Promise<void> {
  const res = await fetch(archiveUrl(handle, repoName, ref), {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      details?: { fieldErrors?: Record<string, string[]> };
    };
    throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`, body.details?.fieldErrors);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const refLabel = ref.replace(/[^\w.-]+/g, "-");
  a.href = url;
  a.download = `${repoName}-${refLabel}.${format === "tar.gz" ? "tar.gz" : "zip"}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Compare any two refs — ahead/behind, head-introduced commits, changed-file stats. */
export async function getRefCompare(
  token: string | null,
  handle: string,
  repoName: string,
  base: string,
  head: string,
): Promise<RefCompareResult> {
  const qs = new URLSearchParams({ base, head });
  return req(`/repos/${handle}/${repoName}/ref-compare?${qs}`, { token: token ?? undefined });
}

/** Full per-file diffs (with hunks) for a ref comparison, optionally one path. */
export async function getRefCompareDiff(
  token: string | null,
  handle: string,
  repoName: string,
  base: string,
  head: string,
  path?: string,
): Promise<{ files: FileDiff[] }> {
  const qs = new URLSearchParams({ base, head });
  if (path) qs.set("path", path);
  return req(`/repos/${handle}/${repoName}/ref-compare/diff?${qs}`, { token: token ?? undefined });
}

// ─── issues ─────────────────────────────────────────────────────────────────────────────

export async function listIssues(
  token: string | null,
  handle: string,
  repoName: string,
  state: "open" | "closed" | "all" = "open",
  label?: string,
  assignee?: string,
  author?: string,
  sort?: "newest" | "oldest",
  milestone?: string,
): Promise<{ issues: Issue[] }> {
  const qs = new URLSearchParams({ state });
  if (label) qs.set("label", label);
  if (assignee) qs.set("assignee", assignee);
  if (author) qs.set("author", author);
  if (sort) qs.set("sort", sort);
  if (milestone) qs.set("milestone", milestone);
  return req(`/repos/${handle}/${repoName}/issues?${qs}`, { token: token ?? undefined });
}

export type RepoMember = { id: string; handle: string; displayName: string | null; role: "owner" | "writer" | "reader" };

export async function listRepoMembers(
  token: string | null,
  handle: string,
  repoName: string,
): Promise<{ members: RepoMember[]; /** Teams you can @mention (#253): "org/slug". */ teams?: Array<{ handle: string; name: string }> }> {
  return req(`/repos/${handle}/${repoName}/members`, { token: token ?? undefined });
}

/**
 * The repo's issue / PR templates from its default branch (issue #89). Never
 * required — callers treat a failure as "this repo has no templates".
 */
export async function listRepoTemplates(
  token: string | null,
  handle: string,
  repoName: string,
): Promise<RepoTemplates> {
  return req(`/repos/${handle}/${repoName}/templates`, { token: token ?? undefined });
}

export async function getIssue(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
): Promise<Issue> {
  return req(`/repos/${handle}/${repoName}/issues/${number}`, { token: token ?? undefined });
}

export async function createIssue(
  token: string,
  handle: string,
  repoName: string,
  title: string,
  body?: string,
  labelIds?: string[],
): Promise<Issue> {
  return req(`/repos/${handle}/${repoName}/issues`, {
    method: "POST",
    token,
    body: JSON.stringify({ title, body, labelIds }),
  });
}

export async function updateIssue(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  patch: { state?: "open" | "closed"; title?: string; body?: string; assigneeId?: string | null; milestoneId?: string | null },
): Promise<Issue> {
  return req(`/repos/${handle}/${repoName}/issues/${number}`, {
    method: "PATCH",
    token,
    body: JSON.stringify(patch),
  });
}

export async function addIssueLabel(token: string, handle: string, repoName: string, number: number, labelId: string): Promise<void> {
  await req(`/repos/${handle}/${repoName}/issues/${number}/labels`, { method: "POST", token, body: JSON.stringify({ labelId }) });
}

export async function removeIssueLabel(token: string, handle: string, repoName: string, number: number, labelId: string): Promise<void> {
  await req(`/repos/${handle}/${repoName}/issues/${number}/labels/${labelId}`, { method: "DELETE", token });
}

export async function listIssueComments(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
): Promise<{ comments: IssueComment[] }> {
  return req(`/repos/${handle}/${repoName}/issues/${number}/comments`, { token: token ?? undefined });
}

export async function createIssueComment(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  body: string,
): Promise<IssueComment> {
  return req(`/repos/${handle}/${repoName}/issues/${number}/comments`, {
    method: "POST",
    token,
    body: JSON.stringify({ body }),
  });
}

// ─── issue triage: pin / lock / transfer (#120) ────────────────────────────────

export async function pinIssue(token: string, handle: string, repoName: string, number: number): Promise<Issue> {
  return req(`/repos/${handle}/${repoName}/issues/${number}/pin`, { method: "POST", token });
}

export async function unpinIssue(token: string, handle: string, repoName: string, number: number): Promise<Issue> {
  return req(`/repos/${handle}/${repoName}/issues/${number}/pin`, { method: "DELETE", token });
}

export async function lockIssue(token: string, handle: string, repoName: string, number: number, reason?: string): Promise<Issue> {
  return req(`/repos/${handle}/${repoName}/issues/${number}/lock`, {
    method: "POST", token, body: JSON.stringify({ reason }),
  });
}

export async function unlockIssue(token: string, handle: string, repoName: string, number: number): Promise<Issue> {
  return req(`/repos/${handle}/${repoName}/issues/${number}/lock`, { method: "DELETE", token });
}

/** Move an issue to another repo owned by the same owner (v0). Returns the new location. */
export async function transferIssue(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  targetRepo: string,
): Promise<{ id: string; number: number; repo: string; handle: string; name: string; url: string }> {
  return req(`/repos/${handle}/${repoName}/issues/${number}/transfer`, {
    method: "POST", token, body: JSON.stringify({ targetRepo }),
  });
}

// ─── emoji reactions (#90) — generic over issues, PRs and comments ─────────────

/** Wire subjectType values for the generic reactions endpoint. */
export type ReactionSubjectType = "issue" | "pull_request" | "issue_comment" | "pr_comment" | "pr_review_comment";

/** The toggled subject's fresh rollup, for reconciling an optimistic update. */
export type ReactionToggleResult = ReactionState & { subjectType: ReactionSubjectType; subjectId: string };

/** Idempotent add of the caller's reaction. */
export async function addReaction(
  token: string,
  handle: string,
  repoName: string,
  subjectType: ReactionSubjectType,
  subjectId: string,
  emoji: ReactionEmoji,
): Promise<ReactionToggleResult> {
  return req(`/repos/${handle}/${repoName}/reactions`, {
    method: "PUT", token, body: JSON.stringify({ subjectType, subjectId, emoji }),
  });
}

/** Remove the caller's own reaction (no-op if it was never added). */
export async function removeReaction(
  token: string,
  handle: string,
  repoName: string,
  subjectType: ReactionSubjectType,
  subjectId: string,
  emoji: ReactionEmoji,
): Promise<ReactionToggleResult> {
  return req(`/repos/${handle}/${repoName}/reactions`, {
    method: "DELETE", token, body: JSON.stringify({ subjectType, subjectId, emoji }),
  });
}

// ─── saved filter views (#120) — per user, per repo ────────────────────────────

export async function listSavedFilters(token: string, handle: string, repoName: string): Promise<{ savedFilters: SavedFilter[] }> {
  return req(`/repos/${handle}/${repoName}/saved-filters`, { token });
}

export async function createSavedFilter(
  token: string,
  handle: string,
  repoName: string,
  name: string,
  query: string,
  scope: "issue" | "pull_request" = "issue",
): Promise<SavedFilter> {
  return req(`/repos/${handle}/${repoName}/saved-filters`, {
    method: "POST", token, body: JSON.stringify({ name, query, scope: scope.toUpperCase() }),
  });
}

export async function deleteSavedFilter(token: string, handle: string, repoName: string, id: string): Promise<void> {
  return req(`/repos/${handle}/${repoName}/saved-filters/${id}`, { method: "DELETE", token });
}

// ─── milestones (#83) ──────────────────────────────────────────────────────────

export async function listMilestones(
  token: string | null,
  handle: string,
  repoName: string,
  state?: "open" | "closed" | "all",
): Promise<{ milestones: Milestone[]; counts: { open: number; closed: number } }> {
  const qs = state && state !== "all" ? `?state=${state}` : "";
  return req(`/repos/${handle}/${repoName}/milestones${qs}`, { token: token ?? undefined });
}

export async function getMilestone(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
): Promise<Milestone> {
  return req(`/repos/${handle}/${repoName}/milestones/${number}`, { token: token ?? undefined });
}

export async function createMilestone(
  token: string,
  handle: string,
  repoName: string,
  input: { title: string; description?: string; dueOn?: string | null },
): Promise<Milestone> {
  return req(`/repos/${handle}/${repoName}/milestones`, { method: "POST", token, body: JSON.stringify(input) });
}

export async function updateMilestone(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  patch: { title?: string; description?: string; dueOn?: string | null; state?: "open" | "closed" },
): Promise<Milestone> {
  return req(`/repos/${handle}/${repoName}/milestones/${number}`, { method: "PATCH", token, body: JSON.stringify(patch) });
}

export async function deleteMilestone(token: string, handle: string, repoName: string, number: number): Promise<void> {
  return req(`/repos/${handle}/${repoName}/milestones/${number}`, { method: "DELETE", token });
}

/** Set (or clear, with null) the milestone on an issue. Writer-gated on the server. */
export async function setIssueMilestone(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  milestoneId: string | null,
): Promise<Issue> {
  return updateIssue(token, handle, repoName, number, { milestoneId });
}

// ─── timelines & PR conversation ─────────────────────────────────────────────────────────

export async function listIssueTimeline(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
): Promise<{ events: TimelineEvent[] }> {
  return req(`/repos/${handle}/${repoName}/issues/${number}/timeline`, { token: token ?? undefined });
}

export async function listPullTimeline(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
): Promise<{ events: TimelineEvent[] }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/timeline`, { token: token ?? undefined });
}

export async function listPullComments(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
): Promise<{ comments: IssueComment[] }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/comments`, { token: token ?? undefined });
}

/** Edit or delete a conversation comment (#253): issue comments and pull request comments. */
export async function updateComment(
  token: string, handle: string, repoName: string, kind: "issues" | "pulls", number: number, commentId: string, body: string,
): Promise<IssueComment> {
  return req(`/repos/${handle}/${repoName}/${kind}/${number}/comments/${encodeURIComponent(commentId)}`, { method: "PATCH", token, body: JSON.stringify({ body }) });
}

export async function deleteComment(
  token: string, handle: string, repoName: string, kind: "issues" | "pulls", number: number, commentId: string,
): Promise<void> {
  return req(`/repos/${handle}/${repoName}/${kind}/${number}/comments/${encodeURIComponent(commentId)}`, { method: "DELETE", token });
}

export async function createPullComment(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  body: string,
): Promise<IssueComment> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/comments`, {
    method: "POST",
    token,
    body: JSON.stringify({ body }),
  });
}

// ─── quick actions + time tracking (issue #122) ───────────────────────────────────────────

/** One quick action that was applied or rejected when a comment was posted. */
export type QuickAction = { command: string; summary?: string; reason?: string };

/** Applied/rejected quick-action summary the UI can toast after posting a comment. */
export type CommentActionSummary = { applied: QuickAction[]; rejected: QuickAction[] };

/** A posted comment plus the quick-action summary. `comment` is null for a command-only body. */
export type CommentWithActions = { comment: IssueComment | null; actions: CommentActionSummary };

/**
 * Post an issue comment and surface any quick actions (`/close`, `/label …`,
 * `/estimate 2h` …) it triggered. Command lines are stripped server-side; if the
 * body was only commands, `comment` comes back null but the actions still applied.
 */
export async function createIssueCommentWithActions(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  body: string,
): Promise<CommentWithActions> {
  return req(`/repos/${handle}/${repoName}/issues/${number}/comments`, {
    method: "POST",
    token,
    body: JSON.stringify({ body }),
  });
}

/** Post a PR comment, surfacing any quick actions (on PRs: `/close`, `/reopen`). */
export async function createPullCommentWithActions(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  body: string,
): Promise<CommentWithActions> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/comments`, {
    method: "POST",
    token,
    body: JSON.stringify({ body }),
  });
}

/** Set an issue's time estimate (absolute whole minutes; 0 clears it). Writer-only. */
export async function setIssueEstimate(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  minutes: number,
): Promise<Issue> {
  return req(`/repos/${handle}/${repoName}/issues/${number}/estimate`, {
    method: "PUT",
    token,
    body: JSON.stringify({ minutes }),
  });
}

/** Set an issue's total spent time (absolute whole minutes; 0 clears it). Writer-only. */
export async function setIssueSpent(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  minutes: number,
): Promise<Issue> {
  return req(`/repos/${handle}/${repoName}/issues/${number}/spent`, {
    method: "PUT",
    token,
    body: JSON.stringify({ minutes }),
  });
}

// ─── PR reviews: submissions, inline comments, threads ──────────────────────────

export type ReviewVerdict = "approved" | "changes_requested" | "commented";

/** All reviews visible to the caller (submitted reviews + the caller's own draft). */
export async function listReviews(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
): Promise<{ reviews: Review[] }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/reviews`, { token: token ?? undefined });
}

/** All visible inline review comments (submitted, plus the caller's own drafts). */
export async function listReviewComments(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
): Promise<{ comments: ReviewComment[] }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/review-comments`, { token: token ?? undefined });
}

/**
 * Add an inline review comment. Auto-attaches to (or opens) the caller's pending
 * review; the returned comment carries its `reviewId` so a single-comment flow can
 * immediately submit that review.
 */
export async function createReviewComment(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  input: { body: string; filePath: string; position: ReviewCommentPosition; suggestion?: string },
): Promise<ReviewComment> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/review-comments`, {
    method: "POST",
    token,
    body: JSON.stringify(input),
  });
}

/**
 * Apply a comment's suggested change (issue #119): commits the replacement to
 * the PR head branch. 409 (ApiError) signals an already-applied suggestion, a
 * stale anchor, or a head branch that moved mid-apply.
 */
export async function applySuggestion(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  commentId: string,
): Promise<ReviewComment & { sha: string }> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/review-comments/${commentId}/apply-suggestion`, {
    method: "POST",
    token,
  });
}

/** Submit a fresh review (summary only — no pre-composed inline drafts). */
export async function createReview(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  input: { state: ReviewVerdict; body?: string },
): Promise<Review> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/reviews`, {
    method: "POST",
    token,
    body: JSON.stringify(input),
  });
}

/** Submit the caller's pending review (folding in its draft inline comments). */
export async function submitReview(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  reviewId: string,
  input: { state: ReviewVerdict; body?: string },
): Promise<Review> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/reviews/${reviewId}`, {
    method: "PUT",
    token,
    body: JSON.stringify(input),
  });
}

/** Discard the caller's pending (draft) review. */
export async function deleteReview(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  reviewId: string,
): Promise<void> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/reviews/${reviewId}`, { method: "DELETE", token });
}

/** Reply to a review thread (attaches to the thread's root review). */
export async function replyToReviewThread(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  commentId: string,
  body: string,
): Promise<ReviewComment> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/review-comments/${commentId}/replies`, {
    method: "POST",
    token,
    body: JSON.stringify({ body }),
  });
}

/** Resolve (true) or unresolve (false) a review thread by any comment in it. */
export async function setReviewThreadResolved(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  commentId: string,
  resolved: boolean,
): Promise<ReviewComment> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/review-comments/${commentId}/resolve`, {
    method: resolved ? "POST" : "DELETE",
    token,
  });
}

/** Edit an inline review comment body (author only). */
export async function updateReviewComment(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  commentId: string,
  body: string,
): Promise<ReviewComment> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/review-comments/${commentId}`, {
    method: "PATCH",
    token,
    body: JSON.stringify({ body }),
  });
}

/** Delete an inline review comment (author or repo owner). */
export async function deleteReviewComment(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  commentId: string,
): Promise<void> {
  return req(`/repos/${handle}/${repoName}/pulls/${number}/review-comments/${commentId}`, { method: "DELETE", token });
}

// ─── projects: board + table over issues/PRs (issue #84) ───────────────────────

export async function listProjects(
  token: string | null,
  handle: string,
  repoName: string,
  state: "open" | "closed" | "all" = "open",
): Promise<{ projects: ProjectSummary[] }> {
  return req(`/repos/${handle}/${repoName}/projects?state=${state}`, { token: token ?? undefined });
}

export async function createProject(
  token: string,
  handle: string,
  repoName: string,
  name: string,
  description?: string,
): Promise<ProjectDetail> {
  return req(`/repos/${handle}/${repoName}/projects`, {
    method: "POST",
    token,
    body: JSON.stringify({ name, description }),
  });
}

export async function getProject(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
): Promise<ProjectDetail> {
  return req(`/repos/${handle}/${repoName}/projects/${number}`, { token: token ?? undefined });
}

export async function updateProject(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  patch: { name?: string; description?: string | null; closed?: boolean },
): Promise<ProjectDetail> {
  return req(`/repos/${handle}/${repoName}/projects/${number}`, {
    method: "PATCH",
    token,
    body: JSON.stringify(patch),
  });
}

export async function deleteProject(
  token: string,
  handle: string,
  repoName: string,
  number: number,
): Promise<void> {
  return req(`/repos/${handle}/${repoName}/projects/${number}`, { method: "DELETE", token });
}

export async function createProjectColumn(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  name: string,
): Promise<ProjectColumn> {
  return req(`/repos/${handle}/${repoName}/projects/${number}/columns`, {
    method: "POST",
    token,
    body: JSON.stringify({ name }),
  });
}

export async function renameProjectColumn(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  columnId: string,
  name: string,
): Promise<{ id: string; name: string; position: number }> {
  return req(`/repos/${handle}/${repoName}/projects/${number}/columns/${columnId}`, {
    method: "PATCH",
    token,
    body: JSON.stringify({ name }),
  });
}

export async function reorderProjectColumns(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  order: string[],
): Promise<{ columns: { id: string; name: string; position: number }[] }> {
  return req(`/repos/${handle}/${repoName}/projects/${number}/columns/order`, {
    method: "PUT",
    token,
    body: JSON.stringify({ order }),
  });
}

export async function deleteProjectColumn(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  columnId: string,
): Promise<void> {
  return req(`/repos/${handle}/${repoName}/projects/${number}/columns/${columnId}`, { method: "DELETE", token });
}

export async function addProjectItem(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  columnId: string,
  type: ProjectSubjectType,
  subjectNumber: number,
): Promise<ProjectItem> {
  return req(`/repos/${handle}/${repoName}/projects/${number}/items`, {
    method: "POST",
    token,
    body: JSON.stringify({ columnId, type, number: subjectNumber }),
  });
}

/**
 * Move an item to `columnId` at 0-based `position` within that column. The
 * server renumbers the affected column(s) densely, so an optimistic client that
 * inserted at the same index stays in sync.
 */
export async function moveProjectItem(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  itemId: string,
  columnId: string,
  position: number,
): Promise<{ id: string; columnId: string; position: number; subjectType: ProjectSubjectType; subjectNumber: number }> {
  return req(`/repos/${handle}/${repoName}/projects/${number}/items/${itemId}`, {
    method: "PATCH",
    token,
    body: JSON.stringify({ columnId, position }),
  });
}

export async function removeProjectItem(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  itemId: string,
): Promise<void> {
  return req(`/repos/${handle}/${repoName}/projects/${number}/items/${itemId}`, { method: "DELETE", token });
}

// ─── labels ─────────────────────────────────────────────────────────────────────────────

export async function listLabels(
  token: string | null,
  handle: string,
  repoName: string,
): Promise<{ labels: Label[] }> {
  return req(`/repos/${handle}/${repoName}/labels`, { token: token ?? undefined });
}

// ─── releases ─────────────────────────────────────────────────────────────────────────────

export async function listReleases(
  token: string | null,
  handle: string,
  repoName: string,
): Promise<{ releases: Release[] }> {
  return req(`/repos/${handle}/${repoName}/releases`, { token: token ?? undefined });
}

export async function getRelease(
  token: string | null,
  handle: string,
  repoName: string,
  tagName: string,
): Promise<Release> {
  return req(`/repos/${handle}/${repoName}/releases/${encodeURIComponent(tagName)}`, { token: token ?? undefined });
}

export async function createRelease(
  token: string,
  handle: string,
  repoName: string,
  tagName: string,
  releaseName: string,
  body?: string,
  isDraft?: boolean,
  isPrerelease?: boolean,
  targetCommitish?: string,
): Promise<Release> {
  return req(`/repos/${handle}/${repoName}/releases`, {
    method: "POST",
    token,
    body: JSON.stringify({ tagName, name: releaseName, body, isDraft, isPrerelease, targetCommitish }),
  });
}

export async function deleteRelease(
  token: string,
  handle: string,
  repoName: string,
  tagName: string,
): Promise<void> {
  return req(`/repos/${handle}/${repoName}/releases/${encodeURIComponent(tagName)}`, {
    method: "DELETE",
    token,
  });
}

// ─── release assets ─────────────────────────────────────────────────────────────────────────

/** Direct API URL for an asset's bytes (usable as an <a href> on public repos). */
export function releaseAssetDownloadUrl(
  handle: string,
  repoName: string,
  releaseId: string,
  assetId: string,
): string {
  return `${BASE}/repos/${handle}/${repoName}/releases/${releaseId}/assets/${assetId}`;
}

/** Fetch an asset with auth and trigger a browser download (works for private repos too). */
export async function downloadReleaseAsset(
  token: string | null,
  handle: string,
  repoName: string,
  releaseId: string,
  asset: ReleaseAsset,
): Promise<void> {
  const res = await fetch(releaseAssetDownloadUrl(handle, repoName, releaseId, asset.id), {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      details?: { fieldErrors?: Record<string, string[]> };
    };
    throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`, body.details?.fieldErrors);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = asset.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Upload a binary asset to a release, reporting progress (0..1) via a callback. */
export function uploadReleaseAsset(
  token: string,
  handle: string,
  repoName: string,
  releaseId: string,
  file: File,
  onProgress?: (fraction: number) => void,
): Promise<ReleaseAsset> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${BASE}/repos/${handle}/${repoName}/releases/${releaseId}/assets`);
    xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as ReleaseAsset);
        } catch {
          reject(new ApiError(xhr.status, "Malformed server response"));
        }
      } else {
        let message = `HTTP ${xhr.status}`;
        try {
          message = (JSON.parse(xhr.responseText) as { error?: string }).error ?? message;
        } catch { /* keep default */ }
        reject(new ApiError(xhr.status, message));
      }
    };
    xhr.onerror = () => reject(new ApiError(0, "Network error during upload"));
    const form = new FormData();
    form.append("file", file, file.name);
    xhr.send(form);
  });
}

export async function deleteReleaseAsset(
  token: string,
  handle: string,
  repoName: string,
  releaseId: string,
  assetId: string,
): Promise<void> {
  return req(`/repos/${handle}/${repoName}/releases/${releaseId}/assets/${assetId}`, {
    method: "DELETE",
    token,
  });
}

/** Generate a Markdown changelog for a target ref vs the previous tag (or root). */
export async function generateReleaseNotes(
  token: string,
  handle: string,
  repoName: string,
  tagName: string,
  target?: string,
  previousTag?: string,
): Promise<{ tagName: string; previousTag: string | null; body: string }> {
  return req(`/repos/${handle}/${repoName}/releases/generate-notes`, {
    method: "POST",
    token,
    body: JSON.stringify({ tagName, target, previousTag }),
  });
}

// ─── notifications ────────────────────────────────────────────────────────────────

export async function listNotifications(
  token: string,
  all = false,
): Promise<{ notifications: Notification[] }> {
  return req(`/notifications${all ? "?all=true" : ""}`, { token });
}

/** The inbox (#258): a view, narrowed by reason, repository and unread; with per-repository counts. */
export async function listInbox(
  token: string,
  opts: { view: InboxView; reason?: InboxReason; repo?: string; unread?: boolean; oldest?: boolean },
): Promise<{ notifications: Notification[]; repos: Array<{ repo: string; count: number }> }> {
  const qs = new URLSearchParams({ view: opts.view });
  if (opts.oldest) qs.set("sort", "oldest");
  if (opts.reason) qs.set("reason", opts.reason);
  if (opts.repo) qs.set("repo", opts.repo);
  if (opts.unread) qs.set("unread", "true");
  return req(`/notifications?${qs}`, { token });
}

export async function notificationsAction(token: string, ids: string[], action: InboxAction): Promise<void> {
  return req("/notifications/bulk", { method: "POST", token, body: JSON.stringify({ ids, action }) });
}

/** Conversations reaching your inbox, and the ones you unsubscribed from (#258). */
export async function listSubscriptions(token: string): Promise<{ subscriptions: Notification[]; unsubscribed: Notification[] }> {
  return req("/user/subscriptions", { token });
}

export async function setThreadSubscribed(token: string, notificationId: string, subscribed: boolean): Promise<void> {
  return req(`/notifications/${encodeURIComponent(notificationId)}/unsubscribe`, { method: subscribed ? "DELETE" : "POST", token });
}

/** Repositories whose activity reaches you (#258): explicit watches and the ones you own or collaborate on. */
export async function listWatching(token: string): Promise<{ repos: Array<{ repo: string; level: WatchLevel; explicit: boolean }> }> {
  return req("/user/watching", { token });
}

export async function markAllNotificationsRead(token: string): Promise<void> {
  return req("/notifications", { method: "PATCH", token });
}

export async function markNotificationRead(token: string, id: string): Promise<void> {
  return req(`/notifications/${id}`, { method: "PATCH", token });
}

export async function deleteNotification(token: string, id: string): Promise<void> {
  return req(`/notifications/${id}`, { method: "DELETE", token });
}

// ─── stars + watching + feed (issue #88) ─────────────────────────────────────────

/** Viewer star/watch state + grouped star count for the repo header. */
export async function getRepoSocial(
  token: string | null,
  handle: string,
  repoName: string,
): Promise<RepoSocial> {
  return req(`/repos/${handle}/${repoName}/social`, { token: token ?? undefined });
}

export async function starRepo(
  token: string,
  handle: string,
  repoName: string,
): Promise<{ starred: boolean; starCount: number }> {
  return req(`/repos/${handle}/${repoName}/star`, { method: "PUT", token });
}

export async function unstarRepo(
  token: string,
  handle: string,
  repoName: string,
): Promise<{ starred: boolean; starCount: number }> {
  return req(`/repos/${handle}/${repoName}/star`, { method: "DELETE", token });
}

/** One page of the repos a user starred, filtered to what the viewer may read. */
export async function listStarredRepos(
  token: string | null,
  handle: string,
  page = 1,
  perPage = 25,
): Promise<{ repos: Array<Repo & { starredAt: string }>; page: number; perPage: number; hasMore: boolean }> {
  return req(`/users/${handle}/starred?page=${page}&per_page=${perPage}`, { token: token ?? undefined });
}

export async function setWatchLevel(
  token: string,
  handle: string,
  repoName: string,
  level: WatchLevel,
): Promise<{ watchLevel: WatchLevel; watcherCount: number }> {
  return req(`/repos/${handle}/${repoName}/watch`, {
    method: "PUT",
    token,
    body: JSON.stringify({ level }),
  });
}

/** Drop the explicit choice; the response carries the fallback level. */
export async function unwatchRepo(
  token: string,
  handle: string,
  repoName: string,
): Promise<{ watchLevel: WatchLevel; watcherCount: number }> {
  return req(`/repos/${handle}/${repoName}/watch`, { method: "DELETE", token });
}

/**
 * Recent activity across watched + starred repos, newest first. Cursor-paged:
 * pass the previous page's `nextCursor` to continue, so entries arriving in the
 * meantime cannot shift the boundary and re-serve rows already displayed.
 */
export async function getFeed(token: string, cursor?: string | null, perPage = 25): Promise<FeedPage> {
  const q = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
  return req(`/feed?per_page=${perPage}${q}`, { token });
}

// ─── labels ─────────────────────────────────────────────────────────────────────────────

export async function createLabel(
  token: string,
  handle: string,
  repoName: string,
  name: string,
  color: string,
  description?: string,
): Promise<Label> {
  return req(`/repos/${handle}/${repoName}/labels`, {
    method: "POST",
    token,
    body: JSON.stringify({ name, color, description }),
  });
}

export async function updateLabel(
  token: string,
  handle: string,
  repoName: string,
  labelId: string,
  patch: { name?: string; color?: string; description?: string },
): Promise<Label> {
  return req(`/repos/${handle}/${repoName}/labels/${labelId}`, {
    method: "PATCH",
    token,
    body: JSON.stringify(patch),
  });
}

export async function deleteLabel(
  token: string,
  handle: string,
  repoName: string,
  labelId: string,
): Promise<void> {
  return req(`/repos/${handle}/${repoName}/labels/${labelId}`, { method: "DELETE", token });
}

// ─── collaborators ────────────────────────────────────────────────────────────────

export type Collaborator = {
  id: string;
  role: "reader" | "writer" | "admin";
  createdAt: string;
  user: { id: string; handle: string; email: string; displayName: string | null };
};

/** Collaborators, addressed by owner + name (#217) — see updateRepo. */
export async function listCollaborators(token: string, owner: string, repoName: string): Promise<{ collaborators: Collaborator[] }> {
  return req(`/repos/${owner}/${repoName}/collaborators`, { token });
}

export async function addCollaborator(
  token: string,
  owner: string,
  repoName: string,
  handle: string,
  role: "reader" | "writer" | "admin" = "writer",
): Promise<Collaborator> {
  return req(`/repos/${owner}/${repoName}/collaborators`, {
    method: "POST",
    token,
    body: JSON.stringify({ handle, role }),
  });
}

export async function removeCollaborator(token: string, owner: string, repoName: string, handle: string): Promise<void> {
  return req(`/repos/${owner}/${repoName}/collaborators/${handle}`, { method: "DELETE", token });
}

// ─── personal access tokens ─────────────────────────────────────────────────────

export async function listTokens(token: string): Promise<{ tokens: PersonalAccessToken[] }> {
  return req("/auth/tokens", { token });
}

export async function createToken(
  token: string,
  name: string,
  expiresInDays?: number,
  scopes?: PatScope[],
): Promise<PersonalAccessToken & { token: string }> {
  return req("/auth/tokens", {
    method: "POST",
    token,
    body: JSON.stringify({ name, expiresInDays, scopes }),
  });
}

export async function revokeToken(token: string, id: string): Promise<void> {
  return req(`/auth/tokens/${id}`, { method: "DELETE", token });
}

// ─── interactive login sessions (issue #117) ─────────────────────────────────────

export async function listSessions(token: string): Promise<{ sessions: SessionInfo[] }> {
  return req("/auth/sessions", { token });
}

/** Revoke a single session ("sign out this device"). */
export async function revokeSession(token: string, id: string): Promise<void> {
  return req(`/auth/sessions/${id}`, { method: "DELETE", token });
}

/** Revoke every session except the current one ("sign out everywhere"). */
export async function revokeOtherSessions(token: string): Promise<{ revoked: number }> {
  return req("/auth/sessions", { method: "DELETE", token });
}

// ─── webhooks (issue #87) ───────────────────────────────────────────────────────

export async function listWebhooks(token: string, handle: string, repoName: string): Promise<{ hooks: Webhook[] }> {
  return req(`/repos/${handle}/${repoName}/hooks`, { token });
}

export async function createWebhook(
  token: string,
  handle: string,
  repoName: string,
  input: { url: string; secret: string; events?: WebhookEvent[]; active?: boolean },
): Promise<Webhook> {
  return req(`/repos/${handle}/${repoName}/hooks`, { method: "POST", token, body: JSON.stringify(input) });
}

export async function updateWebhook(
  token: string,
  handle: string,
  repoName: string,
  id: string,
  patch: { url?: string; secret?: string; events?: WebhookEvent[]; active?: boolean },
): Promise<Webhook> {
  return req(`/repos/${handle}/${repoName}/hooks/${id}`, { method: "PATCH", token, body: JSON.stringify(patch) });
}

export async function deleteWebhook(token: string, handle: string, repoName: string, id: string): Promise<void> {
  return req(`/repos/${handle}/${repoName}/hooks/${id}`, { method: "DELETE", token });
}

export async function listWebhookDeliveries(
  token: string,
  handle: string,
  repoName: string,
  id: string,
): Promise<{ deliveries: WebhookDelivery[] }> {
  return req(`/repos/${handle}/${repoName}/hooks/${id}/deliveries`, { token });
}

export async function redeliverWebhookDelivery(
  token: string,
  handle: string,
  repoName: string,
  hookId: string,
  deliveryId: string,
): Promise<WebhookDelivery> {
  return req(`/repos/${handle}/${repoName}/hooks/${hookId}/deliveries/${deliveryId}/redeliver`, { method: "POST", token });
}

export type SearchType = "repos" | "issues" | "users" | "code" | "entities";

/**
 * Unified search. `code` fans a bounded `git grep` across readable repos and
 * `entities` queries the FHR Entity table (name/kind) — both visibility-scoped
 * server-side. The envelope carries type-specific extras (e.g. `truncated`,
 * `timedOut`, `reposSearched` for code), so callers read `results` plus whatever
 * else the type provides.
 */
export async function search(
  token: string | null,
  q: string,
  type: SearchType,
): Promise<{ type: string; results: unknown[]; truncated?: boolean; timedOut?: boolean; reposSearched?: number }> {
  const params = new URLSearchParams({ q, type });
  return req(`/search?${params}`, { token: token ?? undefined });
}

/** Result of the repo-scoped code-search endpoint (`git grep` at a ref). */
export type RepoCodeSearchResponse = {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  ref: string;
  sha: string;
  files: { path: string; matches: { line: number; preview: string }[] }[];
  totalMatches: number;
  truncated: boolean;
  timedOut: boolean;
};

/** Search one repository's file contents at a ref. Deep-links use the returned `sha`. */
export async function codeSearchRepo(
  token: string | null,
  handle: string,
  repoName: string,
  q: string,
  opts: { ref?: string; regex?: boolean; caseSensitive?: boolean; limit?: number } = {},
): Promise<RepoCodeSearchResponse> {
  const qs = new URLSearchParams({ q });
  if (opts.ref) qs.set("ref", opts.ref);
  if (opts.regex) qs.set("regex", "true");
  if (opts.caseSensitive) qs.set("case", "sensitive");
  if (opts.limit) qs.set("limit", String(opts.limit));
  return req(`/repos/${handle}/${repoName}/code-search?${qs}`, { token: token ?? undefined });
}

// ─── Actions-style CI (issue #86) ────────────────────────────────────────────────

/**
 * Aggregate check counts for a commit. Throws ApiError(404) when the commit has
 * no runs — callers treat that as "no checks" (see isFormatNotSupported pattern).
 */
export async function getCheckSummary(
  token: string | null,
  handle: string,
  repoName: string,
  sha: string,
): Promise<CheckSummary> {
  return req(`/repos/${handle}/${repoName}/commits/${sha}/check-summary`, { token: token ?? undefined });
}

/** Batch per-sha check summaries for the commit list (only shas with runs appear). */
export async function getCommitStatuses(
  token: string | null,
  handle: string,
  repoName: string,
  shas: string[],
): Promise<{ statuses: Record<string, CheckSummary> }> {
  if (shas.length === 0) return { statuses: {} };
  const qs = new URLSearchParams({ shas: shas.join(",") });
  return req(`/repos/${handle}/${repoName}/commit-statuses?${qs}`, { token: token ?? undefined });
}

/** List workflow runs for a repo, optionally scoped to one sha or PR. */
export async function listWorkflowRuns(
  token: string | null,
  handle: string,
  repoName: string,
  opts: { sha?: string; prId?: string } = {},
): Promise<{ runs: WorkflowRun[] }> {
  const qs = new URLSearchParams();
  if (opts.sha) qs.set("sha", opts.sha);
  if (opts.prId) qs.set("prId", opts.prId);
  const suffix = qs.toString() ? `?${qs}` : "";
  return req(`/repos/${handle}/${repoName}/actions/runs${suffix}`, { token: token ?? undefined });
}

/** One workflow run with its check runs. */
export async function getWorkflowRun(
  token: string | null,
  handle: string,
  repoName: string,
  id: string,
): Promise<WorkflowRun> {
  return req(`/repos/${handle}/${repoName}/actions/runs/${id}`, { token: token ?? undefined });
}

/** Fetch a job's plain-text log. */
export async function getCheckLog(
  token: string | null,
  handle: string,
  repoName: string,
  runId: string,
  checkId: string,
): Promise<string> {
  const res = await fetch(
    `${BASE}/repos/${handle}/${repoName}/actions/runs/${runId}/checks/${checkId}/log`,
    { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) } },
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      details?: { fieldErrors?: Record<string, string[]> };
    };
    throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`, body.details?.fieldErrors);
  }
  return res.text();
}

// ─── fork lineage & sync (issue #113) ─────────────────────────────────────────

/** Direct forks of a repo the caller is allowed to see. */
export async function listForks(
  token: string | null,
  handle: string,
  repoName: string,
): Promise<{ forks: ForkSummary[] }> {
  return req(`/repos/${handle}/${repoName}/forks`, { token: token ?? undefined });
}

/**
 * Pull upstream changes into a fork's default branch. Fast-forwards when the
 * fork is behind-only; a diverged fork is reported (never force-synced), leaving
 * the caller to open a pull request from the parent instead.
 */
export async function syncFork(
  token: string,
  handle: string,
  repoName: string,
): Promise<SyncForkResult> {
  return req(`/repos/${handle}/${repoName}/sync`, { method: "POST", token });
}

/** Re-run a workflow run: creates + enqueues a fresh run for the same commit. Writer-only. */
export async function rerunWorkflowRun(
  token: string | null,
  handle: string,
  repoName: string,
  id: string,
): Promise<WorkflowRun> {
  return req(`/repos/${handle}/${repoName}/actions/runs/${id}/rerun`, {
    method: "POST",
    token: token ?? undefined,
  });
}

/** Cancel a queued/running workflow run. Writer-only; 409 if already completed. */
export async function cancelWorkflowRun(
  token: string | null,
  handle: string,
  repoName: string,
  id: string,
): Promise<WorkflowRun> {
  return req(`/repos/${handle}/${repoName}/actions/runs/${id}/cancel`, {
    method: "POST",
    token: token ?? undefined,
  });
}

// ─── design management (#121) ──────────────────────────────────────────────────
//
// Design/artifact files attach to an issue and version across uploads. FHR
// formats gain the SAME semantic diff as PR diffs; images get a visual before/
// after; everything else a byte summary — the compare `mode` selects the render.

/** List the designs attached to an issue, each with its version history. */
export async function listDesigns(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
): Promise<{ designs: Design[] }> {
  return req(`/repos/${handle}/${repoName}/issues/${number}/designs`, { token: token ?? undefined });
}

/** Upload a file as a new design or a new version of an existing one (same name). */
export async function uploadDesign(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  file: File,
): Promise<{ design: Design; version: DesignVersion }> {
  const form = new FormData();
  form.append("file", file, file.name);
  const res = await fetch(`${BASE}/repos/${handle}/${repoName}/issues/${number}/designs`, {
    method: "POST",
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: form,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      details?: { fieldErrors?: Record<string, string[]> };
    };
    throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`, body.details?.fieldErrors);
  }
  return res.json() as Promise<{ design: Design; version: DesignVersion }>;
}

/** Raw-bytes URL for one design version (auth-aware fetches wrap it in an object URL). */
export function designVersionRawUrl(
  handle: string,
  repoName: string,
  number: number,
  designId: string,
  version: number,
): string {
  return `${BASE}/repos/${handle}/${repoName}/issues/${number}/designs/${designId}/versions/${version}/raw`;
}

/**
 * Fetch a design version's bytes as a Blob (auth-aware). Wrapped in an object URL
 * by the gallery/visual-diff so <img> works on private repos without an
 * Authorization header — the same pattern the FHR file-diff viewer uses.
 */
export async function fetchDesignVersionBlob(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
  designId: string,
  version: number,
): Promise<Blob> {
  const res = await fetch(designVersionRawUrl(handle, repoName, number, designId, version), {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      details?: { fieldErrors?: Record<string, string[]> };
    };
    throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`, body.details?.fieldErrors);
  }
  return res.blob();
}

/** Compare two versions of a design (semantic / visual / binary by `mode`). */
export async function compareDesignVersions(
  token: string | null,
  handle: string,
  repoName: string,
  number: number,
  designId: string,
  from: number,
  to: number,
): Promise<DesignCompareResult> {
  return req(
    `/repos/${handle}/${repoName}/issues/${number}/designs/${designId}/compare?from=${from}&to=${to}`,
    { token: token ?? undefined },
  );
}

/** Delete a design and all its versions (author or repo writer). */
export async function deleteDesign(
  token: string,
  handle: string,
  repoName: string,
  number: number,
  designId: string,
): Promise<void> {
  return req(`/repos/${handle}/${repoName}/issues/${number}/designs/${designId}`, { method: "DELETE", token });
}

// ─── SSH keys + deploy keys (issue #116) ──────────────────────────────────────

export async function listSSHKeys(token: string): Promise<{ keys: SSHKey[] }> {
  return req("/user/keys", { token });
}

export async function addSSHKey(token: string, title: string, publicKey: string): Promise<SSHKey> {
  return req("/user/keys", { method: "POST", token, body: JSON.stringify({ title, publicKey }) });
}

export async function deleteSSHKey(token: string, id: string): Promise<void> {
  return req(`/user/keys/${id}`, { method: "DELETE", token });
}

/** Mark an SSH key as a commit-signing key (or stop) (#258). */
export async function setSSHKeySigning(token: string, id: string, signing: boolean): Promise<SSHKey> {
  return req(`/user/keys/${id}/signing`, { method: "PATCH", token, body: JSON.stringify({ signing }) });
}

// ─── Account emails, GPG keys, security log (#258) ─────────────────────────────

export async function listEmails(token: string): Promise<{ primary: string; showEmailOnCommits: boolean; emails: EmailAddress[] }> {
  return req("/users/me/emails", { token });
}

export async function addEmail(token: string, email: string): Promise<EmailAddress> {
  return req("/users/me/emails", { method: "POST", token, body: JSON.stringify({ email }) });
}

export async function verifyEmail(token: string, verifyToken: string): Promise<{ verified: boolean; email: string }> {
  return req("/users/me/emails/verify", { method: "POST", token, body: JSON.stringify({ token: verifyToken }) });
}

export async function deleteEmail(token: string, id: string): Promise<void> {
  return req(`/users/me/emails/${id}`, { method: "DELETE", token });
}

export async function makeEmailPrimary(token: string, id: string): Promise<{ primary: string }> {
  return req(`/users/me/emails/${id}/primary`, { method: "POST", token });
}

export async function setEmailPrivacy(token: string, showEmail: boolean): Promise<{ showEmail: boolean }> {
  return req("/users/me/email-privacy", { method: "PUT", token, body: JSON.stringify({ showEmail }) });
}

export async function listGpgKeys(token: string): Promise<{ keys: GpgKey[] }> {
  return req("/users/me/gpg-keys", { token });
}

export async function addGpgKey(token: string, publicKey: string): Promise<GpgKey> {
  return req("/users/me/gpg-keys", { method: "POST", token, body: JSON.stringify({ publicKey }) });
}

export async function deleteGpgKey(token: string, id: string): Promise<void> {
  return req(`/users/me/gpg-keys/${id}`, { method: "DELETE", token });
}

export async function getSecurityLog(token: string): Promise<{ events: SecurityEvent[] }> {
  return req("/users/me/security-log", { token });
}

// ─── Linked GitHub account (issue #320) ───────────────────────────────────────

export type GithubLink = { githubId: number; login: string; linkedAt: string };

/**
 * Whether linking is turned on for this server, the account linked (if any), and how
 * many items imported from GitHub under it can be claimed (#324).
 */
export async function getGithubLink(token: string): Promise<{ enabled: boolean; link: GithubLink | null; claimable: number }> {
  return req("/user/github", { token });
}

/** Step 1: the GitHub sign-in URL to send the browser to. */
export async function startGithubLink(token: string): Promise<{ url: string }> {
  return req("/user/github/start", { method: "POST", token });
}

/** Step 3: GitHub sent the browser back with a code; the server checks it and saves the link. */
export async function finishGithubLink(token: string, code: string, state: string): Promise<GithubLink> {
  return req("/user/github/finish", { method: "POST", token, body: JSON.stringify({ code, state }) });
}

export async function unlinkGithub(token: string): Promise<void> {
  return req("/user/github", { method: "DELETE", token });
}

/** Take over everything imported from GitHub under the linked account (#324). */
export async function claimGithubWork(token: string): Promise<{ claimed: number }> {
  return req("/user/github/claim", { method: "POST", token });
}

/** What a repository keeps in Git LFS against its cap (#349), and its owner against theirs (#305): its settings page. */
export type RepoLfsStorage = {
  enabled: boolean;
  /** `quotaBytes`: the repository's own cap; an older server doesn't send it. */
  repo: { objects: number; bytes: number; inheritedObjects: number; inheritedBytes: number; quotaBytes?: number };
  owner: { bytes: number; quotaBytes: number | null };
  maxObjectBytes: number;
};

export async function getRepoLfsStorage(token: string, handle: string, repoName: string): Promise<RepoLfsStorage> {
  return req(`/repos/${handle}/${repoName}/lfs`, { token });
}

export async function listDeployKeys(token: string, handle: string, repoName: string): Promise<{ keys: DeployKey[] }> {
  return req(`/repos/${handle}/${repoName}/keys`, { token });
}

export async function addDeployKey(
  token: string,
  handle: string,
  repoName: string,
  input: { title: string; publicKey: string; readOnly: boolean },
): Promise<DeployKey> {
  return req(`/repos/${handle}/${repoName}/keys`, { method: "POST", token, body: JSON.stringify(input) });
}

export async function deleteDeployKey(token: string, handle: string, repoName: string, id: string): Promise<void> {
  return req(`/repos/${handle}/${repoName}/keys/${id}`, { method: "DELETE", token });
}

/**
 * The HTTPS clone URL shown in the clone box. The API is often served from the
 * site's own origin (VITE_API_URL empty), which leaves `API_BASE` blank or
 * relative — and `git clone /git/owner/repo.git` is not a URL anyone can use.
 * So a relative base is resolved against the page's origin.
 */
export function httpsCloneUrl(opts: { apiBase: string; origin: string; handle: string; repoName: string }): string {
  const base = /^https?:\/\//i.test(opts.apiBase)
    ? opts.apiBase.replace(/\/+$/, "")
    : `${opts.origin.replace(/\/+$/, "")}${opts.apiBase ? `/${opts.apiBase.replace(/^\/+|\/+$/g, "")}` : ""}`;
  return `${base}/git/${opts.handle}/${opts.repoName}.git`;
}

/** Server configuration info (issue #154) — public, no auth required. */
export type ServerInfo = {
  sshEnabled: boolean;
  sshPort: number | null;
  sshHost: string | null;
  sshUser: string | null;
  /** SHA256 fingerprint of the server's SSH host key, for known_hosts verification. Null when SSH is off or key not yet generated. */
  sshFingerprint: string | null;
  /**
   * Every host key a client meets on the advertised port, by type: ForgeHub's own,
   * or the forwarding sshd's when SSH arrives through the host's port 22.
   * Absent from older servers.
   */
  sshFingerprints?: { type: string | null; fingerprint: string }[];
  /** Sign-up policy (FORGEHUB_REGISTRATION). "closed" means POST /auth/register is rejected. */
  registration: "open" | "closed";
  /** Whether "Link GitHub account" is turned on (#320). Absent from older servers. */
  githubLink?: boolean;
  /** The image's release tag and commit; nulls outside an image. Absent from older servers. */
  build?: { version: string | null; revision: string | null };
};

/** GET /server/info — fetch SSH config and host-key fingerprint. No auth required. */
export async function getServerInfo(): Promise<ServerInfo> {
  return req<ServerInfo>("/server/info");
}

/**
 * Build the SSH clone URL shown in the clone box (issue #116). The port comes
 * from server config; the host uses the server's explicit override when set,
 * otherwise the browser's current hostname. On the standard port 22 the URL is
 * the scp-style `forge@host:owner/repo.git` — no port, no `ssh://`, what every
 * git host shows; any other port needs the `ssh://` form to carry it. The account
 * is the server's (FORGEHUB_SSH_USER), `forge` when it says nothing.
 */
export function sshCloneUrl(opts: {
  handle: string;
  repoName: string;
  sshPort: number;
  sshHost?: string | null;
  sshUser?: string | null;
  hostname: string;
}): string {
  const host = opts.sshHost || opts.hostname;
  const user = opts.sshUser || "forge";
  if (opts.sshPort === 22) return `${user}@${host}:${opts.handle}/${opts.repoName}.git`;
  return `ssh://${user}@${host}:${opts.sshPort}/${opts.handle}/${opts.repoName}.git`;
}

// ─── Profiles: avatar + contribution graph (issue #115) ────────────────────────

/**
 * Build the avatar image URL for a handle. When `avatarKey` is known it is
 * appended as `?v=` so a re-upload busts the (immutable) browser cache. Returns
 * null when the user has no uploaded avatar, so callers can fall back to the
 * deterministic letter avatar.
 */
export function avatarSrc(handle: string, avatarKey?: string | null): string | null {
  if (!avatarKey) return null;
  return `${BASE}/users/${handle}/avatar?v=${encodeURIComponent(avatarKey)}`;
}

/** Upload (or replace) the current user's avatar. Returns the rotated token. */
export async function uploadAvatar(
  token: string,
  file: File,
): Promise<{ avatarKey: string; contentType: string; size: number }> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch(`${BASE}/users/me/avatar`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      details?: { fieldErrors?: Record<string, string[]> };
    };
    throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`, body.details?.fieldErrors);
  }
  return res.json() as Promise<{ avatarKey: string; contentType: string; size: number }>;
}

/** Social preview (#256): the image a shared link to the repository shows. PNG, JPG or GIF under 1 MB. */
export async function uploadSocialPreview(
  token: string,
  handle: string,
  repoName: string,
  file: File,
): Promise<{ socialPreviewKey: string }> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch(`${BASE}/repos/${handle}/${repoName}/social-preview`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<{ socialPreviewKey: string }>;
}

export async function deleteSocialPreview(token: string, handle: string, repoName: string): Promise<void> {
  return req(`/repos/${handle}/${repoName}/social-preview`, { method: "DELETE", token });
}

/** The image as an object URL: a private repository's can't be fetched without the token. */
export async function fetchSocialPreview(token: string | null, handle: string, repoName: string, key: string): Promise<string> {
  const res = await fetch(`${BASE}/repos/${handle}/${repoName}/social-preview?v=${encodeURIComponent(key)}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  return URL.createObjectURL(await res.blob());
}

/** A comment attachment (#253): an image or file stored in the repository, at `/attachments/<id>`. */
export type Attachment = { id: string; name: string; contentType: string; size: number; url: string };

export async function uploadAttachment(token: string, handle: string, repoName: string, file: File): Promise<Attachment> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch(`${BASE}/repos/${handle}/${repoName}/attachments`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<Attachment>;
}

/** Clear the current user's avatar. */
export async function deleteAvatar(token: string): Promise<void> {
  return req("/users/me/avatar", { method: "DELETE", token });
}

/** A user's contribution activity for the calendar heatmap (defaults to ~12 months). */
export async function getContributions(
  token: string | null,
  handle: string,
  from?: string,
  to?: string,
): Promise<Contributions> {
  const qs = new URLSearchParams();
  if (from) qs.set("from", from);
  if (to) qs.set("to", to);
  const q = qs.toString() ? `?${qs}` : "";
  return req(`/users/${handle}/contributions${q}`, { token: token ?? undefined });
}

// ─── Organizations & teams (issue #114) ──────────────────────────────────────

export async function createOrg(
  token: string,
  input: { handle: string; displayName?: string; description?: string },
): Promise<Organization> {
  return req("/orgs", { method: "POST", token, body: JSON.stringify(input) });
}

/** Orgs the caller belongs to — feeds the create-repo namespace picker. */
export async function getMyOrgs(token: string): Promise<{ orgs: Organization[] }> {
  return req("/orgs/mine", { token });
}

export async function getOrg(token: string | null, handle: string): Promise<OrgProfile> {
  return req(`/orgs/${handle}`, { token: token ?? undefined });
}

export async function updateOrg(
  token: string,
  handle: string,
  patch: { displayName?: string; description?: string | null; website?: string | null; location?: string | null },
): Promise<Organization> {
  return req(`/orgs/${handle}`, { method: "PATCH", token, body: JSON.stringify(patch) });
}

/** An organization's avatar URL, or null for the letter avatar. */
export function orgAvatarSrc(handle: string, avatarKey?: string | null): string | null {
  if (!avatarKey) return null;
  return `${BASE}/orgs/${handle}/avatar?v=${encodeURIComponent(avatarKey)}`;
}

/** Upload (or replace) an organization's avatar (owners). Returns the rotated token. */
export async function uploadOrgAvatar(token: string, handle: string, file: File): Promise<{ avatarKey: string }> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch(`${BASE}/orgs/${handle}/avatar`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<{ avatarKey: string }>;
}

export async function removeOrgAvatar(token: string, handle: string): Promise<void> {
  await req(`/orgs/${handle}/avatar`, { method: "DELETE", token });
}

export async function addOrgMember(
  token: string,
  handle: string,
  input: { handle: string; role?: OrgRole },
): Promise<void> {
  return req(`/orgs/${handle}/members`, { method: "POST", token, body: JSON.stringify(input) });
}

export async function updateOrgMember(
  token: string,
  handle: string,
  memberHandle: string,
  role: OrgRole,
): Promise<void> {
  return req(`/orgs/${handle}/members/${memberHandle}`, { method: "PATCH", token, body: JSON.stringify({ role }) });
}

export async function removeOrgMember(token: string, handle: string, memberHandle: string): Promise<void> {
  return req(`/orgs/${handle}/members/${memberHandle}`, { method: "DELETE", token });
}

export async function getOrgTeams(token: string, handle: string): Promise<{ teams: Team[] }> {
  return req(`/orgs/${handle}/teams`, { token });
}

export async function createTeam(
  token: string,
  handle: string,
  input: { name: string; slug?: string },
): Promise<Team> {
  return req(`/orgs/${handle}/teams`, { method: "POST", token, body: JSON.stringify(input) });
}

export async function deleteTeam(token: string, handle: string, slug: string): Promise<void> {
  return req(`/orgs/${handle}/teams/${slug}`, { method: "DELETE", token });
}

export async function addTeamMember(token: string, handle: string, slug: string, memberHandle: string): Promise<Team> {
  return req(`/orgs/${handle}/teams/${slug}/members`, { method: "POST", token, body: JSON.stringify({ handle: memberHandle }) });
}

export async function removeTeamMember(token: string, handle: string, slug: string, memberHandle: string): Promise<void> {
  return req(`/orgs/${handle}/teams/${slug}/members/${memberHandle}`, { method: "DELETE", token });
}

export async function grantTeamRepo(
  token: string,
  handle: string,
  slug: string,
  input: { repo: string; role: "READER" | "WRITER" },
): Promise<Team> {
  return req(`/orgs/${handle}/teams/${slug}/repos`, { method: "POST", token, body: JSON.stringify(input) });
}

export async function revokeTeamRepo(token: string, handle: string, slug: string, repoName: string): Promise<void> {
  return req(`/orgs/${handle}/teams/${slug}/repos/${repoName}`, { method: "DELETE", token });
}
