# ForgeHub

ForgeHub is a collaboration platform that brings software-style version control workflows to hardware teams.

The goal is to make hardware changes reviewable and traceable without requiring everyone to be physically present. Teams can compare revisions, inspect visual diffs in 2D/3D contexts, discuss proposed changes, and approve updates through a merge-style workflow similar to modern code hosting platforms.

## Why this exists

Hardware teams still lose time in manual review loops:
- design updates are shared as files, screenshots, and meetings
- change intent is hard to reconstruct later
- review feedback is fragmented across chats, docs, and calls
- "what changed, why, and who approved it?" is difficult to answer quickly

ForgeHub solves this by treating hardware artifacts as first-class, versioned assets with collaborative review tooling backed by real Git storage.

## Product direction

ForgeHub is inspired by GitHub-style workflows:
- commit-level snapshots with full metadata
- semantic visual diff views between revisions (entity-level for 3D, line-level for text)
- comment and review cycles on proposed changes
- pull requests, merge strategies, and conflict resolution
- full history and auditability

But it is adapted for hardware artifacts (CAD, blueprints, and other 2D/3D deliverables), where geometry-aware visualization and tolerance-aware diffing are critical.

## Data and diff philosophy

Artifacts are stored in a canonical JSON intermediate representation (IR) and a bare Git repository. Diffs are computed at the **semantic** level:

- **glTF scenes** → entity-level diff: added / removed / modified / moved components, with field-level change tracking
- **Plain text** → line-level LCS diff, same model as Git
- New formats plug in via the **handler registry** without touching core logic

Diff noise (exporter jitter, irrelevant metadata) is designed to be controlled by `.hwignore` rules and configurable numeric tolerances — groundwork for this is laid in `docs/contracts/`.

## Current implementation

The API is fully functional end-to-end. Below is a summary of what is running.

### Accounts and authentication

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/health` | Liveness check |
| `POST` | `/auth/register` | Create account (`email`, `password`, `handle`, optional `displayName`) |
| `POST` | `/auth/login` | Returns a Bearer JWT; for a two-factor account, a short-lived `challenge` instead |
| `POST` | `/auth/login/2fa` | Second sign-in step: `challenge` plus an authenticator or recovery `code`, returns a Bearer JWT |
| `GET` | `/auth/me` | Current user from token |
| `POST` | `/auth/tokens` | Create a named, optionally-expiring Personal Access Token (plaintext shown once) |
| `GET` | `/auth/tokens` | List the caller's tokens (name, prefix, expiry, last used — never the secret) |
| `DELETE` | `/auth/tokens/:id` | Revoke a token immediately |
| `POST` | `/user/keys` | Add an SSH public key (`title`, `publicKey`); returns the fingerprint |
| `GET` | `/user/keys` | List the caller's SSH keys (title, fingerprint, last used) |
| `DELETE` | `/user/keys/:id` | Remove an SSH key |

### Repositories

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/repos` | Create a repo (`name`, `visibility`: `public`\|`private`, optional `description`) |
| `GET` | `/repos/mine` | All repos owned by the caller |
| `GET` | `/users/:handle/repos` | Public repos for any user; all repos if the token is that user |
| `GET` | `/repos/:handle/:name` | Repo metadata; private repos return 404 for non-members |
| `PATCH` | `/repos/:name` | Update `description` or `visibility` |
| `PATCH` | `/repos/:name/rename` | Rename repo and move bare storage path |
| `DELETE` | `/repos/:name` | Delete repo and remove Git storage |
| `GET` | `/repos/:name/collaborators` | List collaborators (owner only) |
| `POST` | `/repos/:name/collaborators` | Add/update collaborator role (`reader` or `writer`) |
| `DELETE` | `/repos/:name/collaborators/:handle` | Remove collaborator |
| `GET` | `/repos/:handle/:name/storage` | Debug: storage key, path, bare-repo status |

### Scene snapshots

On every `git push`, each file whose format has an official FHR handler is read by that handler, and the scene's nodes, meshes and materials are recorded as a snapshot. Search's Entities tab finds them. ForgeHub has no handlers of its own; every semantic diff, merge and scene reading comes from the official FHR handler.

### Raw file bytes (issue #157)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET`/`HEAD` | `/repos/:handle/:name/rawblob?path=X&sha=Y` | Exact file bytes at a commit, as `application/octet-stream` |

**There is no size limit.** The response is streamed straight from `git cat-file blob` to the socket, so serving a 4 GiB file costs the API the same memory as serving a 4 KiB one — a contributor who can push a file can fetch it back. `Content-Length` is always explicit (so a client can tell a truncated download from a complete one), the blob's object id is the `ETag`, and a commit-pinned URL is cached `immutable`.

**Ranges.** A file kept in Git LFS answers a `Range` (`Accept-Ranges: bytes`), so a download can resume and a reader can ask for one part: one `bytes=` range per request gets `206` with `Content-Range`, a range past the end gets `416`, and `If-Range` with the ETag makes a resumed download of a file that changed since come back whole. Several ranges at once get the whole file. A file kept in git is always sent whole (`Accept-Ranges: none`): git stores it compressed, so its last byte can only be reached by reading every byte before it, and ranges would let a client make the server read a whole file (about 0.6 s a GiB) for each few bytes it asks for. A `HEAD` says which kind a file is.

