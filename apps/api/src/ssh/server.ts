import { spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import ssh2 from "ssh2";
import type { AuthContext, PublicKeyAuthContext, ServerChannel, Session } from "ssh2";
import { bareRepoPathFromKey, sshHostKeyPath } from "../git-storage.js";
import { preparePushProtection, pusherEnv, runPostReceiveEffects, snapshotHeadShas } from "../git-push-shared.js";
import { prisma } from "../prisma.js";
import { resolveRepo, canRead, canWrite, redirectedRepoId, repoAccessInclude, type RepoAccessInput } from "../repo-access.js";
import { fingerprintFromRaw } from "./keys.js";
import { generateEd25519KeyPair, isTruncatedEd25519Key } from "./keygen.js";
import { resolveActorByFingerprint, touchSshKey, touchDeployKey, type SshActor } from "./store.js";
import { KEYS_USER, KEY_LOOKUP_COMMAND, decodeForwardUser, forwardKeys, isForwardKey, isOwnAddress, isPrivateAddress } from "./forward.js";
import { lfsEnabled } from "../lfs/settings.js";
import { lfsAuthenticateAnswer, type LfsOperation } from "../lfs/ssh.js";
import { configuredSiteOrigin } from "../site-origin.js";

const { Server, utils: sshUtils } = ssh2;

// ─── auth rate-limiter (issue #154) ──────────────────────────────────────────
//
// Tracks failed publickey authentication attempts per source IP. After
// MAX_FAILURES failures within WINDOW_MS, further auth requests from that IP
// are rejected immediately for the remainder of the window. In-memory only —
// resets on restart — which is intentional: DoS/stuffing attacks are typically
// short-lived bursts; a persistent store would add complexity with little benefit
// at this scale.

const MAX_FAILURES = 5;
const WINDOW_MS = 60_000; // 1 minute

type FailRecord = { count: number; windowStart: number };
const failMap = new Map<string, FailRecord>();

/** Returns true if the IP is currently rate-limited (too many recent failures). */
export function isRateLimited(ip: string): boolean {
  const rec = failMap.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.windowStart > WINDOW_MS) {
    failMap.delete(ip);
    return false;
  }
  return rec.count >= MAX_FAILURES;
}

/** Record one failed auth attempt for an IP. */
export function recordAuthFailure(ip: string): void {
  const now = Date.now();
  const rec = failMap.get(ip);
  if (!rec || now - rec.windowStart > WINDOW_MS) {
    failMap.set(ip, { count: 1, windowStart: now });
  } else {
    rec.count += 1;
  }
}

/** Reset the failure record for an IP on successful auth (avoid penalising legit retries). */
export function resetAuthFailures(ip: string): void {
  failMap.delete(ip);
}

/**
 * Remove all expired failure records. Called periodically by startSshServer.
 *
 * `isRateLimited` already drops an expired record when it reads one, but that only
 * fires for an IP that comes back. An IP that fails five times and is never seen
 * again keeps its entry forever, so a scan across many source addresses grows
 * `failMap` without bound. This is the only thing that reclaims those.
 */
export function sweepExpiredFailures(): void {
  const now = Date.now();
  for (const [ip, rec] of failMap) {
    if (now - rec.windowStart > WINDOW_MS) {
      failMap.delete(ip);
    }
  }
}

/**
 * How many IPs `failMap` is currently holding. Test seam — nothing in the server
 * reads it.
 *
 * The sweep is invisible through `isRateLimited`: that function lazily deletes an
 * expired record as it reads it, so it answers `false` for an expired IP whether or
 * not the sweep ever ran. A test written against it passes with the sweep gutted to
 * a no-op (verified). Retention is only observable as a count.
 */
export function failureRecordCount(): number {
  return failMap.size;
}

/**
 * SSH git transport (issue #116).
 *
 * A Node ssh2 server that authenticates by matching the presented public key's
 * SHA256 fingerprint to an SSHKey (→ acting user) or a DeployKey (→ repo-scoped
 * actor), then invokes `git upload-pack` / `git receive-pack` on the bare repo —
 * reusing the SAME access checks and post-receive ingestion as smart-HTTP
 * (`routes/git-http.ts` + `git-push-shared.ts`). Hard-off unless FORGEHUB_SSH_PORT
 * is set (mirroring how CI gates on FORGEHUB_CI). Only `publickey` auth and only
 * the two git exec commands, plus `git-lfs-authenticate` (lfs/ssh.ts), are
 * accepted — no shell, no pty, no port forwarding.
 */

