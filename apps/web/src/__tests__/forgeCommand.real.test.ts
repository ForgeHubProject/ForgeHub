/**
 * The Tier L command, run through a real forge (#357).
 *
 * computeTier.test.ts pins the command's text. That is how the path-first
 * shape shipped broken: every test checked the text, none ran it, and forge
 * answered "needs exactly one file to render". This runs each command exactly
 * as the panel shows it, in a clone, and checks that forge serves the two
 * revisions the diff page compared.
 *
 * It needs a forge build, 1.1 or later for `forge show --web`: set FORGE_BIN
 * to one (CI downloads the latest release). Without it the suite is skipped. The handler and renderer are
 * stand-ins installed into a throwaway HOME, so no network and no real FHR
 * handler is involved, and the machine's own ~/.forge is never touched.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forgeCommand, forgeEmbedCommand } from "../lib/computeTier";

const FORGE_BIN = process.env.FORGE_BIN;

// A POSIX shell runs the command, as a person's terminal would.
describe.skipIf(!FORGE_BIN || process.platform === "win32")("Tier L command against a real forge", () => {
  let root: string;
  let repo: string;
  let env: NodeJS.ProcessEnv;
  const shas: string[] = [];
  const running = new Set<ChildProcess>();

  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();

  function commit(files: Record<string, string | null>, message: string): string {
    for (const [path, body] of Object.entries(files)) {
      if (body === null) {
        git("rm", "-q", "--", path);
        continue;
      }
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), body);
      git("add", "--", path);
    }
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "forge-tierl-"));
    const home = join(root, "home");
    const bin = join(root, "bin");
    repo = join(root, "repo");
    for (const d of [join(home, ".forge", "plugins"), join(home, ".forge", "renderers"), bin, repo]) {
      mkdirSync(d, { recursive: true });
    }

    // A stand-in handler for ".fake": it reports no changes, which is all
    // forge needs to serve the page. forge serves the two blobs itself, so
    // what they hold is checked without the handler's help.
    const plugins = join(home, ".forge", "plugins");
    writeFileSync(join(plugins, "forge-handler-fake"), '#!/bin/sh\ncat >/dev/null\necho \'{"changes":[]}\'\n');
    chmodSync(join(plugins, "forge-handler-fake"), 0o755);
    writeFileSync(join(plugins, "forge-handler-fake.json"), JSON.stringify({ id: "fake", build: "test", formats: [".fake"] }));
    writeFileSync(join(home, ".forge", "renderers", "fake.js"), "export {};\n");

    // `forge` on PATH is the build under test, and the browser openers forge
    // calls are no-ops, so the command runs exactly as the panel shows it.
    symlinkSync(resolve(FORGE_BIN!), join(bin, "forge"));
    for (const opener of ["xdg-open", "open"]) {
      // Records what forge asked the browser to open: --embed's ForgeHub page.
      writeFileSync(join(bin, opener), `#!/bin/sh\necho "$1" >> "${join(root, "opened")}"\n`);
      chmodSync(join(bin, opener), 0o755);
    }

    env = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Tier L",
      GIT_AUTHOR_EMAIL: "tierl@example.test",
      GIT_COMMITTER_NAME: "Tier L",
      GIT_COMMITTER_EMAIL: "tierl@example.test",
    };

    git("init", "-q");
    shas.push(
      commit(
        {
          ".forge/formats": ".fake\n",
          "model.fake": "base model\n",
          "scenes/my $cene.fake": "base spaced\n",
          "-dash.fake": "base dash\n",
          "gone.fake": "base gone\n",
          "old/name.fake": "renamed model\n",
        },
        "base",
      ),
    );
    shas.push(
      commit(
        {
          "model.fake": "head model\n",
          "scenes/my $cene.fake": "head spaced\n",
          "-dash.fake": "head dash\n",
          "gone.fake": null,
          "added.fake": "head added\n",
          "old/name.fake": null,
          "new/name.fake": "renamed model\n",
        },
        "head",
      ),
    );
    // The clone has local edits on top: forge must read the revisions, not
    // the working tree, or it diffs what the person happens to have checked out.
    writeFileSync(join(repo, "model.fake"), "uncommitted edit\n");
  });

  afterAll(() => {
    for (const p of running) p.kill();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  /** Runs the command in the clone until forge prints its URL; returns base and head as served. */
  async function serve(command: string): Promise<{ base: string | null; head: string | null }> {
    const child = spawn("sh", ["-c", command], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    running.add(child);
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    try {
      const url = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no URL within 15 s:\n${out}`)), 15_000);
        child.stdout.on("data", () => {
          const m = out.match(/http:\/\/127\.0\.0\.1:\d+[^\s]*/);
          if (m) {
            clearTimeout(timer);
            resolve(m[0]);
          }
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`forge exited ${code} without serving:\n${out}`));
        });
      });
      // Relative to the page forge printed: forge serves it under a secret path
      // (ForgeHubProject/forge#76), and at the server's root before that.
      const blob = async (side: string) => {
        const res = await fetch(new URL(`blob/${side}`, url));
        return res.ok ? res.text() : null;
      };
      return { base: await blob("base"), head: await blob("head") };
    } finally {
      child.kill();
      running.delete(child);
    }
  }

  const handoff = (path: string) => forgeCommand({ path, baseSha: shas[0], headSha: shas[1] });

  it("serves both revisions of an edited file, not the working tree", async () => {
    expect(await serve(handoff("model.fake"))).toEqual({ base: "base model\n", head: "head model\n" });
  }, 30_000);

  it("reaches a path with a space and a $ through the shell quoting", async () => {
    expect(await serve(handoff("scenes/my $cene.fake"))).toEqual({
      base: "base spaced\n",
      head: "head spaced\n",
    });
  }, 30_000);

  it("takes a dash-led path as a path", async () => {
    expect(await serve(handoff("-dash.fake"))).toEqual({ base: "base dash\n", head: "head dash\n" });
  }, 30_000);

  it("serves a deleted file with no head and an added file with no base", async () => {
    expect(await serve(handoff("gone.fake"))).toEqual({ base: "base gone\n", head: null });
    expect(await serve(handoff("added.fake"))).toEqual({ base: null, head: "head added\n" });
  }, 30_000);

  // Tier L doesn't trace a rename back: at its new path the base has nothing,
  // so forge shows the file as new.
  it("serves a renamed file at its new path as a new file", async () => {
    expect(await serve(handoff("new/name.fake"))).toEqual({ base: null, head: "renamed model\n" });
  }, 30_000);

  // The first commit has no base revision: the panel gives `forge show`,
  // which compares the commit with nothing, so the file reads as new.
  it("serves a file in the first commit as wholly new", async () => {
    const command = forgeCommand({ path: "model.fake", baseSha: null, headSha: shas[0] });
    expect(command).toMatch(/^forge show --web /);
    expect(await serve(command)).toEqual({ base: null, head: "base model\n" });
  }, 30_000);

  // #357: the panel's command with --embed, run as given. forge opens the
  // ForgeHub page with its own page in the fragment, and that page serves the
  // two revisions. forge before 1.2 has no --embed: skipped there.
  it("opens the ForgeHub page with forge's page in the fragment, for --embed", async (ctx) => {
    const help = execFileSync("sh", ["-c", "forge diff --help"], { cwd: repo, env, encoding: "utf8" });
    if (!help.includes("--embed")) return ctx.skip();
    const page = "https://forgehub.example/alice/art/commits/abc";
    const opened = join(root, "opened");
    rmSync(opened, { force: true });
    const command = forgeEmbedCommand({ path: "model.fake", baseSha: shas[0], headSha: shas[1] }, page);
    const child = spawn("sh", ["-c", command], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    running.add(child);
    let out = "";
    child.stderr.on("data", (d) => (out += d));
    try {
      const url = await new Promise<string>((resolve, reject) => {
        const timer = setInterval(() => {
          if (existsSync(opened)) {
            clearInterval(timer);
            resolve(readFileSync(opened, "utf8").trim());
          }
        }, 50);
        child.on("exit", (code) => {
          clearInterval(timer);
          reject(new Error(`forge exited ${code}:\n${out}`));
        });
      });
      expect(url.startsWith(`${page}#forge=`)).toBe(true);
      const fragment = new URLSearchParams(url.slice(url.indexOf("#") + 1));
      expect(fragment.get("path")).toBe("model.fake");
      const forgePage = fragment.get("forge")!;
      expect(forgePage).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+\/$/);
      const blob = async (side: string) => (await fetch(new URL(`blob/${side}`, forgePage))).text();
      expect({ base: await blob("base"), head: await blob("head") }).toEqual({ base: "base model\n", head: "head model\n" });
    } finally {
      child.kill();
      running.delete(child);
    }
  }, 30_000);
});
