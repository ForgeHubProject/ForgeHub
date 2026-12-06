import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { claimGithubWork, finishGithubLink, getGithubLink, startGithubLink, unlinkGithub, type GithubLink } from "../api";
import { SettingsLayout } from "../components/SettingsLayout";
import type { User } from "../types";
import { Button, ConfirmDialog, PageHeading, RelativeTime, Skeleton, useToast } from "../ui";

type Props = {
  token: string;
  user: User;
  onLogout: () => void;
};

// ── local Octicon-style mark ──────────────────────────────────────────────────

const GITHUB = "M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.37A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z";

function GithubIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d={GITHUB} />
    </svg>
  );
}

// ── page ──────────────────────────────────────────────────────────────────────

/** Settings → GitHub account (#320). GitHub sends people back here with ?code=…&state=… */
export function SettingsGithubPage({ token, user, onLogout }: Props) {
  const [params, setParams] = useSearchParams();
  const [enabled, setEnabled] = useState(false);
  const [link, setLink] = useState<GithubLink | null>(null);
  const [claimable, setClaimable] = useState(0);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const { toast } = useToast();
  const finished = useRef(false); // a GitHub code works once, and dev mode runs effects twice

  function load() {
    getGithubLink(token)
      .then((d) => { setEnabled(d.enabled); setLink(d.link); setClaimable(d.claimable); setFailed(false); })
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  }

  async function finish(code: string, state: string) {
    try {
      const linked = await finishGithubLink(token, code, state);
      toast(`Linked GitHub account @${linked.login}`, { tone: "success" });
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't link your GitHub account", { tone: "danger" });
    }
    setParams({}, { replace: true });
    load();
  }

  useEffect(() => {
    const code = params.get("code");
    const state = params.get("state");
    if (code && state) {
      if (!finished.current) { finished.current = true; void finish(code, state); }
      return;
    }
    if (params.get("error")) {
      toast("GitHub account not linked", { tone: "danger" });
      setParams({}, { replace: true });
    }
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  async function handleLink() {
    setBusy(true);
    try {
      const { url } = await startGithubLink(token);
      window.location.assign(url);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't start linking", { tone: "danger" });
      setBusy(false);
    }
  }

  async function handleUnlink() {
    setBusy(true);
    try {
      await unlinkGithub(token);
      setLink(null);
      setClaimable(0);
      toast("GitHub account unlinked", { tone: "success" });
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't unlink", { tone: "danger" });
    } finally {
      setBusy(false);
      setConfirmUnlink(false);
    }
  }

  async function handleClaim() {
    setBusy(true);
    try {
      const { claimed } = await claimGithubWork(token);
      setClaimable(0);
      toast(`Claimed ${claimed} ${claimed === 1 ? "item" : "items"} imported from GitHub`, { tone: "success" });
      load();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't claim your imported work", { tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsLayout token={token} user={user} onLogout={onLogout}>
      <div>
        <PageHeading
          title="GitHub account"
          icon={<GithubIcon size={20} />}
          description="Link your GitHub account so work imported from GitHub and organization invitations can find you. ForgeHub only reads who you are."
          divider
        />

        {loading ? (
          <div className="bg-fh-surface border border-fh-border rounded-md px-4 py-4 space-y-2">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-3 w-72" />
          </div>
        ) : failed ? (
          <div role="alert" className="rounded-md border border-fh-border bg-fh-surface px-4 py-3 text-fh-sm text-fh-fg-muted">
            Couldn't load your GitHub account. Reload the page to try again.
          </div>
        ) : link ? (
          <div className="bg-fh-surface border border-fh-border rounded-md flex items-start justify-between gap-4 px-4 py-4">
            <div className="flex items-start gap-3 min-w-0">
              <span className="text-fh-fg-muted mt-0.5 shrink-0"><GithubIcon size={18} /></span>
              <div className="min-w-0">
                <p className="text-fh-base font-semibold text-fh-fg truncate">@{link.login}</p>
                <p className="text-fh-xs text-fh-fg-subtle mt-1">Linked <RelativeTime date={link.linkedAt} /></p>
              </div>
            </div>
            <Button variant="danger" size="sm" onClick={() => setConfirmUnlink(true)} disabled={busy}>Unlink</Button>
          </div>
        ) : enabled ? (
          <div className="bg-fh-surface border border-fh-border rounded-md flex items-center justify-between gap-4 px-4 py-4">
            <p className="text-fh-sm text-fh-fg-muted">No GitHub account linked.</p>
            <Button variant="primary" onClick={() => void handleLink()} loading={busy}>Link GitHub account</Button>
          </div>
        ) : (
          <div className="rounded-md border border-fh-border bg-fh-surface px-4 py-3 text-fh-sm text-fh-fg-muted">
            Linking a GitHub account isn't turned on for this server. Set{" "}
            <code className="font-mono">FORGEHUB_GITHUB_CLIENT_ID</code> and{" "}
            <code className="font-mono">FORGEHUB_GITHUB_CLIENT_SECRET</code> to turn it on.
          </div>
        )}

        {!loading && !failed && link && claimable > 0 && (
          <div className="mt-4 bg-fh-surface border border-fh-border rounded-md flex items-center justify-between gap-4 px-4 py-4">
            <p className="text-fh-sm text-fh-fg">
              {claimable} {claimable === 1 ? "item" : "items"} imported from GitHub {claimable === 1 ? "was" : "were"} written
              by <span className="font-semibold">@{link.login}</span>. Claim them to show them as yours.
            </p>
            <Button variant="primary" size="sm" onClick={() => void handleClaim()} loading={busy}>Claim</Button>
          </div>
        )}
      </div>

      {confirmUnlink && link && (
        <ConfirmDialog
          title="Unlink GitHub account"
          message={<>Unlink <span className="font-semibold">@{link.login}</span>? You can link it again any time.</>}
          confirmLabel="Unlink"
          loading={busy}
          onConfirm={() => void handleUnlink()}
          onCancel={() => setConfirmUnlink(false)}
        />
      )}
    </SettingsLayout>
  );
}
