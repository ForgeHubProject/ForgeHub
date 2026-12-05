import { z } from "zod";

/**
 * Handles that would shadow one of the site's own pages: `/:handle` is a
 * profile, so a user named "issues" would hide /issues (#255).
 */
export const RESERVED_HANDLES = new Set([
  "about", "attachments", "explore", "feed", "ghost", "import", "issues", "login", "logout", "new", "notifications",
  "organizations", "orgs", "pulls", "search", "settings", "stars", "topics", "trending",
]);

/** GitHub-style username: alphanumeric + hyphen, no leading/trailing hyphen, 1–39 chars. */
export const handleSchema = z
  .string()
  .min(1)
  .max(39)
  .regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/);

/** A handle for a NEW user or organization: also not one of the site's pages. */
export const newHandleSchema = handleSchema.refine((h) => !RESERVED_HANDLES.has(h.toLowerCase()), "That name is reserved");

/** Repo slug: same rules, typical GitHub repo name length. */
export const repoNameSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9._-]+$/);

export const registerBodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(128),
  handle: newHandleSchema,
  displayName: z.string().min(1).max(120).optional(),
});

export const loginBodySchema = z.object({
  /**
   * Sign-in identifier: an email address or a handle, same as GitHub's
   * "Username or email address" field. The two grammars cannot collide —
   * handleSchema forbids "@" — so the route tells them apart by that
   * character alone. The wire field keeps its historical name `email` so
   * existing clients are untouched.
   *
   * Trimmed BEFORE validation: both grammars reject surrounding whitespace,
   * so a pasted trailing space would otherwise 400 a perfectly good
   * identifier — and a post-parse trim can never run. (Passwords are not
   * trimmed; a space there may be real.)
   */
  email: z.preprocess(
    (v) => (typeof v === "string" ? v.trim() : v),
    z.union([z.string().email(), handleSchema]),
  ),
  password: z.string().min(1).max(128),
});

/** v0 PAT scope set (issue #87). See src/scopes.ts for the hierarchy + defaults. */
export const patScopeSchema = z.enum(["repo:read", "repo:write", "admin"]);

export const createTokenBodySchema = z.object({
  name: z.string().min(1).max(120),
  expiresInDays: z.number().int().positive().max(3650).optional(),
  /** Optional subset; when omitted the token is minted with the full scope set. */
  scopes: z.array(patScopeSchema).optional(),
});

export const repoVisibilitySchema = z.enum(["public", "private"]);
export const collaboratorRoleSchema = z.enum(["reader", "writer"]);

/**
 * A GitHub token a person gives for an import (#319): GitHub's token characters only, so it
 * can never break out of the header it is sent in.
 */
export const githubTokenSchema = z.string().trim().regex(/^[A-Za-z0-9_]{20,255}$/, "Enter a GitHub token");

export const createRepoBodySchema = z.object({
  name: repoNameSchema,
  description: z.string().max(2000).optional(),
  /** Defaults to `private` if omitted. */
  visibility: repoVisibilitySchema.optional().default("private"),
  /**
   * Target owning namespace (issue #114). Omitted / the caller's own handle ⇒ a
   * personal repo; an org handle the caller is a member of ⇒ a repo owned by that
   * org. Validated against the shared handle space in the route.
   */
  owner: handleSchema.optional(),
  /** Start from a template repository (#256): "owner/name". */
  template: z.string().regex(/^[\w.-]+\/[\w.-]+$/).optional(),
  /**
   * Import a GitHub repository (#289): its URL or "owner/name", parsed strictly in
   * the route. The import is public or private like its source and takes its
   * description (unless one is given), topics and default branch.
   */
  importFrom: z.string().max(200).optional(),
  /** With `importFrom`: bring its labels, milestones, issues and comments too (#289, phase 2). */
  importIssues: z.boolean().optional(),
  /** With `importFrom`: the person's GitHub token, needed for a private repository (#319). */
  githubToken: githubTokenSchema.optional(),
});

