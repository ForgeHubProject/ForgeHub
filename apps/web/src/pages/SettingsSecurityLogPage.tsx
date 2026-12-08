import { useEffect, useState } from "react";
import { getSecurityLog } from "../api";
import type { SecurityEvent } from "../types";
import { SettingsLayout } from "../components/SettingsLayout";
import type { User } from "../types";
import { Skeleton, useToast } from "../ui";
import { useDocumentTitle } from "./useDocumentTitle";

type Props = { token: string; user: User; onLogout: () => void };

const errorText = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

const KIND_LABEL: Record<string, string> = {
  sign_in: "Signed in",
  sign_out: "Signed out",
  password_change: "Password changed",
  two_factor_enable: "Two-factor authentication enabled",
  two_factor_disable: "Two-factor authentication disabled",
  recovery_codes: "Recovery codes regenerated",
  ssh_key_add: "SSH key added",
  ssh_key_remove: "SSH key removed",
  ssh_key_signing: "SSH signing flag changed",
  token_create: "Personal access token created",
  token_revoke: "Personal access token revoked",
  gpg_key_add: "GPG key added",
  gpg_key_remove: "GPG key removed",
  email_add: "Email address added",
  email_verify: "Email address verified",
  email_remove: "Email address removed",
  email_primary: "Primary email changed",
  session_revoke: "Session revoked",
};

/**
 * Settings → Security log (#258): sign-ins, key and token changes, 2FA changes.
 */
export function SettingsSecurityLogPage({ token, user, onLogout }: Props) {
  useDocumentTitle("Security log · Settings · ForgeHub");
  const [events, setEvents] = useState<SecurityEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { toast } = useToast();

  useEffect(() => {
    (async () => {
      setLoading(true);
      try {
        const data = await getSecurityLog(token);
        setEvents(data.events);
      } catch (err) {
        setError(errorText(err, "Couldn't load your security log"));
        toast(errorText(err, "Couldn't load your security log"), { tone: "danger" });
      } finally {
        setLoading(false);
      }
    })();
  }, [token]);

  return (
    <SettingsLayout token={token} user={user} onLogout={onLogout}>
      <h2 className="mb-4 border-b border-fh-border pb-2 text-fh-xl font-semibold text-fh-fg">Security log</h2>
      <p className="mb-4 text-fh-sm text-fh-fg-muted">Your recent account activity. Only you can see this.</p>
      {loading ? <Skeleton /> : error ? (
        <p role="alert" className="rounded-md bg-fh-danger-muted px-3 py-2 text-fh-sm text-fh-danger-fg">{error}</p>
      ) : events.length === 0 ? (
        <p className="text-fh-sm text-fh-fg-muted">No events yet.</p>
      ) : (
        <ul className="divide-y divide-fh-border">
          {events.map((e) => (
            <li key={e.id} className="py-2">
              <div className="flex items-center justify-between">
                <p className="font-medium text-fh-fg">{KIND_LABEL[e.kind] ?? e.kind}</p>
                <time className="text-fh-sm text-fh-fg-muted">{new Date(e.createdAt).toLocaleString()}</time>
              </div>
              {(e.ip || e.userAgent) && (
                <p className="text-fh-sm text-fh-fg-muted">{e.ip ?? "—"} · {e.userAgent ?? ""}</p>
              )}
            </li>
          ))}
        </ul>
      )}
    </SettingsLayout>
  );
}
