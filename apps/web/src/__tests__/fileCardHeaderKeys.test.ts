/**
 * The commit page's file card header is a role="button" that toggles the card
 * on Enter/Space. Controls inside it (the file link, the compute-tier pill)
 * get their own Enter/Space, which bubbles up to the header: the header must
 * leave those alone, or Enter on the pill collapses the card instead of
 * opening the menu, and Enter on the file link collapses it instead of
 * opening the file (the header's preventDefault cancels the navigation).
 *
 * Mounted through the DOM-free harness: the header's onKeyDown is called with
 * a fake event, and the card's state is read back from aria-expanded.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { harnessHooks } = await import("./helpers/reactHarness");
  return { ...actual, ...harnessHooks, default: { ...actual, ...harnessHooks } };
});

const { getFileDiffMeta, getFhrFormats } = vi.hoisted(() => ({
  getFileDiffMeta: vi.fn(),
  getFhrFormats: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, getFileDiffMeta, getFhrFormats };
});

import type { FileDiff } from "../types";
import { mount, findByType, type Mounted } from "./helpers/reactHarness";
import { FileDiffCard } from "../pages/repo/RepoCommitsTab";
import { ComputeTierPill, __resetFileDiffMetaCache } from "../views/diffViewers/computeTierUi";
import { resetSemanticExtensionsCache } from "../lib/fhrFormats";

const HEAD = "1111111111111111111111111111111111111111";

type El = { type: unknown; props: Record<string, unknown> };

const file = (name: string): FileDiff => ({
  oldPath: name,
  newPath: name,
  status: "modified",
  additions: 1,
  deletions: 1,
  binary: false,
  hunks: [],
});

function mountCard(name: string) {
  return mount(FileDiffCard, { file: file(name), sha: HEAD, base: "/alice/scene", token: "tok" });
}

/** The card's toggle header: the role="button" element carrying aria-expanded. */
function header(card: Mounted<unknown>): El {
  let hit: El | null = null;
  const walk = (node: unknown): void => {
    if (hit || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    const el = node as El;
    if (!el.props) return;
    if (el.props["role"] === "button" && "aria-expanded" in el.props) {
      hit = el;
      return;
    }
    walk(el.props["children"]);
  };
  walk(card.element);
  expect(hit, "the card should render a toggle header").not.toBeNull();
  return hit!;
}

/**
 * Press `key` with the header as currentTarget and `target` as the element the
 * key was pressed on (the header itself, or a control inside it).
 */
async function press(card: Mounted<unknown>, key: string, target: "header" | object) {
  const el = header(card);
  const headerNode = {};
  const preventDefault = vi.fn();
  const onKeyDown = el.props["onKeyDown"] as (e: unknown) => void;
  onKeyDown({ key, target: target === "header" ? headerNode : target, currentTarget: headerNode, preventDefault });
  await card.settle();
  return { preventDefault, expanded: header(card).props["aria-expanded"] };
}

beforeEach(() => {
  getFileDiffMeta.mockReset();
  getFhrFormats.mockReset();
  // .gltf is semantic, so a .gltf card renders the compute-tier pill.
  getFhrFormats.mockResolvedValue({ ".gltf": "gltf-scene" });
  resetSemanticExtensionsCache();
  __resetFileDiffMetaCache();
});

afterEach(() => {
  resetSemanticExtensionsCache();
  __resetFileDiffMetaCache();
});

describe("file card header keys", () => {
  it("Enter and Space on the header itself toggle the card", async () => {
    const card = await mountCard("notes.txt");
    expect(header(card).props["aria-expanded"]).toBe(true);

    const enter = await press(card, "Enter", "header");
    expect(enter.expanded).toBe(false);
    expect(enter.preventDefault).toHaveBeenCalledTimes(1);

    const space = await press(card, " ", "header");
    expect(space.expanded).toBe(true);
    // Space must not also scroll the page.
    expect(space.preventDefault).toHaveBeenCalledTimes(1);
    card.unmount();
  });

  it("Enter on the file link inside the header leaves the card and the link alone", async () => {
    const card = await mountCard("notes.txt");
    const link = { tagName: "A" };

    const r = await press(card, "Enter", link);
    expect(r.expanded).toBe(true);
    // Cancelling it would stop the link from opening the file.
    expect(r.preventDefault).not.toHaveBeenCalled();
    card.unmount();
  });

  it("Enter and Space on the compute-tier pill leave the card and the pill alone", async () => {
    const card = await mountCard("a.gltf");
    expect(findByType(card.element, ComputeTierPill), "a .gltf card should render the pill").not.toBeNull();
    const pillButton = { tagName: "BUTTON" };

    for (const key of ["Enter", " "]) {
      const r = await press(card, key, pillButton);
      expect(r.expanded, `${JSON.stringify(key)} on the pill`).toBe(true);
      // Cancelling it would stop the button's click, so the menu never opens.
      expect(r.preventDefault, `${JSON.stringify(key)} on the pill`).not.toHaveBeenCalled();
    }
    card.unmount();
  });

  it("other keys on the header do nothing", async () => {
    const card = await mountCard("notes.txt");
    const r = await press(card, "a", "header");
    expect(r.expanded).toBe(true);
    expect(r.preventDefault).not.toHaveBeenCalled();
    card.unmount();
  });
});
