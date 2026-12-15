import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

/**
 * The origin lock for a server behind Cloudflare. The host (Railway) answers
 * anyone who connects to it directly with the right Host header, so the server
 * itself refuses requests that did not come through Cloudflare: Cloudflare adds
 * X-Origin-Auth (a shared secret, set by a request header transform rule) to
 * every request it forwards.
 *
 *   PATHFINDER_CLOUDFLARE unset, empty or 0: off, exactly as without it (no
 *     check, CF-Connecting-IP never read)
 *   PATHFINDER_CLOUDFLARE=1: enforce. A request without the right
 *     X-Origin-Auth is answered 403
 *   PATHFINDER_CLOUDFLARE=log: watch only. Such a request is served, and
 *     logged as it would be refused (would_block)
 *
 * Any other value, or 1 or log without PATHFINDER_CLOUDFLARE_SECRET, stops the
 * server at start: it never runs unprotected by mistake. GET /health is exempt
 * (the host's health check does not pass through Cloudflare).
 *
 * The check runs once per HTTP request, before any route. A long-lived stream
 * (GET /sse, GET /mcp) is one request, so it is checked once, at connect.
 *
 * CF-Connecting-IP is the client address only on a request that carried the
 * right X-Origin-Auth; from anyone else it is ignored, since anyone can send it.
 */

export const CLOUDFLARE_ENV = "PATHFINDER_CLOUDFLARE";
export const CLOUDFLARE_SECRET_ENV = "PATHFINDER_CLOUDFLARE_SECRET";
export const ORIGIN_HEADER = "x-origin-auth";
const CONNECTING_IP_HEADER = "cf-connecting-ip";
/** The host's health check reaches the server directly, not through Cloudflare. */
export const ORIGIN_EXEMPT_PATHS: ReadonlySet<string> = new Set(["/health"]);

export type CloudflareMode = "enforce" | "log";
export interface CloudflareLock {
  mode: CloudflareMode;
  secret: string;
}

/**
 * The origin lock PATHFINDER_CLOUDFLARE asks for, or null when it is off.
 * Throws when it cannot be honored (an unknown value, or no secret).
 */
export function cloudflareLock(
  env: Record<string, string | undefined>,
): CloudflareLock | null {
  const flag = (env[CLOUDFLARE_ENV] ?? "").trim();
  if (flag === "" || flag === "0") return null;
  if (flag !== "1" && flag !== "log") {
    throw new Error(
      `${CLOUDFLARE_ENV} must be 0, 1 or log (got "${flag.slice(0, 20)}")`,
    );
  }
  const secret = (env[CLOUDFLARE_SECRET_ENV] ?? "").trim();
  if (!secret) {
    throw new Error(
      `${CLOUDFLARE_SECRET_ENV} is not set: ${CLOUDFLARE_ENV}=${flag} needs it (the X-Origin-Auth value Cloudflare sends). Refusing to start unprotected`,
    );
  }
  return { mode: flag === "1" ? "enforce" : "log", secret };
}

const sha = (s: string) => createHash("sha256").update(s).digest();

/**
 * Is `header` exactly the secret? Both sides are hashed first, so the
 * comparison takes the same time whatever the input.
 */
export function originAuthMatches(
  header: string | string[] | undefined,
  secret: string,
): boolean {
  const value = typeof header === "string" ? header : "";
  return timingSafeEqual(sha(value), sha(secret)) && secret.length > 0;
}

/**
 * Each request the lock checked: true when it carried the right X-Origin-Auth.
 * A request the lock never saw is absent.
 */
const checked = new WeakMap<IncomingMessage, boolean>();

/** Is this request exempt from the lock (GET or HEAD /health)? */
export function isOriginExempt(
  method: string | undefined,
  path: string,
): boolean {
  return (
    (method === "GET" || method === "HEAD") && ORIGIN_EXEMPT_PATHS.has(path)
  );
}

/** Check one request's X-Origin-Auth, and remember the answer for cloudflareClientIp. */
export function checkOrigin(
  req: IncomingMessage,
  lock: CloudflareLock,
): { ok: true } | { ok: false; reason: "no_header" | "wrong_header" } {
  const header = req.headers[ORIGIN_HEADER];
  const ok = originAuthMatches(header, lock.secret);
  checked.set(req, ok);
  return ok
    ? { ok }
    : { ok, reason: header == null ? "no_header" : "wrong_header" };
}

/**
 * The client address Cloudflare reports, or undefined. Only on a request that
 * passed the origin check, and only when CF-Connecting-IP is an IP address.
 * Anything else (lock off, no or wrong X-Origin-Auth) gets undefined, and the
 * caller keeps its usual resolution.
 */
export function cloudflareClientIp(req: IncomingMessage): string | undefined {
  if (checked.get(req) !== true) return undefined;
  const cf = req.headers[CONNECTING_IP_HEADER];
  if (typeof cf !== "string") return undefined;
  const ip = cf.trim();
  return isIP(ip) ? ip : undefined;
}
