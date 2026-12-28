import { describe, it, expect } from "vitest";
import {
  TIER_B_MAX_BLOB_BYTES,
  abbreviateRev,
  assessBrowserTier,
  browserDownloadLabel,
  browserWasmSupported,
  buildMismatch,
  clearTierPreference,
  forgeDiffCommand,
  forgeCommand,
  forgeShowCommand,
  formatBytes,
  getGlobalTierPreference,
  getTierPreference,
  isComputeTier,
  listTierPreferences,
  needsFileDiffMeta,
  resolveTierPreference,
  setGlobalTierPreference,
  setTierPreference,
  type EnumerableTierStorage,
} from "../lib/computeTier";
import type { FileDiffMeta } from "../api";

// A Map-backed Storage stand-in — these tests run in a node environment.
function fakeStorage(): EnumerableTierStorage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    get length() {
      return m.size;
    },
    key: (i) => [...m.keys()][i] ?? null,
  };
}

const meta = (over: Partial<FileDiffMeta> = {}): FileDiffMeta => ({
  handlerId: "gltf-scene",
  path: "scene/model.gltf",
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  baseSize: 2 * 1024 * 1024,
  headSize: 2 * 1024 * 1024,
  wasmAvailable: true,
  officialBuild: "e520cc6",
  pinnedBuild: null,
  ...over,
});

describe("isComputeTier", () => {
  it("accepts exactly the three tiers", () => {
    expect(isComputeTier("server")).toBe(true);
    expect(isComputeTier("browser")).toBe(true);
    expect(isComputeTier("local")).toBe(true);
    expect(isComputeTier("edge")).toBe(false);
    expect(isComputeTier(null)).toBe(false);
  });
});

describe("sticky preferences (per-format + global)", () => {
  it("defaults to Tier S — the canonical tier — with nothing stored", () => {
    const s = fakeStorage();
    expect(resolveTierPreference("gltf", s)).toBe("server");
    expect(getTierPreference("gltf", s)).toBeNull();
    expect(getGlobalTierPreference(s)).toBeNull();
  });

  it("persists and resolves a per-format choice", () => {
    const s = fakeStorage();
    setTierPreference("gltf", "browser", s);
    expect(resolveTierPreference("gltf", s)).toBe("browser");
    // other formats are unaffected
    expect(resolveTierPreference("stl", s)).toBe("server");
  });

  it("falls back to the global setting when the format has no choice", () => {
    const s = fakeStorage();
    setGlobalTierPreference("local", s);
    expect(resolveTierPreference("gltf", s)).toBe("local");
  });

  it("lets a per-format choice override the global setting", () => {
    const s = fakeStorage();
    setGlobalTierPreference("local", s);
    setTierPreference("gltf", "server", s);
    expect(resolveTierPreference("gltf", s)).toBe("server");
    expect(resolveTierPreference("stl", s)).toBe("local");
  });

  it("clears per-format and global choices independently", () => {
    const s = fakeStorage();
    setTierPreference("gltf", "browser", s);
    setGlobalTierPreference("local", s);
    clearTierPreference("gltf", s);
    expect(resolveTierPreference("gltf", s)).toBe("local");
    setGlobalTierPreference(null, s);
    expect(resolveTierPreference("gltf", s)).toBe("server");
  });

  it("ignores a corrupted stored value rather than propagating it", () => {
    const s = fakeStorage();
    s.setItem("fh.computeTier.gltf", "cloud");
    s.setItem("fh.computeTier", "42");
    expect(resolveTierPreference("gltf", s)).toBe("server");
  });

  it("normalizes the extension key case", () => {
    const s = fakeStorage();
    setTierPreference("GLTF", "browser", s);
    expect(getTierPreference("gltf", s)).toBe("browser");
  });

  it("survives a null storage (privacy mode) without throwing", () => {
    expect(resolveTierPreference("gltf", null)).toBe("server");
    expect(() => setTierPreference("gltf", "browser", null)).not.toThrow();
    expect(() => setGlobalTierPreference("local", null)).not.toThrow();
  });

  it("lists per-format choices for the settings page, sorted, skipping foreign keys", () => {
    const s = fakeStorage();
    setTierPreference("stl", "local", s);
    setTierPreference("gltf", "browser", s);
    setGlobalTierPreference("server", s); // global key is NOT a per-format row
    s.setItem("unrelated", "x");
    expect(listTierPreferences(s)).toEqual([
      { ext: "gltf", tier: "browser" },
      { ext: "stl", tier: "local" },
    ]);
  });
});

