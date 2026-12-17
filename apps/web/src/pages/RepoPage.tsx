import { useEffect, useState } from "react";
import { refFromSplat } from "./repo/refs";
import { Link, useNavigate, useParams, useLocation } from "react-router-dom";
import { ApiError, createBranch, deleteRepo, dismissImportNotice, forkRepo, getRepo, getRepoSocial, listBranches, listIssues, listProjects, listPulls, retryImport, setWatchLevel, starRepo, syncFork, unstarRepo } from "../api";
import { Header } from "../components/Header";
import { Footer } from "../components/Footer";
import { NotFoundPage } from "./NotFoundPage";
import { Badge, Button, ConfirmDialog, DropdownItem, DropdownMenu, DropdownSeparator, Spinner, TabNav, TabItem, TextInput, useToast } from "../ui";
import { BellIcon, CheckIcon, ChevronDownIcon } from "../ui/icons";
import type { BranchInfo, Repo, RepoSocial, SyncForkResult, User, WatchLevel } from "../types";

import { LockIcon, RepoIcon } from "./listShared";
import { RepoBranchesTab } from "./repo/RepoBranchesTab";
import { RepoCodeTab } from "./repo/RepoCodeTab";
import { RepoCommitsTab, commitShaFromSplat } from "./repo/RepoCommitsTab";
import { RepoActionsTab } from "./repo/ci/RepoActionsTab";
import { RepoCompareTab } from "./repo/RepoCompareTab";
import { RepoForksTab } from "./repo/RepoForksTab";
import { RepoActivityTab } from "./repo/RepoActivityTab";
import { RepoInsightsTab } from "./repo/RepoInsightsTab";
import { RepoIssuesTab } from "./repo/RepoIssuesTab";
import { PULL_DETAIL, RepoPullsTab } from "./repo/RepoPullsTab";
import { RepoReleasesTab } from "./repo/RepoReleasesTab";
import { RepoProjectsTab } from "./repo/projects/RepoProjectsTab";
import { RepoSettingsTab } from "./repo/RepoSettingsTab";
import { RepoArchivedProvider, RepoPermissionProvider, repoPermission } from "./repo/permission";

type Props = {
  token: string;
  user: User;
  onLogout: () => void;
};

type Tab = "code" | "issues" | "pulls" | "projects" | "actions" | "commits" | "releases" | "insights" | "settings";

function tabFromPath(subpath: string): Tab {
  if (subpath.startsWith("issues")) return "issues";
  if (subpath.startsWith("pulls")) return "pulls";
  if (subpath.startsWith("projects")) return "projects";
  if (subpath.startsWith("actions")) return "actions";
  if (subpath.startsWith("commits")) return "commits";
  if (subpath.startsWith("releases") || subpath.startsWith("tags")) return "releases";
  if (subpath.startsWith("insights")) return "insights";
  if (subpath.startsWith("settings")) return "settings";
  return "code";
}

function GraphIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M1.5 1.75V13.5h13.75a.75.75 0 010 1.5H.75a.75.75 0 01-.75-.75V1.75a.75.75 0 011.5 0zm14.28 2.53l-5.25 5.25a.75.75 0 01-1.06 0L7 7.06 4.28 9.78a.751.751 0 01-1.042-.018.751.751 0 01-.018-1.042l3.25-3.25a.75.75 0 011.06 0L10 7.94l4.72-4.72a.751.751 0 011.042.018.751.751 0 01.018 1.042z" />
    </svg>
  );
}

function CodeIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
      <path fillRule="evenodd" d="M4.72 3.22a.75.75 0 011.06 1.06L2.06 8l3.72 3.72a.75.75 0 11-1.06 1.06L.47 8.53a.75.75 0 010-1.06l4.25-4.25zm6.56 0a.75.75 0 10-1.06 1.06L13.94 8l-3.72 3.72a.75.75 0 101.06 1.06l4.25-4.25a.75.75 0 000-1.06l-4.25-4.25z" />
    </svg>
  );
}

function IssueIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
      <path d="M8 9.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3z" />
      <path fillRule="evenodd" d="M8 0a8 8 0 100 16A8 8 0 008 0zM1.5 8a6.5 6.5 0 1113 0 6.5 6.5 0 01-13 0z" />
    </svg>
  );
}

function PRIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
      <path fillRule="evenodd" d="M7.177 3.073L9.573.677A.25.25 0 0110 .854v4.792a.25.25 0 01-.427.177L7.177 3.427a.25.25 0 010-.354zM3.75 2.5a.75.75 0 100 1.5.75.75 0 000-1.5zm-2.25.75a2.25 2.25 0 113 2.122v5.256a2.251 2.251 0 11-1.5 0V5.372A2.25 2.25 0 011.5 3.25zM11 2.5h-1V4h1a1 1 0 011 1v5.628a2.251 2.251 0 101.5 0V5A2.5 2.5 0 0011 2.5zm1 10.25a.75.75 0 111.5 0 .75.75 0 01-1.5 0zM3.75 12a.75.75 0 100 1.5.75.75 0 000-1.5z" />
    </svg>
  );
}

function ActionsIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
      <path fillRule="evenodd" d="M0 8a8 8 0 1116 0A8 8 0 010 8zm4.879-2.773 4.264 2.559a.25.25 0 010 .428l-4.264 2.559A.25.25 0 014.5 10.559V5.442a.25.25 0 01.379-.215z" />
    </svg>
  );
}

function CommitIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
      <path fillRule="evenodd" d="M10.5 7.75a2.5 2.5 0 11-5 0 2.5 2.5 0 015 0zm1.43.75a4.002 4.002 0 01-7.86 0H.75a.75.75 0 110-1.5h3.32a4.001 4.001 0 017.86 0h3.32a.75.75 0 110 1.5h-3.32z" />
    </svg>
  );
}

function ProjectIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
      <path fillRule="evenodd" d="M1.75 0h12.5C15.216 0 16 .784 16 1.75v12.5A1.75 1.75 0 0114.25 16H1.75A1.75 1.75 0 010 14.25V1.75C0 .784.784 0 1.75 0zM1.5 1.75v12.5c0 .138.112.25.25.25h12.5a.25.25 0 00.25-.25V1.75a.25.25 0 00-.25-.25H1.75a.25.25 0 00-.25.25zM11.75 3a.75.75 0 01.75.75v7.5a.75.75 0 01-1.5 0v-7.5a.75.75 0 01.75-.75zm-8 0a.75.75 0 01.75.75v4.5a.75.75 0 01-1.5 0v-4.5A.75.75 0 013.75 3zm4 0a.75.75 0 01.75.75v9a.75.75 0 01-1.5 0v-9A.75.75 0 017.75 3z" />
    </svg>
  );
}

function TagIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
      <path fillRule="evenodd" d="M2.5 7.775V2.75a.25.25 0 01.25-.25h5.025a.25.25 0 01.177.073l6.25 6.25a.25.25 0 010 .354l-5.025 5.025a.25.25 0 01-.354 0l-6.25-6.25a.25.25 0 01-.073-.177zm-1.5 0V2.75C1 1.784 1.784 1 2.75 1h5.025c.464 0 .91.184 1.238.513l6.25 6.25a1.75 1.75 0 010 2.474l-5.026 5.026a1.75 1.75 0 01-2.474 0l-6.25-6.25A1.75 1.75 0 011 7.775zM6 5a1 1 0 100 2 1 1 0 000-2z" />
    </svg>
  );
}

function SettingsIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
      <path fillRule="evenodd" d="M7.429 1.525a6.593 6.593 0 011.142 0c.036.003.108.036.137.146l.289 1.105c.147.56.55.967.997 1.189.174.086.341.183.501.29.417.278.97.423 1.53.27l1.102-.303c.11-.03.175.016.195.046.219.31.41.641.573.989.014.03.023.109-.063.17l-.948.709c-.447.334-.629.847-.57 1.343.018.148.028.298.028.45s-.01.302-.028.45c-.059.496.123 1.01.57 1.344l.948.708c.086.061.077.14.063.17a6.38 6.38 0 01-.573.99c-.02.029-.086.075-.195.045l-1.103-.303c-.559-.153-1.112-.008-1.529.27-.16.107-.327.204-.5.29-.449.222-.851.628-.998 1.189l-.289 1.105c-.029.11-.101.143-.137.146a6.593 6.593 0 01-1.142 0c-.036-.003-.108-.036-.137-.146l-.289-1.105c-.147-.56-.55-.967-.997-1.189a4.502 4.502 0 01-.501-.29c-.417-.278-.97-.423-1.53-.27l-1.102.303c-.11.03-.175-.016-.195-.046a6.381 6.381 0 01-.573-.989c-.014-.03-.023-.109.063-.17l.948-.709c.447-.334.629-.847.57-1.343A4.502 4.502 0 012 8c0-.152.01-.302.028-.45.059-.496-.123-1.01-.57-1.344l-.948-.708c-.086-.061-.077-.14-.063-.17a6.38 6.38 0 01.573-.99c.02-.029.086-.075.195-.045l1.103.303c.559.153 1.112.008 1.529-.27.16-.107.327-.204.5-.29.449-.222.851-.628.998-1.189l.289-1.105c.029-.11.101-.143.137-.146zM8 0c-.236 0-.47.01-.701.03-.743.065-1.29.615-1.458 1.261l-.29 1.106c-.017.066-.078.158-.211.224a5.001 5.001 0 00-.498.29c-.12.079-.247.112-.37.08L3.37 2.687c-.648-.178-1.32.03-1.711.567a7.9 7.9 0 00-.71 1.227c-.285.632-.109 1.355.353 1.824l.95.71c.056.043.128.147.128.285a4.5 4.5 0 000 .9c0 .138-.072.242-.129.285l-.95.71c-.461.469-.637 1.192-.352 1.824.2.446.437.87.71 1.227.39.537 1.063.745 1.711.567l1.103-.303c.123-.032.25 0 .37.08.16.107.327.204.497.29.134.066.195.158.212.224l.29 1.106c.167.646.715 1.196 1.457 1.26a8.094 8.094 0 001.402 0c.743-.064 1.29-.614 1.458-1.26l.29-1.106c.017-.066.078-.158.211-.224a5 5 0 00.498-.29c.12-.079.247-.112.37-.08l1.103.303c.648.178 1.32-.03 1.711-.567.273-.357.51-.781.71-1.227.285-.632.109-1.355-.353-1.824l-.95-.71c-.056-.043-.128-.147-.128-.285a4.5 4.5 0 000-.9c0-.138.072-.242.129-.285l.95-.71c.461-.469.637-1.192.352-1.824a7.9 7.9 0 00-.71-1.227c-.39-.537-1.063-.745-1.711-.567l-1.103.303c-.123.032-.25 0-.37-.08a5 5 0 00-.497-.29c-.134-.066-.195-.158-.212-.224L9.16 1.29C8.992.644 8.444.094 7.701.03A8.094 8.094 0 008 0zM6.5 8a1.5 1.5 0 113 0 1.5 1.5 0 01-3 0zM8 5a3 3 0 100 6 3 3 0 000-6z" />
    </svg>
  );
}

function StarIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M8 .25a.75.75 0 01.673.418l1.882 3.815 4.21.612a.75.75 0 01.416 1.279l-3.046 2.97.719 4.192a.75.75 0 01-1.088.791L8 12.347l-3.766 1.98a.75.75 0 01-1.088-.79l.72-4.194L.818 6.374a.75.75 0 01.416-1.28l4.21-.611L7.327.668A.75.75 0 018 .25zm0 2.445L6.615 5.5a.75.75 0 01-.564.41l-3.097.45 2.24 2.184a.75.75 0 01.216.664l-.528 3.084 2.769-1.456a.75.75 0 01.698 0l2.77 1.456-.53-3.084a.75.75 0 01.216-.664l2.24-2.183-3.096-.45a.75.75 0 01-.564-.41L8 2.694v.001z" />
    </svg>
  );
}

function StarFillIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className="text-fh-warning-fg">
      <path d="M8 .25a.75.75 0 01.673.418l1.882 3.815 4.21.612a.75.75 0 01.416 1.279l-3.046 2.97.719 4.192a.75.75 0 01-1.088.791L8 12.347l-3.766 1.98a.75.75 0 01-1.088-.79l.72-4.194L.818 6.374a.75.75 0 01.416-1.28l4.21-.611L7.327.668A.75.75 0 018 .25z" />
    </svg>
  );
}

function ForkIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M5 3.25a.75.75 0 11-1.5 0 .75.75 0 011.5 0zm0 2.122a2.25 2.25 0 10-1.5 0v.878A2.25 2.25 0 005.75 8.5h1.5v2.128a2.251 2.251 0 101.5 0V8.5h1.5a2.25 2.25 0 002.25-2.25v-.878a2.25 2.25 0 10-1.5 0v.878a.75.75 0 01-.75.75h-4.5A.75.75 0 015 6.25v-.878zm3.75 7.378a.75.75 0 11-1.5 0 .75.75 0 011.5 0zm3-8.75a.75.75 0 100-1.5.75.75 0 000 1.5z" />
    </svg>
  );
}

function SyncIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M8 2.5a5.487 5.487 0 00-4.131 1.869l1.204 1.204A.25.25 0 014.896 6H1.25A.25.25 0 011 5.75V2.104a.25.25 0 01.427-.177l1.38 1.38A7.001 7.001 0 0114.95 7.16a.75.75 0 11-1.49.178A5.501 5.501 0 008 2.5zM1.705 8.005a.75.75 0 01.834.656 5.501 5.501 0 009.592 2.97l-1.204-1.204a.25.25 0 01.177-.427h3.646a.25.25 0 01.25.25v3.646a.25.25 0 01-.427.177l-1.38-1.38A7.001 7.001 0 011.05 8.84a.75.75 0 01.656-.834z" />
    </svg>
  );
}

function WarnIcon({ className }: { className?: string }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className={className}>
      <path fillRule="evenodd" d="M8.22 1.754a.25.25 0 00-.44 0L1.698 13.132a.25.25 0 00.22.368h12.164a.25.25 0 00.22-.368L8.22 1.754zm-1.763-.707c.659-1.234 2.427-1.234 3.086 0l6.082 11.378A1.75 1.75 0 0114.082 15H1.918a1.75 1.75 0 01-1.543-2.575L6.457 1.047zM9 11a1 1 0 11-2 0 1 1 0 012 0zm-.25-5.25a.75.75 0 00-1.5 0v2.5a.75.75 0 001.5 0v-2.5z" />
    </svg>
  );
}

