import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  addCollaborator, addDeployKey, addProtectedTag, Collaborator, createLabel, createWebhook, deleteBranchProtection, deleteDeployKey, deleteLabel, deleteRepo, deleteSocialPreview, deleteWebhook,
  fetchSocialPreview, getBranchProtection, getRepo, getTopics, listBranches, listCollaborators, listDeployKeys, listLabels, listProtectedTags, listWebhooks, listWebhookDeliveries,
  putBranchProtection, redeliverWebhookDelivery, removeCollaborator, removeProtectedTag, renameRepo, transferRepo, cancelTransfer, getPendingTransfer, updateLabel, updateRepo, updateRepoMergePolicy, updateTopics, updateWebhook,
  uploadSocialPreview, getRepoLfsStorage, type MergeMethod, type PendingTransfer, type RepoLfsStorage,
} from "../../api";
import { formatBytes } from "../../lib/fileFacts";
import { expiresIn } from "../../lib/expiresIn";
import { UserSearchInput } from "../../components/UserSearchInput";
import { ApiError, listLfsLocks, unlockLfsFile, type LfsLock } from "../../api";
import type {
  BranchInfo, BranchProtectionRules, DeployKey, Label, ProtectedTag, Repo, SearchUserResult, User, Webhook, WebhookDelivery, WebhookEvent,
} from "../../types";
import {
  Avatar, Badge, Button, ConfirmDialog, Dialog, DropdownItem, DropdownMenu, EmptyState, Field, Icons, LabelChip,
  RelativeTime, Select, Skeleton, Spinner, TextInput, Textarea, cx, useToast,
} from "../../ui";
import { LockIcon, RepoIcon } from "../listShared";

type Props = {
  token: string;
  handle: string;
  repoName: string;
  /** May the viewer administer this repo — the server's `viewerPermission === "admin"` (#217). */
  canAdmin: boolean;
};

// ── local Octicon-style marks ─────────────────────────────────────────────────

function Icon({ path, size = 16 }: { path: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d={path} />
    </svg>
  );
}
const GEAR = "M8 0a8.2 8.2 0 00-.701.031C6.444.095 5.99.645 5.99 1.16v.702c0 .132-.052.263-.157.365a.855.855 0 01-.36.209l-.61.163a.86.86 0 01-.415-.001.844.844 0 01-.352-.211l-.496-.496a1.03 1.03 0 00-1.319-.111 8.02 8.02 0 00-.99.99 1.03 1.03 0 00.111 1.319l.496.496c.093.092.16.216.209.351a.86.86 0 010 .416l-.163.61a.855.855 0 01-.209.36.855.855 0 01-.365.157h-.702C.645 6.99.095 7.444.031 8.299a8.2 8.2 0 000 1.402c.064.855.614 1.309 1.129 1.309h.702c.132 0 .263.052.365.157.102.102.16.228.209.36l.163.61a.86.86 0 010 .416.844.844 0 01-.209.351l-.496.496a1.03 1.03 0 00-.111 1.319c.298.373.63.703.99.99a1.03 1.03 0 001.319-.111l.496-.496a.844.844 0 01.351-.209.86.86 0 01.416 0l.61.163c.132.049.258.107.36.209.105.102.157.233.157.365v.702c0 .515.454 1.065 1.309 1.129a8.2 8.2 0 001.402 0c.855-.064 1.309-.614 1.309-1.129v-.702c0-.132.052-.263.157-.365a.855.855 0 01.36-.209l.61-.163a.86.86 0 01.416 0c.135.049.259.116.351.209l.496.496a1.03 1.03 0 001.319.111c.373-.298.703-.63.99-.99a1.03 1.03 0 00-.111-1.319l-.496-.496a.844.844 0 01-.209-.351.86.86 0 010-.416l.163-.61a.855.855 0 01.209-.36.855.855 0 01.365-.157h.702c.515 0 1.065-.454 1.129-1.309a8.2 8.2 0 000-1.402c-.064-.855-.614-1.309-1.129-1.309h-.702a.855.855 0 01-.365-.157.855.855 0 01-.209-.36l-.163-.61a.86.86 0 010-.416.844.844 0 01.209-.351l.496-.496a1.03 1.03 0 00.111-1.319 8.02 8.02 0 00-.99-.99 1.03 1.03 0 00-1.319.111l-.496.496a.844.844 0 01-.351.209.86.86 0 01-.416 0l-.61-.163a.855.855 0 01-.36-.209.855.855 0 01-.157-.365V1.16c0-.515-.454-1.065-1.309-1.129A8.2 8.2 0 008 0zm0 4.5a3.5 3.5 0 110 7 3.5 3.5 0 010-7z";
const PEOPLE = "M5.5 3.5a2 2 0 100 4 2 2 0 000-4zM2 5.5a3.5 3.5 0 115.898 2.549 5.508 5.508 0 013.034 4.084.75.75 0 11-1.482.235 4 4 0 00-7.9 0 .75.75 0 01-1.482-.236A5.507 5.507 0 013.102 8.05 3.49 3.49 0 012 5.5zM11 4a.75.75 0 100 1.5 1.5 1.5 0 01.666 2.844.75.75 0 00-.416.672c0 .29.163.56.416.672a4.5 4.5 0 012.415 4.058.75.75 0 001.5.001c0-1.883-.911-3.552-2.319-4.599A3 3 0 0011 4z";
const LABEL = "M2.5 7.775V2.75a.25.25 0 01.25-.25h5.025a.25.25 0 01.177.073l6.25 6.25a.25.25 0 010 .354l-5.025 5.025a.25.25 0 01-.354 0l-6.25-6.25a.25.25 0 01-.073-.177zm-1.5 0V2.75C1 1.784 1.784 1 2.75 1h5.025c.464 0 .91.184 1.238.513l6.25 6.25a1.75 1.75 0 010 2.474l-5.026 5.026a1.75 1.75 0 01-2.474 0l-6.25-6.25A1.75 1.75 0 011 7.775zM6 5a1 1 0 100 2 1 1 0 000-2z";
const BOOKMARK = "M3 2.75C3 1.784 3.784 1 4.75 1h6.5c.966 0 1.75.784 1.75 1.75v11.5a.75.75 0 01-1.227.579L8 11.722l-3.773 3.107A.751.751 0 013 14.25V2.75zm1.75-.25a.25.25 0 00-.25.25v9.91l3.023-2.489a.75.75 0 01.954 0l3.023 2.49V2.75a.25.25 0 00-.25-.25h-6.5z";
const ALERT = "M6.457 1.047c.659-1.234 2.427-1.234 3.086 0l6.082 11.378A1.75 1.75 0 0114.082 15H1.918a1.75 1.75 0 01-1.543-2.575zm1.763.707a.25.25 0 00-.44 0L1.698 13.132a.25.25 0 00.22.368h12.164a.25.25 0 00.22-.368zm.53 3.996v2.5a.75.75 0 01-1.5 0v-2.5a.75.75 0 011.5 0zM9 11a1 1 0 11-2 0 1 1 0 012 0z";
const WEBHOOK = "M8.5 4.5a1.5 1.5 0 00-1.415 2A.75.75 0 015.67 7.003 3 3 0 118.5 9c-.257 0-.505-.032-.742-.093l-1.86 3.196A2.5 2.5 0 114.5 11.5c.086 0 .17.004.253.013l.867-1.49A.75.75 0 016.914 10.8l-.867 1.49c.257.27.453.6.567.966H10.5a.75.75 0 010 1.5H6.61a2.5 2.5 0 11-1.06-4.386l1.767-3.037A.75.75 0 017.9 6.976 1.5 1.5 0 108.5 4.5zm-4 7.5a1 1 0 100 2 1 1 0 000-2zm7.5-1.5a2.5 2.5 0 10-2.45 2.5.75.75 0 000-1.5A1 1 0 1112 10.5a.75.75 0 001.5 0z";
const BRANCH = "M9.5 3.25a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.493 2.493 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25Zm-6 0a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Zm8.25-.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z";
const TAG = "M1 7.775V2.75C1 1.784 1.784 1 2.75 1h5.025c.464 0 .91.184 1.238.513l6.25 6.25a1.75 1.75 0 0 1 0 2.474l-5.026 5.026a1.75 1.75 0 0 1-2.474 0l-6.25-6.25A1.75 1.75 0 0 1 1 7.775Zm1.5 0c0 .066.026.13.073.177l6.25 6.25a.25.25 0 0 0 .354 0l5.025-5.025a.25.25 0 0 0 0-.354l-6.25-6.25a.25.25 0 0 0-.177-.073H2.75a.25.25 0 0 0-.25.25ZM6 5a1 1 0 1 1 0 2 1 1 0 0 1 0-2Z";
const KEY = "M10.5 0a5.499 5.499 0 00-5.243 7.148L.436 11.97a1.489 1.489 0 00-.436 1.053v1.487C0 15.328.672 16 1.5 16h1.487c.395 0 .774-.157 1.054-.436l.31-.311a.75.75 0 00.22-.53v-.807h.807a.75.75 0 00.53-.22l.716-.716a.75.75 0 00.22-.53v-.807h.462l4.822-4.821A5.499 5.499 0 0010.5 0zm1.5 4.75a1 1 0 11-2 0 1 1 0 012 0z";
// Octicon database-16.
const DATABASE = "M1 3.5c0-.626.292-1.165.7-1.59.406-.422.956-.767 1.579-1.041C4.525.32 6.195 0 8 0c1.805 0 3.475.32 4.722.869.622.274 1.172.62 1.578 1.04.408.426.7.965.7 1.591v9c0 .626-.292 1.165-.7 1.59-.406.422-.956.767-1.579 1.041C11.476 15.68 9.806 16 8 16c-1.805 0-3.475-.32-4.721-.869-.623-.274-1.173-.62-1.579-1.04-.408-.426-.7-.965-.7-1.591Zm1.5 0c0 .133.058.318.282.551.227.237.591.483 1.101.707C4.898 5.205 6.353 5.5 8 5.5c1.646 0 3.101-.295 4.118-.742.508-.224.873-.471 1.1-.708.224-.232.282-.417.282-.55 0-.133-.058-.318-.282-.551-.227-.237-.591-.483-1.101-.707C11.102 1.795 9.647 1.5 8 1.5c-1.646 0-3.101.295-4.118.742-.508.224-.873.471-1.1.708-.224.232-.282.417-.282.55Zm0 4.5c0 .133.058.318.282.551.227.237.591.483 1.101.707C4.898 9.705 6.353 10 8 10c1.646 0 3.101-.295 4.118-.742.508-.224.873-.471 1.1-.708.224-.232.282-.417.282-.55V5.724c-.241.15-.503.286-.778.407C11.475 6.68 9.805 7 8 7c-1.805 0-3.475-.32-4.721-.869a6.15 6.15 0 0 1-.779-.407Zm0 2.225V12.5c0 .133.058.318.282.55.227.237.592.484 1.1.708 1.016.447 2.471.742 4.118.742 1.647 0 3.102-.295 4.117-.742.51-.224.874-.47 1.101-.707.224-.233.282-.418.282-.551v-2.275c-.241.15-.503.285-.778.406-1.247.549-2.917.869-4.722.869-1.805 0-3.475-.32-4.721-.869a6.327 6.327 0 0 1-.779-.406Z";
const MERGE = "M5.45 5.154A4.25 4.25 0 0 0 9.25 9.25v2.378a2.251 2.251 0 1 1-1.5 0V9.25A2.75 2.75 0 0 1 5.45 6.659l-.776-.776a.75.75 0 0 1 1.06-1.06l.716.716v-.385zm.01 5.096a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0zM9.25 5.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5zm0-3a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5z";

/** Normalize free text into a lowercase-kebab topic slug (server-validated too). */
function normalizeTopic(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 35);
}

const ROLE_LABEL: Record<Collaborator["role"], string> = {
  reader: "Reader", writer: "Writer", admin: "Admin",
};

// ── section shell ─────────────────────────────────────────────────────────────

function SectionHeader({ title, description }: { title: string; description?: string }) {
  return (
    <div className="pb-3 mb-4 border-b border-fh-border">
      <h2 className="text-fh-lg font-semibold text-fh-fg">{title}</h2>
      {description && <p className="text-fh-sm text-fh-fg-muted mt-0.5">{description}</p>}
    </div>
  );
}

// ── General ───────────────────────────────────────────────────────────────────

function InfoRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-[160px_1fr] gap-1 sm:gap-4 px-4 py-3">
      <dt className="text-fh-sm font-semibold text-fh-fg">{label}</dt>
      <dd className="text-fh-base text-fh-fg-muted min-w-0">{children}</dd>
    </div>
  );
}