describe("assessBrowserTier (capability detection)", () => {
  it("is available with wasm support, a published build, and blobs under the ceiling", () => {
    const a = assessBrowserTier(meta(), true);
    expect(a).toEqual({ available: true, downloadBytes: 4 * 1024 * 1024 });
  });

  it("is unavailable without WebAssembly support", () => {
    const a = assessBrowserTier(meta(), false);
    expect(a.available).toBe(false);
    if (!a.available) expect(a.reason).toContain("WebAssembly");
  });

  it("is unavailable when the handler publishes no wasm build", () => {
    const a = assessBrowserTier(meta({ wasmAvailable: false }), true);
    expect(a.available).toBe(false);
    if (!a.available) expect(a.reason).toContain("gltf-scene");
  });

  // Regression (#66 P4 review): the ceiling is PER BLOB. A pair that only
  // breaches when summed is still fine.
  it("is unavailable above the per-blob ceiling", () => {
    const a = assessBrowserTier(meta({ headSize: TIER_B_MAX_BLOB_BYTES + 1 }), true);
    expect(a.available).toBe(false);
    if (!a.available) expect(a.reason).toContain("too large");
  });

  // Regression (#185/#177, FHR#74): unpinned from the server's limit once the
  // browser ran its wasm call in a killable Worker, then sized by measurement.
  it("takes 100 MiB per revision, well past the server's 32 MiB", () => {
    expect(TIER_B_MAX_BLOB_BYTES).toBe(100 * 1024 * 1024);
  });

  it("holds a file to its handler's own ceiling when the server sends one (FHR#74)", () => {
    const MiB = 1024 * 1024;
    const json = meta({ headSize: 20 * MiB, browserMaxBytes: 12 * MiB });
    const a = assessBrowserTier(json, true);
    expect(a.available).toBe(false);
    if (!a.available) expect(a.reason).toBe("this file is too large to compute in the browser (20 MB, limit 12 MB per revision)");
    expect(assessBrowserTier(meta({ headSize: 20 * MiB }), true).available).toBe(true); // an older server: 100 MiB
  });

  it("allows a pair whose combined size exceeds one blob's ceiling", () => {
    const each = TIER_B_MAX_BLOB_BYTES - 1;
    expect(assessBrowserTier(meta({ baseSize: each, headSize: each }), true)).toEqual({
      available: true,
      downloadBytes: 2 * each,
    });
  });

  it("counts a missing blob (added/deleted file) as zero bytes", () => {
    const a = assessBrowserTier(meta({ baseSize: null, headSize: 1000 }), true);
    expect(a).toEqual({ available: true, downloadBytes: 1000 });
  });

  // Regression (#66 P4 review): two null sizes used to read as a free download
  // of nothing and let the compute proceed. It is an unknown, not a zero.
  it("withholds Tier B when neither blob has a known size", () => {
    const a = assessBrowserTier(meta({ baseSize: null, headSize: null }), true);
    expect(a.available).toBe(false);
    if (!a.available) expect(a.reason).toContain("unknown");
  });

  it("browserWasmSupported probes the given scope", () => {
    expect(browserWasmSupported({})).toBe(false);
    expect(browserWasmSupported({ WebAssembly: { instantiate: () => {} } })).toBe(true);
    // this test environment (node) genuinely has wasm
    expect(browserWasmSupported()).toBe(true);
  });
});

