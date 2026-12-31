import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { getCommit, getCommitDiff, getCommitStatuses, getContributors, listCommits } from "../../api";
import type { CheckSummary, CommitDetail, CommitInfo, FileDiff } from "../../types";
import { CheckStatusIcon, checkState } from "./ci/ciShared";
import { PRFileTree } from "./pulls/PRFileTree";
import { changedFilePath, fileAnchorId } from "./pulls/fileTree";
import { extensionForFilename, resolveFileDiffViewer } from "../../views/fileDiffViewerRegistry";
import { ComputeTierPill, useComputeTier, useFileDiffMeta } from "../../views/diffViewers/computeTierUi";
import { needsFileDiffMeta } from "../../lib/computeTier";
import { useSemanticExtensions } from "../../lib/fhrFormats";
import { Avatar, Button, EmptyState, Icons, RelativeTime, Skeleton, TextInput, Tooltip, cx } from "../../ui";
import {
  ChangeTypeBadge,
  ChevronRightIcon,
  CommitNodeIcon,
  DiffCounts,
  DiffStatBar,
  FileIcon,
  ShaChip,
  SignatureBadge,
  formatDayHeading,
} from "./commitUi";
import { useStoredFlag, wideViewport } from "../../lib/storedFlag";
import { SidebarToggle } from "./SidebarToggle";
import { COMMITS_PER_PAGE, commitListQuery, commitListUrl } from "./commitHistory";

type Props = {
  token: string;
  handle: string;
  repoName: string;
  defaultBranch: string;
  splat: string;
};

/** Split a commit message into its subject (first line) and trailing body. */
function splitMessage(commit: { subject: string; message: string }): { subject: string; body: string } {
  const subject = commit.subject;
  const body = commit.message.startsWith(subject)
    ? commit.message.slice(subject.length).trim()
    : commit.message === subject
      ? ""
      : commit.message.trim();
  return { subject, body };
}

function groupByDate(commits: CommitInfo[]): Array<{ date: string; commits: CommitInfo[] }> {
  const order: string[] = [];
  const groups = new Map<string, CommitInfo[]>();
  for (const c of commits) {
    const key = formatDayHeading(c.date);
    if (!groups.has(key)) {
      groups.set(key, []);
      order.push(key);
    }
    groups.get(key)!.push(c);
  }
  return order.map((date) => ({ date, commits: groups.get(date)! }));
}

// ─── File diff card ─────────────────────────────────────────────────────────────
// Restyled CHROME around the manifest-driven diff viewers. The viewer itself
// (text / binary fallback / semantic FHR change-tree + 3D) is resolved and
// rendered unchanged — this only frames it in the shared card anatomy.