function GeneralSection({ token, handle, repoName, isOwner }: { token: string; handle: string; repoName: string; isOwner: boolean }) {
  const [repo, setRepo] = useState<Repo | null>(null);
  const [loading, setLoading] = useState(true);
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { toast } = useToast();

  useEffect(() => {
    setLoading(true);
    getRepo(token, handle, repoName)
      .then((r) => {
        setRepo(r);
        setDescription(r.description ?? "");
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [token, handle, repoName]);

  const dirty = !!repo && (description.trim() || null) !== (repo.description ?? null);

  async function save() {
    if (!repo || !dirty) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await updateRepo(token, handle, repoName, {
        description: description.trim() || null,
      });
      // The PATCH payload is the card shape (no lineage/license); keep the
      // richer detail fields we already loaded and overlay what changed.
      setRepo({ ...repo, description: updated.description, visibility: updated.visibility, updatedAt: updated.updatedAt });
      toast("Repository settings saved", { tone: "success" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save settings");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <SectionHeader title="General" description="Details about this repository." />
      {loading ? (
        <div className="bg-fh-surface border border-fh-border rounded-md p-4 space-y-3">
          <Skeleton className="h-5 w-1/3" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : repo ? (
        <div className="space-y-4">
          <div className="bg-fh-surface border border-fh-border rounded-md">
            <div className="flex items-center gap-3 px-4 py-4 border-b border-fh-border">
              {/* The repo octicon — the one repo mark used everywhere (issue #109). */}
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-fh-border bg-fh-surface-muted text-fh-fg-muted">
                <RepoIcon size={20} />
              </span>
              <div className="min-w-0">
                <p className="text-fh-lg font-semibold text-fh-fg flex items-center gap-2">
                  <span className="truncate">{repo.fullName}</span>
                  <Badge variant="outline" tone={repo.visibility === "public" ? "neutral" : "warning"}>
                    {repo.visibility === "public" ? "Public" : "Private"}
                  </Badge>
                </p>
                <p className="text-fh-sm text-fh-fg-muted mt-0.5">
                  {repo.description || <span className="italic text-fh-fg-subtle">No description</span>}
                </p>
              </div>
            </div>
            <dl className="divide-y divide-fh-border">
              <InfoRow label="Repository name"><span className="font-mono text-fh-fg">{repo.name}</span></InfoRow>
              <InfoRow label="Owner"><span className="font-mono text-fh-fg">@{repo.ownerHandle}</span></InfoRow>
              <InfoRow label="Created"><RelativeTime date={repo.createdAt} /></InfoRow>
              <InfoRow label="Last updated"><RelativeTime date={repo.updatedAt} /></InfoRow>
            </dl>
          </div>

          {isOwner ? (
            <div className="bg-fh-surface border border-fh-border rounded-md p-4 space-y-4">
              <Field label="Description" hint="A short sentence about what this repository is for.">
                {(id) => (
                  <TextInput
                    id={id}
                    value={description}
                    placeholder="Short description of your project (optional)"
                    onChange={(e) => setDescription(e.target.value)}
                  />
                )}
              </Field>
              {error && <p className="text-fh-sm text-fh-danger-fg">{error}</p>}
              <div className="flex justify-end pt-1 border-t border-fh-border">
                <Button variant="primary" loading={saving} disabled={!dirty} onClick={() => void save()}>
                  Save changes
                </Button>
              </div>
            </div>
          ) : null}
          {isOwner && !repo.archived && (
            <>
              <RenameCard token={token} handle={handle} repo={repo} />
              <DefaultBranchCard token={token} handle={handle} repoName={repoName} />
              <SocialPreviewCard token={token} handle={handle} repo={repo} />
              <div>
                <h3 className="mb-2 mt-6 text-fh-base font-semibold text-fh-fg">Features</h3>
                <div className="space-y-3">
                  <SettingToggle token={token} handle={handle} repoName={repoName} isOwner={isOwner} field="hasIssues" title="Issues"
                    description="Track work and bugs with issues. Turned off, the Issues tab and its pages go away; nothing is deleted." />
                  <SettingToggle token={token} handle={handle} repoName={repoName} isOwner={isOwner} field="hasProjects" title="Projects"
                    description="Plan work on project boards. Turned off, the Projects tab and its pages go away; nothing is deleted." />
                  <SettingToggle token={token} handle={handle} repoName={repoName} isOwner={isOwner} field="isTemplate" title="Template repository"
                    description="People who can read this repository can start new ones from its files with “Use this template”." />
                </div>
              </div>
            </>
          )}
          {isOwner ? null : (
            <p className="text-fh-sm text-fh-fg-muted rounded-md border border-fh-border bg-fh-surface px-4 py-3">
              Only the repository owner can change these settings.
            </p>
          )}
        </div>
      ) : (
        <p className="text-fh-sm text-fh-fg-muted">Could not load repository details.</p>
      )}
    </div>
  );
}

const PENCIL = "M11.013 1.427a1.75 1.75 0 012.474 0l1.086 1.086a1.75 1.75 0 010 2.474l-8.61 8.61c-.21.21-.47.364-.756.445l-3.251.93a.75.75 0 01-.927-.928l.929-3.25c.081-.286.235-.547.445-.758l8.61-8.61zm1.414 1.06a.25.25 0 00-.354 0L10.811 3.75l1.439 1.44 1.263-1.263a.25.25 0 000-.354l-1.086-1.086zM11.189 6.25L9.75 4.81l-6.286 6.287a.25.25 0 00-.064.108l-.558 1.953 1.953-.558a.249.249 0 00.108-.064l6.286-6.286z";

/** GitHub's "Social preview" (#256): the image a shared link to the repository shows. */
function SocialPreviewCard({ token, handle, repo }: { token: string; handle: string; repo: Repo }) {
  const { toast } = useToast();
  const [key, setKey] = useState<string | null>(repo.socialPreviewKey ?? null);
  const [src, setSrc] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!key) {
      setSrc(null);
      return;
    }
    let live = true;
    let url: string | null = null;
    fetchSocialPreview(token, handle, repo.name, key)
      .then((u) => {
        url = u;
        if (live) setSrc(u);
        else URL.revokeObjectURL(u);
      })
      .catch(() => live && setSrc(null));
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [token, handle, repo.name, key]);

  async function upload(file: File) {
    setError(null);
    if (!/^image\/(png|jpeg|gif)$/.test(file.type)) return setError("The image must be a PNG, JPG or GIF.");
    if (file.size >= 1024 * 1024) return setError("The image must be under 1 MB.");
    setBusy(true);
    try {
      setKey((await uploadSocialPreview(token, handle, repo.name, file)).socialPreviewKey);
      toast("Social preview updated", { tone: "success" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setError(null);
    setBusy(true);
    try {
      await deleteSocialPreview(token, handle, repo.name);
      setKey(null);
      toast("Social preview removed", { tone: "success" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove the image");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <h3 className="mb-2 mt-6 text-fh-base font-semibold text-fh-fg">Social preview</h3>
      <p className="text-fh-sm text-fh-fg-muted">Upload an image to customize your repository's social media preview.</p>
      <p className="text-fh-sm text-fh-fg-muted">Images should be at least 640×320px (1280×640px for best display).</p>
      <div className="relative mt-3 w-full max-w-[400px] aspect-[2/1] rounded-md border border-fh-border overflow-hidden bg-fh-surface">
        {src ? (
          <img src={src} alt={`Social preview for ${repo.fullName ?? repo.name}`} className="w-full h-full object-cover" />
        ) : (
          <div className="h-full flex flex-col justify-center gap-1 px-6 pb-8">
            <p className="text-fh-lg font-semibold text-fh-fg truncate">{repo.fullName ?? repo.name}</p>
            {repo.description && <p className="text-fh-sm text-fh-fg-muted line-clamp-2">{repo.description}</p>}
          </div>
        )}
        <div className="absolute left-2 bottom-2">
          <DropdownMenu
            align="start"
            width={180}
            trigger={
              <Button size="sm" loading={busy} leadingIcon={<Icon path={PENCIL} size={14} />} trailingIcon={<Icons.ChevronDownIcon size={10} />}>
                Edit
              </Button>
            }
          >
            <DropdownItem onSelect={() => picker.current?.click()}>Upload an image…</DropdownItem>
            {key && <DropdownItem danger onSelect={() => void remove()}>Remove image</DropdownItem>}
          </DropdownMenu>
        </div>
      </div>
      <input
        ref={picker}
        type="file"
        accept="image/png,image/jpeg,image/gif"
        className="hidden"
        aria-label="Social preview image"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void upload(file);
        }}
      />
      {error && <p className="mt-2 text-fh-sm text-fh-danger-fg">{error}</p>}
    </div>
  );
}

/** GitHub's "Repository name" with Rename (#256); the old name keeps redirecting. */
function RenameCard({ token, handle, repo }: { token: string; handle: string; repo: Repo }) {
  const navigate = useNavigate();
  const { toast } = useToast();
  const [name, setName] = useState(repo.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = /^[a-zA-Z0-9._-]+$/.test(name.trim()) && name.trim().toLowerCase() !== repo.name;

  async function rename() {
    setBusy(true);
    setError(null);
    try {
      const res = await renameRepo(token, handle, repo.name, name.trim());
      toast(`Renamed to ${res.fullName}`, { tone: "success" });
      navigate(`/${res.fullName}/settings`, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Rename failed");
      setBusy(false);
    }
  }

  return (
    <div className="bg-fh-surface border border-fh-border rounded-md p-4 space-y-3">
      <Field label="Repository name" hint="Links and clones using the old name keep working: they're redirected here.">
        {(id) => (
          <div className="flex gap-2">
            <TextInput id={id} value={name} onChange={(e) => setName(e.target.value)} className="font-mono" />
            <Button variant="default" loading={busy} disabled={!valid} onClick={() => void rename()}>Rename</Button>
          </div>
        )}
      </Field>
      {error && <p className="text-fh-sm text-fh-danger-fg">{error}</p>}
    </div>
  );
}

/** GitHub's "Default branch" (#256): the branch the repo opens on and pull requests target. */
function DefaultBranchCard({ token, handle, repoName }: { token: string; handle: string; repoName: string }) {
  const { toast } = useToast();
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [current, setCurrent] = useState("");
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    listBranches(token, handle, repoName)
      .then((d) => {
        setBranches(d.branches);
        setCurrent(d.defaultBranch);
        setChoice(d.defaultBranch);
      })
      .catch(() => {});
  }, [token, handle, repoName]);

  async function update() {
    setBusy(true);
    try {
      await updateRepo(token, handle, repoName, { defaultBranch: choice });
      setCurrent(choice);
      toast(`Default branch is now ${choice}`, { tone: "success" });
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't change the default branch", { tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  if (branches.length === 0) return null;
  return (
    <div className="bg-fh-surface border border-fh-border rounded-md p-4 space-y-3">
      <Field label="Default branch" hint="The branch the repository opens on, and that new pull requests target.">
        {(id) => (
          <div className="flex gap-2">
            <Select id={id} value={choice} onChange={(e) => setChoice(e.target.value)} className="font-mono">
              {branches.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
            </Select>
            <Button variant="default" loading={busy} disabled={choice === current} onClick={() => void update()}>Update</Button>
          </div>
        )}
      </Field>
    </div>
  );
}

/** "Automatically delete head branches" (#256), under the merge policy. */
type ToggleField = "hasIssues" | "hasProjects" | "allowAutoMerge" | "autoCloseIssues" | "isTemplate" | "suggestUpdateBranch";

/** What each setting is when the repository never chose. */
const TOGGLE_DEFAULT: Record<ToggleField, boolean> = {
  hasIssues: true, hasProjects: true, allowAutoMerge: true, autoCloseIssues: true, isTemplate: false, suggestUpdateBranch: false,
};

/** One on/off repository setting (#256), saved as soon as it's switched. */
function SettingToggle({ token, handle, repoName, isOwner, field, title, description }: {
  token: string; handle: string; repoName: string; isOwner: boolean; field: ToggleField; title: string; description: string;
}) {
  const { toast } = useToast();
  const [on, setOn] = useState<boolean | null>(null);

  useEffect(() => {
    getRepo(token, handle, repoName).then((r) => setOn(r[field] ?? TOGGLE_DEFAULT[field])).catch(() => setOn(null));
  }, [token, handle, repoName, field]);

  async function toggle(next: boolean) {
    setOn(next);
    try {
      await updateRepo(token, handle, repoName, { [field]: next });
    } catch (err) {
      setOn(!next);
      toast(err instanceof Error ? err.message : "Couldn't save", { tone: "danger" });
    }
  }

  if (on === null) return null;
  return (
    <label className={cx("flex items-start gap-3 rounded-md border border-fh-border bg-fh-surface p-4", isOwner ? "cursor-pointer" : "opacity-70")}>
      <input type="checkbox" className="mt-1" checked={on} disabled={!isOwner} onChange={(e) => void toggle(e.target.checked)} />
      <span>
        <span className="block text-fh-base font-semibold text-fh-fg">{title}</span>
        <span className="block text-fh-sm text-fh-fg-muted">{description}</span>
      </span>
    </label>
  );
}

const MERGE_MESSAGES: Array<{ value: NonNullable<Repo["mergeCommitMessage"]>; label: string }> = [
  { value: "default", label: "Default message" },
  { value: "title", label: "Pull request title" },
  { value: "title_description", label: "Pull request title and description" },
];
const SQUASH_MESSAGES: Array<{ value: NonNullable<Repo["squashCommitMessage"]>; label: string }> = [
  { value: "default", label: "Default message (title and commit list)" },
  { value: "title", label: "Pull request title" },
  { value: "title_description", label: "Pull request title and description" },
];

/** The default commit messages for merge and squash merges (#256). */
function CommitMessageSettings({ token, handle, repoName, isOwner }: { token: string; handle: string; repoName: string; isOwner: boolean }) {
  const { toast } = useToast();
  const [repo, setRepo] = useState<Repo | null>(null);

  useEffect(() => {
    getRepo(token, handle, repoName).then(setRepo).catch(() => setRepo(null));
  }, [token, handle, repoName]);

  async function save(patch: { mergeCommitMessage?: Repo["mergeCommitMessage"]; squashCommitMessage?: Repo["squashCommitMessage"] }) {
    if (!repo) return;
    const before = repo;
    setRepo({ ...repo, ...patch });
    try {
      await updateRepo(token, handle, repoName, patch);
      toast("Commit message saved", { tone: "success" });
    } catch (err) {
      setRepo(before);
      toast(err instanceof Error ? err.message : "Couldn't save", { tone: "danger" });
    }
  }

  if (!repo) return null;
  const allowed = repo.allowedMergeMethods ?? ["merge", "squash", "rebase"];
  return (
    <div className="mt-4 rounded-md border border-fh-border bg-fh-surface p-4 space-y-3">
      <p className="text-fh-base font-semibold text-fh-fg">Default commit messages</p>
      <p className="text-fh-sm text-fh-fg-muted">What the merge box writes when nobody types a message of their own.</p>
      {allowed.includes("merge") && (
        <Field label="Merge commits" htmlFor="merge-commit-message">
          {(id) => (
            <Select id={id} value={repo.mergeCommitMessage ?? "default"} disabled={!isOwner}
              onChange={(e) => void save({ mergeCommitMessage: e.target.value as Repo["mergeCommitMessage"] })}>
              {MERGE_MESSAGES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </Select>
          )}
        </Field>
      )}
      {allowed.includes("squash") && (
        <Field label="Squash merges" htmlFor="squash-commit-message">
          {(id) => (
            <Select id={id} value={repo.squashCommitMessage ?? "default"} disabled={!isOwner}
              onChange={(e) => void save({ squashCommitMessage: e.target.value as Repo["squashCommitMessage"] })}>
              {SQUASH_MESSAGES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </Select>
          )}
        </Field>
      )}
    </div>
  );
}

function HeadBranchCleanup({ token, handle, repoName, isOwner }: { token: string; handle: string; repoName: string; isOwner: boolean }) {
  const { toast } = useToast();
  const [on, setOn] = useState<boolean | null>(null);

  useEffect(() => {
    getRepo(token, handle, repoName).then((r) => setOn(!!r.deleteBranchOnMerge)).catch(() => setOn(null));
  }, [token, handle, repoName]);

  async function toggle(next: boolean) {
    setOn(next);
    try {
      await updateRepo(token, handle, repoName, { deleteBranchOnMerge: next });
    } catch (err) {
      setOn(!next);
      toast(err instanceof Error ? err.message : "Couldn't save", { tone: "danger" });
    }
  }

  if (on === null) return null;
  return (
    <label className={cx("mt-4 flex items-start gap-3 rounded-md border border-fh-border bg-fh-surface p-4", isOwner ? "cursor-pointer" : "opacity-70")}>
      <input type="checkbox" className="mt-1" checked={on} disabled={!isOwner} onChange={(e) => void toggle(e.target.checked)} />
      <span>
        <span className="block text-fh-base font-semibold text-fh-fg">Automatically delete head branches</span>
        <span className="block text-fh-sm text-fh-fg-muted">
          After a pull request merges, its branch is deleted, unless it's protected, the default branch, or still used by another open pull request.
        </span>
      </span>
    </label>
  );
}

// ── Collaborators ─────────────────────────────────────────────────────────────

function CollaboratorsSection({ token, handle, repoName }: { token: string; handle: string; repoName: string }) {
  const [collabs, setCollabs] = useState<Collaborator[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<SearchUserResult | null>(null);
  const [role, setRole] = useState<Collaborator["role"]>("writer");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [pendingRemove, setPendingRemove] = useState<Collaborator | null>(null);
  const [removing, setRemoving] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    listCollaborators(token, handle, repoName)
      .then((d) => setCollabs(d.collaborators))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [token, repoName]);

  function upsert(c: Collaborator) {
    setCollabs((prev) => {
      const i = prev.findIndex((x) => x.user.handle === c.user.handle);
      if (i >= 0) { const next = [...prev]; next[i] = c; return next; }
      return [...prev, c];
    });
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!selected) return;
    setAdding(true);
    setError(null);
    try {
      const c = await addCollaborator(token, handle, repoName, selected.handle, role);
      upsert(c);
      setSelected(null);
      toast(`Added @${c.user.handle}`, { tone: "success" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add collaborator");
    } finally {
      setAdding(false);
    }
  }

  async function changeRole(c: Collaborator, next: Collaborator["role"]) {
    if (next === c.role) return;
    setSavingId(c.id);
    try {
      const updated = await addCollaborator(token, handle, repoName, c.user.handle, next);
      upsert(updated);
      toast(`@${c.user.handle} is now a ${ROLE_LABEL[next].toLowerCase()}`, { tone: "success" });
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to change role", { tone: "danger" });
    } finally {
      setSavingId(null);
    }
  }

  async function confirmRemove() {
    if (!pendingRemove) return;
    setRemoving(true);
    try {
      await removeCollaborator(token, handle, repoName, pendingRemove.user.handle);
      setCollabs((prev) => prev.filter((c) => c.id !== pendingRemove.id));
      toast(`Removed @${pendingRemove.user.handle}`, { tone: "success" });
      setPendingRemove(null);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to remove collaborator", { tone: "danger" });
    } finally {
      setRemoving(false);
    }
  }

  return (
    <div>
      <SectionHeader title="Collaborators" description="People with access to this repository beyond you." />

      {/* Add collaborator */}
      <form onSubmit={add} className="bg-fh-surface border border-fh-border rounded-md p-4 mb-4">
        <p className="text-fh-sm font-semibold text-fh-fg mb-3">Add a collaborator</p>
        {selected ? (
          <div className="flex items-center gap-2 flex-wrap">
            <span className="inline-flex items-center gap-2 bg-fh-surface-muted border border-fh-border rounded-full pl-1 pr-2 py-1">
              <Avatar name={selected.displayName || selected.handle} size={22} />
              <span className="text-fh-sm font-medium text-fh-fg">{selected.displayName || selected.handle}</span>
              <span className="text-fh-xs text-fh-fg-muted">@{selected.handle}</span>
              <button type="button" aria-label="Clear selection" onClick={() => setSelected(null)}
                className="ml-0.5 text-fh-fg-muted hover:text-fh-danger-fg cursor-pointer">
                <Icon size={12} path="M3.72 3.72a.75.75 0 011.06 0L8 6.94l3.22-3.22a.75.75 0 111.06 1.06L9.06 8l3.22 3.22a.75.75 0 11-1.06 1.06L8 9.06l-3.22 3.22a.75.75 0 01-1.06-1.06L6.94 8 3.72 4.78a.75.75 0 010-1.06z" />
              </button>
            </span>
            <div className="w-32">
              <Select value={role} onChange={(e) => setRole(e.target.value as Collaborator["role"])} aria-label="Role">
                <option value="reader">Reader</option>
                <option value="writer">Writer</option>
                <option value="admin">Admin</option>
              </Select>
            </div>
            <Button variant="primary" type="submit" loading={adding}>Add collaborator</Button>
          </div>
        ) : (
          <UserSearchInput token={token} onSelect={setSelected} />
        )}
        {error && <p className="text-fh-sm text-fh-danger-fg mt-2">{error}</p>}
        <p className="text-fh-xs text-fh-fg-muted mt-3">
          <span className="font-semibold text-fh-fg-muted">Reader</span> can view ·{" "}
          <span className="font-semibold text-fh-fg-muted">Writer</span> can push and open issues/PRs ·{" "}
          <span className="font-semibold text-fh-fg-muted">Admin</span> can manage settings.
        </p>
      </form>

      {/* List */}
      {loading ? (
        <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border">
          {[0, 1].map((i) => (
            <div key={i} className="flex items-center gap-3 px-4 py-3">
              <Skeleton variant="block" width={32} height={32} className="rounded-full" />
              <Skeleton className="h-4 w-40" />
            </div>
          ))}
        </div>
      ) : collabs.length === 0 ? (
        <div className="bg-fh-surface border border-fh-border rounded-md">
          <EmptyState
            icon={<Icon path={PEOPLE} size={28} />}
            title="No collaborators yet"
            description="Add someone above to give them access to this repository."
          />
        </div>
      ) : (
        <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border">
          {collabs.map((c) => (
            <div key={c.id} className="flex items-center gap-3 px-4 py-3">
              <Avatar name={c.user.displayName || c.user.handle} size={32} />
              <div className="flex-1 min-w-0">
                <p className="text-fh-sm font-semibold text-fh-fg truncate">{c.user.displayName || c.user.handle}</p>
                <p className="text-fh-xs text-fh-fg-muted truncate">@{c.user.handle}</p>
              </div>
              <div className="w-28">
                <Select
                  sizing="sm"
                  value={c.role}
                  disabled={savingId === c.id}
                  onChange={(e) => void changeRole(c, e.target.value as Collaborator["role"])}
                  aria-label={`Role for ${c.user.handle}`}
                >
                  <option value="reader">Reader</option>
                  <option value="writer">Writer</option>
                  <option value="admin">Admin</option>
                </Select>
              </div>
              <Button variant="danger" size="sm" onClick={() => setPendingRemove(c)}>Remove</Button>
            </div>
          ))}
        </div>
      )}

      {pendingRemove && (
        <ConfirmDialog
          title="Remove collaborator"
          message={<>Remove <span className="font-semibold">@{pendingRemove.user.handle}</span> from this repository? They will immediately lose access.</>}
          confirmLabel="Remove"
          loading={removing}
          onConfirm={() => void confirmRemove()}
          onCancel={() => setPendingRemove(null)}
        />
      )}
    </div>
  );
}

// ── Labels ────────────────────────────────────────────────────────────────────

const PRESET_COLORS = [
  "d73a4a", "0b7fab", "0b6f96", "e4e669", "a2eeef",
  "7a44d6", "137a4b", "e11d48", "fb923c", "84cc16",
  "06b6d4", "8b5cf6",
];

function LabelForm({ initial, onSave, onCancel }: {
  initial?: Label;
  onSave: (name: string, color: string, desc: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [color, setColor] = useState(initial?.color ?? PRESET_COLORS[0]);
  const [desc, setDesc] = useState(initial?.description ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || color.length !== 6) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(name.trim(), color, desc.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save label");
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="bg-fh-surface border border-fh-border rounded-md p-4 space-y-3">
      <div className="flex items-center gap-2">
        <span className="text-fh-sm font-semibold text-fh-fg">Preview</span>
        <LabelChip name={name || "label preview"} color={color.length === 6 ? color : "cccccc"} />
      </div>
      <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto]">
        <Field label="Name" required>
          {(id) => <TextInput id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="bug, enhancement…" />}
        </Field>
        <Field label="Description">
          {(id) => <TextInput id={id} value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Optional" />}
        </Field>
        <Field label="Color">
          {(id) => (
            <div className="flex items-center gap-2">
              <TextInput id={id} value={color} maxLength={6} className="w-24 font-mono"
                onChange={(e) => setColor(e.target.value.replace("#", "").slice(0, 6))} placeholder="d73a4a" />
              <span className="w-8 h-8 rounded-md border border-fh-border shrink-0"
                style={{ backgroundColor: `#${color.length === 6 ? color : "cccccc"}` }} aria-hidden="true" />
            </div>
          )}
        </Field>
      </div>
      <div className="flex gap-1.5 flex-wrap">
        {PRESET_COLORS.map((c) => (
          <button key={c} type="button" onClick={() => setColor(c)} aria-label={`Use #${c}`}
            className={cx("w-6 h-6 rounded-md border-2 transition-transform hover:scale-110",
              color === c ? "border-fh-fg" : "border-transparent")}
            style={{ backgroundColor: `#${c}` }} />
        ))}
      </div>
      {error && <p className="text-fh-sm text-fh-danger-fg">{error}</p>}
      <div className="flex justify-end gap-2 pt-1 border-t border-fh-border">
        <Button variant="default" onClick={onCancel} disabled={saving}>Cancel</Button>
        <Button variant="primary" type="submit" loading={saving} disabled={!name.trim() || color.length !== 6}>
          {initial ? "Save changes" : "Create label"}
        </Button>
      </div>
    </form>
  );
}

function LabelsSection({ token, handle, repoName }: { token: string; handle: string; repoName: string }) {
  const [labels, setLabels] = useState<Label[]>([]);
  const [loading, setLoading] = useState(true);
  const [showNew, setShowNew] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Label | null>(null);
  const [deleting, setDeleting] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    listLabels(token, handle, repoName)
      .then((d) => setLabels(d.labels))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [token, handle, repoName]);

  async function handleCreate(name: string, color: string, description: string) {
    const lbl = await createLabel(token, handle, repoName, name, color, description || undefined);
    setLabels((prev) => [...prev, lbl]);
    setShowNew(false);
    toast("Label created", { tone: "success" });
  }

  async function handleUpdate(id: string, name: string, color: string, description: string) {
    const lbl = await updateLabel(token, handle, repoName, id, { name, color, description: description || undefined });
    setLabels((prev) => prev.map((l) => (l.id === id ? lbl : l)));
    setEditing(null);
    toast("Label updated", { tone: "success" });
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await deleteLabel(token, handle, repoName, pendingDelete.id);
      setLabels((prev) => prev.filter((l) => l.id !== pendingDelete.id));
      toast("Label deleted", { tone: "success" });
      setPendingDelete(null);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to delete label", { tone: "danger" });
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div>
      <div className="flex items-end justify-between gap-4 pb-3 mb-4 border-b border-fh-border">
        <div>
          <h2 className="text-fh-lg font-semibold text-fh-fg">Labels</h2>
          <p className="text-fh-sm text-fh-fg-muted mt-0.5">Organize and categorize issues and pull requests.</p>
        </div>
        {!showNew && <Button variant="primary" onClick={() => setShowNew(true)}>New label</Button>}
      </div>

      {showNew && <div className="mb-4"><LabelForm onSave={handleCreate} onCancel={() => setShowNew(false)} /></div>}

      {loading ? (
        <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex items-center gap-3 px-4 py-3">
              <Skeleton className="h-5 w-16 rounded-full" />
              <Skeleton className="h-4 flex-1" />
            </div>
          ))}
        </div>
      ) : labels.length === 0 && !showNew ? (
        <div className="bg-fh-surface border border-fh-border rounded-md">
          <EmptyState icon={<Icon path={LABEL} size={28} />} title="No labels yet"
            description="Create your first label to triage issues and pull requests." />
        </div>
      ) : (
        <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border">
          {labels.map((label) => (
            <div key={label.id}>
              <div className="flex items-center gap-3 px-4 py-3">
                <div className="w-40 shrink-0"><LabelChip name={label.name} color={label.color} /></div>
                <span className="text-fh-sm text-fh-fg-muted flex-1 min-w-0 truncate">
                  {label.description || <span className="italic text-fh-fg-subtle">No description</span>}
                </span>
                <Button variant="invisible" size="sm" onClick={() => setEditing(editing === label.id ? null : label.id)}>Edit</Button>
                <Button variant="danger" size="sm" onClick={() => setPendingDelete(label)}>Delete</Button>
              </div>
              {editing === label.id && (
                <div className="px-4 pb-4">
                  <LabelForm initial={label}
                    onSave={(name, color, desc) => handleUpdate(label.id, name, color, desc)}
                    onCancel={() => setEditing(null)} />
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {pendingDelete && (
        <ConfirmDialog
          title="Delete label"
          message={<>Delete the <LabelChip name={pendingDelete.name} color={pendingDelete.color} /> label? It will be removed from every issue and pull request.</>}
          confirmLabel="Delete label"
          loading={deleting}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}

// ── Topics ────────────────────────────────────────────────────────────────────

const MAX_TOPICS = 20;

function TopicsSection({ token, handle, repoName }: { token: string; handle: string; repoName: string }) {
  const [topics, setTopics] = useState<string[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    getTopics(token, handle, repoName)
      .then((d) => setTopics(d.topics))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [token, handle, repoName]);

  function addTopic() {
    const slug = normalizeTopic(input);
    if (!slug) return;
    if (topics.includes(slug)) {
      setInput("");
      return;
    }
    if (topics.length >= MAX_TOPICS) {
      toast(`Up to ${MAX_TOPICS} topics`, { tone: "warning" });
      return;
    }
    setTopics((prev) => [...prev, slug]);
    setInput("");
    setDirty(true);
  }

  function removeTopic(t: string) {
    setTopics((prev) => prev.filter((x) => x !== t));
    setDirty(true);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" || e.key === "," || (e.key === " " && input.trim())) {
      e.preventDefault();
      addTopic();
    } else if (e.key === "Backspace" && !input && topics.length > 0) {
      removeTopic(topics[topics.length - 1]);
    }
  }

  async function save() {
    setSaving(true);
    try {
      const d = await updateTopics(token, handle, repoName, topics);
      setTopics(d.topics);
      setDirty(false);
      toast("Topics saved", { tone: "success" });
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to save topics", { tone: "danger" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <SectionHeader title="Topics" description="Describe this repository with topics so people can find it. Topics are public and searchable." />

      {loading ? (
        <div className="bg-fh-surface border border-fh-border rounded-md p-4 space-y-3">
          <Skeleton className="h-5 w-1/2" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : (
        <div className="bg-fh-surface border border-fh-border rounded-md p-4 space-y-4">
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-fh-border bg-fh-surface-inset px-2.5 py-2 min-h-[40px]">
            {topics.length === 0 && !input && (
              <span className="text-fh-sm text-fh-fg-subtle px-1">No topics yet — add one below.</span>
            )}
            {topics.map((t) => (
              <span
                key={t}
                className="inline-flex items-center gap-1 rounded-full bg-fh-accent-muted pl-2.5 pr-1.5 py-0.5 text-fh-xs font-medium text-fh-accent-fg"
              >
                {t}
                <button
                  type="button"
                  aria-label={`Remove ${t}`}
                  onClick={() => removeTopic(t)}
                  className="inline-flex items-center justify-center rounded-full text-fh-accent-fg/70 hover:text-fh-danger-fg cursor-pointer"
                >
                  <Icon size={12} path="M3.72 3.72a.75.75 0 011.06 0L8 6.94l3.22-3.22a.75.75 0 111.06 1.06L9.06 8l3.22 3.22a.75.75 0 11-1.06 1.06L8 9.06l-3.22 3.22a.75.75 0 01-1.06-1.06L6.94 8 3.72 4.78a.75.75 0 010-1.06z" />
                </button>
              </span>
            ))}
          </div>

          <div className="flex flex-wrap items-end gap-2">
            <div className="flex-1 min-w-[220px]">
              <Field label="Add a topic" hint="Lowercase letters, numbers, and single hyphens (e.g. 3d-printing).">
                {(id) => (
                  <TextInput
                    id={id}
                    value={input}
                    placeholder="gltf, cad, semantic-diff…"
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={onKeyDown}
                    onBlur={() => input.trim() && addTopic()}
                    disabled={topics.length >= MAX_TOPICS}
                  />
                )}
              </Field>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="default" onClick={addTopic} disabled={!normalizeTopic(input) || topics.length >= MAX_TOPICS}>
                Add
              </Button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 pt-1 border-t border-fh-border">
            <p className="text-fh-xs text-fh-fg-subtle">
              {topics.length}/{MAX_TOPICS} topics
            </p>
            <Button variant="primary" onClick={save} loading={saving} disabled={!dirty}>
              Save topics
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Webhooks ──────────────────────────────────────────────────────────────────

const EVENT_OPTIONS: { value: WebhookEvent; label: string; hint: string }[] = [
  { value: "push", label: "Push", hint: "Commits pushed to any branch" },
  { value: "issues", label: "Issues", hint: "Issue opened, closed, reopened, labeled…" },
  { value: "issue_comment", label: "Issue comments", hint: "A comment is added to an issue" },
  { value: "pull_request", label: "Pull requests", hint: "PR opened, closed, or merged" },
  { value: "release", label: "Releases", hint: "A release is published" },
];

const EVENT_LABEL: Record<string, string> = {
  "*": "all events", push: "push", issues: "issues", issue_comment: "issue_comment", pull_request: "pull_request", release: "release",
};

function eventChips(events: (WebhookEvent | "*")[]) {
  if (events.includes("*")) return ["all events"];
  return events.map((e) => EVENT_LABEL[e] ?? e);
}

/** A delivery's HTTP status as a colored chip. */
function DeliveryStatusChip({ d }: { d: WebhookDelivery }) {
  if (d.ok) return <Badge tone="success">{d.statusCode ?? "OK"}</Badge>;
  if (d.statusCode != null) return <Badge tone="danger">{d.statusCode}</Badge>;
  return <Badge tone="danger">failed</Badge>;
}

function DeliveriesPanel({ token, handle, repoName, hookId }: {
  token: string; handle: string; repoName: string; hookId: string;
}) {
  const [deliveries, setDeliveries] = useState<WebhookDelivery[] | null>(null);
  const [redelivering, setRedelivering] = useState<string | null>(null);
  const { toast } = useToast();

  function load() {
    listWebhookDeliveries(token, handle, repoName, hookId)
      .then((d) => setDeliveries(d.deliveries))
      .catch(() => setDeliveries([]));
  }

  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [token, handle, repoName, hookId]);

  async function redeliver(id: string) {
    setRedelivering(id);
    try {
      await redeliverWebhookDelivery(token, handle, repoName, hookId, id);
      toast("Redelivered", { tone: "success" });
      load();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Redeliver failed", { tone: "danger" });
    } finally {
      setRedelivering(null);
    }
  }

  if (deliveries === null) {
    return <div className="px-4 py-3 flex items-center gap-2 text-fh-sm text-fh-fg-muted"><Spinner size={14} /> Loading recent deliveries…</div>;
  }
  if (deliveries.length === 0) {
    return <p className="px-4 py-3 text-fh-sm text-fh-fg-subtle italic">No deliveries yet. Trigger a subscribed event to see attempts here.</p>;
  }
  return (
    <ul className="divide-y divide-fh-border">
      {deliveries.map((d) => (
        <li key={d.id} className="flex items-center gap-3 px-4 py-2.5">
          <DeliveryStatusChip d={d} />
          <div className="min-w-0 flex-1">
            <p className="text-fh-sm text-fh-fg flex items-center gap-1.5 flex-wrap">
              <code className="font-mono text-fh-xs bg-fh-surface-muted rounded px-1.5 py-0.5">{d.event}</code>
              {d.redeliveredFromId && <Badge tone="neutral">redelivered</Badge>}
              <span className="text-fh-xs text-fh-fg-subtle">{d.durationMs}ms · <RelativeTime date={d.createdAt} /></span>
            </p>
            {d.error && <p className="text-fh-xs text-fh-danger-fg truncate" title={d.error}>{d.error}</p>}
          </div>
          <Button variant="invisible" size="sm" loading={redelivering === d.id} onClick={() => void redeliver(d.id)}>
            Redeliver
          </Button>
        </li>
      ))}
    </ul>
  );
}

function WebhookForm({ onSave, onCancel }: {
  onSave: (input: { url: string; secret: string; events: WebhookEvent[]; active: boolean }) => Promise<void>;
  onCancel: () => void;
}) {
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [events, setEvents] = useState<WebhookEvent[]>(["push", "issues", "issue_comment", "pull_request", "release"]);
  const [active, setActive] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function toggleEvent(e: WebhookEvent) {
    setEvents((prev) => (prev.includes(e) ? prev.filter((x) => x !== e) : [...prev, e]));
  }

  async function submit(ev: React.FormEvent) {
    ev.preventDefault();
    if (!url.trim() || !secret.trim() || events.length === 0) return;
    setSaving(true);
    setError(null);
    try {
      await onSave({ url: url.trim(), secret: secret.trim(), events, active });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create webhook");
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="bg-fh-surface border border-fh-border rounded-md p-4 space-y-4 mb-4">
      <p className="text-fh-sm font-semibold text-fh-fg">Add a webhook</p>
      <Field label="Payload URL" required hint="We POST a signed JSON body here. Private/loopback targets are blocked unless the instance allows them.">
        {(id) => <TextInput id={id} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/hook" autoComplete="off" />}
      </Field>
      <Field label="Secret" required hint="Signs the X-ForgeHub-Signature-256 header (HMAC-SHA256). Stored write-only.">
        {(id) => <TextInput id={id} type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="a strong shared secret" autoComplete="off" />}
      </Field>
      <div>
        <p className="text-fh-sm font-semibold text-fh-fg mb-2">Events</p>
        <div className="grid sm:grid-cols-2 gap-2">
          {EVENT_OPTIONS.map((opt) => (
            <label key={opt.value} className="flex items-start gap-2 rounded-md border border-fh-border px-3 py-2 cursor-pointer hover:bg-fh-surface-muted">
              <input type="checkbox" className="mt-0.5 accent-fh-accent-emphasis" checked={events.includes(opt.value)} onChange={() => toggleEvent(opt.value)} />
              <span className="min-w-0">
                <span className="block text-fh-sm font-medium text-fh-fg">{opt.label}</span>
                <span className="block text-fh-xs text-fh-fg-muted">{opt.hint}</span>
              </span>
            </label>
          ))}
        </div>
      </div>
      <label className="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" className="accent-fh-accent-emphasis" checked={active} onChange={(e) => setActive(e.target.checked)} />
        <span className="text-fh-sm text-fh-fg">Active — deliver events immediately</span>
      </label>
      {error && <p className="text-fh-sm text-fh-danger-fg">{error}</p>}
      <div className="flex justify-end gap-2 pt-1 border-t border-fh-border">
        <Button variant="default" onClick={onCancel} disabled={saving}>Cancel</Button>
        <Button variant="primary" type="submit" loading={saving} disabled={!url.trim() || !secret.trim() || events.length === 0}>
          Add webhook
        </Button>
      </div>
    </form>
  );
}

function WebhookRow({ token, handle, repoName, hook, onChange, onDelete }: {
  token: string; handle: string; repoName: string; hook: Webhook;
  onChange: (h: Webhook) => void; onDelete: (h: Webhook) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [toggling, setToggling] = useState(false);
  const { toast } = useToast();

  async function toggleActive() {
    setToggling(true);
    try {
      const updated = await updateWebhook(token, handle, repoName, hook.id, { active: !hook.active });
      onChange(updated);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to update webhook", { tone: "danger" });
    } finally {
      setToggling(false);
    }
  }

  return (
    <div>
      <div className="flex flex-col sm:flex-row sm:items-center gap-3 px-4 py-3">
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <span className={cx("shrink-0 mt-0.5", hook.active ? "text-fh-success-fg" : "text-fh-fg-subtle")}>
            <Icon path={WEBHOOK} size={18} />
          </span>
          <div className="min-w-0">
            <p className="text-fh-sm font-mono text-fh-fg break-all">{hook.url}</p>
            <p className="text-fh-xs text-fh-fg-muted mt-0.5 flex items-center gap-1 flex-wrap">
              {eventChips(hook.events).map((e) => (
                <span key={e} className="inline-flex rounded-full bg-fh-surface-muted px-1.5 py-0.5 font-mono">{e}</span>
              ))}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap shrink-0">
          {hook.active ? <Badge tone="success">Active</Badge> : <Badge tone="neutral">Inactive</Badge>}
          <Button variant="default" size="sm" loading={toggling} onClick={() => void toggleActive()}>
            {hook.active ? "Disable" : "Enable"}
          </Button>
          <Button variant="invisible" size="sm" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "Hide" : "Deliveries"}
          </Button>
          <Button variant="danger" size="sm" onClick={() => onDelete(hook)}>Delete</Button>
        </div>
      </div>
      {expanded && (
        <div className="border-t border-fh-border bg-fh-surface-inset/40">
          <DeliveriesPanel token={token} handle={handle} repoName={repoName} hookId={hook.id} />
        </div>
      )}
    </div>
  );
}

function WebhooksSection({ token, handle, repoName }: { token: string; handle: string; repoName: string }) {
  const [hooks, setHooks] = useState<Webhook[]>([]);
  const [loading, setLoading] = useState(true);
  const [showNew, setShowNew] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Webhook | null>(null);
  const [deleting, setDeleting] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    listWebhooks(token, handle, repoName)
      .then((d) => setHooks(d.hooks))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [token, handle, repoName]);

  async function handleCreate(input: { url: string; secret: string; events: WebhookEvent[]; active: boolean }) {
    const hook = await createWebhook(token, handle, repoName, input);
    setHooks((prev) => [hook, ...prev]);
    setShowNew(false);
    toast("Webhook created — a ping was sent", { tone: "success" });
  }

  function upsert(h: Webhook) {
    setHooks((prev) => prev.map((x) => (x.id === h.id ? h : x)));
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await deleteWebhook(token, handle, repoName, pendingDelete.id);
      setHooks((prev) => prev.filter((h) => h.id !== pendingDelete.id));
      toast("Webhook deleted", { tone: "success" });
      setPendingDelete(null);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to delete webhook", { tone: "danger" });
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div>
      <div className="flex items-end justify-between gap-4 pb-3 mb-4 border-b border-fh-border">
        <div>
          <h2 className="text-fh-lg font-semibold text-fh-fg">Webhooks</h2>
          <p className="text-fh-sm text-fh-fg-muted mt-0.5">
            POST signed event payloads to an external URL. Each delivery is signed with HMAC-SHA256 and logged for debugging.
          </p>
        </div>
        {!showNew && <Button variant="primary" onClick={() => setShowNew(true)}>Add webhook</Button>}
      </div>

      {showNew && <WebhookForm onSave={handleCreate} onCancel={() => setShowNew(false)} />}

      {loading ? (
        <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border">
          {[0, 1].map((i) => (
            <div key={i} className="flex items-center gap-3 px-4 py-3">
              <Skeleton variant="block" width={18} height={18} className="rounded" />
              <Skeleton className="h-4 flex-1" />
            </div>
          ))}
        </div>
      ) : hooks.length === 0 && !showNew ? (
        <div className="bg-fh-surface border border-fh-border rounded-md">
          <EmptyState
            icon={<Icon path={WEBHOOK} size={28} />}
            title="No webhooks yet"
            description="Add a webhook to notify an external service when this repository changes."
          />
        </div>
      ) : (
        hooks.length > 0 && (
          <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border">
            {hooks.map((h) => (
              <WebhookRow key={h.id} token={token} handle={handle} repoName={repoName} hook={h} onChange={upsert} onDelete={setPendingDelete} />
            ))}
          </div>
        )
      )}

      {pendingDelete && (
        <ConfirmDialog
          title="Delete webhook"
          message={<>Delete the webhook to <span className="font-mono font-semibold break-all">{pendingDelete.url}</span>? Deliveries will stop immediately.</>}
          confirmLabel="Delete webhook"
          loading={deleting}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}

// ── Branch protection (issue #85) ───────────────────────────────────────────────

const EMPTY_RULES: BranchProtectionRules = {
  requirePullRequest: false,
  requiredApprovals: 0,
  requireGreenChecks: false,
  blockForcePush: false,
};

function RuleToggle({ checked, onChange, label, hint }: {
  checked: boolean; onChange: (v: boolean) => void; label: string; hint: string;
}) {
  return (
    <label className="flex items-start gap-2.5 rounded-md border border-fh-border px-3 py-2.5 cursor-pointer hover:bg-fh-surface-muted">
      <input type="checkbox" className="mt-0.5 accent-fh-accent-emphasis" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="min-w-0">
        <span className="block text-fh-sm font-medium text-fh-fg">{label}</span>
        <span className="block text-fh-xs text-fh-fg-muted">{hint}</span>
      </span>
    </label>
  );
}

/** Inline editor for one branch's protection rules (owner-gated by the caller). */
function ProtectionEditor({ token, handle, repoName, branch, wasProtected, onDone }: {
  token: string; handle: string; repoName: string; branch: string;
  wasProtected: boolean; onDone: (next: { protected: boolean; rules: BranchProtectionRules }) => void;
}) {
  const [rules, setRules] = useState<BranchProtectionRules>(EMPTY_RULES);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { toast } = useToast();

  useEffect(() => {
    let live = true;
    getBranchProtection(token, handle, repoName, branch)
      .then((d) => { if (live) setRules(d.rules); })
      .catch(() => {})
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [token, handle, repoName, branch]);

  function set<K extends keyof BranchProtectionRules>(key: K, value: BranchProtectionRules[K]) {
    setRules((prev) => ({ ...prev, [key]: value }));
  }

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const d = await putBranchProtection(token, handle, repoName, branch, rules);
      toast(`Protection saved for ${branch}`, { tone: "success" });
      onDone({ protected: d.protected, rules: d.rules });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save protection");
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    setRemoving(true);
    setError(null);
    try {
      await deleteBranchProtection(token, handle, repoName, branch);
      toast(`Protection removed from ${branch}`, { tone: "success" });
      onDone({ protected: false, rules: EMPTY_RULES });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove protection");
      setRemoving(false);
    }
  }

  if (loading) {
    return (
      <div className="px-4 py-4 space-y-2">
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-9 w-full" />
      </div>
    );
  }

  return (
    <div className="px-4 py-4 space-y-3 bg-fh-surface-inset/40">
      <div className="grid gap-2 sm:grid-cols-2">
        <RuleToggle
          checked={rules.requirePullRequest}
          onChange={(v) => set("requirePullRequest", v)}
          label="Require a pull request before merging"
          hint="Blocks direct pushes to this branch — changes must land through a PR."
        />
        <RuleToggle
          checked={rules.blockForcePush}
          onChange={(v) => set("blockForcePush", v)}
          label="Block force pushes"
          hint="Rejects non-fast-forward (history-rewriting) pushes to this branch."
        />
        <RuleToggle
          checked={rules.requireGreenChecks}
          onChange={(v) => set("requireGreenChecks", v)}
          label="Require status checks to pass"
          hint="Blocks the merge until the head commit's checks are green (inert until CI is configured)."
        />
        <div className="rounded-md border border-fh-border px-3 py-2.5">
          <Field label="Required approving reviews" hint="Non-stale approvals needed to merge (0 = no approval gate).">
            {(id) => (
              <TextInput
                id={id}
                type="number"
                min={0}
                max={20}
                className="w-24"
                value={String(rules.requiredApprovals)}
                onChange={(e) => {
                  const n = Math.max(0, Math.min(20, Math.floor(Number(e.target.value) || 0)));
                  set("requiredApprovals", n);
                }}
              />
            )}
          </Field>
        </div>
      </div>

      {error && <p className="text-fh-sm text-fh-danger-fg">{error}</p>}

      <div className="flex items-center justify-between gap-2 pt-1 border-t border-fh-border">
        {wasProtected ? (
          <Button variant="danger" size="sm" loading={removing} disabled={saving} onClick={() => void remove()}>
            Remove protection
          </Button>
        ) : (
          <span className="text-fh-xs text-fh-fg-subtle">
            A protected branch cannot be deleted, even with no rules enabled.
          </span>
        )}
        <Button variant="primary" size="sm" loading={saving} disabled={removing} onClick={() => void save()}>
          {wasProtected ? "Save changes" : "Protect branch"}
        </Button>
      </div>
    </div>
  );
}

function BranchesSection({ token, handle, repoName, isOwner }: {
  token: string; handle: string; repoName: string; isOwner: boolean;
}) {
  const [branches, setBranches] = useState<BranchInfo[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);

  useEffect(() => {
    setBranches(null);
    listBranches(token, handle, repoName)
      .then((d) => setBranches(d.branches))
      .catch(() => setBranches([]));
  }, [token, handle, repoName]);

  function applyChange(branch: string, next: { protected: boolean }) {
    setBranches((prev) =>
      prev ? prev.map((b) => (b.name === branch ? { ...b, protected: next.protected } : b)) : prev,
    );
    setEditing(null);
  }

  return (
    <div>
      <SectionHeader
        title="Branch protection"
        description="Protect branches with enforced rules — require pull requests, approvals, or green checks, and block force-pushes."
      />

      {!isOwner && (
        <p className="mb-4 text-fh-sm text-fh-fg-muted rounded-md border border-fh-border bg-fh-surface px-4 py-3">
          Only the repository owner can change branch protection.
        </p>
      )}

      {branches === null ? (
        <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex items-center gap-3 px-4 py-3">
              <Skeleton variant="block" width={16} height={16} className="rounded" />
              <Skeleton className="h-4 w-40" />
            </div>
          ))}
        </div>
      ) : branches.length === 0 ? (
        <div className="bg-fh-surface border border-fh-border rounded-md">
          <EmptyState icon={<Icon path={BRANCH} size={28} />} title="No branches yet"
            description="Push a branch to this repository to configure protection." />
        </div>
      ) : (
        <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border">
          {branches.map((b) => {
            const isEditing = editing === b.name;
            return (
              <div key={b.name}>
                <div className="flex items-center gap-3 px-4 py-3">
                  <span className="shrink-0 text-fh-fg-muted"><Icon path={BRANCH} size={16} /></span>
                  <div className="min-w-0 flex-1 flex items-center gap-2 flex-wrap">
                    <span className="text-fh-sm font-mono font-medium text-fh-fg truncate">{b.name}</span>
                    {b.isDefault && <Badge tone="accent">default</Badge>}
                    {b.protected && <Badge tone="success">protected</Badge>}
                  </div>
                  {isOwner && (
                    <Button
                      variant={isEditing ? "invisible" : "default"}
                      size="sm"
                      onClick={() => setEditing(isEditing ? null : b.name)}
                    >
                      {isEditing ? "Cancel" : b.protected ? "Edit" : "Protect"}
                    </Button>
                  )}
                </div>
                {isEditing && isOwner && (
                  <div className="border-t border-fh-border">
                    <ProtectionEditor
                      token={token}
                      handle={handle}
                      repoName={repoName}
                      branch={b.name}
                      wasProtected={b.protected}
                      onDone={(next) => applyChange(b.name, next)}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ── Protected tags (issue #117) ─────────────────────────────────────────────────

function TagsSection({ token, handle, repoName, isOwner }: {
  token: string; handle: string; repoName: string; isOwner: boolean;
}) {
  const [rules, setRules] = useState<ProtectedTag[] | null>(null);
  const [pattern, setPattern] = useState("");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ProtectedTag | null>(null);
  const [deleting, setDeleting] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    setRules(null);
    listProtectedTags(token, handle, repoName)
      .then((d) => setRules(d.protectedTags))
      .catch(() => setRules([]));
  }, [token, handle, repoName]);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    const p = pattern.trim();
    if (!p) return;
    setAdding(true);
    setError(null);
    try {
      const row = await addProtectedTag(token, handle, repoName, p);
      setRules((prev) => [...(prev ?? []), row].sort((a, b) => a.pattern.localeCompare(b.pattern)));
      setPattern("");
      toast(`Protected ${row.pattern}`, { tone: "success" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to protect tag pattern");
    } finally {
      setAdding(false);
    }
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await removeProtectedTag(token, handle, repoName, pendingDelete.id);
      setRules((prev) => (prev ? prev.filter((r) => r.id !== pendingDelete.id) : prev));
      toast(`Removed ${pendingDelete.pattern}`, { tone: "success" });
      setPendingDelete(null);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to remove pattern", { tone: "danger" });
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div>
      <SectionHeader
        title="Protected tags"
        description="Protect tags matching a pattern so they can't be deleted or overwritten — over the API or a git push. Creating a new matching tag is still allowed, so releases keep working."
      />

      {isOwner ? (
        <form onSubmit={add} className="bg-fh-surface border border-fh-border rounded-md p-4 mb-4">
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex-1 min-w-[220px]">
              <Field label="Tag name pattern" hint="Use * as a wildcard, e.g. v* protects every tag starting with v.">
                {(id) => (
                  <TextInput
                    id={id}
                    value={pattern}
                    placeholder="v* , release-* , v1.0.0…"
                    onChange={(e) => setPattern(e.target.value)}
                    className="font-mono"
                    autoComplete="off"
                  />
                )}
              </Field>
            </div>
            <Button variant="primary" type="submit" loading={adding} disabled={!pattern.trim()}>
              Add rule
            </Button>
          </div>
          {error && <p className="text-fh-sm text-fh-danger-fg mt-2">{error}</p>}
        </form>
      ) : (
        <p className="mb-4 text-fh-sm text-fh-fg-muted rounded-md border border-fh-border bg-fh-surface px-4 py-3">
          Only the repository owner can change protected tags.
        </p>
      )}

      {rules === null ? (
        <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border">
          {[0, 1].map((i) => (
            <div key={i} className="flex items-center gap-3 px-4 py-3">
              <Skeleton variant="block" width={16} height={16} className="rounded" />
              <Skeleton className="h-4 w-40" />
            </div>
          ))}
        </div>
      ) : rules.length === 0 ? (
        <div className="bg-fh-surface border border-fh-border rounded-md">
          <EmptyState
            icon={<Icon path={TAG} size={28} />}
            title="No protected tags"
            description="Add a pattern above to keep matching tags from being deleted or moved."
          />
        </div>
      ) : (
        <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border">
          {rules.map((r) => (
            <div key={r.id} className="flex items-center gap-3 px-4 py-3">
              <span className="shrink-0 text-fh-fg-muted"><Icon path={TAG} size={16} /></span>
              <div className="min-w-0 flex-1">
                <p className="text-fh-sm font-mono font-medium text-fh-fg truncate">{r.pattern}</p>
                <p className="text-fh-xs text-fh-fg-subtle mt-0.5">Added <RelativeTime date={r.createdAt} /></p>
              </div>
              {isOwner && (
                <Button variant="danger" size="sm" onClick={() => setPendingDelete(r)}>Remove</Button>
              )}
            </div>
          ))}
        </div>
      )}

      {pendingDelete && (
        <ConfirmDialog
          title="Remove protected tag rule"
          message={<>Stop protecting tags matching <span className="font-mono font-semibold">{pendingDelete.pattern}</span>? Matching tags could then be deleted or overwritten.</>}
          confirmLabel="Remove rule"
          loading={deleting}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}

// ── Deploy keys (issue #116) ────────────────────────────────────────────────────

function DeployKeyForm({ onSave, onCancel }: {
  onSave: (input: { title: string; publicKey: string; readOnly: boolean }) => Promise<void>;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [readOnly, setReadOnly] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim() || !publicKey.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await onSave({ title: title.trim(), publicKey: publicKey.trim(), readOnly });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add deploy key");
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="bg-fh-surface border border-fh-border rounded-md p-4 space-y-4 mb-4">
      <p className="text-fh-sm font-semibold text-fh-fg">Add a deploy key</p>
      <Field label="Title" required hint="A memorable name for this key, e.g. the CI system that uses it.">
        {(id) => <TextInput id={id} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. production deploy" autoComplete="off" />}
      </Field>
      <Field label="Key" required hint="Paste a public key line ('ssh-ed25519 …', 'ssh-rsa …').">
        {(id) => (
          <Textarea id={id} value={publicKey} onChange={(e) => setPublicKey(e.target.value)} rows={4}
            className="font-mono text-fh-xs" placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5... deploy@ci" />
        )}
      </Field>
      <label className="flex items-start gap-2 cursor-pointer">
        <input type="checkbox" className="mt-0.5 accent-fh-accent-emphasis" checked={!readOnly} onChange={(e) => setReadOnly(!e.target.checked)} />
        <span className="min-w-0">
          <span className="block text-fh-sm font-medium text-fh-fg">Allow write access</span>
          <span className="block text-fh-xs text-fh-fg-muted">By default a deploy key can only clone/pull. Enable this to let it push.</span>
        </span>
      </label>
      {error && <p className="text-fh-sm text-fh-danger-fg">{error}</p>}
      <div className="flex justify-end gap-2 pt-1 border-t border-fh-border">
        <Button variant="default" onClick={onCancel} disabled={saving}>Cancel</Button>
        <Button variant="primary" type="submit" loading={saving} disabled={!title.trim() || !publicKey.trim()}>
          Add deploy key
        </Button>
      </div>
    </form>
  );
}

function DeployKeysSection({ token, handle, repoName, isOwner }: {
  token: string; handle: string; repoName: string; isOwner: boolean;
}) {
  const [keys, setKeys] = useState<DeployKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [showNew, setShowNew] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<DeployKey | null>(null);
  const [deleting, setDeleting] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    if (!isOwner) { setLoading(false); return; }
    listDeployKeys(token, handle, repoName)
      .then((d) => setKeys(d.keys))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [token, handle, repoName, isOwner]);

  async function handleCreate(input: { title: string; publicKey: string; readOnly: boolean }) {
    const key = await addDeployKey(token, handle, repoName, input);
    setKeys((prev) => [key, ...prev]);
    setShowNew(false);
    toast("Deploy key added", { tone: "success" });
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await deleteDeployKey(token, handle, repoName, pendingDelete.id);
      setKeys((prev) => prev.filter((k) => k.id !== pendingDelete.id));
      toast("Deploy key deleted", { tone: "success" });
      setPendingDelete(null);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to delete deploy key", { tone: "danger" });
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div>
      <div className="flex items-end justify-between gap-4 pb-3 mb-4 border-b border-fh-border">
        <div>
          <h2 className="text-fh-lg font-semibold text-fh-fg">Deploy keys</h2>
          <p className="text-fh-sm text-fh-fg-muted mt-0.5">
            SSH keys that grant access to this single repository — ideal for CI and automation. Read-only unless you allow write.
          </p>
        </div>
        {isOwner && !showNew && <Button variant="primary" onClick={() => setShowNew(true)}>Add deploy key</Button>}
      </div>

      {!isOwner ? (
        <p className="text-fh-sm text-fh-fg-muted rounded-md border border-fh-border bg-fh-surface px-4 py-3">
          Only the repository owner can manage deploy keys.
        </p>
      ) : (
        <>
          {showNew && <DeployKeyForm onSave={handleCreate} onCancel={() => setShowNew(false)} />}

          {loading ? (
            <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border">
              {[0, 1].map((i) => (
                <div key={i} className="flex items-center gap-3 px-4 py-3">
                  <Skeleton variant="block" width={18} height={18} className="rounded" />
                  <Skeleton className="h-4 flex-1" />
                </div>
              ))}
            </div>
          ) : keys.length === 0 && !showNew ? (
            <div className="bg-fh-surface border border-fh-border rounded-md">
              <EmptyState
                icon={<Icon path={KEY} size={28} />}
                title="No deploy keys yet"
                description="Add a deploy key to give a CI system or automation SSH access to this repository."
              />
            </div>
          ) : (
            keys.length > 0 && (
              <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border">
                {keys.map((k) => (
                  <div key={k.id} className="flex items-start gap-3 px-4 py-3">
                    <span className="shrink-0 mt-0.5 text-fh-fg-muted"><Icon path={KEY} size={18} /></span>
                    <div className="min-w-0 flex-1">
                      <p className="text-fh-sm font-semibold text-fh-fg flex items-center gap-2 flex-wrap">
                        <span className="truncate">{k.title}</span>
                        {k.readOnly ? <Badge tone="neutral">Read-only</Badge> : <Badge tone="accent">Read/write</Badge>}
                      </p>
                      <p className="text-fh-xs font-mono text-fh-fg-muted mt-1 break-all">{k.fingerprint}</p>
                      <p className="text-fh-xs text-fh-fg-subtle mt-1">Added <RelativeTime date={k.createdAt} /></p>
                    </div>
                    <Button variant="danger" size="sm" onClick={() => setPendingDelete(k)}>Delete</Button>
                  </div>
                ))}
              </div>
            )
          )}
        </>
      )}

      {pendingDelete && (
        <ConfirmDialog
          title="Delete deploy key"
          message={<>Delete the deploy key <span className="font-semibold">"{pendingDelete.title}"</span>? Anything using it will immediately lose access.</>}
          confirmLabel="Delete deploy key"
          loading={deleting}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}

// ── Git LFS locks (#305) ──────────────────────────────────────────────────────

/** The repository's locked files, for an admin to see and unlock. */
function LfsLocksPanel({ token, handle, repoName }: { token: string; handle: string; repoName: string }) {
  const [locks, setLocks] = useState<LfsLock[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<LfsLock | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    listLfsLocks(token, handle, repoName)
      .then((d) => { setLocks(d.locks); setNextCursor(d.nextCursor); })
      .catch((err) => setError(
        err instanceof ApiError && err.status === 404 ? "Git LFS is turned off on this server." : err instanceof Error ? err.message : "Couldn't load the locks",
      ));
  }, [token, handle, repoName]);

  async function loadMore() {
    if (!nextCursor) return;
    try {
      const d = await listLfsLocks(token, handle, repoName, { cursor: nextCursor });
      setLocks((prev) => [...(prev ?? []), ...d.locks]);
      setNextCursor(d.nextCursor);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't load more locks", { tone: "danger" });
    }
  }

  async function unlock() {
    if (!pending) return;
    setUnlocking(true);
    try {
      await unlockLfsFile(token, handle, repoName, pending.id);
      setLocks((prev) => (prev ?? []).filter((l) => l.id !== pending.id));
      toast(`Unlocked ${pending.path}`, { tone: "success" });
      setPending(null);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't unlock the file", { tone: "danger" });
    } finally {
      setUnlocking(false);
    }
  }

  return (
    <div data-testid="lfs-locks">
      {error ? (
        <p className="text-fh-sm text-fh-fg-muted rounded-md border border-fh-border bg-fh-surface px-4 py-3">{error}</p>
      ) : locks === null ? (
        <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border" aria-busy="true">
          {[0, 1].map((i) => <div key={i} className="px-4 py-3"><Skeleton className="h-4 w-2/3" /></div>)}
        </div>
      ) : (
        <LfsLocksView locks={locks} more={!!nextCursor} onMore={() => void loadMore()} onUnlock={setPending} />
      )}
      {pending && (
        <ConfirmDialog
          title={`Unlock ${pending.path}?`}
          message={pending.mine ? <>Unlock your lock on this file? Anyone who can write to the repository can change it again.</> : (
            <>
              @{pending.owner.handle} locked this file <RelativeTime date={pending.lockedAt} />. Unlocking it lets anyone who can
              write to this repository change it again, and @{pending.owner.handle} could lose work they haven&apos;t pushed yet.
            </>
          )}
          confirmLabel="Unlock"
          loading={unlocking}
          onConfirm={() => void unlock()}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  );
}

/** The list itself: each locked file, who holds it and since when. */
export function LfsLocksView({ locks, more, onMore, onUnlock }: {
  locks: LfsLock[];
  more: boolean;
  onMore: () => void;
  onUnlock: (lock: LfsLock) => void;
}) {
  return (
    <>
      <h3 className="text-fh-base font-semibold text-fh-fg mb-1">Locked files</h3>
      <p className="text-fh-sm text-fh-fg-muted mb-3">
        A locked file can only be changed by the person who locked it, on every branch, until it&apos;s unlocked. People lock a file
        from its page, or with{" "}
        <code className="font-mono text-fh-xs bg-fh-surface-muted rounded px-1.5 py-0.5">git lfs lock &lt;path&gt;</code>.
      </p>
      {locks.length === 0 ? (
        <div className="bg-fh-surface border border-fh-border rounded-md">
          <EmptyState icon={<Icon path={DATABASE} size={28} />} title="No locked files" description="Nobody holds a lock in this repository." />
        </div>
      ) : (
        <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border">
          {locks.map((l) => (
            <div key={l.id} className="flex items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="font-mono text-fh-sm text-fh-fg break-all">{l.path}</p>
                <p className="text-fh-xs text-fh-fg-muted mt-1">
                  Locked by <a href={`/${l.owner.handle}`} className="font-semibold text-fh-fg hover:underline">@{l.owner.handle}</a>
                  {l.mine && " (you)"} <RelativeTime date={l.lockedAt} />
                </p>
              </div>
              {l.canUnlock && <Button variant="danger" size="sm" onClick={() => onUnlock(l)}>Unlock</Button>}
            </div>
          ))}
        </div>
      )}
      {more && (
        <div className="mt-3">
          <Button variant="default" size="sm" onClick={onMore}>Show more</Button>
        </div>
      )}
    </>
  );
}

// ── Danger zone ───────────────────────────────────────────────────────────────

function DangerSection({ token, handle, repoName, fullName, isOwner }: {
  token: string; handle: string; repoName: string; fullName: string; isOwner: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const [deleting, setDeleting] = useState(false);
  const { toast } = useToast();
  const navigate = useNavigate();
  const matches = typed.trim() === repoName;
  // isOwner is "may administer" (#217), which already includes an org repo's org
  // owners — the same rule the API applies to deletion.
  const canDelete = isOwner;

  function close() { setConfirming(false); setTyped(""); }

  async function requestDelete() {
    if (!matches || deleting || !canDelete) return;
    setDeleting(true);
    try {
      // Addressed by owner + name, so the repo deleted is the one named below;
      // the toast fires only after the server confirms it (deleteRepo throws otherwise).
      await deleteRepo(token, handle, repoName);
      toast(`Deleted ${fullName}`, { tone: "success" });
      navigate("/");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to delete repository", { tone: "danger" });
      setDeleting(false);
    }
  }

  return (
    <div>
      <SectionHeader title="Danger zone" description="Irreversible and destructive actions." />
      {!canDelete ? (
        <p className="text-fh-sm text-fh-fg-muted rounded-md border border-fh-border bg-fh-surface px-4 py-3">
          Only the repository's admins can delete it: its owner, or for an organization's repository, the organization's owners.
        </p>
      ) : (
      <div className="rounded-md border border-fh-danger-emphasis/40 divide-y divide-fh-danger-emphasis/20">
        <VisibilityRow token={token} handle={handle} repoName={repoName} />
        <TransferRow token={token} handle={handle} repoName={repoName} />
        <ArchiveRow token={token} handle={handle} repoName={repoName} />
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-4">
          <div className="min-w-0">
            <p className="text-fh-base font-semibold text-fh-fg">Delete this repository</p>
            <p className="text-fh-sm text-fh-fg-muted mt-0.5">
              Once deleted, there is no going back. This permanently removes the code, issues, and releases.
            </p>
          </div>
          <Button variant="danger" leadingIcon={<Icon path={ALERT} size={14} />} onClick={() => setConfirming(true)}>
            Delete this repository
          </Button>
        </div>
      </div>
      )}

      <Dialog
        open={confirming}
        onClose={deleting ? () => {} : close}
        size="sm"
        title="Delete this repository?"
        footer={
          <>
            <Button variant="default" onClick={close} disabled={deleting}>Cancel</Button>
            <Button variant="danger" disabled={!matches} loading={deleting} onClick={() => void requestDelete()}>
              Delete this repository
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-fh-base text-fh-fg leading-normal">
            This permanently deletes <span className="font-mono font-semibold">{fullName}</span>,
            along with its issues, releases, and history. This cannot be undone.
          </p>
          <div className="flex items-start gap-2 rounded-md border border-fh-warning-emphasis/30 bg-fh-warning-muted px-3 py-2 text-fh-sm text-fh-warning-fg">
            <span aria-hidden className="mt-px font-bold">!</span>
            <span>Deleting a repository removes it for every collaborator, permanently.</span>
          </div>
          <Field label="Confirm the repository name" hint={<>Type <span className="font-mono font-semibold text-fh-fg">{repoName}</span> to enable deletion.</>}>
            {(id) => <TextInput id={id} value={typed} onChange={(e) => setTyped(e.target.value)} className="font-mono" autoComplete="off" autoFocus />}
          </Field>
        </div>
      </Dialog>
    </div>
  );
}

/** Change visibility (#256): public or private, from the Danger zone as on GitHub. */
function VisibilityRow({ token, handle, repoName }: { token: string; handle: string; repoName: string }) {
  const [repo, setRepo] = useState<Repo | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    getRepo(token, handle, repoName).then(setRepo).catch(() => setRepo(null));
  }, [token, handle, repoName]);

  if (!repo) return null;
  const next = repo.visibility === "public" ? "private" : "public";

  async function change() {
    setBusy(true);
    try {
      const updated = await updateRepo(token, handle, repoName, { visibility: next });
      setRepo({ ...repo!, visibility: updated.visibility });
      toast(`${repo!.fullName ?? repoName} is now ${updated.visibility}`, { tone: "success" });
      setConfirming(false);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't change visibility", { tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-4">
      <div className="min-w-0">
        <p className="text-fh-base font-semibold text-fh-fg">Change repository visibility</p>
        <p className="text-fh-sm text-fh-fg-muted mt-0.5">This repository is currently {repo.visibility}.</p>
      </div>
      <Button variant="danger" onClick={() => setConfirming(true)}>Change visibility</Button>
      {confirming && (
        <ConfirmDialog
          title={`Make this repository ${next}?`}
          message={
            next === "private"
              ? "Only you, collaborators and, for an organization, its members with access will see it. Stars and watchers from others are kept but they lose access."
              : "Anyone will be able to see it, its code, issues and pull requests."
          }
          confirmLabel={`Make ${next}`}
          loading={busy}
          onConfirm={() => void change()}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  );
}

/**
 * Transfer ownership (#256): to an organization you own or your own account at
 * once; to another person as a request they have a day to accept, as on GitHub.
 */
function TransferRow({ token, handle, repoName }: { token: string; handle: string; repoName: string }) {
  const [open, setOpen] = useState(false);
  const [newOwner, setNewOwner] = useState("");
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingTransfer | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const navigate = useNavigate();
  const { toast } = useToast();

  useEffect(() => {
    let live = true;
    getPendingTransfer(token, handle, repoName)
      .then((r) => { if (live) setPending(r.pending); })
      .catch(() => {});
    return () => { live = false; };
  }, [token, handle, repoName]);

  async function transfer() {
    setBusy(true);
    setError(null);
    try {
      const res = await transferRepo(token, handle, repoName, newOwner.trim().replace(/^@/, ""));
      if ("pending" in res) {
        setPending(res.pending);
        setOpen(false);
        setNewOwner("");
        setTyped("");
        setBusy(false);
        toast(`Transfer requested. @${res.pending.to} has a day to accept it.`, { tone: "success" });
        return;
      }
      toast(`Transferred to ${res.fullName}`, { tone: "success" });
      navigate(`/${res.fullName}/settings`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't transfer");
      setBusy(false);
    }
  }

  async function cancel() {
    setCancelling(true);
    try {
      await cancelTransfer(token, handle, repoName);
      setPending(null);
      toast("Transfer cancelled", { tone: "success" });
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't cancel the transfer", { tone: "danger" });
    } finally {
      setCancelling(false);
    }
  }

  const ready = !!newOwner.trim() && typed.trim() === repoName;
  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-4">
      <div className="min-w-0">
        <p className="text-fh-base font-semibold text-fh-fg">Transfer ownership</p>
        {pending ? (
          <p className="text-fh-sm text-fh-fg-muted mt-0.5">
            Waiting for <span className="font-semibold text-fh-fg">@{pending.to}</span> to accept. The request expires {expiresIn(pending.expiresAt)}.
          </p>
        ) : (
          <p className="text-fh-sm text-fh-fg-muted mt-0.5">
            Move this repository to another person, an organization you own, or your own account. A person has a day to accept. Its old address keeps redirecting.
          </p>
        )}
      </div>
      {pending ? (
        <Button variant="default" loading={cancelling} onClick={() => void cancel()}>Cancel transfer</Button>
      ) : (
        <Button variant="danger" onClick={() => setOpen(true)}>Transfer</Button>
      )}
      <Dialog
        open={open}
        onClose={busy ? () => {} : () => setOpen(false)}
        size="sm"
        title="Transfer this repository"
        footer={
          <>
            <Button variant="default" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
            <Button variant="danger" disabled={!ready} loading={busy} onClick={() => void transfer()}>I understand, transfer this repository</Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="New owner" hint="A username, or an organization you own. A person gets a day to accept it.">
            {(id) => <TextInput id={id} value={newOwner} onChange={(e) => setNewOwner(e.target.value)} autoFocus autoComplete="off" />}
          </Field>
          <Field label="Confirm the repository name" hint={<>Type <span className="font-mono font-semibold text-fh-fg">{repoName}</span> to confirm.</>}>
            {(id) => <TextInput id={id} value={typed} onChange={(e) => setTyped(e.target.value)} className="font-mono" autoComplete="off" />}
          </Field>
          {error && <p className="rounded-md bg-fh-danger-muted px-3 py-2 text-fh-sm text-fh-danger-fg">{error}</p>}
        </div>
      </Dialog>
    </div>
  );
}

/** Archive / unarchive (#256): an archived repository is read-only for everyone. */
function ArchiveRow({ token, handle, repoName }: { token: string; handle: string; repoName: string }) {
  const { toast } = useToast();
  const [archived, setArchived] = useState<boolean | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getRepo(token, handle, repoName).then((r) => setArchived(!!r.archived)).catch(() => setArchived(null));
  }, [token, handle, repoName]);

  async function apply() {
    setBusy(true);
    try {
      await updateRepo(token, handle, repoName, { archived: !archived });
      toast(archived ? "Repository unarchived" : "Repository archived", { tone: "success" });
      // The whole repo page changes (banner, write controls): reload it.
      window.location.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't change the archive state", { tone: "danger" });
      setBusy(false);
      setConfirming(false);
    }
  }

  if (archived === null) return null;
  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-4">
      <div className="min-w-0">
        <p className="text-fh-base font-semibold text-fh-fg">{archived ? "Unarchive this repository" : "Archive this repository"}</p>
        <p className="text-fh-sm text-fh-fg-muted mt-0.5">
          {archived ? "It becomes writable again." : "Mark this repository as archived and read-only: no pushes, issues, pull requests or comments, for anyone."}
        </p>
      </div>
      <Button variant="danger" onClick={() => setConfirming(true)}>{archived ? "Unarchive" : "Archive this repository"}</Button>
      <ConfirmDialog
        open={confirming}
        title={archived ? "Unarchive this repository?" : "Archive this repository?"}
        message={archived ? "Collaborators will be able to push, open issues and pull requests again." : "It becomes read-only for everyone. You can unarchive it later from here."}
        confirmLabel={archived ? "Unarchive" : "Archive"}
        tone="danger"
        loading={busy}
        onConfirm={() => void apply()}
        onCancel={() => setConfirming(false)}
      />
    </div>
  );
}

// ── Pull requests: merge policy (issue #119) ──────────────────────────────────

const MERGE_METHOD_LABEL: Record<MergeMethod, { label: string; hint: string }> = {
  merge: { label: "Allow merge commits", hint: "Add all commits from the head branch via a merge commit." },
  squash: { label: "Allow squash merging", hint: "Combine all commits into one commit on the base branch." },
  rebase: { label: "Allow rebase merging", hint: "Replay the commits individually onto the base branch." },
};
const ALL_METHODS: MergeMethod[] = ["merge", "squash", "rebase"];

function MergePolicySection({
  token,
  handle,
  repoName,
  isOwner,
}: {
  token: string;
  handle: string;
  repoName: string;
  isOwner: boolean;
}) {
  const [loading, setLoading] = useState(true);
  const [allowed, setAllowed] = useState<MergeMethod[]>(ALL_METHODS);
  const [defaultMethod, setDefaultMethod] = useState<MergeMethod>("merge");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { toast } = useToast();

  useEffect(() => {
    setLoading(true);
    getRepo(token, handle, repoName)
      .then((repo) => {
        if (repo.allowedMergeMethods?.length) setAllowed(repo.allowedMergeMethods);
        if (repo.defaultMergeMethod) setDefaultMethod(repo.defaultMergeMethod);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [token, handle, repoName]);

  function toggle(method: MergeMethod) {
    setAllowed((prev) => {
      const next = prev.includes(method) ? prev.filter((m) => m !== method) : [...ALL_METHODS.filter((m) => prev.includes(m) || m === method)];
      return next;
    });
  }

  const empty = allowed.length === 0;
  const defaultOutside = !allowed.includes(defaultMethod);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (empty || defaultOutside) return;
    setSaving(true);
    setError(null);
    try {
      await updateRepoMergePolicy(token, handle, repoName, allowed, defaultMethod);
      toast("Merge settings saved", { tone: "success" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save merge settings");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <SectionHeader
        title="Pull requests"
        description="Which merge methods the merge box offers, and which one it preselects."
      />
      {loading ? (
        <div className="bg-fh-surface border border-fh-border rounded-md p-4 space-y-3">
          <Skeleton className="h-5 w-1/3" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : (
        <form onSubmit={save} className="bg-fh-surface border border-fh-border rounded-md">
          <div className="divide-y divide-fh-border">
            {ALL_METHODS.map((m) => (
              <label key={m} className="flex items-start gap-2.5 px-4 py-3 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-1 accent-[var(--fh-accent-emphasis,currentColor)]"
                  checked={allowed.includes(m)}
                  disabled={!isOwner}
                  onChange={() => toggle(m)}
                />
                <span className="min-w-0">
                  <span className="block text-fh-base font-semibold text-fh-fg">{MERGE_METHOD_LABEL[m].label}</span>
                  <span className="block text-fh-sm text-fh-fg-muted">{MERGE_METHOD_LABEL[m].hint}</span>
                </span>
              </label>
            ))}
          </div>
          <div className="flex items-center gap-3 flex-wrap px-4 py-3 border-t border-fh-border bg-fh-canvas rounded-b-md">
            <label className="text-fh-sm font-semibold text-fh-fg" htmlFor="default-merge-method">
              Default method
            </label>
            <Select
              id="default-merge-method"
              value={defaultMethod}
              disabled={!isOwner}
              onChange={(e) => setDefaultMethod(e.target.value as MergeMethod)}
              className="w-56"
            >
              {ALL_METHODS.filter((m) => allowed.includes(m)).map((m) => (
                <option key={m} value={m}>{MERGE_METHOD_LABEL[m].label.replace(/^Allow /, "").replace(/^./, (c) => c.toUpperCase())}</option>
              ))}
            </Select>
            {isOwner ? (
              <Button type="submit" variant="primary" size="sm" className="ml-auto" loading={saving} disabled={empty || defaultOutside}>
                Save
              </Button>
            ) : (
              <span className="ml-auto text-fh-xs text-fh-fg-subtle">Only the repository owner can change these.</span>
            )}
          </div>
          {(empty || defaultOutside) && (
            <p className="px-4 pb-3 text-fh-sm text-fh-danger-fg">
              {empty ? "At least one merge method must stay enabled." : "The default method must be one of the enabled methods."}
            </p>
          )}
          {error && <p className="px-4 pb-3 text-fh-sm text-fh-danger-fg">{error}</p>}
        </form>
      )}
    </div>
  );
}

// ── Main export ───────────────────────────────────────────────────────────────

// ── Git LFS (#305) ────────────────────────────────────────────────────────────

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
/** A limit reads whole when it is: "1 GB", not "1.0 GB". */
const formatLimit = (n: number) => formatBytes(n).replace(/\.0 /, " ");

const notice = (text: string) => (
  <p className="text-fh-sm text-fh-fg-muted rounded-md border border-fh-border bg-fh-surface px-4 py-3">{text}</p>
);

function LfsSection({ token, handle, repoName, isOwner }: { token: string; handle: string; repoName: string; isOwner: boolean }) {
  const [storage, setStorage] = useState<RepoLfsStorage | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOwner) return;
    getRepoLfsStorage(token, handle, repoName)
      .then(setStorage)
      .catch((err) => setError(err instanceof Error ? err.message : "Couldn't load this repository's storage"));
  }, [token, handle, repoName, isOwner]);

  const header = (
    <SectionHeader
      title="Git LFS"
      description="Large files, such as models, Photoshop files and audio, kept in Git LFS instead of in the repository's history."
    />
  );
  if (!isOwner) return <div>{header}{notice("Only the repository's admins can see its storage.")}</div>;
  if (error) return <div>{header}{notice(error)}</div>;
  if (!storage) {
    return (
      <div>
        {header}
        <div className="bg-fh-surface border border-fh-border rounded-md divide-y divide-fh-border" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <div key={i} className="px-4 py-3"><Skeleton className="h-4 w-2/3" /></div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div data-testid="lfs-settings">
      {header}
      <LfsStorageView storage={storage} handle={handle} />
      <div className="mt-8"><LfsLocksPanel token={token} handle={handle} repoName={repoName} /></div>
    </div>
  );
}

/** The storage numbers themselves, once loaded. */
export function LfsStorageView({ storage, handle }: { storage: RepoLfsStorage; handle: string }) {
  const { repo, owner } = storage;
  // What counts toward the repository's cap: what it stores, less what a fork inherited (#349).
  const repoUsed = repo.bytes - repo.inheritedBytes;
  return (
    <>
      {!storage.enabled && <div className="mb-4">{notice("Git LFS is turned off on this server: pushes of LFS files are refused.")}</div>}
      <div className="bg-fh-surface border border-fh-border rounded-md">
        <dl className="divide-y divide-fh-border">
          <InfoRow label="This repository">
            <span className="text-fh-fg">
              {repo.objects === 0 ? "No files in Git LFS yet" : `${plural(repo.objects, "file", "files")} · ${formatBytes(repo.bytes)}`}
            </span>
            {repo.inheritedObjects > 0 && (
              <p className="text-fh-sm mt-1">
                {plural(repo.inheritedObjects, "file", "files")} ({formatBytes(repo.inheritedBytes)}) came with the fork: they're
                shared with the repository this one was forked from, and don't count toward this repository's limit or the storage
                below.
              </p>
            )}
            {repo.quotaBytes !== undefined && (
              <div className="mt-2">
                <p>
                  <span className="text-fh-fg">{formatBytes(repoUsed)}</span> of {formatLimit(repo.quotaBytes)} used by this repository
                </p>
                <UsageBar used={repoUsed} cap={repo.quotaBytes} label="This repository's Git LFS storage used" />
                {repoUsed >= repo.quotaBytes && (
                  <p className="text-fh-sm text-fh-danger-fg mt-2">Full: pushes that add LFS files to this repository are refused until some are removed.</p>
                )}
              </div>
            )}
          </InfoRow>
          <InfoRow label="Storage used">
            {owner.quotaBytes === null ? (
              <span>
                <span className="text-fh-fg">{formatBytes(owner.bytes)}</span> across {handle}'s repositories. This server sets no limit.
              </span>
            ) : (
              <div>
                <p>
                  <span className="text-fh-fg">{formatBytes(owner.bytes)}</span> of {formatLimit(owner.quotaBytes)} used across {handle}'s
                  repositories
                </p>
                <UsageBar used={owner.bytes} cap={owner.quotaBytes} label="Git LFS storage used" />
                {owner.bytes >= owner.quotaBytes && (
                  <p className="text-fh-sm text-fh-danger-fg mt-2">Full: pushes that add LFS files are refused until some are removed.</p>
                )}
              </div>
            )}
          </InfoRow>
          <InfoRow label="Largest file">{formatLimit(storage.maxObjectBytes)}</InfoRow>
        </dl>
      </div>
      <p className="text-fh-sm text-fh-fg-muted mt-3">
        To keep a kind of file in Git LFS, run{" "}
        <code className="font-mono text-fh-xs bg-fh-surface-muted rounded px-1.5 py-0.5">git lfs track "*.glb"</code> in a clone,
        then commit and push as usual. A file no repository uses any more is deleted a day later.
      </p>
    </>
  );
}

/** How full a storage cap is: blue, amber from 80%, red when full. */
function UsageBar({ used, cap, label }: { used: number; cap: number; label: string }) {
  const pct = Math.min(100, (used / cap) * 100);
  return (
    <div
      className="mt-2 h-2 max-w-sm rounded-full bg-fh-surface-muted overflow-hidden"
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div
        className={cx(
          "h-full rounded-full",
          pct >= 100 ? "bg-fh-danger-emphasis" : pct >= 80 ? "bg-fh-warning-emphasis" : "bg-fh-accent-emphasis",
        )}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

type SectionKey = "general" | "topics" | "collaborators" | "pulls" | "branches" | "tags" | "labels" | "webhooks" | "deploy-keys" | "lfs" | "danger";

export function RepoSettingsTab({ token, handle, repoName, canAdmin }: Props) {
  const [section, setSection] = useState<SectionKey>("general");
  const fullName = `${handle}/${repoName}`;
  // The server's answer (#217): a personal repo's owner, or an org repo's org
  // owners. Not "the URL handle is mine" — for an org repo it never is.
  const isOwner = canAdmin;

  const nav: { key: SectionKey; label: string; icon: string; danger?: boolean }[] = [
    { key: "general", label: "General", icon: GEAR },
    { key: "topics", label: "Topics", icon: BOOKMARK },
    { key: "collaborators", label: "Collaborators", icon: PEOPLE },
    { key: "pulls", label: "Pull requests", icon: MERGE },
    { key: "branches", label: "Branches", icon: BRANCH },
    { key: "tags", label: "Tags", icon: TAG },
    { key: "labels", label: "Labels", icon: LABEL },
    { key: "webhooks", label: "Webhooks", icon: WEBHOOK },
    { key: "deploy-keys", label: "Deploy keys", icon: KEY },
    { key: "lfs", label: "Git LFS", icon: DATABASE },
    { key: "danger", label: "Danger zone", icon: ALERT, danger: true },
  ];

  return (
    <div className="flex flex-col md:flex-row gap-6">
      {/* Section nav */}
      <nav className="md:w-52 shrink-0" aria-label="Settings">
        <ul className="flex md:flex-col gap-0.5 overflow-x-auto md:overflow-visible">
          {nav.map((s) => {
            const active = section === s.key;
            return (
              <li key={s.key} className="shrink-0">
                <button
                  onClick={() => setSection(s.key)}
                  aria-current={active ? "page" : undefined}
                  className={cx(
                    "w-full flex items-center gap-2 px-3 py-1.5 text-fh-base rounded-md whitespace-nowrap transition-colors cursor-pointer text-left",
                    active
                      ? s.danger
                        ? "font-semibold text-fh-danger-fg bg-fh-danger-muted"
                        : "font-semibold text-fh-fg bg-fh-surface-muted"
                      : s.danger
                        ? "text-fh-danger-fg hover:bg-fh-danger-muted"
                        : "text-fh-fg-muted hover:text-fh-fg hover:bg-fh-surface-muted",
                  )}
                >
                  <span className={cx("inline-flex shrink-0", active && !s.danger ? "text-fh-fg" : undefined)}>
                    <Icon path={s.icon} size={16} />
                  </span>
                  {s.label}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      {/* Content */}
      <div className="flex-1 min-w-0">
        {section === "general" && <GeneralSection token={token} handle={handle} repoName={repoName} isOwner={isOwner} />}
        {section === "topics" && <TopicsSection token={token} handle={handle} repoName={repoName} />}
        {section === "collaborators" && <CollaboratorsSection token={token} handle={handle} repoName={repoName} />}
        {section === "pulls" && (
          <>
            <MergePolicySection token={token} handle={handle} repoName={repoName} isOwner={isOwner} />
            <CommitMessageSettings token={token} handle={handle} repoName={repoName} isOwner={isOwner} />
            <div className="mt-4 space-y-3">
              <SettingToggle token={token} handle={handle} repoName={repoName} isOwner={isOwner} field="allowAutoMerge" title="Allow auto-merge"
                description="Let people arm a pull request to merge itself once its checks and reviews pass." />
              <SettingToggle token={token} handle={handle} repoName={repoName} isOwner={isOwner} field="autoCloseIssues" title="Auto-close linked issues"
                description="When a pull request that says “Closes #N” merges, close those issues." />
              <SettingToggle token={token} handle={handle} repoName={repoName} isOwner={isOwner} field="suggestUpdateBranch" title="Always suggest updating pull request branches"
                description="Offer “Update branch” whenever a pull request's branch is behind its base." />
            </div>
            <HeadBranchCleanup token={token} handle={handle} repoName={repoName} isOwner={isOwner} />
          </>
        )}
        {section === "branches" && <BranchesSection token={token} handle={handle} repoName={repoName} isOwner={isOwner} />}
        {section === "tags" && <TagsSection token={token} handle={handle} repoName={repoName} isOwner={isOwner} />}
        {section === "labels" && <LabelsSection token={token} handle={handle} repoName={repoName} />}
        {section === "webhooks" && <WebhooksSection token={token} handle={handle} repoName={repoName} />}
        {section === "deploy-keys" && <DeployKeysSection token={token} handle={handle} repoName={repoName} isOwner={isOwner} />}
        {section === "lfs" && <LfsSection token={token} handle={handle} repoName={repoName} isOwner={isOwner} />}
        {section === "danger" && <DangerSection token={token} handle={handle} repoName={repoName} fullName={fullName} isOwner={isOwner} />}
      </div>
    </div>
  );
}
