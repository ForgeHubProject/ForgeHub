import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The signed, expiring tokens Git LFS hands its client (#305):
 * `<payload>.<signature>`, both base64url, the payload JSON with its expiry
 * (`exp`, seconds since the epoch) inside.
 *
 * Each kind is signed with a key of its own, derived from JWT_SECRET under its
 * own label, so a token of one kind is never accepted as another, and none of
 * them is a session token.
 */

function signingKey(label: string): Buffer {
  const secret = process.env["JWT_SECRET"];
  if (!secret) throw new Error("JWT_SECRET is not set");
  return createHmac("sha256", secret).update(label).digest();
}

function signature(label: string, payload: string): Buffer {
  return createHmac("sha256", signingKey(label)).update(payload).digest();
}

/** `body`, signed under `label`, good for `seconds` from `now`. */
export function signToken(label: string, body: object, seconds: number, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ ...body, exp: Math.floor(now / 1000) + seconds })).toString("base64url");
  return `${payload}.${signature(label, payload).toString("base64url")}`;
}

/** The payload `token` carries, or null when it is malformed, signed under another label, forged or expired. */
export function openToken(label: string, token: string, now = Date.now()): Record<string, unknown> | null {
  const [payload, sig, ...rest] = token.split(".");
  if (!payload || !sig || rest.length > 0) return null;
  const given = Buffer.from(sig, "base64url");
  const expected = signature(label, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { exp } = body as { exp?: unknown };
  if (typeof exp !== "number" || exp * 1000 <= now) return null;
  return body as Record<string, unknown>;
}

/** Undefined or a string: the shape an optional id in a token must have. */
export function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}
