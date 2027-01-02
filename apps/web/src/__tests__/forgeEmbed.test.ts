import { describe, expect, it } from "vitest";
import { handoffFor, handheldDevice, readForgeHandoff } from "../views/diffViewers/ForgeEmbed";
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
  // forge reads every word after "--" as a path, so --embed has to come before
  // it: after the file, forge took "--embed" and the address for two more files
  // and refused the command ("needs exactly one file to render").
  it("puts --embed and this page's address right after --web, before the revisions and the --", () => {
    const cmd = forgeEmbedCommand({ path: "model.glb", baseSha: "a".repeat(40), headSha: "b".repeat(40) });
    expect(cmd).toBe(
      `forge diff --web --embed https://forgehub.example/alice/art/blob/main/model.glb ${"a".repeat(12)}..${"b".repeat(12)} -- model.glb`,
    );
  });

  it("builds on forge show for a root commit, in the same order", () => {
    expect(forgeEmbedCommand({ path: "m.fake", baseSha: null, headSha: "c".repeat(40) }, "https://forgehub.example/a/b/commits/c")).toBe(
      `forge show --web --embed https://forgehub.example/a/b/commits/c ${"c".repeat(12)} -- m.fake`,
    );
  });

  it("quotes a page address the shell would split", () => {
    expect(forgeEmbedCommand({ path: "m.glb", baseSha: "a", headSha: "b" }, "https://forgehub.example/a/my repo/pulls/1/files")).toBe(
      'forge diff --web --embed "https://forgehub.example/a/my repo/pulls/1/files" a..b -- m.glb',
    );
  });
});

describe("handoffFor (#357)", () => {
  const handoff = { forgeUrl: "http://127.0.0.1:1234/tok/", path: "art/model.glb" };
  // forge's page shows one file: only that file's card shows it.
  it("is the handoff only for the file forge names", () => {
    expect(handoffFor(handoff, "art/model.glb")).toBe(true);
    expect(handoffFor(handoff, "art/other.glb")).toBe(false);
    expect(handoffFor(handoff, "model.glb")).toBe(false);
    expect(handoffFor(handoff, null)).toBe(false);
    expect(handoffFor(null, "art/model.glb")).toBe(false);
  });
});

describe("handheldDevice (#357)", () => {
  // A phone or tablet can't reach the machine's loopback server, so the
  // embed stands down there. The breakpoint is the file trees' 768 px.
  it("is false at tablet width and up, true below it", () => {
    const wide = { matchMedia: (q: string) => ({ matches: q === "(min-width: 768px)" }) };
    expect(handheldDevice(wide)).toBe(false);
    const narrow = { matchMedia: () => ({ matches: false }) };
    expect(handheldDevice(narrow)).toBe(true);
  });

  it("counts as desktop where there is nothing to measure", () => {
    expect(handheldDevice({})).toBe(false);
    expect(handheldDevice({ matchMedia: () => ({ matches: true }) })).toBe(false);
  });
});