**Nothing in the API interrupts a download that is making progress**, however slow the link and however large the file. (The reverse proxy in front of it is a different matter, and it imposes a rate floor — see the note below, which states it and measures it.) The API applies no concurrency limit, no queue, no deadline and no stall/idle timeout to this route — not because those would be nice to have, but because in this position each of them behaves as a size ceiling or as a denial-of-service amplifier. A socket idle timer cannot tell a client reading at 8 KiB/s from one reading nothing (under backpressure it is reset on write dispatch, not on bytes leaving the host), and a transfer it kills cannot be resumed when the file is kept in git (`Accept-Ranges: none`); a *global* download cap is filled, and thereby denied to everyone, by a handful of sockets that take the headers and read nothing. `apps/api/src/rawblob-limits.ts` records the measurements behind both.

What bounds the route instead is the layer that can see what it is limiting: the bundled `apps/web/nginx.conf` caps **concurrent raw-blob downloads per client** (`limit_conn`, 32) — nginx is the edge and sees the real client address, which the API cannot — and Node's own `keepAliveTimeout`/`headersTimeout` reap idle connections. This is the same posture GitLab and Gitea take on raw blobs.

| Env | Effect |
|-----|--------|
| `FORGEHUB_RAWBLOB_MAX_BYTES` | Opt-in policy ceiling in bytes; over-limit requests get `413` with the real size, decided during the pre-flight before any bytes are sent. **Unset ⇒ unlimited**, which is the default. A non-positive or unparseable value is logged and ignored — it is *not* read as "serve nothing". |

> Behind a reverse proxy, make sure response buffering is **off** for this route, or the proxy will spool whole blobs to its own disk before the API ever feels backpressure. The bundled `apps/web/nginx.conf` does this (`proxy_buffering off`, `proxy_max_temp_file_size 0`).
>
> **The proxy imposes a rate floor, and it is the one place the "never interrupted" property above stops holding.** The timeout that governs writing the response body to a slow client is nginx's `send_timeout` (*not* `proxy_send_timeout`, which governs the request to the upstream and never applies to a bodyless `GET`). `send_timeout` is **not** reset by partial progress: nginx clears it only when the kernel reports the client socket writable again, and Linux does that only once a substantial fraction of the send buffer has drained — not on every byte the client consumes. A client reading steadily but slowly can therefore be dropped mid-transfer *while still making progress*.
>
> The floor is a rate, never a size or a duration — a blob of any size transfers fine at any rate above it — and it is approximately **(client socket buffering) ÷ `send_timeout`**. Measured with nginx 1.24.0 running the bundled file, altering only that value, against a continuously-reading client (drop times observed server-side, since a client cannot see the drop until it has drained its buffer):
>
> | `send_timeout` | Dropped | Survived | Floor |
> |---|---|---|---|
> | `5s` | 8, 32, 128, 192 KiB/s (at ~5.0 s); 256 KiB/s (at 8.3 s) | 384, 512 KiB/s | ~300 KiB/s |
> | `20s` | 8, 32, 48 KiB/s (at ~20 s); 64 KiB/s (at 32.8 s) | 96, 128 KiB/s | ~80 KiB/s |
>
> Four times the timeout gave a four times lower floor; shrinking the socket buffers 16x lowered the 5 s floor from ~300 to ~48 KiB/s, so it tracks the buffer too. nginx logs `client timed out (110: Connection timed out) while sending to client` on each drop.
>
> The bundled conf ships `send_timeout 1h`, where that works out to roughly **0.4 KiB/s (~430 B/s)** on a host with ~1.5 MB of socket buffering. No real client sustains less, which is why this is acceptable rather than a ceiling in disguise — but it is a real limit, so it is stated rather than claimed away. **An operator who needs a lower floor raises `send_timeout`**; that is the only knob, and buffering is host- and tuning-dependent, so re-measure if it matters to you.

### Semantic diffs

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/repos/:handle/:name/filediff?path=X&sha=Y` | One file's semantic diff at a commit (against its first parent, or `base`), from the format's official FHR handler |

FHR handlers take whole files, so the server limits how large a file it hands one for a semantic diff, merge, preview or conversion. Viewing and downloading are not limited. A file over the limit, or one whose diff runs past the timeout, gets a `413` saying which, and the file view offers to compute the diff in the reader's browser (up to 100 MiB per revision) or with `forge diff --web` (no limit).

Each handler has its own limit, because handlers differ far more than files do: an image diff takes about 0.01 s per MiB, a JSON diff about 0.8 s. FHR's manifest says what each handler takes at the 32 MiB default under `[limits]` (128 MiB for images and WAV, 1 MiB for TOML and SVG, measured in `scripts/handler-limits/`), and `FORGEHUB_HANDLER_MAX_BYTES` scales them all alike. A handler the manifest gives no figure gets the setting itself. The browser tier scales the same way, up to its 100 MiB. `/filediff-meta` reports both for a file, as `serverMaxBytes` and `browserMaxBytes`.

| Env | Effect |
|-----|--------|
| `FORGEHUB_HANDLER_MAX_BYTES` | Largest file, per side, the server hands an FHR handler the manifest gives no figure, and the scale for those it does: at 16 MiB every handler gets half its manifest figure. Default 32 MiB (33554432): measured on glTF, a worst-case diff at that size takes ~1.5 s and ~300 MB of handler memory, and a merge ~3.5 s. A value that isn't a whole number above 0 is logged and ignored. |
| `FHR_WASM_TIMEOUT_MS` | How long one handler call may run before its worker is stopped. Default 5000. Raise it along with the limit; at 64 MiB a merge takes ~7 s. |

### Branches and tags

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/repos/:handle/:name/branches` | List branches with SHA and default flag |
| `POST` | `/repos/:handle/:name/branches` | Create a branch |
| `DELETE` | `/repos/:handle/:name/branches/:branch` | Delete a branch |
| `GET` | `/repos/:handle/:name/tags` | List tags |
| `POST` | `/repos/:handle/:name/tags` | Create a tag |
| `DELETE` | `/repos/:handle/:name/tags/:tag` | Delete a tag |

