import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import multipart from "@fastify/multipart";
import type { FastifyReply, FastifyRequest } from "fastify";
import { authRoutes } from "./routes/auth.js";
import { sessionRoutes } from "./routes/sessions.js";
import { branchRoutes } from "./routes/branches.js";
import { codeNavRoutes } from "./routes/code-nav.js";
import { commitRoutes } from "./routes/commits.js";
import { fhrRoutes } from "./routes/fhr.js";
import { fileDiffRoutes } from "./routes/filediff.js";
import { previewRoutes } from "./routes/preview.js";
import { convertRoutes } from "./routes/convert.js";
import { fileDiffMetaRoutes } from "./routes/filediff-meta.js";
import { rendererRoutes } from "./routes/renderers.js";
import { handlerWasmRoutes } from "./routes/handler-wasm.js";
import { devUiRoutes } from "./routes/dev-ui.js";
import { forkRoutes } from "./routes/forks.js";
import { gitHttpRoutes } from "./routes/git-http.js";
import { lfsLockRoutes } from "./routes/lfs-locks.js";
import { startLfsSweep } from "./lfs/sweep.js";
import { issueRoutes } from "./routes/issues.js";
import { designRoutes } from "./routes/designs.js";
import { labelRoutes } from "./routes/labels.js";
import { milestoneRoutes } from "./routes/milestones.js";
import { notificationRoutes } from "./routes/notifications.js";
import { prCommentRoutes } from "./routes/pr-comments.js";
import { reactionRoutes } from "./routes/reactions.js";
import { projectRoutes } from "./routes/projects.js";
import { pullRoutes } from "./routes/pulls.js";
import { releaseRoutes } from "./routes/releases.js";
import { orgRoutes } from "./routes/orgs.js";
import { githubOrgImportRoutes } from "./routes/github-org-import.js";
import { repoRoutes } from "./routes/repos.js";
import { searchRoutes } from "./routes/search.js";
import { socialRoutes } from "./routes/social.js";
import { topicRoutes } from "./routes/topics.js";
import { templateRoutes } from "./routes/templates.js";
import { compositionRoutes } from "./routes/composition.js";
import { contributorsRoutes } from "./routes/contributors.js";
import { treeCommitsRoutes } from "./routes/tree-commits.js";
import { repoPathsRoutes } from "./routes/repo-paths.js";
import { blobMetaRoutes } from "./routes/blob-meta.js";
import { contentRoutes } from "./routes/contents.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { peopleRoutes } from "./routes/people.js";
import { exploreRoutes } from "./routes/explore.js";
import { accountRoutes } from "./routes/account.js";
import { securityRoutes } from "./routes/security.js";
import { userSettingsRoutes } from "./routes/user-settings.js";
import { emailRoutes } from "./routes/account-emails.js";
import { gpgKeyRoutes } from "./routes/account-gpg.js";
import { activityRoutes } from "./routes/activity.js";
import { registerBlockGuard } from "./blocks.js";
import { registerFeatureGuard } from "./feature-guard.js";
import { registerArchivedGuard } from "./archived-guard.js";
import { tagRoutes } from "./routes/tags.js";
import { tokenRoutes } from "./routes/tokens.js";
import { timelineRoutes } from "./routes/timeline.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { ciRoutes } from "./routes/ci.js";
import { userKeyRoutes } from "./routes/user-keys.js";
import { githubLinkRoutes } from "./routes/github-link.js";
import { deployKeyRoutes } from "./routes/deploy-keys.js";
import { profileRoutes } from "./routes/profile.js";
import { socialPreviewRoutes } from "./routes/social-preview.js";
import { attachmentRoutes } from "./routes/attachments.js";
import { registrationMode } from "./registration.js";
import { serverInfoRoutes } from "./routes/server-info.js";
import { lfsRoutes } from "./routes/lfs.js";
import { checkLfsSettings } from "./lfs/settings.js";
import { startSshServer } from "./ssh/server.js";
import { resolvePatBearer } from "./pat-auth.js";
import { hasScope, type PatScope } from "./scopes.js";
import { sessionActive } from "./session-service.js";
import { backfillImplicitWatches } from "./watch-service.js";
import { ciStartupRecovery } from "./ci/boot.js";
import { failInterruptedImports } from "./github-import.js";
import { resumeIssueImports } from "./github-issue-import.js";
import { resumeImportQueues } from "./github-import-queue.js";

