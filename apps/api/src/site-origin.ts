import type { FastifyRequest } from "fastify";

/**
 * The site's own address, for absolute URLs: link previews' cards, and the
 * object links Git LFS hands its client (#305). PUBLIC_URL when it's set;
 * otherwise the address the request came in on, as a proxy forwarded it.
 */
export function siteOrigin(request: FastifyRequest): string {
  const configured = configuredSiteOrigin();
  if (configured) return configured;
  const forwarded = String(request.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim();
  return `${forwarded || request.protocol}://${request.headers.host ?? "localhost"}`;
}

/** PUBLIC_URL without its trailing slash, or null when it isn't set: where there's no request to go by. */
export function configuredSiteOrigin(): string | null {
  const configured = process.env["PUBLIC_URL"]?.trim();
  return configured ? configured.replace(/\/+$/, "") : null;
}