/** No real git command is anywhere near this long; refuse before running a regex on it. */
const MAX_COMMAND_LENGTH = 4096;

type GitService = "git-upload-pack" | "git-receive-pack";

type ParsedGitCommand = { service: GitService; ownerHandle: string; repoName: string };

// ─── command parsing ──────────────────────────────────────────────────────────

/**
 * Parse `git-upload-pack '<path>'` / `git-receive-pack '<path>'` into a service +
 * owner/repo. Tolerates single/double quotes around the path, a missing leading
 * slash, and an optional `.git` suffix. Returns null for anything else — the exec
 * channel accepts ONLY these two commands.
 */
export function parseGitCommand(command: string): ParsedGitCommand | null {
  if (command.length > MAX_COMMAND_LENGTH) return null;
  const trimmed = command.trim();
  const m = /^(git-upload-pack|git-receive-pack)\s+(.+)$/.exec(trimmed);
  if (!m) return null;
  const path = parseRepoPath(m[2]);
  return path ? { service: m[1] as GitService, ...path } : null;
}

/** `'/owner/repo.git'` and its variants (quotes, leading slash and `.git` all optional) → owner/repo. */
function parseRepoPath(raw: string): { ownerHandle: string; repoName: string } | null {
  let arg = raw.trim();
  if ((arg.startsWith("'") && arg.endsWith("'")) || (arg.startsWith('"') && arg.endsWith('"'))) {
    arg = arg.slice(1, -1);
  }
  arg = arg.trim().replace(/^\/+/, "").replace(/\.git$/i, "");
  const segments = arg.split("/").filter(Boolean);
  if (segments.length !== 2) return null;
  return { ownerHandle: segments[0].toLowerCase(), repoName: segments[1].toLowerCase() };
}

type ParsedLfsCommand = { ownerHandle: string; repoName: string; operation: LfsOperation };

/**
 * `git-lfs-authenticate <path> <download|upload>`, which git-lfs runs to find a
 * repository's LFS endpoint when its remote is SSH (lfs/ssh.ts). git-lfs sends
 * the path unquoted, as the remote URL has it; quotes are tolerated anyway.
 */
export function parseLfsAuthenticateCommand(command: string): ParsedLfsCommand | null {
  if (command.length > MAX_COMMAND_LENGTH) return null;
  const m = /^git-lfs-authenticate\s+('[^']*'|"[^"]*"|\S+)\s+(download|upload)$/.exec(command.trim());
  if (!m) return null;
  const path = parseRepoPath(m[1]!);
  return path ? { ...path, operation: m[2] as LfsOperation } : null;
}

// ─── access decisions ─────────────────────────────────────────────────────────

export type AccessDecision = { allowed: true } | { allowed: false; reason: string };

type RepoForAccess = RepoAccessInput & { id: string; storageKey?: string | null };

/**
 * Decide whether `actor` may run `service` against `repo`. User SSH keys delegate
 * to `canRead`/`canWrite` from repo-access — identical to the HTTP checks and
 * org/team-aware. A deploy key is repo-scoped: cross-repo use is refused, read is
 * always granted on its own repo, write only when not flagged read-only.
 */
export function decideAccess(actor: SshActor, repo: RepoForAccess, service: GitService): AccessDecision {
  const wantsWrite = service === "git-receive-pack";

  if (actor.kind === "anonymous") {
    if (wantsWrite) {
      return { allowed: false, reason: "Write access denied: this SSH key is not registered. Add it at Settings → SSH keys" };
    }
    return repo.visibility === "PUBLIC" ? { allowed: true } : { allowed: false, reason: "Repository not found" };
  }

  if (actor.kind === "user") {
    if (wantsWrite) {
      return canWrite(repo, actor.userId) ? { allowed: true } : { allowed: false, reason: "Write access denied" };
    }
    return canRead(repo, actor.userId) ? { allowed: true } : { allowed: false, reason: "Repository not found" };
  }

  // Deploy key: repo-scoped credential.
  if (actor.repoId !== repo.id) {
    return { allowed: false, reason: "This deploy key is not authorized for this repository" };
  }
  if (wantsWrite && actor.readOnly) {
    return { allowed: false, reason: "This deploy key is read-only" };
  }
  return { allowed: true };
}

