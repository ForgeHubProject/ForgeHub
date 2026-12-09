import { useEffect, useState } from "react";
import { Link, NavLink } from "react-router-dom";
import { avatarSrc, getServerInfo } from "../api";
import type { User } from "../types";
import { Avatar, Button, cx } from "../ui";
import { Footer } from "./Footer";
import { Header } from "./Header";

/** The settings sidebar (#258), grouped like GitHub's. */
export const SETTINGS_NAV: Array<{ group?: string; items: Array<{ to: string; label: string }> }> = [
  {
    items: [
      { to: "/settings/profile", label: "Public profile" },
      { to: "/settings/account", label: "Account" },
      { to: "/settings/appearance", label: "Appearance" },
      { to: "/settings/notifications", label: "Notifications" },
    ],
  },
  {
    group: "Access",
    items: [
      { to: "/settings/organizations", label: "Organizations" },
      { to: "/settings/security", label: "Password and authentication" },
      { to: "/settings/sessions", label: "Sessions" },
      { to: "/settings/keys", label: "SSH keys" },
      { to: "/settings/gpg-keys", label: "GPG keys" },
      { to: "/settings/emails", label: "Emails" },
      { to: "/settings/security-log", label: "Security log" },
      { to: "/settings/github", label: "GitHub account" },
    ],
  },
  {
    group: "Code and review",
    items: [
      { to: "/settings/replies", label: "Saved replies" },
      { to: "/settings/rendering", label: "Rendering" },
    ],
  },
  {
    group: "Moderation",
    items: [{ to: "/settings/blocked", label: "Blocked users" }],
  },
  {
    group: "Developer settings",
    items: [{ to: "/settings/tokens", label: "Personal access tokens" }],
  },
];

/** The sidebar, without "GitHub account" unless the server has linking on (#324). */
let githubLinkOn = false; // the last answer, so moving between settings pages doesn't re-hide the entry

export function settingsNav(githubLink: boolean) {
  return SETTINGS_NAV.map((s) => ({ ...s, items: s.items.filter((i) => githubLink || i.to !== "/settings/github") }));
}

/**
 * The frame every settings page sits in (#258): who you are at the top, the
 * sidebar on the left, the page on the right.
 */
export function SettingsLayout({ token, user, onLogout, children }: { token: string; user: User; onLogout: () => void; children: React.ReactNode }) {
  const [githubLink, setGithubLink] = useState(githubLinkOn);
  useEffect(() => {
    getServerInfo().then((info) => setGithubLink((githubLinkOn = info.githubLink === true))).catch(() => {});
  }, []);
  return (
    <div className="flex min-h-screen flex-col bg-fh-canvas">
      <Header user={user} onLogout={onLogout} token={token} />
      <div className="mx-auto w-full max-w-[1280px] flex-1 px-4 py-8">
        <div className="mb-6 flex flex-wrap items-center gap-3">
          <Avatar name={user.displayName || user.handle} src={avatarSrc(user.handle, user.avatarKey)} size={48} />
          <div className="min-w-0 flex-1">
            <p className="text-fh-lg font-semibold text-fh-fg">
              {user.displayName || user.handle} <span className="font-normal text-fh-fg-muted">({user.handle})</span>
            </p>
            <p className="text-fh-sm text-fh-fg-muted">Your personal account</p>
          </div>
          <Link to={`/${user.handle}`} className="no-underline">
            <Button variant="default" size="sm">Go to your personal profile</Button>
          </Link>
        </div>
        <div className="flex flex-col gap-6 md:flex-row">
          <nav aria-label="Settings" className="w-full flex-shrink-0 md:w-64">
            {settingsNav(githubLink).map((section, i) => (
              <div key={section.group ?? i} className={cx(i > 0 && "mt-3 border-t border-fh-border-muted pt-3")}>
                {section.group && <p className="mb-1 px-3 text-fh-xs font-semibold text-fh-fg-muted">{section.group}</p>}
                <ul>
                  {section.items.map((item) => (
                    <li key={item.to}>
                      <NavLink
                        to={item.to}
                        className={({ isActive }) =>
                          cx(
                            "relative block rounded-md px-3 py-1.5 text-fh-base no-underline",
                            isActive
                              ? "bg-fh-surface-muted font-semibold text-fh-fg before:absolute before:-left-1 before:top-1.5 before:bottom-1.5 before:w-1 before:rounded-full before:bg-fh-accent-emphasis"
                              : "text-fh-fg hover:bg-fh-surface-muted",
                          )
                        }
                      >
                        {item.label}
                      </NavLink>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
          <main className="min-w-0 flex-1">{children}</main>
        </div>
      </div>
      <Footer />
    </div>
  );
}