export function FileDiffCard({
  file,
  sha,
  base,
  token,
}: {
  file: FileDiff;
  sha: string;
  base: string;
  token: string;
}) {
  const [expanded, setExpanded] = useState(true);
  const displayPath =
    file.status === "renamed"
      ? `${file.oldPath} → ${file.newPath}`
      : file.status === "deleted"
        ? file.oldPath
        : file.newPath;
  const blobPath = changedFilePath(file);
  const filename = blobPath.split("/").pop() ?? "";
  const semanticExtensions = useSemanticExtensions();
  const Viewer = resolveFileDiffViewer(filename, semanticExtensions);
  // Compute-tier chrome, semantic files only: the header pill owns the tier,
  // the viewer renders it; both share one cached metadata fetch (#66 P4).
  // The pill's metadata is fetched only once the pill is engaged — it costs a
  // handful of git spawns and fills a dropdown most viewers never open.
  const ext = extensionForFilename(filename);
  const isSemantic = semanticExtensions.has(ext);
  const [tier, changeTier] = useComputeTier(ext, blobPath);
  const [pillEngaged, setPillEngaged] = useState(false);
  const meta = useFileDiffMeta(
    token,
    base,
    blobPath,
    sha,
    needsFileDiffMeta({ semantic: isSemantic, pillEngaged }),
    file.status === "renamed" ? file.oldPath : undefined,
  );

  return (
    <div id={fileAnchorId(blobPath)} className="scroll-mt-16 rounded-md border border-fh-border bg-fh-surface">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        aria-label={expanded ? `Collapse ${displayPath}` : `Expand ${displayPath}`}
        onClick={() => setExpanded((e) => !e)}
        onKeyDown={(e) => {
          // Keys pressed on the header itself only. Enter/Space on a control
          // inside it (the file link, the compute-tier pill) bubbles up here
          // too, and toggling + preventDefault would collapse the card and
          // swallow that control's own action (open the file, open the menu).
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setExpanded((x) => !x);
          }
        }}
        className={cx(
          "sticky top-14 z-10 flex cursor-pointer select-none items-center gap-2 border-b border-fh-border bg-fh-surface-muted px-2.5 py-2",
          expanded ? "rounded-t-md" : "rounded-md border-b-transparent",
        )}
      >
        <span className="flex flex-shrink-0 items-center justify-center text-fh-fg-subtle">
          <ChevronRightIcon size={14} className={cx("transition-transform", expanded && "rotate-90")} />
        </span>
        <FileIcon size={14} className="flex-shrink-0 text-fh-fg-subtle" />
        <Link
          to={`${base}/blob/${sha}/${blobPath}`}
          className="min-w-0 flex-1 truncate font-mono text-fh-sm text-fh-fg no-underline hover:text-fh-accent-fg hover:underline"
          onClick={(e) => e.stopPropagation()}
          title={displayPath}
        >
          {displayPath}
        </Link>
        <div className="flex flex-shrink-0 items-center gap-2.5">
          {isSemantic && (
            <ComputeTierPill
              tier={tier}
              onChange={changeTier}
              meta={meta}
              onActivate={() => setPillEngaged(true)}
            />
          )}
          <DiffCounts additions={file.additions} deletions={file.deletions} />
          <ChangeTypeBadge status={file.status} />
        </div>
      </div>

      {expanded && (
        <div className="overflow-hidden rounded-b-md">
          <Viewer
            file={file}
            repoBase={base}
            headRef={sha}
            token={token}
            computeTier={isSemantic ? tier : undefined}
            onComputeTierChange={changeTier}
          />
        </div>
      )}
    </div>
  );
}

// ─── Commit detail ──────────────────────────────────────────────────────────────

// ─── commit page bits (#215) ────────────────────────────────────────────────────

/** Whether the commit page's file tree is shown — a per-browser preference. */
const FILE_TREE_KEY = "fh.commit.fileTree";

function BrowseGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="m4.72 3.22-4.25 4.25a.75.75 0 0 0 0 1.06l4.25 4.25a.749.749 0 0 0 1.275-.326.749.749 0 0 0-.215-.734L2.06 8l3.72-3.72a.749.749 0 0 0-.326-1.275.749.749 0 0 0-.734.215Zm6.56 0a.751.751 0 0 0-1.042.018.751.751 0 0 0-.018 1.042L13.94 8l-3.72 3.72a.749.749 0 0 0 .326 1.275.749.749 0 0 0 .734-.215l4.25-4.25a.75.75 0 0 0 0-1.06Z" />
    </svg>
  );
}