// ─── host key ─────────────────────────────────────────────────────────────────

/**
 * Load the persisted host key, generating an ed25519 one on first start.
 *
 * A key that an earlier ForgeHub generated with ssh2's truncation bug
 * (ssh/keygen.ts) can never be parsed, and used to stop the API from starting on
 * every boot. It never served a connection, so no client has its fingerprint:
 * it is moved aside to `host_key.unparsable` and replaced. Any other key is
 * returned as found — one an admin put there is theirs to fix.
 */
export async function loadOrCreateHostKey(
  log: Pick<FastifyBaseLogger, "info" | "warn">,
  keyPath: string = sshHostKeyPath(),
): Promise<string> {
  let existing: string | null = null;
  try {
    existing = await readFile(keyPath, "utf8");
  } catch {
    /* first start */
  }
  if (existing !== null) {
    if (!(isTruncatedEd25519Key(existing) && sshUtils.parseKey(existing) instanceof Error)) return existing;
    await rename(keyPath, `${keyPath}.unparsable`);
    log.warn(
      `SSH host key at ${keyPath} was generated truncated (an ssh2 bug) and can never be parsed; ` +
        `moved it to ${keyPath}.unparsable and generating a new one`,
    );
  }
  const pair = generateEd25519KeyPair();
  await mkdir(path.dirname(keyPath), { recursive: true });
  await writeFile(keyPath, pair.private, { mode: 0o600 });
  await writeFile(`${keyPath}.pub`, pair.public, { mode: 0o644 });
  log.info(`Generated SSH host key at ${keyPath}`);
  return pair.private;
}

// ─── exec handling ────────────────────────────────────────────────────────────

/** End the channel with a stderr message and a non-zero exit status. */
function fail(stream: ServerChannel, message: string, code = 128): void {
  try {
    stream.stderr.write(`ForgeHub: ${message}\n`);
    stream.exit(code);
    stream.end();
  } catch {
    /* channel already gone */
  }
}

/** The repository a command names; a renamed repository's old name still works over SSH (#256). */
async function findRepoForSsh(ownerHandle: string, repoName: string) {
  const repo = await resolveRepo(ownerHandle, repoName);
  if (repo) return repo;
  const id = await redirectedRepoId(ownerHandle, repoName);
  return id ? prisma.repo.findFirst({ where: { id }, include: repoAccessInclude }) : null;
}

/** Record that the key was used, best effort. */
function touchKey(actor: SshActor, ip: string): void {
  if (actor.kind === "user") touchSshKey(actor.sshKeyId, ip);
  else if (actor.kind === "deploy") touchDeployKey(actor.deployKeyId, ip);
}

/**
 * Answer `git-lfs-authenticate`: where the repository's LFS endpoint is, with a
 * sign-in for it as this key (lfs/ssh.ts). Access is decided as for the git
 * command it stands beside: a download as a clone, an upload as a push.
 */
async function handleLfsAuthenticate(
  actor: SshActor,
  parsed: ParsedLfsCommand,
  stream: ServerChannel,
  ip: string,
): Promise<void> {
  if (!lfsEnabled()) {
    fail(stream, "Git LFS is turned off on this server.", 1);
    return;
  }
  const repo = await findRepoForSsh(parsed.ownerHandle, parsed.repoName);
  if (!repo || !repo.storageKey) {
    fail(stream, "repository not found", 1);
    return;
  }
  const decision = decideAccess(actor, repo, parsed.operation === "upload" ? "git-receive-pack" : "git-upload-pack");
  if (!decision.allowed) {
    fail(stream, decision.reason, 1);
    return;
  }
  // The endpoint is HTTPS, at the site's own address, which an SSH connection doesn't carry.
  const origin = configuredSiteOrigin();
  if (!origin) {
    fail(stream, "Git LFS over SSH needs this server's PUBLIC_URL set. Until then, use the HTTPS remote for LFS.", 1);
    return;
  }
  const who =
    actor.kind === "user"
      ? { userId: actor.userId, sshKeyId: actor.sshKeyId }
      : actor.kind === "deploy"
        ? { deployKeyId: actor.deployKeyId }
        : {};
  const answer = lfsAuthenticateAnswer(origin, parsed, { repoId: repo.id, operation: parsed.operation, ...who });
  touchKey(actor, ip);
  stream.write(`${JSON.stringify(answer)}\n`);
  stream.exit(0);
  stream.end();
}

