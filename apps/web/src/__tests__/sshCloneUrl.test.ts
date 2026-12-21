import { describe, it, expect } from "vitest";
import { sshCloneUrl } from "../api";

describe("sshCloneUrl", () => {
  it("uses the browser hostname and configured port", () => {
    expect(sshCloneUrl({ handle: "alice", repoName: "proj", sshPort: 2222, hostname: "forge.example.com" })).toBe(
      "ssh://forge@forge.example.com:2222/alice/proj.git",
    );
  });

  it("prefers an explicit server host override when set (here on port 22)", () => {
    expect(
      sshCloneUrl({ handle: "alice", repoName: "proj", sshPort: 22, sshHost: "git.internal", hostname: "localhost" }),
    ).toBe("forge@git.internal:alice/proj.git");
  });

  it("drops the port and the ssh:// scheme on the standard port 22", () => {
    expect(sshCloneUrl({ handle: "alice", repoName: "proj", sshPort: 22, hostname: "forge.example.com" })).toBe(
      "forge@forge.example.com:alice/proj.git",
    );
  });

  it("uses the user the server is configured with", () => {
    expect(sshCloneUrl({ handle: "a", repoName: "b", sshPort: 22, sshUser: "git", hostname: "h.example" })).toBe("git@h.example:a/b.git");
    expect(sshCloneUrl({ handle: "a", repoName: "b", sshPort: 2222, sshUser: "git", hostname: "h.example" })).toBe(
      "ssh://git@h.example:2222/a/b.git",
    );
  });

  it("falls back to the hostname when the override is null/empty", () => {
    expect(sshCloneUrl({ handle: "a", repoName: "b", sshPort: 2252, sshHost: null, hostname: "127.0.0.1" })).toBe(
      "ssh://forge@127.0.0.1:2252/a/b.git",
    );
    expect(sshCloneUrl({ handle: "a", repoName: "b", sshPort: 2252, sshHost: "", hostname: "127.0.0.1" })).toBe(
      "ssh://forge@127.0.0.1:2252/a/b.git",
    );
  });
});

import { httpsCloneUrl } from "../api";

describe("httpsCloneUrl", () => {
  const o = { origin: "https://forgehubcode.com", handle: "touficmajdalani", repoName: "test" };
  it("resolves a same-origin (empty) API base against the page origin", () => {
    expect(httpsCloneUrl({ ...o, apiBase: "" })).toBe("https://forgehubcode.com/git/touficmajdalani/test.git");
  });
  it("resolves a relative API base against the page origin", () => {
    expect(httpsCloneUrl({ ...o, apiBase: "/api" })).toBe("https://forgehubcode.com/api/git/touficmajdalani/test.git");
    expect(httpsCloneUrl({ ...o, apiBase: "api/" })).toBe("https://forgehubcode.com/api/git/touficmajdalani/test.git");
  });
  it("keeps an absolute API base and trims its trailing slash", () => {
    expect(httpsCloneUrl({ ...o, apiBase: "http://localhost:3001/" })).toBe("http://localhost:3001/git/touficmajdalani/test.git");
  });
  it("tolerates a trailing slash on the origin", () => {
    expect(httpsCloneUrl({ ...o, origin: "https://forgehubcode.com/", apiBase: "" })).toBe("https://forgehubcode.com/git/touficmajdalani/test.git");
  });
});
