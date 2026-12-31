import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { fetchRawBlob, getPRFileDiff } from "../../../api";
import type { FileDiff, PRFileEntry } from "../../../types";
import type { RepoRef } from "../../../lib/autolink";
import { resolveFileDiffViewer, extensionForFilename } from "../../../views/fileDiffViewerRegistry";
import { ComputeTierPill, useComputeTier, useFileDiffMeta } from "../../../views/diffViewers/computeTierUi";
import { handoffFor, useForgeHandoff } from "../../../views/diffViewers/ForgeEmbed";
import { needsFileDiffMeta } from "../../../lib/computeTier";
import { useSemanticExtensions } from "../../../lib/fhrFormats";
import { Badge, Skeleton, cx } from "../../../ui";
import { ChevronRightIcon } from "./prShared";
import { CommentableTextDiff } from "./CommentableTextDiff";
import { fileAnchorId } from "./fileTree";
import { useNearScreen } from "../../../lib/nearScreen";
import { FileThreadList, groupThreads, type ReviewInteraction } from "./reviewShared";
import type { ReviewComment } from "../../../types";
import { CommentIcon } from "./reviewShared";

/**
 * One expandable per-file diff card. Text files render through the commentable
 * diff (line-hover → inline review threads); semantic (FHR) and binary files keep
 * the manifest-driven viewer, with any anchored review threads listed beneath.
 */