async function handleExec(
  app: FastifyInstance,
  actor: SshActor,
  command: string,
  stream: ServerChannel,
  ip: string,
): Promise<void> {
  const lfs = parseLfsAuthenticateCommand(command);
  if (lfs) {
    await handleLfsAuthenticate(actor, lfs, stream, ip);
    return;
  }
  const parsed = parseGitCommand(command);
  if (!parsed) {
    // git-lfs tries git-lfs-transfer first and, refused, asks git-lfs-authenticate instead.
    fail(stream, "only 'git-upload-pack', 'git-receive-pack' and 'git-lfs-authenticate' are supported over SSH");
    return;
  }

  const repo = await findRepoForSsh(parsed.ownerHandle, parsed.repoName);
  if (!repo || !repo.storageKey) {
    fail(stream, "repository not found");
    return;
  }

  const decision = decideAccess(actor, repo, parsed.service);
  if (!decision.allowed) {
    fail(stream, decision.reason);
    return;
  }

  const storageKey = repo.storageKey;
  const repoPath = bareRepoPathFromKey(storageKey);
  // A deploy-key push has no user; attribute its downstream events to the repo
  // owner (who authorized the deploy key), so webhooks/CI still fire with a sender.
  const actorUserId = actor.kind === "user" ? actor.userId : repo.ownerId;

  if (parsed.service === "git-receive-pack") {
    await preparePushProtection(app, repo.id, storageKey, repoPath);
  }
  const shasBefore = parsed.service === "git-receive-pack" ? await snapshotHeadShas(repoPath) : null;

  // Spawn the real git server command against the bare repo. NOTE: we deliberately
  // do NOT set FORGEHUB_INTERNAL_PUSH, so receive-pack hits the pre-receive
  // branch-protection hook exactly like an HTTP push.
  const subcommand = parsed.service.replace("git-", ""); // "upload-pack" | "receive-pack"
  // A deploy key holds no Git LFS locks, so its push is checked against all of them.
  const env = pusherEnv(actor.kind === "user" ? actor.userId : undefined);
  const child = spawn("git", [subcommand, repoPath], { stdio: ["pipe", "pipe", "pipe"], env });

  // Pipe channel <-> git stdio. end:false on the outbound pipes so we can send the
  // exit-status BEFORE closing the channel (git clients read the exit code).
  stream.pipe(child.stdin);
  child.stdout.pipe(stream, { end: false });
  child.stderr.pipe(stream.stderr, { end: false });

  const killChild = () => {
    if (!child.killed) child.kill();
  };
  stream.on("close", killChild);
  stream.on("error", killChild);

  child.on("error", (err) => {
    app.log.error({ err }, "ssh: failed to spawn git");
    fail(stream, "internal error", 1);
  });

  child.on("close", (code) => {
    if (parsed.service === "git-receive-pack" && shasBefore) {
      void runPostReceiveEffects(app, { id: repo.id, storageKey }, actorUserId, repoPath, shasBefore);
    }
    touchKey(actor, ip);
    try {
      stream.exit(code ?? 0);
      stream.end();
    } catch {
      /* channel already gone */
    }
  });
}

// ─── connection wiring ────────────────────────────────────────────────────────

/** What a connection is bound to once authenticated: a git actor, or the host's key lookup (ssh/forward.ts). */
export type BoundActor = SshActor | { kind: "keylookup" };

/**
 * `forgehub-authorized-key <fingerprint>` — for the host sshd's AuthorizedKeysCommand.
 * Prints the registered public key with that fingerprint (public information), or
 * exits 1 when there is none.
 */
async function handleKeyLookup(command: string, stream: ServerChannel): Promise<void> {
  const m = new RegExp(`^${KEY_LOOKUP_COMMAND}\\s+(SHA256:[A-Za-z0-9+/]{43})$`).exec(command.trim());
  const found = m ? await resolveActorByFingerprint(m[1]) : null;
  if (!found) {
    fail(stream, "no such key", 1);
    return;
  }
  stream.write(`${found.publicKey}\n`);
  stream.exit(0);
  stream.end();
}

