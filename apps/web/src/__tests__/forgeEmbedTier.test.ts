/**
 * The inline Tier L view (#357), mounted through the DOM-free harness: when
 * forge opens the page with its diff of a file, that file's card is on Tier L
 * and shows forge's page, framed so it can run; every other card is as it was.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { harnessHooks } = await import("./helpers/reactHarness");
  return { ...actual, ...harnessHooks, default: { ...actual, ...harnessHooks } };
});

import { mount, findByType, textOf } from "./helpers/reactHarness";
import { CopyableCommand, LocalHandoffPanel, OversizedHandoff, useComputeTier } from "../views/diffViewers/computeTierUi";
import { ForgeEmbedFrame, handheldDevice } from "../views/diffViewers/ForgeEmbed";
import type { FileDiffMeta } from "../api";

const FORGE = "http://127.0.0.1:41234/AbCdEfGhIjKlMnOp/";
const hash = (path: string) => `#forge=${encodeURIComponent(FORGE)}&path=${encodeURIComponent(path)}`;

function setLocation(h: string, matchMedia?: (q: string) => { matches: boolean }) {
  (globalThis as Record<string, unknown>).window = {
    location: { origin: "https://forgehub.example", pathname: "/alice/art/commits/abc", hash: h },
    addEventListener: () => {},
    removeEventListener: () => {},
    ...(matchMedia ? { matchMedia } : {}),
  };
}

/** A phone- or tablet-sized window: below the file trees' 768 px breakpoint. */
const narrow = () => ({ matches: false });
/** A desktop window: 768 px or wider. */
const wide = (q: string) => ({ matches: q === "(min-width: 768px)" });

const meta = (path: string): FileDiffMeta =>
  ({
    handlerId: "gltf-scene",
    path,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    baseSize: 10,
    headSize: 10,
    wasmAvailable: true,
    officialBuild: null,
    pinnedBuild: null,
  }) as FileDiffMeta;

function TierProbe({ path }: { path: string }) {
  const [tier] = useComputeTier("glb", path);
  return tier;
}

beforeEach(() => setLocation(""));
afterEach(() => {
  delete (globalThis as Record<string, unknown>).window;
});

describe("the card forge's diff is for", () => {
  it("is on Tier L; other cards keep their tier", async () => {
    setLocation(hash("art/model.glb"));
    expect((await mount(TierProbe, { path: "art/model.glb" })).element).toBe("local");
    expect((await mount(TierProbe, { path: "art/other.glb" })).element).toBe("server");
    setLocation("");
    expect((await mount(TierProbe, { path: "art/model.glb" })).element).toBe("server");
  });

  it("frames forge's page so it can run and report, and only for that file", async () => {
    setLocation(hash("art/model.glb"));
    const here = await mount(LocalHandoffPanel, { meta: meta("art/model.glb") });
    const embedded = findByType(here.element, ForgeEmbedFrame) as { props: { handoff: { forgeUrl: string; path: string } } } | null;
    expect(embedded?.props.handoff).toEqual({ forgeUrl: FORGE, path: "art/model.glb" });

    const shown = await mount(ForgeEmbedFrame, { handoff: { forgeUrl: FORGE, path: "art/model.glb" } });
    const frame = findByType(shown.element, "iframe") as { props: Record<string, string> } | null;
    expect(frame?.props.src).toBe(FORGE);
    // allow-scripts alone makes forge's page "null": its own imports and fetches fail, and its ready message is ignored.
    expect(frame?.props.sandbox).toBe("allow-scripts allow-same-origin");
    expect(frame?.props.allow).toContain("loopback-network");
    expect(textOf(shown.element)).toContain("Open forge's page in its own tab");

    const other = await mount(LocalHandoffPanel, { meta: meta("art/other.glb") });
    expect(findByType(other.element, ForgeEmbedFrame)).toBeNull();
    const copy = findByType(other.element, CopyableCommand) as { props: { command: string } } | null;
    expect(copy?.props.command).toBe(
      `forge diff --web --embed https://forgehub.example/alice/art/commits/abc ${"a".repeat(12)}..${"b".repeat(12)} -- art/other.glb`,
    );
  });

  // The large-file case is the one #357 is for: the "too large for the server"
  // card's command carries --embed too, so its diff can come back here.
  it("gives a file too large for the server the --embed command too", async () => {
    const card = await mount(OversizedHandoff, { meta: meta("scans/site.glb") });
    const copy = findByType(card.element, CopyableCommand) as { props: { command: string } } | null;
    expect(copy?.props.command).toBe(
      `forge diff --web --embed https://forgehub.example/alice/art/commits/abc ${"a".repeat(12)}..${"b".repeat(12)} -- scans/site.glb`,
    );
  });

  // On a phone or tablet nothing can load: forge's address is the loopback of
  // the machine that ran the command, and 127.0.0.1 there is the device. The
  // card says so instead of framing, and points at forge's page and the pill.
  it("on a phone or tablet says why the frame can't be shown and where to go instead", async () => {
    setLocation(hash("art/model.glb"), narrow);
    expect(handheldDevice()).toBe(true);
    const shown = await mount(ForgeEmbedFrame, { handoff: { forgeUrl: FORGE, path: "art/model.glb" } });
    expect(findByType(shown.element, "iframe")).toBeNull();
    const said = textOf(shown.element);
    expect(said).toContain("phone or tablet");
    expect(said).toContain("Open this page on that machine");
    expect(said).toContain("forge's own page");
    expect(said).toContain("switch tiers with the pill");

    // Desktop still frames.
    setLocation(hash("art/model.glb"), wide);
    expect(handheldDevice()).toBe(false);
    const framed = await mount(ForgeEmbedFrame, { handoff: { forgeUrl: FORGE, path: "art/model.glb" } });
    expect(findByType(framed.element, "iframe")).not.toBeNull();
  });
});