// Regression (#66 P4 review): filediff-meta was requested at row level for
// every semantic file in a commit/PR, collapsed ones included — ~6 git spawns
// each, all concurrent, to populate a dropdown most viewers never open.
describe("needsFileDiffMeta (laziness)", () => {
  it("asks for nothing for an untouched semantic row — the default", () => {
    expect(needsFileDiffMeta({ semantic: true })).toBe(false);
  });

  it("a PR of N untouched semantic assets asks zero times", () => {
    const rows = Array.from({ length: 25 }, () => ({ semantic: true }));
    expect(rows.filter(needsFileDiffMeta)).toHaveLength(0);
  });

  it("asks once the pill is engaged", () => {
    expect(needsFileDiffMeta({ semantic: true, pillEngaged: true })).toBe(true);
  });

  it("asks when a client tier is actually rendering — it is built from meta", () => {
    expect(needsFileDiffMeta({ semantic: true, clientTierActive: true })).toBe(true);
  });

  it("asks when Tier S drags long enough for the nudge to offer alternatives", () => {
    expect(needsFileDiffMeta({ semantic: true, serverSlow: true })).toBe(true);
  });

  it("never asks for a file with no semantic handler, whatever else is true", () => {
    expect(
      needsFileDiffMeta({ semantic: false, pillEngaged: true, clientTierActive: true, serverSlow: true }),
    ).toBe(false);
  });
});

describe("honest cost disclosure", () => {
  it("formats byte counts at a human scale", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(10 * 1024)).toBe("10 KB");
    expect(formatBytes(84 * 1024 * 1024)).toBe("84 MB");
    expect(formatBytes(Math.round(1.2 * 1024 * 1024 * 1024))).toBe("1.2 GB");
  });

  it('reads "2 × 84 MB" when both blobs round to the same size', () => {
    const size = 84 * 1024 * 1024;
    expect(browserDownloadLabel(meta({ baseSize: size, headSize: size }))).toBe("downloads 2 × 84 MB");
  });

  it("lists both sizes when they differ", () => {
    expect(browserDownloadLabel(meta({ baseSize: 84 * 1024 * 1024, headSize: 91 * 1024 * 1024 })))
      .toBe("downloads 84 MB + 91 MB");
  });

  it("shows the single blob for an added/deleted file", () => {
    expect(browserDownloadLabel(meta({ baseSize: null, headSize: 84 * 1024 * 1024 }))).toBe(
      "downloads 84 MB",
    );
  });

  // Defensive only: assessBrowserTier now refuses a both-null pair, so the
  // consent screen can no longer offer to download "nothing" and then download.
  it("never reaches the consent screen with no known sizes at all", () => {
    const both = meta({ baseSize: null, headSize: null });
    expect(browserDownloadLabel(both)).toBe("downloads nothing");
    expect(assessBrowserTier(both, true).available).toBe(false);
  });
});

describe("buildMismatch (pin vs. executing build)", () => {
  it("is null when the repo pins nothing", () => {
    expect(buildMismatch(meta({ pinnedBuild: null }))).toBeNull();
  });

  it("is null when the pin matches the manifest build", () => {
    expect(buildMismatch(meta({ pinnedBuild: "e520cc6" }))).toBeNull();
  });

  it("surfaces both sides when they differ — never silent", () => {
    expect(buildMismatch(meta({ pinnedBuild: "0ldbld1" }))).toEqual({
      pinned: "0ldbld1",
      official: "e520cc6",
    });
  });

  it("is null when the manifest carries no build stamp to compare against", () => {
    expect(buildMismatch(meta({ officialBuild: null, pinnedBuild: "0ldbld1" }))).toBeNull();
  });
});

