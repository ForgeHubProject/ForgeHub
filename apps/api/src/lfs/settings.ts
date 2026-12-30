/**
 * Git LFS settings (#305).
 *
 *   FORGEHUB_LFS                    "on" (the default) or "off". Off, every LFS
 *                                   request is refused, and a push that carries
 *                                   LFS files fails at its LFS step.
 *   FORGEHUB_LFS_REPO_QUOTA_BYTES   the most one repository may store, in bytes.
 *                                   12 GiB by default (#349).
 *   FORGEHUB_LFS_MAX_OBJECT_BYTES   the largest file anyone may store, in bytes.
 *                                   By default the repository cap, so a file
 *                                   that fits in a repository may be stored.
 *   FORGEHUB_LFS_QUOTA_BYTES        the most each owner (a person or an
 *                                   organization) may store in all their
 *                                   repositories, in bytes. Unset, no cap.
 *
 * A repository's cap and its owner's apply together: an upload is refused by
 * whichever it would go over first.
 *
 * All are read on every request, so a test can change them; buildServer checks
 * them once at boot so a typo stops the server instead of the first push.
 */

const GiB = 1024 ** 3;
export const DEFAULT_REPO_QUOTA_BYTES = 12 * GiB;

export function lfsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env["FORGEHUB_LFS"]?.trim().toLowerCase();
  if (!value || value === "on") return true;
  if (value === "off") return false;
  throw new Error(`FORGEHUB_LFS must be "on" or "off", not ${JSON.stringify(env["FORGEHUB_LFS"])}`);
}

/** A byte count setting, or null when it isn't set. */
function bytesSetting(env: NodeJS.ProcessEnv, name: string): number | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  const bytes = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error(`${name} must be a whole number of bytes above 0, not ${JSON.stringify(raw)}`);
  }
  return bytes;
}

function serverRepoQuotaBytes(env: NodeJS.ProcessEnv): number {
  return bytesSetting(env, "FORGEHUB_LFS_REPO_QUOTA_BYTES") ?? DEFAULT_REPO_QUOTA_BYTES;
}

function serverMaxObjectBytes(env: NodeJS.ProcessEnv): number {
  return bytesSetting(env, "FORGEHUB_LFS_MAX_OBJECT_BYTES") ?? serverRepoQuotaBytes(env);
}

/** Throws on a setting that isn't valid. */
export function checkLfsSettings(env: NodeJS.ProcessEnv = process.env): void {
  lfsEnabled(env);
  serverRepoQuotaBytes(env);
  serverMaxObjectBytes(env);
  bytesSetting(env, "FORGEHUB_LFS_QUOTA_BYTES");
}

export type LfsLimits = {
  /** The largest file the owner may store. */
  maxObjectBytes: number;
  /** The most one of the owner's repositories may store. */
  repoQuotaBytes: number;
  /** The most the owner may store in all, or null for no cap. */
  quotaBytes: number | null;
};

/**
 * What a repository's owner (a person or an organization) may store. Every
 * owner gets the server's settings for now; this is the one place a plan with
 * limits of its own would answer instead.
 */
export function lfsLimitsFor(
  _owner: { ownerId: string; orgId?: string | null },
  env: NodeJS.ProcessEnv = process.env,
): LfsLimits {
  return {
    maxObjectBytes: serverMaxObjectBytes(env),
    repoQuotaBytes: serverRepoQuotaBytes(env),
    quotaBytes: bytesSetting(env, "FORGEHUB_LFS_QUOTA_BYTES"),
  };
}

/** "2 GiB", "500 MiB", "12 KiB", "300 bytes": a limit as the client shows it. */
export function formatBytes(bytes: number): string {
  for (const [unit, size] of [["GiB", GiB], ["MiB", 1024 ** 2], ["KiB", 1024]] as const) {
    if (bytes >= size) {
      const value = bytes / size;
      return `${Number.isInteger(value) ? value : value.toFixed(1)} ${unit}`;
    }
  }
  return `${bytes} bytes`;
}
