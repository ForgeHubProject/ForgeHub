import { useEffect, useState } from "react";
import { addEmail, deleteEmail, listEmails, makeEmailPrimary, setEmailPrivacy, verifyEmail } from "../api";
import type { EmailAddress } from "../types";
import { SettingsLayout } from "../components/SettingsLayout";
import type { User } from "../types";
import { Badge, Button, Field, Skeleton, TextInput, cx, useToast } from "../ui";
import { useDocumentTitle } from "./useDocumentTitle";

type Props = { token: string; user: User; onLogout: () => void };

const errorText = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

/**
 * Settings → Emails (#258): add and verify several addresses, choose the
 * primary, keep your email private on commits.
 */
export function SettingsEmailsPage({ token, user, onLogout }: Props) {
  useDocumentTitle("Emails · Settings · ForgeHub");
  const [primary, setPrimary] = useState<string | null>(null);
  const [showEmail, setShowEmail] = useState(false);
  const [emails, setEmails] = useState<EmailAddress[]>([]);
  const [loading, setLoading] = useState(true);
  const [newEmail, setNewEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { toast } = useToast();

  async function load() {
    setLoading(true);
    try {
      const data = await listEmails(token);
      setPrimary(data.primary);
      setShowEmail(data.showEmailOnCommits);
      setEmails(data.emails);
    } catch (err) {
      setError(errorText(err, "Couldn't load your email addresses"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await addEmail(token, newEmail.trim().toLowerCase());
      setNewEmail("");
      toast("Verification email sent. Check your inbox.", { tone: "success" });
      void load();
    } catch (err) {
      setError(errorText(err, "Couldn't add that address"));
    } finally {
      setBusy(false);
    }
  }

  async function verify(id: string) {
    // For demo: the verify token would come from the email link.
    // Here we prompt the user to paste it.
    const verifyToken = window.prompt("Paste the verification token from the email:");
    if (!verifyToken) return;
    try {
      await verifyEmail(token, verifyToken);
      toast("Email verified", { tone: "success" });
      void load();
    } catch (err) {
      setError(errorText(err, "Verification failed"));
    }
  }

  async function makePrimary(id: string) {
    try {
      const res = await makeEmailPrimary(token, id);
      setPrimary(res.primary);
      toast("Primary email updated", { tone: "success" });
      void load();
    } catch (err) {
      setError(errorText(err, "Couldn't change your primary email"));
    }
  }

  async function remove(id: string) {
    if (!confirm("Remove this email address?")) return;
    try {
      await deleteEmail(token, id);
      void load();
    } catch (err) {
      setError(errorText(err, "Couldn't remove that address"));
    }
  }

  async function togglePrivacy(e: React.ChangeEvent<HTMLInputElement>) {
    const next = e.target.checked;
    setShowEmail(next);
    try {
      await setEmailPrivacy(token, next);
    } catch (err) {
      setShowEmail(!next);
      setError(errorText(err, "Couldn't update your email privacy"));
    }
  }

  return (
    <SettingsLayout token={token} user={user} onLogout={onLogout}>
      <h2 className="mb-4 border-b border-fh-border pb-2 text-fh-xl font-semibold text-fh-fg">Email addresses</h2>
      {loading ? <Skeleton /> : (
        <>
          {error && <p role="alert" className="mb-3 rounded-md bg-fh-danger-muted px-3 py-2 text-fh-sm text-fh-danger-fg">{error}</p>}
          <div className="mb-6 space-y-2">
            <div className="flex items-center justify-between rounded-md border border-fh-border px-3 py-2">
              <div>
                <p className="font-medium text-fh-fg">{primary}</p>
                <p className="text-fh-sm text-fh-fg-muted">Primary</p>
              </div>
              <Badge>Primary</Badge>
            </div>
            {emails.map((e) => (
              <div key={e.id} className="flex items-center justify-between rounded-md border border-fh-border px-3 py-2">
                <div>
                  <p className="font-medium text-fh-fg">{e.email}</p>
                  <p className="text-fh-sm text-fh-fg-muted">{e.verified ? "Verified" : "Unverified — check your inbox"}</p>
                </div>
                <div className="flex gap-2">
                  {!e.verified && <Button size="sm" variant="default" onClick={() => verify(e.id)}>Verify</Button>}
                  {e.verified && <Button size="sm" variant="default" onClick={() => makePrimary(e.id)}>Make primary</Button>}
                  <Button size="sm" variant="danger" onClick={() => remove(e.id)}>Remove</Button>
                </div>
              </div>
            ))}
          </div>
          <form onSubmit={add} className="mb-8 max-w-md">
            <Field label="Add an email address">
              {(id) => <TextInput id={id} value={newEmail} onChange={(e) => setNewEmail(e.target.value)} placeholder="you@example.com" type="email" required />}
            </Field>
            <Button type="submit" disabled={busy} className="mt-2">{busy ? "Adding…" : "Add"}</Button>
          </form>

          <h2 className="mb-4 border-b border-fh-border pb-2 text-fh-xl font-semibold text-fh-fg">Email privacy</h2>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={showEmail} onChange={togglePrivacy} />
            <span className="text-fh-sm text-fh-fg">Keep my email address private on commits</span>
          </label>
        </>
      )}
    </SettingsLayout>
  );
}
