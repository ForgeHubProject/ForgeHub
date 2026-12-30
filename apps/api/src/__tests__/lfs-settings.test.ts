import { describe, it, expect } from "vitest";
import { DEFAULT_REPO_QUOTA_BYTES, checkLfsSettings, formatBytes, lfsEnabled, lfsLimitsFor, maxFileBytesOutsideLfs } from "../lfs/settings.js";
import { pusherEnv } from "../git-push-shared.js";
import { signLfsLink, verifyLfsLink } from "../lfs/links.js";

const owner = { ownerId: "alice", orgId: null };

describe("LFS settings", () => {
  it("is on, with 12 GiB per repository, files up to that, and no owner cap, unless the server says otherwise", () => {
    expect(lfsEnabled({})).toBe(true);
    expect(lfsEnabled({ FORGEHUB_LFS: "" })).toBe(true);
    expect(lfsEnabled({ FORGEHUB_LFS: " OFF " })).toBe(false);
    expect(DEFAULT_REPO_QUOTA_BYTES).toBe(12 * 1024 ** 3);
    expect(lfsLimitsFor(owner, {})).toEqual({
      maxObjectBytes: DEFAULT_REPO_QUOTA_BYTES,
      repoQuotaBytes: DEFAULT_REPO_QUOTA_BYTES,
      quotaBytes: null,
    });
    expect(
      lfsLimitsFor(owner, { FORGEHUB_LFS_MAX_OBJECT_BYTES: "1048576", FORGEHUB_LFS_QUOTA_BYTES: "1073741824" }),
    ).toEqual({ maxObjectBytes: 1048576, repoQuotaBytes: DEFAULT_REPO_QUOTA_BYTES, quotaBytes: 1073741824 });
  });

  // #349: a file as large as a repository may hold can be stored, unless the server sets a lower per-file limit.
  it("lets the per-file limit follow the repository cap", () => {
    expect(lfsLimitsFor(owner, { FORGEHUB_LFS_REPO_QUOTA_BYTES: "1073741824" })).toEqual({
      maxObjectBytes: 1073741824,
      repoQuotaBytes: 1073741824,
      quotaBytes: null,
    });
    expect(
      lfsLimitsFor(owner, { FORGEHUB_LFS_REPO_QUOTA_BYTES: "1073741824", FORGEHUB_LFS_MAX_OBJECT_BYTES: "1048576" }),
    ).toMatchObject({ maxObjectBytes: 1048576, repoQuotaBytes: 1073741824 });
  });

  it("stops the server on a setting it can't read", () => {
    expect(() => checkLfsSettings({ FORGEHUB_LFS: "yes" })).toThrow('FORGEHUB_LFS must be "on" or "off"');
    for (const bad of ["0", "-5", "2GB", "1e9", "1.5"]) {
      expect(() => checkLfsSettings({ FORGEHUB_LFS_MAX_OBJECT_BYTES: bad }), bad).toThrow("FORGEHUB_LFS_MAX_OBJECT_BYTES");
      expect(() => checkLfsSettings({ FORGEHUB_LFS_QUOTA_BYTES: bad }), bad).toThrow("FORGEHUB_LFS_QUOTA_BYTES");
      // Checked even when the per-file limit is set and so doesn't fall back to it.
      expect(
        () => checkLfsSettings({ FORGEHUB_LFS_REPO_QUOTA_BYTES: bad, FORGEHUB_LFS_MAX_OBJECT_BYTES: "1048576" }),
        bad,
      ).toThrow("FORGEHUB_LFS_REPO_QUOTA_BYTES");
    }
    expect(() => checkLfsSettings({})).not.toThrow();
  });

  // #350
  it("refuses files over 100 MiB outside Git LFS unless the server says otherwise", () => {
    expect(maxFileBytesOutsideLfs({})).toBe(100 * 1024 ** 2);
    expect(maxFileBytesOutsideLfs({ FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS: " 52428800 " })).toBe(52428800);
    expect(maxFileBytesOutsideLfs({ FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS: "OFF" })).toBeNull();
    // With LFS off there's nowhere else for a large file to go, so nothing is refused.
    expect(maxFileBytesOutsideLfs({ FORGEHUB_LFS: "off" })).toBeNull();
    for (const bad of ["0", "-5", "100MB", "1e9", "no"]) {
      expect(() => checkLfsSettings({ FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS: bad }), bad).toThrow(
        'FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS must be a whole number of bytes above 0, or "off"',
      );
    }
  });

  it("hands the push hook the effective limit, and never one from elsewhere in the environment", () => {
    expect(pusherEnv("u1", {})).toMatchObject({ FORGEHUB_PUSHER_ID: "u1", FORGEHUB_HOOK_MAX_FILE_BYTES: String(100 * 1024 ** 2) });
    expect(pusherEnv(undefined, { FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS: "2048" }).FORGEHUB_HOOK_MAX_FILE_BYTES).toBe("2048");
    const off = pusherEnv(undefined, { FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS: "off", FORGEHUB_HOOK_MAX_FILE_BYTES: "1", FORGEHUB_PUSHER_ID: "x" });
    expect(off).not.toHaveProperty("FORGEHUB_HOOK_MAX_FILE_BYTES");
    expect(off).not.toHaveProperty("FORGEHUB_PUSHER_ID");
  });

  it("writes limits the way a person reads them", () => {
    expect(formatBytes(2 * 1024 ** 3)).toBe("2 GiB");
    expect(formatBytes(12 * 1024 ** 3)).toBe("12 GiB");
    expect(formatBytes(1536 * 1024 ** 2)).toBe("1.5 GiB");
    expect(formatBytes(500 * 1024 ** 2)).toBe("500 MiB");
    expect(formatBytes(57344)).toBe("56 KiB");
    expect(formatBytes(300)).toBe("300 bytes");
  });
});

describe("LFS object links", () => {
  const link = { repoId: "r1", oid: "a".repeat(64), action: "upload" as const, size: 10, userId: "alice" };

  it("carries what it was signed with, for an hour", () => {
    process.env["JWT_SECRET"] = "test-secret-at-least-16-chars";
    const now = Date.UTC(2026, 10, 30, 12);
    const token = signLfsLink(link, now);
    expect(verifyLfsLink(token, now)).toEqual({ ...link, exp: now / 1000 + 3600 });
    expect(verifyLfsLink(token, now + 3599 * 1000)).not.toBeNull();
    expect(verifyLfsLink(token, now + 3600 * 1000)).toBeNull();
  });

  it("is worthless signed with another secret, or altered", () => {
    process.env["JWT_SECRET"] = "test-secret-at-least-16-chars";
    const token = signLfsLink(link);
    process.env["JWT_SECRET"] = "another-secret-of-16-chars-or-more";
    expect(verifyLfsLink(token)).toBeNull();
    process.env["JWT_SECRET"] = "test-secret-at-least-16-chars";
    const [payload, sig] = token.split(".");
    // Change the second-to-last character (the last carries padding bits, so
    // changing it can leave the bytes alone) to one it isn't already.
    const flipped = `${payload}.${sig!.slice(0, -2)}${sig!.at(-2) === "A" ? "B" : "A"}${sig!.slice(-1)}`;
    expect(verifyLfsLink(flipped)).toBeNull();
    expect(verifyLfsLink(`${payload}.${sig}.extra`)).toBeNull();
    expect(verifyLfsLink("not a token")).toBeNull();
  });
});
