import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { vi, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

// Reading files kept in Git LFS through their pointers (#305 PR 3): a real
// repository whose models are pointers, a real object store, and a database
// that knows which repository links which object.

const H = vi.hoisted(() => ({
  /** `${repoId}:${oid}` → the object's size, for each object a repository links. */
  links: new Map<string, bigint>(),
  ingested: [] as Array<{ sourceFile: string; gitCommitSha: string; bytes: Buffer }>,
}));

vi.mock("../prisma.js", () => ({
  prisma: {
    repo: { findFirst: vi.fn() },
    repoRedirect: { findUnique: vi.fn(async () => null) },
    user: { findUnique: vi.fn() },
    repoLfsObject: {
      findUnique: vi.fn(async ({ where }: any) => {
        const size = H.links.get(`${where.repoId_oid.repoId}:${where.repoId_oid.oid}`);
        return size === undefined ? null : { object: { size } };
      }),
    },
  },
}));
vi.mock("../fhr/official-handlers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fhr/official-handlers.js")>()),
  officialHandlerId: vi.fn(async (ext: string) => (ext === ".glb" ? "gltf-scene" : null)),
  officialWasmDiffOutcome: vi.fn(async (_path: string, _exts: Set<string>, base: Buffer, head: Buffer) => ({
    kind: "ok",
    handlerId: "gltf-scene",
    diff: { summary: `${base.length} -> ${head.length}`, baseHead: [sha256(base), sha256(head)] },
  })),
}));
vi.mock("../fhr-entities.js", () => ({
  ingestSceneSnapshot: vi.fn(async (s: { sourceFile: string; gitCommitSha: string; bytes: Buffer }) => {
    H.ingested.push({ sourceFile: s.sourceFile, gitCommitSha: s.gitCommitSha, bytes: s.bytes });
  }),
}));

import type { FastifyInstance } from "fastify";
import { prisma } from "../prisma.js";
import { officialWasmDiffOutcome } from "../fhr/official-handlers.js";
import { createTestRepo, makeCommit, type TestRepo } from "./helpers/git.js";
import { createTestServer, authHeader } from "./helpers/server.js";
import { writeLfsObject } from "../git-storage.js";
import { listBlobSizes } from "../git-utils.js";
import { LFS_POINTER_MIN_BYTES, parseLfsPointer } from "../lfs/pointers.js";
import { fileSize, headBytes, lfsPointerSizes, readFileBytes, statFile } from "../lfs/files.js";
import { ingestCommitRange } from "../ingest.js";

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const pointer = (data: Buffer) =>
  `version https://git-lfs.github.com/spec/v1\noid sha256:${sha256(data)}\nsize ${data.length}\n`;

// A binary model (a NUL early on), its next version, a text file, an object
// another repository pushed, and one nobody did.
const MODEL = Buffer.concat([Buffer.from("glTF\u0002\u0000\u0000\u0000"), Buffer.alloc(20000, 7)]);
const MODEL2 = Buffer.concat([Buffer.from("glTF\u0002\u0000\u0000\u0000"), Buffer.alloc(30000, 9)]);
const NOTES = Buffer.from("Lantern notes: brass, a glass chimney, one wick.\n".repeat(50));
const BORROWED = Buffer.from("another repository's model\n".repeat(100));
const NEVER = Buffer.from("never uploaded\n");

const REPO = {
  id: "repo-1", name: "art", visibility: "PUBLIC", storageKey: "acme/art.git",
  ownerId: "owner", orgId: null, collaborators: [], teamAccess: [], org: null,
};
const FILES = { id: REPO.id, storageKey: REPO.storageKey };

let repo: TestRepo;
let app: FastifyInstance;
let first: string;
let second: string;

async function store(data: Buffer, ...repoIds: string[]) {
  await writeLfsObject(sha256(data), data.length, Readable.from([data]));
  for (const id of repoIds) H.links.set(`${id}:${sha256(data)}`, BigInt(data.length));
}

