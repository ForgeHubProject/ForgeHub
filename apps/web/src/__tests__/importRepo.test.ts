import { afterEach, describe, it, expect, vi } from "vitest";
import { createRepo } from "../api";
import { repoNameFromUrl } from "../pages/ImportRepoPage";

// The import page offers the GitHub repository's own name for the new one (#289).
describe("repoNameFromUrl", () => {
  it.each([
    ["https://github.com/octocat/Hello-World", "hello-world"],
    ["https://github.com/octocat/Hello-World.git", "hello-world"],
    ["https://github.com/octocat/Hello-World.git/", "hello-world"],
    [" octocat/hello.world_2 ", "hello.world_2"],
  ])("%j → %j", (url, name) => {
    expect(repoNameFromUrl(url)).toBe(name);
  });

  it.each(["", "octocat", "https://github.com", "https://github.com/", "octocat/Hello World"])("nothing for %j", (url) => {
    expect(repoNameFromUrl(url)).toBe("");
  });
});

// A private repository comes over with the person's own GitHub token (#319), in the body only.
describe("createRepo with a GitHub token", () => {
  const GH = "github_pat_11AAAAAAA0abcdefghijklmnop";
  afterEach(() => vi.unstubAllGlobals());
  const send = async (...args: Parameters<typeof createRepo>) => {
    const mock = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => ({}) });
    vi.stubGlobal("fetch", mock);
    await createRepo(...args);
    const [url, init] = mock.mock.calls[0]!;
    expect(String(url)).not.toContain(GH);
    return JSON.parse(init.body);
  };

  it("sends it with an import", async () => {
    const body = await send("tok", "secret", undefined, "public", undefined, undefined, "octo/secret", true, GH);
    expect(body).toMatchObject({ importFrom: "octo/secret", githubToken: GH });
  });

  it("leaves it out when empty, or when nothing is imported", async () => {
    expect(await send("tok", "secret", undefined, "public", undefined, undefined, "octo/secret", true, "")).not.toHaveProperty("githubToken");
    expect(await send("tok", "plain", undefined, "private", undefined, undefined, undefined, undefined, GH)).not.toHaveProperty("githubToken");
  });
});