export function PRFileRow({
  token,
  handle,
  repoName,
  prNumber,
  file,
  base,
  headRef,
  baseRef,
  repoRef,
  comments,
  review,
  onToggleViewed,
  autoOpen = false,
  options = {},
}: {
  token: string;
  handle: string;
  repoName: string;
  prNumber: number;
  file: PRFileEntry;
  base: string;
  headRef: string;
  /** The PR's merge base: what a semantic diff here is against (FileDiffViewerProps.baseRef). */
  baseRef?: string;
  repoRef: RepoRef;
  comments: ReviewComment[];
  review: ReviewInteraction;
  /** Set when the viewer is signed in — enables the per-file Viewed tick (issue #119). */
  onToggleViewed?: (path: string, viewed: boolean) => void;
  /**
   * Start open, as GitHub does on a PR of modest size. The diff still loads
   * only once the card nears the screen, so a PR full of models doesn't fetch
   * (or open a 3D view for) every file at once.
   */
  autoOpen?: boolean;
  /**
   * The Files changed toolbar (#252): unified or split, hide whitespace, one
   * commit on its own, and the head commit the hidden lines are read from.
   */
  options?: { view?: "unified" | "split"; hideWhitespace?: boolean; commit?: string | null; headSha?: string | null };
}) {
  const fileComments = comments.filter((c) => c.filePath === file.path);
  const threads = groupThreads(fileComments);
  const openThreadCount = threads.filter((t) => !t.root.resolved).length;
  // Open from the start on a PR of modest size, or when a file carries review
  // conversation — unless the viewer already ticked it Viewed (a viewed file
  // starts collapsed, GitHub-style).
  // forge opened this page with its diff of this file (#357): open it to show that.
  const forgeHere = handoffFor(useForgeHandoff(), file.path);
  const [expanded, setExpanded] = useState(forgeHere || ((autoOpen || threads.length > 0) && !file.viewed));
  const cardRef = useRef<HTMLDivElement>(null);
  const nearScreen = useNearScreen(cardRef, expanded);
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const filename = file.path.split("/").pop() ?? file.path;
  const semanticExtensions = useSemanticExtensions();
  const Viewer = resolveFileDiffViewer(filename, semanticExtensions);
  const ext = extensionForFilename(filename);
  const isSemantic = semanticExtensions?.has(ext) ?? false;
  // Compute-tier chrome, semantic files only: the header pill owns the tier,
  // the viewer renders it; both share one cached metadata fetch (#66 P4).
  // The pill's metadata is fetched only once the pill is engaged — a PR full of
  // semantic assets must not spawn a request per collapsed row on page load.
  const [tier, changeTier] = useComputeTier(ext, file.path);
  const [pillEngaged, setPillEngaged] = useState(false);
  const meta = useFileDiffMeta(
    token,
    base,
    file.path,
    headRef,
    needsFileDiffMeta({ semantic: isSemantic, pillEngaged }),
    file.status === "renamed" ? file.oldPath : undefined,
    baseRef,
  );

  async function loadDiff() {
    if (loaded || diffLoading) return;
    setDiffLoading(true);
    try {
      const result = await getPRFileDiff(token, handle, repoName, prNumber, file.path, {
        commit: options.commit,
        hideWhitespace: options.hideWhitespace,
      });
      setDiff(result.files[0] ?? null);
    } catch {
      setDiff(null);
    } finally {
      setDiffLoading(false);
      setLoaded(true);
    }
  }

  /** The file at the head, as lines, for the diff's hidden-line expanders. */
  async function headLines(sha: string): Promise<string[] | null> {
    const blob = await fetchRawBlob(token, handle, repoName, file.path, sha);
    const text = await blob.text();
    const lines = text.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines;
  }

  async function toggle() {
    if (!expanded) await loadDiff();
    setExpanded((e) => !e);
  }

  // An open card loads its diff right away when it carries review threads,
  // otherwise once it nears the screen.
  if (expanded && !loaded && !diffLoading && (threads.length > 0 || nearScreen || forgeHere)) void loadDiff();

  const displayPath =
    file.status === "renamed" && file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;

  const statusTone =
    file.status === "added"
      ? "success"
      : file.status === "deleted"
        ? "danger"
        : file.status === "renamed"
          ? "warning"
          : "neutral";

  /** Ticking Viewed collapses the card (and vice-stays); unticking re-expands nothing. */
  function toggleViewed(e: React.ChangeEvent<HTMLInputElement>) {
    const next = e.target.checked;
    onToggleViewed?.(file.path, next);
    if (next) setExpanded(false);
  }

  return (
    <div ref={cardRef} id={fileAnchorId(file.path)} className="border border-fh-border rounded-md bg-fh-surface overflow-hidden scroll-mt-16">
      <div
        className={cx(
          "flex items-center gap-2 px-3 py-2 cursor-pointer select-none bg-fh-canvas hover:bg-fh-surface-muted transition-colors",
          expanded && "border-b border-fh-border",
        )}
        onClick={toggle}
        role="button"
        aria-expanded={expanded}
      >
        <ChevronRightIcon
          size={12}
          className={cx("text-fh-fg-subtle shrink-0 transition-transform", expanded && "rotate-90")}
        />
        <Link
          to={`${base}/blob/${headRef}/${file.path}`}
          className="font-mono text-fh-sm text-fh-accent-fg hover:underline flex-1 min-w-0 truncate no-underline"
          onClick={(e) => e.stopPropagation()}
        >
          {displayPath}
        </Link>
        <div className="flex items-center gap-2 shrink-0 text-fh-xs font-mono">
          {isSemantic && (
            <ComputeTierPill
              tier={tier}
              onChange={changeTier}
              meta={meta}
              onActivate={() => setPillEngaged(true)}
            />
          )}
          {threads.length > 0 && (
            <Badge tone={openThreadCount > 0 ? "accent" : "neutral"} pill={false} className="font-sans gap-1">
              <CommentIcon size={11} />
              {threads.length}
            </Badge>
          )}
          {!file.binary && file.additions > 0 && (
            <span className="text-fh-success-fg font-semibold">+{file.additions}</span>
          )}
          {!file.binary && file.deletions > 0 && (
            <span className="text-fh-danger-fg font-semibold">−{file.deletions}</span>
          )}
          {file.binary && <span className="text-fh-fg-subtle">binary</span>}
          {file.status !== "modified" && (
            <Badge tone={statusTone} pill={false} className="font-sans">
              {file.status}
            </Badge>
          )}
          {onToggleViewed && (
            <label
              className="flex items-center gap-1 font-sans text-fh-xs text-fh-fg-muted cursor-pointer select-none"
              onClick={(e) => e.stopPropagation()}
            >
              <input
                type="checkbox"
                className="accent-[var(--fh-accent-emphasis,currentColor)]"
                checked={file.viewed === true}
                onChange={toggleViewed}
              />
              Viewed
            </label>
          )}
        </div>
      </div>
      {expanded &&
        (diffLoading || !loaded ? (
          <div className="px-4 py-4 space-y-1.5">
            {[0, 1, 2, 3, 4].map((i) => (
              <Skeleton key={i} variant="text" width={`${50 + i * 10}%`} />
            ))}
          </div>
        ) : diff && !isSemantic ? (
          <CommentableTextDiff
            file={diff}
            filePath={file.path}
            threads={threads}
            repo={repoRef}
            review={review}
            view={options.view}
            loadFile={options.headSha && file.status !== "deleted" ? () => headLines(options.headSha!) : undefined}
          />
        ) : diff ? (
          <div className="bg-fh-surface">
            <Viewer
              file={diff}
              repoBase={base}
              headRef={headRef}
              baseRef={baseRef}
              token={token}
              computeTier={isSemantic ? tier : undefined}
              onComputeTierChange={changeTier}
            />
            {threads.length > 0 && (
              <div className="px-4 py-3 border-t border-fh-border">
                <FileThreadList threads={threads} repo={repoRef} review={review} />
              </div>
            )}
          </div>
        ) : threads.length > 0 ? (
          <div className="px-4 py-3">
            <FileThreadList threads={threads} repo={repoRef} review={review} />
          </div>
        ) : (
          <p className="px-4 py-3 text-fh-sm text-fh-fg-muted italic">No diff available.</p>
        ))}
    </div>
  );
}
