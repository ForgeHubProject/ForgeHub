/**
 * The compute-tier menu on a file card's header opened partly UNDER the next
 * file's card. On the commit page the header is `sticky z-10`, a stacking
 * context, so the next card's header (same z-index, later in the DOM) painted
 * over the panel whatever the panel's own z-index; on the PR page the card is
 * `overflow-hidden` and clipped it. Either way the lower items (Tier L, "Use
 * Tier S for all formats") were covered and a click on them landed on the next
 * file. The fix: that menu renders its panel in a portal on document.body,
 * fixed below the trigger (`DropdownMenu`'s `portal`).
 *
 * Painting can't be observed here (node, no DOM), so this pins the structure
 * the fix rests on: the panel is handed to document.body, it is placed from the
 * trigger's box and follows it on scroll, a press on the portaled panel still
 * counts as inside, menus that don't opt in are unchanged, and the pill opts in.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { harnessHooks } = await import("./helpers/reactHarness");
  return { ...actual, ...harnessHooks, default: { ...actual, ...harnessHooks } };
});

// createPortal wants a real DOM container. Stand in an inert element that
// records the container and keeps the panel as its child, so the tree walk
// below still reaches it.
const { PORTAL } = vi.hoisted(() => ({ PORTAL: Symbol("portal") }));
vi.mock("react-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-dom")>();
  return {
    ...actual,
    createPortal: (children: unknown, container: unknown) => ({ type: PORTAL, props: { children, container } }),
  };
});

import { DropdownItem, DropdownMenu, portalPanelPosition } from "../ui/DropdownMenu";
import { ComputeTierPill } from "../views/diffViewers/computeTierUi";
import { findByType, mount } from "./helpers/reactHarness";

type El = { type: unknown; props: Record<string, any> };
type Rect = { top: number; bottom: number; left: number; right: number };

function find(node: unknown, pred: (el: El) => boolean): El | null {
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = find(n, pred);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof node !== "object" || node === null || !("type" in node) || !("props" in node)) return null;
  const el = node as El;
  if (pred(el)) return el;
  return find(el.props?.children, pred);
}

const VIEWPORT_WIDTH = 1280;
const body = { nodeType: 1 };
type Listener = { fn: (e?: unknown) => void; options: unknown };
let docListeners: Map<string, Listener[]>;
let winListeners: Map<string, Listener[]>;

function target(map: () => Map<string, Listener[]>) {
  return {
    addEventListener: (type: string, fn: (e?: unknown) => void, options?: unknown) => {
      map().set(type, [...(map().get(type) ?? []), { fn, options }]);
    },
    removeEventListener: (type: string, fn: (e?: unknown) => void) => {
      map().set(type, (map().get(type) ?? []).filter((l) => l.fn !== fn));
    },
  };
}

beforeEach(() => {
  docListeners = new Map();
  winListeners = new Map();
  vi.stubGlobal("document", {
    body,
    documentElement: { clientWidth: VIEWPORT_WIDTH },
    ...target(() => docListeners),
  });
  vi.stubGlobal("window", target(() => winListeners));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A stand-in for the trigger wrapper's DOM node: a box, and nothing inside it. */
function triggerNode(rect: Rect) {
  return { getBoundingClientRect: () => rect, contains: () => false };
}

async function openMenu(props: { portal?: boolean; align?: "start" | "end" }, rect: Rect) {
  const m = await mount(DropdownMenu, {
    width: 300,
    ...props,
    trigger: <button type="button">Tier S · server</button>,
    children: (
      <>
        <DropdownItem onSelect={() => {}}>Tier S</DropdownItem>
        <DropdownItem onSelect={() => {}}>Tier L</DropdownItem>
      </>
    ),
  });
  // The menu's root div carries rootRef; give it a box to measure.
  (m.element as El).props.ref.current = triggerNode(rect);
  const toggle = find(m.element, (el) => el.type === "span" && typeof el.props.onClick === "function");
  expect(toggle, "the trigger wrapper toggles the menu").not.toBeNull();
  toggle!.props.onClick();
  await m.settle();
  return m;
}

const portalOf = (tree: unknown) => find(tree, (el) => el.type === PORTAL);

