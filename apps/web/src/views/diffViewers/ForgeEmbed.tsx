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
 */
import { useEffect, useRef, useState } from "react";

export type ForgeHandoff = {
  /** forge's loopback page, `http://127.0.0.1:<port>/<token>/`. */
  forgeUrl: string;
  /** The file forge is showing, for the caption. */
  path: string;
};

/** Reads `#forge=<url>&path=<file>` from the current location. Null when absent or malformed. */
export function readForgeHandoff(search: string = window.location.hash): ForgeHandoff | null {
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

/**
 * Frames forge's page and listens for its one message:
 * `{type: "forge-diff", state: "ready" | "failed", detail}` from the framed
 * origin, nothing else. Nothing to render until then but a caption.
 */
export function ForgeEmbedFrame({ handoff }: { handoff: ForgeHandoff }) {
  const [state, setState] = useState<"waiting" | "ready" | "failed">("waiting");
  const [detail, setDetail] = useState("");
  const frame = useRef<HTMLIFrameElement>(null);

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
    <div className="px-4 py-3">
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
          Waiting for forge's page… if nothing appears, your browser may refuse a local page inside an HTTPS one — use
          the tab forge opened instead.
        </p>
      )}
      {state === "failed" && (
        <p className="text-fh-sm text-fh-danger-fg mt-2">
          forge reported a problem{detail ? `: ${detail}` : "."} Close this and run the command again.
        </p>
      )}
      {/* sandbox: forge's page runs scripts only; no same-origin, forms or popups.
          allow-scripts is required for it to report ready. */}
      <iframe
        ref={frame}
        title="forge diff, computed locally"
        src={handoff.forgeUrl}
        sandbox="allow-scripts"
        className="mt-2 h-[32rem] w-full rounded-md border border-fh-border bg-fh-surface"
      />
    </div>
  );
}