describe("forgeDiffCommand (Tier L hand-off)", () => {
  // forge reads revisions before paths, as git does: the path-first shape this
  // used to emit failed with "needs exactly one file to render" (#357). The
  // order is also checked against a real forge build in forgeCommand.real.test.ts.
  it("puts the abbreviated range first and the path after --", () => {
    expect(forgeDiffCommand("scene/model.gltf", "a".repeat(40), "b".repeat(40))).toBe(
      `forge diff --web ${"a".repeat(12)}..${"b".repeat(12)} -- scene/model.gltf`,
    );
  });

  it("quotes a path that needs it", () => {
    expect(forgeDiffCommand("my scene/model.gltf", "a".repeat(40), "b".repeat(40))).toBe(
      `forge diff --web ${"a".repeat(12)}..${"b".repeat(12)} -- "my scene/model.gltf"`,
    );
    expect(forgeDiffCommand('a"$b`c\\.gltf', "main", "dev")).toBe(
      'forge diff --web main..dev -- "a\\"\\$b\\`c\\\\.gltf"',
    );
  });

  // After `--` a leading dash is a path, not a flag, so it needs no quoting.
  it("leaves a dash-led path bare, since -- already marks it a path", () => {
    expect(forgeDiffCommand("-v.gltf", "main", "dev")).toBe("forge diff --web main..dev -- -v.gltf");
  });

  // Regression (#66 P4 review): the PR file view hands down the head BRANCH,
  // and slicing 12 characters off "claude/hub-66-p4-compute-tiers" produced
  // "claude/hub-6" — a command that either errors in forge or, worse, resolves
  // to something else. Only a real SHA has an unambiguous-prefix property.
  it("never truncates a revision that is not a full SHA", () => {
    expect(forgeDiffCommand("model.gltf", "a".repeat(40), "claude/hub-66-p4-compute-tiers")).toBe(
      `forge diff --web ${"a".repeat(12)}..claude/hub-66-p4-compute-tiers -- model.gltf`,
    );
    expect(forgeDiffCommand("model.gltf", "main", "feature/x")).toBe(
      "forge diff --web main..feature/x -- model.gltf",
    );
  });

  it("abbreviateRev shortens only 40-hex SHAs", () => {
    expect(abbreviateRev("c".repeat(40))).toBe("c".repeat(12));
    expect(abbreviateRev("main")).toBe("main");
    expect(abbreviateRev("v1.2.3")).toBe("v1.2.3");
    // A short SHA is already unambiguous-ish and is not ours to re-cut.
    expect(abbreviateRev("c68a22e")).toBe("c68a22e");
  });
});

describe("forgeShowCommand (Tier L for one commit)", () => {
  it("names the commit, then the path after --", () => {
    expect(forgeShowCommand("scene/model.gltf", "c".repeat(40))).toBe(`forge show --web ${"c".repeat(12)} -- scene/model.gltf`);
  });

  it("quotes a path the way forgeDiffCommand does", () => {
    expect(forgeShowCommand('my $cene/"a".gltf', "main")).toBe('forge show --web main -- "my \\$cene/\\"a\\".gltf"');
    expect(forgeShowCommand("-v.gltf", "main")).toBe("forge show --web main -- -v.gltf");
  });
});

describe("forgeCommand (the Tier L command for a file)", () => {
  it("gives the diff command for an edited file", () => {
    expect(forgeCommand(meta())).toBe(`forge diff --web ${"a".repeat(12)}..${"b".repeat(12)} -- scene/model.gltf`);
  });

  // An added or deleted file still has a base commit; forge serves the missing
  // side as absent, which is the right diff.
  it("gives the diff command for an added file (base commit, no base blob)", () => {
    expect(forgeCommand(meta({ baseSize: null }))).toBe(
      `forge diff --web ${"a".repeat(12)}..${"b".repeat(12)} -- scene/model.gltf`,
    );
  });

  // A root commit has no base to name. The old fallback, `forge diff --web
  // <path>`, compared HEAD with the working tree: a different diff, and a
  // wrong one whenever the clone had local changes or another branch out.
  it("gives a root commit forge show, which compares it with nothing", () => {
    expect(forgeCommand(meta({ baseSha: null, baseSize: null }))).toBe(
      `forge show --web ${"b".repeat(12)} -- scene/model.gltf`,
    );
  });

  // A rename is compared at its new path, where the base has nothing, so forge
  // shows it as a new file; Tier L doesn't trace it back to the old path.
  it("gives a renamed file the command for its new path", () => {
    expect(forgeCommand(meta({ path: "moved/model.gltf", baseSize: null }))).toBe(
      `forge diff --web ${"a".repeat(12)}..${"b".repeat(12)} -- moved/model.gltf`,
    );
  });
});
