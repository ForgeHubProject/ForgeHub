import { useEffect, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import { GUEST, safeNext, signInPath } from "./lib/guest";
import { ApiError, getPublicProfile } from "./api";
import { ExplorePage } from "./pages/ExplorePage";
import { FeedPage } from "./pages/FeedPage";
import { LandingPage } from "./pages/LandingPage";
import { LoginPage } from "./pages/LoginPage";
import { NewOrgPage } from "./pages/NewOrgPage";
import { ImportRepoPage } from "./pages/ImportRepoPage";
import { ImportOrgPage } from "./pages/ImportOrgPage";
import { OrgImportsPage } from "./pages/OrgImportsPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { NotificationsPage } from "./pages/NotificationsPage";
import { WatchingPage } from "./pages/WatchingPage";
import { SubscriptionsPage } from "./pages/SubscriptionsPage";
import { OrgProfilePage } from "./pages/OrgProfilePage";
import { OrgSettingsPage } from "./pages/OrgSettingsPage";
import { RepoListPage } from "./pages/RepoListPage";
import { RepoPage } from "./pages/RepoPage";
import { SearchPage } from "./pages/SearchPage";
import { SettingsTokensPage } from "./pages/SettingsTokensPage";
import { SettingsGithubPage } from "./pages/SettingsGithubPage";
import { SettingsProfilePage } from "./pages/SettingsProfilePage";
import { SettingsAccountPage } from "./pages/SettingsAccountPage";
import { SettingsAppearancePage } from "./pages/SettingsAppearancePage";
import { SettingsNotificationsPage } from "./pages/SettingsNotificationsPage";
import { SettingsRepliesPage } from "./pages/SettingsRepliesPage";
import { SettingsBlockedPage } from "./pages/SettingsBlockedPage";
import { SettingsOrganizationsPage } from "./pages/SettingsOrganizationsPage";
import { SettingsSSHKeysPage } from "./pages/SettingsSSHKeysPage";
import { SettingsSessionsPage } from "./pages/SettingsSessionsPage";
import { SettingsSecurityPage } from "./pages/SettingsSecurityPage";
import { SettingsRenderingPage } from "./pages/SettingsRenderingPage";
import { SettingsEmailsPage } from "./pages/SettingsEmailsPage";
import { SettingsGpgKeysPage } from "./pages/SettingsGpgKeysPage";
import { SettingsSecurityLogPage } from "./pages/SettingsSecurityLogPage";
import { UserProfilePage } from "./pages/UserProfilePage";
import { YourWorkPage } from "./pages/YourWorkPage";
import { KeyboardShortcuts } from "./components/KeyboardShortcuts";
import { HovercardLayer } from "./components/Hovercard";
import { DEFAULT_TITLE } from "./pages/useDocumentTitle";
import type { User } from "./types";

/**
 * `/:handle` is shared by users and orgs (issue #114): the handle space is
 * unified. Probe the user endpoint first — a 404 means the handle belongs to an
 * org, so render the org profile instead — which is also where a handle belonging
 * to nobody lands, and where the shared `NotFoundPage` is rendered (issue #109).
 * Each concrete page fetches its own data, so this only needs to pick which to mount.
 */
function ProfileRoute({ token, user, onLogout, onUserChange }: { token: string; user: User; onLogout: () => void; onUserChange: (u: User) => void }) {
  const { handle } = useParams<{ handle: string }>();
  const [kind, setKind] = useState<"loading" | "user" | "org">("loading");

  useEffect(() => {
    if (!handle) return;
    let active = true;
    setKind("loading");
    getPublicProfile(token, handle)
      .then(() => active && setKind("user"))
      .catch((e) => {
        if (!active) return;
        setKind(e instanceof ApiError && e.status === 404 ? "org" : "user");
      });
    return () => {
      active = false;
    };
  }, [token, handle]);

  if (kind === "loading") return <div className="min-h-screen bg-fh-canvas" />;
  if (kind === "org") return <OrgProfilePage token={token} user={user} onLogout={onLogout} />;
  return <UserProfilePage token={token} user={user} onLogout={onLogout} onUserChange={onUserChange} />;
}

/**
 * Seeds the app-level default document title on first paint. Rendered before
 * the route tree so a page that claims its own title via `useDocumentTitle`
 * (its effect runs after this one) still wins, while any route that sets no
 * title falls back to `DEFAULT_TITLE`.
 */
function DefaultTitle() {
  useEffect(() => {
    document.title = DEFAULT_TITLE;
  }, []);
  return null;
}

function AppRoutes() {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem("fh_token"));
  const [user, setUser] = useState<User | null>(() => {
    const raw = localStorage.getItem("fh_user");
    return raw ? (JSON.parse(raw) as User) : null;
  });
  const navigate = useNavigate();
  const location = useLocation();

  function handleAuth(t: string, u: User) {
    localStorage.setItem("fh_token", t);
    localStorage.setItem("fh_user", JSON.stringify(u));
    setToken(t);
    setUser(u);
    navigate(safeNext(new URLSearchParams(location.search).get("next")));
  }

  function handleLogout() {
    localStorage.removeItem("fh_token");
    localStorage.removeItem("fh_user");
    setToken(null);
    setUser(null);
    navigate("/login");
  }

  function handleUserChange(u: User) {
    localStorage.setItem("fh_user", JSON.stringify(u));
    setUser(u);
  }

  const authed = !!token && !!user;
  // Public pages (repositories, profiles, Explore, search) open signed out too.
  const viewer = authed ? { token: token!, user: user! } : { token: "", user: GUEST };
  // Everything else asks a signed-out visitor to sign in, then comes back.
  const signIn = <Navigate to={signInPath(`${location.pathname}${location.search}`)} replace />;

  return (
    <>
      <DefaultTitle />
      {authed && <KeyboardShortcuts />}
      {authed && <HovercardLayer token={token!} selfHandle={user!.handle} />}
      <Routes>
      <Route
        path="/login"
        element={authed ? <Navigate to={safeNext(new URLSearchParams(location.search).get("next"))} replace /> : <LoginPage onAuth={handleAuth} />}
      />
      <Route
        path="/"
        element={
          authed ? (
            <RepoListPage
              token={token!}
              user={user!}
              onSelectRepo={(repo) =>
                navigate(`/${repo.ownerHandle ?? user!.handle}/${repo.name}`)
              }
              onLogout={handleLogout}
            />
          ) : (
            <LandingPage onLogout={handleLogout} />
          )
        }
      />
      <Route
        path="/feed"
        element={
          authed ? (
            <FeedPage token={token!} user={user!} onLogout={handleLogout} />
          ) : (
            signIn
          )
        }
      />
      <Route
        path="/notifications/subscriptions"
        element={authed ? <SubscriptionsPage token={token!} user={user!} onLogout={handleLogout} /> : signIn}
      />
      <Route
        path="/notifications/watching"
        element={authed ? <WatchingPage token={token!} user={user!} onLogout={handleLogout} /> : signIn}
      />
      <Route
        path="/notifications"
        element={
          authed ? (
            <NotificationsPage token={token!} user={user!} onLogout={handleLogout} onUserChange={handleUserChange} />
          ) : (
            signIn
          )
        }
      />
      <Route
        path="/search"
        element={
          <SearchPage token={viewer.token} user={viewer.user} onLogout={handleLogout} />
        }
      />
      <Route path="/settings" element={<Navigate to="/settings/profile" replace />} />
      <Route
        path="/settings/profile"
        element={authed ? <SettingsProfilePage token={token!} user={user!} onLogout={handleLogout} onUserChange={handleUserChange} /> : signIn}
      />
      <Route
        path="/settings/account"
        element={authed ? <SettingsAccountPage token={token!} user={user!} onLogout={handleLogout} onUserChange={handleUserChange} /> : signIn}
      />
      <Route
        path="/settings/appearance"
        element={authed ? <SettingsAppearancePage token={token!} user={user!} onLogout={handleLogout} /> : signIn}
      />
      <Route
        path="/settings/notifications"
        element={authed ? <SettingsNotificationsPage token={token!} user={user!} onLogout={handleLogout} /> : signIn}
      />
      <Route
        path="/settings/replies"
        element={authed ? <SettingsRepliesPage token={token!} user={user!} onLogout={handleLogout} /> : signIn}
      />
      <Route
        path="/settings/organizations"
        element={authed ? <SettingsOrganizationsPage token={token!} user={user!} onLogout={handleLogout} /> : signIn}
      />
      <Route
        path="/settings/security"
        element={authed ? <SettingsSecurityPage token={token!} user={user!} onLogout={handleLogout} /> : signIn}
      />
      <Route
        path="/settings/blocked"
        element={authed ? <SettingsBlockedPage token={token!} user={user!} onLogout={handleLogout} /> : signIn}
      />
      <Route
        path="/settings/tokens"
        element={
          authed ? (
            <SettingsTokensPage token={token!} user={user!} onLogout={handleLogout} />
          ) : (
            signIn
          )
        }
      />
      <Route
        path="/settings/github"
        element={
          authed ? (
            <SettingsGithubPage token={token!} user={user!} onLogout={handleLogout} />
          ) : (
            signIn
          )
        }
      />
      <Route
        path="/settings/keys"
        element={
          authed ? (
            <SettingsSSHKeysPage token={token!} user={user!} onLogout={handleLogout} />
          ) : (
            signIn
          )
        }
      />
      <Route
        path="/settings/sessions"
        element={
          authed ? (
            <SettingsSessionsPage token={token!} user={user!} onLogout={handleLogout} />
          ) : (
            signIn
          )
        }
      />
      <Route
        path="/settings/rendering"
        element={
          authed ? (
            <SettingsRenderingPage token={token!} user={user!} onLogout={handleLogout} />
          ) : (
            signIn
          )
        }
      />
      <Route
        path="/settings/emails"
        element={authed ? <SettingsEmailsPage token={token!} user={user!} onLogout={handleLogout} /> : signIn}
      />
      <Route
        path="/settings/gpg-keys"
        element={authed ? <SettingsGpgKeysPage token={token!} user={user!} onLogout={handleLogout} /> : signIn}
      />
      <Route
        path="/settings/security-log"
        element={authed ? <SettingsSecurityLogPage token={token!} user={user!} onLogout={handleLogout} /> : signIn}
      />
      <Route
        path="/issues"
        element={authed ? <YourWorkPage kind="issues" token={token!} user={user!} onLogout={handleLogout} /> : signIn}
      />
      <Route
        path="/pulls"
        element={authed ? <YourWorkPage kind="pulls" token={token!} user={user!} onLogout={handleLogout} /> : signIn}
      />
      <Route
        path="/explore"
        element={<ExplorePage token={viewer.token} user={viewer.user} onLogout={handleLogout} />}
      />
      <Route
        path="/topics/:topic"
        element={<ExplorePage token={viewer.token} user={viewer.user} onLogout={handleLogout} />}
      />
      <Route
        path="/organizations/new"
        element={
          authed ? (
            <NewOrgPage token={token!} user={user!} onLogout={handleLogout} />
          ) : (
            signIn
          )
        }
      />
      <Route
        path="/new/import"
        element={
          authed ? (
            <ImportRepoPage token={token!} user={user!} onLogout={handleLogout} />
          ) : (
            signIn
          )
        }
      />
      <Route
        path="/new/import/org"
        element={
          authed ? (
            <ImportOrgPage token={token!} user={user!} onLogout={handleLogout} />
          ) : (
            signIn
          )
        }
      />
      <Route
        path="/orgs/:handle/imports"
        element={
          authed ? (
            <OrgImportsPage token={token!} user={user!} onLogout={handleLogout} />
          ) : (
            signIn
          )
        }
      />
      <Route
        path="/orgs/:handle/settings"
        element={
          authed ? (
            <OrgSettingsPage token={token!} user={user!} onLogout={handleLogout} />
          ) : (
            signIn
          )
        }
      />
      <Route
        path="/:handle/:repoName/*"
        element={
          <RepoPage token={viewer.token} user={viewer.user} onLogout={handleLogout} />
        }
      />
      <Route
        path="/:handle"
        element={
          <ProfileRoute token={viewer.token} user={viewer.user} onLogout={handleLogout} onUserChange={handleUserChange} />
        }
      />
      <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}
