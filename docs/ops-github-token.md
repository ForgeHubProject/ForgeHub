# GitHub Token Runbook for ForgeHub

**Why the token matters**

- Without `FORGEHUB_GITHUB_TOKEN`, the server is limited to **60 GitHub API requests per hour**.
- With a fine-grained token, the limit is **5,000 requests per hour**.
- Importing organizations with issues (#308) consumes the hourly quota quickly, causing all subsequent imports to wait for the window to reset.

**How to create a fine-grained PAT**

1. On a **dedicated GitHub account** (not your personal account).
2. Navigate to **Settings → Developer settings → Personal access tokens → Fine-grained tokens**.
3. Set the token name to something like `forgehub-server`.
4. **Repository access**: `Public repositories` — `Read only`.
5. **Expiration**: Set an expiry date (e.g., 90 days) with a reminder to rotate.
6. **No account or organization permissions** — the import only reads public data.
7. Click **Generate** and copy the token immediately (it won't be shown again).

**How to set it on the VPS outside compose**

1. SSH into the live server.
2. Add the token to the API process environment (outside the `docker-compose.yml` checked-in files):
   - Add `FORGEHUB_GITHUB_TOKEN=<token>` to the shell profile (e.g. `~/.bashrc` or `/etc/environment`), **or**
   - Add it to the systemd override for the API service: `systemctl edit forgehub-api`, then add `Environment=FORGEHUB_GITHUB_TOKEN=<token>`.
3. **Do NOT** put it in a `.env` file that compose reads — the issue explicitly says to keep it outside compose.
4. Restart the API service: `systemctl restart forgehub-api` (or `docker compose restart forgehub-api` if using compose).

**How to verify the token took effect**

```bash
curl -s http://localhost:3000/server/info | jq .githubTokenConfigured
```

- Returns `true` when the env var is set to a non-empty trimmed value.
- Returns `false` when unset or empty/whitespace.

**What failure looks like when expired**

When GitHub refuses an expired token, imports output:

```
GitHub refused this server's token. Ask the server's administrator to replace it.
```

This string appears in `apps/api/src/github-import.ts` line 127 (the `401 && token` branch of `githubApi`).

**Already-true guarantees (no code changes needed)**

- Git's environment strips the server's token: `withoutGithubToken` in `github-import.ts` ensures git fetch never offers it.
- The token is **never logged** and **never sent to the browser**.
- Only API lookups send the token; all `git` subprocesses run without it.

**Link**: [Issue #321](https://github.com/ForgeHubProject/ForgeHub/issues/321)