/** POST …/import/retry and …/import/issues/retry: the person's GitHub token, given again (#319). */
export const importRetryBodySchema = z.object({ githubToken: githubTokenSchema.optional() }).nullish();

/** A pull-request merge method (issue #119). */
export const mergeMethodSchema = z.enum(["merge", "squash", "rebase"]);

export const updateRepoBodySchema = z.object({
  description: z.string().max(2000).nullable().optional(),
  visibility: repoVisibilitySchema.optional(),
  // Merge policy (issue #119): the allowed-method set must stay non-empty, and
  // the default must land inside it (cross-field rule checked in the route,
  // since either field may arrive alone).
  allowedMergeMethods: z.array(mergeMethodSchema).nonempty().optional(),
  defaultMergeMethod: mergeMethodSchema.optional(),
  // Repository settings (#256).
  defaultBranch: z.string().min(1).max(255).regex(/^[\w/._-]+$/).optional(),
  archived: z.boolean().optional(),
  deleteBranchOnMerge: z.boolean().optional(),
  hasIssues: z.boolean().optional(),
  hasProjects: z.boolean().optional(),
  allowAutoMerge: z.boolean().optional(),
  autoCloseIssues: z.boolean().optional(),
  mergeCommitMessage: z.enum(["default", "title", "title_description"]).optional(),
  squashCommitMessage: z.enum(["default", "title", "title_commits", "title_description"]).optional(),
  isTemplate: z.boolean().optional(),
  suggestUpdateBranch: z.boolean().optional(),
});

export const transferRepoBodySchema = z.object({
  newOwner: handleSchema,
});

export const renameRepoBodySchema = z.object({
  name: repoNameSchema,
});

export const addCollaboratorBodySchema = z.object({
  handle: handleSchema,
  role: collaboratorRoleSchema.optional().default("reader"),
});

// ─── Stars + watching (issue #88) ─────────────────────────────────────────────

/** PUT /repos/:handle/:name/watch — the three-level subscription choice. */
export const watchLevelSchema = z.enum(["all", "participating", "ignore"]);
export const setWatchBodySchema = z.object({
  level: watchLevelSchema,
});

/**
 * A single repo topic: GitHub-style lowercase-kebab (letters/digits/hyphens, no
 * leading/trailing hyphen, no doubled hyphens), 1–35 chars. Validated on the way
 * in so the stored set stays clean and click-to-search links are predictable.
 */
export const topicSchema = z
  .string()
  .min(1)
  .max(35)
  .regex(/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,34}$/, "Topics must be lowercase letters, digits, and single hyphens");

/** PUT /repos/:handle/:name/topics — the full replacement set (max 20, deduped by the route). */
export const updateTopicsBodySchema = z.object({
  topics: z.array(topicSchema).max(20),
});

// ─── Webhooks (issue #87) ──────────────────────────────────────────────────────

/** Subscribable outbound-webhook event names. `ping` is server-internal only. */
export const WEBHOOK_EVENTS = ["push", "issues", "issue_comment", "pull_request", "release"] as const;
export const webhookEventSchema = z.enum(WEBHOOK_EVENTS);

export const createWebhookBodySchema = z.object({
  url: z.string().url().max(2000),
  secret: z.string().min(1).max(500),
  /** Subscribed events; when omitted the hook receives all ("*"). */
  events: z.array(webhookEventSchema).min(1).optional(),
  active: z.boolean().optional(),
});

export const updateWebhookBodySchema = z.object({
  url: z.string().url().max(2000).optional(),
  secret: z.string().min(1).max(500).optional(),
  events: z.array(webhookEventSchema).min(1).optional(),
  active: z.boolean().optional(),
});

// ─── SSH keys + deploy keys (issue #116) ──────────────────────────────────────

/** POST /user/keys — a user's named SSH public key. */
export const createSSHKeyBodySchema = z.object({
  title: z.string().min(1).max(120),
  /** Raw OpenSSH public-key line ("type base64 [comment]"). Parsed + fingerprinted server-side. */
  publicKey: z.string().min(1).max(16384),
});