export async function buildServer() {
  const secret = process.env["JWT_SECRET"];
  if (!secret || secret.length < 16) {
    throw new Error("JWT_SECRET must be set to a string at least 16 characters long");
  }

  registrationMode(); // fail fast on an invalid FORGEHUB_REGISTRATION
  checkLfsSettings(); // and on invalid Git LFS settings (#305)

  const app = Fastify({ logger: true });

  // Content-Disposition: the app names an attachment it downloads with the token (#253).
  await app.register(cors, { origin: true, exposedHeaders: ["Content-Disposition"] });
  await app.register(jwt, { secret });

  // Release-asset uploads. Truncate (don't throw) at the size cap so the route
  // can detect an over-limit file via `part.file.truncated` and return 413.
  const maxAssetBytes = Number(process.env["RELEASE_ASSET_MAX_BYTES"] ?? 100 * 1024 * 1024);
  await app.register(multipart, {
    throwFileSizeLimit: false,
    limits: { fileSize: maxAssetBytes, files: 1 },
  });

  // Every request starts unscoped; the PAT paths below stamp the token's scopes.
  // null ⇒ session/JWT (or guest) ⇒ full power, so `requireScope` is a no-op.
  app.decorateRequest("patScopes", null);

  app.decorate(
    "authenticate",
    async function authenticate(request: FastifyRequest, reply: FastifyReply) {
      let jwtOk = false;
      try {
        await request.jwtVerify();
        jwtOk = true;
      } catch {
        // Not a valid session JWT — fall through to Personal Access Token auth.
      }
      if (jwtOk) {
        // Session-backed JWT (issue #117): reject a revoked login; stamp lastSeenAt.
        const sid = request.user.sid;
        if (sid && !(await sessionActive(sid))) {
          return reply.status(401).send({ error: "Session revoked" });
        }
        return; // session/JWT — unscoped, full access
      }
      const pat = await resolvePatBearer(request);
      if (pat) {
        request.user = { sub: pat.userId };
        request.patScopes = pat.scopes;
        return;
      }
      return reply.status(401).send({ error: "Unauthorized" });
    },
  );

  app.decorate(
    "optionalAuthenticate",
    async function optionalAuthenticate(request: FastifyRequest) {
      let jwtOk = false;
      try {
        await request.jwtVerify();
        jwtOk = true;
      } catch {
        // Not a session JWT — try a PAT, else treat as guest.
      }
      if (jwtOk) {
        // A revoked session must not confer identity — drop back to guest.
        const sid = request.user.sid;
        if (sid && !(await sessionActive(sid))) {
          (request as { user?: unknown }).user = undefined;
        }
        return;
      }
      const pat = await resolvePatBearer(request);
      if (pat) {
        request.user = { sub: pat.userId };
        request.patScopes = pat.scopes;
      }
      // guest — private routes must use `authenticate` instead
    },
  );

  // PreHandler factory. A session/JWT (patScopes null) always passes; a PAT must
  // carry the required scope (issue #87). Consulted by write-gated (repo:write)
  // and settings/token (admin) routes.
  app.decorate("requireScope", function requireScope(scope: PatScope) {
    return async function scopeGuard(request: FastifyRequest, reply: FastifyReply) {
      const scopes = request.patScopes;
      if (scopes === null || scopes === undefined) return; // session — full access
      if (!hasScope(scopes, scope)) {
        return reply.status(403).send({ error: `Token is missing the '${scope}' scope` });
      }
    };
  });

  app.get("/health", async () => ({ ok: true }));

  await app.register(serverInfoRoutes);
  await app.register(devUiRoutes);
  // Archived repositories take no writes (#256); registered before the routes it guards.
  registerArchivedGuard(app);
  registerBlockGuard(app);
  registerFeatureGuard(app);

  await app.register(authRoutes);
  await app.register(sessionRoutes);
  await app.register(tokenRoutes);
  await app.register(repoRoutes);
  await app.register(orgRoutes);
  await app.register(githubOrgImportRoutes);
  await app.register(fhrRoutes);
  await app.register(fileDiffRoutes);
  await app.register(previewRoutes);
  await app.register(convertRoutes);
  await app.register(fileDiffMetaRoutes);
  await app.register(rendererRoutes);
  await app.register(handlerWasmRoutes);
  await app.register(branchRoutes);
  await app.register(commitRoutes);
  await app.register(codeNavRoutes);
  await app.register(tagRoutes);
  await app.register(forkRoutes);
  await app.register(pullRoutes);
  await app.register(releaseRoutes);
  await app.register(prCommentRoutes);
  await app.register(issueRoutes);
  await app.register(reactionRoutes);
  await app.register(designRoutes);
  await app.register(labelRoutes);
  await app.register(milestoneRoutes);
  await app.register(notificationRoutes);
  await app.register(socialRoutes);
  await app.register(timelineRoutes);
  await app.register(searchRoutes);
  await app.register(topicRoutes);
  await app.register(templateRoutes);
  await app.register(compositionRoutes);
  await app.register(contributorsRoutes);
  await app.register(treeCommitsRoutes);
  await app.register(repoPathsRoutes);
  await app.register(blobMetaRoutes);
  await app.register(contentRoutes);
  await app.register(dashboardRoutes);
  await app.register(peopleRoutes);
  await app.register(exploreRoutes);
  await app.register(accountRoutes);
  await app.register(securityRoutes);
  await app.register(userSettingsRoutes);
  await app.register(emailRoutes);
  await app.register(gpgKeyRoutes);
  await app.register(activityRoutes);
  await app.register(webhookRoutes);
  await app.register(ciRoutes);
  await app.register(userKeyRoutes);
  await app.register(githubLinkRoutes);
  await app.register(deployKeyRoutes);

  await app.register(projectRoutes);
  await app.register(gitHttpRoutes);
  // Git LFS beside it (#305): /git/<owner>/<repo>.git/info/lfs.
  await app.register(lfsRoutes);
  await app.register(lfsLockRoutes);

  // Profiles (issue #115) — registered last so its new /users/* routes sit after
  // the auth surfaces they extend.
  await app.register(profileRoutes);
  await app.register(socialPreviewRoutes);
  await app.register(attachmentRoutes);

  // SSH git transport (issue #116). Hard-off unless FORGEHUB_SSH_PORT is set; when
  // started, it is torn down with the Fastify app so tests (and clean shutdowns)
  // don't leak the listener.
  const sshServer = await startSshServer(app);
  if (sshServer) {
    app.addHook("onClose", async () => {
      await sshServer.close();
    });
  }

  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env["PORT"] ?? 3001);
  buildServer()
    .then(async (app) => {
      // Materialize implicit owner/collaborator watches for rows that predate
      // the Watch table (issue #88). Idempotent, so re-running every boot is
      // safe; lives HERE (not in buildServer) so test servers never touch it.
      await backfillImplicitWatches().catch((err) => {
        app.log.warn({ err }, "implicit-watch backfill failed");
      });
      // CI restart recovery (issue #86): sweep leaked job workspaces and finalize
      // runs the last shutdown orphaned — an orphaned run reads as a permanently
      // pending check and wedges branch protection. Same placement rationale as
      // the backfill above: production boot only, never a test server.
      await ciStartupRecovery().catch((err) => {
        app.log.warn({ err }, "CI startup recovery failed");
      });
      // A restart ends any running GitHub import (#289): mark it failed so it can be retried.
      await failInterruptedImports().catch((err) => {
        app.log.warn({ err }, "GitHub import recovery failed");
      });
      // Issue imports whose git history is in carry on where they stopped (#289, phase 2).
      await resumeIssueImports(app).catch((err) => {
        app.log.warn({ err }, "GitHub issue import recovery failed");
      });
      // Imports waiting their turn carry on, one at a time per person (#308).
      await resumeImportQueues(app).catch((err) => {
        app.log.warn({ err }, "GitHub import queue recovery failed");
      });
      // Git LFS objects no repository links any more are removed a day later (#305).
      startLfsSweep(app.log);
      return app.listen({ port, host: "0.0.0.0" }).then(() => {
        app.log.info(`Listening on http://localhost:${port}`);
      });
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