### Pull requests and merge

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/repos/:handle/:name/pulls` | List PRs (filter by `state`: `open`\|`closed`\|`merged`\|`all`) |
| `POST` | `/repos/:handle/:name/pulls` | Open a PR (`title`, `fromBranch`, optional `toBranch`, `description`) |
| `GET` | `/repos/:handle/:name/pulls/:number` | PR detail with `mergeable` status |
| `PATCH` | `/repos/:handle/:name/pulls/:number` | Close or reopen a PR |
| `POST` | `/repos/:handle/:name/pulls/:number/merge` | Auto-merge; returns `{ merged, sha }` or 409 on conflict |
| `POST` | `/repos/:handle/:name/pulls/:number/merge-resolve` | Merge a conflicted PR taking one side where the branches conflict (`strategy`: `ours` or `theirs`) |

### Repo conventions: templates and CODEOWNERS (issue #89)

Repo-configurable conventions live under `.forgehub/` — product-scoped, kept
separate from the CLI's `.forge/` config — and are read from the default branch:

```
.forgehub/ISSUE_TEMPLATE/*.md      # issue templates, one file each
.forgehub/PULL_REQUEST_TEMPLATE.md # single PR description template
.forgehub/CODEOWNERS               # path patterns → @handles
```

An issue template may carry a small YAML front-matter block; everything after it
is the template body, served byte-for-byte:

```markdown
---
name: Bug report
about: Something isn't working
labels: [bug, needs triage]
---
## Steps to reproduce
```

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/repos/:handle/:name/templates` | Parsed issue + PR templates (optional `?ref=`) |

The new-issue page offers a template picker (front-matter `labels` pre-apply,
matched case-insensitively against the repo's labels; unknown names are ignored)
and the new-PR page pre-fills its description. Neither ever overwrites text the
author has already typed.

`CODEOWNERS` maps gitignore-style path patterns to `@handle`s. It is also
recognised at the repo root and at `docs/CODEOWNERS`; the `.forgehub/` copy wins:

```
*                          @lead
apps/api/                  @api-team
apps/api/prisma/           @db-team
!apps/api/prisma/generated/   # carve an exception out of the rule above
```

`*` matches within a path segment, `**` spans segments, a leading or interior `/`
anchors to the repo root, and a trailing `/` scopes the rule to a directory's
contents. **Last match wins**, so specific rules go below broad ones; a negated
(`!`) or owner-less rule leaves the path deliberately unowned.

When a PR is opened — and again whenever its head branch is pushed — the owners
of its changed files are requested as reviewers automatically (issue #82's
request + `REVIEW_REQUESTED` notification), and the reviewers sidebar marks those
requests `CODEOWNERS`. CODEOWNERS is read from the PR's **base** branch. Owners
who aren't the repo owner or a collaborator, the PR author, and the acting user
are skipped silently, and an existing request (pending, fulfilled or withdrawn)
is never touched. A malformed or missing file never blocks issue/PR creation.

### Forks

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/repos/:handle/:name/forks` | Fork a repo into the caller's namespace |
| `GET` | `/repos/:handle/:name/forks` | List forks |

### Actions-style CI (issue #86)

Repos can define workflows in `.forgehub/workflows/*.yml` that run on `push`
and/or `pull_request`:

```yaml
name: CI
on:
  push:
    branches: [main, "releases/*"]   # optional glob branch filter
  pull_request:                      # unfiltered → every target branch
env:
  NODE_ENV: test                     # workflow-level env, merged into every step
jobs:
  test:
    name: Type-check tests
    env:
      CI: "1"                        # job-level env (overrides workflow-level)
    steps:
      - run: npm ci
      - run: npm test
```

A `push` (branch tip moves) or a PR (open / head-sync) enqueues a **WorkflowRun**
holding one **CheckRun** per job. A built-in in-process runner (one job at a time)
makes a fresh clone of the triggering commit, runs each step with `sh -c` in that
checkout with the merged env applied, streams interleaved stdout+stderr to a per-job
log, stops on the first failing step, and times each job out after `CI_JOB_TIMEOUT`
seconds. An invalid workflow file (including a non-string `env:` value) never crashes
the push — it surfaces as a failed CheckRun whose log holds the parse error. Results
appear as status dots on commits and in a PR's Checks section, and in the repo's
**Actions** tab (run list + monospace log view). Logs live on disk under
`<GIT_STORAGE_ROOT>-ci/`, never in the database.

**v1 controls.** A writer can **re-run** a run (creates a fresh queued run for the
same commit/workflow, linked via `rerunOfId`) or **cancel** one — a queued run is
cancelled before it starts, a running run has its in-flight job's process group
killed and later jobs marked cancelled. A **cancelled** run counts as a non-success
conclusion, so branch protection's `requireGreenChecks` treats it as failing
(cancelled ≠ green, matching GitHub). **Branch filters** (`on.push.branches` /
`on.pull_request.branches`) glob-match the pushed branch / the PR's target branch
(`*` matches within a path segment); an unfiltered event keeps triggering on every
branch. **Retention** caps a repo's completed-run history: after each new run is
enqueued, runs older than `FORGEHUB_CI_RETENTION` (default 200) are pruned — DB rows
and their on-disk logs.

**Tier 0 hardening.** A step's environment is **constructed from an allowlist**
(`PATH`, locale, plus the runner's own `CI`/`HOME`/`GIT_TERMINAL_PROMPT`) with the
workflow's `env:` layered on top — the API's own environment is not inherited, so
`JWT_SECRET`, `DATABASE_URL`, the storage roots and any SMTP credential no longer
reach a step *by default*. (Read the security note below for what this does **not**
mean.) Per-job logs are **byte-capped** (`CI_MAX_LOG_BYTES`, default 10 MiB) with
backpressure, and the log endpoint streams within the same bound and always ends a
cut log with a visible truncation marker, so a noisy step can neither fill the
volume nor be replayed into the API's heap. The workspace clone uses
`--no-hardlinks`, so a job's `.git/objects` are private copies rather than shared
inodes with the canonical bare repo. The API container runs as a **non-root uid**,
and CI logs/workspaces get their **own volume** (`FORGEHUB_CI_ROOT`, `/ci` in the
shipped compose stack) rather than sitting beside the database. On boot the API
sweeps leftover job workspaces and finalizes runs a restart orphaned — an orphaned
run reads as a permanently pending check and would otherwise wedge branch
protection forever.

> ⚠️ **Security model — single-tenant, self-hosted only.** The runner executes
> **repo-author-controlled shell** directly on the host as the API process user,
> with no container/VM/user sandbox. It is therefore **hard-off unless you set
> `FORGEHUB_CI=1`**, and only meant for an instance where every pusher is already
> trusted with shell access. When `FORGEHUB_CI` is unset, pushes record nothing at
> all — no runs, no parsing, and re-run is refused. The job timeout, cancel,
> retention and Tier 0 controls **bound blast radius and disk/CPU use — they are
> containment, not isolation**: they do not sandbox the code. In particular, a step
> still runs as the API's OS user, and while one process is both the API and the
> runner that user must be able to write the database and every bare repo — so a
> step can still reach both by absolute path. Multi-tenant isolation (extracting the
> runner, then containers, ephemeral runners, egress control) is a later stage of the
> epic and must land before untrusted authors can be allowed to run CI.
>
> **A step can still obtain `JWT_SECRET`.** The environment allowlist above is not
> a secrecy guarantee and must not be relied on as one. The runner spawns each step
> as a direct child of the API process under the same OS user, and Linux exposes a
> process's exec-time environment at `/proc/<pid>/environ` to anyone with matching
> credentials — so `tr '\0' '\n' < /proc/1/environ` inside the API container hands a
> step every variable the API was started with, verbatim. Moving the secret into a
> file (`JWT_SECRET_FILE`, a Docker secret) does not help either: a step running as
> the API's uid can read any file the API can read. **While one process is both the
> API and the CI runner, every secret the API holds is reachable by any step**, and
> a leaked `JWT_SECRET` mints sessions for any user — including admins —
> indefinitely, and keeps doing so after the run ends. What the allowlist buys is
> the removal of the *accidental* leak (a step that logs `env`, a tool that uploads
> its environment with a crash report) and the environment half of the real boundary,
> which arrives when the runner becomes a separate process under its own uid. Until
> then, treat every CI author as already holding your `JWT_SECRET`, and rotate it if
> that assumption ever stops being acceptable. This is pinned by an executable test
> (`apps/api/src/__tests__/ci-step-env-residual.test.ts`) so the claim cannot drift.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/repos/:handle/:name/commits/:sha/check-summary` | `{total, passing, failing, pending}` for a commit; 404 when it has no runs |
| `GET` | `/repos/:handle/:name/commit-statuses?shas=a,b,c` | Batch per-sha summaries (only shas with runs) |
| `GET` | `/repos/:handle/:name/actions/runs?sha=&prId=` | List workflow runs |
| `GET` | `/repos/:handle/:name/actions/runs/:id` | Run detail with its check runs |
| `GET` | `/repos/:handle/:name/actions/runs/:id/checks/:checkId/log` | Plain-text job log |
| `POST` | `/repos/:handle/:name/actions/runs/:id/rerun` | Re-run a run (writer-only) → fresh queued run |
| `POST` | `/repos/:handle/:name/actions/runs/:id/cancel` | Cancel a queued/running run (writer-only); 409 if completed |

**Env:** `FORGEHUB_CI=1` enables the runner (default: off). `CI_JOB_TIMEOUT`
bounds each job in seconds (default: 600). `FORGEHUB_CI_RETENTION` caps a repo's
retained completed runs (default: 200). `CI_MAX_LOG_BYTES` caps each job's log in
bytes (default: 10 MiB) and also bounds what the log endpoint serves.
`FORGEHUB_CI_ROOT` relocates CI logs + workspaces off the git/database volume
(default: `<GIT_STORAGE_ROOT>-ci`; the shipped compose stack sets `/ci`).

> **What the CI volume split does and does not do.** Separating `forgehub-ci` from
> `forgehub-data` gives the CI tree its own lifecycle and its own mount point: it
> can be wiped wholesale without touching the forge, a job workspace no longer sits
> in the same directory tree as the database and the bare repos, and an operator has
> somewhere to point a size limit. It does **not**, on its own, stop a runaway job
> from filling the disk under the database — two Docker named volumes live on the
> same host filesystem unless you deliberately back `forgehub-ci` with a separate
> device or an fs-level quota. The thing that actually bounds log growth is
> `CI_MAX_LOG_BYTES`; the split is what makes a quota *possible*.

> **Upgrading an existing install.** Setting `FORGEHUB_CI_ROOT` (which the shipped
> `docker-compose.yml` now does) moves the CI tree to a new location. Anything under
> the OLD root — `<GIT_STORAGE_ROOT>-ci`, i.e. `/data/git-storage-ci` on the stock
> stack — is no longer visible to retention pruning or to the boot sweep, so it will
> sit there forever. The boot sweep deletes leftover *workspaces* at the old root as
> well as the new one, but old per-run **logs** are not migrated. They are safe to
> delete once you no longer need the history:
>
> ```sh
> docker compose run --rm --entrypoint sh api -c 'rm -rf /data/git-storage-ci'
> ```
>
> Old runs keep their DB rows; only their log files go, so their log endpoint 404s.

### Git over HTTPS

Bare repositories are served over standard Git HTTPS transport so any Git client works out of the box.

| Endpoint | Description |
|----------|-------------|
| `GET /git/:handle/:repo/info/refs?service=git-upload-pack` | Clone/fetch capability advertisement |
| `POST /git/:handle/:repo/git-upload-pack` | Clone/fetch pack transfer |
| `GET /git/:handle/:repo/info/refs?service=git-receive-pack` | Push capability advertisement |
| `POST /git/:handle/:repo/git-receive-pack` | Push pack transfer (triggers auto-ingest) |

Auth on Git endpoints accepts `Authorization: Bearer <jwt>`, `Authorization: Basic base64(x:<jwt>)`, or a Personal Access Token as the Basic-auth password (`git clone http://<handle>:<pat>@host/...`). Public repos are readable anonymously; write requires owner or `writer` collaborator. The `forge` CLI's `forge login <url>` command wraps this: it logs in, mints a PAT, and stores it via git's own credential-helper protocol so neither `git` nor `forge` need the token passed by hand afterward.

**Run self-hosted instances behind HTTPS.** Git credential helpers (and most OS/browser credential managers) key lookups on `protocol` + `host` and generally won't offer to fill or prompt for a plain `http://` remote the way they do for `https://`. Plain HTTP will work for git operations themselves, but credential-manager integration (`forge login`, `git credential fill`) degrades — put a TLS-terminating proxy in front of any instance where that matters.

### Git LFS (issue #305)

Repositories can keep large files (models, PSDs, audio) in [Git LFS](https://git-lfs.com). `git lfs` finds the server beside the remote, at `/git/:handle/:repo.git/info/lfs`, with no configuration, and signs in the same way as git over HTTPS.

| Endpoint | Description |
|----------|-------------|
| `POST /git/:handle/:repo/info/lfs/objects/batch` | Which objects to upload or download, with a link for each |
| `PUT /git/:handle/:repo/info/lfs/objects/:oid` | Upload one object through its link |
| `GET /git/:handle/:repo/info/lfs/objects/:oid` | Download one object through its link (resumable with `Range`) |
| `POST /git/:handle/:repo/info/lfs/verify` | Confirm an upload arrived |
| `POST /git/:handle/:repo/info/lfs/locks` | Lock a file |
| `GET /git/:handle/:repo/info/lfs/locks` | List locks (by `path` or `id`, a page at a time) |
| `POST /git/:handle/:repo/info/lfs/locks/verify` | Before a push: the pusher's locks and everyone else's |
| `POST /git/:handle/:repo/info/lfs/locks/:id/unlock` | Unlock (`force` for someone else's lock, admins only) |
| `GET /repos/:handle/:name/lfs` | What the repository stores, and its owner against their cap (repository admins; Settings → Git LFS) |

- **Access** is a clone's for downloads and a push's for uploads: public repositories download without signing in, and an upload needs write access (and `repo:write` on a token).
- **Links.** Each object in a batch answer travels on its own signed link: one repository, one object, one direction, for an hour. A slow upload of a large file can outlive the session that started it.
- **Storage.** Objects are stored once per server, by content, at `<GIT_STORAGE_ROOT>-lfs/<oid[0:2]>/<oid[2:4]>/<oid>`, after their SHA-256 and size are checked. A repository can download only the objects it links: an upload is asked for again even when the server already holds the bytes for another repository, so knowing a file's hash is never enough to read it.
- **On the web** a file stored with Git LFS is its object, not its pointer: the file page (labelled "Stored with Git LFS"), raw downloads, format diffs in commits and pull requests, previews, conversions, the formats bar and entity search all read the object. A pointer whose object this repository doesn't have is shown as missing, never as another repository's copy. With `FORGEHUB_LFS=off`, pointers are plain files again.
- **Editing on the web.** A file added, edited, replaced or moved with new content on the website goes to Git LFS when the repository's `.gitattributes` gives its path `filter=lfs`, as `git lfs` does on a desktop: the bytes are stored as an object, under the same per-file limit and owner cap as a push (`413` and `507`), and the commit holds the pointer. The `.gitattributes` that count are the commit's own, so adding a rule and a file in one commit works. Empty files, files that are pointers already, and `.gitattributes` and `.lfsconfig` themselves stay in git, as with `git lfs`. A file whose object is missing can't be edited until its object is uploaded.
- **Over SSH.** With an SSH remote, git-lfs first runs `git-lfs-authenticate` on the SSH server. ForgeHub answers with the HTTPS endpoint, built from `PUBLIC_URL` (which must be set for this), and a sign-in for that one repository and direction, acting as the key that asked: a person's key as that person, a deploy key as itself (its own repository, uploads only when it may push), and an unregistered key as a guest. The sign-in lasts an hour, and access is checked again on every batch call, so deleting the key or losing access ends it at once. git-lfs 3 tries `git-lfs-transfer` (LFS spoken over SSH itself) before that; ForgeHub refuses it, which is what sends git-lfs to `git-lfs-authenticate`.
- **Imported from GitHub**, a repository brings its LFS objects too (#341):
  - **What:** after its history, every object a pointer on any branch names is fetched through GitHub's LFS batch API, with the person's token, or the server's for a public repository. Each one is checked like an upload before it is stored.
  - **When something fails:** a download that fails or stalls fails the import, and Retry fetches only what's still missing.
  - **What can't come over:** files over the per-file limit or either storage cap, and files GitHub doesn't have, leave the repository's admins a note naming them instead.
- **Forks** link their parent's objects instead of copying them, when they're made and again whenever they sync, so a fork's LFS files work at once and take no space.
- **Storage caps.** Two caps apply together, and an upload is refused by whichever it would go over first:
  - **Each repository:** `FORGEHUB_LFS_REPO_QUOTA_BYTES`, 12 GiB by default (#349).
  - **Each owner** (a person, or an organization for its repositories), across their repositories: `FORGEHUB_LFS_QUOTA_BYTES`. Unset, there is no owner cap. Each object counts once per owner, however many of their repositories hold it.
  - **Forks:** a fork's inherited objects count for the parent repository and its owner, not the fork.
  - **Refusals:** the batch answers an upload that would go over with a per-object `507` that names the cap and how much of it is used, and the upload itself is checked again. Web uploads (#344) and GitHub imports follow both caps too.
  - **Settings page:** repository settings show both under Git LFS.
- **Cleanup.** Deleting a repository drops its links. An hourly sweep (and one at boot) marks objects no repository links, and removes them, bytes and row, once they have stayed unlinked for a day; an upload of a marked object clears its mark first. Unfinished uploads older than a day go too.
- **Locks.** `git lfs lock <path>`, or Lock file on the file's page, holds a file for one person on every branch until they unlock it, so two people never edit the same binary at once. It works the same over an SSH remote: the upload sign-in `git-lfs-authenticate` gives covers locking. Until then the server refuses anyone else's change to it: a push whose new commits change it (the pre-receive hook, beside branch protection, because the client only warns unless `lfs.locksverify` is set), a web edit, or an applied suggestion. Merging a pull request isn't checked, as its commits were checked when they were pushed. Anyone who can push can lock; the holder unlocks, and a repository admin can unlock anyone's (`git lfs unlock --force`, or Settings → Git LFS, which lists the locks). The website uses `GET`/`POST /repos/:handle/:name/lfs/locks` and `DELETE /repos/:handle/:name/lfs/locks/:id`.
- **Large files outside Git LFS** (#350). A push whose new commits add a file over 100 MiB (GitHub's hard limit) that isn't in Git LFS is refused by the pre-receive hook, over HTTPS and SSH alike:
  - **The refusal:** it names each file and its size, then gives the fix, `git lfs migrate import --include="*.ply"` and `git push`. The migrate step moves the files into Git LFS in the unpushed commits, and adds the pattern to `.gitattributes`.
  - **Web commits:** a web upload or edit is held to the same limit, unless `.gitattributes` sends the file to Git LFS (#344).
  - **The setting:** `FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS` sets the limit, or `off` turns it off; with Git LFS turned off there is none.
  - **Server info:** `/server/info` reports it as `maxFileBytesOutsideLfs`.
- **Settings.** `FORGEHUB_LFS` (`on` by default, or `off`), `FORGEHUB_LFS_REPO_QUOTA_BYTES` (12 GiB by default), `FORGEHUB_LFS_MAX_OBJECT_BYTES` (by default the repository cap, so a single file may fill a repository) and `FORGEHUB_LFS_QUOTA_BYTES` (no cap by default); see `.env.example`.
- **Behind a proxy**, the `/git/` location needs what the bundled nginx files give it: no request size limit (`client_max_body_size 0`), no request or response buffering, and the client's `Host` passed through (object links are built from `PUBLIC_URL`, or from the address the request came in on).

Not yet: LFS files in downloaded archives (zip, tar), which hold pointers.

### Git over SSH (issue #116)

ForgeHub also serves git over SSH — `git clone ssh://forge@<host>:<port>/owner/repo.git` — authenticated by public key. It is an in-process [`ssh2`](https://github.com/mscdex/ssh2) server (not system `sshd`), so there is no OS user or `authorized_keys` file to manage: a presented key's `SHA256` fingerprint is matched against registered keys, the actor is resolved, and the transport shells out to `git-upload-pack` / `git-receive-pack` on the bare repo.

**It is off by default.** The SSH front starts only when `FORGEHUB_SSH_PORT` is set (mirroring how the CI runner gates on `FORGEHUB_CI`). On first start it generates and persists an ed25519 **host key** under `<GIT_STORAGE_ROOT>-ssh/host_key`, reused across restarts so clients' `known_hosts` stay stable.

| Env | Effect |
|-----|--------|
| `FORGEHUB_SSH_PORT` | Port for the SSH git transport. Unset ⇒ SSH disabled. |
| `FORGEHUB_SSH_HOST` | Optional host shown in the web clone box's SSH URL. Unset ⇒ the browser's hostname is used. |

Two credential kinds authenticate:

- **User SSH keys** (`/user/keys`) authorize git as that user, with their full repo access — the same owner/collaborator checks as HTTPS.
- **Deploy keys** (`/repos/:handle/:name/keys`, owner-managed) are scoped to a single repo for CI/automation. They are **read-only by default** and may push only when write is explicitly granted; a deploy key is refused on any other repo.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/repos/:handle/:name/keys` | List a repo's deploy keys (owner only) |
| `POST` | `/repos/:handle/:name/keys` | Add a deploy key (`title`, `publicKey`, optional `readOnly`, default `true`) |
| `DELETE` | `/repos/:handle/:name/keys/:id` | Remove a deploy key |

SSH and HTTPS share **identical authorization and post-receive behavior**: a push over SSH runs the same branch-protection pre-receive hook and the same ingestion + webhook + CI fan-out as a push over HTTPS — the two transports are indistinguishable downstream. (v0 non-goals, as for PATs: SSH certificate authorities and per-key expiry.)

#### Git on port 22

To clone as `git clone forge@forgehub.example:owner/repo.git` — the standard port, nothing else — while keeping the host's own sshd on 22 for administration, forward the `forge` user to ForgeHub (the way GitHub does):

```
you ──22──▶ host sshd ──(forge user: AuthorizedKeysCommand + forced command)──▶ 127.0.0.1:2222 ForgeHub SSH
```

1. Start ForgeHub with `FORGEHUB_SSH_PORT=2222` and `FORGEHUB_SSH_BIND=127.0.0.1` so the listener is reachable from the host only.
2. On the host: `sudo deploy/ssh/install.sh 2222`. It creates the locked `forge` account (or the one named by a second argument, e.g. `install.sh 2222 git`), a *forward key* (`/etc/forgehub/forward_key`, readable only by that account), installs the two helper scripts and an `sshd_config.d` drop-in that applies to that account alone, validates with `sshd -t` and reloads. Other accounts log in as before. With SELinux enabled (Rocky, RHEL, Fedora) it also loads a small policy module, `forgehub-ssh`, that lets sshd's helper connect to ForgeHub's port; without it every key is refused.
3. Put what it prints into ForgeHub's environment (`FORGEHUB_SSH_PUBLIC_PORT=22`, `FORGEHUB_SSH_FORWARD_KEY=…`, `FORGEHUB_SSH_HOST_FINGERPRINTS=…`) and restart. The web clone box then shows `forge@host:owner/repo.git` (`FORGEHUB_SSH_USER` changes the account; it must match the one install.sh created), and Settings → SSH keys lists the fingerprints of the host's sshd — the keys people actually meet on port 22 — rather than ForgeHub's own listener key. Without `FORGEHUB_SSH_HOST_FINGERPRINTS` that page shows no fingerprint instead of a wrong one.

How it stays safe: the host's sshd proves *who* — the person signed in with a key registered in ForgeHub (looked up live, so deleting a key revokes it at once) — and ForgeHub still decides *what*, with the same access checks and push hooks as HTTPS. The forwarded account can run only the forced command, and ForgeHub accepts nothing through it but `git-upload-pack`, `git-receive-pack` and `git-lfs-authenticate`. The forward key lets its holder act as any registered key, which is why the listener must stay on loopback and the private key stays root-owned (`0640 root:forge`). Forwarded auth is also accepted only from loopback/private source addresses, so a mistakenly public SSH port cannot be used with the forward key, and ForgeHub logs a warning at startup whenever forwarding is on. To rotate or revoke the forward key, change `FORGEHUB_SSH_FORWARD_KEY` (or the file named by `FORGEHUB_SSH_FORWARD_KEY_FILE`, which is re-read on every login) — the old key stops working immediately. With no `FORGEHUB_SSH_FORWARD_KEY` set, none of this is reachable.

## Local development

**Prerequisites:** Node 20+, Git 2.x.

```bash
# 1. Install dependencies
npm install

# 2. Set environment variables
cp apps/api/.env.example apps/api/.env
# Edit .env — set JWT_SECRET to a random string ≥ 16 characters
# DATABASE_URL defaults to file:./prisma/dev.db

# 3. Push the schema to SQLite
npm run db:push

# 4. Start the API
npm run dev:api
# Listens on http://localhost:3001

# 5. (Optional) Start the web app in a second terminal
npm run dev:web
```

### Running tests

```bash
# From repo root or apps/api
npm test

# Watch mode
npm run test:watch -w @forgehub/api
```

Tests run against mocked Prisma and Git I/O — no real database or Git storage needed.

## Containerized (Docker / Podman)

`docker-compose.yml` builds two images — `apps/api/Dockerfile` (Fastify API + SQLite on a named volume) and `apps/web/Dockerfile` (Vite build served by nginx, which also reverse-proxies `/auth`, `/repos`, `/users`, `/notifications`, `/search`, and `/git` to the api container — one origin for everything, which matters for `forge login`/credential-helper behavior). The compose spec is plain Compose v2 syntax with no Docker-specific extensions, so it runs unchanged under either engine.

```bash
cp .env.example .env   # set JWT_SECRET: openssl rand -base64 32

# Docker
docker compose up -d --build

# Podman
podman-compose up -d --build
```

Web (SPA + proxied API + git-http) is published on `${WEB_PORT:-8080}`. The api container isn't published directly — everything goes through the web container's nginx, same as a real deployment behind one TLS-terminating reverse proxy.

```bash
curl http://localhost:8080/health
forge login http://localhost:8080
```

Data (`forgehub.db` and `git-storage/`) lives on the `forgehub-data` named volume, so `docker compose down` (without `-v`) is safe — data survives a rebuild.

**Note on Postgres:** `apps/api/prisma/schema.prisma` targets SQLite, and the checked-in migrations under `apps/api/prisma/migrations/` are SQLite-dialect SQL — they will not run against Postgres as-is. Moving to Postgres for larger deployments means regenerating the migration history against a Postgres datasource first; that's a separate piece of work, not something this compose file does.

### Upgrading a database created before the migration history was repaired

Skip this unless the API container exits at boot saying migrations did not apply. A
fresh install needs nothing here.

The migration history had fallen 37 tables behind `schema.prisma`, so for a while
`prisma migrate deploy` could not build a working database and the schema was
reaching deployments through `prisma db push` instead. `20260807000000_catch_up_schema`
repairs the history. A database that was built by `db push` already has everything
that migration creates, so applying it fails on "table already exists".

The fix is to record it as applied without running it — one command, once:

```bash
docker compose run --rm --entrypoint /repo/node_modules/.bin/prisma api \
  migrate resolve --applied 20260807000000_catch_up_schema
docker compose up -d
```

Nothing is written to your data either way; a failed `migrate deploy` rolls back
before touching anything. If the boot error is something other than "table already
exists", this is the wrong fix — it would mark a migration applied that never ran,
and hide whatever the real problem is.

Migrations are now covered by `apps/api/src/__tests__/migration-drift.test.ts`,
which fails CI if `schema.prisma` moves without one, or if the history stops
applying cleanly onto an empty database.

## Clone / push walkthrough

If you have the `forge` CLI installed, `forge login http://localhost:3001` handles registration-to-credential in one step (prompts for email/password, mints a PAT, stores it via git's credential helper) — skip straight to `git clone`/`git push` afterward. The manual walkthrough below is the same flow spelled out over raw `curl`.

```bash
# Register and get a token
TOKEN=$(curl -sS -X POST http://localhost:3001/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"your-secure-password","handle":"you"}' \
  | jq -r .token)

# Create a repo
curl -sS -X POST http://localhost:3001/repos \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"demo","visibility":"private"}'

# Clone (Basic auth: username=x, password=JWT)
git clone "http://x:$TOKEN@localhost:3001/git/you/demo.git"

# Push — ingest runs automatically on the server
cd demo
echo "hello" > README.md
git add README.md && git commit -m "init"
git push origin HEAD
```

## Monorepo layout

```
ForgeHub/
├── apps/
│   ├── api/                  # Fastify 5 + Prisma 6 (SQLite dev / PostgreSQL prod)
│   │   ├── src/
│   │   │   ├── handlers/     # Artifact handlers (gltf-scene, plain-text)
│   │   │   ├── merge/        # Merge resolution (text hunks, glTF entity picks)
│   │   │   ├── routes/       # All HTTP routes
│   │   │   └── __tests__/    # Vitest test suite (188+ tests)
│   │   └── prisma/
│   │       └── schema.prisma # 9 models
│   └── web/                  # React 19 + Three.js (Vite)
│       └── src/
│           ├── views/        # Handler-specific workspaces (GltfScene, PlainText)
│           └── pages/        # Login, RepoList, Snapshot
├── docs/
│   ├── mvp-spec.md
│   ├── tech-stack.md
│   └── contracts/            # Entity schema, diff schema, hwignore spec
└── test-data/                # Sample glTF and text files
```

### Adding a new artifact format

1. Implement `ArtifactHandler` in `apps/api/src/handlers/your-format/`
2. Register it in `apps/api/src/handlers/index.ts`
3. Add a Prisma migration if the format needs a new storage shape
4. Add a matching view component and register it in `apps/web/src/views/registry.tsx`

## License

MIT — see [LICENSE](LICENSE).

### Releasing container images

`npm run release:containers` (or `scripts/release-containers.sh`) builds the sqlite, `-postgres` and `-mysql` images for amd64+arm64 and pushes them to `docker.io/touficmajdalani/forgehub`, `ghcr.io/forgehubproject/forgehub` and `quay.io/forgehubproject/forgehub`. Tags are `<BASE>-<N>` (default `1.1-1`, `1.1-2`, …; N is auto-incremented from the registries) plus the floating `<BASE>` tag (`1.1`, `1.1-postgres`, `1.1-mysql`, always the newest `<BASE>-<N>`) and `latest`. Log in to all three registries first; use `--dry-run` to preview and `BASE=1.2` to start a new series.

### Checking a deployment

After the server pulls the new image, check it from any machine with Node 18+:

```bash
node scripts/check-deploy.mjs https://forgehubcode.com --repo gamedev/lanternfall
```

It visits the site signed out, through every proxy in front of it, and checks what development never shows: which build is live and how far behind `origin/main` it is (`/server/info` reports the image's version and commit), that browser page loads get the app and the app's requests get the API, the app's scripts and styles, public reads and `git clone` over HTTPS, a 3D diff and raw model download from the repository's history, that 8 MB uploads reach the API and git, and that the SSH fingerprint the site shows is the one the SSH port presents. It changes nothing; the upload check sends 8 MB to endpoints that refuse it for want of sign-in. It exits 1 when a check fails.
