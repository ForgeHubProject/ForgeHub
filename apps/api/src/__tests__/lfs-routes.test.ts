import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { vi, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

// The LFS routes against an in-memory database: repositories, personal access
// tokens, and the two LFS tables. Objects are stored on a real temp directory.

type FakeRepo = {
  id: string;
  name: string;
  handle: string;
  ownerId: string;
  visibility: "PUBLIC" | "PRIVATE";
  storageKey: string;
  archivedAt: Date | null;
  collaborators: Array<{ userId: string; role: "READER" | "WRITER" }>;
};

const H = vi.hoisted(() => ({
  repos: [] as FakeRepo[],
  objects: new Map<string, { oid: string; size: bigint }>(),
  links: new Set<string>(),
  pats: new Map<string, { id: string; userId: string; scopes: string; expiresAt: Date | null }>(),
  sshKeys: new Map<string, { userId: string }>(),
  deployKeys: new Map<string, { repoId: string; readOnly: boolean }>(),
}));

vi.mock("../prisma.js", () => ({
  prisma: {
    repo: {
      findFirst: vi.fn(async ({ where }: any) => {
        if (where.id) return H.repos.find((r) => r.id === where.id) ?? null;
        const handle = where.OR?.[0]?.owner?.handle;
        return H.repos.find((r) => r.handle === handle && r.name === where.name) ?? null;
      }),
    },
    repoRedirect: { findUnique: vi.fn(async () => null) },
    user: { findFirst: vi.fn(async () => null) },
    personalAccessToken: {
      findUnique: vi.fn(async ({ where }: any) => H.pats.get(where.tokenHash) ?? null),
      update: vi.fn(async () => ({})),
    },
    sSHKey: { findUnique: vi.fn(async ({ where }: any) => H.sshKeys.get(where.id) ?? null) },
    deployKey: { findUnique: vi.fn(async ({ where }: any) => H.deployKeys.get(where.id) ?? null) },
    lfsObject: {
      // An upload clears a cleanup mark first (lfs/sweep.ts); nothing here is ever marked.
      updateMany: vi.fn(async () => ({ count: 0 })),
      upsert: vi.fn(async ({ where, create }: any) => {
        if (!H.objects.has(where.oid)) H.objects.set(where.oid, create);
        return H.objects.get(where.oid);
      }),
    },
    repoLfsObject: {
      upsert: vi.fn(async ({ where }: any) => {
        const { repoId, oid } = where.repoId_oid;
        H.links.add(`${repoId}:${oid}`);
        return { repoId, oid };
      }),
      findUnique: vi.fn(async ({ where }: any) => {
        const { repoId, oid } = where.repoId_oid;
        return H.links.has(`${repoId}:${oid}`) ? { object: { size: H.objects.get(oid)!.size } } : null;
      }),
    },
  },
}));

import type { FastifyInstance } from "fastify";
import { createTestServer, authHeader } from "./helpers/server.js";
import { hashToken } from "../tokens.js";
import { lfsObjectPath, writeLfsObject } from "../git-storage.js";
import { signLfsLink, verifyLfsLink, type LfsLink } from "../lfs/links.js";
import { signLfsSshSignIn, verifyLfsSshSignIn, type LfsSshSignIn } from "../lfs/ssh.js";
import { MAX_BATCH_OBJECTS, parseRange } from "../routes/lfs.js";

const LFS = "application/vnd.git-lfs+json";
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

const MODEL = Buffer.from("solid lantern\n".repeat(4096));
const MODEL_OID = sha256(MODEL);
const TEXTURE = Buffer.from("texture bytes, a private one\n".repeat(512));
const TEXTURE_OID = sha256(TEXTURE);

function repo(id: string, handle: string, name: string, extra: Partial<FakeRepo> = {}): FakeRepo {
  return {
    id,
    name,
    handle,
    ownerId: handle,
    visibility: "PUBLIC",
    storageKey: `${handle}/${name}.git`,
    archivedAt: null,
    collaborators: [],
    ...extra,
  };
}

let app: FastifyInstance;
let storageRoot: string;
let alice: string;
let bob: string;
let carol: string;

beforeAll(async () => {
  storageRoot = await mkdtemp(join(tmpdir(), "fh-lfs-routes-"));
  process.env["GIT_STORAGE_ROOT"] = storageRoot;
  app = await createTestServer();
  alice = await authHeader(app, "alice");
  bob = await authHeader(app, "bob");
  carol = await authHeader(app, "carol");
});

afterAll(async () => {
  await app.close();
  delete process.env["GIT_STORAGE_ROOT"];
  await rm(storageRoot, { recursive: true, force: true });
  await rm(`${storageRoot}-lfs`, { recursive: true, force: true });
});

beforeEach(async () => {
  H.repos = [
    repo("r-art", "alice", "art", { collaborators: [{ userId: "bob", role: "READER" }] }),
    repo("r-secret", "alice", "secret", { visibility: "PRIVATE" }),
    repo("r-old", "alice", "old", { archivedAt: new Date() }),
    repo("r-carol", "carol", "private-stash", { visibility: "PRIVATE" }),
  ];
  H.objects.clear();
  H.links.clear();
  H.pats.clear();
  H.sshKeys = new Map([
    ["key-alice", { userId: "alice" }],
    ["key-bob", { userId: "bob" }],
  ]);
  H.deployKeys = new Map([
    ["dk-ro", { repoId: "r-secret", readOnly: true }],
    ["dk-rw", { repoId: "r-secret", readOnly: false }],
    ["dk-carol", { repoId: "r-carol", readOnly: false }],
  ]);
  await rm(`${storageRoot}-lfs`, { recursive: true, force: true });
  delete process.env["PUBLIC_URL"];
  delete process.env["FORGEHUB_LFS"];
  delete process.env["FORGEHUB_LFS_MAX_OBJECT_BYTES"];
});

/** Put `data` in the store and link it to `repoId`, as an earlier push would have. */
async function hold(repoId: string, data: Buffer) {
  const oid = sha256(data);
  await writeLfsObject(oid, data.length, Readable.from([data]));
  H.objects.set(oid, { oid, size: BigInt(data.length) });
  H.links.add(`${repoId}:${oid}`);
}

function batch(path: string, body: unknown, authorization?: string) {
  return app.inject({
    method: "POST",
    url: `/git/${path}.git/info/lfs/objects/batch`,
    headers: { "content-type": LFS, accept: LFS, ...(authorization ? { authorization } : {}) },
    payload: JSON.stringify(body),
  });
}

const upload = (objects: Array<{ oid: string; size: number }>) => ({ operation: "upload", transfers: ["basic"], objects });
const download = (objects: Array<{ oid: string; size: number }>) => ({ operation: "download", objects });

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

function pat(userId: string, scopes: string): string {
  const token = `fh_test_${userId}_${scopes.replace(/\W/g, "")}`;
  H.pats.set(hashToken(token), { id: `pat-${userId}`, userId, scopes, expiresAt: null });
  return basic(userId, token);
}

describe("LFS batch", () => {
  it("hands a writer an upload and a verify link for each object, under PUBLIC_URL", async () => {
    process.env["PUBLIC_URL"] = "https://forge.example/";
    const res = await batch("alice/art", upload([{ oid: MODEL_OID, size: MODEL.length }]), alice);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain(LFS);
    const body = res.json();
    expect(body).toMatchObject({ transfer: "basic", hash_algo: "sha256" });
    const [object] = body.objects;
    expect(object).toMatchObject({ oid: MODEL_OID, size: MODEL.length, authenticated: true });
    expect(object.actions.upload.href).toBe(`https://forge.example/git/alice/art.git/info/lfs/objects/${MODEL_OID}`);
    expect(object.actions.verify.href).toBe("https://forge.example/git/alice/art.git/info/lfs/verify");
    expect(object.actions.upload.expires_in).toBe(3600);
    const link = verifyLfsLink(object.actions.upload.header.Authorization.replace(/^Bearer /, ""));
    expect(link).toMatchObject({ repoId: "r-art", oid: MODEL_OID, action: "upload", size: MODEL.length, userId: "alice" });
  });

  it("builds links from the request's own address when PUBLIC_URL is unset", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/git/alice/art.git/info/lfs/objects/batch",
      headers: { "content-type": LFS, authorization: alice, host: "git.internal:8080", "x-forwarded-proto": "https" },
      payload: JSON.stringify(upload([{ oid: MODEL_OID, size: MODEL.length }])),
    });
    expect(res.json().objects[0].actions.upload.href).toBe(
      `https://git.internal:8080/git/alice/art.git/info/lfs/objects/${MODEL_OID}`,
    );
  });

  it("asks for nothing the repository already holds", async () => {
    await hold("r-art", MODEL);
    const res = await batch("alice/art", upload([{ oid: MODEL_OID, size: MODEL.length }]), alice);
    expect(res.json().objects).toEqual([{ oid: MODEL_OID, size: MODEL.length }]);
  });

  it("still asks for an object the server holds for another repository, and won't hand it out", async () => {
    await hold("r-carol", TEXTURE);
    const up = await batch("alice/art", upload([{ oid: TEXTURE_OID, size: TEXTURE.length }]), alice);
    expect(up.json().objects[0].actions.upload).toBeDefined();
    const down = await batch("alice/art", download([{ oid: TEXTURE_OID, size: TEXTURE.length }]), alice);
    expect(down.json().objects[0]).toEqual({
      oid: TEXTURE_OID,
      size: TEXTURE.length,
      error: { code: 404, message: "Object does not exist" },
    });
  });

  it("hands out download links for held objects, to guests on a public repository too", async () => {
    await hold("r-art", MODEL);
    const res = await batch("alice/art", download([{ oid: MODEL_OID, size: MODEL.length }]));
    expect(res.statusCode).toBe(200);
    const [object] = res.json().objects;
    expect(object.actions.download.href).toMatch(new RegExp(`/git/alice/art.git/info/lfs/objects/${MODEL_OID}$`));
    expect(object.actions.upload).toBeUndefined();
  });

  it("asks a guest to sign in for a private repository, and hides it from someone without access", async () => {
    const guest = await batch("alice/secret", download([{ oid: MODEL_OID, size: 1 }]));
    expect(guest.statusCode).toBe(401);
    expect(guest.headers["lfs-authenticate"]).toBe('Basic realm="ForgeHub"');
    expect(guest.json()).toEqual({ message: "Authentication required" });
    const stranger = await batch("alice/secret", download([{ oid: MODEL_OID, size: 1 }]), carol);
    expect(stranger.statusCode).toBe(404);
  });

  it("refuses uploads from guests, readers, read-only tokens, and to archived repositories", async () => {
    const one = upload([{ oid: MODEL_OID, size: MODEL.length }]);
    expect((await batch("alice/art", one)).statusCode).toBe(401);
    const reader = await batch("alice/art", one, bob);
    expect(reader.statusCode).toBe(403);
    expect(reader.json().message).toBe("Write access denied");
    const readOnly = await batch("alice/art", one, pat("alice", "repo:read"));
    expect(readOnly.statusCode).toBe(403);
    expect(readOnly.json().message).toBe("Token is missing the 'repo:write' scope");
    expect((await batch("alice/art", one, pat("alice", "repo:write"))).statusCode).toBe(200);
    const archived = await batch("alice/old", one, alice);
    expect(archived.statusCode).toBe(403);
    expect(archived.json().message).toBe("This repository is archived and read-only.");
  });

  it("answers bad objects one by one, and files over the limit with the limit", async () => {
    process.env["FORGEHUB_LFS_MAX_OBJECT_BYTES"] = String(20 * 1024);
    const res = await batch(
      "alice/art",
      upload([
        { oid: "NOT-A-HASH", size: 3 },
        { oid: MODEL_OID, size: -1 },
        { oid: MODEL_OID, size: MODEL.length },
        { oid: TEXTURE_OID, size: TEXTURE.length },
      ]),
      alice,
    );
    expect(res.statusCode).toBe(200);
    const [badOid, badSize, tooLarge, fits] = res.json().objects;
    expect(badOid.error.code).toBe(422);
    expect(badSize.error.code).toBe(422);
    expect(tooLarge.error).toEqual({ code: 422, message: "56 KiB is over this server's limit of 20 KiB per file." });
    expect(fits.actions.upload).toBeDefined();
  });

  it("refuses malformed requests whole", async () => {
    expect((await batch("alice/art", { operation: "delete", objects: [] }, alice)).statusCode).toBe(422);
    expect((await batch("alice/art", { operation: "upload" }, alice)).statusCode).toBe(422);
    const sha512 = await batch("alice/art", { ...upload([]), hash_algo: "sha512" }, alice);
    expect(sha512.statusCode).toBe(409);
    const many = Array.from({ length: MAX_BATCH_OBJECTS + 1 }, () => ({ oid: MODEL_OID, size: 1 }));
    expect((await batch("alice/art", upload(many), alice)).statusCode).toBe(413);
    expect((await batch("alice/nope", upload([]), alice)).statusCode).toBe(404);
    const notJson = await app.inject({
      method: "POST",
      url: "/git/alice/art.git/info/lfs/objects/batch",
      headers: { "content-type": LFS, authorization: alice },
      payload: "{",
    });
    expect(notJson.statusCode).toBe(400);
  });

  it("says so when the server has LFS turned off", async () => {
    process.env["FORGEHUB_LFS"] = "off";
    const res = await batch("alice/art", upload([{ oid: MODEL_OID, size: MODEL.length }]), alice);
    expect(res.statusCode).toBe(501);
    expect(res.json().message).toBe("Git LFS is turned off on this server.");
  });
});