beforeAll(async () => {
  repo = await createTestRepo(REPO.storageKey);
  first = await makeCommit(repo.workDir, {
    ".forge/formats": ".glb\n",
    "models/lantern.glb": pointer(MODEL),
    "models/borrowed.glb": pointer(BORROWED),
    "models/lost.glb": pointer(NEVER),
    "notes/lantern.md": pointer(NOTES),
    "plain.txt": "just text\n",
    // Shaped like a pointer, but its oid isn't one.
    "fake.txt": `version https://git-lfs.github.com/spec/v1\noid sha256:${"z".repeat(64)}\nsize 12\n`,
  }, "Art, in LFS");
  second = await makeCommit(repo.workDir, { "models/lantern.glb": pointer(MODEL2) }, "Rework the lantern");
  await store(MODEL, REPO.id);
  await store(MODEL2, REPO.id);
  await store(NOTES, REPO.id);
  await store(BORROWED, "repo-2");
  app = await createTestServer();
});

afterAll(async () => {
  await app.close();
  await rm(`${repo.storageRoot}-lfs`, { recursive: true, force: true });
  await repo.cleanup();
});

beforeEach(() => {
  vi.mocked(prisma.repo.findFirst).mockResolvedValue(REPO as never);
});

afterEach(() => {
  delete process.env["FORGEHUB_LFS"];
});

describe("parseLfsPointer", () => {
  it("reads the object a pointer names", () => {
    expect(parseLfsPointer(Buffer.from(pointer(MODEL)))).toEqual({ oid: sha256(MODEL), size: MODEL.length });
    const legacy = pointer(NOTES).replace("git-lfs.github.com", "hawser.github.com");
    expect(parseLfsPointer(Buffer.from(legacy))).toEqual({ oid: sha256(NOTES), size: NOTES.length });
    const withExtension = pointer(NOTES).replace("\noid", "\next-0-foo sha256:" + "a".repeat(64) + "\noid");
    expect(parseLfsPointer(Buffer.from(withExtension))?.oid).toBe(sha256(NOTES));
  });

  it("refuses anything that isn't exactly a pointer", () => {
    const good = pointer(MODEL);
    for (const bad of [
      good.slice(0, -1), // no final newline
      good.replace(/\n/g, "\r\n"),
      good.replace("spec/v1", "spec/v2"),
      good.replace("oid sha256:", "oid sha1:"),
      good.replace(/size \d+/, "size 12kb"),
      good.replace(/\noid [^\n]+/, ""), // no oid
      good.replace(/\nsize [^\n]+/, ""), // no size
      good + "size 5\n", // size twice
      "x" + good,
      good + "#".repeat(1024), // too long to be one
    ]) {
      expect(parseLfsPointer(Buffer.from(bad)), JSON.stringify(bad)).toBeNull();
    }
    expect(Buffer.byteLength(pointer(Buffer.alloc(0)))).toBeGreaterThanOrEqual(LFS_POINTER_MIN_BYTES);
  });
});