/** POST /repos/:handle/:name/keys — a repo deploy key (read-only unless granted write). */
export const createDeployKeyBodySchema = z.object({
  title: z.string().min(1).max(120),
  publicKey: z.string().min(1).max(16384),
  /** Defaults to read-only (clone/pull only) when omitted. */
  readOnly: z.boolean().optional(),
});

// ─── Organizations & teams (issue #114) ──────────────────────────────────────

/** Org role in the membership API. */
export const orgRoleSchema = z.enum(["OWNER", "MEMBER"]);
/** Team → repo grant role. */
export const teamAccessRoleSchema = z.enum(["READER", "WRITER"]);

/** POST /orgs — create an org. `handle` shares the user handle space. */
export const createOrgBodySchema = z.object({
  handle: newHandleSchema,
  displayName: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
});

/**
 * POST /import/github/orgs/:login (#308): into a new organization or one the caller
 * owns, which of its public repositories, and the name each gets here.
 */
export const importGithubOrgBodySchema = z.object({
  into: z.discriminatedUnion("create", [
    z.object({
      create: z.literal(true),
      handle: newHandleSchema,
      displayName: z.string().trim().min(1).max(120).optional(),
      description: z.string().max(2000).optional(),
      // The GitHub organization's profile, as the lookup gave it.
      website: z.string().max(255).refine(isWebAddress).optional(),
      location: z.string().trim().max(120).optional(),
      avatarUrl: z.string().max(500).refine(isGithubAvatarUrl).optional(),
    }),
    z.object({ create: z.literal(false), handle: handleSchema }),
  ]),
  repos: z
    .array(z.object({ name: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/), as: repoNameSchema }))
    .min(1)
    .max(1000),
  importIssues: z.boolean().optional().default(false),
  /** The person's GitHub token: the organization's private repositories come over with it, private (#319). */
  githubToken: githubTokenSchema.optional(),
});

/** PATCH /orgs/:handle — org profile settings (OWNER only). */
/** Only GitHub's avatar host is ever fetched for an organization's picture (#308). */
export function isGithubAvatarUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "avatars.githubusercontent.com" && !url.username && !url.password && !url.port;
  } catch {
    return false;
  }
}

/** A web address shown on a profile: http or https only, so a link can't run script. */
export function isWebAddress(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

export const updateOrgBodySchema = z.object({
  displayName: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  // Empty clears it, as null does.
  website: z
    .string()
    .trim()
    .max(255)
    .refine((v) => v === "" || isWebAddress(v), "Enter a web address starting with http:// or https://")
    .nullable()
    .optional(),
  location: z.string().trim().max(120).nullable().optional(),
});

/** POST /orgs/:handle/members — add a member by handle at a role. */
export const addOrgMemberBodySchema = z.object({
  handle: handleSchema,
  role: orgRoleSchema.optional().default("MEMBER"),
});

/** PATCH /orgs/:handle/members/:memberHandle — change a member's role. */
export const updateOrgMemberBodySchema = z.object({
  role: orgRoleSchema,
});

/** Team slug: same rules as a handle (URL-safe within its org). */
export const teamSlugSchema = handleSchema;

/** POST /orgs/:handle/teams — create a team. `slug` defaults from `name`. */
export const createTeamBodySchema = z.object({
  name: z.string().min(1).max(120),
  slug: teamSlugSchema.optional(),
});

/** PATCH /orgs/:handle/teams/:slug — rename a team. */
export const updateTeamBodySchema = z.object({
  name: z.string().min(1).max(120).optional(),
  slug: teamSlugSchema.optional(),
});

/** POST /orgs/:handle/teams/:slug/members — add a user to a team. */
export const addTeamMemberBodySchema = z.object({
  handle: handleSchema,
});

/** POST /orgs/:handle/teams/:slug/repos — grant a team access to an org repo. */
export const grantTeamRepoBodySchema = z.object({
  repo: repoNameSchema,
  role: teamAccessRoleSchema.optional().default("READER"),
});