/** The link the batch hands `authorization` for one object. */
async function linkFrom(path: string, op: "upload" | "download", data: Buffer, authorization?: string) {
  const res = await batch(path, { operation: op, objects: [{ oid: sha256(data), size: data.length }] }, authorization);
  const actions = res.json().objects[0].actions;
  return { header: actions[op].header.Authorization as string, href: new URL(actions[op].href).pathname };
}

function put(url: string, authorization: string, payload: Buffer | Readable) {
  return app.inject({ method: "PUT", url, headers: { authorization, "content-type": "model/gltf-binary" }, payload });
}

describe("LFS transfer", () => {
  it("stores an upload, verifies it, and serves it back", async () => {
    const up = await linkFrom("alice/art", "upload", MODEL, alice);
    const stored = await put(up.href, up.header, MODEL);
    expect(stored.statusCode).toBe(200);
    expect(await readFile(lfsObjectPath(MODEL_OID))).toEqual(MODEL);
    expect(H.links.has(`r-art:${MODEL_OID}`)).toBe(true);
    expect(H.objects.get(MODEL_OID)?.size).toBe(BigInt(MODEL.length));

    const verified = await app.inject({
      method: "POST",
      url: "/git/alice/art.git/info/lfs/verify",
      headers: { authorization: up.header, "content-type": LFS },
      payload: JSON.stringify({ oid: MODEL_OID, size: MODEL.length }),
    });
    expect(verified.statusCode).toBe(200);

    const down = await linkFrom("alice/art", "download", MODEL);
    const fetched = await app.inject({ method: "GET", url: down.href, headers: { authorization: down.header } });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.headers["content-length"]).toBe(String(MODEL.length));
    expect(fetched.rawPayload).toEqual(MODEL);
  });

  it("keeps nothing when the bytes don't match the object", async () => {
    const up = await linkFrom("alice/art", "upload", MODEL, alice);
    const forged = Buffer.from(MODEL);
    forged[0] ^= 1;
    const res = await put(up.href, up.header, forged);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("The upload's SHA-256 doesn't match its object id.");
    expect(existsSync(lfsObjectPath(MODEL_OID))).toBe(false);
    expect(await readdir(join(`${storageRoot}-lfs`, "tmp"))).toEqual([]);
    expect(H.links.size).toBe(0);
  });

  it("wants an upload's length, and the object's", async () => {
    const up = await linkFrom("alice/art", "upload", TEXTURE, alice);
    const longer = await put(up.href, up.header, Buffer.concat([TEXTURE, Buffer.from("x")]));
    expect(longer.statusCode).toBe(422);
    expect(longer.json().message).toBe(`The upload is ${TEXTURE.length + 1} bytes, not the ${TEXTURE.length} it was sent as.`);
    const unsized = await put(up.href, up.header, Readable.from([TEXTURE]));
    expect(unsized.statusCode).toBe(411);
    expect(existsSync(lfsObjectPath(TEXTURE_OID))).toBe(false);
  });

  it("takes each link only for its own object, direction and repository", async () => {
    await hold("r-art", MODEL);
    const down = await linkFrom("alice/art", "download", MODEL);
    const up = await linkFrom("alice/art", "upload", TEXTURE, alice);
    // A download link can't upload, and an upload link can't download.
    expect((await put(`/git/alice/art.git/info/lfs/objects/${MODEL_OID}`, down.header, MODEL)).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: up.href, headers: { authorization: up.header } })).statusCode).toBe(403);
    // A link for one object can't move another.
    expect((await put(`/git/alice/art.git/info/lfs/objects/${MODEL_OID}`, up.header, MODEL)).statusCode).toBe(403);
    // A link for one repository can't reach another's objects.
    await hold("r-carol", TEXTURE);
    const artLink = signLfsLink({ repoId: "r-art", oid: TEXTURE_OID, action: "download", size: TEXTURE.length });
    const crossed = await app.inject({
      method: "GET",
      url: `/git/carol/private-stash.git/info/lfs/objects/${TEXTURE_OID}`,
      headers: { authorization: `Bearer ${artLink}` },
    });
    expect(crossed.statusCode).toBe(404);
  });

  it("refuses forged, expired and missing links", async () => {
    await hold("r-art", MODEL);
    const url = `/git/alice/art.git/info/lfs/objects/${MODEL_OID}`;
    const fields: Omit<LfsLink, "exp"> = { repoId: "r-art", oid: MODEL_OID, action: "download", size: MODEL.length };
    const good = signLfsLink(fields);
    const [payload, sig] = good.split(".");
    const tampered = `${Buffer.from(JSON.stringify({ ...fields, repoId: "r-carol", exp: 9e9 })).toString("base64url")}.${sig}`;
    const expired = signLfsLink(fields, Date.now() - 2 * 3600 * 1000);
    for (const authorization of [`Bearer ${tampered}`, `Bearer ${expired}`, `Bearer ${payload}`, alice, ""]) {
      const res = await app.inject({ method: "GET", url, headers: authorization ? { authorization } : {} });
      expect(res.statusCode, authorization).toBe(403);
    }
    expect((await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${good}` } })).statusCode).toBe(200);
  });

  it("stops an upload link working once its holder can't write", async () => {
    const link = signLfsLink({ repoId: "r-art", oid: MODEL_OID, action: "upload", size: MODEL.length, userId: "bob" });
    const res = await put(`/git/alice/art.git/info/lfs/objects/${MODEL_OID}`, `Bearer ${link}`, MODEL);
    expect(res.statusCode).toBe(403);
    expect(existsSync(lfsObjectPath(MODEL_OID))).toBe(false);
  });

  it("resumes a download from a byte range", async () => {
    await hold("r-art", MODEL);
    const down = await linkFrom("alice/art", "download", MODEL);
    const get = (range: string) =>
      app.inject({ method: "GET", url: down.href, headers: { authorization: down.header, range } });
    const middle = await get("bytes=5-9");
    expect(middle.statusCode).toBe(206);
    expect(middle.headers["content-range"]).toBe(`bytes 5-9/${MODEL.length}`);
    expect(middle.rawPayload).toEqual(MODEL.subarray(5, 10));
    const rest = await get(`bytes=${MODEL.length - 4}-`);
    expect(rest.rawPayload).toEqual(MODEL.subarray(-4));
    const past = await get(`bytes=${MODEL.length}-`);
    expect(past.statusCode).toBe(416);
    expect(past.headers["content-range"]).toBe(`bytes */${MODEL.length}`);
  });
});

describe("LFS with an SSH sign-in (git-lfs-authenticate)", () => {
  const remoteAuth = (signIn: Omit<LfsSshSignIn, "exp">, now?: number) => `RemoteAuth ${signLfsSshSignIn(signIn, now)}`;
  // Signed when used: the test server sets the secret they're signed with.
  let aliceUp: string;
  let aliceDown: string;
  beforeEach(() => {
    aliceUp = remoteAuth({ repoId: "r-secret", operation: "upload", userId: "alice", sshKeyId: "key-alice" });
    aliceDown = remoteAuth({ repoId: "r-secret", operation: "download", userId: "alice", sshKeyId: "key-alice" });
  });
  const one = (data: Buffer) => [{ oid: sha256(data), size: data.length }];

  it("uploads and downloads as the person whose key it is", async () => {
    const up = await linkFrom("alice/secret", "upload", MODEL, aliceUp);
    expect(verifyLfsLink(up.header.replace(/^Bearer /, ""))).toMatchObject({ repoId: "r-secret", userId: "alice" });
    expect((await put(up.href, up.header, MODEL)).statusCode).toBe(200);
    expect(H.links.has(`r-secret:${MODEL_OID}`)).toBe(true);

    const down = await linkFrom("alice/secret", "download", MODEL, aliceDown);
    const fetched = await app.inject({ method: "GET", url: down.href, headers: { authorization: down.header } });
    expect(fetched.rawPayload).toEqual(MODEL);
  });

  it("holds a sign-in to its own repository and direction", async () => {
    await hold("r-secret", MODEL);
    await hold("r-art", MODEL);
    // An upload sign-in downloads too (a push reads first); a download sign-in never uploads.
    expect((await batch("alice/secret", download(one(MODEL)), aliceUp)).json().objects[0].actions.download).toBeDefined();
    const upWithDown = await batch("alice/secret", upload(one(TEXTURE)), aliceDown);
    expect(upWithDown.statusCode).toBe(403);
    // A sign-in for one repository opens no other, even one its person may use.
    const elsewhere = await batch("alice/art", download(one(MODEL)), aliceDown);
    expect(elsewhere.statusCode).toBe(403);
    expect(elsewhere.json().message).toMatch(/isn't valid for this repository/);
  });

  it("ends with the key it was made with, and never outlasts its person's access", async () => {
    await hold("r-secret", MODEL);
    H.sshKeys.delete("key-alice");
    const gone = await batch("alice/secret", download(one(MODEL)), aliceDown);
    expect(gone.statusCode).toBe(403);
    expect(gone.json().message).toBe("The SSH key this sign-in was made with has been removed.");
    // Bob's key, but a repository Bob can't see: as if it weren't there.
    const bobs = remoteAuth({ repoId: "r-secret", operation: "download", userId: "bob", sshKeyId: "key-bob" });
    expect((await batch("alice/secret", download(one(MODEL)), bobs)).statusCode).toBe(404);
    // Another person's key id doesn't make the sign-in theirs.
    const swapped = remoteAuth({ repoId: "r-secret", operation: "download", userId: "alice", sshKeyId: "key-bob" });
    expect((await batch("alice/secret", download(one(MODEL)), swapped)).statusCode).toBe(403);
  });

  it("refuses forged and expired sign-ins, and tokens of other kinds", async () => {
    await hold("r-secret", MODEL);
    const fields = { repoId: "r-secret", operation: "download" as const, userId: "alice", sshKeyId: "key-alice" };
    const expired = remoteAuth(fields, Date.now() - 2 * 3600 * 1000);
    const [, sig] = signLfsSshSignIn(fields).split(".");
    const forged = `RemoteAuth ${Buffer.from(JSON.stringify({ ...fields, exp: 9e9 })).toString("base64url")}.x${sig}`;
    // A link is signed with another key: it is never a sign-in, nor a sign-in a link.
    const link = signLfsLink({ repoId: "r-secret", oid: MODEL_OID, action: "download", size: MODEL.length, userId: "alice" });
    expect(verifyLfsSshSignIn(link)).toBeNull();
    for (const authorization of [expired, forged, `RemoteAuth ${link}`, "RemoteAuth "]) {
      const res = await batch("alice/secret", download(one(MODEL)), authorization);
      expect(res.statusCode, authorization).toBe(403);
    }
    const asLink = await app.inject({
      method: "GET",
      url: `/git/alice/secret.git/info/lfs/objects/${MODEL_OID}`,
      headers: { authorization: `Bearer ${signLfsSshSignIn(fields)}` },
    });
    expect(asLink.statusCode).toBe(403);
  });

  it("lets a deploy key read its own repository, and upload only when it may push", async () => {
    await hold("r-secret", MODEL);
    const ro = (operation: "download" | "upload") => remoteAuth({ repoId: "r-secret", operation, deployKeyId: "dk-ro" });
    const rw = remoteAuth({ repoId: "r-secret", operation: "upload", deployKeyId: "dk-rw" });

    const down = await linkFrom("alice/secret", "download", MODEL, ro("download"));
    expect(verifyLfsLink(down.header.replace(/^Bearer /, ""))).toMatchObject({ deployKeyId: "dk-ro" });
    expect((await app.inject({ method: "GET", url: down.href, headers: { authorization: down.header } })).rawPayload).toEqual(MODEL);
    const refused = await batch("alice/secret", upload(one(TEXTURE)), ro("upload"));
    expect(refused.statusCode).toBe(403);
    expect(refused.json().message).toBe("This deploy key is read-only");

    const up = await linkFrom("alice/secret", "upload", TEXTURE, rw);
    expect((await put(up.href, up.header, TEXTURE)).statusCode).toBe(200);

    // Another repository's deploy key reads nothing here, and a removed key's links stop.
    const carols = remoteAuth({ repoId: "r-secret", operation: "download", deployKeyId: "dk-carol" });
    expect((await batch("alice/secret", download(one(MODEL)), carols)).statusCode).toBe(404);
    const late = await linkFrom("alice/secret", "upload", Buffer.from("late"), rw);
    H.deployKeys.delete("dk-rw");
    expect((await put(late.href, late.header, Buffer.from("late"))).statusCode).toBe(403);
    H.deployKeys.delete("dk-ro");
    expect((await app.inject({ method: "GET", url: down.href, headers: { authorization: down.header } })).statusCode).toBe(404);
  });

  it("lets a key nobody registered read public repositories, and nothing more", async () => {
    await hold("r-art", MODEL);
    await hold("r-secret", MODEL);
    const guest = (repoId: string, operation: "download" | "upload") => remoteAuth({ repoId, operation });
    expect((await batch("alice/art", download(one(MODEL)), guest("r-art", "download"))).statusCode).toBe(200);
    // Not found, rather than a password prompt an SSH user has no answer to.
    const hidden = await batch("alice/secret", download(one(MODEL)), guest("r-secret", "download"));
    expect(hidden.statusCode).toBe(404);
    expect(hidden.headers["lfs-authenticate"]).toBeUndefined();
    const write = await batch("alice/art", upload(one(TEXTURE)), guest("r-art", "upload"));
    expect(write.statusCode).toBe(403);
    expect(write.json().message).toBe("Write access denied");
  });
});

describe("parseRange", () => {
  it("reads one range, and leaves the rest to a whole answer", () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange("bytes=0-0", 100)).toEqual({ start: 0, end: 0 });
    expect(parseRange("bytes=90-200", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=0-1,5-6", 100)).toBeNull();
    expect(parseRange("items=0-1", 100)).toBeNull();
    expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=9-3", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 100)).toBe("unsatisfiable");
  });
});

describe("writeLfsObject", () => {
  it("stops at the first byte past the object's size, and keeps nothing", async () => {
    const tooMany = Readable.from([TEXTURE, Buffer.from("x")]);
    await expect(writeLfsObject(TEXTURE_OID, TEXTURE.length, tooMany)).rejects.toThrow(
      `The upload is larger than the ${TEXTURE.length} bytes it was sent as.`,
    );
    const tooFew = Readable.from([TEXTURE.subarray(1)]);
    await expect(writeLfsObject(TEXTURE_OID, TEXTURE.length, tooFew)).rejects.toThrow(
      `The upload is ${TEXTURE.length - 1} bytes, not the ${TEXTURE.length} it was sent as.`,
    );
    expect(existsSync(lfsObjectPath(TEXTURE_OID))).toBe(false);
    expect(await readdir(join(`${storageRoot}-lfs`, "tmp"))).toEqual([]);
  });

  it("refuses an id that isn't a SHA-256 before touching the disk", async () => {
    await expect(writeLfsObject("../../etc/passwd", 1, Readable.from([Buffer.from("x")]))).rejects.toThrow(
      "Invalid LFS object id",
    );
    expect(existsSync(`${storageRoot}-lfs`)).toBe(false);
  });
});
