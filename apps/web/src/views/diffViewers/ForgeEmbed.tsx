/**
 * The forge half of Tier L's inline view (#357): when the person runs the
 * Tier L command, forge opens THIS page with its loopback page's address in
 * the URL fragment (`#forge=…&path=…`). The fragment never reaches the
 * server, so ForgeHub never learns the one-time token — this component reads
 * it in the browser, frames forge's page, and waits for its ready message.
 *
 * Origins stay separate: ForgeHub cannot read the iframe's contents (the
 * model, the diff), and forge's page names only this origin in its CSP
 * (`frame-ancestors`) and in its `postMessage`. forge's own tab remains the
 * fallback when framing is blocked (Safari refuses loopback inside HTTPS).
 * A phone or tablet gets no frame at all: forge's address is the loopback of
 * the machine that ran the command, which such a device can't reach — it is
 * told so, and pointed at the other tiers and that machine (#357).
 */
import { useEffect, useRef, useState } from "react";

export type ForgeHandoff = {
  /** forge's loopback page, `http://127.0.0.1:<port>/<token>/`. */
  forgeUrl: string;
  /** The file forge is showing, for the caption. */
  path: string;
};

/** Reads `#forge=<url>&path=<file>` from the current location. Null when absent or malformed. */
export function readForgeHandoff(search: string = currentHash()): ForgeHandoff | null {
  if (!search.startsWith("#")) return null;
  const params = new URLSearchParams(search.slice(1));
  const forgeUrl = params.get("forge");
  const path = params.get("path");
  if (!forgeUrl || !path) return null;
  let parsed: URL;
  try {
    parsed = new URL(forgeUrl);
  } catch {
    return null;
  }
  // Only a loopback http page may be framed: anything else in the fragment is
  // either a mistake or someone crafting a link that frames an attacker page.
  const host = parsed.hostname;
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  if (parsed.protocol !== "http:" || !loopback || parsed.port === "") return null;
  if (!parsed.pathname.endsWith("/")) return null;
  return { forgeUrl, path };
}

/** The location's fragment, "" where there is no window (server rendering, tests). */
function currentHash(): string {
  return typeof window === "undefined" ? "" : window.location.hash;
}

/**
 * Whether this viewer is on a phone or tablet — a device that cannot reach
 * forge's loopback server, because 127.0.0.1 there is the device itself
 * (#357). Tablet-and-up shares the desktop breakpoint the file trees use
 * (`wideViewport`); nothing in a frame served from another machine's
 * loopback can work below it, so the embed stands down and says where to go
 * instead. Probed through the injectable `scope`, as browserWasmSupported is.
 */
export function handheldDevice(scope?: { matchMedia?: (q: string) => { matches: boolean } }): boolean {
  const target =
    scope && scope.matchMedia
      ? scope
      : typeof window !== "undefined"
        ? window
        : {};
  try {
    return target.matchMedia?.("(min-width: 768px)")?.matches === false;
  } catch {
    return false;
  }
}

/**
 * The handoff in the current location, kept up to date: forge may open this
 * page in a tab that already shows it, which changes only the fragment.
 */
export function useForgeHandoff(): ForgeHandoff | null {
  const [handoff, setHandoff] = useState(() => readForgeHandoff());
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onHashChange = () => setHandoff(readForgeHandoff());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  return handoff;
}

/** Whether the handoff is for this file: forge names the one file its page shows. */
export function handoffFor(handoff: ForgeHandoff | null, path: string | null | undefined): handoff is ForgeHandoff {
  return handoff !== null && !!path && handoff.path === path;
}

/**
 * Frames forge's page and listens for its one message:
 * `{type: "forge-diff", state: "ready" | "failed", detail}` from the framed
 * origin, nothing else. Nothing to render until then but a caption.
 */
export function ForgeEmbedFrame({ handoff }: { handoff: ForgeHandoff }) {
  const [state, setState] = useState<"waiting" | "ready" | "failed">("waiting");
  const [detail, setDetail] = useState("");
  const frame = useRef<HTMLIFrameElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  // forge opened this page for this file: bring it into view.
  useEffect(() => {
    panel.current?.scrollIntoView?.({ block: "start" });
  }, [handoff.forgeUrl]);

  useEffect(() => {
    const forgeOrigin = new URL(handoff.forgeUrl).origin;
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== forgeOrigin) return;
      const data = e.data as { type?: string; state?: string; detail?: string } | null;
      if (!data || data.type !== "forge-diff") return;
      if (data.state === "ready") setState("ready");
      else {
        setState("failed");
        setDetail(typeof data.detail === "string" ? data.detail : "");
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [handoff.forgeUrl]);

  return (
    <div ref={panel} className="px-4 py-3">
      {handheldDevice() ? (
        <p className="text-fh-sm text-fh-fg-muted">
          This diff was computed by <span className="font-mono">forge</span> on the machine that ran the command — a
          phone or tablet can't reach it there. Open this page on that machine to see it here, ask it for{" "}
          <a href={handoff.forgeUrl} target="_blank" rel="noopener noreferrer" className="text-fh-accent-fg hover:underline">
            forge's own page
          </a>
          , or switch tiers with the pill on this card.
        </p>
      ) : (
        <>
          <p className="text-fh-sm text-fh-fg-muted">
            Computed locally by <span className="font-mono">forge</span> on your machine — ForgeHub received none of it.
            {handoff.path && (
              <>
                {" "}
                Showing <span className="font-mono">{handoff.path}</span>.
              </>
            )}
          </p>
          {state === "waiting" && (
            <p className="text-fh-sm text-fh-fg-subtle mt-2">
              Waiting for forge's page… If nothing appears, your browser may be asking whether this site may reach apps on
              your device, or may refuse a local page inside an HTTPS one (Safari does).{" "}
              <a href={handoff.forgeUrl} target="_blank" rel="noopener noreferrer" className="text-fh-accent-fg hover:underline">
                Open forge's page in its own tab
              </a>
              .
            </p>
          )}
          {state === "failed" && (
            <p className="text-fh-sm text-fh-danger-fg mt-2">
              forge reported a problem{detail ? `: ${detail}` : "."} Close this and run the command again.
            </p>
          )}
          {/* sandbox: forge's page runs its scripts in its own origin, and nothing
              else (no forms, popups or top navigation). allow-same-origin keeps that
              origin: without it the page is "null", so its own module imports and
              fetches become cross-origin and fail, and its ready message comes from
              "null" and is ignored. It grants nothing here, because forge's origin
              (127.0.0.1:<port>) is not this one.
              allow: Chrome asks before a public page frames a loopback one (Local
              Network Access); the frame has to be allowed to ask, under the current
              policy name and the older one. */}
          <iframe
            ref={frame}
            title="forge diff, computed locally"
            src={handoff.forgeUrl}
            sandbox="allow-scripts allow-same-origin"
            allow="loopback-network; local-network-access"
            className="mt-2 h-[32rem] w-full rounded-md border border-fh-border bg-fh-surface"
          />
        </>
      )}
    </div>
  );
}