describe("statFile and readFileBytes", () => {
  it("sees a stored object through its pointer", async () => {
    expect(await statFile(FILES, first, "models/lantern.glb")).toEqual({
      kind: "blob", oid: sha256(MODEL), size: MODEL.length, lfs: true,
    });
    const read = await readFileBytes(FILES, second, "models/lantern.glb");
    expect(read.kind === "ok" && read.buf.equals(MODEL2)).toBe(true);
    expect(await fileSize(FILES, first, "models/lantern.glb")).toBe(MODEL.length);
    expect((await headBytes(FILES, { oid: sha256(MODEL), lfs: true }, 8)).toString("latin1")).toBe("glTF\u0002\u0000\u0000\u0000");
  });

  it("never follows a pointer to an object this repository doesn't link", async () => {
    // Another repository pushed it: its hash alone isn't access.
    expect(await statFile(FILES, first, "models/borrowed.glb")).toEqual({
      kind: "lfs-missing", oid: sha256(BORROWED), size: BORROWED.length,
    });
    expect(await statFile(FILES, first, "models/lost.glb")).toMatchObject({ kind: "lfs-missing" });
    expect(await readFileBytes(FILES, first, "models/lost.glb")).toMatchObject({ kind: "lfs-missing", size: NEVER.length });
    // The declared size is still the file's size.
    expect(await fileSize(FILES, first, "models/borrowed.glb")).toBe(BORROWED.length);
  });

  it("leaves other files alone", async () => {
    expect(await statFile(FILES, first, "plain.txt")).toMatchObject({ kind: "blob", size: 10, lfs: false });
    expect(await statFile(FILES, first, "fake.txt")).toMatchObject({ kind: "blob", lfs: false });
    expect(await statFile(FILES, first, "nope.txt")).toEqual({ kind: "missing" });
    expect(await statFile(FILES, first, "models")).toEqual({ kind: "not-blob" });
    // A commit that doesn't resolve is a failure for sizes, not "no file".
    await expect(fileSize(FILES, "no-such-ref", "plain.txt")).rejects.toThrow();
  });

  it("reads pointers as plain files with LFS turned off", async () => {
    process.env["FORGEHUB_LFS"] = "off";
    expect(await statFile(FILES, first, "models/lantern.glb")).toMatchObject({
      kind: "blob", size: Buffer.byteLength(pointer(MODEL)), lfs: false,
    });
  });

  it("sizes every pointer in a tree in one read, as the formats bar needs", async () => {
    const blobs = await listBlobSizes(REPO.storageKey, first);
    const sizes = await lfsPointerSizes(REPO.storageKey, blobs.map((b) => ({ oid: b.oid!, size: b.size })));
    const byPath = Object.fromEntries(blobs.map((b) => [b.path, sizes.get(b.oid!)]));
    expect(byPath).toEqual({
      ".forge/formats": undefined,
      "fake.txt": undefined,
      "models/borrowed.glb": BORROWED.length,
      "models/lantern.glb": MODEL.length,
      "models/lost.glb": NEVER.length,
      "notes/lantern.md": NOTES.length,
      "plain.txt": undefined,
    });
  });
});

