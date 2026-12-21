/**
 * An empty repository shows how to push its first commit (GitHub's quick
 * setup) to people who can push, and only that it's empty to everyone else.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { QuickSetup, quickSetupCommands } from "../pages/repo/QuickSetup";

vi.mock("../ui", async (orig) => ({ ...(await orig<typeof import("../ui")>()), useToast: () => ({ toast: () => {} }) }));

afterEach(() => {
  vi.unstubAllGlobals();
});

const render = (props: Partial<Parameters<typeof QuickSetup>[0]>) => {
  vi.stubGlobal("window", { location: { origin: "https://forgehubcode.com", hostname: "forgehubcode.com" } });
  return renderToStaticMarkup(<QuickSetup handle="gamedev" repoName="lanternfall" defaultBranch="main" canPush {...props} />)
    .replace(/&quot;/g, '"');
};

describe("QuickSetup", () => {
  it("gives a pusher the clone URL and the first-push commands", () => {
    const html = render({});
    // The HTTPS URL is the API's (VITE_API_URL, or the page's origin when empty).
    const url = /(https?:\/\/[^\s<"]+\/git\/gamedev\/lanternfall\.git)/.exec(html)?.[1];
    expect(url).toBeTruthy();
    expect(html).toContain('echo "# lanternfall" &gt;&gt; README.md');
    expect(html).toContain("forge init");
    expect(html).toContain(`forge remote add origin ${url}`);
    expect(html).toContain("forge push -u origin main");
  });

  it("starts on SSH when the server offers it", () => {
    expect(render({ sshPort: 22 })).toContain("forge remote add origin forge@forgehubcode.com:gamedev/lanternfall.git");
    expect(render({ sshPort: 22, sshUser: "git" })).toContain("forge remote add origin git@forgehubcode.com:gamedev/lanternfall.git");
  });

  it("tells everyone else it's empty, with no commands", () => {
    const html = render({ canPush: false });
    expect(html).toContain("This repository is empty");
    expect(html).not.toContain("git push");
    expect(html).not.toContain("forge push");
  });

  it("offers the commands for forge first, with a git tab", () => {
    const html = render({});
    expect(html).toMatch(/aria-selected="true"[^>]*>forge<\/button>/);
    expect(html).toMatch(/aria-selected="false"[^>]*>git<\/button>/);
  });
});

describe("quickSetupCommands", () => {
  const opts = { repoName: "lanternfall", url: "forge@h:gamedev/lanternfall.git", branch: "main" };
  it("writes the same steps with the chosen tool", () => {
    for (const cli of ["forge", "git"] as const) {
      expect(quickSetupCommands(cli, opts)).toEqual({
        create: [
          'echo "# lanternfall" >> README.md',
          `${cli} init`,
          `${cli} add README.md`,
          `${cli} commit -m "first commit"`,
          `${cli} branch -M main`,
          `${cli} remote add origin forge@h:gamedev/lanternfall.git`,
          `${cli} push -u origin main`,
        ],
        existing: [`${cli} remote add origin forge@h:gamedev/lanternfall.git`, `${cli} branch -M main`, `${cli} push -u origin main`],
      });
    }
  });
});