function CommitDetailView({
  token,
  handle,
  repoName,
  sha,
  base,
}: {
  token: string;
  handle: string;
  repoName: string;
  sha: string;
  base: string;
}) {
  const [commit, setCommit] = useState<CommitDetail | null>(null);
  const [diffFiles, setDiffFiles] = useState<FileDiff[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [diffLoading, setDiffLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [treeShown, setTreeShown] = useStoredFlag(FILE_TREE_KEY, wideViewport());
  const [fileFilter, setFileFilter] = useState("");

  useEffect(() => {
    setLoading(true);
    setDiffLoading(true);
    setDiffFiles(null);
    setError(null);
    getCommit(token, handle, repoName, sha)
      .then(setCommit)
      .catch((e) => setError(e instanceof Error ? e.message : "Not found"))
      .finally(() => setLoading(false));
    getCommitDiff(token, handle, repoName, sha)
      .then((d) => setDiffFiles(d.files))
      .catch(() => setDiffFiles([]))
      .finally(() => setDiffLoading(false));
  }, [token, handle, repoName, sha]);

  const backLink = (
    <Link
      to={`${base}/commits`}
      className="mb-4 inline-flex items-center gap-1.5 text-fh-sm text-fh-fg-muted no-underline hover:text-fh-accent-fg"
    >
      <Icons.ChevronDownIcon size={14} className="rotate-90" />
      All commits
    </Link>
  );

  if (loading) {
    return (
      <div>
        {backLink}
        <div className="space-y-4">
          <div className="rounded-md border border-fh-border bg-fh-surface">
            <div className="space-y-3 p-4 sm:p-5">
              <Skeleton variant="text" width="55%" height={16} />
              <Skeleton variant="text" width="35%" />
            </div>
            <div className="border-t border-fh-border bg-fh-canvas px-4 py-3 sm:px-5">
              <Skeleton variant="text" width={200} />
            </div>
          </div>
          {[0, 1].map((i) => (
            <div key={i} className="rounded-md border border-fh-border bg-fh-surface">
              <div className="h-10 rounded-t-md border-b border-fh-border bg-fh-surface-muted" />
              <div className="space-y-2 p-4">
                {[0, 1, 2, 3].map((j) => (
                  <Skeleton key={j} variant="text" />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (error || !commit) {
    return (
      <div>
        {backLink}
        <div className="rounded-md border border-fh-border bg-fh-surface">
          <EmptyState
            icon={<CommitNodeIcon size={28} />}
            title="Commit not found"
            description={error ?? "This commit could not be loaded."}
            actions={
              <Link to={`${base}/commits`} className="no-underline">
                <Button variant="default">Back to commits</Button>
              </Link>
            }
          />
        </div>
      </div>
    );
  }

  const { subject, body } = splitMessage(commit);
  const filterText = fileFilter.trim().toLowerCase();
  const treeFiles = (diffFiles ?? [])
    .map((f) => ({ path: changedFilePath(f), status: f.status }))
    .filter((f) => !filterText || f.path.toLowerCase().includes(filterText));
  const totalAdditions = diffFiles?.reduce((s, f) => s + f.additions, 0) ?? 0;
  const totalDeletions = diffFiles?.reduce((s, f) => s + f.deletions, 0) ?? 0;
  const fileCount = diffFiles?.length ?? 0;

  return (
    <div>
      {backLink}

      {/* Header, GitHub's anatomy (#215): "Commit <hash>" and Browse files, the
          author line, then the message in a box whose foot carries the parents
          and the hash. */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h1 className="flex flex-wrap items-center gap-2 text-fh-2xl font-normal text-fh-fg">
          Commit
          <code className="rounded-md bg-fh-surface-muted px-2 py-0.5 font-mono text-fh-xl">{commit.sha.slice(0, 7)}</code>
        </h1>
        <Link to={`${base}/tree/${commit.sha}`} className="no-underline">
          <Button variant="default" leadingIcon={<BrowseGlyph />}>
            Browse files
          </Button>
        </Link>
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-fh-sm">
        <Avatar name={commit.authorName} size={20} title={commit.authorEmail} />
        <span className="font-semibold text-fh-fg">{commit.authorName}</span>
        <span className="text-fh-fg-muted">
          committed <RelativeTime date={commit.date} />
        </span>
        <SignatureBadge signature={commit.signature} />
      </div>
      <div className="mb-4 rounded-md border border-fh-border bg-fh-surface">
        <div className="p-4 sm:p-5">
          <h2 className="font-mono text-fh-base font-semibold leading-snug text-fh-fg break-words">{subject}</h2>
          {body && (
            <pre className="mt-3 whitespace-pre-wrap break-words font-mono text-fh-sm leading-relaxed text-fh-fg-muted">
              {body}
            </pre>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2 border-t border-fh-border bg-fh-canvas px-4 py-2.5 text-fh-sm sm:px-5">
          {commit.parents.length > 0 && (
            <span className="flex items-center gap-1.5 text-fh-sm text-fh-fg-muted">
              <span>
                {commit.parents.length} {commit.parents.length > 1 ? "parents" : "parent"}
              </span>
              {commit.parents.map((p) => (
                <Link
                  key={p}
                  to={`${base}/commits/${p}`}
                  className="font-mono text-fh-xs text-fh-accent-fg no-underline hover:underline"
                >
                  {p.slice(0, 7)}
                </Link>
              ))}
            </span>
          )}
          <span className="flex items-center gap-1.5 text-fh-fg-muted">
            commit
            {/* The full hash where there is room for it, the short one where not;
                either copies the full hash. */}
            <ShaChip sha={commit.sha} length={40} className="hidden md:inline-flex" />
            <ShaChip sha={commit.sha} className="md:hidden" />
          </span>
        </div>
        {diffFiles && fileCount > 0 && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-fh-border px-4 py-2.5 text-fh-sm sm:px-5">
            <span className="font-semibold text-fh-fg">
              {fileCount} {fileCount === 1 ? "file" : "files"} changed
            </span>
            <span className="ml-auto flex items-center gap-2">
              <DiffCounts additions={totalAdditions} deletions={totalDeletions} />
              <DiffStatBar additions={totalAdditions} deletions={totalDeletions} />
            </span>
          </div>
        )}
      </div>

      {/* Diff */}
      {diffLoading ? (
        <div className="space-y-4">
          {[...Array(commit.changedFiles.length || 2)].map((_, i) => (
            <div key={i} className="rounded-md border border-fh-border bg-fh-surface">
              <div className="h-10 rounded-t-md border-b border-fh-border bg-fh-surface-muted" />
              <div className="space-y-2 p-4">
                {[0, 1, 2, 3].map((j) => (
                  <Skeleton key={j} variant="text" />
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : diffFiles && diffFiles.length > 0 ? (
        // GitHub's anatomy (#215): a full-width rule under the header, then the
        // changed-files tree as a left pane with its own divider — for every
        // commit, with a filter, hideable and remembered — and the diffs filling
        // the rest. Sticky offsets clear the site header (h-14), which stays pinned.
        <div className="-mx-4 flex flex-col border-t border-fh-border md:flex-row lg:-mx-8">
          {treeShown && (
            // The pane stretches to the row's height so its divider runs the whole
            // way down beside the diffs; only what's inside it is sticky.
            <aside
              aria-label="Changed files"
              className="w-full shrink-0 border-b border-fh-border md:w-72 md:border-b-0 md:border-r"
            >
              <div className="px-4 py-4 md:sticky md:top-14 md:max-h-[calc(100vh-3.5rem)] md:overflow-y-auto lg:pl-8">
                <TextInput
                  sizing="md"
                  type="search"
                  value={fileFilter}
                  onChange={(e) => setFileFilter(e.target.value)}
                  placeholder="Filter files…"
                  aria-label="Filter changed files"
                  className="mb-3 w-full"
                />
                {treeFiles.length > 0 ? (
                  <PRFileTree files={treeFiles} showViewed={false} />
                ) : (
                  <p className="px-1 py-2 text-fh-sm text-fh-fg-subtle">No changed files match.</p>
                )}
              </div>
            </aside>
          )}
          <div className="min-w-0 flex-1 px-4 py-4 lg:pr-8">
            <div className="mb-3 hidden md:flex">
              <SidebarToggle shown={treeShown} onToggle={setTreeShown} />
            </div>
            <div className="space-y-4">
              {diffFiles.map((file, i) => (
                <FileDiffCard key={i} file={file} sha={sha} base={base} token={token} />
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="rounded-md border border-fh-border bg-fh-surface">
          <EmptyState
            icon={<FileIcon size={28} />}
            title={commit.changedFiles.length === 0 ? "Empty commit" : "Diff unavailable"}
            description={
              commit.changedFiles.length === 0
                ? "This commit doesn't change any files."
                : "The diff for this commit could not be loaded."
            }
          />
        </div>
      )}
    </div>
  );
}

// ─── Commit row ─────────────────────────────────────────────────────────────────

function CommitRow({ commit, base, status }: { commit: CommitInfo; base: string; status?: CheckSummary }) {
  const { subject, body } = splitMessage(commit);
  const [open, setOpen] = useState(false);

  return (
    <div className="group flex items-start gap-3 px-3 py-3 transition-colors hover:bg-fh-surface-muted/50 sm:px-4">
      <Avatar name={commit.authorName} size={28} className="mt-0.5" title={commit.authorEmail} />
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <Link
            to={`${base}/commits/${commit.sha}`}
            className="text-fh-base font-semibold leading-snug text-fh-fg no-underline break-words hover:text-fh-accent-fg"
          >
            {subject}
          </Link>
          {body && (
            <button
              type="button"
              onClick={() => setOpen((o) => !o)}
              aria-expanded={open}
              aria-label="Toggle commit description"
              className={cx(
                "mt-0.5 inline-flex h-5 flex-shrink-0 items-center rounded border px-1.5 text-fh-fg-muted transition-colors",
                open
                  ? "border-fh-border-strong bg-fh-surface-muted"
                  : "border-fh-border bg-fh-surface-muted hover:border-fh-border-strong",
              )}
            >
              <span className="text-[13px] leading-none tracking-tight">…</span>
            </button>
          )}
        </div>
        {open && body && (
          <pre className="mt-2 max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-fh-surface-muted px-3 py-2 font-sans text-fh-sm leading-relaxed text-fh-fg-muted">
            {body}
          </pre>
        )}
        <div className="mt-1 flex items-center gap-1.5 text-fh-sm text-fh-fg-muted">
          <span className="font-medium text-fh-fg-muted">{commit.authorName}</span>
          <span aria-hidden="true">·</span>
          <RelativeTime date={commit.date} />
        </div>
      </div>
      <div className="flex flex-shrink-0 items-center gap-2 pt-0.5">
        <SignatureBadge signature={commit.signature} />
        {status && (
          <Link
            to={`${base}/actions`}
            className="inline-flex items-center no-underline"
            title="View workflow runs"
            aria-label="Commit checks"
          >
            <CheckStatusIcon state={checkState(status)} size={15} />
          </Link>
        )}
        <ShaChip sha={commit.sha} />
      </div>
    </div>
  );
}

// ─── Commits list ───────────────────────────────────────────────────────────────

function CommitsList({ token, handle, repoName, defaultBranch, base }: Props & { base: string }) {
  // A file's or folder's history is this list with `?path=` (#224).
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const query = commitListQuery(search, defaultBranch);
  const { ref, path, page, author, since, until } = query;
  const filtered = !!(author || since || until);
  const [authors, setAuthors] = useState<string[]>([]);
  const [commits, setCommits] = useState<CommitInfo[]>([]);
  const [statuses, setStatuses] = useState<Record<string, CheckSummary>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    setError(null);
    setStatuses({});
    listCommits(token, handle, repoName, ref, { path: path ?? undefined, page, perPage: COMMITS_PER_PAGE, author, since, until })
      .then((d) => {
        setCommits(d.commits);
        // Batch-fetch CI status for the visible shas (best-effort; empty when no CI).
        getCommitStatuses(token, handle, repoName, d.commits.map((c) => c.sha))
          .then((s) => setStatuses(s.statuses))
          .catch(() => setStatuses({}));
      })
      .catch((e) => setError(e instanceof Error ? e.message : "Failed"))
      .finally(() => setLoading(false));
  }, [token, handle, repoName, ref, path, page, author, since, until]);

  // The author filter's choices: who has committed on this ref (#256).
  useEffect(() => {
    getContributors(token, handle, repoName, ref)
      .then((d) => setAuthors(d.contributors.map((c) => c.name)))
      .catch(() => setAuthors([]));
  }, [token, handle, repoName, ref]);

  /** GitHub's filter bar: an author and a date range, kept in the URL. */
  const filterBar = (
    <div className="mb-4 flex flex-wrap items-center gap-2 text-fh-sm">
      <select
        aria-label="Filter by author"
        value={author ?? ""}
        onChange={(e) => navigate(commitListUrl(base, { ...query, author: e.target.value || undefined, page: 1 }, defaultBranch))}
        className="h-8 rounded-md border border-fh-border bg-fh-surface px-2 text-fh-sm text-fh-fg"
      >
        <option value="">All users</option>
        {[...new Set([...(author ? [author] : []), ...authors])].map((a) => <option key={a} value={a}>{a}</option>)}
      </select>
      <label className="inline-flex items-center gap-1.5 text-fh-fg-muted">
        Since
        <input
          type="date"
          aria-label="Since"
          value={since ?? ""}
          onChange={(e) => navigate(commitListUrl(base, { ...query, since: e.target.value || undefined, page: 1 }, defaultBranch))}
          className="h-8 rounded-md border border-fh-border bg-fh-surface px-2 text-fh-sm text-fh-fg"
        />
      </label>
      <label className="inline-flex items-center gap-1.5 text-fh-fg-muted">
        Until
        <input
          type="date"
          aria-label="Until"
          value={until ?? ""}
          onChange={(e) => navigate(commitListUrl(base, { ...query, until: e.target.value || undefined, page: 1 }, defaultBranch))}
          className="h-8 rounded-md border border-fh-border bg-fh-surface px-2 text-fh-sm text-fh-fg"
        />
      </label>
      {filtered && (
        <Link
          to={commitListUrl(base, { ref, path, page: 1 }, defaultBranch)}
          className="text-fh-xs text-fh-accent-fg no-underline hover:underline"
        >
          Clear filters
        </Link>
      )}
    </div>
  );

  if (loading) {
    return (
      <div className="space-y-6">
        {[0, 1].map((g) => (
          <div key={g}>
            <Skeleton variant="text" width={150} height={14} className="mb-3 ml-8" />
            <div className="ml-8 divide-y divide-fh-border rounded-md border border-fh-border bg-fh-surface">
              {[0, 1, 2].map((i) => (
                <div key={i} className="flex items-center gap-3 px-4 py-3">
                  <Skeleton variant="circle" width={28} height={28} />
                  <div className="flex-1 space-y-2">
                    <Skeleton variant="text" width="55%" />
                    <Skeleton variant="text" width="30%" />
                  </div>
                  <Skeleton width={74} height={26} />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-md border border-fh-border bg-fh-surface">
        <EmptyState
          icon={<CommitNodeIcon size={28} />}
          title="Couldn't load commits"
          description="This repository may not have any commits yet, or the branch is unavailable."
        />
      </div>
    );
  }

  if (commits.length === 0) {
    return (
      <div>
        {filterBar}
        <div className="rounded-md border border-fh-border bg-fh-surface">
          <EmptyState
            icon={<CommitNodeIcon size={28} />}
            title={filtered ? "No commits match these filters" : page > 1 ? "No older commits" : path ? `No commits change ${path}` : "No commits yet"}
            description={filtered || page > 1 || path ? `On ${ref}.` : "Push your first commit to see the history here."}
          />
        </div>
      </div>
    );
  }

  const groups = groupByDate(commits);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-1.5 text-fh-sm text-fh-fg-muted">
        <CommitNodeIcon size={16} className="text-fh-fg-subtle" />
        {path ? (
          <>
            <span>History for</span>
            <span className="font-mono text-fh-xs font-semibold text-fh-fg break-all">{path}</span>
            <span>on</span>
          </>
        ) : (
          <span>Commits on</span>
        )}
        <span className="rounded-full border border-fh-border bg-fh-surface-muted px-2 py-0.5 font-mono text-fh-xs text-fh-fg">
          {ref}
        </span>
        {path && (
          <Link
            to={commitListUrl(base, { ref, path: null, page: 1 }, defaultBranch)}
            className="ml-1 text-fh-xs text-fh-accent-fg no-underline hover:underline"
          >
            Show all commits
          </Link>
        )}
      </div>

      {filterBar}

      <ol className="relative space-y-6 before:absolute before:bottom-3 before:left-[9px] before:top-3 before:w-px before:bg-fh-border">
        {groups.map(({ date, commits: dayCommits }) => (
          <li key={date}>
            <h3 className="relative mb-3 flex items-center gap-2">
              <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full bg-fh-canvas text-fh-fg-subtle ring-4 ring-fh-canvas">
                <CommitNodeIcon size={16} />
              </span>
              <span className="text-fh-sm font-semibold text-fh-fg">Commits on {date}</span>
            </h3>
            <div className="ml-8 divide-y divide-fh-border rounded-md border border-fh-border bg-fh-surface">
              {dayCommits.map((commit) => (
                <CommitRow key={commit.sha} commit={commit} base={base} status={statuses[commit.sha]} />
              ))}
            </div>
          </li>
        ))}
      </ol>

      {/* GitHub's paging: Newer / Older (#224). A full page means there may be more. */}
      {(page > 1 || commits.length === COMMITS_PER_PAGE) && (
        <nav aria-label="Commit pages" className="mt-6 flex justify-center gap-2">
          {page > 1 ? (
            <Link to={commitListUrl(base, { ...query, page: page - 1 }, defaultBranch)} className="rounded-md border border-fh-border bg-fh-surface px-3 py-1.5 text-fh-sm font-medium text-fh-accent-fg no-underline hover:bg-fh-surface-muted">
              Newer
            </Link>
          ) : (
            <span className="rounded-md border border-fh-border px-3 py-1.5 text-fh-sm text-fh-fg-subtle">Newer</span>
          )}
          {commits.length === COMMITS_PER_PAGE ? (
            <Link to={commitListUrl(base, { ...query, page: page + 1 }, defaultBranch)} className="rounded-md border border-fh-border bg-fh-surface px-3 py-1.5 text-fh-sm font-medium text-fh-accent-fg no-underline hover:bg-fh-surface-muted">
              Older
            </Link>
          ) : (
            <span className="rounded-md border border-fh-border px-3 py-1.5 text-fh-sm text-fh-fg-subtle">Older</span>
          )}
        </nav>
      )}
    </div>
  );
}

// ─── Main export ────────────────────────────────────────────────────────────────

/**
 * The commit a `commits/<sha>` splat names, or null for the commit list. One
 * definition, because the repo page lays a commit's page out at full width
 * (#215) and the two must agree on which pages those are.
 */
export function commitShaFromSplat(splat: string): string | null {
  return splat.match(/^commits\/([0-9a-f]{4,40})$/i)?.[1] ?? null;
}

export function RepoCommitsTab({ token, handle, repoName, defaultBranch, splat }: Props) {
  const base = `/${handle}/${repoName}`;
  const sha = commitShaFromSplat(splat);
  if (sha) {
    return <CommitDetailView token={token} handle={handle} repoName={repoName} sha={sha} base={base} />;
  }
  return <CommitsList token={token} handle={handle} repoName={repoName} defaultBranch={defaultBranch} splat={splat} base={base} />;
}