describe("DropdownMenu portal (compute-tier menu under the next file's header)", () => {
  it("renders the open panel on document.body, fixed just below the trigger", async () => {
    const m = await openMenu({ portal: true }, { top: 100, bottom: 120, left: 940, right: 1000 });

    const portal = portalOf(m.element);
    expect(portal, "the panel goes through createPortal").not.toBeNull();
    expect(portal!.props.container).toBe(document.body);

    const panel = portal!.props.children as El;
    expect(find(panel, (el) => el.props.role === "menu")).not.toBeNull();
    // Right edges line up, as the inline panel's `right-0` does; 6px gap.
    expect(panel.props.style).toEqual({ position: "fixed", top: 126, right: VIEWPORT_WIDTH - 1000, width: 300 });
    // Not positioned against the header any more.
    expect(panel.props.className).not.toMatch(/\babsolute\b/);
    expect(panel.props.className).toMatch(/\bz-50\b/);
  });

  it("follows the trigger when the page scrolls (a sticky header stays put; the panel stays with it)", async () => {
    const rect = { top: 300, bottom: 320, left: 940, right: 1000 };
    const m = await openMenu({ portal: true }, rect);

    const scroll = winListeners.get("scroll") ?? [];
    expect(scroll).toHaveLength(1);
    // Capture, so scrolling inside a container moves the panel too.
    expect(scroll[0]!.options).toBe(true);
    expect(winListeners.get("resize")).toHaveLength(1);

    (m.element as El).props.ref.current = triggerNode({ ...rect, top: 56, bottom: 76 });
    scroll[0]!.fn();
    await m.settle();
    expect((portalOf(m.element)!.props.children as El).props.style.top).toBe(82);
  });

  it("treats a press on the portaled panel as inside, and a press elsewhere as outside", async () => {
    const m = await openMenu({ portal: true }, { top: 100, bottom: 120, left: 940, right: 1000 });
    const panel = portalOf(m.element)!.props.children as El;
    const insidePanel = { id: "menu item" };
    // In the DOM the panel is under <body>, not under the menu's root div.
    panel.props.ref.current = { contains: (n: unknown) => n === insidePanel };

    const [mousedown] = docListeners.get("mousedown") ?? [];
    expect(mousedown).toBeDefined();

    mousedown!.fn({ target: insidePanel });
    await m.settle();
    expect(portalOf(m.element), "pressing an item must not close the menu before its click").not.toBeNull();

    mousedown!.fn({ target: { id: "the next file's header" } });
    await m.settle();
    expect(portalOf(m.element)).toBeNull();
    // Closed: it stops tracking scroll and resize.
    expect(winListeners.get("scroll")).toHaveLength(0);
    expect(winListeners.get("resize")).toHaveLength(0);
  });

  it("lines up left edges for align=start", () => {
    expect(portalPanelPosition({ bottom: 50, left: 10, right: 110 }, VIEWPORT_WIDTH, "start")).toEqual({
      position: "fixed",
      top: 56,
      left: 10,
    });
    expect(portalPanelPosition({ bottom: 50, left: 10, right: 110 }, VIEWPORT_WIDTH, "end")).toEqual({
      position: "fixed",
      top: 56,
      right: VIEWPORT_WIDTH - 110,
    });
  });

  it("leaves menus that don't opt in rendered inline, as before", async () => {
    const m = await openMenu({}, { top: 100, bottom: 120, left: 940, right: 1000 });
    expect(portalOf(m.element)).toBeNull();
    const panel = find(m.element, (el) => typeof el.props.className === "string" && /\bz-50\b/.test(el.props.className));
    expect(panel).not.toBeNull();
    expect(panel!.props.className).toMatch(/\babsolute\b/);
    expect(panel!.props.className).toMatch(/\bright-0\b/);
    expect(panel!.props.style).toEqual({ width: 300 });
    expect(winListeners.get("scroll") ?? []).toHaveLength(0);
  });

  it("is what the compute-tier pill uses", async () => {
    const m = await mount(ComputeTierPill, { tier: "server", onChange: () => {}, meta: null });
    const menu = findByType(m.element, DropdownMenu);
    expect(menu).not.toBeNull();
    expect(menu!.props?.["portal"]).toBe(true);
  });
});