function onSession(app: FastifyInstance, actor: BoundActor, ip: string, accept: () => Session): void {
  const session = accept();
  session.on("exec", (execAccept, execReject, info) => {
    const stream = execAccept();
    if (actor.kind === "keylookup") {
      void handleKeyLookup(info.command, stream).catch(() => fail(stream, "internal error", 1));
      return;
    }
    void handleExec(app, actor, info.command, stream, ip).catch((err) => {
      app.log.error({ err }, "ssh exec handler crashed");
      fail(stream, "internal error", 1);
    });
  });
  // Interactive shells, ptys, and subsystems (sftp/scp) are not offered.
  session.on("shell", (_accept, reject) => reject());
  session.on("pty", (_accept, reject) => reject());
  session.on("subsystem", (_accept, reject) => reject());
}

/** Exported as a test seam — the ssh2 `Server` wiring in `startSshServer` is the only production caller. */
export function onAuthentication(
  app: FastifyInstance,
  ctx: AuthContext,
  ip: string,
  bind: (actor: BoundActor, ip?: string) => void,
): void {
  if (ctx.method !== "publickey") {
    ctx.reject(["publickey"]);
    return;
  }

  // Forwarded connections from the host's sshd (ssh/forward.ts): only a configured
  // forward key may use these usernames; anyone else falls through to normal auth,
  // where a username carries no meaning.
  if (ctx.username === KEYS_USER || ctx.username?.startsWith("fwd.")) {
    const keys = forwardKeys();
    if (keys.length > 0) {
      onForwardedAuthentication(app, ctx, ip, bind, keys);
      return;
    }
  }

  if (isRateLimited(ip)) {
    app.log.warn({ ip }, "ssh: auth rejected — rate limit exceeded");
    ctx.reject();
    return;
  }

  void (async () => {
    const fingerprint = fingerprintFromRaw(ctx.key.data);
    const registered = await resolveActorByFingerprint(fingerprint);
    // An unregistered key is not an auth failure: SSH has no anonymous mode, so any
    // key that proves possession is let in as a read-only visitor (public repos only).
    const actor: SshActor = registered ?? { kind: "anonymous" };
    const publicKey = registered ? registered.publicKey : `${ctx.key.algo} ${ctx.key.data.toString("base64")}`;

    // Signature present → verify it against the key. Absent → this is
    // the client's "is this key acceptable?" probe; accept so it sends a signature.
    if (ctx.signature) {
      const pub = sshUtils.parseKey(publicKey);
      if (pub instanceof Error) {
        app.log.error({ err: pub, fingerprint }, "ssh: stored public key failed to parse");
        recordAuthFailure(ip);
        ctx.reject();
        return;
      }
      const ok = ctx.blob ? pub.verify(ctx.blob, ctx.signature, ctx.hashAlgo) : false;
      if (ok !== true) {
        recordAuthFailure(ip);
        app.log.warn({ fingerprint, ip }, "ssh: auth failed — signature verification failed");
        ctx.reject();
        return;
      }
      // Completed auth with verified signature.
      const actorInfo =
        actor.kind === "user"
          ? { kind: "user", userId: actor.userId, sshKeyId: actor.sshKeyId }
          : actor.kind === "deploy"
            ? { kind: "deploy", deployKeyId: actor.deployKeyId, repoId: actor.repoId }
            : { kind: "anonymous" };
      app.log.info({ fingerprint, ip, actor: actorInfo }, "ssh: auth succeeded");
      // Reset only here, after a VERIFIED signature. Fingerprints are not secret, so
      // clearing on the unsigned probe would let anyone holding a registered public
      // key reset the limiter without ever proving possession of the private key.
      resetAuthFailures(ip);
    }

    bind(actor);
    ctx.accept();
  })().catch((err) => {
    app.log.error({ err }, "ssh authentication error");
    ctx.reject();
  });
}