describe("routes, through LFS pointers", () => {
  const get = (url: string, method: "GET" | "HEAD" = "GET") => app.inject({ method, url: `/repos/acme/art/${url}` });

  it("/rawblob serves the object, not the pointer", async () => {
    const res = await get(`rawblob?path=models/lantern.glb&sha=${first}`);
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(MODEL)).toBe(true);
    expect(res.headers["content-length"]).toBe(String(MODEL.length));
    expect(res.headers["etag"]).toBe(`"${sha256(MODEL)}"`);
    const head = await get(`rawblob?path=models/lantern.glb&sha=${first}`, "HEAD");
    expect(head.headers["content-length"]).toBe(String(MODEL.length));

    const missing = await get(`rawblob?path=models/borrowed.glb&sha=${first}`);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: "lfs-object-missing", lfs: { oid: sha256(BORROWED), size: BORROWED.length } });

    process.env["FORGEHUB_LFS"] = "off";
    const off = await get(`rawblob?path=models/lantern.glb&sha=${first}`);
    expect(off.body).toBe(pointer(MODEL));
  });

  it("/rawblob answers every Range form for a file in LFS, which it can read from any offset", async () => {
    const at = `/repos/acme/art/rawblob?path=notes/lantern.md&sha=${first}`;
    const etag = `"${sha256(NOTES)}"`;
    const ranged = (range: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET") =>
      app.inject({ method, url: at, headers: { range, ...headers } });

    expect((await app.inject({ method: "HEAD", url: at })).headers["accept-ranges"]).toBe("bytes");

    // The notes repeat every 49 bytes, so a piece read from the wrong offset shows.
    const middle = await ranged("bytes=100-160");
    expect(middle.statusCode).toBe(206);
    expect(middle.rawPayload.equals(NOTES.subarray(100, 161))).toBe(true);
    expect(middle.headers["content-range"]).toBe(`bytes 100-160/${NOTES.length}`);
    expect(middle.headers["content-length"]).toBe("61");
    expect(middle.headers["etag"]).toBe(etag);
    expect(middle.headers["accept-ranges"]).toBe("bytes");

    // A resumed download: the rest, from where it stopped, of the same file.
    const rest = await ranged(`bytes=${NOTES.length - 30}-`, { "if-range": etag });
    expect(rest.statusCode).toBe(206);
    expect(rest.rawPayload.equals(NOTES.subarray(-30))).toBe(true);
    expect((await ranged("bytes=-10")).rawPayload.equals(NOTES.subarray(-10))).toBe(true);
    // The clipped and the exact end: an end past the file is not an error, it
    // names the last byte (`parseRange` clamps), and the exact end serves one.
    expect((await ranged("bytes=5-999999")).rawPayload.equals(NOTES.subarray(5))).toBe(true);
    expect((await ranged(`bytes=${NOTES.length - 1}-${NOTES.length - 1}`)).rawPayload.equals(NOTES.subarray(-1))).toBe(
      true,
    );

    // The file changed since that download started: all of it, not a piece of
    // the new one spliced onto the old.
    const changed = await ranged("bytes=100-", { "if-range": `"${"0".repeat(64)}"` });
    expect(changed.statusCode).toBe(200);
    expect(changed.rawPayload.equals(NOTES)).toBe(true);

    const past = await ranged(`bytes=${NOTES.length}-`);
    expect(past.statusCode).toBe(416);
    expect(past.headers["content-range"]).toBe(`bytes */${NOTES.length}`);
    // Unless the file changed, in which case the range doesn't apply at all.
    expect((await ranged(`bytes=${NOTES.length}-`, { "if-range": '"other"' })).statusCode).toBe(200);

    // Several ranges at once get the whole file, which a server may always send.
    const several = await ranged("bytes=0-1,5-6");
    expect(several.statusCode).toBe(200);
    expect(several.rawPayload.equals(NOTES)).toBe(true);

    // A range is for GET; a HEAD describes the whole file.
    const head = await ranged("bytes=0-9", {}, "HEAD");
    expect(head.statusCode).toBe(200);
    expect(head.headers["content-length"]).toBe(String(NOTES.length));
    expect(head.headers["content-range"]).toBeUndefined();

    // A cached copy is still current: 304 before any range is looked at.
    expect((await ranged("bytes=0-9", { "if-none-match": etag })).statusCode).toBe(304);

    // An operator's size ceiling covers the file's pieces too, or a client could
    // fetch an over-limit file a range at a time.
    process.env["FORGEHUB_RAWBLOB_MAX_BYTES"] = "100";
    try {
      expect((await ranged("bytes=0-9")).statusCode).toBe(413);
    } finally {
      delete process.env["FORGEHUB_RAWBLOB_MAX_BYTES"];
    }
  });

  it("/rawblob sends a file kept in git whole, Range or not, and says it can't do ranges", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/repos/acme/art/rawblob?path=plain.txt&sha=${first}`,
      headers: { range: "bytes=0-3" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("just text\n");
    expect(res.headers["accept-ranges"]).toBe("none");
    expect(res.headers["content-range"]).toBeUndefined();
  });

  it("a Range on a private repo goes through the same authorization as the whole file (#178)", async () => {
    // The ranged path shares the whole-file path's pre-flight, so a range must
    // never become a way to learn about a file its reader may not open: a 206
    // hands over bytes, and even a 416 leaks the file's size through
    // `Content-Range: bytes */<size>` — an oracle unless authorization runs
    // first. Both answers below are the route's "no such repository for you"
    // 404, byte-identical to what a rangeless GET gets.
    vi.mocked(prisma.repo.findFirst).mockResolvedValue({ ...REPO, visibility: "PRIVATE" } as never);
    const at = `/repos/acme/art/rawblob?path=notes/lantern.md&sha=${first}`;
    const etag = `"${sha256(NOTES)}"`;

    // A guest: the whole file is 404, and so is every range of it.
    expect((await app.inject({ method: "GET", url: at })).statusCode).toBe(404);
    for (const range of ["bytes=0-9", `bytes=${NOTES.length}-`, "bytes=-10", "bytes=999999-", "bytes=0-1,5-6"]) {
      const ranged = await app.inject({ method: "GET", url: at, headers: { range } });
      expect(ranged.statusCode, range).toBe(404);
      expect(ranged.headers["content-range"], range).toBeUndefined();
      expect(ranged.headers["accept-ranges"], range).toBeUndefined();
    }
    // A HEAD — which the route answers from the pre-flight and without reading
    // anything — must not say "yes" where a GET says no either.
    expect((await app.inject({ method: "HEAD", url: at, headers: { range: "bytes=0-9" } })).statusCode).toBe(404);

    // A signed-in non-collaborator gets the same 404, range or not.
    const stranger = { headers: { authorization: await authHeader(app, "stranger-1") } };
    expect((await app.inject({ method: "GET", url: at, ...stranger })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: "GET", url: at, headers: { ...stranger.headers, range: "bytes=0-9" } })).statusCode,
    ).toBe(404);

    // The owner may read, whole or in parts — authorization, not the range,
    // decides; and the ETag is theirs to resume against either way.
    const owner = { headers: { authorization: await authHeader(app, "owner") } };
    const whole = await app.inject({ method: "GET", url: at, ...owner });
    expect(whole.statusCode).toBe(200);
    expect(whole.rawPayload.equals(NOTES)).toBe(true);
    const piece = await app.inject({ method: "GET", url: at, headers: { ...owner.headers, range: "bytes=5-9" } });
    expect(piece.statusCode).toBe(206);
    expect(piece.rawPayload.equals(NOTES.subarray(5, 10))).toBe(true);
    expect(piece.headers["etag"]).toBe(etag);
    // Still denied past the end, with its size named, for the reader who may read.
    const past = await app.inject({
      method: "GET",
      url: at,
      headers: { ...owner.headers, range: `bytes=${NOTES.length}-` },
    });
    expect(past.statusCode).toBe(416);
    expect(past.headers["content-range"]).toBe(`bytes */${NOTES.length}`);
  });

  it("/blob-meta describes the object and says it's in LFS", async () => {
    const res = await get("blob-meta?ref=main&path=models/lantern.glb");
    expect(res.json()).toMatchObject({
      size: MODEL2.length,
      binary: true,
      lfs: { oid: sha256(MODEL2), size: MODEL2.length, stored: true },
      format: { ext: ".glb", handlerId: "gltf-scene", semanticDiffs: true },
    });
    const lost = await get("blob-meta?ref=main&path=models/lost.glb");
    expect(lost.json()).toMatchObject({ size: NEVER.length, lfs: { oid: sha256(NEVER), stored: false } });
    expect((await get("blob-meta?ref=main&path=plain.txt")).json()).toMatchObject({ size: 10, binary: false, lfs: null });
  });

  it("/blob gives a text object's text, and a missing one's pointer, flagged", async () => {
    const res = await get("blob?ref=main&path=notes/lantern.md");
    expect(res.json()).toMatchObject({
      content: NOTES.toString("utf8").trim(),
      lfs: { oid: sha256(NOTES), size: NOTES.length, stored: true },
    });
    const lost = await get("blob?ref=main&path=models/lost.glb");
    expect(lost.json()).toMatchObject({ content: pointer(NEVER).trim(), lfs: { stored: false } });
    expect((await get("blob?ref=main&path=plain.txt")).json().lfs).toBeUndefined();
  });

  it("/filediff hands the handler both objects", async () => {
    const res = await get(`filediff?path=models/lantern.glb&sha=${second}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().baseHead).toEqual([sha256(MODEL), sha256(MODEL2)]);
    const [, , base, head] = vi.mocked(officialWasmDiffOutcome).mock.calls.at(-1)!;
    expect(base.equals(MODEL) && head.equals(MODEL2)).toBe(true);

    const lost = await get(`filediff?path=models/lost.glb&sha=${first}`);
    expect(lost.statusCode).toBe(404);
    expect(lost.json().code).toBe("lfs-object-missing");
  });

  it("/filediff holds an LFS object to the handler limit by its own size, not its pointer's", async () => {
    vi.stubEnv("FORGEHUB_HANDLER_MAX_BYTES", String(MODEL2.length - 1));
    try {
      const res = await get(`filediff?path=models/lantern.glb&sha=${second}`);
      expect(res.statusCode).toBe(413);
      expect(res.json()).toMatchObject({ reason: "too-large", size: MODEL2.length, limit: MODEL2.length - 1 });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("ingest", () => {
  it("reads each version's object, and skips a pointer whose object isn't here", async () => {
    H.ingested = [];
    await ingestCommitRange(REPO.id, repo.bareRepoPath, "0".repeat(40), second);
    const seen = H.ingested.map((s) => [s.sourceFile, s.gitCommitSha === first ? 1 : 2, sha256(s.bytes)]);
    expect(seen).toEqual([
      ["models/lantern.glb", 1, sha256(MODEL)],
      ["models/lantern.glb", 2, sha256(MODEL2)],
    ]);
  });
});