export function RepoPage({ token, user, onLogout }: Props) {
  const { handle, repoName, "*": splat = "" } = useParams<{ handle: string; repoName: string; "*": string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const activeTab = tabFromPath(splat);
  // A commit's page is read at the window's full width, like GitHub's (#215):
  // the diffs and their 3D viewports want every pixel, and the repo header and
  // tab bar widen with it so all three stay aligned. Every other page keeps the
  // centred column.
  const fullWidth =
    (activeTab === "commits" && commitShaFromSplat(splat) !== null) ||
    (activeTab === "code" && splat.startsWith("blob/")) || // the file page, #223
    (activeTab === "pulls" && PULL_DETAIL.exec(splat)?.[2] === "files"); // a PR's Files changed
  const column = fullWidth ? "max-w-none px-4 lg:px-8" : "max-w-[1280px] px-4";

  const [repo, setRepo] = useState<Repo | null>(null);
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [defaultBranch, setDefaultBranch] = useState("main");
  const [currentRef, setCurrentRef] = useState<string>("");

  const [openIssueCount, setOpenIssueCount] = useState<number | null>(null);
  const [openPrCount, setOpenPrCount] = useState<number | null>(null);
  const [openProjectCount, setOpenProjectCount] = useState<number | null>(null);

  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [forking, setForking] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<SyncForkResult | null>(null);
  // A failed GitHub import (#289): retry it, or delete the repository.
  const [retrying, setRetrying] = useState(false);
  // A private one's retry needs the person's GitHub token again: a failed import keeps none (#319).
  const [retryToken, setRetryToken] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Star/watch state (issue #88). Loaded separately from the repo so a failure
  // here never blocks the page; null keeps the buttons in a neutral state.
  const [social, setSocial] = useState<RepoSocial | null>(null);
  const [starBusy, setStarBusy] = useState(false);

  const { toast } = useToast();

  const h = handle!;
  const r = repoName!;

  useEffect(() => {
    setLoading(true);
    setNotFound(false);
    setError(null);
    getRepo(token, h, r)
      .then(async (repoData) => {
        // A renamed repository answers at its old name (#256): move to the current one.
        if (repoData.fullName && repoData.fullName.toLowerCase() !== `${h}/${r}`.toLowerCase()) {
          navigate(`/${repoData.fullName}${splat ? `/${splat}` : ""}${location.search}${location.hash}`, { replace: true });
          return;
        }
        const branchData = await listBranches(token, h, r);
        setRepo(repoData);
        setBranches(branchData.branches);
        setDefaultBranch(branchData.defaultBranch);
        // Restore selected branch from URL if present
        const refFromUrl = refFromSplat(splat, branchData.branches);
        setCurrentRef(refFromUrl ?? branchData.defaultBranch);
      })
      .catch((e) => {
        // A missing (or invisible-to-the-viewer) repo is the shared 404 page;
        // anything else is a genuine load failure and keeps the inline error.
        if (e instanceof ApiError && e.status === 404) setNotFound(true);
        else setError(e instanceof Error ? e.message : "Failed to load");
      })
      .finally(() => setLoading(false));

    listIssues(token, h, r, "open")
      .then((d) => setOpenIssueCount(d.issues.length))
      .catch(() => {});

    listPulls(token, h, r, "open")
      .then((d) => setOpenPrCount(d.pulls.length))
      .catch(() => {});

    getRepoSocial(token, h, r)
      .then(setSocial)
      .catch(() => {});

    refreshProjectCount();
  }, [token, h, r]);

  // A GitHub import runs in the background (#289), maybe after others (#308): check on it until it's done.
  const importUnderWay = repo?.importStatus === "importing" || repo?.importStatus === "queued";
  useEffect(() => {
    if (!importUnderWay) return;
    const timer = setInterval(() => {
      getRepo(token, h, r)
        .then(async (next) => {
          if (next.importStatus === "importing" || next.importStatus === "queued") {
            setRepo((cur) => (cur && cur.importStatus !== next.importStatus ? { ...cur, importStatus: next.importStatus } : cur));
            return;
          }
          const branchData = await listBranches(token, h, r);
          setBranches(branchData.branches);
          setDefaultBranch(branchData.defaultBranch);
          setCurrentRef(branchData.defaultBranch);
          setRepo(next);
        })
        .catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [importUnderWay, token, h, r]);

  async function handleRetryImport() {
    setRetrying(true);
    try {
      const { importStatus } = await retryImport(token, h, r, retryToken.trim());
      setRepo((cur) => cur && { ...cur, importStatus, importError: null });
      setRetryToken("");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not retry the import", { tone: "danger" });
    } finally {
      setRetrying(false);
    }
  }

  async function handleDismissNotice() {
    try {
      await dismissImportNotice(token, h, r);
      setRepo((cur) => cur && { ...cur, importNotice: null });
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not dismiss the note", { tone: "danger" });
    }
  }

  async function handleDeleteRepo() {
    setDeleting(true);
    try {
      await deleteRepo(token, h, r);
      toast(`Deleted ${h}/${r}`, { tone: "success" });
      navigate("/");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not delete this repository", { tone: "danger" });
      setDeleting(false);
    }
  }

  function refreshProjectCount() {
    listProjects(token, h, r, "open")
      .then((d) => setOpenProjectCount(d.projects.length))
      .catch(() => {});
  }

  // Follow the URL. The ref was read from it only on first load, so arriving at
  // tree/<hash> from a commit page, or going back/forward between refs, left
  // the listing on whatever ref the page started with.
  useEffect(() => {
    if (branches.length === 0) return;
    const fromUrl = refFromSplat(splat, branches);
    if (fromUrl && fromUrl !== currentRef) setCurrentRef(fromUrl);
    // currentRef is deliberately not a dependency: this follows the URL only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [splat, branches]);

  function handleRefChange(newRef: string) {
    setCurrentRef(newRef);
    navigate(`/${h}/${r}/tree/${newRef}`);
  }

  async function handleCreateBranch(name: string, from: string) {
    await createBranch(token, h, r, name, from);
    const { branches: newBranches } = await listBranches(token, h, r);
    setBranches(newBranches);
    handleRefChange(name);
  }

  async function handleFork() {
    setForking(true);
    try {
      const fork = await forkRepo(token, h, r);
      toast(`Forked to ${user.handle}/${fork.name}`, { tone: "success" });
      navigate(`/${user.handle}/${fork.name}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not fork this repository", { tone: "danger" });
    } finally {
      setForking(false);
    }
  }

  async function handleToggleStar() {
    if (!social || starBusy) return;
    setStarBusy(true);
    try {
      const res = social.viewerStarred ? await unstarRepo(token, h, r) : await starRepo(token, h, r);
      setSocial({ ...social, viewerStarred: res.starred, starCount: res.starCount });
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not update the star", { tone: "danger" });
    } finally {
      setStarBusy(false);
    }
  }

  async function handleSetWatch(level: WatchLevel) {
    if (!social) return;
    const previous = social.watchLevel;
    setSocial({ ...social, watchLevel: level }); // optimistic — the menu closes immediately
    try {
      const res = await setWatchLevel(token, h, r, level);
      // The server's count is authoritative; the level was already applied.
      setSocial((s) => (s ? { ...s, watcherCount: res.watcherCount } : s));
    } catch (e) {
      setSocial((s) => (s ? { ...s, watchLevel: previous } : s));
      toast(e instanceof Error ? e.message : "Could not update watching", { tone: "danger" });
    }
  }

  async function handleSync() {
    if (!repo?.parent) return;
    const upstream = `${repo.parent.handle}/${repo.parent.name}`;
    setSyncing(true);
    try {
      const result = await syncFork(token, h, r);
      setSyncResult(result);
      if (result.status === "up-to-date") {
        toast(`Already up to date with ${upstream}`, { tone: "info" });
      } else if (result.status === "fast-forwarded") {
        const n = result.behind;
        toast(`Synced ${n} commit${n === 1 ? "" : "s"} from ${upstream}`, { tone: "success" });
        // Refresh repo + branches so counts and the branch list reflect the pull.
        const [repoData, branchData] = await Promise.all([getRepo(token, h, r), listBranches(token, h, r)]);
        setRepo(repoData);
        setBranches(branchData.branches);
        setDefaultBranch(branchData.defaultBranch);
      } else {
        toast(`This fork has diverged from ${upstream}`, { tone: "warning" });
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not sync this fork", { tone: "danger" });
    } finally {
      setSyncing(false);
    }
  }

  const base = `/${h}/${r}`;

  if (loading) {
    return (
      <div className="min-h-screen flex flex-col bg-fh-canvas">
        <Header user={user} onLogout={onLogout} token={token} />
        <div className="flex-1 flex items-center justify-center py-32 text-fh-fg-muted gap-2">
          <Spinner size={16} /> Loading…
        </div>
      </div>
    );
  }

  // Missing repository → the shared 404 page (issue #109); the greedy
  // /:handle/:repoName route shadows the router's catch-all, so this is where
  // an unknown repo path lands.
  if (notFound) return <NotFoundPage />;

  if (error || !repo) {
    return (
      <div className="min-h-screen flex flex-col bg-fh-canvas">
        <Header user={user} onLogout={onLogout} token={token} />
        <div className="flex-1 max-w-4xl mx-auto px-4 py-16 text-center">
          <p className="text-fh-xl font-semibold text-fh-fg">Couldn't load this repository</p>
          <p className="text-fh-fg-muted mt-2">{error ?? "Something went wrong while loading this repository."}</p>
          <Link to="/" className="inline-block mt-4">
            <Button variant="default">Back to dashboard</Button>
          </Link>
        </div>
      </div>
    );
  }

  const isPrivate = repo.visibility === "private";
  // Settings and the other admin controls follow the server's answer (#217) — a
  // personal repo's owner, or an org repo's org owners — never "the URL handle
  // is mine", which an org repo's handle never is.
  const { canAdmin, canWrite: mayWrite } = repoPermission(repo.viewerPermission);
  // Archived (#256): read-only for everyone until unarchived.
  const canWrite = mayWrite && !repo.archived;

  return (
    <div className="min-h-screen flex flex-col bg-fh-canvas">
      <Header user={user} onLogout={onLogout} token={token} />

      {/* Repo header */}
      <div className="bg-fh-canvas">
        <div className={`${column} mx-auto pt-5`}>
          {/* Breadcrumb + star area */}
          <div className="flex items-start justify-between gap-4 flex-wrap">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <RepoIcon className="text-fh-fg-muted shrink-0" />
                <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-fh-xl min-w-0">
                  <Link to={`/${h}`} className="font-normal text-fh-accent-fg hover:underline truncate">
                    {h}
                  </Link>
                  <span className="text-fh-fg-subtle select-none">/</span>
                  <Link to={base} className="font-semibold text-fh-accent-fg hover:underline truncate">
                    {repo.name}
                  </Link>
                </nav>
                <Badge variant="outline" tone={isPrivate ? "warning" : "neutral"} className="ml-0.5">
                  {isPrivate ? <><LockIcon size={14} /> Private</> : "Public"}
                  {repo.isTemplate && " template"}
                </Badge>
              </div>
              {repo.parent && (
                <p className="text-fh-xs text-fh-fg-muted mt-1.5 flex items-center gap-1 flex-wrap">
                  forked from{" "}
                  <Link
                    to={`/${repo.parent.handle}/${repo.parent.name}`}
                    className="text-fh-accent-fg hover:underline"
                  >
                    {repo.parent.handle}/{repo.parent.name}
                  </Link>
                  {repo.source
                    && (repo.source.handle !== repo.parent.handle || repo.source.name !== repo.parent.name) && (
                    <span className="text-fh-fg-subtle">
                      · upstream{" "}
                      <Link
                        to={`/${repo.source.handle}/${repo.source.name}`}
                        className="text-fh-accent-fg hover:underline"
                      >
                        {repo.source.handle}/{repo.source.name}
                      </Link>
                    </span>
                  )}
                </p>
              )}
              {/* Description, topics and license live in the Code tab's About
                  (#208), as on GitHub — so this header is the same height on
                  every tab and the tabs never jump when switching. */}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {/* Template repositories (#256): start a new repository from this one. */}
              {repo.isTemplate && (
                <Link to={`/?new=repo&template=${encodeURIComponent(`${repo.ownerHandle ?? h}/${repo.name}`)}`} className="no-underline">
                  <Button variant="primary" size="sm">Use this template</Button>
                </Link>
              )}
              {/* Watch — the three-level subscription (issue #88). */}
              <DropdownMenu
                width={220}
                trigger={
                  <Button
                    variant="default"
                    size="sm"
                    leadingIcon={<BellIcon size={14} />}
                    trailingIcon={<ChevronDownIcon size={10} />}
                    disabled={!social}
                    title="Choose how you're notified about this repository"
                  >
                    {social?.watchLevel === "all" ? "Watching" : social?.watchLevel === "ignore" ? "Ignoring" : "Watch"}
                    <span className="ml-1 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-fh-neutral-muted text-fh-xs font-semibold text-fh-fg-muted tabular-nums">
                      {social?.watcherCount ?? 0}
                    </span>
                  </Button>
                }
              >
                {([
                  ["participating", "Participating", "Only when mentioned, assigned, or review-requested"],
                  ["all", "All activity", "Everything happening in this repository"],
                  ["ignore", "Ignore", "Mute this repository, even mentions"],
                ] as Array<[WatchLevel, string, string]>).map(([level, label, hint]) => (
                  <DropdownItem
                    key={level}
                    onSelect={() => void handleSetWatch(level)}
                    trailing={social?.watchLevel === level ? <CheckIcon size={14} /> : undefined}
                  >
                    <span title={hint}>{label}</span>
                  </DropdownItem>
                ))}
              </DropdownMenu>
              {/* Sync fork: anyone who can push to the fork can pull upstream changes (issue #113). */}
              {repo.parent && canWrite && (
                <Button
                  variant="default"
                  size="sm"
                  leadingIcon={<SyncIcon />}
                  loading={syncing}
                  onClick={handleSync}
                  title={`Pull changes from ${repo.parent.handle}/${repo.parent.name}`}
                >
                  Sync fork
                </Button>
              )}
              {/* Fork + a count that links to the forks list. */}
              <div className="inline-flex items-stretch">
                <Button
                  variant="default"
                  size="sm"
                  leadingIcon={<ForkIcon />}
                  loading={forking}
                  disabled={user.handle === h}
                  onClick={handleFork}
                  className="rounded-r-none"
                  title={user.handle === h ? "You can't fork your own repository" : "Fork this repository"}
                >
                  Fork
                </Button>
                <Link
                  to={`${base}/forks`}
                  className="inline-flex items-center h-6 px-2 -ml-px rounded-r-md border border-fh-border bg-fh-surface text-fh-sm font-semibold text-fh-fg-muted hover:bg-fh-surface-muted hover:border-fh-border-strong tabular-nums"
                  title="View forks"
                >
                  {repo.forkCount ?? 0}
                </Link>
              </div>
              {/* Star toggle + grouped count (issue #88). */}
              <Button
                variant="default"
                size="sm"
                leadingIcon={social?.viewerStarred ? <StarFillIcon /> : <StarIcon />}
                loading={starBusy}
                disabled={!social}
                onClick={handleToggleStar}
                title={social?.viewerStarred ? "Remove this repository from your stars" : "Star this repository"}
              >
                {social?.viewerStarred ? "Starred" : "Star"}
                <span className="ml-1 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-fh-neutral-muted text-fh-xs font-semibold text-fh-fg-muted tabular-nums">
                  {social?.starCount ?? repo.starCount ?? 0}
                </span>
              </Button>
            </div>
          </div>

          {/* Tab bar */}
          <TabNav aria-label="Repository" className="mt-4">
            <TabItem to={base} active={activeTab === "code"} icon={<CodeIcon />}>Code</TabItem>
            {repo?.hasIssues !== false && (
              <TabItem to={`${base}/issues`} active={activeTab === "issues"} icon={<IssueIcon />} count={openIssueCount ?? undefined}>Issues</TabItem>
            )}
            <TabItem to={`${base}/pulls`} active={activeTab === "pulls"} icon={<PRIcon />} count={openPrCount ?? undefined}>Pull requests</TabItem>
            {repo?.hasProjects !== false && (
              <TabItem to={`${base}/projects`} active={activeTab === "projects"} icon={<ProjectIcon />} count={openProjectCount ?? undefined}>Projects</TabItem>
            )}
            <TabItem to={`${base}/actions`} active={activeTab === "actions"} icon={<ActionsIcon />}>Actions</TabItem>
            <TabItem to={`${base}/commits`} active={activeTab === "commits"} icon={<CommitIcon />}>Commits</TabItem>
            <TabItem to={`${base}/releases`} active={activeTab === "releases"} icon={<TagIcon />}>Releases</TabItem>
            <TabItem to={`${base}/insights`} active={activeTab === "insights"} icon={<GraphIcon />}>Insights</TabItem>
            {canAdmin && (
              <TabItem to={`${base}/settings`} active={activeTab === "settings"} icon={<SettingsIcon />}>Settings</TabItem>
            )}
          </TabNav>
        </div>
      </div>

      {/* Diverged-fork notice: a fast-forward would drop local commits, so the
          sync was not applied — explain and point to opening a pull request. */}
      {syncResult?.status === "diverged" && repo.parent && (
        <div className={`w-full ${column} mx-auto mt-3`}>
          <div className="rounded-md border border-fh-warning-emphasis/40 bg-fh-warning-muted px-4 py-3">
            <div className="flex items-start gap-2">
              <WarnIcon className="text-fh-warning-fg mt-0.5 shrink-0" />
              <div className="min-w-0">
                <p className="text-fh-sm font-semibold text-fh-fg">
                  This fork has diverged from {repo.parent.handle}/{repo.parent.name}
                </p>
                <p className="text-fh-sm text-fh-fg-muted mt-0.5">
                  It is {syncResult.behind} commit{syncResult.behind === 1 ? "" : "s"} behind and{" "}
                  {syncResult.ahead} ahead. A fast-forward would discard the fork's own commits, so it
                  was not applied. Open a pull request to reconcile the two histories.
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <Link to={`${base}/compare`}>
                    <Button variant="default" size="sm">Open a pull request</Button>
                  </Link>
                  <button
                    type="button"
                    onClick={() => setSyncResult(null)}
                    className="text-fh-sm text-fh-fg-muted hover:text-fh-fg hover:underline"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Tab content: every tab asks the server's verdict on what the viewer may do (#218). */}
      {repo.archived && (
        <div className={`w-full ${column} mx-auto pt-4`}>
          <div className="flex items-center gap-2 rounded-md border border-fh-warning-emphasis/40 bg-fh-warning-muted px-4 py-3 text-fh-sm text-fh-fg">
            <span aria-hidden className="font-bold text-fh-warning-fg">!</span>
            This repository was archived{repo.archivedAt ? <> on {new Date(repo.archivedAt).toLocaleDateString(undefined, { dateStyle: "medium" })}</> : null}. It is now read-only.
          </div>
        </div>
      )}
      {repo.importStatus === "importing" && (
        <div className={`w-full ${column} mx-auto pt-4`}>
          <div role="status" className="flex items-center gap-2 rounded-md border border-fh-accent-emphasis/40 bg-fh-accent-muted px-4 py-3 text-fh-sm text-fh-fg">
            <Spinner size={14} />
            Importing from github.com/{repo.importSource}… This page updates when it's done.
          </div>
        </div>
      )}
      {repo.importStatus === "queued" && (
        <div className={`w-full ${column} mx-auto pt-4`}>
          <div role="status" className="flex items-center gap-2 rounded-md border border-fh-border bg-fh-surface px-4 py-3 text-fh-sm text-fh-fg">
            <Spinner size={14} />
            Waiting to import from github.com/{repo.importSource}: imports run one at a time, and others are ahead of it.
            This page updates when it's done.
          </div>
        </div>
      )}
      {!repo.importStatus && repo.importNotice && canAdmin && (
        <div className={`w-full ${column} mx-auto pt-4`}>
          <div role="status" data-testid="import-notice" className="flex items-start gap-2 rounded-md border border-fh-warning-emphasis/40 bg-fh-warning-muted px-4 py-3 text-fh-sm text-fh-fg">
            <span aria-hidden className="font-bold text-fh-warning-fg">!</span>
            <div className="min-w-0 flex-1">
              <p className="font-semibold">Imported from github.com/{repo.importSource}, with something left behind</p>
              <p className="mt-0.5 text-fh-fg-muted">
                {repo.importNotice} Their pages say so; whoever has them can upload them with{" "}
                <code className="rounded bg-fh-surface-muted px-1 py-0.5 font-mono text-fh-xs text-fh-fg">git lfs push --all origin</code>.
              </p>
            </div>
            <Button variant="default" size="sm" onClick={() => void handleDismissNotice()}>Dismiss</Button>
          </div>
        </div>
      )}
      {repo.importStatus === "failed" && (
        <div className={`w-full ${column} mx-auto pt-4`}>
          <div role="alert" className="rounded-md border border-fh-danger-emphasis/40 bg-fh-danger-muted px-4 py-3">
            <p className="text-fh-sm font-semibold text-fh-fg">The import from github.com/{repo.importSource} failed</p>
            <p className="text-fh-sm text-fh-fg-muted mt-0.5">{repo.importError}</p>
            {canAdmin && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {repo.visibility === "private" && (
                  <TextInput
                    type="password"
                    sizing="sm"
                    value={retryToken}
                    onChange={(e) => setRetryToken(e.target.value)}
                    aria-label="GitHub token"
                    placeholder="GitHub token"
                    autoComplete="new-password"
                    spellCheck={false}
                    className="sm:w-64"
                  />
                )}
                <Button variant="primary" size="sm" loading={retrying} onClick={() => void handleRetryImport()}>
                  Retry import
                </Button>
                <Button variant="danger" size="sm" onClick={() => setConfirmDelete(true)}>
                  Delete repository
                </Button>
              </div>
            )}
          </div>
          <ConfirmDialog
            open={confirmDelete}
            title="Delete this repository?"
            message={<>This permanently deletes <span className="font-mono font-semibold">{h}/{repo.name}</span>. It cannot be undone.</>}
            confirmLabel="Delete repository"
            loading={deleting}
            onConfirm={() => void handleDeleteRepo()}
            onCancel={() => setConfirmDelete(false)}
          />
        </div>
      )}
      {/* Nothing to show while an import runs (#289); the tabs load once it's done. */}
      {importUnderWay ? <div className="flex-1" /> : (
      <RepoPermissionProvider value={repo.viewerPermission ?? null}>
      <RepoArchivedProvider value={!!repo.archived}>
      <div className={`flex-1 w-full ${column} mx-auto py-6`}>
        {activeTab === "code" && splat.startsWith("forks") && (
          <RepoForksTab token={token} handle={h} repoName={r} />
        )}
        {activeTab === "code" && splat.startsWith("activity") && (
          <RepoActivityTab token={token} handle={h} repoName={r} branches={branches} base={base} />
        )}
        {activeTab === "code" && splat.startsWith("branches") && (
          <RepoBranchesTab token={token} handle={h} repoName={r} user={user} base={base} />
        )}
        {activeTab === "code" && splat.startsWith("compare") && (
          <RepoCompareTab
            token={token}
            handle={h}
            repoName={r}
            branches={branches}
            defaultBranch={defaultBranch}
            user={user}
            splat={splat}
            base={base}
          />
        )}
        {activeTab === "code" && !splat.startsWith("branches") && !splat.startsWith("compare") && !splat.startsWith("forks") && !splat.startsWith("activity") && (
          <RepoCodeTab
            token={token}
            handle={h}
            repoName={r}
            repo={repo}
            branches={branches}
            defaultBranch={defaultBranch}
            currentRef={currentRef}
            onRefChange={handleRefChange}
            onCreateBranch={handleCreateBranch}
            splat={splat}
            social={social}
            canEditSettings={canAdmin}
            userHandle={user.handle}
          />
        )}
        {activeTab === "actions" && (
          <RepoActionsTab token={token} handle={h} repoName={r} splat={splat} user={user} />
        )}
        {activeTab === "commits" && (
          <RepoCommitsTab
            token={token}
            handle={h}
            repoName={r}
            defaultBranch={currentRef}
            splat={splat}
          />
        )}
        {activeTab === "issues" && (
          <RepoIssuesTab
            token={token}
            handle={h}
            repoName={r}
            user={user}
            splat={splat}
            isPrivate={repo.visibility === "private"}
          />
        )}
        {activeTab === "pulls" && (
          <RepoPullsTab
            token={token}
            handle={h}
            repoName={r}
            user={user}
            branches={branches}
            defaultBranch={defaultBranch}
            currentRef={currentRef}
            splat={splat}
          />
        )}
        {activeTab === "projects" && (
          <RepoProjectsTab
            token={token}
            handle={h}
            repoName={r}
            user={user}
            splat={splat}
            onProjectsChanged={refreshProjectCount}
          />
        )}
        {activeTab === "insights" && (
          <RepoInsightsTab token={token} handle={h} repoName={r} base={base} splat={splat} />
        )}
        {activeTab === "releases" && (
          <RepoReleasesTab
            token={token}
            handle={h}
            repoName={r}
            user={user}
            splat={splat}
          />
        )}
        {activeTab === "settings" && canAdmin && (
          <RepoSettingsTab token={token} handle={h} repoName={r} canAdmin={canAdmin} />
        )}
      </div>
      </RepoArchivedProvider>
      </RepoPermissionProvider>
      )}

      <Footer />
    </div>
  );
}
