import { describe, expect, it } from "vitest";
import { readForgeHandoff } from "../views/diffViewers/ForgeEmbed";
import { forgeEmbedCommand } from "../lib/computeTier";

// The suite runs in node: stand in for the two window pieces the command
// reads (computeTier.test.ts's pattern).
(globalThis as Record<string, unknown>).window = {
  location: { origin: "https://forgehub.example", pathname: "/alice/art/blob/main/model.glb" },
};

describe("readForgeHandoff (#357)", () => {
  it("reads forge's page and the path from the fragment", () => {
    expect(
      readForgeHandoff("#forge=" + encodeURIComponent("http://127.0.0.1:37571/0xTOKEN1/") + "&path=" + encodeURIComponent("model.glb")),
    ).toEqual({ forgeUrl: "http://127.0.0.1:37571/0xTOKEN1/", path: "model.glb" });
  });

  it("rejects what must not be framed", () => {
    const u = (s: string) => encodeURIComponent(s);
    // not loopback
    expect(readForgeHandoff(`#forge=${u("http://example.com/abc/")}&path=m`)).toBeNull();
    // not http
    expect(readForgeHandoff(`#forge=${u("https://127.0.0.1:80/")}&path=m`)).toBeNull();
    // no port — forge always prints one
    expect(readForgeHandoff(`#forge=${u("http://127.0.0.1/abc/")}&path=m`)).toBeNull();
    // not a page root (no trailing slash)
    expect(readForgeHandoff(`#forge=${u("http://127.0.0.1:1/abc")}&path=m`)).toBeNull();
    // not a fragment at all
    expect(readForgeHandoff("")).toBeNull();
    expect(readForgeHandoff("#path=m")).toBeNull();
  });

  it("keeps a token with url-safe characters intact", () => {
    const h = readForgeHandoff(`#forge=${encodeURIComponent("http://localhost:8080/a-b_c.d-e/")}&path=x`);
    expect(h?.forgeUrl).toBe("http://localhost:8080/a-b_c.d-e/");
  });
});

describe("forgeEmbedCommand", () => {
  it("appends --embed with this page's address, after the file", () => {
    const cmd = forgeEmbedCommand({ path: "model.glb", baseSha: "a".repeat(40), headSha: "b".repeat(40) });
    // Full SHAs are abbreviated to 12 (abbreviateRev).
    expect(cmd).toMatch(/^forge diff --web a{12}\.\.b{12} -- model\.glb --embed /);
    expect(cmd).toContain("https://forgehub.example/alice/art/blob/main/model.glb");
  });

  it("builds on forge show for a root commit", () => {
    const cmd = forgeEmbedCommand({ path: "m.fake", baseSha: null, headSha: "c".repeat(40) });
    expect(cmd).toMatch(/^forge show --web /);
    expect(cmd).toContain("--embed");
  });
});