/** The forward-key half of auth: the key proves the HOST is calling, the username says for whom. */
function onForwardedAuthentication(
  app: FastifyInstance,
  ctx: PublicKeyAuthContext,
  ip: string,
  bind: (actor: BoundActor, ip?: string) => void,
  keys: ReturnType<typeof forwardKeys>,
): void {
  if (!isPrivateAddress(ip) && !isOwnAddress(ip)) {
    // Not the host's sshd. Count it, so a scan from one address is throttled too.
    app.log.warn({ ip }, "ssh: forwarded auth refused — source is not loopback, private or this machine's own address");
    recordAuthFailure(ip);
    ctx.reject();
    return;
  }
  if (isRateLimited(ip)) {
    ctx.reject();
    return;
  }
  void (async () => {
    if (!isForwardKey(ctx.key.data, keys)) {
      recordAuthFailure(ip);
      ctx.reject();
      return;
    }
    if (ctx.signature) {
      const pub = sshUtils.parseKey(`${ctx.key.algo} ${ctx.key.data.toString("base64")}`);
      const ok = !(pub instanceof Error) && ctx.blob ? pub.verify(ctx.blob, ctx.signature, ctx.hashAlgo) : false;
      if (ok !== true) {
        recordAuthFailure(ip);
        ctx.reject();
        return;
      }
    }
    if (ctx.username === KEYS_USER) {
      bind({ kind: "keylookup" });
      ctx.accept();
      return;
    }
    const target = decodeForwardUser(ctx.username);
    if (!target) {
      ctx.reject();
      return;
    }
    // The host's sshd already proved possession. A key ForgeHub does not know (never
    // registered, or deleted in between) is a read-only visitor, as on the direct path.
    const actor: SshActor = (await resolveActorByFingerprint(target.fingerprint)) ?? { kind: "anonymous" };
    if (ctx.signature) {
      app.log.info({ fingerprint: target.fingerprint, ip, forwarded: true }, "ssh: auth succeeded");
      resetAuthFailures(ip);
    }
    bind(actor, target.ip ?? undefined);
    ctx.accept();
  })().catch((err) => {
    app.log.error({ err }, "ssh forwarded authentication error");
    ctx.reject();
  });
}

export type SshServerHandle = { port: number; close: () => Promise<void> };

/**
 * Start the SSH git transport when FORGEHUB_SSH_PORT is set; otherwise a no-op
 * (returns null). Safe to call from buildServer — it is hard-off by default.
 */
export async function startSshServer(app: FastifyInstance): Promise<SshServerHandle | null> {
  const portRaw = process.env["FORGEHUB_SSH_PORT"];
  if (!portRaw || !portRaw.trim()) return null;

  const port = Number(portRaw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    app.log.warn(`Invalid FORGEHUB_SSH_PORT=${portRaw}; SSH transport disabled`);
    return null;
  }

  const hostKey = await loadOrCreateHostKey(app.log);
  // Where to bind. Default is all interfaces (containers need it); set 127.0.0.1 when
  // only the host's sshd forwards here. Not FORGEHUB_SSH_BIND: compose reads that for
  // the host-side publish address, which is a different thing.
  const listenHost = process.env["FORGEHUB_SSH_LISTEN_HOST"]?.trim() || "0.0.0.0";

  const sweep = setInterval(sweepExpiredFailures, WINDOW_MS);
  sweep.unref();

  const server = new Server({ hostKeys: [hostKey] }, (client, info) => {
    // Per-connection resolved actor, set on successful auth and read at exec time.
    let actor: BoundActor | null = null;
    let ip = info.ip ?? "unknown";
    client.on("authentication", (ctx) =>
      onAuthentication(app, ctx, info.ip ?? "unknown", (a, clientIp) => {
        actor = a;
        // Forwarded: the peer is the host's sshd; record the person's address instead.
        if (clientIp) ip = clientIp;
      }),
    );
    client.on("session", (accept) => {
      if (!actor) return; // ssh2 only emits `session` after `ready`, but guard anyway.
      onSession(app, actor, ip, accept);
    });
    client.on("error", (err) => {
      // Client-side disconnects are noisy and expected; log at debug level.
      app.log.debug({ err }, "ssh client error");
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.on("error", onError);
    server.listen(port, listenHost, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });

  app.log.info(`SSH git transport listening on ${listenHost}:${port}`);
  if (forwardKeys().length > 0) {
    app.log.warn(
      "SSH forwarding is enabled: the forward key can act as ANY registered key. " +
        "Publish this SSH port on loopback only (FORGEHUB_SSH_BIND=127.0.0.1).",
    );
  }

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(sweep);
        server.close(() => resolve());
      }),
  };
}
