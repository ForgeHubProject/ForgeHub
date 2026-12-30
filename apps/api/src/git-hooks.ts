import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Filesystem primitives for the branch-protection pre-receive hook (issue #85).
 *
 * Kept dependency-free (no prisma, no git-storage) so `createBareRepo` can
 * install the hook without an import cycle. The higher-level orchestration
 * (querying the DB, resolving storage keys) lives in `branch-protection.ts`.
 */

/** Basename of the branch-rules file the pre-receive hook consumes (in $GIT_DIR). */
export const PROTECTION_CONFIG_BASENAME = "forgehub-protection";

/** Basename of the protected-tags rules file the pre-receive hook consumes (in $GIT_DIR). */
export const PROTECTED_TAGS_CONFIG_BASENAME = "forgehub-protected-tags";

/** Basename of the Git LFS locks file the pre-receive hook consumes (in $GIT_DIR); see lfs/locks.ts. */
export const LFS_LOCKS_CONFIG_BASENAME = "forgehub-lfs-locks";

/**
 * POSIX-sh pre-receive hook. Dependency-free (no node/jq) so it starts fast on
 * every push. `FORGEHUB_INTERNAL_PUSH=1` bypasses it — sanctioned server-side
 * merge pushes set that. Force-push detection uses `merge-base --is-ancestor`;
 * the pushed objects are visible in the hook's quarantine, so the new SHA
 * resolves even though refs haven't moved yet.
 *
 * Enforces three policies from files next to the git dir (all optional):
 *  - branch protection ("${PROTECTION_CONFIG_BASENAME}", issue #85): rejects direct
 *    pushes, force-pushes, and deletions of protected branches;
 *  - tag protection ("${PROTECTED_TAGS_CONFIG_BASENAME}", issue #117): rejects
 *    deletion or overwrite/move of a tag matching a protected glob pattern, while
 *    still allowing brand-new matching tags (so releases keep working);
 *  - Git LFS locks ("${LFS_LOCKS_CONFIG_BASENAME}", #305): rejects new commits that
 *    change a path someone other than the pusher has locked. The pusher's user id
 *    comes in FORGEHUB_PUSHER_ID (unset for a deploy key, which holds no locks).
 *    "New" is what no ref reached before the push (`--not --all`), so moving a
 *    branch onto commits the server already had isn't checked again.
 *
 * And one from receive-pack's environment (git-push-shared.ts pusherEnv):
 *  - files outside Git LFS (#350): FORGEHUB_HOOK_MAX_FILE_BYTES, when set, is the
 *    largest file new commits may put in git itself. A larger one is refused,
 *    each named with its size, followed by the commands that move it into Git
 *    LFS: `git lfs migrate import` for the unpushed commits (it also adds the
 *    pattern to .gitattributes, which is why there's no `git lfs track` first:
 *    that would leave .gitattributes changed, and migrate refuses a dirty tree),
 *    then `git push`. A Git LFS pointer is a few hundred bytes, so it passes.
 */
const PRE_RECEIVE_HOOK = `#!/bin/sh
# ForgeHub protection — pre-receive hook. Managed by ForgeHub; do not edit.
# Branch rules: "${PROTECTION_CONFIG_BASENAME}" (one "<branch> <flags>" line; flags = pr,force).
# Tag rules:    "${PROTECTED_TAGS_CONFIG_BASENAME}" (one "<glob-pattern>" line; * wildcard).
# LFS locks:    "${LFS_LOCKS_CONFIG_BASENAME}" (one "<owner id><TAB><owner handle><TAB><path>" line).
[ "$FORGEHUB_INTERNAL_PUSH" = "1" ] && exit 0
GITDIR=$(git rev-parse --git-dir 2>/dev/null) || GITDIR=.
CONF="$GITDIR/${PROTECTION_CONFIG_BASENAME}"
TAGCONF="$GITDIR/${PROTECTED_TAGS_CONFIG_BASENAME}"
LOCKCONF="$GITDIR/${LFS_LOCKS_CONFIG_BASENAME}"
[ -f "$CONF" ] || [ -f "$TAGCONF" ] || [ -f "$LOCKCONF" ] || [ -n "$FORGEHUB_HOOK_MAX_FILE_BYTES" ] || exit 0
ZERO=0000000000000000000000000000000000000000
TAB=$(printf '\\t')
# The paths someone other than the pusher has locked, as this script's arguments.
set --
if [ -f "$LOCKCONF" ]; then
  while IFS= read -r line; do
    [ -n "$FORGEHUB_PUSHER_ID" ] && [ "\${line%%"$TAB"*}" = "$FORGEHUB_PUSHER_ID" ] && continue
    rest=\${line#*"$TAB"}
    set -- "$@" "\${rest#*"$TAB"}"
  done < "$LOCKCONF"
fi
# A byte count as people read one: 300 bytes, 100 MiB, 7.2 GiB.
human() {
  awk -v n="$1" 'BEGIN { split("bytes KiB MiB GiB TiB", u, " "); i = 1
    while (n >= 1024 && i < 5) { n /= 1024; i++ }
    if (i == 1) printf "%d bytes", n; else if (n == int(n)) printf "%d %s", n, u[i]; else printf "%.1f %s", n, u[i] }'
}
# Files over the limit outside Git LFS, one "<size><TAB><path>" line each, from every ref.
BIG=
rc=0
while read -r oldsha newsha ref; do
  # Files outside Git LFS: no new commit may put a file over the limit in git itself.
  if [ -n "$FORGEHUB_HOOK_MAX_FILE_BYTES" ] && [ "$newsha" != "$ZERO" ]; then
    found=$(git rev-list --objects "$newsha" --not --all |
      git cat-file --batch-check='%(objecttype) %(objectsize) %(rest)' |
      while read -r type size path; do
        if [ "$type" = blob ] && [ "$size" -gt "$FORGEHUB_HOOK_MAX_FILE_BYTES" ]; then
          printf '%s\\t%s\\n' "$size" "$path"
        fi
      done)
    if [ -n "$found" ]; then
      BIG="$BIG$found
"
      rc=1
    fi
  fi
  # Git LFS locks: no new commit may change a path someone else has locked.
  if [ $# -gt 0 ] && [ "$newsha" != "$ZERO" ]; then
    hits=$(git --literal-pathspecs -c core.quotePath=false log --format= --name-only --no-renames "$newsha" --not --all -- "$@" | sort -u)
    if [ -n "$hits" ]; then
      printf '%s\\n' "$hits" | while IFS= read -r p; do
        who=someone
        while IFS= read -r line; do
          rest=\${line#*"$TAB"}
          [ "\${rest#*"$TAB"}" = "$p" ] && who="@\${rest%%"$TAB"*}"
        done < "$LOCKCONF"
        printf 'Git LFS lock: "%s" is locked by %s. Only they can push changes to it until it is unlocked (git lfs locks lists the locks).\\n' "$p" "$who" >&2
      done
      rc=1; continue
    fi
  fi
  case "$ref" in
    refs/heads/*)
      [ -f "$CONF" ] || continue
      branch=\${ref#refs/heads/}
      found=0
      flags=
      while read -r b f; do
        if [ "$b" = "$branch" ]; then found=1; flags=$f; break; fi
      done < "$CONF"
      [ "$found" = 0 ] && continue
      if [ "$newsha" = "$ZERO" ]; then
        printf 'Branch protection: "%s" is a protected branch and cannot be deleted.\\n' "$branch" >&2
        rc=1; continue
      fi
      case ",$flags," in
        *,pr,*)
          printf 'Branch protection: "%s" is protected — direct pushes are blocked. Open a pull request to merge your changes.\\n' "$branch" >&2
          rc=1; continue ;;
      esac
      case ",$flags," in
        *,force,*)
          if [ "$oldsha" != "$ZERO" ] && ! git merge-base --is-ancestor "$oldsha" "$newsha" 2>/dev/null; then
            printf 'Branch protection: non-fast-forward (force) push to "%s" is blocked.\\n' "$branch" >&2
            rc=1; continue
          fi ;;
      esac
      ;;
    refs/tags/*)
      [ -f "$TAGCONF" ] || continue
      tag=\${ref#refs/tags/}
      # Guard deletes (new = zero) and overwrites/moves of an existing tag
      # (old != zero). Creating a fresh matching tag is always allowed.
      if [ "$newsha" = "$ZERO" ] || [ "$oldsha" != "$ZERO" ]; then
        while read -r pattern; do
          [ -z "$pattern" ] && continue
          case "$tag" in
            $pattern)
              if [ "$newsha" = "$ZERO" ]; then
                printf 'Tag protection: "%s" is a protected tag and cannot be deleted.\\n' "$tag" >&2
              else
                printf 'Tag protection: "%s" is a protected tag and cannot be moved or overwritten.\\n' "$tag" >&2
              fi
              rc=1; break ;;
          esac
        done < "$TAGCONF"
      fi
      ;;
    *) continue ;;
  esac
done
if [ -n "$BIG" ]; then
  limit=$(human "$FORGEHUB_HOOK_MAX_FILE_BYTES")
  files=$(printf '%s' "$BIG" | sort -t "$TAB" -k2 -u)
  printf '%s\\n' "$files" | while IFS="$TAB" read -r size path; do
    printf "%s is %s, over this server's %s limit for files outside Git LFS.\\n" "$path" "$(human "$size")" "$limit" >&2
  done
  if [ "$(printf '%s\\n' "$files" | wc -l)" -gt 1 ]; then it=them; else it=it; fi
  printf "Move %s into Git LFS in the commits you haven't pushed, then push again:\\n" "$it" >&2
  # One pattern per file: its extension, or the path itself when it has none.
  include=$(printf '%s\\n' "$files" | while IFS="$TAB" read -r size path; do
    base=\${path##*/}
    case "$base" in
      ?*.*) printf '*.%s\\n' "\${base##*.}" ;;
      *) printf '%s\\n' "$path" ;;
    esac
  done | sort -u | paste -sd, -)
  printf '  git lfs migrate import --include="%s"\\n' "$include" >&2
  printf '  git push\\n' >&2
  printf 'git lfs migrate import adds the patterns to .gitattributes, so later files like these go to Git LFS too. It needs git-lfs: https://git-lfs.com\\n' >&2
fi
exit $rc
`;

/** Install (or refresh) the pre-receive hook in a bare repo. Idempotent. */
export async function installPreReceiveHook(bareRepoPath: string): Promise<void> {
  const hooksDir = path.join(bareRepoPath, "hooks");
  await mkdir(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, "pre-receive");
  await writeFile(hookPath, PRE_RECEIVE_HOOK, { mode: 0o755 });
  // writeFile's mode is masked by umask; force the exec bits explicitly.
  await chmod(hookPath, 0o755);
}

export type ProtectionConfigEntry = {
  branch: string;
  requirePullRequest: boolean;
  blockForcePush: boolean;
};

/**
 * Write the rules file the hook reads. Every protected branch gets a line (so
 * deletion is blocked even with no push flags); an empty set removes the file.
 */
export async function writeProtectionConfig(
  bareRepoPath: string,
  entries: ProtectionConfigEntry[],
): Promise<void> {
  const file = path.join(bareRepoPath, PROTECTION_CONFIG_BASENAME);
  if (entries.length === 0) {
    await rm(file, { force: true });
    return;
  }
  const lines = entries.map((e) => {
    const flags = [e.requirePullRequest ? "pr" : null, e.blockForcePush ? "force" : null]
      .filter(Boolean)
      .join(",");
    return flags ? `${e.branch} ${flags}` : e.branch;
  });
  await writeFile(file, lines.join("\n") + "\n", "utf8");
}

/**
 * Write the protected-tags rules file the hook reads (one glob pattern per line).
 * An empty set removes the file (mirrors {@link writeProtectionConfig}).
 */
export async function writeProtectedTagsConfig(
  bareRepoPath: string,
  patterns: string[],
): Promise<void> {
  const file = path.join(bareRepoPath, PROTECTED_TAGS_CONFIG_BASENAME);
  const cleaned = patterns.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    await rm(file, { force: true });
    return;
  }
  await writeFile(file, cleaned.join("\n") + "\n", "utf8");
}
