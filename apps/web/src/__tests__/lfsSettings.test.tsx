/**
 * Repository settings → Git LFS (#305): what the repository stores against its
 * own cap (#349), what its owner stores against theirs, and the largest file
 * allowed.
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { LfsStorageView } from "../pages/repo/RepoSettingsTab";
import type { RepoLfsStorage } from "../api";

vi.mock("../ui", async (orig) => ({ ...(await orig<typeof import("../ui")>()), useToast: () => ({ toast: () => {} }) }));

const MB = 1024 ** 2;
const storage = (over: Partial<RepoLfsStorage> = {}): RepoLfsStorage => ({
  enabled: true,
  repo: { objects: 27, bytes: 30 * MB, inheritedObjects: 0, inheritedBytes: 0 },
  owner: { bytes: 256 * MB, quotaBytes: 1024 * MB },
  maxObjectBytes: 2048 * MB,
  ...over,
});
const render = (s: RepoLfsStorage) =>
  renderToStaticMarkup(<LfsStorageView storage={s} handle="gamedev" />).replace(/&#x27;/g, "'").replace(/&quot;/g, '"');

describe("Git LFS settings", () => {
  it("shows the repository's files, the owner's storage against the cap, and the largest file", () => {
    const html = render(storage());
    expect(html).toContain("27 files · 30 MB");
    expect(html).toContain("256 MB</span> of 1 GB used across gamedev's repositories");
    expect(html).toMatch(/aria-valuenow="25"/);
    expect(html).toContain("bg-fh-accent-emphasis");
    expect(html).toContain("2 GB");
    expect(html).not.toContain("turned off");
  });

  it("warns as the storage fills, and says what a full one refuses", () => {
    expect(render(storage({ owner: { bytes: 900 * MB, quotaBytes: 1024 * MB } }))).toContain("bg-fh-warning-emphasis");
    const full = render(storage({ owner: { bytes: 1024 * MB, quotaBytes: 1024 * MB } }));
    expect(full).toContain("bg-fh-danger-emphasis");
    expect(full).toContain("pushes that add LFS files are refused");
  });

  it("says when there's no cap, when the fork brought files, and when LFS is off", () => {
    const html = render(
      storage({
        enabled: false,
        repo: { objects: 3, bytes: 1700, inheritedObjects: 2, inheritedBytes: 1500 },
        owner: { bytes: 200, quotaBytes: null },
      }),
    );
    expect(html).toContain("This server sets no limit.");
    expect(html).not.toContain("progressbar");
    expect(html).toContain("2 files (1.5 KB) came with the fork");
    expect(html).toContain("Git LFS is turned off on this server");
  });

  it("shows the repository's own storage against its cap, without what the fork brought (#349)", () => {
    const GB = 1024 * MB;
    const html = render(
      storage({ repo: { objects: 30, bytes: 4 * GB, inheritedObjects: 3, inheritedBytes: 1 * GB, quotaBytes: 12 * GB } }),
    );
    expect(html).toContain("3.0 GB</span> of 12 GB used by this repository");
    expect(html).toMatch(/aria-label="This repository's Git LFS storage used" aria-valuenow="25"/);
    expect(html).toContain("don't count toward this repository's limit or the storage below");
    expect(html).not.toContain("to this repository are refused");

    const full = render(storage({ repo: { objects: 9, bytes: 12 * GB, inheritedObjects: 0, inheritedBytes: 0, quotaBytes: 12 * GB } }));
    expect(full).toContain("Full: pushes that add LFS files to this repository are refused");
  });

  it("shows no repository cap when the server doesn't send one", () => {
    const html = render(storage());
    expect(html).not.toContain("used by this repository");
    expect(html.match(/role="progressbar"/g)).toHaveLength(1);
  });

  it("says so when a repository has nothing in LFS", () => {
    expect(render(storage({ repo: { objects: 0, bytes: 0, inheritedObjects: 0, inheritedBytes: 0 } }))).toContain(
      "No files in Git LFS yet",
    );
  });
});
