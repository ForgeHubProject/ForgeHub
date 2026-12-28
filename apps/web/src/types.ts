export type User = {
  id: string;
  handle: string;
  email: string;
  displayName: string | null;
  bio?: string | null;
  location?: string | null;
  website?: string | null;
  /** Global opt-in for email delivery of notifications. */
  emailNotifications?: boolean;
  /** Rotating cache-buster token; non-null ⇒ the user has an uploaded avatar (issue #115). */
  avatarKey?: string | null;
  createdAt?: string;
  /** Profile (#257): whether the email shows on the profile, and the time zone for local time. */
  showEmail?: boolean;
  timezone?: string | null;
};

/** v0 PAT scopes (issue #87). `admin` ⊇ `repo:write` ⊇ `repo:read`. */
export type PatScope = "repo:read" | "repo:write" | "admin";

export type PersonalAccessToken = {
  id: string;
  name: string;
  prefix: string;
  scopes: PatScope[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
};

/** An interactive login session (issue #117). */
export type SessionInfo = {
  id: string;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
  lastSeenAt: string;
  /** True for the session backing the token making the request. */
  current: boolean;
};

/** A protected-tag glob rule for a repo (issue #117). */
export type ProtectedTag = {
  id: string;
  pattern: string;
  createdAt: string;
};

// ─── Outbound webhooks (issue #87) ────────────────────────────────────────────

/** Subscribable webhook events shown as checkboxes; "*" means all. */
export type WebhookEvent = "push" | "issues" | "issue_comment" | "pull_request" | "release";

export type Webhook = {
  id: string;
  url: string;
  /** Subscribed events, or ["*"] for all. */
  events: (WebhookEvent | "*")[];
  active: boolean;
  createdAt: string;
  updatedAt: string;
};

export type WebhookDelivery = {
  id: string;
  event: string;
  statusCode: number | null;
  ok: boolean;
  durationMs: number;
  error: string | null;
  redeliveredFromId: string | null;
  createdAt: string;
};

// ─── SSH keys + deploy keys (issue #116) ──────────────────────────────────────

/** A user's SSH public key. The public key is public, so it's returned in full. */
export type SSHKey = {
  id: string;
  title: string;
  publicKey: string;
  fingerprint: string;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  signing: boolean;
  createdAt: string;
};

/** A GPG public key a user uploaded for commit signing (#258). */
export type GpgKey = {
  id: string;
  keyId: string;
  fingerprint: string;
  createdAt: string;
};

/** An alternate verified email address (#258). */
export type EmailAddress = {
  id: string;
  email: string;
  verified: boolean;
};

/** A security log row (#258). */
export type SecurityEvent = {
  id: string;
  kind: string;
  ip: string | null;
  userAgent: string | null;
  meta: string | null;
  createdAt: string;
};

/** A repo-scoped deploy key; `readOnly` false means it may also push. */
export type DeployKey = {
  id: string;
  title: string;
  publicKey: string;
  fingerprint: string;
  readOnly: boolean;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  createdAt: string;
};

export type PublicProfile = {
  id: string;
  handle: string;
  displayName: string | null;
  bio: string | null;
  location: string | null;
  website: string | null;
  /** Rotating cache-buster token; non-null ⇒ the user has an uploaded avatar (issue #115). */
  avatarKey: string | null;
  createdAt: string;
  /** Profile (#257); optional so older payloads still parse. */
  pronouns?: string | null;
  company?: string | null;
  socialLinks?: string[];
  status?: ProfileStatus | null;
  /** Null on someone else's private profile. */
  followers?: number | null;
  following?: number | null;
  viewerFollows?: boolean;
  /** Private profile (#257): activity, stars and followers are hidden from others. */
  privateProfile?: boolean;
  /** Whether the viewer blocked them (#258). */
  viewerBlocks?: boolean;
  /** Profile (#257): organizations they show, their email if they show it, their time zone. */
  organizations?: Array<{ handle: string; displayName: string; avatarKey?: string | null }>;
  email?: string | null;
  timezone?: string | null;
  showEmail?: boolean;
};

/** A reply saved for reuse in comment boxes (#258). */
export type SavedReply = { id: string; title: string; body: string; updatedAt: string };

/** Notification reasons, as the API names them. */
export type NotificationReasonKey = "SUBSCRIBED" | "COMMENT" | "MENTIONED" | "TEAM_MENTIONED" | "ASSIGNED" | "REVIEW_REQUESTED";

/** Where each reason reaches you (#258); email also needs the master switch. */
export type NotificationPrefs = {
  emailNotifications: boolean;
  reasons: Record<NotificationReasonKey, { web: boolean; email: boolean }>;
};

/** Someone you blocked (#258). */
export type BlockedUser = { handle: string; displayName: string | null; avatarKey: string | null; blockedAt: string };

/** A profile's status (#257): an emoji and a short text, until it expires. */
export type ProfileStatus = { emoji: string | null; text: string | null; expiresAt: string | null };

/** A repository's Insights (#256), from its history at one ref. */
export type RepoInsights = {
  ref: string | null;
  sha: string | null;
  weeks: Array<{ week: string; commits: number; additions: number; deletions: number }>;
  authors: Array<{
    name: string;
    commits: number;
    additions: number;
    deletions: number;
    weeks: Record<string, number>;
    user: { handle: string; displayName: string | null; avatarKey: string | null } | null;
  }>;
  days: number[][];
  scanned: number;
  truncated: boolean;
};

/** One branch update on a repository's Activity page (#256). */
export type RefActivity = {
  id: string;
  ref: string;
  kind: "push" | "force_push" | "branch_created" | "branch_deleted" | "merge";
  beforeSha: string | null;
  afterSha: string | null;
  prNumber: number | null;
  actor: { handle: string; displayName: string | null; avatarKey: string | null } | null;
  /** Commits a push added; null when unknown. */
  commits: number | null;
  createdAt: string;
};

/** A public repository on Explore (#257), with the formats it holds (official FHR handler ids). */
export type ExploreRepo = Repo & { formats: string[] };

/** One month of a profile's contribution activity (#257). */
export type ActivityMonth = {
  month: string; // "YYYY-MM"
  created: Array<{ repo: string; createdAt: string }>;
  pulls: ActivityRow[];
  issues: ActivityRow[];
  reviews: ActivityRow[];
};
export type ActivityRow = { repo: string; count: number; merged?: number; open?: number; closed?: number };

/** Someone in a followers or following list (#257). */
export type PersonCard = { handle: string; displayName: string | null; avatarKey: string | null; bio: string | null };

/** Best-effort license detection (SPDX id + the file it was read from). */
export type RepoLicense = { spdxId: string; path: string };

export type Repo = {
  id: string;
  name: string;
  description: string | null;
  visibility: "public" | "private";
  ownerHandle: string;
  fullName: string;
  /** Set when the repo is owned by an org namespace (issue #114); null for personal. */
  orgId?: string | null;
  /** Lowercase-kebab discovery topics (may be absent on older list payloads). */
  topics?: string[];
  /** Detected license — present only on the repo detail payload; null when none. */
  license?: RepoLicense | null;
  /** Fork lineage (issue #113) — populated on the repo detail payload. */
  parent?: ForkRef | null;
  /** Root of the fork chain; equals `parent` for a single-level fork. */
  source?: ForkRef | null;
  /** Number of direct forks the viewer is allowed to see. */
  forkCount?: number;
  /** Grouped star count (issue #88); absent on payloads that predate it. */
  starCount?: number;
  /**
   * What the viewer may do here (#217), from the repo detail payload: "admin"
   * (Settings), "write", "read", or null. Gate controls on this, never on
   * comparing the URL's handle with the viewer's — for an org repo those never
   * match.
   */
  viewerPermission?: "admin" | "write" | "read" | null;
  /** More settings (#256); optional so older payloads still parse. */
  hasIssues?: boolean;
  hasProjects?: boolean;
  allowAutoMerge?: boolean;
  autoCloseIssues?: boolean;
  mergeCommitMessage?: "default" | "title" | "title_description";
  squashCommitMessage?: "default" | "title" | "title_commits" | "title_description";
  isTemplate?: boolean;
  /** Social preview image (#256): changes with each upload; null when there is none. */
  socialPreviewKey?: string | null;
  suggestUpdateBranch?: boolean;
  /** Official FHR handler ids it holds, most files first (#257); on lists that compute them. */
  formats?: string[];
  /** Archived (#256): read-only until an admin unarchives it. */
  archived?: boolean;
  archivedAt?: string | null;
  /** Delete the head branch after a pull request merges (#256). */
  deleteBranchOnMerge?: boolean;
  /** Imported from GitHub (#289): its "owner/name" there, and the import's state until done. */
  importSource?: string | null;
  importStatus?: "queued" | "importing" | "failed" | null;
  importError?: string | null;
  /** What a finished import left behind (#341), for its admins until they dismiss it. */
  importNotice?: string | null;
  /** SSH transport port from server config (issue #116); null/absent = SSH disabled. */
  sshPort?: number | null;
  /** Optional explicit SSH host override; when null the browser hostname is used. */
  sshHost?: string | null;
  /** Account in SSH clone URLs (FORGEHUB_SSH_USER); absent means `forge`. */
  sshUser?: string | null;
  /** Owner merge policy (issue #119): allowed methods + preselected default. */
  allowedMergeMethods?: Array<"merge" | "squash" | "rebase">;
  defaultMergeMethod?: "merge" | "squash" | "rebase";
  createdAt: string;
  updatedAt: string;
};

/** A repo referenced in a fork chain — owner handle + repo name. */
export type ForkRef = { handle: string; name: string };

/** One entry in a repo's forks list (`GET /repos/:handle/:name/forks`). */
export type ForkSummary = {
  id: string;
  name: string;
  ownerHandle: string;
  fullName: string;
  description: string | null;
  visibility: "public" | "private";
  updatedAt: string;
};

/** Outcome of a sync-fork action (`POST /repos/:handle/:name/sync`). */
export type SyncForkResult = {
  status: "up-to-date" | "fast-forwarded" | "diverged";
  ahead: number;
  behind: number;
};

export type SnapshotSummary = {
  id: string;
  handlerId: string;
  label: string | null;
  sourceFile: string;
  schemaVersion: string;
  createdAt: string;
  gitCommitSha: string | null;
};

export type Transform = {
  position: [number, number, number];
  rotationEulerDeg: [number, number, number];
  scale: [number, number, number];
};

export type Entity = {
  id: string;
  entityId: string;
  parentEntityId: string | null;
  kind: string;
  name: string;
  path: string;
  transform: Transform | null;
  attributes: Record<string, unknown>;
  renderRef: { type: string; meshIndex: number } | null;
};

export type DiffEntitySnapshot = {
  entityId: string;
  parentEntityId: string | null;
  kind: string;
  name: string;
  path: string;
  transform: Transform | null;
  attributes: Record<string, unknown>;
};

/** Change kind in the Forge wire format. */
export type ChangeKind = "added" | "removed" | "modified";

/** Extended change type used by the gltf-scene format (includes "moved" / "unchanged" derived from children). */
export type DiffChangeType = "added" | "removed" | "modified" | "moved" | "unchanged";

/** Forge wire-format diff change node. `before`/`after` carry format-specific payloads. */
export type DiffChange = {
  path: string;
  kind: ChangeKind;
  label?: string;
  before?: unknown;
  after?: unknown;
  children?: DiffChange[];
};

export type TextDiffLineRow = {
  type: "added" | "removed" | "unchanged";
  content: string;
  oldLine: number | null;
  newLine: number | null;
};

/** Result of GET /compare — unified Forge wire format envelope. */
export type DiffResult = {
  version: "1.0";
  format: string;
  baseSnapshotId: string;
  targetSnapshotId: string;
  changes: DiffChange[];
  /** Full line-by-line diff including unchanged lines — present only for `format: "text"`. */
  lines?: TextDiffLineRow[];
};

/** Extract the gltf entity payload from a DiffChange (before ?? after). */
export function gltfEntityOf(c: DiffChange): DiffEntitySnapshot | null {
  const payload = c.before ?? c.after;
  if (!payload || typeof payload !== "object") return null;
  return payload as DiffEntitySnapshot;
}

/** Derive a DiffChangeType from a DiffChange, detecting "moved" (transform-only children). */
export function gltfChangeType(c: DiffChange): DiffChangeType {
  if (c.kind === "added") return "added";
  if (c.kind === "removed") return "removed";
  const children = c.children ?? [];
  if (children.length > 0 && children.every((ch) => ["position", "rotation", "scale"].includes(ch.path))) return "moved";
  return "modified";
}

// ─── Design management (#121) ────────────────────────────────────────────────────

/** One uploaded version of a design attached to an issue. */
export type DesignVersion = {
  version: number;
  contentType: string;
  size: number;
  /** Carries an ingested entity tree (semantic-diff capable). */
  hasSnapshot: boolean;
  /** Renders inline as an image (visual-diff capable). */
  isImage: boolean;
  uploadedBy: string | null;
  createdAt: string;
};

/** A design (named file) attached to an issue, with its version history. */
export type Design = {
  id: string;
  name: string;
  currentVersion: number;
  /** The format has an FHR handler (semantic diffing available when ingested). */
  semantic: boolean;
  isImage: boolean;
  createdBy: string | null;
  createdAt: string;
  versions: DesignVersion[];
};

/** Result of comparing two design versions — `mode` selects the render path. */
export type DesignCompareResult =
  | { mode: "semantic"; handlerId: string; format: string; version: string; from: number; to: number; changes: DiffChange[] }
  | { mode: "visual"; from: DesignVersionRef; to: DesignVersionRef }
  | { mode: "binary"; from: DesignVersionRef; to: DesignVersionRef };

export type DesignVersionRef = { version: number; contentType: string; size: number };

export type BranchInfo = {
  name: string;
  sha: string;
  subject: string;
  date: string;
  isDefault: boolean;
  protected: boolean;
  /** Commits this branch is ahead of / behind the default branch. */
  ahead?: number;
  behind?: number;
};

/** A contiguous run of lines attributed to one commit (git blame). */
export type BlameHunk = {
  sha: string;
  shortSha: string;
  author: string;
  authorMail: string;
  date: string;
  summary: string;
  startLine: number;
  endLine: number;
  lines: string[];
};

/** Result of GET /ref-compare — arbitrary ref-to-ref comparison. */
export type RefCompareResult = {
  base: string;
  head: string;
  baseSha: string | null;
  headSha: string | null;
  mergeBaseSha: string | null;
  ahead: number;
  behind: number;
  identical: boolean;
  commits: CommitInfo[];
  files: PRFileEntry[];
};

export type PRFileEntry = {
  path: string;
  oldPath?: string;
  additions: number;
  deletions: number;
  binary: boolean;
  status: "added" | "modified" | "deleted" | "renamed";
  /** Viewed by the CALLING user (issue #119); false/absent for anonymous readers. */
  viewed?: boolean;
};

/** Latest-submitted review state for one reviewer (server-computed). */
export type ReviewerSummary = {
  author: string;
  state: "approved" | "changes_requested" | "commented";
  stale: boolean;
  submittedAt: string | null;
  commitSha: string | null;
};

/** Server-computed review status surfaced on the PR detail + merge box. */
export type ReviewSummary = {
  reviewers: ReviewerSummary[];
  approvals: number;
  changesRequested: number;
  commented: number;
  staleCount: number;
  unresolvedThreads: number;
};

/** GitHub's fixed reaction set (issue #90), by shortcode. */
export type ReactionEmoji = "+1" | "-1" | "laugh" | "confused" | "heart" | "hooray" | "rocket" | "eyes";

/**
 * Grouped reaction state riding on issue/PR/comment payloads: per-emoji counts
 * (only reacted-to emoji appear) plus which of them the viewer used. Both fields
 * are optional on the payload types so older/partial payloads still parse.
 */
export type ReactionState = {
  reactions: Record<string, number>;
  viewerReacted: string[];
};

/** A position a review comment is anchored to. */
export type ReviewCommentPosition =
  | { type: "text"; line: number; side: "base" | "incoming" }
  | { type: "gltf"; entityId: string };

/** One inline review comment (thread root when inReplyToId is null). */
export type ReviewComment = {
  id: string;
  reviewId: string;
  body: string;
  author: string;
  filePath: string;
  position: ReviewCommentPosition;
  inReplyToId: string | null;
  resolved: boolean;
  resolvedAt: string | null;
  resolvedBy: string | null;
  /** True while the comment belongs to the viewer's own unsubmitted (draft) review. */
  pending: boolean;
  /** Suggested replacement for the anchored line (issue #119); null when none. */
  suggestion: string | null;
  /** True once the suggestion was committed to the head branch. */
  suggestionApplied: boolean;
  /** SHA of the head commit the apply produced; null until applied. */
  suggestionCommitSha: string | null;
  createdAt: string;
  updatedAt: string;
  // Emoji reactions (#90) — optional so older payloads still parse.
  reactions?: Record<string, number>;
  viewerReacted?: string[];
};

/** A submitted or pending pull-request review. */
export type Review = {
  id: string;
  state: "pending" | "approved" | "changes_requested" | "commented";
  body: string | null;
  author: string;
  submittedAt: string | null;
  commitSha: string | null;
  stale: boolean;
  commentCount: number;
  createdAt: string;
  updatedAt: string;
};

/** Enforced branch-protection rules (issue #85), as stored per branch. */
export type BranchProtectionRules = {
  requirePullRequest: boolean;
  requiredApprovals: number;
  requireGreenChecks: boolean;
  blockForcePush: boolean;
};

/** Protection status for a branch (settings page). */
export type BranchProtection = {
  branch: string;
  protected: boolean;
  rules: BranchProtectionRules;
};

/** One active merge-gate protection rule + whether it's satisfied. */
export type ProtectionRuleState = {
  key: "approvals" | "checks";
  label: string;
  satisfied: boolean;
  detail: string;
  /**
   * Informational caveat on a satisfied rule (e.g. green-checks passing
   * vacuously because no workflow has reported yet). Rendered as a muted info
   * line, never a blocker.
   */
  note?: string;
};

/** Server-computed branch-protection status surfaced on the merge box. */
export type ProtectionStatus = {
  branch: string;
  requiredApprovals: number;
  requireGreenChecks: boolean;
  approvals: number;
  changesRequested: number;
  checks: { total: number; passing: number; failing: number; pending: number } | null;
  rules: ProtectionRuleState[];
  blocked: boolean;
  reason: string | null;
};

/** One explicitly requested reviewer on a PR (issue #82). */
export type RequestedReviewer = {
  handle: string;
  /** "requested" until they submit a review while the request is active. */
  state: "requested" | "reviewed";
  requestedBy: string;
  requestedAt: string;
  /** The request came from a CODEOWNERS rule rather than a person (issue #89). */
  viaCodeowners?: boolean;
};

export type PullRequest = {
  id: string;
  number: number;
  title: string;
  description: string | null;
  fromBranch: string;
  toBranch: string;
  state: "open" | "merged" | "closed";
  /** Draft PR (issue #82): open but not ready — merging is blocked until /ready. */
  isDraft?: boolean;
  /** Requested-reviewer state for the sidebar; detail payload only. */
  requestedReviewers?: RequestedReviewer[];
  mergeable?: boolean | null;
  headSha?: string | null;
  reviewSummary?: ReviewSummary;
  protection?: ProtectionStatus | null;
  /** Owner merge policy (issue #119): which methods the merge box may offer. */
  mergePolicy?: {
    allowedMethods: Array<"merge" | "squash" | "rebase">;
    defaultMethod: "merge" | "squash" | "rebase";
    /** Settings (#256): whether the repository lets pull requests arm auto-merge. */
    allowAutoMerge?: boolean;
    /** Settings (#256): offer "Update branch" whenever the head is behind. */
    suggestUpdateBranch?: boolean;
  };
  /** Commits the head is behind its base (#256); 0 when up to date or closed. */
  behindBy?: number;
  /** Armed auto-merge intent (issue #119); null/absent when not armed. */
  autoMerge?: { method: "merge" | "squash" | "rebase"; by: string } | null;
  mergedAt: string | null;
  mergeMethod?: "merge" | "squash" | "rebase" | null;
  author: string;
  /** Brought over from GitHub (#289): its author's GitHub username; `author` is then the ghost. */
  importedAuthor?: string | null;
  /** Sidebar fields (#252) — optional so older payloads still parse. */
  assignee?: string | null;
  labels?: Label[];
  milestone?: MilestoneRef | null;
  /** Issues this pull request closes when merged (its `fixes #N`); detail payload only. */
  closingIssues?: Array<{ number: number; title: string; state: "open" | "closed" }>;
  createdAt: string;
  updatedAt: string;
  // Emoji reactions (#90) — optional so older payloads still parse.
  reactions?: Record<string, number>;
  viewerReacted?: string[];
};

/** Display status of a commit's git signature (Verified badge — issue #117). */
export type CommitSignatureStatus = "verified" | "signed-unverified" | "unsigned";

export type CommitSignature = {
  status: CommitSignatureStatus;
  signer: string | null;
  keyId: string | null;
};

export type CommitInfo = {
  sha: string;
  shortSha: string;
  message: string;
  subject: string;
  authorName: string;
  authorEmail: string;
  date: string;
  parents: string[];
  signature: CommitSignature;
};

export type DiffLine = {
  type: "context" | "add" | "remove";
  content: string;
  oldLineNo: number | null;
  newLineNo: number | null;
};

export type DiffHunk = {
  header: string;
  lines: DiffLine[];
};

export type FileDiff = {
  oldPath: string;
  newPath: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  binary: boolean;
  hunks: DiffHunk[];
};

export type CommitDetail = CommitInfo & {
  changedFiles: string[];
};

/** The last commit to touch one entry of a listing (issue #210). */
export type EntryCommit = { sha: string; subject: string; date: string };

/** `GET /repos/:h/:n/tree-commits`: last commit per entry, and the ref's commit count. */
export type TreeCommits = {
  ref: string | null;
  sha: string | null;
  path: string;
  commits: Record<string, EntryCommit>;
  /** False when the server stopped walking before every entry was found. */
  complete: boolean;
  totalCommits: number;
};

export type TreeEntry = {
  mode: string;
  type: "blob" | "tree";
  sha: string;
  name: string;
  path: string;
};

export type Label = {
  id: string;
  name: string;
  color: string;
  description: string | null;
};

// ─── Repo-provided issue / PR templates (issue #89) ──────────────────────────

/** One `.forgehub/ISSUE_TEMPLATE/*.md` file, front-matter split from its body. */
export type IssueTemplate = {
  path: string;
  name: string;
  about: string | null;
  /** Front-matter label NAMES, resolved against the repo's labels at compose time. */
  labels: string[];
  body: string;
};

/** The repo's single `.forgehub/PULL_REQUEST_TEMPLATE.md`, when it has one. */
export type PullRequestTemplate = {
  path: string;
  body: string;
};

export type RepoTemplates = {
  issueTemplates: IssueTemplate[];
  pullRequestTemplate: PullRequestTemplate | null;
};

/** The compact milestone reference embedded in issue / PR payloads (#83). */
export type MilestoneRef = {
  id: string;
  number: number;
  title: string;
  state: "open" | "closed";
};

/** A milestone with its computed progress (closed vs total attached items). */
export type Milestone = MilestoneRef & {
  description: string | null;
  dueOn: string | null;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
  openItems: number;
  closedItems: number;
  totalItems: number;
  percent: number;
};

export type Issue = {
  id: string;
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  author: string;
  /** Brought over from GitHub (#289): its author's GitHub username; `author` is then the ghost. */
  importedAuthor?: string | null;
  assignee: string | null;
  labels: Label[];
  commentCount: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  /** Time tracking (issue #122): whole minutes; 0 = unset. */
  estimateMinutes: number;
  spentMinutes: number;
  // Issue triage (#120) — optional so older list payloads still parse.
  pinnedAt?: string | null;
  locked?: boolean;
  lockReason?: string | null;
  // Milestone association (#83) — optional so older list payloads still parse.
  milestone?: MilestoneRef | null;
  // Emoji reactions (#90) — optional so older payloads still parse.
  reactions?: Record<string, number>;
  viewerReacted?: string[];
};

// ─── Projects: board + table over issues/PRs (issue #84) ─────────────────────

/** Which kind of subject a project item points at. */
export type ProjectSubjectType = "issue" | "pull";

/** A project row in the repo's project list (list-page card). */
export type ProjectSummary = {
  id: string;
  number: number;
  name: string;
  description: string | null;
  closed: boolean;
  itemCount: number;
  columnCount: number;
  createdAt: string;
  updatedAt: string;
};

/**
 * The hydrated issue/PR a card represents. Null when the underlying issue/PR was
 * deleted after being added — the card degrades to a muted "unavailable" state.
 */
export type ProjectItemSubject = {
  type: ProjectSubjectType;
  number: number;
  title: string;
  /** issue: open|closed · pull: open|merged|closed */
  state: string;
  labels: Label[];
  assignee: string | null;
} | null;

/** One card on the board / one row in the table. */
export type ProjectItem = {
  id: string;
  columnId: string;
  position: number;
  subjectType: ProjectSubjectType;
  subjectNumber: number;
  subject: ProjectItemSubject;
  createdAt: string;
};

/** A status column and its ordered items. */
export type ProjectColumn = {
  id: string;
  name: string;
  position: number;
  items: ProjectItem[];
};

/** The full board: ordered columns, each with ordered hydrated items. */
export type ProjectDetail = {
  id: string;
  number: number;
  name: string;
  description: string | null;
  closed: boolean;
  columns: ProjectColumn[];
  createdAt: string;
  updatedAt: string;
};

/** A named, per-user snapshot of the issue-list filter bar (issue #120). */
export type SavedFilter = {
  id: string;
  name: string;
  query: string;
  scope: "issue" | "pull_request";
  createdAt: string;
};

export type IssueComment = {
  id: string;
  body: string;
  author: string;
  /** Brought over from GitHub (#289), as on Issue. */
  importedAuthor?: string | null;
  createdAt: string;
  updatedAt: string;
  // Emoji reactions (#90) — optional so older payloads still parse.
  reactions?: Record<string, number>;
  viewerReacted?: string[];
};

export type ReleaseAsset = {
  id: string;
  name: string;
  size: number;
  contentType: string;
  downloadCount: number;
  uploader: string | null;
  createdAt: string;
};

/** An append-only conversation event (labeled, closed, merged, referenced, …). */
export type TimelineEvent = {
  id: string;
  kind: string;
  actor: string;
  createdAt: string;
  /** Per-kind denormalized payload (label name/color, assignee, ref source, …). */
  data: Record<string, unknown>;
};

export type Release = {
  id: string;
  tagName: string;
  name: string;
  body: string | null;
  isDraft: boolean;
  isPrerelease: boolean;
  author: string;
  /** Brought over from GitHub (#289): who published it there; `author` is then the ghost. */
  importedAuthor?: string | null;
  assets: ReleaseAsset[];
  createdAt: string;
  updatedAt: string;
};

export type Notification = {
  id: string;
  subjectType: "issue" | "pull_request" | "release";
  subjectId: string;
  subjectTitle: string;
  reason: "assigned" | "comment" | "review_requested" | "subscribed" | "mentioned" | "team_mentioned";
  read: boolean;
  repo: string;
  updatedAt: string;
  /** The inbox (#258); optional so older payloads still parse. */
  saved?: boolean;
  done?: boolean;
  /** The issue or pull request number and state, or the release tag. */
  number?: number | null;
  state?: "open" | "closed" | "merged" | null;
  tag?: string | null;
};

/** The inbox's views and filters (#258). */
export type InboxView = "inbox" | "saved" | "done";
export type InboxReason = "assigned" | "participating" | "mentioned" | "team_mentioned" | "review_requested" | "watching";
export type InboxAction = "read" | "unread" | "done" | "undone" | "save" | "unsave" | "unsubscribe";

// ─── Stars + watching + feed (issue #88) ─────────────────────────────────────────

/** The three-level watch subscription; see the Watch model for semantics. */
export type WatchLevel = "all" | "participating" | "ignore";

/** GET /repos/:h/:n/social — the viewer's star/watch state for the repo header. */
export type RepoSocial = {
  starCount: number;
  /** Users the repo-wide fan-out reaches (explicit ALL + implicit members). */
  watcherCount: number;
  viewerStarred: boolean;
  /** Effective level: the explicit choice, else the implicit default. */
  watchLevel: WatchLevel;
};

/** One entry of GET /feed; `type` discriminates which optional fields are set. */
export type FeedItem = {
  type: "issue_opened" | "pr_opened" | "release" | "timeline";
  id: string;
  repo: { ownerHandle: string; name: string };
  actor: string;
  createdAt: string;
  /** issue_opened / pr_opened / timeline */
  number?: number;
  title?: string;
  /** timeline */
  kind?: string;
  subjectType?: "issue" | "pull_request";
  /** release */
  tagName?: string;
  releaseName?: string;
};

export type FeedPage = {
  items: FeedItem[];
  perPage: number;
  /** Opaque cursor for the next page; null when the feed is exhausted. */
  nextCursor: string | null;
  hasMore: boolean;
};

/** One slice of the format/domain composition bar. */
export type CompositionSegment = {
  /** Stable key for deterministic coloring: handler id, ".ext", or "other". */
  format: string;
  label: string;
  bytes: number;
  fileCount: number;
  pct: number;
  /** Semantic diffing is opted in for this format (`.forge/formats`). */
  optedIn: boolean;
};

/**
 * A commit author (issue #209). `user` is set only when the author's email
 * belongs to an account that can push to the repository; anyone else is listed
 * by the name they committed under.
 */
export type Contributor = {
  name: string;
  commits: number;
  user: { handle: string; displayName: string | null; avatarKey: string | null } | null;
};

export type Contributors = { ref: string | null; sha: string | null; total: number; contributors: Contributor[] };

export type Composition = {
  ref: string;
  sha: string | null;
  totalBytes: number;
  totalFiles: number;
  segments: CompositionSegment[];
};

export type SearchRepoResult = {
  id: string;
  name: string;
  description: string | null;
  visibility: "public" | "private";
  ownerHandle: string;
  topics?: string[];
  createdAt: string;
  updatedAt: string;
};

export type SearchIssueResult = {
  id: string;
  number: number;
  title: string;
  state: "open" | "closed";
  author: string;
  createdAt: string;
  updatedAt: string;
  repo: { name: string; ownerHandle: string };
};

export type SearchUserResult = {
  id: string;
  handle: string;
  displayName: string | null;
  createdAt: string;
};

/** One matching source line inside a code-search result file. `line` is 1-based. */
export type CodeMatchLine = { line: number; preview: string };

/**
 * A code-search hit, grouped per file. `sha` is the canonical commit the ref
 * resolved to, so line links can deep-link to a permalink `#L` anchor that
 * never rots.
 */
export type SearchCodeResult = {
  repo: { ownerHandle: string; name: string };
  ref: string;
  sha: string;
  path: string;
  matches: CodeMatchLine[];
};

/** Envelope of a `type=code` search response. */
export type SearchCodeResponse = {
  type: "code";
  results: SearchCodeResult[];
  truncated: boolean;
  timedOut: boolean;
  reposSearched: number;
};

/**
 * An FHR entity hit — a structural match over ingested artifacts (e.g. a glTF
 * scene node), something byte-level code search structurally cannot surface.
 */
export type SearchEntityResult = {
  id: string;
  name: string;
  kind: string;
  path: string;
  repo: { ownerHandle: string; name: string };
  snapshot: {
    id: string;
    sourceFile: string;
    label: string | null;
    handlerId: string;
    gitCommitSha: string | null;
  };
};

// ─── Actions-style CI: workflow runs + check runs (issue #86) ────────────────────

export type CiStatus = "queued" | "running" | "completed";
export type CiConclusion = "success" | "failure" | "cancelled" | null;

/** Aggregate check counts for a commit — the /check-summary contract shape. */
export type CheckSummary = { total: number; passing: number; failing: number; pending: number };

/** Single-glyph rollup used by the status dots. */
export type CheckState = "success" | "failure" | "cancelled" | "pending" | "none";

export type CheckRun = {
  id: string;
  jobId: string;
  jobName: string;
  status: CiStatus;
  conclusion: CiConclusion;
  startedAt: string | null;
  completedAt: string | null;
  hasLog: boolean;
};

export type WorkflowRun = {
  id: string;
  commitSha: string;
  shortSha: string;
  trigger: "push" | "pull_request";
  ref: string | null;
  prId: string | null;
  workflowName: string;
  workflowPath: string;
  status: CiStatus;
  conclusion: CiConclusion;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  /** Set when this run was created by re-running another run; points at its id. */
  rerunOfId: string | null;
  summary: CheckSummary;
  checkRuns: CheckRun[];
};

// ─── Contribution graph (issue #115) ──────────────────────────────────────────

/** One UTC day with a non-zero contribution count. */
export type ContributionDay = { date: string; count: number };

/**
 * A user's contribution activity over a window. `days` is sparse (only dates
 * with count > 0, ascending); the calendar heatmap fills the empty cells.
 */
export type Contributions = {
  days: ContributionDay[];
  total: number;
  from: string;
  to: string;
};

// ─── Organizations & teams (issue #114) ──────────────────────────────────────

/** Caller's role in an org, or null when they aren't a member. */
export type OrgRole = "OWNER" | "MEMBER";

/** An organization summary as returned by the org endpoints. */
export type Organization = {
  id: string;
  handle: string;
  displayName: string;
  description: string | null;
  /** Profile, as on GitHub: an http(s) address, a place, and the avatar's cache-buster (null = letter). */
  website: string | null;
  location: string | null;
  avatarKey: string | null;
  createdAt: string;
  /** The requesting user's role, or null for non-members. */
  viewerRole: OrgRole | null;
  memberCount: number;
  teamCount: number;
  /** Your membership shows on your profile (#257); only in your own list. */
  publicMember?: boolean;
};

/** A member row in an org's roster. */
export type OrgMember = {
  id: string;
  handle: string;
  displayName: string | null;
  role: OrgRole;
  joinedAt: string;
};

/** A team's repo grant (READER = read, WRITER = read + write). */
export type TeamRepoGrant = {
  repoId: string;
  name: string;
  role: "READER" | "WRITER";
};

/** A team with its members and repo grants. */
export type Team = {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  members: Array<{ id: string; handle: string; displayName: string | null }>;
  repos: TeamRepoGrant[];
};

/** GET /orgs/:handle — the org profile payload. */
export type OrgProfile = {
  org: Organization;
  /** Member roster; empty for non-members. */
  members: OrgMember[];
  /** Repos in the org the caller can see. */
  repos: Repo[];
};
