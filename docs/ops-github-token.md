# Server GitHub token

Without `FORGEHUB_GITHUB_TOKEN`, the whole server shares GitHub's **60 requests
an hour**. Importing an organization with its issues uses that up in minutes,
and then every import waits for the hour to reset. With a token the limit is
**5,000**. See [#321](https://github.com/ForgeHubProject/ForgeHub/issues/321).

Setting the token on the live server is an ops action; this page is the runbook
so an operator can create it, put it in the env compose already forwards, and
verify it took effect.

## Create a fine-grained PAT

Use a **dedicated GitHub account**, not anyone's own.

1. Sign in as that account.
2. [Create a fine-grained personal access token](https://github.com/settings/personal-access-tokens/new).
3. Repository access: **Public repositories (read-only)**.
4. Account permissions: none.
5. Organization permissions: none.

The import only reads public data, and the API refuses a private repository even
when the token could see it.

Give the token an expiry and a reminder to rotate it.

## Set it on the VPS

The checked-in compose files already forward the variable
(`FORGEHUB_GITHUB_TOKEN: "${FORGEHUB_GITHUB_TOKEN:-}"` in
`deploy/docker-compose.yml`). Put the value in the env file compose reads, which
is gitignored and is not in the repository:

1. On the VPS, edit `deploy/.env` (copied from `deploy/.env.example`).
2. Set `FORGEHUB_GITHUB_TOKEN=` to the token.
3. Recreate the container so it picks up the new env (`restart` is not enough):

```sh
cd /opt/forgehub/deploy   # or wherever deploy/ lives
podman-compose up -d
```

Do not put the token in a compose file that is checked in.

## Verify

`GET /server/info` is public (no auth). It reports a boolean only — never the
token or any prefix of it.

On the VPS (compose binds the site to loopback):

```sh
curl -s http://127.0.0.1:8080/server/info | jq .githubTokenConfigured
```

Through the public site:

```sh
curl -s https://forgehubcode.com/server/info | jq .githubTokenConfigured
```

`true` means the env var is a non-empty trimmed string. `false` means it is
unset, empty, or whitespace. The flag does not check that GitHub still accepts
the token.

## When the token is expired or revoked

Imports fail with:

> GitHub refused this server's token. Ask the server's administrator to replace it.

That is the `401` branch in `apps/api/src/github-import.ts` when the *server's*
token was sent. Replace the value in `deploy/.env` and recreate the container.

## Already true in the code

- Only API lookups send the token. git's environment strips it, so a fetch never
  offers it (`withoutGithubToken` in `apps/api/src/github-import.ts`).
- It is never logged and never sent to the browser.
