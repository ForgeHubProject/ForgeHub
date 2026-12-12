/**
 * Repository settings → Git LFS → Locked files (#305): who holds which file,
 * since when, and the unlock an admin may use.
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { LfsLocksView } from "../pages/repo/RepoSettingsTab";
import type { LfsLock } from "../api";

vi.mock("../ui", async (orig) => ({ ...(await orig<typeof import("../ui")>()), useToast: () => ({ toast: () => {} }) }));

const lock = (over: Partial<LfsLock> = {}): LfsLock => ({
  id: "l1",
  path: "art/concept/keeper_concept.psd",
  lockedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
  owner: { id: "u-mara", handle: "mara" },
  mine: false,
  canUnlock: true,
  ...over,
});
const render = (locks: LfsLock[], more = false) =>
  renderToStaticMarkup(<LfsLocksView locks={locks} more={more} onMore={() => {}} onUnlock={() => {}} />)
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"');

describe("Git LFS locked files", () => {
  it("lists each locked file with who holds it and since when", () => {
    const html = render([lock(), lock({ id: "l2", path: "levels/cavern_01.glb", owner: { id: "u-me", handle: "copy-tester" }, mine: true })]);
    expect(html).toContain("art/concept/keeper_concept.psd");
    expect(html).toContain('href="/mara"');
    expect(html).toContain("@mara");
    expect(html).toContain("3 hours ago");
    expect(html).toContain("@copy-tester</a> (you)");
    expect(html.match(/>Unlock</g)).toHaveLength(2);
    expect(html).toContain("git lfs lock &lt;path&gt;");
  });

  it("offers no unlock where the viewer may not, and says when nothing is locked", () => {
    expect(render([lock({ canUnlock: false })])).not.toContain(">Unlock<");
    const empty = render([]);
    expect(empty).toContain("No locked files");
    expect(empty).not.toContain(">Unlock<");
  });

  it("offers the next page when there is one", () => {
    expect(render([lock()], true)).toContain("Show more");
    expect(render([lock()], false)).not.toContain("Show more");
  });
});
