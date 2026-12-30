import { vi, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

vi.mock("../prisma.js", () => ({ prisma: {} }));

// We mock node:fs/promises so we can control whether the host public-key file
// "exists" without touching the filesystem.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, readFile: vi.fn(real.readFile) };
});

import { readFile } from "node:fs/promises";
import { createTestServer } from "./helpers/server.js";
import type { FastifyInstance } from "fastify";

// A stable ed25519 pub-key line + its known fingerprint (same fixture as ssh-fingerprint.test.ts).
const ED_PUB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINF3319jjgEjhpwtrz3oEC7Q5v9ny/ubnpRxPF3Xt/1F";
const ED_FP = "SHA256:VCLjt8aUSHPMAP7Q67RG8wteqLWaiuYHoU5DqJUxXd8";

describe("GET /server/info", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestServer();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env["FORGEHUB_SSH_PORT"];
    delete process.env["FORGEHUB_SSH_HOST"];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env["FORGEHUB_SSH_PORT"];
    delete process.env["FORGEHUB_SSH_HOST"];
    delete process.env["FORGEHUB_SSH_PUBLIC_PORT"];
    delete process.env["FORGEHUB_SSH_HOST_FINGERPRINTS"];
    delete process.env["FORGEHUB_REGISTRATION"];
    delete process.env["FORGEHUB_VERSION"];
    delete process.env["FORGEHUB_REVISION"];
    delete process.env["FORGEHUB_GITHUB_TOKEN"];
  });

  it("reports the build it runs: the image's release tag and commit, null outside an image", async () => {
    const dev = await app.inject({ method: "GET", url: "/server/info" });
    expect(dev.json().build).toEqual({ version: null, revision: null });
    process.env["FORGEHUB_VERSION"] = "1.2-2";
    process.env["FORGEHUB_REVISION"] = "5ee58b3";
    const image = await app.inject({ method: "GET", url: "/server/info" });
    expect(image.json().build).toEqual({ version: "1.2-2", revision: "5ee58b3" });
    // An image built without the args carries them as empty strings.
    process.env["FORGEHUB_VERSION"] = "";
    process.env["FORGEHUB_REVISION"] = "";
    const bare = await app.inject({ method: "GET", url: "/server/info" });
    expect(bare.json().build).toEqual({ version: null, revision: null });
  });

  it("says whether linking a GitHub account is on: only with both OAuth settings", async () => {
    vi.stubEnv("FORGEHUB_GITHUB_CLIENT_SECRET", "");
    vi.stubEnv("FORGEHUB_GITHUB_CLIENT_ID", "client-id");
    expect((await app.inject({ method: "GET", url: "/server/info" })).json().githubLink).toBe(false);
    vi.stubEnv("FORGEHUB_GITHUB_CLIENT_SECRET", "client-secret");
    expect((await app.inject({ method: "GET", url: "/server/info" })).json().githubLink).toBe(true);
  });

  // #350: forge decides what's large by the server's own number.
  it("reports the largest file a push may put outside Git LFS, null for none", async () => {
    const info = async () => (await app.inject({ method: "GET", url: "/server/info" })).json().maxFileBytesOutsideLfs;
    expect(await info()).toBe(100 * 1024 ** 2);
    vi.stubEnv("FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS", "1048576");
    expect(await info()).toBe(1048576);
    vi.stubEnv("FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS", "off");
    expect(await info()).toBeNull();
    vi.stubEnv("FORGEHUB_MAX_FILE_BYTES_OUTSIDE_LFS", "");
    vi.stubEnv("FORGEHUB_LFS", "off");
    expect(await info()).toBeNull();
    vi.unstubAllEnvs();
  });

  it("exposes registration mode, defaulting to open", async () => {
    const open = await app.inject({ method: "GET", url: "/server/info" });
    expect(open.json().registration).toBe("open");
    process.env["FORGEHUB_REGISTRATION"] = "closed";
    const closed = await app.inject({ method: "GET", url: "/server/info" });
    expect(closed.json().registration).toBe("closed");
  });

  it("returns sshEnabled=false and null fields when FORGEHUB_SSH_PORT is unset", async () => {
    const res = await app.inject({ method: "GET", url: "/server/info" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ sshEnabled: boolean; sshPort: null; sshHost: null; sshFingerprint: null }>();
    expect(body.sshEnabled).toBe(false);
    expect(body.sshPort).toBeNull();
    expect(body.sshHost).toBeNull();
    expect(body.sshFingerprint).toBeNull();
  });

  it("returns sshEnabled=true and the port when FORGEHUB_SSH_PORT is set and host key exists", async () => {
    process.env["FORGEHUB_SSH_PORT"] = "2222";
    vi.mocked(readFile).mockResolvedValue(ED_PUB as never);

    const res = await app.inject({ method: "GET", url: "/server/info" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ sshEnabled: boolean; sshPort: number; sshHost: null; sshFingerprint: string }>();
    expect(body.sshEnabled).toBe(true);
    expect(body.sshPort).toBe(2222);
    expect(body.sshHost).toBeNull();
    expect(body.sshFingerprint).toBe(ED_FP);
  });

  it("includes sshHost when FORGEHUB_SSH_HOST is set", async () => {
    process.env["FORGEHUB_SSH_PORT"] = "22";
    process.env["FORGEHUB_SSH_HOST"] = "git.example.com";
    vi.mocked(readFile).mockResolvedValue(ED_PUB as never);

    const res = await app.inject({ method: "GET", url: "/server/info" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ sshEnabled: boolean; sshPort: number; sshHost: string; sshFingerprint: string }>();
    expect(body.sshHost).toBe("git.example.com");
    expect(body.sshFingerprint).toBe(ED_FP);
  });

  it("returns null fingerprint when the host-key file doesn't exist yet (SSH not yet started)", async () => {
    process.env["FORGEHUB_SSH_PORT"] = "2222";
    vi.mocked(readFile).mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

    const res = await app.inject({ method: "GET", url: "/server/info" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ sshEnabled: boolean; sshFingerprint: null }>();
    expect(body.sshEnabled).toBe(true);
    expect(body.sshFingerprint).toBeNull();
  });

  it("returns sshEnabled=false for an invalid port value", async () => {
    process.env["FORGEHUB_SSH_PORT"] = "not-a-port";
    const res = await app.inject({ method: "GET", url: "/server/info" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ sshEnabled: boolean }>();
    expect(body.sshEnabled).toBe(false);
  });

  it("requires no authentication", async () => {
    // No auth header — should still 200 (public endpoint).
    const res = await app.inject({ method: "GET", url: "/server/info" });
    expect(res.statusCode).toBe(200);
  });

  // #321: operators check the live server without shell access to the container.
  it("says whether the server's GitHub token is set: a boolean, never the value", async () => {
    const info = async () => (await app.inject({ method: "GET", url: "/server/info" })).json();
    expect((await info()).githubTokenConfigured).toBe(false);
    process.env["FORGEHUB_GITHUB_TOKEN"] = "";
    expect((await info()).githubTokenConfigured).toBe(false);
    process.env["FORGEHUB_GITHUB_TOKEN"] = "   ";
    expect((await info()).githubTokenConfigured).toBe(false);
    const token = "ghp_faketoken12345abcdef";
    process.env["FORGEHUB_GITHUB_TOKEN"] = token;
    const res = await app.inject({ method: "GET", url: "/server/info" });
    expect(res.json().githubTokenConfigured).toBe(true);
    expect(res.body).not.toContain(token);
    expect(res.body).not.toContain(token.slice(0, 8));
  });

  // Behind the host's sshd on 22 (deploy/ssh/install.sh), clients meet that
  // sshd's host keys, not ForgeHub's: showing ForgeHub's would make every
  // careful user see a mismatch.
  it("shows the forwarding sshd's fingerprints, never ForgeHub's own, behind port 22", async () => {
    process.env["FORGEHUB_SSH_PORT"] = "2222";
    process.env["FORGEHUB_SSH_PUBLIC_PORT"] = "22";
    vi.mocked(readFile).mockResolvedValue(ED_PUB as never);

    const unset = (await app.inject({ method: "GET", url: "/server/info" })).json();
    expect(unset).toMatchObject({ sshEnabled: true, sshPort: 22, sshFingerprint: null, sshFingerprints: [] });

    process.env["FORGEHUB_SSH_HOST_FINGERPRINTS"] = "ED25519 SHA256:RwADWwFy923vNMD/SKFT3sjtTfyafVnJ1fQqSWXI5FM, (rsa) SHA256:qBHPup5Cva3SUY+oTA5HQaUbNYVm8S4CmMnBcbs9RuQ";
    const set = (await app.inject({ method: "GET", url: "/server/info" })).json();
    expect(set.sshFingerprints).toEqual([
      { type: "ED25519", fingerprint: "SHA256:RwADWwFy923vNMD/SKFT3sjtTfyafVnJ1fQqSWXI5FM" },
      { type: "RSA", fingerprint: "SHA256:qBHPup5Cva3SUY+oTA5HQaUbNYVm8S4CmMnBcbs9RuQ" },
    ]);
    expect(set.sshFingerprint).toBe("SHA256:RwADWwFy923vNMD/SKFT3sjtTfyafVnJ1fQqSWXI5FM");
  });

  it("lists ForgeHub's own key when clients connect to it directly", async () => {
    process.env["FORGEHUB_SSH_PORT"] = "2222";
    process.env["FORGEHUB_SSH_HOST_FINGERPRINTS"] = "ED25519 SHA256:ignoredWhenNotForwarded";
    vi.mocked(readFile).mockResolvedValue(ED_PUB as never);
    const body = (await app.inject({ method: "GET", url: "/server/info" })).json();
    expect(body.sshFingerprints).toEqual([{ type: "ED25519", fingerprint: ED_FP }]);
  });
});
