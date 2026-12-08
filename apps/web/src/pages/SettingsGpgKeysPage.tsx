import { useEffect, useState } from "react";
import { addGpgKey, deleteGpgKey, listGpgKeys } from "../api";
import type { GpgKey } from "../types";
import { SettingsLayout } from "../components/SettingsLayout";
import type { User } from "../types";
import { Badge, Button, Field, Skeleton, Textarea, useToast } from "../ui";
import { useDocumentTitle } from "./useDocumentTitle";

type Props = { token: string; user: User; onLogout: () => void };

const errorText = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

/**
 * Settings → GPG keys (#258): upload a public key so signed commits show
 * "Verified" for the right person.
 */
export function SettingsGpgKeysPage({ token, user, onLogout }: Props) {
  useDocumentTitle("GPG keys · Settings · ForgeHub");
  const [keys, setKeys] = useState<GpgKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [armored, setArmored] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { toast } = useToast();

  async function load() {
    setLoading(true);
    try {
      const data = await listGpgKeys(token);
      setKeys(data.keys);
    } catch (err) {
      setError(errorText(err, "Couldn't load your GPG keys"));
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
      await addGpgKey(token, armored);
      setArmored("");
      toast("GPG key added", { tone: "success" });
      void load();
    } catch (err) {
      setError(errorText(err, "Couldn't add that key"));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (!confirm("Remove this GPG key? Signed commits will no longer show Verified.")) return;
    try {
      await deleteGpgKey(token, id);
      void load();
    } catch (err) {
      setError(errorText(err, "Couldn't remove that key"));
    }
  }

  return (
    <SettingsLayout token={token} user={user} onLogout={onLogout}>
      <h2 className="mb-4 border-b border-fh-border pb-2 text-fh-xl font-semibold text-fh-fg">GPG keys</h2>
      <p className="mb-4 text-fh-sm text-fh-fg-muted">
        Add a GPG public key so your signed commits show <Badge>Verified</Badge> for the right person.
      </p>
      {loading ? <Skeleton /> : (
        <>
          {error && <p role="alert" className="mb-3 rounded-md bg-fh-danger-muted px-3 py-2 text-fh-sm text-fh-danger-fg">{error}</p>}
          {keys.length === 0 ? (
            <p className="mb-6 text-fh-sm text-fh-fg-muted">No GPG keys yet.</p>
          ) : (
            <div className="mb-6 space-y-2">
              {keys.map((k) => (
                <div key={k.id} className="flex items-center justify-between rounded-md border border-fh-border px-3 py-2">
                  <div>
                    <p className="font-mono font-medium text-fh-fg">{k.keyId}</p>
                    <p className="text-fh-sm text-fh-fg-muted">{k.fingerprint}</p>
                  </div>
                  <Button size="sm" variant="danger" onClick={() => remove(k.id)}>Remove</Button>
                </div>
              ))}
            </div>
          )}
          <form onSubmit={add} className="max-w-xl">
            <Field label="Add a GPG public key">
              {(id) => <Textarea id={id} value={armored} onChange={(e) => setArmored(e.target.value)} placeholder="-----BEGIN PGP PUBLIC KEY BLOCK-----" rows={8} required />}
            </Field>
            <Button type="submit" disabled={busy} className="mt-2">{busy ? "Adding…" : "Add key"}</Button>
          </form>
        </>
      )}
    </SettingsLayout>
  );
}
