/**
 * Importing a GitHub organization (#308): reading what the person typed, what
 * starts ticked, how each repository's import reads, and the picking form.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { importGithubOrg, lookupGithubOrg, retryImport, retryIssueImport, type GithubOrg, type OrgImportRepo } from "../api";
import { defaultPicks, githubOrgLogin, importPhase, nameHere, stillGoing } from "../lib/orgImport";
import { OrgImportForm } from "../pages/ImportOrgPage";

const repo = (name: string, extra: Partial<GithubOrg["repos"][number]> = {}) =>
  ({ name, description: null, sizeKb: 100, fork: false, archived: false, private: false, ...extra });
/** A made-up GitHub token, to check where it goes. */
const GH = "github_pat_11AAAAAAA0abcdefghijklmnop";

describe("githubOrgLogin", () => {
  it.each([
    ["pallets", "pallets"],
    [" https://github.com/Octo-Org/ ", "Octo-Org"],
  ])("reads %j", (input, login) => expect(githubOrgLogin(input)).toBe(login));

  it.each(["", "octo/hello", "https://github.com/octo/hello", "http://github.com/octo", "-x", "a".repeat(40)])(
    "refuses %j",
    (input) => expect(githubOrgLogin(input)).toBeNull(),
  );
});

describe("picking repositories", () => {
  it("starts with everything that can come over ticked, except forks", () => {
    const picks = defaultPicks([repo("flask"), repo("fork", { fork: true }), repo("huge", { sizeKb: 2_000_000 }), repo("old", { archived: true })], 1_048_576);
    expect([...picks]).toEqual(["flask", "old"]);
  });

  it("names each the way GitHub does, lowercased", () => {
    expect(nameHere("MarkupSafe")).toBe("markupsafe");
  });
});

describe("how an import reads", () => {
  const issues = (extra: Partial<NonNullable<OrgImportRepo["issues"]>> = {}) =>
    ({ stage: "done" as const, issues: 1, pulls: 0, comments: 0, releases: 0, waitUntil: null, error: null, ...extra });

  it.each([
    [{ status: "queued", issues: null }, "waiting"],
    [{ status: "importing", issues: issues({ stage: "labels" }) }, "importing"],
    [{ status: "done", issues: issues({ stage: "pulls" }) }, "importing"],
    [{ status: "done", issues: issues() }, "imported"],
    [{ status: "done", issues: null }, "imported"],
    [{ status: "failed", issues: null }, "failed"],
    [{ status: "done", issues: issues({ stage: "comments", error: "GitHub answered 500" }) }, "failed"],
  ] as const)("%j is %s", (r, phase) => expect(importPhase(r as Pick<OrgImportRepo, "status" | "issues">)).toBe(phase));

  it("keeps asking while anything is waiting or importing", () => {
    expect(stillGoing([{ status: "done", issues: null }, { status: "failed", issues: null }])).toBe(false);
    expect(stillGoing([{ status: "done", issues: null }, { status: "queued", issues: null }])).toBe(true);
    expect(stillGoing([{ status: "done", issues: issues({ stage: "releases" }) }])).toBe(true);
  });
});

describe("OrgImportForm", () => {
  const org: GithubOrg = {
    login: "pallets", displayName: "Pallets", description: "Python projects", truncated: false, maxSizeKb: 1_048_576,
    website: "https://palletsprojects.com", location: null, avatarUrl: "https://avatars.githubusercontent.com/u/16748505?v=4",
    repos: [repo("Flask", { description: "Web framework" }), repo("click-fork", { fork: true }), repo("huge", { sizeKb: 2_000_000 }), repo("old", { archived: true })],
  };
  const render = (o: GithubOrg = org, githubToken?: string) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <OrgImportForm token="t" org={o} githubToken={githubToken} owned={[]} onDone={() => {}} />
      </MemoryRouter>,
    );

  it("lists the repositories with forks unticked, the too-big one off, and a name here for each picked one", () => {
    const html = render();
    expect(html).toContain("2 of 4 picked");
    expect(html).toContain("Import 2 repositories");
    expect(html).toMatch(/<input(?=[^>]*aria-label="Name for Flask here")(?=[^>]*value="flask")[^>]*>/);
    expect(html).not.toContain('aria-label="Name for click-fork here"');
    expect(html).toContain("Over 1 GB, can&#x27;t be imported");
    expect(html).toContain(">Fork<");
    expect(html).toContain(">Archived<");
  });

  it("offers a new organization named after GitHub's, and no existing one to someone who owns none", () => {
    const html = render();
    expect(html).toMatch(/id="import-org-handle"[^>]*value="pallets"|value="pallets"[^>]*id="import-org-handle"/);
    expect(html).toContain("You don&#x27;t own an organization yet.");
  });

  it("says when GitHub's list was cut short, and when there's nothing to bring", () => {
    expect(render({ ...org, truncated: true })).toContain("Only the first 1,000 repositories are listed.");
    expect(render({ ...org, repos: [] })).toContain("github.com/pallets has no public repositories.");
    expect(render({ ...org, repos: [] }, GH)).toContain("github.com/pallets has no repositories your token can read.");
  });

  // Listed through the person's GitHub token (#319): marked, so they know it comes over private.
  it("marks the private ones", () => {
    const html = render({ ...org, repos: [repo("secret", { private: true }), repo("open")] }, GH);
    expect(html.match(/>Private</g)).toHaveLength(1);
    expect(html).not.toContain(GH);
  });
});

// The person's GitHub token (#319) goes in a header or a JSON body, never in a URL.
describe("the GitHub token on the wire", () => {
  function stubFetch(body: unknown = {}) {
    const mock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal("fetch", mock);
    return mock;
  }
  afterEach(() => vi.unstubAllGlobals());

  it("looks an organization up with the token in the X-GitHub-Token header", async () => {
    const mock = stubFetch();
    await lookupGithubOrg("tok", "pallets", GH);
    const [url, init] = mock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/import\/github\/orgs\/pallets$/);
    expect(String(url)).not.toContain(GH);
    expect(init.headers["X-GitHub-Token"]).toBe(GH);
    expect(init.headers.Authorization).toBe("Bearer tok");
  });

  it("sends no X-GitHub-Token header without one", async () => {
    const mock = stubFetch();
    await lookupGithubOrg("tok", "pallets");
    expect(mock.mock.calls[0]![1].headers).not.toHaveProperty("X-GitHub-Token");
  });

  it("imports the organization with the token in the body", async () => {
    const mock = stubFetch({ org: "pallets", queued: [], skipped: [] });
    await importGithubOrg("tok", "pallets", { into: { create: false, handle: "pallets" }, repos: [{ name: "secret", as: "secret" }], importIssues: true, githubToken: GH });
    const [url, init] = mock.mock.calls[0]!;
    expect(String(url)).not.toContain(GH);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body).githubToken).toBe(GH);
  });

  it.each([
    ["retryImport", retryImport, /\/repos\/acme\/secret\/import\/retry$/],
    ["retryIssueImport", retryIssueImport, /\/repos\/acme\/secret\/import\/issues\/retry$/],
  ] as const)("%s sends the token in the body, and none when it's empty", async (_, retry, path) => {
    const mock = stubFetch({ importStatus: "importing" });
    await retry("tok", "acme", "secret", GH);
    await retry("tok", "acme", "secret", "");
    const [[url, withToken], [, without]] = mock.mock.calls;
    expect(String(url)).toMatch(path);
    expect(String(url)).not.toContain(GH);
    expect(JSON.parse(withToken.body)).toEqual({ githubToken: GH });
    expect(JSON.parse(without.body)).toEqual({});
  });
});
